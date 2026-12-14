/**
 * connect/whatsapp/ingest.ts — the WhatsApp ingest: the OpenBSP-side of the whatsmeow BRIDGE.
 *
 * The bridge (open-bsp-whatsmeow, a Go sidecar wrapping whatsmeow) owns the wire — Signal
 * session, pairing, media crypto — and POSTs OpenBSP-shaped webhook batches at us. This
 * file is the `(Request) => Response` that satisfies the bridge's THREE inbound contracts
 * (openbsp.go):
 *
 *   POST …/whatsapp-web-webhook            — WebhookBatch: messages · statuses · contacts
 *                                            · rooms · edits · revokes → map → publish
 *   POST …/whatsapp-web-webhook/media      — multipart bytes → media store → `{uri}`; the
 *                                            bridge then references that uri in a FilePart
 *                                            (media crosses BEFORE its message)
 *   POST …/whatsapp-web-management/sessions/events — connected | disconnected | logged_out
 *                                            → the state of the row the pairing made
 *                                            (the state the anchor reports, §5)
 *
 * The entry adds a fourth route the bridge dials at the same address — `GET /media/<signed>`,
 * the outbound bytes the dispatch process minted a path for (`store/media.ts`). Inbound
 * media is PUSHED to us and outbound is PULLED from us, but both legs use this one door,
 * so the bridge is told where liquen is exactly once — at pairing, as the session's
 * `webhook_url` (`connect.ts`) — and liquen is told nothing.
 *
 * Mapping (§3, §4): `external_id = whatsapp:<wmw-id>` — the bridge's own id
 * (`wmw.<own>.<chat>.<sender>.<id>`) already encodes direction and the group participant,
 * so retries, edits, revokes, receipts, and our own dispatched messages echoing back all
 * MERGE via the store's upsert. No author-based skip (§4): a bridge echo carries no
 * sender and explicit `status.sent` — it merges into the dispatched row; a phone-typed
 * message is the same shape on a NEW id and inserts as the account speaking (WA
 * coexistence is unattributable from the wire, §4).
 *
 * Ingest is a CLASSIFIER (§3): `conversation.kind` from the jid shape (`@g.us` → group,
 * `@broadcast` and `@newsletter` → broadcast, digits → direct), and a list's message from
 * somebody else lands in the direct chat with its author, where the phone shows it; a
 * sender resolves by point lookup of its grant row on the connections map, else by the
 * name the message carries. A group's line carries the group's facts (members, the account
 * an admin, its community): the first two meet the connection's knobs in the marked
 * publish (`connect/marks.ts`) and are dropped, the third stays as `extra.community`.
 *
 * Names are DENORMALIZED onto every row: the bridge stamps `sender_name`/`conversation_name`
 * per message (address book first — a directory liquen has no table for), and the
 * `contacts`/`rooms` feeds fill in for a bridge that doesn't. Either way a rename reaches
 * rows from the next message on, never retroactively (decided 2026-08-11).
 *
 * Edits are their OWN events (§3) — the original row stays sealed, the edit renders in a
 * later WUM; revokes are MERGE-ONLY drafts — no `parts` key, so `json_patch` leaves the stored
 * payload untouched and only `extra.whatsapp.revoked_at` lands: the log is append-only
 * and the content stays auditable (§3).
 */

import { SENDER_SAVED } from "../../sender.ts";
import type { Appender, Reader } from "../../store/log.ts";
import { type Connections, type ConnectionState, selfOnly } from "../../store/connections.ts";
import type { Registry } from "../../store/agents.ts";
import { sameHandle } from "../../store/roster.ts";
import { imageSizeOf, saveMedia } from "../../store/media.ts";
import type { Storage } from "../../store/storage.ts";
import type {
  Conversation,
  DataPart,
  DeliveryStatus,
  Draft,
  Lifecycle,
  MediaKind,
  MessageEvent,
  Part,
  Payload,
  RoomChange,
  RoomLink,
  RoomMember,
  RoomView,
} from "../../types.ts";
import { roomPart } from "../../room.ts";
import { findRoot, orgFlag } from "../../config.ts";
import { entry } from "../../entry.ts";
import { createMarks, marked } from "../marks.ts";
import { keptToSelf } from "../self.ts";
import { signedOutLine } from "../health.ts";

/* ── the bridge's wire shapes (openbsp.go is the source of truth — the bridge's own
 *    contract, not a platform API, so hand-rolled here is honest) ─────────────────── */

export interface WAContent {
  version?: string;
  type: "text" | "file" | "data";
  kind: string;
  text?: string;
  file?: { mime_type: string; uri: string; name?: string; size?: number };
  data?: unknown;
  re_message_id?: string;
  forwarded?: boolean;
  // addresses are canonical, and the inline "@digits" in `text` is in the SAME
  // namespace: the bridge owns wire-namespace translation both ways (a lid-addressed
  // group writes lids on the wire; we never see one)
  mentions?: { address?: string; agent_id?: string; name?: string }[];
}

export interface WAMessage {
  external_id: string;
  conversation_address: string;
  sender_address?: string; // if the wire knows it, it stamps it — newer bridges name their
  // own account too; absent/empty only where the platform can't name its own side
  /** WHO those addresses are, denormalized per message: the account's own name for the
   *  author (address book first, pushname otherwise) and for the room (a group's subject,
   *  or the peer, since a DM is its peer). Absent on anyone nobody has ever named. The
   *  contract says absent on the account's own messages too; the live bridge stamps the
   *  account's own name there, and the row keeps it — a name is a name, not a claim about
   *  which of the identity's humans typed. This is where names come from — the batch feeds
   *  below are a first-sight courtesy, and a name only they carry is lost on restart. */
  sender_name?: string;
  /** `sender_name` is the account's word — its address book — not the sender's own. */
  sender_saved?: boolean;
  conversation_name?: string;
  content: WAContent;
  status?: Record<string, unknown>; // explicit on echoes/history; absent on live inbound
  timestamp: string;
  /** The chat's state when this message arrived, from the phone-synced settings store
   *  (whatsmeow app state — the principal's own mute/archive). Stamped per message, the
   *  same denormalization as names: an unmute reaches rows from the next message on,
   *  never retroactively. Either mark SILENCES the row (§5) — it wakes nothing and
   *  renders nowhere; `search` is the door. */
  muted?: boolean;
  archived?: boolean;
  /** What a group's message says of the group as it arrived: how many are in it, whether
   *  the account is an admin there, and the name of the community it belongs to. The
   *  first two feed the crowd rule (`connect/marks.ts`); the third rides the row as
   *  `extra.community`. Absent on every other chat. */
  conversation_members?: number;
  conversation_admin?: boolean;
  conversation_community?: string;
}

/** A group's facts as an edit or a room's line carries them, under the names a message
 *  gives them. */
type GroupFacts = Pick<
  WAMessage,
  "conversation_members" | "conversation_admin" | "conversation_community"
>;

export interface WABatch {
  organization_address: string;
  /** True on history-import batches (pairing backfill) — never on live traffic. */
  history?: boolean;
  messages?: WAMessage[];
  statuses?: {
    external_id: string;
    conversation_address: string;
    status: Record<string, unknown>;
  }[];
  /** A pushname courtesy: `address` + `extra.name`, a cache hint the messages' own names
   *  have made a fallback. */
  contacts?: { address: string; extra?: { name?: string } }[];
  /** What a chat says about itself rather than in it, a group's or a direct chat's: a
   *  group's subject first seen, a group's change as WhatsApp announced it, a call, a
   *  direct chat's timer, and the account's own view of the chat (see `WARoom`). */
  rooms?: WARoom[];
  edits?: ({
    external_id?: string; // the edit's OWN protocol-message id (newer bridges)
    original_message_id: string;
    conversation_address?: string;
    sender_address?: string;
    text: string;
    mentions?: WAContent["mentions"]; // an edit is where an @name most often arrives
    timestamp: string;
    muted?: boolean; // an edit is its own event, so it carries the chat state too —
    archived?: boolean; //   else an edit in a muted chat would wake what the chat can't
  } & GroupFacts)[];
  revokes?: {
    external_id?: string;
    original_message_id: string;
    conversation_address?: string;
    sender_address?: string;
    timestamp: string;
  }[];
  /** A chat's typing state: a writer began (`composing`; `media` "audio" while recording a
   *  voice note) or stopped (`paused`). It names a chat and a writer, never a message. */
  typing?: WATyping[];
}

export interface WATyping {
  conversation_address: string;
  sender_address: string;
  state: "composing" | "paused";
  media?: string;
  timestamp: string;
}

export interface WAPerson {
  address: string;
  name?: string;
}

/** One entry of the rooms feed, in the bridge's words (openbsp.go `WebhookRoom`). `name` is
 *  the room's name now; alone with the address it is a group's subject first seen, and no
 *  line. Otherwise every field is a change, `by` whoever made it (absent when WhatsApp itself
 *  did, on the account's own `view`, and for a join by the group's link: `reason: "invite"`),
 *  at `timestamp`. `muted`/`archived` are the chat's marks then, as on a message — absent on
 *  the line that archives or mutes the chat or lifts it, which is the news of the silence. */
export interface WARoom {
  address: string;
  name?: string;
  /** `name` is the subject just set; `was` the one before, when the bridge knew it. */
  renamed?: boolean;
  was?: string;
  /** A group made with the account in it, its founding roster `joined`. */
  created?: boolean;
  joined?: WAPerson[];
  left?: WAPerson[];
  promoted?: WAPerson[];
  demoted?: WAPerson[];
  by?: WAPerson;
  reason?: string;
  /** The group's about text, `""` deleted. */
  description?: string;
  /** Only admins may send; only admins may edit the group's info. */
  announce?: boolean;
  locked?: boolean;
  /** The disappearing timer, seconds; 0 is off. A direct chat's rides here too. */
  disappearing?: number;
  /** Joining needs an admin's yes. */
  approval?: boolean;
  /** The group's invite link, just reset. */
  invite_link?: string;
  deleted?: boolean;
  suspended?: boolean;
  unsuspended?: boolean;
  /** Groups tied to this one or cut from it: `type` is WhatsApp's `parent_group` (the
   *  community it joined), `sub_group`, `sibling_group`. */
  linked?: WALink[];
  unlinked?: WALink[];
  picture?: "set" | "removed";
  /** A change whatsmeow could not read, by its tag. */
  unknown?: string[];
  /** A message pinned for everyone in the chat, `false` unpinned: `message` is its wmw id,
   *  `until` when the pin lapses. */
  pinned?: boolean;
  message?: string;
  until?: string;
  call?: RoomChange["call"];
  /** How the account's own app shows the chat, already in the room vocabulary. */
  view?: RoomView;
  timestamp?: string;
  muted?: boolean;
  archived?: boolean;
  /** A group's facts, as its messages carry them (`WAMessage.conversation_members` …). */
  members?: number;
  admin?: boolean;
  community?: string;
}

export interface WALink {
  address: string;
  name?: string;
  type?: string;
}

export interface WASessionEvent {
  /** `connected` on every (re)connect of a paired number, `disconnected` when its socket
   *  drops (whatsmeow reconnects by itself; the pair brackets the outage), `logged_out`
   *  when the phone unpairs it, `temporary_ban` when WhatsApp bars the number for a while
   *  (`extra.expire`, seconds, when it says), `replaced` when another connection took the
   *  session over, `client_outdated` when WhatsApp refuses the bridge's whatsmeow until it
   *  is upgraded. A word not among these is taken and left. */
  event: string;
  organization_id: string;
  address: string;
  /** Set for a personal session: the member the pairing bound (bridge SessionMapping). */
  agent_id?: string;
  extra?: Record<string, unknown>;
}

export interface WhatsAppWebhookDeps {
  /** → the EventLog (the connection's only write). A batch publishes as ONE transaction. */
  publish: Appender["publish"];
  /** The classifier + map-writer seam (§4): grant rows and the registry's declared handles
   *  resolve senders; session events write the state of the connection row the pairing
   *  made. Absent ⇒ pure mapping. */
  store?: Pick<Connections, "connection" | "upsertConnections"> & Partial<Pick<Registry, "agents">>;
  /** The media seam (§5, §9): where the /media route keeps the bytes the bridge already
   *  fetched and decrypted, and the `uri` it answers goes back to the bridge for the
   *  message to carry. Absent ⇒ the route answers 501; messages still flow. */
  storage?: Storage;
  /** Shared bearer token (the bridge's BRIDGE_TOKEN). Set ⇒ REQUIRED on every route. */
  bridgeToken?: string;
  /** The conversation's newest rows, where a typing stamp lands. Absent ⇒ typing is
   *  dropped: it has no row of its own to make. */
  read?: Reader["read"];
  now?: () => string;
}

export type WebhookHandler = (req: Request) => Promise<Response>;

export const SERVICE = "whatsapp" as const;

/** `whatsapp:` + the bridge's wmw id — the log-wide merge key (§4). Dispatch stamps the
 *  SAME prefix on its backfill, so the echo converges. */
export const externalId = (wmwId: string): string => `whatsapp:${wmwId}`;

/** Build the ingest handler. Pure over its deps — call once, serve anywhere. Group-name
 *  and pushname caches live in the closure: batch-fed, process-lifetime (denormalization
 *  is per-message; a restart re-learns them from traffic). */
export function createWhatsAppWebhook(deps: WhatsAppWebhookDeps): WebhookHandler {
  const now = deps.now ?? (() => new Date().toISOString());
  const groupNames = new Map<string, string>(); // conversation address → name (subject, peer)
  const pushnames = new Map<string, string>(); // sender address → display name
  const accountNames = new Map<string, string>(); // connection address → name written to its row

  return async (req) => {
    if (req.method !== "POST") return text(405, "method not allowed");
    if (deps.bridgeToken) {
      if (req.headers.get("authorization") !== `Bearer ${deps.bridgeToken}`) {
        return text(401, "unauthorized");
      }
    }
    const path = new URL(req.url).pathname;

    if (path.endsWith("/media")) return media(req, deps);
    if (path.endsWith("/sessions/events")) return session(req, deps, now);

    let batch: WABatch;
    try {
      batch = await req.json() as WABatch;
    } catch {
      return text(400, "invalid json");
    }
    const connection = batch.organization_address;
    if (!connection) return text(400, "missing organization_address");
    // a number kept to its chat with itself imports no history, whatever the bridge sends
    // (its pairing asked for none, and a bridge started since knows nothing of the ask), and
    // hears that chat alone: every other chat's lines are left before they are read
    if (selfOnly(await deps.store?.connection(SERVICE, connection))) {
      if (batch.history) return json(200, {});
      batch = heardOnly(batch, connection);
    }

    // caches BEFORE messages: a first-sight group subject or pushname arrives in the same
    // batch as the message it should stamp
    for (const r of batch.rooms ?? []) if (r.name) groupNames.set(r.address, r.name);
    for (const c of batch.contacts ?? []) if (c.extra?.name) pushnames.set(c.address, c.extra.name);
    // a message that names its room feeds the cache too: the rooms feed is a first-sight
    // courtesy, and after a restart it may never come — so a room's name used to survive
    // only on the rows the bridge happened to stamp, and the anchor's newest row for that
    // room read bare. Same rule as the account's own name above: two ways in, one fact.
    for (const m of batch.messages ?? []) {
      if (m.conversation_address && m.conversation_name) {
        groupNames.set(m.conversation_address, m.conversation_name);
      }
    }
    // the account's own name is a fact of the CONNECTION: it lands on the row
    // (`extra.name`, what `<conn name>` reads, §5). Two ways in, one fact — its entry in
    // the contacts feed, and the name the bridge stamps on the account's own messages.
    // Both are read here because the feed is a first-sight courtesy that may not carry the
    // account for hours, while its own messages arrive all day. The messages keep that
    // name too — it is what the wire said — but it names the ACCOUNT, never whoever typed,
    // and the window spends `agent_id` instead (§5). Once per name: the row is the memory,
    // not this loop.
    const own = pushnames.get(connection) ??
      (batch.messages ?? []).find((m) => m.sender_address === connection && m.sender_name)
        ?.sender_name;
    if (
      deps.store && own && own !== accountNames.get(connection) &&
      await deps.store.connection(SERVICE, connection)
    ) {
      accountNames.set(connection, own);
      await deps.store.upsertConnections([{
        service: SERVICE,
        address: connection,
        extra: { name: own },
      }]);
    }

    // the images' pixels, off the files the bridge landed through /media before it sent
    // the batch: what a picture weighs to the model
    const sizes = new Map<string, { width: number; height: number }>();
    await Promise.all((batch.messages ?? []).map(async (m) => {
      const f = m.content.file;
      if (!f || !f.mime_type.startsWith("image/") || !deps.storage) return;
      const size = await imageSizeOf(deps.storage, f.uri);
      if (size) sizes.set(f.uri, size);
    }));
    const drafts: Draft<MessageEvent>[] = [
      ...(batch.messages ?? []).map((m) =>
        mapMessage(m, connection, groupNames, pushnames, sizes, now, batch.history === true)
      ),
      ...(batch.edits ?? []).map((e) => mapEdit(e, connection, pushnames, now)),
      ...(batch.revokes ?? []).flatMap((r) => mapRevoke(r, connection, now)),
      ...(batch.statuses ?? []).map((s) => mapStatus(s, connection, now)),
      ...(batch.rooms ?? []).map((r) =>
        mapRoom(r, connection, groupNames, pushnames, now, batch.history === true)
      ),
      ...(deps.read ? await mapTyping(batch.typing ?? [], connection, deps.read, now) : []),
    ].filter((d): d is Draft<MessageEvent> => d !== null);

    // the classifier (§3): a sender whose GRANT row names a mind, or whose number is a
    // member's declared handle (§4), is that member — stamp `agent.id` (whose complex
    // authored it; no session_id — a phone is not the harness). Presence-not-equality:
    // turn_id, never this stamp, marks the model's voice.
    if (deps.store) {
      const store = deps.store;
      const members = (await store.agents?.()) ?? [];
      for (const d of drafts) {
        const s = d.envelope.sender?.address;
        if (!s || d.agent) continue;
        const owner = (await store.connection(SERVICE, s))?.agentId ??
          members.find((a) => sameHandle(a.phone, s))?.agentId;
        if (owner) d.agent = { id: owner };
      }
    }

    if (drafts.length) {
      try {
        await deps.publish(drafts); // one transaction: the whole batch lands, or none
      } catch (err) {
        return text(500, `publish failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    return json(200, {});
  };
}

/** A batch of a number kept to its chat with itself: that chat's lines alone, its address
 *  the number's own. The names the batch carries stay, the caches' to keep. */
function heardOnly(batch: WABatch, connection: string): WABatch {
  const own = (c: { conversation_address?: string }) => c.conversation_address === connection;
  return {
    ...batch,
    messages: batch.messages?.filter(own),
    statuses: batch.statuses?.filter(own),
    edits: batch.edits?.filter(own),
    revokes: batch.revokes?.filter(own),
    typing: batch.typing?.filter(own),
    rooms: batch.rooms?.filter((r) => r.address === connection),
  };
}

/* ── mapping: bridge shapes → liquen drafts ──────────────────────────────────────────── */

type Store = NonNullable<WhatsAppWebhookDeps["store"]>;

/** The jid shape IS the platform fact (§3): group jids are `…@g.us`, broadcast lists
 *  `…@broadcast` and channels `…@newsletter` (the bridge carries only the ones the account
 *  runs), direct chats bare canonical digits. */
export function kindOf(address: string): NonNullable<Conversation["kind"]> {
  if (address.endsWith("@g.us")) return "group";
  if (address.endsWith("@broadcast") || address.endsWith("@newsletter")) return "broadcast";
  return "direct";
}

/** Where a line lands: its chat, save a broadcast list's message from somebody else. The
 *  bridge addresses that one at the list, the author as its sender; the phone shows it in
 *  the direct chat with its author, so it lands there. The account's own message to a list
 *  stays at the list's address. */
function placed(address: string, sender: string | undefined, connection: string): string {
  return address.endsWith("@broadcast") && sender && sender !== connection ? sender : address;
}

/** A group's facts on the conversation, where the crowd rule reads and drops them. */
function factsOf(f: GroupFacts): Pick<Conversation, "members" | "admin"> {
  return {
    ...(typeof f.conversation_members === "number" ? { members: f.conversation_members } : {}),
    ...(typeof f.conversation_admin === "boolean" ? { admin: f.conversation_admin } : {}),
  };
}

/** The community a group belongs to, as the row keeps it. */
function communityOf(f: GroupFacts): { community?: string } {
  return f.conversation_community ? { community: f.conversation_community } : {};
}

/** The bridge's file kinds are already liquen's `MediaKind` vocabulary (both open-bsp's). */
const MEDIA = new Set<string>(["audio", "image", "video", "document", "sticker"]);

/** An image's pixels by uri: what its header said when the batch arrived. */
type Sizes = ReadonlyMap<string, { width: number; height: number }>;

function partOf(c: WAContent, sizes: Sizes): Part | null {
  switch (c.type) {
    case "text":
      return {
        type: "text",
        kind: c.kind === "reaction" ? "reaction" : "text",
        text: c.text ?? "",
      };
    case "file": {
      if (!c.file) return null;
      const kind = (MEDIA.has(c.kind) ? c.kind : "document") as MediaKind;
      return {
        type: "file",
        kind,
        file: {
          mime_type: c.file.mime_type,
          uri: c.file.uri, // already local: the bridge landed the bytes via /media first
          ...(c.file.name ? { name: c.file.name } : {}),
          ...(c.file.size !== undefined ? { size: c.file.size } : {}),
          ...sizes.get(c.file.uri),
        },
        ...(c.text ? { text: c.text } : {}), // caption
      };
    }
    case "data":
      return {
        type: "data",
        kind: c.kind,
        data: (c.data ?? null) as DataPart["data"],
        ...(c.text ? { text: c.text } : {}), // a caption, a bot's words over its buttons
      };
    default:
      return null;
  }
}

/** What the message MEANS beyond its parts (§3 payload): the wire reference and the
 *  action. A quoted reply and a reaction both carry their target in `re_message_id`; the
 *  reaction's part names it a reaction, and openbsp's `data.action` (added/removed) is
 *  really the EVENT's action — lifted to `add`/`remove`, the data keeps {name, unicode}.
 *  With ref, action and mentions typed, the whatsapp sidecar has nothing left to say. */
function payloadOf(c: WAContent, part: Part): Payload | undefined {
  const p: Payload = {};
  if (c.re_message_id) p.ref_external_id = externalId(c.re_message_id);
  if (part.kind === "reaction") {
    // WhatsApp spells "un-react" as an empty reaction, so no glyph ⇒ remove — on both wire
    // shapes (data: openbsp, action rides data · text: legacy), whatever the label says
    const data = part.type === "data"
      ? part.data as { action?: string; name?: string; unicode?: string } | null
      : null;
    const bare = data !== null && !data.name && !data.unicode;
    const removed = data ? data.action === "removed" || bare : !(part as { text?: string }).text;
    p.action = removed ? "remove" : "add";
    if (data) delete data.action;
  } else if (p.ref_external_id) p.action = "reply";
  else if (c.forwarded) p.action = "forward";
  const mentioned = (c.mentions ?? [])
    .filter((m): m is { address: string; name?: string } => !!m.address)
    .map((m) => ({ address: m.address, ...(m.name ? { name: m.name } : {}) }));
  if (mentioned.length) p.mentions = mentioned;
  return Object.keys(p).length ? p : undefined;
}

/** Name the inline mention tokens (§3): the wire writes `@<digits>`, we read `@<display>`
 *  — batch pushname, else the mention's own name, else the digits, when nobody has named
 *  them yet. The exact mirror of outbound, where the agent writes `@Name` and the frontier
 *  encodes it back; identity is ours, wire namespace is the connector's. */
function nameMentionTokens(
  text: string,
  mentions: NonNullable<WAContent["mentions"]>,
  pushnames: Map<string, string>,
): string {
  let out = text;
  for (const m of mentions) {
    if (!m.address) continue;
    const display = pushnames.get(m.address) ?? m.name;
    if (display) out = out.replaceAll(`@${m.address}`, `@${display}`);
  }
  return out;
}

/** The delivery state a bridge status map amounts to: the FURTHEST stage present. The
 *  bridge's `sent` names what the dispatch stamp already said (`dispatched`) and moves
 *  nothing. */
function stateOf(status: Record<string, unknown>): DeliveryStatus | undefined {
  for (const key of ["failed", "played", "read", "delivered"] as const) {
    if (status[key] !== undefined) return key;
  }
  return undefined;
}

function mapMessage(
  m: WAMessage,
  connection: string,
  groupNames: Map<string, string>,
  pushnames: Map<string, string>,
  sizes: Sizes,
  now: () => string,
  backfill = false,
): Draft<MessageEvent> | null {
  const part = partOf(m.content, sizes);
  if (!part || !m.external_id || !m.conversation_address) return null;
  if (m.content.mentions?.length && part.type !== "data" && part.text) {
    part.text = nameMentionTokens(part.text, m.content.mentions, pushnames);
  }

  const sender = m.sender_address || undefined; // "" = the wire couldn't name the account side
  const address = placed(m.conversation_address, sender, connection);
  const moved = address !== m.conversation_address;
  // sender.name is the SERVICE's display fact — what the account calls this person, nothing
  // of ours: identity resolution (who a grant binds) is the classifier's business (§3).
  // The row KEEPS the name, the account's own side included — the bridge stamps
  // `sender_name` there too, and the contacts feed lists the account like anyone else.
  // That is the account's own name, a true thing the log holds, searchable like any other;
  // it is not an authorship claim, since one WhatsApp identity covers every device and
  // every human behind it and the wire cannot say who typed. WHO is the classifier's
  // answer (`agent_id`), and only render spends it — an own-side line wears `org` or its
  // principal's mark and shows no sender at all (§5). The log records; the window decides.
  const who = m.sender_name || (sender ? pushnames.get(sender) : undefined);
  // the message's own names first, the batch caches after: a per-message name is a fact
  // the row keeps forever, while a cache only knows whoever has spoken since this process
  // started. A direct chat is its peer, so a list's message placed there wears its
  // author's name.
  const name = (moved ? who : m.conversation_name) || groupNames.get(address);
  const state = m.status ? stateOf(m.status) : undefined;
  // the SERVICE-NEUTRAL silencing marks (§3 extra, §5): a consumer skipping history or a
  // muted chat reads the same keys across every connector
  const marks = {
    ...(backfill ? { backfill: true } : {}),
    ...(m.muted ? { muted: true } : {}),
    ...(m.archived ? { archived: true } : {}),
    // the name is the account's word for them, out of its address book (§3 sender_saved):
    // `contact`, where a pushname is anyone's to choose
    ...(who && m.sender_saved && who === m.sender_name ? { [SENDER_SAVED]: true } : {}),
    ...communityOf(m),
  };

  return {
    ts: m.timestamp || now(),
    type: "message",
    envelope: {
      service: SERVICE,
      connection_address: connection,
      conversation: {
        address,
        kind: kindOf(address),
        ...(name ? { name } : {}),
        ...factsOf(m),
      },
      ...(sender
        ? {
          sender: { address: sender, ...(who ? { name: who } : {}) },
        }
        : {}),
      external_id: externalId(m.external_id),
      ...(state ? { status: state } : {}),
    },
    parts: [part],
    ...(payloadOf(m.content, part) ? { payload: payloadOf(m.content, part) } : {}),
    ...(Object.keys(marks).length ? { extra: marks } : {}),
  };
}

/** An edit is its OWN event (§3): `action: "edit"` + the original's wire id in
 *  `ref_external_id`, parts carrying the new content in the original's part types. The
 *  original row is never touched — sealed WUMs stay invariant, and the edit renders in a
 *  LATER one. Its identity is the edit's own protocol-message id; an older bridge that
 *  doesn't send one gets a deterministic synthetic id so retries still dedupe. */
function mapEdit(
  e: NonNullable<WABatch["edits"]>[number],
  connection: string,
  pushnames: Map<string, string>,
  now: () => string,
): Draft<MessageEvent> | null {
  if (!e.original_message_id) return null;
  const ts = e.timestamp || now();
  const marks = {
    ...(e.muted ? { muted: true } : {}),
    ...(e.archived ? { archived: true } : {}),
    ...communityOf(e),
  };
  const address = e.conversation_address &&
    placed(e.conversation_address, e.sender_address, connection);
  const mentioned = (e.mentions ?? [])
    .filter((m): m is { address: string; name?: string } => !!m.address)
    .map((m) => ({ address: m.address, ...(m.name ? { name: m.name } : {}) }));
  const text = e.mentions?.length ? nameMentionTokens(e.text, e.mentions, pushnames) : e.text;
  return {
    ts,
    type: "message",
    payload: {
      action: "edit",
      ref_external_id: externalId(e.original_message_id),
      ...(mentioned.length ? { mentions: mentioned } : {}),
    },
    ...(Object.keys(marks).length ? { extra: marks } : {}),
    envelope: {
      service: SERVICE,
      connection_address: connection,
      conversation: {
        address: address || "",
        ...(address ? { kind: kindOf(address) } : {}),
        ...factsOf(e),
      },
      ...(e.sender_address ? { sender: { address: e.sender_address } } : {}),
      external_id: externalId(e.external_id ?? `edit.${e.original_message_id}.${ts}`),
    },
    parts: [{ type: "text", kind: "text", text }],
  };
}

/** WhatsApp's word for how a linked group stands to this one, in the room vocabulary. */
const LINK_AS: Record<string, string> = {
  parent_group: "community",
  sub_group: "sub",
  sibling_group: "sibling",
};

/** A room change is the room's own line about it (§3): one `room` data part saying what
 *  moved — who joined or left and how, the admin seats, the subject it now wears and the one
 *  before, the about text, who may send or edit, the timer, a call, the account's own view
 *  of the chat — from whoever made the change, or, when nobody did it to them, the first who
 *  moved, since a line with no sender is the account speaking. The account's own arrival
 *  reads the same way, its own address among the joined. The subject a group is first seen
 *  with is no line: it rides the room's name. A line in a history batch is the view a chat
 *  had at linking, and is history like the rest of it. Its identity is the change itself,
 *  so a batch the bridge posts again merges. */
function mapRoom(
  r: WARoom,
  connection: string,
  groupNames: Map<string, string>,
  pushnames: Map<string, string>,
  now: () => string,
  backfill = false,
): Draft<MessageEvent> | null {
  const person = (p: WAPerson): RoomMember => {
    const name = p.name || pushnames.get(p.address);
    return { address: p.address, ...(name ? { name } : {}) };
  };
  const people = (ps?: WAPerson[]) => (ps ?? []).filter((p) => p.address).map(person);
  const links = (ls?: WALink[]): RoomLink[] =>
    (ls ?? []).filter((l) => l.address).map((l) => ({
      address: l.address,
      ...(l.name ? { name: l.name } : {}),
      ...(l.type ? { as: LINK_AS[l.type] ?? l.type } : {}),
    }));
  const joined = people(r.joined);
  const left = people(r.left);
  const by = r.by?.address ? person(r.by) : undefined;
  // how they moved, said by who moved them: put in or taken out by someone else, or in by
  // the link; a member who moved themselves is the change's own author
  const moved = joined.length ? joined : left;
  const reason = r.reason === "invite"
    ? "link" as const
    : by && moved.length && !moved.some((p) => p.address === by.address)
    ? (joined.length ? "added" as const : "removed" as const)
    : undefined;
  const state = r.deleted
    ? "deleted" as const
    : r.suspended
    ? "suspended" as const
    : r.unsuspended
    ? "unsuspended" as const
    : r.created
    ? "created" as const
    : undefined;
  const part = roomPart({
    joined,
    left,
    ...(r.created ? {} : { reason }),
    promoted: people(r.promoted),
    demoted: people(r.demoted),
    name: (r.renamed || r.created) && r.name ? r.name : undefined,
    was: r.renamed && r.was !== r.name ? r.was : undefined,
    description: r.description,
    state,
    settings: {
      send: r.announce === undefined ? undefined : r.announce ? "admins" : "all",
      info: r.locked === undefined ? undefined : r.locked ? "admins" : "all",
      disappearing: r.disappearing,
      approval: r.approval,
    } as RoomChange["settings"],
    linked: links(r.linked),
    unlinked: links(r.unlinked),
    invite_link: r.invite_link === undefined ? undefined : "reset",
    link: r.invite_link,
    pinned: r.pinned,
    until: r.until,
    picture: r.picture,
    call: r.call,
    changed: r.unknown,
    view: r.view,
  });
  if (!r.address || !Object.keys(part.data).length) return null;
  const sender = by ?? joined[0] ?? left[0];
  const ts = r.timestamp || now();
  const name = r.name || groupNames.get(r.address);
  const facts: GroupFacts = {
    conversation_members: r.members,
    conversation_admin: r.admin,
    conversation_community: r.community,
  };
  const marks = {
    ...(backfill ? { backfill: true } : {}),
    ...(r.muted ? { muted: true } : {}),
    ...(r.archived ? { archived: true } : {}),
    ...communityOf(facts),
  };
  // who moved and the new subject read in the id as they always have; anything else the
  // line says, as a digest of it: two changes in one second differ, one posted twice not
  const { joined: _j, left: _l, name: renamed, was: _w, reason: _r, ...rest } = part.data;
  const change = [
    ...joined.map((p) => `+${p.address}`),
    ...left.map((p) => `-${p.address}`),
    ...(renamed ? [`=${renamed}`] : []),
    ...(r.message ? [`@${r.message}`] : []),
    ...(Object.keys(rest).length ? [`~${digest(JSON.stringify(rest))}`] : []),
  ].join("");
  return {
    ts,
    type: "message",
    envelope: {
      service: SERVICE,
      connection_address: connection,
      conversation: {
        address: r.address,
        kind: kindOf(r.address),
        ...(name ? { name } : {}),
        ...factsOf(facts),
      },
      ...(sender ? { sender } : {}),
      external_id: externalId(`room.${connection}.${r.address}.${ts}.${change}`),
    },
    parts: [part],
    // the message a pin is of, as a reaction names the one it lands on
    ...(r.message ? { payload: { ref_external_id: externalId(r.message) } } : {}),
    ...(Object.keys(marks).length ? { extra: marks } : {}),
  };
}

/** A short, stable digest of a string (FNV-1a, 32 bits): the same text digests the same
 *  on every post. */
function digest(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

/** MERGE-ONLY draft: no `parts` key at all, so the upsert's `json_patch` finds an empty
 *  payload and leaves the stored parts untouched (an array in a patch REPLACES; absence
 *  is the no-op). Out-of-order tolerant like open-bsp's soft references: a revoke or
 *  receipt for a message the log never saw inserts a stub the message later fills. */
function mergeOnly(
  connection: string,
  wmwId: string,
  ts: string,
  over: { extra?: Record<string, unknown>; status?: Lifecycle },
): Draft<MessageEvent> {
  return {
    ts,
    type: "message",
    envelope: {
      service: SERVICE,
      connection_address: connection,
      conversation: { address: "" },
      external_id: externalId(wmwId),
    },
    ...(over.status ? { status: over.status } : {}),
    ...(over.extra ? { extra: over.extra } : {}),
  } as unknown as Draft<MessageEvent>; // partless by design — see above
}

/** A revoke marks, never deletes — two drafts (§3): the delete EVENT (`action: "delete"`,
 *  empty parts, the original in ref_external_id — what a later WUM renders), and the
 *  merge-only `status.deleted_at` stamp on the original row (the lifecycle fact; the
 *  content itself survives, auditable). */
function mapRevoke(
  r: NonNullable<WABatch["revokes"]>[number],
  connection: string,
  now: () => string,
): Draft<MessageEvent>[] {
  if (!r.original_message_id) return [];
  const ts = r.timestamp || now();
  const address = r.conversation_address &&
    placed(r.conversation_address, r.sender_address, connection);
  return [
    {
      ts,
      type: "message",
      payload: { action: "delete", ref_external_id: externalId(r.original_message_id) },
      envelope: {
        service: SERVICE,
        connection_address: connection,
        conversation: {
          address: address || "",
          ...(address ? { kind: kindOf(address) } : {}),
        },
        ...(r.sender_address ? { sender: { address: r.sender_address } } : {}),
        external_id: externalId(r.external_id ?? `del.${r.original_message_id}.${ts}`),
      },
      parts: [],
    },
    mergeOnly(connection, r.original_message_id, ts, {
      status: { state: "deleted", deleted_at: ts },
    }),
  ];
}

/** Delivery/read/played receipts → the row's `status` lifecycle (§3): `state` takes the
 *  furthest stage, and every stage present lands on its own stamp (`delivered_at`,
 *  `read_at`, `played_at`, `failed_at`) — scalars in a direct chat, and in groups
 *  per-participant maps that `json_patch` accumulates reader by reader. */
function mapStatus(
  s: NonNullable<WABatch["statuses"]>[number],
  connection: string,
  now: () => string,
): Draft<MessageEvent> | null {
  if (!s.external_id) return null;
  const st: Lifecycle = {};
  const state = stateOf(s.status);
  if (state) st.state = state;
  if (s.status.failed !== undefined) st.failed_at = String(s.status.failed);
  if (s.status.delivered !== undefined) {
    st.delivered_at = s.status.delivered as Lifecycle["delivered_at"];
  }
  if (s.status.read !== undefined) st.read_at = s.status.read as Lifecycle["read_at"];
  if (s.status.played !== undefined) {
    st.played_at = s.status.played as Lifecycle["played_at"];
  }
  return mergeOnly(connection, s.external_id, now(), { status: st });
}

/** How many of a conversation's newest rows a typing state reads for the writer's stamp:
 *  one further back has long gone stale. */
const TYPING_REACH = 50;

/** Typing states → merges of `status.typing` (§3). A writer's stamp rides the conversation's
 *  newest row and leaves the row that held it before, so one row holds it; a stop takes it
 *  off. A batch's last word for a writer is the one that lands. */
async function mapTyping(
  typing: WATyping[],
  connection: string,
  read: Reader["read"],
  now: () => string,
): Promise<Draft<MessageEvent>[]> {
  const last = new Map<string, WATyping>();
  for (const t of typing) last.set(`${t.conversation_address}\u0000${t.sender_address}`, t);
  const drafts: Draft<MessageEvent>[] = [];
  for (const t of last.values()) {
    const rows = (await read({
      service: SERVICE,
      connection,
      conversation: t.conversation_address,
      types: ["message"],
      limit: TYPING_REACH,
    })).filter((e) => e.envelope.external_id);
    const newest = rows.at(-1);
    if (!newest) continue;
    const merge = (e: (typeof rows)[number], value: string | null) =>
      drafts.push(mergeOnly(connection, e.envelope.external_id!.replace(/^whatsapp:/, ""), now(), {
        status: { typing: { [t.sender_address]: value } } as Lifecycle,
      }));
    for (const e of rows) {
      const held = e.status?.typing?.[t.sender_address] !== undefined;
      if (held && (t.state === "paused" || e !== newest)) merge(e, null);
    }
    if (t.state === "composing") merge(newest, t.timestamp);
  }
  return drafts;
}

/* ── the /media route: multipart bytes → the media store → {uri} ─────────────────── */

async function media(req: Request, deps: WhatsAppWebhookDeps): Promise<Response> {
  if (!deps.storage) return text(501, "no media store");
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return text(400, "invalid multipart form");
  }
  const file = form.get("file");
  const connection = form.get("organization_address");
  if (!(file instanceof File) || typeof connection !== "string" || !connection) {
    return text(400, "missing file or organization_address");
  }
  const name = typeof form.get("name") === "string" ? form.get("name") as string : file.name;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const stored = await saveMedia(deps.storage, bytes, {
    ...(name ? { name } : {}),
    ...(file.type ? { mime_type: file.type } : {}),
  });
  return json(200, { uri: stored.uri });
}

/* ── the sessions/events route: the bridge's lifecycle → the connections map (§4) ── */

/** The bridge's lifecycle words, in the connections map's (§5): a socket that dropped or a
 *  session another connection took over is `unavailable`, a phone that unlinked the device
 *  `signed_out`, a ban `suspended`, a whatsmeow WhatsApp refuses `failing`. */
const STATE_OF: Record<string, ConnectionState> = {
  connected: "connected",
  disconnected: "unavailable",
  replaced: "unavailable",
  logged_out: "signed_out",
  temporary_ban: "suspended",
  client_outdated: "failing",
};

function session(
  req: Request,
  deps: WhatsAppWebhookDeps,
  now: () => string,
): Promise<Response> {
  return req.json().then(async (e: WASessionEvent) => {
    if (!e.address || !e.event) return text(400, "missing address or event");
    const state: ConnectionState | undefined = Object.hasOwn(STATE_OF, e.event)
      ? STATE_OF[e.event]
      : undefined;
    if (!state) {
      // a bridge newer than this ingest says more than it reads: taken, said, and left
      console.warn(`[ingest] session event ${e.event} for ${e.address} is not read here`);
      return json(200, {});
    }
    // The row is main's to make, when the pairing lands (`landWhatsApp`), with whose the
    // number is and whether it is kept to its chat with itself: an event for a number with no row is
    // taken and left, and the batches behind it are refused at the gate until the row is
    // there, which the bridge posts again. On a row, every event records state, stamped
    // `<state>_at` when the row moves to it — what the anchor reads to say a surface is
    // down, and since when (§5): the gate stays open (history stays readable), and a
    // reconnect or re-pairing revives by upsert. An owned number that moves to
    // `signed_out` tells its owner, as `setState` does.
    if (!deps.store) return json(200, {});
    const prior = await deps.store.connection(SERVICE, e.address);
    if (!prior) return json(200, {});
    const moved = prior.extra?.state !== state;
    const at = now();
    await deps.store.upsertConnections([{
      service: SERVICE,
      address: e.address,
      ...(e.agent_id ? { agentId: e.agent_id } : {}), // personal session ⇒ owned grant (§6)
      extra: {
        state,
        ...(moved ? { [`${state}_at`]: at } : {}),
        organization_id: e.organization_id,
        ...(e.extra ?? {}),
      },
    }]);
    const owner = e.agent_id ?? prior.agentId;
    if (moved && state === "signed_out" && owner) {
      await deps.publish(
        signedOutLine({ service: SERVICE, address: e.address, agentId: owner }, at),
      );
    }
    return json(200, {});
  }).catch(() => text(400, "invalid json"));
}

/* ── plumbing ────────────────────────────────────────────────────────────────────── */

function text(status: number, message: string): Response {
  return new Response(message, { status, headers: { "content-type": "text/plain" } });
}
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/* ── local entry: HTTP server the session's webhook_url points at ─────────────────────
 *
 *   deno task run:whatsapp        # serves data/run/ingest/whatsapp.sock behind the edge — the
 *                                 # address the pairing door registered
 *
 * The bearer it requires is the bridge's (`bridge.ts`): the vault's for the bridge liquen
 * runs, WA_BRIDGE_TOKEN for one someone else runs. */
/** The bridge token the served ingest requires — none is a refusal to bind: an open
 *  route would take any POST as the bridge's word. */
export function bridgeTokenOf(env: string | undefined): string {
  if (!env) {
    throw new Error("WA_BRIDGE_TOKEN unset — the ingest serves only the bridge that holds it");
  }
  return env;
}

/** Wire the inbound half over the org's log — resident once it returns (serving).
 *  Returns stop: refuse new deliveries, finish the ones in flight, release the handles. */
export async function runIngest(): Promise<() => Promise<void>> {
  const { openStore } = await import("../../store/mod.ts");
  const { mediaSecret, serveMedia } = await import("../../store/media.ts");
  const { SPEC, whatsappConfig } = await import("./config.ts");
  const { liveKnobs } = await import("../../org.ts");
  const root = findRoot(orgFlag());
  const dir = `${root}/data`;
  const store = await openStore(root);
  const log = await store.log();
  const creds = await store.vault();
  const storage = store.storage();
  const knobs = await liveKnobs(root, SPEC, log);
  const { bridgeUrl } = await whatsappConfig(root);
  const { childToken } = await import("./bridge.ts");
  const token = bridgeUrl === null
    ? await childToken(creds, true)
    : bridgeTokenOf(Deno.env.get("WA_BRIDGE_TOKEN"));

  const handler = createWhatsAppWebhook({
    // a group's facts meet the connection's knobs before the batch lands: the crowd rule,
    // and a line for the account, the account's address being the connection's own. A
    // number kept to its chat with itself keeps that chat's lines alone
    publish: keptToSelf(
      marked(log.publish, createMarks({ read: (q) => log.read(q), knobs })),
      log,
    ),
    store: log, // connections live on the Log (§4) — session events write the map
    storage,
    read: (q) => log.read(q),
    bridgeToken: token,
  });
  const { serveIngest } = await import("../serve.ts");
  // One door in: the bridge's own address serves the outbound bytes too. `/media/<signed>` is
  // minted by the dispatch process and verified here from the vault's key — the signature
  // IS the authorization, so the route sits BEFORE the bridge-token check.
  const server = await serveIngest(
    root,
    "whatsapp",
    async (req) => await serveMedia(req, storage, () => mediaSecret(creds)) ?? await handler(req),
  );
  console.error(`[ingest] bridge → ${server.addr.path} → ${dir}/log`);
  return async () => {
    await server.shutdown(); // stop accepting, finish the requests already in
    await creds.close();
    await log.close();
  };
}

if (import.meta.main) await entry(runIngest);
