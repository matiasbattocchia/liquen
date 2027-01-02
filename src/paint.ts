/**
 * paint.ts — the attach transcript: how a principal surface renders what the tail pushes.
 * One painter for every attach client (the REPL, the CLI), so the agent reads the same
 * everywhere; what differs per surface — where a line ends, where failures go, whether
 * thinking streams — arrives as the surface's hooks, never as a second renderer.
 *
 * `<|SILENCE|>` has to LOOK like silence on every surface — but text arrives as deltas,
 * before anyone knows which word it is. So the painter holds back whatever could still
 * turn out to be the sentinel and releases it the moment it can't: an ordinary answer
 * pays one delta of latency, and a turn that says nothing prints nothing.
 *
 * Who is speaking is a mark, never a name: `❯` opens the principal's lines (the screen's
 * own head, and the recap's), `•` opens the agent's — each block of its text, so a reply
 * that pauses for a tool starts again with its mark. A blank line stands between blocks.
 *
 * A call says itself as it is made (`⚙`), in full: the arguments are what tell a reader
 * WHICH call this was, and a clipped one leaves them running it by hand to find out. That
 * row is the whole of the call — an outcome the row above already describes would be a
 * second row saying nothing — so only a failure speaks again: `✗` and the reason the tool
 * gave, whole, because that is the row a principal acts on.
 *
 * The transcript is append-only: a row, once written, is a fact about what happened, and
 * only the row being written may still change. So an approval is two rows, each written
 * when its event arrives — the ask (`?`, named by the handle the agent and `cancel(id)`
 * use) and, later, the answer (`—`), under the principal's line that gave it (`❯ /y`,
 * `❯ [via whatsapp] 👍`) when a principal gave it — and a recap of a window prints exactly the rows the
 * live screen printed for it. Whatever is true only for now — which cards are open, what
 * can be typed to answer them — is the surface's to show on its own line, never a row.
 *
 * Every message line says when, dim, in the org's clock: a recalled row by the clock that
 * wrote it, a live block by the surface's clock as it opens — the deltas inside it need no
 * time of their own. The agent's text is markdown, and it is shown as styles as it streams
 * (`md.ts`). A turn that says nothing paints nothing — not even a line's end.
 */

import {
  errorTextOf,
  failedCallOf,
  failureOf,
  hhmm,
  isLate,
  outcomeLine,
  ownVoice,
  shortId,
  signedOutOf,
  SILENCE,
  silent,
  textOf,
  unloadOf,
} from "./render.ts";
import { describeCall, lineOf } from "./describe.ts";
import { answerLine } from "./verdict.ts";
import { markdown, renderMarkdown } from "./md.ts";
import type {
  AlarmEvent,
  Delta,
  ErrorEvent as HarnessErrorEvent,
  Event,
  EventId,
  PermissionRequestEvent,
  PermissionResponseEvent,
  SessionRef,
  ToolResultEvent,
} from "./types.ts";
import { tailOf } from "./line.ts";
import type { UsageRow } from "./store/log.ts";

export const DIM = "\x1b[2m";
export const RED = "\x1b[31m";
export const YELLOW = "\x1b[33m";
export const CYAN = "\x1b[36m";
export const RESET = "\x1b[0m";

/** The marks: the principal's line and the agent's. */
export const YOU = "❯";
export const AGENT = "•";

/** The surface's half: sinks and reactions. `error` is where failures land (the REPL's
 *  screen, the CLI's stderr); the gate hooks let a surface keep an approval pile — the
 *  painter only reports what the tail disclosed.
 *
 *  `prompt` and `gap` are the painter asking for a shape rather than printing one: close
 *  the row, and stand one blank row under what was said. Only the surface knows where its
 *  cursor is — a painter that wrote its own newlines would have to guess, and two parts
 *  guessing the same blank line is how a transcript grows an empty column. */
export interface Surface {
  session: SessionRef; // the ownVoice discriminator (§3) — the pair, never the bare name
  home: string; // the session conversation this surface fronts
  write(s: string): void;
  error(s: string): void;
  prompt(): void;
  gap(): void;
  thinking: boolean; // stream thinking deltas (dim) or drop them
  zone?: string; // the org's clock, the one every stamp is read in (§5)
  clock?: () => Date; // now, for the stamp a live block opens with; tests hand a fixed one
  onGate?(ref: string): void;
  onGateSettled?(ref: string): void;
  /** Whether a principal's line in the home room is one this surface typed and already
   *  shows, taking it off the surface's list. Another attachment speaking for the same
   *  principal (a voice front, a second REPL) sends lines the screen has never shown, and
   *  those are painted. Absent: every principal line is the surface's own. */
  typed?(text: string): boolean;
  /** A surface that WATCHES rather than speaks (`liquen log tail`): every call's outcome is a
   *  row of its own — the output's head and the run's facts, not only a failure — the
   *  recap carries the thinking the live screen streams, and spend is painted. */
  watch?: boolean;
}

export interface Painter {
  delta(d: Delta): void;
  event(e: Event): void;
  /** What the room already holds, oldest first — the door's `recall` (§9). `spend` is the
   *  recalled steps' usage, each row painted under the step it paid for. */
  recap(events: Event[], spend?: UsageRow[]): void;
  /** One model call's spend, under the step it paid for. */
  usage(row: UsageRow): void;
}

/** How many lines of a call's output a watching surface shows; the export has the rest. */
export const OUTCOME_LINES = 12;

export function painter(s: Surface): Painter {
  let held = "";
  const shown = new Set<EventId>(); // the calls this surface has printed, by tool_use id
  let checkpointing = false; // a checkpoint is under way: its first delta announced it
  let md = markdown();
  let block: "none" | "text" | "thinking" = "none"; // what the transcript last streamed
  const clock = s.clock ?? (() => new Date());
  const stamp = (ts: string) => `${DIM}${hhmm(ts, s.zone)}${RESET} `;
  // a principal's line: when, their mark, and the wire it came in through, if one
  const yours = (e: Event, text: string) => {
    const via = viaOf(e)?.service;
    return `${stamp(e.ts)}${YOU} ${via ? `${CYAN}[via ${via}]${RESET} ` : ""}${text}`;
  };
  // the agent's text, released: the first of a block opens it — a blank line, the time
  // and the mark — and the rest flows through the markdown stream
  const show = (raw: string) => {
    if (block !== "text") {
      s.gap(); // a block of its own, standing clear of the last one
      s.write(`${stamp(clock().toISOString())}${AGENT} `);
      block = "text";
    }
    s.write(md.feed(raw));
  };
  const say = (text: string) => {
    held += text;
    if (SILENCE.startsWith(held.trimStart())) return;
    show(held);
    held = "";
  };
  // the block closes: what the stream still holds comes out, and the next text starts
  // a block of its own — after a tool line, after the turn
  const settle = (): void => {
    if (block === "text") s.write(md.end());
    md = markdown();
    block = "none";
  };

  const delta = (d: Delta): void => {
    if (d.kind === "text") say(d.text ?? "");
    else if (d.kind === "thinking" && s.thinking) {
      if (block === "text") settle();
      if (block === "none") s.gap(); // thinking is a block too, and opens like one
      block = "thinking";
      s.write(`${DIM}${d.text ?? ""}${RESET}`);
    } else if (d.kind === "checkpoint" && s.thinking) {
      // the record being written, behind a head that says what the dim text is — a surface
      // that keeps the machine's inner text folded still gets the closing line below
      if (!checkpointing) {
        s.gap();
        s.write(`${DIM}≡ checkpoint${RESET}\n`);
      }
      checkpointing = true;
      s.write(`${DIM}${d.text ?? ""}${RESET}`);
    } else if (d.kind === "error") s.error(d.text ?? "");
  };

  const event = (e: Event): void => {
    const self = ownVoice(e, s.session); // the model's output (§3) — the principal's own
    // stamped lines stay non-self: locally they're already on screen
    switch (e.type) {
      case "message": {
        const via = viaOf(e);
        const text = lineOf(e);
        if (!self) {
          // the principal spoke. Through a mind-alias surface (§4) the mirror's copy is the
          // only sighting, so it is painted, tagged; in the home room, a line this surface
          // typed is already on screen, and one another attachment sent is painted here
          if (e.envelope.conversation.address !== s.home || text === "") return;
          if (!via && (!s.typed || s.typed(text))) return;
          settle();
          s.gap();
          s.write(yours(e, text));
          s.prompt();
          return;
        }
        if (via) return; // an alias CC is plumbing — its mind original already painted
        // a row the agent wrote into another conversation is a send's own: the call that
        // made it already stands on screen as its `⚙` row, and a recall of this room
        // never reaches it
        if (e.envelope.conversation.address !== s.home) return;
        // the message is published: whatever `say` is still holding is the sentinel —
        // which is never a word, even after words — or the tail of a reply that ended
        // mid-word. Either way this turn is over; one that said nothing leaves the
        // screen as it found it, or an idle hour would be a column of blank lines.
        if (!silent(e) && held !== "" && held.trim() !== SILENCE) show(held);
        held = "";
        const spoke = block !== "none";
        settle();
        if (spoke) s.gap(); // the body itself already streamed; this closes it off
        return;
      }
      case "tool_use": {
        // a call the agent made mid-sentence belongs to that block, on the row under its
        // words; one that opens a turn is a block of its own and stands clear
        const inBlock = block !== "none";
        settle();
        if (inBlock) s.prompt();
        else s.gap();
        s.write(`${DIM}⚙ ${describeCall(e.parts[0].data, { full: true })}${RESET}\n`);
        shown.add(e.id);
        return;
      }
      case "tool_result": {
        // only a failure speaks: a call that went fine did what its row says, an approved
        // one what its card asked, a refused one never ran — its verdict said so — and a
        // cut one stopped because the principal's `/cancel` said so. A watcher reads every
        // outcome: what the call printed is the work it is watching
        const { is_error, refused, cancelled } = e.parts[0].data;
        if (s.watch && !isLate(e)) {
          s.write(`${outcomeRow(e)}\n`);
          return;
        }
        const failed = is_error && !refused && !cancelled;
        if (isLate(e) && (failed || s.watch)) {
          // a late outcome lands long after its call's row scrolled by: a block of its
          // own, naming the call
          settle();
          s.gap();
          s.write(lateRow(e));
          s.prompt();
          return;
        }
        if (!failed) return;
        s.write(`${RED}✗ ${failureOf(e)}${RESET}\n`);
        return;
      }
      case "permission_request": {
        s.onGate?.(e.payload.ref_id);
        // a card raised mid-sentence stands under the call it asks about, in that block
        const inBlock = block !== "none";
        settle();
        if (inBlock || shown.has(e.payload.ref_id)) s.prompt();
        else s.gap();
        s.write(`${YELLOW}${card(e, shown)}${RESET}\n`);
        return;
      }
      case "permission_response": {
        // the card is answered — by this surface, another, the agent withdrawing it, or
        // the clock — and the answer is a row of its own, under whatever stands. A
        // principal's answer is their line first: one this surface typed is on screen
        // already, one from elsewhere is painted here
        s.onGateSettled?.(e.payload.ref_id);
        const said = answerLine(e);
        if (said !== undefined && (viaOf(e) || (s.typed && !s.typed(said)))) {
          settle();
          s.gap();
          s.write(yours(e, said));
        }
        settle();
        s.prompt();
        s.write(`${DIM}${verdictRow(e)}${RESET}\n`);
        return;
      }
      case "summary": {
        // the one line every surface gets: the window was folded, and this turn was that
        checkpointing = false;
        s.gap();
        s.write(`${DIM}≡ checkpoint written${RESET}\n`);
        return;
      }
      case "alarm": {
        // a reminder of the agent's own lines, handed back: what the turn after it
        // acts on, so it opens a block of its own, stamped like a line
        settle();
        s.gap();
        s.write(alarmRow(e, stamp));
        s.prompt();
        return;
      }
      case "error": {
        // the harness's own word, its sentence alone — where the surface puts failures
        settle();
        s.error(errorTextOf(e));
        return;
      }
      case "control": {
        // the principal's hard stop, a line of theirs, and the end of the turn it cuts:
        // whatever that turn was still holding goes with it. One this surface typed is on
        // screen already; a Ctrl-C, or another attachment's, is painted here
        if (e.envelope.conversation.address !== s.home) return;
        held = "";
        settle();
        const text = textOf(e);
        if (!s.typed || s.typed(text)) return;
        s.gap();
        s.write(`${stamp(e.ts)}${YOU} ${text}`);
        s.prompt();
        return;
      }
      default:
        return; // thinking is streamed as deltas; the rest is substrate
    }
  };

  /**
   * The room as it already stands, painted before the tail opens on the present: the same
   * lines the live transcript would have shown — when, by the clock that wrote each row
   * (the org's, the same one the model reads (§5), because a mind and its principal must
   * agree on what "yesterday" was), who, by the same marks, through which wire when a line
   * came in through one, and WHAT THE AGENT DID: the calls it made, the outcomes, the
   * cards it raised. A recap of messages alone reads like a mind that only ever talked —
   * every tool it ran and every approval it is still waiting on would vanish the moment
   * the surface was reopened, which is also the moment a principal most needs to see them.
   *
   * A card nobody answered is still a card: it is handed to the surface's pile, so `/y`
   * after a restart answers what was asked before it. It is not painted differently for
   * it — its answer, when one comes, is the next row.
   */
  const recap = (events: Event[], spend: UsageRow[] = []): void => {
    // the page keeps its own tail: one blank row between blocks, as the live screen has
    const tail = tailOf();
    let page = "";
    const put = (t: string) => {
      tail.note(t);
      page += t;
    };
    const gap = () => put(tail.owed(2)); // open a block
    const row = () => put(tail.owed(1)); // stay in one, on a fresh row
    const settled = new Set(
      events.filter((e) => e.type === "permission_response")
        .map((e) => String(e.payload?.ref_id ?? "")),
    );
    const paid = spendAfter(events, spend);
    for (const e of events) {
      recapOne(e);
      for (const r of paid.get(e.id) ?? []) {
        row();
        put(usageRow(r));
      }
    }
    // one write: the past arrives as a page, not as a line the surface redraws around
    if (page !== "") {
      put("\n");
      s.write(page);
    }

    function recapOne(e: Event): void {
      switch (e.type) {
        case "thinking": {
          // the live screen streamed it; a watcher's recap reads it back
          const said = thinkingOf(e);
          if (!s.watch || said === "") return;
          gap();
          put(`${DIM}${said}${RESET}`);
          return;
        }
        case "message": {
          const text = lineOf(e);
          if (text === "" || silent(e)) return;
          gap();
          if (ownVoice(e, s.session)) put(`${stamp(e.ts)}${AGENT} ${renderMarkdown(text)}`);
          else put(yours(e, text));
          return;
        }
        case "tool_use": {
          gap();
          put(`${DIM}⚙ ${describeCall(e.parts[0].data, { full: true })}${RESET}`);
          shown.add(e.id);
          return;
        }
        case "tool_result": {
          // a failure, as live: a late one answers a call from another turn and stands
          // alone; an ordinary one belongs to the call right above it
          const { is_error, refused, cancelled } = e.parts[0].data;
          if (s.watch && !isLate(e)) {
            row();
            put(outcomeRow(e));
            return;
          }
          const failed = is_error && !refused && !cancelled;
          if (isLate(e) && (failed || s.watch)) {
            gap();
            put(lateRow(e));
            return;
          }
          if (!failed) return;
          row();
          put(`${RED}✗ ${failureOf(e)}${RESET}`);
          return;
        }
        case "permission_request": {
          const ref = e.payload.ref_id;
          if (!settled.has(ref)) s.onGate?.(ref); // still ours to answer
          if (shown.has(ref)) row();
          else gap();
          put(`${YELLOW}${card(e, shown)}${RESET}`);
          return;
        }
        case "permission_response": {
          const said = answerLine(e);
          if (said !== undefined) {
            gap();
            put(yours(e, said));
          }
          row();
          put(`${DIM}${verdictRow(e)}${RESET}`);
          return;
        }
        case "summary": {
          gap();
          put(`${DIM}≡ checkpoint written${RESET}`);
          return;
        }
        case "alarm": {
          gap();
          put(alarmRow(e, stamp));
          return;
        }
        case "control": {
          gap();
          put(`${stamp(e.ts)}${YOU} ${textOf(e)}`);
          return;
        }
        case "error": {
          gap();
          put(errorRow(e));
          return;
        }
        default:
          return; // deltas · the substrate: none of them are lines
      }
    }
  };

  /** Spend, as a row of its own under the step it paid for. */
  const usage = (r: UsageRow): void => {
    settle();
    s.prompt();
    s.write(`${usageRow(r)}\n`);
  };

  return { delta, event, recap, usage };
}

/** The ask, named by the handle the agent's own words and `cancel(id)` use, so `/y cca9a2`
 *  and "cancelo el duplicado cca9a2" point at the same row. A call this surface has already
 *  printed is not printed again: the card adds only where it lands, the address the
 *  model's words could not carry, and the account it goes through where the ask names one.
 *  A call it has not — the window opened after it — is named whole, since the ask would
 *  otherwise be about nothing on screen. */
function card(e: PermissionRequestEvent, shown: Set<EventId>): string {
  const { detail, lands, account } = e.parts[0].data;
  const handle = shortId(e.payload.ref_id);
  const what = !shown.has(e.payload.ref_id)
    ? ` ${detail}`
    : lands?.length
    ? ` → ${lands.join(", ")}`
    : "";
  return `? approve ${handle}${what}${account ? ` on ${account}` : ""}`;
}

/** An approved call's failure, as a row: the call named, since its own row is long gone. */
/** A call's outcome as a watcher reads it: a failure red and whole, as every surface shows
 *  one; anything else dim, its first lines — the export holds the rest — and then the
 *  run's facts where the result carries them (`extra.exec`). */
export function outcomeRow(e: ToolResultEvent): string {
  const { output, is_error, cancelled, refused } = e.parts[0].data;
  const run = e.extra?.exec as
    | { exit_code?: number; duration_ms?: number; bytes?: number }
    | undefined;
  const facts = [
    ...(run?.exit_code !== undefined ? [`exit ${run.exit_code}`] : []),
    ...(run?.duration_ms !== undefined ? [`${run.duration_ms} ms`] : []),
    ...(run?.bytes !== undefined ? [`${run.bytes} B`] : []),
  ];
  const tag = facts.length ? ` ${DIM}(${facts.join(" · ")})${RESET}` : "";
  if (is_error && !cancelled && !refused) return `${RED}✗ ${failureOf(e)}${RESET}${tag}`;
  const text = (typeof output === "string" ? output : JSON.stringify(output) ?? "").trimEnd();
  const lines = text === "" ? ["(no output)"] : text.split("\n");
  const head = lines.slice(0, OUTCOME_LINES).map((l) => `  ${l}`).join("\n");
  const more = lines.length > OUTCOME_LINES
    ? `\n  … ${lines.length - OUTCOME_LINES} more lines`
    : "";
  return `${DIM}↳${head.slice(1)}${more}${RESET}${tag}`;
}

/** Where recalled spend stands: under the last row its step wrote (its results come later,
 *  from the act), keyed by that row's id — the place it lands live. */
export function spendAfter(events: Event[], spend: UsageRow[]): Map<EventId, UsageRow[]> {
  const last = new Map<string, EventId>();
  for (const e of events) {
    const turn = e.payload?.turn_id;
    if (typeof turn === "string" && e.type !== "tool_result") last.set(turn, e.id);
  }
  const out = new Map<EventId, UsageRow[]>();
  for (const r of spend) {
    const at = r.turn_id !== undefined ? last.get(r.turn_id) : undefined;
    if (at !== undefined) out.set(at, [...out.get(at) ?? [], r]);
  }
  return out;
}

/** One model call's spend, as a row. */
export function usageRow(r: UsageRow): string {
  const cached = r.cache_read_tokens ? ` / ${r.cache_read_tokens} cache-read` : "";
  return `${DIM}Σ ${
    r.kind ?? "think"
  } ${r.input_tokens} in / ${r.output_tokens} out${cached}${RESET}`;
}

/** What a thinking row says — empty for a block the provider kept to itself. */
function thinkingOf(e: Event): string {
  const data = (e.parts?.[0] as { data?: { thinking?: unknown } } | undefined)?.data;
  return typeof data?.thinking === "string" ? data.thinking.trim() : "";
}

/** A late outcome's block: its failure in red, the call named, or — for a watcher — what
 *  it said. */
function lateRow(e: ToolResultEvent): string {
  const { is_error, refused, cancelled } = e.parts[0].data;
  if (is_error && !refused && !cancelled) return `${RED}✗ ${failedCallOf(e)}${RESET}`;
  return `${DIM}${outcomeLine(e)}${RESET}`;
}

/** A harness error, recalled: the row the REPL's `error` sink drew for it live. */
function errorRow(e: HarnessErrorEvent): string {
  return `${RED}! ${errorTextOf(e)}${RESET}`;
}

/** The surface a principal's row came in through (`extra.via`, the mirror's copy), if any. */
function viaOf(e: Event): { service?: string } | undefined {
  return (e.extra?.via ?? undefined) as { service?: string } | undefined;
}

/** An alarm, as a row: a fired one is when, and the lines it reminds of; a sign-out is when,
 *  and the account. */
function alarmRow(e: AlarmEvent, stamp: (ts: string) => string): string {
  // the harness's own wake, the way a checkpoint is the harness's own write
  const span = unloadOf(e);
  if (span) return `${stamp(e.ts)}${DIM}≡ unload since ${shortId(span.since)}${RESET}`;
  const mark = signedOutOf(e) ? "" : "⏰ "; // the clock is a wake's
  return `${stamp(e.ts)}${YELLOW}${mark}${e.parts[0]?.text ?? ""}${RESET}`;
}

/** The answer, as a row of its own: what was decided and how far it reaches, in the
 *  principal's vocabulary. The clock's settlement says so, and why; a principal's reason
 *  is their own line, the row above; the agent's withdrawal (`turn_id`: a turn settled it)
 *  is no verdict at all. */
function verdictRow(e: PermissionResponseEvent): string {
  const { behavior, scope, reason, lapsed } = e.parts[0].data;
  const handle = shortId(e.payload.ref_id);
  if (lapsed) return `— ${handle} lapsed${reason ? `: ${reason}` : ""}`;
  if (e.payload.turn_id !== undefined) return `— ${handle} withdrawn by the agent`;
  const reach = scope === "once" ? "once" : scope === "always" ? "always" : `for this ${scope}`;
  return `— ${handle} ${behavior === "allow" ? "allowed" : "refused"} ${reach}`;
}
