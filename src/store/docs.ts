/**
 * store/docs.ts — the Docs port (read side): substrate access to the doc cascade.
 *
 * The durable, human/agent-authored side of the substrate (DESIGN §8): instructions, skills,
 * memory, and tools (a builtin's words, an MCP registration), across three scopes:
 *
 *   system → shared → agent
 *
 * **One discovery rule, every scope**: walk the scope directory recursively; a file is a doc
 * iff it is `.md` AND opens with a `--- … ---` header — *a doc declares itself*. `kind` comes
 * from the header (`kind: instruction|skill|memory|tool`, default `memory`); folder
 * structure is pure convention, invisible to the code. This is what lets the agent scope BE
 * the agent's workspace (`agents/<name>/`): a cloned repo's READMEs have no frontmatter and
 * are ignored, while the agent's own frontmattered notes anywhere in its home are its docs.
 *
 * The **privileged** read path nu/render use in-process (the agent's own read/write goes via
 * the substrate primitive — `aread`/`sql`, §9). It stays close to dumb: it lists docs and,
 * per each doc's `load`, hands render the header alone or the whole document. render owns the
 * rest of the policy — build the skill/memory index from the headers, order (by kind, cascade
 * within kind), lay them out.
 *
 *   • `load: always`      → `list` returns `{ header, body }` (render inlines it: persona,
 *     core instructions).
 *   • `load: conditional` → the same while any conversation its `conversations` list names
 *     is in view (`DocContext.inView`), and the header alone while none is. Its `agents`
 *     list names the agents it is for: to an agent it leaves out, `list` holds no entry
 *     of the doc at all, so no index, search or notice built from the listing reaches it.
 *   • otherwise           → `{ header }` only, a pointer; the body is pulled on demand — by
 *     the agent via the substrate read, or by render via `read()`.
 *
 * A header is a row of the `docs` table (§8): the identity columns, `description`, `load`,
 * and the `handle` — the adapter's word for the doc, printed as-is by render and taken
 * as-is by the read the agent makes. Files adapter, rooted at the DATA ROOT (the §9 layout):
 *   <root>/system/**  ·  <root>/shared/**  ·  <root>/agents/<agentId>/**
 * A doc's `name` is its path relative to the scope dir, minus `.md` (so `instructions`, or a
 * foldered `skills/deploy`); its handle is the file's absolute path, the argument `aread`
 * takes wherever the shell stands — an attach puts it in the caller's directory, and a path
 * counted from anywhere else sends the model looking. The columns are the file's header,
 * read by `readHeader` and projected by `columnsOf`. Reads are fresh from disk
 * (multi-process, like the log). On the table (`doctable.ts` on SQLite, `pg/docs.ts` on
 * Postgres) this same port is SELECTs over `docs`, the columns projected from the row's
 * text by the same reader — a row with no header is likewise not listed — and the handle
 * is the row's key, `scope/name`.
 *
 * A header is Markdown that reads like YAML, written by people and agents as prose, so its
 * reader takes each line as written (`readHeader`). What it cannot read, and a column
 * whose value it does not know, are the header's `problems`: render shows them where the
 * doc's handle stands, so whoever wrote the header sees what it failed to say.
 */

import { resolve } from "node:path";
import { AGENT_NAME } from "../config.ts";
import type { AgentId } from "../types.ts";

export type DocScope = "system" | "shared" | "agent";
export type DocKind = "instruction" | "skill" | "memory" | "tool";
export type DocLoad = "always" | "lazy" | "conditional";

const KINDS: readonly string[] = ["instruction", "skill", "memory", "tool"];
const LOADS: readonly string[] = ["always", "lazy", "conditional"];

/** Workspace noise never scanned for docs (the agent scope is a working directory). */
const SKIP_DIRS = new Set([".git", "node_modules", ".out"]);

/** Locates one doc within a cascade. `name` is the scope-relative path without `.md`. */
export interface DocRef {
  scope: DocScope;
  kind: DocKind;
  name: string;
}

/** A doc's row: its identity, the columns render reads, and its handle. */
export interface DocHeader extends DocRef {
  /** The index line's word for the doc, when it has one. */
  description?: string;
  load: DocLoad;
  /** The conversations the doc is about: a search that finds the doc reads them, and a
   *  `conditional` doc loads while any one is in view. */
  conversations?: Where[];
  /** The agents a `conditional` doc is for: any other is listed nothing of it. Empty, it is
   *  for none; absent, for every agent. */
  agents?: AgentId[];
  /** The words the doc answers to: its index line shows them, and a search's `in` or
   *  `from` that one of them holds finds the doc. */
  keywords?: string[];
  /** A memory's size, its body's characters: what its budget figure counts, loaded or not. */
  chars?: number;
  /** What the header says that could not be read or is not known, each in words that say
   *  what to fix and what the doc does meanwhile: its heading and its index line show them. */
  problems?: string[];
  /** The adapter's address for the doc — what render prints and what the agent's own read
   *  takes, one string. Files: the file's absolute path. */
  handle: string;
}

/** A doc's header as read: each field, the text of its line or the items of its list, and
 *  the lines that are neither. */
export interface Header {
  fields: Record<string, string | string[]>;
  problems: string[];
}

/** A conversation as a doc names it: its service and its address there, written
 *  `service:address` in the header and split at the first colon, since a service name never
 *  holds one. */
export interface Where {
  service: string;
  address: string;
}

/** What `list` hands render: the header always, the body when the doc loads (or after read). */
export interface DocEntry {
  header: DocHeader;
  body?: string;
  /** The names the doc's party wore in the log that the doc does not say (`worn.ts`): the
   *  harness's, never the doc's own, so its heading and index line show them as `also`. */
  names?: string[];
}

/** The agent a cascade is resolved for, and the conversations its session has in view. */
export interface DocContext {
  agent: AgentId;
  inView?: readonly Where[];
}

export interface Docs {
  /** Every doc in the cascade the context's agent sees — header always, body inlined for a
   *  doc that loads. A conditional doc with none of its conversations in view is a pointer,
   *  and one whose `agents` leaves the agent out is not listed. */
  list(ctx: DocContext): Promise<DocEntry[]>;
  /** Pull one doc's body on demand (for a pointer), or null if it's gone. */
  read(ctx: DocContext, ref: DocRef): Promise<string | null>;
  /** What the handles are: absolute paths the shell's `aread` opens, or
   *  the table's keys its `read` call opens. Absent (a test's stub): files. */
  on?: "filesystem" | "database";
}

/** The binaries' contracts (`bin/afs.ts`), as the agent calls them on the table. Each
 *  answers the line the binary prints, or throws what it would report. */
export interface DocCalls {
  read(handle: string, offset?: number, limit?: number, maxBytes?: number): Promise<string>;
  write(handle: string, content: string): Promise<string>;
  edit(handle: string, spec: string): Promise<string>;
}

/** The docs on a table, either engine's: the read port, the agent's reach and the seeds'
 *  bed. A row's key is `(scope, owner, name)`; the owner is the agent's id, and empty for
 *  the two scopes the org shares. */
export interface DocTable extends Docs {
  /** The agent's reach: its calls, bounded to what `ctx` may see and write. */
  as(ctx: DocContext): DocCalls;
  /** Lay a row where none is. Answers whether it wrote. */
  lay(scope: DocScope, owner: string, name: string, text: string): Promise<boolean>;
  /** One row's whole text, or null where none is. */
  text(scope: DocScope, owner: string, name: string): Promise<string | null>;
  /** Replace one row's text with `to` while it is still `from`. Answers whether it wrote. */
  swap(scope: DocScope, owner: string, name: string, from: string, to: string): Promise<boolean>;
  /** Take one row out. Answers whether there was one. */
  drop(scope: DocScope, owner: string, name: string): Promise<boolean>;
  close(): Promise<void>;
}

/** Open a filesystem-backed Docs read port rooted at the org data root. */
export function openFileDocs(root: string): Docs {
  return {
    on: "filesystem",
    async list(ctx: DocContext): Promise<DocEntry[]> {
      const out: DocEntry[] = [];
      for (const [scope, dir] of scopeDirs(root, ctx)) {
        for (const name of await markdownUnder(dir)) {
          const path = resolve(`${dir}/${name}.md`);
          const frontmatter = await readFrontmatter(path);
          if (frontmatter === null) continue; // no frontmatter ⇒ not a doc (workspace file)
          const columns = columnsOf(frontmatter);
          const body = columns.load !== "lazy" || columns.kind === "memory"
            ? stripFrontmatter(await Deno.readTextFile(path))
            : undefined;
          const entry = entryOf({ scope, name, ...columns, handle: path }, body, ctx);
          if (entry) out.push(entry);
        }
      }
      return out;
    },

    async read(ctx: DocContext, ref: DocRef): Promise<string | null> {
      try {
        return stripFrontmatter(
          await Deno.readTextFile(`${scopeDir(root, ref.scope, ctx)}/${ref.name}.md`),
        );
      } catch (err) {
        if (err instanceof Deno.errors.NotFound) return null;
        throw err;
      }
    },
  };
}

/** The header columns a doc declares: `kind` (unknown or absent ⇒ `memory`), `load`
 *  (`always`; `conditional` when it names `conversations` to load with, `agents` it is for,
 *  or both; else `lazy`), a non-empty `description`, its `keywords`, its `conversations`,
 *  and its `agents` when it is conditional; and the header's problems, the reader's and
 *  each value these columns do not know. An `agents` field a conditional doc writes
 *  restricts it whatever it holds: a list with no agent's name in it is a doc for none. */
export function columnsOf(
  header: Header,
): Pick<
  DocHeader,
  "kind" | "load" | "description" | "keywords" | "conversations" | "agents" | "problems"
> {
  const { fields } = header;
  const problems = [...header.problems];
  const kind = textOf(fields.kind);
  const said = textOf(fields.load);
  const description = textOf(fields.description);
  const conversations = listOf(fields.conversations).flatMap((c) => {
    const at = c.indexOf(":");
    if (at > 0 && at < c.length - 1) {
      return [{ service: c.slice(0, at).trim(), address: c.slice(at + 1).trim() }];
    }
    problems.push(`conversation "${c}" is not service:address; left out`);
    return [];
  });
  const keywords = listOf(fields.keywords);
  const scoped = said === "conditional" && fields.agents !== undefined;
  const agents = scoped
    ? [...new Set(listOf(fields.agents))].filter((a) => {
      if (AGENT_NAME.test(a)) return true;
      problems.push(
        `agent "${a}" is not an agent's name (lowercase letters, digits and dashes, ` +
          `starting with a letter); left out`,
      );
      return false;
    })
    : undefined;
  if (kind && !KINDS.includes(kind)) {
    problems.push(`kind "${kind}" is not instruction, skill, memory or tool; counts as a memory`);
  }
  if (said === "conditional" && conversations.length === 0 && !agents) {
    problems.push(`load "conditional" names no conversations or agents; loads lazily`);
  } else if (said && !LOADS.includes(said)) {
    problems.push(`load "${said}" is not always, lazy or conditional; loads lazily`);
  }
  if (agents?.length === 0) problems.push(`agents names no agent; no agent sees the doc`);
  if (fields.agents !== undefined && !scoped) {
    problems.push(`agents counts only with load "conditional"; ignored`);
  }
  const load = said === "always"
    ? "always"
    : said === "conditional" && (conversations.length > 0 || agents)
    ? "conditional"
    : "lazy";
  return {
    kind: kind && KINDS.includes(kind) ? kind as DocKind : "memory",
    load,
    ...(description ? { description } : {}),
    ...(keywords.length > 0 ? { keywords } : {}),
    ...(conversations.length > 0 ? { conversations } : {}),
    ...(agents ? { agents } : {}),
    ...(problems.length > 0 ? { problems } : {}),
  };
}

/** A field's text: its line as written, one pair of quotes around it dropped. A list has
 *  none. */
function textOf(v: string | string[] | undefined): string | undefined {
  return typeof v === "string" ? unquote(v) : undefined;
}

/** A header list as strings: its `- ` items, a `[a, b]` line or a bare `a, b` line, each
 *  item trimmed, unquoted, and the empty ones dropped. An item that opens with a quote
 *  runs to its closing quote, commas and all. */
function listOf(v: string | string[] | undefined): string[] {
  const items = Array.isArray(v) ? v : v === undefined ? [] : itemsOf(v);
  return items.flatMap((i) => {
    const s = unquote(i.trim()).trim();
    return s ? [s] : [];
  });
}

/** A list line's items, split at its commas: the brackets around it dropped, and a comma
 *  inside an item that opens with a quote kept. */
function itemsOf(line: string): string[] {
  const t = line.trim();
  const inner = t.startsWith("[") && t.endsWith("]") ? t.slice(1, -1) : t;
  const items: string[] = [];
  let item = "";
  let quote: string | undefined;
  for (const ch of inner) {
    if (quote) {
      if (ch === quote) quote = undefined;
      item += ch;
    } else if ((ch === '"' || ch === "'") && item.trim() === "") {
      quote = ch;
      item += ch;
    } else if (ch === ",") {
      items.push(item);
      item = "";
    } else {
      item += ch;
    }
  }
  items.push(item);
  return items;
}

/** A value with one pair of matching quotes around it, as its words: `\"` and `\\` inside
 *  double quotes, and `''` inside single ones, are the character they stand for. */
function unquote(s: string): string {
  if (s.length < 2 || s[0] !== s.at(-1)) return s;
  if (s[0] === '"') return s.slice(1, -1).replace(/\\(["\\])/g, "$1");
  if (s[0] === "'") return s.slice(1, -1).replaceAll("''", "'");
  return s;
}

/** A listed doc from its header and its body, every adapter's: the body rides along when
 *  the doc loads, and a memory's size is counted whether it loads or not. A conditional
 *  doc is nothing to an agent its `agents` leaves out (`undefined`, which the adapter
 *  leaves out of the listing); to any other it loads while one of its conversations is in
 *  view, or always when it names none, and is a pointer otherwise. */
export function entryOf(
  header: DocHeader,
  body: string | undefined,
  ctx: DocContext,
): DocEntry | undefined {
  if (!seenBy(header, ctx)) return undefined;
  const sized = header.kind === "memory" && body !== undefined
    ? { ...header, chars: [...body].length }
    : header;
  return header.load === "lazy" || !inView(header, ctx)
    ? { header: sized }
    : { header: sized, body };
}

/** Whether the context's agent sees a doc at all: every doc but a conditional one whose
 *  `agents` does not name it. */
function seenBy(columns: Pick<DocHeader, "load" | "agents">, ctx: DocContext): boolean {
  return columns.load !== "conditional" || columns.agents === undefined ||
    columns.agents.includes(ctx.agent);
}

/** Whether a doc stands in view of the context: every doc but a conditional one that names
 *  conversations, all of them out of it. */
export function inView(
  columns: Pick<DocHeader, "load" | "conversations">,
  ctx: DocContext,
): boolean {
  const named = columns.conversations;
  return columns.load !== "conditional" || named === undefined ||
    (ctx.inView ?? []).some((w) =>
      named.some((c) => c.service === w.service && c.address === w.address)
    );
}

/** A doc's header, read from its whole text: `null` when it opens with no block. */
export function frontmatterOf(text: string): Header | null {
  const block = blockOf(text);
  return block === null ? null : readHeader(block);
}

/** The scope directories to walk, in cascade order. */
function scopeDirs(root: string, ctx: DocContext): [DocScope, string][] {
  return (["system", "shared", "agent"] as DocScope[]).map((s) => [s, scopeDir(root, s, ctx)]);
}

function scopeDir(root: string, scope: DocScope, ctx: DocContext): string {
  return scope === "agent" ? `${root}/agents/${ctx.agent}` : `${root}/${scope}`;
}

/** Sorted scope-relative `.md` names (no extension), walked recursively; [] if `dir` is
 *  absent. Skips workspace noise dirs. A symlinked doc or folder is a doc or folder: a
 *  cascade is a place, and what stands in that place is what counts — a linked seed doc
 *  the same as a copied one. */
async function markdownUnder(dir: string, prefix = ""): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      // readDir describes the LINK, which is neither file nor directory; the target is
      // what it stands for, and a dangling one stands for nothing
      const what = entry.isSymlink ? await targetOf(`${dir}/${entry.name}`) : entry;
      if (what.isFile && entry.name.endsWith(".md")) {
        names.push(`${prefix}${entry.name.slice(0, -3)}`);
      } else if (what.isDirectory && !SKIP_DIRS.has(entry.name)) {
        names.push(...await markdownUnder(`${dir}/${entry.name}`, `${prefix}${entry.name}/`));
      }
    }
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return [];
    throw err;
  }
  return names.sort();
}

/** What a link points at — nothing, when it points nowhere. */
async function targetOf(path: string): Promise<{ isFile: boolean; isDirectory: boolean }> {
  try {
    return await Deno.stat(path); // follows the link
  } catch {
    return { isFile: false, isDirectory: false };
  }
}

/** Read a doc's header, reading the file only up to the closing `---`.
 *  `null` when the file has NO header block (⇒ not a doc). */
async function readFrontmatter(path: string): Promise<Header | null> {
  const block = await readHead(path);
  return block === null ? null : readHeader(block);
}

/** A header block's fields. A line at the margin opens a field, `key: value`, and the
 *  value is the rest of the line as written: a colon, a `#` or a quote inside it is text.
 *  An indented line continues the field above it, joined with a space; a line opening `- `
 *  under a field with no value of its own is an item of that field's list. Blank lines and
 *  lines opening `#` say nothing. Any other line is a problem, named by its line in the
 *  file, and the header never fails whole: every field it could read stands. */
export function readHeader(block: string): Header {
  const fields: Record<string, string | string[]> = {};
  const problems: string[] = [];
  let key: string | undefined;
  block.split("\n").forEach((raw, i) => {
    const line = raw.trimEnd();
    const text = line.trimStart();
    if (text === "" || text.startsWith("#")) return;
    const n = i + 2; // the file's line: the opening `---` is the first
    const field = /^([A-Za-z_][\w-]*)\s*:(.*)$/.exec(line);
    if (field) {
      key = field[1];
      if (key in fields) problems.push(`"${key}" is set twice; line ${n} counts`);
      fields[key] = field[2].trim();
      return;
    }
    const value = key === undefined ? undefined : fields[key];
    const item = /^-(?:\s+(.*))?$/.exec(text);
    if (key !== undefined && item && (Array.isArray(value) || value === "")) {
      fields[key] = [...(Array.isArray(value) ? value : []), item[1] ?? ""];
      return;
    }
    if (key !== undefined && value !== undefined && line !== text) {
      fields[key] = Array.isArray(value)
        ? [...value.slice(0, -1), `${value.at(-1)} ${text}`]
        : value
        ? `${value} ${text}`
        : text;
      return;
    }
    problems.push(`line ${n} is not "key: value"`);
  });
  return { fields, problems };
}

/** A text's leading `--- … ---` block (content only), or null when it opens with none. */
function blockOf(text: string): string | null {
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return null;
  const end = text.indexOf("\n---", 3);
  return end === -1 ? null : text.slice(text.indexOf("\n") + 1, end).replaceAll("\r", "");
}

/** Read a file's leading `--- … ---` block (content only), stopping at the closing delimiter. */
async function readHead(path: string): Promise<string | null> {
  let file: Deno.FsFile;
  try {
    file = await Deno.open(path, { read: true });
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return null;
    throw err;
  }
  try {
    const decoder = new TextDecoder();
    const chunk = new Uint8Array(4096);
    let text = "";
    let n: number | null;
    while ((n = await file.read(chunk)) !== null) {
      text += decoder.decode(chunk.subarray(0, n), { stream: true });
      if (text.length >= 4 && !text.startsWith("---\n") && !text.startsWith("---\r\n")) return null;
      const end = text.indexOf("\n---", 3);
      if (end !== -1) return text.slice(text.indexOf("\n") + 1, end).replaceAll("\r", "");
      if (text.length > 65536) return null; // opened but never closed — give up
    }
    return null;
  } finally {
    file.close();
  }
}

/** Drop a leading `--- … ---` frontmatter block, returning the body. */
export function stripFrontmatter(text: string): string {
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return text;
  const end = text.indexOf("\n---", 3);
  if (end === -1) return text;
  return text.slice(end + 4).replace(/^\r?\n/, "");
}
