/**
 * End-to-end scenarios over the real SQLite log: a main-shaped fan-out (subscribe → invoke
 * `handle` per event, serialized per agent, boot alarm at start), scripted mu, everything
 * else live — verdicts, lock, acts, gates, recovery. The log is the continuation engine.
 */

import {
  assert,
  assertEquals,
  assertMatch,
  assertNotEquals,
  assertStringIncludes,
} from "@std/assert";
import {
  type AgentConfig,
  type ExecFacts,
  type ExecRecord,
  gateOf,
  type RoomsPort,
  type Target,
  xi,
  type XiPorts,
} from "./xi.ts";
import { type Log, openLog } from "./store/log.ts";
import { LOCK_TTL_MS } from "./store/lock.ts";
import { MONTHS } from "./moment.ts";
import type { AgentPut } from "./store/agents.ts";
import type { ConnectionRow } from "./store/connections.ts";
import { openFileDocs } from "./store/docs.ts";
import { localFiles } from "./store/media.ts";
import { fileStorage } from "./store/storage.ts";
import { bringSystemDocs, onFiles, seedOrg } from "./store/seed.ts";

/** A log with the scenarios' agent in its roster. */
async function orgLog(dir: string): Promise<Log> {
  const log = await openLog(dir);
  await members(log, "a1");
  return log;
}

/** A docs root as an org boots on it: the org's scaffolds, and the release's system docs. */
async function laid(root: string): Promise<void> {
  await seedOrg(onFiles(root));
  await bringSystemDocs(onFiles(root));
}
import type Anthropic from "@anthropic-ai/sdk";
import type { Emission, ModelTransport } from "./mu.ts";
import { canned, members, scripted } from "./testing.ts";
import { kept } from "./transport/kept.ts";
import { rebuilt } from "./rebuilt.ts";
import { filled } from "./store/requests.ts";
import { describeAsk } from "./describe.ts";
import { shortId, textOf } from "./render.ts";
import { answer, answerRows, isRefusal, refusalText, type Said } from "./verdict.ts";
import type {
  AlarmEvent,
  Draft,
  Event,
  FilePart,
  Json,
  LightEvent,
  MessageEvent,
  Part,
  PermissionRequestEvent,
  ToolResultEvent,
  ToolUseEvent,
} from "./types.ts";

const CONFIG: AgentConfig = {
  agentId: "a1",
  sessionId: "mind",
  model: "claude-x",
  maxTokens: 1024,
  gate: () => "allow", // gating off unless a test opts in
  digestAfterMessages: 1, // attention off: one ambient message is already due (xi.test owns §2)
  sleepHours: null, // …and the night never falls here: these scenarios assert what a turn
  //                   DOES, and the default span would idle them between 23 and 8 UTC
  retryDelaysMs: [0, 0],
};

/** A scripted model edge: each turn consumes the next response; when empty, closes quietly. */
const ok = (emissions: Emission[], stop: Anthropic.StopReason = "end_turn") =>
  canned(emissions, stop);

/** The exec-plane tool the scenarios use — injected via ports (bash's stand-in). */
const echoTool = {
  spec: { name: "echo", input_schema: { type: "object" as const } },
  execute: (input: unknown) => Promise.resolve({ echoed: input } as never),
};

/** The words of the fixtures' own exec tools, laid beside the builtins'. */
const FIXTURE_TOOLS: Record<string, string> = {
  echo: "echoes its input",
  attach: "answers with a file",
  sh: "exits with the code it is given",
};

/** A docs root as every org boots on it, plus the fixtures' tools. */
async function docsAt(root: string) {
  await laid(root);
  for (const [name, words] of Object.entries(FIXTURE_TOOLS)) {
    await Deno.writeTextFile(
      `${root}/system/tools/${name}.md`,
      `---\nkind: tool\n---\n\n${words}\n`,
    );
  }
  return openFileDocs(root);
}

function principalMsg(text: string): Draft<MessageEvent> {
  return {
    ts: new Date().toISOString(),
    type: "message",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "mind@a1" },
      sender: { address: "ana", name: "Ana" },
    },
    parts: [{ type: "text", kind: "text", text }],
  };
}

/** The principal's answer, as the door writes a terminal's and the mirror a surface's: what
 *  they said, read against the cards still open (`verdict.ts`), logged as its settlements
 *  in one append. `quoted` is the card a surface reply points at. */
async function answering(
  t: {
    read: (type?: Event["type"]) => Promise<Event[]>;
    publishAll: (es: Draft<Event>[]) => Promise<Event[]>;
  },
  said: Said,
  quoted?: Event,
): Promise<Event[]> {
  const ruled = new Set((await t.read("permission_response")).map((r) => r.payload?.ref_id));
  const open = (await t.read("permission_request") as PermissionRequestEvent[])
    .filter((c) => !ruled.has(c.payload.ref_id));
  const a = answer(said, open, quoted as PermissionRequestEvent | undefined);
  if (isRefusal(a)) throw new Error(refusalText(a));
  return await t.publishAll(answerRows(a, "line" in said ? said.line : said.glyph, {
    agent: { id: "a1", session_id: "mind" },
    envelope: { ...principalMsg("").envelope },
  }));
}

async function waitFor(cond: () => Promise<boolean> | boolean, ms = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("waitFor timeout");
}

/** The liveness floor at test scale (§10): main's tick, minus the minute. A wake that bounces
 *  off the lease while its holder ends in `ignore` has nothing to re-fire it — the holder
 *  published nothing, and the tail's cursor is already past the event. Production recovers
 *  that with the periodic poke; a harness without one strands the turn forever. */
const FLOOR_MS = 250;

/** main's shape, miniature: one tail, one invocation per change, a boot invoke, the floor.
 *  No filter and no queue — the turn lock is the concurrency control (§2); `outstanding` is
 *  only so stop() can await what's in flight. */
function fanOut(config: AgentConfig, log: Log, ports: XiPorts): { stop(): Promise<void> } {
  let stopped = false;
  const outstanding = new Set<Promise<unknown>>();
  const invoke = (trigger?: Event) => {
    if (stopped) return;
    const run = xi(config, ports, trigger).catch(() => {}).finally(() => outstanding.delete(run));
    outstanding.add(run);
  };
  const unsubscribe = log.subscribe(invoke); // the event goes straight through to xi
  invoke(); // boot: no trigger ⇒ look at whatever the log already owes
  const floor = setInterval(() => invoke(), FLOOR_MS);
  return {
    async stop() {
      stopped = true;
      clearInterval(floor);
      unsubscribe();
      await Promise.all([...outstanding]);
    },
  };
}

/** The account a scenario's agent holds unless it declares its own: first contact names
 *  one (`connection: "wa"`), since an address alone does not say which wire it is on. */
// a shared account, with a key in the vault: every agent of the roster speaks through it
const WA = {
  service: "whatsapp",
  address: "5491100000000",
  credentialKey: "whatsapp:5491100000000",
  extra: { name: "wa" },
} as const;

async function scenario(
  script: Anthropic.Message[],
  fn: (t: {
    calls: () => number;
    read: (type?: Event["type"]) => Promise<Event[]>;
    publish: (e: Draft<Event>) => Promise<Event>;
    publishAll: (es: Draft<Event>[]) => Promise<Event[]>; // one append, as the door makes it
    preloaded: Event[]; // as STORED — the store minted their ids (§3)
  }) => Promise<void>,
  config: Partial<AgentConfig> = {},
  preload: Draft<Event>[] = [], // events in the log before the fan-out starts (recovery)
  ports: Partial<XiPorts> = {}, // what a scenario adds to the agent's ports (a tool, a scope)
  roster: AgentPut[] = [], // the registry as the org declared it — handles included
  connections: Parameters<Log["upsertConnections"]>[0] = [WA], // the accounts the roster speaks through
): Promise<void> {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await laid(`${dir}/docs`); // the docs root as every org boots on it: the checkpoint instruction included
  if (roster.length > 0) await log.putAgents(roster);
  await members(log, config.agentId ?? CONFIG.agentId);
  if (connections.length > 0) await log.upsertConnections(connections);
  const preloaded: Event[] = [];
  for (const e of preload) preloaded.push((await log.publish(e))!);
  const { transport, calls } = scripted(script);
  const own: XiPorts = {
    log,
    docs: await docsAt(`${dir}/docs`),
    transport,
    exec: { echo: echoTool },
    ...ports,
  };
  const requests: Promise<string>[] = [];
  const main = fanOut({ ...CONFIG, ...config }, log, {
    ...own,
    transport: kept(own.transport, {
      ...log,
      keepRequest: (r) => {
        const id = log.keepRequest(r);
        requests.push(id);
        return id;
      },
    }, { agentId: config.agentId ?? CONFIG.agentId }),
  });
  try {
    await fn({
      calls,
      read: (type?: Event["type"]) => log.read(type ? { types: [type] } : undefined),
      publish: (e) => log.publish(e) as Promise<Event>, // scenario drafts always store
      publishAll: (es) => log.publish(es),
      preloaded,
    });
    await main.stop();
    // whatever a scenario makes an agent read, each of its thinks draws again to what it was
    for (const id of await Promise.all(requests)) {
      const was = (await log.keptRequest(id))!;
      if (was.kind !== "think") continue;
      const load = own.media ?? (() => Promise.resolve(null));
      assertEquals(
        JSON.stringify(await rebuilt(own.log, was, load)),
        JSON.stringify(await filled(was.params, load)),
      );
    }
  } finally {
    await main.stop();
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("a principal message spawns a turn; stamped events are published", async () => {
  await scenario(
    [ok([
      { kind: "thinking", thinking: "easy one", signature: "sig" },
      { kind: "assistant", text: "¡Hola Ana!" },
    ], "end_turn")],
    async ({ publish, read, calls }) => {
      await publish(principalMsg("hola"));
      await waitFor(async () => (await read("thinking")).length === 1);

      const replies = (await read("message")).filter((e) => e.agent?.session_id === "mind");
      assertEquals(replies.length, 1);
      assertEquals(replies[0].envelope.conversation.address, "mind@a1");
      assertEquals(typeof replies[0].payload?.turn_id, "string");
      assertEquals(calls(), 1);
    },
  );
});

Deno.test("max_tokens: the cut-off turn CONTINUES (not a dead-end) and warns the model", async () => {
  const partial = ok([{ kind: "assistant", text: "here is the first half" }], "max_tokens");
  await scenario(
    [partial, ok([{ kind: "assistant", text: "…and the rest" }], "end_turn")],
    async ({ publish, read, calls }) => {
      await publish(principalMsg("write me a long thing"));
      // the loop must re-enter after max_tokens → a SECOND step → the closing turn
      await waitFor(async () =>
        (await read("message")).some((e) =>
          e.agent?.session_id === "mind" &&
          (e as MessageEvent).parts.some((p) => p.type === "text" && p.text === "…and the rest")
        )
      );
      assertEquals(calls(), 2); // continued, did not stop at the ceiling
      // the advisory rode along so the model knows it was truncated
      const errs = await read("error");
      assert(errs.length === 1);
      assertStringIncludes(
        (errs[0] as { parts: [{ data: { error: string } }] }).parts[0].data.error,
        "output token limit",
      );
    },
  );
});

Deno.test("tool cycle: use → act → result → closing turn; then quiescence", async () => {
  await scenario(
    [
      ok([{ kind: "tool_use", name: "echo", input: { v: 42 } }], "tool_use"),
      ok([{ kind: "assistant", text: "done: 42" }], "end_turn"),
    ],
    async ({ publish, read, calls }) => {
      await publish(principalMsg("run the tool"));
      await waitFor(async () => (await read("tool_result")).length === 1);

      const [use] = await read("tool_use") as ToolUseEvent[];
      const [result] = await read("tool_result");
      assert(result.type === "tool_result");
      assertEquals(result.payload.ref_id, use.id);
      assertEquals(result.parts[0].data.output, { echoed: { v: 42 } });

      await waitFor(async () =>
        (await read("message")).some((e) =>
          e.agent?.session_id === "mind" && JSON.stringify(e.parts).includes("done: 42")
        )
      );
      await new Promise((r) => setTimeout(r, 300)); // run-to-quiescence: no extra turns
      assertEquals(calls(), 2);
    },
  );
});

Deno.test("coalescing: messages landing mid-turn batch into ONE follow-up, not one each", async () => {
  await scenario(
    [
      ok([{ kind: "tool_use", name: "echo", input: {} }], "tool_use"),
      ok([{ kind: "assistant", text: "first" }], "end_turn"),
      ok([{ kind: "assistant", text: "SPURIOUS" }], "end_turn"), // must never be consumed
    ],
    async ({ publish, read, calls }) => {
      await publish(principalMsg("uno"));
      await publish(principalMsg("dos")); // lands while the first turn is owed/in flight
      // one closing turn answers dos + the tool result together (the batch a turn consumes)
      await waitFor(async () =>
        (await read("message")).some((e) => JSON.stringify(e.parts).includes("first"))
      );
      await new Promise((r) => setTimeout(r, 400)); // quiescence: nothing respawns
      assertEquals(calls(), 2); // NOT three — dos never got its own spawn
      assertEquals(
        (await read("message")).some((e) => JSON.stringify(e.parts).includes("SPURIOUS")),
        false,
      );
    },
  );
});

Deno.test("send: directed message + sent result, both cause-linked", async () => {
  await scenario(
    [
      ok(
        [{
          kind: "tool_use",
          name: "send",
          input: { to: "wa:mariana", text: "hola!", connection: "wa" },
        }],
        "tool_use",
      ),
      ok([{ kind: "assistant", text: "le escribí" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("escribile a mariana"));
      await waitFor(async () => (await read("tool_result")).length === 1);

      const [use] = await read("tool_use") as ToolUseEvent[];
      const directed = (await read("message")).filter((e) =>
        e.envelope.conversation.address === "wa:mariana"
      );
      assertEquals(directed.length, 1);
      assertEquals((directed[0] as Event).payload?.ref_id, use.id);
    },
  );
});

Deno.test("send: a file is kept when it is sent — the part names the object, the path the agent named rides extra", async () => {
  const ground = await Deno.realPath(await Deno.makeTempDir());
  const home = `${ground}/agents/a1`;
  await Deno.mkdir(`${home}/out`, { recursive: true });
  await Deno.writeTextFile(`${home}/out/report.pdf`, "%PDF-1.7 informe");
  const storage = fileStorage(`${ground}/data`);
  try {
    await scenario(
      [
        ok(
          [{
            kind: "tool_use",
            name: "send",
            input: {
              to: "wa:mariana",
              text: "el informe",
              files: ["out/report.pdf"],
              connection: "wa",
            },
          }],
          "tool_use",
        ),
        ok([{ kind: "assistant", text: "listo" }], "end_turn"),
      ],
      async ({ publish, read }) => {
        await publish(principalMsg("mandale el informe a mariana"));
        await waitFor(async () => (await read("tool_result")).length === 1);
        const [sent] = (await read("message")).filter((e) =>
          e.envelope.conversation.address === "wa:mariana"
        ) as MessageEvent[];
        const file = sent.parts.find((p) => p.type === "file")!;
        assert(
          file.type === "file" && /^storage:\/\/media\/[0-9a-f]{32}\.pdf$/.test(file.file.uri),
        );
        assertEquals(file.file.name, "report.pdf");
        assertEquals(sent.extra?.paths, { [file.file.uri]: "out/report.pdf" });
        // what the history shows stays what was sent, whatever the path holds next
        await Deno.writeTextFile(`${home}/out/report.pdf`, "%PDF-1.7 otro");
        const kept = await storage.get(file.file.uri.slice("storage://".length));
        assertEquals(new TextDecoder().decode(kept!), "%PDF-1.7 informe");
        assert(!JSON.stringify(sent).includes(ground)); // no host path in the row
      },
      {},
      [],
      { files: localFiles({ home, roots: [home] }, storage) },
    );
  } finally {
    await Deno.remove(ground, { recursive: true });
  }
});

Deno.test("send: the sends of one step are recorded in the order they were written, a slow one among them", async () => {
  const pdf: FilePart = {
    type: "file",
    kind: "document",
    file: { mime_type: "application/pdf", uri: "storage://media/a.pdf", name: "a.pdf" },
  };
  const send = (input: Record<string, unknown>) => ({
    kind: "tool_use" as const,
    name: "send",
    input: { to: "wa:mariana", connection: "wa", ...input },
  });
  await scenario(
    [
      ok([
        send({ text: "uno" }),
        send({ text: "dos", files: ["a.pdf"] }),
        send({ to: "wa:mariana ", text: "tres" }),
        { kind: "tool_use", name: "echo", input: {} },
      ], "tool_use"),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("escribile a mariana"));
      await waitFor(async () => (await read("tool_result")).length === 4);
      const said = (await read("message") as MessageEvent[])
        .filter((e) => e.agent !== undefined && e.envelope.service !== "local")
        .flatMap((e) => e.parts.flatMap((p) => p.type === "text" ? [p.text] : []));
      assertEquals(said, ["uno", "dos", "tres"]);
    },
    {},
    [],
    {
      files: {
        ...localFiles({ home: "/nowhere", roots: [] }, fileStorage("/nowhere")),
        resolve: async () => {
          await new Promise((r) => setTimeout(r, 50));
          return { part: pdf };
        },
      },
    },
  );
});

/** The log keys on addresses and the model reads names — `search` hands it both and the
 *  card prints the name — so `to` takes either. */
const namedChat = (
  address: string,
  name: string,
  text: string,
): Draft<MessageEvent> => ({
  ts: new Date(Date.now() - 3_600_000).toISOString(),
  type: "message",
  envelope: {
    service: "local",
    connection_address: "default",
    conversation: { address, kind: "direct", name },
    sender: { address, name },
  },
  parts: [{ type: "text", kind: "text", text }],
});

Deno.test("send: a name no conversation is addressed by lands on the one it names", async () => {
  await scenario(
    [
      ok(
        [{ kind: "tool_use", name: "send", input: { to: "Verónica Prado", text: "hola!" } }],
        "tool_use",
      ),
      ok([{ kind: "assistant", text: "le escribí" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(namedChat("5492615550105", "Verónica Prado", "¡Hola! Quiero más información"));
      await publish(principalMsg("saludá a verónica"));
      await waitFor(async () => (await read("tool_result")).length === 1);

      const directed = (await read("message")).filter((e) =>
        e.envelope.conversation.address === "5492615550105" &&
        JSON.stringify(e.parts).includes("hola!")
      );
      assertEquals(directed.length, 1); // the NAME reached the address, not a stranger
    },
  );
});

Deno.test("send: a name reaches its conversation by the name rule — case, accents and word order aside", async () => {
  await scenario(
    [
      ok(
        [{ kind: "tool_use", name: "send", input: { to: "PRADO VERONICA", text: "hola!" } }],
        "tool_use",
      ),
      ok([{ kind: "assistant", text: "le escribí" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(namedChat("5492615550105", "Verónica Prado", "¡Hola! Quiero más información"));
      await publish(principalMsg("recordale el turno a verónica"));
      await waitFor(async () => (await read("tool_result")).length === 1);

      const directed = (await read("message")).filter((e) =>
        e.envelope.conversation.address === "5492615550105" &&
        JSON.stringify(e.parts).includes("hola!")
      );
      assertEquals(directed.length, 1); // the calendar's `APELLIDO NOMBRE` reached the phone's `Nombre Apellido`
    },
  );
});

Deno.test("send: a name the log never saw is asked of the address books, and rides the account that keeps them", async () => {
  const asked: string[] = [];
  const contact = {
    whatsapp: {
      write: () => Promise.resolve({}),
      lookup: ({ query }: { query: string }) => {
        asked.push(query);
        return Promise.resolve(
          query.toLowerCase().includes("vidal")
            ? [{ name: "Edgardo Vidal", address: "5492615550100" }]
            : [],
        );
      },
    },
  };
  await scenario(
    [
      ok(
        [{ kind: "tool_use", name: "send", input: { to: "VIDAL EDGARDO", text: "recordatorio" } }],
        "tool_use",
      ),
      ok(
        [{ kind: "tool_use", name: "send", input: { to: "Nadie Conocido", text: "hola" } }],
        "tool_use",
      ),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("mandá los recordatorios"));
      await waitFor(async () => (await read("tool_result")).length === 2);

      // the gate scoped the call and the act resolved it: each asked the book once
      assertEquals([...new Set(asked)], ["VIDAL EDGARDO", "Nadie Conocido"]);
      // the book's entry became the address, on the account whose book holds him — never
      // a local room wearing his name
      const [sent] = (await read("message")).filter((e) =>
        JSON.stringify(e.parts).includes('"text":"recordatorio"')
      );
      assertEquals(sent.envelope.conversation.address, "5492615550100");
      assertEquals(sent.envelope.service, "whatsapp");
      assertEquals(sent.envelope.connection_address, "5491100000000");
      // a full name nobody answers to is an error, not first contact with a stranger
      const [, miss] = await read("tool_result");
      assertStringIncludes(JSON.stringify(miss.parts), 'nobody named \\"Nadie Conocido\\"');
      const strayed = (await read("message")).filter((e) =>
        JSON.stringify(e.parts).includes('"hola"')
      );
      assertEquals(strayed.length, 0);
    },
    {},
    [],
    { contact },
    [{ agentId: "a1", mind: "mind@a1" }],
    [{ service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } }],
  );
});

Deno.test("send: the name proper wins over a relation's parenthesis", async () => {
  await scenario(
    [
      ok(
        [{ kind: "tool_use", name: "send", input: { to: "IBAÑEZ MARCOS", text: "recordatorio" } }],
        "tool_use",
      ),
      ok([{ kind: "assistant", text: "le escribí" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(
        namedChat("5492605550120", "Isabel (Mamá De Ibañez Marcos)", "hola, soy la mamá"),
      );
      await publish(namedChat("5492605550116", "Marcos Alberto Ibañez", "buenas"));
      await publish(principalMsg("recordale el turno a marcos"));
      await waitFor(async () => (await read("tool_result")).length === 1);

      const directed = (await read("message")).filter((e) =>
        JSON.stringify(e.parts).includes('"text":"recordatorio"')
      );
      assertEquals(directed.map((e) => e.envelope.conversation.address), ["5492605550116"]);
    },
  );
});

Deno.test("send: a name two conversations answer to is handed back, never guessed", async () => {
  await scenario(
    [
      ok(
        [{ kind: "tool_use", name: "send", input: { to: "Verónica", text: "hola!" } }],
        "tool_use",
      ),
      ok([{ kind: "assistant", text: "¿cuál de las dos?" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(namedChat("5492615550105", "Verónica Prado", "quiero información"));
      await publish(namedChat("5492615550112", "Verónica Luna", "buenas"));
      await publish(principalMsg("saludá a verónica"));
      await waitFor(async () => (await read("tool_result")).length === 1);

      const [result] = await read("tool_result");
      const said = JSON.stringify(result.parts);
      assert(said.includes("names 2 conversations"), said);
      assert(said.includes("5492615550105") && said.includes("5492615550112"), said);
      // the wrong recipient is the one send that cannot be taken back: nothing went out
      const sent = (await read("message")).filter((e) => JSON.stringify(e.parts).includes("hola!"));
      assertEquals(sent.length, 0);
    },
  );
});

/** The cards up, each as its principal reads it, and what the gate was asked about. */
const cardsOf = (events: Event[]) =>
  events.flatMap((e) => e.type === "permission_request" ? [e.parts[0].data] : []);

Deno.test("send: a name an agent and a person share is refused with both; an address or an account says which, and the card shows it", async () => {
  const send = (input: Record<string, Json>) =>
    ok([{ kind: "tool_use", name: "send", input: { text: "hola!", ...input } }], "tool_use");
  await scenario(
    [
      send({ to: "Bo Ruiz" }),
      send({ to: "bo" }),
      send({ to: "cora, bo" }),
      send({ to: "Bo Ruiz", connection: "wa" }),
      send({ to: "mind@bo" }),
      send({ to: "Cora Díaz" }),
      ok([{ kind: "assistant", text: "pedí permiso" }], "end_turn"),
    ],
    async ({ publish, publishAll, read }) => {
      await publish(
        wireRow(
          "whatsapp",
          "5491100000000",
          { address: "5491177778888", kind: "direct", name: "Bo Ruiz" },
          { address: "5491177778888", name: "Bo Ruiz" },
          "whatsapp:1",
        ),
      );
      // her name holds the word, and she does not go by it
      await publish(
        wireRow(
          "whatsapp",
          "5491100000000",
          { address: "5491177779999", kind: "direct", name: "Corazón Paz" },
          { address: "5491177779999", name: "Corazón Paz" },
          "whatsapp:2",
        ),
      );
      await publish(principalMsg("saludá a bo"));
      await waitFor(async () => (await read("tool_result")).length === 6);
      const said = (await read("tool_result")).map((e) => JSON.stringify(e.parts));
      const both = "an agent and a person — say which: mind@bo (agent), Bo Ruiz (5491177778888)";
      assertStringIncludes(said[0], both);
      assertStringIncludes(said[1], both); // an agent's id is a name like any other
      assertStringIncludes(said[2], both); // and each of a list's

      // whose room it is, by what the call lands on and never by the name it was given
      const cards = cardsOf(await read());
      assertEquals(cards.map((c) => c.send?.conversation), [
        { name: "Bo Ruiz", address: "5491177778888", kind: "direct" },
        { address: "mind@a1,mind@bo", agents: ["Bo Ruiz"] },
        { address: "mind@a1,mind@cora", agents: ["Cora Díaz"] },
      ]);
      assertEquals(cards.map((c) => c.lands), [
        ["Bo Ruiz (5491177778888)"],
        ["Bo Ruiz (mind@bo)"],
        ["Cora Díaz (mind@cora)"],
      ]);
      await answering({ read, publishAll }, { line: "/y all" });
      await waitFor(async () => (await read("tool_result")).length === 9);
      const sent = (await read("message")).filter((e) => JSON.stringify(e.parts).includes("hola!"));
      assertEquals(sent.map((e) => e.envelope.conversation.address).sort(), [
        "5491177778888",
        "mind@a1,mind@bo",
        "mind@a1,mind@cora",
      ]);
    },
    { gate: (name) => name === "send" ? "ask" : "allow" },
    [],
    {},
    [
      { agentId: "a1", mind: "mind@a1" },
      { agentId: "bo", mind: "mind@bo", name: "Bo Ruiz" },
      { agentId: "cora", mind: "mind@cora", name: "Cora Díaz" },
    ],
  );
});

Deno.test("reach: talking takes two agents at `org` — refused before anybody is asked, and a name the agent shares is the person's", async () => {
  const call = (name: string, input: Record<string, Json>) =>
    ok([{ kind: "tool_use", name, input }], "tool_use");
  /** The answers of five calls, and where a send landed, with these agents at `own`. */
  const said = async (own: string[]) => {
    const put = (agentId: string, name?: string): AgentPut => ({
      agentId,
      mind: `mind@${agentId}`,
      ...(name ? { name } : {}),
      ...(own.includes(agentId) ? { settings: { reach: "own" } } : {}),
    });
    let out: { answers: string[]; asked: number; sent: string[] } | undefined;
    await scenario(
      [
        call("send", { to: "cora", text: "hola!" }),
        call("send", { to: "mind@bo", text: "hola!" }),
        call("send", { to: "Bo Ruiz", text: "hola!" }),
        call("send", { to: "dan, cora", subject: "#ops", text: "hola!" }),
        call("conversation", {}),
        ok([{ kind: "assistant", text: "listo" }], "end_turn"),
      ],
      async ({ publish, read }) => {
        await publish(
          wireRow(
            "whatsapp",
            "5491100000000",
            { address: "5491177778888", kind: "direct", name: "Bo Ruiz" },
            { address: "5491177778888", name: "Bo Ruiz" },
            "whatsapp:1",
          ),
        );
        await publish(principalMsg("saludalos"));
        await waitFor(async () => (await read("tool_result")).length === 5);
        const messages = await read("message");
        out = {
          answers: (await read("tool_result")).map((e) => JSON.stringify(e.parts)),
          asked: (await read("permission_request")).length,
          sent: messages.filter((e) => JSON.stringify(e.parts).includes("hola!"))
            .map((e) => e.envelope.conversation.address),
        };
      },
      {},
      [],
      {},
      [put("a1"), put("bo", "Bo Ruiz"), put("cora", "Cora Díaz"), put("dan")],
      [{ service: "whatsapp", address: "5491100000000", agentId: "a1" }],
    );
    return out!;
  };

  const mine = await said(["a1"]);
  for (const i of [0, 1, 3]) {
    assertStringIncludes(mine.answers[i], "you reach only what is your principal's own");
  }
  assertStringIncludes(mine.answers[4], '"rooms":[]');
  assertEquals([mine.asked, mine.sent], [0, ["5491177778888"]]);

  const theirs = await said(["bo", "cora"]);
  assertStringIncludes(theirs.answers[0], "cora reaches only what is their principal's own");
  assertStringIncludes(theirs.answers[1], "bo reaches only what is their principal's own");
  assertStringIncludes(theirs.answers[3], "no other agent talks with them");
  assertEquals([theirs.asked, theirs.sent], [0, ["5491177778888"]]);
});

Deno.test("send: a name is looked for on the account the call names first, and everywhere when nobody there goes by it", async () => {
  const send = (to: string) =>
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to, connection: "trabajo", text: "hola!" },
    }], "tool_use");
  const chat = (connection: string, address: string, name: string) =>
    wireRow(
      "whatsapp",
      connection,
      { address, kind: "direct", name },
      { address, name },
      `whatsapp:${address}`,
    );
  await scenario(
    [send("Bo"), send("Cora"), ok([{ kind: "assistant", text: "listo" }], "end_turn")],
    async ({ publish, read }) => {
      await publish(chat("5491100000000", "5491177778888", "Bo Ruiz"));
      await publish(chat("5491100000001", "5491177779999", "Bo Paz"));
      await publish(chat("5491100000000", "5491177770000", "Cora Díaz"));
      await publish(principalMsg("saludalos desde el trabajo"));
      await waitFor(async () => (await read("tool_result")).length === 2);
      const sent = (await read("message")).filter((e) => JSON.stringify(e.parts).includes("hola!"));
      assertEquals(
        sent.map((e) => [e.envelope.connection_address, e.envelope.conversation.address]),
        [["5491100000001", "5491177779999"], ["5491100000001", "5491177770000"]],
      );
    },
    {},
    [],
    {},
    [{ agentId: "a1", mind: "mind@a1" }],
    [
      { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Casa" } },
      { service: "whatsapp", address: "5491100000001", agentId: "a1", extra: { name: "Trabajo" } },
    ],
  );
});

Deno.test("an address needs no address book, and a name waits for one that cannot be asked — on WhatsApp and Telegram alike", async () => {
  const call = (name: string, input: Record<string, Json>) =>
    ok([{ kind: "tool_use", name, input }], "tool_use");
  const wrote: Record<string, unknown>[] = [];
  const down = {
    lookup: () => Promise.reject(new Error("HTTP 503")),
    write: (req: Record<string, unknown>) => {
      wrote.push(req);
      return Promise.resolve({ name: "Vero" });
    },
  };
  await scenario(
    [
      call("send", { to: "+54 9 11 5555-0177", text: "hola!" }),
      call("send", { to: "@vero_prado", text: "hola!" }),
      call("send", { to: "Vero", text: "hola!" }),
      call("contact", { who: "+54 9 11 5555-0177", connection: "whatsapp" }),
      call("contact", { who: "@vero_prado" }),
      call("contact", { who: "vero@acme.co" }),
      call("contact", { who: "Vero" }),
      call("search", { from: "Vero" }),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("escribile a vero"));
      await waitFor(async () => (await read("tool_result")).length === 8);
      const sent = (await read("message")).filter((e) => JSON.stringify(e.parts).includes("hola!"));
      assertEquals(
        sent.map((e) => [e.envelope.connection_address, e.envelope.conversation.address]),
        [["5491100000000", "5491155550177"], ["7001", "@vero_prado"]],
      );
      assertEquals(wrote, [
        { connection: "5491100000000", address: "5491155550177" },
        { connection: "7001", address: "@vero_prado" },
      ]);
      const said = (await read("tool_result")).map((e) => JSON.stringify(e.parts));
      const unasked = 'cannot tell who \\"Vero\\" is — address book not reached on ' +
        "7001, 5491100000000; give their address, or try again";
      for (const i of [2, 6, 7]) assertStringIncludes(said[i], unasked);
      assertStringIncludes(said[5], "no account of yours saves a mail address");
    },
    {},
    [],
    { contact: { whatsapp: down, telegram: down } },
    [{ agentId: "a1", mind: "mind@a1" }],
    [
      { service: "whatsapp", address: "5491100000000", agentId: "a1" },
      { service: "telegram", address: "7001", agentId: "a1" },
    ],
  );
});

Deno.test("nobody found: the address books are spoken of only where there is one to ask", async () => {
  const call = (name: string, input: Record<string, Json>) =>
    ok([{ kind: "tool_use", name, input }], "tool_use");
  const said = async (ports: Partial<XiPorts>) => {
    let out: string[] = [];
    await scenario(
      [
        call("send", { to: "Nadie Conocido", text: "hola!" }),
        call("search", { from: "Nadie Conocido" }),
        ok([{ kind: "assistant", text: "listo" }], "end_turn"),
      ],
      async ({ publish, read }) => {
        await publish(principalMsg("escribile"));
        await waitFor(async () => (await read("tool_result")).length === 2);
        out = (await read("tool_result")).map((e) => JSON.stringify(e.parts));
      },
      {},
      [],
      ports,
    );
    return out;
  };
  const nobody = 'nobody named \\"Nadie Conocido\\" has spoken here';
  for (const s of await said({})) assertStringIncludes(s, `${nobody} — give their address`);
  const asked = { contact: { whatsapp: { lookup: () => Promise.resolve([]) } } };
  for (const s of await said(asked)) {
    assertStringIncludes(s, `${nobody} and no address book of yours has them — give their address`);
  }
});

Deno.test("send: an allowed send goes where its card said or nowhere, and a rule is pinned to that place or to none", async () => {
  // the book gives the name to somebody else between the ask and the yes
  let address = "5491177778888";
  const contact = {
    whatsapp: { lookup: () => Promise.resolve([{ name: "Bo Ruiz", address }]) },
  };
  await scenario(
    [
      ok(
        [{ kind: "tool_use", name: "send", input: { to: "Bo Ruiz", text: "hola!" } }],
        "tool_use",
      ),
      ok([{ kind: "assistant", text: "pedí permiso" }], "end_turn"),
    ],
    async ({ publish, publishAll, read }) => {
      await publish(principalMsg("saludá a bo"));
      await waitFor(async () => (await read("permission_request")).length === 1);
      assertEquals(cardsOf(await read())[0].lands, ["Bo Ruiz (5491177778888)"]);
      address = "5491177779999";
      await answering({ read, publishAll }, { line: "/y conv" });
      await waitFor(async () => (await read("tool_result")).length === 2);

      const moved = "your principal approved it for 5491177778888 on 5491100000000 (whatsapp), " +
        "and now it would go to 5491177779999 on 5491100000000 (whatsapp)";
      assertStringIncludes(JSON.stringify((await read("tool_result"))[1].parts), moved);
      assertStringIncludes(JSON.stringify((await read("error")).map((e) => e.parts)), moved);
      const sent = (await read("message")).filter((e) => JSON.stringify(e.parts).includes("hola!"));
      assertEquals(sent.length, 0);
    },
    { gate: undefined, rules: [{ tool: "send", action: "ask" }, { tool: "*", action: "allow" }] },
    [],
    { contact },
    [{ agentId: "a1", mind: "mind@a1" }],
  );
});

Deno.test("send: the card of a room the send opens says who is in it, and the yes opens it", async () => {
  const opened: unknown[] = [];
  const rooms: XiPorts["rooms"] = {
    slack: {
      open: (req) => {
        opened.push(req);
        return Promise.resolve({ address: "C1" });
      },
    },
  };
  await scenario(
    [
      ok([{
        kind: "tool_use",
        name: "send",
        input: { to: "vero, U2", subject: "ops", text: "hola!" },
      }], "tool_use"),
      ok([{ kind: "assistant", text: "pedí permiso" }], "end_turn"),
    ],
    async ({ publish, publishAll, read }) => {
      const chat = (address: string, sender: { address: string; name?: string }) =>
        wireRow("slack", "T1", { address, kind: "direct" }, sender, `slack:${address}`);
      await publish(chat("D1", { address: "U1", name: "Vero" }));
      await publish(chat("D2", { address: "U2" }));
      await publish(principalMsg("armá ops"));
      await waitFor(async () => (await read("permission_request")).length === 1);
      const [card] = cardsOf(await read());
      assertEquals(card.send, {
        conversation: { name: "Vero (U1), U2", address: "", kind: "group" },
        subject: "ops",
        text: "hola!",
      });
      assertEquals(opened, []);
      await answering({ read, publishAll }, { line: "/y" });
      await waitFor(async () => (await read("tool_result")).length === 2);
      assertEquals(opened, [
        { connection: "T1", agent: "a1", members: ["U1", "U2"], name: "ops", kind: "group" },
      ]);
      const [sent] = (await read("message"))
        .filter((e) => JSON.stringify(e.parts).includes("hola!"));
      assertEquals(sent.envelope.conversation.address, "C1");
    },
    { gate: (name) => name === "send" ? "ask" : "allow" },
    [],
    { rooms },
    [{ agentId: "a1", mind: "mind@a1" }],
    [{ service: "slack", address: "T1", agentId: "a1", extra: { name: "Acme" } }],
  );
});

Deno.test("send `connection`: a named account places first contact on its wire", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
    { service: "whatsapp", address: "5491100000001", agentId: "a1", extra: { name: "Caja" } },
    { service: "slack", address: "T1:U9", credentialKey: "slack:T1:org", extra: { name: "Acme" } },
  ]);
  const gated: { name: string; target?: Target }[] = [];
  const { transport } = scripted([
    // a number nobody here has written to, on one of two accounts that take numbers
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "5491155550199", connection: "sole", text: "hola" },
    }], "tool_use"),
    // another number, unplaced: refused before the gate — two accounts could carry it
    ok(
      [{ kind: "tool_use", name: "send", input: { to: "5491155550188", text: "hola" } }],
      "tool_use",
    ),
    // an account that is nobody's here
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "5491155550199", connection: "Zeta", text: "?" },
    }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const config: AgentConfig = {
    ...CONFIG,
    gate: (name, _input, target) => {
      gated.push({ name, target });
      return "allow";
    },
  };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  try {
    await log.publish(principalMsg("escribile a este número"));
    for (let i = 0; i < 12; i++) await xi(config, ports);
    const sent = (await log.read({ types: ["message"] })).filter((e) =>
      e.agent && e.payload?.turn_id
    );
    const placed = sent.find((e) => e.envelope.conversation.address === "5491155550199");
    assertEquals(placed?.envelope.service, "whatsapp");
    assertEquals(placed?.envelope.connection_address, "5491100000000");
    assertEquals(sent.some((e) => e.envelope.conversation.address === "5491155550188"), false);
    // the gate saw the account the send would ride — a rule pinned to it matches
    assertEquals(gated[0].target, {
      service: "whatsapp",
      connection: "5491100000000",
      conversation: "5491155550199",
    });
    const results = await log.read({ types: ["tool_result"] });
    const output = (i: number) =>
      String((results[i].parts[0] as { data: { output: string } }).data.output);
    // only the accounts whose wire takes a number are offered
    assertStringIncludes(
      output(1),
      "5491155550188 is new here — say `connection`: which of your accounts writes to them " +
        "(yours: 5491100000000, 5491100000001)",
    );
    assertEquals(gated.length, 1); // neither refusal was ever gated
    const refused = output(2);
    assertStringIncludes(refused, 'no account of yours is called "Zeta"');
    assertStringIncludes(refused, "Sole (5491100000000)");
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("send: a room the window holds nothing of is read first, and the send made again goes", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await laid(`${dir}/docs`);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
  ]);
  await Deno.mkdir(`${dir}/docs/agents/a1/profiles`, { recursive: true });
  await Deno.writeTextFile(
    `${dir}/docs/agents/a1/profiles/juan.md`,
    "---\nload: conditional\nkeywords: [el Juancho]\n" +
      "conversations: [whatsapp:5492610000001]\n---\nNo greeting, ever.\n",
  );
  // the room spoke before the session's floor: in the log, not in the window
  await log.publish({
    ts: new Date(Date.now() - 40 * 3_600_000).toISOString(),
    type: "message",
    envelope: {
      service: "whatsapp",
      connection_address: "5491100000000",
      conversation: { address: "5492610000001", kind: "direct", name: "Juan P" },
      sender: { address: "5492610000001", name: "Juan P" },
    },
    parts: [{ type: "text", kind: "text", text: "qué onda, venís el sábado?" }],
  });
  const gated: string[] = [];
  const { transport } = scripted([
    ok([{ kind: "tool_use", name: "send", input: { to: "5492610000001", text: "dale" } }]),
    ok([{ kind: "tool_use", name: "send", input: { to: "5492610000001", text: "dale" } }]),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const config: AgentConfig = {
    ...CONFIG,
    since: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    gate: (name) => {
      gated.push(name);
      return "allow";
    },
  };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  try {
    await log.publish(principalMsg("decile al Juancho que sí"));
    for (let i = 0; i < 8; i++) await xi(config, ports);
    const [first] = await log.read({ types: ["tool_result"] });
    const said = String((first.parts[0] as { data: { output: string } }).data.output);
    assertStringIncludes(said, "not sent: read 5492610000001 first, then send again");
    assertStringIncludes(said, "qué onda, venís el sábado?");
    assertStringIncludes(said, `[${dir}/docs/agents/a1/profiles/juan.md]\nNo greeting, ever.`);
    // the refusal came before the gate; the second send was ruled and went
    assertEquals(gated, ["send"]);
    const sent = (await log.read({ types: ["message"] })).filter((e) =>
      e.agent && e.envelope.conversation.address === "5492610000001"
    );
    assertEquals(sent.length, 1);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("send: a room whose last row is a reaction or a transcript is read by the line before it", async () => {
  const leaves: Record<string, Part> = {
    reaction: { type: "data", kind: "reaction", data: { name: "👍", unicode: "👍" } },
    transcript: { type: "text", kind: "transcript", text: "¿a qué hora?" },
  };
  for (const [leaf, part] of Object.entries(leaves)) {
    const dir = await Deno.makeTempDir();
    const log = await orgLog(dir);
    await laid(`${dir}/docs`);
    await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
    await log.upsertConnections([
      { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
    ]);
    const room = { address: "5492610000001", kind: "direct" as const, name: "Juan P" };
    await log.publish({
      ts: new Date(Date.now() - 41 * 3_600_000).toISOString(),
      type: "message",
      envelope: {
        service: "whatsapp",
        connection_address: "5491100000000",
        conversation: room,
        sender: { address: room.address, name: room.name },
        external_id: "wa:j1",
      },
      parts: [{ type: "text", kind: "text", text: "qué onda, venís el sábado?" }],
    });
    // the room's last row wears no id: nothing on any page can name it
    await log.publish({
      ts: new Date(Date.now() - 40 * 3_600_000).toISOString(),
      type: "message",
      envelope: { service: "whatsapp", connection_address: "5491100000000", conversation: room },
      payload: { action: "add", ref_external_id: "wa:j1" },
      parts: [part],
    });
    const send = {
      kind: "tool_use" as const,
      name: "send",
      input: { to: room.address, text: "dale" },
    };
    const { transport } = scripted([
      ok([send]),
      ok([send]),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ]);
    const config: AgentConfig = {
      ...CONFIG,
      since: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      gate: () => "allow",
    };
    const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
    try {
      await log.publish(principalMsg("decile al Juancho que sí"));
      for (let i = 0; i < 8; i++) await xi(config, ports);
      const outputs = (await log.read({ types: ["tool_result"] })).map((r) =>
        String((r.parts[0] as { data: { output: string } }).data.output)
      );
      assertStringIncludes(outputs[0], "not sent: read 5492610000001 first", leaf);
      assert(!outputs[1].includes("not sent"), `${leaf}: the refusal's page read the room`);
    } finally {
      await log.close();
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("search: a page that reaches a room's newest line reads it, profile whole; an older hit does not", async () => {
  for (const asked of [{ text: "asado" }, {}] as Record<string, string>[]) {
    const dir = await Deno.makeTempDir();
    const log = await orgLog(dir);
    await laid(`${dir}/docs`);
    await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
    await log.upsertConnections([
      { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
    ]);
    await Deno.mkdir(`${dir}/docs/agents/a1/profiles`, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/docs/agents/a1/profiles/juan.md`,
      "---\nload: conditional\nkeywords: [el Juancho]\n" +
        "conversations: [whatsapp:5492610000001]\n---\nNo greeting, ever.\n",
    );
    for (const [hours, text] of [[41, "el sábado hay asado"], [40, "qué onda, venís?"]] as const) {
      await log.publish({
        ts: new Date(Date.now() - hours * 3_600_000).toISOString(),
        type: "message",
        envelope: {
          service: "whatsapp",
          connection_address: "5491100000000",
          conversation: { address: "5492610000001", kind: "direct", name: "Juan P" },
          sender: { address: "5492610000001", name: "Juan P" },
        },
        parts: [{ type: "text", kind: "text", text }],
      });
    }
    const send = {
      kind: "tool_use" as const,
      name: "send",
      input: { to: "5492610000001", text: "dale" },
    };
    const { transport } = scripted([
      ok([{ kind: "tool_use", name: "search", input: { in: "5492610000001", ...asked } }]),
      ok([send]),
      ok([send]),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ]);
    const config: AgentConfig = {
      ...CONFIG,
      since: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      gate: () => "allow",
    };
    const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
    try {
      await log.publish(principalMsg("decile al Juancho que sí"));
      for (let i = 0; i < 8; i++) await xi(config, ports);
      const outputs = (await log.read({ types: ["tool_result"] })).map((r) =>
        String((r.parts[0] as { data: { output: string } }).data.output)
      );
      const profile = `[${dir}/docs/agents/a1/profiles/juan.md]\nNo greeting, ever.`;
      if ("text" in asked) {
        assert(!outputs[0].includes(profile), "an older hit carries no profile");
        assertStringIncludes(outputs[1], "not sent: read 5492610000001 first");
      } else {
        assertStringIncludes(outputs[0], profile);
        assert(!outputs[1].includes("not sent"), "the search read the room: the send went");
      }
    } finally {
      await log.close();
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("send: a stranger's number rides the one account whose wire takes numbers", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
    { service: "google", address: "sole@gmail.com", agentId: "a1" },
    { service: "microsoft", address: "sole@acme.onmicrosoft.com", agentId: "a1" },
  ]);
  const gated: { name: string; target?: Target }[] = [];
  const { transport } = scripted([
    ok(
      [{ kind: "tool_use", name: "send", input: { to: "5491155550199", text: "hola" } }],
      "tool_use",
    ),
    // a mailbox may be Gmail or Outlook: the model says which, offered only those two
    ok(
      [{ kind: "tool_use", name: "send", input: { to: "ana@example.com", text: "hola" } }],
      "tool_use",
    ),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const config: AgentConfig = {
    ...CONFIG,
    gate: (name, _input, target) => {
      gated.push({ name, target });
      return "allow";
    },
  };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  try {
    await log.publish(principalMsg("escribile a este número"));
    for (let i = 0; i < 8; i++) await xi(config, ports);
    const placed = (await log.read({ types: ["message"] })).find((e) =>
      e.agent && e.payload?.turn_id && e.envelope.conversation.address === "5491155550199"
    );
    assertEquals(placed?.envelope.service, "whatsapp");
    assertEquals(placed?.envelope.connection_address, "5491100000000");
    // the gate saw the account the send rides
    assertEquals(gated[0].target, {
      service: "whatsapp",
      connection: "5491100000000",
      conversation: "5491155550199",
    });
    const results = await log.read({ types: ["tool_result"] });
    assertStringIncludes(
      String((results[1].parts[0] as { data: { output: string } }).data.output),
      "(yours: sole@gmail.com, sole@acme.onmicrosoft.com)",
    );
    assertEquals(gated.length, 1);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("send: a number typed with + and separators is the digits the wire spells", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
  ]);
  const gated: Target[] = [];
  const { transport } = scripted([
    ok(
      [{ kind: "tool_use", name: "send", input: { to: "+54 9 11 5555-0199", text: "hola" } }],
      "tool_use",
    ),
    // a conversation the log knows, typed in another form, is that conversation
    ok(
      [{ kind: "tool_use", name: "send", input: { to: "+5491155550188", text: "hola" } }],
      "tool_use",
    ),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const config: AgentConfig = {
    ...CONFIG,
    gate: (_name, _input, target) => {
      gated.push(target ?? {});
      return "allow";
    },
  };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  try {
    await log.publish(
      wireRow(
        "whatsapp",
        "5491100000000",
        { address: "5491155550188", kind: "direct", name: "Ana" },
        { address: "5491155550188", name: "Ana" },
        "wa-ana-1",
      ),
    );
    await log.publish(principalMsg("escribiles"));
    for (let i = 0; i < 8; i++) await xi(config, ports);
    const placed = (await log.read({ types: ["message"] }))
      .filter((e) => e.agent && e.payload?.turn_id && e.envelope.service === "whatsapp")
      .map((e) => [e.envelope.conversation.address, e.envelope.conversation.name]);
    assertEquals(placed, [["5491155550199", undefined], ["5491155550188", "Ana"]]);
    assertEquals(gated, [
      { service: "whatsapp", connection: "5491100000000", conversation: "5491155550199" },
      { service: "whatsapp", connection: "5491100000000", conversation: "5491155550188" },
    ]);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a gated send carries its preview: where it lands, the conversation's last line and who wrote it, what goes", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
  ]);
  const { transport } = scripted([
    ok([{
      kind: "tool_use",
      name: "send",
      input: {
        to: "Carlos",
        text: "hola Carlos!\n\nlunes o miércoles",
        files: ["fotos/fachada.jpg", "horarios.pdf"],
        location: { latitude: -32.9, longitude: -68.8, name: "Consultorio" },
        contacts: [{ name: "Dra. Acosta", phones: ["+54 9 261 555-0103", "5550120"] }],
      },
    }, {
      // a first contact: the card says who the number reaches, asked of the wire
      kind: "tool_use",
      name: "send",
      input: { to: "+54 9 261 555-0103", text: "hola" },
    }, {
      // a number the wire says has no account: refused, never put to the principal
      kind: "tool_use",
      name: "send",
      input: { to: "+54 9 261 555-0104", text: "hola" },
    }], "tool_use"),
    ok([{ kind: "assistant", text: "pedí permiso" }], "end_turn"),
  ]);
  const config: AgentConfig = {
    ...CONFIG,
    gate: (name) => name === "send" ? "ask" : "allow",
    timezone: "America/Argentina/Mendoza",
  };
  const asked: { connection: string; address: string }[] = [];
  const ports: XiPorts = {
    log,
    docs: await docsAt(`${dir}/docs`),
    transport,
    contact: {
      whatsapp: {
        profile: (req) => {
          asked.push(req);
          return Promise.resolve(
            req.address === "5492615550104"
              ? { exists: false }
              : { exists: true, name: "Clinica Andina" },
          );
        },
      },
    },
  };
  const patient = (text: string, ts: string, own = false): Draft<MessageEvent> => ({
    ts,
    type: "message",
    envelope: {
      service: "whatsapp",
      connection_address: "5491100000000",
      conversation: { address: "5492615550101", kind: "direct", name: "Carlos" },
      sender: own
        ? { address: "5491100000000", name: "Sole" }
        : { address: "5492615550101", name: "Carlos" },
    },
    parts: [{ type: "text", kind: "text", text }],
  });
  try {
    await log.publish(patient("hola, tienen turno?", "2026-09-23T19:42:00Z"));
    // the account's own hand, typed on the phone after: the chat's last line, the account's
    await log.publish(patient("un momento", "2026-09-23T19:50:00Z", true));
    // a send of ours that never went out is no line of the chat
    const lost = await log.publish({
      ts: "2026-09-23T19:55:00Z",
      type: "message",
      payload: { turn_id: "t-lost" },
      agent: { id: "a1", session_id: "mind" },
      envelope: {
        service: "whatsapp",
        connection_address: "5491100000000",
        conversation: { address: "5492615550101", kind: "direct", name: "Carlos" },
      },
      parts: [{ type: "text", kind: "text", text: "te paso las fotos" }],
    });
    await log.setDelivery(lost!.id, {
      status: { state: "failed", failed_at: "2026-09-23T19:55:01Z" },
    });
    await log.publish(principalMsg("contestale a Carlos"));
    for (let i = 0; i < 6; i++) await xi(config, ports);
    const cards = await log.read({ types: ["permission_request"] });
    assertEquals(cards.length, 2);
    const [req, stranger] = cards;
    assert(req.type === "permission_request" && stranger.type === "permission_request");
    const [, , nobody] = await log.read({ types: ["tool_use"] });
    const refused = (await log.read({ types: ["tool_result"] }))
      .find((r) => r.payload?.ref_id === nobody.id) as ToolResultEvent;
    assertEquals(refused.parts[0].data.is_error, true);
    assertStringIncludes(
      String(refused.parts[0].data.output),
      "5492615550104 has no whatsapp account",
    );
    assertEquals(req.parts[0].data.send, {
      conversation: { name: "Carlos", address: "5492615550101", kind: "direct" },
      last: { from: "Sole", text: "un momento", at: "23 Sep 16:50" },
      text: "hola Carlos!\n\nlunes o miércoles",
      files: [{ kind: "image", name: "fachada.jpg" }, { kind: "document", name: "horarios.pdf" }],
      location: "Consultorio",
      contacts: ["Dra. Acosta (+54 9 261 555-0103, 5550120)"],
    });
    assertEquals(stranger.parts[0].data.send, {
      conversation: { address: "5492615550103" },
      text: "hola",
      profile: { service: "whatsapp", exists: true, name: "Clinica Andina" },
    });
    // only the strangers were asked about, under the address the wire spells
    assertEquals([...new Set(asked.map((r) => `${r.connection} ${r.address}`))], [
      "5491100000000 5492615550103",
      "5491100000000 5492615550104",
    ]);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a gated send that names its line carries that line and what it does to it", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
  ]);
  const line = (text: string, ts: string, id: string): Draft<MessageEvent> => ({
    ts,
    type: "message",
    envelope: {
      service: "whatsapp",
      connection_address: "5491100000000",
      external_id: id,
      conversation: { address: "5492615550102", kind: "direct", name: "Ana" },
      sender: { address: "5492615550102", name: "Ana" },
    },
    parts: [{ type: "text", kind: "text", text }],
  });
  const unreact: Record<string, Json> = { to: "5492615550102", react: "👍", action: "remove" };
  const { transport } = scripted([
    ok([{ kind: "tool_use", name: "send", input: unreact }], "tool_use"),
    ok([{ kind: "assistant", text: "pedí permiso" }], "end_turn"),
  ]);
  const config: AgentConfig = {
    ...CONFIG,
    gate: (name) => name === "send" ? "ask" : "allow",
    timezone: "America/Argentina/Mendoza",
  };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  try {
    const thanks = await log.publish(line("Muchas gracias", "2026-10-21T12:00:00Z", "wa:t1"));
    // a later line: the card quotes the one named, not this one
    await log.publish(line("Cuando quiera me escribe", "2026-10-21T12:01:00Z", "wa:t2"));
    unreact.re = shortId((thanks as Event).id);
    await log.publish(principalMsg("sacale el like"));
    for (let i = 0; i < 6; i++) await xi(config, ports);
    const [req] = await log.read({ types: ["permission_request"] });
    assert(req.type === "permission_request");
    assertEquals(req.parts[0].data.send, {
      conversation: { name: "Ana", address: "5492615550102", kind: "direct" },
      last: { from: "Ana", text: "Muchas gracias", at: "21 Oct 9:00" },
      re: true,
      action: "remove",
      react: "👍",
    });
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a gated send's last word is a line without text: what it carried, and the words it has", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
  ]);
  const { transport } = scripted([
    ok([
      { kind: "tool_use", name: "send", input: { to: "5492615550101", text: "qué lindo!" } },
      { kind: "tool_use", name: "send", input: { to: "5492615550100", text: "dale, el lunes" } },
    ], "tool_use"),
    ok([{ kind: "assistant", text: "pedí permiso" }], "end_turn"),
  ]);
  const config: AgentConfig = {
    ...CONFIG,
    gate: (name) => name === "send" ? "ask" : "allow",
    timezone: "America/Argentina/Mendoza",
  };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  const from = (address: string, name: string, ts: string, parts: Part[], id: string) =>
    log.publish({
      ts,
      type: "message",
      envelope: {
        service: "whatsapp",
        connection_address: "5491100000000",
        conversation: { address, kind: "direct", name },
        sender: { address, name },
        external_id: id,
      },
      parts,
    });
  try {
    // a photo with no caption
    await from("5492615550101", "Carlos", "2026-09-23T19:42:00Z", [{
      type: "file",
      kind: "image",
      file: { mime_type: "image/jpeg", uri: "file:///foto.jpg" },
    }], "wa:p1");
    // a voice note, and its words riding on it a minute later — senderless, as the
    // processor writes them
    await from("5492615550100", "Ana", "2026-09-23T19:44:00Z", [{
      type: "file",
      kind: "audio",
      file: { mime_type: "audio/ogg", uri: "storage://media/nota.ogg" },
    }], "wa:n1");
    await log.publish({
      ts: "2026-09-23T19:45:00Z",
      type: "message",
      envelope: {
        service: "whatsapp",
        connection_address: "5491100000000",
        conversation: { address: "5492615550100", kind: "direct" },
      },
      payload: { action: "add", ref_external_id: "wa:n1" },
      parts: [{ type: "text", kind: "transcript", text: "¿podemos el lunes?" }],
    });
    await log.publish(principalMsg("contestales"));
    for (let i = 0; i < 6; i++) await xi(config, ports);
    const sends = (await log.read({ types: ["permission_request"] })).map((e) =>
      e.type === "permission_request" ? e.parts[0].data.send?.last : undefined
    );
    assertEquals(sends, [
      { from: "Carlos", text: "", carries: ["image"], at: "23 Sep 16:42" },
      { from: "Ana", text: "¿podemos el lunes?", carries: ["audio"], at: "23 Sep 16:44" },
    ]);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("send `location`: a pin is a part of its own, on a messenger alone", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }, { agentId: "a2", mind: "mind@a2" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
  ]);
  const pin = { latitude: -32.946186, longitude: -68.823082, name: "Consultorio" };
  const { transport } = scripted([
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "5491155550199", connection: "sole", text: "acá estamos", location: pin },
    }], "tool_use"),
    // a conversation on the local channel has no pin to send
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "mind@a2", location: pin },
    }], "tool_use"),
    // degrees off the globe are refused where the result can say so
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "5491155550199", location: { latitude: 91, longitude: 0 } },
    }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  try {
    await log.publish(principalMsg("mandale la ubicación"));
    for (let i = 0; i < 12; i++) await xi(CONFIG, ports);
    const sent = (await log.read({ types: ["message"] })).filter((e) =>
      e.agent && e.payload?.turn_id
    );
    const placed = sent.find((e) => e.envelope.conversation.address === "5491155550199");
    assertEquals(placed?.parts, [
      { type: "text", kind: "text", text: "acá estamos" },
      { type: "data", kind: "location", data: pin },
    ]);
    assertEquals(
      sent.filter((e) => (e as MessageEvent).parts.some((p) => p.kind === "location")).length,
      1,
    );
    const results = await log.read({ types: ["tool_result"] });
    const outputOf = (i: number) =>
      String((results[i].parts[0] as { data: { output: string } }).data.output);
    assertStringIncludes(outputOf(1), "a location rides WhatsApp and Telegram only");
    assertStringIncludes(outputOf(2), "`location.latitude` is degrees");
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

/** A forward's world: Sole's account, and Carlos's photo and words in his own chat. */
async function forwardWorld(dir: string, service: "whatsapp" | "telegram" = "whatsapp") {
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }, { agentId: "a2", mind: "mind@a2" }]);
  await log.upsertConnections([
    { service, address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
  ]);
  const from = (ts: string, parts: Part[], id: string) =>
    log.publish({
      ts,
      type: "message",
      envelope: {
        service,
        connection_address: "5491100000000",
        conversation: { address: "5492615550101", kind: "direct", name: "Carlos" },
        sender: { address: "5492615550101", name: "Carlos" },
        external_id: id,
      },
      parts,
    });
  // a photo as it comes in, its caption on the file
  const photo: Part = {
    type: "file",
    kind: "image",
    file: { mime_type: "image/jpeg", uri: "storage://media/padron.jpeg" },
    text: "el de ATM",
  };
  const words: Part = { type: "text", kind: "text", text: "San Lorenzo 440" };
  const p = await from("2026-11-12T12:17:00Z", [photo], "wa:p1");
  const w = await from("2026-11-12T12:18:00Z", [words], "wa:w1");
  return { log, photo, words, handles: [shortId(p!.id), shortId(w!.id)] };
}

for (const service of ["whatsapp", "telegram"] as const) {
  Deno.test(`send \`forward\` on ${service}: each message named goes as it is, pointing at its original, then the agent's own words`, () =>
    forwarded(service));
}
async function forwarded(service: "whatsapp" | "telegram") {
  const dir = await Deno.makeTempDir();
  const { log, photo, words, handles } = await forwardWorld(dir, service);
  // a first contact goes to what the wire takes one by
  const there = service === "whatsapp" ? "5491155550199" : "@nora_diaz";
  const to = { to: there, connection: "sole" };
  const { transport } = scripted([
    ok(
      [{ kind: "tool_use", name: "send", input: { ...to, forward: handles, text: "ahí van" } }],
      "tool_use",
    ),
    // the local channel marks nothing forwarded
    ok(
      [{ kind: "tool_use", name: "send", input: { to: "mind@a2", forward: handles } }],
      "tool_use",
    ),
    // nothing but words rides with a forward
    ok([{
      kind: "tool_use",
      name: "send",
      input: { ...to, forward: handles, location: { latitude: -32.9, longitude: -68.8 } },
    }], "tool_use"),
    // an id no line wears
    ok([{ kind: "tool_use", name: "send", input: { ...to, forward: ["ffffff"] } }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  try {
    await log.publish(principalMsg("pasale a este número lo que mandó Carlos"));
    for (let i = 0; i < 12; i++) await xi(CONFIG, ports);
    const sent = (await log.read({ types: ["message"] })).filter((e) =>
      e.agent && e.payload?.turn_id && e.envelope.service === service
    ) as MessageEvent[];
    assertEquals(
      sent.map((
        e,
      ) => [
        e.envelope.conversation.address,
        e.payload?.action,
        e.payload?.ref_external_id,
        e.parts,
      ]),
      [
        [there, "forward", "wa:p1", [photo]],
        [there, "forward", "wa:w1", [words]],
        [there, undefined, undefined, [{ type: "text", kind: "text", text: "ahí van" }]],
      ],
    );
    const results = await log.read({ types: ["tool_result"] });
    const outputOf = (i: number) =>
      String((results[i].parts[0] as { data: { output: string } }).data.output);
    assertStringIncludes(outputOf(0), `sent · ids ${sent.map((e) => shortId(e.id)).join(", ")}`);
    assertStringIncludes(outputOf(1), "a forward rides WhatsApp and Telegram only");
    assertStringIncludes(outputOf(2), "only `text` rides with it");
    assertStringIncludes(outputOf(3), 'no message "ffffff"');
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("a gated forward's card lists what it copies: each line, who wrote it and when", async () => {
  const dir = await Deno.makeTempDir();
  const { log, handles } = await forwardWorld(dir);
  const { transport } = scripted([
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "5491155550199", connection: "sole", forward: handles, text: "ahí van" },
    }], "tool_use"),
    ok([{ kind: "assistant", text: "pedí permiso" }], "end_turn"),
  ]);
  const config: AgentConfig = {
    ...CONFIG,
    gate: (name) => name === "send" ? "ask" : "allow",
    timezone: "America/Argentina/Mendoza",
  };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  try {
    await log.publish(principalMsg("pasale a este número lo que mandó Carlos"));
    for (let i = 0; i < 6; i++) await xi(config, ports);
    const [ask] = await log.read({ types: ["permission_request"] });
    const card = ask.type === "permission_request" ? ask.parts[0].data.send : undefined;
    assertEquals(card?.forward, [
      { from: "Carlos", text: "el de ATM", carries: ["image"], at: "12 Nov 9:17" },
      { from: "Carlos", text: "San Lorenzo 440", at: "12 Nov 9:18" },
    ]);
    assertEquals(card?.text, "ahí van");
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a gated send's card names a kept file by the name it came with, and a nameless one by what it is", async () => {
  const dir = await Deno.makeTempDir();
  const { log } = await forwardWorld(dir);
  // a document Carlos sent, kept under its content hash, arrived with a name
  await log.publish({
    ts: "2026-11-12T12:19:00Z",
    type: "message",
    envelope: {
      service: "whatsapp",
      connection_address: "5491100000000",
      conversation: { address: "5492615550101", kind: "direct", name: "Carlos" },
      sender: { address: "5492615550101", name: "Carlos" },
      external_id: "wa:d1",
    },
    parts: [{
      type: "file",
      kind: "document",
      file: { mime_type: "application/pdf", uri: "storage://media/9a1f.pdf", name: "contrato.pdf" },
    }],
  });
  const { transport } = scripted([
    ok([{
      kind: "tool_use",
      name: "send",
      input: {
        to: "5491155550199",
        connection: "sole",
        files: ["storage://media/9a1f.pdf", "storage://media/padron.jpeg"],
      },
    }], "tool_use"),
    ok([{ kind: "assistant", text: "pedí permiso" }], "end_turn"),
  ]);
  const config: AgentConfig = { ...CONFIG, gate: (name) => name === "send" ? "ask" : "allow" };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  try {
    await log.publish(principalMsg("pasale el contrato y la foto"));
    for (let i = 0; i < 6; i++) await xi(config, ports);
    const [ask] = await log.read({ types: ["permission_request"] });
    const card = ask.type === "permission_request" ? ask.parts[0].data.send : undefined;
    assertEquals(card?.files, [{ kind: "document", name: "contrato.pdf" }, { kind: "image" }]);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a gated call whose card can't be laid out is answered with why, and nobody is asked", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  const ran: string[] = [];
  const publish = {
    spec: { name: "publish", description: "", input_schema: { type: "object" } },
    execute: (input: Json) => {
      ran.push((input as { path: string }).path);
      return Promise.resolve("published");
    },
    card: (input: Json) => {
      const { path } = input as { path: string };
      if (path === "gone") return Promise.reject(new Error("gone: no such folder"));
      return Promise.resolve({
        artifact: {
          title: "Site",
          kind: "page" as const,
          link: "https://acme.example.com/artifacts/site",
          folder: path,
          again: false,
          files: 1,
          bytes: 9,
          with: [],
          until: "2026-12-16",
        },
      });
    },
  };
  const { transport } = scripted([
    ok([{ kind: "tool_use", name: "publish", input: { path: "gone" } }], "tool_use"),
    ok([{ kind: "tool_use", name: "publish", input: { path: "site" } }], "tool_use"),
    ok([{ kind: "assistant", text: "pedí permiso" }], "end_turn"),
  ]);
  const config: AgentConfig = { ...CONFIG, gate: (name) => name === "publish" ? "ask" : "allow" };
  const ports = {
    log,
    docs: await docsAt(`${dir}/docs`),
    transport,
    exec: { publish },
  } as unknown as XiPorts;
  try {
    await log.publish(principalMsg("publicá el sitio"));
    for (let i = 0; i < 6; i++) await xi(config, ports);
    const results = await log.read({ types: ["tool_result"] }) as ToolResultEvent[];
    assertEquals(results[0].parts[0].data, { output: "gone: no such folder", is_error: true });
    assertEquals(
      (results[1].parts[0].data.output as { status: string }).status,
      "pending_approval",
    );
    // one card, the one that can run, laid out; neither call ran
    const cards = await log.read({ types: ["permission_request"] }) as PermissionRequestEvent[];
    assertEquals(cards.map((c) => c.parts[0].data.artifact?.folder), ["site"]);
    assertEquals(ran, []);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("send `contacts`: the harness shapes the cards, on a messenger alone", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }, { agentId: "a2", mind: "mind@a2" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
  ]);
  const card = { name: "  Carlos\n Mendieta ", phones: ["+54 9 261 555-0101", "5550120"] };
  const { transport } = scripted([
    ok([{
      kind: "tool_use",
      name: "send",
      input: {
        to: "5491155550199",
        connection: "sole",
        text: "te paso a Carlos",
        contacts: [card],
      },
    }], "tool_use"),
    // a conversation on the local channel has no card to send
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "mind@a2", contacts: [card] },
    }], "tool_use"),
    // a number is digits, however it is spelled
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "5491155550199", contacts: [{ name: "Carlos", phones: ["carlos@x.com"] }] },
    }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  try {
    await log.publish(principalMsg("pasale el contacto de Carlos"));
    for (let i = 0; i < 12; i++) await xi(CONFIG, ports);
    const sent = (await log.read({ types: ["message"] })).filter((e) =>
      e.agent && e.payload?.turn_id &&
      (e as MessageEvent).parts.some((p) => p.kind === "contacts")
    );
    assertEquals(sent.length, 1);
    // one name on one line; a number with its country code is also the account it opens
    assertEquals(sent[0].parts, [
      { type: "text", kind: "text", text: "te paso a Carlos" },
      {
        type: "data",
        kind: "contacts",
        data: [{
          name: { formatted_name: "Carlos Mendieta" },
          phones: [{ phone: "+54 9 261 555-0101", wa_id: "5492615550101" }, { phone: "5550120" }],
        }],
      },
    ]);
    const results = await log.read({ types: ["tool_result"] });
    const outputOf = (i: number) =>
      String((results[i].parts[0] as { data: { output: string } }).data.output);
    assertStringIncludes(outputOf(1), "a contact card rides WhatsApp and Telegram only");
    assertStringIncludes(outputOf(2), "`contacts[0].phones` are phone numbers");
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("send `subject`: a first send names the thread it opens; a send into a thread wears its name, and carries no rename", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "google", address: "me@org.com", agentId: "a1", extra: { name: "Me" } },
  ]);
  // a mail from Ana already in the log: the wire's row, in the thread at its root
  const theirs = await log.publish({
    ts: "2026-09-23T10:00:00Z",
    type: "message",
    envelope: {
      service: "google",
      connection_address: "me@org.com",
      conversation: { address: "t1", kind: "group", name: "Invoice 42" },
      sender: { address: "ana@x.com", name: "Ana" },
      external_id: "mail:me@org.com:m1@x.com",
    },
    parts: [{ type: "text", kind: "text", text: "please pay" }],
  });
  const { transport } = scripted([
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "bob@y.com", connection: "me@org.com", subject: "Lunch", text: "Friday?" },
    }], "tool_use"),
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "Invoice 42", text: "paid", re: shortId(theirs!.id) },
    }], "tool_use"),
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "t1", subject: "Invoice 43", text: "and the next one" },
    }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  try {
    await log.publish(principalMsg("mandá los mails"));
    for (let i = 0; i < 12; i++) await xi(CONFIG, ports);
    const sent = (await log.read({ types: ["message"] })).filter((e) =>
      e.agent && e.payload?.turn_id
    );
    // first contact: the addresses, under the subject — the dispatcher files the thread
    const fresh = sent.find((e) => e.envelope.conversation.address === "bob@y.com");
    assertEquals(fresh?.envelope.service, "google");
    assertEquals(fresh?.envelope.connection_address, "me@org.com");
    assertEquals(fresh?.envelope.conversation, { address: "bob@y.com", name: "Lunch" });
    // the thread by its name: its address, kind and name, the referent's line answered
    const reply = sent.find((e) => e.envelope.conversation.address === "t1");
    assertEquals(reply?.envelope.conversation, {
      address: "t1",
      kind: "group",
      name: "Invoice 42",
    });
    assertEquals(reply?.payload?.action, "reply");
    assertEquals(reply?.payload?.ref_external_id, "mail:me@org.com:m1@x.com");
    // a subject on a thread that wears another name is refused
    const results = await log.read({ types: ["tool_result"] });
    const refused = results.map((r) =>
      String((r.parts[0] as { data: { output: string } }).data.output)
    )
      .find((o) => o.includes("carries no rename"));
    assertStringIncludes(refused ?? "", 't1 is "Invoice 42" — a send carries no rename');
    assertEquals(sent.filter((e) => e.envelope.service === "google").length, 2);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("send: one address on two accounts is two conversations — `connection` says which, and `re` points only within it", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "microsoft", address: "me@org.com", agentId: "a1" },
    { service: "microsoft", address: "me@corp.com", agentId: "a1" },
  ]);
  // the same thread in both mailboxes: each copy its own row, under its own account's key
  const copy = (account: string) =>
    log.publish({
      ts: "2026-09-23T10:00:00Z",
      type: "message",
      envelope: {
        service: "microsoft",
        connection_address: account,
        conversation: { address: "AAQk7", kind: "group", name: "Offsite" },
        sender: { address: "ana@x.com", name: "Ana" },
        external_id: `mail:${account}:m1@x.com`,
      },
      parts: [{ type: "text", kind: "text", text: "who's in?" }],
    });
  await copy("me@org.com");
  const corp = await copy("me@corp.com");
  const { transport } = scripted([
    ok([{ kind: "tool_use", name: "send", input: { to: "AAQk7", text: "me" } }], "tool_use"),
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "AAQk7", connection: "me@corp.com", text: "me", re: shortId(corp!.id) },
    }], "tool_use"),
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "AAQk7", connection: "me@org.com", text: "me too", re: shortId(corp!.id) },
    }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  try {
    await log.publish(principalMsg("contestá"));
    for (let i = 0; i < 12; i++) await xi(CONFIG, ports);
    const sent = (await log.read({ types: ["message"] })).filter((e) =>
      e.agent && e.payload?.turn_id && e.envelope.service === "microsoft"
    );
    const outputs = (await log.read({ types: ["tool_result"] })).map((r) =>
      String((r.parts[0] as { data: { output: unknown } }).data.output)
    );
    // no account named: refused, the accounts named
    assert(
      outputs.some((o) =>
        o.includes("AAQk7 is a conversation on me@org.com and me@corp.com — say `connection`")
      ),
    );
    // the named account's copy, the referent on it
    assertEquals(sent.length, 1);
    assertEquals(sent[0].envelope.connection_address, "me@corp.com");
    assertEquals(sent[0].payload?.ref_external_id, "mail:me@corp.com:m1@x.com");
    // the other account's line is not in this account's conversation
    assert(outputs.some((o) => o.includes(`no message "${shortId(corp!.id)}" in AAQk7`)));
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("contact: `who` resolves like a send, the write rides the person's own account", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
  ]);
  const wrote: Record<string, unknown>[] = [];
  const contact = {
    whatsapp: {
      write: (req: Record<string, unknown>) => {
        wrote.push(req);
        return Promise.resolve(req.name ? { name: String(req.name) } : { name: "vero 🌻" });
      },
    },
  };
  const gated: { name: string; target?: Target }[] = [];
  const { transport } = scripted([
    // by the name she goes by here — saved under the model's name
    ok(
      [{ kind: "tool_use", name: "contact", input: { who: "vero", name: "Verónica Prado" } }],
      "tool_use",
    ),
    // by a bare number nobody has heard from: the one whatsapp account saves them, under
    // the wire's own word (the port answers it)
    ok([{ kind: "tool_use", name: "contact", input: { who: "+54 9 11 5555-0177" } }], "tool_use"),
    // forget takes no name
    ok([{
      kind: "tool_use",
      name: "contact",
      input: { who: "5492615550105", action: "forget", name: "x" },
    }], "tool_use"),
    ok(
      [{ kind: "tool_use", name: "contact", input: { who: "5492615550105", action: "forget" } }],
      "tool_use",
    ),
    // a name nobody wears is not a number to save
    ok([{ kind: "tool_use", name: "contact", input: { who: "Nadie" } }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const config: AgentConfig = {
    ...CONFIG,
    gate: (name, _input, target) => {
      if (name === "contact") gated.push({ name, target });
      return "allow";
    },
  };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport, contact };
  try {
    await log.publish({
      ts: new Date().toISOString(),
      type: "message",
      envelope: {
        service: "whatsapp",
        connection_address: "5491100000000",
        external_id: "whatsapp:wmw.v1",
        conversation: { address: "5492615550105", kind: "direct", name: "vero 🌻" },
        sender: { address: "5492615550105", name: "vero 🌻" },
      },
      parts: [{ type: "text", kind: "text", text: "hola, quiero info" }],
    });
    await log.publish(principalMsg("agendá a verónica"));
    for (let i = 0; i < 16; i++) await xi(config, ports);
    assertEquals(wrote, [
      { connection: "5491100000000", address: "5492615550105", name: "Verónica Prado" },
      { connection: "5491100000000", address: "5491155550177" },
      { connection: "5491100000000", address: "5492615550105", remove: true },
    ]);
    const results = (await log.read({ types: ["tool_result"] })).map((e) =>
      JSON.stringify(e.parts)
    );
    assertStringIncludes(results[0], '"saved":"5492615550105"');
    assertStringIncludes(results[0], '"as":"Verónica Prado"');
    assertStringIncludes(results[1], '"as":"vero 🌻"');
    assertStringIncludes(results[2], "`forget` takes no `name`");
    assertStringIncludes(results[3], '"forgot":"5492615550105"');
    assertStringIncludes(results[4], 'nobody named \\"Nadie\\" has spoken here');
    // a rule pinned to the account matches: the gate saw which book the write goes in, named
    // by the call or not, and was asked only of the calls that can be made
    const book = { service: "whatsapp", connection: "5491100000000" };
    assertEquals(gated.map((g) => g.target), [book, book, book]);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("search `from` asks the address books too: someone saved and never heard from", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
    { service: "slack", address: "T1:U9", agentId: "a1" }, // keeps no book: never asked
  ]);
  const asked: Record<string, unknown>[] = [];
  const contact = {
    whatsapp: {
      write: () => Promise.resolve({}),
      lookup: (req: Record<string, unknown>) => {
        asked.push(req);
        return Promise.resolve(
          String(req.query).toLowerCase().includes("ver")
            ? [
              { name: "Verónica Prado", address: "5492615550105" },
              { name: "Vera Molina", address: "5491155550132" },
            ]
            : [],
        );
      },
    },
  };
  const { transport } = scripted([
    ok([{ kind: "tool_use", name: "search", input: { from: "Verónica" } }], "tool_use"),
    ok([{ kind: "tool_use", name: "search", input: { from: "Nadie" } }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport, contact };
  try {
    // Verónica wrote once, back when nobody had named her: the row carries a number and
    // no name, so the LOG cannot find her by name and the book is what reaches the row
    await log.publish({
      ts: new Date(Date.now() - 40 * 3_600_000).toISOString(),
      type: "message",
      envelope: {
        service: "whatsapp",
        connection_address: "5491100000000",
        external_id: "whatsapp:wmw.v0",
        conversation: { address: "5492615550105", kind: "direct" },
        sender: { address: "5492615550105" },
      },
      parts: [{ type: "text", kind: "text", text: "hola, quiero info" }],
    });
    await log.publish(principalMsg("qué me dijo verónica"));
    for (let i = 0; i < 12; i++) await xi(CONFIG, ports);

    // one account keeps a book and one does not; only the one that does was asked
    assertEquals(asked, [{ connection: "5491100000000", query: "Verónica" }, {
      connection: "5491100000000",
      query: "Nadie",
    }]);

    const results = await log.read({ types: ["tool_result"] });
    const page = (results[0] as ToolResultEvent).parts[0].data.output as string;
    // both saved Verónicas come back FIRST, as `<contact>` lines under the `<conn>` of the
    // account whose book holds her — the window's own account element, named as the
    // window names it
    assertStringIncludes(
      page,
      '<conn service="whatsapp" name="Sole" address="5491100000000">\n' +
        '<contact name="Verónica Prado" address="5492615550105"/>\n' +
        '<contact name="Vera Molina" address="5491155550132"/>\n' +
        "</conn>\n",
    );
    // and the book's address reached her one nameless row — a hit the log's own name
    // lookup could never have found; she is `external` by her number, having no name
    assertEquals(page.match(/<msg /g)?.length, 1);
    assertStringIncludes(page, '<conv kind="direct" address="5492615550105">');
    assertStringIncludes(page, ' external address="5492615550105" at="');
    assertStringIncludes(page, ">hola, quiero info</msg>");

    // a name in neither place is still an error, and says both places were asked
    assertStringIncludes(
      JSON.stringify(results[1].parts),
      "no address book of yours has them",
    );
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("search: a book that cannot be reached is named, never mistaken for an empty one", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
  ]);
  const contact = {
    whatsapp: {
      lookup: () => Promise.reject(new Error("cannot reach bridge.local — connection refused")),
    },
  };
  const { transport } = scripted([
    ok([{ kind: "tool_use", name: "search", input: { from: "vero 🌻" } }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport, contact };
  try {
    await log.publish({
      ts: new Date(Date.now() - 40 * 3_600_000).toISOString(),
      type: "message",
      envelope: {
        service: "whatsapp",
        connection_address: "5491100000000",
        external_id: "whatsapp:wmw.v1",
        conversation: { address: "5492615550105", kind: "direct", name: "vero 🌻" },
        sender: { address: "5492615550105", name: "vero 🌻" },
      },
      parts: [{ type: "text", kind: "text", text: "hola, quiero info" }],
    });
    await log.publish(principalMsg("qué me dijo vero"));
    for (let i = 0; i < 10; i++) await xi(CONFIG, ports);
    // the log is the answer being asked for: a dead bridge does not fail the search — the
    // book is named as not reached, in the harness's own voice, above the rows
    const page = ((await log.read({ types: ["tool_result"] }))[0] as ToolResultEvent)
      .parts[0].data.output as string;
    assertStringIncludes(page, '— whatsapp 5491100000000 "Sole": address book not reached —\n');
    assertEquals(page.match(/<msg /g)?.length, 1);
    assertEquals(page.includes("<contact "), false);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("search: a number nobody here knows is asked of its wire — who it reaches is the page", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
    { service: "google", address: "sole@clinica.ar", agentId: "a1" }, // takes no phone
  ]);
  const asked: string[] = [];
  const contact = {
    whatsapp: {
      lookup: () => Promise.resolve([]),
      profile: ({ address }: { connection: string; address: string }) => {
        asked.push(address);
        if (address === "5490000000000") return Promise.reject(new Error("HTTP 503"));
        return Promise.resolve(
          address === "5492615550103" ? { exists: true, name: "clinicaandina" } : { exists: false },
        );
      },
    },
  };
  const { transport } = scripted([
    ok([{ kind: "tool_use", name: "search", input: { in: "+54 9 261 555-0103" } }], "tool_use"),
    ok([{ kind: "tool_use", name: "search", input: { from: "5492615550104" } }], "tool_use"),
    ok([{ kind: "tool_use", name: "search", input: { in: "5492615550105" } }], "tool_use"),
    ok([{ kind: "tool_use", name: "search", input: { in: "5490000000000" } }], "tool_use"),
    ok([{ kind: "tool_use", name: "search", input: { from: "Nadie" } }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport, contact };
  try {
    await log.publish({
      ts: new Date(Date.now() - 40 * 3_600_000).toISOString(),
      type: "message",
      envelope: {
        service: "whatsapp",
        connection_address: "5491100000000",
        external_id: "whatsapp:wmw.v2",
        conversation: { address: "5492615550105", kind: "direct" },
        sender: { address: "5492615550105" },
      },
      parts: [{ type: "text", kind: "text", text: "hola, quiero info" }],
    });
    await log.publish(principalMsg("quiénes son"));
    for (let i = 0; i < 14; i++) await xi(CONFIG, ports);

    // a conversation the log holds is its own answer: its number was never asked
    assertEquals(asked, ["5492615550103", "5492615550104", "5490000000000"]);
    const pages = (await log.read({ types: ["tool_result"] })).map((r) =>
      JSON.stringify((r as ToolResultEvent).parts)
    );
    const output = (i: number) => JSON.parse(pages[i])[0].data.output as string;
    // typed with + and separators, asked as the digits; under the account that asked
    assertEquals(
      output(0),
      '<conn service="whatsapp" name="Sole" address="5491100000000">\n' +
        '<profile address="5492615550103" exists="true" name="clinicaandina"/>\n' +
        "</conn>",
    );
    // a `from` nobody spoke and no book holds is no longer an error: the wire says nobody
    assertEquals(
      output(1),
      '<conn service="whatsapp" name="Sole" address="5491100000000">\n' +
        '<profile address="5492615550104" exists="false"/>\n' +
        "</conn>",
    );
    assertEquals(output(2).includes("<profile "), false);
    assertEquals(output(2).match(/<msg /g)?.length, 1);
    // a wire that could not be asked is said, never read as "no account"
    assertEquals(
      output(3),
      '— whatsapp 5491100000000 "Sole": profile of 5490000000000 not reached —',
    );
    // a name is no address: nothing to ask a wire, and nobody by it is still an error
    assertStringIncludes(pages[4], 'nobody named \\"Nadie\\"');
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("search: a port is per service, a book is per ACCOUNT — every one of them answers", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1", phone: "5491100000002" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
    { service: "whatsapp", address: "5491100000001", agentId: "a1", extra: { name: "Clínica" } },
    { service: "google", address: "sole@clinica.ar", agentId: "a1" },
    // org-wide, and claimed by no handle of a1's: not an account of this agent, never asked
    { service: "whatsapp", address: "5491100000009" },
  ]);
  const asked: string[] = [];
  const contact = {
    whatsapp: {
      lookup: ({ connection }: { connection: string }) => {
        asked.push(connection);
        // the clinic's book is the one behind a bridge that is down
        return connection === "5491100000001"
          ? Promise.reject(new Error("cannot reach bridge.local — connection refused"))
          : Promise.resolve([{ name: "Ana Vidal", address: "5491155550132" }]);
      },
    },
    google: {
      lookup: ({ connection }: { connection: string }) => {
        asked.push(connection);
        return Promise.resolve([{ name: "Ana V. (clínica)", address: "ana@vidal.ar" }]);
      },
    },
  };
  const { transport } = scripted([
    ok([{ kind: "tool_use", name: "search", input: { from: "Vidal" } }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport, contact };
  try {
    await log.publish(principalMsg("quién es vidal"));
    for (let i = 0; i < 10; i++) await xi(CONFIG, ports);
    // one call per ACCOUNT on a service that keeps a book — the port is shared, the
    // connection is not — and the org's row, which no handle of a1's claims, is not one
    assertEquals(asked.sort(), ["5491100000000", "5491100000001", "sole@clinica.ar"]);

    const page = ((await log.read({ types: ["tool_result"] }))[0] as ToolResultEvent)
      .parts[0].data.output as string;
    // assembled in ACCOUNT order — the connections' own `service, address` — whatever
    // order the books answered in, one `<conn>` per book, and the dead one hides neither
    // its neighbours: it is said, after them. Neither Ana has ever written, so no `<msg>`
    assertEquals(
      page,
      [
        '<conn service="google" address="sole@clinica.ar">',
        '<contact name="Ana V. (clínica)" address="ana@vidal.ar"/>',
        "</conn>",
        '<conn service="whatsapp" name="Sole" address="5491100000000">',
        '<contact name="Ana Vidal" address="5491155550132"/>',
        "</conn>",
        '— whatsapp 5491100000001 "Clínica": address book not reached —',
      ].join("\n"),
    );
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("contact: two accounts and a stranger — the model must say which book", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
    { service: "whatsapp", address: "5491100000001", agentId: "a1", extra: { name: "Clínica" } },
    { service: "slack", address: "T1:U9", agentId: "a1" },
  ]);
  const wrote: Record<string, unknown>[] = [];
  const contact = {
    whatsapp: {
      write: (req: Record<string, unknown>) => {
        wrote.push(req);
        return Promise.resolve({});
      },
    },
  };
  const gated: (Target | undefined)[] = [];
  const { transport } = scripted([
    ok(
      [{ kind: "tool_use", name: "contact", input: { who: "5491155550177", name: "Ana" } }],
      "tool_use",
    ),
    ok([{
      kind: "tool_use",
      name: "contact",
      input: { who: "5491155550177", name: "Ana", connection: "clínica" },
    }], "tool_use"),
    // slack keeps no address book
    ok([{
      kind: "tool_use",
      name: "contact",
      input: { who: "5491155550177", name: "Ana", connection: "T1:U9" },
    }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const config: AgentConfig = {
    ...CONFIG,
    gate: (name, _input, target) => {
      if (name === "contact") gated.push(target);
      return "allow";
    },
  };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport, contact };
  try {
    await log.publish(principalMsg("agendá a ana"));
    for (let i = 0; i < 12; i++) await xi(config, ports);
    const results = (await log.read({ types: ["tool_result"] })).map((e) =>
      JSON.stringify(e.parts)
    );
    assertStringIncludes(results[0], "say `connection`");
    assertStringIncludes(results[1], '"connection":"5491100000001"');
    assertStringIncludes(results[2], "keeps no address book");
    assertEquals(wrote, [{ connection: "5491100000001", address: "5491155550177", name: "Ana" }]);
    // nobody is asked about a call that has no book to write in
    assertEquals(gated, [{ service: "whatsapp", connection: "5491100000001" }]);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an agent's name needs no address book, unless the call names an account or the agent is out of reach", async () => {
  const send = (input: Record<string, Json>) =>
    ok([{ kind: "tool_use", name: "send", input: { text: "hola!", ...input } }], "tool_use");
  const down = { lookup: () => Promise.reject(new Error("HTTP 503")) };
  await scenario(
    [
      send({ to: "bo" }),
      send({ to: "Cora Díaz" }),
      send({ to: "Cora Díaz", connection: "whatsapp" }),
      send({ to: "Dan Paz" }),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("saludalos"));
      await waitFor(async () => (await read("tool_result")).length === 4);
      const sent = (await read("message")).filter((e) => JSON.stringify(e.parts).includes("hola!"));
      assertEquals(sent.map((e) => e.envelope.conversation.address), [
        "mind@a1,mind@bo",
        "mind@a1,mind@cora",
      ]);
      const said = (await read("tool_result")).map((e) => JSON.stringify(e.parts));
      const unasked = "is — address book not reached on 5491100000000";
      assertStringIncludes(said[2], `cannot tell who \\"Cora Díaz\\" ${unasked}`);
      assertStringIncludes(said[3], `cannot tell who \\"Dan Paz\\" ${unasked}`);
    },
    {},
    [],
    { contact: { whatsapp: down } },
    [
      { agentId: "a1", mind: "mind@a1" },
      { agentId: "bo", mind: "mind@bo" },
      { agentId: "cora", mind: "mind@cora", name: "Cora Díaz" },
      { agentId: "dan", mind: "mind@dan", name: "Dan Paz", settings: { reach: "own" } },
    ],
    [{ service: "whatsapp", address: "5491100000000", agentId: "a1" }],
  );
});

Deno.test("an agent off the roster speaks through no account: the turn it was in writes to nobody", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await laid(`${dir}/docs`);
  await log.putAgents([{ agentId: "bo", mind: "mind@bo" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "bo" },
    { service: "whatsapp", address: "5491100000001", credentialKey: "whatsapp:shared" },
  ]);
  const { transport } = scripted([
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "5491155550199", connection: "5491100000000", text: "hola!" },
    }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  try {
    await log.publish(principalMsg("escribile"));
    const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
    for (let i = 0; i < 4; i++) await xi(CONFIG, ports);
    const [said] = (await log.read({ types: ["tool_result"] })).map((e) => JSON.stringify(e.parts));
    assertStringIncludes(said, 'no account of yours is called \\"5491100000000\\"');
    const sent = (await log.read({ types: ["message"] }))
      .filter((e) => JSON.stringify(e.parts).includes("hola!"));
    assertEquals(sent, []);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the card names the account a send or a contact goes through when the agent has more than one, and only then", async () => {
  const send = (connection?: string) => ({
    kind: "tool_use" as const,
    name: "send",
    input: { to: "5491155550177", text: "hola", ...(connection ? { connection } : {}) },
  });
  const save = (connection?: string) => ({
    kind: "tool_use" as const,
    name: "contact",
    input: { who: "5491155550177", name: "Ana", ...(connection ? { connection } : {}) },
  });
  const asked = async (
    calls: { kind: "tool_use"; name: string; input: Json }[],
    rows: ConnectionRow[],
  ) => {
    let out: string[] = [];
    await scenario(
      [ok(calls, "tool_use"), ok([{ kind: "assistant", text: "pedí permiso" }], "end_turn")],
      async ({ publish, read }) => {
        await publish(principalMsg("escribile y agendala"));
        await waitFor(async () => (await read("permission_request")).length === calls.length);
        out = cardsOf(await read()).map((c) => describeAsk(c));
      },
      { gate: (name) => name === "send" || name === "contact" ? "ask" : "allow" },
      [],
      { contact: { whatsapp: { write: () => Promise.resolve({}) } } },
      [{ agentId: "a1", mind: "mind@a1" }, { agentId: "bo", mind: "mind@bo" }],
      rows,
    );
    return out;
  };
  // one person's two numbers, and a Telegram account, whose address is not its number
  const sole = { service: "whatsapp" as const, address: "5491100000000", agentId: "a1" };
  const three: ConnectionRow[] = [
    { ...sole, extra: { name: "Sole" } },
    { ...sole, address: "5491100000001" },
    { ...sole, service: "telegram", address: "77", extra: { phone: "5491100000002", name: "Sol" } },
  ];
  const cards = await asked(
    [send("Sole"), send("5491100000001"), send("77"), save("Sole"), save("5491100000001")],
    three,
  );
  const rowOf = (card: string) => card.split("\n\n").find((r) => r.startsWith("**Account**"));
  assertEquals(cards.map(rowOf), [
    "**Account**: Sole (5491100000000) · whatsapp",
    "**Account**: 5491100000001 · whatsapp",
    "**Account**: Sol (5491100000002) · telegram",
    "**Account**: Sole (5491100000000) · whatsapp",
    "**Account**: 5491100000001 · whatsapp",
  ]);
  assertEquals(cards.map((c) => c.startsWith("**contact**(")), [false, false, false, true, true]);
  // the one it has needs no saying, and a room of agents rides none
  assertEquals((await asked([send(), save()], three.slice(0, 1))).map(rowOf), [
    undefined,
    undefined,
  ]);
  const toBo = { kind: "tool_use" as const, name: "send", input: { to: "bo", text: "hola" } };
  assertEquals((await asked([toBo], three)).map(rowOf), [undefined]);
});

Deno.test("contact: a person is in two places — a name saved on the book is reachable, a name two people wear is refused", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
    { service: "whatsapp", address: "5491100000001", agentId: "a1", extra: { name: "Clínica" } },
  ]);
  const wrote: Record<string, unknown>[] = [];
  const contact = {
    whatsapp: {
      write: (req: Record<string, unknown>) => {
        wrote.push(req);
        return Promise.resolve({});
      },
      lookup: ({ connection, query }: { connection: string; query: string }) => {
        const q = query.toLowerCase();
        if (q === "ramona") return Promise.reject(new Error("cannot reach bridge.local"));
        // only the clinic's book holds Juan the plumber; Sole's holds a Juana
        if (connection === "5491100000001" && "juan pérez".includes(q)) {
          return Promise.resolve([{ name: "Juan Pérez", address: "5491155550155" }]);
        }
        if (connection === "5491100000000" && "juana".includes(q)) {
          return Promise.resolve([{ name: "Juana", address: "5491155550166" }]);
        }
        return Promise.resolve([]);
      },
    },
  };
  const { transport } = scripted([
    // saved on the clinic's book, never wrote: found there, and the clinic saves him —
    // no `connection` needed although two accounts keep a book
    ok(
      [{ kind: "tool_use", name: "contact", input: { who: "juan pérez", action: "forget" } }],
      "tool_use",
    ),
    // "juan" is worn by the saved Juan Pérez, the saved Juana, and the Juan who wrote:
    // three people, named and addressed
    ok([{ kind: "tool_use", name: "contact", input: { who: "juan", name: "Juan" } }], "tool_use"),
    // a book that cannot be asked stops a write
    ok(
      [{ kind: "tool_use", name: "contact", input: { who: "Ramona", name: "R" } }],
      "tool_use",
    ),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport, contact };
  try {
    await log.publish({
      ts: new Date().toISOString(),
      type: "message",
      envelope: {
        service: "whatsapp",
        connection_address: "5491100000000",
        external_id: "whatsapp:wmw.v1",
        conversation: { address: "5491155550177", kind: "direct", name: "Juan" },
        sender: { address: "5491155550177", name: "Juan" },
      },
      parts: [{ type: "text", kind: "text", text: "hola" }],
    });
    await log.publish(principalMsg("agendá a juan"));
    for (let i = 0; i < 12; i++) await xi(CONFIG, ports);
    const results = (await log.read({ types: ["tool_result"] })).map((e) =>
      JSON.stringify(e.parts)
    );
    assertStringIncludes(results[0], '"forgot":"5491155550155"');
    assertStringIncludes(results[0], '"connection":"5491100000001"');
    assertStringIncludes(results[1], '\\"juan\\" names 3 people');
    assertStringIncludes(results[1], "Juan (5491155550177)");
    assertStringIncludes(results[1], "Juan Pérez (5491155550155)");
    assertStringIncludes(results[1], "Juana (5491155550166)");
    assertStringIncludes(results[2], "address book not reached");
    assertEquals(wrote, [{ connection: "5491100000001", address: "5491155550155", remove: true }]);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("contact: a `who` that names several people is refused before it is ever gated", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
  ]);
  const contact = {
    whatsapp: {
      write: () => Promise.resolve({}),
      lookup: () =>
        Promise.resolve([
          { name: "Ariana Solís", address: "5492615550115" },
          { name: "Ariel Costa", address: "5492945550117" },
        ]),
    },
  };
  const { transport } = scripted([
    ok([{ kind: "tool_use", name: "contact", input: { who: "Ari", name: "Ari" } }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const config: AgentConfig = { ...CONFIG, gate: (name) => name === "contact" ? "ask" : "allow" };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport, contact };
  try {
    await log.publish(principalMsg("recordale a Ari"));
    for (let i = 0; i < 6; i++) await xi(config, ports);
    assertEquals((await log.read({ types: ["permission_request"] })).length, 0);
    const [result] = (await log.read({ types: ["tool_result"] })).map((e) =>
      JSON.stringify(e.parts)
    );
    assertStringIncludes(result, '\\"Ari\\" names 2 people');
    assertStringIncludes(result, "Ariana Solís (5492615550115)");
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

/** A row on a wire, as an ingest would store it. */
const wireRow = (
  service: "slack" | "whatsapp" | "telegram",
  connection: string,
  conversation: { address: string; kind?: "direct" | "group" | "channel"; name?: string },
  sender: { address: string; name?: string },
  externalId: string,
): Draft<MessageEvent> => ({
  ts: new Date().toISOString(),
  type: "message",
  envelope: {
    service,
    connection_address: connection,
    external_id: externalId,
    conversation,
    sender,
  },
  parts: [{ type: "text", kind: "text", text: "hola" }],
});

Deno.test("conversation on a wire: every verb goes through the wire's port as the agent on the account, `who` names people, and a wire with no port keeps its rooms", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "slack", address: "T1", agentId: "a1", extra: { name: "Acme" } },
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
  ]);
  const acted: Record<string, unknown>[] = [];
  const leg = (name: string) => (req: object) => {
    acted.push({ [name]: req });
    return Promise.resolve();
  };
  let people: { address: string; name?: string }[] = [{ address: "U1", name: "Vero" }, {
    address: "U2",
  }];
  const rooms: XiPorts["rooms"] = {
    slack: {
      members: (req: object) => {
        acted.push({ members: req });
        return Promise.resolve(people);
      },
      add: (req: { members: string[] }) => {
        people = [...people, ...req.members.map((address) => ({ address }))];
        return leg("add")(req);
      },
      remove: leg("remove"),
      rename: leg("rename"),
      leave: leg("leave"),
      // no `join`: a leg the service has no API for
    },
  };
  const gated: { target?: Target }[] = [];
  const { transport } = scripted([
    ok([{ kind: "tool_use", name: "conversation", input: { which: "C1" } }], "tool_use"),
    // by the name they go by here, and by a bare handle nobody has spoken as
    ok([{
      kind: "tool_use",
      name: "conversation",
      input: { action: "add", which: "C1", who: "vero, U7" },
    }], "tool_use"),
    ok([{
      kind: "tool_use",
      name: "conversation",
      input: { action: "rename", which: "C1", name: "#ops-q4" },
    }], "tool_use"),
    ok(
      [{ kind: "tool_use", name: "conversation", input: { action: "join", which: "C1" } }],
      "tool_use",
    ),
    // a direct conversation takes no change, on a wire as locally
    ok([{
      kind: "tool_use",
      name: "conversation",
      input: { action: "add", which: "D1", who: "U7" },
    }], "tool_use"),
    // whatsapp has no port here: its rooms are its own
    ok([{
      kind: "tool_use",
      name: "conversation",
      input: { action: "add", which: "5492615550105-g", who: "U7" },
    }], "tool_use"),
    ok(
      [{ kind: "tool_use", name: "conversation", input: { action: "leave", which: "C1" } }],
      "tool_use",
    ),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const config: AgentConfig = {
    ...CONFIG,
    gate: (name, _input, target) => {
      if (name === "conversation") gated.push({ target });
      return "allow";
    },
  };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport, rooms };
  try {
    await log.publish(
      wireRow("slack", "T1", { address: "C1", kind: "channel", name: "ops" }, {
        address: "U1",
        name: "Vero",
      }, "slack:1"),
    );
    await log.publish(
      wireRow(
        "slack",
        "T1",
        { address: "D1", kind: "direct" },
        { address: "U2", name: "Nico" },
        "slack:2",
      ),
    );
    await log.publish(
      wireRow(
        "whatsapp",
        "5491100000000",
        { address: "5492615550105-g", kind: "group", name: "familia" },
        { address: "5492615550105", name: "vero 🌻" },
        "whatsapp:1",
      ),
    );
    await log.publish(principalMsg("ordená ops"));
    for (let i = 0; i < 20; i++) await xi(config, ports);
    const results = (await log.read({ types: ["tool_result"] })).map((e) =>
      JSON.stringify(e.parts)
    );
    assertEquals(results.length, 7);
    // show: the record's name and kind, the account, and the people as the port lists them —
    // a member the port left bare named the way the log knows them
    assertStringIncludes(
      results[0],
      '"name":"ops","kind":"channel","address":"C1","connection":"T1","members":["U1","U2"],"names":{"U1":"Vero","U2":"Nico"}',
    );
    assertStringIncludes(results[1], '"members":["U1","U2","U1","U7"]');
    assertStringIncludes(results[2], '"name":"ops-q4"');
    assertStringIncludes(results[3], "takes no `join` from here");
    assertStringIncludes(results[4], "a direct conversation is its members");
    assertStringIncludes(results[5], "conversation on whatsapp — its members are managed there");
    assertStringIncludes(results[6], '"address":"C1"');
    const at = { connection: "T1", agent: "a1", conversation: "C1" };
    assertEquals(acted.filter((a) => !("members" in a)), [
      { add: { ...at, members: ["U1", "U7"] } },
      { rename: { ...at, name: "ops-q4" } },
      { leave: at },
    ]);
    // nothing is said here: the wire says it, and the log holds only what the ingest brought
    assertEquals((await log.read({ conversation: "C1", types: ["message"] })).length, 1);
    // the gate saw the account and the conversation, so a rule pinned to either matches
    assertEquals(gated[0].target, { service: "slack", connection: "T1", conversation: "C1" });
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("send: an @ resolves among the room's people — the log's and the roster's — into the row's mentions; a name several wear, or nobody, refuses before anything is recorded", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
  ]);
  const asked: unknown[] = [];
  const rooms: XiPorts["rooms"] = {
    whatsapp: {
      mentions: () => Promise.resolve({}),
      members: (req: object) => {
        asked.push(req);
        // Marina never wrote there; the account itself is a member, and nobody to mention
        return Promise.resolve([
          { address: "5492615550161" },
          { address: "5492615550164", name: "Marina de Rodt" },
          { address: "5491100000000", name: "Sole" },
        ]);
      },
    },
  };
  const group = { address: "120363-g", kind: "group" as const, name: "Travesía" };
  const send = (text: string) =>
    ok([{ kind: "tool_use", name: "send", input: { to: "120363-g", text } }], "tool_use");
  const { transport } = scripted([
    send("Buen día @Cristina! ¿Estoy a tiempo?"),
    send("@Diego, ¿venís?"),
    send("@Marina te paso la lista"),
    send("@Zulema hola"),
    send("@sole aviso"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport, rooms };
  try {
    let n = 0;
    for (
      const [address, name] of [
        ["5492615550161", "Cristina Cerámica"],
        ["5492615550173", "Diego"],
        ["5492615550122", "Diego Zeta"],
      ]
    ) {
      await log.publish(
        wireRow("whatsapp", "5491100000000", group, { address, name }, `whatsapp:${++n}`),
      );
    }
    await log.publish(principalMsg("preguntá en la travesía"));
    for (let i = 0; i < 20; i++) await xi(CONFIG, ports);
    const results = (await log.read({ types: ["tool_result"] })).map((e) =>
      JSON.stringify(e.parts)
    );
    assertEquals(results.length, 5);
    assertStringIncludes(results[0], "sent · id");
    assertStringIncludes(
      results[1],
      '\\"@Diego\\" names 2 people here; say which, with more of the name their lines wear ' +
        "or with @ and their address: Diego Zeta (5492615550122), Diego (5492615550173)",
    ); // newest line first
    assertStringIncludes(results[2], "sent · id");
    assertStringIncludes(results[3], 'nobody here goes by \\"@Zulema\\"');
    assertStringIncludes(results[3], "For plain text, drop the @");
    // the account is in the roster, and is still nobody to mention
    assertStringIncludes(results[4], 'nobody here goes by \\"@sole\\"');
    const sent = (await log.read({ conversation: "120363-g", types: ["message"] }))
      .filter((e) => e.agent?.id === "a1");
    assertEquals(sent.map((e) => e.payload?.mentions), [
      [{ address: "5492615550161", name: "Cristina" }],
      [{ address: "5492615550164", name: "Marina" }],
    ]);
    assertEquals(asked[0], { connection: "5491100000000", agent: "a1", conversation: "120363-g" });
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("send: a list of people on a wire opens a room through the port — unnamed a direct room, named a group or a channel — and lands there; without a port the list stays whole", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "slack", address: "T1", agentId: "a1", extra: { name: "Acme" } },
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
  ]);
  const opened: Record<string, unknown>[] = [];
  let n = 0;
  const rooms = {
    slack: {
      open: (req: { members: string[]; name?: string; kind: string }) => {
        opened.push(req);
        if (req.kind === "direct" && req.members.includes("U1")) {
          return Promise.reject(new Error("mpim: not with this token — missing_scope mpim:write"));
        }
        return Promise.resolve({
          address: `C${++n}`,
          ...(req.name ? { name: req.name.toLowerCase() } : {}),
        });
      },
    },
  };
  const gated: { target?: Target }[] = [];
  const { transport } = scripted([
    // two people the log knows on the same account: the account is theirs
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "vero, U2", subject: "#Ops", text: "hola" },
    }], "tool_use"),
    // a bare handle nobody has spoken as, placed by the account named
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "U8, U9", connection: "acme", text: "hola" },
    }], "tool_use"),
    // the port's own refusal is the send's
    ok([{ kind: "tool_use", name: "send", input: { to: "vero, U2", text: "hola" } }], "tool_use"),
    // two people on two accounts are not one room
    ok(
      [{ kind: "tool_use", name: "send", input: { to: "vero, 5492615550105", text: "hola" } }],
      "tool_use",
    ),
    // whatsapp has no port here: the list stays whole for the wire, placed by the account
    ok([{
      kind: "tool_use",
      name: "send",
      input: { to: "5492615550105,5492615550106", connection: "sole", text: "hola" },
    }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const config: AgentConfig = {
    ...CONFIG,
    gate: (name, _input, target) => {
      if (name === "send") gated.push({ target });
      return "allow";
    },
  };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport, rooms };
  try {
    await log.publish(
      wireRow(
        "slack",
        "T1",
        { address: "D1", kind: "direct" },
        { address: "U1", name: "Vero" },
        "slack:1",
      ),
    );
    await log.publish(
      wireRow("slack", "T1", { address: "D2", kind: "direct" }, { address: "U2" }, "slack:2"),
    );
    await log.publish(
      wireRow(
        "whatsapp",
        "5491100000000",
        { address: "5492615550105", kind: "direct", name: "sole 🌻" },
        { address: "5492615550105", name: "sole 🌻" },
        "whatsapp:1",
      ),
    );
    await log.publish(principalMsg("armá ops"));
    for (let i = 0; i < 16; i++) await xi(config, ports);
    const results = (await log.read({ types: ["tool_result"] })).map((e) =>
      JSON.stringify(e.parts)
    );
    assertEquals(results.length, 5);
    assertEquals(opened, [
      { connection: "T1", agent: "a1", members: ["U1", "U2"], name: "Ops", kind: "channel" },
      { connection: "T1", agent: "a1", members: ["U8", "U9"], kind: "direct" },
      { connection: "T1", agent: "a1", members: ["U1", "U2"], kind: "direct" },
    ]);
    assertStringIncludes(results[2], "missing_scope mpim:write");
    assertStringIncludes(results[3], "a room holds people on one account");
    // the sends landed in what the wire answered, under its kind and name
    const sent = (await log.read({ types: ["message"] }))
      .filter((e) => e.agent?.id === "a1" && e.envelope.service !== "local")
      .map((e) => e.envelope);
    assertEquals(sent.map((e) => [e.service, e.connection_address, e.conversation]), [
      ["slack", "T1", { address: "C1", kind: "channel", name: "ops" }],
      ["slack", "T1", { address: "C2", kind: "direct" }],
      ["whatsapp", "5491100000000", { address: "5492615550105,5492615550106" }],
    ]);
    // judged before the room exists: the gate saw the account, the room had no address yet
    assertEquals(gated[0].target, { service: "slack", connection: "T1" });
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("send `subject` at one person opens a group with them where the wire opens rooms; a mail keeps its thread, a group its name, and a reply its chat", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  await log.upsertConnections([
    { service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } },
    { service: "slack", address: "T1:U9", agentId: "a1", extra: { name: "Acme" } },
    { service: "microsoft", address: "me@org.com", agentId: "a1" },
  ]);
  const opened: Record<string, unknown>[] = [];
  const open = (req: { name?: string }) => {
    opened.push(req);
    return Promise.resolve({ address: `G${opened.length}`, name: req.name });
  };
  const rooms: XiPorts["rooms"] = {
    whatsapp: { open },
    slack: { open },
    microsoft: { open },
  };
  type Wire = [service: "whatsapp" | "slack", account: string];
  const line = (
    [service, on]: Wire,
    conversation: { address: string; kind: "direct" | "group"; name?: string },
    sender: { address: string; name?: string },
    id: string,
  ) => log.publish(wireRow(service, on, conversation, sender, `${service}:${id}`));
  const wa: Wire = ["whatsapp", "5491100000000"];
  const slack: Wire = ["slack", "T1:U9"];
  const clau = { address: "5492615550105", kind: "direct" as const, name: "Claudia" };
  // she never wrote: the chat's only line is the account's own
  await line(wa, clau, { address: "5491100000000", name: "Sole" }, "1");
  const rodt = { address: "5492615550164", kind: "direct" as const, name: "Marina" };
  const hers = await line(wa, rodt, { address: rodt.address, name: "Marina" }, "2");
  await line(wa, { address: "120363-g", kind: "group", name: "Vecinos" }, clau, "3");
  await line(slack, { address: "D1", kind: "direct" }, { address: "U1", name: "Vero" }, "4");
  await line(slack, { address: "D1", kind: "direct" }, { address: "U9", name: "Sole" }, "5");
  await line(slack, { address: "D3", kind: "direct" }, { address: "U9", name: "Sole" }, "6");

  const send = (input: Record<string, string>) =>
    ok([{ kind: "tool_use", name: "send", input: { text: "hola", ...input } }], "tool_use");
  const { transport } = scripted([
    send({ to: "Claudia", subject: "Consulta legal" }),
    send({ to: "+54 9 261 555-0199", connection: "sole", subject: "Otra consulta" }),
    send({ to: "D1", subject: "ops" }),
    send({ to: "D3", subject: "ops" }),
    send({ to: "120363-g", subject: "Consulta legal" }),
    send({ to: rodt.address, subject: "Consulta legal", re: shortId(hers!.id) }),
    send({ to: "Claudia", subject: "claudia" }),
    send({ to: "bob@y.com", connection: "me@org.com", subject: "Lunch" }),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport, rooms };
  const asked: (Target | undefined)[] = [];
  const config: AgentConfig = {
    ...CONFIG,
    gate: (name, _input, target) => {
      if (name === "send") asked.push(target);
      return "allow";
    },
  };
  try {
    await log.publish(principalMsg("armá los grupos"));
    for (let i = 0; i < 24; i++) await xi(config, ports);
    const results = (await log.read({ types: ["tool_result"] })).map((e) =>
      JSON.stringify(e.parts)
    );
    assertEquals(results.length, 8);
    const at = (connection: string) => ({ connection, agent: "a1", kind: "group" });
    assertEquals(opened, [
      { ...at("5491100000000"), members: ["5492615550105"], name: "Consulta legal" },
      { ...at("5491100000000"), members: ["5492615550199"], name: "Otra consulta" },
      // the chat has an id of its own there: the person is who writes in it
      { ...at("T1:U9"), members: ["U1"], name: "ops" },
    ]);
    // judged before the group exists, on the account it opens on
    assertEquals(asked[0], { service: "whatsapp", connection: "5491100000000" });
    assertStringIncludes(results[3], "who it is with is not on record");
    assertStringIncludes(results[4], "a send carries no rename");
    assertStringIncludes(results[5], "a send carries no rename");
    const sent = (await log.read({ types: ["message"] }))
      .filter((e) => e.agent?.id === "a1" && e.envelope.service !== "local")
      .map((e) => [e.envelope.service, e.envelope.conversation]);
    assertEquals(sent, [
      ["whatsapp", { address: "G1", kind: "group", name: "Consulta legal" }],
      ["whatsapp", { address: "G2", kind: "group", name: "Otra consulta" }],
      ["slack", { address: "G3", kind: "group", name: "ops" }],
      ["whatsapp", clau],
      ["microsoft", { address: "bob@y.com", name: "Lunch" }],
    ]);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("send `subject`: a room that has the name and the people takes the send; the name with others in it refuses; one left, renamed or only alike is no room of it", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  const own = "5491100000000";
  await log.upsertConnections([
    { service: "whatsapp", address: own, agentId: "a1", extra: { name: "Sole" } },
  ]);
  const clau = "5492615550105";
  const vero = "5492615550106";
  const rosters: Record<string, string[]> = {
    "legal-g": [own, clau],
    "legales-g": [own, clau], // alike, and the busier one
    "asado-g": [own, vero],
    "viejo-g": [own, clau], // went by `Libre` once
    "dos-g": [own, vero, clau],
  };
  const opened: { members: string[]; name?: string }[] = [];
  const coded = (message: string, code: number) => Object.assign(new Error(message), { code });
  const rooms: XiPorts["rooms"] = {
    whatsapp: {
      open: (req) => {
        opened.push({ members: req.members, name: req.name });
        const address = `new${opened.length}-g`;
        rosters[address] = [own, ...req.members];
        return Promise.resolve({ address, name: req.name });
      },
      members: ({ conversation }) => {
        if (conversation === "caido-g") return Promise.reject(coded("the bridge is away", 503));
        const people = rosters[conversation];
        return people
          ? Promise.resolve(people.map((address) => ({ address })))
          : Promise.reject(coded(`the account is in no group ${conversation}`, 404));
      },
    },
  };
  let n = 0;
  const line = (address: string, name: string) =>
    log.publish(wireRow(
      "whatsapp",
      own,
      { address, kind: "group", name },
      { address: clau, name: "Claudia" },
      `whatsapp:${++n}`,
    ));
  const send = (input: Record<string, unknown>) => ({
    kind: "tool_use" as const,
    name: "send",
    input: { text: "hola", ...input },
  });
  const { transport } = scripted([
    ok([send({ to: clau, subject: "consulta LEGAL" })], "tool_use"),
    ok([send({ to: `${clau},${vero}`, subject: "Los dos" })], "tool_use"),
    ok([send({ to: clau, subject: "Asado" })], "tool_use"),
    ok([send({ to: clau, subject: "Dejado" })], "tool_use"),
    ok([send({ to: clau, subject: "Libre" })], "tool_use"),
    ok([send({ to: clau, subject: "Caído" })], "tool_use"),
    // what the send itself gets wrong is said before any group is made
    ok([send({ to: clau, subject: "Fotos", files: ["no-such.jpg"] })], "tool_use"),
    ok([send({ to: `${clau},${vero}`, subject: "Fotos", react: "👍" })], "tool_use"),
    ok([send({ to: `${clau},${vero}`, subject: "Fotos", re: "abcdef" })], "tool_use"),
    // two in one step: the second finds what the first opened
    ok([
      send({ to: clau, subject: "Truco", text: "uno" }),
      send({ to: clau, subject: "Truco", text: "dos" }),
    ], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport, rooms };
  try {
    await line("legal-g", "Consulta legal");
    for (let i = 0; i < 60; i++) await line("legales-g", "Consulta legal consorcio");
    await line("dos-g", "Los dos");
    await line("asado-g", "Asado");
    await line("dejado-g", "Dejado");
    await line("viejo-g", "Libre");
    await line("viejo-g", "Ocupado");
    await line("caido-g", "Caído");
    await log.publish(principalMsg("escribiles"));
    for (let i = 0; i < 40; i++) await xi(CONFIG, ports);
    const results = (await log.read({ types: ["tool_result"] })).map((e) =>
      String((e.parts[0] as { data: { output: string } }).data.output)
    );
    assertEquals(results.length, 11);
    assertStringIncludes(results[0], 'to "Consulta legal" (legal-g), already there with these');
    assertStringIncludes(results[1], 'to "Los dos" (dos-g), already there with these people');
    assertStringIncludes(results[2], '"Asado" is already a room here, with other people in it');
    assertStringIncludes(results[2], `asado-g (? (${vero}))`);
    assertStringIncludes(results[5], "the bridge is away");
    assertStringIncludes(results[6], "no-such.jpg");
    assertStringIncludes(results[7], "a reaction needs `re`");
    assertStringIncludes(results[8], "has no line to answer yet");
    assertEquals(opened, [
      { members: [clau], name: "Dejado" },
      { members: [clau], name: "Libre" },
      { members: [clau], name: "Truco" },
    ]);
    const sent = (await log.read({ types: ["message"] }))
      .filter((e) => e.agent?.id === "a1" && e.envelope.service === "whatsapp")
      .map((e) => e.envelope.conversation);
    assertEquals(sent, [
      { address: "legal-g", kind: "group", name: "Consulta legal" },
      { address: "dos-g", kind: "group", name: "Los dos" },
      { address: "new1-g", kind: "group", name: "Dejado" },
      { address: "new2-g", kind: "group", name: "Libre" },
      { address: "new3-g", kind: "group", name: "Truco" },
      { address: "new3-g", kind: "group", name: "Truco" },
    ]);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("send: the card of a group with one person names them, though the chat's last line is the account's own", async () => {
  const opened: unknown[] = [];
  const open = (req: object) => {
    opened.push(req);
    return Promise.resolve({ address: "120363-g" });
  };
  await scenario(
    [
      ok([{
        kind: "tool_use",
        name: "send",
        input: { to: "5492615550105", subject: "Consulta legal", text: "hola!" },
      }], "tool_use"),
      ok([{ kind: "assistant", text: "pedí permiso" }], "end_turn"),
    ],
    async ({ publish, publishAll, read }) => {
      const chat = { address: "5492615550105", kind: "direct" as const, name: "Claudia" };
      const own = { address: "5491100000000", name: "Sole" };
      await publish(wireRow("whatsapp", "5491100000000", chat, own, "whatsapp:1"));
      await publish(principalMsg("armá el grupo"));
      await waitFor(async () => (await read("permission_request")).length === 1);
      const [card] = cardsOf(await read());
      assertEquals(card.send, {
        conversation: { name: "Claudia (5492615550105)", address: "", kind: "group" },
        subject: "Consulta legal",
        text: "hola!",
      });
      assertEquals(opened, []);
      await answering({ read, publishAll }, { line: "/y" });
      await waitFor(async () => (await read("tool_result")).length === 2);
      assertEquals(opened, [{
        connection: "5491100000000",
        agent: "a1",
        members: ["5492615550105"],
        name: "Consulta legal",
        kind: "group",
      }]);
    },
    { gate: (name) => name === "send" ? "ask" : "allow" },
    [],
    { rooms: { whatsapp: { open } } },
    [{ agentId: "a1", mind: "mind@a1" }],
    [{ service: "whatsapp", address: "5491100000000", agentId: "a1", extra: { name: "Sole" } }],
  );
});

Deno.test("send at the principal lands nowhere — refused before it is ever gated", async () => {
  // gating ON, so the test also proves no card is raised: the whole point is that the
  // principal is not asked to approve a message they were already going to receive
  for (const to of ["a1", "mind@a1"]) {
    await scenario(
      [
        ok([{ kind: "tool_use", name: "send", input: { to, text: "che, mirá esto" } }], "tool_use"),
        ok([{ kind: "assistant", text: "che, mirá esto" }], "end_turn"),
      ],
      async ({ publish, read }) => {
        await publish(principalMsg("contame"));
        await waitFor(async () => (await read("tool_result")).length === 1);
        const [answer] = await read("tool_result") as ToolResultEvent[];
        assertEquals(answer.parts[0].data.is_error, true);
        assertStringIncludes(
          JSON.stringify(answer.parts[0].data.output),
          "that address is your principal",
        );
        assertEquals((await read("permission_request")).length, 0);
        // and nothing was dispatched — no invented conversation under their own name
        assertEquals(
          (await read("message")).filter((e) =>
            e.envelope.conversation.address === to &&
            e.payload?.ref_id !== undefined
          ).length,
          0,
        );
      },
      { gate: () => "ask" },
    );
  }
});

Deno.test("send on an account the agent does not hold is refused before it is ever gated", async () => {
  // gating ON: the principal is never asked to approve a call that cannot run
  await scenario(
    [
      ok(
        [{
          kind: "tool_use",
          name: "send",
          input: { to: "ana@example.com", connection: "microsoft", text: "hola" },
        }],
        "tool_use",
      ),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("escribile a ana"));
      await waitFor(async () => (await read("tool_result")).length === 1);
      const [answer] = await read("tool_result") as ToolResultEvent[];
      assertEquals(answer.parts[0].data.is_error, true);
      assertStringIncludes(
        JSON.stringify(answer.parts[0].data.output),
        'no account of yours is called \\"microsoft\\" — \\"microsoft\\" is a service; ' +
          'connection names an account on it: \\"matias@acme.onmicrosoft.com\\" or ' +
          '\\"ops@acme.onmicrosoft.com\\"',
      );
      assertEquals((await read("permission_request")).length, 0);
    },
    { gate: () => "ask" },
    [],
    {},
    [{ agentId: "a1", mind: "mind@a1" }],
    [
      { service: "microsoft", address: "matias@acme.onmicrosoft.com", agentId: "a1" },
      { service: "microsoft", address: "ops@acme.onmicrosoft.com", agentId: "a1" },
    ],
  );
});

Deno.test("a service names the one account the agent holds on it", async () => {
  // gating ON: the call reaches the principal as a call on that account
  await scenario(
    [
      ok(
        [{
          kind: "tool_use",
          name: "send",
          input: { to: "ana@example.com", connection: "microsoft", text: "hola" },
        }],
        "tool_use",
      ),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("escribile a ana"));
      await waitFor(async () => (await read("permission_request")).length === 1);
      const [answer] = await read("tool_result") as ToolResultEvent[];
      assertEquals(answer.parts[0].data.is_error, undefined);
    },
    { gate: () => "ask" },
    [],
    {},
    [{ agentId: "a1", mind: "mind@a1" }],
    [
      { service: "microsoft", address: "matias@acme.onmicrosoft.com", agentId: "a1" },
      { service: "whatsapp", address: "5491100000000", agentId: "a1" },
    ],
  );
});

Deno.test("where a send cannot land is refused before the gate: a broadcast, a stranger on no account — an account's own mailbox takes mail like any other", async () => {
  const outlook = "matias@acme.onmicrosoft.com";
  const gmail = "matias@gmail.com";
  // the primary calendar is addressed at its account's own email; a second one at its id
  const event = (calendar: string, gid: string): Draft<MessageEvent> => ({
    ts: new Date().toISOString(),
    type: "message",
    envelope: {
      service: "microsoft",
      connection_address: outlook,
      conversation: { address: calendar, kind: "broadcast" },
      sender: { address: "ana@acme.com" },
      external_id: `calendar:${calendar}:${gid}`,
    },
    parts: [{ type: "data", kind: "calendar", data: { gid, title: "standup" } }],
  });
  const sends: Record<string, Json>[] = [
    // the primary calendar's address, from ANOTHER account: a mailbox, so a mail
    { to: outlook, connection: gmail, subject: "nota", text: "llego tarde" },
    // the same address from its own account: a mail to its own mailbox
    { to: outlook, connection: outlook, subject: "nota", text: "llego tarde" },
    // a calendar that is not the account: a broadcast, whichever account is named
    { to: "AAMkADcal2", text: "llego tarde" },
    { to: "AAMkADcal2", connection: gmail, text: "llego tarde" },
    // somebody nobody here has written to, on no account
    { to: "ana@x.com", text: "hola" },
    // either mailbox could write to it, the calendar at its address being no record of one
    { to: outlook, text: "hola" },
  ];
  const gated: Json[] = [];
  await scenario(
    [
      ok(sends.map((input) => ({ kind: "tool_use", name: "send", input })), "tool_use"),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("probá"));
      await waitFor(async () => (await read("tool_result")).length === sends.length);
      const uses = await read("tool_use") as ToolUseEvent[];
      const results = await read("tool_result") as ToolResultEvent[];
      const answer = (i: number) =>
        results.find((r) => r.payload.ref_id === uses[i].id)!.parts[0].data;
      assertEquals(answer(0).is_error, undefined);
      assertEquals(answer(1).is_error, undefined);
      assertStringIncludes(String(answer(2).output), "AAMkADcal2 is a broadcast you receive");
      assertStringIncludes(String(answer(3).output), "AAMkADcal2 is a broadcast you receive");
      assertStringIncludes(String(answer(4).output), "ana@x.com is new here — say `connection`");
      assertStringIncludes(String(answer(5).output), `${outlook} is new here — say`);
      // only the mails were ever judged; the rest had nowhere to go
      assertEquals(gated, sends.slice(0, 2));
      const sent = (await read("message")).filter((e) =>
        e.agent?.id === "a1" && e.envelope.service !== "local"
      );
      assertEquals(
        sent.map((e) => [e.envelope.service, e.envelope.conversation.address]),
        [["google", outlook], ["microsoft", outlook]],
      );
      for (const e of sent) assertNotEquals(e.envelope.conversation.kind, "broadcast");
    },
    {
      gate: (name, input) => {
        if (name === "send") gated.push(input);
        return "allow";
      },
    },
    [event(outlook, "ev1"), event("AAMkADcal2", "ev2")],
    {},
    [{ agentId: "a1", mind: "mind@a1" }],
    [
      { service: "microsoft", address: outlook, agentId: "a1" },
      { service: "google", address: gmail, agentId: "a1" },
    ],
  );
});

Deno.test("send at a number: refused where the chat mirrors the mind, however it was typed; the same number on an account off the mirror is a conversation like any other", async () => {
  // a person's phone, as the roster declares it and as the wire spells it
  const [typed, phone] = ["+54 9 11 5555-0113", "5491155550113"];
  const bot = { service: "whatsapp", address: "5491155550199", agentId: "a1" };
  const own = { service: "whatsapp", address: phone, agentId: "a1" };
  const refused = "that address is your principal";
  // the accounts the agent holds; what each send answers, `undefined` where it goes
  const cases: [ConnectionRow[], Record<string, Json>, string | undefined][] = [
    // their DM with the agent's own number, and an account's chat with itself
    [[bot], { to: phone }, refused],
    [[bot], { to: typed }, refused],
    [[own], { to: typed }, refused],
    // the mind off both, and off the account that is written from
    [[{ ...bot, extra: { unmirrored: true } }], { to: typed }, undefined],
    [[{ ...own, extra: { unmirrored: true } }], { to: typed }, undefined],
    [
      [bot, { ...own, extra: { unmirrored: true } }],
      { to: typed, connection: own.address },
      undefined,
    ],
    [
      [bot, { ...own, extra: { unmirrored: true } }],
      { to: typed, connection: bot.address },
      refused,
    ],
    // a mirror on another account says nothing of the org's number, which writes to anybody
    [[{ ...own, extra: { self_only: true } }, WA], { to: typed }, undefined],
  ];
  for (const [connections, input, why] of cases) {
    await scenario(
      [
        ok([{ kind: "tool_use", name: "send", input: { ...input, text: "hola" } }], "tool_use"),
        ok([{ kind: "assistant", text: "hola" }], "end_turn"),
      ],
      async ({ publish, read }) => {
        await publish(principalMsg("escribime"));
        await waitFor(async () => (await read("tool_result")).length === 1);
        const [answer] = await read("tool_result") as ToolResultEvent[];
        const { is_error, output } = answer.parts[0].data;
        assertEquals(is_error, why && true, `${JSON.stringify([connections, input])}: ${output}`);
        if (why) assertStringIncludes(String(output), why);
        const sent = (await read("message")).filter((e) => e.envelope.service === "whatsapp");
        assertEquals(sent.map((e) => e.envelope.conversation.address), why ? [] : [phone]);
      },
      {},
      [],
      {},
      [{ agentId: "a1", mind: "mind@a1", phone: typed }],
      connections,
    );
  }
});

/** A wire's rooms, as its port tells of them: who the account knows by which addresses, and
 *  the room their lines are filed in. An address it knows nobody by has none. */
const filedIn = (rooms: Record<string, string>): Pick<RoomsPort, "direct"> => ({
  direct: ({ member }) => Promise.resolve(rooms[member]),
});

Deno.test("send at a person: refused where the room the wire files their lines in mirrors the mind, whichever address of theirs was typed, on every wire alike", async () => {
  const telegram = {
    service: "telegram",
    address: "700",
    agentId: "a1",
    extra: { mirrors: { self: "700" } },
  };
  const cases: [ConnectionRow[], Record<string, string>, Record<string, Json>[]][] = [
    [
      [{ service: "whatsapp", address: "5491155550113", agentId: "a1" }],
      { "541155550113": "5491155550113" }, // the same phone, without the 9 its account goes by
      [{ to: "5491155550113" }, { to: "+54 9 11 5555-0113" }, { to: "+54 11 5555-0113" }],
    ],
    [[telegram], { "@ana_owner": "700", "5491155550113": "700" }, [
      { to: "700", connection: "700" },
      { to: "@ana_owner" },
      { to: "+54 9 11 5555-0113", connection: "700" },
    ]],
    [
      [{ service: "slack", address: "T1" }, {
        service: "slack",
        address: "T1:U1",
        agentId: "a1",
        extra: { mirrors: { self: "D1" } },
      }],
      { U1: "D1" },
      [{ to: "D1", connection: "T1:U1" }, { to: "U1", connection: "T1:U1" }],
    ],
  ];
  for (const [connections, known, sends] of cases) {
    const service = connections[0].service;
    await scenario(
      [
        ok(
          sends.map((input) => ({
            kind: "tool_use",
            name: "send",
            input: { ...input, text: "hola" },
          })),
          "tool_use",
        ),
        ok([{ kind: "assistant", text: "hola" }], "end_turn"),
      ],
      async ({ publish, read }) => {
        await publish(principalMsg("escribime"));
        await waitFor(async () => (await read("tool_result")).length === sends.length);
        for (const { parts } of await read("tool_result") as ToolResultEvent[]) {
          assertStringIncludes(String(parts[0].data.output), "that address is your principal");
        }
        assertEquals(await read("permission_request"), []);
      },
      { gate: () => "ask" },
      [],
      { rooms: { [service]: filedIn(known) } },
      [{ agentId: "a1", mind: "mind@a1", phone: "+5491155550113" }],
      connections,
    );
  }
});

Deno.test("send at a person: read, judged and shown to the principal as the room it lands in; a wire that cannot be asked now leaves the address as typed", async () => {
  const account = { service: "telegram", address: "700", agentId: "a1" };
  const old = {
    ...wireRow(
      "telegram",
      "700",
      { address: "800", kind: "direct", name: "Vivi Costa" },
      { address: "800", name: "Vivi Costa" },
      "telegram:1",
    ),
    ts: new Date(Date.now() - 40 * 3_600_000).toISOString(),
  };
  const send = () =>
    ok(
      [{ kind: "tool_use", name: "send", input: { to: "@elbosque88", text: "dale" } }],
      "tool_use",
    );
  const away = { direct: () => Promise.reject(new Error("the bridge is away")) };
  const cases: [Pick<RoomsPort, "direct">, string][] = [
    [filedIn({ "@elbosque88": "800" }), "800"],
    [filedIn({}), "@elbosque88"],
    [away, "@elbosque88"],
  ];
  for (const [port, room] of cases) {
    const gated: (Target | undefined)[] = [];
    await scenario(
      [send(), ...(room === "800" ? [send()] : []), ok([{ kind: "assistant", text: "listo" }])],
      async ({ publish, read }) => {
        await publish(principalMsg("decile a Vivi que sí"));
        await waitFor(async () => (await read("permission_request")).length === 1);
        const [first] = await read("tool_result") as ToolResultEvent[];
        // the room had lines past the window: they are read before anything is asked
        const unread = "not sent: read @elbosque88 first";
        assertEquals(String(first.parts[0].data.output).includes(unread), room === "800");
        const unsure = port === away ? { unsure: true as const } : {};
        const lands = { service: "telegram", connection: "700", conversation: room, ...unsure };
        assertEquals(gated, [lands]);
        const [card] = await read("permission_request") as PermissionRequestEvent[];
        assertEquals(
          card.parts[0].data.send?.conversation,
          room === "800"
            ? { name: "Vivi Costa", address: "800", kind: "direct" }
            : { address: "@elbosque88" },
        );
      },
      {
        since: new Date(Date.now() - 2 * 3_600_000).toISOString(),
        gate: (name, _input, target) => {
          if (name === "send") gated.push(target);
          return "ask";
        },
      },
      [old],
      { rooms: { telegram: port } },
      [{ agentId: "a1", mind: "mind@a1" }],
      [account],
    );
  }
});

Deno.test("send at a person: a rule for one room holds by any address of theirs, and what the rules allow is asked while the wire cannot say which room it is", async () => {
  const gate = gateOf([
    { tool: "send", conversation: "800", action: "deny" },
    { tool: "send", action: "allow" },
  ]);
  const cases: [Pick<RoomsPort, "direct">, string][] = [
    [filedIn({ "@elbosque88": "800" }), "denied"],
    [filedIn({ "@elbosque88": "900" }), "sent"],
    [filedIn({}), "sent"],
    [{ direct: () => Promise.reject(new Error("the bridge is away")) }, "asked"],
    [{}, "sent"], // a wire that files a person's room under the address typed
  ];
  for (const [port, came] of cases) {
    await scenario(
      [
        ok(
          [{ kind: "tool_use", name: "send", input: { to: "@elbosque88", text: "dale" } }],
          "tool_use",
        ),
        ok([{ kind: "assistant", text: "listo" }]),
      ],
      async ({ publish, read }) => {
        const sent = async () =>
          (await read("message")).filter((e) => e.status?.state === "queued");
        await publish(principalMsg("decile a Vivi que sí"));
        await waitFor(async () =>
          (await read("permission_request")).length + (await read("tool_result")).length > 0
        );
        const [card] = await read("permission_request") as PermissionRequestEvent[];
        const [result] = await read("tool_result") as ToolResultEvent[];
        const denied = String(result?.parts[0].data.output).startsWith("refused by policy");
        assertEquals(card ? "asked" : denied ? "denied" : "sent", came);
        assertEquals((await sent()).length, came === "sent" ? 1 : 0);
        if (!card) return;
        // a rule for that room cannot be written either, since nobody can name it
        await publish({
          ts: new Date().toISOString(),
          type: "permission_response",
          payload: { ref_id: card.payload.ref_id },
          envelope: {
            service: "local",
            connection_address: "default",
            conversation: { address: "mind@a1" },
          },
          parts: [{
            type: "data",
            kind: "permission_response",
            data: { behavior: "deny", scope: "conversation" },
          }],
        });
        await waitFor(async () => (await read("error")).length === 1);
        assertStringIncludes(JSON.stringify(await read("error")), "cannot say now which room");
        assertEquals(await sent(), []);
      },
      { gate },
      [],
      { rooms: { telegram: port } },
      [{ agentId: "a1", mind: "mind@a1" }],
      [{ service: "telegram", address: "700", agentId: "a1" }],
    );
  }
});

Deno.test("gating: the ask is part of executing — the call is answered, then run or refused", async () => {
  const respond = (refId: string, behavior: "allow" | "deny"): Draft<Event> => ({
    ts: new Date().toISOString(),
    type: "permission_response",
    payload: { ref_id: refId },
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "mind@a1" },
    },
    parts: [{
      type: "data",
      kind: "permission_response",
      data: {
        behavior,
        scope: "once",
        ...(behavior === "deny" ? { reason: "not now" } : {}),
      },
    }],
  });

  // allow
  await scenario(
    [
      ok(
        [{ kind: "tool_use", name: "send", input: { to: "wa:x", text: "hi", connection: "wa" } }],
        "tool_use",
      ),
      ok([], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("mandale"));
      await waitFor(async () => (await read("permission_request")).length === 1);
      const [req] = await read("permission_request");
      assert(req.type === "permission_request");
      assertEquals(req.envelope.conversation.address, "mind@a1");
      // the card names the call the way a person reads it — not a slice of its JSON
      assertEquals(req.parts[0].data.call, "send(to: wa:x, connection: wa, text: hi)");
      assertEquals(req.parts[0].data.detail, "send(to: wa:x, connection: wa, text: hi)");
      assertEquals(
        (await read("message")).filter((e) => e.envelope.conversation.address === "wa:x").length,
        0,
      );
      // …and the call was ANSWERED in the same breath: nothing is left hanging, which is
      // what lets the mind keep talking while the principal decides
      await waitFor(async () => (await read("tool_result")).length === 1);
      const [asked] = await read("tool_result");
      assert(asked.type === "tool_result");
      assertEquals(asked.payload.ref_id, req.payload.ref_id);
      assertStringIncludes(JSON.stringify(asked.parts[0].data.output), "pending_approval");

      await publish(respond(req.payload.ref_id, "allow"));
      await waitFor(async () =>
        (await read("message")).some((e) => e.envelope.conversation.address === "wa:x")
      );
      // the outcome comes back as a GATED result — the record of what ran, narrated by
      // the harness because the tool_use it answers is long spent (§5) — and an ASYNC one:
      // a wire send is handed to its dispatcher, so "sent" is its beginning
      const outcome = (await read("tool_result")).find((e) => e.payload?.gated);
      assert(outcome?.type === "tool_result");
      assertEquals(outcome.payload.ref_id, req.payload.ref_id);
      assertEquals(outcome.payload.async, true);
      assertEquals(outcome.parts[0].text, "send(to: wa:x, connection: wa, text: hi)");
      assertStringIncludes(JSON.stringify(outcome.parts[0].data.output), "sent");
    },
    { gate: (name) => name === "send" ? "ask" : "allow" },
  );

  // deny: the call never runs, so it has no outcome to report — the ruling is the whole of
  // its word, and the turn it wakes is where the agent redrafts
  await scenario(
    [
      ok(
        [{ kind: "tool_use", name: "send", input: { to: "wa:x", text: "hi", connection: "wa" } }],
        "tool_use",
      ),
      ok([], "end_turn"),
      ok([{ kind: "assistant", text: "entendido, no lo mando" }], "end_turn"),
    ],
    async ({ publish, read, calls }) => {
      await publish(principalMsg("mandale"));
      await waitFor(async () => (await read("permission_request")).length === 1);
      const [req] = await read("permission_request");
      assert(req.type === "permission_request");
      await waitFor(() => Promise.resolve(calls() === 2));

      await publish(respond(req.payload.ref_id, "deny"));
      await waitFor(() => Promise.resolve(calls() === 3));
      await waitFor(async () =>
        (await read("message")).some((e) => textOf(e) === "entendido, no lo mando")
      );
      assertEquals((await read("tool_result")).filter((e) => e.payload?.gated), []);
      assertEquals(
        (await read("message")).filter((e) => e.envelope.conversation.address === "wa:x").length,
        0,
      );
    },
    { gate: (name) => name === "send" ? "ask" : "allow" },
  );
});

Deno.test("run and gated share no vocabulary: what ran says `sent`, and only that", async () => {
  // The model's report to its principal is built out of these words and nothing else — it
  // cannot see the gate. Let one word mean both states and it tells the principal a message
  // is awaiting their approval while the message is already read on the other end.
  const RAN = ["sent"];
  const WAITING = ["pending", "approval", "queue"];

  const outputOf = async (gate: AgentConfig["gate"]): Promise<string> => {
    let output = "";
    await scenario(
      [
        ok([{
          kind: "tool_use",
          name: "send",
          input: { to: "wa:x", text: "hola", connection: "wa" },
        }], "tool_use"),
        ok([], "end_turn"),
      ],
      async ({ publish, read }) => {
        await publish(principalMsg("mandale"));
        await waitFor(async () => (await read("tool_result")).length === 1);
        const [r] = await read("tool_result") as ToolResultEvent[];
        output = JSON.stringify(r.parts[0].data.output).toLowerCase();
      },
      { gate },
    );
    return output;
  };

  const ran = await outputOf(() => "allow");
  const waiting = await outputOf((name) => name === "send" ? "ask" : "allow");

  for (const w of RAN) {
    assertStringIncludes(ran, w);
    assertEquals(waiting.includes(w), false, `a waiting call says "${w}": ${waiting}`);
  }
  for (const w of WAITING) {
    assertEquals(ran.includes(w), false, `a call that RAN says "${w}": ${ran}`);
  }
  assertStringIncludes(waiting, "pending_approval");
});

Deno.test("a pending ask lives in the ANCHOR — state, not transcript (§5)", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  let last: Anthropic.MessageCreateParamsNonStreaming | undefined;
  const script = [
    ok(
      [{ kind: "tool_use", name: "send", input: { to: "wa:x", text: "hola", connection: "wa" } }],
      "tool_use",
    ),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ];
  const transport: ModelTransport = (params) => {
    last = params;
    return Promise.resolve(script.shift() ?? ok([]));
  };
  const config = { ...CONFIG, gate: (name: string) => name === "send" ? "ask" : "allow" };
  const ports = { log, docs: await docsAt(`${dir}/docs`), transport };
  await log.upsertConnections([WA]);
  try {
    await log.publish(principalMsg("mandale"));
    await xi(config, ports); // the turn that calls send
    await xi(config, ports); // act: the card goes up, the call is answered
    await xi(config, ports); // the think that follows — this is the prompt we read
    const anchor = JSON.stringify(last?.messages.at(-1)?.content);
    assertStringIncludes(anchor, "waiting — 1 approval");
    assertStringIncludes(anchor, "send(to: wa:x, connection: wa, text: hola)");
    // and NOT in the transcript: what the model sees there is a closed call
    assertStringIncludes(JSON.stringify(last?.messages), "pending_approval");
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the anchor states the approval state either way — silence is not a denial", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  let last: Anthropic.MessageCreateParamsNonStreaming | undefined;
  const script = [
    ok(
      [{ kind: "tool_use", name: "send", input: { to: "wa:x", text: "hola", connection: "wa" } }],
      "tool_use",
    ),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ];
  const transport: ModelTransport = (params) => {
    last = params;
    return Promise.resolve(script.shift() ?? ok([]));
  };
  const config = { ...CONFIG, gate: (name: string) => name === "send" ? "ask" : "allow" };
  const ports = { log, docs: await docsAt(`${dir}/docs`), transport };
  const anchor = () => JSON.stringify(last?.messages.at(-1)?.content);
  await log.upsertConnections([WA]);
  try {
    await log.publish(principalMsg("mandale"));
    await xi(config, ports); // nothing has been asked yet: no section
    assertEquals(anchor().includes("waiting —"), false);

    await xi(config, ports); // act: the card goes up
    await xi(config, ports);
    assertStringIncludes(anchor(), "waiting — 1 approval");
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a waiting gate does not mute the agent: it answers its principal meanwhile", async () => {
  await scenario(
    [
      ok(
        [{ kind: "tool_use", name: "send", input: { to: "wa:x", text: "hi", connection: "wa" } }],
        "tool_use",
      ),
      ok([{ kind: "assistant", text: "le escribo apenas me des el ok" }], "end_turn"),
      ok([{ kind: "assistant", text: "sí, sigue pendiente" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("mandale"));
      await waitFor(async () => (await read("permission_request")).length === 1);
      // the ask is up and unanswered — and the model still gets its turn
      await waitFor(async () =>
        (await read("message")).some((e) =>
          e.agent?.session_id === "mind" && String(JSON.stringify(e.parts)).includes("apenas")
        )
      );
      // the principal changes the subject rather than answering: that is answered too. The
      // old gate ignored EVERYTHING here (a turn would re-issue the unresolved tool_use).
      await publish(principalMsg("y lo otro?"));
      await waitFor(async () =>
        (await read("message")).some((e) =>
          e.agent?.session_id === "mind" && String(JSON.stringify(e.parts)).includes("pendiente")
        )
      );
      assertEquals((await read("permission_request")).length, 1); // and never re-asked
      assertEquals(
        (await read("message")).filter((e) => e.envelope.conversation.address === "wa:x").length,
        0, // still nothing sent: the gate holds, it just doesn't hold the mind
      );
    },
    { gate: (name) => name === "send" ? "ask" : "allow" },
  );
});

/* ── recovery: the boot poke does whatever the log owes ───────────────── */

const orphanUse = (): Draft<Event> => ({
  ts: new Date().toISOString(),
  type: "tool_use",
  payload: { turn_id: "T-crashed" },
  agent: { id: "a1", session_id: "mind" },
  envelope: {
    service: "local",
    connection_address: "default",
    conversation: { address: "mind@a1" },
  },
  parts: [{ type: "data", kind: "tool_use", data: { name: "echo", input: { v: 1 } } }],
});

Deno.test("no duplicate turn: the decision is re-derived under the lease, not before it", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  const { transport, calls } = scripted([
    ok([{ kind: "assistant", text: "ya contesté" }], "end_turn"),
    ok([{ kind: "assistant", text: "DUPLICATE" }], "end_turn"), // must never be consumed
  ]);
  const ports = { log, docs: await docsAt(`${dir}/docs`), transport, exec: { echo: echoTool } };
  try {
    await log.publish(principalMsg("hola"));
    // TWO invocations for the same event — both would have decided "think" before the lease
    // existed; the second must re-decide against a window that already holds the answer
    await xi(CONFIG, ports, undefined);
    await xi(CONFIG, ports, undefined);
    assertEquals(calls(), 1);
    const replies = (await log.read({ types: ["message"] }))
      .filter((e) => e.agent?.session_id === "mind");
    assertEquals(replies.length, 1);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the gate is free: a spectator event takes no lease and reads nothing", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  const { transport, calls } = scripted([ok([{ kind: "assistant", text: "no" }], "end_turn")]);
  const ports = { log, docs: await docsAt(`${dir}/docs`), transport };
  try {
    await log.publish(principalMsg("hola")); // real work IS owed…
    const thinking = await log.publish({
      ts: new Date().toISOString(),
      type: "thinking",
      payload: { turn_id: "T" },
      agent: { id: "a1", session_id: "mind" },
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: "mind@a1" },
      },
      parts: [{ type: "data", kind: "thinking", data: { thinking: "…", signature: "s" } }],
    });
    // …but a `thinking` trigger never gets far enough to find out
    await xi(CONFIG, ports, thinking!);
    assertEquals(calls(), 0);
    assertEquals(await log.lock("turn-mind@a1").held(), false); // the lease was never taken
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("recovery: a stale lock (crashed holder) → pending uses swept, then the closing turn", async () => {
  const dir = await Deno.makeTempDir();
  // the lease reads a clock this test moves (§9): the TTL is aged, not waited out
  let skew = 0;
  const log = await openLog(dir, { now: () => Date.now() + skew });
  await log.publish(principalMsg("seguís ahí?"));
  const use = (await log.publish(orphanUse()))!;
  // a CRASHED holder: it took the lease and its process went away, so nothing re-stamps
  // the heartbeat. Closing a second handle is that exactly — the beats stop with it.
  const dead = await openLog(dir);
  assertEquals(await dead.lock("turn-mind@a1").acquire(), "acquired");
  await dead.close();
  skew = LOCK_TTL_MS + 1; // …and the org that boots next finds it a TTL stale

  const { transport, calls } = scripted([
    ok([{ kind: "assistant", text: "acá estoy" }], "end_turn"),
  ]);
  const main = fanOut(CONFIG, log, {
    log,
    docs: await docsAt(`${dir}/docs`),
    transport,
    exec: { echo: echoTool },
  });
  try {
    await waitFor(async () => (await log.read({ types: ["tool_result"] })).length === 1);
    const [swept] = await log.read({ types: ["tool_result"] });
    assert(swept.type === "tool_result");
    assertEquals(swept.payload.ref_id, use.id);
    // swept, NOT re-run — state unknown
    assertEquals(swept.parts[0].data, { output: "orphaned by a crashed turn", is_error: true });
    await waitFor(() => calls() >= 1); // the completed barrier then owes the closing think
  } finally {
    await main.stop();
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("recovery: a crashed turn's call whose tool finds what it left is answered from that", async () => {
  const dir = await Deno.makeTempDir();
  let skew = 0;
  const log = await openLog(dir, { now: () => Date.now() + skew });
  await log.publish(principalMsg("seguís ahí?"));
  const use = (await log.publish(orphanUse()))!;
  const dead = await openLog(dir);
  assertEquals(await dead.lock("turn-mind@a1").acquire(), "acquired");
  await dead.close();
  skew = LOCK_TTL_MS + 1;

  const asked: unknown[] = [];
  const echo = {
    ...echoTool,
    // a failure whose work still runs: an error, and async
    recover: (
      input: unknown,
      call: unknown,
    ) => (asked.push({ input, call }),
      Promise.resolve(
        {
          output: "exited 2; what it left runs on",
          files: [],
          async: true,
          is_error: true,
        } as never,
      )),
  };
  const { transport, calls } = scripted([
    ok([{ kind: "assistant", text: "acá estoy" }], "end_turn"),
  ]);
  const main = fanOut(CONFIG, log, {
    log,
    docs: await docsAt(`${dir}/docs`),
    transport,
    exec: { echo },
  });
  try {
    await waitFor(async () => (await log.read({ types: ["tool_result"] })).length === 1);
    const [swept] = await log.read({ types: ["tool_result"] });
    assert(swept.type === "tool_result");
    assertEquals(asked, [{ input: { v: 1 }, call: { id: use.id, turn_id: "T-crashed" } }]);
    assertEquals(swept.payload, { turn_id: "T-crashed", ref_id: use.id, async: true });
    assertEquals(swept.parts[0].data, { output: "exited 2; what it left runs on", is_error: true });
    await waitFor(() => calls() >= 1);
  } finally {
    await main.stop();
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("recovery: a pending use with a cleanly released lock is simply run at boot", async () => {
  // no lock left behind ⇒ nothing crashed mid-flight — the act just never ran; execute it
  await scenario(
    [ok([{ kind: "assistant", text: "hecho" }], "end_turn")],
    async ({ read, calls, preloaded }) => {
      await waitFor(async () => (await read("tool_result")).length === 1);
      const [res] = await read("tool_result");
      assert(res.type === "tool_result");
      assertEquals(res.payload.ref_id, preloaded[1].id);
      assertEquals(res.parts[0].data.output, { echoed: { v: 1 } });
      assertEquals(res.parts[0].data.cancelled, undefined);
      await waitFor(() => calls() >= 1);
    },
    {},
    [principalMsg("seguís ahí?"), orphanUse()],
  );
});

Deno.test("a cut that reaches an act before its calls start answers them unrun, and no later turn runs them", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  let ran = 0;
  const echo = { ...echoTool, execute: (input: unknown) => (ran++, echoTool.execute(input)) };
  const { transport } = scripted([
    ok([{ kind: "tool_use", name: "echo", input: { v: 1 } }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport, exec: { echo } };
  // the principal's interrupt, fired between the lease and the act
  const cut: XiPorts = {
    ...ports,
    log: Object.create(log, {
      lock: {
        value: (name: string) =>
          Object.create(log.lock(name), { signal: { value: () => AbortSignal.abort() } }),
      },
    }),
  };
  try {
    await log.publish(principalMsg("hacé algo"));
    await xi(CONFIG, ports); // the think: the call is made
    assertEquals((await log.read({ types: ["tool_use"] })).length, 1);
    await xi(CONFIG, cut); // the act, cut before it began
    const [result] = await log.read({ types: ["tool_result"] }) as ToolResultEvent[];
    assertEquals(result.parts[0].data.cancelled, true);
    assertStringIncludes(String(result.parts[0].data.output), "did NOT run");
    // news wakes the agent: it reads the call answered, and nothing runs it
    await log.publish(principalMsg("seguís?"));
    for (let i = 0; i < 4; i++) await xi(CONFIG, ports);
    assertEquals(ran, 0);
    assertEquals((await log.read({ types: ["tool_result"] })).length, 1);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an exec tool's result carries its run's facts in extra.exec — the model's output untouched", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([{ agentId: "a1", mind: "mind@a1" }]);
  // a shell-shaped tool: it reports its exit status and the bytes it printed, and fails
  const sh = {
    spec: { name: "sh", input_schema: { type: "object" as const } },
    execute: (input: unknown, _signal: AbortSignal, report?: (f: ExecFacts) => void) => {
      const { code } = input as { code: number };
      report?.({ exit_code: code, bytes: 4096 });
      if (code !== 0) return Promise.reject(new Error(`boom\n\nCommand exited with code ${code}`));
      return Promise.resolve("fine");
    },
  };
  const { transport } = scripted([
    ok([
      { kind: "tool_use", name: "sh", input: { code: 0 } },
      { kind: "tool_use", name: "sh", input: { code: 3 } },
      { kind: "tool_use", name: "search", input: { query: "x" } },
    ], "tool_use"),
  ]);
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport, exec: { sh } };
  try {
    await log.publish(principalMsg("corré"));
    await xi(CONFIG, ports); // the think: three calls
    await xi(CONFIG, ports); // the act
    const results = await log.read({ types: ["tool_result"] }) as ToolResultEvent[];
    const uses = await log.read({ types: ["tool_use"] });
    const of = (i: number) => results.find((r) => r.payload.ref_id === uses[i].id)!;
    const ok0 = of(0).extra?.exec as ExecRecord;
    assertEquals([ok0.exit_code, ok0.bytes], [0, 4096]);
    assert(ok0.duration_ms >= 0);
    assertEquals(of(0).parts[0].data, { output: "fine" }); // what the model reads, as before
    const failed = of(1);
    assertEquals(failed.parts[0].data.is_error, true);
    assertEquals((failed.extra?.exec as ExecRecord).exit_code, 3);
    // a built-in is not an exec run: nothing measured
    assertEquals(of(2).extra?.exec, undefined);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("unload: the notice names the memories over their size and the entries past their end, read when it is raised", async () => {
  const root = await Deno.makeTempDir();
  const docs = await docsAt(root);
  await Deno.mkdir(`${root}/agents/a1`, { recursive: true });
  await Deno.writeTextFile(
    `${root}/agents/a1/memories.md`,
    [
      "---",
      "kind: memory",
      "load: always",
      "---",
      "- @1 Jan 2020 Isidris Sunset (1 Jan 2020, 8865fb)",
      "- @1 Jan 2099 Cierre de la escuela (1 Jan 2020, 5cb51c)",
      "- @6 Jan 2020 every year Cumple (1 Jan 2020, aa11bb)",
      "- Lu en Córdoba. (2 Jan 2020–15 Jan 2020, 8be1d0)",
      `- ${"x".repeat(2_300)}`,
    ].join("\n"),
  );
  try {
    await scenario(
      [
        ok([{ kind: "assistant", text: "respuesta" }], "end_turn"),
        ok([{ kind: "assistant", text: "<|SILENCE|>" }], "end_turn"), // the unload's turn
        ok([{ kind: "assistant", text: "## checkpoint" }], "end_turn"),
      ],
      async ({ publish, read }) => {
        await publish(principalMsg("hola"));
        await waitFor(async () => (await read("alarm")).length === 1);
        const [notice] = await read("alarm");
        const text = (notice as AlarmEvent).parts[0].text;
        const memories = `${root}/agents/a1/memories.md`;
        assert(text.startsWith("memories over their size:\n"), text);
        assert(text.includes(`- ${memories} 114% of 2,200 chars\n`), text);
        assert(text.includes(`- ${memories}: @1 Jan 2020 Isidris Sunset`), text);
        assert(text.includes(`- ${memories}: Lu en Córdoba.`), text);
        assert(!text.includes("Cierre de la escuela"), text); // a day still ahead
        assert(!text.includes("Cumple"), text); // a repeat never ends
        // the docs are tidied after: the notice stays as it was raised
        await Deno.writeTextFile(memories, "---\nkind: memory\nload: always\n---\n");
        await waitFor(async () => (await read("summary")).length === 1);
        assertEquals(((await read("alarm"))[0] as AlarmEvent).parts[0].text, text);
      },
      { compactAt: 1, keepRecent: 0 },
      [],
      { docs },
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("compaction: an over-budget window is checkpointed in the gap after the turn — never before a think (§5)", async () => {
  await scenario(
    [
      ok([{ kind: "assistant", text: "respuesta uno" }], "end_turn"),
      ok([{ kind: "assistant", text: "<|SILENCE|>" }], "end_turn"), // the unload TURN
      ok([{ kind: "assistant", text: "## checkpoint viejo" }], "end_turn"), // the checkpoint TURN
      ok([{ kind: "assistant", text: "respuesta dos" }], "end_turn"),
      ok([{ kind: "assistant", text: "<|SILENCE|>" }], "end_turn"),
      ok([{ kind: "assistant", text: "## checkpoint nuevo" }], "end_turn"), // the next gap's
    ],
    async ({ publish, read, calls }) => {
      await publish(principalMsg("uno"));
      // the closing's own insert is the next look: nothing owed, the window over budget, so
      // the gap first raises the unload, whose turn writes the span down, and the gap after
      // it is spent on the checkpoint — no input asked for either, none waited on them
      await waitFor(async () => (await read("summary")).length === 1);
      const [sum] = await read("summary");
      assert(sum.type === "summary");
      assertEquals(JSON.stringify(sum.parts).includes("checkpoint viejo"), true);
      const [unload] = await read("alarm");
      assertEquals(unload.extra?.unload !== undefined, true);
      // covers the closed exchange and the unload after it: [uno, respuesta uno, its silence]
      const msgs = await read("message");
      assertEquals(msgs.length, 3);
      assertEquals(sum.payload.covers[0], msgs[0].id);
      assertEquals(sum.payload.covers[1], msgs[2].id);
      await new Promise((r) => setTimeout(r, 300)); // quiescence: the summary's wake idles
      assertEquals(calls(), 3);

      await publish(principalMsg("dos"));
      await waitFor(async () =>
        (await read("message")).some((e) => JSON.stringify(e.parts).includes("respuesta dos"))
      );
      // the second exchange closes over budget too (every window is, at 1), so its gap
      // unloads and compacts again: each unload and each checkpoint between turns
      await waitFor(async () => (await read("summary")).length === 2);
      await new Promise((r) => setTimeout(r, 300));
      assertEquals(calls(), 6);
      const [, next] = await read("summary");
      assert(next.type === "summary");
      assertEquals(next.payload.covers[0], msgs[0].id); // chained from the first's start
      assertEquals(next.payload.covers[1], (await read("message")).at(-1)!.id);
    },
    { compactAt: 1, keepRecent: 0 },
  );
});

Deno.test("coalescing race: a message landing between window-read and closing publish is still answered", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  let n = 0;
  const transport: ModelTransport = async () => {
    n++;
    if (n === 1) {
      await hold; // keep turn 1 in flight — its window was already read
      return ok([{ kind: "assistant", text: "uno listo" }]);
    }
    return ok([{ kind: "assistant", text: "dos listo" }]);
  };
  const main = fanOut(CONFIG, log, { log, docs: await docsAt(`${dir}/docs`), transport });
  try {
    await log.publish(principalMsg("uno"));
    await waitFor(() => n >= 1); // turn 1 read its window and is mid-flight
    await log.publish(principalMsg("dos")); // BEFORE the closing lands in the log
    release();
    // the closing's consumed-horizon exposes "dos" as unanswered → a second turn answers it
    await waitFor(async () =>
      (await log.read({ types: ["message"] })).some((e) =>
        JSON.stringify(e.parts).includes("dos listo")
      )
    );
    assertEquals(n, 2);
  } finally {
    await main.stop();
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("send `re`: the window's id resolves to the wire's name — reply, react, and a miss", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.upsertConnections([{ service: "whatsapp", address: "org" }]); // the publish gate
  try {
    // what the model will point at: a peer message that already crossed a wire, so it has
    // the only name the platform will accept back — its external_id (§3)
    const peer = await log.publish({
      ts: new Date().toISOString(),
      type: "message",
      envelope: {
        service: "whatsapp",
        connection_address: "org",
        external_id: "whatsapp:wmw.abc",
        conversation: { address: "wa:g1", kind: "group" },
        sender: { address: "549:caro", name: "Caro" },
      },
      parts: [{ type: "text", kind: "text", text: "quién trae el proyector?" }],
    }) as Event;

    // the handles are filled in after the store minted the id — exactly what render would
    // have shown the model on that line
    const reply: Record<string, Json> = { to: "wa:g1", text: "yo lo llevo" };
    const react: Record<string, Json> = { to: "wa:g1", react: "👍" };
    const miss: Record<string, Json> = { to: "wa:g1", text: "?", re: "zzzzzz" };
    const { transport } = scripted([
      ok([{ kind: "tool_use", name: "send", input: reply }], "tool_use"),
      ok([{ kind: "tool_use", name: "send", input: react }], "tool_use"),
      ok([{ kind: "tool_use", name: "send", input: miss }], "tool_use"),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ]);
    reply.re = shortId(peer.id);
    react.re = shortId(peer.id);

    const ports = { log, docs: await docsAt(`${dir}/docs`), transport };
    for (let i = 0; i < 6; i++) await xi(CONFIG, ports); // one turn per call; extras idle

    const ours = (await log.read({ types: ["message"] }))
      .filter((e) => e.agent !== undefined) as MessageEvent[];
    assertEquals(ours.length, 2); // the miss published nothing

    const [answered, reacted] = ours;
    // the reference travels as the WIRE's name, and the send says what it does to it
    assertEquals(answered.payload?.ref_external_id, "whatsapp:wmw.abc");
    assertEquals(answered.payload?.action, "reply");
    assertEquals(reacted.payload?.ref_external_id, "whatsapp:wmw.abc");
    assertEquals(reacted.payload?.action, "add");
    assertEquals(reacted.parts[0], {
      type: "data",
      kind: "reaction",
      data: { name: "👍", unicode: "👍" },
    });

    // an id that names nothing fails LOUDLY, in the model's own tool_result — a reply to
    // the wrong message would be silent
    const errors = (await log.read({ types: ["tool_result"] }))
      .filter((e) => JSON.stringify(e.parts).includes("is_error"));
    assertEquals(errors.length, 1);
    assertStringIncludes(JSON.stringify(errors[0].parts), 'no message \\"zzzzzz\\" in wa:g1');
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("send action: the account may unsay its own words, and lift its own reaction", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.upsertConnections([{ service: "whatsapp", address: "org" }]);
  try {
    const wa = (id: string, text: string, mine: boolean) => ({
      ts: new Date().toISOString(),
      type: "message" as const,
      ...(mine ? { agent: { id: "a1", session_id: "mind" } } : {}),
      envelope: {
        service: "whatsapp" as const,
        connection_address: "org",
        external_id: `whatsapp:wmw.${id}`,
        conversation: { address: "wa:g1", kind: "group" as const },
        ...(mine ? {} : { sender: { address: "549:caro", name: "Caro" } }),
      },
      parts: [{ type: "text" as const, kind: "text" as const, text }],
    });
    // one of ours (dispatched, so it has a wire name) and one of theirs
    const mine = await log.publish(wa("mine", "nos vemos 9", true)) as Event;
    const theirs = await log.publish(wa("theirs", "quién trae el proyector?", false)) as Event;

    const edit: Record<string, Json> = { to: "wa:g1", text: "nos vemos 10" };
    const del: Record<string, Json> = { to: "wa:g1" };
    const unreact: Record<string, Json> = { to: "wa:g1", react: "👍" };
    const theirEdit: Record<string, Json> = { to: "wa:g1", text: "no dijiste eso" };
    // the defaults spelled out: a `create` that points somewhere is a reply, a named
    // `add` is the glyph's own meaning — and `add` without a glyph has nothing to add
    const reply: Record<string, Json> = { to: "wa:g1", text: "yo", action: "create" };
    const react: Record<string, Json> = { to: "wa:g1", react: "👍", action: "add" };
    const glyphless: Record<string, Json> = { to: "wa:g1", action: "add" };
    const { transport } = scripted([
      ok([{ kind: "tool_use", name: "send", input: edit }], "tool_use"),
      ok([{ kind: "tool_use", name: "send", input: del }], "tool_use"),
      ok([{ kind: "tool_use", name: "send", input: unreact }], "tool_use"),
      ok([{ kind: "tool_use", name: "send", input: theirEdit }], "tool_use"),
      ok([{ kind: "tool_use", name: "send", input: reply }], "tool_use"),
      ok([{ kind: "tool_use", name: "send", input: react }], "tool_use"),
      ok([{ kind: "tool_use", name: "send", input: glyphless }], "tool_use"),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ]);
    Object.assign(edit, { re: shortId(mine.id), action: "edit" });
    Object.assign(del, { re: shortId(mine.id), action: "delete" });
    Object.assign(unreact, { re: shortId(theirs.id), action: "remove" });
    Object.assign(theirEdit, { re: shortId(theirs.id), action: "edit" });
    Object.assign(reply, { re: shortId(theirs.id) });
    Object.assign(react, { re: shortId(theirs.id) });
    Object.assign(glyphless, { re: shortId(theirs.id) });

    const ports = { log, docs: await docsAt(`${dir}/docs`), transport };
    for (let i = 0; i < 16; i++) await xi(CONFIG, ports);

    const ours = (await log.read({ types: ["message"] }))
      .filter((e) => e.agent !== undefined && e.envelope.external_id === undefined);
    assertEquals(ours.map((e) => e.payload?.action), ["edit", "delete", "remove", "reply", "add"]);
    assertEquals(ours.every((e) => e.payload?.ref_external_id !== undefined), true);
    // the edit carries the replacement; the delete carries nothing — the referent's words
    // are the referent's, and the window still holds them
    assertStringIncludes(JSON.stringify(ours[0].parts), "nos vemos 10");
    assertEquals((ours[1] as MessageEvent).parts, []);
    assertEquals((ours[2] as MessageEvent).parts[0].kind, "reaction");
    assertStringIncludes(JSON.stringify(ours[3].parts), "yo");
    assertEquals((ours[4] as MessageEvent).parts[0].kind, "reaction");

    // editing someone else's words is refused HERE, in the model's own tool_result —
    // some wires would accept the stanza and silently ignore it
    const errors = (await log.read({ types: ["tool_result"] }))
      .filter((e) => JSON.stringify(e.parts).includes("is_error"));
    assertEquals(errors.length, 2);
    assertStringIncludes(
      JSON.stringify(errors[0].parts),
      "only this account's own messages can be edited",
    );
    assertStringIncludes(JSON.stringify(errors[1].parts), "`add` needs `react`");
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("cancel: a message of ours not yet out is withdrawn, never offered again, and send cannot point at it", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.upsertConnections([{ service: "whatsapp", address: "org" }]);
  try {
    // one of ours the bridge never took: born an offer, no wire name yet
    const waiting = await log.publish({
      ts: new Date().toISOString(),
      type: "message",
      agent: { id: "a1", session_id: "mind" },
      payload: { turn_id: "t0" },
      envelope: {
        service: "whatsapp",
        connection_address: "org",
        conversation: { address: "wa:g1", kind: "group" },
      },
      parts: [{ type: "text", kind: "text", text: "llego en 5" }],
    }) as Event;
    assertEquals(waiting.envelope.status, "queued");
    // what the turn answers
    await log.publish({
      ts: new Date().toISOString(),
      type: "message",
      envelope: {
        service: "whatsapp",
        connection_address: "org",
        external_id: "whatsapp:wmw.caro",
        conversation: { address: "wa:g1", kind: "group" },
        sender: { address: "549:caro", name: "Caro" },
      },
      parts: [{ type: "text", kind: "text", text: "¿venís?" }],
    });
    const re = shortId(waiting.id);
    const del = { to: "wa:g1", re, action: "delete" };
    const reply = { to: "wa:g1", re, text: "¿ya?" };
    const { transport } = scripted([
      ok([{ kind: "tool_use", name: "send", input: del }], "tool_use"),
      ok([{ kind: "tool_use", name: "cancel", input: { id: re } }], "tool_use"),
      ok([{ kind: "tool_use", name: "send", input: reply }], "tool_use"),
      ok([{ kind: "tool_use", name: "cancel", input: { id: re } }], "tool_use"),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ]);
    const ports = { log, docs: await docsAt(`${dir}/docs`), transport };
    for (let i = 0; i < 8; i++) await xi(CONFIG, ports);

    const row = (await log.read({ types: ["message"] })).find((e) => e.id === waiting.id)!;
    assertEquals(row.envelope.status, "withdrawn");
    assertEquals(typeof row.status?.withdrawn_at, "string");
    assertEquals(row.status?.withdrawn_by, { id: "a1", session_id: "mind" });
    // nothing went to the wire: no delete row, and the offer is gone from the queue
    const ours = (await log.read({ types: ["message"] })).filter((e) => e.agent !== undefined);
    assertEquals(ours.map((e) => e.id), [waiting.id]);
    assertEquals(await log.read({ service: "whatsapp", types: ["message"], state: "queued" }), []);
    const results = (await log.read({ types: ["tool_result"] })).map((e) =>
      JSON.stringify(e.parts)
    );
    // anything send points at it is refused: still waiting, it names cancel; taken back, it
    // says so
    assertStringIncludes(
      results[0],
      `has not gone out yet — nothing to point at; to take it back: cancel ${re}`,
    );
    assertStringIncludes(results[1], '"withdrawn":true');
    assertStringIncludes(results[2], "was taken back — it never went out");
    assertStringIncludes(
      results[3],
      "not an open ask, an unsent message or an artifact",
    );
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a standing /n is remembered by the turn its deny wakes: no errand runs, and the rule stands", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.upsertConnections([
    { service: "whatsapp", address: "org", credentialKey: "whatsapp:org" },
  ]);
  try {
    const send = { to: "wa:g1", text: "llego en 5", connection: "whatsapp" };
    const { transport, calls } = scripted([
      ok([{ kind: "tool_use", name: "send", input: send }], "tool_use"),
      ok([], "end_turn"),
      ok([{ kind: "assistant", text: "entendido, no le escribo más" }], "end_turn"),
    ]);
    // the table, not a stub: what is remembered rides over the configured rules
    const config: AgentConfig = {
      ...CONFIG,
      gate: undefined,
      rules: [{ tool: "send", action: "ask" }],
    };
    const ports = { log, docs: await docsAt(`${dir}/docs`), transport };
    await log.publish(principalMsg("avisale al grupo"));
    for (let i = 0; i < 4; i++) await xi(config, ports);
    const [req] = await log.read({ types: ["permission_request"] });
    assertEquals(calls(), 2);
    await log.publish({
      ts: new Date().toISOString(),
      type: "permission_response",
      payload: { ref_id: req.payload!.ref_id as Event["id"] },
      envelope: { ...principalMsg("").envelope },
      parts: [{
        type: "data",
        kind: "permission_response",
        data: { behavior: "deny", scope: "always", reason: "a ese grupo nunca" },
      }],
    });
    for (let i = 0; i < 4; i++) await xi(config, ports);
    assertEquals(calls(), 3); // the deny woke a turn of its own
    assertEquals(
      (await log.remembered("a1")).map((r) => [r.tool, r.action]),
      [["send", "deny"]],
    );
    assertEquals((await log.read({ types: ["tool_result"] })).filter((e) => e.payload?.gated), []);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("cancel: an unsent message is anyone's to take back who may send there, whoever sent it — a denied room keeps it", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.upsertConnections([{ service: "whatsapp", address: "org" }]);
  try {
    const waiting = (address: string, text: string) =>
      log.publish({
        ts: new Date().toISOString(),
        type: "message",
        agent: { id: "a1", session_id: "mind" },
        payload: { turn_id: "t0" },
        envelope: {
          service: "whatsapp",
          connection_address: "org",
          conversation: { address, kind: "group" },
        },
        parts: [{ type: "text", kind: "text", text }],
      }) as Promise<Event>;
    const open = await waiting("wa:g1", "llego en 5");
    const shut = await waiting("wa:g2", "llego en 10");
    const { transport } = scripted([
      ok([{ kind: "tool_use", name: "cancel", input: { id: shortId(shut.id) } }], "tool_use"),
      ok([{ kind: "tool_use", name: "cancel", input: { id: shortId(open.id) } }], "tool_use"),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ]);
    // another agent, its turn opened by its principal; g2 is a room its table denies
    const bo: AgentConfig = {
      ...CONFIG,
      agentId: "bo",
      gate: gateOf([
        { tool: "send", conversation: "wa:g2", action: "deny" },
        { tool: "send", action: "ask" },
      ]),
    };
    await log.publish({
      ts: new Date().toISOString(),
      type: "message",
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: "mind@bo" },
        sender: { address: "bo", name: "Bo" },
      },
      parts: [{ type: "text", kind: "text", text: "sacá los mensajes de a1" }],
    });
    const ports = { log, docs: await docsAt(`${dir}/docs`), transport };
    for (let i = 0; i < 6; i++) await xi(bo, ports);

    const rows = await log.read({ types: ["message"] });
    const status = (id: string) => rows.find((e) => e.id === id)!.status;
    // asked, not denied: a withdrawal puts nothing on the wire, so it waits on no one
    assertEquals(status(open.id)?.state, "withdrawn");
    assertEquals(status(open.id)?.withdrawn_by, { id: "bo", session_id: "mind" });
    assertEquals(status(shut.id)?.state, "queued"); // still the offer it was born
    const results = (await log.read({ types: ["tool_result"] })).map((e) =>
      JSON.stringify(e.parts)
    );
    assertStringIncludes(results[0], "waits in a room your policy denies you to send to");
    assertStringIncludes(results[1], '"withdrawn":true');
    assertEquals(await log.read({ types: ["permission_request"] }), []);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the boot cutoff: an agent coming up after an absence owes only the recent hours", async () => {
  // A connector keeps ingesting while the agent is down, so the log fills with live rows
  // nobody answered. `since` — a FIXED instant, main sets it to start − `backlogHours` — is
  // what keeps that pile history rather than a mandate: the boot invocation sees past the
  // floor, finds nothing owed, and stays quiet. It does not follow the clock afterwards:
  // what the agent inherited is settled when it comes up, and the count cap does the rest.
  const stale = (hoursAgo: number, text: string): Draft<MessageEvent> => ({
    ts: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
    type: "message",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "room" },
      sender: { address: "vecino", name: "Vecino" },
    },
    parts: [{ type: "text", kind: "text", text }],
  });

  await scenario(
    [ok([{ kind: "assistant", text: "ahora sí" }])],
    async ({ publish, read, calls }) => {
      // boot ran against a log holding only the old pile — and asked the model nothing
      await new Promise((r) => setTimeout(r, 150));
      assertEquals(calls(), 0);

      // one live message inside the bound, and the same log is work again
      await publish(stale(0, "¿estás?"));
      await waitFor(async () =>
        (await read("message")).some((e) => e.agent?.session_id === "mind")
      );
      assertEquals(calls(), 1);
    },
    { since: new Date(Date.now() - 2 * 3_600_000).toISOString() },
    [stale(50, "el sábado"), stale(30, "ayer a la tarde"), stale(3, "esta mañana")],
  );
});

Deno.test("search by name: the handle the window SHOWED resolves to addresses", async () => {
  // the log keys on addresses; what the model reads is a name. Old rows from a chat that
  // is out of window entirely — search is the only way back to them.
  const old = (text: string, from?: { address: string; name: string }): Draft<MessageEvent> => ({
    ts: new Date(Date.now() - 40 * 3_600_000).toISOString(),
    type: "message",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "15555550123", kind: "direct", name: "Gianvito" },
      ...(from ? { sender: { address: from.address, name: from.name } } : {}),
    },
    parts: [{ type: "text", kind: "text", text }],
  });

  await scenario(
    [
      ok([{ kind: "tool_use", name: "search", input: { in: "gianvito" } }], "tool_use"),
      ok([{ kind: "tool_use", name: "search", input: { from: "Nadie" } }], "tool_use"),
      // an address is spelled as the wire spells it, and one nobody wrote in is empty
      ok([{ kind: "tool_use", name: "search", input: { in: "+1 555 555 0123" } }], "tool_use"),
      ok([{ kind: "tool_use", name: "search", input: { in: "+5492615550104" } }], "tool_use"),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("qué me dijo Gianvito"));
      await waitFor(async () => (await read("tool_result")).length === 4);
      const [found, missed, typed, unwritten] = await read("tool_result");
      const output = (r: Event) => (r as ToolResultEvent).parts[0].data.output as string;
      assertEquals(output(typed), output(found));
      assertEquals(output(unwritten), "nothing matched");

      // matched case-insensitively, and the page is the window's grammar: the room named
      // AND addressed (the address is what `in`/`send(to:)` take back), each line authored
      // the way the window authors it — sender-less is the account's own (`org`), the peer
      // is `external` with their address
      const page = (found as ToolResultEvent).parts[0].data.output as string;
      assertStringIncludes(page, '<conv kind="direct" name="Gianvito" address="15555550123">');
      assertEquals(page.match(/<msg /g)?.length, 2);
      assertStringIncludes(page, ' org at="');
      assertStringIncludes(page, 'external="Gianvito" address="15555550123" at="');

      // a name nobody wears is an ERROR, not an empty result: "I don't know who that is"
      // and "they never said that" are different answers
      assertStringIncludes(JSON.stringify((missed as ToolResultEvent).parts), "nobody named");
    },
    {},
    [
      old("te debo la respuesta"),
      old("dale, mañana", { address: "15555550123", name: "Gianvito" }),
    ],
  );
});

Deno.test("search by keyword: a name only a doc knows points at the conversations it names", async () => {
  // "el Juancho" is nobody's saved name: the profile's keyword is what ties it to his chat
  const root = await Deno.makeTempDir();
  await laid(root);
  await Deno.mkdir(`${root}/agents/a1/profiles`, { recursive: true });
  await Deno.writeTextFile(
    `${root}/agents/a1/profiles/juan.md`,
    "---\nkind: memory\nload: conditional\nkeywords: [el Juancho, Juan Pérez]\n" +
      "conversations: [whatsapp:5492610000001]\n---\nAmigo de la secundaria.\n",
  );
  const old: Draft<MessageEvent> = {
    ts: new Date(Date.now() - 40 * 3_600_000).toISOString(),
    type: "message",
    envelope: {
      service: "whatsapp",
      connection_address: WA.address,
      conversation: { address: "5492610000001", kind: "direct", name: "Juan P" },
      sender: { address: "5492610000001", name: "Juan P" },
    },
    parts: [{ type: "text", kind: "text", text: "che, el sábado?" }],
  };
  try {
    await scenario(
      [
        ok([{ kind: "tool_use", name: "search", input: { in: "el juancho" } }], "tool_use"),
        ok([{ kind: "tool_use", name: "search", input: { from: "Juancho" } }], "tool_use"),
        ok([{ kind: "assistant", text: "listo" }], "end_turn"),
      ],
      async ({ publish, read }) => {
        await publish(principalMsg("qué me dijo el Juancho"));
        await waitFor(async () => (await read("tool_result")).length === 2);
        const [inside, by] = (await read("tool_result")).map((r) =>
          (r as ToolResultEvent).parts[0].data.output as string
        );
        const doc = `<doc handle="${root}/agents/a1/profiles/juan.md" ` +
          `keywords="el Juancho, Juan Pérez" conversations="whatsapp:5492610000001"/>`;
        // the doc stands first, who he is before what he said: whole where the page reads
        // his room to its newest line, a pointer where it reads only what he wrote
        assert(inside.startsWith(`[${root}/agents/a1/profiles/juan.md]\nAmigo de la secundaria.`));
        assert(!inside.includes(doc));
        assertStringIncludes(inside, "che, el sábado?");
        assertEquals(by.split("\n")[0], doc);
        assertStringIncludes(by, "che, el sábado?");
      },
      {},
      [old],
      { docs: await docsAt(root) },
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("search by a name several people wear: a line says whose the lines are, each with their profile or none", async () => {
  const root = await Deno.makeTempDir();
  await laid(root);
  await Deno.mkdir(`${root}/agents/a1/profiles`, { recursive: true });
  const profile = (name: string, address: string, keywords: string) =>
    Deno.writeTextFile(
      `${root}/agents/a1/profiles/${name}.md`,
      `---\nkind: memory\nload: conditional\nkeywords: [${keywords}]\n` +
        `conversations: [whatsapp:${address}]\n---\n- ${name}\n`,
    );
  await profile("lautaro-etios", "5492610000001", "Lauti, Lautaro");
  await profile("lautaro-correa", "5492610000002", "Lautaro Correa");
  await profile("lucas", "5492610000004", "Lucas Taller");
  const said = (hours: number, address: string, room: string, name: string, text: string) => ({
    ts: new Date(Date.now() - hours * 3_600_000).toISOString(),
    type: "message" as const,
    envelope: {
      service: "whatsapp" as const,
      connection_address: WA.address,
      conversation: { address, kind: "direct" as const, name: room },
      sender: { address, name },
    },
    parts: [{ type: "text" as const, kind: "text" as const, text }],
  });
  const old: Draft<MessageEvent>[] = [
    said(43, "5492610000001", "Lautaro", "Lauti", "la escribanía el jueves"),
    said(42, "5492610000002", "Lautaro Correa", "Lautaro Correa", "los cheques"),
    said(41, "5492610000003", "🇦🇷 Lautaro Vega", "Lautaro Vega", "el set del sábado"),
    // his profile knows him as Lucas Taller; the wire also calls him by his full name
    said(40, "5492610000004", "Lucas Taller", "Lucas Duarte La Fuente", "probé el buscador"),
  ];
  try {
    await scenario(
      [
        ok([{ kind: "tool_use", name: "search", input: { in: "lautaro" } }], "tool_use"),
        ok([{ kind: "tool_use", name: "search", input: { from: "Duarte" } }], "tool_use"),
        ok([{ kind: "assistant", text: "listo" }], "end_turn"),
      ],
      async ({ publish, read }) => {
        await publish(principalMsg("qué me dijo Lautaro"));
        await waitFor(async () => (await read("tool_result")).length === 2);
        const [lautaro, fallet] = (await read("tool_result")).map((r) =>
          (r as ToolResultEvent).parts[0].data.output as string
        );
        const at = (name: string) => `${root}/agents/a1/profiles/${name}.md`;
        // the latest heard first, each with the name it goes by now
        assertEquals(
          lautaro.split("\n")[0],
          `"lautaro" names 3 conversations here, and the lines below are all of theirs: ` +
            `🇦🇷 Lautaro Vega (5492610000003, no profile) · ` +
            `Lautaro Correa (5492610000002, profile ${at("lautaro-correa")}) · ` +
            `Lautaro (5492610000001, profile ${at("lautaro-etios")}). ` +
            "To read one alone, search again with its address as `in`.",
        );
        for (const text of ["la escribanía el jueves", "los cheques", "el set del sábado"]) {
          assertStringIncludes(lautaro, text);
        }
        // a name the profile never wrote down reaches his address, and the address his profile
        const lucas = at("lucas");
        assertEquals(
          fallet.split("\n")[0],
          `<doc handle="${lucas}" keywords="Lucas Taller" conversations="whatsapp:5492610000004"/>`,
        );
        assertStringIncludes(fallet, "probé el buscador");
      },
      {},
      old,
      { docs: await docsAt(root) },
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("search `from` takes the key a line wears: who among us wrote it, never a name", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.putAgents([
    { agentId: "a1", mind: "mind@a1", principals: ["matias"] },
    { agentId: "matias", mind: "mind@matias", name: "Matías", settings: { mind: false } },
  ]);
  await log.upsertConnections([{ service: "whatsapp", address: "549", agentId: "a1" }]);
  const row = (
    text: string,
    by: Partial<Pick<Draft<MessageEvent>, "agent" | "payload">>,
    sender = "549",
  ): Draft<MessageEvent> => ({
    ts: new Date(Date.now() - 3_600_000).toISOString(),
    type: "message",
    ...by,
    envelope: {
      service: "whatsapp",
      connection_address: "549",
      external_id: `wa:${text}`,
      conversation: { address: "5492615550114", kind: "direct", name: "Gato" },
      sender: { address: sender },
    },
    parts: [{ type: "text", kind: "text", text }],
  });
  const { transport } = scripted([
    ok(
      [{ kind: "tool_use", name: "search", input: { from: "principal", text: "Torre" } }],
      "tool_use",
    ),
    ok([{ kind: "tool_use", name: "search", input: { from: "Self", text: "Torre" } }], "tool_use"),
    ok([{ kind: "assistant", text: "listo" }], "end_turn"),
  ]);
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  try {
    // typed on his phone, sent by the agent, and the peer's own line
    await log.publish(row("Torre norte 8D, tocá el 8", { agent: { id: "matias" } }));
    await log.publish(
      row("Torre norte, te espero", {
        agent: { id: "a1", session_id: "mind" },
        payload: { turn_id: "t0" },
      }),
    );
    await log.publish(row("Torre norte queda lejos", {}, "5492615550114"));
    await log.publish(principalMsg("buscá la dirección que le pasé"));
    for (let i = 0; i < 6; i++) await xi(CONFIG, ports);
    const [typed, said] = (await log.read({ types: ["tool_result"] })).map((e) =>
      String((e as ToolResultEvent).parts[0].data.output)
    );
    assertStringIncludes(typed, "tocá el 8");
    assertEquals(typed.includes("te espero") || typed.includes("lejos"), false);
    assertStringIncludes(said, "te espero");
    assertEquals(said.includes("tocá el 8") || said.includes("lejos"), false);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("search `connection`: one of the agent's accounts, named as send names it, narrows to what rode it", async () => {
  const old = (
    connection: { service: "whatsapp" | "slack"; address: string },
    text: string,
  ): Draft<MessageEvent> => ({
    ts: new Date(Date.now() - 40 * 3_600_000).toISOString(),
    type: "message",
    envelope: {
      service: connection.service,
      connection_address: connection.address,
      conversation: { address: `${connection.address}:c`, kind: "direct", name: "Gianvito" },
      sender: { address: "15555550123", name: "Gianvito" },
    },
    parts: [{ type: "text", kind: "text", text }],
  });
  const phone = { service: "whatsapp" as const, address: "5491100000000" };
  const slack = { service: "slack" as const, address: "T1:U9" };

  await scenario(
    [
      ok([{ kind: "tool_use", name: "search", input: { connection: "sole" } }], "tool_use"),
      ok([{ kind: "tool_use", name: "search", input: { connection: "T1:U9" } }], "tool_use"),
      ok([{ kind: "tool_use", name: "search", input: { connection: "gmail" } }], "tool_use"),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("qué me dijo Gianvito por whatsapp"));
      await waitFor(async () => (await read("tool_result")).length === 3);
      const [byName, byAddress, unknown] = (await read("tool_result")) as ToolResultEvent[];
      // the account's name, any part of it, case aside — and only its rows come back
      const page = byName.parts[0].data.output as string;
      assertStringIncludes(page, 'address="5491100000000"');
      assertEquals(page.match(/<msg /g)?.length, 1);
      assertStringIncludes(page, "por el teléfono");
      const other = byAddress.parts[0].data.output as string;
      assertEquals(other.match(/<msg /g)?.length, 1);
      assertStringIncludes(other, "por slack");
      // an account nobody wears is the call's error, the agent's accounts named
      assertStringIncludes(
        unknown.parts[0].data.output as string,
        'no account of yours is called "gmail" — yours: T1:U9 on slack, ' +
          "Sole (5491100000000) on whatsapp",
      );
    },
    {},
    [old(phone, "por el teléfono"), old(slack, "por slack")],
    {},
    [{ agentId: "a1", mind: "mind@a1" }],
    [
      { ...phone, agentId: "a1", extra: { name: "Sole" } },
      { ...slack, agentId: "a1" },
    ],
  );
});

Deno.test("search bounds read the org's clock: a bare stamp means the wall the model saw", async () => {
  // two rows straddle 17:00 Buenos Aires (20:00Z). A `before` of "…T17:00" with no offset
  // has to cut between them — not where the harness's own zone would put 17:00.
  const at = (iso: string, text: string): Draft<MessageEvent> => ({
    ts: iso,
    type: "message",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "15555550123", kind: "direct", name: "Gianvito" },
      sender: { address: "15555550123", name: "Gianvito" },
    },
    parts: [{ type: "text", kind: "text", text }],
  });
  await scenario(
    [
      ok([{
        kind: "tool_use",
        name: "search",
        input: { in: "gianvito", before: "2026-09-01T17:00" },
      }], "tool_use"),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("qué dijo antes de las cinco"));
      await waitFor(async () => (await read("tool_result")).length === 1);
      const [found] = await read("tool_result");
      const page = (found as ToolResultEvent).parts[0].data.output as string;
      assertStringIncludes(page, ">antes</msg>");
      assertEquals(page.includes("después"), false);
    },
    { timezone: "America/Argentina/Buenos_Aires" },
    [at("2026-09-01T19:59:00Z", "antes"), at("2026-09-01T20:01:00Z", "después")],
  );
});

Deno.test("search bounds take a line's id: strict, by the log's own order", async () => {
  const line = (n: number, text: string): Draft<MessageEvent> => ({
    id: `019a0000-0000-7000-8000-000000000${n}0${n}`,
    ts: "2026-09-01T20:00:00Z", // one instant: only the log's order tells them apart
    type: "message",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "15555550123", kind: "direct", name: "Gianvito" },
      sender: { address: "15555550123", name: "Gianvito" },
    },
    parts: [{ type: "text", kind: "text", text }],
  });
  await scenario(
    [
      ok(
        [{ kind: "tool_use", name: "search", input: { in: "gianvito", before: "000303" } }],
        "tool_use",
      ),
      ok([{ kind: "tool_use", name: "search", input: { after: "000101" } }], "tool_use"),
      ok([{ kind: "tool_use", name: "search", input: { before: "abcdef" } }], "tool_use"),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("qué dijo"));
      await waitFor(async () => (await read("tool_result")).length === 3);
      const [before, after, none] = (await read("tool_result")).map((r) =>
        String((r as ToolResultEvent).parts[0].data.output)
      );
      assertStringIncludes(before, ">uno</msg>");
      assertStringIncludes(before, ">dos</msg>");
      assertEquals(before.includes("tres"), false);
      assertEquals(after.includes("uno"), false);
      assertStringIncludes(after, ">dos</msg>");
      assertStringIncludes(after, ">tres</msg>");
      assertStringIncludes(none, 'no line "abcdef"');
    },
    {},
    [line(1, "uno"), line(2, "dos"), line(3, "tres")],
  );
});

Deno.test("search hands back the line the window shows, and pages on the oldest hit", async () => {
  // a receipt lands as a bare photo, another under a caption: the hit is the window's own
  // line — the bare photo hoisted onto its `<image>` element, the captioned one a `<msg>`
  // with the marker inside — with the path bash takes, so what is found reads as what is
  // seen. `limit` cuts the page and the closing line names the moment the next page opens
  // on; a filename is searchable text.
  const row = (iso: string, parts: MessageEvent["parts"]): Draft<MessageEvent> => ({
    ts: iso,
    type: "message",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "gira", kind: "group", name: "Gira Norte" },
      sender: { address: "german", name: "Germán" },
    },
    parts,
  });
  const photo = (name: string, caption?: string) => ({
    type: "file" as const,
    kind: "image" as const,
    file: { mime_type: "image/jpeg", uri: `file:///media/${name}`, name },
    ...(caption ? { text: caption } : {}),
  });
  await scenario(
    [
      ok([{ kind: "tool_use", name: "search", input: { in: "gira", limit: 2 } }], "tool_use"),
      ok([{
        kind: "tool_use",
        name: "search",
        input: { in: "gira", before: "2026-09-04T12:01:00Z" },
      }], "tool_use"),
      ok([{ kind: "tool_use", name: "search", input: { text: "a.jpg" } }], "tool_use"),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("qué gastamos"));
      await waitFor(async () => (await read("tool_result")).length === 3);
      const [page, rest, named] = (await read("tool_result"))
        .map((e) => (e as ToolResultEvent).parts[0].data.output as string);
      assertStringIncludes(page, '<conv kind="group" name="Gira Norte" address="gira">');
      assertMatch(
        page,
        /<image id="\w{6}" external="Germán" address="german" at="4 Sep 2026 12:01" seen="window" name="a.jpg" path="\/media\/a.jpg"\/>/,
      );
      assertStringIncludes(page, '>nafta <image name="b.jpg" path="/media/b.jpg"/></msg>');
      assertEquals(page.includes("310.000"), false);
      // every stamp dated: a search reaches where a bare "4 Sep" is ambiguous
      assertMatch(
        page,
        /— older matches not shown — search again with before="2026-09-04T12:01:00(\.000)?Z" to read on —$/,
      );
      assertStringIncludes(rest, ">310.000</msg>");
      assertEquals(rest.includes("older matches"), false);
      assertStringIncludes(named, 'name="a.jpg"');
      assertEquals(named.includes("b.jpg"), false);
    },
    {},
    [
      row("2026-09-04T12:00:00Z", [{ type: "text", kind: "text", text: "310.000" }]),
      row("2026-09-04T12:01:00Z", [photo("a.jpg")]),
      row("2026-09-04T12:02:00Z", [photo("b.jpg", "nafta")]),
    ],
  );
});

Deno.test("search holds a page to its bytes, the oldest of long matches waiting, and to five by default", async () => {
  // six long lines that match, some 5k characters each: a page of 16KB holds three, and
  // the closing line pages on from the oldest it shows. Seven short ones and no `limit`:
  // five come back.
  const row = (m: number, text: string): Draft<MessageEvent> => ({
    ts: `2026-09-04T12:${String(m).padStart(2, "0")}:00Z`,
    type: "message",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "gira", kind: "group", name: "Gira Norte" },
      sender: { address: "german", name: "Germán" },
    },
    parts: [{ type: "text", kind: "text", text }],
  });
  const long = (n: number) => `nafta ${n} ` + "x".repeat(5000);
  await scenario(
    [
      ok([{ kind: "tool_use", name: "search", input: { text: ["nafta"], limit: 20 } }], "tool_use"),
      ok([{
        kind: "tool_use",
        name: "search",
        input: { text: ["nafta"], limit: 20, before: "2026-09-04T12:03:00Z" },
      }], "tool_use"),
      ok([{ kind: "tool_use", name: "search", input: { text: ["peaje"] } }], "tool_use"),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("qué gastamos"));
      await waitFor(async () => (await read("tool_result")).length === 3);
      const [page, rest, short] = (await read("tool_result"))
        .map((e) => (e as ToolResultEvent).parts[0].data.output as string);
      const shown = (s: string) => [...s.matchAll(/>(nafta \d|peaje \d)/g)].map((m) => m[1]);
      assertEquals(shown(page), ["nafta 3", "nafta 4", "nafta 5"]);
      assertMatch(page, /search again with before="2026-09-04T12:03:00(\.000)?Z" to read on —$/);
      assertEquals(shown(rest), ["nafta 0", "nafta 1", "nafta 2"]);
      assertEquals(rest.includes("older matches"), false);
      assertEquals(shown(short), ["peaje 2", "peaje 3", "peaje 4", "peaje 5", "peaje 6"]);
      assertStringIncludes(short, "older matches not shown");
    },
    {},
    [
      ...[0, 1, 2, 3, 4, 5].map((n) => row(n, long(n))),
      ...[0, 1, 2, 3, 4, 5, 6].map((n) => row(10 + n, `peaje ${n}`)),
    ],
  );
});

Deno.test("search shows a sentence once: a mirror copy is not a hit, and a shared instant pages whole", async () => {
  // the CC of a turn into the principal's chat carries `extra.via` — the same words as the
  // mind row, on another surface. Search finds the original and stays quiet about the copy.
  // Paging: `before` is strict, so when the row past the cut shares the oldest hit's
  // instant, that instant moves whole to the next page rather than losing a row to the cut.
  const row = (
    id: string,
    iso: string,
    text: string,
    conv = "gira",
    extra?: Record<string, unknown>,
  ): Draft<MessageEvent> => ({
    ts: iso,
    type: "message",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: conv, kind: "group", name: "Gira Norte" },
      sender: { address: "german", name: "Germán" },
      external_id: id,
    },
    parts: [{ type: "text", kind: "text", text }],
    ...(extra ? { extra } : {}),
  });
  await scenario(
    [
      ok([{ kind: "tool_use", name: "search", input: { text: "nafta" } }], "tool_use"),
      ok([{ kind: "tool_use", name: "search", input: { in: "gira", limit: 2 } }], "tool_use"),
      ok([{
        kind: "tool_use",
        name: "search",
        input: { in: "gira", before: "2026-09-04T12:02:00Z" },
      }], "tool_use"),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("qué gastamos"));
      await waitFor(async () => (await read("tool_result")).length === 3);
      const [once, first, second] = (await read("tool_result"))
        .map((e) => (e as ToolResultEvent).parts[0].data.output as string);
      assertEquals(once.match(/nafta/g)?.length, 1); // the copy did not match beside its original
      // three rows, two on one instant, a page of two: the page holds the one row that
      // stands alone above the cut, and the next page opens on the whole shared instant
      assertEquals(first.match(/<msg /g)?.length, 1);
      assertStringIncludes(first, ">peaje</msg>");
      assertMatch(first, /before="2026-09-04T12:02:00(\.000)?Z" to read on —$/);
      assertEquals(second.match(/<msg /g)?.length, 2);
      assertStringIncludes(second, ">nafta</msg>");
      assertStringIncludes(second, ">aceite</msg>");
    },
    {},
    [
      row("w1", "2026-09-04T12:01:00Z", "nafta"),
      row("w2", "2026-09-04T12:01:00Z", "aceite"),
      row("w3", "2026-09-04T12:02:00Z", "peaje"),
      row("w4", "2026-09-04T12:03:00Z", "nafta", "mind@agent", {
        via: { event: "w1", service: "local", conversation: "gira" },
      }),
    ],
  );
});

Deno.test("search around: a match among its neighbours, stretches merged, the gap between them said", async () => {
  // eight lines in one room, two of them matches three lines apart: `around: 1` reads the
  // line either side of each. The two stretches do not touch, so a `…` line stands
  // between them; a third match next to the second shares its stretch and adds no gap.
  // The first three rows share one SECOND — a burst as WhatsApp stamps it — and the context
  // still finds the neighbours, because the bounds are the log's order, not the clock's.
  const row = (m: number, text: string): Draft<MessageEvent> => ({
    ts: `2026-09-04T12:${String(Math.max(m, 3)).padStart(2, "0")}:00Z`,
    type: "message",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "gira", kind: "group", name: "Gira Norte" },
      sender: { address: "german", name: "Germán" },
    },
    parts: [{ type: "text", kind: "text", text }],
  });
  await scenario(
    [
      ok([{ kind: "tool_use", name: "search", input: { text: "nafta", around: 1 } }], "tool_use"),
      ok([{ kind: "tool_use", name: "search", input: { text: "nafta", around: 99 } }], "tool_use"),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("qué gastamos"));
      await waitFor(async () => (await read("tool_result")).length === 2);
      const [page, refused] = (await read("tool_result")).map((e) => e as ToolResultEvent);
      const text = page.parts[0].data.output as string;
      const shown = [...text.matchAll(/<msg [^>]*>([^<]*)<\/msg>|^(… .*)$/gm)]
        .map((m) => m[1] ?? m[2]);
      assertEquals(shown, [
        "salida",
        "nafta",
        "peaje",
        "… lines between, not shown",
        "vuelta",
        "nafta de nuevo",
        "aceite y nafta",
        "fin",
      ]);
      // the matches, and only they, wear the mark, before where the session holds them
      assertEquals(
        [...text.matchAll(/<msg [^>]* match seen="window">([^<]*)</g)].map((m) => m[1]),
        ["nafta", "nafta de nuevo", "aceite y nafta"],
      );
      assertStringIncludes(JSON.stringify(refused.parts), "around is an integer, 0–10: got 99");
    },
    {},
    [
      row(1, "salida"),
      row(2, "nafta"),
      row(3, "peaje"),
      row(4, "mate"),
      row(5, "vuelta"),
      row(6, "nafta de nuevo"),
      row(7, "aceite y nafta"),
      row(8, "fin"),
    ],
  );
});

Deno.test("a principal's answer settles the gate: /y runs the call, /n refuses it in their words", async () => {
  // the door and the mirror both log an answer as its settlement, signed and carrying the
  // line; xi reads the settlement and nothing else. Their rows carry the principal stamp:
  // agent.id, no turn_id (§3).
  const says = (text: string): Draft<MessageEvent> => ({
    ts: new Date().toISOString(),
    type: "message",
    agent: { id: "a1", session_id: "mind" },
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "mind@a1" },
      sender: { address: "matias", name: "Matías" },
    },
    parts: [{ type: "text", kind: "text", text }],
  });

  // /y — the send goes out
  await scenario(
    [
      ok(
        [{ kind: "tool_use", name: "send", input: { to: "wa:x", text: "hi", connection: "wa" } }],
        "tool_use",
      ),
      ok([], "end_turn"),
    ],
    async ({ publish, publishAll, read }) => {
      await publish(says("mandale"));
      await waitFor(async () => (await read("permission_request")).length === 1);
      await answering({ read, publishAll }, { line: "/y" });
      await waitFor(async () =>
        (await read("message")).some((e) => e.envelope.conversation.address === "wa:x")
      );
      const [verdict] = await read("permission_response");
      assert(verdict.type === "permission_response");
      assertEquals(verdict.parts[0].data.behavior, "allow");
    },
    { gate: (name) => name === "send" ? "ask" : "allow" },
  );

  // /n <reason> — the refusal reaches the model with the principal's words in it: the ask
  // and its ruling stand in the room, and the turn the deny wakes reads both
  const seen: string[] = [];
  const script = scripted([
    ok(
      [{ kind: "tool_use", name: "send", input: { to: "wa:x", text: "hi", connection: "wa" } }],
      "tool_use",
    ),
    ok([], "end_turn"),
    ok([{ kind: "assistant", text: "lo reescribo" }], "end_turn"),
  ]);
  const watching: ModelTransport = (params, emit) => {
    seen.push(JSON.stringify(params));
    return script.transport(params, emit);
  };
  await scenario(
    [],
    async ({ publish, publishAll, read }) => {
      await publish(says("mandale"));
      await waitFor(async () => (await read("permission_request")).length === 1);
      const [req] = await read("permission_request");
      await waitFor(() => Promise.resolve(script.calls() === 2));
      await answering({ read, publishAll }, { line: "/n muy formal, reescribilo" });
      await waitFor(() => Promise.resolve(script.calls() === 3));
      assertEquals((await read("tool_result")).filter((e) => e.payload?.gated), []);
      const handle = shortId(req.payload!.ref_id as string);
      assert(!seen[2].includes("<permission_request"));
      assertStringIncludes(
        seen[2],
        `<permission_response re=\\"${handle}\\" principal=\\"Ana\\" verdict=\\"deny\\" ` +
          `scope=\\"once\\"`,
      );
      assertStringIncludes(seen[2], "muy formal, reescribilo</permission_response>");
      assertEquals(
        (await read("message")).filter((e) => e.envelope.conversation.address === "wa:x").length,
        0,
      );
    },
    { gate: (name) => name === "send" ? "ask" : "allow" },
    [],
    { transport: watching },
  );

  // a line is conversation, whatever it says: a `/y` that reaches the mind as a message
  // settles nothing — only a settlement does, and the gate keeps waiting
  await scenario(
    [
      ok(
        [{ kind: "tool_use", name: "send", input: { to: "wa:x", text: "hi", connection: "wa" } }],
        "tool_use",
      ),
      ok([], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(says("mandale"));
      await waitFor(async () => (await read("permission_request")).length === 1);
      await publish(says("/y"));
      await new Promise((r) => setTimeout(r, 250));
      assertEquals((await read("permission_response")).length, 0);
      assertEquals(
        (await read("message")).filter((e) => e.envelope.conversation.address === "wa:x").length,
        0,
      );
    },
    { gate: (name) => name === "send" ? "ask" : "allow" },
  );
});

Deno.test("two cards open: a bare /y settles the newest, a handle its own — the other stays open", async () => {
  await scenario(
    [
      ok([
        { kind: "tool_use", name: "send", input: { to: "wa:a", text: "uno", connection: "wa" } },
        { kind: "tool_use", name: "send", input: { to: "wa:b", text: "dos", connection: "wa" } },
      ], "tool_use"),
      ok([], "end_turn"),
      ok([], "end_turn"),
      ok([], "end_turn"),
    ],
    async ({ publish, publishAll, read }) => {
      await publish({ ...principalMsg("mandá los dos"), agent: { id: "a1", session_id: "mind" } });
      await waitFor(async () => (await read("permission_request")).length === 2);
      const cards = await read("permission_request");
      const to = async (addr: string) =>
        (await read("message")).filter((e) => e.envelope.conversation.address === addr).length;

      // a bare word: the newest card, and only it
      await answering({ read, publishAll }, { line: "/y" });
      await waitFor(async () => await to("wa:b") === 1);
      await new Promise((r) => setTimeout(r, 250)); // quiescence
      assertEquals(
        (await read("permission_response")).map((r) => r.payload?.ref_id),
        [cards[1].payload?.ref_id],
      );
      assertEquals(await to("wa:a"), 0);

      // a handle: the card it names
      await answering({ read, publishAll }, {
        line: `/y ${shortId(cards[0].payload!.ref_id as string)}`,
      });
      await waitFor(async () => await to("wa:a") === 1);
      assertEquals((await read("permission_response")).length, 2);
      assertEquals((await read("error")).length, 0);
    },
    { gate: (name) => name === "send" ? "ask" : "allow" },
  );
});

Deno.test("two cards open: `/y all` settles the whole pile in one line (§9)", async () => {
  const says = (text: string): Draft<MessageEvent> => ({
    ts: new Date().toISOString(),
    type: "message",
    agent: { id: "a1", session_id: "mind" },
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "mind@a1" },
      sender: { address: "matias", name: "Matías" },
    },
    parts: [{ type: "text", kind: "text", text }],
  });

  await scenario(
    [
      ok([
        { kind: "tool_use", name: "send", input: { to: "wa:a", text: "uno", connection: "wa" } },
        { kind: "tool_use", name: "send", input: { to: "wa:b", text: "dos", connection: "wa" } },
      ], "tool_use"),
      ok([], "end_turn"),
      ok([], "end_turn"),
    ],
    async ({ publish, publishAll, read }) => {
      await publish(says("mandá los dos"));
      await waitFor(async () => (await read("permission_request")).length === 2);
      const cards = await read("permission_request");

      // `all` IS the answer to "which one" — both, and both go out
      await answering({ read, publishAll }, { line: "/y all" });
      await waitFor(async () => (await read("permission_response")).length === 2);
      const settled = await read("permission_response");
      assertEquals(
        settled.map((s) => s.payload?.ref_id),
        cards.map((c) => c.payload?.ref_id), // asked order, answered in order
      );
      await waitFor(async () => {
        const sent = new Set((await read("message")).map((e) => e.envelope.conversation.address));
        return sent.has("wa:a") && sent.has("wa:b");
      });
      // the line rides the first settlement only: the room draws it once
      assertEquals(settled.map((s) => textOf(s)), ["/y all", ""]);
      assertEquals((await read("error")).length, 0);
      await new Promise((r) => setTimeout(r, 250)); // quiescence
      assertEquals((await read("permission_response")).length, 2);
    },
    { gate: (name) => name === "send" ? "ask" : "allow" },
  );
});

Deno.test("a standing verdict is REMEMBERED: /y conv settles that conversation's gate (§9)", async () => {
  await scenario(
    [
      ok(
        [{ kind: "tool_use", name: "send", input: { to: "wa:x", text: "uno", connection: "wa" } }],
        "tool_use",
      ),
      ok([{ kind: "assistant", text: "pedido" }], "end_turn"),
      // the send's outcome is quiet: it opens no turn of its own
      ok(
        [{ kind: "tool_use", name: "send", input: { to: "wa:x", text: "dos", connection: "wa" } }],
        "tool_use",
      ),
      ok([{ kind: "assistant", text: "listo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("mandale uno"));
      await waitFor(async () => (await read("permission_request")).length === 1);
      const [req] = await read("permission_request");
      assert(req.type === "permission_request");
      // the verdict, scoped: allow this CONVERSATION from now on (`/y conv` on a surface)
      await publish({
        ts: new Date().toISOString(),
        type: "permission_response",
        payload: { ref_id: req.payload.ref_id },
        envelope: {
          service: "local",
          connection_address: "default",
          conversation: { address: "mind@a1" },
        },
        parts: [{
          type: "data",
          kind: "permission_response",
          data: { behavior: "allow", scope: "conversation" },
        }],
      });
      // the errand dispatches the queued send…
      await waitFor(async () =>
        (await read("message")).some((e) => e.envelope.conversation.address === "wa:x")
      );
      // …and the NEXT send to wa:x runs unasked: the remembered row outranks the base `ask`
      await publish(principalMsg("mandale dos"));
      await waitFor(async () =>
        (await read("message"))
          .filter((e) => e.envelope.conversation.address === "wa:x").length === 2
      );
      assertEquals((await read("permission_request")).length, 1); // asked once, ever
    },
    // the base table asks for send — no `gate` override: the COMPILED table is the subject
    { gate: undefined, rules: [{ tool: "send", action: "ask" }, { tool: "*", action: "allow" }] },
  );
});

Deno.test("a standing verdict is PINNED: the ruled conversation runs, its neighbour asks", async () => {
  await scenario(
    [
      ok(
        [{ kind: "tool_use", name: "send", input: { to: "wa:x", text: "uno", connection: "wa" } }],
        "tool_use",
      ),
      ok([{ kind: "assistant", text: "pedido" }], "end_turn"),
      // the send's outcome is quiet: it opens no turn of its own
      ok(
        [{ kind: "tool_use", name: "send", input: { to: "wa:y", text: "dos", connection: "wa" } }],
        "tool_use",
      ),
      ok([{ kind: "assistant", text: "pedido de nuevo" }], "end_turn"),
    ],
    async ({ publish, read }) => {
      await publish(principalMsg("mandale uno"));
      await waitFor(async () => (await read("permission_request")).length === 1);
      const [req] = await read("permission_request");
      assert(req.type === "permission_request");
      await publish({
        ts: new Date().toISOString(),
        type: "permission_response",
        payload: { ref_id: req.payload.ref_id },
        envelope: {
          service: "local",
          connection_address: "default",
          conversation: { address: "mind@a1" },
        },
        parts: [{
          type: "data",
          kind: "permission_response",
          data: { behavior: "allow", scope: "conversation" },
        }],
      });
      await waitFor(async () =>
        (await read("message")).some((e) => e.envelope.conversation.address === "wa:x")
      );

      // a send to a DIFFERENT conversation: the remembered row names wa:x, so it does not
      // match, and the base `ask` decides again — one standing yes is not a general one
      await publish(principalMsg("mandale dos"));
      await waitFor(async () => (await read("permission_request")).length === 2);
      const [, second] = await read("permission_request");
      assert(second.type === "permission_request");
      assertEquals(second.parts[0].data.call, "send(to: wa:y, connection: wa, text: dos)");
      assertEquals(
        (await read("message")).filter((e) => e.envelope.conversation.address === "wa:y").length,
        0,
      );
    },
    { gate: undefined, rules: [{ tool: "send", action: "ask" }, { tool: "*", action: "allow" }] },
  );
});

Deno.test("cancel: the agent withdraws one of two asks — and a bare /y settles the other", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  let last: Anthropic.MessageCreateParamsNonStreaming | undefined;
  const script: Anthropic.Message[] = [
    ok([
      { kind: "tool_use", name: "send", input: { to: "wa:x", text: "uno", connection: "wa" } },
      { kind: "tool_use", name: "send", input: { to: "wa:y", text: "dos", connection: "wa" } },
    ], "tool_use"),
  ];
  const transport: ModelTransport = (params) => {
    last = params;
    return Promise.resolve(script.shift() ?? ok([]));
  };
  const says = (text: string): Draft<MessageEvent> => ({
    ...principalMsg(text),
    agent: { id: "a1", session_id: "mind" },
  });
  const config = { ...CONFIG, gate: (name: string) => name === "send" ? "ask" : "allow" };
  const ports = { log, docs: await docsAt(`${dir}/docs`), transport };
  await log.upsertConnections([WA]);
  try {
    await log.publish(says("mandale a los dos"));
    await xi(config, ports); // the turn that calls both sends
    await xi(config, ports); // act: two cards up, both calls answered pending_approval
    const cards = await log.read({ types: ["permission_request"] });
    assertEquals(cards.length, 2);
    const [a, b] = cards;
    const id = shortId(a.payload!.ref_id as string);
    script.push(
      ok([{ kind: "tool_use", name: "cancel", input: { id } }], "tool_use"),
      ok([{ kind: "assistant", text: "retirado, queda el otro" }]),
    );
    await xi(config, ports); // the think that cancels — its anchor is where the id came from
    assertStringIncludes(JSON.stringify(last?.messages.at(-1)?.content), `id ${id}`);
    await xi(config, ports); // act: the withdrawal
    // the settlement is the model's own doing: turn-marked, naming the card's call
    const [resp] = await log.read({ types: ["permission_response"] });
    assert(resp.type === "permission_response");
    assertEquals(resp.payload.ref_id, a.payload!.ref_id);
    assert(resp.payload.turn_id !== undefined);
    assertStringIncludes(String(resp.parts[0].data.reason), "withdrawn");
    assertEquals(resp.parts[0].text, "send(to: wa:x, connection: wa, text: uno)");
    await xi(config, ports); // the closing turn — the cancel's own result is the record…
    // …so no errand ever follows it, and the withdrawn call never runs
    assertEquals(
      (await log.read({ types: ["tool_result"] })).filter((e) => e.payload?.gated),
      [],
    );
    const to = async (addr: string) =>
      (await log.read({ types: ["message"] })).filter((e) =>
        e.envelope.conversation.address === addr
      );
    assertEquals(await to("wa:x"), []);
    // one card stands, and the principal's bare word answers it
    await answering({
      read: (type) => log.read(type ? { types: [type] } : undefined),
      publishAll: (es) => log.publish(es),
    }, { line: "/y" });
    await xi(config, ports); // verdict lands and the errand runs, one invocation
    assertEquals((await to("wa:y")).length, 1);
    const outcome = (await log.read({ types: ["tool_result"] })).find((e) => e.payload?.gated);
    assert(outcome?.type === "tool_result");
    assertEquals(outcome.payload.ref_id, b.payload!.ref_id);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a conditional doc loads while its conversation has an event in the window, and is indexed otherwise", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  let last: Anthropic.MessageCreateParamsNonStreaming | undefined;
  const transport: ModelTransport = (params) => {
    last = params;
    return Promise.resolve(ok([{ kind: "assistant", text: "ok" }], "end_turn"));
  };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  const conditional = (service: string, address: string, body: string) =>
    `---\nload: conditional\nkeywords: [teacher]\nconversations: [${service}:${address}]\n---\n${body}\n`;
  try {
    await Deno.mkdir(`${dir}/docs/agents/a1`, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/docs/agents/a1/ana.md`,
      conditional("local", "mind@a1", "Ana prefers short answers."),
    );
    await Deno.writeTextFile(
      `${dir}/docs/shared/mars.md`,
      conditional("whatsapp", "5491155550121", "Write to Mars in haiku."),
    );
    await log.publish(principalMsg("hola"));
    await xi(CONFIG, ports);
    const system = (last!.system as { text: string }[]).map((b) => b.text).join("");
    assertStringIncludes(
      system,
      `[${dir}/docs/agents/a1/ana.md] 1% of 2,200 chars\nAna prefers short answers.`,
    );
    assertEquals(system.includes("haiku"), false, "a chat out of view loads no body");
    assertStringIncludes(
      system,
      `- [${dir}/docs/shared/mars.md] 1% of 2,200 chars · keywords: teacher`,
    );
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a doc for other agents is nowhere in the prompt: no body, no index line; one for this agent loads", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  let last: Anthropic.MessageCreateParamsNonStreaming | undefined;
  const transport: ModelTransport = (params) => {
    last = params;
    return Promise.resolve(ok([{ kind: "assistant", text: "ok" }], "end_turn"));
  };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  const scoped = (agents: string, body: string) =>
    `---\nkind: instruction\nload: conditional\nkeywords: [ledger]\nagents: ${agents}\n---\n${body}\n`;
  try {
    await Deno.writeTextFile(`${dir}/docs/system/mine.md`, scoped("[a1]", "Keep the ledger."));
    await Deno.writeTextFile(`${dir}/docs/system/theirs.md`, scoped("[sonar]", "Sonar's rules."));
    await log.publish(principalMsg("hola"));
    await xi(CONFIG, ports);
    const system = (last!.system as { text: string }[]).map((b) => b.text).join("");
    assertStringIncludes(system, `[${dir}/docs/system/mine.md]\nKeep the ledger.`);
    assertEquals(system.includes("Sonar's rules"), false, "another agent's doc loads no body");
    assertEquals(system.includes("theirs.md"), false, "…and no index line points at it");
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("search by keyword: a doc for other agents names nothing to this one", async () => {
  // the profile is sonar's alone: a1's search finds neither it nor, through it, the chat
  const root = await Deno.makeTempDir();
  await laid(root);
  const handle = `${root}/system/juan.md`;
  await Deno.writeTextFile(
    handle,
    "---\nkind: memory\nload: conditional\nagents: [sonar]\nkeywords: [el Juancho]\n" +
      "conversations: [whatsapp:5492610000001]\n---\nAmigo de la secundaria.\n",
  );
  const old: Draft<MessageEvent> = {
    ts: new Date(Date.now() - 40 * 3_600_000).toISOString(),
    type: "message",
    envelope: {
      service: "whatsapp",
      connection_address: WA.address,
      conversation: { address: "5492610000001", kind: "direct", name: "Juan P" },
      sender: { address: "5492610000001", name: "Juan P" },
    },
    parts: [{ type: "text", kind: "text", text: "che, el sábado?" }],
  };
  try {
    await scenario(
      [
        ok([{ kind: "tool_use", name: "search", input: { in: "el juancho" } }], "tool_use"),
        ok([{ kind: "assistant", text: "listo" }], "end_turn"),
      ],
      async ({ publish, read }) => {
        await publish(principalMsg("qué me dijo el Juancho"));
        await waitFor(async () => (await read("tool_result")).length === 1);
        const [result] = await read("tool_result");
        const said = JSON.stringify((result as ToolResultEvent).parts);
        assertEquals(said.includes("juan.md"), false, "the doc is not named");
        assertEquals(said.includes("Amigo de la secundaria"), false, "nor read");
        assertEquals(said.includes("che, el sábado?"), false, "nor its chat reached");
      },
      {},
      [old],
      { docs: await docsAt(root) },
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("the roster: the prefix splits it into who steers this agent and everyone else", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  let last: Anthropic.MessageCreateParamsNonStreaming | undefined;
  const transport: ModelTransport = (params) => {
    last = params;
    return Promise.resolve(ok([{ kind: "assistant", text: "ok" }], "end_turn"));
  };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  try {
    await log.putAgents([
      { agentId: "a1", mind: "mind@a1", principals: ["matias"] },
      // the one who steers: a person alone, no session of their own (§4)
      {
        agentId: "matias",
        mind: "mind@matias",
        name: "Matías",
        phone: "+549",
        settings: { mind: false },
      },
      { agentId: "sol", mind: "mind@sol", name: "Sol", email: "sol@x.io" },
    ]);
    await log.publish(principalMsg("hola"));
    await xi(CONFIG, ports);
    const env = (last!.system as { text: string }[]).at(-1)!.text;
    assertStringIncludes(env, "## Principals\n\n- matias · name: Matías · phone: +549");
    assertStringIncludes(env, "## Agents\n\n- sol · name: Sol · email: sol@x.io");
    assertEquals(env.includes("- a1"), false, "self is the `self:` line, not a member of either");

    // an agent that reaches only its principal's own is told of its principals alone: the
    // others are taken out of what it was told, from its next turn
    await log.setConfig([{ scope: "agents.a1", key: "reach", value: "own" }]);
    await log.publish(principalMsg("y ahora?"));
    await xi(CONFIG, ports);
    const told = JSON.stringify(last!.messages.at(-1));
    assertStringIncludes(told, "Environment — edited");
    assertStringIncludes(told, "- ## Agents\\n- \\n- - sol · name: Sol · email: sol@x.io");
    assertEquals(told.includes("- - matias"), false);
  } finally {
    await log.close();
  }
});

Deno.test("the surfaces: the prefix names them, the anchor lists the ones that are down", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  let last: Anthropic.MessageCreateParamsNonStreaming | undefined;
  const transport: ModelTransport = (params) => {
    last = params;
    return Promise.resolve(ok([{ kind: "assistant", text: "ok" }], "end_turn"));
  };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport };
  const config = { ...CONFIG, timezone: "UTC" };
  try {
    await members(log, "a2");
    await log.upsertConnections([
      // owned by a1 and down: the bridge said so, stamped
      {
        service: "whatsapp",
        address: "549",
        agentId: "a1",
        extra: { state: "signed_out", signed_out_at: "2026-09-07T14:02:00Z" },
      },
      // the org's, up — and named by its url, not its opaque id
      {
        service: "slack",
        address: "T1:U9",
        credentialKey: "slack:T1:org",
        extra: { url: "acme.slack.com" },
      },
      { service: "slack", address: "T1" }, // the stub: gates ingest, nobody's voice
      { service: "google", address: "other@x.io", agentId: "a2" }, // another agent's
      // a1's, kept to its chat with itself, and down: no voice, but its owner's lines stop
      {
        service: "telegram",
        address: "700",
        agentId: "a1",
        extra: {
          self_only: true,
          mirrors: { self: "700" },
          state: "signed_out",
          signed_out_at: "2026-09-07T15:00:00Z",
        },
      },
    ]);
    await log.publish(principalMsg("hola"));
    await xi(config, ports);
    const env = (last!.system as { text: string }[]).at(-1)!.text; // the closing section
    assertStringIncludes(
      env,
      "## Connections\n\n- slack · acme.slack.com (org)\n- whatsapp · 549 (yours)",
    );
    assert(!env.includes("T1 ("), "the stub is not a surface");
    assert(!env.includes("other@x.io"), "another agent's grant is not this agent's surface");
    assert(!env.includes("telegram"), "a self-only account is no surface to speak on");
    const anchor = JSON.stringify(last?.messages.at(-1)?.content);
    assertStringIncludes(anchor, "down — 2 connections:");
    assertStringIncludes(anchor, "· 549 — whatsapp, signed out since 7 Sep 14:02");
    assertStringIncludes(anchor, "· 700 — telegram, signed out since 7 Sep 15:00");
    assert(!anchor.includes("slack"), "an up surface is not listed — silence means up");
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the anchor's `today` and `tomorrow`: the calendar and the dated lines of every doc it reads (§5)", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  let last: Anthropic.MessageCreateParamsNonStreaming | undefined;
  const transport: ModelTransport = (params) => {
    last = params;
    return Promise.resolve(ok([]));
  };
  const config = { ...CONFIG, timezone: "UTC" };
  const docs = await docsAt(`${dir}/docs`);
  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  const shown = `${now.getUTCDate()} ${MONTHS[now.getUTCMonth()]}`;
  const next = new Date(now.getTime() + 864e5).toISOString().slice(0, 10);
  try {
    await Deno.mkdir(`${dir}/docs/agents/a1/memories`, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/docs/agents/a1/memories/grabaciones.md`,
      `---\nkind: memory\nload: lazy\n---\n# Grabaciones\n## Por grabar\n` +
        `- [ ] @${shown} 23:58 Leo V graba su set #grabacion (2 Nov, 8be1d0)\n` +
        `- @${date} cumple de Lu\n` +
        `- @${next} 17:30 remind 1 day before at 10:00 Greta graba\n` +
        `- @2030-03-04 9:30 lo de marzo\n`,
    );
    await Deno.mkdir(`${dir}/docs/shared`, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/docs/shared/equipo.md`,
      `---\nkind: memory\nload: lazy\n---\n- @${date} 23:59 every day Mirar la agenda\n`,
    );
    await log.upsertConnections([{ service: "google", address: "me@x.com", agentId: "a1" }]);
    await log.publish({
      ts: now.toISOString(),
      type: "message",
      envelope: {
        service: "google",
        connection_address: "me@x.com",
        conversation: { address: "me@x.com", kind: "broadcast", name: "Personal" },
        external_id: "calendar:me@x.com:g1",
      },
      parts: [{
        type: "data",
        kind: "calendar",
        data: {
          gid: "g1",
          title: "Dentista",
          start: `${date}T23:30:00Z`,
          end: `${date}T23:45:00Z`,
        },
      }],
    } as Draft<MessageEvent>);
    await log.publish(principalMsg("hola"));
    await xi(config, { log, docs, transport });
    const anchor = JSON.stringify(last?.messages.at(-1)?.content);
    assertStringIncludes(anchor, "today — 4:");
    assertStringIncludes(anchor, "· cumple de Lu — memories/grabaciones › Por grabar");
    assertStringIncludes(anchor, "· 23:30-23:45 Dentista — calendar Personal");
    assertStringIncludes(
      anchor,
      "· 23:58 [ ] Leo V graba su set #grabacion — memories/grabaciones › Por grabar",
    );
    // a shared doc's line is the agent's to see too, named under its scope
    assertStringIncludes(anchor, "· 23:59 Mirar la agenda — shared/equipo, every day");
    assertStringIncludes(anchor, "tomorrow — 2:");
    assertStringIncludes(
      anchor,
      "· 17:30 Greta graba — memories/grabaciones › Por grabar, remind 1 day before at 10:00",
    );
    assert(!anchor.includes("lo de marzo"), "a day past tomorrow is in its doc, not the anchor");
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("xi returns what it decided, and discloses it the moment it decides", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  const { transport } = scripted([ok([{ kind: "assistant", text: "hola" }])]);
  const seen: [string, string | undefined][] = [];
  const ports: XiPorts = {
    log,
    docs: await docsAt(`${dir}/docs`),
    transport,
    onDecision: (v, cursor) => seen.push([v, cursor]),
  };
  try {
    // an empty log owes nothing — and the disclosure says so before the invocation ends
    assertEquals(await xi(CONFIG, ports), "ignore");
    assertEquals(seen, [["ignore", undefined]]);
    const m = (await log.publish(principalMsg("hola")))!;
    // the verdict comes back at the end; the disclosure carried the read's last event
    assertEquals(await xi(CONFIG, ports), "think");
    assertEquals(seen[1], ["think", m.id]);
    // quiescence again — the cursor now covers the turn's own closing
    assertEquals(await xi(CONFIG, ports), "ignore");
    const last = (await log.read()).at(-1)!;
    assertEquals(seen[2], ["ignore", last.id]);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a turn that ends in a terminal error discloses the idle it leaves", async () => {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  // a 401 is not weather: nu writes it as the turn's terminal row without a retry
  const { transport } = scripted([Object.assign(new Error("401 invalid key"), { status: 401 })]);
  const seen: [string, string | undefined][] = [];
  const ports: XiPorts = {
    log,
    docs: await docsAt(`${dir}/docs`),
    transport,
    onDecision: (v, cursor) => seen.push([v, cursor]),
  };
  try {
    const m = (await log.publish(principalMsg("hola")))!;
    assertEquals(await xi(CONFIG, ports), "think");
    const err = (await log.read()).at(-1)!;
    assertEquals(err.type, "error");
    // the error row wakes no invocation, so the turn's end is the one place this is said
    assertEquals(seen, [["think", m.id], ["ignore", err.id]]);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a tool's attachment outside the agent's ground is refused, and the result says so", async () => {
  const ground = await Deno.realPath(await Deno.makeTempDir());
  const home = `${ground}/agents/a1`;
  await Deno.mkdir(home, { recursive: true });
  await Deno.mkdir(`${ground}/log`, { recursive: true });
  await Deno.writeTextFile(`${home}/mine.png`, "\x89PNG");
  await Deno.writeTextFile(`${ground}/log/log.db`, "sqlite");
  const attach = {
    spec: { name: "attach", input_schema: { type: "object" as const } },
    // a bytes read as `aread` reports one: the output plus the paths it read
    execute: () =>
      Promise.resolve({ output: "read two", files: [`${home}/mine.png`, `${ground}/log/log.db`] }),
  };
  try {
    await scenario(
      [
        ok([{ kind: "tool_use", name: "attach", input: {} }], "tool_use"),
        ok([{ kind: "assistant", text: "ok" }], "end_turn"),
      ],
      async ({ publish, read }) => {
        await publish(principalMsg("look at both"));
        await waitFor(async () => (await read("tool_result")).length === 1);
        const [result] = await read("tool_result") as ToolResultEvent[];
        // the agent's own file rides, kept, named by its path; the substrate's does not, and
        // the refusal is in the output
        const kept = result.parts.filter((p) => p.type === "file");
        assertEquals(kept.length, 1);
        assert(kept[0].file.uri.startsWith("storage://media/"));
        assertEquals(result.extra?.paths, { [kept[0].file.uri]: "mine.png" });
        assertStringIncludes(String(result.parts[0].data.output), "attachment refused");
        assertStringIncludes(String(result.parts[0].data.output), "log.db");
      },
      {},
      [],
      {
        exec: { attach },
        files: localFiles({ home, roots: [home] }, fileStorage(`${ground}/data`)),
      },
    );
  } finally {
    await Deno.remove(ground, { recursive: true });
  }
});

/* ── the decision model (§2): a room judged once, its light deciding the wake ── */

/** A line in a world room, the way a wire lands it. */
function worldMsg(room: string, text: string): Draft<MessageEvent> {
  return {
    ts: new Date().toISOString(),
    type: "message",
    envelope: {
      service: "whatsapp",
      connection_address: "5491100000000",
      conversation: { address: room, name: room, kind: "direct" },
      sender: { address: room, name: "Facu" },
    },
    parts: [{ type: "text", kind: "text", text }],
  };
}

/** The agent's last look, a minute ago: a closing in its own room, so the digest is not due. */
function lookedNow(): Draft<MessageEvent> {
  return {
    ...principalMsg("<|SILENCE|>"),
    agent: { id: "a1", session_id: "mind" },
    payload: { turn_id: "T0" },
    extra: { silence: true },
  };
}

async function judging(
  color: string,
  f: (
    r: {
      log: Log;
      ports: XiPorts;
      config: AgentConfig;
      judged: () => number;
      thought: () => number;
      asked: Parameters<ModelTransport>[0][];
      docs: string;
    },
  ) => Promise<void>,
  text = `{"reason":"r","color":"${color}"}`,
) {
  const dir = await Deno.makeTempDir();
  const log = await orgLog(dir);
  await log.upsertConnections([WA]);
  let judged = 0;
  const asked: Parameters<ModelTransport>[0][] = [];
  const decision: ModelTransport = (params) => {
    judged++;
    asked.push(params);
    return Promise.resolve(canned([{ kind: "assistant", text }]));
  };
  const { transport, calls } = scripted([]);
  const config: AgentConfig = {
    ...CONFIG,
    digestAfterMessages: 25,
    decision: { enabled: true, model: "claude-haiku-5-5", effort: "low" },
  };
  const ports: XiPorts = { log, docs: await docsAt(`${dir}/docs`), transport, decision };
  try {
    await f({
      log,
      ports,
      config,
      judged: () => judged,
      thought: calls,
      asked,
      docs: `${dir}/docs`,
    });
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("decision: a green room is judged once and wakes the mind; its light is never news", async () => {
  await judging("green", async ({ log, ports, config, judged, thought }) => {
    await log.publish(lookedNow());
    await log.publish(worldMsg("5491133", "estoy abajo"));
    assertEquals(await xi(config, ports), "think");
    assertEquals(judged(), 1);
    assertEquals(thought(), 1);
    const lights = await log.read({ types: ["light"] });
    assertEquals(lights.length, 1);
    assertEquals((lights[0] as LightEvent).parts[0].data.color, "green");
    // the turn closed over the news: the next look judges nothing and has nothing to do
    assertEquals(await xi(config, ports), "ignore");
    assertEquals(judged(), 1);
  });
});

Deno.test("decision: the judge reads the principal's word and the room's own profile, not another room's", async () => {
  await judging("yellow", async ({ log, ports, config, asked, docs }) => {
    await Deno.mkdir(`${docs}/agents/a1/profiles`, { recursive: true });
    await Deno.writeTextFile(
      `${docs}/agents/a1/instructions.md`,
      "---\nkind: instruction\nload: always\n---\n- A Facu se le contesta al toque.\n",
    );
    const profile = (who: string, address: string, body: string) =>
      Deno.writeTextFile(
        `${docs}/agents/a1/profiles/${who}.md`,
        `---\nkind: memory\ndescription: ${who}\nload: conditional\n` +
          `conversations: [whatsapp:${address}]\n---\n${body}\n`,
      );
    await profile("facu", "5491133", "Facu, amigo de la facultad.");
    await profile("ana", "5491144", "Ana, del gimnasio.");
    await log.publish(lookedNow());
    await log.publish(worldMsg("5491133", "¿y?"));
    await xi(config, ports);
    const system = JSON.stringify(asked[0].system);
    assertStringIncludes(system, "A Facu se le contesta al toque.");
    const room = String(asked[0].messages[0].content);
    assertStringIncludes(room, "About this room [profiles/facu]:\nFacu, amigo de la facultad.");
    assertEquals(room.includes("gimnasio"), false);
  });
});

Deno.test("decision: a red room is judged once, and the mind stays asleep on it", async () => {
  await judging("red", async ({ log, ports, config, judged, thought }) => {
    await log.publish(lookedNow());
    await log.publish(worldMsg("5491133", "nos hablamos"));
    assertEquals(await xi(config, ports), "ignore");
    assertEquals(await xi(config, ports), "ignore");
    assertEquals(judged(), 1); // the light covers the room: no second call
    assertEquals(thought(), 0);
    assertEquals((await log.read({ types: ["light"] })).length, 1);
  });
});

Deno.test("decision: an answer that cannot be read is asked for once, and leaves the room to the ladder as it stands", async () => {
  const error = console.error;
  const said: string[] = [];
  console.error = (line: string) => said.push(line);
  try {
    await judging("yellow", async ({ log, ports, config, judged, thought }) => {
      await log.publish(lookedNow());
      await log.publish(worldMsg("5491133", "estoy abajo"));
      assertEquals(await xi(config, ports), "ignore");
      assertEquals(await xi(config, ports), "ignore");
      assertEquals(judged(), 1); // the same news is not paid for again
      assertEquals(said.filter((line) => line.startsWith("[decision]")).length, 1);
      // a line after it is news nobody judged
      await log.publish(worldMsg("5491133", "¿bajás?"));
      assertEquals(await xi(config, ports), "ignore");
      assertEquals(judged(), 2);
      assertEquals(thought(), 0);
      // and the digest counts it all, as with no judge
      assertEquals(await xi({ ...config, digestAfterMessages: 2 }, ports), "think");
    }, "They can wait: yellow.");
  } finally {
    console.error = error;
  }
});

Deno.test("decision: a light behind a failed turn keeps the idle — the failure is still the window's last word", async () => {
  await judging("green", async ({ log, ports, config, judged, thought }) => {
    const news = await log.publish(worldMsg("5491133", "estoy abajo"));
    await log.publish({
      ts: new Date().toISOString(),
      type: "error",
      agent: { id: "a1", session_id: "mind" },
      envelope: principalMsg("").envelope,
      parts: [{ type: "data", kind: "error", data: { error: "overloaded" } }],
    } as Draft<Event>);
    await log.publish({
      ts: new Date().toISOString(),
      type: "light",
      agent: { id: "a1", session_id: "mind" },
      envelope: principalMsg("").envelope,
      parts: [{
        type: "data",
        kind: "light",
        data: { color: "green", reason: "r", model: "m", room: "5491133" },
      }],
      extra: { consumed: news!.id },
    } as Draft<Event>);
    assertEquals(await xi(config, ports), "ignore");
    assertEquals(judged(), 0);
    assertEquals(thought(), 0);
  });
});
