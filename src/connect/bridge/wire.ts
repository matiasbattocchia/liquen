/**
 * connect/bridge/wire.ts — what a bridge hands over, in its own words.
 *
 * A session is a stream, handed over a PAGE at a time, posted or asked for: its items in the
 * order they happened. Both bridges speak OpenBSP's connector shapes, so one set of types
 * reads either: a BATCH, some of the account's traffic, and a WORD, something that happened
 * to the session itself. The bridge's CONTRACT.md is the source of truth, a contract of its
 * own and not a platform API; only what liquen reads is written here. A field a platform has
 * no use for is absent.
 *
 * Addresses are the platform's, as the bridge spells them: a person's is their number on
 * WhatsApp and their user id on Telegram, and the account goes by its own like anybody else,
 * which is also its chat with itself. Ids are the bridge's own, `<prefix>.<account>.<chat>…`.
 */

import type { RoomChange, RoomView } from "../../types.ts";

export interface BridgeFile {
  mime_type: string;
  /** Where the bytes are: the bridge's own, `media/<id>`, which stands until its item is
   *  acknowledged, or ours, once they are kept (`files.ts`). */
  uri?: string;
  name?: string;
  size?: number;
  /** An image's pixels, read off its bytes as they are kept: what a picture weighs to the
   *  model. */
  width?: number;
  height?: number;
}

/** One stretch of a text's formatting, for a platform that keeps it beside the text.
 *  Offsets and lengths count UTF-16 units, as a JavaScript string indexes. */
export interface BridgeEntity {
  type: string;
  offset: number;
  length: number;
  /** A `link`'s target. */
  url?: string;
  /** A `pre`'s language. */
  language?: string;
  /** A `mention`'s person, when the platform names them. */
  address?: string;
}

/** The choices a bot put under its message. */
export interface BridgeChoices {
  form?: string;
  options?: { id?: string; title: string }[];
  links?: { title: string; url?: string }[];
}

export interface BridgeMention {
  address?: string;
  agent_id?: string;
  name?: string;
}

export interface BridgeContent {
  version?: string;
  type: "text" | "file" | "data";
  kind: string;
  text?: string;
  /** A file part's, and a `media_placeholder`'s, which has no uri: a file there are no
   *  bytes of. */
  file?: BridgeFile;
  data?: unknown;
  /** The text's formatting. Outbound, none is a text read as markdown. */
  entities?: BridgeEntity[];
  re_message_id?: string;
  forwarded?: boolean;
  /** Addresses are canonical, and the inline "@digits" in WhatsApp's `text` is in the SAME
   *  namespace: the bridge owns wire-namespace translation both ways (a lid-addressed
   *  group writes lids on the wire; we never see one). */
  mentions?: BridgeMention[];
  /** The choices under a message that is no text; a text's own come as its data. */
  interactive?: BridgeChoices;
}

export interface BridgeMessage {
  external_id: string;
  conversation_address: string;
  /** If the wire knows it, it stamps it, the account's own included; absent or empty only
   *  where the platform can't name its own side. */
  sender_address?: string;
  /** WHO those addresses are, denormalized per message: the account's own name for the
   *  author (address book first, the name they go by otherwise) and for the room (its
   *  title, or the peer, since a DM is its peer). Absent on anyone nobody has ever named.
   *  A bridge may stamp the account's own name on its own messages too, and the row keeps
   *  it: a name is a name, not a claim about which of the identity's humans typed. This is
   *  where names come from — the batch feeds below are a first-sight courtesy, and a name
   *  only they carry is lost on restart. */
  sender_name?: string;
  /** `sender_name` is the account's word — its address book — not the sender's own. */
  sender_saved?: boolean;
  /** The author's phone in digits, where the platform shows it and their address is none. */
  sender_phone?: string;
  sender_bot?: boolean;
  conversation_name?: string;
  content: BridgeContent;
  /** Explicit on echoes and history; absent on live inbound. */
  status?: Record<string, unknown>;
  timestamp: string;
  /** The chat's state when this message arrived: the principal's own mute and archive.
   *  Stamped per message, the same denormalization as names: an unmute reaches rows from
   *  the next message on, never retroactively. Either mark SILENCES the row (§5) — it wakes
   *  nothing and renders nowhere; `search` is the door. */
  muted?: boolean;
  archived?: boolean;
  /** What a room's message says of the room as it arrived: how many are in it, whether the
   *  account is an admin there, the name of the community it belongs to, whether it is a
   *  channel, one to many, and the handle anybody opens it by. The first two feed the crowd
   *  rule (`connect/marks.ts`); the third rides the row as `extra.community`. */
  conversation_members?: number;
  conversation_admin?: boolean;
  conversation_community?: string;
  conversation_broadcast?: boolean;
  conversation_username?: string;
}

/** A room's facts as an edit or a room's line carries them, under the names a message
 *  gives them. */
export type RoomFacts = Pick<
  BridgeMessage,
  | "conversation_members"
  | "conversation_admin"
  | "conversation_community"
  | "conversation_broadcast"
  | "conversation_username"
>;

export interface BridgeStatus {
  external_id: string;
  conversation_address: string;
  status: Record<string, unknown>;
  /** Who read it: the account itself, on another of its devices, or the other side of a
   *  direct chat. Absent for a group's reader the platform does not name. */
  by?: string;
  /** It speaks for every earlier message of its side of the chat too, where the platform
   *  says how far a chat is read: the account's own for the other side's reading, the other
   *  side's for the account's. */
  up_to?: boolean;
}

export type BridgeEdit =
  & {
    /** The edit's OWN id. */
    external_id?: string;
    original_message_id: string;
    conversation_address?: string;
    sender_address?: string;
    conversation_name?: string;
    text: string;
    entities?: BridgeEntity[];
    /** An edit is where an @name most often arrives. */
    mentions?: BridgeMention[];
    /** The file the message has now, when the edit changed it, or when the bridge cannot
     *  tell. None is the one it had. */
    file?: BridgeFile;
    /** The choices the message offers now. */
    interactive?: BridgeChoices;
    timestamp: string;
    /** An edit is its own event, so it carries the chat state too, else an edit in a muted
     *  chat would wake what the chat can't. */
    muted?: boolean;
    archived?: boolean;
  }
  & RoomFacts;

export interface BridgeRevoke {
  external_id?: string;
  original_message_id: string;
  /** Null when the platform names the message alone. */
  conversation_address?: string | null;
  sender_address?: string;
  timestamp: string;
}

/** A chat's typing state: a writer began (`composing`; `media` "audio" while recording a
 *  voice note) or stopped (`paused`). It names a chat and a writer, never a message. */
export interface BridgeTyping {
  conversation_address: string;
  sender_address: string;
  state: "composing" | "paused";
  media?: string;
  timestamp: string;
}

export interface BridgePerson {
  address: string;
  name?: string;
}

export interface BridgeLink {
  address: string;
  name?: string;
  type?: string;
}

/** One entry of the rooms feed. `name` is the room's name now; alone with the address it is
 *  a group's subject first seen, and no line. Otherwise every field is a change, `by`
 *  whoever made it (absent when the platform itself did, on the account's own `view`, and
 *  for a join by the group's link: `reason: "invite"`), at `timestamp`. `muted`/`archived`
 *  are the chat's marks then, as on a message — absent on the line that archives or mutes
 *  the chat or lifts it, which is the news of the silence. */
export interface BridgeRoom {
  address: string;
  name?: string;
  /** `name` is the subject just set; `was` the one before, when the bridge knew it. */
  renamed?: boolean;
  was?: string;
  /** A group made with the account in it, its founding roster `joined`. */
  created?: boolean;
  joined?: BridgePerson[];
  left?: BridgePerson[];
  promoted?: BridgePerson[];
  demoted?: BridgePerson[];
  by?: BridgePerson;
  reason?: string;
  /** The room's about text, `""` deleted. */
  description?: string;
  /** Only admins may send; only admins may edit the room's info. */
  announce?: boolean;
  locked?: boolean;
  /** The disappearing timer, seconds; 0 is off. A direct chat's rides here too. */
  disappearing?: number;
  /** Joining needs an admin's yes. */
  approval?: boolean;
  /** The room's invite link, just reset. */
  invite_link?: string;
  deleted?: boolean;
  suspended?: boolean;
  unsuspended?: boolean;
  /** Rooms tied to this one or cut from it: `type` is the platform's word for how. */
  linked?: BridgeLink[];
  unlinked?: BridgeLink[];
  /** The room took a new address: the line comes on both. */
  moved?: { to?: string; from?: string };
  picture?: "set" | "removed";
  /** A change the bridge has no field for, by the platform's name for it. */
  unknown?: string[];
  /** A message pinned for everyone in the chat, `false` unpinned: `message` is its id,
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
  /** A room's facts, as its messages carry them (`BridgeMessage.conversation_members` …). */
  members?: number;
  admin?: boolean;
  community?: string;
  broadcast?: boolean;
  username?: string;
}

/** A stretch of a session's stream. */
export interface BridgePage {
  /** The session's name, `<account>@<owner>`. */
  session: string;
  /** Oldest first. */
  items: BridgeItem[];
  /** What acknowledges through the last of them, for a stream that is asked for. */
  cursor?: string;
}

export type BridgeItem =
  | { cursor: string; type: "batch"; body: BridgeBatch }
  | { cursor: string; type: "event"; body: BridgeWord };

export interface BridgeBatch {
  /** The account. */
  organization_address: string;
  /** True on history, a pairing's or a read's — never on live traffic. */
  history?: boolean;
  messages?: BridgeMessage[];
  statuses?: BridgeStatus[];
  /** A person's name, a cache hint the messages' own names have made a fallback. */
  contacts?: { address: string; extra?: { name?: string } }[];
  /** What a chat says about itself rather than in it, a group's or a direct chat's. */
  rooms?: BridgeRoom[];
  edits?: BridgeEdit[];
  revokes?: BridgeRevoke[];
  typing?: BridgeTyping[];
}

/** A lifecycle word: something that happened to the session. */
export interface BridgeWord {
  /** Its own, the same however often it is handed over. */
  id?: string;
  /** `connected` on every (re)connect of a paired account, `disconnected` when its line
   *  drops (the bridge redials by itself; the pair brackets the outage), `logged_out` when
   *  the platform ends it. A word the ingest does not know is taken and left. */
  event: string;
  organization_id: string;
  address: string;
  extra?: Record<string, unknown>;
}
