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
 * One event, N parts → N calls (the bridge takes ONE content each): the first file carries
 * the text as its caption, a location and contact cards are contents of their own after
 * them. The FIRST answer's id is the row's; the later parts' echoes land as rows of their
 * own (they ARE messages of their own). An edit, a delete and a reaction act on the message
 * the row points at and carry nothing else. A forward's contents are its original's, each
 * marked forwarded, and the first names the message they copy: a platform that marks what
 * it is given sends them, one that forwards by itself forwards that message.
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
 * A SEND IS SAID ONCE. Each call carries an `Idempotency-Key`, the row's id and the content's
 * place in it, the same however often the row is offered (`store/sweep.ts`), and the bridge
 * makes the platform's own message id out of it. So a row offered again says nothing twice:
 * what went out is answered as it was, and the rest goes on from there. A call that fails is
 * offered again unless the bridge refused it (4xx): one it says it did not send (429, 503),
 * one that never reached it, and one whose outcome nobody knows, which asking again settles
 * (`Unconfirmed`: a 504, or a call it took and never answered). A bridge keeps a key for 24
 * hours, and the sweeper's last offer comes well inside them. A send of several contents that
 * stops at a later one has failed, and its error says how many went out: those are in the
 * chat, each a line of its own when it comes back.
 */

import { isExternal } from "../../store/media.ts";
import { Unconfirmed } from "../errors.ts";
import { createDispatcher, type DispatcherDeps } from "../dispatcher.ts";
import type { DeliveryPatch, Reader, Subscriber } from "../../store/log.ts";
import type {
  ContactsPart,
  EventId,
  FilePart,
  LocationPart,
  MessageEvent,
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
    post: async (contents, event) => {
      const written = event.envelope.conversation.address;
      const minutes = event.agent && await deps.engagedMinutes?.(event.agent.id);
      const engagedUntil = minutes === undefined
        ? undefined
        : new Date((deps.now ?? Date.now)() + minutes * 60_000).toISOString();
      let first: Sent = {};
      for (const [i, content] of contents.entries()) {
        try {
          const mediaUrl = await urlFor(content, deps.mediaUrl);
          const sent = await deps.send({
            record: {
              id: event.id,
              organization_address: event.envelope.connection_address,
              // the ones after the first go to the chat the platform filed it under
              conversation_address: first.conversation_address ?? written,
              content,
            },
            key: i === 0 ? event.id : `${event.id}.${i}`,
            ...(mediaUrl !== undefined ? { mediaUrl } : {}),
            ...(engagedUntil !== undefined ? { engagedUntil } : {}),
          });
          if (i === 0) first = sent;
        } catch (err) {
          if (i > 0 && err instanceof Error) {
            const out = `only ${i} of the ${contents.length} messages it makes went out`;
            err.message = `${out}: ${err.message}`;
          }
          throw err;
        }
      }
      const { external_id: id, conversation_address: filed } = first;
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

/** liquen parts → the bridge's one-content-per-call shape. Text joins into one; a reaction
 *  is its own content (kind + re_message_id); the first file carries the text as its
 *  caption, and every file its own caption, the one a received file came with; a location,
 *  then the contact cards, close the send as contents of their own. The first content takes
 *  the row's referent, `ref_external_id` with its service prefix off. */
function outbound(
  event: MessageEvent,
  { written, cardsTogether }: Pick<BridgeKind, "written" | "cardsTogether">,
): BridgeContent[] | null {
  if (!event.envelope.connection_address || !event.envelope.conversation.address) return null;

  const action = event.payload?.action;
  const re = refOf(event);
  const texts = event.parts.filter((p): p is TextPart => p.type === "text");
  const files = event.parts.filter((p): p is FilePart => p.type === "file");
  // the canonical reaction is the DataPart (§3: what was added/removed rides the part,
  // add vs remove is the event's action); a text-kind reaction is tolerated on input
  const reactData = event.parts.find((p): p is ReactionPart =>
    p.type === "data" && p.kind === "reaction"
  );
  const reactText = texts.find((p) => p.kind === "reaction");
  const location = event.parts.find((p): p is LocationPart =>
    p.type === "data" && p.kind === "location"
  );
  const contacts = event.parts.find((p): p is ContactsPart =>
    p.type === "data" && p.kind === "contacts"
  );
  const markdown = texts.filter((p) => p.kind !== "reaction").map((p) => p.text).join("\n");
  const text = written?.(markdown) ?? markdown;

  const contents: BridgeContent[] = [];
  const data = (kind: string, value?: unknown) =>
    contents.push({ type: "data", kind, ...(value !== undefined ? { data: value } : {}) });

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
    files.forEach((f, i) => {
      // the caption seat: the send's text on the first file, then the file's own
      const caption = [i === 0 ? text : "", f.text ?? ""].filter((s) => s !== "").join("\n");
      const { mime_type, uri, name, size } = f.file;
      contents.push({
        type: "file",
        kind: f.kind,
        file: {
          mime_type,
          uri,
          ...(name ? { name } : {}),
          ...(size !== undefined ? { size } : {}),
        },
        ...(caption ? { text: caption } : {}),
      });
    });
    if (!files.length && text) contents.push({ type: "text", kind: "text", text });
    if (location) data("location", location.data);
    const cards = contacts?.data ?? [];
    if (cardsTogether && cards.length) data("contacts", cards);
    else for (const card of cards) data("contacts", [card]);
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
