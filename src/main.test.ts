/**
 * main: boot the org over a temp dir with a scripted mu — the tail, the per-principal
 * fan-out, the boot poke, and a clean stop. (xi's behavior itself: integration.test.ts.)
 */

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import type Anthropic from "@anthropic-ai/sdk";
import { VERSION } from "./package.ts";
import { TextLineStream } from "@std/streams";
import { start } from "./raise.ts";
import { type Log, openLog } from "./store/log.ts";
import { newId } from "./store/id.ts";
import type { AgentConfig } from "./xi.ts";
import type { AgentRow } from "./store/agents.ts";
import type { ConnectionRow } from "./store/connections.ts";
import type { Policy } from "./policy.ts";
import type { Draft, Event, MessageEvent, ToolResultEvent } from "./types.ts";
import type { ModelTransport } from "./mu.ts";
import { canned, scripted } from "./testing.ts";
import { readTurns } from "./turns.ts";
import { poke, removeAgent, upsertAgent } from "./roster.ts";
import { principalDoor } from "./run.ts";
import { onFiles } from "./store/seed.ts";
import { databaseOf, storeAt } from "./store/mod.ts";
import { encodeBase64 } from "@std/encoding/base64";

type Principal = AgentConfig & Policy;

/** The roster's rows as they say who each agent is, less the backlog floor. */
const identities = async (log: { agents(): Promise<AgentRow[]> }) =>
  (await log.agents()).map(({ since: _since, ...row }) => row);

/** A mind pinned to one room: it sees that room alone and writes anywhere. */
const onlyIn = (room: string): Policy => ({
  using: { sql: "events.conversation_address = $only_in", params: { only_in: room } },
  check: { sql: "1", params: {} },
});

const agent = (n: string, over: Partial<Principal> = {}): Principal => ({
  agentId: `a${n}`,
  sessionId: "mind",
  model: "claude-x",
  maxTokens: 1024,
  gate: () => "allow",
  retryDelaysMs: [0, 0],
  ...over,
});

const reply = (text: string) => canned([{ kind: "assistant", text }]);

function principalMsg(mind: string, text: string): Draft<MessageEvent> {
  return {
    ts: new Date().toISOString(),
    type: "message",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: mind },
      sender: { address: "ana", name: "Ana" },
    },
    parts: [{ type: "text", kind: "text", text }],
  };
}

/** An org whose file declares these agents, on a model every one of them inherits (§9). */
async function orgDir(
  agents: Record<string, unknown>,
  over: Record<string, unknown> = {},
): Promise<{ root: string; dir: string }> {
  const root = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${root}/config.yaml`,
    JSON.stringify({
      shared: { agents: { model: "claude-x", maxTokens: 1024 } },
      agents,
      ...over,
    }),
  );
  return { root, dir: `${root}/data` };
}

async function waitFor(cond: () => Promise<boolean> | boolean, ms = 4000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("waitFor timeout");
}

Deno.test("a live message flows tail → fan-out → xi → reply; stop is clean", async () => {
  const dir = await Deno.makeTempDir();
  const { transport, calls } = scripted([reply("¡Hola!")]);
  const main = await start({ dir, debounceMs: 0, principals: [agent("1")] }, { transport });
  try {
    await main.log.publish(principalMsg("mind@a1", "hola"));
    await waitFor(async () =>
      (await main.log.read({ types: ["message"] })).some((e) => e.agent?.id === "a1")
    );
    const [r] = (await main.log.read({ types: ["message"] }))
      .filter((e) => e.agent?.id === "a1");
    assertEquals(r.envelope.conversation.address, "mind@a1");
    assertEquals(calls(), 1);
  } finally {
    await main.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a turn stamps what it read only when that changed, and the turn that read the change names it", async () => {
  const dir = await Deno.makeTempDir();
  const { transport } = scripted([reply("uno"), reply("dos"), reply("tres")]);
  const main = await start({ dir, debounceMs: 0, principals: [agent("1")] }, { transport });
  const replies = async () =>
    (await main.log.read({ types: ["message"] })).filter((e) => e.agent?.id === "a1").length;
  try {
    for (const [i, text] of ["hola", "otra"].entries()) {
      await main.log.publish(principalMsg("mind@a1", text));
      await waitFor(async () => await replies() === i + 1);
    }
    await Deno.mkdir(`${dir}/agents/a1/instructions`, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/agents/a1/instructions/brief.md`,
      "---\nkind: instruction\nload: always\n---\nbe brief\n",
    );
    await main.log.publish(principalMsg("mind@a1", "y otra"));
    await waitFor(async () => await replies() === 3);
    const stamped = (await main.log.read({})).filter((e) => e.extra?.inputs !== undefined);
    assertEquals(stamped.length, 2); // the first turn's set, and the one after the edit
    const turns = await readTurns(main.log, { agentId: "a1", id: "mind" });
    assertEquals(turns.map((t) => t.changed), [undefined, undefined, ["agent/instructions/brief"]]);
  } finally {
    await main.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("stop is bounded: a turn wedged on a hung model call cannot block teardown", async () => {
  const dir = await Deno.makeTempDir();
  // a model call that never resolves — the connection is hung (the network-outage case)
  let released!: () => void;
  const wedged = new Promise<void>((r) => (released = r));
  const transport: ModelTransport = () => wedged.then(() => reply("late"));
  const main = await start(
    { dir, principals: [agent("1")], stopTimeoutMs: 200 },
    { transport },
  );
  try {
    await main.log.publish(principalMsg("mind@a1", "hola")); // pokes a turn that will wedge
    await new Promise((r) => setTimeout(r, 100)); // let the turn enter the hung step
    const t0 = Date.now();
    await main.stop(); // must return within ~stopTimeoutMs, not wait on `wedged`
    assert(Date.now() - t0 < 2000, "stop() hung on the in-flight turn");
  } finally {
    released(); // let the orphaned turn unwind (its publish is swallowed post-close)
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("boot poke: work already in the log is answered at start", async () => {
  const dir = await Deno.makeTempDir();
  const pre = await openLog(`${dir}/log`);
  await pre.publish(principalMsg("mind@a1", "seguís ahí?"));
  await pre.close();

  const { transport } = scripted([reply("acá estoy")]);
  const main = await start({ dir, debounceMs: 0, principals: [agent("1")] }, { transport });
  try {
    await waitFor(async () =>
      (await main.log.read({ types: ["message"] })).some((e) => e.agent?.id === "a1")
    );
  } finally {
    await main.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the settle: a burst that arrives BETWEEN turns is one turn, not three", async () => {
  const dir = await Deno.makeTempDir();
  let calls = 0;
  let saw = "";
  const transport: ModelTransport = (params) => {
    calls++;
    saw = JSON.stringify(params.messages);
    return Promise.resolve(reply("los tres"));
  };
  // spaced wider than a canned turn takes, so without the settle each line gets its own
  const main = await start({ dir, debounceMs: 300, principals: [agent("1")] }, { transport });
  const pause = () => new Promise((r) => setTimeout(r, 60));
  try {
    // the boot poke looks at the log at once, undebounced: the burst starts after its look,
    // or the boot reads the first line as the whole of what was owed
    await new Promise((r) => setTimeout(r, 200));
    await main.log.publish(principalMsg("mind@a1", "una"));
    await pause();
    await main.log.publish(principalMsg("mind@a1", "cosa"));
    await pause();
    await main.log.publish(principalMsg("mind@a1", "sola"));
    await waitFor(() => calls > 0);
    await new Promise((r) => setTimeout(r, 300)); // let any second turn show itself
    assertEquals(calls, 1);
    // and the one turn read the whole thought, not just its first line
    for (const line of ["una", "cosa", "sola"]) assert(saw.includes(line), line);
  } finally {
    await main.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("three messages during a turn cause ONE follow-up turn, not three", async () => {
  const dir = await Deno.makeTempDir();
  let entered!: () => void;
  const inStep = new Promise<void>((r) => (entered = r));
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let n = 0;
  const transport: ModelTransport = () => {
    n++;
    if (n === 1) {
      entered();
      return held.then(() => reply("uno"));
    }
    return Promise.resolve(reply("y el resto"));
  };
  const main = await start({ dir, debounceMs: 0, principals: [agent("1")] }, { transport });
  try {
    await main.log.publish(principalMsg("mind@a1", "1"));
    await inStep; // turn 1 is inside the model call
    for (const t of ["2", "3", "4"]) await main.log.publish(principalMsg("mind@a1", t));
    await new Promise((r) => setTimeout(r, 400)); // all three delivered while the run is busy
    release();
    await waitFor(() => n >= 2);
    await new Promise((r) => setTimeout(r, 500)); // any extra invocation would land here
    // The three invocations they triggered all bounced off the turn lock; the closing
    // message's own invocation then found all three unanswered and answered them together.
    // Coalescing needs no mechanism — the lock plus one window read IS the mechanism (§2).
    assertEquals(n, 2);
  } finally {
    await main.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("every model call is metered: spend lands in the usage table, per agent (§2)", async () => {
  const dir = await Deno.makeTempDir();
  const { transport } = scripted([reply("¡Hola!")]);
  const main = await start({ dir, debounceMs: 0, principals: [agent("1")] }, { transport });
  let turn: string | undefined;
  try {
    await main.log.publish(principalMsg("mind@a1", "hola"));
    await waitFor(async () =>
      (await main.log.read({ types: ["message"] })).some((e) => e.agent?.id === "a1")
    );
    const said = (await main.log.read({ types: ["message"] }))
      .find((e) => e.agent?.id === "a1");
    turn = said?.payload?.turn_id as string;
  } finally {
    await main.stop();
  }
  // telemetry is a TABLE, not events: `spend` reads it, `read` never serves it
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(`${dir}/log/log.db`);
  const rows = db.prepare("SELECT agent_id, turn_id, kind, model, output_tokens FROM usage").all();
  db.close();
  await Deno.remove(dir, { recursive: true });
  assertEquals(rows.length, 1);
  assertEquals(rows[0].agent_id, "a1");
  assertEquals(rows[0].model, "claude-x");
  assertEquals(rows[0].kind, "think"); // what it paid for — maintenance is a WHERE away
  // and the spend JOINS the log: the row names the turn whose events it paid for
  assertEquals(rows[0].turn_id, turn);
});

Deno.test("every think is kept as it was sent, with what it answered, under the step it was (§2)", async () => {
  const dir = await Deno.makeTempDir();
  const answer = reply("¡Hola!");
  const sent: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const main = await start({ dir, debounceMs: 0, principals: [agent("1")] }, {
    transport: (params) => {
      sent.push(params);
      return Promise.resolve(answer);
    },
  });
  try {
    await main.log.publish(principalMsg("mind@a1", "hola"));
    const own = async () =>
      (await main.log.read({ types: ["message"] })).find((e) => e.agent?.id === "a1");
    await waitFor(async () => await own() !== undefined);
    const step = (await own())!.payload!.turn_id as string;
    await waitFor(async () => (await main.log.keptRequest(step))?.answer !== undefined);
    const kept = (await main.log.keptRequest(step))!;
    assertEquals(JSON.stringify(kept.params), JSON.stringify(sent[0]));
    assertEquals(kept.answer, { message: answer });
    assertEquals([kept.agent_id, kept.kind, kept.provider], ["a1", "think", "anthropic"]);
    assert(kept.version?.startsWith(VERSION));
  } finally {
    await main.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a turn's end is one line in the process's log: what opened it, its steps, its spend, its end", async () => {
  const dir = await Deno.makeTempDir();
  const { transport } = scripted([
    canned([{ kind: "tool_use", name: "nope", input: {} }], "tool_use"),
    reply("listo"),
  ]);
  const said: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => said.push(args.map(String).join(" "));
  const main = await start({ dir, debounceMs: 0, principals: [agent("1")] }, { transport });
  try {
    await main.log.publish(principalMsg("mind@a1", "hacé algo"));
    await waitFor(() => said.some((l) => l.startsWith("turn ")));
    // and only once: the idles after it say nothing more
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    await main.stop();
    console.error = error;
    await Deno.remove(dir, { recursive: true });
  }
  const lines = said.filter((l) => l.startsWith("turn "));
  assertEquals(lines.length, 1);
  const [line] = lines;
  assert(line.startsWith("turn mind@a1 "), line);
  for (
    const part of [
      'opened by message from Ana "hacé algo"',
      "2 steps · 1 call · 1 tool error",
      "tokens ",
      " · end_turn · ",
      "no checkpoint",
    ]
  ) assert(line.includes(part), `${part} — in: ${line}`);
});

Deno.test("the file applied at boot: the agents it declares are rows, and each row runs", async () => {
  const { root, dir } = await orgDir({ ana: {}, bo: {} });
  const { transport } = scripted([reply("hola"), reply("hola")]);
  // no `principals`: the store's roster IS the org — a blank entry is a blank agent (§9)
  const main = await start({ dir, root, debounceMs: 0 }, {
    transport,
  });
  try {
    await Deno.stat(`${dir}/agents/ana`); // up made the home
    assertEquals(await identities(main.log), [
      { agentId: "ana", mind: "mind@ana" },
      { agentId: "bo", mind: "mind@bo" },
    ]);
    await main.log.publish(principalMsg("mind@ana", "hola ana"));
    await waitFor(async () =>
      (await main.log.read({ types: ["message"] })).some((e) =>
        e.agent?.id === "ana" && e.agent?.session_id === "mind"
      )
    );
    const [r] = (await main.log.read({ types: ["message"] }))
      .filter((e) => e.agent?.id === "ana" && e.agent?.session_id === "mind");
    assertEquals(r.envelope.conversation.address, "mind@ana"); // entry name → mind@<name> (§4)
  } finally {
    await main.stop();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a vault whose key does not open boots closed: main comes up and the agent answers", async () => {
  const sealedBy = await Deno.makeTempFile();
  const named = await Deno.makeTempFile();
  for (const path of [sealedBy, named]) {
    await Deno.writeTextFile(path, encodeBase64(crypto.getRandomValues(new Uint8Array(32))));
    await Deno.chmod(path, 0o600);
  }
  const { root, dir } = await orgDir({ ana: {} }, { deployment: { vaultKey: named } });
  const sealed = await storeAt(databaseOf(dir, "sqlite", "filesystem", "filesystem", sealedBy))
    .vault();
  await sealed.put({ key: "slack:T1:org", value: { token: "xoxb-1" } });
  await sealed.close();
  const { transport } = scripted([reply("hola")]);
  const main = await start({ dir, root, debounceMs: 0 }, { transport });
  try {
    await main.log.publish(principalMsg("mind@ana", "hola ana"));
    await waitFor(async () =>
      (await main.log.read({ types: ["message"] })).some((e) => e.agent?.id === "ana")
    );
  } finally {
    await main.stop();
    await Deno.remove(root, { recursive: true });
    for (const path of [sealedBy, named]) await Deno.remove(path);
  }
});

Deno.test("docs in SQLite's table: boot seeds them there, and the agent writes and reads its own by handle", async () => {
  const root = await Deno.makeTempDir();
  await Deno.writeTextFile(
    `${root}/config.yaml`,
    JSON.stringify({
      deployment: { docs: "database" },
      shared: { agents: { model: "claude-x", maxTokens: 1024 } },
      agents: { ana: {} },
    }),
  );
  const dir = `${root}/data`;
  const note = "---\nkind: memory\ndescription: the note\n---\nremember";
  const { transport: script } = scripted([
    canned(
      [{ kind: "tool_use", name: "write", input: { handle: "agent/memories/x", content: note } }],
      "tool_use",
    ),
    canned([{ kind: "tool_use", name: "read", input: { handle: "agent/memories/x" } }], "tool_use"),
    reply("listo"),
  ]);
  const sent: Parameters<ModelTransport>[0][] = [];
  const transport: ModelTransport = (params, ...rest) => {
    sent.push(params);
    return script(params, ...rest);
  };
  const main = await start({ dir, root, debounceMs: 0 }, { transport });
  try {
    await main.log.publish(principalMsg("mind@ana", "anotá algo"));
    await waitFor(async () => (await main.log.read({ types: ["tool_result"] })).length === 2);
    const results = (await main.log.read({ types: ["tool_result"] })) as ToolResultEvent[];
    assertEquals(results.map((r) => r.parts[0].data.output), [
      `wrote ${new TextEncoder().encode(note).length} bytes to agent/memories/x`,
      note,
    ]);
    // the doc tools are offered, and the system's words are rows, not files
    assert(["read", "write", "edit"].every((t) => sent[0].tools!.some((s) => s.name === t)));
    assertEquals(await Deno.stat(`${dir}/system/tools`).then(() => true, () => false), false);
    assertEquals(
      await Deno.stat(`${dir}/agents/ana/memories.md`).then(() => true, () => false),
      false,
    );
  } finally {
    await main.stop();
    await Deno.remove(root, { recursive: true });
  }
});

/** An account of ana's on each service that mirrors, and its chat with itself: the rows its
 *  sign-in leaves, the address its lines are anchored to, and the chat, with ana in it. */
const SELF_CHATS: Record<string, { rows: ConnectionRow[]; at: string; chat: string; by: string }> =
  {
    whatsapp: {
      rows: [{ service: "whatsapp", address: "5491100000000", agentId: "ana" }],
      at: "5491100000000",
      chat: "5491100000000",
      by: "5491100000000",
    },
    telegram: {
      rows: [{
        service: "telegram",
        address: "700",
        agentId: "ana",
        extra: { mirrors: { self: "700" } },
      }],
      at: "700",
      chat: "700",
      by: "700",
    },
    slack: {
      rows: [
        { service: "slack", address: "T1" },
        {
          service: "slack",
          address: "T1:U1",
          agentId: "ana",
          extra: { mirrors: { self: "D1" } },
        },
      ],
      at: "T1",
      chat: "D1",
      by: "U1",
    },
    microsoft: {
      rows: [{
        service: "microsoft",
        address: "ana@contoso.com",
        agentId: "ana",
        extra: { mirrors: { self: "19:a_a@unq.gbl.spaces" } },
      }],
      at: "ana@contoso.com",
      chat: "19:a_a@unq.gbl.spaces",
      by: "a",
    },
  };

for (const [service, { rows, at, chat, by }] of Object.entries(SELF_CHATS)) {
  Deno.test(`${service}: an account off the mirror has its chat with itself as it has any other — read, written to once approved, and no word there wakes, steers or approves; back on it, the chat is the mind's`, async () => {
    const { root, dir } = await orgDir({ ana: {} }, {
      // one line of the world is a digest, at any hour: what wakes nobody here never would
      shared: {
        agents: { model: "claude-x", maxTokens: 1024, digestAfterMessages: 1, sleepHours: null },
      },
    });
    const send = () =>
      canned([{ kind: "tool_use", name: "send", input: { to: chat, text: "leche" } }], "tool_use");
    const { transport, calls } = scripted([send(), reply("anotado"), send(), reply("leche")]);
    let saw = "";
    const main = await start({ dir, root, debounceMs: 0 }, {
      transport: (params, ...rest) => {
        saw = JSON.stringify(params.messages);
        return transport(params, ...rest);
      },
    });
    const { log } = main;
    const own = rows.at(-1)!;
    let n = 0;
    /** What ana writes in the chat, as the service's ingest reads it. */
    const note = (part: MessageEvent["parts"][number]) =>
      log.publish({
        ts: new Date().toISOString(),
        type: "message",
        agent: { id: "ana" },
        envelope: {
          service,
          connection_address: at,
          conversation: { address: chat, kind: "direct", name: "Ana" },
          sender: { address: by, name: "Ana" },
          external_id: `${service}:${++n}`,
        },
        parts: [part],
        ...(part.type === "data" ? { payload: { action: "add" } } : {}),
      } as Draft<Event>);
    const inChat = async () =>
      (await log.read({ conversation: chat, types: ["message"] }) as MessageEvent[])
        .map((e) => e.parts[0]).map((p) => p.type === "text" ? p.text : p.kind);
    const settle = () => new Promise((r) => setTimeout(r, 300));
    try {
      await log.upsertConnections([
        ...rows.slice(0, -1),
        { ...own, extra: { ...own.extra, unmirrored: true } },
      ]);
      await log.upsertMemberships([
        { service, connection: at, conversation: chat, agentId: "ana" },
      ]);

      // her own word there is no word to the agent, as in any chat of hers
      await note({ type: "text", kind: "text", text: "comprar pan" });
      await settle();
      assertEquals(calls(), 0);
      assertEquals(await log.read({ conversation: "mind@ana", types: ["message"] }), []);

      // the agent reads it when something else wakes it, and its send there is asked about
      await log.publish(principalMsg("mind@ana", "anotá leche en mi chat"));
      await waitFor(async () => (await log.read({ types: ["permission_request"] })).length === 1);
      assert(saw.includes("comprar pan"));
      const [card] = await log.read({ types: ["permission_request"] });

      // a verdict in the chat is words in the chat
      await note({ type: "text", kind: "text", text: "/y" });
      await note({ type: "data", kind: "reaction", data: { name: "thumbsup", unicode: "👍" } });
      await settle();
      assertEquals(await log.read({ types: ["permission_response"] }), []);
      assertEquals(await inChat(), ["comprar pan", "/y", "reaction"]);

      // approved where it was asked, it lands there once, on the account the chat is on
      await log.publish({
        ts: new Date().toISOString(),
        type: "permission_response",
        payload: { ref_id: card.payload!.ref_id },
        envelope: principalMsg("mind@ana", "").envelope,
        parts: [{
          type: "data",
          kind: "permission_response",
          data: { behavior: "allow", scope: "once" },
        }],
      } as Draft<Event>);
      await waitFor(async () => (await inChat()).length === 4);
      await settle();
      assertEquals(await inChat(), ["comprar pan", "/y", "reaction", "leche"]);
      const [sent] = (await log.read({ conversation: chat, types: ["message"] })).slice(-1);
      assertEquals([sent.envelope.service, sent.envelope.connection_address], [service, at]);
      assertEquals(sent.agent, { id: "ana", session_id: "mind" });
      assertEquals(sent.extra?.via, undefined);

      // the mirror back on: the same send is one to the mind, refused before anybody is asked
      await log.upsertConnections([{ ...own, extra: { ...own.extra, unmirrored: null } }]);
      await log.publish(principalMsg("mind@ana", "¿y otra vez?"));
      const refused = async () =>
        (await log.read({ types: ["tool_result"] }) as ToolResultEvent[])
          .map((e) => e.parts[0].data).filter((d) => d.is_error);
      await waitFor(async () => (await refused()).length === 1);
      assertStringIncludes(String((await refused())[0].output), "that address is your principal");
      assertEquals((await log.read({ types: ["permission_request"] })).length, 1);
    } finally {
      await main.stop();
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test("config.yaml declares the agent: its settings are leaves of its own scope, its handles the row's (§9)", async () => {
  const { root, dir } = await orgDir({
    // shared.agents' keys, set for this agent — plus the handles a human knows it by
    ana: { model: "claude-y", effort: "low", identity: { email: "ana@org.example" } },
  });
  const { transport } = scripted([reply("hola")]);
  const main = await start({ dir, root, debounceMs: 0 }, {
    transport,
  });
  try {
    assertEquals(await identities(main.log), [{
      agentId: "ana",
      mind: "mind@ana",
      email: "ana@org.example",
    }]);
    // what the file set is a row each; what it left out is no row, and inherits
    assertEquals(await main.log.config("agents.ana"), [
      { scope: "agents.ana", key: "effort", value: "low" },
      { scope: "agents.ana", key: "model", value: "claude-y" },
    ]);
    assertEquals(await main.log.config("shared.agents"), [
      { scope: "shared.agents", key: "maxTokens", value: 1024 },
      { scope: "shared.agents", key: "model", value: "claude-x" },
    ]);
    // the backlog floor is the row's, written once
    assertEquals(typeof (await main.log.agents())[0].since, "string");
    await main.log.publish(principalMsg("mind@ana", "hola ana"));
    await waitFor(async () =>
      (await main.log.read({ types: ["message"] })).some((e) =>
        e.agent?.id === "ana" && e.agent?.session_id === "mind"
      )
    );
  } finally {
    await main.stop();
  }
  // the override reached the transport, not just the mirror: usage metered claude-y
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(`${dir}/log/log.db`);
  const rows = db.prepare("SELECT model FROM usage").all();
  db.close();
  await Deno.remove(root, { recursive: true });
  assertEquals(rows, [{ model: "claude-y" }]);
});

Deno.test("derived policy: another agent's mind is invisible — no spurious turn (§6)", async () => {
  const { root, dir } = await orgDir({ ana: {}, bo: {} });
  const { transport, calls } = scripted([reply("hola")]);
  const main = await start({ dir, root, debounceMs: 0 }, {
    transport,
  });
  try {
    await main.log.publish(principalMsg("mind@ana", "hola ana"));
    await waitFor(async () =>
      (await main.log.read({ types: ["message"] })).some((e) =>
        e.agent?.id === "ana" && e.agent?.session_id === "mind"
      )
    );
    await new Promise((r) => setTimeout(r, 300)); // room for any spurious bo turn
    assertEquals(calls(), 1); // bo's tail never delivered ana's mind; bo's boot read saw nothing
  } finally {
    await main.stop();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("team chat: sending to a peer's NAME canonicalizes to a DM and enrolls both (§6)", async () => {
  const { root, dir } = await orgDir({ ana: {}, bo: {} });
  // ana's first think emits a send to "bo"; every later think closes tersely (empty script)
  const { transport } = scripted([
    canned([{ kind: "tool_use", name: "send", input: { to: "bo", text: "hola bo" } }], "tool_use"),
  ]);
  const main = await start({ dir, root, debounceMs: 0 }, {
    transport,
  });
  try {
    await main.log.publish(principalMsg("mind@ana", "decile hola a bo"));
    await waitFor(async () =>
      (await main.log.read({ conversation: "mind@ana,mind@bo" })).length > 0
    );
    // a word to a peer stays in the org: the default table lets it through unasked (§9)
    assertEquals(await main.log.read({ types: ["permission_request"] }), []);
    // the executor canonicalized the name and enrolled the pair — visibility is membership
    assert(await main.log.isMember("local", "default", "mind@ana,mind@bo", "ana", "mind"));
    assert(await main.log.isMember("local", "default", "mind@ana,mind@bo", "bo", "mind"));
    const [dm] = await main.log.read({ conversation: "mind@ana,mind@bo" });
    assertEquals(dm.agent, { id: "ana", session_id: "mind" });
  } finally {
    await main.stop();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("team chat: a list opens a direct room of its members, the sender among them, in any order (§6)", async () => {
  const { root, dir } = await orgDir({ ana: {}, bo: {}, cy: {} });
  const { transport } = scripted([
    canned([{ kind: "tool_use", name: "send", input: { to: "cy, bo", text: "hola" } }], "tool_use"),
  ]);
  const main = await start({ dir, root, debounceMs: 0 }, {
    transport,
  });
  try {
    await main.log.publish(principalMsg("mind@ana", "armá un grupo con bo y cy"));
    const room = "mind@ana,mind@bo,mind@cy";
    await waitFor(async () => (await main.log.read({ conversation: room })).length > 0);
    for (const who of ["ana", "bo", "cy"]) {
      assert(await main.log.isMember("local", "default", room, who, "mind"));
    }
    const [line] = await main.log.read({ conversation: room });
    assertEquals(line.envelope.conversation.kind, "direct");
    assertEquals(line.agent, { id: "ana", session_id: "mind" });
  } finally {
    await main.stop();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("team chat: a list with a subject opens a room of its own — `#ops` a channel, recorded and enrolled (§6)", async () => {
  const { root, dir } = await orgDir({ ana: {}, bo: {}, cy: {} });
  const { transport } = scripted([
    canned(
      [{ kind: "tool_use", name: "send", input: { to: "bo,cy", subject: "#ops", text: "hola" } }],
      "tool_use",
    ),
  ]);
  const main = await start({ dir, root, debounceMs: 0 }, {
    transport,
  });
  try {
    await main.log.publish(principalMsg("mind@ana", "abrí #ops con bo y cy"));
    await waitFor(async () => (await main.log.conversations()).length > 0);
    const [ops] = await main.log.conversations();
    assertEquals([ops.name, ops.kind, ops.service], ["ops", "channel", "local"]);
    await waitFor(async () => (await main.log.read({ conversation: ops.address })).length > 0);
    const [line] = await main.log.read({ conversation: ops.address });
    assertEquals(line.envelope.conversation, {
      address: ops.address,
      kind: "channel",
      name: "ops",
    });
    assertEquals(await main.log.membersOf("local", "default", ops.address), [
      { agentId: "ana", sessionId: "mind" },
      { agentId: "bo", sessionId: "mind" },
      { agentId: "cy", sessionId: "mind" },
    ]);
  } finally {
    await main.stop();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("team chat: `conversation` adds, renames, lists and leaves — each change said in the room, the last one out closing it (§6)", async () => {
  // ana's sends go unasked, so the script's steps run in the order written
  const { root, dir } = await orgDir({
    ana: { rules: [{ tool: "*", action: "allow" }] },
    bo: {},
    cy: {},
  });
  const { transport } = scripted([
    canned(
      [{ kind: "tool_use", name: "send", input: { to: "bo", subject: "ops", text: "hola" } }],
      "tool_use",
    ),
    // the room is found this time, not made: it opens once
    canned(
      [{ kind: "tool_use", name: "send", input: { to: "bo", subject: "ops", text: "¿y?" } }],
      "tool_use",
    ),
    canned([{
      kind: "tool_use",
      name: "conversation",
      input: { action: "add", which: "ops", who: "cy" },
    }], "tool_use"),
    canned([{
      kind: "tool_use",
      name: "conversation",
      input: { action: "rename", which: "ops", name: "#ops-q4" },
    }], "tool_use"),
    canned([{ kind: "tool_use", name: "conversation", input: { action: "show" } }], "tool_use"),
    canned([{
      kind: "tool_use",
      name: "conversation",
      input: { action: "remove", which: "ops-q4", who: "bo, cy" },
    }], "tool_use"),
    canned([{
      kind: "tool_use",
      name: "conversation",
      input: { action: "leave", which: "ops-q4" },
    }], "tool_use"),
    canned([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  // the script is ana's: bo and cy wake on the words said in the room and answer nothing
  const { transport: quiet } = scripted([]);
  const byAgent: ModelTransport = (params, emit, meta, signal) =>
    (JSON.stringify(params.system).includes("self: ana") ? transport : quiet)(
      params,
      emit,
      meta,
      signal,
    );
  const main = await start({ dir, root, debounceMs: 0 }, {
    transport: byAgent,
  });
  try {
    await main.log.publish(
      principalMsg("mind@ana", "armá ops con bo, sumá a cy, y después cerralo"),
    );
    // seven outcomes: the two sends, then the five room calls
    await waitFor(async () => (await main.log.read({ types: ["tool_result"] })).length >= 7, 8000);
    const results = (await main.log.read({ types: ["tool_result"] })) as ToolResultEvent[];
    const outputs = results.map((r) => r.parts[0].data.output);
    const [ops] = await main.log.conversations();
    assertEquals(ops, undefined); // closed: the last one out
    const row = (await main.log.conversation(
      "local",
      "default",
      String((outputs[2] as { address: string }).address),
    ))!;
    assertEquals([row.name, row.kind], ["ops-q4", "group"]); // renamed, the kind kept, the `#` not a switch
    // add: cy enrolled; show: the room listed as one of ana's; remove and leave: nobody left
    assertEquals((outputs[2] as { members: string[] }).members, ["mind@ana", "mind@bo", "mind@cy"]);
    assertEquals((outputs[4] as { rooms: unknown[] }).rooms, [{
      name: "ops-q4",
      kind: "group",
      address: row.address,
      members: ["mind@ana", "mind@bo", "mind@cy"],
      member: true,
    }]);
    assertEquals(outputs[6], {
      name: "ops-q4",
      kind: "group",
      address: row.address,
      members: [],
      closed: true,
    });
    assertEquals(await main.log.membersOf("local", "default", row.address), []);
    // every change was said in the room as its own line, from ana, under the room's name at
    // the time
    const said = (await main.log.read({ conversation: row.address, types: ["message"] }))
      .filter((e) => e.agent?.id === "ana")
      .map((e) => {
        const p = e.parts[0];
        return [
          p.type === "text" ? p.text : p.type === "data" ? p.data : p.type,
          e.envelope.conversation.name,
        ];
      });
    assertEquals(said, [
      [
        {
          state: "created",
          name: "ops",
          joined: [{ address: "mind@ana" }, { address: "mind@bo" }],
        },
        "ops",
      ],
      ["hola", "ops"],
      ["¿y?", "ops"],
      [{ joined: [{ address: "mind@cy" }], reason: "added" }, "ops"],
      [{ name: "ops-q4", was: "ops" }, "ops-q4"],
      [
        { left: [{ address: "mind@bo" }, { address: "mind@cy" }], reason: "removed" },
        "ops-q4",
      ],
      [{ left: [{ address: "mind@ana" }], state: "closed" }, "ops-q4"],
    ]);
  } finally {
    await main.stop();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("send anchors to the conversation's own connection — a reply lands where it came from (§4)", async () => {
  const { root, dir } = await orgDir({ ana: {} });
  const { transport } = scripted([
    canned([{
      kind: "tool_use",
      name: "send",
      input: { to: "C1", text: "on it" },
    }], "tool_use"),
  ]);
  const main = await start({ dir, root, debounceMs: 0 }, {
    transport,
  });
  try {
    // the world speaks first: the inbound stamps the conversation's anchor + kind
    await main.log.upsertConnections([{ service: "slack", address: "T1", agentId: "ana" }]);
    await main.log.upsertMemberships([
      { service: "slack", connection: "T1", conversation: "C1", agentId: "ana" },
    ]);
    await main.log.publish({
      ts: new Date().toISOString(),
      type: "message",
      envelope: {
        service: "slack",
        connection_address: "T1",
        conversation: { address: "C1", kind: "channel" },
        sender: { address: "U7" },
      },
      parts: [{ type: "text", kind: "text", text: "@ana ping" }],
    } as Draft<Event>);
    // …and the principal sends the agent in. A channel line — even one saying its name — is
    // ambient now (§2 attention: the summons is the mind alias), so the poke comes from
    // the session's own room
    await main.log.publish(principalMsg("mind@ana", "contestá en C1"));
    await waitFor(async () => (await main.log.read({ types: ["permission_request"] })).length > 0);
    const [req] = await main.log.read({ types: ["permission_request"] });
    await main.log.publish({
      ts: new Date().toISOString(),
      type: "permission_response",
      payload: { ref_id: (req as { payload: { ref_id: string } }).payload.ref_id },
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: "mind@ana" },
      },
      parts: [{
        type: "data",
        kind: "permission_response",
        data: { behavior: "allow", scope: "once" },
      }],
    } as Draft<Event>);
    await waitFor(async () =>
      (await main.log.read({ conversation: "C1" })).some((e) => e.agent !== undefined)
    );
    const out = (await main.log.read({ conversation: "C1" }))
      .find((e) => e.agent !== undefined)!;
    // NOT local/default: the dispatcher's filter and the policy both key on this envelope
    assertEquals(out.envelope.service, "slack");
    assertEquals(out.envelope.connection_address, "T1");
    assertEquals(out.envelope.conversation.kind, "channel");
  } finally {
    await main.stop();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("policy partitions the fan-out: each agent's subscription delivers only its view (§6)", async () => {
  const dir = await Deno.makeTempDir();
  const { transport, calls } = scripted([reply("para vos")]);
  const main = await start({
    dir,
    debounceMs: 0,
    principals: [
      agent("1", onlyIn("mind@a1")),
      agent("2", onlyIn("mind@a2")),
    ],
  }, { transport });
  try {
    await main.log.publish(principalMsg("mind@a1", "hola a1"));
    await waitFor(async () =>
      (await main.log.read({ types: ["message"] })).some((e) => e.agent?.id === "a1")
    );
    await new Promise((r) => setTimeout(r, 300)); // let any spurious a2 turn surface
    assertEquals(calls(), 1); // a2's tail never even delivered — a1's mind isn't in its view
    const agentMsgs = (await main.log.read({ types: ["message"] }))
      .filter((e) => e.agent !== undefined);
    assertEquals(agentMsgs.length, 1);
    assert(agentMsgs[0].agent?.id === "a1");
    assertEquals(agentMsgs[0].envelope.conversation.address, "mind@a1");
  } finally {
    await main.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a named session wakes on its dm and answers in its own room (§4)", async () => {
  const dir = await Deno.makeTempDir();
  const { transport } = scripted([reply("en eso estoy")]);
  // the mind's view is pinned to its own room so the dm line is the named session's alone
  const main = await start({
    dir,
    debounceMs: 0,
    principals: [agent("1", onlyIn("mind@a1"))],
  }, { transport });
  try {
    const dm = "build@a1,mind@a1";
    // what the mind's send would have written: the room, both ends enrolled (§4)
    await main.log.upsertMemberships([
      {
        service: "local",
        connection: "default",
        conversation: dm,
        agentId: "a1",
        sessionId: "mind",
      },
      {
        service: "local",
        connection: "default",
        conversation: dm,
        agentId: "a1",
        sessionId: "build",
      },
    ]);
    await main.log.publish({
      ts: new Date().toISOString(),
      type: "message",
      agent: { id: "a1", session_id: "mind" },
      payload: { turn_id: "T9" },
      envelope: { service: "local", connection_address: "default", conversation: { address: dm } },
      parts: [{ type: "text", kind: "text", text: "seguí con el refactor" }],
    } as Draft<Event>);
    // the dm's address names the session (§4): main built a runner on first contact, the
    // session woke REACTIVELY (no digest), and its closing landed in its own room
    await waitFor(async () => (await main.log.read({ conversation: "build@a1" })).length > 0);
    const [r] = await main.log.read({ conversation: "build@a1" });
    assertEquals(r.agent, { id: "a1", session_id: "build" });
  } finally {
    await main.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the mirror is main's own subscription: an alias inbound reaches the mind (§4)", async () => {
  const dir = await Deno.makeTempDir();
  const { transport } = scripted([reply("dale")]);
  // the mirror copies into the MIND session's room — the pair names it (§4)
  const ana = agent("1", { agentId: "ana", sessionId: "mind" });
  const main = await start({
    dir,
    debounceMs: 0,
    principals: [ana],
    // an owned WhatsApp grant: its self-chat IS the alias, derived from the number (§4)
    connections: [{ service: "whatsapp", address: "549", agentId: "ana" }],
  }, { transport });
  const words = (e: Event) =>
    ((e as MessageEvent).parts ?? []).filter((p) => p.type === "text")
      .map((p) => (p as { text: string }).text).join("");
  try {
    await main.log.publish({
      ts: new Date().toISOString(),
      type: "message",
      envelope: {
        service: "whatsapp",
        connection_address: "549",
        conversation: { address: "549", kind: "direct" },
        external_id: "wa:1",
      },
      parts: [{ type: "text", kind: "text", text: "che" }],
    } as Draft<Event>);
    // nothing but `start` is running — no standalone process copies this
    await waitFor(async () =>
      (await main.log.read({ conversation: "mind@ana", types: ["message"] })).length >= 2
    );
    const mind = await main.log.read({ conversation: "mind@ana", types: ["message"] });
    // the copy is the one carrying provenance — `extra.via` is the mirror's signature
    const copy = mind.find((e) => e.extra?.via !== undefined);
    assert(copy, "no mirrored copy reached the mind");
    assertEquals(words(copy), "che");
    // …and the mind is live in the same process: the agent answered into it
    assert(
      mind.some((e) =>
        e.agent?.id === "ana" && e.agent?.session_id === "mind" && e.payload?.turn_id !== undefined
      ),
    );
  } finally {
    await main.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a line a surface took in while the org was down reaches the mind at the next start, once (§4)", async () => {
  const dir = await Deno.makeTempDir();
  let calls = 0;
  const transport: ModelTransport = () => Promise.resolve(reply(`answer ${++calls}`));
  const run = () =>
    start({
      dir,
      debounceMs: 0,
      // as the derived policy has it: a surface's own room is hidden from the agent
      principals: [agent("1", { agentId: "ana", ...onlyIn("mind@ana") })],
      connections: [{ service: "whatsapp", address: "549", agentId: "ana" }],
    }, { transport });
  const line = (n: number, text: string, over: Partial<Event> = {}): Draft<Event> => ({
    ts: new Date(Date.now() - 48 * 3_600_000).toISOString(), // the stop may have been a long one
    type: "message",
    envelope: {
      service: "whatsapp",
      connection_address: "549",
      conversation: { address: "549", kind: "direct" },
      external_id: `wa:${n}`,
    },
    parts: [{ type: "text", kind: "text", text }],
    ...over,
  } as Draft<Event>);
  const down = async (write: (log: Log) => Promise<unknown>) => {
    const log = await openLog(`${dir}/log`);
    await write(log);
    await log.close();
  };
  // a run of the org until `expected` stands in the mind, copied from the surface in that
  // order, and nothing is left to answer; what it asked of the model
  const told = async (expected: string[], during?: Draft<Event>) => {
    const before = calls;
    const main = await run();
    try {
      if (during) await main.log.publish(during);
      let copies: string[] = [];
      await waitFor(async () => {
        const mind = await main.log.read({ conversation: "mind@ana", types: ["message"] });
        copies = mind.filter((e) => e.extra?.via).map((e) =>
          (e as MessageEvent).parts.map((p) => p.type === "text" ? p.text : "").join("")
        );
        return copies.length >= expected.length &&
          (mind.length === 0 || mind.at(-1)!.payload?.turn_id !== undefined);
      }, 10_000);
      await new Promise((r) => setTimeout(r, 300)); // and nothing more comes of it
      assertEquals(copies, expected);
      return calls - before;
    } finally {
      await main.stop();
    }
  };
  try {
    // before the org ever ran: a surface starts mid-stream, and nothing of it is copied
    await down(async (log) => {
      await log.upsertConnections([{ service: "whatsapp", address: "549" }]);
      await log.publish(line(1, "before the first start"));
    });
    const lines = ["while it runs"];
    assertEquals(await told(lines, line(2, lines[0])), 1);

    // a long stop: every line in order, read together and not a turn each. The harness's own
    // words on the surface are copies, and stay there
    const many = Array.from({ length: 60 }, (_, i) => `down ${i}`);
    await down((log) =>
      log.publish([
        ...many.map((text, i) => line(10 + i, text)),
        line(90, "`[system]` checkpoint failed", {
          agent: { id: "ana" },
          extra: { via: { event: newId(), service: "local", conversation: "mind@ana" } },
        }),
      ])
    );
    lines.push(...many);
    const turns = await told(lines);
    assert(turns >= 1 && turns <= 3, `${turns} turns`);

    // a run that died with the line in the mind and no answer: answered, never told twice
    await down(async (log) => {
      const [from] = await log.publish([line(91, "the last one")]) as Event[];
      await log.publish({
        ...principalMsg("mind@ana", "the last one"),
        agent: { id: "ana", session_id: "mind" },
        extra: { via: { event: from.id, service: "whatsapp", connection: "549" } },
      });
    });
    lines.push("the last one");
    assertEquals(await told(lines), 1);
    assertEquals(await told(lines), 0); // and nothing at the start after
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an answer that ends as the org stops crosses to its chat, and a line that lands meanwhile is answered at the next start (§4)", async () => {
  const dir = await Deno.makeTempDir();
  let answer!: () => void;
  const thinking = new Promise<void>((r) => (answer = r));
  let calls = 0;
  const transport: ModelTransport = async () => {
    if (++calls === 1) await thinking;
    return reply(`answer ${calls}`);
  };
  const run = () =>
    start({
      dir,
      debounceMs: 0,
      principals: [agent("1", { agentId: "ana", ...onlyIn("mind@ana") })],
      connections: [{ service: "whatsapp", address: "549", agentId: "ana" }],
    }, { transport });
  const line = (text: string): Draft<Event> => ({
    ts: new Date().toISOString(),
    type: "message",
    envelope: {
      service: "whatsapp",
      connection_address: "549",
      conversation: { address: "549", kind: "direct" },
      external_id: `wa:${text}`,
    },
    parts: [{ type: "text", kind: "text", text }],
  } as Draft<Event>);
  // what stands in the chat, once the org is down
  const chat = async (log: Log) =>
    (await log.read({ conversation: "549", types: ["message"] })).map((e) =>
      (e as MessageEvent).parts.map((p) => p.type === "text" ? p.text : "").join("")
    );
  try {
    const main = await run();
    await main.log.publish(line("first"));
    await waitFor(() => calls === 1, 20_000);
    const stopping = main.stop();
    await main.log.publish(line("second")); // the surface still takes lines in
    answer();
    await stopping;
    const log = await openLog(`${dir}/log`);
    const said = await chat(log);
    await log.close();
    assertEquals(said.length, 3);
    assertStringIncludes(said[2], "answer 1");

    const again = await run();
    try {
      await waitFor(async () => (await chat(again.log)).length === 4, 20_000);
      assertStringIncludes((await chat(again.log))[3], "answer 2");
    } finally {
      await again.stop();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test({
  name: "the door discloses the turn's edges: busy at the decision, idle with the cursor",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const dir = await Deno.makeTempDir();
    const { transport } = scripted([reply("hecho")]);
    const main = await start({ dir, debounceMs: 0, principals: [agent("1")] }, { transport });
    try {
      const conn = await Deno.connect({ transport: "unix", path: principalDoor(dir, "a1") });
      const statuses: { status: string; after?: string }[] = [];
      const replies: ((r: Record<string, unknown>) => void)[] = [];
      (async () => {
        const lines = conn.readable
          .pipeThrough(new TextDecoderStream())
          .pipeThrough(new TextLineStream());
        for await (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (msg.event !== undefined || msg.delta !== undefined) continue;
          else if (msg.ok !== undefined) replies.shift()?.(msg);
          else if (msg.status !== undefined) statuses.push(msg as { status: string });
        }
      })().catch(() => {/* hang-up */});
      const request = async (req: Record<string, unknown>) => {
        const p = new Promise<Record<string, unknown>>((r) => replies.push(r));
        await conn.write(new TextEncoder().encode(JSON.stringify(req) + "\n"));
        return await p;
      };
      await request({ op: "tail" });
      const r = await request({ op: "message", text: "hola", sender: { address: "ana" } });
      const id = r.id as string;
      // the ending an attach client waits for: idle whose cursor covers its own write
      await waitFor(() => statuses.some((s) => s.status === "idle" && (s.after ?? "") >= id));
      // …and the turn's opening edge came through first
      assertEquals(statuses[0]?.status, "busy");
      conn.close();
    } finally {
      await main.stop();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

/** The principal's cancel, as the door lands it: a control row in the session's room. */
function cancel(mind: string): Draft<Event> {
  return {
    ts: new Date().toISOString(),
    type: "control",
    payload: { control: "cancel" },
    agent: { id: mind.split("@")[1], session_id: mind.split("@")[0] },
    envelope: { service: "local", connection_address: "default", conversation: { address: mind } },
    parts: [{ type: "text", kind: "text", text: "/cancel" }],
  } as Draft<Event>;
}

Deno.test("a cancel mid-act kills the running tool: its result says so and the turn stops", async () => {
  const dir = await Deno.makeTempDir();
  const command = `echo started; touch ${dir}/started; sleep 10`;
  const { transport, calls } = scripted([
    canned([{ kind: "tool_use", name: "bash", input: { command } }], "tool_use"),
    reply("never"),
  ]);
  const main = await start({ dir, debounceMs: 0, principals: [agent("1")] }, { transport });
  try {
    await main.log.publish(principalMsg("mind@a1", "hacé algo largo"));
    await waitFor(() => Deno.stat(`${dir}/started`).then(() => true, () => false), 20_000);
    await main.log.publish(cancel("mind@a1"));
    await waitFor(async () => (await main.log.read({ types: ["tool_result"] })).length === 1);
    const [result] = await main.log.read({ types: ["tool_result"] }) as ToolResultEvent[];
    assertEquals(result.parts[0].data.cancelled, true);
    assertEquals(result.parts[0].data.is_error, true);
    assert(String(result.parts[0].data.output).includes("started")); // what ran, kept
    // the principal's row is the whole of the cut: the harness adds no word of its own
    assertEquals((await main.log.read({ types: ["control"] })).length, 1);
    assertEquals(await main.log.read({ types: ["error"] }), []); // nothing failed
    await new Promise((r) => setTimeout(r, 300)); // the agent idles on it: no further step
    assertEquals(calls(), 1);
  } finally {
    await main.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a command that outlives its wait wakes the agent with its end, told against the call", async () => {
  const dir = await Deno.makeTempDir();
  const { transport: script, calls } = scripted([
    canned(
      [{ kind: "tool_use", name: "bash", input: { command: "sleep 0.4; echo built", wait: 0 } }],
      "tool_use",
    ),
    reply("lo dejé compilando"),
    reply("compiló"),
  ]);
  const requests: string[] = [];
  const transport: ModelTransport = (params, emit) => {
    requests.push(JSON.stringify(params.messages));
    return script(params, emit);
  };
  const main = await start({ dir, debounceMs: 0, principals: [agent("1")] }, { transport });
  try {
    await main.log.publish(principalMsg("mind@a1", "compilá"));
    // the call answers at once, async, and the turn closes on it
    await waitFor(() => calls() === 2);
    const [answer] = await main.log.read({ types: ["tool_result"] }) as ToolResultEvent[];
    assertEquals(answer.payload.async, true);
    // the command's end is an update on the call, and it wakes a turn of its own
    await waitFor(() => calls() === 3);
    const results = await main.log.read({ types: ["tool_result"] }) as ToolResultEvent[];
    const update = results.find((e) => e.payload.update)!;
    assertEquals(update.payload.ref_id, answer.payload.ref_id);
    assertEquals(update.payload.final, true);
    assert(
      requests[2].includes(
        '<system kind=\\"tool_result\\" update final>bash(sleep 0.4; echo built) → exited 0 after',
      ),
      requests[2],
    );
    assert(requests[2].includes("built"));
  } finally {
    await main.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a command the last run answered async and never ended is told lost at boot", async () => {
  const dir = await Deno.makeTempDir();
  const pre = await openLog(`${dir}/log`);
  const here = {
    service: "local" as const,
    connection_address: "default",
    conversation: { address: "mind@a1" },
  };
  const self = { id: "a1", session_id: "mind" };
  const T0 = newId(); // the last run's turn: ids order turns, so a real one
  await pre.publish(principalMsg("mind@a1", "levantá el server"));
  const use = await pre.publish({
    ts: new Date().toISOString(),
    type: "tool_use",
    payload: { turn_id: T0 },
    agent: self,
    envelope: here,
    parts: [{
      type: "data",
      kind: "tool_use",
      data: { name: "bash", input: { command: "make serve", wait: 0 } },
    }],
  });
  await pre.publish({
    ts: new Date().toISOString(),
    type: "tool_result",
    payload: { turn_id: T0, ref_id: use!.id, async: true },
    agent: self,
    envelope: here,
    parts: [{ type: "data", kind: "tool_result", data: { output: "[still running after 0s]" } }],
  });
  await pre.publish({
    ts: new Date().toISOString(),
    type: "message",
    payload: { turn_id: T0, stop_reason: "end_turn" },
    agent: self,
    envelope: here,
    parts: [{ type: "text", kind: "text", text: "quedó corriendo" }],
  });
  await pre.close();

  const { transport: script, calls } = scripted([reply("se cayó, lo vuelvo a levantar")]);
  const requests: string[] = [];
  const transport: ModelTransport = (params, emit) => {
    requests.push(JSON.stringify(params.messages));
    return script(params, emit);
  };
  const main = await start({ dir, debounceMs: 0, principals: [agent("1")] }, { transport });
  try {
    await waitFor(() => calls() === 1);
    const results = await main.log.read({ types: ["tool_result"] }) as ToolResultEvent[];
    const update = results.find((e) => e.payload.update)!;
    assertEquals(update.payload.ref_id, use!.id);
    assertEquals(update.payload.final, true);
    assert(
      requests[0].includes(
        '<system kind=\\"tool_result\\" update final>bash(make serve) → lost when the harness went down',
      ),
      requests[0],
    );
    assertEquals(await main.log.unended("bash"), []); // told once
  } finally {
    await main.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a cancel mid-think aborts the model call: no reply, the turn ends on the cancel", async () => {
  const dir = await Deno.makeTempDir();
  let entered!: () => void;
  const calling = new Promise<void>((r) => (entered = r));
  let calls = 0;
  // a model call that runs until its signal says otherwise — the SDK's own abort shape
  const transport: ModelTransport = (_params, _emit, _meta, signal) => {
    calls++;
    entered();
    return new Promise((_, reject) =>
      signal!.addEventListener("abort", () => reject(new Error("Request was aborted.")))
    );
  };
  const main = await start({ dir, debounceMs: 0, principals: [agent("1")] }, { transport });
  try {
    await main.log.publish(principalMsg("mind@a1", "pensá mucho"));
    await calling;
    await main.log.publish(cancel("mind@a1"));
    await waitFor(async () => !(await main.log.lock("turn-mind@a1").held())); // the turn ended
    assertEquals((await main.log.read({ types: ["control"] })).length, 1); // the cancel alone
    assertEquals(await main.log.read({ types: ["error"] }), []); // nothing failed
    assertEquals((await main.log.read({ types: ["message"] })).filter((e) => e.agent).length, 0);
    await new Promise((r) => setTimeout(r, 300));
    assertEquals(calls, 1); // no retry: the principal spoke, not the weather
  } finally {
    await main.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a person alone (mind: false, §4): a registry row, a door, no session, no workspace", async () => {
  const { root, dir } = await orgDir({
    ventas: { identity: { name: "Ventas", phone: "549117770000" } },
    sol: { identity: { name: "Sol", phone: "549115550002" }, mind: false },
  });
  const { transport } = scripted([reply("hola")]);
  const main = await start({ dir, root, debounceMs: 0 }, {
    transport,
  });
  try {
    assertEquals(await identities(main.log), [
      {
        agentId: "sol",
        mind: "mind@sol",
        name: "Sol",
        phone: "549115550002",
        runs: false,
      },
      {
        agentId: "ventas",
        mind: "mind@ventas",
        name: "Ventas",
        phone: "549117770000",
      },
    ]);
    await Deno.stat(`${dir}/agents/ventas/instructions.md`); // a workspace, seeded
    // a person alone has a DOOR — its socket is all the folder holds — and no workspace
    await Deno.stat(`${dir}/agents/sol/door.sock`);
    await assertRejects(
      () => Deno.stat(`${dir}/agents/sol/instructions.md`),
      Deno.errors.NotFound,
    );
    // the org number, paired to nobody: ventas owns no account, so the org's people steer
    // it — sol, a person alone
    await main.log.upsertConnections([
      { service: "whatsapp", address: "549117770000", credentialKey: "whatsapp:549117770000" },
    ]);
    assertEquals(await main.log.principalsOf("ventas"), ["sol"]);
  } finally {
    await main.stop();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test({
  name: "presence: a turn over a fresh word says [agent thinking...] on the mirror's surface only",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const dir = await Deno.makeTempDir();
    // the scripted model, plus the one delta a script never emits on its own
    const { transport: base } = scripted([reply("dale")]);
    const transport: ModelTransport = (params, emit) => {
      emit?.({ kind: "thinking" });
      return base(params, emit);
    };
    // a wire conversation is the AMBIENT class, so the night would decide this test's
    // outcome by the hour it ran at: `sleepHours: null` makes the turn happen at 3am and
    // at noon alike
    const main = await start(
      { dir, debounceMs: 0, principals: [agent("1", { sleepHours: null })] },
      { transport },
    );
    try {
      // the number is a1's own: its self-chat is the mirror's surface (§4), so a word the
      // principal types there is both the wake and the reason to answer it out loud — the
      // mirror crosses it into the mind's room, which is where presence looks for them
      await main.log.upsertConnections([
        { service: "whatsapp", address: "5491155550109", agentId: "a1" },
      ]);
      await main.log.publish({
        ts: new Date().toISOString(),
        type: "message",
        envelope: {
          service: "whatsapp",
          connection_address: "5491155550109",
          conversation: { address: "5491155550109" },
          sender: { address: "5491155550109", name: "matias" },
        },
        parts: [{ type: "text", kind: "text", text: "¿estás?" }],
      } as Draft<MessageEvent>);

      // the fact lands in the mind's room, and the mirror carries it to the self-chat as
      // the tagged line — the whole path, main → presence → mirror → the surface's row
      const surface = async () =>
        (await main.log.read({ conversation: "5491155550109" }))
          .filter((e) => e.extra?.delta === true);
      await waitFor(async () => (await surface()).length > 0);
      const [said] = await surface();
      assertEquals(said.type, "message");
      assertEquals(said.agent, { id: "a1", session_id: "mind" });
      assertEquals(said.envelope.service, "whatsapp");
      assertEquals(said.envelope.connection_address, "5491155550109");
      assertEquals((said as MessageEvent).parts, [
        { type: "text", kind: "text", text: "`[agent thinking...]`" },
      ]);
      const [fact] = await main.log.read({ conversation: "mind@a1", types: ["delta"] });
      assertEquals(said.payload?.ref_id, fact.id);

      // and nowhere else: the turn ends, and the sender's conversation holds no presence —
      // only the mirror's surface heard it. The wire line and its mind copy are a turn each,
      // the second as soon as the first ends, so its line may be there by now too
      await waitFor(async () =>
        (await main.log.read({ types: ["message"] })).some((e) =>
          e.agent !== undefined && e.extra?.delta !== true
        )
      );
      const spoken = (await main.log.read({ types: ["message"] }))
        .filter((e) => e.extra?.delta === true)
        .map((e) => e.envelope.conversation.address);
      assertEquals([...new Set(spoken)], ["5491155550109"]);
    } finally {
      await main.stop();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

/** A client on an agent's door, on its principal's socket or on the one `path` names, by hand:
 *  newline-JSON requests answered in order. */
async function door(dir: string, agent: string, path = principalDoor(dir, agent)) {
  const conn = await Deno.connect({ transport: "unix", path });
  const replies: ((r: Record<string, unknown>) => void)[] = [];
  (async () => {
    const lines = conn.readable.pipeThrough(new TextDecoderStream())
      .pipeThrough(new TextLineStream());
    for await (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg.ok !== undefined) replies.shift()?.(msg);
    }
  })().catch(() => {/* hang-up */});
  const request = async (req: Record<string, unknown>) => {
    const reply = new Promise<Record<string, unknown>>((resolve) => replies.push(resolve));
    await conn.write(new TextEncoder().encode(JSON.stringify(req) + "\n"));
    return await reply;
  };
  return { conn, request };
}

Deno.test({
  name: "a named session searches the agent's past: the mind's room and the world alike (§6)",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const { root, dir } = await orgDir({ a1: {} });
    const { transport } = scripted([]);
    const main = await start({ dir, root, debounceMs: 0 }, {
      transport,
    });
    try {
      await main.log.upsertConnections([{
        service: "whatsapp",
        address: "5491155550109",
        agentId: "a1",
      }]);
      // history, not news: an imported row wakes nobody (§5), and `search` is its door
      await main.log.publish([
        { ...principalMsg("mind@a1", "el paciente pidió turno"), extra: { backfill: true } },
        {
          ts: new Date().toISOString(),
          type: "message",
          envelope: {
            service: "whatsapp",
            connection_address: "5491155550109",
            conversation: { address: "5492610000001" },
            sender: { address: "5492610000001", name: "Juan" },
          },
          parts: [{ type: "text", kind: "text", text: "hola, quería un turno" }],
          extra: { backfill: true },
        } as Draft<MessageEvent>,
      ]);
      const client = await door(dir, "a1", `${dir}/agents/a1/door.sock`);
      const page = async (ref: unknown) =>
        (await main.log.read({
          conversation: "build@a1",
          types: ["tool_result"],
        }) as ToolResultEvent[])
          .find((e) => e.payload.ref_id === ref)?.parts[0].data.output as string | undefined;
      // the session's window is its own room; its search is the agent's whole log — the
      // mind's room is a sibling's, and still the same past
      const q1 = await client.request(
        { op: "call", tool: "search", input: { in: "mind@a1" }, session: "build" },
      );
      await waitFor(async () => (await page(q1.id)) !== undefined);
      assert((await page(q1.id))!.includes("el paciente pidió turno"));
      // …and so is the world routed to the mind
      const q2 = await client.request(
        { op: "call", tool: "search", input: { text: "turno" }, session: "build" },
      );
      await waitFor(async () => (await page(q2.id)) !== undefined);
      const hits = (await page(q2.id))!;
      assert(hits.includes("el paciente pidió turno"));
      assert(hits.includes("hola, quería un turno"));
      client.conn.close();
    } finally {
      await main.stop();
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "a tail's model settings hold while the client is attached, and the hang-up restores the roster's (§9)",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const dir = await Deno.makeTempDir();
    const models: string[] = [];
    const { transport: base } = scripted([reply("dale"), reply("dale"), reply("dale")]);
    const transport: ModelTransport = (params, emit, meta, signal) => {
      models.push(params.model);
      return base(params, emit, meta, signal);
    };
    // the mind's view is pinned to its own room, so every model call here is the named
    // session's — the sequence of models is the sequence of its turns
    const main = await start({
      dir,
      debounceMs: 0,
      principals: [agent("1", onlyIn("mind@a1"))],
    }, { transport });
    try {
      const said = async () =>
        (await main.log.read({ conversation: "build@a1", types: ["message"] }))
          .filter((e) => e.agent?.session_id === "build" && e.payload?.turn_id !== undefined);
      // a provider that cannot run the model refuses the attach, before anything is tailing
      const client = await door(dir, "a1");
      const refused = await client.request(
        { op: "tail", session: "build", provider: "google", model: "claude-y" },
      );
      assertEquals(refused.ok, false);
      assertEquals(String(refused.error).includes("not a google model"), true);
      // the tail names the model: the session's next turn thinks with it
      const t = await client.request(
        { op: "tail", session: "build", model: "claude-y", effort: "high" },
      );
      assertEquals(t.ok, true);
      await client.request({ op: "message", text: "hola", session: "build" });
      await waitFor(async () => (await said()).length === 1);
      assertEquals(models.at(-1), "claude-y");
      // the client leaves: the roster's model is back for the next turn
      client.conn.close();
      const again = await door(dir, "a1");
      assertEquals((await again.request({ op: "tail", session: "build" })).ok, true);
      await again.request({ op: "message", text: "seguí", session: "build" });
      await waitFor(async () => (await said()).length === 2);
      assertEquals(models, ["claude-y", "claude-x"]);
      again.conn.close();
    } finally {
      await main.stop();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "an agent made while the org runs is brought up by a poke; retuned, paused and removed the same way, the others running on",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const { root, dir } = await orgDir({ ana: {} });
    const { transport } = scripted([
      reply("hola, soy bo"),
      reply("ahora con otro modelo"),
      reply("ana sigue aquí"),
      reply("de vuelta"),
    ]);
    let main = await start({ dir, root, debounceMs: 0 }, { transport });
    const said = async (agent: string) =>
      (await main.log.read({ types: ["message"] }))
        .filter((e) => e.agent?.id === agent && e.agent?.session_id === "mind")
        .map((e) => e.parts?.[0].type === "text" ? e.parts[0].text : "");
    const models = async (agentId: string) =>
      (await main.log.spend({ agentId })).map((u) => u.model);
    try {
      // a command writes the row, then tells main: up, with its home and its door
      await upsertAgent(root, main.log, "bo", { set: { model: "claude-y" } }, {
        docs: onFiles(dir),
      });
      assertEquals(await poke(root, { agent: "bo" }), "bo up");
      await Deno.stat(`${dir}/agents/bo/door.sock`);
      await main.log.publish(principalMsg("mind@bo", "hola bo"));
      await waitFor(async () => (await said("bo")).length === 1);
      assertEquals(await models("bo"), ["claude-y"]);

      // a change of settings is neither up nor down: the next turn runs on them
      await upsertAgent(root, main.log, "bo", { set: { model: "claude-z" } });
      assertEquals(await poke(root, { agent: "bo" }), "bo changed");
      await main.log.publish(principalMsg("mind@bo", "y ahora?"));
      await waitFor(async () => (await said("bo")).length === 2);
      assertEquals(await models("bo"), ["claude-y", "claude-z"]);

      // paused: down, its door still open on its rooms, and a line to it wakes nobody
      await upsertAgent(root, main.log, "bo", { set: { mind: false } });
      assertEquals(await poke(root, { agent: "bo" }), "bo paused");
      await Deno.stat(`${dir}/agents/bo/door.sock`);
      await main.log.publish(principalMsg("mind@bo", "estás?"));
      // the others ran on through all of it
      await main.log.publish(principalMsg("mind@ana", "hola ana"));
      await waitFor(async () => (await said("ana")).length === 1);
      assertEquals((await said("bo")).length, 2);

      // unpaused: up again, and the line that waited is owed to it
      await upsertAgent(root, main.log, "bo", { set: { mind: true } });
      assertEquals(await poke(root, { agent: "bo" }), "bo up");
      await waitFor(async () => (await said("bo")).length === 3);

      // no agent named: every row reconciled
      assertEquals(await poke(root), "ana changed · bo changed");

      // a boot leaves an agent the file does not declare alone: it is a row, and it runs
      await main.stop();
      main = await start({ dir, root, debounceMs: 0 }, { transport });
      assertEquals((await main.log.agents()).map((a) => [a.agentId, a.runs !== false]), [
        ["ana", true],
        ["bo", true],
      ]);
      assertEquals(await poke(root, { agent: "bo" }), "bo changed");

      // removed: main brings it down, then its rows and its folder go
      await removeAgent(root, main.log, "bo");
      assertEquals((await main.log.agents()).map((a) => a.agentId), ["ana"]);
      assertEquals(await Deno.stat(`${dir}/agents/bo`).catch(() => null), null);
      assertEquals(await poke(root, { agent: "bo" }), "bo is not running");
      // what it wrote stays in the log
      assertEquals((await said("bo")).length, 3);
    } finally {
      await main.stop();
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "a write to the store nobody pokes about is read at the next turn: main reads the org on each use",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const { root, dir } = await orgDir({ ana: {} });
    const { transport } = scripted([reply("uno"), reply("dos"), reply("tres")]);
    const main = await start({ dir, root, debounceMs: 0 }, { transport });
    const said = async () =>
      (await main.log.read({ types: ["message"] }))
        .filter((e) => e.agent?.id === "ana" && e.agent?.session_id === "mind").length;
    try {
      await main.log.publish(principalMsg("mind@ana", "hola"));
      await waitFor(async () => (await said()) === 1);
      // a hand edit of the row: no command, no poke
      await main.log.setConfig([{ scope: "agents.ana", key: "model", value: "claude-hand" }]);
      await main.log.publish(principalMsg("mind@ana", "¿y ahora?"));
      await waitFor(async () => (await said()) === 2);
      await main.log.publish(principalMsg("mind@ana", "¿seguro?"));
      await waitFor(async () => (await said()) === 3);
      assertEquals((await main.log.spend({ agentId: "ana" })).at(-1)?.model, "claude-hand");
    } finally {
      await main.stop();
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "a tune outlives every store write while its client is attached, and ends with the hang-up",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const { root, dir } = await orgDir({ ana: {} });
    const { transport } = scripted([reply("uno"), reply("dos"), reply("tres")]);
    const main = await start({ dir, root, debounceMs: 0 }, { transport });
    const said = async () =>
      (await main.log.read({ types: ["message"] }))
        .filter((e) => e.agent?.id === "ana" && e.agent?.session_id === "mind").length;
    const last = async () => (await main.log.spend({ agentId: "ana" })).at(-1)?.model;
    try {
      const client = await door(dir, "ana");
      assertEquals((await client.request({ op: "tail", model: "claude-tuned" })).ok, true);
      await main.log.publish(principalMsg("mind@ana", "hola"));
      await waitFor(async () => (await said()) === 1);
      assertEquals(await last(), "claude-tuned");
      // the roster's model moves under the tune: main retunes ana, and the tune stays on top
      await main.log.setConfig([{ scope: "shared.agents", key: "model", value: "claude-cmd" }]);
      assertEquals(await poke(root), "ana changed");
      await main.log.publish(principalMsg("mind@ana", "¿y ahora?"));
      await waitFor(async () => (await said()) === 2);
      assertEquals(await last(), "claude-tuned");
      // the hang-up: the roster's model, as the store now says it
      client.conn.close();
      await waitFor(() => main.attachments() === 0);
      await main.log.publish(principalMsg("mind@ana", "¿seguro?"));
      await waitFor(async () => (await said()) === 3);
      assertEquals(await last(), "claude-cmd");
    } finally {
      await main.stop();
      await Deno.remove(root, { recursive: true });
    }
  },
});
