/**
 * store/pg/requests.ts — the kept requests on Postgres (store/requests.ts): the SQLite port's
 * rows, in this engine's words.
 *
 * A request is no event, so it waits for no writer of the log: each is a transaction of its
 * own. Two that carry one new block meet on its hash, where the second takes the first's
 * number; a request adds its blocks in the order of their hashes, so two never wait on each
 * other.
 */

import {
  answerOf,
  keptOf,
  numbersOf,
  packed,
  type RequestColumns,
  type Requests,
  type Split,
  split,
  unpacked,
} from "../requests.ts";
import { newId } from "../id.ts";
import { count, type Db, rows, type Sql } from "./sql.ts";

export function pgRequests(sql: Sql): Requests {
  /** Every block of `s` in the table, by number. */
  const stored = async (tx: Db, s: Split, since: string) => {
    const hashes = [...s.blocks.keys()].sort();
    const n = new Map(
      (await rows<{ hash: string; n: number }>(
        tx,
        `SELECT hash, n FROM blocks
          WHERE hash IN (SELECT jsonb_array_elements_text($1::jsonb))`,
        [JSON.stringify(hashes)],
      )).map((r) => [r.hash, r.n]),
    );
    if (n.size > 0) {
      await count(
        tx,
        `UPDATE blocks SET since = $1::text WHERE n IN (
           SELECT n FROM blocks
            WHERE since < $1::text AND n IN (SELECT jsonb_array_elements_text($2::jsonb)::bigint)
            ORDER BY hash FOR UPDATE)`,
        [since, JSON.stringify([...n.values()])],
      );
    }
    for (const hash of hashes) {
      if (n.has(hash)) continue;
      const [row] = await rows<{ n: number }>(
        tx,
        `INSERT INTO blocks (hash, since, body) VALUES ($1::text, $2::text, $3::bytea)
         ON CONFLICT (hash) DO UPDATE SET since = greatest(blocks.since, excluded.since)
         RETURNING n`,
        [hash, since, packed(s.blocks.get(hash)!)],
      );
      n.set(hash, row.n);
    }
    return (hash: string) => n.get(hash)!;
  };

  return {
    async keepRequest(r) {
      const s = split(r.params, r.media);
      return await sql.begin(async (tx) => {
        const body = s.body(await stored(tx, s, r.since));
        const [row] = await rows<{ id: string }>(
          tx,
          `INSERT INTO requests (id, created_at, agent_id, turn_id, kind, provider, version,
             since, hash, body, drawn)
           VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text,
             $8::text, $9::text, $10::text, $11::text)
           ON CONFLICT (turn_id, hash) WHERE turn_id IS NOT NULL
             DO UPDATE SET hash = excluded.hash
           RETURNING id`,
          [
            newId(),
            r.created_at,
            r.agent_id ?? null,
            r.turn_id ?? null,
            r.kind ?? null,
            r.provider ?? null,
            r.version ?? null,
            r.since,
            s.hash,
            body,
            r.drawn ? JSON.stringify(r.drawn) : null,
          ],
        );
        return row.id;
      }) as string;
    },

    async answerRequest(id, answer) {
      const a = answerOf(answer);
      await sql.begin(async (tx) => {
        const [row] = await rows<{ since: string }>(
          tx,
          "SELECT since FROM requests WHERE id = $1::text FOR UPDATE",
          [id],
        );
        if (!row) return; // the retention took the request while the model answered
        const text = a.text(a.split ? await stored(tx, a.split, row.since) : () => 0);
        await count(tx, "UPDATE requests SET answer = $2::text WHERE id = $1::text", [id, text]);
      });
    },

    async keptRequest(key) {
      const [r] = await rows<RequestColumns>(
        sql,
        `SELECT * FROM requests WHERE id = $1::text OR turn_id = $1::text
          ORDER BY id DESC LIMIT 1`,
        [key],
      );
      if (!r) return undefined;
      const blocks = await rows<{ n: number; body: Uint8Array }>(
        sql,
        `SELECT n, body FROM blocks
          WHERE n IN (SELECT jsonb_array_elements_text($1::jsonb)::bigint)`,
        [JSON.stringify(numbersOf(r))],
      );
      return keptOf(r, new Map(blocks.map((b) => [b.n, unpacked(b.body)])));
    },
  };
}
