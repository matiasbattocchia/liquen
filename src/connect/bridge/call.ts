/**
 * connect/bridge/call.ts — one call to a bridge, and what its refusal means.
 *
 * Every call names the major of the contract liquen speaks (`Bridge-Contract: 2`), by which
 * a refusal is `{code, message}` and a rate limit a 429. The minor is the bridge's to say:
 * from 2.1 on it posts a session's stream as it answers it (`capabilitiesOf`).
 *
 * A refusal is a `DispatchError` with the class the retry reads (`connect/errors.ts`): the
 * bridge's status, save where its word says more. `unconfirmed` may have been done, so it
 * is `Unconfirmed`. `in_flight` is a call still running under the same key, which clears.
 * What the bridge or the account cannot do (501) it will not do later. A session the bridge
 * does not hold is an account signed out. A flood wait names its seconds (`FloodWait`).
 */

import { DispatchError, SignedOut, Unconfirmed } from "../errors.ts";
import { API_TIMEOUT_MS, said, withTimeout } from "../http.ts";
import type { Bridge } from "./child.ts";
import type { BridgeKind } from "./kind.ts";

/** The header a call names its contract by, and the contract liquen speaks: its major, and
 *  the first minor with all that liquen reads. */
const CONTRACT = "bridge-contract";
const MAJOR = 2;
const MINOR = 1;

/** A rate limit that names its length: a 429 carrying the seconds asked for. */
export class FloodWait extends DispatchError {
  constructor(message: string, readonly seconds: number) {
    super(message, 429);
  }
}

/** What a request carries beside its body. */
export interface AskOptions {
  headers?: Record<string, string>;
  /** Cuts it short. */
  signal?: AbortSignal;
  /** How long it may take, headers to body. */
  timeoutMs?: number;
}

/** One request at `path`, its JSON body when there is one. */
export function ask(
  bridge: Bridge,
  method: string,
  path: string,
  body?: unknown,
  { headers, signal, timeoutMs = API_TIMEOUT_MS }: AskOptions = {},
): Promise<Response> {
  const bounded = said(withTimeout(bridge.fetch, timeoutMs), timeoutMs);
  return bounded(`${bridge.base}${path}`, {
    method,
    ...(signal ? { signal } : {}),
    headers: {
      authorization: `Bearer ${bridge.token}`,
      [CONTRACT]: String(MAJOR),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

/** What a refusal says. */
interface Refusal {
  code?: string;
  message?: string;
  /** A pairing step's flood, and a rate limit's: the seconds to wait. */
  retry_after?: number;
  /** Whoever could not be seated, each by the address asked for. */
  not_added?: { address: string; message?: string }[];
  not_removed?: { address: string; message?: string }[];
}

/** The error a refused answer is, its body read: the bridge's own shape, or whatever stood
 *  between answered in its place, whose text is what there is. */
export async function bridgeError(res: Response): Promise<DispatchError> {
  const text = (await res.text()).trim();
  let refusal: Refusal = { message: text };
  try {
    const read = JSON.parse(text);
    if (typeof read === "object" && read !== null) refusal = read;
  } catch { /* no JSON: the text stands */ }
  const { code, message, not_added = [], not_removed = [] } = refusal;
  const who = [...not_added, ...not_removed]
    .map((s) => s.message ? `${s.address}: ${s.message}` : s.address);
  const words = [message, ...who].filter(Boolean).join(" · ").slice(0, 512) ||
    `HTTP ${res.status}`;
  if (res.status === 504 || code === "unconfirmed") return new Unconfirmed(words);
  if (code === "unknown_session") return new SignedOut(words);
  if (code === "in_flight") return new DispatchError(words, 503);
  if (res.status === 501) return new DispatchError(words, 422);
  if (res.status === 429) {
    const seconds = refusal.retry_after ?? Number(res.headers.get("retry-after"));
    if (seconds > 0) return new FloodWait(words, seconds);
  }
  return new DispatchError(words, res.status);
}

/** One call's answer as JSON; a refusal throws. */
export async function answerOf<T>(
  bridge: Bridge,
  method: string,
  path: string,
  body?: unknown,
  opts?: AskOptions,
): Promise<T> {
  const res = await ask(bridge, method, path, body, opts);
  if (!res.ok) throw await bridgeError(res);
  return await res.json() as T;
}

/** The pages of a list in order, `read` answering the one at a cursor; one it does not
 *  answer ends them. */
export async function* pagesOf<T extends { next_cursor?: string | null }>(
  read: (cursor: string) => Promise<T | undefined>,
): AsyncGenerator<T> {
  for (let cursor: string | null | undefined = ""; cursor !== null && cursor !== undefined;) {
    const page: T | undefined = await read(cursor);
    if (!page) return;
    yield page;
    cursor = page.next_cursor || undefined;
  }
}

/** What a bridge says it can do, the keys liquen reads. */
export interface Capabilities {
  contract?: string;
  /** Whether a pairing brings the account's history by itself. */
  history?: { at_pairing?: boolean };
}

/** A bridge that speaks an older contract than liquen does. */
export class OldBridge extends Error {}

/** What the bridge can do. Throws `OldBridge` for one before the contract liquen speaks. */
export async function capabilitiesOf(
  bridge: Bridge,
  kind: Pick<BridgeKind, "label" | "repo">,
): Promise<Capabilities> {
  const res = await ask(bridge, "GET", "/capabilities");
  if (!res.ok && res.status !== 404) throw await bridgeError(res);
  const can: Capabilities = res.ok ? await res.json() : {};
  if (!res.ok) await res.body?.cancel();
  const { contract = "1.0" } = can;
  const [major, minor = 0] = contract.split(".").map(Number);
  if (major > MAJOR || (major === MAJOR && minor >= MINOR)) return can;
  throw new OldBridge(
    `the ${kind.label} bridge at ${bridge.where} speaks contract ${contract} and liquen ` +
      `speaks ${MAJOR}.${MINOR}: it needs a newer release of ${kind.repo}`,
  );
}

/** A session in a path, by its name. */
export const sessionPath = (session: string): string => `/sessions/${encodeURIComponent(session)}`;
