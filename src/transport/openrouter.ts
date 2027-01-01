/**
 * transport/openrouter.ts — the OpenRouter edge: many makers' models behind Anthropic's own
 * Messages API, so the request goes out nearly as render drew it, cache marks and their hour
 * included, and the Anthropic edge's stream reads the answer.
 *
 * Two things only Anthropic's own endpoint takes. A `mid_conv_system` block is refused there,
 * and a `system` message between turns says the same to every model. What a mismatched
 * thinking block does (`block_binding`) is said for Claude alone: a model that does not bind
 * its reasoning refuses to be asked.
 */

import Anthropic from "@anthropic-ai/sdk";
import type { CallMeta, ModelTransport } from "../mu.ts";
import { streamed } from "./anthropic.ts";
import { keyOr } from "./openai.ts";
import { failure } from "./steps.ts";

const OPENROUTER_URL = "https://openrouter.ai/api";

/** Wrap a client as a `ModelTransport`. */
export function openrouterTransport(client: Anthropic): ModelTransport {
  return async (params, emit, meta, signal) => {
    const { request, from } = toRequest(params, meta);
    try {
      return await streamed(client, request, signal ? { signal } : {}, "openrouter", emit, meta);
    } catch (err) {
      throw placed(err, from);
    }
  };
}

/** The request as OpenRouter takes it, and for each message sent, the index of the one it was
 *  drawn from: a notice taken out of its message moves the ones after it down. */
export function toRequest(
  params: Anthropic.MessageCreateParamsNonStreaming,
  meta?: CallMeta,
): { request: Anthropic.MessageStreamParams; from: number[] } {
  const from: number[] = [];
  const messages = params.messages.flatMap((m, i) => {
    const out = apart(m);
    out.forEach(() => from.push(i));
    return out;
  });
  const { tool_choice, thinking, ...rest } = params;
  const claude = /^~?anthropic\//.test(params.model);
  const request = {
    ...rest,
    messages,
    // `none` takes the tools out of the prompt for most models, so a request that abstains
    // offers them with no choice (mu.ts)
    ...(tool_choice && !meta?.abstain ? { tool_choice } : {}),
    ...(params.tools
      ? { tools: params.tools.map((t) => ({ ...t, eager_input_streaming: true })) }
      : {}),
    ...(thinking
      ? {
        thinking: claude
          ? { ...thinking, block_binding: { prefix_mismatch_behavior: "drop_block" } }
          : thinking,
      }
      : {}),
  };
  return { request: request as unknown as Anthropic.MessageStreamParams, from };
}

/** A message and the notices it closes on, each a `system` message of its own. */
function apart(m: Anthropic.MessageParam): Anthropic.MessageParam[] {
  if (typeof m.content === "string") return [m];
  const content = m.content.filter((b) => b.type !== "mid_conv_system");
  if (content.length === m.content.length) return [m];
  const notices = m.content.flatMap((b) =>
    b.type === "mid_conv_system" ? [{ role: "system", content: b.content }] : []
  );
  return [
    ...(content.length ? [{ ...m, content }] : []),
    ...notices as unknown as Anthropic.MessageParam[],
  ];
}

/** A refusal that names a message (`messages.38.content.5…`) names it as it was sent; nu reads
 *  the name against the request it drew (nu.ts `refusedMedia`). */
export function placed(err: unknown, from: number[]): unknown {
  const { message, status } = (err ?? {}) as { message?: unknown; status?: unknown };
  if (typeof message !== "string" || typeof status !== "number") return err;
  const said = message.replace(
    /\bmessages\.(\d+)/g,
    (whole, i) => from[Number(i)] === undefined ? whole : `messages.${from[Number(i)]}`,
  );
  return said === message ? err : failure(said, status);
}

/** Build a client. An explicit key (a test's, or the vault's: `liquen connect ai`) wins;
 *  otherwise it is the environment's, `OPENROUTER_API_KEY`. The key goes as a bearer token,
 *  and the one the SDK would read for Anthropic stays out of the request. */
export function openrouterClient(apiKey?: string): Anthropic {
  return new Anthropic({
    authToken: keyOr(apiKey, "OPENROUTER_API_KEY", "openrouter"),
    apiKey: null,
    baseURL: OPENROUTER_URL,
  });
}

/** Whether OpenRouter takes the key: its model list answers anyone, and a key's own row asks
 *  for the key. */
export async function tryOpenrouter(client: Anthropic): Promise<void> {
  await client.get("/v1/key");
}
