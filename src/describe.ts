/**
 * describe.ts — one tool call, one line, for humans (DESIGN §9).
 *
 * A tool call is shown in four places — the approval card, the anchor's pending list, the
 * harness's narration of a late result, and the mirror's `[agent tool]` line — and until
 * now each of them wrote its own version (a JSON slice here, a hand-rolled `→ to` there).
 * So the rendering belongs to the TOOL, not to the consumer: `describeCall` is the one
 * function, and a tool that wants better than the default supplies its own `describe`
 * (`ExecTool.describe`, §9) instead of a consumer learning its name.
 *
 * The default is `name(k: v, …)`, with one refinement that removes most of the need for an
 * override: a call with a SINGLE string argument prints it bare — `bash(git status)`,
 * `aread(/etc/hosts)` — because for those tools the argument IS the call. No tool name
 * appears in this file's logic; `send` is the one built-in with a rendering of its own,
 * and what it adds is a NAME where the wire has an address.
 *
 * Two verbosities, because the consumers genuinely differ. The FULL form is for a reader
 * who is acting on the call itself — the approval card (approving is judging exactly what
 * will be said, and a 200-character JSON slice is the wrong thing to judge), the
 * principal's transcript, the compacted trace of what the agent did. The LINE form is for
 * the places a call stands among others inside one message, where every entry has to fit:
 * the anchor's pending list, the mirror's tool line.
 */

import type {
  ArtifactPreview,
  Carried,
  ContactsPart,
  Conversation,
  Event,
  Json,
  LocationPart,
  PermissionAsk,
  RoomPart,
  SendPreview,
  ToolCall,
} from "./types.ts";
import type { Reader } from "./store/log.ts";
import { sameAnchor } from "./store/connections.ts";
import { clipEnd } from "./exec/truncate.ts";
import { type Words, words } from "./i18n.ts";
import { textOf } from "./render.ts";
import { roomWords } from "./room.ts";

/** An addressed argument → who it reaches: the name a human knows them by, the address
 *  the call will actually land on, and the conversation's kind. Resolution needs a
 *  directory (the log, the window), so it is supplied by the caller; unresolved ⇒ the
 *  argument stands as written. */
export type Resolve = (addressed: string) => Landing | undefined;

export interface Landing {
  name: string;
  /** Empty for a room the call opens, which has none yet: `name` says who is in it. */
  address: string;
  kind?: Conversation["kind"];
}

/** Whether a person reads anything in the address: a number or a mailbox names someone,
 *  and tells two namesakes apart; a group's or a channel's is the platform's key alone, so
 *  the name is the whole of what a human can check. */
export function addressReads(kind?: Conversation["kind"]): boolean {
  return kind !== "group" && kind !== "channel";
}

/** The arguments that carry a wire address, and so are offered to `resolve`: `send(to:)` —
 *  the one a human weighs before approving — `search(in:/from:)`, which name the
 *  conversation searched and the voice searched for, `contact(who:)`, the person an
 *  address book entry is written for, and `publish(with:)`, a list of the conversations an
 *  artifact is for. An argument under any other key is prose and prints as written. */
const ADDRESSED = new Set(["to", "in", "from", "who", "with"]);

/** An addressed argument's addresses: the one it holds, or each of a list's. */
const addressesIn = (v: Json): string[] =>
  typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];

export interface DescribeOpts {
  resolve?: Resolve;
  /** Judgment form: no truncation, no elision — the card's and the transcript's. Default:
   *  one line. */
  full?: boolean;
  /** One line this wide, when not the default: the call's bound, and each argument's — a
   *  surface reads one call per line and has room for more of it than a terminal row. */
  width?: number;
  /** Renderings the tools themselves supplied (`ExecTool.describe`), by tool name. */
  tools?: Record<string, Describe>;
}

/** A tool's own rendering of its arguments — the inside of the parentheses. */
export type Describe = (input: Json, opts: DescribeOpts) => string;

const LINE = 120; // one rendered call
const VALUE = 60; // one argument inside it

/** `send(to: Vivian, text: hola)` — the tool's own rendering when it has one, else the
 *  default. The name and parentheses are this function's; everything inside is the tool's. */
export function describeCall(call: ToolCall, opts: DescribeOpts = {}): string {
  const own = opts.tools?.[call.name] ?? BUILTIN[call.name];
  const line = `${call.name}(${(own ?? generic)(call.input, opts)})`;
  const width = opts.width ?? LINE;
  return opts.full || line.length <= width ? line : `${clipEnd(line, width - 1)}…`;
}

/** The harness's own tools. `search`, like most, is served by the default. */
const BUILTIN: Record<string, Describe> = {
  send: (input, opts) => {
    const a = argsOf(input);
    const to = a.to === undefined ? "" : String(a.to);
    const bits = [`to: ${named("to", to, opts)}`];
    // whose name it goes out in, when the call says
    if (typeof a.connection === "string" && a.connection !== "") {
      bits.push(`connection: ${a.connection}`);
    }
    // what the send DOES, when it is not a plain create (§3) — the part a human weighs
    if (a.action !== undefined) bits.push(`action: ${a.action}`);
    if (a.react !== undefined) bits.push(`react: ${a.react}`);
    if (a.re !== undefined) bits.push(`re: ${a.re}`);
    if (typeof a.text === "string" && a.text !== "") bits.push(`text: ${value(a.text, opts)}`);
    const files = Array.isArray(a.files) ? a.files.length : 0;
    if (files > 0) bits.push(`files: ${files}`);
    const forwards = Array.isArray(a.forward) ? a.forward.length : 0;
    if (forwards > 0) bits.push(`forward: ${forwards}`);
    // the pin, as the approver would say it: its label when it has one, else the degrees
    const loc = a.location;
    if (loc && typeof loc === "object" && !Array.isArray(loc)) {
      const l = loc as Record<string, Json>;
      const label = typeof l.name === "string" && l.name ? l.name : `${l.latitude}, ${l.longitude}`;
      bits.push(`location: ${value(label, opts)}`);
    }
    // the cards by the names they show
    if (Array.isArray(a.contacts) && a.contacts.length > 0) {
      const names = a.contacts.map((c) =>
        c && typeof c === "object" && !Array.isArray(c) ? String(c.name) : String(c)
      );
      bits.push(`contacts: ${value(names.join(", "), opts)}`);
    }
    return bits.join(", ");
  },
};

/** `send(to: …)` → `**send**(to: …)` — the tool name in bold. Common markdown, like every
 *  harness line: the log speaks one flavour, and translating it to a surface's own dialect
 *  is the dispatcher's job. The REPL shows it raw, which is fine. */
export function boldName(call: string): string {
  return call.replace(/^([\w-]+)\(/, "**$1**(");
}

/** What an approval card asks about (§9), in a surface's tongue: the call with its
 *  ARGUMENTS, since approving is judging what will be said or run. A send is laid out in
 *  rows — where, what it answers, what it says — because the judgment is over the words as
 *  the other end will read them; a publish in rows too, who it is for and what its server
 *  reaches; any other call is its one line in full, and under it the account it goes through
 *  where the ask names one. How it is answered is the surface's to say: a line to type, or
 *  buttons of its own. */
export function describeAsk(ask: PermissionAsk, w: Words = words()): string {
  if (ask.send) return `**${ask.tool}**\n\n${describeSendCard(ask.send, w.card, ask.account)}`;
  if (ask.artifact) return `**${ask.tool}**\n\n${describeArtifactCard(ask.artifact, w.artifact)}`;
  const line = boldName(ask.detail);
  return ask.account ? `${line}\n\n**${w.card.account}**: ${ask.account}` : line;
}

/** The send CARD (§9): the one-line form says what was typed; this says what the person
 *  on the other end will get. The text keeps its line breaks — a payment block is twelve
 *  rows, and the judgment is over those rows — and what is not text is listed beside it,
 *  each file by what it is and its name, so a card never reads as text alone when files
 *  or a pin ride along. Every line it quotes says who wrote it and when. `account` is the
 *  ask's, a row where the agent has more than one. Labels are the surface's tongue; the
 *  values are the call's. */
export function describeSendCard(
  p: SendPreview,
  labels: SendCardLabels,
  account?: string,
): string {
  const { address, kind, agents } = p.conversation;
  // a first contact goes by the name its wire shows, like any conversation that has one
  const name = p.conversation.name ?? p.profile?.name;
  // an agent reads as one, whoever else wears its name
  const who = agents
    ? agents.map((a) => `${a} (${labels.agent})`).join(", ")
    : name
    ? landing({ name, address, kind })
    : address;
  // and by what they wrote about themselves there, the line under their name
  const about = p.profile?.about ? `\n_${p.profile.about}_` : "";
  const rows = [`**${labels.conversation}**: ${who}${about}`];
  if (account) rows.push(`**${labels.account}**: ${account}`);
  // what a thing is, in the surface's word: `[imagen]` ahead of its words or its name
  const tagged = (carries: Carried[] = [], words = "") =>
    [...carries.map((c) => `[${labels.carried[carriedWord(c)]}]`), words]
      .filter((s) => s !== "").join(" ");
  // who wrote a line and when, the way every quoted line reads
  const stamp = (l: { from?: string; at: string }) =>
    `(${[l.from, l.at].filter((s) => s !== undefined).join(", ")})`;
  if (p.last) {
    // the line is named for what the send does to it: an edit or a delete takes it over
    const label = p.action === "edit"
      ? labels.toEdit
      : p.action === "delete"
      ? labels.toDelete
      : p.re
      ? labels.message
      : labels.last;
    rows.push(`**${label}** ${stamp(p.last)}:\n${tagged(p.last.carries, p.last.text)}`);
  }
  // what a forward copies, a line per message as it reads, with who wrote it and when
  if (p.forward?.length) {
    const lines = p.forward.map((f) => `${tagged(f.carries, f.text)} ${stamp(f)}`);
    rows.push(`**${labels.forward}**:\n${lines.join("\n")}`);
  }
  if (p.subject) rows.push(`**${labels.subject}**: ${p.subject}`);
  if (p.react) {
    rows.push(`**${p.action === "remove" ? labels.unreact : labels.react}**: ${p.react}`);
  }
  // each file as it goes, what it is and its name, above the words that caption the first
  if (p.files?.length) {
    const lines = p.files.map((f) => tagged([f.kind], f.name));
    rows.push(`**${labels.files}**:\n${lines.join("\n")}`);
  }
  if (p.text) rows.push(`**${p.action === "edit" ? labels.newText : labels.reply}**:\n${p.text}`);
  const extras = [
    ...(p.location ? [`**${labels.location}**: ${p.location}`] : []),
    ...(p.contacts?.length ? [`**${labels.contacts}**: ${p.contacts.join(", ")}`] : []),
  ];
  if (extras.length) rows.push(extras.join(" · "));
  return rows.join("\n\n");
}

/** The publish CARD (§9): the artifact as it will go up, in rows. Who it is for reads the
 *  way the send card's conversation does, a person by name and number and a group by its
 *  name, a principal said so; what its server reaches and whether it loads native code is
 *  the part a person weighs. Labels are the surface's tongue; the values are the call's. */
export function describeArtifactCard(p: ArtifactPreview, labels: ArtifactCardLabels): string {
  const who = p.with.map((w) =>
    w.kind === "group"
      ? w.name
      : w.kind === "principal"
      ? `${w.name} (${w.address}, ${labels.principal})`
      : `${w.name} (${w.address})`
  );
  const rows = [
    `**${labels.artifact}**: "${p.title}" · ${labels.kinds[p.kind]}${
      p.again ? ` (${labels.again})` : ""
    }`,
    `**${labels.link}**: ${p.link}`,
    `**${labels.folder}**: ${p.folder}`,
    `**${labels.for}**: ${who.join(", ")}`,
  ];
  if (p.files > 0) rows.push(`**${labels.shows}**: ${labels.files(p.files, sizeWords(p.bytes))}`);
  if (p.server) {
    const bits = [
      "server.ts",
      p.server.hosts.length
        ? `${labels.reaches} ${p.server.hosts.join(", ")}`
        : labels.reachesNothing,
      ...(p.server.native ? [p.server.bubbled ? labels.nativeBubble : labels.nativeBare] : []),
    ];
    rows.push(`**${labels.server}**: ${bits.join(" · ")}`);
  }
  rows.push(`**${labels.until}**: ${p.until}`);
  return rows.join("\n");
}

/** A size as a person reads it. */
function sizeWords(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export interface ArtifactCardLabels {
  artifact: string;
  kinds: Record<ArtifactPreview["kind"], string>;
  again: string;
  link: string;
  folder: string;
  for: string;
  principal: string;
  shows: string;
  files: (n: number, size: string) => string;
  server: string;
  reaches: string;
  reachesNothing: string;
  nativeBare: string;
  nativeBubble: string;
  until: string;
}

export interface SendCardLabels {
  conversation: string;
  account: string;
  agent: string;
  last: string;
  message: string;
  toEdit: string;
  toDelete: string;
  subject: string;
  react: string;
  unreact: string;
  reply: string;
  newText: string;
  files: string;
  location: string;
  contacts: string;
  forward: string;
  carried: Record<CarriedWord, string>;
}

export type CarriedWord =
  | "image"
  | "audio"
  | "video"
  | "document"
  | "sticker"
  | "story"
  | "file"
  | "location"
  | "contact";

/** The word a person knows each carried thing by: Instagram's story shapes are all a
 *  story, and its generic attachments a file. */
const CARRIED: Record<Carried, CarriedWord> = {
  image: "image",
  audio: "audio",
  video: "video",
  document: "document",
  sticker: "sticker",
  file: "file",
  media: "file",
  story: "story",
  ig_story: "story",
  story_mention: "story",
  story_reply: "story",
  location: "location",
  contacts: "contact",
};

/** What a carried thing is called — the key a tongue's `carried` labels are read under,
 *  and itself the English word. */
export const carriedWord = (c: Carried): CarriedWord => CARRIED[c];

/** A message as one line, the way a principal's surface shows it: what it carried that is
 *  not words (`[audio]`, `[image]`, `[location]`) ahead of every word it has — text,
 *  captions, a pin's label, a card's name — a room's change in words, and a reaction as
 *  its glyph. A voice note's transcript is a row of its own, so it reads as the line that
 *  follows; an un-react says nothing. Empty ⇒ the row draws no line, here or in a recall. */
export function lineOf(e: Event): string {
  const things: string[] = [];
  const said = [textOf(e)];
  for (const p of e.parts ?? []) {
    if (p.type === "file") things.push(`[${carriedWord(p.kind)}]`);
    else if (p.type === "data" && p.kind === "location") {
      things.push(`[${carriedWord("location")}]`);
      const pin = (p as LocationPart).data;
      said.push(pin.name ?? pin.address ?? "");
    } else if (p.type === "data" && p.kind === "contacts") {
      things.push(`[${carriedWord("contacts")}]`);
      said.push(cardNames(p as ContactsPart));
    } else if (p.type === "data" && p.kind === "room") said.push(roomWords(p as RoomPart));
    else if (p.type === "data" && p.kind === "reaction" && e.payload?.action !== "remove") {
      const d = p.data as { unicode?: string; name?: string } | null;
      said.push(d?.unicode ?? d?.name ?? "");
    }
  }
  return [...things, ...said].filter((t) => t !== "").join(" ");
}

/** The names a contacts part's cards show, `Carlos, Ana`. A card that arrived from the wire
 *  may show none. */
export function cardNames(part: ContactsPart): string {
  const cards = Array.isArray(part.data) ? part.data : [];
  return cards.map((c) => c?.name?.formatted_name ?? "").filter((n) => n !== "").join(", ");
}

/** `k: v, k: v` over the arguments that carry something — except when there is exactly one
 *  string argument, which prints bare: for a one-argument tool the value IS the call, and
 *  `bash(git status)` reads the way a person would say it. */
function generic(input: Json, opts: DescribeOpts): string {
  const args = Object.entries(argsOf(input)).filter(([, v]) => carries(v));
  if (args.length === 1 && typeof args[0][1] === "string") {
    return value(named(args[0][0], args[0][1], opts), opts);
  }
  return args.map(([k, v]) => `${k}: ${value(named(k, v, opts), opts)}`).join(", ");
}

/** An addressed argument prints as the name a human knows it by — `in: Sprinters Friends`,
 *  not `in: 1203…@g.us`. The CARD adds the address where it reads (`addressReads`),
 *  because approving is choosing a person and two Verónicas read alike until the number is
 *  there; a glance (the tool trace, the pending line) is not deciding anything and keeps the
 *  name alone. Anything unresolved or unaddressed stands as written: a name nothing answers
 *  to is still what the model asked for. */
function named(key: string, v: Json, opts: DescribeOpts): Json {
  if (!ADDRESSED.has(key)) return v;
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
    return v.map((x) => named(key, x, opts) as string).join(", ");
  }
  if (typeof v !== "string") return v;
  const who = opts.resolve?.(v);
  if (who === undefined) return v;
  return opts.full ? landing(who) : who.name;
}

/** `Name (address)`, or the name alone where the address reads as nothing. */
export function landing(who: Landing): string {
  return who.address !== "" && addressReads(who.kind) ? `${who.name} (${who.address})` : who.name;
}

/** Where a call LANDS: each addressed argument that resolved, as `Name (address)` — the
 *  one fact the model's own words cannot carry, since it wrote a name and the wire takes an
 *  address. A surface that has already shown the call as written needs only this. */
export function landings(call: ToolCall, resolve: Resolve): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(argsOf(call.input))) {
    if (!ADDRESSED.has(k)) continue;
    for (const one of addressesIn(v)) {
      const who = resolve(one);
      if (who) out.push(landing(who));
    }
  }
  return out;
}

/** How far back a name is looked for — a conversation names itself within a page or two. */
const NAME_REACH = 200;

/** The directory `resolve` needs, built from the log: every address in `calls` looked up
 *  once and answered with the name its conversation goes by. Only an address is looked up:
 *  who a NAME means is the call's to settle (xi.ts `settle`), which asks the roster and the
 *  address books as well as the log, so a name stands here as written. An address nothing is
 *  known about stands as written too. */
export async function nameResolver(read: Reader["read"], calls: ToolCall[]): Promise<Resolve> {
  const shown = new Map<string, Landing>();
  for (const { input } of calls) {
    const asked = Object.entries(argsOf(input)).flatMap(([k, v]) =>
      ADDRESSED.has(k) ? addressesIn(v) : []
    );
    for (const v of asked) {
      if (v === "" || shown.has(v)) continue;
      const known = await landingAt(read, v);
      if (known) shown.set(v, known);
    }
  }
  return (value) => shown.get(value);
}

/** What the conversation at an address goes by, as the log's newest rows of it say; `on` the
 *  account named, when one is: one address may be somebody else's word on another. Undefined
 *  where no row names it. */
export async function landingAt(
  read: Reader["read"],
  address: string,
  on: { service?: string; connection?: string } = {},
): Promise<Landing | undefined> {
  const rows = (await read({ conversation: address, limit: NAME_REACH })).filter((r) =>
    isOn(r, on)
  );
  const name = nameIn(rows);
  return name ? { name, address, ...kindIn(rows) } : undefined;
}

/** Whether a row is on the account named: every row is, when none is. */
export function isOn(row: Event, on: { service?: string; connection?: string }): boolean {
  if (on.service === undefined || on.connection === undefined) return true;
  const { service, connection_address } = row.envelope;
  return service === on.service && sameAnchor(service, connection_address, on.connection);
}

function kindIn(rows: Event[]): Pick<Landing, "kind"> {
  const kind = rows.find((r) => r.envelope.conversation.kind)?.envelope.conversation.kind;
  return kind ? { kind } : {};
}

/** What a conversation goes by: its own name wins (a group's title); a direct chat carries
 *  none, so the other side's sender name is the name it is known by. The NEWEST naming
 *  row speaks: a name is what the wire says now, and an old one ("." once stood for
 *  someone's push name, live 2026-11-16) must not outlive its rename. */
function nameIn(rows: Event[]): string | undefined {
  return rows.findLast((r) => r.envelope.conversation.name)?.envelope.conversation.name ??
    (rows.some((r) => r.envelope.conversation.kind === "direct")
      ? rows.findLast((r) =>
        r.envelope.sender?.name && r.envelope.sender.address === r.envelope.conversation.address
      )?.envelope.sender?.name
      : undefined);
}

function argsOf(input: Json): Record<string, Json> {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? input as Record<string, Json>
    : {};
}

function carries(v: Json): boolean {
  return v !== null && v !== "" && !(Array.isArray(v) && v.length === 0);
}

/** One argument, flattened to a line and (unless this is the card) bounded. */
function value(v: Json, opts: DescribeOpts): string {
  const raw = typeof v === "string" ? v : JSON.stringify(v) ?? "";
  const flat = raw.replace(/\s+/g, " ").trim();
  const width = opts.width ?? VALUE;
  return opts.full || flat.length <= width ? flat : `${clipEnd(flat, width - 1)}…`;
}
