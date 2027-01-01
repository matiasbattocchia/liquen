/**
 * connect/bridge/call.ts — one call to a bridge, and what its refusal means.
 *
 * Every call names the major of the contract liquen speaks (`Bridge-Contract: 2`), by which
 * a refusal is `{code, message}` and a rate limit a 429. The minor is the bridge's to say:
 * from 2.1 on it posts a session's stream as it answers it (`speaking`).
 *
 * A bridge is asked only for what it says it serves. A call that not every bridge takes names
 * the capability it `needs`, and one that is not among the bridge's is `Unsupported` without
 * being made. Whoever can go on without it looks first (`serves`).
 *
 * A refusal is a `DispatchError` with the class the retry reads (`connect/errors.ts`): the
 * bridge's status, save where its word says more. A 504 may have been done, so it is
 * `Unconfirmed`. `in_flight` is a call still running under the same key, which clears.
 * What the bridge or the account cannot do (501) it will not do later. A session the bridge
 * does not hold is an account signed out. A flood wait names its seconds (`FloodWait`). The
 * bridge's refusals carry a `code`: one with none was said by whatever stands between, a proxy
 * with no route for a moment, and refuses nothing of the bridge's (`NotServing`).
 */

import { DispatchError, SignedOut, Unconfirmed } from "../errors.ts";
import { API_TIMEOUT_MS, said, Unreached, withTimeout } from "../http.ts";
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

/** A call the bridge did not get to, whatever it was: the session has no line or its keys do
 *  not open, the bridge is starting, or what stands between has no route to it. */
export class NotServing extends DispatchError {}

/** The words a bridge says that in. */
const NOT_SERVING = new Set(["not_connected", "keys_unavailable", "standby"]);

/** What the bridge does not serve: this call, now or later. */
export class Unsupported extends DispatchError {
  constructor(message: string) {
    super(message, 422);
  }
}

/** What a bridge says it can do, the keys liquen reads. One it leaves out it does not
 *  serve. */
export interface Capabilities {
  contract?: string;
  delivery?: string[];
  pairing?: { steps?: string[] };
  filter?: unknown;
  /** `join`: by what a chat is joined, `link` and `handle`. */
  chats?: { list?: string; join?: string[] };
  /** Whether a pairing brings the account's history. */
  history?: { at_pairing?: boolean };
  members?: unknown;
  people?: unknown;
  media?: unknown;
  dispatch?: { sends?: boolean };
}

/** Whether `need` is among what a bridge can do: a key, one under it, or a word of its list
 *  (`people`, `history.at_pairing`, `delivery.pull`). */
export function serves(can: Capabilities, need: string): boolean {
  let at: unknown = can;
  for (const key of need.split(".")) {
    at = Array.isArray(at) ? at.includes(key) : (at as Record<string, unknown> | undefined)?.[key];
  }
  return Array.isArray(at) ? at.length > 0 : at !== undefined && at !== null && at !== false;
}

/** What a request carries beside its body. */
export interface AskOptions {
  /** The capability it takes, for one that not every bridge serves. */
  needs?: string;
  headers?: Record<string, string>;
  /** Cuts it short. */
  signal?: AbortSignal;
  /** How long it may take, headers to body. */
  timeoutMs?: number;
}

/** One request at `path`, its JSON body when there is one. */
export async function ask(
  bridge: Bridge,
  method: string,
  path: string,
  body?: unknown,
  { needs, headers, signal, timeoutMs = API_TIMEOUT_MS }: AskOptions = {},
): Promise<Response> {
  if (needs !== undefined) {
    const can = await bridge.can().catch((err) => {
      // nobody knows how that question went, and this call was not made
      const lost = err instanceof Unreached || err instanceof Unconfirmed;
      throw lost ? new DispatchError(err.message, 503) : err;
    });
    if (!serves(can, needs)) throw new Unsupported(`the bridge does not serve \`${needs}\``);
  }
  const bounded = said(withTimeout(bridge.fetch, timeoutMs), timeoutMs);
  return await bounded(`${bridge.base}${path}`, {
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
 *  between answered in its place, whose text is what there is. The status decides, and a
 *  body that breaks off takes only its words with it. */
export async function bridgeError(res: Response): Promise<DispatchError> {
  const text = (await res.text().catch(() => "")).trim();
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
  if (res.status === 504) return new Unconfirmed(words);
  if (code === "unknown_session") return new SignedOut(words);
  if (code === "in_flight") return new DispatchError(words, 503);
  if (res.status === 501) return new Unsupported(words);
  if (res.status === 429) {
    const seconds = refusal.retry_after ?? Number(res.headers.get("retry-after"));
    if (seconds > 0) return new FloodWait(words, seconds);
  }
  const between = !code && res.status !== 401 && res.status !== 429;
  if (between) return new NotServing(words, res.status < 500 ? 502 : res.status);
  return new (NOT_SERVING.has(code!) ? NotServing : DispatchError)(words, res.status);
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

/** A bridge that speaks an older contract than liquen does. */
export class OldBridge extends Error {}

/** What the bridge says it can do. Throws `OldBridge` where nothing knows the question: a
 *  bridge before it, or something between with no route to the one there is. Which of the two
 *  is `speaking`'s to say, at a start; to every other call it is a bridge that did not say. */
export async function capabilitiesOf(bridge: Bridge): Promise<Capabilities> {
  const res = await ask(bridge, "GET", "/capabilities");
  if (res.status === 404) {
    await res.body?.cancel();
    throw new OldBridge(`nothing at ${bridge.where} says what it serves`);
  }
  if (!res.ok) throw await bridgeError(res);
  return await res.json();
}

/** What a bridge that speaks liquen's contract can do. Throws `OldBridge` for one before
 *  it. */
export async function speaking(
  bridge: Bridge,
  kind: Pick<BridgeKind, "label" | "repo">,
): Promise<Capabilities> {
  const can = await bridge.can().catch((err): Capabilities => {
    if (err instanceof OldBridge) return {};
    throw err;
  });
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
