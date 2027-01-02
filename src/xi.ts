/**
 * xi.ts — the consumer (DESIGN §2): short-lived, one invocation per event.
 *
 * xi is not a process. main (or a DB trigger, later) invokes `handle` once per POKE — and
 * **the invocation IS the poke**: it carries no event, no payload, no id, because there is
 * nothing xi would trust. xi reads the log, derives THE verdict — once — does the owed work,
 * and exits. The log is the continuation engine: every publish is itself the next trigger,
 * the closing assistant message is the turn's self-poke, and quiescence is an invocation that
 * finds nothing owed. xi never re-triggers itself.
 *
 *   handle: owed (think | act | null)
 *     null       → return                      (no lock — a poke that finds nothing is free)
 *     think/act  → acquire-or-exit → fresh re-read (the work input) → work → publish → release
 *
 * So there is no filter above xi and no state beside it: no event classes, no poke queue, no
 * coalescing (N invocations during one turn all bounce off the lock and the last window read
 * sees everything). WHAT is owed — pending tools, an unclosed chain, unanswered messages — is
 * derived from the log, so every invocation does the right work. A stolen lock (TTL expired — the previous holder crashed) turns act's execute into a
 * sweep: pending uses get error results instead of a blind re-run of tools whose
 * side-effects may already have happened; the model sees the cancellations and re-decides.
 *
 * xi is the harness's sole contact with the log — the only reader (the window, `search`,
 * gate/barrier queries) and the only publisher. Nothing below it — neither nu nor mu —
 * sees a log; and xi itself never subscribes: the tail belongs to main.
 */

import { type Inputs, inputsOf, sameInputs } from "./inputs.ts";
import { VERSION } from "./package.ts";
import type {
  Action,
  AlarmEvent,
  Cause,
  Color,
  ContactHit,
  Contacts,
  Conversation,
  Draft,
  Emit,
  Envelope,
  ErrorEvent,
  Event,
  EventId,
  Json,
  LightEvent,
  MessageEvent,
  PermissionAsk,
  PermissionRequestEvent,
  PermissionResponseEvent,
  PermissionVerdict,
  PolicyAction,
  Profiled,
  Rule,
  SearchArgs,
  Service,
  Session,
  SessionRef,
  SummaryEvent,
  ToolResultEvent,
  ToolUseEvent,
} from "./types.ts";
import {
  type DecisionConfig,
  DEFAULT_DIGEST_AFTER_MESSAGES,
  DEFAULT_DIGEST_MINUTES,
  DEFAULT_ENGAGED_MINUTES,
  DEFAULT_RULES,
  DEFAULT_SLEEP_HOURS,
  DEFAULT_TIMEZONE,
  TYPING_FRESH_MS,
  TYPING_HOLD_MS,
} from "./config.ts";
import { aboutOf, judge, lightOf, sliceOf, standingOf } from "./judge.ts";
import {
  addressReads,
  cardNames,
  type Describe,
  describeCall,
  isOn,
  type Landing,
  landing,
  landingAt,
  landings,
  nameResolver,
  type Resolve,
} from "./describe.ts";
import { ownNote, PROCESSOR_TIMEOUT_MS } from "./processors.ts";
import { machine } from "./awake.ts";
import type { Appender, Reader } from "./store/log.ts";
import type { AgentRow, Registry } from "./store/agents.ts";
import type { RememberedRule, Standing } from "./store/rules.ts";
import type { ConnectionRow, Connections } from "./store/connections.ts";
import { aliasOf, sameAnchor, selfOnly, SILENT_AFTER_MS } from "./store/connections.ts";
import type { DocContext, DocEntry, DocHeader, Docs, Where } from "./store/docs.ts";
import { LeaseLost, type Locker } from "./store/lock.ts";
import { digits, holds, sameHandle, speaksThrough } from "./store/roster.ts";
import { foldName, goesBy, namesMatch, preferProper } from "./store/names.ts";
import { type NameEntry, resolveMentions, type Unresolved } from "./mentions.ts";
import { newId } from "./store/id.ts";
import { roomOnly, roomPart } from "./room.ts";
import { type ToolShape, wordedAll } from "./tooldoc.ts";
import { bounded } from "./bounds.ts";
import { DOC_TOOLS } from "./exec/docs.ts";
import type { ArtifactsPort } from "./exec/publish.ts";
import type { ConversationRow } from "./store/connections.ts";
import { momentOf } from "./moment.ts";
import { calendarEntries, dayOf, daySection, docEntries, docName, nextDay } from "./agenda.ts";
import { oneParty, withWorn } from "./worn.ts";
import type { Gates, Owed } from "./store/gates.ts";
import type { Sweeper } from "./store/sweep.ts";
import { type Files, kindOf, type MediaBlock, type MediaLoader, mimeOf } from "./store/media.ts";
import { isStored } from "./store/storage.ts";
import type {
  BinDir,
  Carried,
  ContactsPart,
  FilePart,
  LocationPart,
  Part,
  SendPreview,
} from "./types.ts";
import {
  directAddress,
  LOCAL_CONNECTION,
  MIND,
  parseDirect,
  parseSession,
  sessionAddress,
  spellsOnly,
} from "./session.ts";
import {
  actedOn,
  answeredThrough,
  AUTHOR_KEYS,
  authorKeyOf,
  BEFORE_HOURS,
  BEFORE_LINES,
  BEFORE_READ,
  type BeforePool,
  bookEl,
  CALL_CLIP,
  callLine,
  cutStands,
  docEl,
  drawnIn,
  GAP_READ,
  HANDLE,
  hhmm,
  type HitsOpts,
  isLate,
  isLeaf,
  isUpdate,
  type Member,
  namedRoom,
  ownComplex,
  ownSide,
  ownVoice,
  profileEl,
  renderHits,
  roomKey,
  roomNames,
  type Roster,
  scripted,
  type Seen,
  shortId,
  signedOutOf,
  silenced,
  type Surface,
  textOf,
  unloadOf,
  unreachedLine,
  wantedMedia,
} from "./render.ts"; // shared predicates: silenced never wakes;
// ownVoice (§3) tells the model's output from EVERYTHING else — including its own
// principal's rows, which carry agent.id (and via the harness, session_id) but no turn_id
import { retryable } from "./mu.ts";
import { checkpoint, type ModelTransport, nu, type TurnConfig } from "./nu.ts";
import { compactionSpan, overflowed, runaway, tooLong } from "./compact.ts";
import { foldsUnread, tidying, unloadNotice, unloadSpan } from "./unload.ts";

/* ── the poke, the class filter, and the owed-derivation ──────────────── */

/** The decision: what the log owes right now (§2). `ignore` ⇒ nothing owed — quiescence,
 *  the next move is a human's, or we just failed. `compact` ⇒ nothing owed either, and
 *  the window is over budget: the idle gap is when a checkpoint runs (§5). `unload` ⇒ the
 *  gap is spent raising the notice that opens an unload turn (unload.ts). */
export type Decision = "think" | "act" | "ignore" | "compact" | "unload";

/** Policy, per CALL — the name, the arguments, and where the call LANDS (§9): a dispatching
 *  tool carries a target, and that is what a scoped rule matches on. */
export type Gate = (name: string, input: Json, target?: Target) => PolicyAction;

/** Where a call lands (§9): send's resolved destination, the fields a scoped rule names —
 *  the conversation, the connection (account/workspace) it rides, and that connection's
 *  service. */
export interface Target {
  service?: string;
  connection?: string;
  conversation?: string;
  /** The wire could not be asked which room it is: `conversation` is the address as typed,
   *  and a rule for that room may not know it. */
  unsure?: true;
}

/** The default table (`config.ts` catalog, org/agent-overridable) — and it IS a table, not
 *  a branch: there are no special tools. `bash` runs unasked because a rule says so, and
 *  `send` asks because dispatch leaves the org and speaks in the principal's name. First
 *  match decides, so specifics go first: `deny #general` above `allow slack` above
 *  `ask send`. A standing verdict (`/always`, `/never`) will write into this same shape. */
export function gateOf(rules: Rule[] = DEFAULT_RULES): Gate {
  return (name, _input, target) =>
    rules.find((r) => (r.tool === name || r.tool === "*") && inScope(r, target))?.action ??
      "allow";
}

/** A remembered row (store/rules.ts) as the table row it compiles to — a standing verdict
 *  is `allow`/`deny` by construction, never `ask` (asking is what it replaced). */
function ruleOf(r: RememberedRule): Rule {
  return {
    tool: r.tool,
    action: r.action,
    ...(r.connection !== undefined ? { connection: r.connection } : {}),
    ...(r.conversation !== undefined ? { conversation: r.conversation } : {}),
  };
}

/** A rule's scope fields must ALL hold on the call's target; a scopeless rule holds on any
 *  call. A call with no target (bash) matches only scopeless rules — a rule that names a
 *  place never leaks onto tools that go nowhere. */
function inScope(r: Rule, t?: Target): boolean {
  const keys = (["service", "connection", "conversation"] as const)
    .filter((k) => r[k] !== undefined);
  if (keys.length === 0) return true;
  return t !== undefined && keys.every((k) => r[k] === t[k]);
}

/** The slice of AgentConfig the wake policy reads (§2 attention) — its own type so tests
 *  and future callers state exactly what deciding takes. Unset knobs are the catalog's. */
export interface Wake {
  timezone?: string;
  engagedMinutes?: number;
  digestAfterMessages?: number;
  digestMinutes?: number;
  /** Org-clock span "23-8" the ambient world waits out; null ⇒ never sleeps; unset ⇒ catalog. */
  sleepHours?: string | null;
  /** The media kinds a processor makes readable (main: the catalog's configured ones,
   *  `audio` today). A note of such a kind is sealed until its words land: not news yet. */
  processors?: string[];
  /** The checkpoint budget (§5): what an idle window may weigh before the gap is spent
   *  compacting it, and what the checkpoint leaves uncovered. Unset ⇒ the catalog's. */
  compactAt?: number;
  keepRecent?: number;
  /** The decision model (§2, the `decision` section). Enabled, a room's light decides its
   *  news on the engaged rung and in the digest; unset or off, the ladder alone. */
  decision?: DecisionConfig;
}

/** Decide — once, from one window — what is owed. Position-aware, so a late invocation that
 *  arrives after the work was already done decides `ignore` (quiescence). `lights` are the
 *  decision model's judgments, which the window itself never holds. */
export function decide(
  events: Event[],
  session: Session,
  wake: Wake,
  now: number = Date.now(),
  owed: Owed[] = owedOf(events, session),
  lights: Lit[] = [],
): Decision {
  // A gate never wedges the mind. Every use gets an answer in the turn it was made — a
  // gated one gets `pending_approval` — so the chain always closes and the conversation
  // continues while the principal decides. (Before that it did not: a turn taken with our
  // own `tool_use` unresolved RE-ISSUES it, so the only safe move was to
  // ignore everything, principal included. Answering the call removes the reason.)
  if (pendingOf(events, session).length > 0) return "act";
  // …and a verdict that has since landed is work of its own: run the call, report back.
  if (owed.length > 0) return "act";
  // a call the weather stopped is made again once its wait is over, by what the rest of the
  // window owes: the think's again, the next step of a turn cut short, or the checkpoint's
  const stopped = weather(events.at(-1));
  if (stopped && now < againAt(events, session)) return "ignore";
  if (cutOff(events)) return "think"; // a paced/truncated turn CONTINUES
  // Nothing owed is the one moment a checkpoint may run (§5): the turn is over, so no
  // thinking is in flight for a summary to land under, and no input is waiting behind it.
  // The turn that just ended ends the same way whether it closed, failed or was cut — and
  // the one that failed for its size (the API's ceiling, the only hard one) is exactly the
  // window that has to shrink before the next think can run.
  const idle = (patient: boolean): Decision => gap(events, session, wake, patient);
  if (justFailed(events) && !stopped) return idle(false); // idle-after-error
  if (cutStands(events, session)) return idle(false); // the principal cut it: idle until news
  // a turn that ran away (compact.ts `runaway`) is checkpointed at its last step's end, when
  // the window holds a cut, and the record's insert is the look that thinks on
  if (unclosedChain(events, session)) {
    const due = runaway(events, session, wake.compactAt) &&
      compactionSpan(events, session, wake.compactAt, wake.keepRecent) !== null;
    return due ? "compact" : "think";
  }
  const v = attention(events, session, wake, now, lights);
  return v === "ignore" ? idle(true) : v;
}

/** What the idle gap is spent on (§5): a checkpoint when the window is over budget, else
 *  nothing, and an unload before a checkpoint that would fold a line no unload read. The
 *  span is the question the checkpoint turn asks, so the verdict and the work never
 *  disagree. An unload's turn closes over the whole window, so it waits until no news
 *  does. A `patient` gap is attention's quiet one, whose news a later look answers: there
 *  the checkpoint waits for that look and the unload after it. A dead turn's gap is not:
 *  nothing answers its news until new input comes, so it compacts as it stands, and so does
 *  a window the API refused, which no think can read until it shrinks. */
function gap(events: Event[], session: Session, wake: Wake, patient: boolean): Decision {
  const span = compactionSpan(events, session, wake.compactAt, wake.keepRecent);
  if (!span) return "ignore";
  if (overflowed(events) || !foldsUnread(events, session, span.covered)) return "compact";
  if (newsOf(events, session).length === 0) return "unload";
  return patient ? "ignore" : "compact";
}

/** The unload's work (unload.ts): no model call, only the notice, whose wake is the turn
 *  that writes the span down. It names what to tidy among the memories the agent can write:
 *  its own scope's and the shared one's. */
async function raiseUnload(
  events: Event[],
  session: Session,
  config: AgentConfig,
  ports: XiPorts,
): Promise<Draft<Event>[]> {
  const span = unloadSpan(events, session);
  if (!span) return [];
  const today = dayOf(new Date().toISOString(), config.timezone);
  const cascade = { agent: config.agentId, inView: inViewOf(events) };
  const memories = (await ports.docs.list(cascade))
    .filter((d) => d.header.kind === "memory" && d.header.scope !== "system");
  const kept = await Promise.all(memories.map(async (d) => ({
    handle: d.header.handle,
    chars: d.header.chars,
    body: d.body ?? await ports.docs.read(cascade, d.header) ?? "",
  })));
  return [unloadNotice(session, span, today ? tidying(kept, today) : "")];
}

/* ── attention (§2): three wake classes over the unanswered news ────────── */

/**
 * The baseline is that every message deserves a reaction; this is the LADDER that cools
 * that down, and every rung is a fact about the news, never a timer deciding whether
 * something was worth reading:
 *
 *   1. a SUMMONS — the mind alias, or any local room — wakes now
 *   2. during `sleepHours` the world gets nothing (3 still applies — see below)
 *   3. an ENGAGED conversation wakes now: the agent holds the floor there, and you don't
 *      drop out of one you are in. A conversation the principal holds the floor in is
 *      theirs, and the agent is not in it
 *   4. otherwise the agent CHECKS the world every `digestMinutes`, counted from the last
 *      time it looked — the way you put the phone down and pick it up again
 *   5. or early, when `digestAfterMessages` have piled up across the whole world
 *
 * With the decision model on, the floor has hysteresis: whoever holds it keeps it until the
 * judge lights the other way. Green wakes now, at every hour and wherever the floor is, so
 * it is the one light that steps into a room the principal holds; a room the agent holds
 * wakes it unless all its news is lit red, the goodbye. So the judge is what lets a room
 * pull in an agent that is not in it, or keeps one that is from answering a goodbye.
 *
 * Rungs 4 and 5 weigh the other side's words: a reaction, a deletion or a room's change is
 * a mark nobody is owed an answer for, so it is read when words make the digest due and
 * never makes it due alone. The principal's own words in the world, typed or a voice
 * note's, are the same: where they step in they carry the room themselves, and the rest is
 * the agent's at its own hour, so their lines ride along with the next look and neither
 * open it nor count toward its pile.
 *
 * A conversation someone is WRITING in (`typingIn`) holds its news on every rung: the rest
 * of the thought is on its way, as a burst's is while the debounce waits. The hold ends
 * when they stop, when their stamp goes stale, or `TYPING_HOLD_MS` after the oldest news
 * there, and the clock poke re-asks. News elsewhere still wakes, and that turn's anchor
 * says who is writing where.
 *
 * A sign-out (`signedOutOf`) is the world's news told in the harness's voice: it lands in
 * the mind room as an alarm, yet only the night and the digest (rungs 2, 4 and 5) govern
 * it, so the night holds it for the morning.
 *
 * A transcript is not a rung of its own: it INHERITS the attention of the note it names.
 * The words ARE that message, arriving late — so they wake once the note has been looked at
 * and could not be read (below the night, which swallows the note too), and they never count
 * as a second arrival in the depth. And while the words are on the way — a processor is
 * configured for the note's kind and its deadline has not passed — the note itself is not
 * news at all (`sealed`): waking on the envelope only spends a turn learning it cannot be
 * read, and the words arrive with the note's own attention anyway.
 *
 * Deferring costs nothing and loses nothing: the news stays owed in the log, and the clock
 * poke (main's tick) re-asks this same question until it is due.
 */
function attention(
  events: Event[],
  session: Session,
  wake: Wake,
  now: number,
  lights: Lit[] = [],
): Decision {
  const news = heard(events, session, wake, now);
  if (news.length === 0) return "ignore";
  // a NAMED session is REACTIVE (§4): only its own rooms reach it at all — its window is
  // its enrollments — so every piece of news is addressed to it, and the ladder below
  // (digest cadence, the night) is the MIND's, built for a world that talks around you.
  if (session.id !== MIND) return "think";
  // a sign-out skips the rungs that wake at once, so only the night and the digest weigh it
  const told = news.filter((e) => !signedOutOf(e));
  // The summons is the MIND ALIAS and the LOCAL ROOMS (§2). Not a DM, not a reply to the
  // agent on a wire, not its name said out loud: none of those address the agent, they
  // address the principal's account in a room the agent is a bystander in — and answering
  // each at wake priority is a full turn per line of somebody else's conversation. What is
  // genuinely said TO the agent arrives here, through the mirror's fan-in, or in a room of
  // the org's own, which a member opened with the agent in it: nothing local is the world
  // talking around it. The rest is the world, and the world waits. Nothing is lost that
  // `engaged` doesn't already hold: a reply that lands while the agent has the floor wakes
  // it as engaged, and one that lands after the floor decayed is the world talking, which
  // is what the digest is for.
  if (
    told.some((e) =>
      e.envelope.conversation.address === session.conversation || e.envelope.service === "local"
    )
  ) return "think";
  // an ALARM wakes now, wherever it landed: it fired at a time the agent itself chose, and
  // deferring it to the digest (or sleeping through it) would answer a question nobody
  // asked — "was 07:00 really what you meant?". The one wake class the agent set itself.
  if (told.some((e) => e.type === "alarm")) return "think";
  // …and so does an update: work the agent started, telling how it went on — the lines a
  // command was asked to wake on, its end — which the next turn may have to act on
  if (told.some((e) => e.type === "tool_result")) return "think";
  // holding the floor is the one question that is per-conversation — so the news is grouped
  // for it, and for nothing else: the two rules below weigh the world as one thing. With the
  // decision model on, green wakes now, by day or night, whoever holds the floor; red news
  // alone keeps the agent out of a room it holds; yellow leaves the floor to answer, so a
  // room the agent is in wakes it and one the principal is in stays theirs. News no light
  // covers yet (the judge failed, or has not run) is weighed by the floor the same way.
  // Only the other side's lines ask anything: our own, the principal's typed or spoken ones
  // included, are the floor, never a reason to wake on it
  const lit = wake.decision?.enabled ? colorsOf(events, lights) : undefined;
  for (const conv of new Set(told.map((e) => e.envelope.conversation.address))) {
    const here = told.filter((e) =>
      e.envelope.conversation.address === conv && !ownComplex(e, session)
    );
    if (here.length === 0) continue;
    if (lit && here.some((e) => lit.get(e.id) === "green")) return "think";
    if (lit && here.every((e) => lit.get(e.id) === "red")) continue;
    if (engaged(conv, events, session, wake, now)) return "think";
  }
  // ASLEEP: inside the span the ambient class wakes nobody, however deep the pile, and the
  // agent makes no first move. The classes above still do — the principal's own line at 3am
  // is answered, a conversation the agent holds the floor in is one it is IN, and a room the
  // judge lit green cannot wait for the morning — so what sleeps is the world's digest, the
  // one class that was never addressed to anyone here. A stretched night interval
  // (what this replaces) was a number tuned against a cache TTL nobody controls: past an
  // hour every wake pays a full uncached write anyway, so the three it bought cost more
  // than the ten they replaced, and each read a third of a night. Sleeping drops the
  // number: the night arrives once, whole, as the first digest of the morning.
  if (asleep(now, wake)) return "ignore";
  const looked = lastLook(events, session);
  // WORDS FOR A NOTE THE AGENT HAS ALREADY LOOKED AT wake now — below the night, because a
  // voice note is the ambient world and the night swallows that whole. A note reaches the
  // model as `<audio/>`: a marker saying somebody spoke, with no way to tell what. A turn
  // that "read" one did not read it — it was handed a sealed envelope and moved on, that
  // being the only move available. The transcript is the first legible copy of a message the
  // agent already spent its look on, and it lands out of band, minutes later, long after the
  // wake that carried the note is gone. Making it queue for the next digest decides that
  // message on the second chance when the first one was never usable. So the words inherit
  // what the note could not use. A note still unread needs none of this: its words are in
  // the same pile it is, and the digest reads the two together.
  if (news.some((e) => lateWords(e, events, looked, session))) return "think";
  // a MARK — a reaction, a deletion, a room's change — is owed no answer: it rides along
  // when words make the digest due, and alone it never does. Nor does the principal's own
  // line in the world, typed or spoken, nor news the judge lit red: each is read when
  // something else opens a turn, and counts toward no pile
  const said = news.filter((e) =>
    (e.type !== "message" ||
      ((spoken(e) || words(e) !== undefined) && !ownComplex(e, session))) &&
    lit?.get(e.id) !== "red"
  );
  return said.length > 0 && digestDue(said, looked, wake, now) ? "think" : "ignore";
}

/** The news attention weighs: what the window owes past the last look, less what is no
 *  reason to wake (a note whose words are on the way, a late result its tool marked quiet,
 *  a lapse) and what someone is still writing. */
function heard(events: Event[], session: Session, wake: Wake, now: number): News[] {
  return unlessWriting(
    newsOf(events, session).filter((e) => !sealed(e, events, wake, now) && !quiet(e) && !lapse(e)),
    typingIn(events, now),
    now,
  );
}

/** A light as the rules read it: its judgment and its horizon, stored or about to be. */
export type Lit = Pick<LightEvent, "parts" | "extra">;

/** Each piece of news a light covers, and its color: the latest light of the news's room
 *  whose horizon (`extra.consumed`) stands at or past it. A light whose horizon the window
 *  no longer holds covers nothing in it. */
function colorsOf(events: Event[], lights: Lit[]): Map<string, Color> {
  const at = new Map(events.map((e, i) => [e.id, i]));
  const out = new Map<string, Color>();
  for (const l of lights) {
    const { room, color } = l.parts[0].data;
    const upTo = at.get(String(l.extra?.consumed));
    if (upTo === undefined) continue;
    for (let i = 0; i <= upTo; i++) {
      if (events[i].envelope.conversation.address === room) out.set(events[i].id, color);
    }
  }
  return out;
}

/**
 * The rooms the decision model is owed a look at (§2), each with its news no light covers
 * yet, at every hour: at night a green is the one way the world wakes the mind. None when
 * the model is off, for a named session, or when something already wakes the mind without
 * it: a summons, an alarm or an update, after which the turn reads every room anyway. A
 * room's news is its words, as the digest weighs them: marks are owed
 * no answer, a sign-out is the harness's line, not the room's, and the principal's own
 * words, typed or spoken in a note, are theirs to follow up.
 */
export function judgeable(
  events: Event[],
  session: Session,
  wake: Wake,
  now: number,
  lights: Lit[],
): { room: string; news: Event[] }[] {
  if (!wake.decision?.enabled || session.id !== MIND) return [];
  const news = heard(events, session, wake, now).filter((e) => !signedOutOf(e));
  const wakes = news.some((e) =>
    e.envelope.conversation.address === session.conversation ||
    e.envelope.service === "local" || e.type === "alarm" || e.type === "tool_result"
  );
  if (wakes) return [];
  const lit = colorsOf(events, lights);
  // the principal's own words are no news to sort, their voice notes' included (a transcript
  // carries its note's author): nothing in them waits on the principal, and the judge reads
  // them with the room anyway
  const open = news.filter((e) =>
    e.type === "message" && (spoken(e) || words(e) !== undefined) && !lit.has(e.id) &&
    !ownComplex(e, session)
  );
  const rooms = new Map<string, Event[]>();
  for (const e of open) {
    const room = e.envelope.conversation.address;
    rooms.set(room, [...rooms.get(room) ?? [], e]);
  }
  return [...rooms].map(([room, news]) => ({ room, news }));
}

/** Is this event a transcript — machine words ridden onto a message that carried none? */
function words(e: Event): { ref: string } | undefined {
  if (e.type !== "message" || e.payload?.action !== "add") return undefined;
  if (!e.parts.some((p) => p.type === "text" && p.kind === "transcript")) return undefined;
  const ref = e.payload.ref_external_id;
  return typeof ref === "string" && ref !== "" ? { ref } : undefined;
}

/** A note whose words are ON THE WAY: a processor is configured for its kind (`Wake.
 *  processors`), it is the shape the transcriber takes (`ownNote`, carrying a file of that
 *  kind), no transcript in the window names it yet, and the processor's deadline has not
 *  passed. The words name the note by its wire id, or by its row when the mirror carried
 *  both into a mind (§4). */
function sealed(e: Event, events: Event[], wake: Wake, now: number): boolean {
  const kinds = wake.processors ?? [];
  if (kinds.length === 0 || !ownNote(e)) return false;
  const media = e.parts.some((p) =>
    p.type === "file" && kinds.includes(p.kind) && isStored(p.file.uri)
  );
  if (!media || now - Date.parse(e.ts) >= PROCESSOR_TIMEOUT_MS) return false;
  return !events.some((x) => transcribes(x, e));
}

/** Is `x` the transcript of `note`? The words name the note by its wire id, or by its row
 *  when the mirror carried both into a mind (§4). */
function transcribes(x: Event, note: Event): boolean {
  const w = words(x);
  return w !== undefined && (w.ref === note.envelope.external_id || x.payload?.ref_id === note.id);
}

/** A transcript whose note is already BEHIND the last look — the half of rung-inheritance
 *  that wakes (the other half, not double-counting, lives in `digestDue`). A note the window
 *  no longer holds is older than everything in it, so it is behind any look that happened.
 *  Words for a note our side spoke carry our side's stamp (the transcript wears its note's
 *  author), and never wake: the note asked nothing of the agent, so its words do not either. */
function lateWords(e: Event, events: Event[], looked: number, session: Session): boolean {
  const w = words(e);
  if (!w || looked === -Infinity) return false; // never looked ⇒ nothing is behind the look
  if (ownComplex(e, session)) return false;
  const note = events.find((n) => n.envelope.external_id === w.ref);
  return note === undefined || Date.parse(note.ts) < looked;
}

/**
 * The agent HOLDS THE FLOOR in the conversation ⇒ it is IN it: the last thing our complex
 * said there (`ownComplex`, either half) is the agent's own voice (`ownVoice`), and recent.
 * Every reply refreshes the clock (the ping-pong extension); silence lets it decay. A line
 * the principal typed or spoke there takes the floor at once: the conversation is theirs,
 * and the agent stays out of it until it speaks there again, as when the principal asks it
 * to at home, or until the judge lights the room green.
 */
function engaged(
  conversation: string,
  events: Event[],
  session: Session,
  wake: Wake,
  now: number,
): boolean {
  const minutes = wake.engagedMinutes ?? DEFAULT_ENGAGED_MINUTES;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (
      e.type === "message" && ownComplex(e, session) &&
      e.envelope.conversation.address === conversation
    ) return ownVoice(e, session) && now - Date.parse(e.ts) < minutes * 60_000;
  }
  return false;
}

/**
 * Checking the phone (rules 4 and 5). Both weigh the world as ONE thing, and both are
 * clocked off the agent, not off the messages.
 *
 * The interval runs from the LAST LOOK, not from the oldest unread — that is the whole
 * difference between "I check every fifteen minutes" and "every message sits for fifteen
 * minutes before I read it". The second is what a pile-age clock does, and it is not
 * behaviour anyone would ask for: a line arriving fourteen minutes into the interval waits
 * fifteen more. From the last look it waits one. It also means an agent that has been quiet
 * for hours reads the next world message at once — the anchor is long past — which is what
 * a person does when they pick up a phone they put down after lunch.
 *
 * The depth is a count across every conversation, so it measures how much has arrived,
 * not how much arrived in any one room. There is nothing to exclude: home news never
 * accumulates (it is answered on arrival and the horizon eats it), an engaged conversation
 * wakes before it piles, and a silenced one never becomes news at all.
 */
function digestDue(news: Event[], looked: number, wake: Wake, now: number): boolean {
  // …and it counts ARRIVALS, not rows. A voice note still in the pile when its transcript
  // lands is one thing that happened, not two — the words are that message becoming
  // readable. Counting both would let a handful of notes fake a deep pile.
  const unread = new Set(news.map((e) => e.envelope.external_id).filter(Boolean));
  const depth = news.filter((e) => !unread.has(words(e)?.ref)).length;
  if (depth >= (wake.digestAfterMessages ?? DEFAULT_DIGEST_AFTER_MESSAGES)) return true;
  const minutes = wake.digestMinutes ?? DEFAULT_DIGEST_MINUTES;
  return now - looked >= minutes * 60_000;
}

/** When the agent last LOOKED: the stamp on its last closing home message. That closing is
 *  the end of a turn that read a whole window, so everything the world had said by then was
 *  in front of the model — including the conversations it chose to leave alone. Which is why
 *  one mark serves the whole world and none of this is per-conversation. `-Infinity` when
 *  the agent has never closed a turn: it has never looked, so the world is due now. */
function lastLook(events: Event[], session: Session): number {
  const i = lastClosing(events, session);
  return i === -1 ? -Infinity : Date.parse(events[i].ts);
}

/** Index of the agent's last message home — where a turn ends, §2. */
function lastClosing(events: Event[], session: Session): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (
      e.type === "message" && ownVoice(e, session) &&
      e.envelope.conversation.address === session.conversation
    ) return i;
  }
  return -1;
}

/** Is the org's clock inside the sleep span? "23-8" wraps midnight; null ⇒ never sleeps. */
function asleep(now: number, wake: Wake): boolean {
  const span = wake.sleepHours === undefined ? DEFAULT_SLEEP_HOURS : wake.sleepHours;
  const m = span === null ? null : /^(\d{1,2})-(\d{1,2})$/.exec(span);
  if (!m) return false;
  const [from, to] = [Number(m[1]), Number(m[2])];
  const hour = Temporal.Instant.fromEpochMilliseconds(now)
    .toZonedDateTimeISO(wake.timezone ?? DEFAULT_TIMEZONE).hour;
  return from <= to ? hour >= from && hour < to : hour >= from || hour < to;
}

/** When the agent looks at the world next, as the judge is told it (§2): `digestMinutes`
 *  after its last look, or the night's end (`dawn`) when that falls inside the span. */
export function lookAhead(
  events: Event[],
  session: Session,
  wake: Wake,
  now: number,
): { night: boolean; next: number; dawn: boolean } {
  const night = asleep(now, wake);
  const minutes = wake.digestMinutes ?? DEFAULT_DIGEST_MINUTES;
  const due = Math.max(now, lastLook(events, session) + minutes * 60_000);
  if (!asleep(due, wake)) return { night, next: due, dawn: false };
  let hour = Temporal.Instant.fromEpochMilliseconds(due)
    .toZonedDateTimeISO(wake.timezone ?? DEFAULT_TIMEZONE)
    .round({ smallestUnit: "hour", roundingMode: "floor" });
  for (let h = 0; h < 24 && asleep(hour.epochMilliseconds, wake); h++) {
    hour = hour.add({ hours: 1 });
  }
  return { night, next: hour.epochMilliseconds, dawn: true };
}

/** Max consecutive `max_tokens` continuations — bounds a runaway generation (§2). */
const MAX_OVERFLOWS = 3;

/** The last turn ended mid-flight ⇒ re-entering CONTINUES it. `pause_turn`: the server paced
 *  ONE turn. `max_tokens`: the ceiling cut it off, and the partial output is already committed,
 *  so the next turn picks up where it stopped (nu emitted the advisory the model reads).
 *  nu stamps the outcome on the turn's last event, which is what puts this continuation in
 *  the LOG rather than in a loop inside xi — one invocation, one turn. */
function cutOff(events: Event[]): boolean {
  const stops = events.map((e) => e.payload?.stop_reason).filter((s): s is string =>
    s !== undefined
  );
  const last = stops.at(-1);
  if (last === "pause_turn") return true; // the server's own pacing — it says when to stop
  if (last !== "max_tokens") return false; // end_turn · tool_use · refusal are all endings
  let run = 0; // consecutive overflows at the tail — 3 and we stop, however long the work is
  for (let i = stops.length - 1; i >= 0 && stops[i] === "max_tokens"; i--) run++;
  return run < MAX_OVERFLOWS;
}

/** A harness `error` is the LAST thing in the window ⇒ nothing owed, on purpose (§2).
 *  The work is still unanswered, so every other derivation would say "think" — and since
 *  publishing that error is itself the next trigger, re-deriving would hot-loop a failing
 *  think with no backoff. A logged error means nu's own retries are spent: it stands until
 *  something new arrives, or, for a call the weather stopped, until its wait is over
 *  (`againAt`). `relevant` says the same from the event side.
 *
 *  Except while we're CONTINUING: nu's `max_tokens` advisory is itself an error event (the
 *  turn WAS truncated), so "an error is terminal" has to mean "…unless the turn is being
 *  continued" — including the moment the overflow cap ends the continuation, which is exactly
 *  when this rule takes over and idles. Self-contained on purpose: `decide` may test the two
 *  in either order. */
function justFailed(events: Event[]): boolean {
  return events.at(-1)?.type === "error" && !cutOff(events);
}

/** The error of a model call the weather stopped (mu.ts `retryable`), a think's or a
 *  checkpoint's: nothing is wrong with the request, so the same one goes through later. */
function weather(e: Event | undefined): boolean {
  if (e?.type !== "error") return false;
  const { failed, error } = e.parts[0].data;
  return failed !== undefined && retryable(failed.status, error);
}

/** The least and the most a call the weather stopped waits to be made again. */
const AGAIN_MS = { least: 60_000, most: 15 * 60_000 };

/** When a call the weather stopped is made again, with nobody writing: after as long as the
 *  calls have been failing, so each try waits about twice what the last one did, within
 *  `AGAIN_MS`. The clock's look (main's tick) is what finds the wait over, and until then the
 *  session is idle. One rule for every call, read off the window: a restart waits the same,
 *  and the model's next answer ends it. A NAMED session is reactive (§4), with no clock of
 *  its own, so what failed there waits for its next message, however many starts go by. */
function againAt(events: Event[], session: Session): number {
  if (session.id !== MIND) return Infinity;
  const last = Date.parse(events.at(-1)!.ts);
  let since = last;
  for (const e of events.toReversed()) {
    if (e.type === "summary" || ownVoice(e, session)) break;
    if (weather(e)) since = Date.parse(e.ts);
  }
  return last + Math.min(Math.max(last - since, AGAIN_MS.least), AGAIN_MS.most);
}

/**
 * The cheap gate, over the ONE event that triggered this invocation: could it change what the
 * log owes *this* agent? Pure — no log, no lease — so a spectator costs nothing at all. Same
 * semantics as `decide` from the other end: `false` ≡ `ignore`.
 *
 * One question, answerable from the event alone: can its CLASS imply work. Visibility is NOT
 * asked here — it's the port's law (§6): the trigger arrives through the agent's scoped
 * subscription (already readable, the Realtime shape) and the window comes through the scoped
 * read, so xi never handles an event it may not see. An invocation with no trigger at all
 * (boot) skips the gate and looks.
 *
 * It stays a pure predicate over one row on purpose: that's what a Postgres trigger's `WHEN`
 * clause can express (readable being the trigger body's shared-predicate check + RLS, §9), so
 * the DB tier can skip the invocation entirely.
 */
export function relevant(config: AgentConfig, event: Event): boolean {
  switch (event.type) {
    case "message": // a peer's IS the work; our own closing message is the self-poke that
      //               catches whatever landed mid-turn (§2). A room's change never is
      return !silenced(event) && !roomOnly(event);
    case "tool_use":
    case "tool_result": // never react to others' tools — ownership is the PAIR (§4); a
      //                   script's call lands answered, and its answer is the script's
      return scripted(event) === undefined &&
        ownComplex(event, { agentId: config.agentId, id: config.sessionId });
    case "permission_response": // the human moved — the settlement is derivable now
    case "alarm": // the universal poke (§2)
      return true;
    // the one self-authored non-message that wakes: a checkpoint's insert is the next look
    // (§5), which idles, or thinks over the record when the turn an overflow ended left its
    // input owed
    case "summary":
      return true;
    // an `error` wakes nothing: nu's own retries are spent, so it stands until something new
    // arrives, or until the clock's look finds a call the weather stopped due again
    // (`againAt`). `decide` says the same from the window side (a trailing error ⇒ ignore, or
    // compact when the window is over budget); waking here would hot-loop. Except the session's
    // own refusal for size and its checkpoint's failed try: the look either wakes compacts
    // at once, so the agent recovers while idle and the next input finds the window already
    // shrunk, and the tries end the climb (`buildSummary`): the third makes no call.
    case "error":
      return (tooLong(event) || event.parts[0]?.data?.attempt === true) &&
        event.envelope.conversation.address ===
          sessionAddress(config.agentId, config.sessionId);
    // `control` acts on a RUNNING turn — the store fires its lease's interrupt (§2) — never
    // starts one; standing, it closes the turn it cut, and `decide` idles on it from the
    // window side (`cutStands`).
    default:
      return false; // thinking · permission_request · control · delta · anchor · prefix · unknown
  }
}

/* ── the owed derivations (pure, over one window) ─────────────────────── */

/** Our tool uses with no result yet — the batch `act` owes an answer to (a log query). */
function pendingOf(events: Event[], session: Session): ToolUseEvent[] {
  const answered = new Set(
    events.filter((e) => e.type === "tool_result").map((e) => e.payload?.ref_id),
  );
  return events.filter((e): e is ToolUseEvent =>
    e.type === "tool_use" && ownComplex(e, session) && !answered.has(e.id)
  );
}

/** The asks nobody has answered yet, over an event list. Request and response both point
 *  `ref_id` at the USE — a star, not a chain (§3). Open is a fact about the WHOLE log, so
 *  the turn reads it off the store (`ports.log.gates`, §9); this is the derivation that
 *  read implements, and the default a caller with only a window falls back to. */
export function openCards(events: Event[]): PermissionRequestEvent[] {
  const answered = new Set(
    events.filter((e) => e.type === "permission_response").map((e) => e.payload?.ref_id),
  );
  return events.filter((e): e is PermissionRequestEvent =>
    e.type === "permission_request" && !answered.has(e.payload?.ref_id as EventId)
  );
}

/** The principal's verdict on a use, if they have given one. */
function verdictOf(events: Event[], use: EventId): PermissionVerdict | undefined {
  return events.find((e): e is PermissionResponseEvent =>
    e.type === "permission_response" && e.payload?.ref_id === use
  )?.parts[0].data;
}

/** The card a use was asked on, if it was. */
function askOf(events: Event[], use: EventId): PermissionAsk | undefined {
  return events.find((e): e is PermissionRequestEvent =>
    e.type === "permission_request" && e.payload?.ref_id === use
  )?.parts[0].data;
}

/** An answered ask whose OUTCOME is still owed: the model already holds its
 *  `pending_approval` result, the principal has since allowed it, and nothing has run or
 *  reported back. This is the second half of a non-blocking gate — the call the harness
 *  makes on the model's behalf, long after the turn that asked for it ended. A deny, a
 *  lapse among them, owes nothing: the call never runs, and the response is its whole word,
 *  news of its own (`newsOf`). Like `openCards`, the derivation over a list; the turn reads
 *  it off the store (`ports.log.owed`). */
export function owedOf(events: Event[], session: Session): Owed[] {
  const reported = new Set<EventId | undefined>();
  const answered = new Set<EventId | undefined>();
  for (const e of events) {
    if (e.type !== "tool_result") continue;
    (e.payload.gated ? reported : answered).add(e.payload.ref_id);
  }
  const out: Owed[] = [];
  const seen = new Set<EventId>();
  for (const e of events) {
    if (e.type !== "permission_response") continue;
    // turn_id marks a settlement a model turn produced — a `cancel` withdrawing its own
    // ask (§3 authorship). Only someone ELSE's allowing ruling creates the harness's errand.
    if (e.payload.turn_id !== undefined || e.parts[0].data.behavior !== "allow") continue;
    const ref = e.payload.ref_id;
    // not answered yet ⇒ the fresh batch settles it inline, with a real tool_result;
    // already reported ⇒ done. Only the middle case is the harness's late errand.
    if (seen.has(ref) || reported.has(ref) || !answered.has(ref)) continue;
    const use = events.find((x): x is ToolUseEvent =>
      x.type === "tool_use" && x.id === ref && ownComplex(x, session)
    );
    if (!use) continue;
    seen.add(ref);
    const ask = askOf(events, ref);
    out.push({ use, verdict: e.parts[0].data, ...(ask ? { ask } : {}) });
  }
  return out;
}

/** The harness's own voice (§2): an `error` the mirror carries to the principal's surfaces,
 *  `ref_id` the call it is said of. */
function harness(error: string, hereEnv: Envelope, use: EventId): Draft<ErrorEvent> {
  return {
    ts: new Date().toISOString(),
    type: "error",
    payload: { ref_id: use },
    envelope: hereEnv,
    parts: [{ type: "data", kind: "error", data: { error } }],
  };
}

/** A scoped verdict is STANDING (§9): it writes the remembered half of the table, pinned
 *  to where the call landed — `conv` the conversation, `conn` the whole connection, `all`
 *  the tool everywhere. Upserted, so the same verdict read again writes the same row. A
 *  conv/conn word on a call that lands nowhere, in a room nobody can name now, or in another
 *  than the card's, cannot pin: the harness's word on it comes back, rather than a rule
 *  silently widened or for no room. */
async function remembered(
  use: ToolUseEvent,
  v: PermissionVerdict,
  ask: PermissionAsk | undefined,
  self: { id: string; session_id: string },
  ports: XiPorts,
): Promise<string | undefined> {
  if (v.scope === "once") return undefined;
  const tool = use.parts[0].data.name;
  if (v.scope === "always") {
    await ports.log.remember({ agentId: self.id, tool, action: v.behavior });
    return undefined;
  }
  const settled = await settle(use, self, ports).catch((): Settled => ({}));
  const { target } = settled;
  const moved = target && movedFrom(ask, settled);
  const room = target?.unsure ? undefined : target?.conversation;
  const pin = moved ? undefined : v.scope === "connection" ? target?.connection : room;
  if (!pin) {
    const why = moved ??
      (target?.unsure
        ? "the platform cannot say now which room that is"
        : "the call lands nowhere");
    return `cannot pin a ${v.scope} rule for ${tool} — ${why}; \`all\` makes it tool-wide`;
  }
  await ports.log.remember({
    agentId: self.id,
    tool,
    action: v.behavior,
    ...(target?.connection ? { connection: target.connection } : {}),
    ...(v.scope === "conversation" ? { conversation: target!.conversation } : {}),
  });
  return undefined;
}

/** The standing denies among the turn's news (§9): a deny runs no errand, so the turn it
 *  wakes is where its scope is remembered. A use the fresh batch already refused had its
 *  verdict read there. The harness's word on a rule that cannot pin, for the turn to land. */
async function standingDenies(
  events: Event[],
  session: Session,
  ports: XiPorts,
): Promise<Draft<ErrorEvent>[]> {
  const self = { id: session.agentId, session_id: session.id };
  const here = {
    service: "local" as const,
    connection_address: LOCAL_CONNECTION,
    conversation: { address: session.conversation },
  };
  const refusedInline = new Set(
    events.filter((e): e is ToolResultEvent =>
      e.type === "tool_result" && !!e.parts[0].data.refused
    )
      .map((e) => e.payload.ref_id),
  );
  const out: Draft<ErrorEvent>[] = [];
  for (const e of newsOf(events, session)) {
    if (!denied(e, session) || e.parts[0].data.scope === "once") continue;
    const ref = e.payload.ref_id;
    if (refusedInline.has(ref)) continue;
    const [use] = await ports.log.read({ beforeId: `${ref}0`, limit: 1 });
    if (use?.id !== ref || use.type !== "tool_use") continue;
    const cards = await ports.log.read({ afterId: ref, types: ["permission_request"] });
    const said = await remembered(use, e.parts[0].data, askOf(cards, ref), self, ports);
    if (said) out.push(harness(said, here, use.id));
  }
  return out;
}

/** Non-self messages our last home message's step did NOT consume — the answer owed.
 *  Measured against the closing's `meta.consumed` horizon (what its window actually held),
 *  not log position — a message landing between the window-read and the closing's publish
 *  sits BEFORE the closing in the log yet was never seen (the live-bench coalescing race).
 *  Position is the fallback for messages without a horizon (pre-horizon logs). Returns the
 *  news itself: attention classes it (§2) rather than waking on its mere existence. */
type News = MessageEvent | AlarmEvent | ToolResultEvent | PermissionResponseEvent;
function newsOf(events: Event[], session: Session): News[] {
  // news = a message our side didn't produce (§3 ownVoice) — which now includes the
  // principal's rows: they carry agent.id (and, typed into the session, session_id),
  // but input never carries a turn_id, so it stays answerable — OR an alarm, which is
  // the agent's own past self arriving with something to say (§10): harness-authored, so
  // never our voice, and unanswered until a turn reads past it like any other news — OR
  // an update on one of our calls (§9): the harness telling what the call set in motion
  // did after its answer — OR a deny on one of our asks (§9), the principal's or the
  // lapse's: the call never runs, so the ruling is the whole of its word, and the turn that
  // reads it is where the agent redrafts. An allow is news through the outcome its errand
  // reports; the agent's own withdrawal (turn_id) is no news to it. A room's change is no
  // news anywhere, a named session's rooms and the mind's included: it informs, read when
  // something else opens a turn (§2). Whether news wakes is `attention`'s: a quiet one
  // waits for a turn something else opens
  const news = (e: Event): e is News =>
    e.type === "alarm" || isUpdate(e, session) || denied(e, session) ||
    (e.type === "message" && !ownVoice(e, session) && !silenced(e) && !roomOnly(e));
  const last = lastClosing(events, session);
  if (last === -1) return events.filter(news);
  // the horizon as a POSITION — the window may be re-sorted for display (§5); past an
  // unload's closing it is the notice, which is answered, and what reached the turn is not
  return events.slice(answeredThrough(events, session, last) + 1).filter(news);
}

/** Who asked for the work `v` opens (`Cause`, §9 presence). A think is asked for when its
 *  news holds the principal's line in the session's own room, a reminder coming due there,
 *  or the principal's deny; it is the world's when the news is only other rooms' and
 *  sign-outs. An act that runs a ruling is the principal's. The rest has no cause of its
 *  own: a checkpoint, an unload, the turn over an unload's notice, a cut turn going on, an
 *  act finishing its own calls, a think over an update on a call or a lapse. */
export function causeOf(
  events: Event[],
  session: Session,
  v: Decision,
  rulings = 0,
): Cause | undefined {
  if (v === "act") return rulings > 0 ? "asked" : undefined;
  if (v !== "think") return undefined;
  const news = newsOf(events, session).filter((e) =>
    !unloadOf(e) && !isUpdate(e, session) && !lapse(e)
  );
  if (news.length === 0) return undefined;
  return news.some((e) =>
      e.envelope.conversation.address === session.conversation && !signedOutOf(e)
    )
    ? "asked"
    : "world";
}

/** A result that is no reason to wake: a late one its tool marked quiet (`Payload.quiet`),
 *  or the answer to a script's call, which the script already holds (`Extra.bash`). */
function quiet(e: Event): boolean {
  return e.type === "tool_result" && (e.payload.quiet === true || scripted(e) !== undefined);
}

/** A lapse: the deny nobody gave. News, no reason to wake. */
function lapse(e: Event): boolean {
  return e.type === "permission_response" && e.parts[0].data.lapsed === true;
}

/** A deny someone else gave one of this session's asks: the principal's, or the lapse's.
 *  The response lands in the card's room, the session's own. */
function denied(e: Event, session: Session): e is PermissionResponseEvent {
  return e.type === "permission_response" && e.payload.turn_id === undefined &&
    e.parts[0].data.behavior === "deny" &&
    e.envelope.conversation.address === session.conversation;
}

/** All our uses have results but no turn output followed ⇒ the closing think is owed.
 *  Turn output = our thinking / tool_use / home message; a directed peer send is not. Any
 *  result counts, a late one too — an errand's outcome, an update — but one its tool marked
 *  quiet: that waits for a turn something else opens. */
function unclosedChain(events: Event[], session: Session): boolean {
  const uses = new Set(
    events
      .filter((e) => e.type === "tool_use" && ownComplex(e, session))
      .map((e) => e.id),
  );
  if (uses.size === 0) return false;
  let lastResult = -1;
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.type === "tool_result" && !quiet(e) && uses.has(e.payload.ref_id)) {
      lastResult = i;
    }
  }
  if (lastResult < 0) return false;
  return !events.slice(lastResult + 1).some((e) =>
    ownVoice(e, session) &&
    (e.type === "thinking" || e.type === "tool_use" ||
      (e.type === "message" && e.envelope.conversation.address === session.conversation))
  );
}

/* ── the invocation ───────────────────────────────────────────────────── */

/** Turn input + the wake policy (`Wake`, §2 attention) + the permission table (§9) —
 *  main funnels every field from the catalog (org/agent config, config.ts). */
export interface AgentConfig extends TurnConfig, Wake {
  /** The tools offered to the model, by name (§9) — built-ins and exec alike; main
   *  funnels it from `agent.tools`. Unset ⇒ every tool the deployment has. The offer is
   *  config's to shape: a coding-agent deployment simply leaves `send` off the list. */
  tools?: string[];
  /** Permission policy as DATA (§9) — the table `gate` is compiled from; main funnels it
   *  from org/agent config. Unset ⇒ the catalog's `DEFAULT_RULES`. */
  rules?: Rule[];
  /** The compiled policy, for callers that would rather write the predicate than the table
   *  (tests, task mode). Overrides `rules`. */
  gate?: Gate;
  /** The floor in EVENT TIME: nothing older than this is ever owed. A FIXED instant, decided
   *  once when the agent comes up (main: start − `backlogHours`), not a distance from now —
   *  a moving bound would keep re-deciding what "old" means under the agent's feet, and the
   *  thing being bounded is a one-time question: what backlog did it inherit? Coming up is
   *  when a pile of unanswered messages is history rather than a mandate; from then on the
   *  checkpoints are the window's floor (`windowOf`). Older rows stay readable through
   *  `search` (§6). */
  since?: string;
}

/** A tool outcome carrying ATTACHMENTS (§5 media): `files` are local paths the result
 *  hands the model — they ride the tool_result event as FileParts, and render shows the
 *  inlineable ones as real blocks (the `aread`-an-image loop). Plain Json = no files. */
export interface ExecOutcome {
  output: Json;
  files: string[];
  /** The work goes on after this answer (`Payload.async`), and updates follow. */
  async?: true;
  /** The answer is a failure that still has work going on: an error that can be async,
   *  where a throw cannot. */
  is_error?: true;
  /** What this call tells after its answer wakes nobody (`Payload.quiet`): a tool's own
   *  word on its late results — the outcome an errand runs, the updates that follow. */
  quiet?: true;
}

/** The call an executor runs: its `tool_use` and the step that made it, which is what an
 *  update about it is written against (`Payload.update`). */
export interface CallRef {
  id: EventId;
  turn_id: string;
}

/** What a run was, beside what it said: the facts a tool reports of its own execution —
 *  the shell's exit status, and the size of everything it printed before any window cut
 *  it. They ride the result's `extra.exec` with the run's wall time, for the operator; the
 *  model reads the output alone. */
export interface ExecFacts {
  exit_code?: number;
  bytes?: number;
}

/** A result's `extra.exec`: the reported facts, the wall time act measured around the
 *  call, and `bytes` defaulting to the size of the output as it landed. */
export interface ExecRecord extends ExecFacts {
  duration_ms: number;
  bytes: number;
}

/**
 * A service's address book, both legs (§9). The book itself stays the service's: these
 * ask it, and hold nothing. Each leg answers within its call and keeps no queue, so a
 * tool result is the outcome and a throw is the failure the caller re-decides on.
 *
 * `write` saves `address` as `name` — absent, the name the wire knows them by, or none —
 * or takes the entry out, and answers the name the wire took. `lookup` is the read: a
 * query the way a person searches their own phone, answering the entries that match it.
 * A service may keep one leg and not the other; a book nobody can write is still worth
 * reading.
 */
export interface ContactPort {
  write?: (req: {
    connection: string;
    address: string;
    name?: string;
    remove?: boolean;
  }) => Promise<{ name?: string }>;
  /** Entries matching `query` on one account. Answers names the ACCOUNT gave: the same
   *  word `sender.saved` marks on a message. How many is the service's own cap. */
  lookup?: (req: {
    connection: string;
    query: string;
  }) => Promise<{ name: string; address: string }[]>;
  /** What the wire shows of an address nobody here has written to: whether an account
   *  answers there, and the name it goes by when the wire tells (a business's). */
  profile?: (req: {
    connection: string;
    address: string;
  }) => Promise<{ exists: boolean; name?: string; about?: string }>;
}

/** Who a rooms leg acts as (§4): the account the act rides — the connection a send there
 *  would ride — and the agent acting, whose own grant on that account the port prefers,
 *  the way the dispatcher's token resolver does. */
export interface RoomsActor {
  connection: string;
  agent: string;
}

/**
 * A service's rooms — the conversations its API opens and changes — as a port (§9), one
 * per service that has such an API. The rooms stay the service's: these ask it and hold
 * nothing; what the log sees of a change is the wire's own line about it, and the mirror
 * fills the map from there. Each leg answers within its call and keeps no queue, so a
 * tool result is the outcome and a throw is the failure the caller re-decides on.
 *
 * A leg is per ACCOUNT, and a grant is able exactly as far as its consent goes: a leg
 * the grant lacks the scope for is the leg's own refusal, naming the scope, so an account
 * signed in before the scope was asked simply cannot until it signs in again. A service
 * keeps the legs its API has; `conversation` offers on a wire what its port has, and
 * `send` opens a room there through `open`.
 *
 * `members` are addresses on the wire, as `sender.address` spells them. `open` takes a
 * list: unnamed, the direct room of these members — whether the wire has one for a list
 * and how long a list it takes is the service's own rule; named, a `group` (private) or a
 * `channel` (public). It answers the address messages there will carry.
 */
export interface RoomsPort {
  open?: (
    req: RoomsActor & {
      members: string[];
      name?: string;
      kind: "direct" | "group" | "channel";
    },
  ) => Promise<{ address: string; kind?: "direct" | "group" | "channel"; name?: string }>;
  /** The address of the direct room with one person, by any address of theirs the wire
   *  takes: asked, and never opened, since it is what a send is judged by. Undefined where
   *  there is none, and a throw where the wire could not be asked. A wire with no such leg
   *  files a person's room under the address given. */
  direct?: (req: RoomsActor & { member: string }) => Promise<string | undefined>;
  /** Who is in a room, with the names the wire gives them. */
  members?: (
    req: RoomsActor & {
      conversation: string;
    },
  ) => Promise<{ address: string; name?: string }[]>;
  /** Whether a line in a conversation can mention people (§3 mentions), and how: undefined
   *  ⇒ it cannot, and its `@` is a character (a mail thread); else `native` matches the
   *  handles the wire links by itself, which go as written when nobody there goes by them.
   *  No conversation: a room `open` makes. */
  mentions?: (conversation?: string) => Promise<{ native?: RegExp } | undefined>;
  join?: (req: RoomsActor & { conversation: string }) => Promise<void>;
  leave?: (req: RoomsActor & { conversation: string }) => Promise<void>;
  add?: (req: RoomsActor & { conversation: string; members: string[] }) => Promise<void>;
  remove?: (req: RoomsActor & { conversation: string; members: string[] }) => Promise<void>;
  rename?: (req: RoomsActor & { conversation: string; name: string }) => Promise<void>;
}

/** An exec-plane tool: its schema, worded from its doc (tooldoc.ts), + its executor.
 *  Executors should throw on failure. */
export interface ExecTool extends ToolShape {
  /** `report` takes the run's facts (`ExecFacts`), said before the outcome returns or
   *  throws — a failure has an exit status too. */
  execute: (
    input: Json,
    signal: AbortSignal,
    report?: (facts: ExecFacts) => void,
    call?: CallRef,
  ) => Promise<Json | ExecOutcome>;
  /** The outcome of a call a crashed turn left unanswered, from what it left where it ran
   *  (a bash call's job, §9); undefined when it left nothing, and the call is answered
   *  orphaned. Throws as `execute` does. */
  recover?: (input: Json, call: CallRef) => Promise<Json | ExecOutcome | undefined>;
  /** How a call READS to a person — the approval card, the anchor's pending list, the
   *  mirror's tool line (§9). Optional: `describeCall`'s default already renders a
   *  one-argument tool as `bash(git status)`, which is what most tools want. */
  describe?: Describe;
  /** What the approval card lays out beside the call's line, for a call a person judges
   *  better as rows (§9): a publish's artifact. Throws when the call can't run as asked:
   *  the error answers it, and no card goes up for a call bound to fail. */
  card?: (input: Json) => Promise<Pick<PermissionAsk, "artifact">>;
}

/** An output's size in UTF-8 bytes: a string's own, anything else as its JSON. */
function sizeOf(output: Json): number {
  const text = typeof output === "string" ? output : JSON.stringify(output) ?? "";
  return new TextEncoder().encode(text).length;
}

function isOutcome(x: Json | ExecOutcome): x is ExecOutcome {
  return typeof x === "object" && x !== null && !Array.isArray(x) &&
    "output" in x && Array.isArray((x as { files?: unknown }).files);
}

export interface XiPorts {
  /** Publish · read · lock — plus the connection slices the send path needs (§6):
   *  `agents` to recognize a peer's name, `upsertMemberships` to enroll a room's members,
   *  the conversation rows a group or channel is recorded in and read back by name,
   *  `aliases` to recognize the chats that mirror the mind so a send at them is refused
   *  rather than gated — and the standing half of the permission table (§9): `remembered`
   *  compiles into the gate, `remember` is where a scoped verdict lands. NOT `Subscriber`:
   *  the tail belongs to main (§2). The lock is a store capability so a turn's writes and
   *  its release can share one transaction later. */
  log:
    & Appender
    & Reader
    & Locker
    & Pick<Registry, "agents">
    & { principalsOf(agentId: string): Promise<string[]> }
    & Pick<Standing, "remember" | "remembered">
    & Pick<
      Connections,
      | "upsertMemberships"
      | "aliases"
      | "connections"
      | "membersOf"
      | "deleteMemberships"
      | "createConversation"
      | "conversation"
      | "conversations"
      | "renameConversation"
      | "closeConversation"
    >
    & Pick<Gates, "gates" | "owed">
    & Pick<Sweeper, "withdraw">;
  docs: Docs;
  /** The agent's history (§6): the log as the AGENT reads it, whichever of its sessions is
   *  asking — what `search` reads. The window stays the session's own view (`log`); this
   *  reaches every room of the agent's, its siblings' included. Read-only, and main lifts
   *  it off the same connections map. Absent (an edge port, a test): `log` answers. */
  history?: Pick<Reader, "read" | "names">;
  /** The model edge. main picks it (Anthropic today) and it travels down the chain unchanged
   *  — the transport is where another provider adapts in, so nothing above it changes. */
  transport: ModelTransport;
  /** The decision model's edge (§2): the metered transport WITHOUT the mind's keeper, so a
   *  judgment never stands the keeper's ping down. Absent: no room is judged. */
  decision?: ModelTransport;
  exec?: Record<string, ExecTool>; // bash + MCP; send/search are built-in
  /** The address book's write side (§9), one port per service that keeps one — main wires
   *  whatsapp's where the connection is declared. The `contact` tool is offered when any
   *  is here and refuses an account whose service has none. */
  contact?: Record<string, ContactPort>;
  /** The rooms of the wires (§9), one port per service whose API opens and changes
   *  conversations — main wires each where the connection is declared. `send` opens a
   *  room on a wire through it, and `conversation` reaches a wire conversation through
   *  it; a service with none keeps its rooms to itself. */
  rooms?: Record<string, RoomsPort>;
  /** What a send's parts are on a wire, a message at a time (§3), one port per service that
   *  takes them as several: `send` writes a row for each. A service with none takes them all
   *  in one. */
  messages?: Record<string, (parts: Part[]) => Part[][]>;
  /** The files port (§9): what `send({files})` and a tool's attachments resolve through —
   *  the sandbox's, naming what the agent may attach. Absent (a test): the process's own
   *  filesystem, unscoped. */
  files?: Files;
  /** The bytes behind a stored attachment (§5), for the trailing-region blocks: the file
   *  adapter locally, a blob store on the edge. Absent (a test): markers only. */
  media?: MediaLoader;
  onDelta?: Emit; // → the harness stream (fire-and-forget)
  /** The decision, disclosed the moment it is made — fire-and-forget like onDelta: main
   *  fans it to the door's tailers as a turn edge ({status}), the one fact an attach
   *  client cannot compute for itself. `cursor` is the last event the deciding read saw;
   *  `cause`, who asked for the work (`causeOf`), is what presence reads (§9). */
  onDecision?: (verdict: Decision, cursor: string | undefined, cause?: Cause) => void;
  ambient?: () => Promise<string[]>; // env lines (cwd·git·jobs) for the anchor (§5); edge: absent
  /** The artifacts the agent reaches (§9): the anchor's `artifacts` section, and what
   *  `cancel` takes down by folder or link. Absent: no artifacts served. */
  artifacts?: ArtifactsPort;
  bins?: () => Promise<BinDir[]>; // the org folder's programs on PATH, for the prefix (§5)
}

/**
 * The window (§5): the session's latest checkpoint and every visible row after what it
 * covers. The floor is the record itself, a POSITION in the log's own order: it stands
 * still from one checkpoint to the next, so the prompt's prefix — the first bytes a cache
 * matches — is byte-identical across every turn between, and a late-stamped row (an
 * offline sync, a lagged webhook) is inside by where it landed, whatever its clock says.
 * Before the first checkpoint the floor is `since`. Nothing past the floor is left
 * unread: the agent's own history is what checkpoints bound, and a flood of the world's
 * is what render caps (the WUM cap) — the read loads, the prompt is shaped elsewhere.
 */
export async function windowOf(log: Pick<Reader, "read">, since?: string): Promise<Event[]> {
  const [floor] = await log.read({ types: ["summary"], limit: 1 });
  const rows = await log.read({
    ...(floor?.type === "summary" ? { afterId: floor.payload.covers[1] } : {}),
    ...(since ? { after: since } : {}), // the boot floor, fixed (§5)
    silenced: false, // imported history and muted/archived-chat traffic are not news: they
    //   wake nothing and render nowhere — `search` is the door (§5)
  });
  // a checkpoint stamped before the boot floor is still the record the window opens on
  return floor && !rows.some((e) => e.id === floor.id) ? [floor, ...rows] : rows;
}

/**
 * What `<before>` and `re` draw from beyond the window (§5): past a checkpoint, each room
 * the window shows, its newest rows below the floor; the rows a line points at that the
 * window lacks, wherever the log holds them; and for each of those older than every row of
 * its room in view, how many lie between. Rooms are read by id below a floor that stands
 * still, so the same window reads the same pool.
 */
export async function beforePool(
  log: Pick<Reader, "read">,
  window: Event[],
  session: Session,
): Promise<BeforePool> {
  const floor = window.findLast((e): e is SummaryEvent => e.type === "summary");
  const end = floor?.payload.covers[1];
  const room = (e: Event) => ({
    service: e.envelope.service,
    connection: e.envelope.connection_address,
    conversation: e.envelope.conversation.address,
  });
  const shown = window.filter((e): e is MessageEvent =>
    e.type === "message" && (end === undefined || e.id > end) && !silenced(e) &&
    e.envelope.conversation.address !== session.conversation
  );
  const newest = new Map<string, MessageEvent[]>();
  if (end !== undefined) {
    // measured from the checkpoint, a row of the log, so a restart reads the same pool
    const reach = new Date(Date.parse(floor!.ts) - BEFORE_HOURS * 3_600_000).toISOString();
    // `id ≤ end`: ids are fixed-width, so nothing sorts between `end` and `end` + "0"
    const rooms = new Map(shown.map((e) => [roomKey(e), e]));
    await Promise.all([...rooms].map(async ([k, e]) => {
      const rows = await log.read({
        ...room(e),
        beforeId: `${end}0`,
        after: reach,
        types: ["message"],
        copies: false, // the room never saw a mirror's copy
        limit: BEFORE_READ,
      });
      newest.set(k, rows as MessageEvent[]);
    }));
  }
  const rows = [...newest.values()].flat();
  // the referents nothing read yet: of the window's lines, and of the rooms' newest rows
  const had = new Set([...window, ...rows].map((e) => e.envelope.external_id));
  const wanted = new Set<string>();
  for (const e of [...shown, ...rows]) {
    const ref = e.payload?.ref_external_id;
    if (typeof ref === "string" && !had.has(ref)) wanted.add(ref);
  }
  // the oldest row of each room in view: where a far referent's gap is counted to
  const oldest = new Map<string, Event>();
  for (const e of [...rows, ...shown]) {
    const held = oldest.get(roomKey(e));
    if (!held || e.id < held.id) oldest.set(roomKey(e), e);
  }
  const refs: MessageEvent[] = [];
  const between: Record<EventId, number> = {};
  await Promise.all([...wanted].map(async (externalId) => {
    const [r] = await log.read({ externalId, types: ["message"], limit: 1 });
    if (r?.type !== "message") return;
    refs.push(r);
    const after = oldest.get(roomKey(r));
    if (!after || after.id < r.id) return;
    const gap = await log.read({
      ...room(r),
      afterId: r.id,
      beforeId: after.id,
      types: ["message"],
      copies: false,
      first: GAP_READ,
    });
    between[r.id] = gap.length;
  }));
  // the session's own room points by `ref_id`, at a row of the room: what its principal's
  // lines act on that the window lacks, read by id (`id ≤ id`, as above)
  const held = new Set(window.map((e) => e.id));
  const acted = new Set(
    window.flatMap((e) =>
      e.type === "message" && e.envelope.conversation.address === session.conversation
        ? [actedOn(e)]
        : []
    ).filter((id): id is EventId => id !== undefined && !held.has(id)),
  );
  const home: Event[] = [];
  await Promise.all([...acted].map(async (id) => {
    const [r] = await log.read({ beforeId: `${id}0`, limit: 1 });
    if (r?.id !== id || r.envelope.conversation.address !== session.conversation) return;
    if (r.type === "message") home.push(r);
    if (r.type !== "tool_use") return;
    const answer = await answerOf(log, r);
    home.push(r, ...(answer ? [answer] : []));
  }));
  home.sort((a, b) => a.id < b.id ? -1 : 1);
  return { rows, refs, between, home };
}

/** What a session's prompt is built from (§5): its window — the checkpoint it opens on and
 *  every row after what it covers — and what `<before>` and `re` draw from beyond it. The
 *  log's retention holds these rows whatever their age (`retention.ts`), so no prompt an
 *  agent reads changes under it. */
export async function builtFrom(
  log: Pick<Reader, "read">,
  session: Session,
  since?: string,
): Promise<EventId[]> {
  const window = await windowOf(log, since);
  const pool = await beforePool(log, window, session);
  return [...window, ...pool.rows, ...pool.refs, ...pool.home].map((e) => e.id);
}

/** One xi invocation: poke → owed → (think/act: acquire-or-exit → work) → return what it
 *  decided — `"held"` when the lease was taken (someone is on it: busy by definition),
 *  `"lost"` when this turn was declared dead mid-work and its writes refused,
 *  `undefined` when the trigger was irrelevant (no read happened; nothing to say). */
export async function xi(
  config: AgentConfig,
  ports: XiPorts,
  trigger?: Event,
): Promise<Decision | "held" | "lost" | undefined> {
  // 1. the gate — free: no read, no lease. Most invocations end here (§2)
  if (trigger && !relevant(config, trigger)) return;

  // 2. the lease. Taken BEFORE the read: one read per invocation, and the read is then
  //    already up to date w.r.t. whatever landed while we were acquiring. Keyed by the
  //    SESSION (§4): the lock serializes one session's turns; siblings run concurrently.
  const name = `turn-${sessionAddress(config.agentId, config.sessionId)}`;
  const lock = ports.log.lock(name);
  const got = await lock.acquire();
  // no retry: someone is on it. A turn's end pokes; an `ignore` end does not, and the host
  // that saw "held" owes the session one more look for that case (main's re-poke)
  if (got === "held") return "held";
  // the interrupt is the lease's (§2), armed with it and BEFORE the read: a cancel that
  // lands while the window is being read cuts this turn, never the next one
  const signal = lock.signal();

  const session: Session = {
    id: config.sessionId,
    agentId: config.agentId,
    conversation: sessionAddress(config.agentId, config.sessionId),
  };
  // policy is a TABLE (§9): no tool is special
  const gate = await gateFor(config, ports);
  // 3. decide, under the lease and from a fresh window — so it can't act on a stale verdict
  //    (another holder may have finished this very work while we were being invoked).
  //    The port is scoped (§6): visibility applies inside the read, so the floor is this
  //    session's own checkpoint and the window holds visible rows only — xi never sees, nor
  //    re-checks, what policy hides. The ONE read: the work's input as well as the
  //    decision's (§2).
  // The decision model's lights are set aside here, before any rule reads the window: no
  // positional rule, render or tool ever meets one, and `decide` reads them apart.
  const read = await windowOf(ports.log, config.since);
  const events = read.filter((e) => e.type !== "light");
  // the rooms with news no light covers are judged now, under the lease; their lights land
  // with whatever this invocation ends on
  const lit = read.filter((e): e is LightEvent => e.type === "light");
  const fresh = await lightUp(events, session, config, ports, lit, signal);
  const lights = [...lit, ...fresh];
  // the rulings still owed are STANDING state, read off the store (§9): a card asked before
  // the window's floor is as open as one asked a minute ago
  const owed = await ports.log.owed(session.agentId, session.id);
  const v = decide(events, session, config, Date.now(), owed, lights);
  ports.onDecision?.(v, events.at(-1)?.id, causeOf(events, session, v, owed.length));
  if (v === "ignore") {
    try {
      if (fresh.length > 0) await ports.log.publishAndRelease(fresh, lock.lease());
    } catch (err) {
      if (!(err instanceof LeaseLost)) throw err;
      return "lost"; // a successor judges the same rooms from the same window
    } finally {
      await lock.release();
    }
    return v;
  }

  // 4. the work, and 5. the end: ONE transaction holding its last events AND the release, so
  //    the wake they fire can never find the lease still held. Publishing first and releasing
  //    after is the stalled-cycle bug: that wake bounces, and nothing wakes again (§2).
  let last: Draft<Event>[];
  try {
    // a think cut before it began has nothing to answer: the principal's row closes it. An
    // act still answers its calls, each `cancelled` unrun, so none is left for a later turn
    last = v === "act"
      ? await act(events, got === "stolen", session, config, gate, ports, signal)
      : signal.aborted
      ? []
      : v === "unload"
      ? await raiseUnload(events, session, config, ports)
      : v === "think"
      ? [
        ...await standingDenies(events, session, ports),
        ...await think(events, config, ports, signal),
      ]
      : await think(events, config, ports, signal, v);
  } catch (err) {
    await lock.release(); // nothing to pair the release with
    throw err;
  }
  try {
    const landed = (await ports.log.publishAndRelease([...fresh, ...last], lock.lease()))
      .filter((e) => e.type !== "light");
    // the verdict the turn's own end implies, disclosed here: a closing message pokes the
    // next invocation, which discloses again, but a terminal error or a cancel wakes
    // nothing on purpose (`relevant`), and the idle they leave would otherwise go unsaid
    const after = [...events, ...landed];
    const next = decide(after, session, config, Date.now(), owedOf(after, session), lights);
    ports.onDecision?.(
      next,
      landed.at(-1)?.id,
      causeOf(after, session, next, owedOf(after, session).length),
    );
  } catch (err) {
    // declared dead mid-turn: a successor took the lease and is redoing this window from
    // the same events. Dropping the work is the point — landing it would publish the turn
    // twice. Loud, because a live turn losing its lease means the process stalled past the
    // TTL, and that is worth seeing.
    if (err instanceof LeaseLost) {
      console.error(`[xi] ${name}: ${err.message}, ${last.length} event(s) dropped`);
      return "lost";
    }
    throw err;
  } finally {
    // the lease row is already gone (the transaction dropped it), but the HEARTBEAT is this
    // object's, and only this object can stop it — the release doubles as that off-switch.
    await lock.release();
  }
  return v;
}

/* ── the decision model's look (§2) ───────────────────────────────────── */

/** Judge each room `judgeable` names, in parallel, through the decision port: a light for
 *  every answer, none for a call that failed or a room it could not read. */
async function lightUp(
  events: Event[],
  session: Session,
  config: AgentConfig,
  ports: XiPorts,
  lights: Lit[],
  signal: AbortSignal,
): Promise<Draft<LightEvent>[]> {
  const d = config.decision;
  if (!ports.decision || !d?.enabled) return [];
  const rooms = judgeable(events, session, config, Date.now(), lights);
  if (rooms.length === 0) return [];
  // the rooms judged are the ones in view: a profile about one of them loads with it
  const whereOf = (room: string): Where | undefined => {
    const last = events.findLast((e) => e.envelope.conversation.address === room);
    return last && { service: last.envelope.service, address: room };
  };
  const cascade = {
    agent: config.agentId,
    inView: rooms.map(({ room }) => whereOf(room)).filter((w): w is Where => w !== undefined),
  };
  const instruction = await ports.docs.read(cascade, {
    scope: "system",
    kind: "instruction",
    name: "decision",
  });
  if (instruction === null) {
    console.error("[decision] system/decision.md is missing: no room was judged");
    return [];
  }
  const docs = await ports.docs.list(cascade);
  const today = await dayOn(config, ports, cascade, docs);
  const standing = standingOf(docs);
  const transport = ports.decision;
  const now = Date.now();
  const clock = {
    now,
    zone: config.timezone,
    engagedMinutes: config.engagedMinutes ?? DEFAULT_ENGAGED_MINUTES,
    ...lookAhead(events, session, config, now),
  };
  const judged = await Promise.all(rooms.map(async ({ room, news }) => {
    const last = events.findLast((e) => e.envelope.conversation.address === room);
    const where = whereOf(room);
    if (!last || !where) return undefined;
    const slice = sliceOf(
      events,
      room,
      new Set(news.map((e) => e.id)),
      session,
      today,
      clock,
      aboutOf(docs, where),
    );
    const j = await judge(transport, d, instruction, slice, signal, standing);
    return j ? lightOf(session, room, last.id, j, d.model) : undefined;
  }));
  return judged.filter((l): l is Draft<LightEvent> => l !== undefined);
}

/* ── think: one locked turn ───────────────────────────────────────────── */

/** One loader for the process: a tool loop re-renders the same attachments step after
 *  step, and the bytes under a uri never change (content-named, §8). */

async function think(
  events: Event[],
  config: AgentConfig,
  ports: XiPorts,
  signal: AbortSignal,
  what: "think" | "compact" = "think",
): Promise<Draft<Event>[]> {
  const home = sessionAddress(config.agentId, config.sessionId); // where this turn speaks (§4)
  const cascade = { agent: config.agentId, inView: inViewOf(events) };
  // each profile with the names its person wore on the wire and it never wrote down (§8)
  const docs = await withWorn(await ports.docs.list(cascade), ports.log);
  // the anchor (§5): the volatile environment, plus what is still in the air. A pending gate
  // is STATE, not history — the transcript already closed those calls with
  // `pending_approval`, so the only place they belong is the block that is rewritten every
  // turn. It also self-corrects: an ask that gets answered simply stops being listed.
  const held = await heldOf(config, ports);
  const surfaces = surfacesIn(held);
  const org = await company(config, ports);
  const ambient = [
    ...(ports.ambient ? await ports.ambient() : []),
    ...downOn(held, config.timezone, Date.now(), machine.since()),
    ...(await dayOn(config, ports, cascade, docs)),
    ...waitingOn(
      await ports.log.gates({ agentId: config.agentId, sessionId: config.sessionId }),
      config,
    ),
    ...unansweredOn(
      events,
      { id: config.sessionId, agentId: config.agentId, conversation: home },
      new Set(surfaces.map(accountOf)),
      config.timezone,
    ),
    ...typingOn(events, Date.now()),
    ...(await hushedOn(events, config.since, ports.log)),
    ...(ports.artifacts ? await ports.artifacts.standing() : []),
  ];
  // ONE turn per invocation, and `decide` said which: a think, or — nothing owed and the
  // window over budget — the checkpoint, whose summary's insert wakes the next look (§5). A
  // paced/truncated turn continues via `meta.stop` and `decide` (§2). xi only gathers the
  // I/O, the same for both.
  const bins = ports.bins ? await ports.bins() : undefined;
  // each tool's words are its doc (tooldoc.ts), read fresh like any doc
  const tools = await wordedAll(
    specsOf(ports, config, await accounts({ id: config.agentId }, ports)),
    (name) => ports.docs.read(cascade, { scope: "system", kind: "tool", name }),
  );
  // what this request is made of, stamped on the step only when it differs from the last
  // set this session stamped (inputs.ts)
  const inputs = what === "think"
    ? await inputsOf({
      docs,
      read: (ref) => ports.docs.read(cascade, ref),
      tools,
      ...(bins ? { bins } : {}),
      settings: settingsOf(config),
      version: VERSION,
    })
    : undefined;
  const stamped = stampsOf(ports.log);
  const fresh = inputs !== undefined && !sameInputs(stamped.get(home), inputs);
  const out = await (what === "compact" ? checkpoint : nu)(
    {
      events,
      docs,
      docsOn: ports.docs.on,
      ...(bins ? { bins } : {}),
      tools,
      ...(fresh ? { inputs } : {}),
      config,
      surfaces: surfaces.map(surfaceOf),
      principals: org.principals,
      members: org.rest,
      // the account behind each surface, as the service names it (`extra.name`, recorded
      // by the connector) — `<conn name>`: the string the wire stamps on the account's own
      // lines, read as the account and not as a person in the room (§5)
      connections: Object.fromEntries(
        surfaces.flatMap((c) =>
          typeof c.extra?.name === "string" && c.extra.name ? [[c.address, c.extra.name]] : []
        ),
      ),
      processors: config.processors,
      ambient,
      // trailing-region media → real image/document blocks (§5): render names the uris it
      // will inline, the port answers with the bytes, render gets the table
      media: await mediaFor(
        events,
        { id: config.sessionId, agentId: config.agentId, conversation: home },
        ports.media,
        config.compactAt,
      ),
      // each room's past below the checkpoint's floor, for its `<before>` (§5)
      before: await beforePool(
        ports.log,
        events,
        { id: config.sessionId, agentId: config.agentId, conversation: home },
      ),
      ...(config.since ? { floor: config.since } : {}),
      // who is one of us (§4, §5): the roster's names, and who steers this agent — live
      roster: {
        names: Object.fromEntries(
          (await ports.log.agents()).map((a) => [a.agentId, a.name ?? a.agentId]),
        ),
        principals: await ports.log.principalsOf(config.agentId),
      },
      // the checkpoint instruction is a DOC (§5/§8) — editable like any instruction
      compactPrompt: () =>
        ports.docs.read(cascade, { scope: "system", kind: "instruction", name: "compaction" }),
      signal,
    },
    ports.transport,
    ports.onDelta,
  );
  if (fresh && out.some((e) => e.extra?.inputs !== undefined)) stamped.set(home, inputs);
  return out;
}

/** The conversations the window holds an event of: what a conditional doc loads with (§8).
 *  A session's memberships are whole connections, so the window is what it has in view. */
function inViewOf(events: Event[]): Where[] {
  const seen = new Map<string, Where>();
  for (const { envelope: { service, conversation: { address } } } of events) {
    seen.set(`${service}\n${address}`, { service, address });
  }
  return [...seen.values()];
}

/** The input set each session last stamped into a log, by its room — the process's own
 *  memory, so the first step after a start stamps its set again. */
const stamps = new WeakMap<object, Map<string, Inputs>>();
function stampsOf(log: object): Map<string, Inputs> {
  let m = stamps.get(log);
  if (!m) stamps.set(log, m = new Map());
  return m;
}

/** The agent's settings that shape a request, as one input. */
function settingsOf(config: AgentConfig): Record<string, unknown> {
  return {
    model: config.model,
    maxTokens: config.maxTokens,
    effort: config.effort ?? null,
    compactAt: config.compactAt ?? null,
    keepRecent: config.keepRecent ?? null,
    timezone: config.timezone ?? null,
    locale: config.locale ?? null,
    tools: config.tools ?? null,
    rules: config.rules ?? null,
  };
}

/** The trailing attachments' bytes (§5): render says which uris it will inline
 *  (`wantedMedia`, the request budget), the port answers each, and render gets a table —
 *  so the I/O is xi's and render stays pure. A uri the port declines keeps its marker. */
export async function mediaFor(
  events: Event[],
  session: Session,
  load: MediaLoader | undefined,
  compactAt: number | undefined,
): Promise<Map<string, MediaBlock>> {
  const table = new Map<string, MediaBlock>();
  if (!load) return table;
  for (const uri of wantedMedia(events, session, compactAt)) {
    const b = await load(uri);
    if (b) table.set(uri, b);
  }
  return table;
}

/** File references resolved through the files port (§9): the parts they send as, each
 *  kept the moment it is named, and the paths the agent named them by, per uri — what
 *  `extra.paths` keeps. */
export async function attached(
  refs: string[],
  port: Files,
): Promise<{ parts: FilePart[]; paths: Record<string, string> }> {
  const parts: FilePart[] = [];
  const paths: Record<string, string> = {};
  for (const ref of refs) {
    const { part, named } = await port.resolve(ref);
    parts.push(part);
    if (named !== undefined) paths[part.file.uri] = named;
  }
  return { parts, paths };
}

/** A tool outcome's attachments (§5 media), resolved through the files port: the parts
 *  the result carries, the paths they were named by, and the refusals. A path that
 *  vanished mid-turn drops; one outside the agent's ground is refused, and the refusal is
 *  SAID in the output, because the model asked for bytes and must learn why none came. */
export async function attachmentsOf(
  files: string[],
  port: Files,
): Promise<{ parts: FilePart[]; paths: Record<string, string>; refused: string[] }> {
  const parts: FilePart[] = [];
  const paths: Record<string, string> = {};
  const refused: string[] = [];
  for (const f of files) {
    try {
      const one = await attached([f], port);
      parts.push(...one.parts);
      Object.assign(paths, one.paths);
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) continue;
      refused.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { parts, paths, refused };
}

/** Without a files port (a test), a reference has nowhere to resolve. */
const NO_FILES: Files = {
  resolve: (ref) => Promise.reject(new Error(`${ref}: no files to attach here`)),
  folder: (ref) => Promise.reject(new Error(`${ref}: no files here`)),
  locate: (ref) => Promise.reject(new Error(`${ref}: no files here`)),
};

/** The anchor's standing lists (§5): what is still in the air — background jobs, surfaces
 *  down, open approvals, unanswered conversations — one grammar, so the model reads them
 *  as one kind of fact. A section is present only while it has items:
 *
 *    <section> — <n> <things>:
 *    · <what> — <when> · <handle>
 *
 *  `what` is the item in the model's own words (the command, the call, the room's name);
 *  `when` is a verb and a stamp on the org's clock (`asked`, `since`) or a duration (`running`, for a job); `handle` is what acts on it — `id` for
 *  `cancel`, `pid` for `kill`. A conversation's handle is its name, which `send` and
 *  `search` both take, so its slot carries the one flag that changes whether to open it. */

/** The accounts this agent holds (§4, §6), by `holds`'s rule: none once it is off the roster.
 *  What is down among them is the anchor's to say, a self-only account included: what is
 *  written to steer from there stops reaching the mind. */
async function heldOf({ agentId }: AgentConfig, ports: XiPorts): Promise<ConnectionRow[]> {
  const me = (await ports.log.agents()).find((a) => a.agentId === agentId);
  return me ? holds(me, await ports.log.connections()) : [];
}

/** The surfaces this agent speaks through (§4, §6), by `speaksThrough`'s rule, among what
 *  it holds: it speaks as its principal on the accounts it owns, and as the org on the
 *  org's, save a self-only account, which is its mind surfaces alone. */
function surfacesIn(held: ConnectionRow[]): ConnectionRow[] {
  return held.filter((c) => !selfOnly(c));
}

/** A surface as the env states it: the service, the address it was shown — or the account's
 *  URL where the address is an opaque id (Slack) — the account's own name beside it, which
 *  is the name `<conn>` wears in the window, and whose voice it carries. */
function surfaceOf(c: ConnectionRow): Surface {
  const name = typeof c.extra?.name === "string" ? c.extra.name : "";
  return {
    service: c.service,
    shown: typeof c.extra?.url === "string" ? c.extra.url : c.address,
    ...(name ? { name } : {}),
    own: !!c.agentId,
  };
}

/** The org around this agent, as the env lists it (§4, §5): who steers it, and everyone
 *  else on the roster. Each member appears once — a principal is not repeated below — and
 *  self is in neither list, being the `self:` line itself: a person's agent is its own one
 *  principal. An agent at `reach: own` (§6) is told of its principals alone: it talks with
 *  nobody else on the roster. */
async function company(
  config: AgentConfig,
  ports: XiPorts,
): Promise<{ principals: Member[]; rest: Member[] }> {
  const steers = new Set(await ports.log.principalsOf(config.agentId));
  steers.delete(config.agentId);
  const roster = await ports.log.agents();
  const rows = roster.filter((a) => a.agentId !== config.agentId);
  const member = (a: AgentRow): Member => ({
    id: a.agentId,
    ...(a.name ? { name: a.name } : {}),
    ...(a.email ? { email: a.email } : {}),
    ...(a.phone ? { phone: a.phone } : {}),
  });
  return {
    principals: rows.filter((a) => steers.has(a.agentId)).map(member),
    rest: reachesOwn(config.agentId, roster)
      ? []
      : rows.filter((a) => !steers.has(a.agentId)).map(member),
  };
}

/** Surfaces that are down (§5): a connector recorded a state other than `connected` on the
 *  row (`extra.state`, stamped `<state>_at`), or the connector itself stopped beating on it
 *  (`extra.heard_at` older than `SILENT_AFTER_MS`) — `connector down` since the last beat,
 *  which outranks the row's own word: nobody is there to keep that one true. A row never
 *  stamped whose door linked it (`connected_at`) longer ago than that reads `connector down,
 *  never heard` since the link: its connector died before its first beat. Silence means
 *  every surface is up. No handle — nothing in the model's hands acts on it; the principal
 *  re-pairs or re-grants. Named the way every line is: the account's name, its address only
 *  when it has none — the prefix's `connections:` line is where the address and whose
 *  voice it is are stated. Silence counts from `awake` at the earliest (`awake.ts`): a
 *  machine that slept, or a harness that was not running, heard nothing because nobody
 *  was there to beat, the connectors included. */
export function downOn(
  surfaces: ConnectionRow[],
  zone?: string,
  now = Date.now(),
  awake = 0,
): string[] {
  const words = (state: string) => state.replaceAll("_", " ");
  const silent = (since: string) => now - Math.max(Date.parse(since), awake) > SILENT_AFTER_MS;
  const down = surfaces.flatMap((c) => {
    const heard = c.extra?.heard_at;
    if (typeof heard === "string" && silent(heard)) {
      return [{ c, said: words("connector_down"), since: heard }];
    }
    const linked = c.extra?.connected_at;
    if (heard === undefined && typeof linked === "string" && silent(linked)) {
      return [{ c, said: `${words("connector_down")}, never heard`, since: linked }];
    }
    // the path the service pushes over is down: the account's own word waits behind it
    const inbound = c.extra?.inbound;
    if (typeof inbound === "string") {
      return [{ c, said: words(inbound), since: c.extra?.inbound_at }];
    }
    const state = c.extra?.state;
    if (typeof state !== "string" || state === "connected") return [];
    return [{ c, said: words(state), since: c.extra?.[`${state}_at`] }];
  });
  if (down.length === 0) return [];
  return [
    `down — ${down.length} connection${down.length === 1 ? "" : "s"}:`,
    ...down.map(({ c, said, since }) => {
      const when = typeof since === "string" ? ` since ${hhmm(since, zone)}` : "";
      const name = typeof c.extra?.name === "string" && c.extra.name ? c.extra.name : c.address;
      return `· ${name} — ${c.service}, ${said}${when}`;
    }),
  ];
}

/** The day and the next (§5): `today` and `tomorrow` hold the calendar's events the log has
 *  for each day and the dated lines of every doc the agent reads, whatever its scope
 *  (`agenda.ts`), a reminding one saying so. The clock fires reminders off the same docs. */
async function dayOn(
  config: AgentConfig,
  ports: XiPorts,
  cascade: DocContext,
  docs: DocEntry[],
  now = new Date().toISOString(),
): Promise<string[]> {
  const today = dayOf(now, config.timezone);
  if (!today) return [];
  const rows = await (ports.history ?? ports.log).read({
    types: ["message"],
    broadcasts: true,
    filter: (e) =>
      (e as MessageEvent).parts?.some((p) => p.type === "data" && p.kind === "calendar"),
  }) as MessageEvent[];
  const memories = await Promise.all(
    docs.map(async (d) => ({
      name: docName(d.header),
      body: d.body ?? await ports.docs.read(cascade, d.header) ?? "",
    })),
  );
  const tomorrow = nextDay(today);
  const on = (d: typeof today) => [
    ...calendarEntries(rows, d, config.timezone),
    ...memories.flatMap((m) => docEntries(m.name, m.body, d)),
  ];
  return [...daySection("today", on(today)), ...daySection("tomorrow", on(tomorrow))];
}

/** Open approvals (§9): one per ask nobody has answered, named the way the card named it. */
function waitingOn(cards: PermissionRequestEvent[], config: AgentConfig): string[] {
  if (cards.length === 0) return [];
  return [
    `waiting — ${cards.length} approval${cards.length === 1 ? "" : "s"}:`,
    ...cards.map((c) => {
      const ask = c.parts[0].data;
      return `· ${ask.call ?? ask.tool} — asked ${hhmm(c.ts, config.timezone)} · id ${
        shortId(c.payload.ref_id)
      }`;
    }),
  ];
}

/** Most conversations the anchor names as unanswered; past it, they are counted. The block
 *  is rewritten every step, so every line here is paid on every request — a standing list
 *  is furniture the moment it is long, and the rooms that just spoke are the ones worth
 *  the width. */
export const UNANSWERED_ROOMS = 10;

/** The address a wire mention carries for one of our accounts: the connection's own, or
 *  the user half of a `<team>:<user>` leg (the Slack anchor, `connect.ts`) — the workspace
 *  is the connection, the account inside it is what a message can name. */
function accountOf(c: ConnectionRow): string {
  const i = c.address.indexOf(":");
  return i === -1 ? c.address : c.address.slice(i + 1);
}

/** Words that can be owed an answer: a message, a reply, an edit, a forward. A reaction, a
 *  delete or a derived transcript is a mark on a message, and a room's change of members or
 *  name a mark on the room, never a message. */
function spoken(e: MessageEvent): boolean {
  const a = e.payload?.action;
  return a !== "add" && a !== "remove" && a !== "delete" && !roomOnly(e);
}

/** The answer that is not words (§5): a reaction OUR side put on their line. A room whose
 *  last word is a courtesy — "gracias", "igualmente", a thumbs-up — is closed by the ❤️
 *  that acknowledges it, and nobody is ever going to type into that room again; counting
 *  words alone left those rooms standing for the whole uptime, so the block filled with
 *  conversations that were over. `add` is not itself the fact: a voice note's transcript
 *  rides the same action, and closing a room because THEY sent an audio is the silent
 *  version of the same bug — the part has to BE the reaction. `remove` takes an
 *  acknowledgment back and answers nothing. */
function acked(e: MessageEvent): boolean {
  return e.payload?.action === "add" &&
    (e.parts ?? []).some((p) => p.type === "data" && p.kind === "reaction");
}

/** Unanswered conversations (§5): every room in the window whose last word is not our
 *  side's — this complex (the agent, its principal on any device) or the account itself —
 *  one line each, the room that spoke most recently first. Another roster member's word is
 *  not ours: a peer agent's DM is a room waiting on us. The fact is STRUCTURAL: it holds
 *  until someone on our side speaks there, whatever turns closed in between, which is what
 *  lets it stand in the block that is rewritten every step — and a reaction of ours on
 *  their line closes it as our word would (`acked`), because acknowledging a courtesy IS
 *  answering it. The count is the run of their
 *  words since ours; `since` is the first of them — how long they have been waiting. A
 *  `group`/`channel` line says `mentioned` when one of those words names an account of
 *  ours; a `direct` room is a mention by construction and says nothing. No bodies: the
 *  block is the harness's own voice, and a peer's words wear `<msg>` in the user turn or
 *  nowhere. Broadcast rooms cannot be answered (replies land elsewhere, or nowhere), so
 *  they are news for the window and never unanswered; the session's own room is the
 *  console, answered on arrival. */
export function unansweredOn(
  events: Event[],
  session: Session,
  accounts: Set<string>,
  zone?: string,
  cap = UNANSWERED_ROOMS,
): string[] {
  const rooms = new Map<string, { last: MessageEvent; run: MessageEvent[] }>();
  const names = roomNames(events);
  for (const e of events) {
    if (e.type !== "message" || silenced(e)) continue;
    const conv = e.envelope.conversation;
    if (conv.address === session.conversation || conv.kind === "broadcast") continue;
    // ours, read the way the window marks a line: an unstamped row is the wire's, and it is
    // ours when the account sent it; a stamped row is one of us, and it is ours when it is
    // this complex — another member's word (a peer agent's DM, a colleague in a room) is
    // theirs, so the room is still waiting on us
    const ours = e.agent === undefined ? ownSide(e) : ownComplex(e, session);
    // a mark on a message is not a word — except our own reaction, which is how our side
    // says "seen" without speaking. Theirs stays a mark: a thumbs-up on our line owes us
    // nothing, and letting it open a room would be the same error the other way round.
    if (!spoken(e) && !(ours && acked(e))) continue;
    const key = `${e.envelope.service}\u0000${conv.address}`;
    const room = rooms.get(key) ?? { last: e, run: [] };
    if (spoken(e)) room.last = e; // the room's name and its place in the list come from words
    if (ours) room.run = [];
    else room.run.push(e);
    rooms.set(key, room);
  }
  const open = [...rooms.values()].filter((r) => r.run.length > 0)
    .sort((a, b) => a.last.ts < b.last.ts ? 1 : a.last.ts > b.last.ts ? -1 : 0);
  if (open.length === 0) return [];
  const shown = open.slice(0, cap);
  const rest = open.length - shown.length;
  return [
    `unanswered — ${open.length} conversation${open.length === 1 ? "" : "s"}:`,
    ...shown.map(({ last, run }) => {
      const conv = namedRoom(last, names); // the room's best name, not one row's luck
      const where = `${last.envelope.service}${conv.kind ? ` ${conv.kind}` : ""}`;
      const named = (conv.kind === "group" || conv.kind === "channel") &&
        run.some((m) => m.payload?.mentions?.some((x) => accounts.has(x.address)));
      return `· ${conv.name ?? conv.address} — ${where}, ${run.length} since ${
        hhmm(run[0].ts, zone)
      }${named ? " · mentioned" : ""}`;
    }),
    ...(rest > 0 ? [`— ${rest} more`] : []),
  ];
}

/** Who is writing where (§2): per conversation in view, the writers whose `status.typing`
 *  stamp is fresh and whose own word has not landed since it, with the conversation's
 *  newest row to name it by. Keyed like render's rooms (`roomKey`). */
export function typingIn(
  events: Event[],
  now: number,
): Map<string, { room: MessageEvent; writers: string[] }> {
  const stamps = new Map<string, Map<string, number>>(); // room → writer → when
  const said = new Map<string, number>(); // room + writer → their newest word
  const rooms = new Map<string, MessageEvent>();
  for (const e of events) {
    if (e.type !== "message") continue;
    const key = roomKey(e);
    rooms.set(key, e);
    const from = e.envelope.sender?.address;
    if (from && spoken(e)) said.set(`${key}\u0000${from}`, Date.parse(e.ts));
    for (const [writer, at] of Object.entries(e.status?.typing ?? {})) {
      const when = Date.parse(at);
      if (!(now - when < TYPING_FRESH_MS)) continue;
      const room = stamps.get(key) ?? new Map<string, number>();
      room.set(writer, Math.max(room.get(writer) ?? 0, when));
      stamps.set(key, room);
    }
  }
  const out = new Map<string, { room: MessageEvent; writers: string[] }>();
  for (const [key, room] of stamps) {
    const writers = [...room].filter(([w, when]) => !((said.get(`${key}\u0000${w}`) ?? 0) >= when))
      .map(([w]) => w);
    if (writers.length) out.set(key, { room: rooms.get(key)!, writers });
  }
  return out;
}

/** The news no writer holds: a conversation someone is writing in keeps its news back
 *  until its oldest has waited `TYPING_HOLD_MS`. */
function unlessWriting<T extends Event>(
  news: T[],
  typing: Map<string, unknown>,
  now: number,
): T[] {
  if (typing.size === 0) return news;
  const oldest = new Map<string, number>();
  for (const e of news) {
    const key = roomKey(e);
    oldest.set(key, Math.min(oldest.get(key) ?? Infinity, Date.parse(e.ts)));
  }
  return news.filter((e) => {
    const key = roomKey(e);
    return !typing.has(key) || now - oldest.get(key)! >= TYPING_HOLD_MS;
  });
}

/** The anchor's typing section (§5): each conversation someone is writing in, by its best
 *  name, and who when it is not the direct chat's other side. */
export function typingOn(events: Event[], now: number): string[] {
  const typing = typingIn(events, now);
  if (typing.size === 0) return [];
  const names = roomNames(events);
  const who = new Map<string, string>(); // writer → the name their rows go by
  for (const e of events) {
    const s = e.type === "message" ? e.envelope.sender : undefined;
    if (s?.address && s.name) who.set(s.address, s.name);
  }
  return [
    `typing — ${typing.size} conversation${typing.size === 1 ? "" : "s"}:`,
    ...[...typing.values()].map(({ room, writers }) => {
      const conv = namedRoom(room, names);
      const where = `${room.envelope.service}${conv.kind ? ` ${conv.kind}` : ""}`;
      const peer = conv.kind === "direct" && writers.length === 1 && writers[0] === conv.address;
      const by = peer ? "" : `: ${writers.map((w) => who.get(w) ?? w).join(", ")}`;
      return `· ${conv.name ?? conv.address} — ${where}${by}`;
    }),
  ];
}

/** The most rows the count of muted and crowded lines reads: past it the line says `+`. */
export const HUSHED_READ = 200;

/** What the window left out of muted and crowded rooms (§5), in one line: how many lines,
 *  in how many conversations, above the window's own floor. They are in no prompt, so the
 *  count is what tells the agent a `search` there would find something. */
export async function hushedOn(
  events: Event[],
  since: string | undefined,
  log: Pick<Reader, "read">,
): Promise<string[]> {
  const floor = events[0]?.type === "summary" ? events[0] : undefined;
  const rows = await log.read({
    ...(floor ? { afterId: floor.payload.covers[1] } : {}),
    ...(since ? { after: since } : {}),
    types: ["message"],
    hushed: true,
    limit: HUSHED_READ + 1,
  });
  if (rows.length === 0) return [];
  const rooms = new Set(
    rows.map((e) => `${e.envelope.service}\u0000${e.envelope.conversation.address}`),
  );
  const lines = rows.length > HUSHED_READ ? `${HUSHED_READ}+` : `${rows.length}`;
  return [
    `— ${lines} line${rows.length === 1 ? "" : "s"} in ${rooms.size} muted ` +
    `conversation${rooms.size === 1 ? "" : "s"} not shown — search to read them —`,
  ];
}

/* ── act: settle the pending batch (no model) ─────────────────────────── */

async function act(
  events: Event[],
  stolen: boolean,
  session: Session,
  config: AgentConfig,
  gate: Gate,
  ports: XiPorts,
  signal: AbortSignal,
): Promise<Draft<Event>[]> {
  const pending = pendingOf(events, session);
  const owed = await ports.log.owed(session.agentId, session.id);
  const a = await answerer(session, config, gate, ports, signal, [
    ...pending,
    ...owed.map((o) => o.use),
  ]);
  const runnable: { use: ToolUseEvent; ask?: PermissionAsk; call?: string }[] = [];

  // (a) the fresh batch: EVERY use is answered in the turn that made it — including a gated
  //     one, whose answer is `pending_approval`. Asking is part of executing, so the chain
  //     closes and the mind stays free while the principal decides (§9).
  for (const use of pending) {
    if (await a.fresh(use, events, stolen)) runnable.push({ use, ask: askOf(events, use.id) });
  }

  // (b) the errand: asks the principal has allowed since. The tool_use is spent, so the
  //     outcome cannot be a `tool_result` block — it comes back as the harness's own line
  //     (§5), which is also what reaches the principal's surfaces.
  for (const { use, verdict, ask } of owed) {
    await a.standing(use, verdict, ask);
    const call = ask?.call ?? a.describe(use);
    if (stolen) {
      a.out.push(await a.orphaned(use, call));
    } else {
      runnable.push({ use, ask, call });
    }
  }

  // the batch runs in parallel — the lock serializes the mind, not the tools (§2) — and its
  // sends one after another: a row is posted in the order it was recorded, which is the
  // order the model wrote them in only when each waits for the one before. The turn's
  // interrupt is the principal's cancel (§2): a tool it cuts reports `cancelled`,
  // one it reaches first never starts, and their row standing behind these results is what
  // keeps the agent idle instead of narrating what it was told to drop.
  let sends: Promise<unknown> = Promise.resolve();
  a.out.push(
    ...await Promise.all(runnable.map(({ use, ask, call }) => {
      const run = () => a.run(use, ask, call);
      if (use.parts[0].data.name !== "send") return run();
      const sent = sends.then(run, run);
      sends = sent;
      return sent;
    })),
  );
  return a.out;
}

/** The permission table a session's calls are ruled by (§9): the remembered rows (standing
 *  verdicts, the principal's rulings outrank the base) over the configured base. */
async function gateFor(config: AgentConfig, ports: XiPorts): Promise<Gate> {
  return config.gate ??
    gateOf([
      ...(await ports.log.remembered(config.agentId)).map(ruleOf),
      ...(config.rules ?? DEFAULT_RULES),
    ]);
}

/**
 * A call a script made through the door (§9), answered the moment it is made, by the branch
 * that answers a fresh call in `act`: the same checks, the same table, the same card, the
 * same execute. What comes back is the use and everything its answer wrote — the card when
 * it asks, and its result — for the door to publish in one write, so no turn ever finds the
 * use unanswered and runs it a second time. An ask answers `pending_approval` here as it
 * does to the model; the ruling and the run it allows come later, to the mind.
 */
export async function answerCall(
  use: ToolUseEvent,
  config: AgentConfig,
  ports: XiPorts,
  signal: AbortSignal,
): Promise<Draft<Event>[]> {
  const session: Session = {
    id: config.sessionId,
    agentId: config.agentId,
    conversation: sessionAddress(config.agentId, config.sessionId),
  };
  const a = await answerer(session, config, await gateFor(config, ports), ports, signal, [use]);
  if (await a.fresh(use, [], false)) a.out.push(await a.run(use));
  return [use, ...a.out];
}

/** What answering a batch of calls takes (§9): one rendering for every call it touches, the
 *  ruling of a fresh call, and its run — shared by `act` and the door, so a script's call
 *  and the model's are answered by the same code. */
async function answerer(
  session: Session,
  config: AgentConfig,
  gate: Gate,
  ports: XiPorts,
  signal: AbortSignal,
  uses: ToolUseEvent[],
) {
  const self = { id: config.agentId, session_id: config.sessionId };
  // one session, one place (§4): the harness's own rows land where the session speaks
  const here = {
    service: "local" as const,
    connection_address: LOCAL_CONNECTION,
    conversation: { address: session.conversation },
  };
  const ts = () => new Date().toISOString();

  const resultOf = async (
    use: ToolUseEvent,
    outcome: Json | ExecOutcome,
    flags?: Partial<{ is_error: boolean; cancelled: boolean; refused: boolean }>,
    /** The call, rendered — set only on a DEFERRED outcome, which has to name what it is
     *  reporting on: its `tool_use` was answered turns ago, and narration stands alone (§5). */
    call?: string,
    /** An exec tool's run (§9): its facts and its wall time, for `extra.exec`. */
    run?: { facts: ExecFacts; ms: number },
  ): Promise<Draft<ToolResultEvent>> => {
    const { output: raw, files, async, is_error, quiet } = isOutcome(outcome)
      ? outcome
      : { output: outcome, files: [], async: undefined, is_error: undefined, quiet: undefined };
    const { parts, paths, refused } = await attachmentsOf(files, ports.files ?? NO_FILES);
    const output = refused.length && typeof raw === "string"
      ? `${raw}${raw ? "\n" : ""}${refused.map((r) => `[attachment refused: ${r}]`).join("\n")}`
      : raw;
    const exec: ExecRecord | undefined = run && {
      ...run.facts,
      duration_ms: Math.round(run.ms),
      bytes: run.facts.bytes ?? sizeOf(output),
    };
    // a script's call is answered in the script (`Extra.bash`): its answer says so, and wakes
    // nobody. What is said of it later is the mind's, and wakes it like any late word.
    const bash = call === undefined ? use.extra?.bash : undefined;
    const extra = {
      ...(Object.keys(paths).length ? { paths } : {}),
      ...(exec ? { exec } : {}),
      ...(typeof bash === "string" ? { bash } : {}),
    };
    return {
      ts: ts(),
      type: "tool_result",
      payload: {
        turn_id: use.payload.turn_id,
        ref_id: use.id,
        ...(call !== undefined ? { gated: true as const } : {}),
        ...(async ? { async: true as const } : {}),
        // the tool's word on what it tells late; the answer inside the step is the chain's
        ...(call !== undefined && quiet ? { quiet: true as const } : {}),
      },
      agent: self,
      envelope: here,
      parts: [
        {
          type: "data",
          kind: "tool_result",
          data: { output, ...(is_error ? { is_error } : {}), ...flags },
          ...(call !== undefined ? { text: call } : {}),
        },
        ...parts,
      ],
      ...(Object.keys(extra).length ? { extra } : {}),
    };
  };

  const refused = (v: PermissionVerdict) =>
    v.lapsed
      ? `lapsed — nobody answered${v.reason ? ` (${v.reason})` : ""}; the call did NOT run. ` +
        "Make it again if it is still worth doing."
      : `refused by your principal${v.reason ? `: ${v.reason}` : ""}`;

  // a call the previous holder left unanswered when it crashed mid-act: what it left where
  // it ran, when its tool can say (a bash call's job, §9); else its execution state is
  // unknown — cancelled, never re-run (a send may already have reached the peer), and the
  // model re-decides
  const orphaned = async (use: ToolUseEvent, call?: string): Promise<Draft<ToolResultEvent>> => {
    const { name, input } = use.parts[0].data;
    const recover = ports.exec?.[name]?.recover;
    try {
      const outcome = await recover?.(input, { id: use.id, turn_id: use.payload.turn_id });
      if (outcome !== undefined) return await resultOf(use, outcome, undefined, call);
    } catch (err) {
      const said = err instanceof Error ? err.message : String(err);
      return await resultOf(use, said, { is_error: true }, call);
    }
    return await resultOf(use, "orphaned by a crashed turn", { is_error: true }, call);
  };

  // every write an answer produces is collected and committed ONCE: by `act` with the lease
  // release (§2), so the barrier completes atomically and no half-batch can wake anyone; by
  // the door with the use itself
  const out: Draft<Event>[] = [];
  // one rendering for every call this batch touches — the card, the anchor and the deferred
  // report all read it, and resolving addresses to names takes the log (§9). Who a settled
  // call reaches is the settlement's word, whatever the call calls them
  const describers = describersOf(ports);
  const names = await nameResolver(ports.log.read, uses.map((u) => u.parts[0].data));
  const resolverOf = (use: ToolUseEvent, { who }: Settled = {}): Resolve => {
    const { to, who: person } = inputOf(use);
    return (v) => who && (v === to || v === person) ? who : names(v);
  };
  const describe = (use: ToolUseEvent, resolve = resolverOf(use), full = false) =>
    describeCall(use.parts[0].data, { resolve, full, tools: describers });

  const standing = async (
    use: ToolUseEvent,
    v: PermissionVerdict,
    ask: PermissionAsk | undefined,
  ): Promise<void> => {
    const said = await remembered(use, v, ask, self, ports);
    if (said) out.push(harness(said, here, use.id));
  };

  /** Answer a fresh use, or say it is to run: true when the ruling lets it run. `events` is
   *  what the window holds of it — a verdict already given, a card already up. */
  const fresh = async (use: ToolUseEvent, events: Event[], stolen: boolean): Promise<boolean> => {
    if (signal.aborted) {
      // cut before it was asked or run: nothing goes to the principal, nothing runs
      out.push(await resultOf(use, NOT_RUN, { is_error: true, cancelled: true }));
      return false;
    }
    const { name, input } = use.parts[0].data;
    // a call is held to its schema's bounds before anyone rules on it (bounds.ts): one out
    // of range is the model's to make again, never a card in front of the principal
    try {
      bounded(schemaOf(name, ports), inputOf(use));
    } catch (err) {
      out.push(await resultOf(use, (err as Error).message, { is_error: true }));
      return false;
    }
    // where the call lands, asked once: everything here judges that and shows that
    let settled: Settled;
    try {
      settled = await settle(use, self, ports);
    } catch (err) {
      out.push(await resultOf(use, (err as Error).message, { is_error: true }));
      return false;
    }
    const { target } = settled;
    // the model writes only where it has read since its checkpoint (§8): the answer is the
    // reading, so the send made again goes. A script's send is its author's words, written
    // before any window, and goes as it is
    const unread = scripted(use) === undefined
      ? await unreadOf(use, target, events, config, ports)
      : undefined;
    if (unread) {
      out.push(await resultOf(use, unread, { is_error: true }));
      return false;
    }
    const verdict = verdictOf(events, use.id);
    if (verdict) await standing(use, verdict, askOf(events, use.id));
    // the ruling (§9): where a send lands is part of the call, so the table can scope by
    // it. A verdict already given supersedes the table — the principal outranks policy. What
    // it allows in a room nobody can name now is asked: a rule for that room may deny it
    const ruled = verdict ? undefined : gate(name, input, target);
    const ruling = ruled === "allow" && target?.unsure ? "ask" : ruled;
    if (ruling === "deny") {
      out.push(
        await resultOf(use, "refused by policy — a standing rule denies this call", {
          is_error: true,
        }),
      );
      return false;
    }
    if (ruling === "ask") {
      // the card goes to the principal-DM and crosses to their surfaces (mirror, §4);
      // a card already up is not asked twice — this use is simply being answered late
      if (askOf(events, use.id) === undefined) {
        // the rows a tool lays its own call out in, a publish's artifact: one that can't be
        // laid out is a call that can't run, answered with why before anyone is asked
        let card: Pick<PermissionAsk, "artifact"> | undefined;
        try {
          card = await ports.exec?.[name]?.card?.(use.parts[0].data.input);
        } catch (err) {
          out.push(await resultOf(use, (err as Error).message, { is_error: true }));
          return false;
        }
        const resolve = resolverOf(use, settled);
        out.push(
          {
            ts: ts(),
            type: "permission_request",
            payload: { ref_id: use.id },
            agent: self,
            envelope: here,
            parts: [{
              type: "data",
              kind: "permission_request",
              data: {
                tool: name,
                call: describe(use, resolve),
                detail: describe(use, resolve, true),
                lands: landings(use.parts[0].data, resolve),
                ...(settled.place !== undefined ? { place: settled.place } : {}),
                ...(await accountOnCard(settled, self, ports)),
                ...(settled.send
                  ? { send: await sendPreviewOf(use, settled, self, ports, config.timezone) }
                  : {}),
                ...card,
              },
            }],
          } satisfies Draft<PermissionRequestEvent>,
        );
      }
      out.push(await resultOf(use, pendingApproval(use)));
      return false;
    }
    if (verdict?.behavior === "deny") {
      out.push(await resultOf(use, refused(verdict), { is_error: true, refused: true }));
      return false;
    }
    if (stolen) {
      out.push(await orphaned(use));
      return false;
    }
    return true;
  };

  /** Run a call the ruling let through, and answer it: `ask` the card it was allowed on, when
   *  it was asked, and `call` set for an errand's run. */
  const run = async (
    use: ToolUseEvent,
    ask?: PermissionAsk,
    call?: string,
  ): Promise<Draft<ToolResultEvent>> => {
    if (signal.aborted) {
      return await resultOf(use, NOT_RUN, { is_error: true, cancelled: true }, call);
    }
    // an exec tool's run is measured (§9): its wall time here, the rest as it reports
    const ran = ports.exec?.[use.parts[0].data.name] !== undefined;
    const facts: ExecFacts = {};
    const report = (f: ExecFacts) => Object.assign(facts, f);
    const began = performance.now();
    const measure = () => (ran ? { facts, ms: performance.now() - began } : undefined);
    try {
      const settled = await settle(use, self, ports);
      const moved = movedFrom(ask, settled);
      if (moved) throw new Error(`not made: ${moved}. Make it again to ask them for that one`);
      const outcome = await execute(use, settled, signal, self, config, gate, ports, report);
      return await resultOf(use, outcome, undefined, call, measure());
    } catch (err) {
      const measured = measure();
      return await resultOf(
        use,
        err instanceof Error ? err.message : String(err),
        {
          is_error: true,
          ...(signal.aborted ? { cancelled: true } : {}),
        },
        call,
        measured,
      );
    }
  };

  return { out, describe, standing, orphaned, fresh, run };
}

/** What a gated call returns THE MOMENT it is made (§9). The model is told plainly that the
 *  call is alive and not its move any more — the anchor keeps the list, and the outcome
 *  arrives later in the harness's voice. Re-issuing is the one failure mode worth naming:
 *  it is what a model does with a tool_use it never got an answer to. Nothing here may
 *  share a word with what a RUN call returns (`sent`): the model reports the two apart on
 *  the strength of the vocabulary alone, and it reports them to the principal. The `id` is
 *  the ask's handle: the pending list, the ruling's `re` and `cancel` all name it so. */
const pendingApproval = (use: ToolUseEvent) => ({
  status: "pending_approval",
  id: shortId(use.id),
  note: "your principal was asked and has not answered yet — the call has NOT run. " +
    "They are reading its card, so it needs no retelling. " +
    "Do NOT issue it again; you will be told the outcome when they decide. If it stops " +
    "being worth asking, withdraw it with cancel(id).",
});

/** What a call the principal's cut reached before it started returns: it never ran. */
const NOT_RUN = "cancelled by your principal before it ran — the call did NOT run";

type Party = { agentId: string; sessionId: string };

/** The SESSIONS a name reaches (§4): a peer agent's bare name (an agent IS its mind), a
 *  full session address wearing a roster agent's name, or the name the roster gives an
 *  agent (`Laura` → laura's mind — by the name rule, so `laura pérez` reaches her too).
 *  Anything else — a wire address, a local room — reaches none. */
function sessionsCalled(
  name: string,
  agents: { agentId: string; name?: string; runs?: boolean }[],
): Party[] {
  // a person alone (`mind: false`, §4) runs no session: their name is nowhere to send
  const minds = agents.filter((a) => a.runs !== false);
  if (minds.some((a) => a.agentId === name)) return [{ agentId: name, sessionId: MIND }];
  const s = parseSession(name);
  if (s !== null) return minds.some((a) => a.agentId === s.agentId) ? [s] : [];
  return minds.filter((a) => namesMatch(name, a.name))
    .map((a) => ({ agentId: a.agentId, sessionId: MIND }));
}

/** The one session a name reaches among the agents. Several answering to it is an error to
 *  raise: the wrong recipient is the one send that cannot be taken back. */
function sessionTarget(
  to: string,
  agents: { agentId: string; name?: string; runs?: boolean }[],
): Party | null {
  const named = sessionsCalled(to, agents);
  if (named.length > 1) {
    throw new Error(
      `"${to}" names ${named.length} agents — say which: ${named.map((a) => a.agentId).join(", ")}`,
    );
  }
  return named[0] ?? null;
}

const same = (a: Party, b: Party) => a.agentId === b.agentId && a.sessionId === b.sessionId;

/** Whether an agent reaches only what is its principal's (`reach: own`, §6). */
const reachesOwn = (id: string, agents: AgentRow[]) =>
  agents.some((a) => a.agentId === id && a.reach === "own");

/** Why a local room is not this agent's to be in (§6), when it is not. A room between agents
 *  is the org's, so talking takes two that reach it: an agent at `reach: own` is in the rooms
 *  of its own sessions alone, which is the law's to hold (`policy.ts`) and this one's to say
 *  before anything is asked or written. `others` are whoever the call would bring there; a
 *  room that already has such an agent is still everybody else's. */
function closedTo(
  me: Party,
  address: string,
  others: Party[],
  agents: AgentRow[],
): string | undefined {
  if (reachesOwn(me.agentId, agents)) {
    return spellsOnly(address, me.agentId)
      ? undefined
      : "you reach only what is your principal's own (`reach: own`): you talk with no other " +
        "agent, and a group or a channel of agents is closed to you";
  }
  const shut = [...new Set(others.map((p) => p.agentId))]
    .filter((id) => id !== me.agentId && reachesOwn(id, agents));
  return shut.length === 0
    ? undefined
    : `${shut.join(" and ")} reach${shut.length === 1 ? "es" : ""} only what is their ` +
      "principal's own (`reach: own`): no other agent talks with them";
}

/** The session a send's `to` names, when nobody else goes by it. An agent's id and the name
 *  the roster gives it are names like any other: an agent called as the person it works for
 *  shares theirs with that person's own chat, and which of the two is meant is the model's
 *  to say. A session's address, `mind@laura`, is the agent's alone. On an account the call
 *  names, a name is a person's there, whoever in the roster shares it, and so it is where the
 *  agent is out of reach (`closedTo`). A book that did not answer holds back only those two:
 *  the roster is enough to know the agent by, and its card says it is one. */
async function peerOf(
  to: string,
  agents: AgentRow[],
  me: Party,
  ports: XiPorts,
  via?: Account,
): Promise<Party | null> {
  const named = sessionsCalled(to, agents);
  if (parseSession(to) !== null || named.every((p) => same(p, me))) return named[0] ?? null;
  const { people, books } = await lookUp(to, { id: me.agentId }, ports, via);
  const others = people.filter((p) => addressReads(p.kind) && goesBy(to, p.name));
  const spell = (p: Party) => sessionAddress(p.agentId, p.sessionId);
  const open = named.filter((p) =>
    closedTo(me, directAddress([spell(me), spell(p)]), [p], agents) === undefined
  );
  if (others.length > 0 && (via || open.length === 0)) return null;
  if (others.length > 0) {
    const count = (n: number, one: string, many: string) => n === 1 ? one : `${n} ${many}`;
    throw new Error(
      `"${to}" names ${count(open.length, "an agent", "agents")} and ` +
        `${count(others.length, "a person", "people")} — say which: ` +
        `${open.map((p) => `${spell(p)} (agent)`).join(", ")}, ${candidatesOf(others)}`,
    );
  }
  if (books?.unreached && (via || open.length === 0)) throw new Error(unfound(to, books));
  return sessionTarget(to, agents);
}

/** How many a direct room holds besides the sender — Slack's group DM size, one rule on
 *  every service. Past it, the room is named: a group or a channel. */
const DIRECT_MAX = 8;

/** Where a `send` lands, resolved before anything is written (§4, §5): the address, and —
 *  for a local room — the members to enroll and the room to record, so `settle` can name
 *  the conversation a rule is scoped to without creating anything. */
interface Aim {
  address: string;
  /** A local room the send opens or reaches: its members, and the row a named room is
   *  recorded in — `create` when this send is what makes it. */
  local?: { members: Party[]; room?: ConversationRow; create?: boolean };
  /** A room on a wire this send opens through the wire's port (§9), on the account
   *  named: who is in it, by address and as the card names them, and what it is to be. The
   *  send opens it once the call is judged, so `address` is empty until then. */
  wire?: {
    service: string;
    connection: string;
    open: { members: string[]; name?: string; kind: "direct" | "group" | "channel" };
    people: string[];
  };
  /** `address` is a room on a wire that already has the name and the people the send would
   *  open one with: the account it is on. The send goes there. */
  standing?: Account;
  /** What the recipient a name reached goes by, and the account whose address book named
   *  them, when one did. */
  name?: string;
  book?: string;
}

/** An account a call names, as far as finding an address on it goes. */
type Account = { service: string; address: string };

/** The kind a `subject` opens on a local list (§3): `#ops` is a channel, `ops` a group. */
function roomOf(subject: string): { name: string; kind: ConversationRow["kind"] } {
  const channel = subject.startsWith("#");
  const name = (channel ? subject.slice(1) : subject).trim();
  if (!name) throw new Error("a room needs a name — `subject` is empty");
  return { name, kind: channel ? "channel" : "group" };
}

/** A local room by the name it wears, exact under the name rule's folding. */
async function roomNamed(name: string, ports: XiPorts): Promise<ConversationRow | undefined> {
  const want = foldName(name);
  return (await ports.log.conversations()).find((r) =>
    r.service === "local" && foldName(r.name) === want
  );
}

/** What the `conversation` tool does. */
const ROOM_ACTIONS = ["show", "join", "leave", "add", "remove", "rename"] as const;
type RoomAction = typeof ROOM_ACTIONS[number];

/** A room as the `conversation` tool sees it: its address, and — local — its row when it
 *  has one (a direct room has none: its members are its address) and its live members;
 *  on a wire, the record its rows carry, the people being the port's to list. */
interface Room {
  address: string;
  row?: ConversationRow;
  members: Party[];
  wire?: { service: Service; connection: string; kind?: Conversation["kind"]; name?: string };
}

/** The room `which` names (§6): a local room by its name (`#` or not) or its address, a
 *  direct room spelled as its members — or a conversation the log holds on a wire, by
 *  its address, which the tool reaches through the wire's port. */
async function roomFor(which: string, ports: XiPorts): Promise<Room> {
  const live = (await ports.log.conversations()).filter((r) => r.service === "local");
  const want = foldName(which.replace(/^#/, ""));
  const row = live.find((r) => foldName(r.name) === want) ?? live.find((r) => r.address === which);
  if (row) {
    return {
      address: row.address,
      row,
      members: await ports.log.membersOf("local", row.connection, row.address),
    };
  }
  const direct = parseDirect(which);
  if (direct) {
    return {
      address: directAddress(direct.map((s) => sessionAddress(s.agentId, s.sessionId))),
      members: direct,
    };
  }
  const [prior] = await ports.log.read({ conversation: which, limit: 1 });
  if (prior && prior.envelope.service !== "local") {
    const { service, connection_address: connection, conversation } = prior.envelope;
    return {
      address: which,
      members: [],
      wire: {
        service,
        connection,
        ...(conversation.kind !== undefined ? { kind: conversation.kind } : {}),
        ...(conversation.name !== undefined ? { name: conversation.name } : {}),
      },
    };
  }
  throw new Error(`no room named "${which}" — \`show\` lists yours and the public channels`);
}

/** How a room reads back to the model: its name, kind and address, and who is in it — a
 *  local room's members as session addresses; a wire's as the wire's addresses, with the
 *  names the wire gives them, and the account it is on. */
function roomView(
  room: Room,
  kind: NonNullable<Conversation["kind"]>,
  people?: { address: string; name?: string }[],
) {
  if (room.wire) {
    const names = Object.fromEntries(
      (people ?? []).flatMap((p) => p.name ? [[p.address, p.name]] : []),
    );
    return {
      ...(room.wire.name !== undefined ? { name: room.wire.name } : {}),
      kind,
      address: room.address,
      connection: room.wire.connection,
      ...(people ? { members: people.map((p) => p.address) } : {}),
      ...(Object.keys(names).length > 0 ? { names } : {}),
    };
  }
  return {
    ...(room.row ? { name: room.row.name } : {}),
    kind,
    address: room.address,
    members: room.members.map((m) => sessionAddress(m.agentId, m.sessionId)),
  };
}

/** Who is in a wire room, by the wire's roster, with the names people go by here: the
 *  wire's, else what the log holds of them, the way `who` finds them. Undefined where the
 *  port lists no members. */
async function rosterOf(
  port: RoomsPort,
  actor: RoomsActor,
  conversation: string,
  ports: XiPorts,
): Promise<NameEntry[] | undefined> {
  if (!port.members) return undefined;
  const roster = await port.members({ ...actor, conversation });
  return await namedFromLog(roster, actor.connection, ports);
}

/** People by address, each bare one given the name their newest line on the account wears. */
async function namedFromLog(
  people: NameEntry[],
  connection: string,
  ports: XiPorts,
): Promise<NameEntry[]> {
  const bare = people.filter((p) => !p.name).map((p) => p.address);
  if (bare.length === 0) return people;
  const heard = await ports.log.read({ connection, senders: bare, limit: NAME_REACH });
  const names = new Map<string, string>();
  for (const e of heard) {
    const at = e.envelope.sender?.address;
    const name = e.envelope.sender?.name;
    if (at && name && !names.has(at)) names.set(at, name);
  }
  return people.map((p) => {
    const name = p.name ?? names.get(p.address);
    return name ? { address: p.address, name } : { address: p.address };
  });
}

/** Rows the people of a conversation are read from: enough for a busy group's regulars. */
const MENTION_REACH = 400;

/**
 * What the `@` and `#` tokens of a send name (§3 mentions), resolved among the people of
 * the conversation it lands in: the wire's roster of a group or channel, everyone whose
 * lines the log holds there, and, for a room this send opens, the people its list names.
 * The account itself is nobody to mention. A token that names one of them is a mention; one
 * that names several, or nobody, refuses the send with whom it could mean, before anything
 * goes out. A conversation whose lines mention nobody (mail, a local room) resolves nothing.
 */
async function mentionsOf(
  text: string,
  at: {
    service: string;
    connection: string;
    conversation?: string;
    kind?: Conversation["kind"];
    members?: string[];
  },
  self: { id: string },
  ports: XiPorts,
): Promise<NameEntry[]> {
  if (!/[@#][\p{L}\p{N}]/u.test(text)) return [];
  const port = ports.rooms?.[at.service];
  // a service that is off resolves nothing: its lines go nowhere until it is back
  const how = await port?.mentions?.(at.conversation).catch(() => undefined);
  if (!port || !how) return [];
  const actor: RoomsActor = { connection: at.connection, agent: self.id };
  const people: NameEntry[] = [];
  if (at.members) {
    people.push(
      ...await namedFromLog(at.members.map((address) => ({ address })), at.connection, ports),
    );
  }
  if (at.conversation !== undefined) {
    const rows = await ports.log.read({
      service: at.service,
      connection: at.connection,
      conversation: at.conversation,
      types: ["message"],
      limit: MENTION_REACH,
    });
    // newest first, so a renamed person's current name is the one a refusal shows
    for (let i = rows.length - 1; i >= 0; i--) {
      const s = rows[i].envelope.sender;
      if (s?.address) people.push({ address: s.address, ...(s.name ? { name: s.name } : {}) });
    }
    if (at.kind === "group" || at.kind === "channel") {
      // a roster the wire cannot give now leaves the people the log knows
      people.push(
        ...await rosterOf(port, actor, at.conversation, ports).catch(() => undefined) ?? [],
      );
    }
  }
  const channels: NameEntry[] = [];
  if (/#[\p{L}\p{N}]/u.test(text)) {
    const rows = await ports.log.read({
      service: at.service,
      types: ["message"],
      limit: MENTION_REACH,
    });
    for (let i = rows.length - 1; i >= 0; i--) {
      for (const m of (rows[i] as MessageEvent).payload?.mentions ?? []) {
        if (m.type === "#" && m.name && !channels.some((c) => c.address === m.address)) {
          channels.push({ address: m.address, name: m.name, type: "#" });
        }
      }
    }
  }
  const { mentions, unresolved } = resolveMentions(
    text,
    people.filter((p) => !sameHandle(p.address, at.connection)),
    { channels, ...(how.native ? { native: (h: string) => how.native!.test(h) } : {}) },
  );
  if (unresolved.length > 0) throw new Error(unresolved.map(unresolvedWords).join("; "));
  return mentions;
}

/** Most candidates a refusal names: a big group's roster is `conversation`'s to show. */
const CANDIDATES_SHOWN = 12;

/** A token the send could not settle, in the words its refusal says. */
function unresolvedWords(u: Unresolved): string {
  const shown = candidatesOf(u.candidates);
  return u.many
    ? `"${u.token}" names ${u.candidates.length} people here; say which, with more of the ` +
      `name their lines wear or with @ and their address: ${shown}`
    : `nobody here goes by "${u.token}"; mention someone with @ and the name their lines ` +
      `wear or their address${shown ? `: ${shown}` : ""}. For plain text, drop the @`;
}

/** The `conversation` verbs on a wire (§9): each through the wire's port, as the acting
 *  agent on the account the conversation is on — the one `send` there rides. The wire
 *  says the change in a line of its own, which the ingest brings back as the room's
 *  `room` line, so nothing is said here. `who` names people the way `contact` takes one, by
 *  their address or the name they go by here (`personOn`). */
async function wireRoom(
  action: RoomAction,
  wire: NonNullable<Room["wire"]>,
  room: Room,
  args: Record<string, Json>,
  self: { id: string },
  ports: XiPorts,
) {
  const port = ports.rooms?.[wire.service];
  if (!port) {
    throw new Error(
      `${room.address} is a conversation on ${wire.service} — its members are managed there`,
    );
  }
  const actor: RoomsActor = { connection: wire.connection, agent: self.id };
  const kind = wire.kind ?? "direct";
  const leg = <K extends keyof RoomsPort>(k: K): NonNullable<RoomsPort[K]> => {
    const l = port[k];
    if (!l) throw new Error(`a conversation on ${wire.service} takes no \`${k}\` from here`);
    return l;
  };
  const people = () => rosterOf(port, actor, room.address, ports);
  if (action === "show") return roomView(room, kind, await people());
  if (kind === "direct") {
    throw new Error(
      "a direct conversation is its members — to talk with others, send to the other list",
    );
  }
  const named = async (): Promise<string[]> => {
    const parts = String(args.who ?? "").split(",").map((p) => p.trim()).filter((p) => p);
    if (parts.length === 0) throw new Error(`\`who\` names whom to ${action}`);
    const out: string[] = [];
    for (const p of parts) {
      out.push((await personOn(p, self, ports, oneWord, wire.connection)).address);
    }
    return [...new Set(out)];
  };
  const at = { ...actor, conversation: room.address };
  if (action === "join") await leg("join")(at);
  else if (action === "leave") await leg("leave")(at);
  else if (action === "add") await leg("add")({ ...at, members: await named() });
  else if (action === "remove") await leg("remove")({ ...at, members: await named() });
  else {
    const to = String(args.name ?? "").replace(/^#/, "").trim();
    if (!to) throw new Error("`name` is the new name");
    await leg("rename")({ ...at, name: to });
    wire.name = to;
  }
  return roomView(room, kind, await people());
}

/**
 * What `to` names, with `subject` weighed for a local list (§4, §5). One resolver for a
 * single recipient and a list: a `,`-separated `to` is tried whole first — a conversation
 * the log knows, a room by its name — and only then read as recipients, each resolved as
 * a single one would be. A list of sessions is a local room: unnamed, the DIRECT room of
 * its members, whose address is the member set (so a copy in any order lands in the same
 * room, and the sender is always in it); named by `subject`, a GROUP (`ops`) or a CHANNEL
 * (`#ops`) of its own — found by the name when one exists with these members, refused when
 * the name is taken by other members, made when nobody wears it. A list nobody here answers
 * to is left whole for the wire (a mail to several addresses is one conversation); a list
 * that mixes agents and strangers spans two services and is nobody's. `via` is the account
 * the call names: a name is looked for there first.
 */
async function aimOf(
  to: string,
  subject: string,
  self: { id: string; session_id: string },
  ports: XiPorts,
  via?: Account,
): Promise<Aim> {
  const agents = await ports.log.agents();
  const me = { agentId: self.id, sessionId: self.session_id };
  const localRoom = async (targets: Party[]): Promise<Aim> => {
    const members = [me, ...targets].filter((s, i, all) => all.findIndex((x) => same(x, s)) === i);
    if (!subject) {
      if (targets.length > DIRECT_MAX) {
        throw new Error(
          `a direct room holds up to ${DIRECT_MAX} besides you — name it with \`subject\` ` +
            "to open a group (`ops`) or a channel (`#ops`)",
        );
      }
      const address = directAddress(
        members.map((s) => sessionAddress(s.agentId, s.sessionId)),
      );
      return { address, local: { members } };
    }
    const { name, kind } = roomOf(subject);
    const room = await roomNamed(name, ports);
    if (room) {
      const there = await ports.log.membersOf("local", room.connection, room.address);
      const equal = there.length === members.length &&
        members.every((m) => there.some((t) => same(t, m)));
      if (!equal) {
        throw new Error(
          `"${room.name}" already exists with other members — send to its address ` +
            `${room.address}, or name a room of your own`,
        );
      }
      return { address: room.address, local: { members, room } };
    }
    const made: ConversationRow = {
      service: "local",
      connection: LOCAL_CONNECTION,
      address: newId(),
      name,
      kind,
    };
    return { address: made.address, local: { members, room: made, create: true } };
  };
  const peer = await peerOf(to, agents, me, ports, via);
  if (peer && !same(peer, me)) return localRoom([peer]);
  if (!peer) {
    // a room by its name: what the window prints beside the address
    const room = await roomNamed(to.replace(/^#/, ""), ports);
    if (room) return { address: room.address, local: { members: [], room } };
  }
  if ((await ports.log.read({ conversation: to, broadcasts: false, limit: 1 })).length > 0) {
    return await knownRoom(to, ports);
  }
  if (spelled(to) !== to) return await aimOf(spelled(to), subject, self, ports, via);
  const parts = to.split(",").map((p) => p.trim()).filter((p) => p !== "");
  if (parts.length > 1) {
    const sessions = await Promise.all(parts.map((p) => peerOf(p, agents, me, ports, via)));
    const strangers = parts.filter((_, i) => sessions[i] === null);
    if (strangers.length === 0) {
      return localRoom(sessions.filter((s): s is Party => s !== null && !same(s, me)));
    }
    if (strangers.length < parts.length) {
      throw new Error(
        `a room holds agents or people on one wire, not both — ${strangers.join(", ")} ` +
          "is nobody in the roster",
      );
    }
    const opened = await wireList(parts, subject, via, self, ports);
    if (opened) return opened;
  }
  return await namesTo(to, self, ports, via);
}

/** A list of people on one wire (§9): a room opened there through the wire's port, on
 *  the account the model names or the one the people are on. Each part is a person the
 *  way `contact` takes one, by address or the name they go by here (`personOn`). Unnamed,
 *  the direct room of the list, with the same cap as a local one; named by `subject`, a
 *  group (`ops`) or a channel (`#ops`). The opening is the send's own, once the call is
 *  judged. `undefined` when no port can open it: the list stays whole for the wire, the
 *  way a mail to several addresses is one conversation. */
async function wireList(
  parts: string[],
  subject: string,
  via: Account | undefined,
  self: { id: string },
  ports: XiPorts,
): Promise<Aim | undefined> {
  const members = new Map<string, string>(); // address → as the card names them
  const on = new Map<string, Account>(); // the accounts they are on
  for (const p of parts) {
    const person = await personOn(p, self, ports, oneWord, via?.address);
    const { address } = person;
    // a row found by the chat may be anybody's: its sender names them only when it is them
    const row = person.spoken?.envelope;
    const name = person.name ??
      (row?.sender?.address === address ? row.sender.name : row?.conversation.name);
    members.set(address, name ? landing({ name, address }) : address);
    if (person.spoken) {
      const { service, connection_address: address } = person.spoken.envelope;
      on.set(address, { service, address });
    } else if (person.entry) {
      const book = person.entry.connection;
      const c = (await accounts(self, ports)).find((c) => c.address === book);
      if (c) on.set(c.address, c);
    }
  }
  let account = via;
  if (!account && on.size > 1) {
    throw new Error(
      `${parts.join(", ")} are on ${[...on.keys()].join(" and ")} — a room holds people ` +
        "on one account; say `connection`",
    );
  }
  account ??= [...on.values()][0];
  if (!account) {
    // strangers to every record: the account is the one that can open a room, when
    // there is exactly one to choose
    const able = (await accounts(self, ports)).filter((c) => ports.rooms?.[c.service]?.open);
    if (able.length > 1) {
      throw new Error(
        `say \`connection\`: which of your accounts opens the room — ${
          able.map((c) => c.address).join(", ")
        }`,
      );
    }
    account = able[0];
  }
  if (!account || !ports.rooms?.[account.service]?.open) return undefined;
  const wire = {
    service: account.service,
    connection: account.address,
    people: [...members.values()],
  };
  const addresses = [...members.keys()];
  if (!subject) {
    if (addresses.length > DIRECT_MAX) {
      throw new Error(
        `a direct room holds up to ${DIRECT_MAX} besides you — name it with \`subject\` ` +
          "to open a group (`ops`) or a channel (`#ops`)",
      );
    }
    return { address: "", wire: { ...wire, open: { members: addresses, kind: "direct" } } };
  }
  const { name, kind } = roomOf(subject);
  const there = await roomThere(name, addresses, account, self, ports);
  if (there) return there;
  return { address: "", wire: { ...wire, open: { members: addresses, name, kind } } };
}

/** The room on a wire that has this name and these people already (§9): a wire may let two
 *  rooms wear one name, so a send that names one is that room's, as a local one is. The name
 *  is the room's newest, exact under the name rule's folding, and the people are the wire's
 *  roster but for the account. Rooms of that name with other people in them refuse the send
 *  and say who is there: which one is meant is the model's to ask. One the wire will not show
 *  the account is none it can write in, and counts for nothing. */
async function roomThere(
  name: string,
  members: string[],
  on: Account,
  self: { id: string },
  ports: XiPorts,
): Promise<Aim | undefined> {
  const want = foldName(name);
  const { service } = on;
  const port = ports.rooms![service]!;
  const query = { service, conversationName: name, broadcasts: false };
  const worn = ports.log.names
    ? (await ports.log.names(query)).map((n) => ({ at: n.conversation, name: n.conversationName }))
    : (await ports.log.read({ ...query, limit: NAME_SCAN })).map((e) => ({
      at: e.envelope.conversation.address,
      name: e.envelope.conversation.name,
    }));
  const others: string[] = [];
  const addresses = worn.filter((n) => foldName(n.name ?? "") === want).map((n) => n.at);
  for (const address of new Set(addresses)) {
    if (address === undefined) continue;
    const rows =
      (await ports.log.read({ conversation: address, broadcasts: false, limit: NAME_REACH }))
        .filter((r) => isOn(r, { service, connection: on.address }));
    const now = rows.findLast((r) => r.envelope.conversation.name)?.envelope;
    if (!now || now.conversation.kind === "direct") continue;
    if (foldName(now.conversation.name!) !== want) continue;
    const actor: RoomsActor = { connection: on.address, agent: self.id };
    const people = await rosterOf(port, actor, address, ports).catch((err) => {
      if (shut(err)) return null;
      throw err;
    });
    if (people === null) continue;
    const there = (people ?? []).filter((p) => !sameHandle(p.address, handleOf(on)));
    if (there.length === members.length && there.every((p) => members.includes(p.address))) {
      return { address, standing: { service, address: now.connection_address } };
    }
    others.push(`${address} (${there.length > 0 ? candidatesOf(there) : "nobody else listed"})`);
  }
  if (others.length === 0) return undefined;
  throw new Error(
    `"${name}" is already a room here, with other people in it: ${others.join("; ")}. Ask ` +
      "your principal which they mean: send to its address, or open one under another name",
  );
}

/** Whether a wire's refusal says the account has no way into a room: it is not in it, or
 *  there is none. Any other failure tells nothing of the room. */
function shut(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 403 || code === 404 || code === 410;
}

/** How an account is named among a room's people: `T1:U9` is `U9` there. */
const handleOf = (on: Account): string => on.address.slice(on.address.indexOf(":") + 1);

/** Who a person's chat is with, by the address a room there takes them under. A bridge files
 *  the chat at the person's own; elsewhere the chat has an id, and the person is the one who
 *  writes in it besides the agent and the account (`T1:U9` writes as `U9`). */
async function personIn(chat: string, on: Account, ports: XiPorts): Promise<string> {
  if (MESSENGERS.includes(on.service)) return chat;
  const rows = await ports.log.read({ conversation: chat, broadcasts: false, limit: NAME_REACH });
  const own = handleOf(on);
  const people = new Set(
    rows.filter((r) => !r.agent).map((r) => r.envelope.sender?.address)
      .filter((a): a is string => a !== undefined && !sameHandle(a, own)),
  );
  if (people.size !== 1) {
    throw new Error(
      `${chat} is a chat, and who it is with is not on record: to open a group, give their ` +
        "address on the service",
    );
  }
  return [...people][0];
}

/** A group with one person (§9): a `subject` on a send to them, on a wire whose port opens
 *  rooms, names a room to make with them, as it does on a list. Undefined where it names
 *  something else: a mail's thread, the chat by the name it already has, or a room of several,
 *  which no send renames. */
async function groupWith(
  address: string,
  subject: string,
  on: Partial<Account>,
  prior: Event | undefined,
  called: string | undefined,
  self: { id: string },
  ports: XiPorts,
): Promise<Aim | undefined> {
  const { service, address: account } = on;
  if (!subject || foldName(subject) === foldName(called ?? "")) return undefined;
  if (service === undefined || account === undefined) return undefined;
  if (!ports.rooms?.[service]?.open || shapeOf(address) === "mail") return undefined;
  if (prior && prior.envelope.conversation.kind !== "direct") return undefined;
  const via = { service, address: account };
  const who = prior ? await personIn(address, via, ports) : address;
  return await wireList([who], subject, via, self, ports);
}

/** A conversation the log holds, by address: a direct local room is one by its spelling, a
 *  named one by its row. Whoever is in it is enrolled already. */
async function knownRoom(address: string, ports: XiPorts): Promise<Aim> {
  if (parseDirect(address)) return { address, local: { members: [] } };
  const room = await ports.log.conversation("local", LOCAL_CONNECTION, address);
  return { address, ...(room ? { local: { members: [], room } } : {}) };
}

/** How many events a name is looked for in: the scan only has to see each conversation the
 *  name reaches once, and a name that reaches more than a handful is ambiguous anyway. */
const NAME_SCAN = 50;

/** Somebody a name reached: where they are, what they are called there, and — when a
 *  book answered — the account whose book holds them. A conversation's `kind` when the log
 *  is what named it. */
interface Named {
  address: string;
  name?: string;
  kind?: Conversation["kind"];
  connection?: string;
}

/** Candidates as a refusal lists them, `Name (address)`: what the call made again can say. */
function candidatesOf(found: Named[]): string {
  const shown = found.slice(0, CANDIDATES_SHOWN).map((c) => `${c.name ?? "?"} (${c.address})`);
  const more = found.length - shown.length;
  return shown.join(", ") + (more > 0 ? `, and ${more} more` : "");
}

/** Everybody a name reaches (§5): the conversations of the log that go by it, by the name
 *  rule (`store/names.ts`), and the entries of the agent's address books, a person both hold
 *  once. On an account the call names, whoever is there: the same name on another account is
 *  somebody the call does not mean, unless nobody there goes by it. `books` is what the
 *  address books answered, when there was one to ask. */
async function lookUp(
  name: string,
  self: { id: string },
  ports: XiPorts,
  via?: Account,
): Promise<{ people: Named[]; books?: Contacts }> {
  const rows = await ports.log.read({
    conversationName: name,
    ...(via ? { service: via.service } : {}),
    broadcasts: false,
    limit: NAME_SCAN,
  });
  const people = new Map<string, Named>();
  for (const { envelope: { service, connection_address: on, conversation } } of rows) {
    const { address, name, kind } = conversation;
    if (via && !sameAnchor(service, on, via.address)) continue;
    if (!people.has(address)) people.set(address, { address, name, ...(kind ? { kind } : {}) });
  }
  const books = await booked(self, ports, name, via?.address);
  for (const h of books?.hits ?? []) if (!people.has(h.address)) people.set(h.address, h);
  if (via && people.size === 0) return await lookUp(name, self, ports);
  return { people: [...people.values()], ...(books ? { books } : {}) };
}

/** Nobody found by a name, said as far as it is known (§5): a book that could not be asked
 *  rules nobody out, and one is spoken of only where there was one to ask. */
function unfound(name: string, books: Contacts | undefined): string {
  const by = isAddress(name);
  if (books?.unreached) {
    return `cannot tell who "${name}" is — address book not reached on ` +
      books.unreached.join(", ") + (by ? "" : "; give their address, or try again");
  }
  return `nobody named "${name}" has spoken here` +
    (books ? " and no address book of yours has them" : "") + (by ? "" : " — give their address");
}

/** What a `to` names. The tool takes a name or an address, and only the wire's addresses
 *  are conversations: `search` hands the model both, and the card prints the name, so a
 *  name is what a model reaches for. A `to` no conversation answers to is looked up as one
 *  before it is taken for a stranger — in the log, by the name rule (`store/names.ts`),
 *  and in the address books of the agent's accounts, the way `search from:` and `contact`
 *  ask them: a person the account saved is reachable before they have ever written, and
 *  the calendar's `VIDAL EDGARDO` reaches the phone's `Edgardo Vidal`. A name several
 *  people answer to is refused with who they are, never guessed, because the wrong
 *  recipient is the one send that cannot be taken back. Resolution reads through the
 *  SCOPED log, so a name only ever reaches conversations the agent can already see.
 *
 *  A name nobody answers to is not an address: `Edgardo Vidal` unknown everywhere is an
 *  error to raise, where a bare handle (`5491100000000`, `wa:x`) is first contact (§5). The
 *  line between them is the space — no address has one. A book that could not be asked stops
 *  a name the log has nobody by, since a stranger wearing it is worse than a send asked again
 *  later; it stops no address (`isAddress`), which says who is meant without it. */
async function namesTo(
  to: string,
  self: { id: string },
  ports: XiPorts,
  via?: Account,
): Promise<Aim> {
  // the book answers a name the log has only ever seen as a number — or never at all
  const { people, books } = await lookUp(to, self, ports, via);
  // `Isabel (Mamá De Ibañez Marcos)` answers to IBAÑEZ MARCOS too: the name proper wins
  const found = preferProper(to, people);
  if (found.length > 1) {
    throw new Error(
      `"${to}" names ${found.length} conversations — say which: ${candidatesOf(found)}`,
    );
  }
  if (found.length === 1) {
    const [{ address, name, connection }] = found;
    return {
      address,
      ...(name !== undefined ? { name } : {}),
      ...(connection !== undefined ? { book: connection } : {}),
    };
  }
  // a list no room opens for is left whole to the wire, and is one of addresses or is not
  if (!to.split(",").every(isAddress) && (books?.unreached || /\s/.test(to.trim()))) {
    throw new Error(unfound(to, books));
  }
  return { address: to };
}

/** Somebody `who` names, the way `contact` and a wire room's `who` take one: an address
 *  that has spoken answers itself (`spoken` is its newest row). A name is looked up the
 *  way `search from:` looks it up — a person is in two places, the rows they wrote and
 *  the books of the accounts that have them saved, and both are asked, because a name
 *  that one place answers once and the other answers with somebody else names two
 *  people; a book that could not be asked stops a name, since "nobody by that name" is not a
 *  fact while a book has not said so, and stops no address. Two people wearing the name is
 *  refused, never picked. Nobody wearing it is the address it is when `bare` takes it for
 *  one, the caller's own rule, and an error when it does not. `on` keeps the lookup to one
 *  account — the one a room is on — so a name worn on another wire is not in the way. */
async function personOn(
  named: string,
  self: { id: string },
  ports: XiPorts,
  bare: (who: string) => boolean,
  on?: string,
): Promise<{ address: string; name?: string; spoken?: Event; entry?: ContactHit }> {
  const who = spelled(named);
  const where = on === undefined ? {} : { connection: on };
  const spoken = (await ports.log.read({ ...where, from: who, limit: 1 }))[0] ??
    (await ports.log.read({ ...where, conversation: who, limit: 1 }))[0];
  if (spoken) return { address: who, spoken };
  const people = new Map<string, string | undefined>(); // address → the name it wears
  const rows = new Map<string, Event>(); // address → their newest row, when the log has one
  const lines = await ports.log.read({ ...where, senderName: who, limit: NAME_REACH });
  for (const e of lines) {
    const at = e.envelope.sender?.address;
    if (at && !people.has(at)) {
      people.set(at, e.envelope.sender?.name);
      rows.set(at, e);
    }
  }
  const books = await booked(self, ports, who, on);
  if (books?.unreached && !isAddress(who)) throw new Error(unfound(who, books));
  for (const h of books?.hits ?? []) if (!people.has(h.address)) people.set(h.address, h.name);
  // the name proper wins over a relation's parenthesis (`store/names.ts`)
  const picked = preferProper(who, [...people].map(([address, name]) => ({ address, name })));
  if (picked.length > 1) {
    throw new Error(`"${who}" names ${picked.length} people — say which: ${candidatesOf(picked)}`);
  }
  if (picked.length === 0) {
    if (bare(who)) return { address: who };
    throw new Error(unfound(who, books));
  }
  const [{ address, name }] = picked;
  const entry = books?.hits.find((h) => h.address === address);
  const newest = rows.get(address);
  return {
    address,
    ...(name !== undefined ? { name } : {}),
    ...(newest ? { spoken: newest } : {}),
    ...(entry ? { entry } : {}),
  };
}

/** The accounts this agent speaks through (§4): the connections it owns and the org's
 *  credentialed ones — `speaksThrough` over the live map. An agent off the roster, whose last
 *  turn is still closing, speaks through none. */
async function accounts(self: { id: string }, ports: XiPorts): Promise<ConnectionRow[]> {
  const me = (await ports.log.agents()).find((a) => a.agentId === self.id);
  return me ? speaksThrough(me, await ports.log.connections()) : [];
}

/** The services whose address book this harness can WRITE — which accounts may save
 *  somebody, and so where the `contact` tool is offered: to an agent with one of them. */
function writers(ports: XiPorts): string[] {
  return Object.entries(ports.contact ?? {}).filter(([, p]) => p.write).map(([s]) => s);
}

/**
 * The agent's accounts, asked for whoever `query` names (§6). A port is per SERVICE and an
 * account is what holds a book, so every account on a service that keeps one is asked, and
 * all of them at once. Entries come back tagged with the account holding them: the same
 * person can be saved on one and unknown on another, under two different names, and which
 * book they are in is what a later `send` or `contact` rides.
 *
 * The answers are assembled in ACCOUNT order — the connections' own, `service` then
 * `address` — and never in arrival order, so the same query reads the same way twice.
 *
 * A book that cannot be reached is NOT the search's failure: the log is the answer being
 * asked for, and a bridge that is down would otherwise turn every `from` into an error.
 * The account is named in `unreached` instead, so an empty result reads as "not asked"
 * rather than "nobody by that name" — and one dead service never hides another's answer.
 *
 * `undefined` when no account of the agent's keeps a book: then there was nothing to ask,
 * which is a different fact from every book having been asked and none holding the name.
 * `on` asks one account's alone.
 */
async function booked(
  self: { id: string },
  ports: XiPorts,
  query: string,
  on?: string,
): Promise<Contacts | undefined> {
  const asked = (await accounts(self, ports)).filter((c) =>
    (on === undefined || c.address === on) && ports.contact?.[c.service]?.lookup
  );
  if (asked.length === 0) return undefined;
  const answers = await Promise.all(asked.map(async (c) => {
    try {
      const found = await ports.contact![c.service]!.lookup!({ connection: c.address, query });
      return found.map((e) => ({ name: e.name, address: e.address, connection: c.address }));
    } catch {
      return c.address; // the account, standing in for the answer it could not give
    }
  }));
  const unreached = answers.filter((a) => typeof a === "string");
  return {
    hits: answers.filter((a) => typeof a !== "string").flat(),
    ...(unreached.length > 0 ? { unreached } : {}),
  };
}

/** An account as the model names it — the string `<conn>` showed: its name (`extra.name`,
 *  matched case-insensitively on a substring, as every name here is) or its address (a
 *  phone as a phone). A service names the one account the agent holds on it. Only the
 *  agent's own accounts answer, and ambiguity is refused, never picked: the account is
 *  whose name a send goes out in. */
async function accountNamed(
  handle: string,
  self: { id: string },
  ports: XiPorts,
): Promise<ConnectionRow> {
  const mine = await accounts(self, ports);
  const wanted = handle.trim().toLowerCase();
  const label = (c: ConnectionRow) =>
    typeof c.extra?.name === "string" ? `${c.extra.name} (${c.address})` : c.address;
  const hit = mine.filter((c) =>
    c.address === handle || sameHandle(c.address, handle) ||
    (typeof c.extra?.name === "string" && c.extra.name.toLowerCase().includes(wanted))
  );
  if (hit.length === 1) return hit[0];
  if (hit.length === 0) {
    const onService = mine.filter((c) => c.service.toLowerCase() === wanted);
    if (onService.length === 1) return onService[0];
    const service = onService.length
      ? ` — "${handle}" is a service; connection names an account on it: ` +
        onService.map((c) => `"${c.address}"`).join(" or ")
      : "";
    throw new Error(
      `no account of yours is called "${handle}"` + (service ||
        (mine.length
          ? ` — yours: ${mine.map((c) => `${label(c)} on ${c.service}`).join(", ")}`
          : " — you have none")),
    );
  }
  throw new Error(
    `"${handle}" names ${hit.length} of your accounts — say which: ${hit.map(label).join(", ")}`,
  );
}

/** How many of a conversation's latest rows are read to tell which accounts it is on. */
const ACCOUNT_REACH = 20;

/** A conversation's record for a send (§4): its latest row on the account the call names,
 *  or — naming none — on the one account it is on. One address on two accounts (a mail
 *  thread both mailboxes hold) is two conversations, each answered from its own account,
 *  and which one is meant is the model's to say. */
async function recordOf(
  to: string,
  via: { address: string } | undefined,
  ports: XiPorts,
): Promise<Event | undefined> {
  const rows = await ports.log.read({
    conversation: to,
    broadcasts: false,
    limit: ACCOUNT_REACH,
    ...(via ? { connection: via.address } : {}),
  });
  if (!via) {
    const on = [...new Set(rows.map((r) => r.envelope.connection_address))];
    if (on.length > 1) {
      throw new Error(
        `${to} is a conversation on ${on.join(" and ")} — say \`connection\`: which of ` +
          "your accounts answers there",
      );
    }
  }
  return rows.at(-1);
}

/** What an address is by its look alone: a phone number, a mailbox, a public handle
 *  (`@name`), or none of them. */
type Shape = "phone" | "mail" | "handle";

function shapeOf(address: string): Shape | undefined {
  if (/^[+\d][\d\s().-]*$/.test(address)) return "phone";
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) return "mail";
  if (/^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(address)) return "handle";
  return undefined;
}

/** An address as the wire spells it. A phone is typed however the typist likes
 *  (`+54 9 261 555-0103`); the wire addresses it, and the log records its conversation, by
 *  the digits alone. */
function spelled(address: string): string {
  return shapeOf(address) === "phone" && digits(address) !== "" ? digits(address) : address;
}

/** An address as anybody writes one: a phone number, or one word with an `@` in it (a mailbox,
 *  a public handle, a platform's own id). It says who is meant by itself, where a name does
 *  once the log or a book has somebody by it. */
function isAddress(who: string): boolean {
  return shapeOf(who) === "phone" || /^\S*@\S+$/.test(who);
}

/** What a room's `who` takes for an address when nobody goes by it: any one word, for a wire's
 *  ids wear every shape. */
const oneWord = (who: string) => !/\s/.test(who);

/** The services whose wire has a map pin, a contact card and a forward, each a message of
 *  its own kind. */
const MESSENGERS: readonly string[] = ["whatsapp", "telegram"];

const SHAPE_WORD: Record<Shape, string> = {
  phone: "phone number",
  mail: "mail address",
  handle: "handle",
};

/** The shapes each shipped wire takes on a first contact. A service missing here, an
 *  org's own connector, may take any. */
const FIRST_CONTACT: Record<string, Shape[]> = {
  whatsapp: ["phone"],
  telegram: ["handle"],
  google: ["mail"],
  microsoft: ["mail"],
  email: ["mail"],
  slack: [],
  github: [],
  mercadopago: [],
  instagram: [],
  teams: [],
  local: [],
};

/** The accounts a first send to `to` could ride: those whose wire takes an address of its
 *  shape. An address of no known shape fits every account. */
async function reachersOf(
  to: string,
  self: { id: string },
  ports: XiPorts,
): Promise<ConnectionRow[]> {
  const mine = await accounts(self, ports);
  const shape = shapeOf(to);
  if (!shape) return mine;
  return mine.filter((c) => FIRST_CONTACT[c.service]?.includes(shape) ?? true);
}

/** The account a send rides besides its conversation's own record: the one the call names,
 *  else the one whose address book holds them, the way `contact` saves them there, else the
 *  only one an address nobody has written to fits. */
async function rideOf(
  aimed: Aim,
  via: Account | undefined,
  self: { id: string },
  ports: XiPorts,
): Promise<Account | undefined> {
  return via ??
    (aimed.book === undefined
      ? undefined
      : (await accounts(self, ports)).find((c) => c.address === aimed.book)) ??
    await firstRideOf(aimed.address, self, ports);
}

/** The account a stranger is written to through when no call names one: the only account
 *  whose wire takes an address of theirs, a phone or a mailbox. An address the log has
 *  seen rides its record; a primary calendar's rows are no record of the mailbox whose
 *  address it wears. */
async function firstRideOf(
  to: string,
  self: { id: string },
  ports: XiPorts,
): Promise<ConnectionRow | undefined> {
  if (!shapeOf(to)) return undefined;
  const seen = await ports.log.read({ conversation: to, broadcasts: false, limit: 1 });
  if (seen.length > 0) return undefined;
  const fit = await reachersOf(to, self, ports);
  return fit.length === 1 ? fit[0] : undefined;
}

/** Where a send to a wire address cannot go, in the sentence that says why:
 *  - a BROADCAST the agent receives (a calendar, a list): nobody answers there. A primary
 *    calendar is addressed at its account's own address, and there that string is the
 *    account — a mailbox — so it answers to the rules below instead;
 *  - a STRANGER on no account, with no account named and none settled by the address's
 *    shape (`firstRideOf`): a mailbox may be Gmail or Outlook, so the model says which,
 *    and is offered only the accounts whose wire takes an address like it;
 *  - a STRANGER the wire says has no account (its `profile`): nothing there receives it.
 *    A wire that cannot be asked, or cannot answer now, is no verdict. */
async function unreachable(
  to: string,
  via: Account | undefined,
  prior: Event | undefined,
  self: { id: string },
  ports: XiPorts,
): Promise<string | undefined> {
  const [cast] = await ports.log.read({ conversation: to, broadcasts: true, limit: 1 });
  if (cast && !sameHandle(cast.envelope.conversation.address, cast.envelope.connection_address)) {
    return `${to} is a broadcast you receive — nobody answers there; to reach its people, ` +
      "send to their addresses";
  }
  const account = via?.address ?? prior?.envelope.connection_address;
  if (account === undefined) {
    const shape = shapeOf(to);
    const fit = await reachersOf(to, self, ports);
    if (shape && fit.length === 0) {
      return `${to} is new here, and no account of yours writes to a ${SHAPE_WORD[shape]}`;
    }
    const yours = fit.map((c) => c.address).join(", ");
    return `${to} is new here — say \`connection\`: which of your accounts writes to them` +
      (yours ? ` (yours: ${yours})` : "");
  }
  if (prior) return undefined;
  const row = (await accounts(self, ports)).find((c) => c.address === account);
  const ask = row && ports.contact?.[row.service]?.profile;
  const found = ask
    ? await ask({ connection: account, address: to }).catch(() => undefined)
    : undefined;
  if (found?.exists === false) {
    return `${to} has no ${row!.service} account — nothing there would receive this`;
  }
  return undefined;
}

/**
 * A send into a conversation the window holds nothing of (§8): no line of it since the
 * checkpoint, and no page that showed its newest line. The answer is that reading — the
 * room's last lines, which say how the principal writes there, and the profiles that name
 * it — and it stands in the window, so the send made again finds the room read. A room
 * with no line at all has nothing to read.
 */
async function unreadOf(
  use: ToolUseEvent,
  target: Target | undefined,
  window: Event[],
  config: AgentConfig,
  ports: XiPorts,
): Promise<string | undefined> {
  if (use.parts[0].data.name !== "send") return undefined;
  const address = target?.conversation;
  if (address === undefined) return undefined;
  const rows = await (ports.history ?? ports.log).read({
    conversation: address,
    ...(target!.service ? { service: target!.service } : {}),
    types: ["message"],
    copies: false,
    limit: BEFORE_LINES,
  }) as MessageEvent[];
  if (rows.length === 0) return undefined;
  const newest = rows.findLast((e) => !isLeaf(e));
  const read = window.some((e) =>
    (e.type === "message" && e.envelope.conversation.address === address) ||
    (e.type === "tool_result" &&
      showsNewest(String(e.parts[0].data.output ?? ""), address, newest))
  );
  if (read) return undefined;
  const view = await searchView(config, ports);
  const page = renderHits(rows, view.session, view.roster, view.zone, view.connections, {
    seen: await view.seen!(rows),
  });
  const to = String((use.parts[0].data.input as { to?: unknown }).to);
  return [
    `not sent: read ${to} first, then send again. Its last lines, and what your docs keep of it:`,
    page,
    ...(await roomDocs(ports, config.agentId, target!.service, address)).map((d) => d.text),
  ].join("\n\n");
}

/** Whether a page shows a room's newest line: the room's `<conv>`, and in it the id of the
 *  newest line that wears one. A reaction or a transcript wears none, so the line before it
 *  stands for the room's last word; a room of leaves alone is read by its `<conv>`. A page
 *  of older hits shows the room without its last word. */
function showsNewest(output: string, address: string, newest?: MessageEvent): boolean {
  const escaped = address.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`<conv [^>]*address="${escaped}"`).test(output) &&
    (newest === undefined || output.includes(`id="${shortId(newest.id)}"`));
}

/** The docs that name a room (§8), whole: a profile is what the agent keeps of the people
 *  there. Each text opens on its handle. */
async function roomDocs(
  ports: XiPorts,
  agentId: string,
  service: string | undefined,
  address: string,
): Promise<{ handle: string; text: string }[]> {
  const cascade = { agent: agentId };
  return await Promise.all(
    (await ports.docs.list(cascade)).filter(({ header: h }) =>
      h.kind !== "tool" &&
      (h.conversations ?? []).some((c) => c.service === service && c.address === address)
    ).map(async (d) => ({
      handle: d.header.handle,
      text: `[${d.header.handle}]\n${d.body ?? await ports.docs.read(cascade, d.header) ?? ""}`,
    })),
  );
}

/** A call settled (§9): where it lands and who is there. The rule that judges it, the card
 *  its principal reads and the run that makes it take it from here, so what is approved is
 *  what happens. A tool that dispatches nowhere settles nothing. */
interface Settled {
  /** What a scoped rule matches on. */
  target?: Target;
  /** The place whole, the account included: what an approved call is held to. */
  place?: string;
  /** Who is there, as the card names them. */
  who?: Landing;
  send?: Sending;
  contact?: Saving;
}

/** A send's destination, for the run to write: what `to` aims at, the account it rides when
 *  that is not the record's, and the record. */
interface Sending {
  aim: Aim;
  via?: Account;
  prior?: Event;
  /** In a room of agents, the others there, as the card names them. */
  agents?: string[];
  /** The send named a room to open with these people, and one was there. */
  standing?: true;
}

/** An address book write: the book's account and port, the entry's address, and what is done
 *  with it — saved as `name`, or taken out. */
interface Saving {
  via: Account;
  write: NonNullable<ContactPort["write"]>;
  address: string;
  name?: string;
  forget: boolean;
}

/** What an approved call that would land elsewhere now is told: its principal said yes to the
 *  place on their card, and the call does not go anywhere else on that word. A name is what
 *  moves: somebody else goes by it since. Undefined ⇒ it is the same place. */
function movedFrom(ask: PermissionAsk | undefined, settled: Settled): string | undefined {
  if (ask?.place === undefined || ask.place === settled.place) return undefined;
  return `your principal approved it for ${ask.place}, and now it would go to ${settled.place}`;
}

/** Settle a call, or say why it can't be made. Nothing is written, and it is asked before the
 *  call is judged and again when it runs: a call that has nowhere to go is the model's to
 *  make again, never a card whose only outcomes are a refusal and an error. */
async function settle(
  use: ToolUseEvent,
  self: { id: string; session_id: string },
  ports: XiPorts,
): Promise<Settled> {
  const { name } = use.parts[0].data;
  const args = inputOf(use);
  // the account is whose name the call goes out in: one the agent does not hold, or a name
  // two of them wear, is the model's to say again
  const via = typeof args.connection === "string" && args.connection !== ""
    ? await accountNamed(args.connection, self, ports)
    : undefined;
  if (name === "send") return await settleSend(args, via, self, ports);
  if (name === "contact") return await settleContact(args, via, self, ports);
  if (name === "conversation" && typeof args.which === "string" && args.which.trim() !== "") {
    // a room nobody here answers to is the tool's own error to raise: the call has no scope
    const room = await roomFor(args.which.trim(), ports).catch(() => undefined);
    if (!room) return {};
    const { service, connection } = room.wire ?? { service: "local", connection: LOCAL_CONNECTION };
    return { target: { service, connection, conversation: room.address } };
  }
  return {};
}

/** What a `send` to the agent's own mind is told (§9). The mind's session and the chats that
 *  mirror it (§4) are one destination, the assistant channel, which the model is already
 *  writing when the turn closes. Sending there either invents a local conversation nobody
 *  reads or dies on the alias's visibility rule; both read to the principal as the agent
 *  talking about them in the third person. It carries the hint because the fix is a channel
 *  choice, not a retry. */
const OWN_MIND =
  "that address is your principal, where they already read you — what you say to them is the " +
  "assistant channel: write it as your reply and it reaches them when the turn closes.";

/** The name a send's conversation opens under: a mail thread's subject — and on a list, the
 *  room's name, what makes it a group or a channel rather than a direct room. */
const subjectOf = (args: Record<string, unknown>): string =>
  args.subject === undefined ? "" : String(args.subject).trim();

/** Where a send lands (§9). For an address the log has no line under it is the room its wire
 *  files that person's lines in (`RoomsPort.direct`), so whichever name of theirs was typed,
 *  a scoped rule matches the conversation the log will record. */
async function settleSend(
  args: Record<string, unknown>,
  account: Account | undefined,
  self: { id: string; session_id: string },
  ports: XiPorts,
): Promise<Settled> {
  const to = String(args.to ?? "");
  if (to.trim() === "") throw new Error("say `to`: who or where this goes");
  // the session's own room and, from the mind, the agent's name and its principals', who
  // read it there. From a sibling the agent's name is a real target, the direct room with
  // the mind
  const home = [
    sessionAddress(self.id, self.session_id),
    ...(self.session_id === MIND ? [self.id, ...await ports.log.principalsOf(self.id)] : []),
  ];
  if (home.includes(to)) throw new Error(OWN_MIND);
  const subject = subjectOf(args);
  const aim = await aimOf(to, subject, self, ports, account);
  // a room that is there takes the send as any conversation does: read first, and judged by
  // the rules on it
  const room = async (aim: Aim): Promise<Settled | undefined> => {
    if (aim.wire) return settleOpen(aim, aim.wire);
    if (!aim.standing) return undefined;
    const at = { ...args, to: aim.address, subject: undefined };
    const settled = await settleSend(at, aim.standing, self, ports);
    return { ...settled, send: { ...settled.send!, standing: true } };
  };
  const named = await room(aim);
  if (named) return named;
  const { address } = aim;
  if (aim.local) return await settleLocal(aim, aim.local, subject, account, self, ports);
  const via = await rideOf(aim, account, self, ports);
  const prior = await recordOf(address, via, ports);
  const { service, connection } = via
    ? { service: via.service, connection: via.address }
    : { service: prior?.envelope.service, connection: prior?.envelope.connection_address };
  let conversation: string | undefined = address;
  if (via && !prior) {
    const at = { connection: via.address, agent: self.id, member: address };
    const direct = ports.rooms?.[via.service]?.direct;
    conversation = await Promise.resolve(direct?.(at)).then((r) => r ?? address, () => undefined);
  }
  const target: Target = {
    ...(service !== undefined ? { service } : {}),
    ...(connection !== undefined ? { connection } : {}),
    conversation: conversation ?? address,
    ...(conversation === undefined ? { unsure: true as const } : {}),
  };
  // A chat that mirrors nothing is a conversation like any other, whoever is in it: an
  // account's own chat with itself, its own mailbox, a principal's number. So the question is
  // asked of the chat and the account it is on, since one address can mirror the mind on one
  // account and be an ordinary chat on another. With no account settled the send goes nowhere
  // as it is, so there the address alone says it
  const mirrors = (await ports.log.aliases()).filter((r) => r.agentId === self.id);
  const mirrored = service !== undefined && connection !== undefined
    ? aliasOf(mirrors, service, connection, target.conversation!) !== undefined
    : mirrors.some((r) => r.conversation === target.conversation);
  if (mirrored) throw new Error(OWN_MIND);
  const why = await unreachable(address, via, prior, self, ports);
  if (why) throw new Error(why);
  // a wire conversation's name is its record's — a send carries no rename; on first contact
  // the subject names the thread this send opens, and the wire's Re: on a reply is the
  // dispatcher's to spell
  const called = prior?.envelope.conversation.name;
  // with `re` the send answers a line of the chat, so it stays there
  if (args.re === undefined) {
    const on = { service, address: connection };
    const group = await groupWith(address, subject, on, prior, called ?? aim.name, self, ports);
    const named = group && await room(group);
    if (named) return named;
  }
  if (prior && subject && foldName(subject) !== foldName(called ?? "")) {
    throw new Error(
      `${address} is ${called ? `"${called}"` : "unnamed"} — a send carries no rename; a new ` +
        "subject is a new conversation: send to the addresses",
    );
  }
  const who = await landingAt(ports.log.read, target.conversation!, { service, connection }) ??
    (aim.name !== undefined ? { name: aim.name, address: target.conversation! } : undefined);
  return {
    target,
    place: `${address} on ${connection} (${service})`,
    ...(who ? { who } : {}),
    send: { aim, ...(via ? { via } : {}), ...(prior ? { prior } : {}) },
  };
}

/** A send that opens its room on a wire (§9), after the judgement: the account is known here,
 *  the address is not yet. */
function settleOpen(aim: Aim, wire: NonNullable<Aim["wire"]>): Settled {
  const { service, connection, open, people } = wire;
  const room = `the ${open.kind} ${open.name ? `"${open.name}" ` : ""}of ` +
    [...open.members].sort().join(", ");
  return {
    target: { service, connection },
    place: `${room} on ${connection} (${service})`,
    who: { name: people.join(", "), address: "", kind: open.kind },
    send: { aim },
  };
}

/** A send into a local room (§4): it rides no account, and it is its members. */
async function settleLocal(
  aim: Aim,
  { members, room, create }: NonNullable<Aim["local"]>,
  subject: string,
  account: Account | undefined,
  self: { id: string; session_id: string },
  ports: XiPorts,
): Promise<Settled> {
  const { address } = aim;
  if (account) throw new Error(`${address} is a local room — it rides no account`);
  if (subject && !room) {
    throw new Error("a direct room has no name — `subject` opens a group or a channel");
  }
  if (subject && room && !create && foldName(roomOf(subject).name) !== foldName(room.name)) {
    throw new Error(
      `this room is named "${room.name}" — send carries no rename; open a room ` +
        "of your own with a list, or drop `subject`",
    );
  }
  const spell = (p: Party) => sessionAddress(p.agentId, p.sessionId);
  const me = { agentId: self.id, sessionId: self.session_id };
  const others = (members.length > 0 ? members : parseDirect(address) ?? [])
    .filter((p) => !same(p, me));
  const roster = await ports.log.agents();
  const why = closedTo(me, address, others, roster);
  if (why) throw new Error(why);
  // a sibling session is not the agent its name says: it reads by its address
  const agents = others.map((p) =>
    p.sessionId === MIND ? roster.find((a) => a.agentId === p.agentId)?.name ?? p.agentId : spell(p)
  );
  return {
    target: {
      service: "local",
      connection: room?.connection ?? LOCAL_CONNECTION,
      conversation: address,
    },
    // a room a list names is its name and its members: the send that makes it gives it an
    // address of its own each time it is settled
    place: room && members.length > 0
      ? `the ${room.kind} "${room.name}" of ${members.map(spell).sort().join(", ")}`
      : address,
    ...(agents.length > 0
      ? { who: { name: agents.join(", "), address: others.map(spell).join(", ") } }
      : room
      ? { who: { name: room.name, address, kind: room.kind } }
      : {}),
    send: { aim, ...(agents.length > 0 ? { agents } : {}) },
  };
}

/** Where a `contact` writes (§9): `who` points at a person the way `send(to:)` points at a
 *  conversation — an address, or the name they go by here — and the write rides the account
 *  their traffic already does, or the one the model names. */
async function settleContact(
  args: Record<string, unknown>,
  account: Account | undefined,
  self: { id: string },
  ports: XiPorts,
): Promise<Settled> {
  if (!writers(ports).length) throw new Error("no account of yours keeps an address book");
  const who = String(args.who ?? "").trim();
  if (!who) throw new Error("say `who`: their address, or the name they go by here");
  const verb = args.action === undefined ? "save" : String(args.action);
  if (verb !== "save" && verb !== "forget") {
    throw new Error(`unknown action "${verb}" — save or forget`);
  }
  const name = args.name === undefined ? undefined : String(args.name).trim() || undefined;
  const forget = verb === "forget";
  if (forget && name !== undefined) {
    throw new Error("`forget` takes no `name` — it removes the entry");
  }
  // an address nobody has heard from yet is exactly what saving is for
  const person = await personOn(who, self, ports, isAddress);
  const { address } = person;
  const prior = person.spoken ?? (await ports.log.read({ conversation: address, limit: 1 }))[0] ??
    (await ports.log.read({ from: address, limit: 1 }))[0];
  const mine = await accounts(self, ports);
  let via = account ??
    (prior
      ? { service: prior.envelope.service, address: prior.envelope.connection_address }
      // the book that holds them is the account that keeps them
      : mine.find((c) => c.address === person.entry?.connection));
  if (!via) {
    const writable = writers(ports);
    // digits are a phone, or the number a platform knows them by: any book may take them
    const shape = shapeOf(address);
    const fit = shape === "phone" ? mine : await reachersOf(address, self, ports);
    const able = fit.filter((c) => writable.includes(c.service));
    if (able.length !== 1) {
      throw new Error(
        able.length > 1
          ? `${address} is new here — say \`connection\`: which of your accounts saves them`
          : shape && mine.some((c) => writable.includes(c.service))
          ? `${address} is new here, and no account of yours saves a ${SHAPE_WORD[shape]}`
          : "no account of yours keeps an address book",
      );
    }
    via = able[0];
  }
  const { service, address: connection } = via;
  const write = ports.contact?.[service]?.write;
  if (!write) throw new Error(`${service} keeps no address book`);
  const shown = await landingAt(ports.log.read, address, { service, connection }) ??
    (person.name !== undefined ? { name: person.name, address } : undefined);
  return {
    target: { service, connection },
    place: `${address} on ${connection} (${service})`,
    ...(shown ? { who: shown } : {}),
    contact: { via, write, address, ...(name !== undefined ? { name } : {}), forget },
  };
}

/** The schema a call is held to: the harness's own tool's, or the exec plane's. */
function schemaOf(name: string, ports: XiPorts): unknown {
  return (OWN_TOOLS.find((t) => t.spec.name === name) ?? ports.exec?.[name])?.spec.input_schema;
}

/** A call's input as an object: a call with none takes its defaults. */
function inputOf(use: ToolUseEvent): Record<string, unknown> {
  const input = use.parts[0].data.input;
  return typeof input === "object" && input !== null && !Array.isArray(input) ? input : {};
}

/** Tool-supplied renderings, by name (§9) — the built-ins' live in `describe.ts`. */
function describersOf(ports: XiPorts): Record<string, Describe> {
  const out: Record<string, Describe> = {};
  for (const [name, tool] of Object.entries(ports.exec ?? {})) {
    if (tool.describe) out[name] = tool.describe;
  }
  return out;
}

async function execute(
  use: ToolUseEvent,
  settled: Settled,
  signal: AbortSignal,
  self: { id: string; session_id: string },
  config: AgentConfig,
  gate: Gate,
  ports: XiPorts,
  report?: (facts: ExecFacts) => void,
): Promise<Json | ExecOutcome> {
  const { name } = use.parts[0].data;
  // the input as its schema holds it (bounds.ts): every default filled in
  const args = bounded(schemaOf(name, ports), inputOf(use)) as Record<string, Json>;
  const input: Json = args;
  if (name === "cancel") {
    // withdraw an open ask (§9): the one settlement invariant does all the work — a
    // permission_response ref'ing the use closes the card, so the anchor line drops and a
    // late verdict from the principal is told it was already answered (`verdict.ts`). The
    // open asks are the store's (§9); a principal's answer can still land between this read
    // and the publish, and the store keeps whichever settlement came first.
    const id = String(args.id ?? "");
    const byId = (ref: EventId) => ref === id || shortId(ref) === id;
    const card = (await ports.log.gates({ agentId: self.id, sessionId: self.session_id }))
      .find((c) => byId(c.payload.ref_id));
    if (!card) {
      // the same verb withdraws a message still waiting to go, in a room this session can
      // write to, whoever sent it: withdrawn, never offered again (store/sweep.ts), and the
      // dispatcher reads the row once more before it posts. The session that sent it is
      // told (late.ts)
      const sent = (e: Event) => byId(e.id) && e.agent !== undefined;
      const waiting = [
        ...await ports.log.read({ types: ["message"], state: "queued", filter: sent }),
        ...await ports.log.read({ types: ["message"], state: "failed", filter: sent }),
      ];
      if (waiting.length > 1) {
        throw new Error(`"${id}" names ${waiting.length} messages — ambiguous`);
      }
      if (waiting.length === 1) {
        // can write is what a send there would meet: the table denies, or lets it through,
        // asking or not. A withdrawal puts nothing on the wire, so an ask waits on no one
        const { envelope } = waiting[0];
        const target = {
          service: envelope.service,
          connection: envelope.connection_address,
          conversation: envelope.conversation.address,
        };
        if (gate("send", {}, target) === "deny") {
          throw new Error(
            `message "${id}" waits in a room your policy denies you to send to — it is not ` +
              "yours to take back",
          );
        }
        if (await ports.log.withdraw(waiting[0].id, new Date().toISOString(), self)) {
          return { withdrawn: true, event_id: waiting[0].id };
        }
        throw new Error(
          `message "${id}" went out just now — to take it back from the wire: send with ` +
            `action delete and re ${id}`,
        );
      }
      // an artifact the agent reaches, by its folder or its link, as the anchor lists it
      const down = await ports.artifacts?.cancel(id);
      if (down) return down;
      throw new Error(
        `"${id}" is not an open ask, an unsent message or an artifact — it was answered, lapsed ` +
          "or went out, or the id is not one your window and lists name",
      );
    }
    const call = card.parts[0].data.call;
    const withdrawn = await ports.log.publish(
      {
        ts: new Date().toISOString(),
        type: "permission_response",
        // turn_id marks this settlement the model's own doing (§3 authorship): the mirror
        // carries it as a withdrawal, and act never mistakes it for a ruling to run
        payload: { turn_id: use.payload.turn_id, ref_id: card.payload.ref_id },
        agent: self,
        // the card's coordinates, rebuilt — its stored envelope carries an external_id,
        // and reusing that would upsert-merge this settlement INTO the card's row
        envelope: {
          service: card.envelope.service,
          connection_address: card.envelope.connection_address,
          conversation: { address: card.envelope.conversation.address },
        },
        parts: [{
          type: "data",
          kind: "permission_response",
          data: { behavior: "deny", scope: "once", reason: "withdrawn by the agent" },
          text: call, // the card's own rendering — what the withdrawal notice names
        }],
      } satisfies Draft<PermissionResponseEvent>,
    );
    if (withdrawn === null) {
      throw new Error(
        `"${id}" was answered by your principal just now — it is not yours to withdraw`,
      );
    }
    return { withdrawn: true, call };
  }
  if (name === "send") {
    // the only dispatch path (§9): directed message + sent result (two appends on
    // files — atomic pair on DB later; the steal-sweep covers the crash window)
    // where it lands is the settlement's: the account it rides (§4), named by the model or
    // the conversation's own, and the record it anchors to
    const { aim, via, prior } = settled.send!;
    let to = aim.address;
    // the messages a forward copies, found before any room is opened or row recorded: a
    // wrong id is the model's to fix while nothing has happened yet
    const originals = Array.isArray(args.forward)
      ? await originalsOf(args.forward.map(String), ports)
      : [];
    const body = args.text === undefined ? "" : String(args.text);
    // the people a room this send opens is for are the ones its mentions can name, settled
    // before the wire makes the room: a refusal leaves nothing opened
    let mentions = aim.wire
      ? await mentionsOf(
        body,
        {
          service: aim.wire.service,
          connection: aim.wire.connection,
          members: aim.wire.open.members,
        },
        self,
        ports,
      )
      : undefined;
    // team chat (§6): a local room is its members' — they are enrolled as the SESSIONS they
    // are, and membership is what makes it visible to exactly them (upsert-only and live,
    // so the scoped publish below already passes WITH CHECK). A room of its own is
    // recorded first; its name is the row's, and a send never changes it.
    const { local } = aim;
    if (local) {
      if (local.create && local.room) await ports.log.createConversation(local.room);
      if (local.members.length > 0) {
        await ports.log.upsertMemberships(local.members.map((m) => ({
          service: "local",
          connection: LOCAL_CONNECTION,
          conversation: to,
          agentId: m.agentId,
          sessionId: m.sessionId,
        })));
      }
      // a room made now opens with its own line: created, its name, its founding members
      // joined, from the agent that made it — ahead of the message, which is the room's
      // first word and what wakes them
      if (local.create && local.room) {
        await ports.log.publish(
          {
            ts: new Date().toISOString(),
            type: "message",
            payload: { turn_id: use.payload.turn_id, ref_id: use.id },
            agent: self,
            envelope: {
              service: "local",
              connection_address: local.room.connection,
              conversation: {
                address: local.room.address,
                kind: local.room.kind,
                name: local.room.name,
              },
            },
            parts: [roomPart({
              state: "created",
              name: local.room.name,
              joined: local.members.map((m) => ({
                address: sessionAddress(m.agentId, m.sessionId),
              })),
            })],
          } satisfies Draft<MessageEvent>,
        );
      }
    }
    if (aim.wire && args.re !== undefined) {
      throw new Error("a room this send opens has no line to answer yet — drop `re`");
    }
    const target = args.re === undefined
      ? undefined
      : await referent(ports, to, String(args.re), prior?.envelope.connection_address);
    // The tool gave us an address; the envelope is ours to write (§2). The conversation's
    // events ARE its record: complete service · connection · kind from the latest visible
    // one, so a reply carries the envelope its conversation always had — and the SCOPED
    // read bounds anchoring by visibility. A named account overrides the connection and
    // settles the service where there is no record, as does the one account whose wire
    // takes a stranger's address. A local room rides the local channel, and its kind and
    // name are its own (the row's; a direct room's is its shape), stamped on every row so
    // the window names the room by its newest line
    const ride = via
      ? { service: via.service as Service, connection_address: via.address }
      : aim.wire
      ? { service: aim.wire.service as Service, connection_address: aim.wire.connection }
      : prior
      ? {
        service: prior.envelope.service,
        connection_address: prior.envelope.connection_address,
      }
      : { service: "local" as const, connection_address: LOCAL_CONNECTION };
    const stands = local ? local.room?.kind ?? "direct" : prior?.envelope.conversation.kind;
    const where = aim.wire ? "the room" : to;
    mentions ??= await mentionsOf(
      body,
      {
        service: ride.service,
        connection: ride.connection_address,
        conversation: to,
        kind: stands,
      },
      self,
      ports,
    );
    // attachments (§5 media): each kept as it is named, through the files port; a missing
    // path throws here and the tool_result carries the error back to the model
    const { parts: files, paths } = Array.isArray(args.files)
      ? await attached(args.files.map(String), ports.files ?? NO_FILES)
      : { parts: [], paths: {} };
    const glyph = args.react === undefined ? "" : String(args.react);
    // a pin and a contact card each ride the wire as a message of its own kind (§5 parts)
    const messenger = MESSENGERS.includes(ride.service);
    const location = args.location === undefined ? undefined : locationPartOf(args.location);
    if (location && !messenger) {
      throw new Error(
        `a location rides WhatsApp and Telegram only — ${where} is on ${ride.service}`,
      );
    }
    const contacts = args.contacts === undefined ? undefined : contactsPartOf(args.contacts);
    if (contacts && !messenger) {
      throw new Error(
        `a contact card rides WhatsApp and Telegram only — ${where} is on ${ride.service}`,
      );
    }
    // the reference (§5): the model points with the `id` its window showed. Resolving it
    // to the referent — and the referent to the name the WIRE knows it by — is the whole
    // job; a miss throws, and the tool_result sends the model back to its window rather
    // than letting it answer the wrong message.
    // what the send DOES to its referent (§3, §5): the vocabulary the window renders, in
    // reverse — the model writes back the action it reads. `create` and `add` are the
    // defaults spelled out: what a body and a glyph already mean, so the send stands as
    // a create, or a reply/an added reaction if it points somewhere.
    const named = args.action === undefined ? undefined : String(args.action);
    if (named !== undefined && !ACTIONS.includes(named)) {
      throw new Error(`unknown action "${named}" — one of ${ACTIONS.join(", ")}`);
    }
    if (named === "add" && !glyph) throw new Error("`add` needs `react`: the glyph it adds");
    if (named === "create" && glyph) {
      throw new Error("`create` sends text, files, a location or contacts — a reaction is `add`");
    }
    if (location && (glyph || named === "edit" || named === "delete")) {
      throw new Error("a location is sent, not edited or reacted with — drop `location`");
    }
    if (contacts && (glyph || named === "edit" || named === "delete")) {
      throw new Error("a contact card is sent, not edited or reacted with — drop `contacts`");
    }
    const action = named === "create" || named === "add" ? undefined : named;
    if (action && !target) throw new Error(`\`${action}\` needs \`re\`: the message it acts on`);
    if (glyph && !target) throw new Error("a reaction needs `re`: the message it lands on");
    // the account may unsay its OWN words — either hand of `self`, since the wire holds one
    // account (§3) — and nobody else's: the platform would refuse, silently on some wires
    if ((action === "edit" || action === "delete") && target!.agent === undefined) {
      throw new Error(
        `only this account's own messages can be ${action === "edit" ? "edited" : "deleted"}` +
          " — that one is not",
      );
    }
    if (action === "edit" && !body) throw new Error("`edit` needs the replacement text");
    if (action === "remove" && !glyph) throw new Error("`remove` needs the reaction it lifts");
    // a forward is the messages it names, as they are: the wire marks each forwarded, and
    // the agent's own words ride after them as a message of their own
    if (originals.length > 0) {
      if (!messenger) {
        throw new Error(
          `a forward rides WhatsApp and Telegram only — ${where} is on ${ride.service}`,
        );
      }
      if (target || glyph || named !== undefined || files.length || location || contacts) {
        throw new Error(
          "a forward sends the messages it names as they are — only `text` rides with it, " +
            "after them, as a message of your own",
        );
      }
    }
    if (
      !action && !glyph && !body && files.length === 0 && !location && !contacts &&
      originals.length === 0
    ) {
      throw new Error("nothing to send");
    }
    // a list on a wire is a room opened now, the call judged (§9): through the wire's
    // port, on the account, as this agent — and the send lands in what the wire answered,
    // under the kind and name it gave the room. It is the last thing before the rows: a wire
    // keeps a room whose send is refused
    const opened = aim.wire
      ? await ports.rooms![aim.wire.service]!.open!({
        connection: aim.wire.connection,
        agent: self.id,
        ...aim.wire.open,
      })
      : undefined;
    if (opened) to = opened.address;
    const kind = opened ? opened.kind ?? aim.wire!.open.kind : stands;
    const name = local?.room
      ? local.room.name
      : opened
      ? opened.name ?? aim.wire!.open.name
      : prior
      ? prior.envelope.conversation.name
      : subjectOf(args);
    const envelope = {
      ...ride,
      conversation: {
        address: to,
        ...(kind !== undefined ? { kind } : {}),
        ...(name ? { name } : {}),
      },
    };
    const msg: Draft<MessageEvent> = {
      ts: new Date().toISOString(),
      type: "message",
      // the send tool_use that dispatched it — whose turn_id rides along: the send IS
      // turn output, and turn_id presence is what marks it the model's voice (§3)
      payload: {
        turn_id: use.payload.turn_id,
        ref_id: use.id,
        ...(target ? { ref_external_id: target.envelope.external_id } : {}),
        ...(action
          ? { action: action as Action }
          // a glyph is a part added to someone else's message; text beside a reference is
          // relational, not mutational
          : glyph
          ? { action: "add" as const }
          : target
          ? { action: "reply" as const }
          : {}),
        ...(mentions.length > 0 && !glyph && action !== "delete" ? { mentions } : {}),
      },
      agent: self,
      envelope,
      // a delete carries no body: what it removed is the referent's, and the window
      // already holds it (§5)
      parts: glyph
        ? [{ type: "data", kind: "reaction", data: { name: glyph, unicode: glyph } } as const]
        : action === "delete"
        ? []
        : [
          ...(body ? [{ type: "text", kind: "text", text: body } as const] : []),
          ...files,
          ...(location ? [location] : []),
          ...(contacts ? [contacts] : []),
        ],
      // the paths the files were named by, per uri: the parts name what was sent
      ...(Object.keys(paths).length ? { extra: { paths } } : {}),
    };
    // a forward is a row per message it names, in that order, each pointing at its original
    // (§3 `forward`), then the agent's own words when it has some
    const forwards = originals.map((o): Draft<MessageEvent> => ({
      ts: msg.ts,
      type: "message",
      payload: {
        turn_id: use.payload.turn_id,
        ref_id: use.id,
        ...(o.envelope.external_id ? { ref_external_id: o.envelope.external_id } : {}),
        action: "forward",
      },
      agent: self,
      envelope,
      parts: forwardable(o),
    }));
    const drafts = originals.length > 0 ? [...forwards, ...(body ? [msg] : [])] : [msg];
    // a row is one message there: where the service takes these parts as several, a row for
    // each, and what the send answers and mentions is the first's
    const messages = (d: Draft<MessageEvent>): Draft<MessageEvent>[] => {
      const { ref_external_id: _, mentions: __, action, ...call } = d.payload!;
      if (glyph || action === "edit" || action === "delete") return [d];
      const each = ports.messages?.[envelope.service]?.(d.parts) ?? [d.parts];
      return each.map((parts, i) =>
        i === 0 ? { ...d, parts } : {
          ...d,
          parts,
          payload: action === "forward" ? { ...call, action } : call,
        }
      );
    };
    const ids: string[] = [];
    for (const d of drafts.flatMap(messages)) {
      // stamped as each is recorded, so the rows' times keep the order they go out in
      const sent = await ports.log.publish({ ...d, ts: new Date().toISOString() });
      ids.push(shortId(sent!.id)); // a full draft (parts present) always stores
    }
    // The answer in words (`SendResult`): the word the instructions use, the line's handle,
    // and what comes next. A wire row is born an offer (store/events.ts `offerOf`): its
    // dispatcher delivers it after this answer, and an update says so when it never will.
    // Whatever a send tells late is the world's tale like any reply: quiet
    const said = `sent · ${ids.length === 1 ? "id" : "ids"} ${ids.join(", ")}` +
      (settled.send!.standing ? `, to "${name}" (${to}), already there with these people` : "");
    return envelope.service === "local"
      ? { output: `${said} — delivered`, files: [], quiet: true }
      : {
        output: `${said} — the service delivers it; you are told only if it doesn't arrive`,
        files: [],
        async: true,
        quiet: true,
      };
  }
  if (name === "contact") {
    // the address book (§9), at the entry the settlement found. One bounded call with
    // nothing pending behind it: the result IS the outcome and a failed one is the model's
    // own to make again, where a `send` hands the log a work item and reads its fate off
    // that row later. The standing evidence of the entry is the next line from them, which
    // wears the name and reads `contact=`.
    const { via, write, address, name, forget } = settled.contact!;
    const wrote = await write({
      connection: via.address,
      address,
      ...(name !== undefined ? { name } : {}),
      ...(forget ? { remove: true } : {}),
    });
    return forget
      ? { forgot: address, connection: via.address }
      : { saved: address, connection: via.address, ...(wrote.name ? { as: wrote.name } : {}) };
  }
  if (name === "conversation") {
    // a local room's membership and name (§6): what `send` opens, this verb changes. Any
    // member may act; the change is said in the room as its `room` line, from the agent,
    // so every member — the one just added first of all — reads it where it happened.
    const action = String(args.action ?? "show") as RoomAction;
    if (!ROOM_ACTIONS.includes(action)) {
      throw new Error(`\`action\` is one of ${ROOM_ACTIONS.join(", ")}, not "${action}"`);
    }
    const me: Party = { agentId: self.id, sessionId: self.session_id };
    const roster = await ports.log.agents();
    const which = args.which === undefined ? "" : String(args.which).trim();
    if (!which) {
      if (action !== "show") throw new Error("`which` names the room");
      // the rooms of one's own and the ones anybody may join
      const rooms = [];
      for (
        const row of (await ports.log.conversations()).filter((r) =>
          r.service === "local" && closedTo(me, r.address, [], roster) === undefined
        )
      ) {
        const members = await ports.log.membersOf("local", row.connection, row.address);
        const member = members.some((m) => same(m, me));
        if (member || row.kind === "channel") {
          rooms.push({ ...roomView({ address: row.address, row, members }, row.kind), member });
        }
      }
      return { rooms };
    }
    const room = await roomFor(which, ports);
    if (room.wire) return await wireRoom(action, room.wire, room, args, self, ports);
    const mayMeet = (others: Party[]) => {
      const why = closedTo(me, room.address, others, roster);
      if (why) throw new Error(why);
    };
    mayMeet([]);
    const kind = room.row?.kind ?? "direct";
    if (action === "show") return roomView(room, kind);
    if (!room.row) {
      throw new Error(
        "a direct room is its members — to talk with others, send to the other list",
      );
    }
    const row = room.row;
    const member = room.members.some((m) => same(m, me));
    const label = row.kind === "channel" ? `#${row.name}` : row.name;
    const enroll = (who: Party[]) =>
      ports.log.upsertMemberships(who.map((m) => ({
        service: "local",
        connection: row.connection,
        conversation: row.address,
        agentId: m.agentId,
        sessionId: m.sessionId,
      })));
    const unenroll = (who: Party[]) =>
      ports.log.deleteMemberships(who.map((m) => ({
        service: "local",
        connection: row.connection,
        conversation: row.address,
        agentId: m.agentId,
        sessionId: m.sessionId,
      })));
    // `who`, each resolved as a recipient of `send` is: an agent's id, a session, a name
    const named = (): Party[] => {
      const parts = String(args.who ?? "").split(",").map((p) => p.trim()).filter((p) => p);
      if (parts.length === 0) throw new Error(`\`who\` names whom to ${action}`);
      return parts.map((p) => {
        const s = sessionTarget(p, roster);
        if (!s) throw new Error(`"${p}" is nobody in the roster`);
        return s;
      }).filter((s, i, all) => all.findIndex((x) => same(x, s)) === i);
    };
    // the change, said in the room as the room's own line, from the agent that made it:
    // after it is made, so the member just added reads it — except a leave, said before
    // the leaving, since the law refuses the leaver the room's future and the line is the
    // last it writes. It wakes nobody: the word that follows it does (§2)
    const say = (change: Parameters<typeof roomPart>[0]) =>
      ports.log.publish(
        {
          ts: new Date().toISOString(),
          type: "message",
          payload: { turn_id: use.payload.turn_id, ref_id: use.id },
          agent: self,
          envelope: {
            service: "local",
            connection_address: row.connection,
            conversation: { address: row.address, kind: row.kind, name: row.name },
          },
          parts: [roomPart(change)],
        } satisfies Draft<MessageEvent>,
      );
    const people = (who: Party[]) =>
      who.map((m) => ({ address: sessionAddress(m.agentId, m.sessionId) }));
    const spell = (who: Party[]) => people(who).map((m) => m.address).join(", ");
    if (action === "join") {
      if (row.kind !== "channel" && !member) {
        throw new Error(`${label} is a private group — a member has to add you`);
      }
      if (member) return roomView(room, kind);
      await enroll([me]);
      room.members.push(me);
      await say({ joined: people([me]) });
    } else {
      if (!member) throw new Error(`you are not in ${label}`);
      if (action === "leave") {
        // the last one out closes the room, said in the same line: nobody is left to read
        // another
        const last = room.members.every((m) => same(m, me));
        await say({ left: people([me]), ...(last ? { state: "closed" as const } : {}) });
        await unenroll([me]);
        room.members = room.members.filter((m) => !same(m, me));
      } else if (action === "add") {
        const who = named().filter((s) => !room.members.some((m) => same(m, s)));
        if (who.length === 0) return roomView(room, kind);
        mayMeet(who);
        await enroll(who);
        room.members.push(...who);
        await say({ joined: people(who), reason: "added" });
      } else if (action === "remove") {
        const who = named();
        if (who.some((s) => same(s, me))) throw new Error("to take yourself out, `leave`");
        const out = who.filter((s) => !room.members.some((m) => same(m, s)));
        if (out.length > 0) throw new Error(`${spell(out)} not in ${label}`);
        await unenroll(who);
        room.members = room.members.filter((m) => !who.some((w) => same(w, m)));
        await say({ left: people(who), reason: "removed" });
      } else {
        // a rename keeps the kind: `#` is what a channel wears, not what makes one
        const to = String(args.name ?? "").replace(/^#/, "").trim();
        if (!to) throw new Error("`name` is the new name");
        const was = row.name;
        await ports.log.renameConversation("local", row.connection, row.address, to);
        row.name = to;
        await say({ name: to, was });
      }
    }
    // the last one out closes the room: its name is free, its rows stay
    if (room.members.length === 0) {
      await ports.log.closeConversation("local", row.connection, row.address);
    }
    return { ...roomView(room, kind), ...(room.members.length === 0 ? { closed: true } : {}) };
  }
  if (name === "search") {
    // a bare stamp in the bounds means the org's wall clock, the one every rendered line
    // showed the model. A line's id passes as it is
    const zone = config.timezone ?? DEFAULT_TIMEZONE;
    const bound = (v: Json | undefined) => {
      if (v === undefined) return undefined;
      const s = String(v).trim();
      return HANDLE.test(s) ? s : momentOf(s, zone);
    };
    return await search(
      ports,
      self,
      { ...(args as SearchArgs), before: bound(args.before), after: bound(args.after) },
      await searchView(config, ports),
    );
  }
  const tool = ports.exec?.[name];
  if (!tool) throw new Error(await unknownTool(name, config, ports));
  return await tool.execute(input, signal, report, { id: use.id, turn_id: use.payload.turn_id });
}

/** What a call to a name no tool answers says. The prefix lists the PATH's programs beside
 *  the tools, and a model reaches for one as a tool of its own: where bash is offered, the
 *  error names the door the program is behind, with its usage. */
export async function unknownTool(
  name: string,
  config: Pick<AgentConfig, "tools">,
  ports: Pick<XiPorts, "exec" | "bins">,
): Promise<string> {
  const bashOffered = ports.exec?.bash && (!config.tools || config.tools.includes("bash"));
  const program = bashOffered
    ? (await ports.bins?.() ?? []).flatMap((b) => b.programs).find((p) => p.name === name)
    : undefined;
  return program
    ? `unknown tool: ${name} is a program on your PATH, not a tool; run it through bash: ${
      program.usage ?? name
    }`
    : `unknown tool: ${name}`;
}

/** The actions a send may name (§3 `Action`, §5 the rendered vocabulary). `create` and
 *  `add` are the defaults a body and a glyph already mean — named or not, a create that
 *  points somewhere is stored as a `reply`, a glyph as an `add`. `reply` itself is never
 *  named: it is what `re` beside text means. */
const ACTIONS = ["create", "edit", "delete", "add", "remove"];

/** How far back a reference may point: a superset of any render window, so every `id` the
 *  model can still read resolves, and the scan stays one conversation's recent rows. */
const REF_REACH = 500;

/**
 * `re` → the event it names (§5). The handle is render's `shortId`, so this walks the
 * conversation's recent rows for the one whose id ends that way — scoped to the target
 * conversation, which is what makes six hex enough. Every failure is loud and lands in the
 * tool_result: an unknown handle, an ambiguous one (the model re-reads rather than us
 * guessing), and a referent that has no wire name yet — our own send still in flight,
 * which no platform can be asked to quote.
 */
/** What a pending `send` will do, for its card (§9). The conversation is where the call
 *  LANDS (`settle`), by the name it goes by there, whichever name of the person's was typed;
 *  the line it answers is the referent when it replies, else the other side's last word
 *  there — the agent's own rows and the account's own hand are not the other side, and a
 *  mark on a line (a reaction, a transcript) is not a line. Best effort throughout: a
 *  referent that cannot be found leaves the row out, since the send itself will say so
 *  when it runs. */
async function sendPreviewOf(
  use: ToolUseEvent,
  { target, who, send }: Settled,
  self: { id: string },
  ports: XiPorts,
  zone?: string,
): Promise<SendPreview> {
  const a = inputOf(use);
  // a room the send opens has no address yet, and nothing said in it
  const address = target?.conversation ?? "";
  const recent = address === ""
    ? []
    : (await ports.log.read({ conversation: address, types: ["message"], limit: 50 }))
      .filter((e) => isOn(e, target ?? {}));
  const profile = address !== "" && recent.length === 0
    ? await profileOf(address, target, self, ports)
    : undefined;
  // the line named, else what the chat shows last, whoever wrote it: a send that never
  // went out, failed or taken back, is no line of it
  const answered = a.re !== undefined
    ? await referent(ports, address, String(a.re), send?.prior?.envelope.connection_address)
      .catch(() => undefined)
    : recent.findLast((e) =>
      spoken(e as MessageEvent) && e.envelope.status !== "failed" &&
      e.envelope.status !== "withdrawn"
    );
  // who wrote a line, as the card names them: the other side by their name, our side by
  // the account's, whichever of us held it
  const accountNames = new Map(
    (await ports.log.connections()).flatMap((c) =>
      typeof c.extra?.name === "string" && c.extra.name ? [[c.address, c.extra.name]] : []
    ),
  );
  const fromOf = (e: MessageEvent): string | undefined =>
    ownSide(e)
      ? accountNames.get(e.envelope.connection_address) ?? e.envelope.sender?.name
      : e.envelope.sender?.name ?? e.envelope.sender?.address;
  const lineAt = (e: Event, rows: Event[]) => {
    const line = lineOf(e, rows);
    const from = fromOf(e as MessageEvent);
    return line && { ...(from ? { from } : {}), ...line, at: hhmm(e.ts, zone) };
  };
  const last = answered ? lineAt(answered, recent) : undefined;
  // what a forward copies, as the approver weighs it: each line and who wrote it. Best
  // effort like the rest: a line the call names wrong drops out, and the call says why
  const forward = Array.isArray(a.forward)
    ? (await originalsOf(a.forward.map(String), ports).catch(() => [])).flatMap((o) =>
      lineAt(o, []) ?? []
    )
    : [];
  const files = Array.isArray(a.files)
    ? await Promise.all(a.files.map((f) => attachmentOf(String(f), ports)))
    : [];
  const loc = a.location && typeof a.location === "object" && !Array.isArray(a.location)
    ? a.location as Record<string, unknown>
    : undefined;
  // a card as the approver weighs it: whose numbers go out, and which
  const cards = Array.isArray(a.contacts)
    ? a.contacts.map((c) => {
      const o = c && typeof c === "object" ? c as Record<string, unknown> : {};
      const name = typeof o.name === "string" ? o.name : "";
      const phones = Array.isArray(o.phones) ? o.phones.map(String).join(", ") : "";
      return [name, phones && `(${phones})`].filter((s) => s !== "").join(" ");
    })
    : [];
  return {
    conversation: {
      ...(send?.agents ? { agents: send.agents } : who ? { name: who.name } : {}),
      address,
      ...(who?.kind ? { kind: who.kind } : {}),
    },
    ...(last ? { last } : {}),
    ...(a.re !== undefined ? { re: true as const } : {}),
    ...(a.action === "edit" || a.action === "delete" || a.action === "remove"
      ? { action: a.action }
      : {}),
    ...(typeof a.subject === "string" && a.subject ? { subject: a.subject } : {}),
    ...(typeof a.react === "string" && a.react ? { react: a.react } : {}),
    ...(typeof a.text === "string" && a.text ? { text: a.text } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(loc
      ? {
        location: typeof loc.name === "string" && loc.name
          ? loc.name
          : `${loc.latitude}, ${loc.longitude}`,
      }
      : {}),
    ...(cards.length > 0 ? { contacts: cards } : {}),
    ...(forward.length > 0 ? { forward } : {}),
    ...(profile ? { profile } : {}),
  };
}

/** A file a send names, as its card row shows it: what it is, and its name when it has one
 *  worth reading. A path goes by its file's name; a kept object by the name it arrived
 *  with, since its key is a content hash. Read off the reference and the log, never the
 *  bytes: the card is drawn before anything is kept. */
async function attachmentOf(
  ref: string,
  ports: XiPorts,
): Promise<{ kind: Carried; name?: string }> {
  const base = ref.slice(ref.lastIndexOf("/") + 1);
  if (!isStored(ref)) return { kind: kindOf(mimeOf(ref) ?? ""), ...(base ? { name: base } : {}) };
  const kept = (await ports.log.read({ uri: ref, limit: 5 }))
    .flatMap((e) => (e as MessageEvent).parts ?? [])
    .filter((p): p is FilePart => p.type === "file" && p.file.uri === ref);
  const named = kept.find((p) => p.file.name && p.file.name !== base);
  return {
    kind: kept[0]?.kind ?? kindOf(mimeOf(ref) ?? ""),
    ...(named ? { name: named.file.name } : {}),
  };
}

/** The account a `send` or a `contact` goes through, for its card, when the agent speaks
 *  through more than one: by the name it wears there and what its owner knows it by, the
 *  number where the address is the platform's own id. A record may stand on a sibling of the
 *  account (`sameAnchor`): with one of the agent's there it is that one, and with several the
 *  record's own address is all that is known. */
async function accountOnCard(
  { target, send, contact }: Settled,
  self: { id: string },
  ports: XiPorts,
): Promise<Pick<PermissionAsk, "account">> {
  const { service, connection } = target ?? {};
  if ((!send && !contact) || service === undefined || connection === undefined) return {};
  if (service === "local") return {}; // a room of agents rides no account
  const mine = await accounts(self, ports);
  if (mine.length < 2) return {};
  const there = mine.filter((c) =>
    c.service === service && sameAnchor(service, c.address, connection)
  );
  const c = there.length === 1 ? there[0] : there.find((c) => c.address === connection);
  const { name, phone, url } = c?.extra ?? {};
  const known = [phone, url].find((v) => typeof v === "string") ?? c?.address ?? connection;
  const called = typeof name === "string" && name ? `${name} (${known})` : `${known}`;
  return { account: `${called} · ${service}` };
}

/** A first contact's account, asked of the wire the send rides, for the card: who the
 *  address reaches is what the principal judges a stranger's send by. Best effort, like
 *  the rest of the preview: a wire with no `profile`, or one that cannot be asked now,
 *  leaves the row out. */
async function profileOf(
  address: string,
  target: Target | undefined,
  self: { id: string },
  ports: XiPorts,
): Promise<SendPreview["profile"]> {
  if (!target?.connection) return undefined;
  const account = (await accounts(self, ports)).find((c) => c.address === target.connection);
  const ask = account && ports.contact?.[account.service]?.profile;
  if (!ask) return undefined;
  try {
    return { service: account.service, ...await ask({ connection: account.address, address }) };
  } catch {
    return undefined;
  }
}

/** A line as its card row shows it: every word it has — the text and captions, a pin's
 *  label, a card's name, the transcript `rows` hold for a voice note — and what it carried
 *  beside them. A line with neither is nothing to show. */
function lineOf(e: Event, rows: Event[]): { text: string; carries?: Carried[] } | undefined {
  const parts = (e as MessageEvent).parts ?? [];
  const carries: Carried[] = [];
  const said = [textOf(e)];
  for (const p of parts) {
    if (p.type === "file") carries.push(p.kind);
    if (p.type === "data" && p.kind === "location") {
      carries.push("location");
      const pin = (p as LocationPart).data;
      said.push(pin.name ?? pin.address ?? "");
    }
    if (p.type === "data" && p.kind === "contacts") {
      carries.push("contacts");
      said.push(cardNames(p as ContactsPart));
    }
  }
  const transcript = rows.find((x) => transcribes(x, e))?.parts
    .find((p) => p.type === "text" && p.kind === "transcript");
  if (transcript?.type === "text") said.push(transcript.text);
  const text = said.filter((s) => s !== "").join(" ");
  if (text === "" && carries.length === 0) return undefined;
  return { text, ...(carries.length > 0 ? { carries } : {}) };
}

/** `send(location:)` → the part: degrees within the globe, labels as given. A shape the
 *  wire would refuse is refused here, where the tool_result can say why. */
function locationPartOf(raw: unknown): LocationPart {
  const o = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const latitude = Number(o.latitude);
  const longitude = Number(o.longitude);
  if (!Number.isFinite(latitude) || Math.abs(latitude) > 90) {
    throw new Error("`location.latitude` is degrees, -90 to 90");
  }
  if (!Number.isFinite(longitude) || Math.abs(longitude) > 180) {
    throw new Error("`location.longitude` is degrees, -180 to 180");
  }
  const name = typeof o.name === "string" && o.name.trim() ? o.name.trim() : undefined;
  const address = typeof o.address === "string" && o.address.trim() ? o.address.trim() : undefined;
  return {
    type: "data",
    kind: "location",
    data: { latitude, longitude, ...(name ? { name } : {}), ...(address ? { address } : {}) },
  };
}

/** `send(contacts:)` → the part: each card a name on one line and its phone numbers, as
 *  typed. A number written with `+` and its country code is also the WhatsApp account the
 *  card opens a chat with; one written otherwise is only shown. The bridge writes the
 *  vCard. */
function contactsPartOf(raw: unknown): ContactsPart {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("`contacts` is a list of cards: `[{name, phones}]`");
  }
  const data = raw.map((c, i) => {
    const o = c && typeof c === "object" ? c as Record<string, unknown> : {};
    const name = typeof o.name === "string" ? o.name.replace(/\s+/g, " ").trim() : "";
    if (!name) throw new Error(`\`contacts[${i}].name\` is the name the card shows`);
    const phones = Array.isArray(o.phones) ? o.phones.map((p) => String(p).trim()) : [];
    if (phones.length === 0 || phones.some((p) => shapeOf(p) !== "phone" || digits(p) === "")) {
      throw new Error(`\`contacts[${i}].phones\` are phone numbers, \`+54 9 261 555-0101\``);
    }
    return {
      name: { formatted_name: name },
      phones: phones.map((phone) => ({
        phone,
        ...(phone.startsWith("+") ? { wa_id: digits(phone) } : {}),
      })),
    };
  });
  return { type: "data", kind: "contacts", data };
}

async function referent(
  ports: XiPorts,
  conversation: string,
  re: string,
  connection?: string,
): Promise<Event> {
  const matches = await ports.log.read({
    conversation,
    ...(connection !== undefined ? { connection } : {}),
    limit: REF_REACH,
    filter: (e) => shortId(e.id) === re,
  });
  if (matches.length === 0) throw new Error(`no message "${re}" in ${conversation}`);
  if (matches.length > 1) throw new Error(`"${re}" names ${matches.length} messages — ambiguous`);
  const target = matches[0];
  // the wire knows a message by the id it gave it: one not out yet has none to point at,
  // and is not the send tool's at all — withdrawing it is `cancel`'s
  if (!target.envelope.external_id) {
    const state = target.envelope.status;
    throw new Error(
      state === "withdrawn"
        ? `message "${re}" was taken back — it never went out`
        : state === "queued" || state === "failed"
        ? `message "${re}" has not gone out yet — nothing to point at; to take it back: cancel ${re}`
        : `message "${re}" has not reached the wire yet — nothing to point at`,
    );
  }
  return target;
}

/** `send(forward:)` → the messages it names, each one the agent can read and the wire still
 *  holds, carrying something a message carries again. A miss throws, and the tool_result
 *  sends the model back to its window rather than forwarding the wrong message. */
async function originalsOf(ids: string[], ports: XiPorts): Promise<MessageEvent[]> {
  const out: MessageEvent[] = [];
  for (const id of ids) {
    const matches = (await ports.log.read({ handle: id, types: ["message"] }))
      .filter((e) => shortId(e.id) === id) as MessageEvent[];
    if (matches.length === 0) {
      throw new Error(`no message "${id}" — forward takes the ids your window shows`);
    }
    if (matches.length > 1) throw new Error(`"${id}" names ${matches.length} messages — ambiguous`);
    const [o] = matches;
    if (o.envelope.status === "deleted") {
      throw new Error(`message "${id}" was deleted — nothing to forward`);
    }
    // an edit, a delete, a reaction or a transcript acts on a message, and is none itself
    const action = o.payload?.action;
    if (action !== undefined && action !== "reply" && action !== "forward") {
      throw new Error(`"${id}" acts on another message — forward the message itself`);
    }
    if (forwardable(o).length === 0) {
      throw new Error(`message "${id}" carries nothing a message can carry again`);
    }
    out.push(o);
  }
  return out;
}

/** What of a message a forward carries again: its words, its files with their captions, a
 *  pin, contact cards. A voice note's transcript rides an event of its own and stays here. */
function forwardable(e: MessageEvent): Part[] {
  return (e.parts ?? []).filter((p) =>
    (p.type === "text" && p.kind === "text") || p.type === "file" ||
    (p.type === "data" && (p.kind === "location" || p.kind === "contacts"))
  );
}

/** How many matches a search page holds when the model names no `limit`, and the most it
 *  may name: a few to find where something was said, and a page to read past that. */
const SEARCH_LIMIT = 5;
const SEARCH_MOST = 20;

/** The most of a page's lines, in bytes: past it the oldest matches wait for the next page,
 *  as they do past `limit`, since a match is its whole line and one line can be a long
 *  mail. Some 4k tokens. */
const SEARCH_PAGE_BYTES = 16 * 1024;

/** The most phrases one search names: words guessed at go in one call, a list of topics in
 *  several. */
const SEARCH_PHRASES = 10;

/** The most files one send attaches, messages it forwards, cards it carries, and numbers
 *  one card holds. */
const SEND_FILES = 10;
const SEND_FORWARDS = 10;
const SEND_CARDS = 10;
const CARD_PHONES = 5;

/** What a search page is rendered with: whose eyes (`session`), the roster's names, the
 *  accounts' names (`<conn name>`), the org's clock — the window's own inputs — and where
 *  the asking session holds each row (`seenBy`). */
interface SearchView {
  session: SessionRef;
  roster: Roster;
  connections: Record<string, string>;
  zone?: string;
  seen?: (rows: Event[]) => Promise<Map<EventId, Seen>>;
}

/** A page's view as the asking session's window has it: the window's own roster and
 *  account names (`think`), so a hit is authored and its `<conn>` named exactly as the
 *  window would — one vocabulary, both surfaces. */
async function searchView(config: AgentConfig, ports: XiPorts): Promise<SearchView> {
  return {
    session: { id: config.sessionId, agentId: config.agentId },
    roster: {
      names: Object.fromEntries(
        (await ports.log.agents()).map((a) => [a.agentId, a.name ?? a.agentId]),
      ),
      principals: await ports.log.principalsOf(config.agentId),
    },
    connections: Object.fromEntries(
      surfacesIn(await heldOf(config, ports)).flatMap((c) =>
        typeof c.extra?.name === "string" && c.extra.name ? [[c.address, c.extra.name]] : []
      ),
    ),
    zone: config.timezone ?? DEFAULT_TIMEZONE,
    seen: (rows) => seenBy(rows, config, ports),
  };
}

/**
 * Where the asking session holds each row of a page (§5, `Seen`): its window draws it
 * now, or its checkpoint stands for it, or neither. A checkpoint stands for the rows of
 * its span the session's own view holds — its window was made of nothing else — so a row
 * in the span counts only once the session's port reads it back; what a sibling session's
 * room said is in the agent's history, and in no record of this session.
 */
async function seenBy(
  rows: Event[],
  config: AgentConfig,
  ports: XiPorts,
): Promise<Map<EventId, Seen>> {
  const out = new Map<EventId, Seen>();
  if (rows.length === 0) return out;
  const session: Session = {
    id: config.sessionId,
    agentId: config.agentId,
    conversation: sessionAddress(config.agentId, config.sessionId),
  };
  const window = await windowOf(ports.log, config.since);
  const drawn = drawnIn(window, session, config.compactAt);
  const floor = window.find((e): e is SummaryEvent => e.type === "summary");
  for (const e of rows) {
    if (drawn.has(e.id)) {
      out.set(e.id, "window");
      continue;
    }
    const [from, to] = floor?.payload.covers ?? [];
    const spanned = from !== undefined && e.id >= from && e.id <= to! && !silenced(e);
    // the newest row the session reads at or below this one IS this one: it is the
    // session's (ids are fixed-width, so nothing sorts between an id and the id + "0")
    const held = spanned && (await ports.log.read({ beforeId: `${e.id}0`, limit: 1 }))[0]?.id ===
        e.id;
    out.set(e.id, held ? "checkpoint" : "never");
  }
  return out;
}

/** `text` as the model sent it, one phrase or a list of them: always a list, of strings. */
const encoder = new TextEncoder();
const bytesOf = (s: string) => encoder.encode(s).length;

/** A page's rows from `from` on. `before` is strict, so the next page opens below the oldest
 *  row's moment, which would lose a cut row on that same instant: the whole instant then
 *  moves to the next page, unless the page is nothing but that instant. */
function cutBelow<T extends { ts: string }>(rows: T[], from: number): T[] {
  const page = rows.slice(from);
  if (from === 0 || page.length === 0 || rows[from - 1].ts !== page[0].ts) return page;
  const rest = page.filter((e) => e.ts !== page[0].ts);
  return rest.length > 0 ? rest : page;
}

function phrasesOf(text: unknown): string[] | undefined {
  if (text === undefined) return undefined;
  const list = Array.isArray(text) ? text : [text];
  if (list.length === 0 || list.some((t) => typeof t !== "string")) {
    throw new Error(`text must be a phrase or a list of phrases, got ${JSON.stringify(text)}`);
  }
  return list;
}

/**
 * `search` (§6) — the tool's implementation, reached only through act: a script's door
 * search is a tool_use like any other (§9), so this runs for both under the same gate.
 * Visibility is the log handle's — the caller's scoped port answers, RLS-style. The page
 * is a STRING in the window's grammar (`renderHits`): `<conn>`/`<conv>`-grouped `<msg>`
 * lines with the same ids, author marks, markers and clock the window prints, so what is
 * found reads the same as what is seen and a path read in a hit works in bash. Mirror
 * copies (`extra.via`) are not hits — a copy's original is a row of its own and matches on
 * its own; the model never sees the same sentence twice. When older matches were cut, a
 * trailing harness line says so and names the bound the next page passes as `before`.
 *
 * A `from` names a PERSON, and a person is in two places: the rows they wrote, and the
 * address books of the accounts that have them saved. Both are asked, and the books are
 * asked through the port the `contact` tool writes through — the read rides the same gate
 * as the rest of the search, so a script's door reaches a book exactly the way the model
 * does. The other filters describe a message (a conversation, a stretch of time, a phrase
 * in the body), which an entry in a book has none of, so `from` is what consults one. On
 * the page a book's entries stand first — who they are, before what was said — under the
 * account's `<conn>` as `<contact>` lines, and a book that could not be asked is said.
 */
async function search(
  ports: XiPorts,
  self: { id: string },
  args: SearchArgs,
  view: SearchView,
): Promise<string> {
  // the agent's whole past, not the session's window (§6): a sibling session searches the
  // same log the mind does
  const log = ports.history ?? ports.log;
  // held to the schema before the call was gated (bounds.ts): both are there, in range
  const { limit, around } = args as Required<Pick<SearchArgs, "limit" | "around">>;
  if (args.id !== undefined) return await searchId(log, String(args.id), around, view);
  args = { ...args, text: phrasesOf(args.text) };
  if (args.calls) return await searchCalls(log, self, args, limit, view);
  // the filters narrow by ADDRESS; a name is only ever a way to find one (§6). The account
  // is the agent's own, named as `send` names it, and an ambiguous name is refused there
  // an author key the window prints (`self`, `principal`, …) names who among us wrote a
  // line, not a person, so it asks no book and narrows by the line's author instead
  const from = args.from === undefined ? undefined : String(args.from);
  const role = AUTHOR_KEYS.find((k) => k === from?.trim().toLowerCase());
  const asked = role ? undefined : from;
  const inName = args.in === undefined ? undefined : String(args.in);
  // a doc's keywords name its people and places the way the principal does (§8): "el
  // Gonza" is a keyword of a profile long before it is anyone's saved name, and the
  // conversations the doc names are where that name points
  const headers = (await ports.docs.list({ agent: self.id })).map((d) => d.header)
    .filter((h) => h.kind !== "tool");
  const inDocs = keyworded(headers, inName);
  const fromDocs = keyworded(headers, asked);
  const [conversations, spoke, contacts, account] = await Promise.all([
    rooms(log, inName, addressesOf(inDocs)),
    people(log, asked),
    asked === undefined ? undefined : booked(self, ports, asked),
    args.connection === undefined ? undefined : accountNamed(String(args.connection), self, ports),
  ]);
  // the places a person can be (§6): the rows they wrote, the book they are saved in, and
  // the docs that name them. All narrow the same filter — so a contact the account saved
  // before they ever wrote finds the lines they sent as a bare number, under a name nobody
  // had typed yet.
  const senders = asked === undefined ? undefined : [
    ...new Set([
      ...(spoke ?? []),
      ...(contacts?.hits ?? []).map((c) => c.address),
      ...addressesOf(fromDocs),
    ]),
  ];
  // the addresses a name reached are who it named, and the docs that name those addresses
  // say who they are (§8): a person found by a name their profile never wrote down still
  // brings their profile. A name that reached a crowd brings none: its line asks for more
  const reached = [
    ...new Set([...(inName === undefined ? [] : conversations ?? []), ...(senders ?? [])]),
  ];
  const naming = reached.length > NAMED_SHOWN
    ? []
    : headers.filter((h) => (h.conversations ?? []).some((w) => reached.includes(w.address)));
  const docs = [
    ...new Map([...inDocs, ...fromDocs, ...naming].map((d) => [d.handle, d])).values(),
  ];
  // a name that reached several people or rooms says whose the lines are, before them
  const whose = [
    ...(inName !== undefined && conversations
      ? [await reachedLine(log, inName, "in", conversations, headers)]
      : []),
    ...(asked !== undefined && senders
      ? [await reachedLine(log, asked, "from", senders, headers, contacts?.hits)]
      : []),
  ].filter((l): l is string => l !== undefined);
  const profiles = await profiled(log, [args.in, asked], contacts, account, self, ports);
  // a number in neither place is still somebody's to the wire: who it reaches is the page
  if (senders !== undefined && senders.length === 0 && profiles.length === 0 && docs.length === 0) {
    throw new Error(unfound(asked!, contacts));
  }
  const [before, after] = await Promise.all([
    edgeOf(log, args.before, conversations),
    edgeOf(log, args.after, conversations),
  ]);
  // one row past the page: whether older matches exist is read off the rows, never
  // inferred from a page that happens to be full. No sender at all is no line at all —
  // an empty `senders` would be no filter
  const rows = senders?.length === 0 ? [] : await log.read({
    ...(conversations ? { conversations } : {}),
    ...(senders ? { senders } : {}),
    ...(account ? { service: account.service, connection: account.address } : {}),
    before: before.at,
    beforeId: before.id,
    after: after.at,
    afterId: after.id,
    text: args.text,
    types: ["message"],
    limit: limit + 1,
    copies: false, // a mirror copy is not a hit — its original is
    ...(role
      ? { filter: (e: Event) => authorKeyOf(e as MessageEvent, view.session, view.roster) === role }
      : {}),
  }) as MessageEvent[];
  const render = async (hits: MessageEvent[]) => {
    const { lines, opts } = around > 0
      ? await surround(log, hits, around)
      : { lines: hits, opts: {} };
    const seen = await view.seen?.(lines);
    return renderHits(lines, view.session, view.roster, view.zone, view.connections, {
      ...opts,
      ...(seen ? { seen } : {}),
    });
  };
  // the newest `limit` matches, then as many of those as the page's bytes hold, the oldest
  // going first: whatever is cut waits for `before`
  let page = cutBelow(rows, rows.length > limit ? 1 : 0);
  let hits = page.length === 0 ? "" : await render(page);
  while (page.length > 1 && bytesOf(hits) > SEARCH_PAGE_BYTES) {
    // in proportion, then a look again: a page of long lines fits in two or three
    const keep = Math.floor(page.length * SEARCH_PAGE_BYTES / bytesOf(hits));
    page = cutBelow(page, page.length - Math.max(1, Math.min(page.length - 1, keep)));
    hits = await render(page);
  }
  const more = page.length < rows.length;
  // a page that reaches one room's newest line is a reading of that room, the one a send
  // asks for (`unreadOf`): it carries the docs that name the room, whole
  const [newest] = conversations?.length === 1 && page.length > 0
    ? await log.read({
      conversation: conversations[0],
      ...(account ? { service: account.service, connection: account.address } : {}),
      types: ["message"],
      copies: false,
      limit: 1,
    }) as MessageEvent[]
    : [];
  const kept = newest && page.some((e) => e.id === newest.id)
    ? await roomDocs(ports, self.id, newest.envelope.service, conversations![0])
    : [];
  const mine = contacts === undefined && profiles.length === 0 ? [] : await accounts(self, ports);
  const books = contacts === undefined ? [] : bookLines(mine, contacts);
  const lines_ = page.length === 0 ? [] : [hits];
  const older = more
    ? [`— older matches not shown — search again with before="${page[0].ts}" to read on —`]
    : [];
  const out = [
    ...whose,
    ...kept.map((d) => d.text),
    ...docs.filter((d) => !kept.some((k) => k.handle === d.handle)).map(docEl),
    ...books,
    ...profileLines(mine, profiles),
    ...lines_,
    ...older,
  ];
  return out.length === 0 ? "nothing matched" : out.join("\n");
}

/** The docs a name is a keyword of (§8): of the docs the agent reads, those with a keyword
 *  that holds the name, case and accents set aside. */
function keyworded(headers: DocHeader[], name: string | undefined): DocHeader[] {
  const want = name === undefined ? "" : foldName(name);
  if (want === "") return [];
  return headers.filter((h) => (h.keywords ?? []).some((k) => foldName(k).includes(want)));
}

/** How many people or rooms a name's line lists before it counts the rest, and how many a
 *  name may reach and still bring the docs that name them. */
const NAMED_SHOWN = 12;

/** The line that opens a search whose name reached more than one person (`from`) or room
 *  (`in`), §6: each with the name it goes by now, its address and its profile, or that it
 *  has none, the latest heard first. A person with several addresses is one, through the
 *  profile that holds them all. The lines below stay everyone's, since an ambiguity is
 *  search's answer; this says whose they are. */
async function reachedLine(
  log: Pick<Reader, "names">,
  name: string,
  as: "in" | "from",
  addresses: string[],
  headers: DocHeader[],
  booked: { address: string; name?: string }[] = [],
): Promise<string | undefined> {
  if (addresses.length < 2) return undefined;
  const rows = log.names
    ? await log.names(as === "in" ? { conversations: addresses } : { senders: addresses })
    : [];
  const heard = new Map<string, { name?: string; last: string }>(
    addresses.map((a) => [a, { last: "" }]),
  );
  for (const r of rows) {
    const address = as === "in" ? r.conversation : r.sender;
    const worn = as === "in" ? r.conversationName : r.senderName;
    const had = address === undefined ? undefined : heard.get(address);
    if (!had || r.last < had.last || !worn) continue;
    heard.set(address!, { name: worn, last: r.last });
  }
  // the line is about the lines: an address with none here stands as its book's `<contact>`
  for (const [address, { last }] of heard) if (last === "") heard.delete(address);
  for (const c of booked) {
    const had = heard.get(c.address);
    if (had && had.name === undefined && c.name) heard.set(c.address, { ...had, name: c.name });
  }
  // the profiles: docs about one party, which is who an address is
  const parties = new Map<
    string,
    { addresses: string[]; name?: string; last: string; of: string[] }
  >();
  for (const [address, { name: worn, last }] of heard) {
    const of = headers.filter((h) =>
      oneParty(h.conversations) && h.conversations!.some((w) => w.address === address)
    ).map((h) => h.handle);
    const key = of.length === 1 ? of[0] : address;
    const had = parties.get(key);
    if (!had) parties.set(key, { addresses: [address], ...(worn ? { name: worn } : {}), last, of });
    else {
      had.addresses.push(address);
      if (last > had.last) Object.assign(had, { last, ...(worn ? { name: worn } : {}) });
    }
  }
  if (parties.size < 2) return undefined;
  const sorted = [...parties.values()].sort((
    a,
    b,
  ) => (a.last < b.last ? 1 : a.last > b.last ? -1 : 0));
  const each = sorted.slice(0, NAMED_SHOWN).map((p) =>
    `${p.name ?? p.addresses[0]} (${p.addresses.join(", ")}, ` +
    `${p.of.length > 0 ? `profile ${p.of.join(", ")}` : "no profile"})`
  );
  const more = sorted.length > NAMED_SHOWN ? ` · and ${sorted.length - NAMED_SHOWN} more` : "";
  const who = as === "in" ? "conversations" : "people";
  return `"${name}" names ${sorted.length} ${who} here, and the lines below are all of theirs: ` +
    `${each.join(" · ")}${more}. To read one alone, search again with its address as \`${as}\`.`;
}

/** The conversation addresses a set of docs names. */
function addressesOf(docs: DocHeader[]): string[] {
  return docs.flatMap((d) => (d.conversations ?? []).map((w) => w.address));
}

/** The answer a call got in its own step (§9): the first result naming it that is not a
 *  late word. Results land right after their use, so the walk from the use is short. */
async function answerOf(
  log: Pick<Reader, "read">,
  use: ToolUseEvent,
): Promise<ToolResultEvent | undefined> {
  const [r] = await log.read({
    types: ["tool_result"],
    afterId: use.id,
    first: 1,
    filter: (e) => e.type === "tool_result" && e.payload.ref_id === use.id && !isLate(e),
  });
  return r as ToolResultEvent | undefined;
}

/** The row a handle names (a line's `id`, a call's `id`), or the row a whole id is. */
async function rowNamed(log: Pick<Reader, "read">, id: string): Promise<Event> {
  const rows = HANDLE.test(id)
    ? await log.read({ handle: id, limit: 2 })
    : (await log.read({ beforeId: `${id}0`, limit: 1 })).filter((e) => e.id === id);
  if (rows.length === 0) throw new Error(`no line or call "${id}" in your log`);
  if (rows.length > 1) throw new Error(`"${id}" names more than one row — pass the whole id`);
  return rows[0];
}

/**
 * `search({id})` (§6): one row whole, where the asking session holds it marked. A line is
 * drawn as a page draws it, with `around` lines of its conversation either side; a call
 * (named by its own handle or by its answer's) with its answer unclipped.
 */
async function searchId(
  log: Pick<Reader, "read">,
  id: string,
  around: number,
  view: SearchView,
): Promise<string> {
  let row = await rowNamed(log, id);
  if (row.type === "tool_result") row = await rowNamed(log, row.payload.ref_id);
  if (row.type === "tool_use") {
    const seen = await view.seen?.([row]);
    const held = seen?.get(row.id);
    return callLine(row, await answerOf(log, row), view.zone, {
      ...(held ? { mark: `seen="${held}"` } : {}),
      ...(row.agent?.session_id !== view.session.id ? { session: row.agent?.session_id } : {}),
    });
  }
  if (row.type !== "message") throw new Error(`"${id}" names a ${row.type}, not a line or a call`);
  const { lines, opts } = around > 0
    ? await surround(log, [row], around)
    : { lines: [row], opts: {} };
  const seen = await view.seen?.(lines);
  return renderHits(lines, view.session, view.roster, view.zone, view.connections, {
    ...opts,
    ...(seen ? { seen } : {}),
  });
}

/**
 * `search({calls: true})` (§6): the agent's own calls, from any of its sessions, each with
 * its answer clipped to `CALL_CLIP`. `text` matches the call as a card names it or its
 * answer; `before`/`after` bound it like a line. A script's calls are here too: the window
 * folds them, and this is where each one is read.
 */
async function searchCalls(
  log: Pick<Reader, "read">,
  self: { id: string },
  args: SearchArgs,
  limit: number,
  view: SearchView,
): Promise<string> {
  if (args.in !== undefined || args.from !== undefined || args.connection !== undefined) {
    throw new Error("`in`, `from` and `connection` narrow messages; a call is yours alone");
  }
  const [before, after] = await Promise.all([
    edgeOf(log, args.before, undefined),
    edgeOf(log, args.after, undefined),
  ]);
  const bounds = {
    before: before.at,
    beforeId: before.id,
    after: after.at,
    afterId: after.id,
    limit: limit + 1,
  };
  // the store's text rule, in JS: these rows are matched on what render makes of them
  const needles = args.text === undefined
    ? undefined
    : [args.text].flat().map(foldName).filter((n) => n.length > 0);
  const has = (s: string) => {
    if (needles === undefined || needles.length === 0) return true;
    const folded = foldName(s);
    return needles.some((n) => folded.includes(n));
  };
  const text = (output: Json) => typeof output === "string" ? output : JSON.stringify(output);
  // a search is what the agent read, not what it did: its page quotes other rows, and the
  // search asking would match its own words
  const done = (e: ToolUseEvent) => e.agent?.id === self.id && e.parts[0].data.name !== "search";
  const [uses, answers] = await Promise.all([
    log.read({
      ...bounds,
      types: ["tool_use"],
      filter: (e) =>
        e.type === "tool_use" && done(e) && has(describeCall(e.parts[0].data, { full: true })),
    }) as Promise<ToolUseEvent[]>,
    needles === undefined ? Promise.resolve([] as ToolResultEvent[]) : log.read({
      ...bounds,
      types: ["tool_result"],
      filter: (e) =>
        e.type === "tool_result" && e.agent?.id === self.id && !isLate(e) &&
        has(text(e.parts[0].data.output)),
    }) as Promise<ToolResultEvent[]>,
  ]);
  // a call matches by its line or by its answer; the page is the newest calls either way
  const found = new Map(uses.map((u) => [u.id, u]));
  const pairs: { use: ToolUseEvent; answer?: ToolResultEvent }[] = [];
  for (const id of new Set([...found.keys(), ...answers.map((a) => a.payload.ref_id)])) {
    const use = found.get(id) ?? (await rowNamed(log, id)) as ToolUseEvent;
    if (use.type === "tool_use" && done(use)) pairs.push({ use });
  }
  const ids = pairs.map((p) => p.use.id).sort().slice(-(limit + 1));
  const listed = ids.length > limit ? ids.slice(1) : ids;
  if (listed.length === 0) return "nothing matched";
  const byId = new Map(pairs.map((p) => [p.use.id, p.use]));
  const shown = await Promise.all(listed.map(async (id) => {
    const use = byId.get(id)!;
    return { use, answer: await answerOf(log, use) };
  }));
  const seen = await view.seen?.(shown.map((p) => p.use));
  const lines = shown.map(({ use, answer }) => {
    const held = seen?.get(use.id);
    return callLine(use, answer, view.zone, {
      clip: CALL_CLIP,
      ...(held ? { mark: `seen="${held}"` } : {}),
      ...(use.agent?.session_id !== view.session.id ? { session: use.agent?.session_id } : {}),
    });
  });
  // as many of the newest as the page's bytes hold, as a page of lines does; an id bound
  // is the log's own order, so no instant straddles the cut
  let from = 0;
  let size = bytesOf(lines.join("\n"));
  while (from < lines.length - 1 && size > SEARCH_PAGE_BYTES) size -= bytesOf(lines[from++]) + 1;
  const page = listed.slice(from);
  const older = page.length < ids.length
    ? [`— older calls not shown — search again with before="${shortId(page[0])}" to read on —`]
    : [];
  return [...lines.slice(from), ...older].join("\n");
}

/** A search bound (§6): a moment, or a line's id, which bounds by the log's own order and
 *  is strict like a moment, so `before` at the line a checkpoint names reads back exactly
 *  what it summarizes. The id is found anywhere in the log — a checkpoint's line may be
 *  in another room than the search's — and only a handle two rows share is narrowed to
 *  the search's own rooms. */
async function edgeOf(
  log: Pick<Reader, "read">,
  v: string | undefined,
  conversations: string[] | undefined,
): Promise<{ at?: string; id?: EventId }> {
  if (v === undefined) return {};
  if (!HANDLE.test(v)) return { at: v };
  let rows = await log.read({ handle: v, limit: 2 });
  if (rows.length > 1 && conversations) {
    rows = await log.read({ handle: v, conversations, limit: 2 });
  }
  if (rows.length === 0) throw new Error(`no line "${v}" in your log`);
  if (rows.length > 1) throw new Error(`"${v}" names more than one line — narrow it with \`in\``);
  return { id: rows[0].id };
}

/** The address books' answer as page lines: one `<conn>` per account that holds an entry,
 *  in the accounts' own order (the one `booked` assembled), its `<contact>` lines inside;
 *  then one harness line per book that could not be asked, the account named as the
 *  window names it. */
function bookLines(mine: ConnectionRow[], contacts: Contacts): string[] {
  const row = (address: string) => mine.find((c) => c.address === address);
  const byAccount = new Map<string, ContactHit[]>();
  for (const h of contacts.hits) {
    let list = byAccount.get(h.connection);
    if (!list) byAccount.set(h.connection, list = []);
    list.push(h);
  }
  const out: string[] = [];
  for (const [address, entries] of byAccount) {
    const c = row(address);
    out.push(bookEl({ service: c?.service ?? "?", address, name: nameOf(c) }, entries));
  }
  for (const address of contacts.unreached ?? []) {
    const c = row(address);
    out.push(unreachedLine({ service: c?.service ?? "?", address, name: nameOf(c) }));
  }
  return out;
}

/**
 * Who the addresses a search names reach, when nothing here knows them (§6): an `in` or a
 * `from` shaped like an address, spelled as `send` spells it, with no line in it or from it
 * and no book entry at it. The log and the books have nothing to say about such an address,
 * but its wire may: every account whose wire takes an address of that shape (`reachersOf`)
 * and whose port answers `profile` is asked, the `connection` filter narrowing them as it
 * narrows the hits. Best effort, as a book is: an account that could not be asked comes
 * back with no `exists`, and is named on the page rather than dropped.
 */
async function profiled(
  log: Pick<Reader, "read">,
  handles: (string | undefined)[],
  contacts: Contacts | undefined,
  account: ConnectionRow | undefined,
  self: { id: string },
  ports: XiPorts,
): Promise<Profiled[]> {
  const addresses = [
    ...new Set(handles.filter((h) => h !== undefined && shapeOf(h)).map((h) => spelled(h!))),
  ];
  const answers = await Promise.all(addresses.map(async (address) => {
    if (contacts?.hits.some((c) => c.address === address)) return [];
    const [inside, by] = await Promise.all([
      log.read({ conversation: address, types: ["message"], limit: 1 }),
      log.read({ from: address, types: ["message"], limit: 1 }),
    ]);
    if (inside.length > 0 || by.length > 0) return [];
    const asked = (await reachersOf(address, self, ports)).filter((c) =>
      ports.contact?.[c.service]?.profile && (!account || c.address === account.address)
    );
    return await Promise.all(asked.map(async (c): Promise<Profiled> => {
      try {
        const found = await ports.contact![c.service]!.profile!({ connection: c.address, address });
        return { connection: c.address, address, ...found };
      } catch {
        return { connection: c.address, address };
      }
    }));
  }));
  return answers.flat();
}

/** The wires' answers as page lines, in the accounts' own order as the books' are: one
 *  `<conn>` of `<profile>` lines per account that answered, then one harness line per
 *  address an account could not be asked about. */
function profileLines(mine: ConnectionRow[], profiles: Profiled[]): string[] {
  const label = (c: ConnectionRow) => ({ service: c.service, address: c.address, name: nameOf(c) });
  const out: string[] = [];
  for (const c of mine) {
    const known = profiles.filter((p) => p.connection === c.address && p.exists !== undefined);
    if (known.length > 0) {
      out.push(profileEl(label(c), known.map((p) => ({ ...p, exists: p.exists! }))));
    }
  }
  for (const c of mine) {
    for (const p of profiles.filter((p) => p.connection === c.address && p.exists === undefined)) {
      out.push(unreachedLine(label(c), `profile of ${p.address}`));
    }
  }
  return out;
}

function nameOf(c?: ConnectionRow): string | undefined {
  return typeof c?.extra?.name === "string" && c.extra.name ? c.extra.name : undefined;
}

/** The most context a match may carry either side — enough to read an exchange, not a
 *  way to page a conversation (that is `in` with a time bound). */
const AROUND_MAX = 10;

/**
 * The lines around each hit (`search around`, §6): `n` before and `n` after, in the hit's
 * own room, under no filter but the port's law and the mirror rule — context is what was
 * said there, whoever said it and whatever the search was for. Each hit and its
 * neighbours form a STRETCH, a contiguous slice of the room; stretches that share a row
 * are one, and where two do not, lines lie between them that the page does not show —
 * which is what `adjacent` reports to the renderer, so it can say so. The bounds are the
 * hit's ID, the log's own order: a clock bound would lose a burst stamped on the hit's
 * very second, on either side of it, with nothing on the page to say so.
 */
async function surround(
  log: Pick<Reader, "read">,
  hits: MessageEvent[],
  n: number,
): Promise<{ lines: MessageEvent[]; opts: HitsOpts }> {
  const rows = new Map<string, MessageEvent>();
  const next = new Set<string>(); // "a|b": b follows a directly in the log
  for (const hit of hits) {
    const room = {
      conversation: hit.envelope.conversation.address,
      types: ["message" as const],
      copies: false,
    };
    const [before, after] = await Promise.all([
      log.read({ ...room, beforeId: hit.id, limit: n }) as Promise<MessageEvent[]>,
      log.read({ ...room, afterId: hit.id, first: n }) as Promise<MessageEvent[]>,
    ]);
    const stretch = [...before, hit, ...after];
    for (const e of stretch) rows.set(e.id, e);
    for (let i = 1; i < stretch.length; i++) next.add(`${stretch[i - 1].id}|${stretch[i].id}`);
  }
  return {
    lines: [...rows.values()],
    opts: {
      match: new Set(hits.map((h) => h.id)),
      adjacent: (a, b) => next.has(`${a.id}|${b.id}`),
    },
  };
}

/** How deep a name lookup reads before giving up — the most recent rows that carry it. */
const NAME_REACH = 200;

/**
 * `in` / `from` → the addresses they mean (§6). The model points with the handle it was
 * SHOWN, and what it is shown is a name; the log keys on addresses. So a filter takes
 * either: an address matches itself, and anything else is looked up against the names
 * rows carry — case-insensitively, on a substring, because "Renata" should find
 * "Renata Costa".
 *
 * Where `send` REFUSES an ambiguous handle, a search WIDENS on one: two people named Ana
 * cost a reader nothing but a longer result, and picking one for them would silently hide
 * the other. A name nobody wears is still an error — an empty result would read as "they
 * never said that" instead of "I don't know who that is". An ADDRESS — a phone, a mailbox
 * — is a conversation whether or not anything was said there yet, spelled as `send`
 * spells it (`spelled`), so one with no rows matches nothing. A name a doc holds as a
 * keyword points at the conversations the doc names (`keyworded`), beside the rooms the
 * log knows by it.
 */
async function rooms(
  log: Pick<Reader, "read">,
  handle?: string,
  keyworded: string[] = [],
): Promise<string[] | undefined> {
  if (handle === undefined) return undefined;
  if ((await log.read({ conversation: handle, limit: 1 })).length > 0) return [handle];
  if (shapeOf(handle)) return [spelled(handle)];
  const named = await log.read({ conversationName: handle, limit: NAME_REACH });
  // a DM has no subject of its own: it is named by the person on the other end (§3), so a
  // sender's name names their direct chat — never a group's, which wears its own
  const direct = await log.read({
    senderName: handle,
    limit: NAME_REACH,
    filter: (e) => e.envelope.conversation.kind === "direct",
  });
  const found = [
    ...new Set([
      ...[...named, ...direct].map((e) => e.envelope.conversation.address),
      ...keyworded,
    ]),
  ];
  if (found.length === 0) throw new Error(`no conversation named "${handle}"`);
  return found;
}

/** `from` → the addresses the LOG knows by that name (above). A person is also findable
 *  in an account's book, which `search` asks in the same breath, so the two answers are
 *  settled together there: whether a name reaches nobody at all is a question neither
 *  source can answer alone. */
async function people(log: Pick<Reader, "read">, handle?: string): Promise<string[] | undefined> {
  if (handle === undefined) return undefined;
  if ((await log.read({ from: handle, limit: 1 })).length > 0) return [handle];
  if (spelled(handle) !== handle && (await log.read({ from: spelled(handle), limit: 1 })).length) {
    return [spelled(handle)];
  }
  const named = await log.read({ senderName: handle, limit: NAME_REACH });
  return [...new Set(named.map((e) => e.envelope.sender?.address).filter((a) => !!a))] as string[];
}

/** The harness's own tools, as schemas: what the model reads about each is its
 *  `system/tools/` doc (tooldoc.ts). */
export const OWN_TOOLS: ToolShape[] = [
  {
    spec: {
      name: "send",
      input_schema: {
        type: "object",
        properties: {
          to: { type: "string" },
          connection: { type: "string" },
          text: { type: "string" },
          re: { type: "string" },
          subject: { type: "string" },
          react: { type: "string" },
          action: { type: "string", enum: ACTIONS },
          files: { type: "array", items: { type: "string" }, maxItems: SEND_FILES },
          forward: { type: "array", items: { type: "string" }, maxItems: SEND_FORWARDS },
          location: {
            type: "object",
            properties: {
              latitude: { type: "number" },
              longitude: { type: "number" },
              name: { type: "string" },
              address: { type: "string" },
            },
            required: ["latitude", "longitude"],
          },
          contacts: {
            type: "array",
            maxItems: SEND_CARDS,
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                phones: { type: "array", items: { type: "string" }, maxItems: CARD_PHONES },
              },
              required: ["name", "phones"],
            },
          },
        },
        required: ["to"],
      },
    },
  },
  {
    spec: {
      name: "search",
      input_schema: {
        type: "object",
        properties: {
          in: { type: "string" },
          from: { type: "string" },
          connection: { type: "string" },
          before: { type: "string" },
          after: { type: "string" },
          text: { type: "array", items: { type: "string" }, maxItems: SEARCH_PHRASES },
          limit: { type: "integer", default: SEARCH_LIMIT, minimum: 1, maximum: SEARCH_MOST },
          around: { type: "integer", default: 0, minimum: 0, maximum: AROUND_MAX },
          calls: { type: "boolean" },
          id: { type: "string" },
        },
      },
    },
    vars: { call_clip: CALL_CLIP },
  },
  {
    spec: {
      name: "cancel",
      input_schema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    },
  },
  {
    spec: {
      name: "conversation",
      input_schema: {
        type: "object",
        properties: {
          action: { type: "string", enum: [...ROOM_ACTIONS] },
          which: { type: "string" },
          who: { type: "string" },
          name: { type: "string" },
        },
      },
    },
  },
  {
    spec: {
      name: "contact",
      input_schema: {
        type: "object",
        properties: {
          who: { type: "string" },
          name: { type: "string" },
          connection: { type: "string" },
          action: { type: "string", enum: ["save", "forget"] },
        },
        required: ["who"],
      },
    },
  },
];

/** The tools this turn offers, before their words. `held` is the agent's accounts: a tool
 *  that acts through an account's service (`contact`) is offered only to an agent holding
 *  one there. */
export function specsOf(
  ports: XiPorts,
  config: AgentConfig,
  held: Pick<ConnectionRow, "service">[] = [],
): ToolShape[] {
  const booked = writers(ports).some((s) => held.some((c) => c.service === s));
  const all: ToolShape[] = [
    ...OWN_TOOLS.filter((t) => booked || t.spec.name !== "contact"),
    ...Object.values(ports.exec ?? {}),
  ];
  // the offer is config's to shape (§9): `agent.tools` names what the model sees. Where the
  // docs are the table's, read · write · edit are the agent's one way to them, its own
  // instructions included: offered whatever the list says, each call still the gate's
  const reach = (t: ToolShape) => t.spec.name in DOC_TOOLS && ports.docs.on === "database";
  return config.tools ? all.filter((t) => config.tools!.includes(t.spec.name) || reach(t)) : all;
}
