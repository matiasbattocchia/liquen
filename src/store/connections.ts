/**
 * store/connections.ts — connections + memberships: the tables policy reads (§4, §6).
 *
 * A *connection* is a connected account — a GRANT the org vouches for:
 * `(service, address, agent_id?, credential_key?, extra?)`. `agent_id` names the owner
 * and IS the privacy switch: owned ⇒ private to that agent; ownerless ⇒ the org's,
 * shared inbox (the acl table refines this later; until then absence is the config). A
 * Slack user grant is its own connection `<team>:<user>`; the shared bot is its own,
 * `<team>:<bot user>`, beside the bare `<team>` stub. `credential_key` points at the grant's secret in the vault; `extra` carries
 * discovered account facts (JSON, merged on upsert by RFC 7396 at every depth: a key
 * given replaces or joins, a key given `null` goes).
 *
 * Registration is the LOG's frontier gate (§4): an event on a connection with no live
 * row is refused at publish — only `local` (the substrate's own service) is exempt.
 * Deletion is SOFT (`deleted_at`) and closes the GATE ONLY: no new events enter, but
 * identity and visibility over the history the grant already ingested persist —
 * sessions are unaffected by a revocation. A re-grant upsert REVIVES it.
 *
 * A *membership* row is open-bsp's `conversations_agents`, address-keyed:
 * `(service, connection_address, conversation_address, agent_id, session_id)` — the
 * MEMBER is a session, the (agent, session) pair (§4) — the membership branch of
 * visibility (channel/DM membership), and the local team-chat substrate (a session's own
 * room is a one-member conversation; a direct room is its members'). A row that names no
 * session enrolls the ROUTED one (`routedSession`) — the wire
 * writers never decide which session a conversation belongs to. A membership is a LIFETIME: a live row grants the conversation
 * whole; a channel LEAVE stamps `deleted_at`, and the stamped row keeps granting
 * events up to the stamp — the agent keeps what it has seen, never what came after.
 * A rejoin revives the row: the conversation whole again (join-shows-history, Slack's
 * own rule).
 *
 * Both are RUNTIME data (a connect flow or the wire mirror binds them while the org
 * runs), so there is no mirror-sync: upserts only, the table is primary. A door writes
 * what it knows — an upsert with `agentId`/`credentialKey` absent PRESERVES what
 * another door bound, and `extra` merges by RFC 7396. Policy reads THROUGH prepared
 * statements (`connection`/`isMember`) — live by construction, like the RLS join it
 * emulates (§6); a mid-run bind, delete, or revival is visible on the next event.
 *
 * A *conversation* row is a room whose address does not spell its members: a local group
 * (private) or channel (public), `(service, connection_address, address)` with the name
 * and kind. The address is a minted id, so the name may change while every row keyed on
 * the address stays put. Only local rooms live here — the substrate is their source of
 * truth; a wire conversation's facts ride its events. A local name is unique per org.
 */

import type { DatabaseSync } from "node:sqlite";
import { routedSession } from "../session.ts";
import type { Draft } from "../types.ts";
import { scrub } from "./events.ts";

export interface ConnectionRow {
  service: string;
  address: string;
  agentId?: string; // the owner: present ⇒ private, absent ⇒ shared/org (§6)
  credentialKey?: string; // → the vault row this grant authenticates with (§4)
  extra?: Record<string, unknown>; // discovered account facts (slack: {url, …})
  /** When the grant was removed: only `connection()` answers a soft-deleted row. */
  deletedAt?: string;
}

/** The mind surfaces recorded on a connection row (§4), `extra.mirrors`: `self` its
 *  self-conversation, `dms` principal → conversation, `rooms` agent → conversation. */
export interface Mirrors {
  self?: string;
  dms?: Record<string, string>;
  rooms?: Record<string, string>;
}

export function mirrorsOf(row: ConnectionRow): Mirrors {
  const m = row.extra?.mirrors;
  return typeof m === "object" && m !== null ? m as Mirrors : {};
}

/** The key of `extra` that keeps an account to its mind surfaces (§4): true, and an owned
 *  account is its owner's chat with itself and nothing more, a shared one its members' DMs.
 *  A line lands on it only there (the `aliases` view's rows whose principal is the agent
 *  itself) or in the conversation its door writes the grant note in, whichever side wrote
 *  it: its ingest, the mirror, an agent. */
export const SELF_ONLY = "self_only";

/** The key of `extra` that says whether the mind is kept off an account (§4): true, and the
 *  account has no mind surface (the `aliases` view leaves it out), so nothing of the mind is
 *  written on it and nothing written there steers. Its conversations are the agent's as on
 *  any other, the chat with itself among them. False, and the account mirrors. */
export const UNMIRRORED = "unmirrored";

/** The services whose shared accounts take a mode (§4): one whose row says none is `others`. */
export const MODED_SHARED = ["whatsapp", "telegram", "microsoft"];

/** The services where anyone can open a group, name it and add an account: no group there
 *  steers an agent (§4). */
export const OPEN_NETWORKS = ["whatsapp", "telegram"];

/** How an account may be connected (§4, connect/mode.ts). */
export const MODES = ["full", "self", "others"] as const;
export type Mode = typeof MODES[number];

/** The mode a connection's row says. One that says none is `full`, save a shared account of
 *  `MODED_SHARED`, which is `others`. */
export function modeOf(row: Pick<ConnectionRow, "service" | "agentId" | "extra">): Mode {
  if (selfOnly(row)) return "self";
  const silent = !row.agentId && MODED_SHARED.includes(row.service);
  return (row.extra?.[UNMIRRORED] ?? silent) === true ? "others" : "full";
}

/** What a row's `extra` says of a mode. */
export function modeMarks(mode: Mode): Record<string, boolean | null> {
  return {
    [SELF_ONLY]: mode === "self" ? true : null,
    [UNMIRRORED]: mode === "others",
  };
}

/** The conversation a door writes the grant note in. */
export const GRANT_NOTES = "connect";

/** Whether a connection's row keeps the account to its mind surfaces. */
export function selfOnly(row: Pick<ConnectionRow, "extra"> | null | undefined): boolean {
  return row?.extra?.[SELF_ONLY] === true;
}

/** Whether a draft lands on a self-only account wherever it is addressed: the grant note,
 *  or a patch, which names a row by its id, carries no parts and stamps only a row already
 *  in. */
export function exempt(
  d: { parts?: unknown; envelope: { conversation: { address: string }; external_id?: string } },
): boolean {
  return d.envelope.conversation.address === GRANT_NOTES ||
    (d.parts === undefined && !!d.envelope.external_id);
}

/** The refusal of a line on a self-only account outside its mind surfaces. */
export function offSelf(service: string, address: string, conversation: string): Error {
  return new Error(
    `${service}:${address} is connected to steer from alone: ` +
      `nobody steers from ${conversation || "that conversation"}`,
  );
}

/** The key of `extra` that marks a row the log took on a mind surface (§4): the law hides it
 *  from every agent for good, whatever becomes of the surface. */
export const SURFACE = "surface";

/** A draft as the log takes it: marked where it anchors to one of `bound`, the `aliases` rows
 *  of its conversation. A patch marks nothing: it stamps a row already in. */
export function surfaced(d: Draft, bound: { connection: string }[]): Draft {
  const { service, connection_address } = d.envelope;
  return !exempt(d) && bound.some((a) => sameAnchor(service, a.connection, connection_address))
    ? { ...d, extra: { ...d.extra, [SURFACE]: true } } as Draft
    : d;
}

/** What a connection's row says of it (`extra.state`, stamped `<state>_at`), one word for
 *  every connector (§5): up, or down for a reason the anchor names.
 *
 *   connected     up
 *   signed_out    the service ended the account's access; the principal links it again,
 *                 and an owned row's move here tells its owner (`signedOutLine`)
 *   unavailable   the link is down while the access stands; it usually comes back alone
 *   failing       the service answers, with refusals or errors
 *   bridge_down   the process between the connector and the service is not there
 *   suspended     the service barred the account for a while
 *
 * One word is never stored: `connector_down`, the anchor's reading of a row whose
 * connector has stopped beating (`extra.heard_at`, `connect/health.ts`). It outranks the
 * row's own word, which nobody is there to keep true. Next comes `extra.inbound`,
 * `tunnel_down` or `edge_down`: the path a pushed service dials is not answering
 * (`connect/health.ts`), which says nothing of the account, so it sits beside `state`
 * rather than in it. */
export type ConnectionState =
  | "connected"
  | "signed_out"
  | "unavailable"
  | "failing"
  | "bridge_down"
  | "suspended";

/** How often a running connector stamps `extra.heard_at` on its rows, and how long a row
 *  may go unstamped before its connector reads as down: four beats missed, so a restart
 *  passes without a word. */
export const HEARD_EVERY_MS = 30_000;
export const SILENT_AFTER_MS = 120_000;

export interface MembershipRow {
  service: string;
  connection: string; // the connection address the conversation anchors to
  conversation: string;
  agentId: string;
  /** Whose enrollment it is: the (agent, session) pair is the member (§4). Absent — the
   *  wire writers never name one — the store enrolls the ROUTED session, the one this
   *  connection's traffic belongs to (`routedSession`). */
  sessionId?: string;
}

/** A room of its own (a local group or channel): where it is, what it is called, what
 *  kind it is. Its members are the memberships table's. */
export interface ConversationRow {
  service: string;
  connection: string;
  address: string;
  name: string;
  kind: "group" | "channel";
}

/** A mind-alias binding (§4): a conversation on the wire that is a face of the agent's
 *  mind — self-talk on a connection it OWNS, its one principal's DM with an account it owns,
 *  a member's DM with a shared account, or its steering room on one. RECORDED on
 *  the connection (`extra.mirrors`: `self`, `dms` member → conversation, `rooms` agent →
 *  conversation) where the
 *  platform's id is opaque, DERIVED where platform structure gives it away (a WA self-chat
 *  is addressed by the connection's own number, a principal's DM by their own);
 *  `store/roster.ts` reads both. */
export interface AliasRow {
  service: string;
  connection: string; // the binding row's own address (grant / paired number)
  conversation: string; // the self-conversation on the wire
  agentId: string; // whose mind the surface faces
  /** Who is on the other side of it — a roster username. Absent on a steering room, where
   *  whoever writes steers and each line is signed by its own sender, and on a DM's far side
   *  (`dm`). */
  principal?: string;
  /** A chat of two: what the principal writes there steers, and nothing else said there does.
   *  With no principal it is the same chat as the writer's own connected account sees it
   *  (`FAR_SIDE`), which steers from the other account. */
  dm?: true;
  /** The grant still stands (no `deleted_at`) and is signed in (`state` not `signed_out`),
   *  and a steering room steers: the surface is one somebody holds, so a mind copy sent
   *  there reaches them. Any other binding is listed too — it keeps recognizing the history
   *  it ingested — but nothing is sent to it. */
  live: boolean;
  /** `false` on a surface that steers its agent no more: a steering room whose account is
   *  revoked, whose agent is off the roster, or that is a Slack channel of an agent at
   *  `reach: own`; a member's DM with a shared account while their agent is paused. What is
   *  written there stays there; the binding names whose history it is. */
  steers?: false;
  /** The connection's `extra.raw`: its dispatcher renders a crossing itself, so the mind
   *  copy carries the event's own parts instead of the tagged line. */
  raw?: boolean;
}

/** May two connections of a service hold one conversation's rows? Events anchor to a
 *  sibling of the account they are seen through, so the two match on what the siblings
 *  share: on Slack the workspace (the workspace or bot anchor vs the grant
 *  `<team>:<user>`), the address up to the first `:`; on Microsoft the domain past the `@`
 *  of the account's name, since a chat two connected accounts are in is delivered to both
 *  and the row anchors to whichever delivery landed first. Any other address, like a WA
 *  number, compares whole. */
export function sameAnchor(service: string, one: string, other: string): boolean {
  const root = (a: string) => {
    const colon = a.indexOf(":");
    if (colon >= 0) return a.slice(0, colon);
    return service === "microsoft" ? a.slice(a.lastIndexOf("@") + 1) : a;
  };
  return root(one) === root(other);
}

/** Does this envelope land in an alias conversation (`sameAnchor`)? A room one agent left
 *  and another took is on two rows: the live one answers, and while the account is signed
 *  out the one that steers. */
export function aliasOf(
  rows: AliasRow[],
  service: string,
  connection: string,
  conversation: string,
): AliasRow | undefined {
  const bound = rows.filter((r) =>
    r.service === service && r.conversation === conversation &&
    sameAnchor(service, r.connection, connection)
  );
  return bound.find((r) => r.live) ?? bound.find((r) => r.steers !== false) ?? bound[0];
}

export interface Connections {
  /** Bind/update/REVIVE connected accounts. Upsert only — a restart never erases a
   *  binding; absent `agentId`/`credentialKey` preserve, `extra` merges. */
  upsertConnections(rows: ConnectionRow[]): Promise<void>;
  /** Soft-delete: closes the publish gate for this connection — nothing else. The row
   *  keeps answering `connection()` (identity and visibility persist over ingested
   *  history), and a re-grant upsert revives ingestion. */
  deleteConnections(keys: { service: string; address: string }[]): Promise<void>;
  /** Point lookup for policy and the ingest classifier (live — the RLS-join emulation).
   *  Deletion does not hide the row here, which says it as `deletedAt`; only the gate
   *  checks `deleted_at`. */
  connection(service: string, address: string): Promise<ConnectionRow | null>;
  /** The map as it stands — live rows only: a soft-deleted grant is not a surface anyone
   *  has. What the anchor reads to say which surfaces exist and which are down (§5). */
  connections(): Promise<ConnectionRow[]>;
  /** The mind-alias bindings (§4), in (service, connection, conversation) order: for an
   *  agent with one principal, an owned connection's self-conversation, the principal's DM
   *  with an account the agent owns and the member's DM with a shared one; for any agent, a
   *  shared account's steering rooms (the `aliases` view, `store/roster.ts`).
   *  A soft-deleted binding KEEPS answering, with
   *  `live: false` — a revocation closes the gate, never the hiding: the mind copies
   *  already there are that surface's record, and the binding still names whose they are. */
  aliases(): Promise<AliasRow[]>;
  /** Enroll agents in conversations. Upsert only — a re-enroll REVIVES a left row. */
  upsertMemberships(rows: MembershipRow[]): Promise<void>;
  /** Soft-delete: a channel LEAVE ends the membership's lifetime — `isMember` keeps
   *  answering for events up to the stamp, refuses everything after. */
  deleteMemberships(rows: MembershipRow[]): Promise<void>;
  /** The membership branch of `readable`/`writable` (§6): a live row grants the whole
   *  conversation; a stamped row grants only events with `ts` ≤ its `deleted_at`.
   *  Omitting `ts` asks about NOW — live rows only. */
  isMember(
    service: string,
    connection: string,
    conversation: string,
    agentId: string,
    sessionId: string,
    ts?: string,
  ): Promise<boolean>;
  /** The same question for the AGENT: is any session of theirs a member. The agent's
   *  history (§6) reads on it — every session of one agent reads the rooms every other
   *  one is enrolled in, under the same lifetime rule. */
  isAgentMember(
    service: string,
    connection: string,
    conversation: string,
    agentId: string,
    ts?: string,
  ): Promise<boolean>;
  /** The distinct (agent, session) pairs enrolled anywhere — boot's backlog scan (§4):
   *  a session with rooms owes them a look when the org comes up, and the enrollments
   *  are the only record a named session leaves. */
  enrolled(): Promise<{ agentId: string; sessionId: string }[]>; // agent, then session
  /** Every enrollment the store holds, ended ones with their stamp — what the status door
   *  prints. In (service, connection, conversation, agent, session) order. */
  memberships(): Promise<EnrollmentRow[]>;
  /** The live members of one conversation, in (agent, session) order — what wakes a
   *  group whose address does not spell them. */
  membersOf(
    service: string,
    connection: string,
    conversation: string,
  ): Promise<{ agentId: string; sessionId: string }[]>;
  /** Record a room of its own. Refuses a local name another live room wears. */
  createConversation(row: ConversationRow): Promise<void>;
  /** Point lookup: the room at an address, live or not. */
  conversation(
    service: string,
    connection: string,
    address: string,
  ): Promise<ConversationRow | null>;
  /** The live rooms of their own, in (service, connection, name) order. */
  conversations(): Promise<ConversationRow[]>;
  /** A room's new name. Refuses a local name another live room wears; its kind stays. */
  renameConversation(
    service: string,
    connection: string,
    address: string,
    name: string,
  ): Promise<void>;
  /** End a room: soft, the rows it holds stay, and its name is free for another. */
  closeConversation(service: string, connection: string, address: string): Promise<void>;
}

/** An enrollment as the store holds it: the session resolved, and the stamp that ended
 *  it when one did. */
export interface EnrollmentRow extends MembershipRow {
  sessionId: string;
  deletedAt?: string;
}

export const CONNECTIONS_DDL = `CREATE TABLE IF NOT EXISTS connections (
  service        TEXT NOT NULL,
  address        TEXT NOT NULL,
  agent_id       TEXT REFERENCES agents(agent_id) ON DELETE CASCADE,
  credential_key TEXT,
  extra          TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  deleted_at     TEXT,
  PRIMARY KEY (service, address)
);
CREATE TABLE IF NOT EXISTS memberships (
  service              TEXT NOT NULL,
  connection_address   TEXT NOT NULL,
  conversation_address TEXT NOT NULL,
  agent_id             TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  session_id           TEXT NOT NULL,
  created_at           TEXT NOT NULL,
  deleted_at           TEXT,
  PRIMARY KEY (service, connection_address, conversation_address, agent_id, session_id)
);
CREATE TABLE IF NOT EXISTS conversations (
  service            TEXT NOT NULL,
  connection_address TEXT NOT NULL,
  address            TEXT NOT NULL,
  name               TEXT NOT NULL,
  kind               TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  deleted_at         TEXT,
  PRIMARY KEY (service, connection_address, address)
);
CREATE UNIQUE INDEX IF NOT EXISTS conversations_local_name
  ON conversations (connection_address, name) WHERE service = 'local' AND deleted_at IS NULL;`;

/** The rewrite of a store whose local addresses wore prefixes (`dm:` on a direct room,
 *  `calendar:` on a calendar), one statement per table and prefix — the same SQL on both
 *  engines, run once by each engine's versioning. */
export const UNPREFIX = [
  `UPDATE events SET conversation_address = replace(substr(conversation_address, 4), ':', ',')
     WHERE service = 'local' AND conversation_address LIKE 'dm:%'`,
  `UPDATE memberships SET conversation_address = replace(substr(conversation_address, 4), ':', ',')
     WHERE service = 'local' AND conversation_address LIKE 'dm:%'`,
  `UPDATE events SET conversation_address = substr(conversation_address, 10)
     WHERE conversation_address LIKE 'calendar:%'`,
  `UPDATE memberships SET conversation_address = substr(conversation_address, 10)
     WHERE conversation_address LIKE 'calendar:%'`,
];

/** The order `conversations()` answers in. */
export const CONVERSATION_ORDER = "ORDER BY service, connection_address, name";

export interface ConversationColumns {
  service: string;
  connection_address: string;
  address: string;
  name: string;
  kind: string;
}

/** A row of `conversations` as the store answers it. */
export function conversationOf(r: ConversationColumns): ConversationRow {
  return {
    service: r.service,
    connection: r.connection_address,
    address: r.address,
    name: r.name,
    kind: r.kind as ConversationRow["kind"],
  };
}

/** A row of `connections` as the store answers it — `extra` as its text. */
export function connectionOf(r: {
  service: string;
  address: string;
  agent_id: string | null;
  credential_key: string | null;
  extra: string | null;
  deleted_at?: string | null;
}): ConnectionRow {
  return {
    service: r.service,
    address: r.address,
    ...(r.agent_id ? { agentId: r.agent_id } : {}),
    ...(r.credential_key ? { credentialKey: r.credential_key } : {}),
    ...(r.extra ? { extra: JSON.parse(r.extra) as Record<string, unknown> } : {}),
    ...(r.deleted_at ? { deletedAt: r.deleted_at } : {}),
  };
}

/** A row of the `aliases` view: its flags are 1 or 0. */
export interface AliasColumns {
  service: string;
  connection: string;
  conversation: string;
  agent_id: string;
  principal: string | null;
  live: number;
  raw: number;
  steers: number;
  dm: number;
}

/** A row of the `aliases` view as the port answers it. */
export function aliasRowOf(r: AliasColumns): AliasRow {
  return {
    service: r.service,
    connection: r.connection,
    conversation: r.conversation,
    agentId: r.agent_id,
    ...(r.principal !== null ? { principal: r.principal } : {}),
    ...(r.dm === 1 ? { dm: true } : {}),
    live: r.live === 1,
    ...(r.steers === 0 ? { steers: false } : {}),
    ...(r.raw === 1 ? { raw: true } : {}),
  };
}

/** Bind the connections capability to an open DB (composed by openLog, like the registry). */
export function createConnections(db: DatabaseSync): Connections {
  const putC = db.prepare(
    `INSERT INTO connections (service, address, agent_id, credential_key, extra, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(service, address) DO UPDATE SET
       agent_id = COALESCE(excluded.agent_id, agent_id),
       credential_key = COALESCE(excluded.credential_key, credential_key),
       extra = CASE WHEN excluded.extra IS NULL THEN extra
                    ELSE json_patch(coalesce(extra, '{}'), excluded.extra) END,
       updated_at = excluded.updated_at,
       deleted_at = NULL`,
  );
  const delC = db.prepare(
    "UPDATE connections SET deleted_at = ?, updated_at = ? WHERE service = ? AND address = ?",
  );
  const getC = db.prepare(
    `SELECT service, address, agent_id, credential_key, extra, deleted_at FROM connections
     WHERE service = ? AND address = ?`,
  );
  const listC = db.prepare(
    `SELECT service, address, agent_id, credential_key, extra FROM connections
     WHERE deleted_at IS NULL ORDER BY service, address`,
  );
  const rowOf = connectionOf;
  // the `aliases` view (`store/roster.ts`): the store's own bindings and the derived DMs
  const getAliases = db.prepare(
    `SELECT service, connection, conversation, agent_id, principal, live, raw, steers, dm
       FROM aliases
     ORDER BY service, connection, conversation, agent_id, principal`,
  );
  const putM = db.prepare(
    `INSERT INTO memberships
       (service, connection_address, conversation_address, agent_id, session_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(service, connection_address, conversation_address, agent_id, session_id)
     DO UPDATE SET deleted_at = NULL`,
  );
  const getM = db.prepare(
    `SELECT 1 AS x FROM memberships
     WHERE service = ? AND connection_address = ? AND conversation_address = ? AND agent_id = ?
       AND session_id = ? AND (deleted_at IS NULL OR ? <= deleted_at)`,
  );
  const getA = db.prepare(
    `SELECT 1 AS x FROM memberships
     WHERE service = ? AND connection_address = ? AND conversation_address = ? AND agent_id = ?
       AND (deleted_at IS NULL OR ? <= deleted_at)`,
  );
  const delM = db.prepare(
    `UPDATE memberships SET deleted_at = ?
     WHERE service = ? AND connection_address = ? AND conversation_address = ? AND agent_id = ?
       AND session_id = ? AND deleted_at IS NULL`,
  );
  const pairs = db.prepare(
    `SELECT DISTINCT agent_id, session_id FROM memberships WHERE deleted_at IS NULL
     ORDER BY agent_id, session_id`,
  );
  const every = db.prepare(`SELECT * FROM memberships ${ENROLLMENT_ORDER}`);
  const members = db.prepare(
    `SELECT agent_id, session_id FROM memberships
     WHERE service = ? AND connection_address = ? AND conversation_address = ?
       AND deleted_at IS NULL ORDER BY agent_id, session_id`,
  );
  const putV = db.prepare(
    `INSERT INTO conversations
       (service, connection_address, address, name, kind, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const getV = db.prepare(
    `SELECT service, connection_address, address, name, kind FROM conversations
     WHERE service = ? AND connection_address = ? AND address = ?`,
  );
  const listV = db.prepare(
    `SELECT service, connection_address, address, name, kind FROM conversations
     WHERE deleted_at IS NULL ${CONVERSATION_ORDER}`,
  );
  const nameV = db.prepare(
    `UPDATE conversations SET name = ?, updated_at = ?
     WHERE service = ? AND connection_address = ? AND address = ? AND deleted_at IS NULL`,
  );
  const closeV = db.prepare(
    `UPDATE conversations SET deleted_at = ?, updated_at = ?
     WHERE service = ? AND connection_address = ? AND address = ? AND deleted_at IS NULL`,
  );
  // a row that names no session enrolls the ROUTED one — the wire writers never decide
  const sessionOf = (r: MembershipRow) =>
    r.sessionId ?? routedSession({ service: r.service, connection_address: r.connection });

  return {
    upsertConnections(rows: ConnectionRow[]): Promise<void> {
      const now = new Date().toISOString();
      for (const r of rows) {
        putC.run(
          r.service,
          r.address,
          r.agentId ?? null,
          r.credentialKey ?? null,
          r.extra ? JSON.stringify(scrub(r.extra)) : null,
          now,
          now,
        );
      }
      return Promise.resolve();
    },

    deleteConnections(keys: { service: string; address: string }[]): Promise<void> {
      const now = new Date().toISOString();
      for (const k of keys) delC.run(now, now, k.service, k.address);
      return Promise.resolve();
    },

    connection(service: string, address: string): Promise<ConnectionRow | null> {
      const r = getC.get(service, address) as Parameters<typeof rowOf>[0] | undefined;
      return Promise.resolve(r ? rowOf(r) : null);
    },

    connections(): Promise<ConnectionRow[]> {
      return Promise.resolve(
        (listC.all() as unknown as Parameters<typeof rowOf>[0][]).map(rowOf),
      );
    },

    aliases(): Promise<AliasRow[]> {
      return Promise.resolve((getAliases.all() as unknown as AliasColumns[]).map(aliasRowOf));
    },

    upsertMemberships(rows: MembershipRow[]): Promise<void> {
      const now = new Date().toISOString();
      for (const r of rows) {
        putM.run(r.service, r.connection, r.conversation, r.agentId, sessionOf(r), now);
      }
      return Promise.resolve();
    },

    deleteMemberships(rows: MembershipRow[]): Promise<void> {
      const now = new Date().toISOString();
      for (const r of rows) {
        delM.run(now, r.service, r.connection, r.conversation, r.agentId, sessionOf(r));
      }
      return Promise.resolve();
    },

    isMember(
      service: string,
      connection: string,
      conversation: string,
      agentId: string,
      sessionId: string,
      ts?: string,
    ): Promise<boolean> {
      return Promise.resolve(
        getM.get(service, connection, conversation, agentId, sessionId, ts ?? null) !==
          undefined,
      );
    },

    isAgentMember(
      service: string,
      connection: string,
      conversation: string,
      agentId: string,
      ts?: string,
    ): Promise<boolean> {
      return Promise.resolve(
        getA.get(service, connection, conversation, agentId, ts ?? null) !== undefined,
      );
    },

    enrolled(): Promise<{ agentId: string; sessionId: string }[]> {
      return Promise.resolve(
        (pairs.all() as { agent_id: string; session_id: string }[])
          .map((r) => ({ agentId: r.agent_id, sessionId: r.session_id })),
      );
    },

    memberships(): Promise<EnrollmentRow[]> {
      return Promise.resolve((every.all() as unknown as EnrollmentColumns[]).map(enrollmentOf));
    },

    membersOf(service, connection, conversation) {
      return Promise.resolve(
        (members.all(service, connection, conversation) as {
          agent_id: string;
          session_id: string;
        }[]).map((r) => ({ agentId: r.agent_id, sessionId: r.session_id })),
      );
    },

    createConversation(r: ConversationRow): Promise<void> {
      const now = new Date().toISOString();
      try {
        putV.run(r.service, r.connection, r.address, r.name, r.kind, now, now);
      } catch (err) {
        return Promise.reject(nameTaken(err, r));
      }
      return Promise.resolve();
    },

    conversation(service, connection, address) {
      const r = getV.get(service, connection, address) as ConversationColumns | undefined;
      return Promise.resolve(r ? conversationOf(r) : null);
    },

    conversations(): Promise<ConversationRow[]> {
      return Promise.resolve(
        (listV.all() as unknown as ConversationColumns[]).map(conversationOf),
      );
    },

    renameConversation(service, connection, address, name): Promise<void> {
      try {
        nameV.run(name, new Date().toISOString(), service, connection, address);
      } catch (err) {
        return Promise.reject(
          nameTaken(err, { service, connection, address, name, kind: "group" }),
        );
      }
      return Promise.resolve();
    },

    closeConversation(service, connection, address): Promise<void> {
      const now = new Date().toISOString();
      closeV.run(now, now, service, connection, address);
      return Promise.resolve();
    },
  };
}

/** The engine's refusal of a taken name, said in the store's words; anything else passes
 *  through. Postgres names the unique index that refused, SQLite its columns. */
export function nameTaken(err: unknown, r: ConversationRow): Error {
  const text = err instanceof Error ? err.message : String(err);
  return /conversations(_local_name|\.name)/.test(text)
    ? new Error(`a room named "${r.name}" already exists`)
    : err instanceof Error
    ? err
    : new Error(text);
}

/** The order `memberships()` answers in. */
export const ENROLLMENT_ORDER =
  "ORDER BY service, connection_address, conversation_address, agent_id, session_id";

export interface EnrollmentColumns {
  service: string;
  connection_address: string;
  conversation_address: string;
  agent_id: string;
  session_id: string;
  deleted_at: string | null;
}

/** A row of `memberships` as the store answers it. */
export function enrollmentOf(r: EnrollmentColumns): EnrollmentRow {
  return {
    service: r.service,
    connection: r.connection_address,
    conversation: r.conversation_address,
    agentId: r.agent_id,
    sessionId: r.session_id,
    ...(r.deleted_at ? { deletedAt: r.deleted_at } : {}),
  };
}
