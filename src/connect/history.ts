/**
 * connect/history.ts — where the listening to an account stopped, as the log tells it: how far
 * back a sign-in's history import reaches (§4), and a look back at a start.
 *
 * A sign-in imports what the log is missing of the account and no more: from where the
 * listening stopped, never further back than the connection's `historyDays`. Where it
 * stopped is the log's own record, the newest line the wire brought (`brought`) before the
 * sign-in, a door's note aside. The account's own mind surfaces say nothing of it either: an
 * account kept to its chat with itself goes on hearing that chat while the rest of it goes
 * unheard, so the chat tells nothing of where the rest stopped.
 *
 * Slack and Teams keep no queue, so a start reads back what was said while nobody listened,
 * from the same record (`gapStart`).
 */

import { type Connections, GRANT_NOTES } from "../store/connections.ts";
import type { Reader, ReadQuery } from "../store/log.ts";
import type { Event } from "../types.ts";

const DAY_MS = 24 * 60 * 60_000;

/** Whether a row is our own: a copy the mirror wrote, or an agent's send. It lands with the
 *  wire down as well, and a start may post in a room before it has read what the room said. */
const ours = (e: Event): boolean => e.extra?.via !== undefined || !!e.agent?.session_id;

/** Whether the wire brought a row, which is what says it was listened to: neither our own nor
 *  imported history. */
const brought = (e: Event): boolean => e.extra?.backfill !== true && !ours(e);

/** How many rows back the newest stamp is looked for: rows land in append order and are
 *  stamped in wire order, and the two disagree only inside a burst. */
const NEWEST_REACH = 50;

/** The newest stamp among the last lines the wire brought of what `where` names; undefined
 *  when it brought none. */
export async function lastBrought(
  read: Reader["read"],
  where: ReadQuery,
): Promise<string | undefined> {
  const rows = await read({
    ...where,
    types: ["message"],
    filter: (e) => brought(e) && (where.filter?.(e) ?? true),
    limit: NEWEST_REACH,
  });
  return rows.map((r) => r.ts).sort().at(-1);
}

/** Where the gap a start reads back begins, on an account whose rows `parts` name: at the last
 *  line the wire brought. Where it brought none yet, nobody has been heard since the first of
 *  our own, so there: a later one may have gone out as the org started, past what was written
 *  while it was down. Undefined when the log holds neither: there is no gap to fill. */
export async function gapStart(
  read: Reader["read"],
  parts: ReadQuery[],
): Promise<string | undefined> {
  const stamps = (all: (string | undefined)[]) => all.filter((t) => t !== undefined).sort();
  const heard = stamps(await Promise.all(parts.map((where) => lastBrought(read, where))));
  if (heard.length > 0) return heard.at(-1);
  const first = await Promise.all(parts.map(async (where) =>
    (await read({
      ...where,
      types: ["message"],
      filter: (e) => ours(e) && (where.filter?.(e) ?? true),
      first: 1,
    })).at(0)?.ts
  ));
  return stamps(first).at(0);
}

/** When the wire last brought a line of the account, before `before`; undefined when the
 *  log holds none. */
export async function heardUntil(
  log: Pick<Reader, "read"> & Pick<Connections, "aliases">,
  service: string,
  connection: string,
  before: string,
): Promise<string | undefined> {
  const surfaces = new Set(
    (await log.aliases())
      .filter((a) => a.service === service && a.connection === connection)
      .map((a) => a.conversation),
  );
  const [last] = await log.read({
    service,
    connection,
    before,
    types: ["message"],
    filter: (e) => {
      const where = e.envelope.conversation.address;
      return where !== GRANT_NOTES && !surfaces.has(where) && brought(e);
    },
    limit: 1,
  });
  return last?.ts;
}

/** The start of what a sign-in at `at` imports: where the listening stopped, or `days`
 *  before the sign-in, whichever is later. */
export function historySince(at: string, days: number, heard?: string): string {
  const floor = Date.parse(at) - days * DAY_MS;
  const last = heard === undefined ? NaN : Date.parse(heard);
  return new Date(last > floor ? last : floor).toISOString();
}
