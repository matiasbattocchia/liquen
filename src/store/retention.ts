/**
 * store/retention.ts — the log forgets what was said (§3, §9): past `system.retentionDays`
 * a row keeps who, where and when, and loses its words.
 *
 * A row EXPIRES when its event time (`timestamp`) and its landing (`created_at`) are both
 * older than the retention: the second keeps an import of old history whole for as long as
 * anything just received is kept. An expired row keeps its skeleton — the id, the wire's
 * `external_id` (so a redelivery still merges into it and wakes nobody), the type, the
 * service, the addresses and names, the sender, the stamps, `payload` and `status` — and
 * loses its content:
 *
 *   text    the search column: none
 *   parts   a message's `[]`, a delete's own shape; any other row's first part a frame
 *           with nothing in it (`{type, kind, data: {}}`) when it is a data part, so a reader
 *           of the row's type finds the part it indexes and no words in it
 *   extra   the keys that are content (`CONTENT_EXTRA`); the marks, the routing and the
 *           machinery the log still reads on an old row stay
 *
 * It is stamped `status.expired_at`: render and search read it as the line's word that its
 * content is gone, and the upsert reads it to merge a redelivery's body into nothing. Its
 * references go with it (`refs`), so a kept object only expired rows name is let go by the
 * store's sweep (`collect`, §8), and one a live row names stays.
 *
 * Never expired, whatever its age:
 *   · what a window is built from: in each session's own room, its newest checkpoint and
 *     every row after what that checkpoint covers, the whole room before the first; and
 *     the rows the caller holds (`held`), what a running session's window and its
 *     `<before>` read wherever they are (`builtFrom`, xi.ts)
 *   · what is still in play: a send still offered, or failing on a ladder that offers it
 *     again (sweep.ts), and the call that made it; an ask nobody answered, and its call;
 *     an allowed call whose outcome never came, and the ruling it runs on; a call answered
 *     async whose final word never came; a calendar event still to come, recurring or
 *     ending after the retention's edge, which the agenda folds the day from
 * `usage` (spend), the vault, the docs and the configuration hold no words of the log's and
 * are never touched. The egress proxy's requests older than the retention are deleted, and so
 * is every kept model request (requests.ts) whose oldest line is: it goes whole, with the
 * blocks no request still standing carries, whatever a window still holds of its lines.
 *
 * The pass goes in batches of `RETENTION_BATCH` rows, a transaction each, so a writer waits
 * on it one batch at most. On SQLite it runs with `secure_delete` on, so the bytes a batch
 * frees are zeroed in the file, and ends with a checkpoint that truncates the WAL, so no
 * copy of them stays there; on Postgres the old tuples are dead and left to vacuum.
 */

import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { EventId } from "../types.ts";
import { OURS, RETRY_BACKOFF_MS, TRANSIENT } from "./sweep.ts";

/** Rows a transaction expires at most. */
export const RETENTION_BATCH = 400;

/** The `extra` keys that are content: a sender's words about themselves, the lines a
 *  reminder quoted, the paths an agent's files were sent from, the files a provider could
 *  not read, a wire's raw payload. */
export const CONTENT_EXTRA = ["sender_about", "reminder", "paths", "unreadable", "raw"] as const;

/** What a pass did, in counts. */
export interface Expired {
  /** Rows whose content it cleared. */
  cleared: number;
  /** Rows past the retention it kept for what still reads them. */
  kept: number;
  /** The egress proxy's requests it deleted. */
  egress: number;
  /** The kept model requests it deleted. */
  requests: number;
}

export interface Retention {
  /** One pass at `at` (UTC ISO): every row older than `days` that nothing holds expires,
   *  and the egress and model requests as old are deleted. `held` names rows the caller
   *  knows a window reads; `signal` ends the pass between two batches. */
  expire(at: string, days: number, held: EventId[], signal?: AbortSignal): Promise<Expired>;
}

/** The retention's edge: `days` before `at`. */
export function edgeOf(at: string, days: number): string {
  return new Date(Date.parse(at) - days * 86_400_000).toISOString();
}

/** A turn of the event loop between two batches: the lease's heartbeat and the turns in
 *  flight run there. */
export const pause = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** The rows still in play past the edge (`?1`), as SQLite reads them: an id each, a null
 *  where a row names no call. */
const IN_PLAY = `
WITH
  sending AS (
    SELECT id, json_extract(payload, '$.ref_id') AS ref FROM events
     WHERE json_extract(status, '$.state') IN ('queued', 'failed')
       AND (json_extract(status, '$.state') = 'queued'
            OR (${OURS} AND json_extract(status, '$.withdrawn_at') IS NULL AND ${TRANSIENT}
                AND coalesce(json_extract(status, '$.attempts'), 0) < ${RETRY_BACKOFF_MS.length}))),
  asking AS (
    SELECT r.id, json_extract(r.payload, '$.ref_id') AS ref FROM events r
     WHERE r.type = 'permission_request'
       AND NOT EXISTS (SELECT 1 FROM events a WHERE a.type = 'permission_response'
             AND json_extract(a.payload, '$.ref_id') = json_extract(r.payload, '$.ref_id'))),
  owing AS (
    SELECT a.id, json_extract(a.payload, '$.ref_id') AS ref FROM events a
     WHERE a.type = 'permission_response' AND json_extract(a.payload, '$.turn_id') IS NULL
       AND json_extract(a.parts, '$[0].data.behavior') = 'allow'
       AND NOT EXISTS (SELECT 1 FROM events t WHERE t.type = 'tool_result'
             AND json_extract(t.payload, '$.ref_id') = json_extract(a.payload, '$.ref_id')
             AND json_extract(t.payload, '$.gated') = 1)),
  running AS (
    SELECT json_extract(t.payload, '$.ref_id') AS ref FROM events t
     WHERE t.type = 'tool_result' AND json_extract(t.payload, '$.async') = 1
       AND NOT EXISTS (SELECT 1 FROM events f WHERE f.type = 'tool_result'
             AND json_extract(f.payload, '$.ref_id') = json_extract(t.payload, '$.ref_id')
             AND json_extract(f.payload, '$.final') = 1)),
  rooms AS (
    SELECT DISTINCT m.conversation_address AS room,
           (SELECT json_extract(s.payload, '$.covers[1]') FROM events s
             WHERE s.type = 'summary' AND s.conversation_address = m.conversation_address
             ORDER BY s.id DESC LIMIT 1) AS floor
      FROM memberships m
     WHERE m.service = 'local' AND m.conversation_address = m.session_id || '@' || m.agent_id)
SELECT id FROM sending UNION SELECT ref FROM sending
UNION SELECT id FROM asking UNION SELECT ref FROM asking
UNION SELECT id FROM owing UNION SELECT ref FROM owing
UNION SELECT ref FROM running
UNION SELECT max(id) FROM events WHERE type = 'summary' GROUP BY conversation_address
UNION SELECT e.id FROM events e JOIN rooms ON e.conversation_address = rooms.room
       WHERE e.service = 'local' AND e.timestamp < ?1
         AND (rooms.floor IS NULL OR e.id > rooms.floor)
UNION SELECT id FROM events
       WHERE type = 'message' AND conversation_kind = 'broadcast' AND timestamp < ?1
         AND EXISTS (SELECT 1 FROM json_each(events.parts) p
               WHERE json_extract(p.value, '$.kind') = 'calendar'
                 AND (json_extract(p.value, '$.data.rrule') IS NOT NULL
                      OR json_extract(p.value, '$.data.start') >= ?1
                      OR json_extract(p.value, '$.data.end') >= ?1
                      OR json_extract(p.value, '$.data.was') >= ?1))`;

/** `CONTENT_EXTRA` as the JSON paths SQLite removes. */
const CONTENT_PATHS = CONTENT_EXTRA.map((k) => `'$.${k}'`).join(", ");

/** The retention pass on SQLite. */
export function createRetention(db: DatabaseSync): Retention {
  const inPlay = db.prepare(IN_PLAY);
  // in the log's own order, so a pass walks the table once
  const candidates = db.prepare(
    `SELECT id FROM events
      WHERE id > ?1 AND timestamp < ?2 AND created_at < ?2
        AND json_extract(status, '$.expired_at') IS NULL
      ORDER BY id LIMIT ?3`,
  );
  // no `updated_at`: forgetting is no lifecycle move, and the update stream carries none;
  // an offer taken up since the row was read is no longer the pass's to clear
  const clear = db.prepare(
    `UPDATE events SET
       text   = NULL,
       parts  = CASE WHEN type <> 'message' AND json_extract(parts, '$[0].type') = 'data'
                     THEN json_array(json_object('type', 'data',
                            'kind', json_extract(parts, '$[0].kind'), 'data', json_object()))
                     ELSE '[]' END,
       extra  = nullif(json_remove(extra, ${CONTENT_PATHS}), '{}'),
       status = json_patch(coalesce(status, '{}'), json_object('expired_at', ?1))
     WHERE id IN (SELECT value FROM json_each(?2))
       AND json_extract(status, '$.expired_at') IS NULL
       AND json_extract(status, '$.state') IS NOT 'queued'
     RETURNING id`,
  );
  const unref = db.prepare("DELETE FROM refs WHERE event_id IN (SELECT value FROM json_each(?))");
  const forget = db.prepare(
    "DELETE FROM egress WHERE rowid IN (SELECT rowid FROM egress WHERE created_at < ?1 LIMIT ?2)",
  );
  const unsent = db.prepare(
    "DELETE FROM requests WHERE rowid IN (SELECT rowid FROM requests WHERE since < ?1 LIMIT ?2)",
  );
  // a block's moment is the latest of its requests', so past the edge with no request there
  // nothing carries it
  const unblock = db.prepare(
    `DELETE FROM blocks WHERE n IN (SELECT n FROM blocks WHERE since < ?1 LIMIT ?2)
       AND NOT EXISTS (SELECT 1 FROM requests WHERE since < ?1)`,
  );
  const writing = <T>(body: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = body();
      db.exec("COMMIT");
      return out;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };
  return {
    async expire(at, days, held, signal) {
      const edge = edgeOf(at, days);
      const keep = new Set(held);
      for (const { id } of inPlay.all(edge) as { id: string | null }[]) if (id) keep.add(id);
      const done: Expired = { cleared: 0, kept: 0, egress: 0, requests: 0 };
      /** `drop` a batch at a time, until one comes back short. */
      const each = async (drop: StatementSync, count: (n: number) => void) => {
        while (!signal?.aborted) {
          const n = writing(() => Number(drop.run(edge, RETENTION_BATCH).changes));
          count(n);
          if (n < RETENTION_BATCH) break;
          await pause();
        }
      };
      const { secure_delete: was } = db.prepare("PRAGMA secure_delete").get() as {
        secure_delete: number;
      };
      db.exec("PRAGMA secure_delete = ON");
      try {
        let cursor = "";
        while (!signal?.aborted) {
          const ids = (candidates.all(cursor, edge, RETENTION_BATCH) as { id: string }[])
            .map((r) => r.id);
          if (ids.length === 0) break;
          cursor = ids.at(-1)!;
          const gone = ids.filter((id) => !keep.has(id));
          const cleared = gone.length === 0 ? 0 : writing(() => {
            const out = (clear.all(at, JSON.stringify(gone)) as { id: string }[]).map((r) => r.id);
            if (out.length > 0) unref.run(JSON.stringify(out));
            return out.length;
          });
          done.cleared += cleared;
          done.kept += ids.length - cleared;
          if (ids.length < RETENTION_BATCH) break;
          await pause();
        }
        await each(forget, (n) => done.egress += n);
        await each(unsent, (n) => done.requests += n);
        await each(unblock, () => {});
        if (!signal?.aborted) db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
      } finally {
        db.exec(`PRAGMA secure_delete = ${was}`);
      }
      return done;
    },
  };
}
