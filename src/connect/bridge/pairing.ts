/**
 * connect/bridge/pairing.ts — a sign-in through a bridge: the pairing, followed until the
 * account is in, and the map it writes. The same for every bridge, and for every door that
 * holds one: main, for a code said to the person or a page they type into, and a terminal.
 *
 * The bridge owns the account's keys; liquen's only credential is the bridge's bearer
 * (`child.ts`). `POST /sessions` opens a pairing, with where the account's traffic goes and
 * the history it asks for. What the person does next is the platform's to say: scan a QR
 * that rotates, type a code on the phone, or give back the code and the password the
 * platform asks for. `follow` goes through those steps with whoever holds the person's
 * attention.
 *
 *   paired → the session's rule: which of the account's chats it hears (`hear`)
 *          → connections: ONE row at the account's address, the anchor every event carries.
 *            Owned by the member whose account it is, with their chat with themselves as
 *            `mirrors.self`; or shared, owned by nobody and read by every agent
 *          → membership: the `connect` conversation, so the note reaches the owner
 *          → the log: the grant crosses the frontier as an event (§4)
 *
 * The row is this write's alone: it says whose the account is and how it is connected
 * (`mode.ts`), so nothing of the account lands before it does. The bridge's words move
 * its state once it stands, and what the bridge says first waits there until it is.
 */

import { basename } from "node:path";
import type { TicketRow } from "../../store/credentials.ts";
import { GRANT_NOTES, type Mode, modeOf } from "../../store/connections.ts";
import type { ConnectorSpec } from "../../config.ts";
import type { Draft, MessageEvent } from "../../types.ts";
import { DispatchError } from "../errors.ts";
import { linked } from "../health.ts";
import { heardUntil, historySince } from "../history.ts";
import { connectAs, modeFor, modeWords } from "../mode.ts";
import { digits, type FlowCtx, type Gate, type SignInLog } from "../signin.ts";
import { refused } from "./again.ts";
import { answerOf, type Capabilities, serves, speaking, Unsupported } from "./call.ts";
import { type Bridge, bridgeReach } from "./child.ts";
import { type BridgeConfig, bridgeConfig, ingestUrlOf } from "./config.ts";
import type { BridgeKind } from "./kind.ts";
import { endSession, hear, ruleOf, selfOf } from "./session.ts";

/** How long a pairing stays open: the bridge's own bound. */
export const PAIRING_TTL_MS = 10 * 60_000;
/** How often the bridge is asked whether the phone has answered. */
const POLL_MS = 1_000;
/** How long it may go on failing to say, with the person waiting: the pairing is open still. */
const UNSAID_MS = 60_000;

/** Where a sign-in happens: which bridge, and the org whose bridge it is. */
export interface Door {
  kind: BridgeKind;
  bridge: Bridge;
  root: string;
  cfg: BridgeConfig;
  edgePort: number;
  log: SignInLog;
}

/** The door of a sign-in of `agentId`'s account to `kind`'s bridge, undefined for one nobody
 *  owns, as the org states its bridge now. */
export async function doorOf(
  kind: BridgeKind,
  spec: ConnectorSpec,
  { root, creds, log, edge }: Pick<FlowCtx, "root" | "creds" | "log" | "edge">,
  agentId: string | undefined,
): Promise<Door> {
  const cfg = await bridgeConfig(root, spec);
  const bridge = await bridgeReach(kind, `${root}/data`, creds)(cfg.bridgeUrl, agentId);
  return { kind, bridge, root, cfg, edgePort: edge.port, log };
}

/** The bridge's tenant for this org: the one it states, else its folder's name. */
export const tenantOf = (root: string, cfg: Pick<BridgeConfig, "organizationId">): string =>
  cfg.organizationId ?? basename(root);

/** Whose account signs in, and how it is connected. */
export interface Asked {
  /** The member whose account it is. Absent: the org's own, which an agent whose declared
   *  phone it is speaks through, steered by the roster. */
  agent?: string;
  /** Absent: as the account's row says (`mode.ts`). */
  mode?: Mode;
  /** The number a pairing by phone is for. */
  phone?: string;
}

/** Whether a session hears its chat with itself and no other. A shared account in `self` hears
 *  every chat, since a member may write from any: the ingest keeps theirs (`ingest.ts`). */
const itselfAlone = (mode: Mode, agent: string | undefined): boolean =>
  mode === "self" && agent !== undefined;

/** A pairing as the bridge answers it. */
export interface Pairing {
  pairing: string;
  status: "pending" | "needs_code" | "needs_password" | "paired" | "error";
  /** A QR to scan, which rotates. */
  qr_code?: string;
  /** A code to type on the phone. */
  pairing_code?: string;
  /** Once paired: the account's address, its phone, and the name its session goes by. */
  address?: string;
  phone?: string;
  session?: string;
  reason?: string;
  error?: string;
}

/** The account a pairing will most likely land as: the standing one with the number it is for,
 *  or with the one on its agent's row, else the number itself, which is what WhatsApp calls an
 *  account; with no number, the one account of the service its agent owns. */
async function guessed({ kind, log }: Door, { agent, phone }: Asked): Promise<string | undefined> {
  const number = phone ?? (agent && (await log.agents()).find((a) => a.agentId === agent)?.phone);
  if (!number && !agent) return undefined;
  const standing = (await log.connections()).filter((c) => c.service === kind.service);
  if (number) {
    const its = standing.find((c) => (c.extra?.phone ?? c.address) === digits(number));
    return its?.address ?? digits(number);
  }
  const own = standing.filter((c) => c.agentId === agent);
  return own.length === 1 ? own[0].address : undefined;
}

/** Where the history a sign-in at `at` imports begins (`connect/history.ts`): where the
 *  listening stopped on `account`, which is where the history an earlier sign-in asked for
 *  begins if that is before, and no further back than `historyDays`; undefined for none.
 *  Nobody says when all a pairing brings is in, so what one asked for stays owed
 *  (`extra.history`) until the account is removed. */
async function historyFrom(
  { kind: { service }, cfg, log }: Door,
  account: string | undefined,
  at: string,
): Promise<string | undefined> {
  if (cfg.historyDays === 0) return undefined;
  const heard = account ? await heardUntil(log, service, account, at) : undefined;
  const row = account ? await log.connection(service, account) : undefined;
  const owed = row?.deletedAt ? undefined : row?.extra?.history as { since: string } | undefined;
  const stopped = heard && owed && owed.since < heard ? owed.since : heard;
  return historySince(at, cfg.historyDays, stopped);
}

/** The history a pairing asks for: what the log is missing of the account it will most likely
 *  land as, the whole window when nothing says which that is, and none for an account connected
 *  to steer from alone. A bridge whose pairings bring none is asked for nothing. */
async function historyAsked(
  door: Door,
  asked: Asked,
  can: Capabilities,
): Promise<Record<string, unknown>> {
  if (!can.history?.at_pairing) return {};
  const { kind, log } = door;
  const account = await guessed(door, asked);
  const how = { service: kind.service, agent: asked.agent, address: account };
  const since = await modeFor(log, how, asked.mode) === "self"
    ? undefined
    : await historyFrom(door, account, new Date().toISOString());
  return since ? { history_since: since } : { no_history: true };
}

/** Open a pairing. */
export async function openPairing(door: Door, asked: Asked): Promise<Pairing> {
  const { kind, bridge, cfg } = door;
  const can = await speaking(bridge, kind);
  const body = {
    owner: tenantOf(door.root, cfg),
    ...(asked.phone ? { phone_number: digits(asked.phone) } : {}),
    delivery: cfg.delivery,
    ...(cfg.delivery === "push"
      ? { webhook_url: ingestUrlOf(kind.service, cfg, door.edgePort) }
      : {}),
    ...await historyAsked(door, asked, can),
    // a rule takes hold from the account's first line, before its row is there to say it. A
    // sign-in that names no mode names none: what the bridge keeps for the account stands
    ...(asked.mode && serves(can, "filter")
      ? { filter: ruleOf(itselfAlone(asked.mode, asked.agent)) }
      : {}),
  };
  const needs = `delivery.${cfg.delivery}`;
  return await answerOf<Pairing>(bridge, "POST", "/sessions", body, { needs });
}

/** A pairing as it stands. */
const pairingOf = ({ bridge }: Pick<Door, "bridge">, id: string): Promise<Pairing> =>
  answerOf<Pairing>(bridge, "GET", `/sessions/pending/${encodeURIComponent(id)}`);

/** What a pairing may ask the person for. */
export type Step = "code" | "password";

/** Whoever holds the person's attention. */
export interface Person {
  /** What the pairing shows now: a QR, a code to type on the phone. */
  show?: (pairing: Pairing) => void | Promise<void>;
  /** What the platform asks for, `wrong` when the last one was. */
  give?: (step: Step, wrong: boolean) => Promise<string>;
}

/** An account that is in. */
export interface Paired {
  address: string;
  session: string;
  phone?: string;
}

/** Go through a pairing's steps until the account is in. Throws why it is not. */
export async function follow(
  door: Pick<Door, "bridge">,
  opened: Pairing,
  person: Person,
  { signal, pollMs = POLL_MS, now = () => performance.now() }: {
    signal?: AbortSignal;
    pollMs?: number;
    now?: () => number;
  } = {},
): Promise<Paired> {
  let at = opened;
  let wrong = false;
  let unsaid: number | undefined; // since when the bridge has failed to say how it stands
  while (true) {
    if (at.status === "paired" && at.address) {
      const { address, phone, session = address } = at;
      return { address, session, ...(phone ? { phone } : {}) };
    }
    signal?.throwIfAborted(); // one that is in is answered all the same: it has a session
    if (at.status === "needs_code" || at.status === "needs_password") {
      const step = at.status === "needs_code" ? "code" : "password";
      if (!person.give) throw new Error(`the platform asks for a ${step}, and none can be given`);
      const given = await person.give(step, wrong);
      try {
        const path = `/sessions/pending/${encodeURIComponent(at.pairing)}`;
        const needs = `pairing.steps.${step}`;
        at = await answerOf<Pairing>(door.bridge, "POST", path, { [step]: given }, { needs });
        wrong = false;
      } catch (err) {
        // a wrong one leaves the pairing where it was
        wrong = err instanceof DispatchError && err.code === 422 && !(err instanceof Unsupported);
        if (!wrong) throw err;
      }
      continue;
    }
    if (at.status !== "pending") {
      throw new Error(`pairing failed: ${at.error ?? at.reason ?? at.status}`);
    }
    await person.show?.(at);
    await new Promise((r) => setTimeout(r, pollMs));
    try {
      at = await pairingOf(door, at.pairing);
      unsaid = undefined;
    } catch (err) {
      unsaid ??= now();
      if (refused(err) || now() - unsaid >= UNSAID_MS) throw err;
    }
  }
}

/** An account that is in, written: its session's rule, the anchor row, the owner's
 *  membership, its name, the note. `opened` is when the pairing was: what the log heard of
 *  the account by then is where its history begins. Answers the account as a person knows it.
 *  One that cannot be written is dropped. */
export const land = (
  door: Door,
  paired: Paired,
  asked: Asked,
  opened: string,
): Promise<string> => orDropped(door, paired, () => written(door, paired, asked, opened));

async function written(
  door: Door,
  { address, session, phone: said }: Paired,
  { agent, mode: asked, phone: given }: Asked,
  opened: string,
): Promise<string> {
  const { kind, bridge, root, cfg, log } = door;
  const { service, label } = kind;
  const phone = said ?? given;
  const mode = await modeFor(log, { service, agent, address }, asked);
  const since = mode === "self" || !(await speaking(bridge, kind)).history?.at_pairing
    ? undefined
    : await historyFrom(door, address, opened);
  await hear(bridge, session, itselfAlone(mode, agent));
  const removed = (await log.connection(service, address))?.deletedAt !== undefined;
  const now = new Date().toISOString();
  await connectAs(log, {
    service,
    address,
    // a shared account's credential is its bridge session, and the key says the org holds one
    ...(agent ? { agentId: agent } : { credentialKey: `${service}:${address}` }),
    extra: {
      ...linked(now),
      session,
      ...(phone ? { phone: digits(phone) } : {}),
      organization_id: tenantOf(root, cfg),
      delivery: cfg.delivery,
      ...(agent ? { mirrors: { self: address } } : {}),
      // one that imports none leaves what an earlier one is owed (`historyFrom`), save to an
      // account removed since
      ...(since ? { history: { since } } : removed ? { history: null } : {}),
    },
  }, mode);
  if (agent) {
    await log.upsertMemberships([
      { service, connection: address, conversation: GRANT_NOTES, agentId: agent },
    ]);
  }
  // asked once the row stands: a session still connecting cannot say, and the word that it is
  // connected, which asks again (`ingest.ts`), has a row to write by then
  const named = await selfOf(bridge, session);
  if (Object.keys(named).length) {
    await log.upsertConnections([{ service, address, extra: named }]);
  }
  const name = named.username ? `@${named.username}` : named.name;
  const who = name ? `${name} (${address})` : address;
  const note: Draft<MessageEvent> = {
    ts: now,
    type: "message",
    envelope: {
      service,
      connection_address: address,
      conversation: { address: GRANT_NOTES },
      sender: { address: grantSender(service) },
    },
    parts: [{
      type: "text",
      kind: "text",
      text: `${label} connected: ${who} → ${agent ?? "the org"}${modeWords(mode, agent)}`,
    }],
  };
  await log.publish(note);
  return who;
}

/** The address a service's door signs its grant note with: the line that says an account
 *  was signed in. */
export const grantSender = (service: string): string => `${service}-connect`;

/** The end of a sign-in main holds: the ticket judges the account that is in, and it lands,
 *  or is refused with the sentence that says why, already told. */
export async function settle(
  door: Door,
  paired: Paired,
  { ticket }: TicketRow,
  gate: Gate,
  opened: string,
): Promise<{ who: string } | { refused: string }> {
  const { address, phone } = paired;
  try {
    const verdict = await orDropped(
      door,
      paired,
      () => gate.judge(ticket, { address, ...(phone ? { phone } : {}) }),
    );
    if ("refused" in verdict) {
      await dropped(door, paired);
      return verdict;
    }
    const who = await land(door, paired, verdict, opened);
    await gate.landed(ticket, address);
    return { who };
  } catch (err) {
    const refused = err instanceof Error ? err.message : String(err);
    await gate.failed(ticket, refused);
    return { refused };
  }
}

/** What is done with an account that is in, which is dropped when it cannot be. */
async function orDropped<T>(door: Door, paired: Paired, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    await dropped(door, paired);
    throw err;
  }
}

/** An account that paired and is not to be connected: its session ended, so none stands that
 *  nobody owns. The one a connection of the org stands on is renewed by the pairing and goes
 *  on, hearing what its row says, whatever the pairing named. */
export async function dropped(
  { kind, bridge, log }: Door,
  { address, session }: Paired,
): Promise<void> {
  try {
    const held = (await log.connections()).find((r) =>
      r.service === kind.service && r.address === address
    );
    if (held) await hear(bridge, session, itselfAlone(modeOf(held), held.agentId));
    else await endSession(bridge, session);
  } catch (err) {
    console.error(`[sign-in] ${address} is not connected, and its session stands:`, err);
  }
}
