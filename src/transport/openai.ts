/**
 * transport/openai.ts — the Responses edge, for the providers that speak that API: OpenAI, and
 * Architect, an exchange that sells many makers' models behind it. One stateless, streamed
 * request per model call: responses.ts translates it, `store: false` keeps nothing at the
 * provider, and the stream's last event carries the response whole, so nothing is assembled
 * here.
 *
 * Deltas reach the Stream as they arrive: an answer's text as `text`, a reasoning summary (or
 * the reasoning itself, where a model shows it) as `thinking`, a call's arguments as `tool`.
 * The turn's interrupt aborts the underlying fetch.
 */

import type Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { ModelTransport } from "../mu.ts";
import { type Dialect, type Response, statusOf, toMessage, toRequest } from "./responses.ts";
import { failure } from "./steps.ts";

export const OPENAI_DIALECT: Dialect = {
  phases: true,
  noneKeepsTools: true,
  fileUrls: true,
  clear: false,
};
export const ARCHITECT_DIALECT: Dialect = {
  phases: false,
  noneKeepsTools: false,
  fileUrls: false,
  clear: true,
};

const ARCHITECT_URL = "https://router.inference.architect.co/v1";

/** Wrap a client as a `ModelTransport`. */
export function responsesTransport(client: OpenAI, dialect: Dialect): ModelTransport {
  return async (params, emit, meta, signal) => {
    const names = new Map<number, string>(); // output index → the tool its arguments are for
    let ended: Response | undefined;
    try {
      const stream = await client.responses.create(
        { ...toRequest(params, dialect, meta), stream: true, store: false },
        signal ? { signal } : undefined,
      );
      for await (const ev of stream) {
        switch (ev.type) {
          case "response.output_item.added":
            if (ev.item.type === "function_call") names.set(ev.output_index, ev.item.name);
            break;
          case "response.output_text.delta":
          case "response.refusal.delta":
            emit?.({ kind: "text", text: ev.delta });
            break;
          case "response.reasoning_summary_part.added":
            if (ev.summary_index > 0) emit?.({ kind: "thinking", text: "\n\n" });
            break;
          case "response.reasoning_summary_text.delta":
          case "response.reasoning_text.delta":
            emit?.({ kind: "thinking", text: ev.delta });
            break;
          case "response.function_call_arguments.delta":
            emit?.({ kind: "tool", name: names.get(ev.output_index), text: ev.delta });
            break;
          case "response.completed":
          case "response.incomplete":
          case "response.failed":
            ended = ev.response;
            break;
        }
      }
    } catch (err) {
      const e = explained(err, params.messages);
      emit?.({ kind: "error", text: e instanceof Error ? e.message : String(e) });
      throw e;
    }
    // the SDK ends an aborted stream as it ends a finished one
    signal?.throwIfAborted();
    // no status: a stream cut before its last event is a dropped connection, which nu retries
    if (!ended) throw new Error("the response stream ended before the response did");
    for (const t of ended.input_transformations ?? []) {
      console.error(
        `[${new URL(client.baseURL).host}] turn ${
          meta?.turn_id ?? "?"
        }: reasoning ${t.action} (${t.reason})`,
      );
    }
    return toMessage(ended);
  };
}

/** A failure as nu reads one. An error the stream told carries a code and no status, which
 *  would pass for weather; a file the provider could not read is named by its place. */
export function explained(err: unknown, messages: Anthropic.MessageParam[]): unknown {
  if (!(err instanceof OpenAI.APIError)) return err;
  if (err.status === undefined) return err.code ? failure(err.message, statusOf(err.code)) : err;
  const at = err.status === 400 ? unread(err, messages) : undefined;
  return at ? failure(`${at}.source: ${err.message}`, err.status) : err;
}

/** The place of the file a refusal is about, as nu reads one (nu.ts `refusedMedia`). The API
 *  says what it could not read and never which, so it is the newest of its kind: the ones
 *  before it were read by the requests before this one. Where several came at once, nu draws
 *  the request again without the one named, and the next refusal names the one before it. */
function unread(
  err: { code?: string | null; message: string },
  messages: Anthropic.MessageParam[],
): string | undefined {
  const fetched = /error while downloading/i.test(err.message);
  const image = /input_image/.test(err.message) || /image/.test(err.code ?? "");
  const file = err.code === "invalid_file";
  if (!fetched && !image && !file) return undefined;
  const isIt = (b: Anthropic.ContentBlockParam) =>
    (b.type === "image" || b.type === "document") &&
    (fetched ? b.source.type === "url" : b.type === (image ? "image" : "document"));
  for (let i = messages.length - 1; i >= 0; i--) {
    const { content } = messages[i];
    if (typeof content === "string") continue;
    for (let j = content.length - 1; j >= 0; j--) {
      const b = content[j];
      if (isIt(b)) return `messages.${i}.content.${j}.${b.type}`;
      if (b.type !== "tool_result" || !Array.isArray(b.content)) continue;
      const k = b.content.findLastIndex((c) => isIt(c as Anthropic.ContentBlockParam));
      if (k >= 0) return `messages.${i}.content.${j}.content.${k}.${b.content[k].type}`;
    }
  }
  return undefined;
}

/** Build OpenAI's client. An explicit key (a test's, or the vault's: `liquen connect ai`)
 *  wins; otherwise it is the environment's, `OPENAI_API_KEY`. */
export function openaiClient(apiKey?: string): OpenAI {
  return new OpenAI({ apiKey: keyOr(apiKey, "OPENAI_API_KEY", "openai") });
}

/** Build Architect's: the same client at the exchange's address, with the account facts the
 *  SDK reads from the environment for OpenAI left out of it. */
export function architectClient(apiKey?: string): OpenAI {
  return new OpenAI({
    apiKey: keyOr(apiKey, "ARCHITECT_API_KEY", "architect"),
    baseURL: ARCHITECT_URL,
    organization: null,
    project: null,
  });
}

/** Whether Architect takes the key: its model list answers anyone, and a token count asks for
 *  a key and costs nothing. */
export async function tryArchitect(client: OpenAI): Promise<void> {
  await client.post("/messages/count_tokens", {
    body: { model: "architect.auto", messages: [{ role: "user", content: "hi" }] },
  });
}

/** The key a call spends, or the refusal an org with none reads. */
export function keyOr(given: string | undefined, variable: string, provider: string): string {
  const key = given || Deno.env.get(variable);
  if (!key) {
    throw failure(`no ${provider} key: \`liquen connect ai ${provider}\`, or ${variable}`, 401);
  }
  return key;
}
