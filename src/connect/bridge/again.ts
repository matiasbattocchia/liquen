/**
 * connect/bridge/again.ts — a read that is liquen's to make, tried until it goes through, and
 * whose a failure is.
 *
 * What a bridge owes a session it keeps until it is taken, so nothing it hands over is tried
 * again here: the item is refused, and it comes again. Two reads are liquen's own, and nobody
 * repeats them for it: the stream of a session signed in to be asked (`pull.ts`) and the
 * history of an account's chats (`history.ts`). A failure of either is waited out, twice as
 * long each time up to `RETRY_CAP_MS`, or for as long as the bridge says (`FloodWait`). A
 * refusal is the bridge's last word, and is thrown.
 *
 * A session has many things to ask for, the history of each chat and each file, and one that
 * is not to be had must not hold the rest (`askFor`). A refusal of it lets it go, and so does
 * any other failure once it has lasted `ONE_MS` as the thing's own (`itsOwn`), the session
 * connected at each. What is said of the session (`ofSession`), and whatever fails while the
 * session is not connected or its bridge does not answer, is no word on the thing: it is
 * waited for, however long that lasts, and its failures are counted from the start again.
 */

import { DispatchError } from "../errors.ts";
import { Unreadable } from "../http.ts";
import { FloodWait } from "./call.ts";

const RETRY_MS = 1_000;
const RETRY_CAP_MS = 30_000;

/** How long one thing that keeps failing holds what is behind it. */
export const ONE_MS = 20 * 60_000;
/** The longest between two tries of one thing for their failures to be one run: past the
 *  minute a bridge waits at most to post an item again, and `RETRY_CAP_MS`. Longer, and
 *  nobody asked in between: the bridge was away. */
const RUN_MS = 2 * 60_000;

/** Whether `err` says the same call would be answered the same again. */
export const refused = (err: unknown): boolean =>
  err instanceof Unreadable ||
  err instanceof DispatchError && err.code !== undefined && err.code < 500 && err.code !== 429;

/** Whether `err` is of the session, or of the token that names it, whatever was asked for: a
 *  401, and a rate limit. */
export const ofSession = (err: unknown): boolean =>
  err instanceof DispatchError && (err.code === 401 || err.code === 429);

/** One thing asked for, and the run of failures it is in: when the first and the last were. */
export interface One {
  failing?: { first: number; last: number };
}

export interface AskForDeps {
  /** Whether a failure can be the thing's own, asked at each: the session stands connected, at
   *  least. The failure may not say it: a bridge of contract 2.1 has one code, `not_connected`,
   *  for a line that is down and for a call the platform failed, where a later one words the
   *  second `upstream`. */
  itsOwn: () => Promise<boolean>;
  /** Told why the thing is let go. */
  letGo: (err: unknown) => void;
  /** A clock that stands still while the machine sleeps. */
  now?: () => number;
}

/** What `work` answers for `one`; undefined when it is let go. Throws while it may still
 *  come: whoever asks tries again. */
export async function askFor<T>(
  one: One,
  work: () => Promise<T>,
  { itsOwn, letGo, now = () => performance.now() }: AskForDeps,
): Promise<T | undefined> {
  const { failing } = one;
  one.failing = undefined;
  const run = failing && now() - failing.last <= RUN_MS ? failing : undefined;
  try {
    return await work();
  } catch (err) {
    if (ofSession(err)) throw err;
    if (!refused(err)) {
      if (!await itsOwn()) throw err;
      const last = now();
      const first = run?.first ?? last;
      if (last - first < ONE_MS) {
        one.failing = { first, last };
        throw err;
      }
    }
    letGo(err);
    return undefined;
  }
}

export interface AgainOptions {
  /** Ends the trying. */
  signal: AbortSignal;
  /** Told of each failure another try follows. */
  failed: (err: unknown) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** What `work` answers once it goes through, for as long as that takes; undefined when the
 *  signal ended it. Throws the refusal that is final. */
export async function again<T>(
  work: () => Promise<T>,
  { signal, failed, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }: AgainOptions,
): Promise<T | undefined> {
  for (let step = RETRY_MS; !signal.aborted; step = Math.min(step * 2, RETRY_CAP_MS)) {
    try {
      return await work();
    } catch (err) {
      if (signal.aborted) return undefined;
      if (refused(err)) throw err;
      failed(err);
      const cut = Promise.withResolvers<void>();
      const end = () => cut.resolve();
      signal.addEventListener("abort", end, { once: true });
      await Promise.race([
        sleep(err instanceof FloodWait ? err.seconds * 1_000 : step),
        cut.promise,
      ]);
      signal.removeEventListener("abort", end);
    }
  }
  return undefined;
}
