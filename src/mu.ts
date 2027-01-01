/**
 * mu.ts — the pure step (DESIGN §2): one model call. Render's request in → emissions out.
 *
 * mu builds the Anthropic request from what `render` produced, calls the model (streaming
 * deltas to the Stream via `emit`), and parses the response's content blocks into the three
 * things the model can produce — **thinking · assistant · tool_use**. It stamps nothing: ids,
 * envelope, agent, and turnId are nu's to assign when it appends. mu never reads the log,
 * writes, executes tools, stores, or touches channels — its one effect is the model call.
 *
 * The model call itself is a `ModelTransport` PARAMETER, so mu stays pure and testable — and
 * so the transport is where a different provider adapts in (main picks one and passes it down
 * the chain). Usage is returned for nu's telemetry table (never logged); `stop` is what the
 * turn ended on, which nu stamps on its last event so the log carries the continuation (§2).
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { CallKind, Effort, Emit, Json, Usage } from "./types.ts";
import type { RenderedRequest } from "./render.ts";
import type { MediaBlock } from "./store/media.ts";
import { DEFAULT_MAX_TOKENS } from "./config.ts";

export type { CallKind, Effort };

/** What the model produced this step, pre-log. nu stamps id/ts/envelope/agent/turnId.
 *  `assistant` is the model's text (the assistant channel, §5); `thinking` is private
 *  (`redacted_thinking` when the API withheld it — opaque, replayed as is); `tool_use` acts,
 *  carrying the id the provider minted for the call (`ToolCall.call_id`). */
export type Emission =
  | { kind: "thinking"; thinking: string; signature: string }
  | { kind: "redacted_thinking"; data: string }
  | { kind: "assistant"; text: string }
  | { kind: "tool_use"; name: string; input: Json; call_id?: string };

export interface StepInput extends RenderedRequest {
  model: string;
  tools?: Anthropic.Tool[]; // omit ⇒ a toolless call (wiring, not a knob — tools are code)
  /** `none`: no tool can be called, whatever that leaves in the prompt. `abstain`: the tools
   *  ride the request as the think's do, so its prefix is the think's, and none is wanted.
   *  On Anthropic's wire the two are one (its `none` keeps the tools in the prompt); Gemini's
   *  `none` takes them out, so there `abstain` offers them with no choice, and a call that
   *  comes back is the caller's to refuse. */
  toolChoice?: "none" | "abstain";
  maxTokens?: number; // API-required output cap; default: the catalog's (§9)
  effort?: Effort; // adaptive thinking depth; omit ⇒ the model's default
  turnId?: string; // the turn this call IS — rides past the params, to the meter (§2)
  kind?: CallKind; // what the call is for — rides beside `turnId`, to the same meter
  source?: Source; // what the request was drawn from — rides past the params too
  /** The turn's interrupt (§2): the principal's cancel cuts the request itself. */
  signal?: AbortSignal;
}

/** `stop` routes the loop in nu: `tool_use` → continue · `end_turn` → idle ·
 *  `pause_turn` → continue (server turn paused) · `refusal`/`max_tokens` → handle.
 *  A failure carries the HTTP `status` when there was one — nu retries only weather. */
export type StepResult =
  | { ok: true; emissions: Emission[]; usage: Usage; stop: StopReason }
  | { ok: false; error: string; status?: number };

/** Which failures the slow retries cover: weather — a rate limit, a server-side error, a
 *  timeout, a conflict, or a dropped connection (no status at all). A 4xx is the request's
 *  own fault, and the same request fails the same way however often it is sent. So is a
 *  quota counted per day, whatever its status: refused once, it is refused until the next
 *  day, and its error says so ("per day", or a quota id with "PerDay"). */
export function retryable(status: number | undefined, error = ""): boolean {
  if (/per ?day/i.test(error)) return false;
  return status === undefined || status === 408 || status === 409 || status === 429 ||
    status >= 500;
}

/** The API's stop reasons: `model_context_window_exceeded` is the output running into the
 *  context window, which the wire sends and the SDK's type does not list yet. */
export type StopReason = Anthropic.StopReason | "model_context_window_exceeded";

/** A step, already carrying whatever the layer above wraps around one: the retry ladder,
 *  the stream it goes to, what the spend is for. Handed DOWN so a caller that needs a model
 *  call (the checkpoint) makes it exactly as the turn does, without owning any of that.
 *  `tries` is how many attempts the ladder took. */
export type StepCall = (input: StepInput) => Promise<StepResult & { tries: number }>;

/**
 * The impure edge: run the request, stream deltas via `emit`, return the final message.
 * Injected so mu itself stays pure. Production wraps the real client's streaming; tests
 * hand back a canned message.
 */
export type ModelTransport = (
  params: Anthropic.MessageCreateParamsNonStreaming,
  emit?: Emit,
  meta?: CallMeta,
  signal?: AbortSignal,
) => Promise<Anthropic.Message>;

/** What the call is FOR, for whoever wraps the transport. Not part of the request — the
 *  provider never sees it; the metering wrapper does (§2: spend, joinable to the log), and a
 *  transport whose wire cannot say the request whole reads what it is for. */
export interface CallMeta {
  turn_id?: string;
  kind?: CallKind;
  /** The request's `tool_choice: none` is `abstain` (`StepInput.toolChoice`). */
  abstain?: true;
  /** What the request was drawn from: a call that says so is kept (transport/kept.ts). */
  source?: Source;
}

/** What a request was drawn from, for whoever keeps it. */
export interface Source {
  /** When the oldest line it carries landed: what its retention counts from. */
  since: string;
  /** The files its pictures came from, by uri. */
  media?: ReadonlyMap<string, MediaBlock>;
  /** What render read that the log does not hold (nu.ts `Drawn`). */
  drawn: object;
}

/** Build `mu` over a transport. Returns the step function nu calls each invocation. */
export async function mu(
  input: StepInput,
  transport: ModelTransport,
  emit?: Emit,
): Promise<StepResult> {
  const params: Anthropic.MessageCreateParamsNonStreaming = {
    model: input.model,
    max_tokens: input.maxTokens ?? DEFAULT_MAX_TOKENS,
    messages: input.messages,
    tools: input.tools ?? [],
    ...(input.toolChoice ? { tool_choice: { type: "none" } } : {}),
    // modern models reason adaptively (§2); the summary is the log's only view of that
    // reasoning, and it bills the same as the empty block the models return by default
    thinking: { type: "adaptive", display: "summarized" },
    ...(input.system.length > 0 ? { system: input.system } : {}),
    ...(input.effort ? { output_config: { effort: input.effort } } : {}),
  };

  let message: Anthropic.Message;
  try {
    message = await transport(params, emit, {
      turn_id: input.turnId,
      kind: input.kind,
      ...(input.toolChoice === "abstain" ? { abstain: true } : {}),
      ...(input.source ? { source: input.source } : {}),
    }, input.signal);
  } catch (err) {
    // the HTTP status rides along when the failure has one: nu's retry classifies on it
    const status = (err as { status?: unknown } | null)?.status;
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      ...(typeof status === "number" ? { status } : {}),
    };
  }

  return {
    ok: true,
    emissions: parse(message.content),
    usage: usageOf(message.usage),
    stop: message.stop_reason ?? "end_turn",
  };
}

/** Content blocks → emissions. Server-tool blocks are skipped (none in v0's tool set).
 *  A `redacted_thinking` block is reasoning the API withheld: its opaque `data` is kept
 *  whole, because the tool cycle it belongs to has to replay it verbatim (§5). */
function parse(content: Anthropic.ContentBlock[]): Emission[] {
  const out: Emission[] = [];
  for (const b of content) {
    if (b.type === "text") out.push({ kind: "assistant", text: b.text });
    else if (b.type === "thinking") {
      out.push({ kind: "thinking", thinking: b.thinking, signature: b.signature });
    } else if (b.type === "redacted_thinking") {
      out.push({ kind: "redacted_thinking", data: b.data });
    } else if (b.type === "tool_use") {
      out.push({ kind: "tool_use", name: b.name, input: b.input as Json, call_id: b.id });
    }
  }
  return out;
}

function usageOf(u: Anthropic.Usage): Usage {
  return {
    input_tokens: u.input_tokens,
    output_tokens: u.output_tokens,
    ...(u.cache_read_input_tokens != null ? { cache_read_tokens: u.cache_read_input_tokens } : {}),
    ...(u.cache_creation_input_tokens != null
      ? { cache_write_tokens: u.cache_creation_input_tokens }
      : {}),
  };
}
