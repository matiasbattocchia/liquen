import { assert, assertEquals } from "@std/assert";
import type Anthropic from "@anthropic-ai/sdk";
import { openrouterClient, openrouterTransport, placed, toRequest } from "./openrouter.ts";
import { signed } from "./signed.ts";
import { mu } from "../mu.ts";
import type { Delta } from "../types.ts";

const notice = (text: string) =>
  ({
    type: "mid_conv_system",
    content: [{ type: "text", text }],
  }) as unknown as Anthropic.ContentBlockParam;
const params = (
  over: Partial<Anthropic.MessageCreateParamsNonStreaming> = {},
): Anthropic.MessageCreateParamsNonStreaming => ({
  model: "deepseek/deepseek-v4.1-flash",
  max_tokens: 100,
  messages: [{ role: "user", content: "hi" }],
  ...over,
});

Deno.test("toRequest: a notice is a system message after the one it closed, and each message knows its source", () => {
  const { request, from } = toRequest(params({
    messages: [
      { role: "user", content: [{ type: "text", text: "a" }, notice("n1")] },
      { role: "assistant", content: "b" },
      { role: "user", content: [notice("n2")] },
    ],
  }));
  assertEquals(request.messages as unknown[], [
    { role: "user", content: [{ type: "text", text: "a" }] },
    { role: "system", content: [{ type: "text", text: "n1" }] },
    { role: "assistant", content: "b" },
    { role: "system", content: [{ type: "text", text: "n2" }] },
  ]);
  assertEquals(from, [0, 0, 1, 2]);
});

Deno.test("toRequest: Claude alone is told what a mismatched block does", () => {
  const thinking = { type: "adaptive" as const, display: "summarized" as const };
  const asked = (model: string) => toRequest(params({ model, thinking })).request.thinking;
  assertEquals(asked("deepseek/deepseek-v4.1-flash"), thinking);
  assertEquals(asked("anthropic/claude-haiku-5.5") as unknown, {
    ...thinking,
    block_binding: { prefix_mismatch_behavior: "drop_block" },
  });
});

Deno.test("toRequest: a request that abstains offers its tools with no choice", () => {
  const tools = [{ name: "t", input_schema: { type: "object" as const } }];
  const none = params({ tools, tool_choice: { type: "none" } });
  assertEquals(toRequest(none).request.tool_choice, { type: "none" });
  const abstains = toRequest(none, { abstain: true }).request;
  assertEquals("tool_choice" in abstains, false);
  assertEquals(abstains.tools?.length, 1);
});

Deno.test("placed: a refusal names the message as the harness drew it", () => {
  const err = Object.assign(new Error("400 messages.3.content.0.image.source: bad"), {
    status: 400,
  });
  const said = placed(err, [0, 0, 1, 2]) as Error & { status: number };
  assertEquals(said.message, "400 messages.2.content.0.image.source: bad");
  assertEquals(said.status, 400);
  const other = Object.assign(new Error("overloaded"), { status: 529 });
  assertEquals(placed(other, [0]), other);
});

Deno.test("the key goes as a bearer token, and Anthropic's own stays home", async () => {
  const had = Deno.env.get("ANTHROPIC_API_KEY");
  Deno.env.set("ANTHROPIC_API_KEY", "sk-ant-other");
  try {
    const client = openrouterClient("sk-or-1");
    const { req } = await client.buildRequest({ method: "get", path: "/v1/key" });
    const headers = new Headers(req.headers);
    assertEquals(headers.get("authorization"), "Bearer sk-or-1");
    assertEquals(headers.get("x-api-key"), null);
  } finally {
    if (had) Deno.env.set("ANTHROPIC_API_KEY", had);
    else Deno.env.delete("ANTHROPIC_API_KEY");
  }
});

// Skipped unless OPENROUTER_API_KEY is set (`deno task smoke`): a tool cycle replayed as render
// does, on a maker that is not Anthropic.
Deno.test({
  name: "smoke: a tool cycle replays on openrouter, a notice and the reasoning with it",
  ignore: !Deno.env.get("OPENROUTER_API_KEY"),
  fn: async () => {
    const transport = signed("openrouter", openrouterTransport(openrouterClient()));
    const deltas: Delta[] = [];
    const shared = {
      model: "deepseek/deepseek-v4.1-flash",
      maxTokens: 1024,
      system: [{ type: "text" as const, text: "Use get_time to answer time questions." }],
      tools: [{
        name: "get_time",
        description: "Returns the current time.",
        input_schema: { type: "object" as const, properties: {}, required: [] },
      }],
      effort: "low" as const,
    };
    const ask: Anthropic.MessageParam = { role: "user", content: "What time is it?" };
    const first = await mu({ ...shared, messages: [ask] }, transport);
    assert(first.ok, JSON.stringify(first));
    if (!first.ok) return;
    assertEquals(first.stop, "tool_use");

    const ID = "01890000-0000-7000-8000-00000000abcd";
    const replayed = first.emissions.flatMap((e): Anthropic.ContentBlockParam[] => {
      if (e.kind === "thinking") {
        return [{ type: "thinking", thinking: e.thinking, signature: e.signature! }];
      }
      if (e.kind === "redacted_thinking") return [{ type: "redacted_thinking", data: e.data }];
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
            notice("End your answer with the word heron."),
          ],
        }],
      },
      transport,
      (d) => deltas.push(d),
    );
    assert(second.ok, JSON.stringify(second));
    if (!second.ok) return;
    const answer = second.emissions.find((e) => e.kind === "assistant");
    assert(answer?.kind === "assistant" && /(14|2):30/.test(answer.text), JSON.stringify(answer));
    assert(/heron/i.test(answer.text), "the notice was read");
    assert(deltas.some((d) => d.kind === "text"), "the answer streamed");
  },
});
