/**
 * connect/bridge/entities.ts — a text whose formatting comes beside it, as the common
 * markdown the log speaks (§4).
 *
 * A platform may carry plain text and a list of ENTITIES, each a span and what it is, so
 * nothing in the text itself is markup: `withMarkers` writes the spans back as markers.
 * Offsets count UTF-16 units, a JavaScript string's own index. A marker inside code is
 * content: a `code` or `pre` span takes no markers within it. Going out nothing is needed:
 * a bridge reads the same markdown.
 */

import type { BridgeEntity } from "./wire.ts";

/** The marker pair a span is written with. A span with none (an underline, a spoiler, a
 *  mention) leaves its text as it is. */
function markers(e: BridgeEntity): [string, string] | null {
  switch (e.type) {
    case "bold":
      return ["**", "**"];
    case "italic":
      return ["*", "*"];
    case "strike":
      return ["~~", "~~"];
    case "code":
      return ["`", "`"];
    case "pre":
      return [`\`\`\`${e.language ?? ""}\n`, "\n```"];
    case "link":
      return e.url ? ["[", `](${e.url})`] : null;
    default:
      return null;
  }
}

/** A text and its entities as common markdown. A span is drawn around its words: the
 *  blanks at its edges stay outside the markers, where CommonMark wants them. */
export function withMarkers(text: string, entities: BridgeEntity[]): string {
  const code = entities.filter((e) => e.type === "code" || e.type === "pre");
  const within = (e: BridgeEntity) =>
    code.some((c) => c !== e && c.offset <= e.offset && e.offset + e.length <= c.offset + c.length);
  const opens = new Map<number, string[]>();
  const closes = new Map<number, string[]>();
  const spans = entities
    .filter((e) => !within(e))
    .map((e) => {
      let start = e.offset;
      let end = Math.min(text.length, e.offset + e.length);
      if (e.type !== "pre" && e.type !== "code") {
        while (start < end && /\s/.test(text[start])) start++;
        while (end > start && /\s/.test(text[end - 1])) end--;
      }
      return { start, end, marks: markers(e) };
    })
    .filter((s): s is { start: number; end: number; marks: [string, string] } =>
      s.marks !== null && s.end > s.start
    )
    // the outer span opens first and closes last
    .sort((a, b) => a.start - b.start || b.end - a.end);
  for (const s of spans) {
    opens.set(s.start, [...(opens.get(s.start) ?? []), s.marks[0]]);
    closes.set(s.end, [s.marks[1], ...(closes.get(s.end) ?? [])]);
  }
  let out = "";
  for (let i = 0; i <= text.length; i++) {
    out += (closes.get(i) ?? []).join("") + (opens.get(i) ?? []).join("");
    if (i < text.length) out += text[i];
  }
  return out;
}
