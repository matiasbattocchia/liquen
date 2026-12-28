/**
 * connect/bridge/shape.ts — whether what a bridge handed over is what the contract says.
 *
 * It is looked at here before anything is done with it, so what fails afterwards is liquen's
 * to mend: the log is away, a file is still to come. What is of another kind than the
 * contract's will be the next time too, so it is let go, and alone: an entry of a batch leaves
 * the rest of its batch, an item the rest of its page.
 *
 * Only what liquen builds on is held to a kind: the text it files and compares by, and the
 * times it orders by. A field that is absent, or null, is of every kind.
 */

import type { BridgeBatch, BridgeItem } from "./wire.ts";

type Shape = "text" | "time" | [Shape] | { [field: string]: Shape };

const texts = (...fields: string[]): Record<string, Shape> =>
  Object.fromEntries(fields.map((f) => [f, "text"]));

const PERSON = texts("address", "name");
const FILE = texts("mime_type", "uri", "name");
/** What names a line, its chat and its author, and when it was. */
const LINE: Record<string, Shape> = {
  ...texts("external_id", "original_message_id", "sender_address", "conversation_address"),
  ...texts("conversation_name", "conversation_community", "conversation_username"),
  timestamp: "time",
};

/** What an entry of each of a batch's lists is. */
const ENTRIES: { [list in keyof BridgeBatch]?: Shape } = {
  messages: {
    ...LINE,
    ...texts("sender_name", "sender_phone"),
    content: {
      ...texts("type", "kind", "text", "re_message_id"),
      file: FILE,
      mentions: [PERSON],
    },
  },
  edits: { ...LINE, ...texts("text"), file: FILE, mentions: [PERSON] },
  revokes: LINE,
  statuses: { ...LINE, ...texts("by") },
  typing: LINE,
  contacts: { ...PERSON, extra: PERSON },
  rooms: {
    ...PERSON,
    ...texts("was", "community", "username", "message"),
    timestamp: "time",
    by: PERSON,
    joined: [PERSON],
    left: [PERSON],
  },
};

const isText = (v: unknown): v is string => typeof v === "string";

/** Whether an item says of whom it is and, a word, what happened. */
export function isItem(item: BridgeItem | null | undefined): item is BridgeItem {
  const says = (v: unknown) => isText(v) && v !== "";
  if (item?.type === "batch") return says(item.body?.organization_address);
  return item?.type === "event" && says(item.body?.address) && says(item.body.event);
}

/** Where in `said` something is of another kind than `shape`, as a path; undefined where
 *  nothing is. */
function oddIn(said: unknown, shape: Shape, at: string): string | undefined {
  if (said === undefined || said === null) return undefined;
  if (shape === "text") return isText(said) ? undefined : at;
  // an empty time is an absent one
  if (shape === "time") {
    return isText(said) && (!said || !isNaN(Date.parse(said))) ? undefined : at;
  }
  if (typeof said !== "object" || Array.isArray(said) !== Array.isArray(shape)) return at;
  const fields: [string, Shape][] = Array.isArray(shape)
    ? Object.keys(said).map((i) => [i, shape[0]])
    : Object.entries(shape);
  for (const [field, kind] of fields) {
    const odd = oddIn((said as Record<string, unknown>)[field], kind, `${at}.${field}`);
    if (odd) return odd;
  }
  return undefined;
}

/** A batch without what is not as the contract says, each told to `odd` with why. */
export function legible(
  said: BridgeBatch,
  odd: (what: string, entry: unknown, why: string) => void,
): BridgeBatch {
  const of = (list: string, shape: Shape): unknown[] => {
    const entries: unknown = said[list as keyof BridgeBatch] ?? [];
    if (!Array.isArray(entries)) {
      odd(`a batch's ${list}`, undefined, "they are no list");
      return [];
    }
    return entries.filter((entry) => {
      const where = entry === null ? list : oddIn(entry, shape, list);
      if (where) odd("a line", entry, `${where} is not what the contract says`);
      return !where;
    });
  };
  const lists = Object.entries(ENTRIES).map(([list, shape]) => [list, of(list, shape)]);
  return { ...said, ...Object.fromEntries(lists) };
}
