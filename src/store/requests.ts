/**
 * store/requests.ts — the requests the org's models were sent, kept as they were drawn (§2).
 *
 * A request repeats nearly all of the one before it: the same system and tools, the same
 * window, then what landed since. So it is kept as its BLOCKS, each once under the hash of
 * its text, and a row that lists them in order; a step costs what it added. Telemetry, like
 * `usage`: a table and not the log, so keeping one wakes nobody and no window reads it.
 *
 *   requests   one per request sent: who asked, for which step, the params with a number
 *              where each block stood, what the model answered, the same way
 *   blocks     every block any of them carries, deflated
 *
 * A cache mark moves from block to block as the window grows, so it is kept with the place
 * and not with the block. A picture out of the object store is kept by its uri: the store
 * names an object by its content, so the uri says which bytes they were.
 *
 * The retention (retention.ts) lets a request go once the OLDEST line it carries is past it,
 * so no word outlives its row here. `since` is that line's moment, and a block's is the
 * latest of the requests that carry it: past the edge, none of them stands. And because a
 * request goes no later than the lines it was drawn from, an object it names is still
 * referenced by one of them, and the sweep (`collect`) has left it where it was.
 */

import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import type Anthropic from "@anthropic-ai/sdk";
import type { ProviderName } from "../config.ts";
import type { CallKind } from "../types.ts";
import type { MediaBlock } from "./media.ts";
import { newId } from "./id.ts";
import { isStored } from "./storage.ts";

export type Params = Anthropic.MessageCreateParamsNonStreaming;

/** A request on its way out. */
export interface Sent {
  created_at: string;
  agent_id?: string;
  /** The step it was made for: what its events and its spend carry too. */
  turn_id?: string;
  kind?: CallKind;
  /** Who it was sent to: whose seal the bare reasoning in it wears (transport/signed.ts). */
  provider?: ProviderName;
  /** The liquen that drew it. */
  version?: string;
  params: Params;
  /** When the oldest line it carries landed: what its retention counts from. */
  since: string;
  /** The files its pictures came from, by uri, as render was handed them. */
  media?: ReadonlyMap<string, MediaBlock>;
  /** What render read that the log does not hold. */
  drawn?: object;
}

/** What came back: the model's message whole, or how the call failed. */
export type Answer = { message: Anthropic.Message } | { error: string; status?: number };

/** A request read back. A picture kept by its uri stands as `data: {uri}` until `filled`
 *  puts its bytes there. */
export interface KeptRequest extends Omit<Sent, "media" | "drawn"> {
  id: string;
  hash: string;
  drawn?: Record<string, unknown>;
  /** Absent: the process ended before the call did. */
  answer?: Answer;
}

export interface Requests {
  /** Keep a request as it is sent. The same one sent again for the same step is the row it
   *  was. Answers the row's id. */
  keepRequest(r: Sent): Promise<string>;
  /** What a kept request got, the last word standing. */
  answerRequest(id: string, answer: Answer): Promise<void>;
  /** A request by its id, or the last one sent for a step. */
  keptRequest(key: string): Promise<KeptRequest | undefined>;
}

/* ── a request as its blocks ──────────────────────────────────────────── */

type Obj = Record<string, unknown>;

/** Where a block stood: its name, a hash or the table's number, and the cache mark it wore
 *  there. `within`: the mark was on the block's own last content, where a `mid_conv_system`
 *  takes it. */
type Place<N> = N | [N, unknown] | [N, unknown, "within"];

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** `body` with each of its blocks, in order, as `of` answers it: a request's `system`,
 *  `tools` and messages, or a message's own content. */
function mapped(body: Obj, of: (block: unknown) => unknown): Obj {
  const list = (v: unknown) => Array.isArray(v) ? v.map(of) : v;
  return Object.fromEntries(
    Object.entries(body).map(([k, v]) => [
      k,
      k === "system" || k === "tools" || k === "content"
        ? list(v)
        : k === "messages" && Array.isArray(v)
        ? v.map((m) => isObj(m) ? { ...m, content: list(m.content) } : m)
        : v,
    ]),
  );
}

/** A block and the mark it wears, apart. A mark anywhere but last in its object stays in the
 *  block, so putting the two together always gives the text it had. */
function unmarked(block: Obj): { bare: Obj; mark?: unknown; within?: true } {
  const { cache_control: mark, ...bare } = block;
  if (mark !== undefined) {
    return Object.keys(block).at(-1) === "cache_control" ? { bare, mark } : { bare: block };
  }
  if (block.type === "mid_conv_system" && Array.isArray(block.content)) {
    const last = block.content.at(-1);
    if (isObj(last) && Object.keys(last).at(-1) === "cache_control") {
      const { cache_control: inner, ...rest } = last;
      return {
        bare: { ...block, content: [...block.content.slice(0, -1), rest] },
        mark: inner,
        within: true,
      };
    }
  }
  return { bare: block };
}

function marked(block: Obj, mark: unknown, within: boolean): Obj {
  if (!within) return { ...block, cache_control: mark };
  const content = block.content as Obj[];
  return {
    ...block,
    content: [...content.slice(0, -1), { ...content.at(-1), cache_control: mark }],
  };
}

/** A picture's block with `data` as `of` answers it, the ones inside a tool's result too. */
function withData(block: Obj, of: (data: unknown, source: Obj) => unknown): Obj {
  const source = block.source;
  if (isObj(source) && source.type === "base64") {
    return { ...block, source: { ...source, data: of(source.data, source) } };
  }
  if (block.type === "tool_result" && Array.isArray(block.content)) {
    return { ...block, content: block.content.map((b) => isObj(b) ? withData(b, of) : b) };
  }
  return block;
}

const sha = (text: string): string => createHash("sha256").update(text).digest("base64url");

/** A body taken apart: its blocks' texts by hash, and the body with a name for each. */
export interface Split {
  hash: string;
  blocks: Map<string, string>;
  body(name: (hash: string) => number): string;
}

export function split(
  whole: object,
  media?: ReadonlyMap<string, MediaBlock>,
): Split {
  const uris = new Map<unknown, string>();
  for (const [uri, b] of media ?? []) if (isStored(uri)) uris.set(b.data, uri);
  const byUri = (data: unknown) => {
    const uri = uris.get(data);
    return uri === undefined ? data : { uri };
  };
  const blocks = new Map<string, string>();
  const body = mapped(whole as Obj, (block): Place<string> => {
    const { bare, mark, within } = unmarked(
      uris.size > 0 ? withData(block as Obj, byUri) : block as Obj,
    );
    const text = JSON.stringify(bare);
    const hash = sha(text);
    blocks.set(hash, text);
    return within ? [hash, mark, "within"] : mark !== undefined ? [hash, mark] : hash;
  });
  return {
    hash: sha(JSON.stringify(body)),
    blocks,
    body: (name) =>
      JSON.stringify(mapped(body, (at) => {
        const place = at as Place<string>;
        return Array.isArray(place) ? [name(place[0]), ...place.slice(1)] : name(place);
      })),
  };
}

/** The numbers a kept body names. */
export function placesIn(body: string): number[] {
  const out: number[] = [];
  mapped(JSON.parse(body), (at) => {
    const place = at as Place<number>;
    out.push(Array.isArray(place) ? place[0] : place);
    return at;
  });
  return out;
}

/** A kept body put back together, every key where it was. */
export function joined(body: string, text: (n: number) => string): Obj {
  const block = (n: number) => JSON.parse(text(n)) as Obj;
  return mapped(JSON.parse(body), (at) => {
    const place = at as Place<number>;
    return Array.isArray(place)
      ? marked(block(place[0]), place[1], place[2] === "within")
      : block(place);
  });
}

/** A request with its pictures' bytes in place, `load` answering a uri's. A file that is gone
 *  is refused by name: the request cannot be sent as it was. */
export async function filled(
  params: Params,
  load: (uri: string) => Promise<MediaBlock | null>,
): Promise<Params> {
  const uris = new Set<string>();
  const uriOf = (data: unknown) => isObj(data) && typeof data.uri === "string" ? data.uri : null;
  const walk = (of: (data: unknown) => unknown) =>
    mapped(params as unknown as Obj, (b) => isObj(b) ? withData(b, of) : b);
  walk((data) => {
    const uri = uriOf(data);
    if (uri !== null) uris.add(uri);
    return data;
  });
  const bytes = new Map<string, string>();
  for (const uri of uris) {
    const b = await load(uri);
    if (!b) throw new Error(`the request carried ${uri}, which is no longer kept`);
    bytes.set(uri, b.data);
  }
  return walk((data) => bytes.get(uriOf(data) ?? "") ?? data) as unknown as Params;
}

export const packed = (text: string): Uint8Array => deflateRawSync(text);
export const unpacked = (bytes: Uint8Array): string =>
  new TextDecoder().decode(inflateRawSync(bytes));

/* ── rows ─────────────────────────────────────────────────────────────── */

/** The `requests` table's columns as either engine hands them. */
export interface RequestColumns {
  id: string;
  created_at: string;
  agent_id: string | null;
  turn_id: string | null;
  kind: string | null;
  provider: string | null;
  version: string | null;
  since: string;
  hash: string;
  body: string;
  drawn: string | null;
  answer: string | null;
}

/** An answer as its row keeps it: a message as its blocks, a failure as it was told. */
export function answerOf(
  answer: Answer,
): { split?: Split; text(name: (h: string) => number): string } {
  if (!("message" in answer)) return { text: () => JSON.stringify(answer) };
  const s = split(answer.message);
  return { split: s, text: (name) => `{"message":${s.body(name)}}` };
}

/** The numbers a row names, its answer's included. */
export function numbersOf(r: RequestColumns): number[] {
  const message = r.answer === null ? undefined : (JSON.parse(r.answer) as Obj).message;
  return [...placesIn(r.body), ...(message ? placesIn(JSON.stringify(message)) : [])];
}

/** A row read back from its blocks' texts, held to the hash it was kept under. */
export function keptOf(r: RequestColumns, blocks: ReadonlyMap<number, string>): KeptRequest {
  const text = (n: number) => {
    const t = blocks.get(n);
    if (t === undefined) throw new Error(`request ${r.id}: one of its blocks is gone`);
    return t;
  };
  const answer = r.answer === null ? undefined : JSON.parse(r.answer) as Obj;
  const params = joined(r.body, text);
  if (split(params).hash !== r.hash) {
    throw new Error(`request ${r.id}: what is kept is not what was sent`);
  }
  return {
    id: r.id,
    created_at: r.created_at,
    ...(r.agent_id !== null ? { agent_id: r.agent_id } : {}),
    ...(r.turn_id !== null ? { turn_id: r.turn_id } : {}),
    ...(r.kind !== null ? { kind: r.kind as CallKind } : {}),
    ...(r.provider !== null ? { provider: r.provider as ProviderName } : {}),
    ...(r.version !== null ? { version: r.version } : {}),
    since: r.since,
    hash: r.hash,
    params: params as unknown as Params,
    ...(r.drawn !== null ? { drawn: JSON.parse(r.drawn) } : {}),
    ...(answer
      ? {
        answer: (isObj(answer.message)
          ? { message: joined(JSON.stringify(answer.message), text) }
          : answer) as unknown as Answer,
      }
      : {}),
  };
}

export const REQUESTS_DDL = `CREATE TABLE IF NOT EXISTS requests (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  agent_id   TEXT,
  turn_id    TEXT,              -- the step it was made for: joins it to its events
  kind       TEXT,
  provider   TEXT,              -- who it was sent to
  version    TEXT,              -- the liquen that drew it
  since      TEXT NOT NULL,     -- its oldest line's moment: what the retention counts from
  hash       TEXT NOT NULL,
  body       TEXT NOT NULL,     -- the params, a number where each block stood
  drawn      TEXT,              -- what render read that the log does not hold
  answer     TEXT               -- {message}, its blocks numbered too, or {error, status}
);
CREATE UNIQUE INDEX IF NOT EXISTS requests_step ON requests(turn_id, hash)
  WHERE turn_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS requests_since ON requests(since);
CREATE TABLE IF NOT EXISTS blocks (
  n     INTEGER PRIMARY KEY,
  hash  TEXT NOT NULL UNIQUE,
  since TEXT NOT NULL,          -- the latest of the requests that carry it
  body  BLOB NOT NULL           -- deflated
);
CREATE INDEX IF NOT EXISTS blocks_since ON blocks(since);`;

/** The port on SQLite. `writing` is the log's: one transaction, patient with a lock. */
export function createRequests(
  db: DatabaseSync,
  writing: <T>(body: () => T) => Promise<T>,
): Requests {
  const known = db.prepare(
    "SELECT hash, n FROM blocks WHERE hash IN (SELECT value FROM json_each(?))",
  );
  const add = db.prepare("INSERT INTO blocks (hash, since, body) VALUES (?, ?, ?) RETURNING n");
  const raise = db.prepare(
    "UPDATE blocks SET since = ?1 WHERE since < ?1 AND n IN (SELECT value FROM json_each(?2))",
  );
  const put = db.prepare(
    `INSERT INTO requests (id, created_at, agent_id, turn_id, kind, provider, version, since,
       hash, body, drawn) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (turn_id, hash) WHERE turn_id IS NOT NULL DO UPDATE SET hash = excluded.hash
     RETURNING id`,
  );
  const since = db.prepare("SELECT since FROM requests WHERE id = ?");
  const settle = db.prepare("UPDATE requests SET answer = ? WHERE id = ?");
  const find = db.prepare(
    "SELECT * FROM requests WHERE id = ?1 OR turn_id = ?1 ORDER BY id DESC LIMIT 1",
  );
  const texts = db.prepare(
    "SELECT n, body FROM blocks WHERE n IN (SELECT value FROM json_each(?))",
  );

  /** Every block of `s` in the table, by number. */
  const stored = (s: Split, at: string) => {
    const n = new Map(
      (known.all(JSON.stringify([...s.blocks.keys()])) as { hash: string; n: number }[])
        .map((r) => [r.hash, r.n]),
    );
    if (n.size > 0) raise.run(at, JSON.stringify([...n.values()]));
    for (const [hash, text] of s.blocks) {
      if (!n.has(hash)) n.set(hash, (add.get(hash, at, packed(text)) as { n: number }).n);
    }
    return (hash: string) => n.get(hash)!;
  };

  return {
    keepRequest: (r) =>
      Promise.try(() => {
        const s = split(r.params, r.media);
        return writing(() => {
          const body = s.body(stored(s, r.since));
          return (put.get(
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
          ) as { id: string }).id;
        });
      }),

    answerRequest: (id, answer) =>
      Promise.try(() => {
        const a = answerOf(answer);
        return writing(() => {
          const row = since.get(id) as { since: string } | undefined;
          if (!row) return; // the retention took the request while the model answered
          settle.run(a.text(a.split ? stored(a.split, row.since) : () => 0), id);
        });
      }),

    keptRequest: (key) =>
      Promise.try(() => {
        const r = find.get(key) as unknown as RequestColumns | undefined;
        if (!r) return undefined;
        const blocks = texts.all(JSON.stringify(numbersOf(r))) as { n: number; body: Uint8Array }[];
        return keptOf(r, new Map(blocks.map((b) => [b.n, unpacked(b.body)])));
      }),
  };
}
