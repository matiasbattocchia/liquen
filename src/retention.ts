/**
 * retention.ts — the org's retention pass (§9): the store's `expire` (store/retention.ts),
 * run with what only a running org knows.
 *
 * main runs it at the first beat of its clock and once a day after. The knob is read at
 * each pass (`system.retentionDays`), so a `liquen reload` that changes it applies from the
 * next one, and null runs nothing at all. The pass holds a lease in the store
 * (`RETENTION_LOCK`), so two processes on one store never pass at once: the second finds it
 * held and leaves the day to the first. What the running sessions' prompts are built from
 * (`builtFrom`, xi.ts) is read under the lease and held, so nothing an agent reads now
 * changes under it.
 */

import type { Log } from "./store/log.ts";
import type { Expired } from "./store/retention.ts";
import type { EventId } from "./types.ts";

/** The lease a pass holds. */
export const RETENTION_LOCK = "retention";

/** How often a running org passes, after the first beat. */
export const RETENTION_EVERY_MS = 86_400_000;

/** One pass: nothing when `days` is null or another process holds the lease, else what the
 *  store's pass did. `held` names the rows the running sessions read. */
export async function retain(
  log: Pick<Log, "lock" | "expire">,
  days: number | null,
  held: () => Promise<EventId[]>,
  opts: { now?: number; signal?: AbortSignal } = {},
): Promise<Expired | undefined> {
  if (days === null) return undefined;
  const lease = log.lock(RETENTION_LOCK);
  if (await lease.acquire() === "held") return undefined;
  try {
    const at = new Date(opts.now ?? Date.now()).toISOString();
    return await log.expire(at, days, await held(), opts.signal);
  } finally {
    await lease.release();
  }
}

/** A pass as the run log says it: counts, never content. */
export function retainedLine(days: number, e: Expired): string {
  return `[retention] past ${days} day${days === 1 ? "" : "s"}: ${e.cleared} row(s) cleared, ` +
    `${e.kept} kept for what still reads them, ${e.egress} egress and ${e.requests} model ` +
    `request(s) deleted`;
}
