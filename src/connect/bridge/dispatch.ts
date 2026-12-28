/**
 * connect/bridge/dispatch.ts — the DISPATCH half of a bridged connection: log → world,
 * through the bridge's dispatch call, the same for every bridge.
 *
 * Subscribes, picks the agents' outbound sends on the service, maps each row BACK to the
 * bridge's record (an OpenBSP message, one content part per call), posts, and backfills the
 * id the bridge answers as `external_id`, in the ingest's own spelling, so the wire's echo
 * MERGES into the same row (§4; no author-based skip anywhere). The id also names our side,
 * `<prefix>.<account>.<chat>…`, which lands as the row's sender, so sender-presence means
 * "on the wire" without waiting for the echo.
 *
 * A ROW IS ONE MESSAGE, one call and one id. What a send makes of its parts on the platform is
 * said here (`messagesOf`), and whoever writes the send in the log, `send` or the mirror,
 * writes a row for each, so every message the platform holds is a line of its own: an echo
 * merges into it, a receipt lands on it, a reply finds it. A row that holds more is refused,
 * since its one id could name only the first. An edit, a delete and a reaction act on the
 * message the row points at and carry nothing else. A forward's content is its original's,
 * marked forwarded, and it names the message it copies: a platform that marks what it is
 * given sends it, one that forwards by itself forwards that message.
 *
 * Text goes as common markdown, which every bridge writes in its platform's own form, with
 * the people it names beside it. A first contact is addressed as the agent wrote them, a
 * number or a handle, and the row moves to the chat the platform files it under, which is
 * where the answer arrives.
 *
 * Media rides the `media_url` leg: the bridge GETs the url and uploads the bytes itself. A
 * kept `storage://` part needs a url the bridge can reach, which the `mediaUrl` seam mints:
 * a signed, expiring path our own ingest serves (`store/media.ts`). An external `http(s)`
 * part passes through as it is. The token and the files stay broker-side (§9).
 *
 * A SEND IS SAID ONCE. Each call carries an `Idempotency-Key`, the row's id, the same however
 * often the row is offered (`store/sweep.ts`), and the bridge makes the platform's own
 * message id out of it. So a row offered again says nothing twice: what went out is answered
 * as it was. A call that fails is offered again unless the bridge refused it (4xx): one it
 * says it did not send (429, 503), one that never reached it, and one whose outcome nobody
 * knows, which asking again settles (`Unconfirmed`: a 504, or a call it took and never
 * answered). A bridge keeps a key for 24 hours, and the sweeper's last offer comes well
 * inside them.
 */

import { shortId } from "../../render.ts";
import { isExternal } from "../../store/media.ts";
import { DispatchError, Unconfirmed } from "../errors.ts";
import { createDispatcher, type DispatcherDeps } from "../dispatcher.ts";
import type { DeliveryPatch, Reader, Subscriber } from "../../store/log.ts";
import type {
  ContactsPart,
  EventId,
  FilePart,
  MessageEvent,
  Part,
  ReactionPart,
  TextPart,
} from "../../types.ts";
import { bridgeMentions } from "../mentions.ts";
import { Unreached } from "../http.ts";
import { ask, bridgeError, sessionPath } from "./call.ts";
import type { Bridge } from "./child.ts";
import { externalIdOf, kindOf } from "./ingest.ts";
import type { BridgeKind } from "./kind.ts";
import type { BridgeContent } from "./wire.ts";

/** A bridge's dispatch record: an OpenBSP message row. */
export interface DispatchRecord {
  id: string;
  organization_address: string;
  conversation_address: string;
  content: BridgeContent;
}

/** What a bridge answers of a message it sent. */
export interface Sent {
  external_id?: string;
  /** The chat it was filed under, when it was written another way. */
  conversation_address?: string;
}

/** One call: the record, and what travels beside it. */
export interface SendCall {
  record: DispatchRecord;
  /** What this send is known by, however often it is asked. */
  key: string;
  mediaUrl?: string;
  /** When the conversation stops being engaged after this send (RFC 3339): the bridge
   *  shows the account online until then, the state its platform tells who is typing to. */
  engagedUntil?: string;
}

export type Send = (call: SendCall) => Promise<Sent>;

/** Mint a bridge-reachable download url for a LOCAL file part of a row. External parts never
 *  come here. */
export type MediaUrl = (file: FilePart) => Promise<string>;

export interface BridgeDispatchDeps {
  subscribe: Subscriber["subscribe"];
  read: Reader["read"];
  send: Send;
  mediaUrl?: MediaUrl;
  setDelivery?: (id: EventId, patch: DeliveryPatch) => Promise<void>;
  store?: DispatcherDeps<unknown>["store"];
  onError?: (event: MessageEvent, err: unknown) => void;
  onSent?: (event: MessageEvent, id: string | undefined) => void;
  /** How long the sending agent's own word keeps a conversation engaged (§2). */
  engagedMinutes?: (agentId: string) => Promise<number>;
  now?: () => number;
}

/** Wire dispatch to the log — the shared loop (`dispatcher.ts`) over the bridge's
 *  one-content-per-call shape. Returns stop. */
export function createBridgeDispatch(
  kind: Pick<BridgeKind, "service" | "written" | "cardsTogether">,
  deps: BridgeDispatchDeps,
): () => Promise<void> {
  const { service } = kind;
  return createDispatcher<BridgeContent[]>({
    subscribe: deps.subscribe,
    service,
    select: (event) => outbound(event, kind),
    read: deps.read,
    setDelivery: deps.setDelivery,
    store: deps.store,
    onError: deps.onError,
    onSent: deps.onSent,
    post: async ([content, ...more], event) => {
      if (more.length) {
        // the run log says it with the chat, and nobody else does of a mirror's copy
        const line = `line ${shortId(event.id)} holds ${more.length + 1} messages`;
        throw new DispatchError(`${line}, and a line goes out as one: send it again`, 422);
      }
      const written = event.envelope.conversation.address;
      const minutes = event.agent && await deps.engagedMinutes?.(event.agent.id);
      const engagedUntil = minutes === undefined
        ? undefined
        : new Date((deps.now ?? Date.now)() + minutes * 60_000).toISOString();
      const mediaUrl = await urlFor(content, deps.mediaUrl);
      const { external_id: id, conversation_address: filed } = await deps.send({
        record: {
          id: event.id,
          organization_address: event.envelope.connection_address,
          conversation_address: written,
          content,
        },
        key: event.id,
        ...(mediaUrl !== undefined ? { mediaUrl } : {}),
        ...(engagedUntil !== undefined ? { engagedUntil } : {}),
      });
      const own = id?.split(".")[1];
      return {
        ...(id !== undefined ? { id, external_id: externalIdOf(service, id) } : {}),
        ...(own ? { sender: { address: own } } : {}),
        ...(filed && filed !== written
          ? { conversation: { address: filed, kind: kindOf(filed) } }
          : {}),
      };
    },
  });
}

/** A send's parts, a message at a time, as the platform takes them: each file is a message,
 *  the first with the text for its caption; then the location; then the contact cards, in one
 *  message or one each. */
export function messagesOf(
  { cardsTogether }: Pick<BridgeKind, "cardsTogether">,
  parts: Part[],
): Part[][] {
  const texts = parts.filter((p) => p.type === "text");
  const [first, ...files] = parts.filter((p) => p.type === "file");
  const pins = parts.filter((p) => p.type === "data" && p.kind === "location");
  const cards = parts.filter((p): p is ContactsPart => p.type === "data" && p.kind === "contacts");
  const each = cards.flatMap((p) => p.data.map((card) => ({ ...p, data: [card] })));
  return [
    first ? [...texts, first] : texts,
    ...[...files, ...pins, ...(cardsTogether ? cards : each)].map((p) => [p]),
  ].filter((message) => message.length > 0);
}

/** liquen parts → the bridge's one-content-per-call shape, a content for each message they
 *  make (`messagesOf`), which is one. Text joins into one, the caption where there is a file,
 *  whose own caption follows, the one a received file came with; a reaction is its own content
 *  (kind + re_message_id). The content takes the row's referent, `ref_external_id` with its
 *  service prefix off. */
function outbound(
  event: MessageEvent,
  kind: Pick<BridgeKind, "written" | "cardsTogether">,
): BridgeContent[] | null {
  if (!event.envelope.connection_address || !event.envelope.conversation.address) return null;

  const action = event.payload?.action;
  const re = refOf(event);
  const texts = event.parts.filter((p): p is TextPart => p.type === "text");
  // the canonical reaction is the DataPart (§3: what was added/removed rides the part,
  // add vs remove is the event's action); a text-kind reaction is tolerated on input
  const reactData = event.parts.find((p): p is ReactionPart =>
    p.type === "data" && p.kind === "reaction"
  );
  const reactText = texts.find((p) => p.kind === "reaction");
  const markdown = texts.filter((p) => p.kind !== "reaction").map((p) => p.text).join("\n");
  const text = kind.written?.(markdown) ?? markdown;

  const contents: BridgeContent[] = [];
  const data = (what: string, value?: unknown) =>
    contents.push({ type: "data", kind: what, ...(value !== undefined ? { data: value } : {}) });

  if (action === "edit" || action === "delete") {
    // a mutation acts on its referent and carries nothing else
    data(action === "edit" ? "edit" : "revoke");
    if (action === "edit") contents[0].text = text;
  } else if (reactData || reactText) {
    const glyph = reactData ? (reactData.data.unicode ?? reactData.data.name) : reactText!.text;
    data("reaction", {
      action: action === "remove" ? "removed" : "added",
      name: glyph,
      // a custom emoji has no character of its own
      ...(glyph.startsWith("custom:") ? {} : { unicode: glyph }),
    });
  } else {
    for (const message of messagesOf(kind, event.parts)) {
      const thing = message.find((p) => p.type !== "text");
      if (thing?.type === "data") data(thing.kind, thing.data);
      else if (thing?.type === "file") {
        // the caption seat: the send's text, then the file's own
        const caption = [text, thing.text ?? ""].filter((s) => s !== "").join("\n");
        const { mime_type, uri, name, size } = thing.file;
        contents.push({
          type: "file",
          kind: thing.kind,
          file: {
            mime_type,
            uri,
            ...(name ? { name } : {}),
            ...(size !== undefined ? { size } : {}),
          },
          ...(caption ? { text: caption } : {}),
        });
      } else if (text) contents.push({ type: "text", kind: "text", text });
    }
  }

  for (const c of contents) {
    const mentions = c.text ? bridgeMentions(c.text, event.payload?.mentions ?? []) : [];
    if (mentions.length) c.mentions = mentions;
    if (action === "forward") c.forwarded = true;
  }
  if (re && contents.length) contents[0].re_message_id = re;
  return contents.length ? contents : null;
}

/** The external ref from `payload` (§3), its service prefix off: the wire's own id. */
function refOf(e: MessageEvent): string | undefined {
  const ref = e.payload?.ref_external_id;
  return typeof ref === "string" ? ref.slice(ref.indexOf(":") + 1) : undefined;
}

/** The media_url leg: external links pass through (the bridge GETs them directly);
 *  local files need the seam to mint a reachable url. No seam ⇒ the call proceeds
 *  without one and the bridge answers its own 422 — the honest failure. */
function urlFor(c: BridgeContent, mediaUrl?: MediaUrl): Promise<string | undefined> {
  if (c.type !== "file" || !c.file?.uri) return Promise.resolve(undefined);
  const { uri } = c.file;
  if (isExternal(uri)) return Promise.resolve(uri);
  if (!mediaUrl) return Promise.resolve(undefined);
  return mediaUrl({ type: "file", kind: "document", file: { ...c.file, uri } });
}

/** How long a send may take before its outcome is unknown: past the minute a bridge gives
 *  its platform, and with a file, the time the bridge takes to fetch it and upload it. */
const SEND_MS = 2 * 60_000;
export const FILE_SEND_MS = 10 * 60_000;

/** The bridge's dispatch call on one session. */
export async function sendThrough(bridge: Bridge, session: string, call: SendCall): Promise<Sent> {
  const body = {
    type: "message",
    record: call.record,
    ...(call.mediaUrl ? { media_url: call.mediaUrl } : {}),
    ...(call.engagedUntil ? { engaged_until: call.engagedUntil } : {}),
  };
  let res: Response;
  try {
    res = await ask(bridge, "POST", `${sessionPath(session)}/dispatch`, body, {
      needs: "dispatch.sends",
      headers: { "idempotency-key": call.key },
      timeoutMs: call.mediaUrl ? FILE_SEND_MS : SEND_MS,
    });
  } catch (err) {
    throw err instanceof Unreached && err.asked ? new Unconfirmed(err.message) : err;
  }
  if (!res.ok) throw await bridgeError(res);
  try {
    return await res.json() as Sent;
  } catch (err) {
    throw new Unconfirmed(`the bridge took it, and its answer broke off: ${err}`);
  }
}
