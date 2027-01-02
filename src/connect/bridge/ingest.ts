/**
 * connect/bridge/ingest.ts — what a bridge says, read into the log: the one mapping of
 * OpenBSP's connector shapes (`wire.ts`) to liquen's lines, for every bridge.
 *
 * One way in, `take`: a page of a session's stream, its items in order, whether the bridge
 * posted it at the served ingest or answered it when asked (`pull.ts`). A BATCH is messages,
 * statuses, contacts, rooms, edits, revokes and typing, its files fetched first
 * (`files.ts`), mapped and published as one transaction; a WORD is the state of the
 * account's row (§5). A page is taken once all of it is in, which is a post's 2xx and a
 * pull's next question. Otherwise it is not taken YET (a post's 503): the log is away, or
 * the account's row is not there, which a sign-in still landing is about to write. The
 * bridge keeps what was not taken and hands it over again, with what is behind it, so
 * nothing here waits, and nothing comes before what it follows. What cannot be read never
 * will be: it is said in the run log, by its ids and never its words, and taken. That is
 * found before the log is asked for anything (`shape.ts`, `readable`). What an account no
 * longer connected still owes is let go: it has no live row, and the bridge holds no session
 * for it.
 *
 * A post is taken on one bearer alone, the one the account it names is spoken about with
 * (`child.ts`), so whoever holds an agent's own writes on that agent's accounts and on no
 * other's. Any other bearer is refused, a 401, and only once the account has both a live row,
 * which says whose it is, and a bearer: until then the post is not taken yet either. Whoever
 * posts may be anybody then, so a post not taken yet is answered that alone, and why is said
 * in the run log.
 *
 * What an account says changes its own lines alone, whichever way its page came: anything it
 * would write on another account's row is said in the run log and let go. A bridge's ids carry
 * their account, so nothing it hands over does, and a page that does was made up.
 *
 * Mapping (§3, §4). The connection is the account's address, `organization_address`, and
 * every other address is the platform's own spelling. `external_id` is `<service>:<the
 * bridge's id>`, which the dispatcher stamps in the same spelling, so retries, edits,
 * deletes, receipts and the echo of our own sends all merge by the store's upsert. Nothing
 * is skipped by its author: an echo merges into the row that was dispatched, and a line
 * typed on the phone is the same shape on a new id, the account speaking. A text whose
 * formatting comes beside it is written as markdown (`entities.ts`). A list's message from
 * somebody else lands in the direct chat with its author, where the phone shows it.
 *
 * What the bridge hands over as history is marked as such (`extra.backfill`): it wakes nobody,
 * and its files stay on the platform. What it hands over live is news.
 *
 * It is a CLASSIFIER (§3): the conversation's kind comes from the platform's facts, and a
 * sender whose own row on the connections map names a mind, or whose phone is a member's
 * declared one, is that member. A room's line carries the room's facts: how many are in it
 * and whether the account is an admin meet the connection's knobs in the marked publish
 * (`connect/marks.ts`) and are dropped, its community stays as `extra.community`. For a
 * stranger in a direct chat or a private group the about text of their profile rides the
 * first line they write in each conversation (`sender_about`, `bio.ts`).
 *
 * Names are DENORMALIZED onto every row: the bridge stamps them per message, and the
 * `contacts` and `rooms` feeds fill in where it does not. A rename reaches rows from the
 * next message on, never retroactively.
 *
 * An edit is its OWN event: the original stays sealed. A delete is an event of its own plus
 * a merge-only stamp on the original, whose content stays: the log is append-only and
 * auditable. It takes the quiet of the line it deletes.
 *
 * What acts on a message names it by its id, and may come while the log does not hold it: a
 * history brings it later, or never. The log's own law answers, for every kind and service.
 * What is a line, an edit, a reaction or a delete, lands naming the id, and reads as one
 * with the message whenever that comes; what is a stamp on the message's row, a receipt or
 * the deleted mark, is let go without the row. A receipt that says how far a chat was read
 * is stamped on the lines before the one it names too, once the batch's own are in.
 */

import { SENDER_ABOUT, SENDER_SAVED } from "../../sender.ts";
import type { Appender, Reader } from "../../store/log.ts";
import {
  type ConnectionRow,
  type Connections,
  type ConnectionState,
  mirrorsOf,
  modeOf,
  selfOnly,
} from "../../store/connections.ts";
import { type AgentRow, itsOwn, type Registry } from "../../store/agents.ts";
import { kindOf as mediaKindOf } from "../../store/media.ts";
import { phoneOf, sameHandle } from "../../store/roster.ts";
import type {
  Conversation,
  DataPart,
  DeliveryStatus,
  Draft,
  Event,
  Lifecycle,
  MediaKind,
  MessageEvent,
  Part,
  Payload,
  RoomChange,
  RoomLink,
  RoomMember,
  Service,
} from "../../types.ts";
import { roomPart } from "../../room.ts";
import { signedOutLine } from "../health.ts";
import { withMarkers } from "./entities.ts";
import type { Files } from "./files.ts";
import { isItem, legible } from "./shape.ts";
import type {
  BridgeBatch,
  BridgeContent,
  BridgeEdit,
  BridgeEntity,
  BridgeItem,
  BridgeLink,
  BridgeMention,
  BridgeMessage,
  BridgePage,
  BridgePerson,
  BridgeRevoke,
  BridgeRoom,
  BridgeStatus,
  BridgeTyping,
  BridgeWord,
  RoomFacts,
} from "./wire.ts";

/** How long a stranger's first line in a direct chat waits for their about text. */
export const ABOUT_WAIT_MS = 4_000;

export interface BridgeIngestDeps {
  /** → the EventLog (the connection's only write). A batch publishes as ONE transaction. */
  publish: Appender["publish"];
  /** The classifier + map-writer seam (§4): grant rows and the registry's declared handles
   *  resolve senders; session events write the state of the connection row the pairing
   *  made. Absent ⇒ pure mapping. */
  store?:
    & Pick<Connections, "connection" | "upsertConnections">
    & Partial<Pick<Connections, "connections">>
    & Partial<Pick<Registry, "agents">>;
  /** Where a batch's files come from (`files.ts`). Absent ⇒ each is named as it came. */
  files?: Files;
  /** The bearer required of a post about an account, or of one that names none. Throws while
   *  there is none. */
  bearer: (account: string | undefined) => Promise<string>;
  /** The conversation's newest rows, where a typing stamp lands, and the row a delete is of.
   *  Absent ⇒ typing is dropped (it has no row of its own to make), and a delete says what
   *  the bridge said of it. */
  read?: Reader["read"];
  /** What a stranger wrote about themselves, waiting up to `waitMs`: undefined when it is
   *  not known by then. Absent ⇒ none is read. */
  about?: (person: string, waitMs: number, account: string) => Promise<string | undefined>;
  /** Whether the bridge still holds a session, by its name. Absent ⇒ what an account with
   *  no live row says waits for one. */
  held?: (session: string, account: string) => Promise<boolean>;
  /** What the platform calls a session's account, for a row that names it nothing. Absent ⇒
   *  its own messages name it. */
  self?: (session: string, account: string) => Promise<{ name?: string; username?: string }>;
  /** Told why a post is not taken yet, at each one. Whoever posted is not. */
  onError?: (err: unknown) => void;
  now?: () => string;
}

export interface BridgeIngest {
  /** Take a page of a session's stream. Throws while it is not taken yet. */
  take: (page: BridgePage) => Promise<void>;
  /** The same for a page that is posted. */
  handler: (req: Request) => Promise<Response>;
}

/** `<service>:` + the bridge's own id — the log-wide merge key (§4). */
export const externalIdOf = (service: string, id: string): string => `${service}:${id}`;

/** What a lifecycle word makes of the account's row: a dropped line or a session another
 *  connection took over is `unavailable`, an access the platform ended `signed_out`, a ban
 *  that names its end `suspended`, a bridge the platform refuses `failing`. Null moves
 *  nothing. A word not here is said in the run log and left. */
const STATES: Readonly<Record<string, ConnectionState | null>> = {
  connected: "connected",
  disconnected: "unavailable",
  replaced: "unavailable",
  logged_out: "signed_out",
  banned: "signed_out",
  temporary_ban: "suspended",
  client_outdated: "failing",
  profile: null,
  history_done: null,
};

/** What this process has learned of names and numbers off the traffic: batch-fed,
 *  process-lifetime (denormalization is per message; a restart re-learns them). */
interface Known {
  /** conversation address → its name (a room's title, a peer). */
  rooms: Map<string, string>;
  /** sender address → display name. */
  people: Map<string, string>;
  /** sender address → their phone, where the address is none. */
  phones: Map<string, string>;
}

/** What a mapping reads beside the item. */
interface Ctx {
  service: Service;
  connection: string;
  known: Known;
  now: () => string;
  backfill: boolean;
}

/** The accounts a page's items name, a batch's as `organization_address` and a word's as
 *  `address`, each read off every item, whatever else it says. */
function accountsOf(items: unknown[]): string[] {
  const named = items.flatMap((item) => {
    const body = ((item as Partial<BridgeItem> | null)?.body ?? {}) as Record<string, unknown>;
    return [body.organization_address, body.address];
  });
  return [...new Set(named.filter((a) => typeof a === "string"))];
}

/** Build the ingest of one service. Pure over its deps — call once, serve anywhere. */
export function createBridgeIngest(service: Service, deps: BridgeIngestDeps): BridgeIngest {
  const now = deps.now ?? (() => new Date().toISOString());
  const known: Known = { rooms: new Map(), people: new Map(), phones: new Map() };
  const accountNames = new Map<string, string>(); // connection address → name written to its row
  const told = new Set<string>(); // sender + conversation: the about text is on a line there
  const waited = new Set<string>(); // sender + conversation: a line there has waited for it

  /** Whether an account has a live row: a sign-in's landing writes it, a removal ends it. */
  const live = async (account: string): Promise<boolean> => {
    const row = await deps.store?.connection(service, account);
    return !!row && !row.deletedAt;
  };

  /** Whether an account was removed: no live row, and a session the bridge no longer holds. */
  const removed = async (session: string, account: string): Promise<boolean> =>
    !!deps.store && !!deps.held && !(await live(account)) && !(await deps.held(session, account));

  /** The account's own name is a fact of the CONNECTION: it lands on the row (`extra.name`,
   *  what `<conn name>` reads, §5). The bridge is asked for it at the sign-in, and the traffic
   *  keeps it so two ways: its entry in the contacts feed, and the name the bridge stamps on
   *  the account's own messages, since the feed is a first-sight courtesy that may not carry
   *  the account for hours. It names the ACCOUNT, never whoever typed, and the window spends
   *  `agent_id` instead (§5). Once per name: the row is the memory, not this process. */
  const nameAccount = async (batch: BridgeBatch, connection: string) => {
    const own = known.people.get(connection) ??
      (batch.messages ?? []).find((m) => m.sender_address === connection && m.sender_name)
        ?.sender_name;
    if (!deps.store || !own || own === accountNames.get(connection)) return;
    const row = await deps.store.connection(service, connection);
    if (!row || row.deletedAt) return;
    accountNames.set(connection, own);
    await deps.store.upsertConnections([{ service, address: connection, extra: { name: own } }]);
  };

  /** The member an address of the service is (§3): whose connected account it names, or whose
   *  declared phone it goes by (§4). */
  const memberAt = async (address: string, members: AgentRow[]): Promise<string | undefined> => {
    const phone = known.phones.get(address) ?? phoneOf(service, address);
    return (await deps.store?.connection(service, address))?.agentId ??
      members.find((a) => sameHandle(a.phone, phone))?.agentId;
  };

  /** The classifier (§3): a sender who is a member (`memberAt`) has their line stamped
   *  `agent.id` (whose complex authored it; no session_id — a phone is not the harness).
   *  Presence-not-equality: turn_id, never this stamp, marks the model's voice. */
  const classify = async (drafts: Draft<MessageEvent>[]) => {
    if (!deps.store) return;
    const members = (await deps.store.agents?.()) ?? [];
    for (const d of drafts) {
      const s = d.envelope.sender?.address;
      if (!s || d.agent) continue;
      const owner = await memberAt(s, members);
      if (owner) d.agent = { id: owner };
    }
  };

  /** A member's direct chat with an account is a face of a mind (§4), recorded as
   *  `mirrors.dms`, member → chat, before the line that meets it lands, so that line is
   *  already the mind's. On an owned account the mind is its agent's: every member is written,
   *  the aliases view keeping the agent's principal among them, save the one whose chat is
   *  addressed by the number they declare, which the roster gives away. On a shared account
   *  that mirrors it is the member's own agent's, when that agent runs and answers to them
   *  alone, and the first line they write opens it: history does not. */
  const recordDms = async (drafts: Draft<MessageEvent>[], connection: string) => {
    if (!deps.store) return;
    for (const d of drafts) {
      const member = d.agent?.id;
      const chat = d.envelope.conversation;
      if (
        !member || chat.kind !== "direct" || chat.address === connection ||
        d.envelope.sender?.address !== chat.address
      ) continue;
      const row = await deps.store.connection(service, connection);
      // the account's own agent is no principal of its own DMs
      if (!row || row.deletedAt || member === row.agentId) continue;
      if (mirrorsOf(row).dms?.[member] === chat.address) continue;
      const its = (await deps.store.agents?.())?.find((a) => a.agentId === member);
      if (row.agentId) {
        if (sameHandle(its?.phone, phoneOf(service, chat.address))) continue;
      } else if (
        modeOf(row) === "others" || d.extra?.backfill || !its || its.runs === false || !itsOwn(its)
      ) continue;
      await deps.store.upsertConnections([{
        service,
        address: connection,
        extra: { mirrors: { dms: { [member]: chat.address } } },
      }]);
    }
  };

  /** The about text a stranger's line carries: once per conversation, in a direct chat or a
   *  private group, for a person the account's book does not hold. */
  const stampAbout = async (m: BridgeMessage, d: Draft<MessageEvent>, connection: string) => {
    const s = m.sender_address;
    const { address, kind } = d.envelope.conversation;
    if (!deps.about || !s || s === connection || m.sender_bot || m.sender_saved) return;
    if (!/^\d+$/.test(s) || (kind !== "direct" && kind !== "group")) return;
    const key = `${s} ${address}`;
    if (told.has(key)) return;
    // the first line waits, and no other: a person nobody can read holds up nothing else
    const waits = kind === "direct" && !waited.has(key);
    waited.add(key);
    const about = await deps.about(s, waits ? ABOUT_WAIT_MS : 0, connection);
    if (about === undefined) return;
    told.add(key);
    if (about) d.extra = { ...d.extra, [SENDER_ABOUT]: about };
  };

  /** The row an id is of, where the log holds one. */
  const rowOf = async (externalId: string): Promise<Event | undefined> =>
    (await deps.read?.({ externalId, limit: 1 }))?.[0];

  /** The rows a run of deletes is of, by their ids: the account's own. */
  const originals = async (
    revokes: BridgeRevoke[],
    connection: string,
  ): Promise<Map<string, MessageEvent>> => {
    const out = new Map<string, MessageEvent>();
    for (const { original_message_id: id } of revokes) {
      const row = await rowOf(externalIdOf(service, id));
      if (row?.type === "message" && row.envelope.connection_address === connection) {
        out.set(id, row);
      }
    }
    return out;
  };

  /** The drafts that write on no other account's row. A page speaks for the account it is
   *  about alone, and the store merges by the id, whoever names it. */
  const own = async (
    drafts: Draft<MessageEvent>[],
    connection: string,
  ): Promise<Draft<MessageEvent>[]> => {
    const rows = await Promise.all(drafts.map((d) => rowOf(d.envelope.external_id!)));
    return drafts.filter((d, i) => {
      const whose = rows[i]?.envelope.connection_address;
      if (whose === undefined || whose === connection) return true;
      const id = d.envelope.external_id;
      console.error(`[ingest] ${id} is ${whose}'s: what ${connection} says of it is let go`);
      return false;
    });
  };

  /** Whether a self-only account is heard in a chat: an owned one's with itself, or a shared
   *  one's with a member. Which of those steer is the gate's to say (`connect/self.ts`). */
  const facing = ({ address, agentId }: ConnectionRow) => async (chat: string) =>
    agentId ? chat === address : chat !== address && kindOf(chat) === "direct" &&
      await memberAt(chat, (await deps.store?.agents?.()) ?? []) !== undefined;

  const mapped = async (
    session: string,
    said: BridgeBatch,
    connection: string,
  ): Promise<Draft<MessageEvent>[]> => {
    for (const m of said.messages ?? []) {
      if (m.sender_address && m.sender_phone) known.phones.set(m.sender_address, m.sender_phone);
    }
    const row = await deps.store?.connection(service, connection);
    const self = selfOnly(row);
    // an account connected to steer from alone imports no history, whatever the bridge
    // sends, and hears those chats alone: every other chat's lines are left before they are
    // read, and their files unasked for
    if (self && said.history) return [];
    const heard = self ? await heardOnly(said, facing(row!)) : said;
    const batch = await deps.files?.(session, heard) ?? heard;

    // caches BEFORE messages: a first-sight title or name arrives in the same batch as the
    // message it should stamp, and a message that names its room is worth as much as the
    // feed that may never come
    for (const r of batch.rooms ?? []) if (r.name) known.rooms.set(r.address, r.name);
    for (const c of batch.contacts ?? []) {
      if (c.extra?.name) known.people.set(c.address, c.extra.name);
    }
    for (const m of batch.messages ?? []) {
      if (m.conversation_address && m.conversation_name) {
        known.rooms.set(m.conversation_address, m.conversation_name);
      }
    }
    await nameAccount(batch, connection);

    const backfill = batch.history === true;
    const ctx: Ctx = { service, connection, known, now, backfill };
    const drafts: Draft<MessageEvent>[] = [];
    for (const m of batch.messages ?? []) {
      const [d] = readable(m, () => mapMessage(m, ctx));
      if (!d) continue;
      if (!backfill) await stampAbout(m, d, connection);
      drafts.push(d);
    }
    const revokes = batch.revokes ?? [];
    const deleted = await originals(revokes, connection);
    drafts.push(
      ...(batch.edits ?? []).flatMap((e) => readable(e, () => mapEdit(e, ctx))),
      ...revokes.flatMap((r) =>
        readable(r, () => mapRevoke(r, deleted.get(r.original_message_id), ctx))
      ),
      ...(batch.statuses ?? []).flatMap((s) => readable(s, () => mapStatus(s, ctx))),
      ...(batch.rooms ?? []).flatMap((r) => readable(r, () => mapRoom(r, ctx))),
      ...(deps.read ? await mapTyping(batch.typing ?? [], deps.read, ctx) : []),
    );
    const lines = await own(drafts, connection);
    await classify(lines);
    await recordDms(lines, connection);
    return lines;
  };

  const batch = async (session: string, said: BridgeBatch): Promise<void> => {
    const connection = said.organization_address;
    try {
      const drafts = await mapped(session, said, connection);
      if (drafts.length) await deps.publish(drafts); // one transaction: all of it, or none
      // the batch's own lines are rows by now, those a receipt speaks for among them
      for (const s of deps.read ? said.statuses ?? [] : []) {
        const covered = await mapCovered(s, deps.read!, { service, connection, now });
        if (covered.length) await deps.publish(covered);
      }
    } catch (err) {
      if (!(await removed(session, connection))) throw err;
    }
  };

  /** A word: what happened to the session, written on its row. The row is main's to make,
   *  when the sign-in lands, with whose the account is and what is heard of it, so a word
   *  for an account with no live row is taken and left. On a row, each records state,
   *  stamped `<state>_at` when the row moves to it — what the anchor reads to say a surface
   *  is down, and since when (§5). The gate stays open (history stays readable). An owned
   *  account that moves to `signed_out` tells its owner first, as `setState` does. A row with no
   *  name is given it when the session connects: at the sign-in it could not say yet. */
  const word = async (session: string, w: BridgeWord): Promise<void> => {
    const { address } = w;
    const state = Object.hasOwn(STATES, w.event) ? STATES[w.event] : undefined;
    if (state === undefined) {
      const { cause, count, from, to } = w.extra ?? {};
      console.warn(
        w.event === "gap"
          ? `[ingest] the bridge lost ${count ?? "some"} of ${address}'s lines ` +
            `(${cause ?? "no cause said"}), ${from ?? "?"} to ${to ?? "?"}`
          // the account itself is what it was, or the bridge is newer than this ingest
          : `[ingest] ${w.event}, says the bridge of ${address}`,
      );
    }
    if (!state || !deps.store) return;
    const prior = await deps.store.connection(service, address);
    if (!prior || prior.deletedAt) return;
    const moved = prior.extra?.state !== state;
    const at = now();
    const unnamed = state === "connected" && !prior.extra?.name;
    if (moved && state === "signed_out" && prior.agentId) {
      const which = w.id ?? `${prior.extra?.connected_at ?? ""}`;
      await deps.publish(signedOutLine({ service, address, agentId: prior.agentId }, at, which));
    }
    await deps.store.upsertConnections([{
      service,
      address,
      extra: {
        ...(unnamed ? await deps.self?.(session, address) : {}),
        state,
        ...(moved ? { [`${state}_at`]: at } : {}),
        ...(prior.extra?.error ? { error: null } : {}),
        organization_id: w.organization_id,
        ...w.extra,
      },
    }]);
  };

  const take = async ({ session, items }: BridgePage): Promise<void> => {
    for (const item of items) {
      if (!isItem(item)) {
        const { cursor, type, body } = (item ?? {}) as Partial<BridgeItem>;
        unread(`item ${cursor} of ${session}`, body, `it says ${type}, and not of whom or what`);
      } else if (item.type === "batch") await batch(session, legible(item.body, unread));
      else await word(session, item.body);
    }
  };

  /** Whether `bearer` is the one of every account these items name. Throws while it cannot be
   *  told: whose an account is stands on its row. */
  const theirs = async (bearer: string, items: unknown[]): Promise<boolean> => {
    const accounts = accountsOf(items);
    for (const account of accounts.length ? accounts : [undefined]) {
      // asked before the bearer is, which a landing in between would change
      const landed = account === undefined || !deps.store || await live(account);
      if (await deps.bearer(account) === bearer) continue;
      // said in the run log, where a poster nobody knows yet has no word: not which account
      if (!landed) throw new Error("its account is nobody's yet, as while a sign-in lands");
      return false;
    }
    return true;
  };

  const handler = async (req: Request): Promise<Response> => {
    if (req.method !== "POST") return text(405, "method not allowed");
    const bearer = req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    if (!bearer) return text(401, "unauthorized");
    let page: BridgePage;
    try {
      page = await req.json();
    } catch {
      return text(400, "invalid json");
    }
    if (!page?.session || !Array.isArray(page.items)) return text(400, "no page of a session");
    try {
      if (!(await theirs(bearer, page.items))) return text(401, "unauthorized");
      await take(page);
    } catch (err) {
      deps.onError?.(err);
      return text(503, "not taken yet: post it again");
    }
    return new Response(null, { status: 204 });
  };

  return { take, handler };
}

/** Say what cannot be read: by its ids alone, never its words. */
function unread(what: string, said: unknown, err: unknown): void {
  const { external_id, original_message_id, address } = (said ?? {}) as Record<string, unknown>;
  const id = external_id ?? original_message_id ?? address ?? "without an id";
  console.error(`[ingest] ${what}: ${id} cannot be read, and is let go:`, err);
}

/** What an entry of a batch maps to. One that cannot be read costs itself alone. */
function readable<D>(entry: unknown, map: () => D | D[] | null): D[] {
  try {
    const drafts = map();
    return drafts === null ? [] : Array.isArray(drafts) ? drafts : [drafts];
  } catch (err) {
    unread("a line", entry, err);
    return [];
  }
}

/** A batch of a self-only account: the lines of the chats it is heard in alone, and the
 *  deletes the platform names no chat of, which the row they are of places. The names the
 *  batch carries stay, the caches' to keep. */
async function heardOnly(
  batch: BridgeBatch,
  heard: (chat: string) => Promise<boolean>,
): Promise<BridgeBatch> {
  const { messages, statuses, edits, revokes, typing, rooms } = batch;
  const chats = new Set([
    ...[messages, statuses, edits, revokes, typing].flatMap((lines) =>
      (lines ?? []).map((l) => l.conversation_address)
    ),
    ...(rooms ?? []).map((r) => r.address),
  ]);
  for (const chat of chats) if (!chat || !(await heard(chat))) chats.delete(chat);
  const own = (c: { conversation_address?: string | null }) => chats.has(c.conversation_address);
  return {
    ...batch,
    messages: messages?.filter(own),
    statuses: statuses?.filter(own),
    edits: edits?.filter(own),
    revokes: revokes?.filter((r) => !r.conversation_address || own(r)),
    typing: typing?.filter(own),
    rooms: rooms?.filter((r) => chats.has(r.address)),
  };
}

/* ── mapping: bridge shapes → liquen drafts ──────────────────────────────────────────── */

/** A list's address, where the account's phone gathers what its owner sends to many. */
const isList = (address: string): boolean => address.endsWith("@broadcast");

/** The conversation an address is (§3), from its shape and what the line says of the room:
 *  a room is a jid (`…@g.us`) or a negative id, and one anybody opens by its handle is a
 *  `channel`; one to many is a `broadcast`; anything else is the person. */
export function kindOf(
  address: string,
  facts: RoomFacts = {},
): NonNullable<Conversation["kind"]> {
  if (facts.conversation_broadcast || isList(address) || address.endsWith("@newsletter")) {
    return "broadcast";
  }
  if (address.startsWith("-") || address.endsWith("@g.us")) {
    return facts.conversation_username ? "channel" : "group";
  }
  return "direct";
}

/** Where a line lands: its own chat, or for a list's message from somebody else the direct
 *  chat with its author. */
const placed = (address: string, sender: string | undefined, connection: string): string =>
  isList(address) && sender && sender !== connection ? sender : address;

/** How a linked room stands to this one, in the room vocabulary, by the wire's word. */
const LINKED: Readonly<Record<string, string>> = {
  parent_group: "community",
  sub_group: "sub",
  sibling_group: "sibling",
};

/** A text as the log keeps it: common markdown, whichever way its formatting came. */
const markdownOf = (c: { text?: string; entities?: BridgeEntity[] }): string =>
  c.entities?.length ? withMarkers(c.text ?? "", c.entities) : c.text ?? "";

/** A room's facts on the conversation, where the crowd rule reads and drops them. */
function factsOf(f: RoomFacts): Pick<Conversation, "members" | "admin"> {
  return {
    ...(typeof f.conversation_members === "number" ? { members: f.conversation_members } : {}),
    ...(typeof f.conversation_admin === "boolean" ? { admin: f.conversation_admin } : {}),
  };
}

/** The community a room belongs to, as the row keeps it. */
function communityOf(f: RoomFacts): { community?: string } {
  return f.conversation_community ? { community: f.conversation_community } : {};
}

/** A bridge's file kinds are already liquen's `MediaKind` vocabulary (both open-bsp's). */
const MEDIA = new Set<string>(["audio", "image", "video", "document", "sticker"]);

function partOf(c: BridgeContent): Part {
  const text = markdownOf(c);
  switch (c.type) {
    case "text":
      return { type: "text", kind: c.kind === "reaction" ? "reaction" : "text", text };
    case "file": {
      if (!c.file?.uri) throw new Error("a file that is nowhere");
      const { mime_type, uri, name, size, width, height } = c.file;
      const kind = (MEDIA.has(c.kind) ? c.kind : "document") as MediaKind;
      return {
        type: "file",
        kind,
        file: {
          mime_type,
          uri, // one the store keeps, or a link (`files.ts`)
          ...(name ? { name } : {}),
          ...(size !== undefined ? { size } : {}),
          ...(width && height ? { width, height } : {}),
        },
        ...(text ? { text } : {}), // caption
      };
    }
    case "data":
      return {
        type: "data",
        kind: c.kind,
        // a file there are no bytes of says what it was
        data: (c.data ?? c.file ?? null) as DataPart["data"],
        ...(text ? { text } : {}), // a caption, a bot's words over its buttons
      };
    default:
      throw new Error(`content of a type liquen does not know: ${c.type}`);
  }
}

/** A line's parts: what it says, its @names as people read them, and the choices a bot put
 *  under it, a part of their own beside it. */
function partsOf(c: BridgeContent, people: Map<string, string>): Part[] {
  const part = partOf(c);
  if (c.mentions?.length && part.type !== "data" && part.text) {
    part.text = nameMentionTokens(part.text, c.mentions, people);
  }
  const choices = c.interactive as DataPart["data"] | undefined;
  return [part, ...(choices ? [{ type: "data", kind: "interactive", data: choices } as Part] : [])];
}

/** What a message says once edited, as a message says it. A file that is nowhere is what it
 *  was. */
function editedContent({ file, text, entities, mentions, interactive }: BridgeEdit): BridgeContent {
  return {
    ...(!file
      ? { type: "text", kind: "text" }
      : file.uri
      ? { type: "file", kind: mediaKindOf(file.mime_type), file }
      : { type: "data", kind: "media_placeholder", file }),
    text,
    entities,
    mentions,
    interactive,
  };
}

/** The people a line names (§3), each by address and the name the wire says. */
function mentionsOf(mentions: BridgeMention[] | undefined): NonNullable<Payload["mentions"]> {
  return (mentions ?? [])
    .filter((m): m is { address: string; name?: string } => !!m.address)
    .map((m) => ({ address: m.address, ...(m.name ? { name: m.name } : {}) }));
}

/** What the message MEANS beyond its parts (§3 payload): the wire reference and the
 *  action. A quoted reply and a reaction both carry their target in `re_message_id`; the
 *  reaction's part names it a reaction, and openbsp's `data.action` (added/removed) is
 *  really the EVENT's action — lifted to `add`/`remove`, the data keeps {name, unicode}.
 *  With ref, action and mentions typed, a sidecar has nothing left to say. */
function payloadOf(service: string, c: BridgeContent, part: Part): Payload | undefined {
  const p: Payload = {};
  if (c.re_message_id) p.ref_external_id = externalIdOf(service, c.re_message_id);
  if (part.kind === "reaction") {
    // WhatsApp spells "un-react" as an empty reaction, so no glyph ⇒ remove — on both wire
    // shapes (data: openbsp, action rides data · text: legacy), whatever the label says
    if (part.type === "data" && part.data !== null) {
      const { action, ...glyph } = part.data as {
        action?: string;
        name?: string;
        unicode?: string;
      };
      p.action = action === "removed" || !(glyph.name || glyph.unicode) ? "remove" : "add";
      part.data = glyph as DataPart["data"];
    } else p.action = part.text ? "add" : "remove";
  } else if (p.ref_external_id) p.action = "reply";
  else if (c.forwarded) p.action = "forward";
  const mentioned = mentionsOf(c.mentions);
  if (mentioned.length) p.mentions = mentioned;
  return Object.keys(p).length ? p : undefined;
}

/** Name the inline mention tokens (§3): the wire writes `@<digits>`, we read `@<display>`
 *  — batch name, else the mention's own, else the digits, when nobody has named them yet.
 *  The exact mirror of outbound, where the agent writes `@Name` and the frontier encodes it
 *  back; identity is ours, wire namespace is the connector's. */
function nameMentionTokens(
  text: string,
  mentions: BridgeMention[],
  people: Map<string, string>,
): string {
  let out = text;
  for (const m of mentions) {
    if (!m.address) continue;
    const display = people.get(m.address) ?? m.name;
    if (display) out = out.replaceAll(`@${m.address}`, `@${display}`);
  }
  return out;
}

/** The delivery state a bridge status map amounts to: the FURTHEST stage present. The
 *  bridge's `sent` names what the dispatch stamp already said (`dispatched`) and moves
 *  nothing. */
function stateOf(status: Record<string, unknown>): DeliveryStatus | undefined {
  for (const key of ["failed", "played", "read", "delivered"] as const) {
    if (status[key] !== undefined) return key;
  }
  return undefined;
}

/** The SERVICE-NEUTRAL silencing marks (§3 extra, §5): a consumer skipping history or a
 *  muted chat reads the same keys across every connector. */
function marksOf(
  of: { muted?: boolean; archived?: boolean } & RoomFacts,
  backfill = false,
): Record<string, unknown> {
  return {
    ...(backfill ? { backfill: true } : {}),
    ...(of.muted ? { muted: true } : {}),
    ...(of.archived ? { archived: true } : {}),
    ...communityOf(of),
  };
}

const extraOf = (marks: Record<string, unknown>) =>
  Object.keys(marks).length ? { extra: marks } : {};

function mapMessage(m: BridgeMessage, ctx: Ctx): Draft<MessageEvent> {
  const { service, connection, known } = ctx;
  const parts = partsOf(m.content, known.people);
  if (!m.external_id || !m.conversation_address) throw new Error("no id or no chat");

  const sender = m.sender_address || undefined; // "" = the wire couldn't name the account side
  const address = placed(m.conversation_address, sender, connection);
  // sender.name is the SERVICE's display fact — what the account calls this person, nothing
  // of ours: identity resolution (who a grant binds) is the classifier's business (§3).
  // The row KEEPS the name, the account's own side included. That is the account's own
  // name, a true thing the log holds, searchable like any other; it is not an authorship
  // claim, since one account covers every device and every human behind it and the wire
  // cannot say who typed. WHO is the classifier's answer (`agent_id`), and only render
  // spends it — an own-side line wears `org` or its principal's mark and shows no sender at
  // all (§5). The log records; the window decides.
  const who = m.sender_name || (sender ? known.people.get(sender) : undefined);
  // the message's own names first, the batch caches after: a per-message name is a fact
  // the row keeps forever, while a cache only knows whoever has spoken since this process
  // started. A direct chat is its peer, so a line of theirs names it by its author: the
  // account's chat with itself too, which a bridge may leave unnamed.
  const name = (sender === address ? who : m.conversation_name) || known.rooms.get(address);
  const state = m.status ? stateOf(m.status) : undefined;
  const marks = {
    ...marksOf(m, ctx.backfill),
    // the name is the account's word for them, out of its address book (§3 sender_saved):
    // `contact`, where the name a person goes by is theirs to choose
    ...(who && m.sender_saved && who === m.sender_name ? { [SENDER_SAVED]: true } : {}),
  };
  const payload = payloadOf(service, m.content, parts[0]);

  return {
    ts: m.timestamp || ctx.now(),
    type: "message",
    envelope: {
      service,
      connection_address: connection,
      conversation: {
        address,
        kind: kindOf(address, m),
        ...(name ? { name } : {}),
        ...factsOf(m),
      },
      ...(sender
        ? {
          sender: { address: sender, ...(who ? { name: who } : {}) },
        }
        : {}),
      external_id: externalIdOf(service, m.external_id),
      ...(state ? { status: state } : {}),
    },
    parts,
    ...(payload ? { payload } : {}),
    ...extraOf(marks),
  };
}

/** An edit is its OWN event (§3): `action: "edit"` + the original's wire id in
 *  `ref_external_id`, parts carrying the new content as a message carries it: the file it
 *  has now when that changed too, its words the caption. The original row is never touched
 *  — sealed WUMs stay invariant, and the edit renders in a LATER one. Its identity is the
 *  edit's own id; a bridge that sends none gets a deterministic synthetic id so retries
 *  still dedupe. */
function mapEdit(e: BridgeEdit, ctx: Ctx): Draft<MessageEvent> {
  const { service, connection, known } = ctx;
  if (!e.original_message_id) throw new Error("an edit of no message");
  const ts = e.timestamp || ctx.now();
  const address = e.conversation_address &&
    placed(e.conversation_address, e.sender_address, connection);
  const mentioned = mentionsOf(e.mentions);
  const who = e.sender_address ? known.people.get(e.sender_address) : undefined;
  return {
    ts,
    type: "message",
    payload: {
      action: "edit",
      ref_external_id: externalIdOf(service, e.original_message_id),
      ...(mentioned.length ? { mentions: mentioned } : {}),
    },
    ...extraOf(marksOf(e, ctx.backfill)),
    envelope: {
      service,
      connection_address: connection,
      conversation: {
        address: address || "",
        ...(address ? { kind: kindOf(address, e) } : {}),
        ...(e.conversation_name ? { name: e.conversation_name } : {}),
        ...factsOf(e),
      },
      ...(e.sender_address
        ? { sender: { address: e.sender_address, ...(who ? { name: who } : {}) } }
        : {}),
      external_id: externalIdOf(
        service,
        e.external_id ?? `edit.${e.original_message_id}.${ts}`,
      ),
    },
    parts: partsOf(editedContent(e), known.people),
  };
}

/** A room change is the room's own line about it (§3): one `room` data part saying what
 *  moved — who joined or left and how, the admin seats, the subject it now wears and the one
 *  before, the about text, who may send or edit, the timer, a call, the account's own view
 *  of the chat — from whoever made the change, or, when nobody did it to them, the first who
 *  moved, since a line with no sender is the account speaking. The account's own arrival
 *  reads the same way, its own address among the joined. The subject a group is first seen
 *  with is no line: it rides the room's name. A line in a history batch is the view a chat
 *  had at linking, and is history like the rest of it. Its identity is the change itself,
 *  so a batch the bridge posts again merges. */
function mapRoom(r: BridgeRoom, ctx: Ctx): Draft<MessageEvent> | null {
  const { service, connection, known } = ctx;
  const person = (p: BridgePerson): RoomMember => {
    const name = p.name || known.people.get(p.address);
    return { address: p.address, ...(name ? { name } : {}) };
  };
  const people = (ps?: BridgePerson[]) => (ps ?? []).filter((p) => p.address).map(person);
  const links = (ls?: BridgeLink[]): RoomLink[] =>
    (ls ?? []).filter((l) => l.address).map((l) => ({
      address: l.address,
      ...(l.name ? { name: l.name } : {}),
      ...(l.type ? { as: LINKED[l.type] ?? l.type } : {}),
    }));
  const joined = people(r.joined);
  const left = people(r.left);
  const by = r.by?.address ? person(r.by) : undefined;
  // how they moved, said by who moved them: put in or taken out by someone else, or in by
  // the link; a member who moved themselves is the change's own author
  const moved = joined.length ? joined : left;
  const reason = r.reason === "invite"
    ? "link" as const
    : by && moved.length && !moved.some((p) => p.address === by.address)
    ? (joined.length ? "added" as const : "removed" as const)
    : undefined;
  const state = r.deleted
    ? "deleted" as const
    : r.suspended
    ? "suspended" as const
    : r.unsuspended
    ? "unsuspended" as const
    : r.created
    ? "created" as const
    : undefined;
  const part = roomPart({
    joined,
    left,
    ...(r.created ? {} : { reason }),
    promoted: people(r.promoted),
    demoted: people(r.demoted),
    name: (r.renamed || r.created) && r.name ? r.name : undefined,
    was: r.renamed && r.was !== r.name ? r.was : undefined,
    description: r.description,
    state,
    settings: {
      send: r.announce === undefined ? undefined : r.announce ? "admins" : "all",
      info: r.locked === undefined ? undefined : r.locked ? "admins" : "all",
      disappearing: r.disappearing,
      approval: r.approval,
    } as RoomChange["settings"],
    linked: links(r.linked),
    unlinked: links(r.unlinked),
    invite_link: r.invite_link === undefined ? undefined : "reset",
    link: r.invite_link,
    // the line in the room it left; the one in the room it took says nothing new
    moved: r.moved?.to ? { to: r.moved.to } : undefined,
    pinned: r.pinned,
    until: r.until,
    picture: r.picture,
    call: r.call,
    changed: r.unknown,
    view: r.view,
  });
  if (!r.address || !Object.keys(part.data).length) return null;
  const sender = by ?? joined[0] ?? left[0];
  const ts = r.timestamp || ctx.now();
  const name = r.name || known.rooms.get(r.address);
  const facts: RoomFacts = {
    conversation_members: r.members,
    conversation_admin: r.admin,
    conversation_community: r.community,
    conversation_broadcast: r.broadcast,
    conversation_username: r.username,
  };
  // who moved and the new subject read in the id as they always have; anything else the
  // line says, as a digest of it: two changes in one second differ, one posted twice not
  const { joined: _j, left: _l, name: renamed, was: _w, reason: _r, ...rest } = part.data;
  const change = [
    ...joined.map((p) => `+${p.address}`),
    ...left.map((p) => `-${p.address}`),
    ...(renamed ? [`=${renamed}`] : []),
    ...(r.message ? [`@${r.message}`] : []),
    ...(Object.keys(rest).length ? [`~${digest(JSON.stringify(rest))}`] : []),
  ].join("");
  return {
    ts,
    type: "message",
    envelope: {
      service,
      connection_address: connection,
      conversation: {
        address: r.address,
        kind: kindOf(r.address, facts),
        ...(name ? { name } : {}),
        ...factsOf(facts),
      },
      ...(sender ? { sender } : {}),
      external_id: externalIdOf(
        service,
        `room.${connection}.${r.address}.${ts}.${change}`,
      ),
    },
    parts: [part],
    // the message a pin is of, as a reaction names the one it lands on
    ...(r.message ? { payload: { ref_external_id: externalIdOf(service, r.message) } } : {}),
    ...extraOf(marksOf({ ...r, ...facts }, ctx.backfill)),
  };
}

/** A short, stable digest of a string (FNV-1a, 32 bits): the same text digests the same
 *  on every post. */
function digest(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

/** MERGE-ONLY draft: no `parts` key at all, so the upsert's `json_patch` finds an empty
 *  payload and leaves the stored parts untouched (an array in a patch REPLACES; absence
 *  is the no-op). With no such row in the log nothing is stored. */
function mergeOnly(
  ctx: Pick<Ctx, "service" | "connection">,
  externalId: string,
  ts: string,
  status: Lifecycle,
): Draft<MessageEvent> {
  return {
    ts,
    type: "message",
    envelope: {
      service: ctx.service,
      connection_address: ctx.connection,
      conversation: { address: "" },
      external_id: externalId,
    },
    status,
  } as unknown as Draft<MessageEvent>; // partless by design — see above
}

/** A revoke marks, never deletes — two drafts (§3): the delete EVENT (`action: "delete"`,
 *  empty parts, the original in ref_external_id — what a later WUM renders), and the
 *  merge-only `status.deleted_at` stamp on the original row (the lifecycle fact; the
 *  content itself survives, auditable). `row` is the original where the log holds it: the
 *  delete lands in its conversation, which the platform may not have named, and takes its
 *  quiet. */
function mapRevoke(
  r: BridgeRevoke,
  row: MessageEvent | undefined,
  ctx: Ctx,
): Draft<MessageEvent>[] {
  const { service, connection } = ctx;
  if (!r.original_message_id) throw new Error("a delete of no message");
  const ts = r.timestamp || ctx.now();
  const named = r.conversation_address || undefined;
  const address = row?.envelope.conversation.address ||
    (named && placed(named, r.sender_address, connection));
  const original = externalIdOf(service, r.original_message_id);
  const stamp = mergeOnly(ctx, original, ts, { state: "deleted", deleted_at: ts });
  // of a message the log does not hold, in a chat nobody names: a line has nowhere to go
  if (!address) return [stamp];
  const kind = row?.envelope.conversation.kind ?? kindOf(address);
  const quiet = Object.fromEntries(
    ["muted", "archived", "crowded", "community"]
      .flatMap((k) => row?.extra?.[k] !== undefined ? [[k, row.extra[k]]] : []),
  );
  return [
    {
      ts,
      type: "message",
      payload: { action: "delete", ref_external_id: original },
      envelope: {
        service,
        connection_address: connection,
        conversation: { address, kind },
        ...(r.sender_address ? { sender: { address: r.sender_address } } : {}),
        external_id: externalIdOf(
          service,
          r.external_id ?? `del.${r.original_message_id}.${ts}`,
        ),
      },
      parts: [],
      ...extraOf(quiet),
    },
    stamp,
  ];
}

/** Delivery/read/played receipts → the row's `status` lifecycle (§3): `state` takes the
 *  furthest stage, and every stage present lands on its own stamp (`delivered_at`,
 *  `read_at`, `played_at`, `failed_at`) — scalars in a direct chat, and in groups
 *  per-participant maps that `json_patch` accumulates reader by reader. */
function lifecycleOf(status: BridgeStatus["status"]): Lifecycle {
  const st: Lifecycle = {};
  const state = stateOf(status);
  if (state) st.state = state;
  if (status.failed !== undefined) st.failed_at = String(status.failed);
  if (status.delivered !== undefined) {
    st.delivered_at = status.delivered as Lifecycle["delivered_at"];
  }
  if (status.read !== undefined) st.read_at = status.read as Lifecycle["read_at"];
  if (status.played !== undefined) st.played_at = status.played as Lifecycle["played_at"];
  return st;
}

/** A receipt, on the message it names. */
function mapStatus(s: BridgeStatus, ctx: Ctx): Draft<MessageEvent> {
  if (!s.external_id) throw new Error("a receipt of no message");
  return mergeOnly(
    ctx,
    externalIdOf(ctx.service, s.external_id),
    ctx.now(),
    lifecycleOf(s.status),
  );
}

/** How many rows a receipt reaches back at a time. */
const COVERED_PAGE = 100;

/** Whether a row says already that whoever read it now did. */
const readBy = (held: Lifecycle["read_at"], now: NonNullable<Lifecycle["read_at"]>): boolean =>
  typeof now === "string"
    ? held !== undefined
    : typeof held === "object" && Object.keys(now).every((who) => held[who] !== undefined);

/** What a receipt that speaks for its chat (`up_to`) says of the lines before the one it
 *  names: read too, each on its own row, those of the side that was read. It goes back a
 *  page at a time, to one an earlier receipt reached, which spoke for all behind it. A
 *  deleted line stays deleted. Off the log and in its order, so where the log does not hold
 *  the message it names there is nothing to go back from. */
async function mapCovered(
  s: BridgeStatus,
  read: Reader["read"],
  ctx: Pick<Ctx, "service" | "connection" | "now">,
): Promise<Draft<MessageEvent>[]> {
  if (!s?.up_to || !s.external_id || !s.status?.read) return [];
  const { service, connection } = ctx;
  const status = lifecycleOf(s.status);
  const at = status.read_at!;
  const ours = s.by !== connection; // the account's lines, unless it is the account that read
  const drafts: Draft<MessageEvent>[] = [];
  let [from] = await read({ externalId: externalIdOf(service, s.external_id), limit: 1 });
  while (from) {
    const rows = await read({
      service,
      connection,
      conversation: from.envelope.conversation.address,
      types: ["message"],
      beforeId: from.id,
      limit: COVERED_PAGE,
    });
    const side = rows.filter(({ envelope: { external_id, sender }, status }) =>
      external_id && !status?.deleted_at &&
      (!sender || sender.address === connection) === ours
    );
    const unread = side.filter((e) => !readBy(e.status?.read_at, at));
    for (const e of unread) {
      drafts.push(mergeOnly(ctx, e.envelope.external_id!, ctx.now(), status));
    }
    if (rows.length < COVERED_PAGE || unread.length < side.length) break;
    from = rows[0];
  }
  return drafts;
}

/** How many of a conversation's newest rows a typing state reads for the writer's stamp:
 *  one further back has long gone stale. */
const TYPING_REACH = 50;

/** Typing states → merges of `status.typing` (§3). A writer's stamp rides the conversation's
 *  newest row and leaves the row that held it before, so one row holds it; a stop takes it
 *  off. A batch's last word for a writer is the one that lands. */
async function mapTyping(
  typing: BridgeTyping[],
  read: Reader["read"],
  ctx: Ctx,
): Promise<Draft<MessageEvent>[]> {
  const last = new Map<string, BridgeTyping>();
  for (const t of typing) {
    readable(t, () => {
      if (!t.conversation_address || !t.sender_address) throw new Error("no chat or no writer");
      last.set(`${t.conversation_address}\u0000${t.sender_address}`, t);
      return null;
    });
  }
  const drafts: Draft<MessageEvent>[] = [];
  for (const t of last.values()) {
    const rows = (await read({
      service: ctx.service,
      connection: ctx.connection,
      conversation: t.conversation_address,
      types: ["message"],
      limit: TYPING_REACH,
    })).filter((e) => e.envelope.external_id);
    const newest = rows.at(-1);
    if (!newest) continue;
    const merge = (e: (typeof rows)[number], value: string | null) =>
      drafts.push(
        mergeOnly(
          ctx,
          e.envelope.external_id!,
          ctx.now(),
          { typing: { [t.sender_address]: value } } as Lifecycle,
        ),
      );
    for (const e of rows) {
      const held = e.status?.typing?.[t.sender_address] !== undefined;
      if (held && (t.state === "paused" || e !== newest)) merge(e, null);
    }
    if (t.state === "composing") merge(newest, t.timestamp);
  }
  return drafts;
}

function text(status: number, message: string): Response {
  return new Response(message, { status, headers: { "content-type": "text/plain" } });
}
