/**
 * connect/telegram/again.ts — a step of the connection tried until it goes through.
 *
 * The session says each thing once, whether or not what hears it could take it, so a step
 * that fails is tried again: the wait doubles up to `RETRY_CAP_MS`, or is the one Telegram
 * asks for (`FloodWait`). Two things end it short of going through. It matters no more
 * (`wanted`). Or the failure is the step's own: a refusal of Telegram's is final at once,
 * and one that has waited `within` is taken for final, since the events behind it wait too.
 * What fails while the log is away (`outage`) is not the step's, and counts towards nothing.
 */

import { DispatchError } from "../errors.ts";
import { FloodWait } from "./wire.ts";

const RETRY_MS = 1_000;
const RETRY_CAP_MS = 30_000;

/** How long a step that keeps failing on its own is tried. */
export const FAULT_MS = 5 * 60_000;

/** Whether `err` is Telegram's last word: a refusal that is neither a wait nor an error of
 *  its servers'. */
export function refused(err: unknown): boolean {
  return err instanceof DispatchError && err.code !== undefined && err.code < 500 &&
    err.code !== 429;
}

export interface AgainOptions {
  /** Told of a failure another try may follow. */
  failed: (err: unknown) => void;
  /** Whether the step still matters, asked after each failure and each wait. */
  wanted: () => boolean | Promise<boolean>;
  /** Whether what failed is the log being away. */
  outage?: () => Promise<boolean>;
  within?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** What `work` answers once it goes through; undefined when it matters no more. Throws the
 *  failure that is final. */
export async function again<T>(work: () => Promise<T>, o: AgainOptions): Promise<T | undefined> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let waited = 0;
  for (let step = RETRY_MS;; step = Math.min(step * 2, RETRY_CAP_MS)) {
    try {
      return await work();
    } catch (err) {
      const wait = err instanceof FloodWait ? err.seconds * 1_000 : step;
      if (!(await o.outage?.())) {
        waited += wait;
        if (refused(err) || waited > (o.within ?? FAULT_MS)) throw err;
      }
      o.failed(err);
      if (!(await o.wanted())) return undefined;
      await sleep(wait);
      if (!(await o.wanted())) return undefined;
    }
  }
}
