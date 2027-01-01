/**
 * types.ts — the domain vocabulary of the harness.
 *
 * Pure types, no logic. Everything here traces to DESIGN.md:
 *   §2 mu/nu/xi · §3 event schema · §4 identity · §5 render · §6 contexts · §9 tools.
 *
 * The spine: producers and handlers append `Event`s to the EventLog; `xi` turns each poke
 * into whatever the log owes; `mu` (the pure step) turns events into events. An agent runs
 * many long-running `Session`s over one identity; the mind holds the principal-DM plus
 * every peer conversation (§7).
 */

/* ───────────────────────────── primitives ───────────────────────────── */

/**
 * The log's spine: a sortable UUIDv7 minted by the STORE on insert (store/log.ts — Postgres
 * `DEFAULT uuidv7()`, and the same default in SQLite), so producers publish a `Draft` and
 * read the id back. Lexical order = append order (`ORDER BY id`, `after`/`before`, the tail
 * cursor). This is the *identity* job Slack's `ts` does — ours, since we own the merged log.
 * Distinct from `ts` below: `timeOf(id)` is *append* time; `ts` is *event* time.
 */
export type EventId = string;

/**
 * The event's real-world time: platform time inbound, append time internal. It orders the
 * WORLD — render re-sorts inbound messages by `ts` (§5), because a webhook lag or a backfill
 * can append 14:02 after 14:05. It does NOT order the log: storage and delivery order is
 * `id`, so the two never fight (§3).
 */
export type Timestamp = string;

export type AgentId = string;
export type SessionId = string;

/** JSON value — the payload type for data parts and tool io. */
export type Json =
  | string
  | number
  | boolean
  | null
  | Json[]
  | { [key: string]: Json };

/** A JSON Schema object — a tool's input contract. */
export type JsonSchema = { [key: string]: Json };

/** Adaptive-thinking effort — the model manages its own reasoning budget (§2). */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** A policy verdict (§9): run the call, ask the principal, or refuse it outright. */
export type PolicyAction = "allow" | "ask" | "deny";

/** One permission rule (§9): the first match decides. `tool` is a name or `*`. The scope
 *  fields pin a rule to WHERE a call lands — the org's three gating levels: a single
 *  conversation, a whole connection (the account/workspace: a WhatsApp number, a Slack
 *  team), or global (no scope). Every field given must equal the target's, and a call
 *  with no target only matches scopeless rules. */
export interface Rule {
  tool: string;
  action: PolicyAction;
  service?: string;
  connection?: string;
  conversation?: string;
}

/* ─────────────────────────────── parts ──────────────────────────────── */
// The content model (open-bsp): text · file · data, each with a finer `kind`.
// `parts` is the uniform body of every event (§3).

export interface TextPart {
  type: "text";
  /** `transcript` = machine-derived words for a message that carried none (a voice note's
   *  ASR text) — ridden by an `action: "add"` event pointing at the audio message (§3).
   *  `alarm` = the lines a reminder carries (§10) — words, not a payload.
   *  `anchor` = the state a step's request ended on (§5). */
  kind: "text" | "reaction" | "transcript" | "alarm" | "anchor";
  text: string;
}

/** File kinds (open-bsp MediaTypes): WhatsApp media + Instagram native/story types. */
export type MediaKind =
  | "audio"
  | "image"
  | "video"
  | "document"
  | "sticker"
  | "file" // Instagram native attachment (e.g. pdf)
  | "media" // Instagram generic media attachment
  | "story" // Instagram story (downloadable CDN url → modeled as a file)
  | "ig_story"
  | "story_mention"
  | "story_reply"; // synthetic: the story a user replied to

export interface FilePart {
  type: "file";
  kind: MediaKind;
  /** `uri` is a real URI: `storage://` = an object the harness keeps (§8), what every
   *  file received or sent is, `http(s)://` = external link, passed through untouched — never downloaded or uploaded broker-side
   *  (connectors whose platform takes links send it as-is; the API reads it via a
   *  url-source block). `size` is unknowable for external uris. `width` and `height` are
   *  an image's pixels, read off its header when the bytes landed: what it weighs to the
   *  model. */
  file: {
    mime_type: string;
    uri: string;
    name?: string;
    size?: number;
    width?: number;
    height?: number;
  };
  text?: string; // caption
}

/** Structured payload (tool io, permissions, alarms). `K` names the shape, `T` its data. */
export interface DataPart<K extends string = string, T = Json> {
  type: "data";
  kind: K;
  data: T;
  text?: string;
  /** What an edit changed, in `data`'s own shape (a connector's diff of this version against
   *  the one before); render shows it ahead of `data`. */
  diff?: Json;
}

/**
 * Shared Instagram post/reel — a link card, not downloadable media: `url` is a
 * public instagram.com permalink (HTML page), so it's data, not a file (§4).
 */
export type SharePart = DataPart<"share", {
  type: "ig_post" | "ig_reel" | "reel";
  url: string;
  title?: string;
}>;

/** A reaction (open-bsp convention): the part an `action: add`/`remove` message adds to or
 *  removes from its referent. `name` is the platform's name (Slack `thumbsup`; WhatsApp
 *  the emoji itself), `unicode` the rendered glyph when the platform gives one. Whether it
 *  was added or removed is the EVENT's `payload.action`, not the part's business. */
export type ReactionPart = DataPart<"reaction", { name: string; unicode?: string }>;

/** A place (the Cloud API location object, which the WhatsApp bridge takes both ways):
 *  degrees, and the label a map pin shows when the sender gave one. */
export type LocationPart = DataPart<"location", {
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
}>;

/** Contact cards (the Cloud API contacts object, which the WhatsApp bridge takes both ways
 *  and writes as a vCard): a name and its numbers. `wa_id` is the WhatsApp account a
 *  number reaches, the digits that let the card open a chat. */
export type ContactsPart = DataPart<"contacts", ContactCard[]>;
export type ContactCard = {
  name: { formatted_name: string };
  phones: { phone: string; wa_id?: string }[];
};

/** A calendar event — the CANONICAL shape every calendar connector prunes its wire resource
 *  to (iCalendar is the shared standard underneath; Google today, Outlook next — the
 *  service's ~40-field resource stops at the connector, THIS crosses). `gid` is the
 *  service-side event id, what the service's get/patch take; `start`/`end` are ISO stamps,
 *  a bare date meaning all-day (render's value rule turns datetimes into org-zone clocks);
 *  `status` is RFC 5545 PARTSTAT in camelCase — a connector whose wire speaks another
 *  vocabulary maps onto it. A delete's part is the bare `{gid}` handle, hence everything
 *  else optional.
 *
 *  A recurring series is ONE event, its master: `start`/`end` are its first occurrence and
 *  `rrule` is the rule (RFC 5545 RRULE text, `FREQ=WEEKLY;BYDAY=TU;UNTIL=20261231` — a
 *  connector whose wire speaks a structured pattern renders it). The log holds the series,
 *  never its occurrences; a day's expanded view is a fetch. `exdates` are the starts the
 *  rule gives that the series no longer holds (RFC 5545 EXDATE: a date, or an instant). An
 *  occurrence that departs from the rule (moved, retitled, cancelled, answered on its own) is
 *  its own event with its own `gid`, wearing `series` (the master's `gid`) and `was` (the
 *  start the rule gave it).
 *
 *  The event's DESCRIPTION is not here: prose is the part's `text` (where it renders as the
 *  element's body and reads as words, instead of escaped inside the `data` attribute), and
 *  nothing a connector puts in `data` is repeated there. */
export type CalendarData = {
  gid: string;
  title?: string;
  start?: string;
  end?: string;
  loc?: string;
  rrule?: string;
  exdates?: string[];
  series?: string;
  was?: string;
  invitees?: CalendarInvitee[];
};
export type CalendarInvitee = {
  name?: string;
  email?: string;
  status?: "needsAction" | "accepted" | "declined" | "tentative";
};

/** A field's move: what it was and what it is, either side absent when the field appeared
 *  or went. */
export type Moved<T> = { old?: T; new?: T };

/** What an edit changed, in `CalendarData`'s shape. A plain field is its move; a list holds
 *  one entry per entry that moved: an exdate added or removed goes whole under `new` or
 *  `old`, and so does an invitee, while an invitee that stayed keeps its identity plain
 *  (`email`, or `name` where there is none) and wears the move on what changed. The
 *  description is the part's text, so `text` carries only what it was. */
export type CalendarDiff = {
  title?: Moved<string>;
  start?: Moved<string>;
  end?: Moved<string>;
  loc?: Moved<string>;
  rrule?: Moved<string>;
  series?: Moved<string>;
  was?: Moved<string>;
  exdates?: Moved<string>[];
  invitees?: (
    | Moved<CalendarInvitee>
    | { email?: string; name?: string | Moved<string>; status?: Moved<CalendarInvitee["status"]> }
  )[];
  text?: { old: string };
};
export type CalendarPart = DataPart<"calendar", CalendarData> & { diff?: CalendarDiff };

/** A room's change, as the room's own line about it: anything a service says about a room
 *  rather than in it. One vocabulary for every service, each field present only when the
 *  change moved it. The line's sender is whoever made the change; each person is the
 *  address the service knows them by and the name it has for them. A room line is never
 *  news: it informs, and is read when something else wakes the agent (§2). */
export type RoomMember = { address: string; name?: string };
/** Another room tied to this one, and how: a WhatsApp community and its groups, a GitHub
 *  sub-issue, parent, dependency or stacked pull request. */
export type RoomLink = { address: string; name?: string; as?: string };
export type RoomState =
  | "created"
  | "archived"
  | "unarchived"
  | "deleted"
  | "closed"
  | "reopened"
  | "merged"
  | "draft"
  | "ready"
  | "queued"
  | "dequeued"
  | "locked"
  | "unlocked"
  | "suspended"
  | "unsuspended";
export type RoomChange = {
  joined?: RoomMember[];
  left?: RoomMember[];
  /** How they came or went: put in or taken out by the line's sender, or in by the room's
   *  link. Absent: they moved themselves. */
  reason?: "added" | "removed" | "link";
  promoted?: RoomMember[];
  demoted?: RoomMember[];
  /** The name it now wears; `was`, the one before, when the wire says. */
  name?: string;
  was?: string;
  /** The short headline and the longer about text; `""` when cleared. */
  topic?: string;
  description?: string;
  /** The room's own lifecycle, for everyone in it. */
  state?: RoomState;
  /** Who may post (`send`) or edit the room (`info`), the disappearing timer, join
   *  approval, visibility: each as the service words it, `"changed"` when it does not. */
  settings?: Record<string, Json>;
  /** A message pinned (the line's `ref_external_id` names it), or the room itself;
   *  `until`, when the pin lapses. */
  pinned?: boolean;
  until?: string;
  /** A call's start or end; a recording (its link) or a transcript ready after it, which
   *  carries no state of its own. */
  call?: {
    state?: "started" | "ended" | "missed" | "rejected";
    kind?: "audio" | "video" | "meeting" | "huddle" | "screen";
    seconds?: number;
    with?: RoomMember[];
    recording?: string;
    transcript?: boolean;
  };
  linked?: RoomLink[];
  unlinked?: RoomLink[];
  /** A Teams team around the channel, and its channels coming and going; `joining`, whether
   *  people may join it by code. */
  team?: { name?: string; description?: string; state?: RoomState; joining?: boolean };
  channels?: { added?: RoomLink[]; removed?: RoomLink[] };
  /** Another organization in the room (Slack Connect, a shared Teams channel). */
  shared?: { added?: string; removed?: string };
  invite?: { state: string; from?: string };
  /** A work tracker's facts on an issue or a pull request. */
  labels?: { added?: string[]; removed?: string[] };
  assigned?: RoomMember[];
  unassigned?: RoomMember[];
  review?: { requested?: RoomMember[]; removed?: RoomMember[]; dismissed?: boolean };
  milestone?: string;
  type?: string;
  fields?: Record<string, Json>;
  resolved?: boolean;
  answered?: boolean;
  category?: string;
  pushed?: { commits: number; head?: string };
  app?: { added?: string; removed?: string; upgraded?: string };
  tab?: string;
  picture?: "set" | "removed";
  invite_link?: "reset" | "set" | "removed";
  /** The room's invite link as it now stands, beside `invite_link`. */
  link?: string;
  reminder?: string;
  /** The room has a new address: the line stands in the old one. */
  moved?: { to: string };
  /** Its past was rewritten (an import, a bulk edit): what was read may have changed. */
  history?: "changed";
  /** A change the connector cannot name, in the service's own words: never dropped. */
  changed?: string[];
  /** How the account's own app shows the room; nobody else in it sees this. */
  view?: RoomView;
};
export type RoomView = {
  archived?: boolean;
  muted?: boolean;
  /** When a mute ends, if it does. */
  until?: string;
  pinned?: boolean;
  read?: boolean;
  cleared?: boolean;
  deleted?: boolean;
  hidden?: boolean;
  blocked?: boolean;
  locked?: boolean;
  favorite?: boolean;
  labels?: { added?: string[]; removed?: string[] };
  starred?: boolean;
  spam?: boolean;
  trashed?: boolean;
  folder?: string;
};
export type RoomPart = DataPart<"room", RoomChange>;

export type Part = TextPart | FilePart | DataPart | SharePart | RoomPart;

/* ────────────────────────────── envelope ────────────────────────────── */
// WHICH CONVERSATION. Every event names one — even internal ones (§3).

/** Known services; open set — new channels extend it. `local` = the harness's own channel. */
export type Service =
  | "local"
  | "slack"
  | "whatsapp"
  | "telegram"
  | "instagram"
  | "email"
  | "teams"
  | "github"
  | "google"
  | "microsoft"
  | "mercadopago";

/** Delivery bookkeeping — a mutable field, not events (§3). Render marks `failed` only. */
export type DeliveryStatus =
  | "queued"
  | "dispatched"
  | "failed"
  | "delivered"
  | "read"
  | "played"
  | "deleted"
  | "withdrawn";

/** The delivery LIFECYCLE (§3): one mutable, `json_patch`-merged column beside the event —
 *  stamps and receipts move it, never new events. Every state has the timestamp of its
 *  name: `state` is the stage whose `<state>_at` landed last (`envelope.status` is its
 *  shorthand view), and the stamps stay as the row's history. A fresh outbound row carries
 *  no lifecycle: its queue time is `created_at`, and `queued`/`queued_at` mark a re-offer
 *  by the sweeper (`store/sweep.ts`), `attempts` counting the posts it has had. Receipt
 *  stamps are scalars in a direct chat and per-participant maps in groups (`{reader: ts}`
 *  accumulates reader by reader). */
export interface Lifecycle {
  state?: DeliveryStatus;
  queued_at?: string;
  /** When a dispatcher took the offer of `queued_at` to the wire: from here until a
   *  `dispatched_at` or a `failed_at` lands, a post is in flight, and the platform may hand
   *  it back as an inbound before the row holds its id (the 小-window, §4). */
  posting_at?: string;
  dispatched_at?: string;
  failed_at?: string;
  delivered_at?: string | Record<string, string>;
  read_at?: string | Record<string, string>;
  /** A voice note listened to, a view-once medium opened: past `read`, never before it. */
  played_at?: string | Record<string, string>;
  deleted_at?: string;
  attempts?: number;
  error?: string;
  /** The failure's class, an HTTP status (connect/errors.ts). */
  error_code?: number;
  /** When a try last left with no answer to say what became of it: from here on the send
   *  may have gone out, whatever the tries after it met (connect/errors.ts). */
  unconfirmed_at?: string;
  /** When the session that sent it was told it will not go out: failed for good, or
   *  withdrawn (late.ts). */
  reported_at?: string;
  /** When the session was told it is still not out, and still tried (late.ts). */
  stalled_at?: string;
  /** When the session was told it went out after all (late.ts). */
  corrected_at?: string;
  /** When it was taken back before it went out (`cancel`): never offered again. */
  withdrawn_at?: string;
  /** The session that took it back: any that can write to the room, the sender's or not. */
  withdrawn_by?: { id: string; session_id: string };
  /** When the log's retention cleared what it said (`store/retention.ts`): its words, files
   *  and transcript are gone, and who, where and when stand. */
  expired_at?: string;
  /** Who is writing in the row's conversation, by address: when the wire last said each
   *  began, the latest overwriting. It rides the conversation's newest row, one row per
   *  writer, and leaves when they stop; it is the conversation's state, not the row's. */
  typing?: Record<string, string>;
}

// Naming rule (§3): `address` = a WIRE address (what the platform calls the thing);
// `id` is reserved for store pkeys (event ids, future conversations-row ids).

export interface Conversation {
  address: string;
  name?: string;
  /** direct = member-defined identity (im AND mpim: the member set IS the address — a
   *  local room's sorted members joined by `,` make that literal) · group = private room · channel = public
   *  room · broadcast = fan-out, not a room anyone is in (WA broadcast lists — open-bsp
   *  carries them in production). Stamped by ingest from platform facts (Slack types,
   *  WA jid shape) — never derived from counting members (§3). */
  kind?: "direct" | "group" | "channel" | "broadcast";
  /** How many members the room has, as the wire counts them when the line arrives: a fact
   *  the crowd rule reads before the line is published (`connect/marks.ts`), never
   *  stored. */
  members?: number;
  /** The account administers the room (an admin, an owner, a creator): read and dropped
   *  the same way. */
  admin?: boolean;
}

/** External identity on the wire: the address and the service's display name, what the log
 *  keeps in columns. Whatever else a wire says of a sender (its email, whose word the name
 *  is) rides `extra` under a `sender_*` key (`sender.ts`). */
export interface Sender {
  address: string;
  name?: string;
}

export interface Envelope {
  service: Service;
  connection_address: string; // account id / workspace
  conversation: Conversation;
  sender?: Sender; // external identity on the wire
  external_id?: string; // platform id, backfilled by the dispatcher on send (echo-dedup, §4)
  status?: DeliveryStatus;
}

/* ─────────────────── authorship · payload · extra (§3) ───────────────── */

/**
 * Internal authorship — presence, not equality (§3, §4):
 *
 *   `id`          which MIND-COMPLEX authored the event — the model *or its principal*
 *                 (the classifier stamps a principal's rows from their grant: the sender's
 *                 owned connection names the mind). It answers *whose*, never *which half*.
 *   `session_id`  entered THROUGH THE HARNESS: turn output, a repl line, an alias copy.
 *                 A principal typing into the live session carries it too — so it cannot
 *                 discriminate the halves. Absent on a principal's wire echo (phone in
 *                 hand) — an unstamped row reads as the MIND's, the session world traffic
 *                 routes to. The bare name only identifies beside `id`: the pair is the
 *                 unit (`SessionRef`).
 *
 * The half-discriminator is `payload.turn_id`: only rows PRODUCED BY a model turn carry
 * one. `render.ownVoice` is the predicate — it assigns the LLM role (§5), the xi verdict
 * (§2), and the render labels (self(you) vs self(principal)).
 */
export interface Authorship {
  id: AgentId;
  session_id?: SessionId;
}

/** What a message DOES to its referent's parts — absent = create. `edit` replaces them ·
 *  `add`/`remove` add or remove some (a reaction is a part somebody added to someone
 *  else's message) · `delete` removes them all · `reply`/`forward` are relational, not
 *  mutational. */
export type Action = "edit" | "add" | "remove" | "delete" | "reply" | "forward";

/**
 * What the event MEANS beside its parts (§3): the action, the reference, and the turn
 * machinery's keys. The reference rule: `ref_external_id` when the referent lives on a
 * wire (the platform id is the only stable name at ingest time), `ref_id` when both ends
 * are ours (the log id exists before the effect does — a reference always crosses an
 * invocation boundary, so the referent is stored by construction).
 */
export interface Payload {
  action?: Action;
  ref_external_id?: string;
  ref_id?: EventId;
  /** Groups one step's emissions (thinking · tool_use · the assistant message · the sends
   *  its tools dispatch): render's boundary rule (§5) and the tool barrier (§2) read it.
   *  Minted, not an event id. Presence is AUTHORSHIP's half-discriminator (§3): only rows
   *  a model turn produced carry one — a principal's rows never do, however stamped. */
  turn_id?: string;
  /** On the LAST event of a turn: the provider's stop reason verbatim. `pause_turn` and
   *  `max_tokens` are continuations, not endings — `decide` reads this to re-enter (§2). */
  stop_reason?: string;
  /** On a summary: the id range the checkpoint stands for (§5 compaction). */
  covers?: [EventId, EventId];
  /** On a tool_result, the flags that place it in its call's life (§9). A call is answered
   *  once, by the result its turn welds; anything said of it after that is LATE, and can
   *  never be a `tool_result` block, since its pair is spent: render narrates it in the
   *  harness's voice, `<system kind="tool_result">` wearing the flags (§5), and it drops
   *  with the rest of the tool traffic when its turn closes.
   *
   *  GATED: the outcome of a call that was answered `pending_approval` and ran once the
   *  principal ruled. */
  gated?: true;
  /** ASYNC: the call answered before its work was done (a send handed to a wire's
   *  dispatcher, a command still running when its wait ran out), so the answer is a
   *  beginning and updates follow. A sync call answers with the end, and may still have
   *  updates: a job its command left running. */
  async?: true;
  /** UPDATE: a later word on a call already answered, written by the harness against the
   *  call (`ref_id` its `tool_use`, `turn_id` its step): a send that will not be delivered,
   *  lines a running command printed that the call asked to be woken for, the command's
   *  end. News, so it wakes its session (§2), unless it is QUIET. */
  update?: true;
  /** FINAL: the last update a call will have; nothing it set in motion is still running. */
  final?: true;
  /** QUIET: a late result that wakes nobody — the tool's own word on what it tells after
   *  its answer (a send's, whose tale is the world's like any reply). A running turn reads
   *  it at its next step, or else the next turn, whatever opens it. */
  quiet?: true;
  /** Wire mentions: canonical address + the display name the stored text uses for it
   *  (absent when the text fell back to the bare address). `type` is the sigil the text
   *  wears: `@` a person (the default when absent), `#` a conversation. Unordered —
   *  pair by name, not position. */
  mentions?: { address: string; name?: string; type?: "@" | "#" }[];
  /** A `control` row's kind: the principal's hard stop, typed at the door (§2). */
  control?: ControlKind;
}

/** The event's SIDECAR (§3): auditable, droppable, `json_patch`-merged on echo-merge —
 *  the machine never branches on service keys. Known keys: `backfill` (imported history),
 *  `muted` · `archived` (the chat's platform-synced state when the message arrived),
 *  `crowded` (a big, busy room the account does not run) — each SILENCES the row: wakes
 *  nothing, renders nowhere, `search` is the door (§2, §5); `addressed` (a line for the
 *  account: it mentions it, or replies to one of its lines) lifts `muted` and `crowded`,
 *  never the other two — `community` (the name of the larger conversation the line's
 *  belongs to: a forum's, a WhatsApp community's, a Teams team's; render's `<conv
 *  community>`) — `delta` (on the mirror's CC of a presence event, §9: a line that is only
 *  true while the turn runs, so the sweeper never re-offers it) — `consumed` (on the agent's closing
 *  session messages: the last event id the step's window read — the coalescing horizon
 *  `unanswered` measures against, §2; and on a tool step's first event, beside `anchor`:
 *  what that step's request held, so render keeps what landed later out from under its
 *  replayed thinking, §5), `bash` (on a script's tool_use and its answer: the id of the bash
 *  call whose script made it through the door, §9 — the answer wakes nobody, and the window
 *  folds the pair into that call), `via` (mirror provenance, §4), `reminder` (alarm provenance, §10: the doc whose
 *  lines it reminds of, the minute, and `said`, the lines as a person reads them), `unload` (on an alarm the harness raised for an unload, §5: the
 *  first line of the span it asks written down and the last event it covers), `signed_out` (on an alarm the harness raised in
 *  an owner's mind when an account it owns signed out, §5: the service and address), and per-service provenance under the service name —
 *  how the wire said it, not what the event means (`slack: {subtype, authorizations}`,
 *  `raw`). */
export type Extra = Record<string, unknown>;

/* ─────────────────────────────── events ─────────────────────────────── */
// The log is a flat, append-only stream of these (§3). `mu` emits exactly two —
// `message` (a self-targeted monologue) and `tool_use`; everything else is written
// by the world (producers) or the runtime (nu).

/** Known event types. Open set: an unknown type routes to `ignore` (xi safety default, §2). */
export type EventType =
  | "message"
  | "control"
  | "tool_use"
  | "tool_result"
  | "thinking"
  | "permission_request"
  | "permission_response"
  | "summary"
  | "alarm"
  | "error"
  | "delta"
  | "anchor"
  | "prefix"
  | "light";

export interface EventBase {
  id: EventId;
  ts: Timestamp;
  type: EventType;
  envelope: Envelope;
  agent?: Authorship; // present iff a handler authored it
  payload?: Payload;
  extra?: Extra;
  status?: Lifecycle; // the mutable delivery column, exposed on read; drafts may seed it
}

/* payloads carried as a single data part */

export interface ToolCall {
  name: string;
  input: Json;
  /** The id the PROVIDER minted for this call — what its result answers to on the wire.
   *  The event's own id is the log's key; this one is replayed verbatim inside the tool
   *  cycle (§5), and a row without it replays the event id instead. */
  call_id?: string;
}

export interface ToolOutput {
  output: Json;
  is_error?: boolean;
  /** The call was cut mid-run by the principal's `/cancel`. The model reads what it said;
   *  a principal's surface already shows the `/cancel`. */
  cancelled?: boolean;
  /** The call never ran: its gate said no — a principal's `/n`, a lapse, the agent's own
   *  withdrawal. The model reads why; a principal's surface already shows the verdict. */
  refused?: boolean;
}

export type PermissionBehavior = "allow" | "deny";

/** How far a verdict reaches (§9): `once` settles the one call; the rest are STANDING —
 *  they write the remembered half of the permission table, pinned to where the call
 *  landed (`conversation`, `connection`) or to the tool everywhere (`all`). The
 *  principal's syntax: `/y conv` · `/n conn` · `/y always`. The bare `/y` is `/y once`,
 *  which is why the widest scope is `always` and not `all`: `all` is the OTHER axis, how
 *  many cards a verdict answers. */
export type PermissionScope = "once" | "conversation" | "connection" | "always";

export interface PermissionAsk {
  tool: string;
  /** The call as a person reads it, one line: `send(to: Vivian)` — the tool's own rendering
   *  (§9 `describeCall`). What the anchor lists a waiting ask under. */
  call: string;
  /** The same call in FULL — approving is judging what will actually be said or run, so the
   *  card carries the arguments themselves, not a preview of them. */
  detail: string;
  /** Where it lands: each addressed argument resolved to `Name (address)` (§9
   *  `landings`). A surface that already shows the call as the model wrote it prints
   *  this alone — the address is what the model's own words could not say. */
  lands?: string[];
  /** The same place as the call settled it, for the harness to compare: an allowed call
   *  that would land anywhere else by the time it runs is not made. */
  place?: string;
  /** The account a `send` or a `contact` goes through, as its owner knows it —
   *  `Name (number) · service` — when the agent speaks through more than one: the same
   *  person and words on either read alike, and which one speaks is part of the yes. */
  account?: string;
  /** A `send`, laid out for the person judging it (§9): where it lands, the line it
   *  answers, and what it will say — the text with its line breaks, the attachments, the
   *  pin and the cards counted apart. */
  send?: SendPreview;
  /** A `publish`, laid out for the person judging it (§9): who it is for by name and
   *  number, what it shows, and what its server reaches. */
  artifact?: ArtifactPreview;
}

/** An artifact as a publish will put it up. */
export interface ArtifactPreview {
  title: string;
  kind: "page" | "api" | "app";
  link: string;
  /** The folder, as the agent names it. */
  folder: string;
  /** Published before: it keeps its link. */
  again: boolean;
  /** `public/`'s files, and their bytes. */
  files: number;
  bytes: number;
  /** Its server: the hosts it reaches, and whether it loads native code, held by the
   *  agent's bubble or by nothing but Deno's checks. */
  server?: { hosts: string[]; native: boolean; bubbled: boolean };
  /** Who it is for: each conversation and principal by name and address. */
  with: { name: string; address: string; kind: "direct" | "group" | "principal" }[];
  /** The day it lapses. */
  until: string;
}

/** One directory of the agent's PATH, and the programs in it; a program the harness ships
 *  carries its usage. */
export interface BinDir {
  dir: string;
  programs: { name: string; usage?: string }[];
}

/** What a line can carry that is not words: a file of some kind, a pin, or contact cards. */
export type Carried = MediaKind | "location" | "contacts";

export interface SendPreview {
  /** Where it lands. A room the send opens has no address yet, and its name says who is in
   *  it. `agents` are the other agents of a room of agents, by name: one of them may be
   *  called as a person the principal knows. */
  conversation: {
    name?: string;
    address: string;
    kind?: Conversation["kind"];
    agents?: string[];
  };
  /** The line the send answers: the referent when it replies, else the conversation's last
   *  message, whoever wrote it. `from` is its author: the other side by their name, our side
   *  by the account's. `at` is already on the org's clock. `text` is every word the line
   *  has — caption, pin label, card name, a voice note's transcript — and may be empty;
   *  `carries` names what came beside the words, so a photo alone still reads as a line. */
  last?: { from?: string; text: string; at: string; carries?: Carried[] };
  /** The send names its line (`send(re:)`), so `last` quotes that line, whatever came
   *  after it. */
  re?: true;
  /** What the send does to that line, when it does more than answer it or add a glyph:
   *  rewrite it, take it back, or take back the glyph `react` names. */
  action?: "edit" | "delete" | "remove";
  /** The thread the send opens (`send(subject:)`) — a mail's Subject line. */
  subject?: string;
  /** The glyph a `send(react:)` puts on the line `last` quotes, or takes off it. */
  react?: string;
  text?: string;
  /** Each file the send attaches: what it is, and its name when it has one worth reading. */
  files?: { kind: Carried; name?: string }[];
  location?: string;
  /** Each card the send shares, as its name and numbers. */
  contacts?: string[];
  /** The messages a `send(forward:)` copies here, each as its line reads (`last`'s shape)
   *  and who wrote it. */
  forward?: { from?: string; text: string; at: string; carries?: Carried[] }[];
  /** A first contact's account as its wire shows it (`ContactPort.profile`): the wire's
   *  name, whether an account answers there and the name it goes by, when the wire says. */
  profile?: { service: string; exists: boolean; name?: string; about?: string };
}

export interface PermissionVerdict {
  behavior: PermissionBehavior;
  scope: PermissionScope;
  reason?: string; // on deny
  /** The harness's own settlement (§9): nobody answered within `GATE_HOURS`,
   *  so the ask lapsed — a deny that says so, and the outcome the model reads tells it the
   *  call did not run and may be asked again. */
  lapsed?: true;
  /** `/y all` · `/n all`: this verdict settles EVERY open card, not just the one pointed
   *  at (§9). Orthogonal to `scope`, which is how long a verdict lasts; this is how many
   *  cards it answers now. Each card gets its own response event. */
  every?: boolean;
}

/** The principal's hard stop, as the door's `control` verb names it (§2). */
export type ControlKind = "cancel";

/** World text, or the agent's own monologue/send. (`visibility` parked — returns with
 *  the subagent tree, §10; until then every message is simply a message.) */
export interface MessageEvent extends EventBase {
  type: "message";
  parts: Part[];
}

/** The hard stop (§2): the principal's word, the door's verb, stamped like a message and
 *  signed. Landing, it fires the running turn's interrupt; standing, it closes that turn —
 *  the mind idles on it until something new arrives (`cutStands`), and the model reads it
 *  as the harness's `<system kind="control">` line. Its text is the word as typed. */
export interface ControlEvent extends EventBase {
  type: "control";
  parts: Part[];
  payload: Payload & { control: ControlKind };
}

/** mu's tool request. `turn_id` groups a parallel batch for the barrier (§2). */
export interface ToolUseEvent extends EventBase {
  type: "tool_use";
  payload: Payload & { turn_id: string };
  parts: [DataPart<"tool_use", ToolCall>];
}

/** nu's tool outcome — `ref_id` names the tool_use it answers, so parallel tools weld
 *  order-independently; the barrier completes when results === uses for a `turn_id` (§2).
 *  FileParts after the data part are the tool's ATTACHMENTS (§5 media — `aread` on an
 *  image): generic here; the TRANSPORT shapes them into provider blocks (Anthropic:
 *  image/document blocks inside the tool_result content) — switching providers touches
 *  render, never the log. */
export interface ToolResultEvent extends EventBase {
  type: "tool_result";
  payload: Payload & { turn_id: string; ref_id: EventId };
  parts: [DataPart<"tool_result", ToolOutput>, ...FilePart[]];
}

/**
 * mu's extended-thinking block — logged **with its signature** so the unrolled next step can
 * replay it verbatim, which the API requires within a tool cycle (§2, §5). `turn_id` ties it
 * to the assistant response it belongs to. Rendered inline in the live turn, dropped once the
 * turn closes; only the streaming *deltas* go to the Stream.
 */
export interface ThinkingEvent extends EventBase {
  type: "thinking";
  payload: Payload & { turn_id: string };
  parts: [DataPart<"thinking", ThinkingBlock>];
}

/** What a thinking event holds: the model's reasoning with its signature, or — when the
 *  API withheld the reasoning — the opaque `data` of a redacted block. Both replay verbatim
 *  inside the tool cycle they belong to; only the wire's shape differs. */
export type ThinkingBlock = { thinking: string; signature: string } | { data: string };

/** The harness asks an approver, from INSIDE the gated call (§2, §9) — `ref_id` = the
 *  tool_use, which is answered in the same breath with `pending_approval`, so asking never
 *  wedges the turn. Invisible to the model: what is still waiting reaches it through the
 *  anchor (§5), because a pending gate is state, not history. */
export interface PermissionRequestEvent extends EventBase {
  type: "permission_request";
  payload: Payload & { ref_id: EventId };
  parts: [DataPart<"permission_request", PermissionAsk>];
}

/** A card settled: the principal's answer, the clock's lapse, or the agent's withdrawal
 *  (§9). `ref_id` = the tool_use it settles (the star's center, not a chain: request and
 *  response both point at the use, one hop for the barrier query). A principal's answer
 *  is their line too — the text part, on the first row of what one line settled, signed by
 *  them and carrying a surface's `extra.via` (`verdict.ts`). */
export interface PermissionResponseEvent extends EventBase {
  type: "permission_response";
  payload: Payload & { ref_id: EventId };
  parts: [DataPart<"permission_response", PermissionVerdict>, ...TextPart[]];
}

/** Ages out old messages; note-as-compaction already handles tool noise continuously (§5). */
export interface SummaryEvent extends EventBase {
  type: "summary";
  parts: TextPart[];
  /** `running`: written inside a turn that ran away (compact.ts `runaway`), cut at a
   *  step's end. `through`: the last row its request held, past the span (compact.ts
   *  `whole`): the record was written having read the rows between too. */
  payload: Payload & { covers: [EventId, EventId]; running?: true; through?: EventId };
}

/**
 * A harness-delivered word at a time — system-authored, so it wakes (§2).
 *
 * An alarm always INFORMS: its part is what the agent wakes to, and waking to words is the
 * whole point (a pure poke needs no event — the clock invokes trigger-less, §10). So one
 * shape, a text part, and `decide` counts it as news like anything else that arrives with
 * something to say.
 *
 * A reminder's alarm arrives in the agent's mind session, carrying the lines that asked for
 * it, and says where they stand: `extra.reminder` names the doc and the minute (§10) and
 * holds the lines without where they stand (`said`), the words a mirror shows a person, and
 * its `external_id` is the two together, so it is stored once whoever sweeps.
 */
export interface AlarmEvent extends EventBase {
  type: "alarm";
  parts: [TextPart & { kind: "alarm" }];
}

/** Permanent mu failure — rendered `system` (model awareness) + Stream (operator) (§2).
 *  Each names what it ended: a failed request (the model's, or a checkpoint's) the last
 *  event that request read (`extra.consumed`, a step's own horizon); a word about one call
 *  that call (`payload.ref_id` → its tool_use); a line that settled no card that line
 *  (`payload.ref_id`). */
export interface ErrorEvent extends EventBase {
  type: "error";
  /** `origin: "model"` — the model call failed (the provider's answer); absent — the
   *  harness's own failure: a checkpoint, a verdict that could not settle. A verdict's
   *  carries its `refusal` too, so a surface says it in its own tongue while `error` stays
   *  the English the model reads. A call that failed past its retries carries `failed`, a
   *  checkpoint's too. A checkpoint that made its call and got no record from it (refused for
   *  size, cut at the output cap, or empty) carries `attempt`: the try its ladder counts
   *  (compact.ts `tries`). */
  parts: [
    DataPart<
      "error",
      {
        error: string;
        origin?: "model";
        refusal?: Refusal;
        failed?: CallFailure;
        attempt?: true;
      }
    >,
  ];
}

/** How a model call failed: the last attempt's HTTP `status` (none when the request never
 *  reached the provider) and how many attempts it took. */
export interface CallFailure {
  status?: number;
  tries: number;
}

/** Why a principal's answer settled no card (`verdict.ts`): not a verdict at all, a handle
 *  no open card wears, a card already answered (with how many still wait), or none open. */
export type Refusal =
  | { refusal: "not_verdict" }
  | { refusal: "no_card"; handle: string }
  | { refusal: "answered"; waiting: number }
  | { refusal: "none_waiting" };

/** What a presence line says the mind is doing: the stream deltas worth a word. */
export type DeltaKind = "thinking" | "checkpoint";

/** What a surface hears of the mind at work (§9), quietest first: `off` nothing, `waiting`
 *  each kind of work as it starts and each call as `working`, `tools` each call by name. */
export type PresenceLevel = "off" | "waiting" | "tools";

/** Who asked for the work a decision opens (§9): `asked` when the principal spoke in the
 *  session's own room or the harness asked there (a reminder coming due, a ruling on an
 *  ask), `world` when only other rooms did. A decision with no cause of its own (a
 *  checkpoint, an unload, a cut turn going on) is the tail of the work before it. */
export type Cause = "asked" | "world";

/** Presence (§9): the mind saying what it is DOING, as a fact in its own room. Harness-
 *  authored while a turn runs, and only when somebody is there to read it. The fact is all
 *  the log holds — the words belong to the mirror, which crosses it to every surface as a
 *  tagged line, exactly as a gate crosses as `[agent asks]`. Every reader of the mind
 *  excludes it by type: it renders nowhere, is not news, wakes nothing, and `search` never
 *  finds it. */
export interface DeltaEvent extends EventBase {
  type: "delta";
  parts: [DataPart<"delta", { kind: DeltaKind }>];
}

/** The state of the moment a step's request ended on (§5): `now` and the live
 *  environment, one section per line group. nu writes it with the step's first row when it
 *  differs from the session's last, so a failed call leaves none; render draws it where it
 *  was read, as the sections that moved since the anchor before it. It is the session's own
 *  record: not news, not a message, and it crosses to no surface. */
export interface AnchorEvent extends EventBase {
  type: "anchor";
  parts: [TextPart & { kind: "anchor" }];
}

/** The decision model's three answers (§2): green wakes the mind now, yellow waits for the
 *  next look unless the agent holds the floor, red is never what makes a digest due and
 *  keeps the agent out of a room it holds. */
export type Color = "green" | "yellow" | "red";

/**
 * The decision model's judgment of one room's news (§2), written in the mind's room with no
 * `turn_id`, so nothing counts it as the agent's voice. `extra.consumed` is the last event
 * of that room the judge read: the next judgment of the room starts past it, and the light
 * covers the news up to it. It is no news and no input: xi sets lights aside from the
 * window before any rule reads it, and nothing renders one.
 */
export interface LightEvent extends EventBase {
  type: "light";
  parts: [DataPart<"light", { color: Color; reason: string; model: string; room: string }>];
}

/** One section of the system prefix: an always-doc's body under its handle, or one of the
 *  harness's own sections (`On-demand docs`, `Programs`, `Environment`) under its title. */
export interface PrefixSection {
  key: string;
  text: string;
  doc?: true;
  /** A memory doc's body: what the agent keeps, and rewrites as it learns. */
  memory?: true;
}

/** The system prefix a step's request was made with (§5), whole. nu writes it with the
 *  step's first row when the live prefix differs from the window's last: the first since the
 *  checkpoint is the system every request reads until the next one, and each later one is
 *  drawn where it was read, as the sections that changed. The session's own record, like
 *  the anchor: not news, not a message, and it crosses to no surface. */
export interface PrefixEvent extends EventBase {
  type: "prefix";
  parts: [DataPart<"prefix", { sections: PrefixSection[] }>];
}

export type Event =
  | MessageEvent
  | ControlEvent
  | ToolUseEvent
  | ToolResultEvent
  | ThinkingEvent
  | PermissionRequestEvent
  | PermissionResponseEvent
  | SummaryEvent
  | AlarmEvent
  | ErrorEvent
  | DeltaEvent
  | AnchorEvent
  | PrefixEvent
  | LightEvent;

/**
 * An event as PRODUCERS build it: everything but the id. The id belongs to the STORE —
 * `id uuid DEFAULT uuidv7()` in Postgres, the same default in SQLite (store/log.ts binds
 * `uuidv7()`), so it's minted at INSERT and `publish` returns the authoritative event (§3).
 * An explicit id is still accepted, exactly as a Postgres INSERT naming the column is —
 * the store defaults it, it doesn't forbid it.
 */
export type Draft<E extends Event = Event> = E extends unknown ? Omit<E, "id"> & { id?: EventId }
  : never;

/** A session's runtime identity: the PAIR (§4, §7). `id` is the bare name (`mind`,
 *  `build`) and bare names collide across agents — every agent has a `mind` — so every
 *  authorship comparison takes the pair, never the string alone. */
export interface SessionRef {
  id: SessionId;
  agentId: AgentId;
}

/** The agent's long-running session (§7): the pair plus where it speaks. The MIND session
 *  (`mind@<agent>`, §4) is the one world traffic routes to, where the principal steers.
 *  `conversation` is where it speaks and is spoken to: a session is not just an id, it is a
 *  place, so everything scoped to a session — its window, its wakes — reads it from here. */
export interface Session extends SessionRef {
  conversation: string;
}

/* ── xi — the consumer. Its verdict types live in xi.ts beside the table (§2). ── */

/* ─────────────────── tools — the whole surface is three (§9) ─────────── */

/** Anthropic-native tool declaration handed to mu. MCP domain tools take this shape too. */
export interface Tool {
  name: string;
  description: string;
  input_schema: JsonSchema;
}

/** `send({to, ...})` — the only dispatch path (§9), as the tool schema names it. One
 *  vocabulary for both callers: the model's tool call and a script's door ask. */
export interface SendArgs {
  to: string; // conversation address, or a peer agent's name (canonicalizes to their DM)
  /** Which account it rides (§4): a connection's name or address, as `<conn>` shows them.
   *  A conversation the log holds says for itself; a new address is the one case only the
   *  model can place. */
  connection?: string;
  text?: string;
  files?: string[]; // workspace or media-store paths
  re?: string; // the referenced message's short id
  react?: string; // a glyph to land on `re` instead of a message
  /** The verb (§3 `Action` as the model names it): `create` and `add` are the defaults a
   *  body and a glyph already mean; the other three act on `re`. */
  action?: "create" | "edit" | "delete" | "add" | "remove";
}
/** What a `send` answers, in words: `sent · id <handle> — <what comes next>`. The call ran
 *  and the message is on the log — the wire is the dispatcher's problem, and a failure there
 *  comes back as its own `<system>` line (§5). The words matter: anything suggesting a queue
 *  reads to the model as the APPROVAL queue, and it reports a sent message as pending. The
 *  gated vocabulary (`pending_approval`) shares no word with this, and the handle is the one
 *  the line wears and `cancel` takes. */
export type SendResult = string;

/** `contact({...})` — the address book's write side (§9): one person, on one account. */
export interface ContactArgs {
  who: string; // their address, or the name they go by here
  name?: string; // what they are saved as; absent ⇒ the name the wire knows, or none
  connection?: string; // which account saves them; derived from their rows when they have any
  action?: "save" | "forget";
}
export type ContactResult =
  | { saved: string; connection: string; as?: string }
  | { forgot: string; connection: string };

/** `search({...})` — message rows, RLS-scoped; Slack-search semantics (§6). */
export interface SearchArgs {
  in?: string; // one conversation: its address, or a name (group's, or a DM's person)
  from?: string; // one sender: their address, or any part of their name
  connection?: string; // one of the agent's accounts: its name or address, as `send` takes it
  /** A line's id (its handle), bounding by the log's own order, or a moment: a bare stamp
   *  reads on the org's clock, an offset makes it absolute. Strict either way. */
  before?: string;
  after?: string;
  /** Phrases a line contains, any one of them: each literal and contiguous, case and accents
   *  folded. A bare string is a list of one. */
  text?: string | string[];
  limit?: number; // the most recent N matches; xi's `SEARCH_LIMIT` when unset
  /** N lines of its conversation either side of every match, the matches marked `match`,
   *  a `…` line where two stretches do not meet. 0 (the default) is the matches alone. */
  around?: number;
  /** The agent's own calls in place of messages: each hit is a call and its answer. */
  calls?: boolean;
  /** One row by its handle (a line's `id`, a call's `id`), whole: a call's answer unclipped. */
  id?: string;
}
/** The page `search` answers with is a STRING in the window's grammar (render's
 *  `renderHits`, §6): `<conn>`/`<conv>`-grouped `<msg>` lines, ids, marks, markers and
 *  clock as the window prints them, closed by a harness line naming the next page's
 *  `before` when older matches were cut. No result type: what is found reads as what is
 *  seen. */
/** One address-book entry a `from` matched: who the account has saved, and where. `address`
 *  is what `send(to:)` and `from` both take back, whether or not they have ever written. */
export type ContactHit = {
  name: string;
  address: string;
  connection: string; // the account whose book holds them
};
/** What the accounts' address books answered a `from` with: `hits` is whoever they have
 *  saved under that name, and `unreached` names an account whose book could not be asked,
 *  so an empty `hits` is never read as "nobody by that name". On the page, each book's
 *  entries stand under their account's `<conn>` as `<contact>` lines, and an unreached
 *  book is a harness line. */
export type Contacts = { hits: ContactHit[]; unreached?: string[] };
/** An address nobody here knows, as one account's wire answered who it is: `exists` and
 *  the `name` its `profile` leg gave, with what the person wrote `about` themselves when
 *  the wire shows it, or none of them when the wire could not be asked. */
export type Profiled = {
  connection: string; // the account that asked
  address: string;
  exists?: boolean;
  name?: string;
  about?: string;
};

/** `bash(cmd)` — the sandbox's one primitive; everything exec-y is bash + a skill (§9). */
export interface BashArgs {
  cmd: string;
}
export interface BashResult {
  stdout: string;
  stderr: string;
  exit: number;
}

/* ─────────────────────── mu — the pure step (§2) ─────────────────────── */
// mu's concrete contract lives in `mu.ts` (it's the model boundary — it takes render's
// output and produces emissions). These are the SDK-free pieces it shares.

/** Telemetry → a usage table, NOT the log (§2). */
export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
}

/** What a model call was for: the turn itself, the checkpoint that displaces one (§5), the
 *  keep-alive that holds a quiet mind's cache (§5), the decision model's look at a room, or a
 *  kept request sent again by hand (`liquen replay`). Spend is one row per call, so the kind
 *  is what makes "what has maintenance cost" a query; a delta carries the same word so a
 *  surface knows which text it is watching. */
export type CallKind = "think" | "checkpoint" | "keepalive" | "decision" | "replay";

/** Ephemeral broadcast — stream the in-progress; never stored. Correctness never depends on
 *  it. Every kind reaches every tailer: what to show and what to fold away is the client's
 *  call, and it can only make it if the words arrive. */
export interface Delta {
  kind: "text" | "thinking" | "checkpoint" | "tool" | "error";
  text?: string;
  /** A `tool` delta's tool: its `text` is a fragment of the call's arguments, JSON. */
  name?: string;
}
export type Emit = (delta: Delta) => void;

/* ── the cast (§2): mu = the step (mu.ts) · nu = the turn (nu.ts) · xi = the consumer
 *    that owns the log on both sides (xi.ts) · main = the process hosting one xi per
 *    principal. A rich principal interface is a connection process like any other (§9). ── */
