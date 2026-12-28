import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { checkpoint, nu, refusedMedia, type TurnConfig } from "./nu.ts";
import type Anthropic from "@anthropic-ai/sdk";
import type { Emission } from "./mu.ts";
import { canned } from "./testing.ts";
import { estTokens, SILENCE } from "./render.ts";
import { signedOutLine } from "./connect/health.ts";
import type { Delta, Draft, Event, MessageEvent, ThinkingEvent, ToolUseEvent } from "./types.ts";

// the checkpoint instruction every turn here reads: what a compacting window sends
const PROMPT = () => Promise.resolve("Write a checkpoint.");

const CONFIG: TurnConfig = {
  agentId: "a1",
  sessionId: "mind",
  model: "claude-x",
  maxTokens: 1024,
  retryDelaysMs: [0, 0],
};

const once = (emissions: Emission[], stop: Anthropic.StopReason = "end_turn") => () =>
  Promise.resolve(canned(emissions, stop));

/** A step's own rows, without the anchor its request ended on (written first when due). */
const rows = async (out: Promise<Draft<Event>[]>) =>
  (await out).filter((e) => e.type !== "anchor" && e.type !== "prefix");

Deno.test("nu stamps emissions: one session, one place — all of them carry the turn", async () => {
  const out = await rows(nu(
    { events: [], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
    once([
      { kind: "thinking", thinking: "hm", signature: "sig" },
      { kind: "assistant", text: "hola" },
      { kind: "tool_use", name: "echo", input: { v: 1 } },
    ], "tool_use"),
  ));

  assertEquals(out.at(-1)?.payload?.stop_reason, "tool_use"); // the outcome rides the last event
  const [th, msg, use] = out as [ThinkingEvent, MessageEvent, ToolUseEvent];
  assertEquals(th.type, "thinking");
  assertEquals(th.envelope.conversation.address, "mind@a1");
  assertEquals(th.agent, { id: "a1", session_id: "mind" });
  assertEquals(msg.envelope.conversation.address, "mind@a1");
  assertEquals(msg.payload?.turn_id, th.payload.turn_id); // one turn_id per step
  assertEquals(use.payload.turn_id, th.payload.turn_id);
  assertEquals(use.envelope.conversation.address, "mind@a1");
});

Deno.test("nu: persistent step failure → a single harness-authored error event", async () => {
  let calls = 0;
  const out = await nu(
    { events: [], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
    () => {
      calls++;
      return Promise.reject(new Error("overloaded"));
    },
  );
  assertEquals(calls, 3); // initial + 2 slow retries (SDK's fast retries live below this)

  assertEquals(out.length, 1);
  const [err] = out;
  assert(err.type === "error");
  assertEquals(err.parts[0].data, { error: "overloaded", origin: "model", failed: { tries: 3 } });
  assertEquals(err.agent, undefined); // harness-authored (§3)
});

Deno.test("nu: a failed call's error keeps the last status and how many attempts it took", async () => {
  const failing = (status: number) => () =>
    Promise.reject(Object.assign(new Error("upstream said no"), { status }));
  const run = (status: number) =>
    nu({ events: [], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG }, failing(status));
  const [busy] = await run(529);
  assert(busy.type === "error");
  assertEquals(busy.parts[0].data.failed, { status: 529, tries: 3 });
  const [refused] = await run(400); // the request's own fault: one attempt is the whole of it
  assert(refused.type === "error");
  assertEquals(refused.parts[0].data.failed, { status: 400, tries: 1 });
});

Deno.test("nu: a failed request's error names the last row it read", async () => {
  const asked: MessageEvent = {
    id: "e1",
    ts: "2026-11-02T10:00:00Z",
    type: "message",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "mind@a1" },
      sender: { address: "ana" },
    },
    parts: [{ type: "text", kind: "text", text: "¿y?" }],
  };
  const [err] = await nu(
    { events: [asked], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
    () => Promise.reject(new Error("overloaded")),
  );
  assertEquals(err.extra?.consumed, "e1");
});

Deno.test("nu: refusal surfaces as an error event alongside the emissions", async () => {
  const out = await rows(nu(
    { events: [], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
    once([{ kind: "assistant", text: "no puedo" }], "refusal"),
  ));
  assertEquals(out.length, 2);
  assertEquals(out[1].type, "error");
});

Deno.test("nu renders the window it was handed (events reach liquen)", async () => {
  const seen: string[] = [];
  const principal: Event = {
    id: "e1",
    ts: "2026-07-19T10:00:00Z",
    type: "message",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "mind@a1" },
      sender: { address: "ana", name: "Ana" },
    },
    parts: [{ type: "text", kind: "text", text: "¿todo bien?" }],
  };
  await nu(
    { events: [principal], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
    (params) => {
      seen.push(JSON.stringify(params.messages));
      return Promise.resolve(canned([{ kind: "assistant", text: "sí" }]));
    },
  );
  assert(seen[0].includes("¿todo bien?"));
});

Deno.test("nu: a sign-out names connect when the request offers that tool", async () => {
  const line = {
    ...signedOutLine(
      { service: "google", address: "ana@x.io", agentId: "a1" },
      "2026-11-14T14:02Z",
      "2026-11-01T09:00Z",
    ),
    id: "e1",
  } as Event;
  const asked = async (tools: Anthropic.Tool[]) => {
    let seen = "";
    await nu({ events: [line], docs: [], tools, compactPrompt: PROMPT, config: CONFIG }, (p) => {
      seen = JSON.stringify(p.messages);
      return Promise.resolve(canned([{ kind: "assistant", text: "ok" }]));
    });
    return seen;
  };
  const connect = { name: "connect", input_schema: { type: "object" as const } };
  assertStringIncludes(await asked([connect]), "is signed out; connect signs it in again");
  assert(!(await asked([])).includes("connect signs"));
});

Deno.test("nu: the sentinel is SILENCE wherever it lands — the word governs the reply", async () => {
  const world: Event = {
    id: "01000000-0000-7000-8000-00000000000a" as Event["id"],
    ts: "2026-01-01T10:00:00.000Z",
    type: "message",
    envelope: { service: "local", connection_address: "c", conversation: { address: "g" } },
    parts: [{ type: "text", kind: "text", text: "algo" }],
  };
  const [quiet] = await rows(nu(
    { events: [world], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
    once([{ kind: "assistant", text: `\n${SILENCE}\n` }]), // alone, whitespace and all
  )) as [MessageEvent];
  assertEquals(quiet.extra?.silence, true);
  assertEquals(quiet.extra?.consumed, world.id); // it still carries the horizon: it IS the close

  // the word GOVERNS: a model that explains itself before saying it still said it, and the
  // explanation was addressed to nobody — it goes nowhere with the rest
  const [hedged] = await rows(nu(
    { events: [world], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
    once([{ kind: "assistant", text: `Nada de esto necesita respuesta.\n\n${SILENCE}` }]),
  )) as [MessageEvent];
  assertEquals(hedged.extra?.silence, true);

  const [spoken] = await rows(nu(
    { events: [world], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
    once([{ kind: "assistant", text: "listo, ya le contesté" }]),
  )) as [MessageEvent];
  assertEquals(spoken.extra?.silence, undefined);
});

/* ── failure classes, silence, cuts, checkpoints ─────────────────────────── */

const WORLD: Event = {
  id: "01000000-0000-7000-8000-00000000000b" as Event["id"],
  ts: "2026-01-01T10:00:00.000Z",
  type: "message",
  envelope: { service: "local", connection_address: "c", conversation: { address: "g" } },
  parts: [{ type: "text", kind: "text", text: "algo" }],
};

const failing = (status?: number, message = "model said no") => {
  let calls = 0;
  return {
    transport: () => {
      calls++;
      return Promise.reject(Object.assign(new Error(message), status ? { status } : {}));
    },
    calls: () => calls,
  };
};

Deno.test("nu: a deterministic failure is not retried — one call, one error", async () => {
  for (const status of [400, 401, 403, 404]) {
    const f = failing(status);
    const out = await nu(
      { events: [], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
      f.transport,
    );
    assertEquals(f.calls(), 1, `status ${status}`);
    assertEquals(out.length, 1);
    assert(out[0].type === "error");
  }
});

Deno.test("nu: weather is retried — 429, 5xx and a connection failure get the slow retries", async () => {
  for (const status of [408, 429, 500, 529, undefined]) {
    const f = failing(status);
    await nu(
      { events: [], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
      f.transport,
    );
    assertEquals(f.calls(), 3, `status ${status}`);
  }
});

Deno.test("nu: a quota counted per day is not weather — one call, and its words in the error", async () => {
  for (
    const message of [
      "429 Rate limit exceeded for model m (limit: 20 requests per day on Free Tier).",
      "429 Quota exceeded (GenerateRequestsPerDayPerProjectPerModel-FreeTier)",
    ]
  ) {
    const f = failing(429, message);
    const out = await nu(
      { events: [], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
      f.transport,
    );
    assertEquals(f.calls(), 1, message);
    assert(out[0].type === "error");
    assert(JSON.stringify(out[0].parts).includes(message.slice(4, 30)), "the server's words");
  }
});

Deno.test("nu: a whitespace-only reply says nothing — silence, and it still closes", async () => {
  const [quiet] = await rows(nu(
    { events: [WORLD], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
    once([{ kind: "assistant", text: "  \n\n\t" }]),
  )) as [MessageEvent];
  assertEquals(quiet.type, "message");
  assertEquals(quiet.extra?.silence, true);
  assertEquals(quiet.extra?.consumed, WORLD.id);
});

Deno.test("nu: a step with no content still closes the turn — a silent message carries the horizon", async () => {
  const out = await rows(nu({
    events: [WORLD],
    docs: [],
    tools: [],
    compactPrompt: PROMPT,
    config: CONFIG,
  }, once([])));
  assertEquals(out.length, 1);
  const [quiet] = out as [MessageEvent];
  assertEquals(quiet.type, "message");
  assertEquals(quiet.extra?.silence, true);
  assertEquals(quiet.extra?.consumed, WORLD.id);
  assertEquals(quiet.payload?.stop_reason, "end_turn");
});

Deno.test("nu: a max_tokens cut inside a tool_use drops the half-written call — the continuation re-issues it", async () => {
  const out = await nu(
    { events: [], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
    once([
      { kind: "assistant", text: "voy a limpiar" },
      { kind: "tool_use", name: "bash", input: { command: "rm -rf /tm" } },
    ], "max_tokens"),
  );
  assertEquals(out.some((e) => e.type === "tool_use"), false);
  assertEquals(out.at(-1)?.type, "error"); // the advisory
  assertEquals(out.at(-1)?.payload?.stop_reason, "max_tokens"); // and the continuation

  // a tool_use that closed BEFORE the cut is whole, and stays
  const whole = await nu(
    { events: [], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
    once([
      { kind: "tool_use", name: "bash", input: { command: "ls" } },
      { kind: "assistant", text: "y después" },
    ], "max_tokens"),
  );
  assertEquals(whole.filter((e) => e.type === "tool_use").length, 1);
});

Deno.test("nu: output that runs into the context window is cut as at the ceiling — the turn continues", async () => {
  const out = await nu(
    { events: [], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
    once([
      { kind: "assistant", text: "voy a limpiar" },
      { kind: "tool_use", name: "bash", input: { command: "rm -rf /tm" } },
    ], "model_context_window_exceeded" as Anthropic.StopReason),
  );
  assertEquals(out.some((e) => e.type === "tool_use"), false);
  const advisory = out.at(-1)!;
  assertEquals(advisory.type, "error");
  assertStringIncludes(JSON.stringify(advisory.parts), "the end of the context window");
  assertEquals(advisory.payload?.stop_reason, "max_tokens");
});

Deno.test("nu stamps a redacted thinking block as a thinking event — replayed as it came", async () => {
  const out = await rows(nu(
    { events: [], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
    once([{ kind: "redacted_thinking", data: "EmUCAQ" }, { kind: "assistant", text: "ok" }]),
  ));
  const [th] = out as [ThinkingEvent];
  assertEquals(th.type, "thinking");
  assertEquals(th.parts[0].data, { data: "EmUCAQ" });
});

/** A closed exchange in the mind's own room — the shape a checkpoint covers. */
function exchange(i: number): Event[] {
  const here = {
    service: "local" as const,
    connection_address: "default",
    conversation: { address: "mind@a1" },
  };
  return [
    {
      id: `01000000-0000-7000-8000-${String(i * 2).padStart(12, "0")}`,
      ts: "2026-01-01T10:00:00.000Z",
      type: "message",
      envelope: { ...here, sender: { address: "ana", name: "Ana" } },
      parts: [{ type: "text", kind: "text", text: `pregunta ${i}` }],
    },
    {
      id: `01000000-0000-7000-8000-${String(i * 2 + 1).padStart(12, "0")}`,
      ts: "2026-01-01T10:00:01.000Z",
      type: "message",
      agent: { id: "a1", session_id: "mind" },
      payload: { turn_id: `T${i}` },
      envelope: here,
      parts: [{ type: "text", kind: "text", text: `respuesta ${i}` }],
    },
  ];
}

Deno.test("nu: a think is a think — an over-budget window never makes it wait for a checkpoint", async () => {
  // the checkpoint is `decide`'s to ask for, in an idle gap (§5); input never waits for it
  const events = Array.from({ length: 6 }, (_, i) => exchange(i)).flat();
  const kinds: (string | undefined)[] = [];
  const out = await rows(nu(
    {
      events,
      docs: [],
      tools: [],
      compactPrompt: PROMPT,
      config: { ...CONFIG, compactAt: 1, keepRecent: 0 },
    },
    (_p, _emit, meta) => {
      kinds.push(meta?.kind);
      return Promise.resolve(canned([{ kind: "assistant", text: "hola" }]));
    },
  ));
  assertEquals(kinds, ["think"]);
  assertEquals(out[0].type, "message");
});

/* ── a file the provider refuses: left out, sent again, named on the step ──── */

const PDF_URI = "storage://media/cv.pdf";
const PDF_MEDIA = new Map([[PDF_URI, { media_type: "application/pdf", data: "YnBsaXN0MDA=" }]]);

/** Ana's line in the mind's room carrying a PDF whose bytes the provider will refuse. */
function pdfLine(): Event {
  return {
    id: "01000000-0000-7000-8000-000000000100",
    ts: "2026-01-01T10:00:02.000Z",
    type: "message",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "mind@a1" },
      sender: { address: "ana", name: "Ana" },
    },
    parts: [{
      type: "file",
      kind: "document",
      file: { mime_type: "application/pdf", uri: PDF_URI, name: "cv.pdf", size: 8 },
    }],
  };
}

/** The provider's refusal of a request's first document block, by its place, as Anthropic
 *  words it; any other request is answered with `text`. */
function refusingPdf(seen: Anthropic.MessageCreateParamsNonStreaming[], text: string) {
  return (p: Anthropic.MessageCreateParamsNonStreaming) => {
    seen.push(p);
    const n = p.messages.findIndex((m) =>
      Array.isArray(m.content) && m.content.some((b) => b.type === "document")
    );
    if (n === -1) return Promise.resolve(canned([{ kind: "assistant", text }]));
    const k = (p.messages[n].content as Anthropic.ContentBlockParam[])
      .findIndex((b) => b.type === "document");
    const message = `messages.${n}.content.${k}.pdf.source.base64.data: ` +
      "The PDF specified was not valid.";
    const body = { type: "error", error: { type: "invalid_request_error", message } };
    return Promise.reject(
      Object.assign(new Error(`400 ${JSON.stringify(body)}`), { status: 400 }),
    );
  };
}

Deno.test("nu: a file the provider refuses is left out and the request sent again; the step names it, and no later request carries it", async () => {
  const seen: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const events = [...exchange(0), pdfLine()];
  const input = { events, docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG };
  const out = await nu({ ...input, media: PDF_MEDIA }, refusingPdf(seen, "no pude abrirlo"));
  assertEquals(seen.length, 2);
  const again = JSON.stringify(seen[1].messages);
  assert(!again.includes('"document"'));
  assertStringIncludes(again, `the model provider could not read ${PDF_URI}`);
  assertEquals(out[0].extra?.unreadable, [PDF_URI]);
  const said = out.find((e) => e.type === "message") as Draft<MessageEvent>;
  assertEquals(said.parts[0], { type: "text", kind: "text", text: "no pude abrirlo" });
  // the next step's window holds the row that names it: one request, drawn as the retry was
  const next: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const stepped = out.map((e, i) => ({
    ...e,
    id: `01000000-0000-7000-8000-${String(200 + i).padStart(12, "0")}`,
  })) as Event[];
  await nu(
    { ...input, events: [...events, ...stepped], media: PDF_MEDIA },
    refusingPdf(next, "ok"),
  );
  assertEquals(next.length, 1);
  // Ana's line and the note in its block's place, as the retry drew them (the cache marks
  // move with the window's end)
  const line = (p: Anthropic.MessageCreateParamsNonStreaming) =>
    (p.messages[2].content as Anthropic.TextBlockParam[]).slice(0, 2).map((b) => b.text);
  assertEquals(line(next[0]), line(seen[1]));
});

Deno.test("checkpoint: a file the provider refuses is left out of the record's request, and the record names it", async () => {
  const events = [...exchange(0), pdfLine(), ...exchange(1), ...exchange(2)];
  const seen: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const out = await checkpoint(
    {
      events,
      docs: [],
      tools: [],
      compactPrompt: PROMPT,
      media: PDF_MEDIA,
      config: { ...CONFIG, compactAt: 1, keepRecent: 0 },
    },
    refusingPdf(seen, "## Open\n- el CV de Ana no se pudo leer"),
  );
  assertEquals(seen.length, 2);
  assert(!JSON.stringify(seen[1].messages).includes('"document"'));
  assertEquals(out.length, 1);
  assert(out[0].type === "summary");
  assertEquals(out[0].extra?.unreadable, [PDF_URI]);
});

Deno.test("refusedMedia: the block a refusal names, as its file — inside a tool result too, or by its url", () => {
  const messages: Anthropic.MessageParam[] = [
    { role: "user", content: "hola" },
    {
      role: "user",
      content: [
        { type: "text", text: "<document/>" },
        {
          type: "document",
          source: { type: "base64", media_type: "application/pdf", data: "QQ==" },
        },
        {
          type: "tool_result",
          tool_use_id: "u1",
          content: [
            { type: "text", text: "[media]" },
            { type: "image", source: { type: "url", url: "https://x.com/a.png" } },
          ],
        },
      ],
    },
  ];
  const media = new Map([["storage://media/a.pdf", {
    media_type: "application/pdf",
    data: "QQ==",
  }]]);
  const pdf = "messages.1.content.1.pdf.source.base64.data: The PDF specified was not valid.";
  assertEquals(refusedMedia(pdf, messages, media), "storage://media/a.pdf");
  const deep = "messages.1.content.2.content.1.image.source.url: Unable to download the file.";
  assertEquals(refusedMedia(deep, messages, media), "https://x.com/a.png");
  // a block that is no attachment, an error naming none, bytes from no file
  assertEquals(refusedMedia("messages.1.content.0.text: empty", messages, media), null);
  assertEquals(refusedMedia("prompt is too long", messages, media), null);
  assertEquals(refusedMedia(pdf, messages, new Map()), null);
});

Deno.test("checkpoint: a window under budget is nothing to do — no call, no event", async () => {
  let calls = 0;
  const out = await checkpoint(
    { events: exchange(0), docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
    () => {
      calls++;
      return Promise.resolve(canned([{ kind: "assistant", text: "## Open" }]));
    },
  );
  assertEquals(calls, 0);
  assertEquals(out, []);
});

Deno.test("checkpoint: its request opens on the think's prefix — the same tools, offered as the think offers them", async () => {
  const events = Array.from({ length: 6 }, (_, i) => exchange(i)).flat();
  const tools: Anthropic.Tool[] = [{ name: "send", input_schema: { type: "object" } }];
  // the window one token over budget, the cut pinned at the first exchange's end
  const compactAt = estTokens(events) - 1;
  const span = estTokens([events[0]]) + estTokens([events[1]]) - 1;
  const input = {
    events,
    docs: [],
    tools,
    compactPrompt: PROMPT,
    config: { ...CONFIG, compactAt, keepRecent: compactAt - span },
  };
  const seen: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const transport = (p: Anthropic.MessageCreateParamsNonStreaming) => {
    seen.push(p);
    return Promise.resolve(canned([{ kind: "assistant", text: "## Open" }]));
  };
  await nu(input, transport);
  await checkpoint(input, transport);
  const [think, check] = seen;
  assertEquals(check.tools, think.tools);
  assertEquals(check.system, think.system);
  assertEquals(check.tool_choice, { type: "none" }); // abstains: the tools stay in the prompt
  assertEquals(think.tool_choice, undefined);
  // and the window: the think's messages through the cut it marked, then the instruction —
  // the request reads the entry the thinks kept warm
  assertEquals(check.messages.slice(0, -1), think.messages.slice(0, 2));
  const cut = (think.messages[1].content as { cache_control?: unknown }[]).at(-1)!;
  assertEquals(cut.cache_control, { type: "ephemeral", ttl: "1h" });
  const tail = (check.messages.at(-1)!.content as { text?: string }[]).at(-1)!.text!;
  assertEquals(tail, '<system kind="checkpoint">\nWrite a checkpoint.\n</system>');
});

Deno.test("nu: a checkpoint cut at max_tokens is an error, not a record — and no second call", async () => {
  const events = Array.from({ length: 6 }, (_, i) => exchange(i)).flat();
  let calls = 0;
  const out = await checkpoint(
    {
      events,
      docs: [],
      tools: [],
      compactPrompt: PROMPT,
      config: { ...CONFIG, compactAt: 1, keepRecent: 0 },
    },
    () => {
      calls++;
      return Promise.resolve(
        canned([{ kind: "assistant", text: "## Ongoing threads\n- cut" }], "max_tokens"),
      );
    },
  );
  assertEquals(calls, 1); // the checkpoint WAS the turn — its failure is not followed by a think
  assertEquals(out.length, 1);
  assert(out[0].type === "error");
  assertEquals(out[0].agent, undefined); // harness-authored, unstamped ⇒ terminal
});

Deno.test("nu: a checkpoint streams as its own kind, and its spend says what it paid for", async () => {
  const events = Array.from({ length: 6 }, (_, i) => exchange(i)).flat();
  const kinds: (string | undefined)[] = [];
  const deltas: Delta[] = [];
  const out = await checkpoint(
    {
      events,
      docs: [],
      tools: [],
      compactPrompt: PROMPT,
      config: { ...CONFIG, compactAt: 1, keepRecent: 0 },
    },
    (_p, emit, meta) => {
      kinds.push(meta?.kind);
      emit?.({ kind: "text", text: "## Ongoing threads" });
      return Promise.resolve(canned([{ kind: "assistant", text: "## Ongoing threads" }]));
    },
    (d) => deltas.push(d),
  );
  assert(out[0].type === "summary");
  assertEquals(kinds, ["checkpoint"]); // the meter's word for the call, beside the turn id
  // the record's text is neither reasoning nor a reply: a surface can name it, and fold it
  assertEquals(deltas, [{ kind: "checkpoint", text: "## Ongoing threads" }]);
});

Deno.test("nu: a checkpoint is written under the agent's own prefix — what it says stays out", async () => {
  const events = Array.from({ length: 6 }, (_, i) => exchange(i)).flat();
  const seen: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const out = await checkpoint(
    {
      events,
      docs: [{
        header: {
          scope: "shared",
          kind: "instruction",
          name: "instructions",
          load: "always",
          handle: "/org/data/shared/instructions.md",
        },
        body: "La consulta cuesta $40.000.",
      }],
      tools: [],
      compactPrompt: PROMPT,
      config: { ...CONFIG, compactAt: 1, keepRecent: 0 },
    },
    (p) => {
      seen.push(p);
      return Promise.resolve(canned([{ kind: "assistant", text: "## Open" }]));
    },
  );
  assert(out[0].type === "summary");
  const system = (seen[0].system as { text: string }[]).map((b) => b.text).join("");
  assert(system.includes("La consulta cuesta $40.000."));
  assertEquals(seen[0].tools?.length ?? 0, 0);
});

Deno.test("nu: a think's text streams as text — the kind belongs to the checkpoint alone", async () => {
  const kinds: (string | undefined)[] = [];
  const deltas: Delta[] = [];
  await nu(
    { events: [], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG },
    (_p, emit, meta) => {
      kinds.push(meta?.kind);
      emit?.({ kind: "text", text: "hola" });
      return Promise.resolve(canned([{ kind: "assistant", text: "hola" }]));
    },
    (d) => deltas.push(d),
  );
  assertEquals(kinds, ["think"]);
  assertEquals(deltas, [{ kind: "text", text: "hola" }]);
});

Deno.test("nu: a checkpoint call rides the ladder, and what outlasts it is an error", async () => {
  const events = Array.from({ length: 6 }, (_, i) => exchange(i)).flat();
  let calls = 0;
  const out = await checkpoint(
    {
      events,
      docs: [],
      tools: [],
      compactPrompt: PROMPT,
      config: { ...CONFIG, compactAt: 1, keepRecent: 0 },
    },
    () => {
      calls++;
      return Promise.reject(Object.assign(new Error("overloaded"), { status: 529 }));
    },
  );
  assertEquals(calls, 3); // weather is retried exactly as a think's is: the ladder is one
  assertEquals(out.length, 1);
  assert(out[0].type === "error"); // and then it is said, rather than paid for on every wake
  assertEquals(out[0].agent, undefined);
});

Deno.test("nu: an empty checkpoint is an error too — not a full re-run on every wake", async () => {
  const events = Array.from({ length: 6 }, (_, i) => exchange(i)).flat();
  let calls = 0;
  const out = await checkpoint(
    {
      events,
      docs: [],
      tools: [],
      compactPrompt: PROMPT,
      config: { ...CONFIG, compactAt: 1, keepRecent: 0 },
    },
    () => {
      calls++;
      return Promise.resolve(canned([{ kind: "assistant", text: "  \n" }]));
    },
  );
  assertEquals(calls, 1);
  assertEquals(out.length, 1);
  assert(out[0].type === "error");
});

Deno.test("an aborted step is the principal's cancel: nothing written, no retry", async () => {
  let calls = 0;
  const ctl = new AbortController();
  const out = await nu(
    { events: [], docs: [], tools: [], compactPrompt: PROMPT, config: CONFIG, signal: ctl.signal },
    () => {
      calls++;
      ctl.abort();
      return Promise.reject(new Error("Request was aborted."));
    },
  );
  assertEquals(calls, 1);
  assertEquals(out, []); // nothing failed, it was stopped: the principal's row closes it
});

Deno.test("nu: a step writes the anchor its request ended on, when the state moved", async () => {
  let sent: Anthropic.MessageCreateParamsNonStreaming | undefined;
  const principal: Event = {
    id: "e1",
    ts: "2026-07-19T10:00:00Z",
    type: "message",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "mind@a1" },
      sender: { address: "ana", name: "Ana" },
    },
    parts: [{ type: "text", kind: "text", text: "¿qué hay?" }],
  };
  const input = {
    events: [principal],
    docs: [],
    tools: [],
    compactPrompt: PROMPT,
    config: CONFIG,
    ambient: ["cwd: /work"],
  };
  const out = await nu(input, (params) => {
    sent = params;
    return Promise.resolve(canned([
      { kind: "thinking", thinking: "hm", signature: "sig" },
      { kind: "tool_use", name: "bash", input: { command: "ls" } },
    ], "tool_use"));
  });
  const last = (sent!.messages.at(-1)!.content as Anthropic.ContentBlockParam[]).at(-1)!;
  assert(last.type === "mid_conv_system");
  // the prefix the request was made with, then the anchor it ended on, each a row of its own
  const [prefix, anchor, thinking, use] = out;
  assert(prefix.type === "prefix");
  assert(anchor.type === "anchor");
  assertEquals(anchor.parts[0].text, (last.content[0] as Anthropic.TextBlockParam).text);
  assertEquals(anchor.payload?.turn_id, thinking.payload?.turn_id);
  assertEquals(prefix.payload?.turn_id, thinking.payload?.turn_id);
  assertEquals(thinking.extra?.consumed, "e1"); // the horizon: the last event it read
  assertEquals(prefix.extra?.consumed, "e1"); // and the step's first row, which opens the turn
  assertEquals(use.extra, undefined); // once per step, on its first event

  // a closing step records its horizon too, and writes neither while the state stands
  const frozen = { ...prefix, id: "e1a" } as Event;
  const standing = { ...anchor, id: "e2" } as Event;
  const stood = await nu(
    { ...input, events: [principal, frozen, standing] },
    once([{ kind: "assistant", text: "nada" }]),
  );
  assert(!stood.some((e) => e.type === "prefix"));
  if (stood.some((e) => e.type === "anchor")) return; // the minute turned between the two
  assertEquals(stood[0].type, "message");
  assertEquals(stood[0].extra?.consumed, "e2");
});

Deno.test("nu: a doc edit keeps the system and writes the prefix it changed to", async () => {
  const sent: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const doc = (body: string) => ({
    header: {
      handle: "/org/memories/agenda.md",
      scope: "agent" as const,
      kind: "memory" as const,
      name: "agenda",
      load: "always" as const,
    },
    body,
  });
  const principal: Event = {
    id: "e1",
    ts: "2026-07-19T10:00:00Z",
    type: "message",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "mind@a1" },
      sender: { address: "ana", name: "Ana" },
    },
    parts: [{ type: "text", kind: "text", text: "anotá a Ringo" }],
  };
  const think = (events: Event[], body: string) =>
    nu(
      { events, docs: [doc(body)], tools: [], compactPrompt: PROMPT, config: CONFIG },
      (params) => {
        sent.push(params);
        return Promise.resolve(canned([{ kind: "assistant", text: "listo" }]));
      },
    );
  const first = await think([principal], "- mar 15:00 Franco");
  const frozen = { ...first.find((e) => e.type === "prefix")!, id: "e1a" } as Event;
  const second = await think([principal, frozen], "- jue 17:30 Ringo\n- mar 15:00 Franco");

  // the second request reads the first one's system, byte for byte
  assertEquals(sent[1].system, sent[0].system);
  assert(JSON.stringify(sent[1].system).includes("mar 15:00 Franco"));
  assert(!JSON.stringify(sent[1].system).includes("Ringo"));
  // and is told what changed, at its tail
  const tail = (sent[1].messages.at(-1)!.content as Anthropic.ContentBlockParam[])
    .filter((b) => b.type === "mid_conv_system")
    .map((b) => (b.content[0] as Anthropic.TextBlockParam).text);
  assertEquals(
    tail[0],
    "/org/memories/agenda.md — edited\n+ - jue 17:30 Ringo\n  - mar 15:00 Franco",
  );
  // the step writes the prefix it was told of, whole
  const written = second.find((e) => e.type === "prefix");
  assert(written?.type === "prefix");
  assert(written.parts[0].data.sections[0].text.includes("Ringo"));
});
