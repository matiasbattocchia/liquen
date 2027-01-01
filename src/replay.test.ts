import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import type Anthropic from "@anthropic-ai/sdk";
import type { ProviderName } from "./config.ts";
import type { Emission, ModelTransport } from "./mu.ts";
import { seekRequest } from "./export.ts";
import { rebuilt } from "./rebuilt.ts";
import { shortId } from "./render.ts";
import { parseReplayArgs, replayed } from "./replay.ts";
import { anthropicClient, anthropicTransport } from "./transport/anthropic.ts";
import { googleClient, googleTransport } from "./transport/google.ts";
import { providerOf } from "./transport/mod.ts";
import { openFileDocs } from "./store/docs.ts";
import { openLog } from "./store/log.ts";
import { filled, type KeptRequest } from "./store/requests.ts";
import { bringSystemDocs, onFiles, seedOrg } from "./store/seed.ts";
import { uriOf } from "./store/storage.ts";
import { canned, members, scripted } from "./testing.ts";
import { kept } from "./transport/kept.ts";
import type { Draft, Part } from "./types.ts";
import { type AgentConfig, xi } from "./xi.ts";

const CONFIG: AgentConfig = {
  agentId: "a1",
  sessionId: "mind",
  model: "claude-x",
  maxTokens: 1024,
  gate: () => "allow",
  digestAfterMessages: 1,
  sleepHours: null,
  retryDelaysMs: [],
};
const MIND = {
  service: "local",
  connection_address: "default",
  conversation: { address: "mind@a1" },
};
const PNG = uriOf("media/plan.png");
const load = (uri: string) =>
  Promise.resolve(uri === PNG ? { media_type: "image/png", data: "UE5H" } : null);

const said = (text: string, over: Record<string, unknown> = {}, ...more: Part[]): Draft =>
  ({
    ts: new Date().toISOString(),
    type: "message",
    envelope: { ...MIND, sender: { address: "ana", name: "Ana" } },
    parts: [{ type: "text", kind: "text", text }, ...more],
    ...over,
  }) as unknown as Draft;

const wrote = (text: string): Draft =>
  said(text, {
    envelope: {
      service: "whatsapp",
      connection_address: "549110",
      conversation: { address: "facu", name: "Facu", kind: "direct" },
      sender: { address: "facu", name: "Facu" },
    },
  });

/** A provider itself, in a script's place. */
interface Live {
  provider: ProviderName;
  model: string;
  transport: ModelTransport;
}

/** One agent, invoked by hand: each look runs on whatever the log holds by then. */
async function bench(
  script: (Anthropic.Message | Error)[] | Live,
  fn: (b: {
    log: Awaited<ReturnType<typeof openLog>>;
    look: () => Promise<unknown>;
    edit: (name: string, text: string) => Promise<void>;
    requests: () => Promise<KeptRequest[]>;
  }) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  const root = `${dir}/docs`;
  await seedOrg(onFiles(root));
  await bringSystemDocs(onFiles(root));
  const log = await openLog(dir);
  await members(log, "a1");
  await log.upsertConnections([{ service: "whatsapp", address: "549110", agentId: "a1" }]);
  await log.upsertMemberships([{
    service: "local",
    connection: "default",
    conversation: "mind@a1",
    agentId: "a1",
    sessionId: "mind",
  }]);
  const ids: string[] = [];
  const live = Array.isArray(script) ? undefined : script;
  const transport = kept(Array.isArray(script) ? scripted(script).transport : script.transport, {
    keepRequest: async (r) => {
      const id = await log.keepRequest(r);
      ids.push(id);
      return id;
    },
    answerRequest: log.answerRequest,
  }, { agentId: "a1", ...(live ? { provider: live.provider } : {}) });
  const echo = {
    spec: { name: "echo", input_schema: { type: "object" as const } },
    execute: (input: unknown) => Promise.resolve({ echoed: input } as never),
  };
  const edit = (name: string, text: string) => Deno.writeTextFile(`${root}/${name}`, text);
  await edit("system/tools/echo.md", "---\nkind: tool\n---\n\nechoes its input\n");
  const ports = { log, docs: openFileDocs(root), transport, exec: { echo }, media: load };
  try {
    await fn({
      log,
      look: () => xi(live ? { ...CONFIG, model: live.model, maxTokens: 8192 } : CONFIG, ports),
      edit,
      requests: async () => await Promise.all(ids.map(async (id) => (await log.keptRequest(id))!)),
    });
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
}

const always = (words: string) => `---\nkind: instruction\nload: always\n---\n\n${words}\n`;
const ok = (...emissions: Emission[]) =>
  canned(emissions, emissions.at(-1)?.kind === "tool_use" ? "tool_use" : "end_turn");

Deno.test("rebuilt: a step is drawn again under the instructions and the tools it had, whatever changed or landed since: an edit mid-session, a picture, a tool loop, a checkpoint", async () => {
  await bench([
    ok({ kind: "assistant", text: "hola" }),
    ok(
      { kind: "thinking", thinking: "look", signature: "sig" },
      { kind: "tool_use", name: "echo", input: { v: 1 } },
    ),
    ok({ kind: "assistant", text: "listo" }),
    ok({ kind: "assistant", text: "sigo" }),
  ], async ({ log, look, edit, requests }) => {
    await log.publish(said("hola"));
    await look();
    await edit("shared/instructions.md", always("Always answer in verse."));
    await log.publish(wrote("mirá esto"));
    const plan: Part = {
      type: "file",
      kind: "image",
      file: { mime_type: "image/png", uri: PNG, name: "plan.png", size: 3 },
    };
    await log.publish(said("el plano", {}, plan));
    await look(); // calls echo
    await look(); // runs it
    await look(); // answers
    const [first] = await log.read({ limit: 1_000 });
    const [last] = await log.read({ limit: 1 });
    await log.publish({
      ts: new Date().toISOString(),
      type: "summary",
      agent: { id: "a1", session_id: "mind" },
      envelope: MIND,
      payload: { covers: [first.id, last.id] },
      parts: [{ type: "text", kind: "text", text: "Ana sent a plan." }],
    } as unknown as Draft);
    await log.publish(said("¿y ahora?"));
    await look();

    // what the steps never read: new lines, new instructions, new words for a tool
    await log.publish(wrote("llegó tarde"));
    await edit("shared/instructions.md", always("Never answer in verse."));
    await edit("system/tools/echo.md", "---\nkind: tool\n---\n\nsays it back\n");

    const all = await requests();
    assertEquals(all.map((r) => r.kind), ["think", "think", "think", "think"]);
    const drawn = [];
    for (const r of all) {
      const again = JSON.stringify(await rebuilt(log, r, load));
      assertEquals(again, JSON.stringify(await filled(r.params, load)));
      drawn.push(again);
    }
    // each went through what it is here for
    assert(!drawn[0].includes("Always answer in verse."));
    assertStringIncludes(drawn[1], "Always answer in verse.");
    assertStringIncludes(drawn[1], "UE5H");
    assertStringIncludes(drawn[2], "sig");
    assertStringIncludes(drawn[3], "Ana sent a plan.");
    assert(!drawn.join().includes("Never answer in verse."));
    assert(!drawn.join().includes("llegó tarde"));
  });
});

Deno.test("rebuilt: a step whose first instructions were never logged, and a request that is no think, are refused by name", async () => {
  await bench([new Error("model said no")], async ({ log, look, requests }) => {
    await log.publish(said("hola"));
    await look();
    const [failed] = await requests();
    assertEquals(failed.answer, { error: "model said no" });
    await assertRejects(() => rebuilt(log, failed, load), Error, "were not logged");
    await assertRejects(
      () => rebuilt(log, { ...failed, kind: "checkpoint" }, load),
      Error,
      "replayed as it was sent",
    );
  });
});

Deno.test("seekRequest: a request is found by its id, its step, a call the step made, a handle, or last; a turn is its first step", async () => {
  await bench([
    ok({ kind: "tool_use", name: "echo", input: { v: 1 } }),
    ok({ kind: "assistant", text: "listo" }),
  ], async ({ log, look, requests }) => {
    await log.publish(said("dale"));
    await look();
    await look();
    await look();
    const [first, last] = await requests();
    const [call] = await log.read({ types: ["tool_use"] });
    const ref = { agentId: "a1", id: "mind" };
    const found = async (key: string) => (await seekRequest(log, ref, key)).id;
    assertEquals(await found(first.id), first.id);
    assertEquals(await found(first.turn_id!), first.id);
    assertEquals(await found(call.id), first.id);
    assertEquals(await found(shortId(last.turn_id!)), last.id);
    assertEquals(await found("last"), last.id);
    const [opener] = await log.read({ types: ["message"], limit: 10 });
    assertEquals(await found(opener.id), first.id);
    await assertRejects(() => found("ffffff"), Error, 'no request, step or call "ffffff"');
  });
});

Deno.test("replayed: the request goes as it was sent, or drawn again, to the model named, with the reasoning that is not its provider's left out", async () => {
  await bench([
    ok(
      { kind: "thinking", thinking: "look", signature: "c2ln" },
      { kind: "tool_use", name: "echo", input: { v: 1 } },
    ),
    ok({ kind: "assistant", text: "listo" }),
  ], async ({ log, look, requests }) => {
    await log.publish(said("dale"));
    await look();
    await look();
    await look();
    const last = { ...(await requests())[1], provider: "anthropic" as const };
    const sent: [Anthropic.MessageCreateParamsNonStreaming, unknown][] = [];
    const message = ok({ kind: "assistant", text: "otra cosa" });
    const ask = (to: Omit<Parameters<typeof replayed>[1], "provider">, provider = "anthropic") =>
      replayed(last, { ...to, provider: providerOf(provider) }, {
        log,
        load,
        transport: (params, _emit, meta) => {
          sent.push([params, meta]);
          return Promise.resolve(message);
        },
      });
    assertEquals(await ask({}), message);
    assertEquals(sent[0], [last.params, { kind: "replay" }]);
    await ask({ rebuild: true, model: "claude-y", effort: "low" });
    assertEquals(sent[1][0], {
      ...last.params,
      model: "claude-y",
      output_config: { effort: "low" },
    });
    await ask({ model: "gemini-4" }, "google");
    assert(JSON.stringify(sent[0][0]).includes("c2ln"));
    assert(!JSON.stringify(sent[2][0]).includes("c2ln"));
    assertStringIncludes(JSON.stringify(sent[2][0]), '"tool_use"');
    await assertRejects(() => ask({}, "google"), Error, "is not a google model");
    assertEquals(sent.length, 3);
    // nothing of it reached the log
    assertEquals((await log.read({ types: ["message"] })).length, 2);
  });
});

// Real calls, a few cents of them, skipped unless both keys are set: `deno task smoke`. An
// agent runs a tool on one provider, and each of its steps is then answered by the other, as
// it was sent and drawn again: the step that opens the turn, and the one amid its tool cycle.
const LIVE: Record<"anthropic" | "google", Live & { key: string }> = {
  anthropic: {
    provider: "anthropic",
    model: "claude-sonnet-5",
    key: "ANTHROPIC_API_KEY",
    transport: (...call) => anthropicTransport(anthropicClient())(...call),
  },
  google: {
    provider: "google",
    model: Deno.env.get("GEMINI_SMOKE_MODEL") ?? "gemini-3.5-flash",
    key: "GEMINI_API_KEY",
    transport: (...call) => googleTransport(googleClient())(...call),
  },
};
for (const [from, to] of [[LIVE.google, LIVE.anthropic], [LIVE.anthropic, LIVE.google]]) {
  Deno.test({
    name: `smoke: a turn of ${from.provider}'s, each step answered by ${to.provider}`,
    ignore: !Deno.env.get(from.key) || !Deno.env.get(to.key),
    fn: () =>
      bench(from, async ({ log, look, requests }) => {
        await log.publish(said("Call the echo tool once with v = 7, then tell me what it said."));
        for (let i = 0; i < 4; i++) await look();
        const steps = await requests();
        assert(steps.length >= 2, `expected a tool cycle, got ${steps.length} step(s)`);
        const cycle = JSON.stringify(steps[1].params.messages);
        assertStringIncludes(cycle, '"tool_use"');
        assertStringIncludes(cycle, '"tool_result"');
        const refused: string[] = [];
        for (const [i, step] of steps.slice(0, 2).entries()) {
          for (const rebuild of [false, true]) {
            const { content, stop_reason } = await replayed(
              step,
              { provider: providerOf(to.provider), model: to.model, rebuild },
              { log, load, transport: to.transport },
            ).catch((err: Error) => ({ content: [], stop_reason: err.message }));
            const answered = content.some((b) => b.type === "text" || b.type === "tool_use");
            if (!answered) {
              refused.push(`step ${i + 1}, ${rebuild ? "drawn again" : "as sent"}: ${stop_reason}`);
            }
          }
        }
        assertEquals(refused, []);
      }),
  });
}

Deno.test("liquen replay: what it takes, and what it refuses", () => {
  assertEquals(
    parseReplayArgs(["3f2a1b", "--model", "claude-y", "--effort", "low", "--rebuild", "--json"]),
    { key: "3f2a1b", model: "claude-y", effort: "low", rebuild: true, json: true },
  );
  assertThrows(() => parseReplayArgs(["--model", "claude-y"]), Error, "which step?");
  assertThrows(() => parseReplayArgs(["a", "--model"]), Error, "--model needs a value");
  assertThrows(() => parseReplayArgs(["a", "--effort", "huge"]), Error, "--effort is one of");
  assertThrows(() => parseReplayArgs(["a", "b"]), Error, "unknown argument b");
});
