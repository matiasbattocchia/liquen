import { assertEquals } from "@std/assert";
import type Anthropic from "@anthropic-ai/sdk";
import { handed, own, signed } from "./signed.ts";
import type { ModelTransport } from "../mu.ts";

const thought = (signature: string): Anthropic.ThinkingBlockParam => ({
  type: "thinking",
  thinking: "hm",
  signature,
});
const ok: Anthropic.TextBlockParam = { type: "text", text: "ok" };

Deno.test("own: a request carries its provider's reasoning, unsealed, and nobody else's", () => {
  const messages: Anthropic.MessageParam[] = [{
    role: "assistant",
    content: [
      thought("c2lnLWE="), // Anthropic's or Google's: no name
      thought("openai:Z0FB"),
      thought("openrouter:openai:gAAAA"), // what the provider sealed may itself name a maker
      { type: "redacted_thinking", data: "openrouter:openrouter.reasoning:x" },
      ok,
    ],
  }];
  const kept = (name: Parameters<typeof own>[0]) => own(name, messages)[0].content;
  assertEquals(kept("anthropic"), [thought("c2lnLWE="), ok]);
  assertEquals(kept("openai"), [thought("Z0FB"), ok]);
  assertEquals(kept("architect"), [ok]);
  assertEquals(kept("openrouter"), [
    thought("openai:gAAAA"),
    { type: "redacted_thinking", data: "openrouter.reasoning:x" },
    ok,
  ]);
});

Deno.test("own: a message of another's reasoning alone goes with it; the rest stand", () => {
  const said: Anthropic.MessageParam = { role: "assistant", content: "ok" };
  const ask: Anthropic.MessageParam = { role: "user", content: "hi" };
  assertEquals(
    own("openai", [ask, { role: "assistant", content: [thought("c2ln")] }, said]),
    [ask, said],
  );
});

Deno.test("handed: a request sent to one bare-sealed provider reaches the other without reasoning; to its own, or to a named one, it goes as it is", () => {
  const messages: Anthropic.MessageParam[] = [
    { role: "assistant", content: [thought("c2ln"), thought("openai:Z0FB"), ok] },
  ];
  const bare = [{ role: "assistant", content: [ok] }] as Anthropic.MessageParam[];
  assertEquals(handed("google", "anthropic", messages), bare);
  assertEquals(handed("anthropic", "google", messages), bare);
  assertEquals(handed("openai", "google", messages), bare);
  assertEquals(handed("anthropic", "anthropic", messages), messages);
  assertEquals(handed("anthropic", "openai", messages), messages); // `own` picks its own there
});

Deno.test("signed: an answer's reasoning is sealed in its provider's name, a bare one's left as it is", async () => {
  const answers: ModelTransport = () =>
    Promise.resolve({ content: [thought("x"), ok] } as unknown as Anthropic.Message);
  const request = { model: "m", max_tokens: 1, messages: [] };
  assertEquals(
    (await signed("architect", answers)(request)).content as unknown[],
    [thought("architect:x"), ok],
  );
  assertEquals(
    (await signed("anthropic", answers)(request)).content as unknown[],
    [thought("x"), ok],
  );
});
