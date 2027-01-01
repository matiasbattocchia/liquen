import { assert, assertEquals, assertRejects } from "@std/assert";
import type Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import {
  ARCHITECT_DIALECT,
  architectClient,
  OPENAI_DIALECT,
  openaiClient,
  responsesTransport,
} from "./openai.ts";
import { signed } from "./signed.ts";
import { mu, retryable } from "../mu.ts";
import { refusedMedia } from "../nu.ts";
import type { Delta } from "../types.ts";

const REQUEST = {
  model: "gpt-6-luna",
  max_tokens: 100,
  messages: [{ role: "user" as const, content: "hi" }],
};

type Wire = (body: Record<string, unknown>, signal?: AbortSignal | null) => Response;

/** The SDK over a scripted wire: what is under test is the edge and the SDK's own reading. */
const over = (wire: Wire) =>
  responsesTransport(
    new OpenAI({
      apiKey: "k",
      maxRetries: 0,
      fetch: (_url, init) => Promise.resolve(wire(JSON.parse(String(init?.body)), init?.signal)),
    }),
    OPENAI_DIALECT,
  );
const sse = (...events: { type: string }[]) =>
  new Response(
    events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
const refused = (status: number, error: Record<string, unknown>) =>
  Response.json({ error }, { status });
const ended = (output: unknown[] = []) => ({
  type: "response.completed",
  response: { id: "r", model: "m", status: "completed", output },
});

Deno.test("a request is stateless and streamed, and its deltas reach the Stream as they come", async () => {
  let asked: Record<string, unknown> = {};
  const seen: Delta[] = [];
  const message = await over((body) => {
    asked = body;
    return sse(
      { type: "response.reasoning_summary_part.added", summary_index: 0 } as { type: string },
      { type: "response.reasoning_summary_text.delta", delta: "a" } as { type: string },
      { type: "response.reasoning_summary_part.added", summary_index: 1 } as { type: string },
      { type: "response.reasoning_summary_text.delta", delta: "b" } as { type: string },
      { type: "response.output_text.delta", delta: "on it" } as { type: string },
      {
        type: "response.output_item.added",
        output_index: 2,
        item: { type: "function_call", name: "bash" },
      } as { type: string },
      { type: "response.function_call_arguments.delta", output_index: 2, delta: "{}" } as {
        type: string;
      },
      ended([{ type: "message", content: [{ type: "output_text", text: "on it" }] }]),
    );
  })(REQUEST, (d) => seen.push(d));
  assertEquals([asked.stream, asked.store], [true, false]);
  assertEquals(seen, [
    { kind: "thinking", text: "a" },
    { kind: "thinking", text: "\n\n" },
    { kind: "thinking", text: "b" },
    { kind: "text", text: "on it" },
    { kind: "tool", name: "bash", text: "{}" },
  ]);
  assertEquals(message.stop_reason, "end_turn");
});

/** The status nu would classify a failure on. */
const failing = async (wire: Wire, request: Parameters<typeof mu>[0] | typeof REQUEST = REQUEST) =>
  await assertRejects(() => over(wire)(request as typeof REQUEST), Error) as
    & Error
    & { status?: number };

Deno.test("an error told in the stream is classified by its code, and a cut stream is weather", async () => {
  const told = (code: string) =>
    failing(() => sse({ type: "error", code, message: "m", param: null } as { type: string }));
  assert(retryable((await told("server_error")).status));
  assert(!retryable((await told("invalid_prompt")).status));
  const cut = await failing(() => sse({ type: "response.created" }));
  assertEquals(cut.status, undefined);
  assert(retryable(cut.status, cut.message));
});

Deno.test("an interrupt rejects the call, though the SDK ends its stream in silence", async () => {
  const turn = new AbortController();
  const wire: Wire = (_body, signal) =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('data: {"type":"response.created"}\n\n'));
          signal?.addEventListener("abort", () => c.error(signal.reason));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  setTimeout(() => turn.abort(), 30);
  await assertRejects(() => over(wire)(REQUEST, undefined, {}, turn.signal), DOMException);
});

Deno.test("a file the API could not read is named by its place, the newest of its kind", async () => {
  const pdf = (data: string): Anthropic.DocumentBlockParam => ({
    type: "document",
    source: { type: "base64", media_type: "application/pdf", data },
  });
  const image = (data: string): Anthropic.ImageBlockParam => ({
    type: "image",
    source: { type: "base64", media_type: "image/png", data },
  });
  const messages: Anthropic.MessageParam[] = [
    { role: "user", content: [pdf("OLD"), image("IMG")] },
    { role: "assistant", content: "ok" },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "c",
          content: [{ type: "text", text: "x" }, pdf("NEW")],
        },
        { type: "text", text: "read it" },
      ],
    },
  ];
  const media = new Map([["a", pdf("OLD")], ["b", image("IMG")], ["c", pdf("NEW")]].map((
    [uri, b],
  ) => [uri, {
    data: ((b as Anthropic.ImageBlockParam).source as { data: string }).data,
  }])) as unknown as Parameters<typeof refusedMedia>[2];
  const named = async (error: Record<string, unknown>) => {
    const err = await failing(
      () => refused(400, error),
      { ...REQUEST, messages } as typeof REQUEST,
    );
    assertEquals(err.status, 400);
    return refusedMedia(err.message, messages, media);
  };
  assertEquals(await named({ code: "invalid_file", param: "input", message: "bad pdf" }), "c");
  assertEquals(await named({ message: "input_image image_url is not a valid image" }), "b");
  // any other refusal names no file
  assertEquals(await named({ code: "context_length_exceeded", message: "too big" }), null);
});

Deno.test("an org with no key is told how to give one, and is not asked to wait", async () => {
  const had = Deno.env.get("ARCHITECT_API_KEY");
  Deno.env.delete("ARCHITECT_API_KEY");
  try {
    const err = await assertRejects(
      () => Promise.resolve().then(() => architectClient()),
      Error,
      "liquen connect ai architect",
    );
    assert(!retryable((err as Error & { status: number }).status));
  } finally {
    if (had) Deno.env.set("ARCHITECT_API_KEY", had);
  }
});

// Real round-trips, each skipped unless its provider's key is set (`deno task smoke`): a tool
// cycle replayed as render does, its reasoning sealed and its call under an id of ours.
const LIVE = [
  {
    name: "openai" as const,
    key: "OPENAI_API_KEY",
    model: "gpt-6-luna",
    edge: () => responsesTransport(openaiClient(), OPENAI_DIALECT),
  },
  {
    name: "architect" as const,
    key: "ARCHITECT_API_KEY",
    model: "deepseek-v4.1-flash",
    edge: () => responsesTransport(architectClient(), ARCHITECT_DIALECT),
  },
];
for (const { name, key, model, edge } of LIVE) {
  Deno.test({
    name: `smoke: a tool cycle replays on ${name}, deltas and usage with it`,
    ignore: !Deno.env.get(key),
    fn: async () => {
      const transport = signed(name, edge());
      const deltas: Delta[] = [];
      const shared = {
        model,
        maxTokens: 4096,
        system: [{ type: "text" as const, text: "Use get_time to answer time questions." }],
        tools: [{
          name: "get_time",
          description: "Returns the current time.",
          input_schema: { type: "object" as const, properties: {}, required: [] },
        }],
        effort: "medium" as const,
      };
      const ask: Anthropic.MessageParam = {
        role: "user",
        content: "What is 17 minutes past the current time? Work it out from the tool's answer.",
      };
      const first = await mu({ ...shared, messages: [ask] }, transport, (d) => deltas.push(d));
      assert(first.ok, JSON.stringify(first));
      if (!first.ok) return;
      assertEquals(first.stop, "tool_use");
      assert(first.usage.output_tokens > 0);

      const ID = "01890000-0000-7000-8000-00000000abcd";
      const replayed = first.emissions.flatMap((e): Anthropic.ContentBlockParam[] => {
        if (e.kind === "thinking") {
          assert(e.signature?.startsWith(`${name}:`), "the seal says whose it is");
          return [{ type: "thinking", thinking: e.thinking, signature: e.signature! }];
        }
        if (e.kind === "assistant") return [{ type: "text", text: e.text }];
        if (e.kind !== "tool_use") return [];
        return [{ type: "tool_use", id: ID, name: e.name, input: e.input as object }];
      });
      const second = await mu(
        {
          ...shared,
          messages: [ask, { role: "assistant", content: replayed }, {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: ID, content: "14:30 UTC" },
              {
                type: "mid_conv_system",
                content: [{ type: "text", text: "End your answer with the word heron." }],
              } as unknown as Anthropic.ContentBlockParam,
            ],
          }],
        },
        transport,
        (d) => deltas.push(d),
      );
      assert(second.ok, JSON.stringify(second));
      if (!second.ok) return;
      const answer = second.emissions.find((e) => e.kind === "assistant");
      assert(answer?.kind === "assistant" && /(14|2):47/.test(answer.text), JSON.stringify(answer));
      assert(/heron/i.test(answer.text), "the notice was read");
      assert(deltas.some((d) => d.kind === "text"), "the answer streamed");
    },
  });
}
