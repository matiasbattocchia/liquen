/**
 * nu.ts — the turn (DESIGN §2): one think, assembled and stamped. Touches no log.
 *
 * **xi owns the log on both sides** — it reads (the window, `search`, gate/barrier queries)
 * and it is the only publisher. nu never sees a `Log`: it's handed the window and docs xi
 * already read, runs render → mu (with slow retries), stamps the emissions into events, and
 * RETURNS them for xi to publish. Its only impurities are the injected model call and
 * id/clock minting — no substrate.
 *
 * The purity gradient: mu (one model call) ⊂ nu (render → mu → stamp) ⊂ xi (all log I/O +
 * policy) ⊂ main (the process).
 */

import type Anthropic from "@anthropic-ai/sdk";
import type {
  AgentId,
  BinDir,
  CallFailure,
  Draft,
  Emit,
  Event,
  EventId,
  Extra,
  MessageEvent,
  Session,
  SessionId,
  ThinkingEvent,
  ToolUseEvent,
} from "./types.ts";
import type { DocEntry } from "./store/docs.ts";
import type { MediaBlock } from "./store/media.ts";
import { newId, timeOf } from "./store/id.ts";
import { LOCAL_CONNECTION, sessionAddress } from "./session.ts";
import { buildSummary, pinnedCut } from "./compact.ts";
import type { CacheKind } from "./transport/mod.ts";
import {
  anchorDue,
  anchorText,
  type Archive,
  type BeforePool,
  type Env,
  type Member,
  prefixDue,
  render,
  type RenderInput,
  type Roster,
  SILENCE,
  type Surface,
  systemOf,
  systemSections,
} from "./render.ts";
import {
  type Effort,
  type ModelTransport,
  mu,
  retryable,
  type Source,
  type StepInput,
  type StepResult,
} from "./mu.ts";

/** Re-exported so the layer above talks to nu, not past it (main → xi → nu → mu). */
export type { ModelTransport };

/** Slow OUTER retries for a failed model step, after the SDK client's own (Anthropic's: 2×,
 *  backoff + jitter, honoring retry-after on 429/5xx; Google's Interactions client, on a
 *  429: 4× more, 8 s apart, measured). This layer covers persistent
 *  failure — API weather, the same for every deployment — so it is a constant, not a knob
 *  (§9). The sleeps are wall time a turn spends holding its lease, which the heartbeat
 *  covers. */
export const RETRY_DELAYS_MS = [5_000, 20_000];

/** The most attachments one step's request leaves out before its refusal stands: each is a
 *  request the provider refuses (and bills nothing for) before the next is drawn. */
const MAX_REFUSED = 8;

/** The attachment a refusal names, as the uri it was drawn from. The provider says which
 *  block it could not read by its place in the request (`messages.38.content.5.pdf.source
 *  .base64.data: The PDF specified was not valid.`; a tool result's own content one level
 *  deeper), and the block's bytes are the ones the media table holds for one uri. Null
 *  when the error names no image or document block, or one that came from no file. */
export function refusedMedia(
  error: string,
  messages: Anthropic.MessageParam[],
  media: ReadonlyMap<string, MediaBlock> | undefined,
): string | null {
  const at = /messages\.(\d+)((?:\.content\.\d+)+)\.(?:image|pdf|document)\.source\b/.exec(error);
  if (!at) return null;
  let node: unknown = messages[Number(at[1])];
  for (const i of at[2].split(".content.").slice(1)) {
    const content = (node as { content?: unknown } | undefined)?.content;
    node = Array.isArray(content) ? content[Number(i)] : undefined;
  }
  const block = node as
    | { type?: string; source?: { type?: string; data?: string; url?: string } }
    | undefined;
  if (block?.type !== "image" && block?.type !== "document") return null;
  const source = block.source;
  if (source?.type === "url") return source.url ?? null;
  if (source?.type !== "base64") return null;
  for (const [uri, b] of media ?? []) if (b.data === source.data) return uri;
  return null;
}

export interface TurnConfig {
  agentId: AgentId;
  sessionId: SessionId; // the pair IS the anchor: the session's conversation derives from it (§4)
  model: string;
  maxTokens: number;
  effort?: Effort;
  /** IANA timezone every rendered stamp formats through (org config; §5). Unset ⇒ the
   *  deployment's own zone. Stored `ts` stays UTC — that one is a sort key (§3). */
  timezone?: string;
  /** The org's locale — stated to the model in the prefix's env section (§5); render itself
   *  is English. */
  locale?: string;
  /** The name the agent goes by — the principal's own, declared in `agents.<id>.identity`.
   *  Stated in the env section beside the id. */
  name?: string;
  /** The principal's handles, from the same declaration — a message from one is the
   *  principal's word, and a `send` at one is refused. */
  email?: string;
  phone?: string;
  /** The agent's own folder, absolute — the shell's starting cwd, the root a relative
   *  attachment resolves from, the tree its docs live in (§9). Stated in the env section. */
  home?: string;
  /** Slow OUTER retries for mu failures — `RETRY_DELAYS_MS` unless a caller says otherwise
   *  (a test runs them at zero). */
  retryDelaysMs?: number[];
  compactAt?: number; // est. tokens before a checkpoint runs, between turns (§5; default 50K)
  keepRecent?: number; // est. tokens left uncovered by a checkpoint (default ~20K)
  /** How the provider's cache reads a request back (transport/mod.ts `CacheKind`); unset ⇒
   *  `marked`. It decides how far a checkpoint's request runs (compact.ts `whole`). */
  cache?: CacheKind;
}

export interface TurnInput {
  events: Event[]; // the window xi read
  docs: DocEntry[]; // the cascade xi listed
  /** What the docs' handles open with: the shell's `aread` on files, the `read` tool on
   *  the table (§9). Absent: files. */
  docsOn?: "filesystem" | "database";
  /** The programs the org's folder puts on PATH — the prefix's `# Programs` (§5). Absent:
   *  no shell. */
  bins?: BinDir[];
  tools: Anthropic.Tool[]; // the registry's specs
  config: TurnConfig;
  /** The surfaces the agent speaks through — the prefix's `## Connections` (§5). Stable
   *  between grants, so it sits with the cached prefix; xi reads the map. */
  surfaces?: Surface[];
  /** The org around this agent, split by who steers it — the prefix's `## Principals` and
   *  `## Agents` (§5). xi reads the registry. */
  principals?: Member[];
  members?: Member[];
  /** The media kinds a processor makes readable — the prefix's `## Processors` (§5),
   *  which tells the model to wait for the words rather than open the file. */
  processors?: string[];
  ambient?: string[]; // volatile env lines for the anchor block (§5) — xi composes them
  /** What the request is made of, by input (inputs.ts) — present when it differs from the
   *  session's last stamp, and then stamped on the step's first row. */
  inputs?: Record<string, string>;
  /** Lazy source for the checkpoint instruction (the `system/compaction` doc) —
   *  xi resolves the I/O, nu only calls it when a checkpoint actually runs (§5). Null ⇒ the
   *  doc is gone, and the checkpoint fails as one that could not be written. */
  compactPrompt: () => Promise<string | null>;
  /** The trailing-region attachments' bytes, by uri (§5) — what xi fetched through the
   *  media port for the uris render asked for (`wantedMedia`). */
  media?: ReadonlyMap<string, MediaBlock>;
  /** Each room's past below the checkpoint's floor, for its `<before>` (§5): xi reads it. */
  before?: BeforePool;
  /** The floor xi read a window with no checkpoint from (`AgentConfig.since`). */
  floor?: string;
  /** Who is one of us (§4, §5): names and principals, read off the registry by xi. */
  roster?: Roster;
  /** The account behind each surface, by address — the name the service shows for it,
   *  read off the connection rows by xi; `<conn name>` (§5). */
  connections?: Record<string, string>;
  /** The turn's interrupt (§2): fired by the principal's cancel while the call is in
   *  flight — the request is cut, unretried, and the turn writes nothing: the principal's
   *  `control` row is what closes it. */
  signal?: AbortSignal;
}

/** nu's output IS events (the symmetry: events in → events out). The turn's outcome is not a
 *  separate channel — it rides on the last event's `meta.stop`, where `decide` reads it. */
export type TurnOutput = Draft<Event>[];

/** What one invocation shares between its two possible turns — a think or a checkpoint,
 *  never both (§5): the session and its room, the turn id its one call is metered under,
 *  the retry ladder, and the prefix the call reads. */
function turnOf(input: TurnInput, transport: ModelTransport) {
  const { config } = input;
  const session: Session = {
    id: config.sessionId,
    agentId: config.agentId,
    conversation: sessionAddress(config.agentId, config.sessionId),
  };
  const source = (now: string): Source => ({
    since: oldestOf(input) ?? now,
    ...(input.media?.size ? { media: input.media } : {}),
    drawn: {
      session: config.sessionId,
      ...(input.events.length ? { through: input.events.at(-1)!.id } : {}),
      ...(input.floor ? { floor: input.floor } : {}),
      now,
      zone: config.timezone,
      ambient: input.ambient,
      roster: input.roster,
      connections: input.connections,
      compactAt: config.compactAt,
      keepRecent: config.keepRecent,
    } satisfies Drawn,
  });
  // one session, one place: thinking, calls and the closing message all land in the
  // conversation the session speaks in (§4) — the internal ones are simply not delivered.
  const here = {
    service: "local" as const,
    connection_address: LOCAL_CONNECTION,
    conversation: { address: session.conversation },
  };

  // The turn's id, minted BEFORE the call rather than after it: the metered transport stamps
  // it on the spend row, so a usage row joins to the events it paid for (§2). One id per
  // invocation is exact — a checkpoint and a think are the same one model call, never both.
  const turnId = newId();

  // One model call, attempted one way: the slow ladder over weather (the SDK client has
  // already made its own fast attempts), stopping the moment the principal's cancel lands —
  // a cut call is theirs, not the weather's. Whoever needs a call takes this, so a
  // checkpoint is tried exactly as a think is.
  const delays = config.retryDelaysMs ?? RETRY_DELAYS_MS;
  const weathered = async (
    step: StepInput,
    stream?: Emit,
  ): Promise<StepResult & { tries: number }> => {
    let res: StepResult = { ok: false, error: "not attempted" };
    let tries = 0;
    for (let i = 0; i <= delays.length; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, delays[i - 1]));
      res = await mu(step, transport, stream);
      tries = i + 1;
      if (input.signal?.aborted || res.ok || !retryable(res.status, res.error)) break;
    }
    return { ...res, tries };
  };
  // A refusal that names one of the request's attachments (a file whose bytes the provider
  // cannot read) is refused at every step that carries it: the request is drawn again
  // without it (`redraw`) and sent again, and the files left out come back as `unreadable`
  // for the step to record, so no later request carries them.
  const attempt = async (
    step: StepInput,
    stream?: Emit,
    redraw?: (unreadable: ReadonlySet<string>) => Anthropic.MessageParam[],
  ): Promise<StepResult & { tries: number; unreadable?: string[] }> => {
    const refused = new Set<string>();
    let current = step;
    let tries = 0;
    for (;;) {
      const res = await weathered(current, stream);
      tries += res.tries;
      const uri = !res.ok && !input.signal?.aborted && redraw && refused.size < MAX_REFUSED
        ? refusedMedia(res.error, current.messages, input.media)
        : null;
      if (uri === null || refused.has(uri)) {
        return { ...res, tries, ...(refused.size ? { unreadable: [...refused] } : {}) };
      }
      refused.add(uri);
      const { source: from } = current;
      current = {
        ...current,
        messages: redraw!(refused),
        ...(from
          ? { source: { ...from, drawn: { ...from.drawn, unreadable: [...refused] } } }
          : {}),
      };
    }
  };

  // the prefix the think reads: a checkpoint writes against it too, so what the agent's
  // instructions and memories already say stays out of the record
  const env: Env = {
    self: config.agentId,
    name: config.name,
    email: config.email,
    phone: config.phone,
    home: config.home,
    timezone: config.timezone,
    locale: config.locale,
    principals: input.principals,
    agents: input.members,
    connections: input.surfaces,
    processors: input.processors,
    docs: input.docsOn,
    bins: input.bins,
  };

  return { session, here, turnId, attempt, env, source };
}

/** What a request was drawn from beside the log's rows, its own system and its own tools:
 *  with those, what draws it again (`rebuilt.ts`). Names the session and the window's two
 *  ends, and holds what was live when it was read. */
export interface Drawn {
  session: string;
  /** The last event the window held. */
  through?: EventId;
  /** The floor a window with no checkpoint opens on (`AgentConfig.since`). */
  floor?: string;
  now: string;
  zone?: string;
  ambient?: string[];
  roster?: Roster;
  connections?: Record<string, string>;
  compactAt?: number;
  keepRecent?: number;
  /** The files left out after the provider refused them in this same step. */
  unreadable?: string[];
}

/** The moment of the oldest line this turn reads: the later of its event time and its landing,
 *  which is what the retention counts a row from (store/retention.ts). A row already expired
 *  holds no words to date. */
function oldestOf({ events, before }: TurnInput): string | undefined {
  let oldest = Infinity;
  for (
    const e of [...events, ...before?.rows ?? [], ...before?.refs ?? [], ...before?.home ?? []]
  ) {
    if (e.status?.expired_at) continue;
    oldest = Math.min(oldest, Math.max(Date.parse(e.ts), timeOf(e.id)));
  }
  return Number.isFinite(oldest) ? new Date(oldest).toISOString() : undefined;
}

/** What render reads for this invocation — the think's request, and the checkpoint's: the
 *  checkpoint's window is laid out exactly as the next think's would be (§5). */
function renderInput(
  input: TurnInput,
  session: Session,
  env: Env,
  now: string,
  unreadable?: ReadonlySet<string>,
): RenderInput {
  return {
    events: input.events,
    docs: input.docs,
    session,
    now,
    zone: input.config.timezone,
    env,
    ambient: input.ambient,
    media: input.media,
    ...(unreadable ? { unreadable } : {}),
    before: input.before,
    roster: input.roster,
    connections: input.connections,
    offered: new Set(input.tools.map((t) => t.name)),
    compactAt: input.config.compactAt,
    cut: pinnedCut(input.events, session, input.config.compactAt, input.config.keepRecent),
  };
}

/** The maintenance turn (§5): a checkpoint over the window, or nothing. Run by xi in an
 *  idle gap — after a turn ended, never while one runs: a summary lands at the head of the
 *  window, under every thinking block a running turn would replay. Input never waits for
 *  it: `decide` asks for this only when nothing else is owed. The summary's own insert
 *  wakes the next look, which finds the visible window light and idles — or, after an
 *  overflow ended a turn, finds its input still owed and thinks over the record. An empty
 *  result is a window that turned out to need nothing (the span is decided from the same
 *  window xi decided on, so that is a race with nobody). A checkpoint that cannot be
 *  written comes back as an error event, unstamped, and is made again as `decide` says. Its words
 *  stream as their own kind — a checkpoint is neither the model reasoning nor the model
 *  answering, and a surface can only fold away what it can name. */
export async function checkpoint(
  input: TurnInput,
  transport: ModelTransport,
  emit?: Emit,
): Promise<TurnOutput> {
  const { config } = input;
  const { session, turnId, attempt, env, source } = turnOf(input, transport);
  const now = new Date().toISOString();
  const draw = (archive: Archive, unreadable?: ReadonlySet<string>) =>
    render({ ...renderInput(input, session, env, now, unreadable), archive }).messages;
  // the span the record's request is drawn over, kept so a refused attachment can be left
  // out of that same request
  let drawn: Archive | undefined;
  let unreadable: string[] | undefined;
  const summary = await buildSummary({
    system: systemOf({ events: input.events, docs: input.docs, env }),
    tools: input.tools,
    window: (archive) => draw(drawn = archive),
    events: input.events,
    session,
    model: config.model,
    effort: config.effort,
    compactAt: config.compactAt,
    keepRecent: config.keepRecent,
    maxTokens: config.maxTokens,
    ...(config.cache ? { cache: config.cache } : {}),
    prompt: input.compactPrompt,
    turnId,
    signal: input.signal,
  }, async (step) => {
    const res = await attempt(
      { ...step, kind: "checkpoint", source: source(now) },
      emit && ((d) => emit(d.kind === "text" ? { ...d, kind: "checkpoint" } : d)),
      drawn && ((u) => draw(drawn!, u)),
    );
    unreadable = res.unreadable;
    return res;
  });
  if (input.signal?.aborted) return []; // the cancel cut the checkpoint: it stands for itself
  if (!summary) return [];
  // the files left out, on what the checkpoint wrote, record or failure: the window holds
  // it as long as it holds a line carrying one of them
  return [unreadable ? { ...summary, extra: { ...summary.extra, unreadable } } : summary];
}

/** Run one turn: render → mu (retrying) → stamp. Never throws; failure returns an error event. */
export async function nu(
  input: TurnInput,
  transport: ModelTransport,
  emit?: Emit,
): Promise<TurnOutput> {
  const { config } = input;
  const self = { id: config.agentId, session_id: config.sessionId };
  const { session, here, turnId, attempt, env, source } = turnOf(input, transport);
  const ts = () => new Date().toISOString();
  // what the request this error ends read through: the same horizon a step records (§5)
  const horizon = input.events.at(-1)?.id;
  const errorEvent = (error: string, failed?: CallFailure): Draft<Event> => ({
    ts: ts(),
    type: "error",
    envelope: here, // harness-authored: no `agent` (§3)
    // the model call itself failed, past its retries: the provider's error, not the harness's
    parts: [{
      type: "data",
      kind: "error",
      data: { error, origin: "model", ...(failed ? { failed } : {}) },
    }],
    ...(horizon ? { extra: { consumed: horizon } } : {}),
  });

  const now = ts();
  const rendered = render(renderInput(input, session, env, now));

  const res = await attempt(
    {
      ...rendered,
      model: config.model,
      maxTokens: config.maxTokens,
      effort: config.effort,
      tools: input.tools,
      turnId,
      kind: "think",
      source: source(now),
      signal: input.signal,
    },
    emit,
    (u) => render(renderInput(input, session, env, now, u)).messages,
  );
  if (input.signal?.aborted) return []; // the principal spoke, not the weather: their row closes it
  if (!res.ok) { // unstamped ⇒ terminal (decide idles)
    const { error, status, tries } = res;
    const e = errorEvent(error, status === undefined ? { tries } : { status, tries });
    return [res.unreadable ? { ...e, extra: { ...e.extra, unreadable: res.unreadable } } : e];
  }

  // The model's words in the session's own room. consumed: the coalescing horizon — what
  // this step actually read; xi's `unanswered` measures against it (§2). silence: the
  // model closed the turn without speaking (§5 SILENCE) — the event still exists, still
  // closes, still carries the horizon; only its body goes nowhere. Both ride `extra`
  // (harness sidecar), not payload: nothing about the MESSAGE depends on either.
  const spoken = (text: string): Draft<MessageEvent> => {
    const extra: Extra = {};
    const read = input.events.at(-1);
    if (read) extra.consumed = read.id;
    // ANYWHERE in the reply, not just alone: the sentinel is a directive, not content,
    // and a model that reasons its way to silence tends to explain itself first — the
    // live one wrote a paragraph about why nothing was owed and then said the word. That
    // paragraph is addressed to nobody, so the word governs and it goes nowhere with the
    // rest. It stays in the log verbatim; only delivery and render are silenced. A reply
    // that is only whitespace said nothing the same way: the API refuses an empty block.
    if (text.includes(SILENCE) || text.trim().length === 0) extra.silence = true;
    return {
      ts: ts(),
      type: "message",
      agent: self,
      envelope: here,
      payload: { turn_id: turnId }, // render's boundary rule (§5)
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
      parts: [{ type: "text", kind: "text", text }],
    };
  };

  // A cut at the output ceiling can land INSIDE a tool_use: the SDK hands back whatever of
  // its JSON arrived, and a half-written command is not the call the model was making.
  // Every block before the last one closed before the cut, so only the trailing call is
  // in doubt — dropped, and the continuation re-issues it whole.
  // The context window's end (`model_context_window_exceeded`: the input fit, the output
  // ran into the window) cuts the same way, and the turn goes on as from the ceiling.
  const full = res.stop === "model_context_window_exceeded";
  const cut = res.stop === "max_tokens" || full;
  const emissions = [...res.emissions];
  if (cut && emissions.at(-1)?.kind === "tool_use") emissions.pop();

  // stamp emissions → events (mint ids; envelope by channel; one turnId per step, §5)
  const events: Draft<Event>[] = [];
  for (const em of emissions) {
    if (em.kind === "thinking" || em.kind === "redacted_thinking") {
      const e: Draft<ThinkingEvent> = {
        ts: ts(),
        type: "thinking",
        payload: { turn_id: turnId },
        agent: self,
        envelope: here,
        parts: [{
          type: "data",
          kind: "thinking",
          data: em.kind === "thinking"
            ? { thinking: em.thinking, signature: em.signature }
            : { data: em.data },
        }],
      };
      events.push(e);
    } else if (em.kind === "assistant") {
      events.push(spoken(em.text));
    } else {
      const e: Draft<ToolUseEvent> = {
        ts: ts(),
        type: "tool_use",
        payload: { turn_id: turnId },
        agent: self,
        envelope: here,
        parts: [{
          type: "data",
          kind: "tool_use",
          data: { name: em.name, input: em.input, ...(em.call_id ? { call_id: em.call_id } : {}) },
        }],
      };
      events.push(e);
    }
  }

  // Every step records, on its first word or call, the last event its request read
  // (`consumed`): the closing carries it, where xi measures what is still owed.
  // Later requests replay this step's thinking, whose signature binds everything the
  // request held before it — so an event that landed after the horizon, while this step's
  // call was in flight, renders after the step rather than under its thinking (§5).
  const read = input.events.at(-1);
  if (read && events.length > 0) events[0].extra = { ...events[0].extra, consumed: read.id };

  // the step's inputs, on the row that opens it — the whole set, a reader compares it with
  // the session's previous stamp
  if (input.inputs && events.length > 0) {
    events[0].extra = { ...events[0].extra, inputs: input.inputs };
  }

  // A step that produced nothing to log — no words, no call — still ended, and the ending
  // is what a turn is made of: the closing message carries the horizon and ends the chain
  // (§2). Without one the window never closes, and every tick re-thinks the same input.
  if (
    res.stop !== "refusal" && !events.some((e) => e.type === "message" || e.type === "tool_use")
  ) {
    events.push(spoken(""));
  }

  // refusal is terminal — surface it and stop. max_tokens is NOT terminal: the turn was
  // cut off at the output ceiling, so xi CONTINUES it (like pause_turn); the advisory rides
  // along so the model knows it was truncated and steers large output to files (§2).
  if (res.stop === "refusal") {
    events.push(errorEvent("model stopped: refusal"));
  } else if (cut) {
    events.push(errorEvent(
      `your previous turn hit ${
        full ? "the end of the context window" : "the output token limit"
      } ` +
        "and was cut off mid-generation. " +
        "Continue from where you stopped. For large outputs, write them to a file " +
        "incrementally (append via bash/awrite) instead of emitting everything in one message.",
    ));
  }
  // The turn's outcome rides on its LAST event: `pause_turn` (the server paced it) and
  // `max_tokens` (cut off at the ceiling) are not endings — xi re-enters and CONTINUES.
  // Stamping it here is what lets the log carry that, instead of a loop in xi (§2). The
  // transport-failure path above returns before this: an unstamped error is a real stop.
  const last = events.at(-1);
  if (last) last.payload = { ...last.payload, stop_reason: cut ? "max_tokens" : res.stop };
  // The request's own anchor, when the state moved since the last the window holds (§5):
  // written with the step and stamped when its request was made, so it stands where the
  // step read it, and a call that failed leaves none.
  const anchor = anchorText(now, config.timezone, input.ambient);
  if (events.length > 0 && anchorDue(input.events, anchor)) {
    events.unshift({
      ts: now,
      type: "anchor",
      payload: { turn_id: turnId },
      agent: self,
      envelope: here,
      parts: [{ type: "text", kind: "anchor", text: anchor }],
    });
  }
  // The request's own prefix, the same way: the first since the checkpoint, or the live one
  // when a doc or the environment changed since the last the window holds (§5).
  const sections = systemSections(input.docs, env);
  if (events.length > 0 && prefixDue(input.events, sections)) {
    events.unshift({
      ts: now,
      type: "prefix",
      payload: { turn_id: turnId },
      agent: self,
      envelope: here,
      parts: [{ type: "data", kind: "prefix", data: { sections } }],
    });
  }
  // the step's first row, whichever it is, carries the horizon too: a reader names the
  // turn's opener from the row that opens it
  if (read && events.length > 0) events[0].extra = { ...events[0].extra, consumed: read.id };
  // and the files its request left out, the provider having refused them (`unreadableIn`)
  if (res.unreadable && events.length > 0) {
    events[0].extra = { ...events[0].extra, unreadable: res.unreadable };
  }
  return events;
}
