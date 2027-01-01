/**
 * transport/responses.ts — the Responses API's translation, pure: the harness's request (the
 * Anthropic Messages shape render emits) → a Responses request, and the finished response →
 * the message mu parses. No I/O; openai.ts owns the wire and calls in here.
 *
 * A Responses request is a flat list of typed ITEMS where the Messages API is a list of
 * role-turned messages holding blocks. An assistant message becomes a `reasoning`, a `message`
 * and a `function_call` item apiece per block; a user message becomes one `message` for each
 * run of ordinary blocks, a `function_call_output` for each `tool_result`, and a `developer`
 * message for each `mid_conv_system` notice, in the order the blocks stand.
 *
 * The system blocks are the first `developer` message and not `instructions`: a model may read
 * `instructions` after the input, past everything its cache holds. The caching is implicit, so
 * the `cache_control` marks have nothing to name and are dropped.
 *
 * Nothing is stored at the provider: the log is the only record of a conversation (§3). So a
 * model's reasoning comes back sealed in `encrypted_content`, the thinking block's signature
 * here, and goes back the same way. A provider that serves open models hands the reasoning
 * over in the clear and seals nothing (`Dialect.clear`).
 *
 * This wire has no word for a tool result that failed: what the result says is all the model
 * reads of it.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";
import type { CallMeta } from "../mu.ts";
import type { Effort } from "../types.ts";
import { failure } from "./steps.ts";

export type Response = OpenAI.Responses.Response;
type Item = OpenAI.Responses.ResponseInputItem;
type Content = OpenAI.Responses.ResponseInputContent;
type Output = OpenAI.Responses.ResponseOutputItem;

/** The request as `responses.create` takes it, before `stream`/`store` are set. */
export type Request =
  & Omit<
    OpenAI.Responses.ResponseCreateParamsNonStreaming,
    "input" | "stream" | "store"
  >
  & { input: Item[] };

/** Where the providers that speak this wire differ. */
export interface Dialect {
  /** An assistant message says whether it is `commentary` ahead of more work or the
   *  `final_answer`, and is read as an answer where it does not say. */
  phases: boolean;
  /** `tool_choice: none` leaves the tools in the prompt, as Anthropic's does; elsewhere it
   *  takes them out, and a request that abstains offers them with no choice (mu.ts). */
  noneKeepsTools: boolean;
  /** A document is fetched by its URL; elsewhere its link is told as text. */
  fileUrls: boolean;
  /** Reasoning that came in the clear goes back in the clear; elsewhere it is refused. */
  clear: boolean;
}

export function toRequest(
  params: Anthropic.MessageCreateParamsNonStreaming,
  dialect: Dialect,
  meta?: CallMeta,
): Request {
  const effort = params.output_config?.effort as Effort | undefined;
  const format = params.output_config?.format;
  const system = typeof params.system === "string"
    ? [{ type: "input_text" as const, text: params.system }]
    : (params.system ?? []).map((b) => ({ type: "input_text" as const, text: b.text }));
  const tools = (params.tools ?? []).flatMap((t): OpenAI.Responses.FunctionTool[] =>
    "input_schema" in t
      ? [{
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.input_schema as Record<string, unknown>,
        // strict asks for schemas where every property is required; the tools' are their own
        strict: false,
      }]
      : []
  );
  const reasoning = {
    ...(effort ? { effort } : {}),
    ...(params.thinking ? { summary: "auto" as const } : {}),
  };
  const none = params.tool_choice?.type === "none" && (dialect.noneKeepsTools || !meta?.abstain);
  return {
    model: params.model,
    input: [
      ...(system.length ? [{ role: "developer" as const, content: system }] : []),
      ...params.messages.flatMap((m) => itemsOf(m, dialect)),
    ],
    max_output_tokens: params.max_tokens,
    ...(tools.length ? { tools } : {}),
    ...(none ? { tool_choice: "none" as const } : {}),
    ...(Object.keys(reasoning).length ? { reasoning } : {}),
    ...(format
      ? {
        text: {
          format: {
            type: "json_schema" as const,
            name: "answer",
            schema: format.schema as Record<string, unknown>,
            strict: true,
          },
        },
      }
      : {}),
  };
}

/** One message → its items, in block order. */
function itemsOf(m: Anthropic.MessageParam, dialect: Dialect): Item[] {
  const blocks: Anthropic.ContentBlockParam[] = typeof m.content === "string"
    ? [{ type: "text", text: m.content }]
    : m.content;
  if (m.role === "assistant") {
    const last = blocks.findLastIndex((b) => b.type === "text" || b.type === "tool_use");
    return blocks.flatMap((b, i) => assistantItem(b, i === last, dialect));
  }
  const out: Item[] = [];
  let open: Content[] | null = null; // the user message being folded, until an item breaks it
  for (const b of blocks) {
    if (b.type === "tool_result") {
      open = null;
      out.push({
        type: "function_call_output",
        call_id: b.tool_use_id,
        output: typeof b.content === "string" || b.content === undefined
          ? b.content ?? ""
          : b.content.flatMap((c) => contentOf(c as Anthropic.ContentBlockParam, dialect)),
      });
    } else if (b.type === "mid_conv_system") {
      open = null;
      const text = typeof b.content === "string"
        ? b.content
        : b.content.map((c) => c.text).join("\n");
      out.push({ role: "developer", content: [{ type: "input_text", text }] });
    } else {
      const content = contentOf(b, dialect);
      if (content.length === 0) continue;
      if (!open) out.push({ role: "user", content: open = [] });
      open.push(...content);
    }
  }
  return out;
}

/** `last`: nothing the agent said or called follows the block in its message, so a text there
 *  is the turn's answer, and one before it announces the work that follows. */
function assistantItem(
  b: Anthropic.ContentBlockParam,
  last: boolean,
  dialect: Dialect,
): Item[] {
  switch (b.type) {
    case "thinking":
      // an item is known by its seal: the id it came with names nothing once unstored
      if (b.signature) {
        return [{
          type: "reasoning",
          summary: b.thinking ? [{ type: "summary_text", text: b.thinking }] : [],
          encrypted_content: b.signature,
        } as Item];
      }
      return dialect.clear && b.thinking
        ? [{
          type: "reasoning",
          summary: [],
          content: [{ type: "reasoning_text", text: b.thinking }],
        } as unknown as Item]
        : [];
    case "text":
      return [{
        role: "assistant",
        content: [{ type: "output_text", text: b.text }],
        ...(dialect.phases ? { phase: last ? "final_answer" : "commentary" } : {}),
      } as unknown as Item];
    case "tool_use":
      return [{
        type: "function_call",
        call_id: b.id,
        name: b.name,
        arguments: JSON.stringify(b.input ?? {}),
      }];
    default:
      return [];
  }
}

function contentOf(b: Anthropic.ContentBlockParam, dialect: Dialect): Content[] {
  switch (b.type) {
    case "text":
      return [{ type: "input_text", text: b.text }];
    case "image":
      if (b.source.type !== "base64" && b.source.type !== "url") return [];
      return [{
        type: "input_image",
        detail: "auto",
        image_url: b.source.type === "url"
          ? b.source.url
          : `data:${b.source.media_type};base64,${b.source.data}`,
      }];
    case "document":
      if (b.source.type === "base64") {
        return [{
          type: "input_file",
          filename: "document.pdf",
          file_data: `data:${b.source.media_type};base64,${b.source.data}`,
        }];
      }
      if (b.source.type !== "url") return [];
      return dialect.fileUrls
        ? [{ type: "input_file", file_url: b.source.url }]
        : [{ type: "input_text", text: `<document src="${b.source.url}"/>` }];
    default:
      return [];
  }
}

/* ─────────────────────── the response → the message ─────────────────────── */

/** A failure told in the stream carries a code and no HTTP status, and nu's retry ladder
 *  classifies on a number (`retryable`). The weather codes map to their HTTP twins; every
 *  other one is the request's own fault, so it never buys a second call in silence. */
const CODE_STATUS: Record<string, number> = {
  server_error: 500,
  rate_limit_exceeded: 429,
  vector_store_timeout: 504,
};
const PERMANENT = 400;

export function statusOf(code: string | null | undefined): number {
  return CODE_STATUS[code ?? ""] ?? PERMANENT;
}

/** The finished response → the message mu parses. Throws (with a status) when it did not end
 *  with an answer. */
export function toMessage(r: Response): Anthropic.Message {
  if (r.status === "failed") {
    throw failure(r.error?.message ?? "the response failed", statusOf(r.error?.code));
  }
  if (r.status !== "completed" && r.status !== "incomplete") {
    throw failure(`the response ended ${r.status ?? "without a status"}`, PERMANENT);
  }
  return {
    id: r.id,
    type: "message",
    role: "assistant",
    model: r.model,
    stop_reason: stopOf(r),
    stop_sequence: null,
    content: r.output.flatMap((item) => blocksOf(item, r.status === "incomplete")),
    usage: usageOf(r.usage),
  } as Anthropic.Message;
}

function stopOf(r: Response): Anthropic.StopReason {
  if (r.status === "incomplete") {
    return r.incomplete_details?.reason === "content_filter" ? "refusal" : "max_tokens";
  }
  const refused = r.output.some((i) =>
    i.type === "message" && i.content.some((c) => c.type === "refusal")
  );
  if (refused) return "refusal";
  return r.output.some((i) => i.type === "function_call") ? "tool_use" : "end_turn";
}

/** An output item → its content blocks. One `message` is one utterance however many parts it
 *  came in, so nu logs one message. Hosted-tool items are skipped, as mu skips the blocks it
 *  has no emission for. */
function blocksOf(item: Output, cut: boolean): Anthropic.ContentBlock[] {
  switch (item.type) {
    case "reasoning": {
      const parts = item.summary.length ? item.summary : item.content ?? [];
      const thinking = parts.map((p) => p.text).join("\n\n");
      const signature = item.encrypted_content ?? "";
      return thinking || signature ? [{ type: "thinking", thinking, signature }] : [];
    }
    case "message": {
      const text = item.content.map((c) => c.type === "refusal" ? c.refusal : c.text).join("");
      return text ? [{ type: "text", text, citations: null }] : [];
    }
    case "function_call":
      return [{
        type: "tool_use",
        id: item.call_id,
        name: item.name,
        input: argumentsOf(item, cut),
      } as Anthropic.ToolUseBlock];
    default:
      return [];
  }
}

/** A call's arguments, parsed. The ceiling can fall inside them, and nu drops the call it cut;
 *  in a response that ended by itself, arguments that are no JSON are the model's stumble, a
 *  call to be made again. */
function argumentsOf(call: OpenAI.Responses.ResponseFunctionToolCall, cut: boolean): unknown {
  try {
    return JSON.parse(call.arguments || "{}");
  } catch {
    if (cut) return {};
    throw failure(`the model called ${call.name} with arguments that are not JSON`, 502);
  }
}

/** The response's usage in the message's vocabulary: `input_tokens` counts in what the cache
 *  served and what was written to it, where the Messages shape counts the three apart. */
function usageOf(u: Response["usage"]): Anthropic.Usage {
  const read = u?.input_tokens_details?.cached_tokens ?? 0;
  const wrote = u?.input_tokens_details?.cache_write_tokens;
  return {
    input_tokens: (u?.input_tokens ?? 0) - read - (wrote ?? 0),
    output_tokens: u?.output_tokens ?? 0,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: wrote ?? null,
  } as Anthropic.Usage;
}
