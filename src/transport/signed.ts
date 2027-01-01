/**
 * transport/signed.ts — whose reasoning a thinking block is.
 *
 * A model's reasoning comes back sealed: a signature, or a ciphertext, that only the provider
 * that wrote it can open, and a request that replays one to another provider is refused
 * whole. The log holds a session's reasoning whoever wrote it, and an agent's provider is a
 * setting that moves, so each block says whose it is and each request carries its own alone.
 *
 * The seal says it, in the log's own field: `openai:<ciphertext>`, the provider's name ahead
 * of what it sealed. Anthropic's and Google's are bare: a seal is base64, which has no colon,
 * so a bare one is one of theirs, which of the two it does not say, and a named one never is.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { ProviderName } from "../config.ts";
import type { ModelTransport } from "../mu.ts";

/** The providers whose seals carry no name. */
const BARE: readonly ProviderName[] = ["anthropic", "google"];
const NAMED = /^([a-z]+):/;

/** A transport that replays to `name` the reasoning `name` wrote and no other, and signs what
 *  it answers. */
export function signed(name: ProviderName, transport: ModelTransport): ModelTransport {
  return async (params, emit, meta, signal) => {
    const message = await transport(
      { ...params, messages: own(name, params.messages) },
      emit,
      meta,
      signal,
    );
    return BARE.includes(name) ? message : { ...message, content: message.content.map(seal(name)) };
  };
}

/** The messages with `name`'s own reasoning in them, its seals as the provider wrote them. */
export function own(
  name: ProviderName,
  messages: Anthropic.MessageParam[],
): Anthropic.MessageParam[] {
  return reasoned(messages, (seal) => opened(name, seal));
}

/** The messages with each block's seal as `open` answers it, and without the blocks it
 *  answers nothing for. A message that held nothing else goes with them: no wire takes an
 *  empty one. */
function reasoned(
  messages: Anthropic.MessageParam[],
  open: (seal: string) => string | undefined,
): Anthropic.MessageParam[] {
  return messages.flatMap((m): Anthropic.MessageParam[] => {
    if (m.role !== "assistant" || typeof m.content === "string") return [m];
    const content = m.content.flatMap((b): Anthropic.ContentBlockParam[] => {
      if (b.type === "thinking") {
        const signature = open(b.signature);
        return signature === undefined ? [] : [{ ...b, signature }];
      }
      if (b.type === "redacted_thinking") {
        const data = open(b.data);
        return data === undefined ? [] : [{ ...b, data }];
      }
      return [b];
    });
    return content.length > 0 || m.content.length === 0 ? [{ ...m, content }] : [];
  });
}

/** What Gemini takes for the seal of a tool cycle it did not write. It refuses one that has
 *  none while the turn it belongs to is open. */
const UNSEALED: Anthropic.ThinkingBlockParam = {
  type: "thinking",
  thinking: "",
  signature: "skip_thought_signature_validator",
};

/** The messages of a request `from` was sent, for `to` to answer. A bare seal in them is
 *  `from`'s, which is all that tells Anthropic's from Google's: where the two differ, `to`
 *  with a bare seal of its own is handed no reasoning at all, and Google's calls come with
 *  the word that says so. */
export function handed(
  from: ProviderName | undefined,
  to: ProviderName,
  messages: Anthropic.MessageParam[],
): Anthropic.MessageParam[] {
  if (from === to || !BARE.includes(to)) return messages;
  const bare = reasoned(messages, () => undefined);
  return to === "google" ? bare.map(unsealed) : bare;
}

/** A message with `UNSEALED` ahead of the first call it makes. */
function unsealed(m: Anthropic.MessageParam): Anthropic.MessageParam {
  if (m.role !== "assistant" || typeof m.content === "string") return m;
  const call = m.content.findIndex((b) => b.type === "tool_use");
  return call < 0 ? m : { ...m, content: m.content.toSpliced(call, 0, UNSEALED) };
}

/** The seal as `name` wrote it, or nothing when another did. */
function opened(name: ProviderName, seal: string): string | undefined {
  const by = NAMED.exec(seal)?.[1];
  if (BARE.includes(name)) return by === undefined ? seal : undefined;
  return by === name ? seal.slice(name.length + 1) : undefined;
}

const seal = (name: ProviderName) => (b: Anthropic.ContentBlock): Anthropic.ContentBlock =>
  b.type === "thinking"
    ? { ...b, signature: `${name}:${b.signature}` }
    : b.type === "redacted_thinking"
    ? { ...b, data: `${name}:${b.data}` }
    : b;
