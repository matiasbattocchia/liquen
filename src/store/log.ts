/**
 * store/log.ts — the EventLog: the central, durable, ordered, pub/sub'd event store.
 *
 * Three operations over one append-only log:
 *   • publish   — write an event (the trigger; no separate publish/notify step)
 *   • read      — a point-in-time, filtered, bounded slice
 *   • subscribe — tail the log, receiving events as they're appended — and, for a
 *                 subscriber that asks, as their lifecycle moves
 *
 * SQLite adapter (`node:sqlite` — in the runtime, survives `deno compile`). **Flattened
 * schema** (open-bsp lineage): every queried scalar is a column; the type-shaped remainder
 * is `payload` (JSON); `status` is the mutable delivery-lifecycle JSON. Wire addresses are
 * `*_address` columns — `id` stays internal-schema-only.
 *
 *   • publish   — an UPSERT keyed on `external_id` (partial UNIQUE): a NEW external id
 *                 INSERTs (and wakes the tail); a KNOWN one MERGES payload/status via
 *                 `json_patch` (open-bsp's before-update merge trigger, verbatim SQLite).
 *                 One mechanism = retry-dedup + echo-reconciliation + edits (§3, §4):
 *                 updates mint no new row, so they never wake a mind — wake-on-insert only.
 *                 A BACKFILL (`extra.backfill`, an import of history) is the one merge that
 *                 fills instead of overwriting: a re-pair re-sends what was already
 *                 received live, and the live row is the richer one.
 *   • read      — an indexed SELECT; filters (and the readable scope, §6) are WHERE clauses,
 *                 so private rows never leave the store.
 *   • subscribe — a poll every POLL_MS, and a local publish wakes it at once. Two
 *                 cursors: appends on `id`, and — only for a subscriber that asked
 *                 (`updates`) — lifecycle moves on `(updated_at, id)`, which is how a
 *                 dispatcher receives the sweeper's re-offer of a failed send.
 *
 * **The store owns the id** (§3): `id uuid DEFAULT uuidv7()` is the Postgres shape, and this
 * adapter is the same shape — SQLite gets a bound `uuidv7()` function, the column defaults to
 * it, and `RETURNING id` hands back what was actually stored. Producers publish a `Draft` and
 * read the id off the result; an explicit id is still accepted (as in a Postgres INSERT that
 * names the column), but nobody has to mint one. Two things follow: ids are UUIDv7 by
 * construction, so `ORDER BY id` IS append order (no rowid, a SQLite-only crutch); and an
 * upsert that MERGES returns the surviving row's id instead of the caller's phantom.
 *
 * Ids are minted while the write lock is held, so mint order = commit order — except for two
 * processes writing in the SAME millisecond, where only the random tail separates them. That
 * sub-ms inversion is accepted: display order is `ts` (real-world event time), not id, and a
 * subscriber gets both rows (`placeIn`).
 */

import { DatabaseSync } from "node:sqlite";
import type {
  CallKind,
  Conversation,
  DeliveryStatus,
  Draft,
  Envelope,
  Event,
  EventId,
  Service,
} from "../types.ts";
import { idAt, newId } from "./id.ts";
import {
  CANCEL_SQL,
  createLocker,
  type Lease,
  LeaseLost,
  type Locker,
  LOCKS_DDL,
  OWNS_SQL,
  RELEASE_SQL,
  sqliteLeases,
} from "./lock.ts";
import {
  AGENTS_DDL,
  AGENTS_TRIGGER,
  CONFIG_VERSION_TRIGGERS,
  createRegistry,
  type Registry,
} from "./agents.ts";
import { CREDENTIALS_DDL, GITHUB_RAISE } from "./credentials.ts";
import { createStanding, RULES_DDL, type Standing } from "./rules.ts";
import {
  type Connections,
  CONNECTIONS_DDL,
  createConnections,
  exempt,
  offSelf,
  SELF_ONLY,
  surfaced,
  UNPREFIX,
} from "./connections.ts";
import { createGates, type Gates, GATES_DDL } from "./gates.ts";
import { createSweeper, type Sweeper } from "./sweep.ts";
import { createRetention, type Retention } from "./retention.ts";
import { createRequests, type Requests, REQUESTS_DDL } from "./requests.ts";
import { bindRoster, ROSTER_VIEWS } from "./roster.ts";
import { routedSession } from "../session.ts";
import { foldName } from "./names.ts";
import { keptIn } from "./storage.ts";
import {
  build,
  buildNames,
  cutOf,
  type Dialect,
  DROP_THREAD,
  eventOf,
  externalOf,
  MAIL_GROUPS,
  MAIL_MAILBOXES,
  MAIL_THREADS,
  type NameColumns,
  nameRowOf,
  offerOf,
  type Row,
  rowOf,
  scrub,
  settles,
  storedAs,
  utcOf,
} from "./events.ts";

/** A bounded, filtered read over the log. Fields AND-combine (the `search` half, §6). */
export interface ReadQuery {
  service?: string;
  connection?: string;
  conversation?: string; // conversation address
  conversations?: string[]; // restrict to this set (RLS-parity: a principal's readable scope, §6)
  from?: string; // sender address
  senders?: string[]; // restrict to this set of sender addresses (the `from` filter, widened)
  /** The name rule (`store/names.ts`) over the names a row denormalizes (§3): what it
   *  calls its room and its author — case and accents folded, every word of the query in
   *  any order. `search` and `send` use these to turn the handle the model was SHOWN — a
   *  name — into the addresses the log keys on, which is the only reason a name is ever
   *  matched: the filters themselves stay exact, over addresses. */
  conversationName?: string;
  senderName?: string;
  after?: string; // events after this TIMESTAMP (event time — Slack-search semantics, §6)
  before?: string; // events before this TIMESTAMP
  /** Bounds on the log's own order — `id` (UUIDv7, append order, §3) — strict, like the
   *  time bounds, but on a unique key, so nothing shares the bound: the rows right beside
   *  one row (`search around`), where a clock that ticks by the second would lose a burst
   *  stamped on the same instant. */
  afterId?: EventId;
  beforeId?: EventId;
  /** Rows that reference this kept object (`refs`, §8): under an agent's law, whether the
   *  agent may read it. */
  uri?: string;
  /** Rows whose text parts hold this fragment, or any one of these: literal, case and
   *  accents folded (`fold`, the name rule's form). */
  text?: string | string[];
  types?: Event["type"][]; // restrict to these event types
  /** Rows whose lifecycle stands at this stage (`status.state`, indexed). A dispatcher
   *  opens on `queued`: every offer made before it existed, read off the rows. */
  state?: DeliveryStatus;
  /** `false` ⇒ drop silenced rows (`extra.backfill` · `archived`, and `muted` · `crowded`
   *  unless `addressed`: imported history, archived chats, and muted or crowded rooms'
   *  traffic that is not for the account, §5; `silenced` in render.ts is the same rule).
   *  The TURN WINDOW passes it: those rows
   *  reach no prompt (render drops them), so reading them would spend the window's N
   *  slots on rows that are then thrown away — a window of pure history renders empty.
   *  Omitted ⇒ included, which is what `search` wants: silenced rows are its whole point. */
  silenced?: boolean;
  /** `true` ⇒ only the rows a muted or a crowded room silenced: what the window leaves
   *  out and counts (§5). History and archived chats are no part of it. */
  hushed?: true;
  /** `false` ⇒ drop rows in a broadcast (a calendar, a status feed); `true` ⇒ only those.
   *  `send` asks both ways: its destination is never a broadcast, and a primary calendar
   *  shares its address with the account's own mailbox. Omitted ⇒ both. */
  broadcasts?: boolean;
  /** Exact match on the wire's artifact id (`envelope.external_id`) — how a dispatcher
   *  finds the row a `re` points at. */
  externalId?: string;
  /** Rows whose handle (render's `shortId`: the id's hex tail) is this — how a line the
   *  model was shown is found again, anywhere in the log. Hex only, so it is no pattern. */
  handle?: string;
  limit?: number; // keep only the most recent N (still returned in append order)
  /** Keep only the EARLIEST N — the lines right after a bound, where `limit` would hand back
   *  the conversation's tail instead (`search around`, §6). Exclusive with `limit`. */
  first?: number;
  /** `false` ⇒ drop rows that are copies of another (`extra.via`: the mirror's CC of a turn
   *  onto a surface, or of a surface line into the mind). `search` passes it: a copy's
   *  original is a row of its own and matches on its own, so no sentence is a hit twice. */
  copies?: boolean;
  /** The visibility law (§6), applied in the engine BEFORE `limit` — RLS `USING`
   *  semantics: the window fills with N *visible* events, never N-minus-the-private-ones.
   *  `scoped()` pins it; on Postgres it is the role's policy and the field disappears. */
  law?: Law;
  /** Row-level predicate applied BEFORE `limit`, in JS over the rows the engine returns —
   *  a caller's own narrowing that no column expresses. */
  filter?: Filter;
}

export type Listener = (event: Event) => void;
export type Filter = (event: Event) => boolean;

/** A visibility law as the SQL boolean it is (§6): an expression over one event's columns
 *  — `events.service`, `events.connection_address`, `events.conversation_address`,
 *  `events.timestamp` — that may join the store's other relations (`memberships`,
 *  `connections`, the roster views). Bindings are NAMED, so a law composes into any
 *  statement — a read's WHERE, the tail's cursor scan, a draft's check — without
 *  renumbering anything; a law's names must not collide with another's. On Postgres the
 *  same expression is the role's RLS `USING` and `WITH CHECK`. */
export interface Law {
  sql: string;
  params: Record<string, string | number | null>;
}

/** Two laws, both binding. */
export function both(a: Law | undefined, b: Law | undefined): Law | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  for (const k of Object.keys(a.params)) {
    if (k in b.params && a.params[k] !== b.params[k]) {
      throw new Error(`law: binding $${k} bound twice, to different values`);
    }
  }
  return { sql: `(${a.sql}) AND (${b.sql})`, params: { ...a.params, ...b.params } };
}

export interface SubscribeOptions {
  /** Deliver everything after the event with this id (at-least-once catch-up). Omit ⇒ live.
   *  Positions the append stream only: updates always start live. */
  from?: EventId;
  /** The visibility law (§6): delivery itself is filtered, in the engine — a socket only
   *  carries the rows the role may see. */
  law?: Law;
  /** Narrow the stream (e.g. a Slack connection ignores email). */
  filter?: Filter;
  /** Also deliver a row each time its lifecycle moves (an UPDATE), as it then stands. The
   *  dispatcher rides this: a re-offer is a `queued` stamp on a row that exists. Off, the
   *  stream is appends only — a stamp or a receipt never wakes a mind. */
  updates?: boolean;
}

/** The mutable delivery lifecycle (open-bsp): timestamps per stage, merged on update (§3).
 *  A `null` value removes the key (json_patch's law). */
export interface DeliveryPatch {
  external_id?: string; // backfilled by the dispatcher (echo-reconciliation key, §4)
  status?: Record<string, string | number | null>; // e.g. { state: "dispatched", dispatched_at: iso } — json-merged into `status`
  /** The wire naming its own side in the SEND RESPONSE (§4) — stamped with `dispatched_at`,
   *  so sender-presence means "on the wire", not "echo arrived". Fill-only: the echo's
   *  later merge still contributes what only it knows (the pushname). */
  sender?: { address: string; name?: string };
  /** The conversation the wire filed the row in, when the post is what decides it (a mail
   *  opening a thread is addressed at the id it minted): the row MOVES there, its kind
   *  and name as given. */
  conversation?: Pick<Conversation, "address" | "kind" | "name">;
}

/** Capability slices — a consumer can depend on exactly what it's allowed (RLS parity, §6). */
export interface Appender {
  /** PUBLISH. Durably append; the write itself is the trigger. Upsert on `external_id`:
   *  known id ⇒ merge (no wake) · new/absent ⇒ insert (wakes). A PARTLESS draft is
   *  merge-ONLY (§3): it patches the row its external_id names, and when that row doesn't
   *  exist NOTHING is stored — null (single) or omitted (batch); so it goes for a
   *  `permission_response` on a use some ruling already settled (§9). Takes `Draft`s — the
   *  store mints event ids — and returns the STORED events, so callers read `.id` off the
   *  result. A batch is ONE transaction: all of it lands, or none. */
  publish(event: Draft, opts?: PublishOptions): Promise<Event | null>;
  publish(events: Draft[], opts?: PublishOptions): Promise<Event[]>;
  /** PUBLISH, and DROP A LEASE, in one transaction (§2). This is how a turn ends: its last
   *  events and its turn-lease release become visible together, so the wake they fire can
   *  never find the lease still held — that bounced wake was a real stalled-cycle bug. */
  publishAndRelease(event: Draft, lease: Lease, opts?: PublishOptions): Promise<Event | null>;
  publishAndRelease(events: Draft[], lease: Lease, opts?: PublishOptions): Promise<Event[]>;
}
export interface PublishOptions {
  /** RLS `WITH CHECK` (§6): every draft is held to this law inside the writing transaction,
   *  before anything lands — one refused draft aborts the batch, as Postgres aborts the
   *  INSERT. The refusal names the draft's type. */
  check?: Law;
  /** The writer's read law: a reference grants nothing (§8), so every kept object a draft
   *  names must already be the writer's to read — an event it can read references it — or
   *  be referenced by no event at all, which is how the writer's own upload stands.
   *  Checked in the same transaction as `check`. */
  reads?: Law;
}
/** One set of names some rows wear (`names`): the service and the two addresses they are
 *  keyed on, the names they carry for each, and the first and the last row that wore the
 *  set — ids, so in append order. */
export interface NameRow {
  service?: string;
  conversation?: string;
  sender?: string;
  conversationName?: string;
  senderName?: string;
  first: EventId;
  last: EventId;
}

export interface Reader {
  /** QUERY. A point-in-time slice in append order. The escape hatch beyond a pushed event. */
  read(query?: ReadQuery): Promise<Event[]>;
  /** The names the rows a query reaches wear, one row per distinct set, the first worn
   *  first: who an address has been called, without reading its rows. The query's filters
   *  and law narrow as they do a read's; `limit`, `first` and `filter` do not apply. */
  names?(query: ReadQuery): Promise<NameRow[]>;
  /** The law, asked of ONE event — as it would stand in the log, whether or not it does.
   *  What `publish` asks of every draft under a `check`. */
  admits(law: Law, event: { ts?: string; envelope: Envelope }): Promise<boolean>;
}
export interface Subscriber {
  /** TAIL. Receive appended events, across processes. Returns unsubscribe. At-least-once. */
  subscribe(listener: Listener, opts?: SubscribeOptions): () => void;
}

/** One model call's spend, as the metered transport reports it (§2: a table, not the log —
 *  the tail ignores it, so recording usage never wakes anyone). */
export interface UsageRow {
  created_at: string;
  agent_id?: string;
  /** The call's turn — the join key back to the log: the events this spend produced carry
   *  the same `payload.turn_id`, so a row's cost resolves to a conversation (§2). */
  turn_id?: string;
  /** What the call was for — a turn, or the checkpoint that displaced one (§5). Two calls
   *  in the same turn differ only here, so maintenance spend is a WHERE, not forensics. */
  kind?: CallKind;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
}

/** A read of spend: one agent's rows, those its steps metered (`turns`, by `turn_id`), those
 *  metered strictly inside a time window (`after`, `before`: ISO stamps on `created_at`), the
 *  most recent `limit` — in the order they were metered either way. */
export interface SpendQuery {
  agentId?: string;
  turns?: string[];
  after?: string;
  before?: string;
  limit?: number;
}

/** One request the egress proxy re-originated toward a fronted host (§2: a table, not the
 *  log — like spend, recording it never wakes anyone). Never the token, the headers or the
 *  body: what was asked of which host, and what the host answered. */
export interface EgressRow {
  created_at: string;
  agent_id?: string;
  method: string;
  host: string; // the dialed authority: `host`, or `host:port` off 443
  path: string;
  status: number;
  swapped: boolean; // a placeholder got a real credential
}

/** A read of egress, the spend read's shape: one agent's, inside a window, the most recent
 *  `limit`, in the order they were made. */
export interface EgressQuery {
  agentId?: string;
  after?: string;
  before?: string;
  limit?: number;
}

/** The egress table's columns as a row hands them. */
export interface EgressTableRow {
  created_at: string;
  agent_id: string | null;
  method: string;
  host: string;
  path: string;
  status: number;
  swapped: number | boolean;
}

/** An egress row as `egress` took it. */
export function egressOf(r: EgressTableRow): EgressRow {
  return {
    created_at: r.created_at,
    ...(r.agent_id !== null ? { agent_id: r.agent_id } : {}),
    method: r.method,
    host: r.host,
    path: r.path,
    status: Number(r.status),
    swapped: Boolean(r.swapped),
  };
}

/** The usage table's columns as a row hands them, a null standing for an absent field. */
export interface SpendRow {
  created_at: string;
  agent_id: string | null;
  turn_id: string | null;
  kind: string | null;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
}

/** A usage row as `meter` took it. */
export function usageOf(r: SpendRow): UsageRow {
  return {
    created_at: r.created_at,
    ...(r.agent_id !== null ? { agent_id: r.agent_id } : {}),
    ...(r.turn_id !== null ? { turn_id: r.turn_id } : {}),
    ...(r.kind !== null ? { kind: r.kind as CallKind } : {}),
    model: r.model,
    input_tokens: Number(r.input_tokens),
    output_tokens: Number(r.output_tokens),
    ...(r.cache_read_tokens !== null ? { cache_read_tokens: Number(r.cache_read_tokens) } : {}),
    ...(r.cache_write_tokens !== null ? { cache_write_tokens: Number(r.cache_write_tokens) } : {}),
  };
}

export type Log =
  & Appender
  & Reader
  & Subscriber
  & Locker
  & Registry
  & Standing
  & Connections
  & Gates
  & Sweeper
  & Retention
  & Requests
  & {
    /** Record one model call's spend. Fire-and-forget telemetry — never read on the hot path. */
    meter(row: UsageRow): Promise<void>;
    /** Read spend back: what the metered calls cost, joined to the log by `turn_id` — an
     *  operator's read, never the hot path's. */
    spend(query?: SpendQuery): Promise<UsageRow[]>;
    /** Record one request the egress proxy made. Fire-and-forget like `meter`. */
    egress(row: EgressRow): Promise<void>;
    /** Read the proxy's requests back — an operator's read, never the hot path's. */
    requests(query?: EgressQuery): Promise<EgressRow[]>;
    /** Delivery bookkeeping on an already-published event: backfill `external_id`, merge
     *  `status` stages. An UPDATE — no new row: the append stream never sees it, only a
     *  subscriber that asked for `updates` does (§3, §4). */
    setDelivery(id: EventId, patch: DeliveryPatch): Promise<void>;
    /** The wire's word on what a conversation IS, applied to every row it already has:
     *  `kind` is stamped by ingest from a platform fact (§3), and the upsert fills it once,
     *  so a room the platform describes anew keeps its old label on every earlier row
     *  until this rewrites them. An UPDATE that wakes nobody. */
    stampKind(
      service: Service,
      conversation: string,
      kind: NonNullable<Conversation["kind"]>,
    ): Promise<void>;
    /** Who steers an agent (§4): the entry's list, else the roster when its account is
     *  the org's, else itself. Live — read off the registry and the connections map. */
    principalsOf(agentId: string): Promise<string[]>;
    close(): Promise<void>;
  };

const DB_FILE = "log.db";
/** The read's engine-specific expressions, as SQLite's JSON functions write them. */
export const SQLITE: Dialect = {
  state: "json_extract(status, '$.state')",
  unflagged: (key) => `json_extract(extra, '$.${key}') IS NOT 1`,
  lacks: (key) => `json_extract(extra, '$.${key}') IS NULL`,
  holds: (needles) => ({
    sql: `holds(text, ${needles.map(() => "?").join(", ")})`,
    params: needles,
  }),
};
// how often a subscription looks past its cursor: the latency of a row another process
// wrote. A publish in this process wakes this process's subscriptions at once.
const POLL_MS = 300;
/** How long a tail goes on looking for a row that comes into its reach after it landed. A
 *  room may open to the subscriber a moment after a line lands in it: one message two
 *  accounts deliver is one row, and each delivery enrolls its own member. And a row may land
 *  under one already delivered: two processes mint in one millisecond, or their clocks are
 *  not the same. */
const SETTLE_MS = 5_000;

/** One stream a tail follows. Its key orders its rows and compares as text. */
export interface Stream {
  key(r: Row): string;
  /** Where the keys of a moment begin. */
  at(ms: number): string;
  /** The newest key there is, as `m`. */
  newest: string;
  /** What stands past `$cursor` and is not in `$given`, a JSON list of keys, in order. */
  after: string;
}

/** A tail's two streams: what is appended, and, for a subscriber that asked (`updates`), what
 *  moved after it landed. `updated_at > created_at` keeps a fresh insert off the second, and
 *  the id in its key breaks the tie a batch stamp leaves, one `updated_at` across every row it
 *  touched. The law (§6) is in the scan itself: a row the subscriber may not see never leaves
 *  the engine. `listed` is the engine's select of the keys in `$given`. */
export function streamsOf(
  law: Law | undefined,
  listed: string,
): { appends: Stream; moves: Stream } {
  const seen = law ? ` AND (${law.sql})` : "";
  return {
    appends: {
      key: (r) => r.id,
      at: idAt,
      newest: "SELECT MAX(id) AS m FROM events",
      after: `SELECT * FROM events WHERE id > $cursor AND id NOT IN (${listed})${seen}
        ORDER BY id ASC`,
    },
    moves: {
      key: (r) => `${r.updated_at} ${r.id}`,
      at: (ms) => new Date(ms).toISOString(),
      newest: `SELECT updated_at || ' ' || id AS m FROM events WHERE updated_at > created_at
        ORDER BY updated_at DESC, id DESC LIMIT 1`,
      after: `SELECT * FROM events WHERE updated_at > created_at
          AND updated_at >= substr($cursor, 1, 24) AND updated_at || ' ' || id > $cursor
          AND updated_at || ' ' || id NOT IN (${listed})${seen}
        ORDER BY updated_at ASC, id ASC`,
    },
  };
}

/** A tail's place in a stream, from the key `start` on. A write's ring looks at what landed
 *  past the last look, so a bulk import costs each row once. The poll looks back
 *  `SETTLE_MS` too, less what was given: every row is given once, whatever lands around it,
 *  and a poll costs what landed lately, not since the start. */
export function placeIn(stream: Stream, start: string) {
  let head = start; // where the last look ended
  let settled = start; // up to here nothing is looked at again
  let due = start; // up to where this look may settle
  const given = new Set<string>();
  return {
    /** What a look binds. A look back may settle up to `SETTLE_MS` before it began, and a
     *  ring's look nothing, since it did not look there. */
    look(back: boolean): { cursor: string; given: string } {
      due = back ? stream.at(Date.now() - SETTLE_MS) : settled;
      return back
        ? { cursor: settled, given: JSON.stringify([...given]) }
        : { cursor: head, given: "[]" };
    },
    give(r: Row): void {
      const key = stream.key(r);
      given.add(key);
      if (key > head) head = key;
    },
    /** A look is over. `newest` is the last key there was before it, given or hidden; with no
     *  law nothing is hidden, and the last one given is the newest. What settles is what a
     *  look back had `SETTLE_MS` to find, however long the look or the listener took. */
    looked(newest = head): void {
      if (newest > head) head = newest;
      const end = newest < due ? newest : due;
      if (end <= settled) return;
      settled = end;
      for (const key of given) if (key <= settled) given.delete(key);
    },
  };
}

/** What a tail does with each row. Nobody waits on a tail, so what the filter or the listener
 *  throws is said here, and the row is passed like any other: the next one is delivered. */
export function handing(listener: Listener, opts: SubscribeOptions): (r: Row) => void {
  return (r) => {
    try {
      const e = eventOf(r);
      if (!opts.filter || opts.filter(e)) listener(e);
    } catch (err) {
      console.error(`[log] a subscriber failed on event ${r.id}: ${err}`);
    }
  };
}
/** How many BUSY write-lock waits a write sits out beyond the engine's own (`busy_timeout`),
 *  and the pause between them. See `writing`. */
const BUSY_RETRIES = 1;
const BUSY_RETRY_MS = 250;
const isBusy = (err: unknown): boolean =>
  err instanceof Error && /database is locked|SQLITE_BUSY/.test(err.message);

/** Open (or create) a SQLite-backed, multi-process Log rooted at `dir`. `now` is the
 *  clock the lease reads (§9): a test moves it to age a lease instead of waiting one out. */
export async function openLog(
  dir: string,
  opts: { now?: () => number } = {},
): Promise<Log> {
  await Deno.mkdir(dir, { recursive: true });
  const db = new DatabaseSync(`${dir}/${DB_FILE}`);
  // the store's id authority: Postgres writes `DEFAULT uuidv7()`, SQLite needs the function
  // bound first — same DDL, same guarantee (evaluated at INSERT, under the write lock).
  db.function("uuidv7", () => newId());
  // the name rule (`store/names.ts`), bound so the name columns are filtered in the engine:
  // case and accents folded, so `Álvaro` and `ALVARO` are one needle
  db.function("fold", { deterministic: true }, (s) => (s == null ? null : foldName(String(s))));
  // the text rule over that fold: the row folded once, then each needle looked for in it
  db.function("holds", { deterministic: true, varargs: true }, (s, ...needles) => {
    if (s == null) return 0;
    const folded = foldName(String(s));
    return needles.some((n) => folded.includes(String(n))) ? 1 : 0;
  });
  // the routing function (`session.ts`) bound, so the law asks the ONE decision (§4) in SQL
  db.function(
    "routed",
    { deterministic: true },
    (service, connection) =>
      routedSession({ service: String(service), connection_address: String(connection) }),
  );
  bindRoster(db); // the handle rules the roster views read
  // A log that cannot be read must say so once, in a sentence naming itself. Every child
  // of the org opens this file, so a corrupt one otherwise arrives as four stack traces
  // every few seconds, none of them saying which file or what to do about it — and the
  // supervisor restarts them forever. `.recover` rebuilds what is still there.
  // Every child opens it at the same instant, and the first to open a WAL left by an
  // unclean stop replays it under a lock: the check waits that out like any read, and a
  // lock still held past the wait is a fault the supervisor retries, never corruption.
  // the keys that tie a row to its agent are enforced per connection (§9)
  db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
  let health: string | undefined;
  try {
    health = (db.prepare("PRAGMA quick_check(1)").get() as { quick_check: string }).quick_check;
  } catch (err) {
    if (isBusy(err)) {
      db.close();
      throw new Deno.errors.Busy(`the log at ${dir}/${DB_FILE} stayed locked: ${err}`);
    }
    health = err instanceof Error ? err.message : undefined;
  }
  if (health !== "ok") {
    db.close();
    throw new Error(
      `the log at ${dir}/${DB_FILE} is corrupt (${health ?? "unreadable"}) — rebuild it with ` +
        `\`sqlite3 ${DB_FILE} .recover | sqlite3 recovered.db\`, keeping the original until ` +
        `the copy checks out`,
    );
  }
  // a store with no log yet is made by the DDL below, at the version it creates
  const made = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'",
  ).get() === undefined;
  db.exec(
    `PRAGMA journal_mode=WAL;
     PRAGMA synchronous=NORMAL;
     CREATE TABLE IF NOT EXISTS events (
       id     TEXT PRIMARY KEY DEFAULT (uuidv7()),  -- uuidv7: identity AND append order
       external_id          TEXT,              -- platform id; the upsert/merge key (mutable)
       type                 TEXT NOT NULL,
       service              TEXT,
       connection_address     TEXT,
       conversation_address TEXT,
       conversation_name    TEXT,
       conversation_kind    TEXT,              -- direct | group | channel (ingest-stamped, §3)
       session_id           TEXT,              -- harness session (agent authorship)
       sender_address       TEXT,
       sender_name          TEXT,
       agent_id             TEXT,              -- null = the world wrote it
       timestamp            TEXT NOT NULL,     -- event time (platform inbound / append internal)
       created_at           TEXT NOT NULL,
       updated_at           TEXT NOT NULL,
       text                 TEXT,              -- derived from parts — the search column
       parts                TEXT,              -- the event body (JSON array); absent = merge-only
       payload              TEXT NOT NULL,     -- what the event MEANS: action · refs · turn keys (§3)
       extra                TEXT,              -- sidecar JSON, json_patch-merged (§3)
       status               TEXT               -- delivery lifecycle JSON, json_patch-merged
     );
     CREATE UNIQUE INDEX IF NOT EXISTS events_external
       ON events(external_id) WHERE external_id IS NOT NULL;
     -- a room's rows in the log's order, so a read that names a room walks that room alone.
     -- The id is what has the planner take it over \`events_ref\`: a store keeps no
     -- statistics, and a read that names a type too could walk every message of the org
     CREATE INDEX IF NOT EXISTS events_room ON events(conversation_address, id);
     DROP INDEX IF EXISTS events_conv;
     CREATE INDEX IF NOT EXISTS events_timestamp ON events(timestamp);
     CREATE INDEX IF NOT EXISTS events_session ON events(session_id);
     CREATE INDEX IF NOT EXISTS events_agent ON events(agent_id);
     -- the update stream's cursor: rows whose lifecycle moved after they landed
     CREATE INDEX IF NOT EXISTS events_updated ON events(updated_at, id)
       WHERE updated_at > created_at;
     -- the sweeper's scan: the state is the one lifecycle key it selects on
     CREATE INDEX IF NOT EXISTS events_state ON events(json_extract(status, '$.state'));
     -- which events reference which kept object (§8): who may read it, and whether it is
     -- still wanted. Written with the event, from the parts it stores
     CREATE TABLE IF NOT EXISTS refs (
       uri      TEXT NOT NULL,
       event_id TEXT NOT NULL,
       PRIMARY KEY (uri, event_id)
     ) WITHOUT ROWID;
     CREATE INDEX IF NOT EXISTS refs_event ON refs(event_id);
     CREATE TABLE IF NOT EXISTS usage (   -- telemetry, NOT events (§2): append-only spend
       created_at         TEXT NOT NULL,
       agent_id           TEXT,
       turn_id            TEXT,              -- the call's turn: joins spend back to the log
       kind               TEXT,              -- what it paid for: a think, or a checkpoint
       model              TEXT NOT NULL,
       input_tokens       INTEGER NOT NULL,
       output_tokens      INTEGER NOT NULL,
       cache_read_tokens  INTEGER,
       cache_write_tokens INTEGER
     );
     CREATE TABLE IF NOT EXISTS egress (  -- telemetry, NOT events (§2): the proxy's requests
       created_at TEXT NOT NULL,
       agent_id   TEXT,
       method     TEXT NOT NULL,
       host       TEXT NOT NULL,
       path       TEXT NOT NULL,
       status     INTEGER NOT NULL,
       swapped    INTEGER NOT NULL
     );
     CREATE INDEX IF NOT EXISTS egress_created ON egress(created_at);
     CREATE INDEX IF NOT EXISTS usage_created ON usage(created_at);
     ${REQUESTS_DDL}
     ${LOCKS_DDL}
     ${AGENTS_DDL}
     ${RULES_DDL}
     ${CONNECTIONS_DDL}
     ${GATES_DDL}`,
  );
  // schema versions below the current one are rewritten in place, exactly once
  if (made && versionOf(db) === 0) setVersion(db, VERSION);
  else migrate(db);
  db.exec(AGENTS_TRIGGER);
  db.exec(CONFIG_VERSION_TRIGGERS);
  db.exec(ROSTER_VIEWS); // who steers whom, derived: the relations the law joins (§4, §6)
  const connections = createConnections(db); // the gate below reads its table
  const registry = createRegistry(db);

  const upsert = db.prepare(
    `INSERT INTO events (id, external_id, type, service, connection_address,
       conversation_address, conversation_name, conversation_kind, session_id,
       sender_address, sender_name, agent_id, timestamp, created_at, updated_at,
       text, parts, payload, extra, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(external_id) WHERE external_id IS NOT NULL DO UPDATE SET
       -- a BACKFILL (extra.backfill — an import of history) FILLS, never overwrites: the
       -- row it meets was written live, and live is the richer view (a history file part
       -- carries no uri; the live one names the bytes on disk), and its marks stay off a
       -- row that was never history. Anything else with parts is a re-statement of the
       -- body — a retry, an echo — and lands as said. An EXPIRED row (retention.ts) keeps
       -- its body cleared: what the log no longer holds, a redelivery does not bring back
       parts      = CASE WHEN json_extract(events.status, '$.expired_at') IS NOT NULL
                         THEN events.parts
                         WHEN json_extract(excluded.extra, '$.backfill') = 1
                         THEN coalesce(events.parts, excluded.parts)
                         ELSE coalesce(excluded.parts, events.parts) END,
       payload    = json_patch(events.payload, excluded.payload),
       extra      = CASE WHEN excluded.extra IS NULL THEN events.extra
                         WHEN json_extract(events.status, '$.expired_at') IS NOT NULL
                         THEN events.extra
                         WHEN json_extract(excluded.extra, '$.backfill') = 1 THEN events.extra
                         ELSE json_patch(coalesce(events.extra, '{}'), excluded.extra) END,
       status     = CASE WHEN excluded.status IS NULL THEN events.status
                         ELSE json_patch(coalesce(events.status, '{}'), excluded.status) END,
       text       = CASE WHEN json_extract(events.status, '$.expired_at') IS NOT NULL
                         THEN events.text
                         WHEN json_extract(excluded.extra, '$.backfill') = 1
                         THEN coalesce(events.text, excluded.text)
                         ELSE coalesce(excluded.text, events.text) END,
       -- identity FILLS, never overwrites (§3): write-once facts — the first NON-EMPTY
       -- writer wins. Overwrite is the openbsp Instagram-echo bug (the wire's view of our
       -- own message is peer-shaped, and merging it flipped direction — their
       -- preserve_message_direction trigger is the scar); pure insert-only was the
       -- inherited overcorrection that froze a stub's empty envelope onto the real
       -- message. Empty string counts as empty (stubs wrote '').
       sender_address = CASE WHEN coalesce(events.sender_address, '') = ''
                             THEN excluded.sender_address ELSE events.sender_address END,
       sender_name    = CASE WHEN coalesce(events.sender_name, '') = ''
                             THEN excluded.sender_name ELSE events.sender_name END,
       conversation_address = CASE WHEN coalesce(events.conversation_address, '') = ''
                             THEN excluded.conversation_address ELSE events.conversation_address END,
       conversation_name    = CASE WHEN coalesce(events.conversation_name, '') = ''
                             THEN excluded.conversation_name ELSE events.conversation_name END,
       conversation_kind    = CASE WHEN coalesce(events.conversation_kind, '') = ''
                             THEN excluded.conversation_kind ELSE events.conversation_kind END,
       agent_id   = CASE WHEN events.agent_id IS NULL THEN excluded.agent_id
                         ELSE events.agent_id END,
       session_id = CASE WHEN events.session_id IS NULL THEN excluded.session_id
                         ELSE events.session_id END,
       updated_at = excluded.updated_at
     RETURNING id, parts`, // the STORED row: minted in write(), or the survivor of a merge
  );
  // a row's references follow the parts it stores, whichever writer's they are
  const unref = db.prepare("DELETE FROM refs WHERE event_id = ?");
  const ref = db.prepare("INSERT OR IGNORE INTO refs (uri, event_id) VALUES (?, ?)");
  const refer = (id: string, parts: string | null) => {
    unref.run(id);
    for (const uri of keptIn(parts === null ? null : JSON.parse(parts))) ref.run(uri, id);
  };
  // a reference grants nothing (§8): a kept object a writer names is one an event the
  // writer may read references, or one no event references yet (its own upload)
  const readers = new Map<string, ReturnType<typeof db.prepare>>();
  const unreferenced = db.prepare("SELECT 1 AS x FROM refs WHERE uri = ? LIMIT 1");
  const mayName = (law: Law, uri: string): boolean => {
    let stmt = readers.get(law.sql);
    if (stmt === undefined) {
      stmt = db.prepare(
        `SELECT 1 AS x FROM refs JOIN events ON events.id = refs.event_id
          WHERE refs.uri = $r_uri AND (${law.sql}) LIMIT 1`,
      );
      readers.set(law.sql, stmt);
    }
    return stmt.get({ ...law.params, r_uri: uri }) !== undefined ||
      unreferenced.get(uri) === undefined;
  };
  // the merge-only path (§3): a PARTLESS draft is a patch, not an event — receipts and
  // lifecycle stamps reference a message; if the message isn't here, there is nothing to
  // stamp and NOTHING is stored (out-of-order tolerance dropped on purpose: a delivery
  // stamp for a message never seen is worth nothing, and the stub it used to insert was
  // a message-shaped ghost that polluted search and froze its empty envelope onto the
  // real row when the message finally arrived)
  const patch = db.prepare(
    `UPDATE events SET
       payload    = json_patch(payload, ?1),
       extra      = CASE WHEN ?2 IS NULL THEN extra
                         ELSE json_patch(coalesce(extra, '{}'), ?2) END,
       status     = CASE WHEN ?3 IS NULL THEN status
                         ELSE json_patch(coalesce(status, '{}'), ?3) END,
       updated_at = ?4
     WHERE external_id = ?5
     RETURNING id`,
  );
  // the frontier gate (§4): only a REGISTERED (and live) connection may log — an event on
  // an unknown or soft-deleted account is refused before anything lands. `local` is the
  // substrate's own service (minds, DMs), not a connected account: exempt. A self-only
  // account takes a line on its mind surfaces alone: an owned one's chat with itself, a
  // shared one's members' DMs, each the alias an agent's own person writes in
  const registered = db.prepare(
    `SELECT json_extract(extra, '$.${SELF_ONLY}') IS 1 AS self_only FROM connections
      WHERE service = ? AND address = ? AND deleted_at IS NULL`,
  );
  const selfChat = db.prepare(
    `SELECT 1 AS x FROM aliases
      WHERE service = ? AND connection = ? AND conversation = ? AND principal = agent_id`,
  );
  // what lands on a surface is marked there (`surfaced`), whoever wrote it
  const bound = db.prepare(
    "SELECT connection FROM aliases WHERE service = ? AND conversation = ?",
  );
  const marked = (d: Draft): Draft => {
    const { service, conversation } = d.envelope;
    if (service === "local") return d;
    return surfaced(d, bound.all(service, conversation.address) as { connection: string }[]);
  };
  const mark = db.prepare(
    `UPDATE events SET
       external_id = coalesce(?, external_id),
       status      = CASE WHEN ?2 IS NULL THEN status
                          ELSE json_patch(coalesce(status, '{}'), ?2) END,
       -- sender FILLS, never overwrites (§3 identity rule) — the dispatcher's send-response
       -- stamp and the echo's later merge share one law: first non-empty wins
       sender_address = CASE WHEN coalesce(sender_address, '') = ''
                             THEN coalesce(?5, sender_address) ELSE sender_address END,
       sender_name    = CASE WHEN coalesce(sender_name, '') = ''
                             THEN coalesce(?6, sender_name) ELSE sender_name END,
       -- the wire's filing moves the row: a thread opened by this send lives at its id
       conversation_address = coalesce(?7, conversation_address),
       conversation_kind    = CASE WHEN ?7 IS NULL THEN conversation_kind ELSE ?8 END,
       conversation_name    = CASE WHEN ?7 IS NULL THEN conversation_name ELSE ?9 END,
       updated_at  = ?3
     WHERE id = ?4`,
  );
  // `updated_at` stays: a relabel is not a delivery, and the update stream is for those
  const relabel = db.prepare(
    `UPDATE events SET conversation_kind = ?1
     WHERE service = ?2 AND conversation_address = ?3
       AND coalesce(conversation_kind, '') <> ?1`,
  );
  const byExternal = db.prepare("SELECT id FROM events WHERE external_id = ?");
  const absorb = db.prepare(
    `UPDATE events SET
       parts      = coalesce((SELECT parts FROM events WHERE id = ?1), parts),
       payload    = json_patch(payload, (SELECT payload FROM events WHERE id = ?1)),
       status     = CASE WHEN (SELECT status FROM events WHERE id = ?1) IS NULL THEN status
                         ELSE json_patch(coalesce(status, '{}'),
                                         (SELECT status FROM events WHERE id = ?1)) END,
       updated_at = ?2
     WHERE id = ?3`,
  );
  const drop = db.prepare("DELETE FROM events WHERE id = ?");
  // a law over ONE event that is not (yet) a row: the columns it reads, bound as a row
  // named the way the law names the table
  const trials = new Map<string, ReturnType<typeof db.prepare>>();
  const trial = (law: Law) => {
    let stmt = trials.get(law.sql);
    if (stmt === undefined) {
      stmt = db.prepare(
        `SELECT (${law.sql}) AS ok FROM (SELECT $e_service AS service,
           $e_connection AS connection_address, $e_conversation AS conversation_address,
           $e_ts AS timestamp, NULL AS extra) AS events`,
      );
      trials.set(law.sql, stmt);
    }
    return stmt;
  };
  const admits = (law: Law, e: { ts?: string; envelope: Envelope }): boolean => {
    const { service, connection_address, conversation } = e.envelope;
    const r = trial(law).get({
      ...law.params,
      e_service: service,
      e_connection: connection_address,
      e_conversation: conversation.address,
      e_ts: e.ts === undefined ? null : utcOf(e.ts),
    }) as { ok: number | null };
    return r.ok === 1;
  };
  const steers = db.prepare(
    "SELECT principal FROM principals WHERE agent_id = ? ORDER BY rank, principal",
  );
  const unlock = db.prepare(RELEASE_SQL);
  const owns = db.prepare(OWNS_SQL);
  const cancel = db.prepare(CANCEL_SQL);
  const ruled = db.prepare(
    `SELECT 1 AS x FROM events
      WHERE type = 'permission_response' AND json_extract(payload, '$.ref_id') = ?`,
  );
  // this log's live subscriptions: an insert made here wakes them at once, and one made by
  // another process reaches them at their next poll
  const tails = new Set<() => void>();
  const wake = () => tails.forEach((pump) => pump());
  // the lease's doorbell (§2): while this process holds a turn, a `control` row landing from
  // any process has the holder read its mark now, not at its next beat
  const locker = createLocker(
    sqliteLeases(db),
    opts.now,
    (ring) => tail(db, tails, ring, { law: { sql: "events.type = 'control'", params: {} } }),
  );

  /** One upsert — or, for a PARTLESS draft, one patch (merge-only: nothing stored when the
   *  referenced row doesn't exist ⇒ null). Returns the STORED id (minted here, or the
   *  surviving row's on a merge). The id is minted in JS, not by the column default: on
   *  LOCAL events it doubles as the external_id (`externalOf`). A settlement of a card
   *  already settled is not stored either (`settles`) ⇒ null. */
  const write = (event: Draft, now: string, cuts: string[]): Event | null => {
    const r = rowOf(event);
    const offer = offerOf(r, now);
    if (offer) r.status = JSON.stringify(offer);
    if (r.parts === null && r.external_id !== null) {
      const hit = patch.get(r.payload, r.extra, r.status, now, r.external_id) as
        | { id: string }
        | undefined;
      return hit ? { ...event, id: hit.id } as Event : null;
    }
    const use = settles(event);
    if (use !== undefined && ruled.get(use) !== undefined) return null;
    const cut = cutOf(r);
    if (cut !== undefined) {
      cancel.run(cut);
      cuts.push(cut);
    }
    const id = r.id ?? newId();
    const stored = upsert.get(
      id,
      externalOf(r, event, id),
      r.type,
      r.service,
      r.connection_address,
      r.conversation_address,
      r.conversation_name,
      r.conversation_kind,
      r.session_id,
      r.sender_address,
      r.sender_name,
      r.agent_id,
      r.timestamp,
      now,
      now,
      r.text,
      r.parts,
      r.payload,
      r.extra,
      r.status,
    ) as { id: string; parts: string | null };
    refer(stored.id, stored.parts);
    return storedAs(event, stored.id, offer);
  };

  /** What `body` writes, in one transaction, all of it or none. It is one SYNCHRONOUS block:
   *  nothing yields between BEGIN and COMMIT, so two writes of this process never interleave
   *  inside it. Only the wait for the write lock can be sat out: `busy_timeout` waits out an
   *  ordinary contender inside the engine, and a writer holding the lock longer than that
   *  (another process mid-import) surfaces as BUSY from BEGIN itself, before anything was
   *  written. A turn's finished work must not be dropped for it, nor the word that a send went
   *  out, without which it goes out again. So one more wait, with the event loop free in
   *  between so the lease heartbeat keeps the turn alive. Bounded, because the loop blocks for
   *  the whole wait each time: two waits stay inside the lease TTL, a third would not. */
  const writing = async <T>(body: () => T): Promise<T> => {
    for (let attempt = 0;; attempt++) {
      try {
        db.exec("BEGIN IMMEDIATE");
        break;
      } catch (err) {
        if (attempt >= BUSY_RETRIES || !isBusy(err)) throw err;
        await new Promise((r) => setTimeout(r, BUSY_RETRY_MS));
      }
    }
    try {
      const out = body();
      db.exec("COMMIT");
      return out;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };

  /** Both writers, in one transaction: the batch (all or none) and, optionally, the lease
   *  release that ends a turn. Singles in ⇒ single (or null) out; a batch in ⇒ a batch
   *  out with unstored merge-only drafts omitted. */
  const commit = async (
    one: Draft | Draft[],
    lease?: Lease,
    opts: PublishOptions = {},
  ): Promise<Event | Event[] | null> => {
    const drafts = (Array.isArray(one) ? one : [one]).map(scrub);
    for (const d of drafts) {
      const { service, connection_address: address, conversation } = d.envelope;
      if (service === "local") continue;
      const row = registered.get(service, address) as { self_only: number } | undefined;
      if (row === undefined) throw new Error(`connection not registered: ${service}:${address}`);
      if (
        row.self_only && !exempt(d) &&
        selfChat.get(service, address, conversation.address) === undefined
      ) {
        throw offSelf(service, address, conversation.address);
      }
    }
    const cuts: string[] = [];
    const stored = await writing(() => {
      // the rows' stamp, taken under the lock: they are written in the order they are stamped
      const now = new Date().toISOString();
      // a turn ending under a lease proves it still holds it, INSIDE the write transaction
      // so no steal can land between the check and the inserts. A holder declared dead has
      // a successor redoing this very window: its events would be that turn twice over.
      if (lease !== undefined && owns.get(lease.name, lease.born) === undefined) {
        throw new LeaseLost(lease);
      }
      // WITH CHECK (§6), inside the transaction: the law reads the live map, and a
      // membership stamped between the check and the write would otherwise let a
      // refused draft through
      if (opts.check !== undefined) {
        for (const d of drafts) {
          if (!admits(opts.check, d)) {
            throw new Error(`policy: draft not writable (type=${d.type})`);
          }
        }
      }
      if (opts.reads !== undefined) {
        for (const d of drafts) {
          const denied = keptIn(d.parts).find((uri) => !mayName(opts.reads!, uri));
          if (denied) throw new Error(`policy: ${denied} is not yours to read`);
        }
      }
      const rows = drafts.map((e) => write(marked(e), now, cuts))
        .filter((e): e is Event => e !== null);
      if (lease !== undefined) unlock.run(lease.name, lease.born);
      return rows;
    });
    for (const name of cuts) locker.cancel(name);
    return Array.isArray(one) ? stored : stored[0] ?? null;
  };

  const spend = db.prepare(
    `INSERT INTO usage (created_at, agent_id, turn_id, kind, model, input_tokens, output_tokens,
       cache_read_tokens, cache_write_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const egressed = db.prepare(
    `INSERT INTO egress (created_at, agent_id, method, host, path, status, swapped)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );

  return {
    // nobody waits for these two, so a write that fails, the store locked past its patience,
    // is told by the promise and never thrown at the caller, whose request was served
    meter: (row: UsageRow): Promise<void> =>
      Promise.try(() =>
        void spend.run(
          row.created_at,
          row.agent_id ?? null,
          row.turn_id ?? null,
          row.kind ?? null,
          row.model,
          row.input_tokens,
          row.output_tokens,
          row.cache_read_tokens ?? null,
          row.cache_write_tokens ?? null,
        )
      ),

    spend(q: SpendQuery = {}): Promise<UsageRow[]> {
      const where: string[] = [];
      const params: (string | number)[] = [];
      if (q.agentId !== undefined) {
        where.push("agent_id = ?");
        params.push(q.agentId);
      }
      if (q.turns !== undefined) {
        where.push("turn_id IN (SELECT value FROM json_each(?))");
        params.push(JSON.stringify(q.turns));
      }
      if (q.after !== undefined) {
        where.push("created_at > ?");
        params.push(q.after);
      }
      if (q.before !== undefined) {
        where.push("created_at < ?");
        params.push(q.before);
      }
      const filtered = `SELECT rowid AS n, * FROM usage${
        where.length ? ` WHERE ${where.join(" AND ")}` : ""
      }`;
      const text = q.limit !== undefined
        ? `SELECT * FROM (${filtered} ORDER BY created_at DESC, n DESC LIMIT ?)
           ORDER BY created_at, n`
        : `${filtered} ORDER BY created_at, n`;
      if (q.limit !== undefined) params.push(q.limit);
      return Promise.resolve(
        (db.prepare(text).all(...params) as unknown as SpendRow[]).map(usageOf),
      );
    },

    egress: (row: EgressRow): Promise<void> =>
      Promise.try(() =>
        void egressed.run(
          row.created_at,
          row.agent_id ?? null,
          row.method,
          row.host,
          row.path,
          row.status,
          row.swapped ? 1 : 0,
        )
      ),

    requests(q: EgressQuery = {}): Promise<EgressRow[]> {
      const where: string[] = [];
      const params: (string | number)[] = [];
      if (q.agentId !== undefined) {
        where.push("agent_id = ?");
        params.push(q.agentId);
      }
      if (q.after !== undefined) {
        where.push("created_at > ?");
        params.push(q.after);
      }
      if (q.before !== undefined) {
        where.push("created_at < ?");
        params.push(q.before);
      }
      const filtered = `SELECT rowid AS n, * FROM egress${
        where.length ? ` WHERE ${where.join(" AND ")}` : ""
      }`;
      const text = q.limit !== undefined
        ? `SELECT * FROM (${filtered} ORDER BY created_at DESC, n DESC LIMIT ?)
           ORDER BY created_at, n`
        : `${filtered} ORDER BY created_at, n`;
      if (q.limit !== undefined) params.push(q.limit);
      return Promise.resolve(
        (db.prepare(text).all(...params) as unknown as EgressTableRow[]).map(egressOf),
      );
    },

    lock: locker.lock, // the turn lease lives HERE — same DB, so one transaction holds both
    //                    a turn's last writes and its release (`publishAndRelease`, §2)
    ...registry, // the agent registry (§9): folders declare, this table mirrors
    ...createGates(db, eventOf as (row: unknown) => Event), // open asks (§9): standing state, off the whole log
    ...createSweeper(db), // the harness-led retry (§5): a failed send re-offered as a state move
    ...createRetention(db), // what was said, forgotten past `system.retentionDays` (§9)
    ...createRequests(db, writing), // what the models were sent (§2), each block once
    ...createStanding(db), // remembered policies (§9): standing verdicts land here
    ...connections, // connections + memberships (§4, §6): what policy reads, live
    // the mind's surfaces (§4): the store's own bindings (self-talk, recorded self-DMs)
    // plus the DMs each principal holds with the agent's account — derived, not stored
    principalsOf: (agentId) =>
      Promise.resolve((steers.all(agentId) as { principal: string }[]).map((r) => r.principal)),

    async publish(one: Draft | Draft[], opts?: PublishOptions): Promise<Event & Event[]> {
      const out = await (commit(one, undefined, opts) as Promise<Event & Event[]>);
      wake();
      return out;
    },

    async publishAndRelease(
      one: Draft | Draft[],
      lease: Lease,
      opts?: PublishOptions,
    ): Promise<Event & Event[]> {
      const out = await (commit(one, lease, opts) as Promise<Event & Event[]>);
      wake();
      return out;
    },

    admits(law: Law, e: { ts?: string; envelope: Envelope }): Promise<boolean> {
      return Promise.resolve(admits(law, e));
    },
    // (the casts above serve the overload pairs; commit itself is honest about null)

    read(query: ReadQuery = {}): Promise<Event[]> {
      let built: ReturnType<typeof build>;
      try {
        built = build(query, SQLITE); // a malformed query rejects — it never throws through a promise
      } catch (err) {
        return Promise.reject(err);
      }
      const { sql, params } = built;
      const named = query.law?.params ?? {};
      if (query.filter === undefined) {
        const rows = db.prepare(sql).all(named, ...params) as unknown as Row[];
        if (query.limit !== undefined) rows.reverse(); // built as DESC LIMIT — restore order
        return Promise.resolve(rows.map(eventOf));
      }
      // the predicate applies BEFORE the limit (RLS `USING` runs before `LIMIT`): walk the
      // newest rows backward, fill the window with VISIBLE events, then restore append
      // order. The walk is a cursor, not a materialized result: it stops — and the engine
      // stops — as soon as the window is full. Postgres does all of this inside the engine.
      const out: Event[] = [];
      const cap = query.limit ?? query.first;
      for (const r of db.prepare(sql).iterate(named, ...params) as Iterable<Row>) {
        const e = eventOf(r);
        if (!query.filter(e)) continue;
        out.push(e);
        if (cap !== undefined && out.length >= cap) break;
      }
      return Promise.resolve(query.limit !== undefined ? out.reverse() : out);
    },

    names(query: ReadQuery): Promise<NameRow[]> {
      try {
        const { sql, params } = buildNames(query, SQLITE);
        const rows = db.prepare(sql).all(query.law?.params ?? {}, ...params);
        return Promise.resolve((rows as unknown as NameColumns[]).map(nameRowOf));
      } catch (err) {
        return Promise.reject(err);
      }
    },

    subscribe(listener: Listener, opts: SubscribeOptions = {}): () => void {
      return tail(db, tails, listener, opts);
    },

    setDelivery(id: EventId, given: DeliveryPatch): Promise<void> {
      const patch = scrub(given);
      return writing(() => {
        const now = new Date().toISOString(); // under the lock, as a publish's
        if (patch.external_id) {
          // the echo race: the platform's webhook can deliver our own artifact BEFORE this
          // backfill runs — the upsert then INSERTed it as a new row (and woke the tail).
          // Reconcile: absorb that row's payload/status into ours and drop it — the log
          // converges to ONE row per artifact, and the already-fired wake finds a quiescent
          // window on its fresh re-read (the verdict re-reads; nothing owed → exit) (§2, §4).
          const clash = byExternal.get(patch.external_id) as { id: string } | undefined;
          if (clash && clash.id !== id) {
            absorb.run(clash.id, now, id);
            drop.run(clash.id);
            unref.run(clash.id);
          }
        }
        mark.run(
          patch.external_id ?? null,
          patch.status ? JSON.stringify(patch.status) : null,
          now,
          id,
          patch.sender?.address ?? null,
          patch.sender?.name ?? null,
          patch.conversation?.address ?? null,
          patch.conversation?.kind ?? null,
          patch.conversation?.name ?? null,
        );
      });
    },

    stampKind(service, conversation, kind): Promise<void> {
      relabel.run(kind, service, conversation);
      return Promise.resolve();
    },

    close(): Promise<void> {
      locker.stop(); // no holder is left to speak for once the store is gone
      db.close();
      return Promise.resolve();
    },
  };
}

/* ── migration: the typed-payload split (§3) ────────────────────────────────────────────
 *
 * v0 rows carried ONE residual bag in `payload` — {parts, re?, cause?, meta?, turnId?} —
 * with wire refs hiding in the service sidecar. v1 splits it: `parts` its own column,
 * `payload` the typed object (action · refs · turn keys), `extra` keeps {backfill,
 * consumed, <service>}, receipts move to `status`, and every row gets an external_id (its
 * own id when the wire never named it). One pass in a transaction, gated on PRAGMA
 * user_version, so it runs exactly once per database. */
function migrate(db: DatabaseSync) {
  const v = versionOf(db);
  if (v < 1) migrateV1(db);
  if (v < 2) migrateV2(db);
  if (v < 3) migrateV3(db);
  if (v < 4) migrateV4(db);
  if (v < 5) migrateV5(db);
  if (v < 6) migrateV6(db);
  if (v < 7) migrateV7(db);
  if (v < 8) migrateV8(db);
  if (v < 9) migrateV9(db);
  if (v < 10) migrateV10(db);
  if (v < 11) migrateV11(db);
  if (v < 12) migrateV12(db);
  if (v < 13) migrateV13(db);
  if (v < 14) migrateV14(db);
  if (v < 15) migrateV15(db);
  if (v < 16) migrateV16(db);
  if (v < 17) migrateV17(db);
  if (v < 18) migrateV18(db);
  if (v < 19) migrateV19(db);
}

/** The version the DDL creates. */
const VERSION = 19;

/** The schema's version: the manifest's word, or the engine's own counter on a store made
 *  before the manifest held it. */
function versionOf(db: DatabaseSync): number {
  const row = db.prepare("SELECT value FROM manifest WHERE key = 'schema'").get() as
    | { value: string }
    | undefined;
  if (row) return Number(row.value);
  return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
}

function setVersion(db: DatabaseSync, v: number) {
  db.prepare(
    `INSERT INTO manifest (key, value) VALUES ('schema', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(String(v));
}

const columnsOf = (db: DatabaseSync, table: string): Set<string> =>
  new Set(
    (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[])
      .map((c) => c.name),
  );

/** v18 — the roster is primary (§9). `agents` keeps who exists and who steers, and gains
 *  the backlog floor, the last one its settings held; the settings themselves are `config`'s,
 *  set again by the file at this boot. The tables that name an agent take a foreign key to
 *  it: SQLite adds none in place, so each is rebuilt, less the rows whose agent is gone. */
function migrateV18(db: DatabaseSync) {
  // a rebuild renames tables, which the engine refuses to do under enforced keys
  db.exec("PRAGMA foreign_keys=OFF");
  try {
    writing(db, () => {
      const cols = columnsOf(db, "agents");
      if (!cols.has("since")) db.exec("ALTER TABLE agents ADD COLUMN since TEXT");
      if (cols.has("settings")) {
        db.exec("UPDATE agents SET since = json_extract(settings, '$.since')");
      }
      for (const gone of ["settings", "provider", "model", "effort", "runs"]) {
        if (cols.has(gone)) db.exec(`ALTER TABLE agents DROP COLUMN ${gone}`);
      }
      const rebuilt: [string, string, string][] = [
        [
          "connections",
          CONNECTIONS_DDL,
          "service, address, agent_id, credential_key, extra, created_at, updated_at, deleted_at",
        ],
        [
          "memberships",
          CONNECTIONS_DDL,
          "service, connection_address, conversation_address, agent_id, session_id, created_at, deleted_at",
        ],
        ["rules", RULES_DDL, "agent_id, tool, connection, conversation, action, updated_at"],
        ["credentials", CREDENTIALS_DDL, "key, value, agent_id, extra, created_at, updated_at"],
      ];
      for (const [table, ddl, columns] of rebuilt) {
        const keyed = db.prepare(`SELECT 1 FROM pragma_foreign_key_list('${table}')`).get();
        if (keyed || columnsOf(db, table).size === 0) continue;
        db.exec(
          `DELETE FROM ${table}
             WHERE agent_id IS NOT NULL AND agent_id NOT IN (SELECT agent_id FROM agents);
           ALTER TABLE ${table} RENAME TO ${table}_old;
           ${ddl}
           INSERT INTO ${table} (${columns}) SELECT ${columns} FROM ${table}_old ORDER BY rowid;
           DROP TABLE ${table}_old;`,
        );
      }
      setVersion(db, 18);
    });
  } finally {
    db.exec("PRAGMA foreign_keys=ON");
  }
}

/** v19 — a GitHub grant spends on github.com too, where git's smart HTTP is (§9): its rows
 *  are raised to the hosts `GITHUB_RAISE` names. A store whose vault was never opened has
 *  no rows to raise. */
function migrateV19(db: DatabaseSync) {
  writing(db, () => {
    if (columnsOf(db, "credentials").size > 0) {
      db.prepare(
        `UPDATE credentials SET extra = json_set(extra, '$.hosts', json(?))
          WHERE key LIKE 'github:%' AND key NOT LIKE 'github:app:%'
            AND json_extract(extra, '$.env') = 'GH_TOKEN'
            AND json_extract(extra, '$.hosts') = ?`,
      ).run(JSON.stringify(GITHUB_RAISE.to), JSON.stringify(GITHUB_RAISE.from));
    }
    setVersion(db, 19);
  });
}

/** Whether the `events` table has a column: a store the current DDL created lacks the ones
 *  a migration removes, and holds no row a step over them would move. */
function hasColumn(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM pragma_table_info('events') WHERE name = ?").get(name) !==
    undefined;
}

/** v17 — what is due lives in the docs, as reminders (§10): the `timers` table goes. */
function migrateV17(db: DatabaseSync) {
  writing(db, () => {
    db.exec("DROP TABLE IF EXISTS timers");
    db.exec("PRAGMA user_version = 17");
  });
}

/** v16 — a thread is a reply chain inside its conversation (§3): `conversation_thread` goes. */
function migrateV16(db: DatabaseSync) {
  writing(db, () => {
    if (hasColumn(db, "conversation_thread")) db.exec(DROP_THREAD);
    db.exec("PRAGMA user_version = 16");
  });
}

/** v15 — a mail thread is a `group` (§4): the mailbox's id names it, whoever it reaches. */
function migrateV15(db: DatabaseSync) {
  writing(db, () => {
    for (const s of MAIL_GROUPS) db.exec(s);
    db.exec("PRAGMA user_version = 15");
  });
}

/** v14 — a mail is keyed per mailbox and filed in the thread its mailbox names (§4). */
function migrateV14(db: DatabaseSync) {
  writing(db, () => {
    const sql = {
      ref: "json_extract(payload, '$.ref_external_id')",
      setRef: (value: string) => `json_set(payload, '$.ref_external_id', ${value})`,
      thread: "json_extract(extra, '$.google.thread')",
    };
    for (const s of MAIL_MAILBOXES(sql)) db.exec(s);
    db.exec("PRAGMA user_version = 14");
  });
}

/** v13 — a mail thread is a group conversation at its root Message-ID (§4). */
function migrateV13(db: DatabaseSync) {
  writing(db, () => {
    if (hasColumn(db, "conversation_thread")) {
      for (const s of MAIL_THREADS("json_extract(payload, '$.ref_external_id')")) db.exec(s);
    }
    db.exec("PRAGMA user_version = 13");
  });
}

/** v12 — local addresses carry no prefix (§3): a direct room is its members joined by `,`,
 *  a calendar is addressed by its id. */
function migrateV12(db: DatabaseSync) {
  writing(db, () => {
    for (const s of UNPREFIX) db.exec(s);
    db.exec("PRAGMA user_version = 12");
  });
}

/** v11 — an agent's row carries its resolved settings (§9): `agents.settings`, the JSON a
 *  host builds the agent's config from. */
function migrateV11(db: DatabaseSync) {
  writing(db, () => {
    const cols = new Set(
      (db.prepare("SELECT name FROM pragma_table_info('agents')").all() as { name: string }[])
        .map((c) => c.name),
    );
    if (!cols.has("settings")) db.exec("ALTER TABLE agents ADD COLUMN settings TEXT");
    db.exec("PRAGMA user_version = 11");
  });
}

/** v10 — a lease carries its interrupt (§2): `locks.cancel`, the mark a control row leaves
 *  for the holder's heartbeat to read. */
function migrateV10(db: DatabaseSync) {
  writing(db, () => {
    const cols = new Set(
      (db.prepare("SELECT name FROM pragma_table_info('locks')").all() as { name: string }[])
        .map((c) => c.name),
    );
    if (!cols.has("cancel")) {
      db.exec("ALTER TABLE locks ADD COLUMN cancel INTEGER NOT NULL DEFAULT 0");
    }
    db.exec("PRAGMA user_version = 10");
  });
}

/** A column migration under the write lock: every process an org boots opens the log at
 *  once, and a check-then-ALTER outside the lock lets two of them both see the column
 *  missing. Under it, the second waits, then finds the column there. */
function writing(db: DatabaseSync, body: () => void) {
  db.exec("BEGIN IMMEDIATE");
  try {
    body();
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** v9 — a step whose table v17 drops: it only raises the version. */
function migrateV9(db: DatabaseSync) {
  writing(db, () => db.exec("PRAGMA user_version = 9"));
}

/** v8 — spend says what it paid for (§5): a turn, or the checkpoint that displaced one.
 *  Rows written before the kind existed keep a null: what they cost is known, what kind of
 *  call it was is not. */
function migrateV8(db: DatabaseSync) {
  writing(db, () => {
    const cols = db.prepare("SELECT name FROM pragma_table_info('usage')").all() as {
      name: string;
    }[];
    if (!cols.some((c) => c.name === "kind")) db.exec("ALTER TABLE usage ADD COLUMN kind TEXT");
    db.exec("PRAGMA user_version = 8");
  });
}

/** v7 — the registry carries the roster's word for each member (`name`), who steers
 *  (`principals`) and whether a session runs (`runs`), §4. A projection re-synced at every
 *  boot: the columns need existing, not backfilling. */
function migrateV7(db: DatabaseSync) {
  writing(db, () => {
    const cols = new Set(
      (db.prepare("SELECT name FROM pragma_table_info('agents')").all() as { name: string }[])
        .map((c) => c.name),
    );
    if (!cols.has("name")) db.exec("ALTER TABLE agents ADD COLUMN name TEXT");
    if (!cols.has("principals")) db.exec("ALTER TABLE agents ADD COLUMN principals TEXT");
    if (!cols.has("runs")) db.exec("ALTER TABLE agents ADD COLUMN runs INTEGER NOT NULL DEFAULT 1");
    db.exec("PRAGMA user_version = 7");
  });
}

function migrateV1(db: DatabaseSync) {
  const cols = db.prepare("SELECT name FROM pragma_table_info('events')").all() as {
    name: string;
  }[];
  if (!cols.some((c) => c.name === "parts")) db.exec("ALTER TABLE events ADD COLUMN parts TEXT");
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db.prepare("SELECT id, external_id, service, payload, extra, status FROM events")
      .all() as {
        id: string;
        external_id: string | null;
        service: string | null;
        payload: string;
        extra: string | null;
        status: string | null;
      }[];
    const put = db.prepare(
      "UPDATE events SET external_id = ?, parts = ?, payload = ?, extra = ?, status = ? WHERE id = ?",
    );
    type Bag = Record<string, unknown>;
    for (const r of rows) {
      const old = JSON.parse(r.payload) as Bag;
      const extra = r.extra ? JSON.parse(r.extra) as Bag : {};
      const status = r.status ? JSON.parse(r.status) as Bag : {};
      const meta = (old.meta ?? {}) as Bag;
      const parts = old.parts as Bag[] | undefined;
      const p: Bag = {};
      if (old.turnId) p.turn_id = old.turnId;
      if (old.cause) p.ref_id = old.cause;
      else if (old.re) p.ref_id = old.re;
      if (meta.stop) p.stop_reason = meta.stop;
      if (meta.covers) p.covers = meta.covers;
      if (meta.control) p.control = meta.control;
      if (meta.consumed) extra.consumed = meta.consumed;
      // permission pairing: the request_id in the data part WAS the tool_use id
      for (const part of parts ?? []) {
        const data = part.data as Bag | undefined;
        if (part.type === "data" && data && typeof data.request_id === "string") {
          p.ref_id ??= data.request_id;
          delete data.request_id;
        }
      }
      // the whatsapp sidecar lift: refs, mentions, forwarded → payload; receipts → status
      const wa = extra.whatsapp as Bag | undefined;
      if (wa) {
        if (typeof wa.re === "string") {
          p.ref_external_id = wa.re;
          delete wa.re;
        }
        if (wa.forwarded) {
          p.action ??= "forward";
          delete wa.forwarded;
        }
        if (Array.isArray(wa.mentions)) {
          // sidecar entries carried {address, agent_id?, name?} — payload.mentions keeps
          // the wire facts (address + name), never our classification (§3)
          const lifted = (wa.mentions as { address?: string; name?: string }[])
            .filter((m): m is { address: string; name?: string } => !!m.address)
            .map((m) => ({ address: m.address, ...(m.name ? { name: m.name } : {}) }));
          if (lifted.length) p.mentions = lifted;
          delete wa.mentions;
        }
        const s = wa.status as Bag | undefined;
        if (s) {
          if (s.delivered !== undefined) status.delivered_at = s.delivered;
          if (s.read !== undefined) status.read_at = s.read;
          delete wa.status;
        }
        if (typeof wa.revoked_at === "string") {
          status.deleted_at = wa.revoked_at;
          delete wa.revoked_at;
        }
        if (Object.keys(wa).length === 0) delete extra.whatsapp;
      }
      // a reaction part names the event's action; a plain wire ref is a reply
      const reaction = (parts ?? []).find((x) => x.type === "data" && x.kind === "reaction");
      if (reaction) {
        const data = reaction.data as Bag;
        p.action = data.action === "removed" ? "remove" : "add";
        delete data.action;
      } else if (p.ref_external_id && !p.action) p.action = "reply";
      put.run(
        // LOCAL events adopt their id as external_id; wire rows keep NULL (never confirmed)
        r.external_id ?? (r.service === "local" ? r.id : null),
        parts !== undefined ? JSON.stringify(parts) : null,
        JSON.stringify(p),
        Object.keys(extra).length ? JSON.stringify(extra) : null,
        Object.keys(status).length ? JSON.stringify(status) : null,
        r.id,
      );
    }
    db.exec("PRAGMA user_version = 1");
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** v2 — `turn_id` joins authorship (§3): the discriminator promotion (self(you) ⇔ turn_id
 *  present) re-reads any agent-authored message WITHOUT one as the principal's. Historical
 *  tool-dispatched sends and mirror voice-CCs carried only `ref_id`; backfill each with its
 *  referent's turn_id (the send's tool_use, the CC's mind original). Rows whose referent
 *  has none — a principal-replay CC — correctly stay unstamped. */
function migrateV2(db: DatabaseSync) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(
      `UPDATE events SET payload = json_set(coalesce(payload, '{}'), '$.turn_id',
         (SELECT json_extract(u.payload, '$.turn_id') FROM events u
           WHERE u.id = json_extract(events.payload, '$.ref_id')))
       WHERE type = 'message' AND agent_id IS NOT NULL
         AND json_extract(payload, '$.turn_id') IS NULL
         AND (SELECT json_extract(u.payload, '$.turn_id') FROM events u
               WHERE u.id = json_extract(events.payload, '$.ref_id')) IS NOT NULL`,
    );
    // the referent-less remainder: pre-v2 a stamped message could ONLY be the voice (no
    // classifier, no principal stamps existed), so the reading is unambiguous — synthesize
    db.exec(
      `UPDATE events SET payload = json_set(coalesce(payload, '{}'), '$.turn_id', 'v2:' || id)
       WHERE type = 'message' AND agent_id IS NOT NULL AND session_id IS NOT NULL
         AND json_extract(payload, '$.turn_id') IS NULL`,
    );
    db.exec("PRAGMA user_version = 2");
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Spend gains the call's turn — telemetry that can be joined back to the log (§2). Old rows
 *  keep a null: what they cost is known, which conversation cost it is not. */
function migrateV3(db: DatabaseSync) {
  const cols = db.prepare("SELECT name FROM pragma_table_info('usage')").all() as {
    name: string;
  }[];
  if (!cols.some((c) => c.name === "turn_id")) {
    db.exec("ALTER TABLE usage ADD COLUMN turn_id TEXT");
  }
  db.exec("PRAGMA user_version = 3");
}

/** v6 — the stored rows settle on the session vocabulary (§4, §7). Pre-sessions logs
 *  stamped `session_id` with the agent id (one session per agent) and named the mind's
 *  room `mind:<agent>`; under pair semantics those rows would read as a foreign
 *  session's — the mind failing to recognize its own closings re-answers its backlog.
 *  So: a stamp equal to the agent id becomes `mind`, and the local `mind:` rooms take
 *  the `@` spelling, in events and memberships alike. `extra.via` provenance
 *  keeps the old strings — nothing branches on a local via's conversation. */
function migrateV6(db: DatabaseSync) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(
      `UPDATE events SET session_id = 'mind'
        WHERE agent_id IS NOT NULL AND session_id = agent_id;
       UPDATE events SET conversation_address = 'mind@' || substr(conversation_address, 6)
        WHERE service = 'local' AND conversation_address LIKE 'mind:%';
       UPDATE memberships SET conversation_address = 'mind@' || substr(conversation_address, 6)
        WHERE service = 'local' AND conversation_address LIKE 'mind:%';`,
    );
    db.exec("PRAGMA user_version = 6");
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** v5 — memberships enroll the (agent, session) PAIR (§4): the member is a session, so
 *  `session_id` joins the primary key. Pre-v5 rows enrolled agents with one session each
 *  — the mind — so `mind` is the honest backfill. SQLite cannot extend a primary key in
 *  place; the table is rebuilt. */
function migrateV5(db: DatabaseSync) {
  const cols = (db.prepare("SELECT name FROM pragma_table_info('memberships')").all() as {
    name: string;
  }[]).map((c) => c.name);
  if (!cols.includes("session_id")) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(
        `ALTER TABLE memberships RENAME TO memberships_old;
         CREATE TABLE memberships (
           service              TEXT NOT NULL,
           connection_address   TEXT NOT NULL,
           conversation_address TEXT NOT NULL,
           agent_id             TEXT NOT NULL,
           session_id           TEXT NOT NULL,
           created_at           TEXT NOT NULL,
           deleted_at           TEXT,
           PRIMARY KEY (service, connection_address, conversation_address, agent_id, session_id)
         );
         INSERT INTO memberships
           SELECT service, connection_address, conversation_address, agent_id, 'mind',
                  created_at, deleted_at
           FROM memberships_old;
         DROP TABLE memberships_old;`,
      );
      db.exec("PRAGMA user_version = 5");
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  } else {
    db.exec("PRAGMA user_version = 5");
  }
}

/** v4 — the vocabulary settles on SESSIONS (§4): an agent's row names its mind session
 *  (`agents.mind`). */
function migrateV4(db: DatabaseSync) {
  const cols = (t: string) =>
    (db.prepare(`SELECT name FROM pragma_table_info('${t}')`).all() as { name: string }[])
      .map((c) => c.name);
  if (cols("agents").includes("home")) db.exec("ALTER TABLE agents RENAME COLUMN home TO mind");
  db.exec("PRAGMA user_version = 4");
}

/* ── tail: a poll every POLL_MS and a wake on every local publish, by key (`placeIn`) ──
 *
 * Nothing in a process may open the database's files but SQLite — a file watcher on their
 * folder included. POSIX drops every lock a process holds on a file when any descriptor it
 * has on that file closes, and SQLite's WAL coordination between processes IS those locks:
 * a process that silently lost them is invisible to the next one, which then rebuilds the
 * shared-memory file under its mapping (SIGBUS) or deletes the WAL as the last one out.
 *
 * An append's key is the id itself: every row's id is a store-minted UUIDv7, so lexical order
 * is mint order, and mint happens under the write lock — no rowid needed (it was a
 * SQLite-only crutch for when producers minted their own, possibly v4, ids). `from` needs no
 * lookup: an id IS a position, even one this log never stored. */

function tail(
  db: DatabaseSync,
  tails: Set<() => void>,
  listener: Listener,
  opts: SubscribeOptions,
): () => void {
  let closed = false;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let chain: Promise<void> = Promise.resolve();

  const named = opts.law?.params ?? {};
  const deliver = handing(listener, opts);

  // Seed SYNCHRONOUSLY, here — not in the first pump. `subscribe()` returning is the
  // subscriber's guarantee: everything appended after it is delivered. A lazy seed would
  // read the newest key after the first publishes had landed and skip them as backlog.
  const follow = (stream: Stream, start?: string) => {
    const newest = db.prepare(stream.newest);
    const after = db.prepare(stream.after);
    const last = () => (newest.get() as { m: string | null } | undefined)?.m ?? "";
    const place = placeIn(stream, start ?? last());
    return (back: boolean) => {
      const there = opts.law ? last() : undefined;
      for (const r of after.all({ ...named, ...place.look(back) }) as unknown as Row[]) {
        place.give(r);
        deliver(r);
      }
      place.looked(there);
    };
  };
  const { appends, moves } = streamsOf(opts.law, "SELECT value FROM json_each($given)");
  // live: skip what's already there · from: resume just after that id ("" ⇒ replay all).
  // Updates start live whatever `from` says: an offer made before this subscriber existed
  // stands in the row's state, and the subscriber reads it there (`read({state})`)
  const follows = [follow(appends, opts.from), ...(opts.updates ? [follow(moves)] : [])];

  let failing = false;
  const pump = (back: boolean): Promise<void> => (chain = chain.then(() => {
    if (closed) return;
    for (const look of follows) look(back);
  }).then(() => {
    failing = false;
  }, (err) => {
    // the store could not be read: the next pass tries again, and a run of them is said once
    if (!failing && !closed) console.error(`[log] a tail could not read its store: ${err}`);
    failing = true;
  }));

  const loop = () => {
    if (closed) return;
    void pump(true).then(() => {
      if (!closed) poll = setTimeout(loop, POLL_MS);
    });
  };
  loop(); // the first pass delivers whatever is already past the start (a `from` backlog)
  // a local insert's wake: off the poll's rhythm, at what is new
  const kick = () => void pump(false);
  tails.add(kick);

  return () => {
    closed = true;
    tails.delete(kick);
    if (poll !== undefined) clearTimeout(poll);
  };
}
