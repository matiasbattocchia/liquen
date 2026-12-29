/**
 * connect/bridge/session.ts — one session as its bridge keeps it: how it stands, what its
 * account is called, which of its chats it hears, and its end.
 *
 * What an account is heard in is the connection's own mark (§4), and the log's gate keeps
 * it. The bridge is told too, as the session's rule, so what the account is not heard in
 * stays there, its files unasked for. The rule is written with the row (`pairing.ts`), and
 * outlives the sign-in it came with, so each sign-in writes its own.
 */

import type { ConnectionRow, Connections } from "../../store/connections.ts";
import { SignedOut } from "../errors.ts";
import { answerOf, ask, type AskOptions, bridgeError, serves, sessionPath } from "./call.ts";
import type { Bridge } from "./child.ts";

/** A session's standing, the field liquen reads. */
export interface SessionStatus {
  connected: boolean;
}

/** The name a row's session goes by, as its pairing answered it. A row that names none holds
 *  none, and its account is signed out. */
export const sessionOf = (row: Pick<ConnectionRow, "extra"> | null): string | undefined =>
  typeof row?.extra?.session === "string" ? row.extra.session : undefined;

/** Where a call about one of a service's accounts goes: the org's bridge as it stands, on
 *  the bearer of whoever owns the account (`child.ts`), and the account's session. Throws
 *  `SignedOut` for an account with none. */
export type Reach = (account: string) => Promise<{ bridge: Bridge; session: string }>;

export const reachOf = (
  service: string,
  bridge: (agentId: string | undefined) => Promise<Bridge>,
  store: Pick<Connections, "connection">,
): Reach =>
async (address) => {
  const row = await store.connection(service, address);
  const session = sessionOf(row);
  if (session === undefined) {
    throw new SignedOut(`${service} ${address} has no session on its bridge: sign it in again`);
  }
  return { bridge: await bridge(row?.agentId), session };
};

/** `GET /sessions/{session}`: null when the bridge says it holds no such session; throws when
 *  it does not answer. */
export async function statusOf(
  bridge: Bridge,
  session: string,
  opts?: AskOptions,
): Promise<SessionStatus | null> {
  try {
    return await answerOf<SessionStatus>(bridge, "GET", sessionPath(session), undefined, opts);
  } catch (err) {
    if (err instanceof SignedOut) return null;
    throw err;
  }
}

/** Whether a session stands connected now, which one whose bridge does not say does not. */
export async function connectedNow(
  bridge: () => Promise<Bridge>,
  session: string,
  opts?: AskOptions,
): Promise<boolean> {
  try {
    return !!(await statusOf(await bridge(), session, opts))?.connected;
  } catch {
    return false;
  }
}

/** The account as the platform calls it, as its row keeps it. Nothing when the bridge cannot
 *  say now, a session still connecting among them. */
export async function selfOf(
  bridge: Bridge,
  session: string,
): Promise<{ name?: string; username?: string }> {
  try {
    const { name, username } = await answerOf<{ name?: string; username?: string }>(
      bridge,
      "GET",
      `${sessionPath(session)}/people/self`,
      undefined,
      { needs: "people" },
    );
    return { ...(name ? { name } : {}), ...(username ? { username } : {}) };
  } catch {
    return {};
  }
}

/** A session's rule: every chat of its account; or, kept to its chat with itself (`self`),
 *  that one alone. */
export const ruleOf = (self: boolean) =>
  self
    ? { revision: "self", mode: "none", watch: ["self"], ignore: [] }
    : { revision: "all", mode: "all", watch: [], ignore: [] };

/** Have a session hear what `ruleOf` says. A bridge that keeps no rule hands over every
 *  chat, and the log's gate does the rest. */
export async function hear(bridge: Bridge, session: string, self: boolean): Promise<void> {
  if (!serves(await bridge.can(), "filter")) return;
  await answerOf(bridge, "PUT", `${sessionPath(session)}/filter`, ruleOf(self));
}

/** Log a session out of its platform and have the bridge forget it. One it says it does not
 *  hold is out already. */
export async function endSession(bridge: Bridge, session: string): Promise<void> {
  const res = await ask(bridge, "DELETE", sessionPath(session));
  if (res.ok) return await res.body?.cancel();
  const err = await bridgeError(res);
  if (!(err instanceof SignedOut)) throw err;
}
