/**
 * transport/anthropic.ts — the Anthropic edge: a streaming Messages request, deltas pumped
 * to the Stream via `emit` (text, thinking, and a tool call's arguments as they are written),
 * the final message returned as is. The request vocabulary IS this
 * API's, so nothing is translated on the way in or out (see transport/mod.ts).
 */

import Anthropic from "@anthropic-ai/sdk";
import type { CallMeta, ModelTransport } from "../mu.ts";
import type { Emit } from "../types.ts";

/** The beta that lets a request say what happens to a thinking block whose conversation
 *  changed under it, and makes every response report what it dropped. */
const BINDING_BETA = "thinking-binding-controls-2026-08-01";

/** The beta under which a request's `diagnostics` names the call before it and the answer
 *  says where the two diverged (the keeper's, transport/mod.ts). Sent on every request, so
 *  the set of betas, which the cache reads, never differs between a session's calls. */
const DIAGNOSIS_BETA = "cache-diagnosis-2026-04-07";

/** A replayed thinking block is bound to everything its request held before it. On a
 *  mismatch, `drop_block` answers without that reasoning and `error` refuses the request. */
export type PrefixMismatch = "drop_block" | "error";

type InputTransformation = { type: string; path?: string; reason?: string };

/** Wrap an Anthropic client as a `ModelTransport`. */
export function anthropicTransport(
  client: Anthropic,
  { mismatch = "drop_block" }: { mismatch?: PrefixMismatch } = {},
): ModelTransport {
  return async (params, emit, meta, signal) => {
    // set explicitly: an account's default on a mismatch depends on when it was created
    const bound = {
      ...params,
      // a tool call's arguments stream as they are written; held whole by default, they are
      // a silence as long as the call (42.7s on claude-opus-5-5 for a 250-line file; 6.5s at
      // most between deltas with this, 2026-10-02) — and a silence is a dropped connection
      ...(params.tools
        ? { tools: params.tools.map((t) => ({ ...t, eager_input_streaming: true })) }
        : {}),
      ...(params.thinking
        ? {
          thinking: { ...params.thinking, block_binding: { prefix_mismatch_behavior: mismatch } },
        }
        : {}),
    } as Anthropic.MessageStreamParams;
    const options = {
      headers: { "anthropic-beta": `${BINDING_BETA},${DIAGNOSIS_BETA}` },
      ...(signal ? { signal } : {}),
    };
    // a keep-alive (`max_tokens: 0`) reads the prefix and answers nothing, and the API takes
    // it only unstreamed; the stream is a transport option, outside the cached prefix
    if (bound.max_tokens === 0) {
      return await client.messages.create(
        bound as Anthropic.MessageCreateParamsNonStreaming,
        options,
      );
    }
    return await streamed(client, bound, options, "anthropic", emit, meta);
  };
}

/** One streamed Messages request, its deltas pumped to `emit`. `who` names the provider in
 *  the run log. */
export async function streamed(
  client: Anthropic,
  request: Anthropic.MessageStreamParams,
  options: Anthropic.RequestOptions,
  who: string,
  emit?: Emit,
  meta?: CallMeta,
): Promise<Anthropic.Message> {
  // the turn's interrupt reaches the request: an abort closes the stream mid-flight
  const stream = client.messages.stream(request, options);
  // Always attach listeners: they no-op when `emit` is absent, and an attached `error`
  // listener keeps a stream error from surfacing as an unhandled event (it still rejects
  // `finalMessage()`, which is the path mu catches).
  stream.on("text", (delta) => emit?.({ kind: "text", text: delta }));
  stream.on("thinking", (delta) => emit?.({ kind: "thinking", text: delta }));
  stream.on("streamEvent", (ev, snapshot) => {
    if (ev.type !== "content_block_delta" || ev.delta.type !== "input_json_delta") return;
    const block = snapshot.content[ev.index];
    const name = block && "name" in block ? block.name : undefined;
    emit?.({ kind: "tool", name, text: ev.delta.partial_json });
  });
  stream.on("error", (err) => emit?.({ kind: "error", text: errorText(err) }));
  const message = await stream.finalMessage();
  // a dropped block is reasoning the model answered without: the request that dropped
  // it changed something the block had read
  const dropped = (message as { input_transformations?: InputTransformation[] })
    .input_transformations ?? [];
  for (const t of dropped) {
    console.error(
      `[${who}] turn ${meta?.turn_id ?? "?"}: ${t.type} at ${t.path ?? "?"} (${t.reason ?? "?"})`,
    );
  }
  return message;
}

/** Build a client. An explicit key (a test's, or the vault's: `liquen connect ai`) wins;
 *  otherwise credentials are the SDK's own affair — `ANTHROPIC_API_KEY`,
 *  `ANTHROPIC_AUTH_TOKEN`, an `ant auth login` OAuth profile — mu never reads them. */
export function anthropicClient(apiKey?: string): Anthropic {
  return apiKey ? new Anthropic({ apiKey }) : new Anthropic();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
