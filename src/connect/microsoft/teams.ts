/**
 * connect/microsoft/teams.ts — the Teams wire on a delegated grant: chats and channels
 * pushed into the log, and the member's own sends, edits, deletes and reactions out.
 *
 * Teams is PUSH-ONLY under its API terms (a resource may be polled once a day), so the
 * ingest is a Graph change notification: a webhook `(Request) => Response` that answers
 * the validation handshake, checks each notice's `clientState` against the subscription
 * that minted it, acks within the wire's three seconds and reads the message back behind
 * the ack — a notice carries the resource's path and nothing else. The subscriptions that
 * feed it live for three days and are KEPT by the shared sweep (`connect/poll.ts`): every
 * minute, every grant Teams is read on (`readsTeams`), one subscription over all its chat messages
 * (`/users/<oid>/chats/getAllMessages`), one over the chats themselves (`chatsResource`)
 * and one per channel of every team the member is in — created when absent, renewed
 * inside its last day, recorded on the grant (`extra.teams_sub`, keyed by the resource
 * path, with the id, the expiry, the secret the notices must echo and the address it was
 * made for). A channel subscription is one per
 * channel for the whole app: the first grant to reach it holds it and the others meet a
 * 409, which is not a failure. The lifecycle notices ride the same endpoint: a
 * reauthorization renews, a removal drops the record so the next sweep recreates, a miss
 * is said on stderr.
 *
 * Graph must reach the endpoint over public HTTPS, so it dials the org's public door,
 * `<edge.publicUrl>/microsoft/ingest` (edge.ts), and the ingest serves its socket behind
 * it. A subscription is Graph's record of that address, so one made for another address
 * is deleted and made anew — the sweep compares each record's `url` with the address as
 * it stands. No `publicUrl` means no subscriptions: the dispatch still runs, so the log's
 * sends reach Teams, and nothing comes back until the address exists.
 *
 * Mapping (§3, §4): a chat is a conversation addressed by its id — `direct` when Teams
 * calls it oneOnOne, `group` when it is a group chat (a roster people are added to and
 * removed from, under a topic) or a meeting's; a channel is addressed `<team id>/
 * <channel id>` — `channel` when standard or shared, `group` when private. The kind is
 * asked of Graph once per place per process and stamped onto every row the place already
 * has (`stampKind`), so a room the log labelled before reads as Teams describes it now. A
 * channel reply is a `reply` to its root; a chat is flat. `external_id = teams:<address>:
 * <message id>`, so the same message reaching two members' subscriptions merges, and the
 * member's own send merges with its echo. An edit is its own event (`action: edit`, keyed
 * by the edit's time), a delete marks the row and adds a delete event, a reaction is an
 * `add` keyed by who and what, so a notice repeated lands once. The sender is the Teams
 * user id; a sender whose id is a grant's `oid` is that member (`agent.id`). Rows anchor to
 * the grant whose subscription delivered them. A system message is the room's own line,
 * read by its detail's type (`DETAILS`). A notice on the chats themselves reads the chat
 * back: a new one is its `created` line, and the member's own view of it — hidden or
 * shown, read up to when — a `view` line on that member's account alone.
 *
 * Graph holds a notice it could not deliver for a few hours and a subscription for three
 * days, and past either the gap is only in the messages themselves. So the ingest READS
 * THE GAP BACK at boot (`createTeamsCatchUp`), with or without a public door: for every
 * grant, from where the listening stopped (`gapStart`) — the chats whose last message is
 * newer, by `lastModifiedDateTime`; the channels of every team, roots and replies, walked
 * newest chain first until one is older — through the same mapping, as one live batch per
 * grant. A message the log already holds is told again only for what changed on it: its
 * edit when the edit is newer than the row, its reactions otherwise, its deletion. A grant
 * with no Teams row yet has no gap and is left alone.
 *
 * The body is HTML: `<at>` mentions become `@Name` and `payload.mentions`, an `<emoji>`
 * its glyph, a hosted image (a pasted screenshot) its bytes on the media shelf, and the
 * rest reads as words. A file is a reference to a OneDrive or SharePoint item: its bytes
 * come through `/shares/<encoded url>/driveItem/content` onto the shelf, and a file the
 * grant cannot read stays a link in the words. Outbound, a kept file goes to the
 * channel's own folder, or to the account's OneDrive under `liquen/` with an
 * organization-wide view link, and rides the message as a `reference` attachment.
 */

import { retag, SENDER_EMAIL, taggedOf } from "../../sender.ts";
import { encodeBase64Url } from "@std/encoding/base64url";
import { APP_PREFIX } from "./connect.ts";
import { htmlToText, mediaShelf, type SaveFile } from "../mail.ts";
import { createPoller, FETCH_TIMEOUT_MS, granted, type PollIngestDeps } from "../poll.ts";
import { createDispatcher, type DispatcherDeps } from "../dispatcher.ts";
import { DispatchError } from "../errors.ts";
import type { StateStore } from "../health.ts";
import { createMarks, marked } from "../marks.ts";
import { claimMentions, type NameEntry } from "../../mentions.ts";
import { bytesOf, isExternal, tailOf } from "../../store/media.ts";
import type { Storage } from "../../store/storage.ts";
import type {
  Appender,
  DeliveryPatch,
  Log,
  Reader,
  ReadQuery,
  Subscriber,
} from "../../store/log.ts";
import type { CredentialRow, Credentials } from "../../store/credentials.ts";
import {
  type ConnectionRow,
  type Connections,
  mirrorsOf,
  modeOf,
} from "../../store/connections.ts";
import { opensMirror, type Registry } from "../../store/agents.ts";
import { sameHandle } from "../../store/roster.ts";
import { type GrantBroker, tokenOf } from "../../proxy/grants.ts";
import type {
  Conversation,
  Draft,
  Event,
  EventId,
  FilePart,
  MessageEvent,
  Part,
  ReactionPart,
  RoomChange,
  RoomLink,
  RoomMember,
  RoomPart,
} from "../../types.ts";
import { roomPart } from "../../room.ts";
import { findRoot, orgFlag } from "../../config.ts";
import { gapStart, lastBrought } from "../history.ts";
import { timedFetch } from "../http.ts";
import { entry } from "../../entry.ts";

const SERVICE = "microsoft" as const;
const GRANT_PREFIX = "microsoft:";
export const GRAPH = "https://graph.microsoft.com/v1.0";
/** The grant's record of its subscriptions: `extra.teams_sub[<resource path>]`. */
export const TEAMS_SUB = "teams_sub";

/** A grant the chat subscription applies to carries one of these; the channel
 *  subscriptions need the admin-granted read. Either Graph spelling. */
const both = (scopes: string[]) => scopes.flatMap((s) => [s, `https://graph.microsoft.com/${s}`]);
export const CHAT_SCOPES = both(["Chat.Read", "Chat.ReadWrite"]);
export const CHANNEL_SCOPES = both(["ChannelMessage.Read.All"]);

/** A grant whose Teams is read (§4): one holding the chat or the channel read, of an owned
 *  account or of a shared one connected as `full`. Any other shared account is its mail and
 *  calendar. */
export async function readsTeams(
  grant: CredentialRow,
  store: Partial<Pick<Connections, "connection">> | undefined,
): Promise<boolean> {
  if (!granted(grant, [...CHAT_SCOPES, ...CHANNEL_SCOPES])) return false;
  if (grant.agentId !== undefined) return true;
  const row = await store?.connection?.(SERVICE, upnOf(grant));
  return !!row && !row.deletedAt && modeOf(row) === "full";
}

/** The account a grant is for, as its connection is addressed. */
const upnOf = (grant: CredentialRow): string => grant.key.slice(GRANT_PREFIX.length);

/** What the sweep keeps on every grant. */
export const RESOURCES = ["chats", "channels"];

/** The member's chats themselves, the user-specific properties on: a chat made with them
 *  in it, and their own view of each (`viewpoint` — hidden, read up to when). */
export function chatsResource(oid: string): string {
  return `/users/${oid}/chats?notifyOnUserSpecificProperties=true`;
}

/** A chatMessage subscription lives 4,320 minutes at most; ten minutes under it. */
export const LIFETIME_MS = 4310 * 60_000;
/** Renew inside the last day: a laptop closed for a night still holds its subscriptions. */
export const RENEW_AHEAD_MS = 24 * 3600_000;
/** How often a grant's teams and channels are listed again for new ones. */
export const CHANNELS_EVERY_MS = 3600_000;

/* ── the grammar: places, addresses, ids ──────────────────────────────────────────── */

export type Place = { kind: "chat"; chat: string } | {
  kind: "channel";
  team: string;
  channel: string;
};

/** The conversation address of a place: a chat's id, or `<team>/<channel>`. */
export function addressOf(p: Place): string {
  return p.kind === "chat" ? p.chat : `${p.team}/${p.channel}`;
}

/** A conversation address as a place; a team id is a GUID, so the slash decides. */
export function placeOf(address: string): Place {
  const slash = address.indexOf("/");
  if (slash < 0) return { kind: "chat", chat: address };
  return { kind: "channel", team: address.slice(0, slash), channel: address.slice(slash + 1) };
}

/** The log's key for a message: `teams:<address>:<id>`. */
export function teamsRef(address: string, id: string): string {
  return `teams:${address}:${id}`;
}

/** `teams:<address>:<id>` → the id; a reference minted elsewhere names nothing here. */
export function idOf(ref: string | undefined): { address: string; id: string } | undefined {
  if (!ref?.startsWith("teams:")) return undefined;
  const at = ref.lastIndexOf(":");
  const address = ref.slice("teams:".length, at);
  const id = ref.slice(at + 1);
  return address && id ? { address, id } : undefined;
}

/** The Graph path of a message, or of a place's messages when `id` is absent; a channel
 *  reply sits under its root. */
export function messagePath(p: Place, id?: string, root?: string): string {
  const base = p.kind === "chat"
    ? `${GRAPH}/chats/${enc(p.chat)}/messages`
    : `${GRAPH}/teams/${enc(p.team)}/channels/${enc(p.channel)}/messages`;
  if (id === undefined) return root ? `${base}/${enc(root)}/replies` : base;
  return root ? `${base}/${enc(root)}/replies/${enc(id)}` : `${base}/${enc(id)}`;
}

const enc = encodeURIComponent;

/** A notice's `resource` — `chats('…')/messages('…')` or
 *  `teams('…')/channels('…')/messages('…')[/replies('…')]` — as the place and ids it names. */
export function parseResource(
  resource: string,
): { place: Place; id: string; root?: string } | undefined {
  const seg = [...resource.matchAll(/([a-zA-Z]+)\('([^']+)'\)/g)].map((m) => [m[1], m[2]]);
  const get = (name: string) => seg.find(([k]) => k === name)?.[1];
  const message = get("messages");
  if (!message) return undefined;
  const reply = get("replies");
  const chat = get("chats");
  if (chat) return { place: { kind: "chat", chat }, id: reply ?? message };
  const team = get("teams"), channel = get("channels");
  if (!team || !channel) return undefined;
  return reply
    ? { place: { kind: "channel", team, channel }, id: reply, root: message }
    : { place: { kind: "channel", team, channel }, id: message };
}

/* ── the wire's shapes ─────────────────────────────────────────────────────────────── */

interface TeamsUser {
  id?: string;
  displayName?: string | null;
  userIdentityType?: string;
}

/** The slice of a Graph `chatMessage` the ingest reads. */
export interface ChatMessage {
  id?: string;
  replyToId?: string | null;
  messageType?: string;
  createdDateTime?: string;
  lastModifiedDateTime?: string;
  lastEditedDateTime?: string | null;
  deletedDateTime?: string | null;
  chatId?: string | null;
  channelIdentity?: { teamId?: string; channelId?: string } | null;
  from?: { user?: TeamsUser | null } | null;
  body?: { contentType?: string; content?: string };
  attachments?: {
    id?: string;
    contentType?: string;
    contentUrl?: string | null;
    name?: string | null;
    content?: string | null;
  }[];
  mentions?: { id?: number; mentionText?: string; mentioned?: { user?: TeamsUser | null } }[];
  eventDetail?: EventDetail | null;
  reactions?: { reactionType?: string; user?: { user?: TeamsUser | null } }[];
  [k: string]: unknown;
}

/** Who did a thing, as Graph's `identitySet` says it: a person, or an app acting. */
interface Identity {
  user?: TeamsUser | null;
  application?: TeamsUser | null;
}

/** A `systemEventMessage`'s what-happened: its `@odata.type` names the event, and each type
 *  carries its own fields — the slice of them the room line reads. */
interface EventDetail {
  "@odata.type"?: string;
  initiator?: Identity | null;
  members?: TeamsUser[] | null;
  chatDisplayName?: string | null;
  channelId?: string | null;
  channelDisplayName?: string | null;
  channelDescription?: string | null;
  teamDisplayName?: string | null;
  teamDescription?: string | null;
  conversationMemberUser?: TeamsUser | null;
  conversationMemberRoles?: string[] | null;
  meetingChatEnabled?: boolean | null;
  callEventType?: string | null;
  /** ISO 8601, `PT21M`. */
  callDuration?: string | null;
  callParticipants?: { participant?: Identity | null }[] | null;
  callRecordingUrl?: string | null;
  callRecordingStatus?: string | null;
  teamsAppDisplayName?: string | null;
  [k: string]: unknown;
}

interface Notice {
  subscriptionId?: string;
  clientState?: string;
  changeType?: string;
  resource?: string;
  lifecycleEvent?: string;
}

/** What a grant records of one subscription: Graph's id, when it lapses, the secret its
 *  notices echo, and the address it delivers to — a subscription that names another
 *  address than the org's delivers nowhere, however fresh. */
export interface SubRecord {
  id: string;
  expires: string;
  secret: string;
  url: string;
}

type Graph = (url: string, init?: RequestInit) => Promise<Response>;

/** A Graph caller bound to one grant's token, bounded per call. */
function graphFor(fetchApi: typeof fetch, token: string): Graph {
  return (url, init = {}) =>
    fetchApi(url, {
      ...init,
      headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
}

/** The grant's subscriptions, as recorded. */
export function subsOf(row: CredentialRow | null | undefined): Record<string, SubRecord> {
  const map = row?.extra?.[TEAMS_SUB];
  return map && typeof map === "object" ? { ...(map as Record<string, SubRecord>) } : {};
}

async function writeSubs(
  creds: Pick<Credentials, "put">,
  key: string,
  subs: Record<string, SubRecord>,
): Promise<void> {
  await creds.put({ key, value: {}, extra: { [TEAMS_SUB]: subs } });
}

/* ── the body: HTML → words, mentions, hosted images ───────────────────────────────── */

export interface Body {
  text: string;
  mentions: { address: string; name?: string }[];
  /** Hosted content the body shows inline — the URL its bytes are read from. */
  hosted: string[];
}

/** The words of a message body. HTML is Teams' form whenever the message carries a mention
 *  or an image: `<at>` reads as `@Name` (the mention's user id lifted beside it), an
 *  `<emoji>` as its glyph, an `<attachment>` tag as nothing (the attachment rides apart),
 *  a hosted `<img>` as nothing in the words and a URL in `hosted`. */
export function bodyOf(msg: ChatMessage): Body {
  const content = msg.body?.content ?? "";
  if (msg.body?.contentType?.toLowerCase() !== "html") {
    return { text: content.trim(), mentions: [], hosted: [] };
  }
  const mentions: Body["mentions"] = [];
  const hosted: string[] = [];
  const html = content
    .replace(/<at\b[^>]*\bid="(\d+)"[^>]*>([\s\S]*?)<\/at>/gi, (_, id, inner) => {
      const label = String(inner).replace(/<[^>]+>/g, "").trim();
      const m = msg.mentions?.find((x) => String(x.id) === id);
      const user = m?.mentioned?.user;
      const name = label || m?.mentionText || undefined;
      if (user?.id && !mentions.some((e) => e.address === user.id)) {
        mentions.push({ address: user.id, ...(name ? { name } : {}) });
      }
      return `@${name ?? id}`;
    })
    .replace(/<emoji\b[^>]*\balt="([^"]*)"[^>]*>(?:<\/emoji>)?/gi, "$1")
    .replace(/<customemoji\b[^>]*\balt="([^"]*)"[^>]*>(?:<\/customemoji>)?/gi, ":$1:")
    .replace(/<attachment\b[^>]*>(?:<\/attachment>)?/gi, "")
    .replace(/<img\b[^>]*\bsrc="([^"]*hostedContents[^"]*)"[^>]*>/gi, (_, src) => {
      hosted.push(String(src).replace(/&amp;/g, "&"));
      return "";
    });
  return { text: htmlToText(html), mentions, hosted };
}

/* ── the names: a chat's or a channel's, asked once ────────────────────────────────── */

/** A `conversationMember` as Graph lists a chat's or a channel's. */
interface Listed {
  userId?: string;
  displayName?: string | null;
  email?: string | null;
  roles?: string[] | null;
}

interface ChatInfo {
  chatType?: string;
  topic?: string | null;
  members?: Listed[];
}

type Kind = "direct" | "group" | "channel";

/** A member of a place: the email the tenant lists for them, their display name, and
 *  whether they own it (Graph's `owner` role). */
export interface PlaceMember {
  id: string;
  email?: string;
  name?: string;
  owner?: true;
}

/** A place as the directory knows it. `name` is what a row shows: a channel's own, its
 *  team's in `community`; a chat also carries its `title`, the topic people gave it;
 *  chats and channels alike carry their `members`. */
export interface PlaceInfo {
  kind: Kind;
  name?: string;
  title?: string;
  community?: string;
  members?: PlaceMember[];
}

/** Graph's member listing, a chat's or a channel's, as the directory keeps it. */
function membersOf(list: Listed[] | undefined): PlaceMember[] {
  return (list ?? []).flatMap((m) =>
    m.userId
      ? [{
        id: m.userId,
        ...(m.email ? { email: m.email } : {}),
        ...(m.displayName ? { name: m.displayName } : {}),
        ...(m.roles?.includes("owner") ? { owner: true as const } : {}),
      }]
      : []
  );
}

/** What a group chat's or a channel's line says of it for the crowd rule
 *  (`connect/marks.ts`): how many members its roster lists, and whether the account
 *  (`oid`) is an owner among them. A oneOnOne chat, or a roster unread, carries neither. */
function roomFacts(
  info: PlaceInfo,
  oid: string | undefined,
): { members?: number; admin?: boolean } {
  if (info.kind === "direct" || !info.members?.length) return {};
  const own = oid ? info.members.find((m) => m.id === oid) : undefined;
  return { members: info.members.length, admin: own?.owner === true };
}

/** A line's sidecar for its place: the team a channel sits in (`community`). */
function communityOf(info: PlaceInfo): Record<string, string> {
  return info.community ? { community: info.community } : {};
}

/** What a place's kind is settled from: Teams' own word for the chat or the channel. */
export function kindOf(info: { chatType?: string; membershipType?: string }): Kind {
  if (info.chatType !== undefined) return info.chatType === "oneOnOne" ? "direct" : "group";
  return info.membershipType === "private" ? "group" : "channel";
}

export interface TeamsNames {
  of(graph: Graph, place: Place, self?: string): Promise<PlaceInfo>;
  /** A place renamed, or its members moved: the next `of` asks Graph again. */
  forget(place: Place): void;
  /** A team renamed: every channel of it is asked again, for the team's new name. */
  forgetTeam(team: string): void;
}

/** A place's kind and name (§3: the service's display facts), asked of Graph once per
 *  place per process and remembered. A oneOnOne chat is named for the other member, or the
 *  account itself where it is alone in it, a group chat by its topic or its members the same
 *  way, a channel by its own name, with its team's as its `community`. `stamp` is told the
 *  kind the first time a place resolves, for the rows the place already has. */
export function teamsNames(stamp?: (address: string, kind: Kind) => Promise<void>): TeamsNames {
  const cache = new Map<string, PlaceInfo>();
  return {
    async of(graph, place, self) {
      const key = addressOf(place);
      const hit = cache.get(key);
      if (hit) return hit;
      let found: PlaceInfo;
      if (place.kind === "chat") {
        const res = await graph(`${GRAPH}/chats/${enc(place.chat)}?$expand=members`);
        const info = res.ok ? await res.json() as ChatInfo : (await res.body?.cancel(), {});
        const named = (info.members ?? []).filter((m) => m.displayName);
        const others = named.filter((m) => m.userId !== self);
        const name = info.topic ||
          (others.length ? others : named).map((m) => m.displayName).join(", ");
        const members = membersOf(info.members);
        found = {
          kind: kindOf(info),
          ...(name ? { name } : {}),
          ...(info.topic ? { title: info.topic } : {}),
          ...(members.length ? { members } : {}),
        };
        if (!res.ok) return found; // unnamed for now; a later message asks again
      } else {
        const channelPath = `${GRAPH}/teams/${enc(place.team)}/channels/${enc(place.channel)}`;
        const [team, channel, people] = await Promise.all([
          graph(`${GRAPH}/teams/${enc(place.team)}?$select=displayName`),
          graph(channelPath),
          // who is in it, with the email each is known by — what a line's sender is told
          // apart by, as a chat's members are (ChannelMember.Read)
          graph(`${channelPath}/members`),
        ]);
        const t = team.ok ? await team.json() as { displayName?: string } : {};
        const c = channel.ok
          ? await channel.json() as { displayName?: string; membershipType?: string }
          : {};
        const listed = people.ok ? await people.json() as { value?: ChatInfo["members"] } : {};
        if (!team.ok) await team.body?.cancel();
        if (!channel.ok) await channel.body?.cancel();
        if (!people.ok) await people.body?.cancel();
        const members = membersOf(listed.value);
        found = {
          kind: kindOf(c),
          ...(c.displayName ? { name: c.displayName } : {}),
          ...(t.displayName ? { community: t.displayName } : {}),
          ...(members.length ? { members } : {}),
        };
        if (!team.ok || !channel.ok) return found;
      }
      cache.set(key, found);
      await stamp?.(key, found.kind);
      return found;
    },
    forget(place) {
      cache.delete(addressOf(place));
    },
    forgetTeam(team) {
      for (const key of cache.keys()) if (key.startsWith(`${team}/`)) cache.delete(key);
    },
  };
}

/* ── the webhook: the handshake, the notices, the read-back ────────────────────────── */

export interface TeamsWebhookDeps {
  /** → the EventLog (the connection's only write). */
  publish: Appender["publish"];
  /** The vault: the grants and their subscription records — what a notice is checked
   *  against, and whose token reads the message back. */
  creds: Pick<Credentials, "list" | "get" | "put">;
  broker: Pick<GrantBroker, "issue" | "accessTokenFor" | "refusal">;
  /** The memberships mirror (§4): a member whose subscription delivers a chat is in it —
   *  the kind stamp, for the rows a place already has, and the account rows and the roster
   *  the mind surfaces are recorded through. Absent ⇒ pure mapping. */
  store?: Pick<Connections, "upsertMemberships"> & Partial<SurfaceStore & Pick<Log, "stampKind">>;
  /** Where attachments and pasted images land. */
  save: SaveFile;
  fetchApi?: typeof fetch;
  /** The response's timing (Slack's shape): present, the 202 goes out first and the work
   *  is handed here; absent, the answer waits for the work. */
  track?: (work: Promise<void>) => void;
  now?: () => string;
  /** The name directory — shared with the catch-up, so a place is asked of Graph once. */
  names?: TeamsNames;
  /** The log, read: whether the account's view of a chat was last said hidden, which a
   *  chat notice's `viewpoint` is told against. Absent ⇒ a chat is shown until said. */
  read?: Reader["read"];
}

export type WebhookHandler = (req: Request) => Promise<Response>;

/** The directory as given, or one that stamps kinds through the store. */
function namesOf(deps: Pick<TeamsWebhookDeps, "store" | "names">): TeamsNames {
  if (deps.names) return deps.names;
  const stamp = deps.store?.stampKind?.bind(deps.store);
  return teamsNames(stamp ? (address, kind) => stamp(SERVICE, address, kind) : undefined);
}

/** Build the ingest handler. Pure over its deps — call once, serve anywhere. */
export function createTeamsWebhook(deps: TeamsWebhookDeps): WebhookHandler {
  const now = deps.now ?? (() => new Date().toISOString());
  const fetchApi = deps.fetchApi ?? fetch;
  const names = namesOf(deps);
  const mapMessage = teamsMapper({ names, save: deps.save, store: deps.store, now });

  return async (req) => {
    if (req.method !== "POST") return text(405, "method not allowed");
    // the handshake: Graph asks the endpoint to say the token back, plain, and creates
    // the subscription only on that answer
    const token = new URL(req.url).searchParams.get("validationToken");
    if (token !== null) return text(200, token);

    let notices: Notice[];
    try {
      notices = ((await req.json()) as { value?: Notice[] }).value ?? [];
    } catch {
      return text(400, "invalid json");
    }
    const grants = (await deps.creds.list(GRANT_PREFIX)).filter((r) =>
      !r.key.startsWith(APP_PREFIX)
    );
    const work = notices.map((n) => handle(n, grants));
    if (deps.track) {
      for (const w of work) {
        deps.track(w.catch((err) => {
          console.error("[ingest] teams notice failed:", err instanceof Error ? err.message : err);
        }));
      }
      return text(202, "accepted");
    }
    try {
      await Promise.all(work);
      return text(202, "accepted");
    } catch (err) {
      return text(500, err instanceof Error ? err.message : String(err));
    }
  };

  /** The grant holding a notice's subscription — its record must carry the secret the
   *  notice echoes, and its Teams must be read, or the notice is nobody's. */
  async function holderOf(
    n: Notice,
    grants: CredentialRow[],
  ): Promise<{ grant: CredentialRow; resource: string } | undefined> {
    for (const grant of grants) {
      for (const [resource, sub] of Object.entries(subsOf(grant))) {
        if (sub.id !== n.subscriptionId || sub.secret !== n.clientState) continue;
        return await readsTeams(grant, deps.store) ? { grant, resource } : undefined;
      }
    }
    return undefined;
  }

  async function handle(n: Notice, grants: CredentialRow[]): Promise<void> {
    const held = await holderOf(n, grants);
    if (!held) {
      console.error(`[ingest] teams notice for unknown subscription ${n.subscriptionId} dropped`);
      return;
    }
    const { grant, resource } = held;
    if (n.lifecycleEvent) {
      await lifecycle(n.lifecycleEvent, grant, resource);
      return;
    }
    if (!n.resource) return;
    if (resource === chatsResource(String(grant.extra?.oid))) {
      const chat = /chats\('([^']+)'\)/.exec(n.resource)?.[1];
      if (!chat) return;
      const token = await tokenOf(deps.broker, grant.key, grant.agentId);
      const rows = await chatLines(chat, grant, grants, graphFor(fetchApi, token), n.changeType);
      if (rows.length) await deps.publish(rows);
      return;
    }
    const at = parseResource(n.resource);
    if (!at) return;
    const token = await tokenOf(deps.broker, grant.key, grant.agentId);
    const graph = graphFor(fetchApi, token);
    const res = await graph(messagePath(at.place, at.id, at.root));
    if (res.status === 404) {
      await res.body?.cancel();
      return;
    }
    if (!res.ok) {
      throw new Error(`teams message ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    const msg = await res.json() as ChatMessage;
    const rows = await mapMessage(msg, at, grant, grants, graph, n.changeType);
    if (rows.length) await deps.publish(rows);
  }

  /** A notice on a chat itself, read back, as the chat's lines (§3). Made: its `created`
   *  line with everyone in it — Graph names no maker, so the line names no sender.
   *  Deleted: its `deleted` line. Updated: the member's own view of it as its `viewpoint`
   *  stands — read up to a time, keyed by that time, so the same read told by every later
   *  notice lands once; and hidden or shown when that differs from the view last said,
   *  keyed by the line it follows, so two notices racing on one change land once. A view
   *  line is the account's alone, and nobody among the room spoke it. */
  async function chatLines(
    chat: string,
    grant: CredentialRow,
    grants: CredentialRow[],
    graph: Graph,
    changeType: string | undefined,
  ): Promise<Draft<MessageEvent>[]> {
    const upn = upnOf(grant);
    const oid = grant.extra?.oid as string | undefined;
    const place: Place = { kind: "chat", chat };
    const line = (
      external_id: string,
      ts: string,
      data: RoomChange,
      info?: PlaceInfo,
    ): Draft<MessageEvent> => ({
      ts,
      type: "message",
      envelope: {
        service: SERVICE,
        connection_address: upn,
        conversation: {
          address: chat,
          ...(info?.kind ? { kind: info.kind } : {}),
          ...(info?.name ? { name: info.name } : {}),
          ...(info ? roomFacts(info, oid) : {}),
        },
        external_id,
      },
      parts: [roomPart(data)],
    });
    if (changeType === "deleted") {
      if (await unread(deps.store, grant, chat)) return [];
      return [line(`teams:${chat}:deleted`, now(), { state: "deleted" })];
    }
    const res = await graph(`${GRAPH}/chats/${enc(chat)}`);
    if (res.status === 404) {
      await res.body?.cancel();
      return [];
    }
    if (!res.ok) throw new Error(`teams chat ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const got = await res.json() as {
      createdDateTime?: string;
      viewpoint?: { isHidden?: boolean; lastMessageReadDateTime?: string | null } | null;
    };
    if (changeType === "created") {
      names.forget(place);
      const info = await names.of(graph, place, oid);
      const surfaces = surfaceStore(deps.store);
      if (surfaces) await chatSurfaces(surfaces, chat, info, undefined, grants);
      if (await unread(deps.store, grant, chat, info)) return [];
      const joined = (info.members ?? []).map((m) => ({
        address: m.id,
        ...(m.name ? { name: m.name } : {}),
      }));
      const ts = got.createdDateTime ?? now();
      return [line(`teams:${chat}:created`, ts, { state: "created", joined }, info)];
    }
    const view = got.viewpoint ?? {};
    const info = await names.of(graph, place, oid);
    if (await unread(deps.store, grant, chat, info)) return [];
    const rows: Draft<MessageEvent>[] = [];
    const read = view.lastMessageReadDateTime;
    if (read) {
      rows.push(
        line(`teams:${chat}:read:${Date.parse(read)}`, read, { view: { read: true } }, info),
      );
    }
    if (typeof view.isHidden === "boolean") {
      const [last] = await deps.read?.({
        service: SERVICE,
        connection: upn,
        conversation: chat,
        types: ["message"],
        limit: 1,
        filter: (e) => hiddenOf(e) !== undefined,
      }) ?? [];
      if (view.isHidden !== (last ? hiddenOf(last) : false)) {
        rows.push(
          line(`teams:${chat}:hidden:${last?.id ?? 0}`, now(), {
            view: { hidden: view.isHidden },
          }, info),
        );
      }
    }
    return rows;
  }

  /** A lifecycle notice: a reauthorization is a renewal, a removal drops the record so
   *  the sweep recreates, a miss can only be said. */
  async function lifecycle(event: string, grant: CredentialRow, resource: string): Promise<void> {
    const subs = subsOf(grant);
    const sub = subs[resource];
    if (event === "subscriptionRemoved") {
      delete subs[resource];
      await writeSubs(deps.creds, grant.key, subs);
      return;
    }
    if (event === "reauthorizationRequired" && sub) {
      const token = await tokenOf(deps.broker, grant.key, grant.agentId);
      const renewed = await renew(graphFor(fetchApi, token), sub, now);
      subs[resource] = renewed;
      await writeSubs(deps.creds, grant.key, subs);
      return;
    }
    if (event === "missed") {
      console.error(`[ingest] teams notices missed on ${grant.key} ${resource}`);
    }
  }
}

/** What the mapping reads beside the message: the directory, the shelf, the mirror. */
interface MapperDeps {
  names: TeamsNames;
  save: SaveFile;
  store?: Pick<Connections, "upsertMemberships"> & Partial<SurfaceStore>;
  now: () => string;
}

/** A message as rows: the words and files as one row, or the delete pair, or the edit
 *  event, or one `add` per reaction when the change was a reaction. `changeType` is the
 *  notice's word (`created` · `updated` · `deleted`); the catch-up says it from what the
 *  log holds. Shared by the webhook and the catch-up. */
export function teamsMapper(deps: MapperDeps): (
  msg: ChatMessage,
  at: { place: Place; id: string; root?: string },
  grant: CredentialRow,
  grants: CredentialRow[],
  graph: Graph,
  changeType: string | undefined,
) => Promise<Draft<MessageEvent>[]> {
  const { names, now } = deps;
  return async (msg, at, grant, grants, graph, changeType) => {
    if (!msg.id) return [];
    const type = msg.messageType ?? "message";
    if (type !== "message" && type !== "systemEventMessage") return [];
    const upn = upnOf(grant);
    const oid = grant.extra?.oid as string | undefined;
    const address = addressOf(at.place);
    const ref = teamsRef(address, msg.id);
    const envelope = (external_id: string, conversation: Omit<Conversation, "address"> = {}) => ({
      service: SERVICE,
      connection_address: upn,
      conversation: { address, ...conversation },
      external_id,
    });
    /** The place as a row names it: its kind, its name, and the room facts. */
    const placed = (info: PlaceInfo): Omit<Conversation, "address"> => ({
      kind: info.kind,
      ...(info.name ? { name: info.name } : {}),
      ...roomFacts(info, oid),
    });
    /** The line's sidecar: the place's community, and the email the place lists for `id`
     *  (§3 sender_email): a Teams address is a user id, and the email is the handle that
     *  names the person anywhere else. */
    const sidecar = (info: PlaceInfo, id?: string) => {
      const email = id ? info.members?.find((m) => m.id === id)?.email : undefined;
      const extra = { ...communityOf(info), ...(email ? { [SENDER_EMAIL]: email } : {}) };
      return Object.keys(extra).length ? { extra } : {};
    };
    const ts = now();

    // a delete marks, never removes: the delete EVENT and the stamp on the original
    if (changeType === "deleted" || msg.deletedDateTime) {
      const when = msg.deletedDateTime ?? ts;
      const info = await names.of(graph, at.place, oid);
      if (await unread(deps.store, grant, address, info)) return [];
      return [{
        ts,
        type: "message",
        payload: { action: "delete", ref_external_id: ref },
        envelope: envelope(`${ref}:del`, roomFacts(info, oid)),
        parts: [],
        ...sidecar(info),
      }, {
        ts,
        type: "message",
        envelope: envelope(ref),
        status: { state: "deleted", deleted_at: when },
      } as unknown as Draft<MessageEvent>];
    }

    const surfaces = surfaceStore(deps.store);

    // a room's change is the room's own line (§3): who made it, and what moved
    const change = roomChangeOf(msg, at.place);
    if (change) {
      names.forget(at.place); // its name or its members moved
      if (change.team?.name && at.place.kind === "channel") names.forgetTeam(at.place.team);
      const info = await names.of(graph, at.place, oid);
      const { by, ...moved } = change;
      const sender = by ?? change.joined?.[0] ?? change.left?.[0];
      const owner = sender ? await memberOf(sender.address, grants, info, deps.store) : undefined;
      if (surfaces && at.place.kind === "chat") {
        await chatSurfaces(surfaces, address, info, undefined, grants);
      }
      if (await unread(deps.store, grant, address, info)) return [];
      const id = msg.id;
      const line = (
        where: string,
        data: RoomChange,
        conversation: Omit<Conversation, "address"> = {},
      ) => ({
        ts: msg.createdDateTime ?? ts,
        type: "message" as const,
        ...(owner ? { agent: { id: owner } } : {}),
        envelope: {
          service: SERVICE,
          connection_address: upn,
          conversation: { address: where, ...conversation },
          external_id: teamsRef(where, id),
          ...(sender ? { sender } : {}),
        },
        parts: [roomPart(data)],
        ...sidecar(info),
      });
      // a channel deleted is said in the primary channel, and in the channel itself, both
      // of the one team
      const deleted = (moved.channels?.removed ?? []).filter((c) => c.address !== address);
      return [
        line(address, moved, placed(info)),
        ...deleted.map((c) => line(c.address, { state: "deleted" })),
      ];
    }

    const info = await names.of(graph, at.place, oid);
    const from = msg.from?.user ?? undefined;
    const who = from?.id ? await memberOf(from.id, grants, info, deps.store) : undefined;
    const sender = from?.id
      ? { address: from.id, ...(from.displayName ? { name: from.displayName } : {}) }
      : undefined;
    const stamp = who ? { agent: { id: who } } : {};
    const reacted = changeType === "updated" && !msg.lastEditedDateTime;
    // the mind surfaces this line meets, written down before it lands, so it is already
    // a line of the surface
    if (surfaces && at.place.kind === "chat" && !reacted) {
      await chatSurfaces(surfaces, address, info, from?.id, grants);
    }
    if (await unread(deps.store, grant, address, info)) return [];

    // an update that edited nothing is a reaction: one `add` per reaction, keyed by who
    // and what, so the same state told twice lands once
    if (reacted) {
      const rows: Draft<MessageEvent>[] = [];
      for (const r of msg.reactions ?? []) {
        const u = r.user?.user;
        if (!r.reactionType || !u?.id) continue;
        const reactor = await memberOf(u.id, grants, info, deps.store);
        const part: ReactionPart = {
          type: "data",
          kind: "reaction",
          data: { name: r.reactionType, unicode: r.reactionType },
        };
        rows.push({
          ts,
          type: "message",
          ...(reactor ? { agent: { id: reactor } } : {}),
          payload: { action: "add", ref_external_id: ref },
          envelope: {
            ...envelope(`${ref}:react:${u.id}:${r.reactionType}`, roomFacts(info, oid)),
            sender: { address: u.id, ...(u.displayName ? { name: u.displayName } : {}) },
          },
          parts: [part],
          ...sidecar(info, u.id),
        });
      }
      return rows;
    }

    const body = bodyOf(msg);
    const parts: Part[] = [];
    if (body.text) parts.push({ type: "text", kind: "text", text: body.text });
    for (const url of body.hosted) {
      const file = await fetchOnto(graph, url, undefined, deps.save);
      if (file) parts.push(file);
    }
    let reply: string | undefined = at.root ? teamsRef(address, at.root) : undefined;
    const links: string[] = [];
    for (const a of msg.attachments ?? []) {
      if (a.contentType === "messageReference" && a.content) {
        // a quoted reply in a chat names the message it answers
        try {
          const q = JSON.parse(a.content) as { messageId?: string };
          if (q.messageId) reply = teamsRef(address, q.messageId);
        } catch { /* a quote the wire could not spell is no reference */ }
        continue;
      }
      if (a.contentType !== "reference" || !a.contentUrl) continue;
      const file = await fetchOnto(
        graph,
        `${GRAPH}/shares/${shareId(a.contentUrl)}/driveItem/content`,
        a.name ?? undefined,
        deps.save,
      );
      if (file) parts.push(file);
      else links.push(a.name ? `[${a.name}](${a.contentUrl})` : a.contentUrl);
    }
    if (links.length) {
      const text = parts.find((p): p is Extract<Part, { type: "text" }> => p.type === "text");
      if (text) text.text = [text.text, ...links].join("\n");
      else parts.push({ type: "text", kind: "text", text: links.join("\n") });
    }
    if (parts.length === 0) return [];

    // the membership mirror (§4): the member whose subscription delivered a chat is in it
    if (deps.store && grant.agentId && at.place.kind === "chat") {
      await deps.store.upsertMemberships([
        { service: SERVICE, connection: upn, conversation: address, agentId: grant.agentId },
      ]);
    }

    const edit = changeType === "updated" && msg.lastEditedDateTime;
    const payload = {
      ...(edit
        ? { action: "edit" as const, ref_external_id: ref }
        : reply
        ? { action: "reply" as const, ref_external_id: reply }
        : {}),
      ...(body.mentions.length ? { mentions: body.mentions } : {}),
    };
    return [{
      ts: edit ? ts : msg.createdDateTime ?? ts,
      type: "message",
      ...stamp,
      ...(Object.keys(payload).length ? { payload } : {}),
      envelope: {
        ...envelope(
          edit ? `${ref}:edit:${Date.parse(msg.lastEditedDateTime!)}` : ref,
          placed(info),
        ),
        ...(sender ? { sender } : {}),
      },
      parts,
      ...sidecar(info, from?.id),
    }];
  };
}

const person = (u: TeamsUser | null | undefined): RoomMember[] =>
  u?.id ? [{ address: u.id, ...(u.displayName ? { name: u.displayName } : {}) }] : [];
const people = (us: (TeamsUser | null | undefined)[] | null | undefined): RoomMember[] =>
  (us ?? []).flatMap(person);
const actor = (i: Identity | null | undefined) => person(i?.user ?? i?.application)[0];

/** A channel the detail names, as a room address: a sibling of the channel the line
 *  stands in, under its team. */
function channelLink(d: EventDetail, place: Place): RoomLink[] {
  if (!d.channelId) return [];
  const address = place.kind === "channel"
    ? addressOf({ kind: "channel", team: place.team, channel: d.channelId })
    : d.channelId;
  return [{ address, ...(d.channelDisplayName ? { name: d.channelDisplayName } : {}) }];
}

/** Graph's `callEventType` as the room's call kind; a plain call may be audio or video,
 *  and Graph does not say which. */
const CALL_KINDS: Record<string, "meeting" | "screen"> = {
  meeting: "meeting",
  screenShare: "screen",
};

/** An ISO 8601 duration (`PT1H2M3.5S`) in whole seconds. */
export function durationSeconds(iso: string | null | undefined): number | undefined {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/.exec(iso ?? "");
  if (!m) return undefined;
  const [d, h, min, s] = m.slice(1).map((x) => Number(x ?? 0));
  return Math.round(d * 86400 + h * 3600 + min * 60 + s);
}

/** Every `eventMessageDetail` v1.0 defines, by its `@odata.type` less `#microsoft.graph.`
 *  and `EventMessageDetail`, as the `room` part says it (§3). `place` is where the line
 *  stands: the team-wide ones are posted in the team's primary channel. */
const DETAILS: Record<string, (d: EventDetail, place: Place) => RoomChange> = {
  membersAdded: (d) => ({ joined: people(d.members), reason: "added" }),
  membersJoined: (d) => ({ joined: people(d.members) }),
  membersDeleted: (d) => ({ left: people(d.members), reason: "removed" }),
  membersLeft: (d) => ({ left: people(d.members) }),
  chatRenamed: (d) => ({ name: d.chatDisplayName ?? undefined }),
  channelRenamed: (d) => ({ name: d.channelDisplayName ?? undefined }),
  channelAdded: (d, place) => ({ channels: { added: channelLink(d, place) } }),
  channelDeleted: (d, place) => ({ channels: { removed: channelLink(d, place) } }),
  channelDescriptionUpdated: (d) => ({ description: d.channelDescription ?? "" }),
  channelSetAsFavoriteByDefault: () => ({ settings: { favorite: true } }),
  channelUnsetAsFavoriteByDefault: () => ({ settings: { favorite: false } }),
  // the roles the member holds now: an owner among them is made one, none is one no more
  conversationMemberRoleUpdated: (d) =>
    d.conversationMemberRoles?.includes("owner")
      ? { promoted: person(d.conversationMemberUser) }
      : { demoted: person(d.conversationMemberUser) },
  // the detail names no message, so the line points at none
  messagePinned: () => ({ pinned: true }),
  messageUnpinned: () => ({ pinned: false }),
  meetingPolicyUpdated: (d) =>
    typeof d.meetingChatEnabled === "boolean"
      ? { settings: { meeting_chat: d.meetingChatEnabled } }
      : {},
  callStarted: (d) => ({
    call: { state: "started", kind: CALL_KINDS[d.callEventType ?? ""] },
  }),
  callEnded: (d) => ({
    call: {
      state: "ended",
      kind: CALL_KINDS[d.callEventType ?? ""],
      seconds: durationSeconds(d.callDuration),
      with: (d.callParticipants ?? []).flatMap((p) => person(p.participant?.user)),
    },
  }),
  // the link once the recording is ready; until then Graph's word for where it stands
  callRecording: (d) => ({
    call: { recording: d.callRecordingUrl ?? d.callRecordingStatus ?? undefined },
  }),
  callTranscript: () => ({ call: { transcript: true } }),
  tabUpdated: () => ({ tab: "updated" }),
  teamsAppInstalled: (d) => ({ app: { added: d.teamsAppDisplayName ?? undefined } }),
  teamsAppRemoved: (d) => ({ app: { removed: d.teamsAppDisplayName ?? undefined } }),
  teamsAppUpgraded: (d) => ({ app: { upgraded: d.teamsAppDisplayName ?? undefined } }),
  teamCreated: (d) => ({
    team: {
      state: "created",
      name: d.teamDisplayName ?? undefined,
      description: d.teamDescription ?? undefined,
    },
  }),
  teamRenamed: (d) => ({ team: { name: d.teamDisplayName ?? undefined } }),
  teamDescriptionUpdated: (d) => ({ team: { description: d.teamDescription ?? "" } }),
  teamArchived: () => ({ team: { state: "archived" } }),
  teamUnarchived: () => ({ team: { state: "unarchived" } }),
  teamJoiningEnabled: () => ({ team: { joining: true } }),
  teamJoiningDisabled: () => ({ team: { joining: false } }),
};

/** A `systemEventMessage` as the room's own line, with who made it (Graph's `initiator`,
 *  `by`). Every system event is one: a type the table has no word for — or one whose
 *  fields came empty — says its own name in `changed`, so no change of the room passes
 *  unsaid. Someone added or taken out by themselves moved on their own, and the line
 *  carries no `reason`. */
function roomChangeOf(
  msg: ChatMessage,
  place: Place,
): (RoomChange & { by?: RoomMember }) | null {
  if (msg.messageType !== "systemEventMessage") return null;
  const d = msg.eventDetail ?? {};
  const type = (d["@odata.type"] ?? "").replace(/^#microsoft\.graph\./, "")
    .replace(/EventMessageDetail$/, "") || "systemEventMessage";
  const by = actor(d.initiator);
  const said = DETAILS[type]?.(d, place);
  const change: RoomChange = said && Object.keys(roomPart(said).data).length
    ? said
    : { changed: [type] };
  const moved = [...change.joined ?? [], ...change.left ?? []];
  if (!by || moved.some((m) => m.address === by.address)) delete change.reason;
  return { ...change, ...(by ? { by } : {}) };
}

/** Whether a line says the account's view of its room hidden, or shown; none, undefined. */
function hiddenOf(e: Event): boolean | undefined {
  if (e.type !== "message") return undefined;
  const room = e.parts.find((p) => p.type === "data" && p.kind === "room") as
    | RoomPart
    | undefined;
  return room?.data.view?.hidden;
}

/** The grant whose account (`extra.oid`) a Teams user id is. */
function grantOf(userId: string, grants: CredentialRow[]): CredentialRow | undefined {
  return grants.find((g) => g.extra?.oid === userId);
}

/** The member a Teams user is (§3): the owner of the grant whose account it is, else the
 *  roster member who declares the email the chat lists for them. A connected account is
 *  only ever its grant's, so a shared account names nobody. */
async function memberOf(
  userId: string,
  grants: CredentialRow[],
  info: PlaceInfo,
  store: Partial<Pick<Registry, "agents">> | undefined,
): Promise<string | undefined> {
  const grant = grantOf(userId, grants);
  if (grant || !store?.agents) return grant?.agentId;
  const email = info.members?.find((m) => m.id === userId)?.email;
  if (!email) return undefined;
  return (await store.agents()).find((a) => sameHandle(a.email, email))?.agentId;
}

/** What the mind surfaces are written through (§4): the account rows, and the roster
 *  that says who a member is. */
type SurfaceStore =
  & Pick<Connections, "connection" | "connections" | "upsertConnections">
  & Pick<Registry, "agents">;

function surfaceStore(store: Partial<SurfaceStore> | undefined): SurfaceStore | undefined {
  return store?.connection && store.connections && store.upsertConnections && store.agents
    ? store as SurfaceStore
    : undefined;
}

/** The connected accounts among a chat's members, each with its row. */
async function accountsIn(
  s: SurfaceStore,
  info: PlaceInfo,
  grants: CredentialRow[],
): Promise<{ id: string; row: ConnectionRow }[]> {
  const out: { id: string; row: ConnectionRow }[] = [];
  for (const m of info.members ?? []) {
    const grant = grantOf(m.id, grants);
    const row = grant && await s.connection(SERVICE, upnOf(grant));
    if (row) out.push({ id: m.id, row });
  }
  return out;
}

/** The mind surfaces a chat line meets (§4), written on the rows of the connected accounts
 *  in the chat (`extra.mirrors`) by the address the notices carry, so a send there and its
 *  echo are one row. They are read off the chat's members, not off the grant whose notice
 *  this is: a chat two connected accounts share is delivered to each, and either delivery
 *  writes the same. Each is written the first time it is met.
 *    self   on an owned account, the chat whose only member is the account
 *    dms    a oneOnOne chat in which the other member writes, keyed by who that member is.
 *           On an owned account every member is written, and the derivation keeps the
 *           principal among them; on a shared one, the member whose own agent it opens the
 *           mirror of (`opensMirror`)
 *  `from` is the line's sender; a room's own line has none. */
async function chatSurfaces(
  s: SurfaceStore,
  address: string,
  info: PlaceInfo,
  from: string | undefined,
  grants: CredentialRow[],
): Promise<void> {
  const members = info.members ?? [];
  for (const { id, row } of await accountsIn(s, info, grants)) {
    const mirrors = mirrorsOf(row);
    const write = (patch: Record<string, unknown>) =>
      s.upsertConnections([{ service: SERVICE, address: row.address, extra: { mirrors: patch } }]);
    if (members.every((m) => m.id === id)) {
      if (row.agentId && mirrors.self === undefined) await write({ self: address });
      continue;
    }
    if (info.kind !== "direct" || from === undefined || from === id) continue;
    const member = await memberOf(from, grants, info, s);
    // the account's own agent is no principal of its own DMs
    if (!member || member === row.agentId || mirrors.dms?.[member] === address) continue;
    if (!row.agentId && !opensMirror(row, (await s.agents()).find((a) => a.agentId === member))) {
      continue;
    }
    await write({ dms: { [member]: address } });
  }
}

/** A oneOnOne chat's id says it is one: `19:<user>_<user>@unq.gbl.spaces`. */
const ONE_ON_ONE = /@unq\.gbl\.spaces$/i;

/** Whether a chat on a shared account is read by nobody (§4): a oneOnOne with it that is no
 *  member's mirror, since what somebody writes the account alone is not the org's to read.
 *  Nothing of it lands through that account's grant. */
async function unread(
  store: Partial<Pick<Connections, "connection">> | undefined,
  grant: CredentialRow,
  address: string,
  info?: PlaceInfo,
): Promise<boolean> {
  if (grant.agentId !== undefined) return false;
  if (info?.kind !== "direct" && !ONE_ON_ONE.test(address)) return false;
  const row = await store?.connection?.(SERVICE, upnOf(grant));
  return !row || !Object.values(mirrorsOf(row).dms ?? {}).includes(address);
}

/** Drop a shared account's steering rooms that `gone` says it is out of. */
async function letGo(
  s: Pick<Connections, "upsertConnections">,
  row: ConnectionRow,
  gone: (conversation: string) => boolean,
): Promise<void> {
  const held = Object.entries(mirrorsOf(row).rooms ?? {}).filter(([, c]) => gone(c));
  if (held.length === 0) return;
  await s.upsertConnections([{
    service: SERVICE,
    address: row.address,
    extra: { mirrors: { rooms: Object.fromEntries(held.map(([agent]) => [agent, null])) } },
  }]);
}

/** Read bytes at `url` with the grant's token into the store; null when the wire refuses. */
async function fetchOnto(
  graph: Graph,
  url: string,
  name: string | undefined,
  save: SaveFile,
): Promise<FilePart | null> {
  const res = await graph(url);
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const mime = res.headers.get("content-type")?.split(";")[0].trim() || undefined;
  return await save(bytes, { ...(mime ? { mime_type: mime } : {}), name });
}

/** A sharing URL as the `/shares` API takes it: `u!` + unpadded base64url of the URL. */
export function shareId(url: string): string {
  return `u!${encodeBase64Url(new TextEncoder().encode(url))}`;
}

function text(status: number, message: string): Response {
  return new Response(message, { status, headers: { "content-type": "text/plain" } });
}

/* ── the catch-up: the gap since the log's newest row, read back at boot ───────────── */

export interface TeamsCatchUpDeps {
  publish: Appender["publish"];
  /** The log, read: where the listening stopped, and what a message already is there. */
  read: Reader["read"];
  creds: Pick<Credentials, "list">;
  broker: Pick<GrantBroker, "issue" | "accessTokenFor" | "refusal">;
  store?: TeamsWebhookDeps["store"];
  save: SaveFile;
  fetchApi?: typeof fetch;
  now?: () => string;
  names?: TeamsNames;
  onCaughtUp?: (key: string, published: number) => void;
  onError?: (key: string, err: unknown) => void;
}

/** A chat as `/me/chats` lists it with its last message's time. */
interface ChatListed {
  id?: string;
  lastMessagePreview?: { createdDateTime?: string } | null;
}

/** How many pages of one place are walked back at most. */
const PAGES_CAP = 40;
/** One wait on a 429, as Graph asks; a second refusal is the grant's failure. */
const RETRY_AFTER_CAP_MS = 60_000;

/** The catch-up over every grant. `run()` does one sweep (a run that lands while one is
 *  going joins it); `settle()` waits for the one in flight, if any. */
export function createTeamsCatchUp(
  deps: TeamsCatchUpDeps,
): { run(): Promise<void>; settle(): Promise<void> } {
  const now = deps.now ?? (() => new Date().toISOString());
  const fetchApi = deps.fetchApi ?? fetch;
  const mapMessage = teamsMapper({ names: namesOf(deps), save: deps.save, store: deps.store, now });
  const at = (iso: string | null | undefined) => (iso ? Date.parse(iso) : 0);

  /** One read, a 429 waited out once; any other refusal is thrown with its status. */
  const get = async <T>(graph: Graph, url: string): Promise<T> => {
    for (let attempt = 0;; attempt++) {
      const res = await graph(url);
      if (res.status === 429 && attempt === 0) {
        await res.body?.cancel();
        const wait = Math.min(
          Number(res.headers.get("retry-after") ?? 1) * 1000,
          RETRY_AFTER_CAP_MS,
        );
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      if (!res.ok) throw new Error(`teams read ${res.status}: ${(await res.text()).slice(0, 300)}`);
      return await res.json() as T;
    }
  };

  /** The items of a paged listing, page by page, so a walk can stop early. */
  async function* paged<T>(graph: Graph, url: string): AsyncGenerator<T> {
    let next: string | undefined = url;
    for (let i = 0; i < PAGES_CAP && next; i++) {
      const body: { value?: T[]; "@odata.nextLink"?: string } = await get(graph, next);
      for (const item of body.value ?? []) yield item;
      next = body["@odata.nextLink"];
    }
  }

  const sweepGrant = async (grant: CredentialRow, grants: CredentialRow[]): Promise<number> => {
    const upn = upnOf(grant);
    // the grant's Teams rows: its mail is under the same address
    const rows: ReadQuery = {
      service: SERVICE,
      connection: upn,
      filter: (e) => isTeamsAddress(e.envelope.conversation.address),
    };
    const since = await gapStart(deps.read, [rows]);
    if (since === undefined) return 0; // nothing was ever heard on this grant: no gap
    const token = await tokenOf(deps.broker, grant.key, grant.agentId);
    const graph = graphFor(fetchApi, token);
    const drafts = new Map<string, Draft<MessageEvent>>();
    const keep = (rows: Draft<MessageEvent>[]) => {
      for (const d of rows) drafts.set(d.envelope.external_id ?? crypto.randomUUID(), d);
    };
    /** A message as the log should now hear it: new, or what changed on it since `from`
     *  — its edit, else its reactions, else its deletion; a deletion of a message never
     *  heard is nothing. */
    const told = async (
      msg: ChatMessage,
      place: Place,
      from: string,
      root?: string,
    ): Promise<Draft<MessageEvent>[]> => {
      if (!msg.id) return [];
      const ref = teamsRef(addressOf(place), msg.id);
      const held = (await deps.read({ externalId: ref, types: ["message"] })).length > 0;
      const where = { place, id: msg.id, root };
      if (msg.deletedDateTime) {
        return held ? mapMessage(msg, where, grant, grants, graph, "deleted") : [];
      }
      if (!held) return mapMessage(msg, where, grant, grants, graph, "created");
      const edited = at(msg.lastEditedDateTime) > at(from);
      return mapMessage(
        edited ? msg : { ...msg, lastEditedDateTime: null },
        where,
        grant,
        grants,
        graph,
        "updated",
      );
    };

    if (granted(grant, CHAT_SCOPES)) {
      // chats newest first, until one last spoke before the gap
      const listing = `${GRAPH}/me/chats?$expand=lastMessagePreview&$orderby=${
        enc("lastMessagePreview/createdDateTime desc")
      }&$top=50`;
      for await (const chat of paged<ChatListed>(graph, listing)) {
        const last = chat.lastMessagePreview?.createdDateTime;
        if (!chat.id || !last) continue;
        if (at(last) <= at(since)) break;
        const from = await lastBrought(deps.read, { ...rows, conversation: chat.id }) ?? since;
        if (at(last) <= at(from)) continue;
        const place: Place = { kind: "chat", chat: chat.id };
        const messages = `${GRAPH}/chats/${enc(chat.id)}/messages?$top=50&$orderby=${
          enc("lastModifiedDateTime desc")
        }&$filter=${enc(`lastModifiedDateTime gt ${from}`)}`;
        for await (const m of paged<ChatMessage>(graph, messages)) keep(await told(m, place, from));
      }
    }
    if (granted(grant, CHANNEL_SCOPES)) {
      // every channel of every team, its roots newest chain first (the listing's order),
      // until a chain that last moved before the gap
      const teams = await collect(
        paged<{ id?: string }>(graph, `${GRAPH}/me/joinedTeams?$select=id`),
      );
      for (const team of teams) {
        if (!team.id) continue;
        const channels = await collect(
          paged<{ id?: string }>(graph, `${GRAPH}/teams/${enc(team.id)}/channels?$select=id`),
        );
        for (const c of channels) {
          if (!c.id) continue;
          const place: Place = { kind: "channel", team: team.id, channel: c.id };
          const from = await lastBrought(deps.read, { ...rows, conversation: addressOf(place) }) ??
            since;
          const roots = `${GRAPH}/teams/${enc(team.id)}/channels/${
            enc(c.id)
          }/messages?$top=50&$expand=replies`;
          for await (const root of paged<ChatMessage & { replies?: ChatMessage[] }>(graph, roots)) {
            const replies = root.replies ?? [];
            const chain = Math.max(
              at(root.lastModifiedDateTime),
              ...replies.map((r) => at(r.lastModifiedDateTime)),
            );
            if (chain <= at(from)) break;
            if (at(root.lastModifiedDateTime) > at(from)) keep(await told(root, place, from));
            for (const r of replies) {
              if (at(r.lastModifiedDateTime) > at(from)) keep(await told(r, place, from, root.id));
            }
          }
        }
      }
    }
    if (drafts.size === 0) return 0;
    return (await deps.publish([...drafts.values()])).length;
  };

  let inflight: Promise<void> | null = null;
  const sweep = async () => {
    const grants = (await deps.creds.list(GRANT_PREFIX)).filter((r) =>
      !r.key.startsWith(APP_PREFIX)
    );
    for (const grant of grants) {
      if (typeof grant.extra?.oid !== "string" || !grant.extra.oid) continue;
      if (!(await readsTeams(grant, deps.store))) continue;
      try {
        const published = await sweepGrant(grant, grants);
        deps.onCaughtUp?.(grant.key, published);
      } catch (err) {
        deps.onError?.(grant.key, err);
      }
    }
  };
  return {
    run(): Promise<void> {
      inflight ??= sweep().finally(() => (inflight = null));
      return inflight;
    },
    settle: () => inflight ?? Promise.resolve(),
  };
}

async function collect<T>(items: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

/* ── the keeper: subscriptions alive on every grant Teams is read on, over the sweep ── */

export interface TeamsKeeperDeps {
  creds: Pick<Credentials, "list" | "get" | "put">;
  broker: Pick<GrantBroker, "issue" | "accessTokenFor" | "refusal">;
  /** The account rows the sweep marks, and the log a sign-out is told on; with the roster,
   *  where a shared account's steering rooms are recorded. */
  store?: StateStore & Partial<SurfaceStore>;
  /** Where Graph dials the ingest — `<edge.publicUrl>/microsoft/ingest`, sent as the
   *  `notificationUrl` and `lifecycleNotificationUrl` of every subscription made. */
  notificationUrl: string;
  fetchApi?: typeof fetch;
  now?: () => string;
  onError?: (key: string, err: unknown) => void;
  onPolled?: (key: string, resource: string, published: number) => void;
}

/** A channel as a grant's listing shows it. */
interface Channel {
  address: string;
  name?: string;
}

/** The sweep over `microsoft:` grants: `chats` keeps the subscription over the messages of
 *  the member's chats and the one over the chats themselves, `channels` one per channel of
 *  every team they are in. Returns how many subscriptions it created or renewed. */
export function createTeamsKeeper(deps: TeamsKeeperDeps): { tick(): Promise<void> } {
  const now = deps.now ?? (() => new Date().toISOString());
  const fetchApi = deps.fetchApi ?? fetch;
  // when each grant's teams and channels were last listed, and which of them another
  // grant holds (a 409 on create) — asked again only with the next listing
  const listed = new Map<string, { at: number; paths: string[]; foreign: Set<string> }>();

  const keep = async (grant: CredentialRow, resource: string): Promise<number> => {
    const oid = grant.extra?.oid;
    if (typeof oid !== "string" || !oid) return 0;
    if (resource === "chats" && !granted(grant, CHAT_SCOPES)) return 0;
    if (resource === "channels" && !granted(grant, CHANNEL_SCOPES)) return 0;
    const token = await tokenOf(deps.broker, grant.key, grant.agentId);
    const graph = graphFor(fetchApi, token);
    const all = resource === "chats"
      ? [`/users/${oid}/chats/getAllMessages`, chatsResource(oid)]
      : await channelPaths(graph, grant);
    const foreign = listed.get(grant.key)?.foreign ?? new Set<string>();
    const paths = all.filter((p) => !foreign.has(p));
    // the record as it stands now: another process (the webhook) writes it too
    const subs = subsOf(await deps.creds.get(grant.key));
    let touched = 0;
    let changed = false;
    // a path Graph refuses does not cost the others: each is tried, what was made is
    // recorded, and the first refusal is said after. Unrecorded, a subscription made
    // before the refusal would be asked again, answered "exists" and never renewed
    let refused: unknown;
    for (const path of paths) {
      try {
        let sub: SubRecord | undefined = subs[path];
        const t = Date.parse(now());
        // made for another address: Graph would keep delivering there, so it goes, and the
        // path is one with no subscription from here on
        if (sub && sub.url !== deps.notificationUrl) {
          await remove(graph, sub);
          delete subs[path];
          sub = undefined;
          changed = true;
        }
        if (sub && Date.parse(sub.expires) - t > RENEW_AHEAD_MS) continue;
        if (sub && Date.parse(sub.expires) > t) {
          subs[path] = await renew(graph, sub, now);
          touched++;
          changed = true;
          continue;
        }
        const made = await create(graph, path, deps.notificationUrl, now);
        if (made) {
          subs[path] = made;
          touched++;
          changed = true;
        } else {
          // held by another grant: nothing of ours to record, and not asked again this hour
          foreign.add(path);
          if (sub) {
            delete subs[path];
            changed = true;
          }
        }
      } catch (err) {
        refused ??= err;
      }
    }
    if (changed) await writeSubs(deps.creds, grant.key, subs);
    if (refused !== undefined) throw refused;
    return touched;
  };

  /** The channels' resource paths for a grant — listed once an hour. */
  const channelPaths = async (graph: Graph, grant: CredentialRow): Promise<string[]> => {
    const hit = listed.get(grant.key);
    const t = Date.parse(now());
    if (hit && t - hit.at < CHANNELS_EVERY_MS) return hit.paths;
    type Named = { id?: string; displayName?: string };
    const teams = await page<Named>(graph, `${GRAPH}/me/joinedTeams?$select=id,displayName`);
    const paths: string[] = [];
    const channels: Channel[] = [];
    for (const team of teams) {
      if (!team.id) continue;
      const listing = await page<Named>(
        graph,
        `${GRAPH}/teams/${enc(team.id)}/channels?$select=id,displayName`,
      );
      for (const c of listing) {
        if (!c.id) continue;
        paths.push(`/teams/${team.id}/channels/${c.id}/messages`);
        const address = addressOf({ kind: "channel", team: team.id, channel: c.id });
        channels.push({ address, name: c.displayName });
      }
    }
    await steer(grant, channels);
    listed.set(grant.key, { at: t, paths, foreign: new Set() });
    return paths;
  };

  /** A shared account's steering rooms (§4), from its own listing: a channel named exactly
   *  as an agent that runs is that agent's, once and by id, and a held one the listing no
   *  longer shows (the channel gone, or the account out of its team) is let go. A channel's
   *  notices reach whichever grant holds its one subscription, so the account's own view of
   *  its channels decides, at the hour the listing is asked. */
  const steer = async (grant: CredentialRow, channels: Channel[]): Promise<void> => {
    const s = surfaceStore(deps.store);
    if (!s || grant.agentId) return;
    const row = await s.connection(SERVICE, upnOf(grant));
    if (!row) return;
    const shown = new Set(channels.map((c) => c.address));
    await letGo(s, row, (c) => !shown.has(c));
    const held = new Set(
      Object.entries(mirrorsOf(row).rooms ?? {}).filter(([, c]) => shown.has(c)).map(([a]) => a),
    );
    const agents = await s.agents();
    for (const c of channels) {
      const agent = agents.find((a) => a.agentId === c.name && a.runs !== false)?.agentId;
      if (!agent || held.has(agent)) continue;
      held.add(agent);
      await s.upsertConnections([{
        service: SERVICE,
        address: row.address,
        extra: { mirrors: { rooms: { [agent]: c.address } } },
      }]);
    }
  };

  return createPoller({
    service: SERVICE,
    name: "teams",
    grantPrefix: GRANT_PREFIX,
    appPrefix: APP_PREFIX,
    creds: deps.creds,
    store: deps.store,
    resources: RESOURCES,
    watches: (grant) => readsTeams(grant, deps.store),
    poll: keep,
    now,
    onError: deps.onError,
    onPolled: deps.onPolled,
  });
}

/** Every item of a paged listing. */
async function page<T>(graph: Graph, url: string): Promise<T[]> {
  const out: T[] = [];
  let next: string | undefined = url;
  for (let i = 0; i < 50 && next; i++) {
    const res = await graph(next);
    if (!res.ok) throw new Error(`teams list ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const body = await res.json() as { value?: T[]; "@odata.nextLink"?: string };
    out.push(...(body.value ?? []));
    next = body["@odata.nextLink"];
  }
  return out;
}

/** Create a subscription on `resource`; null when another grant already holds one for it
 *  (a 409 — one per channel for the whole app). */
async function create(
  graph: Graph,
  resource: string,
  notificationUrl: string,
  now: () => string,
): Promise<SubRecord | null> {
  const secret = crypto.randomUUID();
  const expires = new Date(Date.parse(now()) + LIFETIME_MS).toISOString();
  const res = await graph(`${GRAPH}/subscriptions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      changeType: "created,updated,deleted",
      notificationUrl,
      lifecycleNotificationUrl: notificationUrl,
      resource,
      expirationDateTime: expires,
      clientState: secret,
    }),
  });
  if (res.status === 409) {
    await res.body?.cancel();
    return null;
  }
  if (!res.ok) {
    throw new Error(
      `teams subscribe ${resource}: ${res.status} ${(await res.text()).slice(0, 300)}`,
    );
  }
  const made = await res.json() as { id?: string; expirationDateTime?: string };
  if (!made.id) throw new Error(`teams subscribe ${resource}: no id in the answer`);
  return { id: made.id, expires: made.expirationDateTime ?? expires, secret, url: notificationUrl };
}

/** Delete a subscription; one Graph no longer has is as gone as asked. */
async function remove(graph: Graph, sub: SubRecord): Promise<void> {
  const res = await graph(`${GRAPH}/subscriptions/${enc(sub.id)}`, { method: "DELETE" });
  if (!res.ok && res.status !== 404) {
    throw new Error(
      `teams unsubscribe ${sub.id}: ${res.status} ${(await res.text()).slice(0, 300)}`,
    );
  }
  await res.body?.cancel();
}

/** Renew a subscription for another lifetime — which also reauthorizes it. */
async function renew(graph: Graph, sub: SubRecord, now: () => string): Promise<SubRecord> {
  const expires = new Date(Date.parse(now()) + LIFETIME_MS).toISOString();
  const res = await graph(`${GRAPH}/subscriptions/${enc(sub.id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expirationDateTime: expires }),
  });
  if (!res.ok) {
    throw new Error(`teams renew ${sub.id}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  }
  const got = await res.json() as { expirationDateTime?: string };
  return { ...sub, expires: got.expirationDateTime ?? expires };
}

/* ── the dispatch: the member's sends, edits, deletes and reactions ────────────────── */

/** The wire's legs for a grant (`connection` = the account's UPN, `agentId` whose hand). */
export interface TeamsWire {
  post(
    grant: { connection: string; agentId?: string },
    place: Place,
    message: { html: string; mentions: Mention[]; files: FilePart[] },
    root?: string,
  ): Promise<{ id?: string; user?: string }>;
  amend(
    grant: { connection: string; agentId?: string },
    place: Place,
    amend: { id: string; root?: string; action: "edit" | "delete"; html: string },
  ): Promise<void>;
  react(
    grant: { connection: string; agentId?: string },
    place: Place,
    react: { id: string; root?: string; glyph: string; remove: boolean },
  ): Promise<void>;
}

/** A mention as Graph takes it beside the `<at id>` tag in the body. */
export interface Mention {
  id: number;
  mentionText: string;
  mentioned: { user: { id: string; displayName: string; userIdentityType: "aadUser" } };
}

export interface TeamsDispatchDeps {
  subscribe: Subscriber["subscribe"];
  read: Reader["read"];
  wire: TeamsWire;
  /** The name a place's members know a person by, by their email: a principal's line
   *  crossing from another surface wears it in its tag. Absent, or nobody there by that
   *  email ⇒ the tag the mirror wrote. */
  nameByEmail?: (
    grant: { connection: string; agentId?: string },
    address: string,
    email: string,
  ) => Promise<string | undefined>;
  setDelivery?: (id: EventId, patch: DeliveryPatch) => Promise<void>;
  store?: DispatcherDeps<unknown>["store"];
  onError?: (event: MessageEvent, err: unknown) => void;
  onSent?: (event: MessageEvent, id: string | undefined) => void;
}

interface Work {
  connection: string;
  address: string;
  text: string;
  files: FilePart[];
  /** The referent's id and address, when the row names one. */
  re?: { address: string; id: string };
  glyph?: string;
}

/** Wire dispatch to the log — the shared loop over Teams' legs. A channel reply lands
 *  under the referent's ROOT (a reply to a reply is in the same thread); a chat has no
 *  threads, so a reply there is a plain message. Returns stop. */
export function createTeamsDispatch(deps: TeamsDispatchDeps): () => Promise<void> {
  return createDispatcher<Work>({
    subscribe: deps.subscribe,
    read: deps.read,
    service: SERVICE,
    setDelivery: deps.setDelivery,
    store: deps.store,
    onError: deps.onError,
    onSent: deps.onSent,
    select: (event) => {
      const connection = event.envelope.connection_address;
      const address = event.envelope.conversation.address;
      if (!connection || !address || !isTeamsAddress(address)) return null;
      const parts = event.parts ?? [];
      const text = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");
      const files = parts.filter((p): p is FilePart => p.type === "file");
      const re = idOf(event.payload?.ref_external_id);
      const reaction = parts.find((p) => p.type === "data" && p.kind === "reaction") as
        | ReactionPart
        | undefined;
      if (reaction) {
        const glyph = reaction.data.unicode ?? reaction.data.name;
        return { connection, address, text: "", files: [], re, glyph };
      }
      if (event.payload?.action === "delete") {
        return { connection, address, text: "", files: [], re };
      }
      if (!text && files.length === 0) return null;
      return { connection, address, text, files, re };
    },
    post: async (work, event) => {
      const grant = { connection: work.connection, agentId: event.agent?.id };
      const place = placeOf(work.address);
      const action = event.payload?.action;
      // where the referent sits: a channel reply is addressed under its root
      const root = work.re && place.kind === "channel"
        ? await rootOf(deps.read, work.re)
        : undefined;
      if (action === "edit" || action === "delete") {
        if (!work.re) throw new DispatchError(`a ${action} needs the message it acts on`, 400);
        const { html } = toTeamsHtml(work.text, []);
        await deps.wire.amend(grant, place, { id: work.re.id, root, action, html });
        return {};
      }
      if (work.glyph !== undefined) {
        if (!work.re) throw new DispatchError("a reaction needs the message it lands on", 400);
        await deps.wire.react(grant, place, {
          id: work.re.id,
          root,
          glyph: work.glyph,
          remove: action === "remove",
        });
        return {};
      }
      // a principal's line from another surface, said by the name the room knows them by
      // when it knows their email (`sender.ts`)
      const who = taggedOf(event);
      const name = who && deps.nameByEmail
        ? await deps.nameByEmail(grant, work.address, who.email)
        : undefined;
      const text = who && name && name !== who.tagged
        ? retag(work.text, who.tagged, name)
        : work.text;
      const message = { ...toTeamsHtml(text, event.payload?.mentions ?? []), files: work.files };
      // a channel reply threads under the referent's root — its own id when it is one
      const thread = place.kind === "channel" && work.re ? root ?? work.re.id : undefined;
      const { id, user } = await deps.wire.post(grant, place, message, thread);
      return {
        id,
        ...(id !== undefined ? { external_id: teamsRef(work.address, id) } : {}),
        ...(user ? { sender: { address: user } } : {}),
      };
    },
  });
}

/** A place's name for a person, by email, off its members as the directory keeps them. A
 *  miss asks Graph again once: the person may have joined since the place was first met. */
export function placeNameByEmail(
  names: TeamsNames,
  graphOf: (grant: { connection: string; agentId?: string }) => Promise<Graph>,
): NonNullable<TeamsDispatchDeps["nameByEmail"]> {
  return async (grant, address, email) => {
    const place = placeOf(address);
    const find = (info: PlaceInfo) =>
      info.members?.find((m) => m.email?.toLowerCase() === email.toLowerCase())?.name;
    try {
      const graph = await graphOf(grant);
      const known = find(await names.of(graph, place));
      if (known) return known;
      names.forget(place);
      return find(await names.of(graph, place));
    } catch {
      return undefined; // the mirror's tag stands
    }
  };
}

/** Whether an address names a Teams place: a chat id (`19:…@thread.v2`,
 *  `19:…@unq.gbl.spaces`) or `<team guid>/<channel id>`. Mail and calendar rows ride the
 *  same service, so the dispatch takes only what is Teams'. */
const THREAD_ID = /^19:[^\s/]+@[a-z0-9.]+$/i;
export function isTeamsAddress(address: string): boolean {
  const p = placeOf(address);
  return THREAD_ID.test(p.kind === "chat" ? p.chat : p.channel);
}

/** The thread root of a referent: the message its own row replies to when it is itself a
 *  reply, else undefined (it is a root). */
async function rootOf(
  read: Reader["read"],
  re: { address: string; id: string },
): Promise<string | undefined> {
  const [row] = await read({ externalId: teamsRef(re.address, re.id), types: ["message"] });
  const parent = idOf((row as MessageEvent | undefined)?.payload?.ref_external_id);
  return (row as MessageEvent | undefined)?.payload?.action === "reply" ? parent?.id : undefined;
}

const CODE = /(```[\s\S]*?```|`[^`\n]*`)/;

/** Common markdown → the HTML Teams shows: the three wire characters escaped, `**b**`,
 *  `*i*`/`_i_`, `~~s~~`, code spans and fences, `[t](u)`, line breaks; a claimed `@Name`
 *  becomes `<at id>` with its mention entry. Unclaimed names stay words. */
export function toTeamsHtml(text: string, dir: NameEntry[]): { html: string; mentions: Mention[] } {
  const mentions: Mention[] = [];
  // claim first, on the plain text, so the tags never sit inside a claimed span
  const claims = claimMentions(text, dir.filter((e) => e.type !== "#"));
  let marked = "";
  let at = 0;
  for (const c of claims) {
    const name = c.name ?? c.address;
    const n = mentions.length;
    mentions.push({
      id: n,
      mentionText: name,
      mentioned: { user: { id: c.address, displayName: name, userIdentityType: "aadUser" } },
    });
    marked += text.slice(at, c.index) + `\uE000at${n}\uE000`;
    at = c.index + c.length;
  }
  marked += text.slice(at);
  const esc = (s: string) =>
    s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const html = marked.split(CODE).map((chunk, i) => {
    if (i % 2 === 1) {
      const fence = /^```[^\n]*\n?([\s\S]*?)```$/.exec(chunk);
      return fence
        ? `<pre>${esc(fence[1].replace(/\n$/, ""))}</pre>`
        : `<code>${esc(chunk.slice(1, -1))}</code>`;
    }
    return esc(chunk)
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>')
      .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<i>$2</i>")
      .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, "$1<i>$2</i>")
      .replace(/~~([^~\n]+)~~/g, "<s>$1</s>")
      .replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>")
      .replace(/\n/g, "<br>");
  }).join("");
  return {
    html: html.replace(
      /\uE000at(\d+)\uE000/g,
      (_, n) => `<at id="${n}">${esc(mentions[Number(n)].mentionText)}</at>`,
    ),
    mentions,
  };
}

/* ── the wire: messages, replies, amendments, reactions, files ─────────────────────── */

export interface TeamsWireDeps {
  broker: Pick<GrantBroker, "issue" | "accessTokenFor" | "refusal">;
  fetchApi: typeof fetch;
  /** Where a kept file's bytes are read from, to upload. */
  storage: Storage;
}

/** The legs over one token source. A non-2xx keeps its status as the failure's class. */
export function teamsWire(deps: TeamsWireDeps): TeamsWire {
  const tokenFor = async (grant: { connection: string; agentId?: string }): Promise<Graph> => {
    const key = `${GRANT_PREFIX}${grant.connection}`;
    const token = await tokenOf(deps.broker, key, grant.agentId);
    return graphFor(deps.fetchApi, token);
  };
  const call = async (graph: Graph, what: string, url: string, init: RequestInit) => {
    const res = await graph(url, init);
    if (!res.ok) {
      throw new DispatchError(
        `${what}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`,
        res.status,
      );
    }
    return res;
  };
  const json = (body: unknown): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  return {
    async post(grant, place, message, root) {
      const graph = await tokenFor(grant);
      // a kept file is uploaded and rides as a reference; an external link joins the words
      const local = message.files.filter((f) => !isExternal(f.file.uri));
      const links = message.files.filter((f) => isExternal(f.file.uri)).map((f) => f.file.uri);
      const attachments: {
        id: string;
        contentType: "reference";
        contentUrl: string;
        name: string;
      }[] = [];
      for (const f of local) {
        const name = f.file.name ?? tailOf(f.file.uri);
        const bytes = await bytesOf(deps.storage, f.file.uri);
        if (!bytes) throw new DispatchError(`${f.file.uri}: the file is gone`, 400);
        const item = await upload(graph, place, name, f.file.mime_type, bytes);
        attachments.push({ id: item.id, contentType: "reference", contentUrl: item.url, name });
      }
      const html = [message.html, ...links.map((l) => `<a href="${l}">${l}</a>`)]
        .filter((s) => s.length > 0).join("<br>") +
        attachments.map((a) => `<attachment id="${a.id}"></attachment>`).join("");
      if (!html) throw new DispatchError("nothing to send", 400);
      const res = await call(
        graph,
        "teams post",
        messagePath(place, undefined, root),
        json({
          body: { contentType: "html", content: html },
          ...(message.mentions.length ? { mentions: message.mentions } : {}),
          ...(attachments.length ? { attachments } : {}),
        }),
      );
      const made = await res.json() as ChatMessage;
      return { id: made.id, user: made.from?.user?.id ?? undefined };
    },
    async amend(grant, place, { id, root, action, html }) {
      const graph = await tokenFor(grant);
      const path = messagePath(place, id, root);
      const res = action === "delete"
        ? await call(graph, "teams delete", `${path}/softDelete`, { method: "POST" })
        : await call(graph, "teams edit", path, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ body: { contentType: "html", content: html } }),
        });
      await res.body?.cancel();
    },
    async react(grant, place, { id, root, glyph, remove }) {
      const graph = await tokenFor(grant);
      const verb = remove ? "unsetReaction" : "setReaction";
      const res = await call(
        graph,
        `teams ${verb}`,
        `${messagePath(place, id, root)}/${verb}`,
        json({
          reactionType: glyph,
        }),
      );
      await res.body?.cancel();
    },
  };

  /** Put a file where the place's members can open it: a channel's own folder, or the
   *  account's OneDrive under `liquen/` with a view link for the organization. Returns
   *  the attachment id (the item's eTag GUID) and the URL the reference names. */
  async function upload(
    graph: Graph,
    place: Place,
    name: string,
    mime: string,
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<{ id: string; url: string }> {
    let target: string;
    if (place.kind === "channel") {
      const folder = await call(
        graph,
        "teams filesFolder",
        `${GRAPH}/teams/${enc(place.team)}/channels/${enc(place.channel)}/filesFolder`,
        {},
      );
      const f = await folder.json() as { id?: string; parentReference?: { driveId?: string } };
      if (!f.id || !f.parentReference?.driveId) {
        throw new DispatchError("teams filesFolder: no drive in the answer", 502);
      }
      target = `${GRAPH}/drives/${enc(f.parentReference.driveId)}/items/${enc(f.id)}:/${
        enc(name)
      }:/content`;
    } else {
      target = `${GRAPH}/me/drive/root:/liquen/${enc(name)}:/content`;
    }
    const put = await call(graph, `upload ${name}`, target, {
      method: "PUT",
      headers: { "content-type": mime },
      body: bytes,
    });
    const item = await put.json() as {
      id?: string;
      eTag?: string;
      webUrl?: string;
      webDavUrl?: string;
    };
    const guid = /\{?([0-9a-f-]{36})\}?/i.exec(item.eTag ?? "")?.[1];
    const url = item.webDavUrl ?? item.webUrl;
    if (!item.id || !guid || !url) {
      throw new DispatchError(`upload ${name}: no item in the answer`, 502);
    }
    if (place.kind === "chat") {
      const link = await call(
        graph,
        `share ${name}`,
        `${GRAPH}/me/drive/items/${enc(item.id)}/createLink`,
        json({
          type: "view",
          scope: "organization",
        }),
      );
      await link.body?.cancel();
    }
    return { id: guid, url };
  }
}

/* ── the account, as a line names it ───────────────────────────────────────────────── */

/** How long the accounts' user ids stand before the vault is read again. */
export const ACCOUNTS_MS = 60_000;

/** The user id the account goes by on Teams, by connection: its grant's `oid`. A mention
 *  and a sender carry user ids, never the connection's address. `read` takes the vault
 *  again once `ACCOUNTS_MS` has passed; `of` answers from the last read. */
export interface TeamsAccounts {
  read(): Promise<void>;
  of(connection: string): string[];
}

export function teamsAccounts(
  grants: () => Promise<CredentialRow[]>,
  now: () => number = Date.now,
): TeamsAccounts {
  let oids = new Map<string, string>();
  let at = -Infinity;
  let going: Promise<void> | undefined;
  return {
    read() {
      if (now() - at < ACCOUNTS_MS) return Promise.resolve();
      going ??= grants().then((rows) => {
        oids = new Map(rows.flatMap((g) => {
          const oid = g.extra?.oid;
          return typeof oid === "string" && oid ? [[g.key.slice(GRANT_PREFIX.length), oid]] : [];
        }));
        at = now();
      }).finally(() => (going = undefined));
      return going;
    },
    of(connection) {
      const oid = oids.get(connection);
      return oid ? [oid] : [];
    },
  };
}

/* ── local entries: the ingest (the webhook and the keeper) and the dispatch ────────── */

/** Wire the inbound half over the org's log: read the gap back, serve the webhook behind
 *  the edge, keep the subscriptions alive on the shared cadence. No public address ⇒ the
 *  gap is still read, nothing is subscribed, and the half says so once. Returns stop. */
export async function runIngest(): Promise<() => Promise<void>> {
  const { openStore } = await import("../../store/mod.ts");
  const { createGrantBroker } = await import("../../proxy/grants.ts");
  const { serveIngest } = await import("../serve.ts");
  const { runPollIngest } = await import("../poll.ts");
  const { readConfig } = await import("../../org.ts");
  const { ingestAddress } = await import("../../edge.ts");
  const { SPEC } = await import("./config.ts");
  const { liveKnobs } = await import("../../org.ts");
  const root = findRoot(orgFlag());
  const store = await openStore(root);
  // read at start (SPEC.start): whether Teams subscribes, and at which address
  const { publicUrl } = (await readConfig(root)).edge;
  const log = await store.log();
  const creds = await store.vault();
  const broker = createGrantBroker({ creds });
  const storage = store.storage();
  const save = mediaShelf(storage);
  const names = teamsNames((address, kind) => log.stampKind(SERVICE, address, kind));
  // every row is marked before it lands (connect/marks.ts): a crowded chat's or channel's
  // lines silenced, a line for the account among them news
  const accounts = teamsAccounts(() => creds.list(GRANT_PREFIX));
  const marks = createMarks({
    read: (q) => log.read(q),
    knobs: await liveKnobs(root, SPEC, log),
    self: accounts.of,
  });
  const publish = marked(log.publish, async (drafts) => {
    await accounts.read();
    return await marks(drafts);
  });
  // the gap first: what Graph stopped telling while nobody listened, before any notice
  const catchUp = createTeamsCatchUp({
    publish,
    read: (q) => log.read(q),
    creds,
    broker,
    store: log,
    save,
    fetchApi: timedFetch,
    names,
    onCaughtUp: (key, n) => n && console.error(`[ingest] ${key}: teams caught up, +${n} row(s)`),
    onError: (key, err) =>
      console.error(
        `[ingest] ${key}: teams catch-up FAILED:`,
        err instanceof Error ? err.message : err,
      ),
  });
  void catchUp.run();
  if (publicUrl === null) {
    console.error(
      "[ingest] microsoft teams: no edge.publicUrl — Graph has nowhere to push, so no Teams " +
        "subscription is made; the gap is read at boot, and sends still go out",
    );
    return async () => {
      await catchUp.settle();
      await broker.settle();
      await creds.close();
      await log.close();
    };
  }
  const notificationUrl = ingestAddress(publicUrl, SERVICE);
  const inflight = new Set<Promise<void>>();
  const handler = createTeamsWebhook({
    publish,
    read: (q) => log.read(q),
    creds,
    broker,
    store: log,
    save,
    fetchApi: timedFetch,
    names,
    track: (w) => {
      inflight.add(w);
      // then(f, f): a rejected `finally` would be a second, unhandled rejection
      const done = () => inflight.delete(w);
      w.then(done, done);
    },
  });
  const server = await serveIngest(root, SERVICE, handler);
  console.error(`[ingest] microsoft teams serving ${server.addr.path} ← ${notificationUrl}`);
  const stopKeeper = await runPollIngest(
    SERVICE,
    "teams subscriptions",
    () => Promise.resolve(RESOURCES),
    (deps: PollIngestDeps) => createTeamsKeeper({ ...deps, notificationUrl }),
  );
  return async () => {
    await server.shutdown();
    await Promise.allSettled(inflight);
    await stopKeeper();
    await catchUp.settle();
    await broker.settle();
    await creds.close();
    await log.close();
  };
}

/** Wire the outbound half over the org's log — resident once it returns. Returns stop. */
export async function runDispatch(): Promise<() => Promise<void>> {
  const { openStore } = await import("../../store/mod.ts");
  const { createGrantBroker } = await import("../../proxy/grants.ts");
  const root = findRoot(orgFlag());
  const dir = `${root}/data`;
  const store = await openStore(root);
  const log = await store.log();
  const creds = await store.vault();
  const broker = createGrantBroker({ creds });
  const names = teamsNames();
  const stop = createTeamsDispatch({
    subscribe: (l, o) => log.subscribe(l, o),
    read: (q) => log.read(q),
    wire: teamsWire({ broker, fetchApi: timedFetch, storage: store.storage() }),
    nameByEmail: placeNameByEmail(
      names,
      async (grant) =>
        graphFor(
          timedFetch,
          await tokenOf(broker, `${GRANT_PREFIX}${grant.connection}`, grant.agentId),
        ),
    ),
    setDelivery: (id, patch) => log.setDelivery(id, patch),
    store: log,
    onSent: (e, id) =>
      console.error(`[dispatch] sent → ${e.envelope.conversation.address} (${id})`),
    onError: (e, err) =>
      console.error(`[dispatch] FAILED → ${e.envelope.conversation.address}:`, err),
  });
  console.error(`[dispatch] microsoft teams: watching ${dir}/log for outbound sends`);
  return async () => {
    await stop();
    await broker.settle();
    await creds.close();
    await log.close();
  };
}

if (import.meta.main) await entry(async () => [await runIngest(), await runDispatch()]);
