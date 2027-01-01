import { assert, assertEquals, assertThrows } from "@std/assert";
import type Anthropic from "@anthropic-ai/sdk";
import { ARCHITECT_DIALECT, OPENAI_DIALECT } from "./openai.ts";
import { type Response, toMessage, toRequest } from "./responses.ts";
import { retryable } from "../mu.ts";

const params = (
  over: Partial<Anthropic.MessageCreateParamsNonStreaming> = {},
): Anthropic.MessageCreateParamsNonStreaming => ({
  model: "gpt-6-luna",
  max_tokens: 512,
  messages: [{ role: "user", content: "hi" }],
  ...over,
});
const TOOL = { name: "t", description: "d", input_schema: { type: "object" as const } };

Deno.test("toRequest: the system blocks open the input as a developer message, unmarked", () => {
  const r = toRequest(
    params({
      system: [
        { type: "text", text: "A" },
        { type: "text", text: "B", cache_control: { type: "ephemeral", ttl: "1h" } },
      ],
    }),
    OPENAI_DIALECT,
  );
  assertEquals(r.input, [
    {
      role: "developer",
      content: [{ type: "input_text", text: "A" }, { type: "input_text", text: "B" }],
    },
    { role: "user", content: [{ type: "input_text", text: "hi" }] },
  ]);
  assertEquals("instructions" in r, false);
});

Deno.test("toRequest: tools, output cap, effort and the shape of an answer take the wire's names", () => {
  const schema = { type: "object", properties: {} };
  const r = toRequest(
    params({
      tools: [TOOL],
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "low", format: { type: "json_schema", schema } },
    }),
    OPENAI_DIALECT,
  );
  assertEquals(r.tools, [{
    type: "function",
    name: "t",
    description: "d",
    parameters: { type: "object" },
    strict: false,
  }]);
  assertEquals(r.max_output_tokens, 512);
  assertEquals(r.reasoning, { effort: "low", summary: "auto" });
  assertEquals(r.text, { format: { type: "json_schema", name: "answer", schema, strict: true } });
  const bare = toRequest(params(), OPENAI_DIALECT);
  for (const k of ["tools", "reasoning", "text", "tool_choice"]) assertEquals(k in bare, false);
});

Deno.test("toRequest: a request that abstains keeps its tools in the prompt, on either dialect", () => {
  const none = params({ tools: [TOOL], tool_choice: { type: "none" } });
  const choice = (d: typeof OPENAI_DIALECT, abstain?: boolean) =>
    toRequest(none, d, abstain ? { abstain } : undefined).tool_choice;
  assertEquals(choice(OPENAI_DIALECT, true), "none");
  assertEquals(choice(ARCHITECT_DIALECT, true), undefined); // `none` would take them out
  assertEquals(choice(ARCHITECT_DIALECT), "none");
});

Deno.test("toRequest: an assistant message becomes an item per block, its last words the answer", () => {
  const messages: Anthropic.MessageParam[] = [{
    role: "assistant",
    content: [
      { type: "thinking", thinking: "a summary", signature: "sealed" },
      { type: "text", text: "on it" },
      { type: "tool_use", id: "call_7", name: "bash", input: { cmd: "ls" } },
    ],
  }, {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "call_7", content: "ok" }],
  }, {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
  }];
  assertEquals(toRequest(params({ messages }), OPENAI_DIALECT).input as unknown[], [
    {
      type: "reasoning",
      summary: [{ type: "summary_text", text: "a summary" }],
      encrypted_content: "sealed",
    },
    {
      role: "assistant",
      content: [{ type: "output_text", text: "on it" }],
      phase: "commentary",
    },
    { type: "function_call", call_id: "call_7", name: "bash", arguments: '{"cmd":"ls"}' },
    { type: "function_call_output", call_id: "call_7", output: "ok" },
    {
      role: "assistant",
      content: [{ type: "output_text", text: "done" }],
      phase: "final_answer",
    },
  ]);
  const [, said] = toRequest(params({ messages }), ARCHITECT_DIALECT).input;
  assertEquals("phase" in said, false);
});

Deno.test("toRequest: reasoning with no seal goes back in the clear, or not at all", () => {
  const messages: Anthropic.MessageParam[] = [{
    role: "assistant",
    content: [{ type: "thinking", thinking: "hm", signature: "" }, { type: "text", text: "ok" }],
  }];
  assertEquals(toRequest(params({ messages }), OPENAI_DIALECT).input.length, 1);
  assertEquals(toRequest(params({ messages }), ARCHITECT_DIALECT).input[0] as unknown, {
    type: "reasoning",
    summary: [],
    content: [{ type: "reasoning_text", text: "hm" }],
  });
});

Deno.test("toRequest: a user message folds runs of blocks, results and notices items of their own", () => {
  const messages: Anthropic.MessageParam[] = [{
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: "call_1",
        is_error: true,
        content: [
          { type: "text", text: "boom" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
        ],
      },
      { type: "tool_result", tool_use_id: "call_2" },
      { type: "text", text: "<conv>…</conv>" },
      { type: "image", source: { type: "url", url: "https://x/y.png" } },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "CC" } },
      { type: "document", source: { type: "url", url: "https://x/y.pdf" } },
      { type: "mid_conv_system", content: [{ type: "text", text: "now: 12:00" }] },
    ],
  }];
  const input = toRequest(params({ messages }), OPENAI_DIALECT).input as unknown[];
  assertEquals(input, [
    {
      type: "function_call_output",
      call_id: "call_1",
      output: [
        { type: "input_text", text: "boom" },
        { type: "input_image", detail: "auto", image_url: "data:image/png;base64,AAAA" },
      ],
    },
    { type: "function_call_output", call_id: "call_2", output: "" },
    {
      role: "user",
      content: [
        { type: "input_text", text: "<conv>…</conv>" },
        { type: "input_image", detail: "auto", image_url: "https://x/y.png" },
        {
          type: "input_file",
          filename: "document.pdf",
          file_data: "data:application/pdf;base64,CC",
        },
        { type: "input_file", file_url: "https://x/y.pdf" },
      ],
    },
    { role: "developer", content: [{ type: "input_text", text: "now: 12:00" }] },
  ]);
  const clear = toRequest(params({ messages }), ARCHITECT_DIALECT).input[2] as {
    content: unknown[];
  };
  assertEquals(clear.content[3], {
    type: "input_text",
    text: '<document src="https://x/y.pdf"/>',
  });
});

const response = (over: Record<string, unknown>): Response => ({
  id: "resp_1",
  model: "gpt-6-luna",
  status: "completed",
  output: [],
  ...over,
} as unknown as Response);
const said = (...content: unknown[]) => ({ type: "message", role: "assistant", content });
const text = (t: string) => ({ type: "output_text", text: t });
const call = (args: string) => ({
  type: "function_call",
  call_id: "call_1",
  name: "bash",
  arguments: args,
});

Deno.test("toMessage: reasoning, words and calls become blocks, and the usage is counted apart", () => {
  const m = toMessage(response({
    output: [
      {
        type: "reasoning",
        summary: [{ type: "summary_text", text: "a" }, { type: "summary_text", text: "b" }],
        encrypted_content: "sealed",
      },
      { type: "web_search_call" },
      said(text("on "), text("it")),
      call('{"cmd":"ls"}'),
    ],
    usage: {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 60, cache_write_tokens: 30 },
      output_tokens: 7,
    },
  }));
  assertEquals(m.content as unknown[], [
    { type: "thinking", thinking: "a\n\nb", signature: "sealed" },
    { type: "text", text: "on it", citations: null },
    { type: "tool_use", id: "call_1", name: "bash", input: { cmd: "ls" } },
  ]);
  assertEquals(m.stop_reason, "tool_use");
  assertEquals(m.usage as unknown, {
    input_tokens: 10,
    output_tokens: 7,
    cache_read_input_tokens: 60,
    cache_creation_input_tokens: 30,
  });
});

Deno.test("toMessage: reasoning told in the clear is thinking with no seal", () => {
  const m = toMessage(response({
    output: [
      { type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "hm" }] },
      { type: "reasoning", summary: [] },
      said(text("ok")),
    ],
  }));
  assertEquals(m.content.map((b) => b.type), ["thinking", "text"]);
  assertEquals((m.content[0] as Anthropic.ThinkingBlock).signature, "");
});

Deno.test("toMessage: each ending is a stop reason mu knows", () => {
  const stop = (over: Record<string, unknown>) => toMessage(response(over)).stop_reason;
  const cut = (reason: string) => ({ status: "incomplete", incomplete_details: { reason } });
  assertEquals(stop({ output: [said(text("ok"))] }), "end_turn");
  assertEquals(stop({ output: [said({ type: "refusal", refusal: "no" })] }), "refusal");
  assertEquals(stop(cut("max_output_tokens")), "max_tokens");
  assertEquals(stop(cut("content_filter")), "refusal");
});

Deno.test("toMessage: arguments the ceiling cut are nu's to drop; broken ones are a call to make again", () => {
  const cut = toMessage(response({
    status: "incomplete",
    incomplete_details: { reason: "max_output_tokens" },
    output: [call('{"cmd":"l')],
  }));
  assertEquals(cut.stop_reason, "max_tokens");
  assertEquals((cut.content[0] as Anthropic.ToolUseBlock).input, {});
  const err = assertThrows(() => toMessage(response({ output: [call('{"cmd":"l')] })), Error);
  assert(retryable((err as Error & { status: number }).status));
});

Deno.test("toMessage: a failed response throws, weather told from the request's own fault", () => {
  const status = (code: string) => {
    const r = response({ status: "failed", error: { code, message: "m" } });
    return (assertThrows(() => toMessage(r), Error, "m") as Error & { status: number }).status;
  };
  assert(retryable(status("server_error")));
  assert(retryable(status("rate_limit_exceeded")));
  assert(!retryable(status("invalid_prompt")));
});
