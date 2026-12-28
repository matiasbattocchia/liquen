/**
 * connect/bridge/files.ts — the files a batch names, brought from the bridge to the store.
 *
 * A bridge names each file, a message's or the one an edit put in its place, by its own
 * `media/<id>` and holds the bytes until the item is acknowledged. A live batch's are fetched
 * before its lines are published, so a line never names a file that is not there. One that
 * will not come becomes what a bridge sends in its place, a `media_placeholder` that says
 * what the file was: at once when the bridge refuses it or hands over none, and once it has
 * failed for `FILE_WAIT_MS` otherwise, since the lines behind it wait. A history's files are
 * named the same way and left on the platform.
 *
 * So a line's file is one the store keeps, or a link the platform gave (`http(s)`), which
 * stays as it came. Any other address a bridge writes is no file of ours, and what it names
 * is said as a placeholder says it.
 *
 * What was fetched for an item that is not in yet is remembered, so the item handed over
 * again asks for nothing twice.
 */

import { isExternal, saveMedia } from "../../store/media.ts";
import type { Storage } from "../../store/storage.ts";
import { refused } from "./again.ts";
import { ask, bridgeError, sessionPath, Unsupported } from "./call.ts";
import type { Bridge } from "./child.ts";
import type { BridgeBatch, BridgeContent, BridgeFile } from "./wire.ts";

/** How long a file may take, from the platform to the bridge to here. */
const FETCH_MS = 10 * 60_000;
/** How long a file that keeps failing holds the lines behind it. */
export const FILE_WAIT_MS = 20 * 60_000;
/** How many files are remembered. */
const KEPT = 1_000;

/** A file the bridge names, by its uri there. */
type Theirs = BridgeFile & { uri: string };

const theirsOf = (file: BridgeFile | undefined): Theirs | undefined =>
  file?.uri !== undefined && /^\/?media\//.test(file.uri) ? file as Theirs : undefined;

/** The content with no file to offer: what it was, and all else it said. */
const placeholder = (content: BridgeContent, file: BridgeFile): BridgeContent => ({
  ...content,
  type: "data",
  kind: "media_placeholder",
  file,
});

export interface FilesDeps {
  bridge: () => Promise<Bridge>;
  storage: Storage;
  /** A file let go, and why. */
  onError: (err: unknown) => void;
  now?: () => number;
}

/** What names a batch's files as the store keeps them, for one session. Throws when one is
 *  still to come. */
export type Files = (session: string, batch: BridgeBatch) => Promise<BridgeBatch>;

export function createFiles(deps: FilesDeps): Files {
  const now = deps.now ?? Date.now;
  const asked = new Map<string, { since: number; kept?: Promise<BridgeFile | null> }>();

  /** The file as the store keeps it; null when the bridge refuses it. */
  const fetched = async (session: string, file: Theirs): Promise<BridgeFile | null> => {
    const id = file.uri.slice(file.uri.lastIndexOf("/") + 1);
    const path = `${sessionPath(session)}/media/${encodeURIComponent(id)}`;
    let res: Response;
    try {
      const opts = { needs: "media", timeoutMs: FETCH_MS };
      res = await ask(await deps.bridge(), "GET", path, undefined, opts);
      if (!res.ok) throw await bridgeError(res);
    } catch (err) {
      if (!refused(err)) throw err;
      if (!(err instanceof Unsupported)) {
        const why = err instanceof Error ? err.message : err;
        deps.onError(new Error(`${file.name ?? file.mime_type} is not to be had: ${why}`));
      }
      return null;
    }
    return await saveMedia(deps.storage, new Uint8Array(await res.arrayBuffer()), {
      mime_type: file.mime_type,
      ...(file.name ? { name: file.name } : {}),
    });
  };

  const landed = (session: string, file: Theirs): Promise<BridgeFile | null> => {
    const key = `${session} ${file.uri}`;
    const one = asked.get(key) ?? { since: now() };
    asked.set(key, one);
    // the oldest goes first: a Map keeps insertion order
    if (asked.size > KEPT) asked.delete(asked.keys().next().value!);
    return one.kept ??= fetched(session, file).catch((err) => {
      if (now() - one.since >= FILE_WAIT_MS) {
        deps.onError(new Error(`${file.name ?? file.mime_type} never came: ${err}`));
        return null;
      }
      one.kept = undefined;
      throw err;
    });
  };

  return async (session, { messages, edits, ...rest }) => {
    /** A file as its line names it: the one kept, or, with no uri, what it was. Undefined
     *  where there is none, or it is a link. */
    const named = async (file: BridgeFile | undefined): Promise<BridgeFile | undefined> => {
      if (!file || (file.uri !== undefined && isExternal(file.uri))) return undefined;
      const { uri: _uri, ...was } = file;
      const theirs = rest.history ? undefined : theirsOf(file);
      return (theirs && await landed(session, theirs)) ?? was;
    };
    const said: BridgeBatch = rest;
    if (messages) {
      said.messages = [];
      for (const m of messages) {
        const file = await named(m?.content?.file);
        const content = file && (file.uri ? { ...m.content, file } : placeholder(m.content, file));
        said.messages.push(content ? { ...m, content } : m);
      }
    }
    if (edits) {
      said.edits = [];
      for (const e of edits) {
        const file = await named(e?.file);
        said.edits.push(file ? { ...e, file } : e);
      }
    }
    return said;
  };
}
