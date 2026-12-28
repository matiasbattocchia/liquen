/**
 * connect/bridge/again.ts — a read that is liquen's to make, tried until it goes through.
 *
 * What a bridge owes a session it keeps until it is taken, so nothing it hands over is tried
 * again here: the item is refused, and it comes again. Two reads are liquen's own, and nobody
 * repeats them for it: the stream of a session signed in to be asked (`pull.ts`) and the
 * history of an account's chats (`history.ts`). A failure of either is waited out, twice as
 * long each time up to `RETRY_CAP_MS`, or for as long as the bridge says (`FloodWait`). A
 * refusal is the bridge's last word, and is thrown.
 */

import { DispatchError } from "../errors.ts";
import { FloodWait } from "./call.ts";

const RETRY_MS = 1_000;
const RETRY_CAP_MS = 30_000;

/** Whether `err` says the same call would be refused again. */
export const refused = (err: unknown): boolean =>
  err instanceof DispatchError && err.code !== undefined && err.code < 500 && err.code !== 429;

export interface AgainOptions {
  /** Ends the trying. */
  signal: AbortSignal;
  /** Told of each failure another try follows. */
  failed: (err: unknown) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** What `work` answers once it goes through; undefined when the signal ended it. Throws the
 *  refusal that is final. */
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
