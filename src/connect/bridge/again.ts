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
 * is not to be had must not hold the rest. What is said of the session (`ofSession`) is no
 * word on the thing asked for. Any other refusal is, and so is any other failure once it has
 * lasted `ONE_MS`: the thing is let go, and what is behind it goes on.
 */

import { DispatchError } from "../errors.ts";
import { FloodWait } from "./call.ts";

const RETRY_MS = 1_000;
const RETRY_CAP_MS = 30_000;

/** How long one thing that keeps failing holds what is behind it. */
export const ONE_MS = 20 * 60_000;

/** Whether `err` says the same call would be refused again. */
export const refused = (err: unknown): boolean =>
  err instanceof DispatchError && err.code !== undefined && err.code < 500 && err.code !== 429;

/** Whether `err` is of the session, or of the token that names it, whatever was asked for: a
 *  401, and a rate limit. */
export const ofSession = (err: unknown): boolean =>
  err instanceof DispatchError && (err.code === 401 || err.code === 429);

export interface AgainOptions {
  /** Ends the trying. */
  signal: AbortSignal;
  /** Told of each failure another try follows. */
  failed: (err: unknown) => void;
  /** The most it waits in all, rate limits aside, before the failure is thrown. Absent: it
   *  waits for as long as it takes. */
  mostMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** What `work` answers once it goes through; undefined when the signal ended it. Throws the
 *  refusal that is final, and the failure that outlasted `mostMs`. */
export async function again<T>(
  work: () => Promise<T>,
  { signal, failed, mostMs = Infinity, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }:
    AgainOptions,
): Promise<T | undefined> {
  let waited = 0;
  for (let step = RETRY_MS; !signal.aborted; step = Math.min(step * 2, RETRY_CAP_MS)) {
    try {
      return await work();
    } catch (err) {
      if (signal.aborted) return undefined;
      const limited = err instanceof DispatchError && err.code === 429;
      if (refused(err) || (!limited && waited >= mostMs)) throw err;
      failed(err);
      if (!limited) waited += step;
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
