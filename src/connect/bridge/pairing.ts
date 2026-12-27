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
 * The row is this write's alone: it says whose the account is and whether it is kept to its
 * chat with itself, so nothing of the account lands before it does. The bridge's words move
 * its state once it stands, and what the bridge says first waits there until it is.
 */

import { basename } from "node:path";
import type { TicketRow } from "../../store/credentials.ts";
import { GRANT_NOTES, SELF_ONLY } from "../../store/connections.ts";
import type { ConnectorSpec } from "../../config.ts";
import type { Draft, MessageEvent } from "../../types.ts";
import { DispatchError } from "../errors.ts";
import { linked } from "../health.ts";
import { heardUntil, historySince } from "../history.ts";
import { noSelfShared } from "../self.ts";
import { digits, type FlowCtx, type Gate, type SignInLog } from "../signin.ts";
import { answerOf, capabilitiesOf, sessionPath } from "./call.ts";
import { type Bridge, bridgeReach } from "./child.ts";
import { type BridgeConfig, bridgeConfig, ingestUrlOf } from "./config.ts";
import type { BridgeKind } from "./kind.ts";
import { endSession, hear } from "./session.ts";

/** How long a pairing stays open: the bridge's own bound. */
export const PAIRING_TTL_MS = 10 * 60_000;
/** How often the bridge is asked whether the phone has answered. */
const POLL_MS = 1_000;

/** Where a sign-in happens: which bridge, and the org whose bridge it is. */
export interface Door {
  kind: BridgeKind;
  bridge: Bridge;
  root: string;
  cfg: BridgeConfig;
  edgePort: number;
  log: SignInLog;
}

/** The door of `kind`'s sign-ins, as the org states its bridge now. */
export async function doorOf(
  kind: BridgeKind,
  spec: ConnectorSpec,
  { root, creds, log, edge }: Pick<FlowCtx, "root" | "creds" | "log" | "edge">,
): Promise<Door> {
  const cfg = await bridgeConfig(root, spec);
  const bridge = await bridgeReach(kind, `${root}/data`, creds)(cfg.bridgeUrl);
  return { kind, bridge, root, cfg, edgePort: edge.port, log };
}

/** The bridge's tenant for this org: the one it states, else its folder's name. */
export const tenantOf = (root: string, cfg: Pick<BridgeConfig, "organizationId">): string =>
  cfg.organizationId ?? basename(root);

/** Whose account signs in, and how much of it is heard. */
export interface Asked {
  /** The member whose account it is. Absent: the org's own, which an agent whose declared
   *  phone it is speaks through, steered by the roster. */
  agent?: string;
  /** Kept to its chat with itself, its owner's to steer from (§4). */
  self: boolean;
  /** The number a pairing by phone is for. */
  phone?: string;
}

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

/** The account a pairing will most likely land as, where a number names it: the one it is
 *  for, else the phone on its agent's row, else the one account of the service its agent
 *  owns. */
async function guessed({ kind, log }: Door, { agent, phone }: Asked): Promise<string | undefined> {
  if (phone) return digits(phone);
  if (!agent) return undefined;
  const declared = (await log.agents()).find((a) => a.agentId === agent)?.phone;
  if (declared) return digits(declared);
  const own = (await log.connections()).filter((c) =>
    c.service === kind.service && c.agentId === agent
  );
  return own.length === 1 ? own[0].address : undefined;
}

/** Where the history a sign-in at `at` imports begins (`connect/history.ts`): where the
 *  listening stopped on `account`, no further back than `historyDays`; undefined for none. */
async function historyFrom(
  { kind, cfg, log }: Door,
  account: string | undefined,
  at: string,
): Promise<string | undefined> {
  if (cfg.historyDays === 0) return undefined;
  const heard = account ? await heardUntil(log, kind.service, account, at) : undefined;
  return historySince(at, cfg.historyDays, heard);
}

/** Open a pairing. It asks for the history the platform may hand over with it, which is
 *  what the log is missing of the account it will most likely land as: the whole window
 *  when nothing says which that is, and none for an account kept to its chat with itself. */
export async function openPairing(door: Door, asked: Asked): Promise<Pairing> {
  const { kind, bridge, cfg } = door;
  await capabilitiesOf(bridge, kind);
  const since = asked.self
    ? undefined
    : await historyFrom(door, await guessed(door, asked), new Date().toISOString());
  return await answerOf<Pairing>(bridge, "POST", "/sessions", {
    owner: tenantOf(door.root, cfg),
    ...(asked.phone ? { phone_number: digits(asked.phone) } : {}),
    delivery: cfg.delivery,
    ...(cfg.delivery === "push"
      ? { webhook_url: ingestUrlOf(kind.service, cfg, door.edgePort) }
      : {}),
    ...(since ? { history_since: since } : { no_history: true }),
  });
}

/** A pairing as it stands. */
export const pairingOf = ({ bridge }: Pick<Door, "bridge">, id: string): Promise<Pairing> =>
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
  { signal, pollMs = POLL_MS }: { signal?: AbortSignal; pollMs?: number } = {},
): Promise<Paired> {
  let at = opened;
  let wrong = false;
  while (true) {
    signal?.throwIfAborted();
    if (at.status === "paired" && at.address) {
      const { address, phone, session = address } = at;
      return { address, session, ...(phone ? { phone } : {}) };
    }
    if (at.status === "needs_code" || at.status === "needs_password") {
      const step = at.status === "needs_code" ? "code" : "password";
      if (!person.give) throw new Error(`the platform asks for a ${step}, and none can be given`);
      const given = await person.give(step, wrong);
      try {
        const path = `/sessions/pending/${encodeURIComponent(at.pairing)}`;
        at = await answerOf<Pairing>(door.bridge, "POST", path, { [step]: given });
        wrong = false;
      } catch (err) {
        // a wrong one leaves the pairing where it was
        wrong = err instanceof DispatchError && err.code === 422;
        if (!wrong) throw err;
      }
      continue;
    }
    if (at.status !== "pending") {
      throw new Error(`pairing failed: ${at.error ?? at.reason ?? at.status}`);
    }
    await person.show?.(at);
    await new Promise((r) => setTimeout(r, pollMs));
    at = await pairingOf(door, at.pairing);
  }
}

/** The account as the platform calls it; nothing when it is not said now, since its own
 *  messages will name it. */
async function selfOf(
  bridge: Bridge,
  session: string,
): Promise<{ name?: string; username?: string }> {
  try {
    const { name, username } = await answerOf<{ name?: string; username?: string }>(
      bridge,
      "GET",
      `${sessionPath(session)}/people/self`,
    );
    return { ...(name ? { name } : {}), ...(username ? { username } : {}) };
  } catch {
    return {};
  }
}

/** An account that is in, written: its session's rule, the anchor row, the owner's
 *  membership, the note. Each sign-in says anew whether the account is kept to its chat
 *  with itself. `opened` is when the pairing was: what the log heard of the account by then
 *  is where its history begins. Answers the account as a person knows it. */
export async function land(
  door: Door,
  { address, session }: Paired,
  { agent, self }: Asked,
  opened: string,
): Promise<string> {
  const { kind, bridge, root, cfg, log } = door;
  const { service, label } = kind;
  if (self && !agent) throw noSelfShared();
  const { history } = await capabilitiesOf(bridge, kind);
  const named = await selfOf(bridge, session);
  // what the pairing does not bring by itself is read after it (`history.ts`)
  const since = self || history?.at_pairing !== false
    ? undefined
    : await historyFrom(door, address, opened);
  await hear(bridge, session, self);
  const now = new Date().toISOString();
  await log.upsertConnections([{
    service,
    address,
    // a shared account's credential is its bridge session, and the key says the org holds one
    ...(agent ? { agentId: agent } : { credentialKey: `${service}:${address}` }),
    extra: {
      ...linked(now),
      ...named,
      session,
      organization_id: tenantOf(root, cfg),
      delivery: cfg.delivery,
      ...(agent ? { mirrors: { self: address } } : {}),
      [SELF_ONLY]: self ? true : null,
      history: since ? { since, until: now } : null,
    },
  }]);
  if (agent) {
    await log.upsertMemberships([
      { service, connection: address, conversation: GRANT_NOTES, agentId: agent },
    ]);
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
      text: `${label} connected: ${who} → ${agent ?? "the org"}` +
        (self ? ", its chat with itself alone" : ""),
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
  { ticket, extra }: TicketRow,
  gate: Gate,
  opened: string,
): Promise<{ who: string } | { refused: string }> {
  const { address, phone } = paired;
  const verdict = await gate.judge(ticket, { address, ...(phone ? { phone } : {}) });
  if ("refused" in verdict) {
    await dropped(door, paired).catch((err) =>
      console.error(`[sign-in] ${address} was refused, and its session stands:`, err)
    );
    return verdict;
  }
  try {
    const who = await land(door, paired, { ...verdict, self: extra.self === true }, opened);
    await gate.landed(ticket, address);
    return { who };
  } catch (err) {
    const refused = err instanceof Error ? err.message : String(err);
    await gate.failed(ticket, refused);
    return { refused };
  }
}

/** An account that paired and is not to be connected: its session ended, unless it is the
 *  one a connection of the org stands on, which the pairing renewed and left as it was. */
async function dropped(
  { kind, bridge, log }: Door,
  { address, session }: Paired,
): Promise<void> {
  const held = (await log.connections()).some((r) =>
    r.service === kind.service && r.address === address
  );
  if (!held) await endSession(bridge, session);
}
