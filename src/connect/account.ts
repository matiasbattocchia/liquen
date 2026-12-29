/**
 * connect/account.ts — an account connected by a program (§4): a connector that provisions
 * the org's agents gives one its WhatsApp or Telegram account with no person there.
 *
 * It lands as every sign-in through a bridge does (`bridge/pairing.ts`), and nobody can be
 * asked for a scan or a code, so the bridge has to hold the account already and answer the
 * pairing `paired` at once: a gateway to accounts signed in elsewhere. Each agent goes there
 * on its own key (`bridge/child.ts`), or on the org's.
 *
 * Both ends may be said again: an account that stands as it is asked for is left as it is,
 * and one that is gone is ended already. So a connector says what should be at every start
 * and at every change, and keeps no word of its own of what it did.
 */

import { readConfig } from "../org.ts";
import { moved, reconcile } from "../reload.ts";
import { type ConnectionRow, type Mode, modeOf } from "../store/connections.ts";
import type { Credentials } from "../store/credentials.ts";
import type { Log } from "../store/log.ts";
import { bridgeKey } from "./bridge/child.ts";
import { bridgeSpec } from "./bridge/config.ts";
import type { BridgeKind } from "./bridge/kind.ts";
import { dropped, follow, land, openPairing } from "./bridge/pairing.ts";
import { sessionOf } from "./bridge/session.ts";
import { doorway } from "./bridge/signin.ts";
import { BRIDGES } from "./bridges.ts";
import { declared, enabled } from "./declare.ts";
import { modeRefused } from "./mode.ts";
import { takeBack } from "./remove.ts";
import { digits } from "./signin.ts";

/** The org an account is connected in, by the handles its connector holds. */
export interface AccountDeps {
  root: string;
  log: Log;
  creds: Credentials;
}

/** An agent's account, and how it is connected. */
export interface Account {
  /** `whatsapp` or `telegram`. */
  service: string;
  /** Whose it is: an agent on the roster. */
  agent: string;
  /** Its number, country code included. */
  phone: string;
  mode: Mode;
  /** The agent's own key to the bridge, kept in the vault as `<service>:bridge:<agent>`:
   *  every account of its on the service is spoken about on it from the next call on. It
   *  leaves the vault with the agent. Absent: the one kept, else the org's. */
  key?: string;
}

const kindOf = (service: string): BridgeKind => {
  const kind = BRIDGES.find((k) => k.service === service);
  if (kind) return kind;
  const known = BRIDGES.map((k) => k.service).join(", ");
  throw new Error(`${service} comes through no bridge: ${known} do`);
};

/** Whether a row is `account` standing as it is asked for. */
const stands = (row: ConnectionRow, { service, agent, phone, mode }: Account): boolean =>
  row.service === service && row.agentId === agent &&
  (row.extra?.phone ?? row.address) === digits(phone) && modeOf(row) === mode &&
  sessionOf(row) !== undefined && row.extra?.state !== "signed_out";

/** Connect an agent's account, or connect it another way: its address, as its row and its
 *  lines carry it. Throws when the account does not land. */
export async function connectAccount(
  { root, log, creds }: AccountDeps,
  account: Account,
): Promise<string> {
  const { service, agent, mode, key } = account;
  const kind = kindOf(service);
  const refused = modeRefused(account);
  if (refused) throw refused;
  if (!(await log.agents()).some((a) => a.agentId === agent)) {
    throw new Error(`no agent "${agent}": an account is connected for an agent on the roster`);
  }
  if (key) await creds.put({ key: bridgeKey(kind, agent), value: { token: key }, agentId: agent });
  const standing = (await log.connections()).find((row) => stands(row, account));
  if (standing) return standing.address;
  await enabled(root, log, service);
  const spec = bridgeSpec(kind);
  const { ready, door } = doorway(kind, spec, {});
  const { edge } = await readConfig(root);
  const ctx = {
    root,
    creds,
    log,
    edge,
    declare: async (_service: string, knobs?: Record<string, unknown>) =>
      await declared(root, spec, knobs),
  };
  await ready(ctx);
  const at = await door(ctx, agent);
  const asked = { agent, mode, phone: account.phone };
  const opened = new Date().toISOString();
  const paired = await follow(at, await openPairing(at, asked), {
    show: () => {
      throw new Error(
        `the bridge at ${at.bridge.where} does not hold ${account.phone}: its owner signs it ` +
          `in, with \`liquen connect ${service}\``,
      );
    },
  });
  const held = await log.connection(service, paired.address);
  if (held && !held.deletedAt && held.agentId !== agent) {
    await dropped(at, paired);
    const whose = held.agentId ? `${held.agentId}'s` : "shared";
    throw new Error(`${service} ${paired.address} is ${whose}: nothing was connected`);
  }
  await land(at, paired, asked, opened);
  return paired.address;
}

/** End an account's connection, as `liquen connect --remove` does: its session on the bridge,
 *  its row, and the service with its last one. Answers what was undone, a line each: none for
 *  an account that is not connected. */
export async function disconnectAccount(
  { root, log, creds }: AccountDeps,
  { service, address }: { service: string; address: string },
): Promise<string[]> {
  const row = await log.connection(service, address);
  if (!row || row.deletedAt) return [];
  const said = await takeBack({ root, log, creds }, `${service}:${address}`);
  const moves = await reconcile(root);
  if (moves !== null) said.push(`the running org took it up: ${moved(moves)}`);
  return said;
}
