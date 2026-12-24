/**
 * door.test.ts — the syscall boundary (§9): every verb a script speaks — send and search
 * alike — is a gated tool_use in the caller's name, answered by the branch act answers a
 * fresh call with, on the caller's scoped port. One path: a policy on any tool rules
 * scripts and model alike, and the script reads the answer the model would have read.
 *
 * Every test that speaks through the door runs with `sanitizeResources: false`: the client
 * holds its socket for the life of the process — a script's exit is its hang-up, and the
 * API deliberately has no close.
 */

import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { installDoors, MAX_PENDING_LINES, type Status, type Tune } from "./door.ts";
import { principalDoor } from "./run.ts";
import { wire } from "./attach.ts";
import { bind, type Mu } from "./script.ts";
import { openLog } from "./store/log.ts";
import { openFileDocs } from "./store/docs.ts";
import { fileStorage } from "./store/storage.ts";
import { kindOf, saveMedia } from "./store/media.ts";
import { installExecGround } from "./exec/bash.ts";
import { NOTHING, scoped } from "./policy.ts";
import { type AgentConfig, answerCall, type Gate, relevant } from "./xi.ts";
import { members, scripted } from "./testing.ts";
import { textOf } from "./render.ts";
import { lineOf } from "./describe.ts";
import { answerLine } from "./verdict.ts";
import type {
  ControlEvent,
  Draft,
  Event,
  Json,
  MessageEvent,
  PermissionRequestEvent,
  PermissionResponseEvent,
  ToolResultEvent,
  ToolUseEvent,
} from "./types.ts";

const AGENT = { agentId: "ana", sessionId: "mind" };

/** The card the harness raises in ana's mind for one use. */
function cardFor(use: string): Draft<PermissionRequestEvent> {
  return {
    ts: new Date().toISOString(),
    type: "permission_request",
    payload: { ref_id: use },
    agent: { id: "ana", session_id: "mind" },
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: "mind@ana" },
    },
    parts: [{
      type: "data",
      kind: "permission_request",
      data: { tool: "send", detail: "send(to: Lucas, text: dale)" },
    }],
  } as Draft<PermissionRequestEvent>;
}

async function up(policy?: Parameters<typeof scoped>[1], gate: Gate = () => "allow") {
  const dir = await Deno.makeTempDir({ prefix: "mu-door-" });
  const log = await openLog(`${dir}/log`);
  await members(log, "ana");
  const slog = policy ? scoped(log, policy) : log;
  const config: AgentConfig = {
    ...AGENT,
    model: "claude-test",
    maxTokens: 1000,
    gate, // the clinic's standing rule, compiled (§9)
  };
  const ports = { log: slog, docs: openFileDocs(dir), transport: scripted([]).transport };
  const doors = await installDoors(dir, [{
    ...AGENT,
    port: () => Promise.resolve(slog),
    // what main wires: the session's runner answers the call
    answer: (_session, use, signal) => answerCall(use, config, ports, signal),
  }]);
  // the client exactly as a script builds it: this module, bound to the folder it sits in
  const mu: Mu = bind(`${dir}/agents/ana`);
  const down = async () => {
    await doors.close();
    await log.close();
    await Deno.remove(dir, { recursive: true });
  };
  return { dir, log, slog, mu, config, ports, down };
}

/** A world message, as a connector lands one — what a script's search reads back. */
function msg(address: string, text: string): Draft<MessageEvent> {
  return {
    ts: new Date().toISOString(),
    type: "message",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address },
      sender: { address: "wa:+34600", name: "Juan" },
    },
    parts: [{ type: "text", kind: "text", text }],
  };
}

Deno.test({
  name: "door: a script send is a tool_use in the agent's name, landed with its answer",
  sanitizeResources: false,
  async fn() {
    const { log, mu, down } = await up();
    try {
      const q = await mu.send({ to: "wa:+34600", text: "recordatorio" });
      const [use] = await log.read({ types: ["tool_use"] }) as ToolUseEvent[];
      assertEquals(use.id, q.id);
      // identity is the runtime's (§9): the socket stamped it, the script never could
      assertEquals(use.agent, { id: "ana", session_id: "mind" });
      // a turn no session ever held: no step of the mind claims it
      assertMatch(use.payload.turn_id, /^job:/);
      assertEquals(use.envelope.conversation.address, "mind@ana");
      assertEquals(use.parts[0].data, {
        name: "send",
        input: { to: "wa:+34600", text: "recordatorio" },
      });
      // the answer is the script's, and the log's, in the same write as its use
      const [res] = await log.read({ types: ["tool_result"] }) as ToolResultEvent[];
      assertEquals(res.payload.ref_id, q.id);
      assertEquals(res.parts[0].data.output, q.output);
      // one connection, one run: a second send shares the turn
      const q2 = await mu.send({ to: "wa:+34600", text: "otra" });
      const uses = await log.read({ types: ["tool_use"] }) as ToolUseEvent[];
      assertEquals(uses.length, 2);
      assertEquals(new Set(uses.map((u) => u.payload.turn_id)).size, 1);
      assert(q2.id !== q.id);
    } finally {
      await down();
    }
  },
});

Deno.test({
  name: "door: a script search answers with the page the model would read",
  sanitizeResources: false,
  async fn() {
    const { log, mu, down } = await up();
    try {
      await log.publish(msg("wa:+34600", "la cita es mañana"));
      await log.publish(msg("wa:+34611", "otra cosa"));
      const q = await mu.search({ text: "cita" });
      const [use] = await log.read({ types: ["tool_use"] }) as ToolUseEvent[];
      assertEquals(use.parts[0].data, { name: "search", input: { text: "cita" } });
      // the page is the window's grammar: the room by address, the sender as the window
      // marks them, the line as the window prints it
      const page = q.output as string;
      assertStringIncludes(page, 'address="wa:+34600">');
      assertStringIncludes(page, 'external="Juan"');
      assertStringIncludes(page, ">la cita es mañana</msg>");
      assertEquals(page.includes("otra cosa"), false);
    } finally {
      await down();
    }
  },
});

Deno.test({
  name: "door: the scoped port is the door's law — writes refused, reads filtered (§6)",
  sanitizeResources: false,
  async fn() {
    // the policy refuses the write ⇒ NOTHING lands — a search's call is a write too
    const denied = await up({ check: NOTHING });
    try {
      await assertRejects(() => denied.mu.send({ to: "x", text: "no" }), Error, "not writable");
      await assertRejects(() => denied.mu.search({}), Error, "not writable");
    } finally {
      await denied.down();
    }
    // what the agent may not see, its scripts may not search up: the search runs on the
    // agent's own scoped port, so the hits are the agent's eyes, no wider
    const blind = await up({
      using: { sql: "events.conversation_address <> 'wa:secret'", params: {} },
    });
    try {
      await blind.log.publish(msg("wa:secret", "callado"));
      await blind.log.publish(msg("wa:+34600", "visible"));
      const page = (await blind.mu.search({})).output as string;
      assertStringIncludes(page, ">visible</msg>");
      assertEquals(page.includes("callado"), false);
    } finally {
      await blind.down();
    }
  },
});

Deno.test({
  name: "search: every line says where the session holds it — window, checkpoint, never",
  sanitizeResources: false,
  async fn() {
    const { log, mu, down } = await up();
    try {
      const [old] = await log.publish([msg("wa:+34600", "presupuesto viejo")]);
      // a muted chat's line: silenced, so no window or checkpoint ever held it
      await log.publish({ ...msg("wa:+34611", "presupuesto callado"), extra: { muted: true } });
      // the checkpoint stands for everything up to here
      await log.publish({
        ts: new Date().toISOString(),
        type: "summary",
        agent: { id: "ana", session_id: "mind" },
        envelope: {
          service: "local",
          connection_address: "default",
          conversation: { address: "mind@ana" },
        },
        payload: { covers: [old.id, (await log.read()).at(-1)!.id] },
        parts: [{ type: "text", kind: "text", text: "Juan pidió presupuesto." }],
      } as Draft<Event>);
      await log.publish(msg("wa:+34600", "presupuesto nuevo"));
      const page = (await mu.search({ text: "presupuesto" })).output as string;
      assertMatch(page, /seen="checkpoint">presupuesto viejo</);
      assertMatch(page, /seen="never">presupuesto callado</);
      assertMatch(page, /seen="window">presupuesto nuevo</);
    } finally {
      await down();
    }
  },
});

Deno.test({
  name: "search: calls are pages of their own, and an id reads one whole",
  sanitizeResources: false,
  async fn() {
    const { log, mu, down } = await up();
    try {
      await log.upsertConnections([{ service: "whatsapp", address: "34911", agentId: "ana" }]);
      await mu.send({ to: "wa:+34600", connection: "34911", text: "hola Juan" });
      const failed = await mu.send({ to: "wa:+34699", text: "hola nadie" });
      assertEquals(failed.is_error, true);
      // the call or its answer matches, newest last, each line its handle and its answer
      const page = (await mu.search({ calls: true, text: "hola" })).output as string;
      const lines = page.split("\n");
      assertEquals(lines.length, 2);
      assertMatch(lines[0], /^<call id="[0-9a-f]{6}" at="[^"]+" seen="window">send\(to: /);
      assertStringIncludes(lines[0], "→ sent · id");
      assertStringIncludes(lines[1], "— wa:+34699 is new here");
      assertEquals(
        ((await mu.search({ calls: true, text: "is new here" })).output as string)
          .split("\n").length,
        1,
      );
      // `text` is a list too, any phrase a hit, accents aside — for calls and lines alike
      const juan = (await mu.search({ calls: true, text: ["JUÁN", "zzz"] })).output as string;
      assertEquals(juan.split("\n").length, 1);
      assertStringIncludes(juan, "hola Juan");
      const said = (await mu.search({ text: ["zzz", "juán"] })).output as string;
      assertStringIncludes(said, ">hola Juan</msg>");
      const none = await mu.search({ text: [] });
      assertEquals(none.is_error, true);
      assertStringIncludes(String(none.output), "a list of phrases");
      // messages' own filters are not a call's
      const wrong = await mu.search({ calls: true, in: "wa:+34600" });
      assertEquals(wrong.is_error, true);
      assertStringIncludes(String(wrong.output), "narrow messages");
      // a call by its handle, or by its answer's, whole
      const handle = lines[1].match(/id="([0-9a-f]{6})"/)![1];
      const one = (await mu.search({ id: handle })).output as string;
      assertStringIncludes(one, "which of your accounts writes to them");
      const [res] = (await log.read({ types: ["tool_result"] })).filter((r) =>
        r.payload?.ref_id === failed.id
      );
      assertEquals((await mu.search({ id: res.id })).output, one);
      // a line by its handle, with its neighbours
      const sent = (await log.read({ conversation: "wa:+34600" }))[0];
      const line = (await mu.search({ id: sent.id.replaceAll("-", "").slice(-6) }))
        .output as string;
      assertStringIncludes(line, ">hola Juan</msg>");
    } finally {
      await down();
    }
  },
});

Deno.test({
  name: "door: a call that asks answers pending_approval, and the card is up",
  sanitizeResources: false,
  async fn() {
    const { log, mu, down } = await up(undefined, (name) => name === "send" ? "ask" : "allow");
    try {
      await log.upsertConnections([{ service: "whatsapp", address: "34911", agentId: "ana" }]);
      const q = await mu.send({ to: "wa:+34600", connection: "34911", text: "¿confirmo?" });
      assertEquals((q.output as { status: string }).status, "pending_approval");
      const [card] = await log.read({ types: ["permission_request"] }) as PermissionRequestEvent[];
      assertEquals(card.payload.ref_id, q.id);
      // nothing went out: the ruling, and the run it allows, are the mind's
      assertEquals(await log.read({ conversation: "wa:+34600" }), []);
    } finally {
      await down();
    }
  },
});

Deno.test({
  name: "door: a call that names its bash call carries it, and its answer wakes nobody",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const { dir, log, config, down } = await up();
    try {
      const client = await rawClient(dir);
      const bad = await client.request({ op: "call", tool: "search", bash: 3 });
      assertEquals(bad.ok, false);
      const bash = "01a0fd7f-cde6-7000-8000-412733bbb999";
      const r = await client.request({ op: "call", tool: "search", input: {}, bash });
      assertEquals(r.ok, true);
      const [use] = await log.read({ types: ["tool_use"] }) as ToolUseEvent[];
      const [res] = await log.read({ types: ["tool_result"] }) as ToolResultEvent[];
      assertEquals(use.extra?.bash, bash);
      assertEquals(res.extra?.bash, bash);
      // neither row is a reason to look: the script holds the answer
      assertEquals(relevant(config, use), false);
      assertEquals(relevant(config, res), false);
      client.conn.close();
      // a script inside a bash call names it without being told: the job's own variable
      Deno.env.set("LIQUEN_JOB", "01a0fd7f-cde6-7000-8000-412733bbb998");
      try {
        await bind(`${dir}/agents/ana`).search({});
      } finally {
        Deno.env.delete("LIQUEN_JOB");
      }
      const uses = await log.read({ types: ["tool_use"] }) as ToolUseEvent[];
      assertEquals(uses.at(-1)!.extra?.bash, "01a0fd7f-cde6-7000-8000-412733bbb998");
    } finally {
      await down();
    }
  },
});

/** A raw attach client — the interface's half of the wire, newline-JSON by hand:
 *  requests answered in order, {event}/{delta}/{status} pushed after a tail (a reply
 *  always carries `ok`; a push never does). */
/** A client on ana's own socket, or on the one `path` names (the principal's). */
async function rawClient(dir: string, path = `${dir}/agents/ana/door.sock`) {
  const conn = await Deno.connect({ transport: "unix", path });
  const events: Event[] = [];
  const deltas: unknown[] = [];
  const statuses: Status[] = [];
  const replies: ((r: Record<string, unknown>) => void)[] = [];
  (async () => {
    const lines = conn.readable
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(new (await import("@std/streams")).TextLineStream());
    for await (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as { event?: Event; delta?: unknown } & Record<string, unknown>;
      if (msg.event) events.push(msg.event);
      else if (msg.delta) deltas.push(msg.delta);
      else if (msg.ok !== undefined) replies.shift()?.(msg);
      else if (msg.status !== undefined) statuses.push(msg as unknown as Status);
    }
  })().catch(() => {/* hang-up */});
  const request = async (req: Record<string, unknown>) => {
    const reply = new Promise<Record<string, unknown>>((resolve) => replies.push(resolve));
    await conn.write(new TextEncoder().encode(JSON.stringify(req) + "\n"));
    return await reply;
  };
  const settle = async (cond: () => boolean, ms = 5_000) => {
    const t0 = Date.now();
    while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 25));
  };
  return { conn, events, deltas, statuses, request, settle };
}

Deno.test({
  name: "door: the attach verbs — a principal message, a tail, an answered gate",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const { dir, log, down } = await up();
    try {
      const client = await rawClient(dir);
      assertEquals(await client.request({ op: "tail" }), { ok: true, status: "tailing" });

      // message: the principal's half of the complex — stamped for the mind, NO turn_id
      const r = await client.request({
        op: "message",
        text: "hola",
        sender: { address: "matias", name: "matias" },
      });
      assertEquals(r.ok, true);
      const [msg] = await log.read({ types: ["message"] }) as MessageEvent[];
      assertEquals(msg.id, r.id);
      assertEquals(msg.agent, { id: "ana", session_id: "mind" });
      assertEquals(msg.payload?.turn_id, undefined);
      assertEquals(msg.envelope.sender, { address: "matias", name: "matias" });
      assertEquals(msg.envelope.conversation.address, "mind@ana");

      // the tail pushed the same row back — full disclosure, the interface decides
      await client.settle(() => client.events.length >= 1);
      assertEquals(client.events[0].id, msg.id);

      // permission_response: the line, read against the open cards — the settlement lands
      // signed and carrying it, and no message does
      await log.publish(cardFor("01USE"));
      const messages = (await log.read({ types: ["message"] })).length;
      const verdict = {
        op: "permission_response",
        text: "/y",
        sender: { address: "matias", name: "matias" },
      };
      const pr = await client.request(verdict);
      assertEquals(pr.ok, true);
      assertEquals([pr.refs, pr.verdict], [["01USE"], { behavior: "allow", scope: "once" }]);
      const [resp] = await log.read({
        types: ["permission_response"],
      }) as PermissionResponseEvent[];
      assertEquals(resp.id, pr.id);
      assertEquals(resp.payload.ref_id, "01USE");
      assertEquals(resp.payload.turn_id, undefined);
      assertEquals(resp.parts[0].data, { behavior: "allow", scope: "once" });
      assertEquals(answerLine(resp), "/y");
      assertEquals(resp.envelope.sender, { address: "matias", name: "matias" });
      assertEquals((await log.read({ types: ["message"] })).length, messages);
      // nothing left to answer: refused, and nothing lands
      const again = await client.request(verdict);
      assertEquals(again.ok, false);
      assertMatch(String(again.error), /no approval is waiting/);
      assertEquals((await log.read({ types: ["permission_response"] })).length, 1);
      // and an answer is always a line
      for (const bad of [{ text: undefined }, { text: "" }, { text: 7 }]) {
        const r = await client.request({ ...verdict, ...bad });
        assertEquals(r.ok, false, `refused: ${JSON.stringify(bad)}`);
      }

      client.conn.close();
    } finally {
      await down();
    }
  },
});

Deno.test({
  name: "door: a verdict is read off the line — its handle, its scope, its reason, its reach",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const { dir, log, down } = await up();
    try {
      const client = await rawClient(dir);
      await log.publish(cardFor("01a0fd7f-cde6-7000-8000-412733aaa111"));
      await log.publish(cardFor("01a0fd7f-cde6-7000-8000-412733bbb222"));
      const say = (text: string) => client.request({ op: "permission_response", text });
      // what settles nothing is refused, and nothing lands
      for (const [bad, why] of [["hola", /not a verdict/], ["/y 99ffee", /no card 99ffee/]]) {
        const r = await say(bad as string);
        assertEquals(r.ok, false, `refused: ${bad}`);
        assertMatch(String(r.error), why as RegExp);
      }
      assertEquals(await log.read({ types: ["permission_response"] }), []);
      // a handle picks its card, wherever it stands; its word is never the reason
      const named = await say("/n conn aaa111 not from here");
      assertEquals(named.ok, true);
      const [resp] = await log.read({
        types: ["permission_response"],
      }) as PermissionResponseEvent[];
      assertEquals(resp.payload.ref_id, "01a0fd7f-cde6-7000-8000-412733aaa111");
      assertEquals(resp.parts[0].data, {
        behavior: "deny",
        scope: "connection",
        reason: "not from here",
      });
      // a bare word answers the newest card still open
      const bare = await say("/y");
      assertEquals(bare.refs, ["01a0fd7f-cde6-7000-8000-412733bbb222"]);
      client.conn.close();
    } finally {
      await down();
    }
  },
});

Deno.test({
  name: "door: a call's input is a JSON object, or the call is refused before it lands",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const { dir, log, down } = await up();
    try {
      const client = await rawClient(dir);
      for (const input of [null, [], "text", 3, true]) {
        const r = await client.request({ op: "call", tool: "search", input });
        assertEquals(r.ok, false, `refused: ${JSON.stringify(input)}`);
        assertMatch(String(r.error), /input/);
      }
      assertEquals(await log.read({ types: ["tool_use"] }), []);
      // absent is the empty object — a tool with no arguments needs none
      const bare = await client.request({ op: "call", tool: "search" });
      assertEquals(bare.ok, true);
      const [use] = await log.read({ types: ["tool_use"] }) as ToolUseEvent[];
      assertEquals(use.parts[0].data, { name: "search", input: {} });
      client.conn.close();
    } finally {
      await down();
    }
  },
});

Deno.test({
  name:
    "door: aread reads a kept object through it — only one an event the agent can read references",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "mu-door-" });
    const log = await openLog(`${dir}/log`);
    await members(log, "ana");
    const storage = fileStorage(dir);
    const mine = { sql: "events.conversation_address = $c", params: { c: "wa:mine" } };
    const doors = await installDoors(dir, [{
      ...AGENT,
      port: () => Promise.resolve(scoped(log, { using: mine })),
      storage,
    }]);
    const keep = async (bytes: Uint8Array, mime: string, room: string) => {
      const file = await saveMedia(storage, bytes, { mime_type: mime });
      await log.publish({
        ...msg(room, ""),
        parts: [{ type: "file", kind: kindOf(mime), file }],
      } as Draft<MessageEvent>);
      return file.uri;
    };
    // run as the agent's shim runs it: its files, and its own door alone
    const aread = async (...args: string[]) => {
      const out = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--allow-read",
          "--allow-write",
          `--allow-net=unix:${dir}/agents/ana/door.sock`,
          import.meta.resolve("./bin/afs.ts"),
          "--door",
          `${dir}/agents/ana/door.sock`,
          "read",
          ...args,
        ],
        stdout: "piped",
        stderr: "piped",
      }).output();
      const said = new TextDecoder().decode(out.success ? out.stdout : out.stderr);
      return said.trimEnd();
    };
    try {
      const csv = await keep(new TextEncoder().encode("a,b\n1,2\n"), "text/csv", "wa:mine");
      const png = await keep(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9]), "image/png", "wa:mine");
      const theirs = await keep(new TextEncoder().encode("secret"), "text/plain", "wa:theirs");
      assertEquals(await aread(csv), "a,b\n1,2");
      assertEquals(await aread(csv, "2"), "1,2");
      // bytes the model sees ride as an attachment, by the uri itself
      assertEquals(await aread(png), `[media image/png · 5 bytes]\n__MU_MEDIA__:${png}`);
      // a program that needs a file gets one
      assertEquals(
        await aread(png, "--to", `${dir}/out/p.png`),
        `${png} → ${dir}/out/p.png (5 bytes)`,
      );
      assertEquals([...await Deno.readFile(`${dir}/out/p.png`)], [0x89, 0x50, 0x4e, 0x47, 9]);
      // an object no event the agent can read references is none of its business
      assertStringIncludes(await aread(theirs), "no such file in storage, or not yours to read");
      // and a shell with no door says so
      const bare = await new Deno.Command(Deno.execPath(), {
        args: ["run", "-A", import.meta.resolve("./bin/afs.ts"), "read", csv],
        stderr: "piped",
      }).output();
      assertStringIncludes(new TextDecoder().decode(bare.stderr), "reaches no door to the store");
    } finally {
      await doors.close();
      await log.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "door: a bare shell's aread finds its door off its PATH, wherever it stands",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const org = await Deno.realPath(await Deno.makeTempDir({ prefix: "mu-door-" }));
    const dir = `${org}/data`;
    await Deno.writeTextFile(`${org}/config.yaml`, "{}\n");
    const log = await openLog(`${dir}/log`);
    await members(log, "ana");
    const storage = fileStorage(dir);
    const doors = await installDoors(dir, [{
      ...AGENT,
      port: () => Promise.resolve(log),
      storage,
    }]);
    const ground = await installExecGround(dir, "ana");
    const shell = ground.shell();
    const run = async (command: string) => {
      const out = await shell.exec.bash.execute({ command }, new AbortController().signal)
        .catch((err: Error) => err.message);
      return String(typeof out === "object" && out !== null && "output" in out ? out.output : out);
    };
    try {
      const file = await saveMedia(storage, new TextEncoder().encode("hola\n"), {
        mime_type: "text/plain",
      });
      await log.publish(
        { ...msg("wa:x", ""), parts: [{ type: "file", kind: "document", file }] } as Draft<
          MessageEvent
        >,
      );
      // HOME is the operator's: the agent's own bin/ on its PATH names the door, wherever
      // the shell stands
      assertEquals(await run(`mkdir -p notes && cd notes && aread ${file.uri}`), "hola");
      assertEquals(await run(`cd /tmp && aread ${file.uri}`), "hola");
      // a PATH that no longer holds it names no door
      assertStringIncludes(
        await run(
          `PATH=${dir}/system/bin:$(dirname "$(command -v deno)"):/usr/bin:/bin aread ${file.uri}`,
        ),
        "reaches no door",
      );
    } finally {
      await shell.reap();
      await ground.close("end");
      await doors.close();
      await log.close();
      await Deno.remove(org, { recursive: true });
    }
  },
});

Deno.test({
  name: "door: a tailer that never reads is dropped at the write cap, not buffered forever",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "mu-door-" });
    const log = await openLog(`${dir}/log`);
    await members(log, "ana");
    const doors = await installDoors(dir, [{ ...AGENT, port: () => Promise.resolve(log) }]);
    const wait = async (cond: () => boolean, ms = 10_000) => {
      const t0 = Date.now();
      while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 25));
    };
    try {
      // a client that asks for the stream and then reads nothing — a wedged interface
      const conn = await Deno.connect({ transport: "unix", path: `${dir}/agents/ana/door.sock` });
      await conn.write(new TextEncoder().encode(JSON.stringify({ op: "tail" }) + "\n"));
      await wait(() => doors.attachments() === 1);
      await new Promise((r) => setTimeout(r, 100)); // the tail is registered
      // past what the socket absorbs, each push is a pending write; past the cap, the
      // connection is the daemon's to drop
      const text = "x".repeat(8_192);
      for (let i = 0; i < MAX_PENDING_LINES + 64; i++) {
        doors.emit("ana", "mind", { kind: "text", text });
      }
      await wait(() => doors.attachments() === 0);
      assertEquals(doors.attachments(), 0);
      doors.emit("ana", "mind", { kind: "text", text: "nobody left" }); // the tailer is gone
      try {
        conn.close();
      } catch { /* closed by the door */ }
    } finally {
      await doors.close();
      await log.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "door: a request that names a session speaks through THAT session's port (§4)",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "mu-door-" });
    const log = await openLog(`${dir}/log`);
    await members(log, "ana");
    const asked: string[] = [];
    const doors = await installDoors(dir, [{
      ...AGENT,
      port: (s: string) => {
        asked.push(s);
        return Promise.resolve(log);
      },
    }]);
    try {
      const client = await rawClient(dir);
      const r = await client.request({
        op: "message",
        text: "seguí con el refactor",
        sender: { address: "matias", name: "matias" },
        session: "build",
      });
      assertEquals(r.ok, true);
      const [msg] = await log.read({ types: ["message"] }) as MessageEvent[];
      assertEquals(msg.agent, { id: "ana", session_id: "build" });
      assertEquals(msg.envelope.conversation.address, "build@ana");
      assertEquals(asked, ["build"]); // the port resolver is where main births the session
      // a malformed session name dies before anything is written
      const bad = await client.request({ op: "message", text: "x", session: "no vale" });
      assertEquals(bad.ok, false);
      // deltas and status fan per session: a mind tailer never hears build's stream
      await client.request({ op: "tail", session: "build" });
      doors.emit("ana", "mind", { kind: "text", text: "del mind" });
      doors.emit("ana", "build", { kind: "text", text: "del build" });
      await client.settle(() => client.deltas.length >= 1);
      assertEquals(client.deltas, [{ kind: "text", text: "del build" }]);
      client.conn.close();
    } finally {
      await doors.close();
      await log.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "door: attachments are the live connections, and a delta fans out to the tailers",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "mu-door-" });
    const log = await openLog(`${dir}/log`);
    await members(log, "ana");
    const doors = await installDoors(dir, [{ ...AGENT, port: () => Promise.resolve(log) }]);
    try {
      assertEquals(doors.attachments(), 0);
      const tailing = await rawClient(dir);
      await tailing.request({ op: "tail" });
      const passive = await rawClient(dir); // attached, not tailing — a script mid-run
      await tailing.settle(() => doors.attachments() === 2);
      assertEquals(doors.attachments(), 2);

      doors.emit("ana", "mind", { kind: "text", text: "hola" });
      await tailing.settle(() => tailing.deltas.length >= 1);
      assertEquals(tailing.deltas, [{ kind: "text", text: "hola" }]);
      assertEquals(passive.deltas, []); // deltas reach only who asked for the stream

      // a turn edge rides the same law: pushed to tailers, never to a passive attach
      doors.status("ana", "mind", { status: "idle", after: "01X" });
      await tailing.settle(() => tailing.statuses.length >= 1);
      assertEquals(tailing.statuses, [{ status: "idle", after: "01X" }]);
      assertEquals(passive.statuses, []);

      // an idle that names an event not yet delivered waits for it: the row lands on the
      // tail first, the edge that covers it after — a client exiting on idle has it all
      const row = (await log.publish(msg("mind@ana", "hola")))!;
      doors.status("ana", "mind", { status: "idle", after: row.id });
      await tailing.settle(() => tailing.statuses.length >= 2);
      assertEquals(tailing.events.at(-1)?.id, row.id);
      assertEquals(tailing.statuses.at(-1), { status: "idle", after: row.id });

      // a tail that opens mid-turn starts on the busy edge it missed; one that opens idle
      // hears nothing until the next edge
      doors.status("ana", "mind", { status: "busy" });
      const late = await rawClient(dir);
      await late.request({ op: "tail" });
      await late.settle(() => late.statuses.length >= 1);
      assertEquals(late.statuses, [{ status: "busy" }]);
      doors.status("ana", "mind", { status: "idle" });
      const idle = await rawClient(dir);
      await idle.request({ op: "tail" });
      doors.emit("ana", "mind", { kind: "text", text: "después" });
      await idle.settle(() => idle.deltas.length >= 1);
      assertEquals(idle.statuses, []);
      late.conn.close();
      idle.conn.close();

      // a hang-up — clean or killed, the same event — leaves the count honest
      tailing.conn.close();
      passive.conn.close();
      await tailing.settle(() => doors.attachments() === 0);
      assertEquals(doors.attachments(), 0);
    } finally {
      await doors.close();
      await log.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "door: a script's send goes out by the branch act runs, and its search reads it back",
  sanitizeResources: false,
  async fn() {
    const { log, mu, down } = await up();
    try {
      // first contact names the account it goes out on
      await log.upsertConnections([{ service: "whatsapp", address: "34911", agentId: "ana" }]);
      const q = await mu.send({ to: "wa:+34600", connection: "34911", text: "mañana a las 10" });
      assertMatch(String(q.output), /^sent · id [0-9a-f]{6} — the service delivers it/);
      const sent = (await log.read({ conversation: "wa:+34600" })) as MessageEvent[];
      // the dispatched message carries the job turn — the model's voice rules apply (§3)
      assertMatch(String(sent[0].payload?.turn_id), /^job:/);
      // and the next call reads that work back at once
      const qs = await mu.search({ in: "wa:+34600" });
      assertStringIncludes(qs.output as string, ">mañana a las 10</msg>");
    } finally {
      await down();
    }
  },
});

Deno.test({
  name: "door: the socket is the agent's alone — no peer uid can open it",
  sanitizeResources: false,
  async fn() {
    const { dir, down } = await up();
    try {
      const mode = (await Deno.stat(`${dir}/agents/ana/door.sock`)).mode! & 0o777;
      assertEquals(mode, 0o600);
      // the principal's is the harness's alone, in a folder no agent's uid can enter
      assertEquals((await Deno.stat(principalDoor(dir, "ana"))).mode! & 0o777, 0o600);
      assertEquals((await Deno.stat(`${dir}/run/doors`)).mode! & 0o777, 0o700);
    } finally {
      await down();
    }
  },
});

Deno.test({
  name:
    "door: the agent's own socket stands a shell only where the agent already sees, running or paused; the principal's anywhere",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "mu-door-" });
    const log = await openLog(`${dir}/log`);
    await members(log, "ana");
    const seen: [string, string | undefined][] = [];
    const doors = await installDoors(dir, [{
      ...AGENT,
      port: () => Promise.resolve(log),
      stand: (session, p) => {
        seen.push([session, p]);
        return Promise.resolve();
      },
    }]);
    const home = `${dir}/agents/ana`;
    try {
      const own = await rawClient(dir);
      // a place beyond the agent's folder, shared/ and system/ is refused before the shell
      // moves, however the path is spelled
      for (const cwd of ["/srv/repo", `${home}/../../log`, `${dir}/agents/anabel`, dir]) {
        const r = await own.request({ op: "tail", cwd });
        assertEquals(r.ok, false, cwd);
        assertMatch(String(r.error), /principal's to give/);
      }
      assertEquals(seen, []);
      // inside what it already sees, the agent's own socket stands it
      assertEquals((await own.request({ op: "tail", cwd: `${dir}/shared/x` })).ok, true);
      assertEquals(seen, [["mind", `${dir}/shared/x`]]);
      // the principal's socket stands a session anywhere
      const principal = await rawClient(dir, principalDoor(dir, "ana"));
      const r = await principal.request({ op: "tail", session: "build", cwd: "/srv/repo" });
      assertEquals(r.ok, true);
      assertEquals(seen.at(-1), ["build", "/srv/repo"]);
      // a paused agent's door holds the same line: no shell stands behind it, and the
      // agent's own socket is refused all the same
      await doors.open({ ...AGENT, paused: true, port: () => Promise.resolve(log) });
      const pausedOwn = await rawClient(dir);
      const refused = await pausedOwn.request({ op: "tail", cwd: "/srv/repo" });
      assertEquals(refused.ok, false);
      assertMatch(String(refused.error), /principal's to give/);
      const pausedPrincipal = await rawClient(dir, principalDoor(dir, "ana"));
      assertEquals((await pausedPrincipal.request({ op: "tail", cwd: "/srv/repo" })).ok, true);
      for (const c of [own, principal, pausedOwn, pausedPrincipal]) c.conn.close();
    } finally {
      await doors.close();
      await log.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "door: a message says where it was typed, and the hang-up takes the shell home",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "mu-door-" });
    const log = await openLog(`${dir}/log`);
    await members(log, "ana");
    const seen: [string, string | undefined][] = [];
    const doors = await installDoors(dir, [{
      ...AGENT,
      port: () => Promise.resolve(log),
      stand: (session, p) => {
        if (p === "/nowhere") {
          return Promise.reject(new Error(`${p}: the agent cannot stand there`));
        }
        seen.push([session, p]);
        return Promise.resolve();
      },
    }]);
    try {
      const client = await rawClient(dir, principalDoor(dir, "ana"));
      // where the principal stands is where the agent's shell starts — from the attach on
      const r = await client.request({ op: "tail", cwd: "/tmp" });
      assertEquals(r.ok, true);
      assertEquals(seen, [["mind", "/tmp"]]);
      // a message moves nothing: the place is the attachment's
      await client.request({ op: "message", text: "hola" });
      assertEquals(seen, [["mind", "/tmp"]]);
      // a place the agent cannot stand in refuses the attach itself, and nothing is tailing
      const other = await rawClient(dir, principalDoor(dir, "ana"));
      const bad = await other.request({ op: "tail", cwd: "rel/ative" });
      assertEquals(bad.ok, false);
      assertMatch(String(bad.error), /absolute/);
      const refused = await other.request({ op: "tail", session: "build", cwd: "/nowhere" });
      assertEquals(refused.ok, false);
      assertMatch(String(refused.error), /cannot stand there/);
      assertEquals(seen, [["mind", "/tmp"]]);
      // the place is the SESSION's: another session's shell stands where its own client is
      const ok = await other.request({ op: "tail", session: "build", cwd: "/opt" });
      assertEquals(ok.ok, true);
      assertEquals(seen, [["mind", "/tmp"], ["build", "/opt"]]);
      // a client leaves: the shell it placed goes back to the workspace, the other's stays
      client.conn.close();
      await client.settle(() => seen.length === 3);
      assertEquals(seen[2], ["mind", undefined]);
      other.conn.close();
      await other.settle(() => seen.length === 4);
      assertEquals(seen[3], ["build", undefined]);
    } finally {
      await doors.close();
      await log.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "door: a tail names what the session thinks with, and the hang-up restores the roster's",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "mu-door-" });
    const log = await openLog(`${dir}/log`);
    await members(log, "ana");
    const seen: [string, Tune | undefined][] = [];
    const doors = await installDoors(dir, [{
      ...AGENT,
      port: () => Promise.resolve(log),
      tune: (session, t) => {
        if (t?.provider === "acme") throw new Error(`unknown provider "${t.provider}"`);
        seen.push([session, t]);
      },
    }]);
    try {
      const client = await rawClient(dir);
      // the flags ride the tail, and only the ones given: the roster's values stand for the rest
      const r = await client.request({ op: "tail", session: "build", model: "claude-y" });
      assertEquals(r.ok, true);
      assertEquals(seen, [["build", { model: "claude-y" }]]);
      // a tail that names none asks nothing of the session
      const plain = await rawClient(dir);
      assertEquals((await plain.request({ op: "tail" })).ok, true);
      assertEquals(seen.length, 1);
      // a level the harness has no word for, or a provider the daemon refuses, refuses the
      // attach itself — nothing is tailing, and the session is as it was
      const bad = await rawClient(dir);
      const level = await bad.request({ op: "tail", effort: "extreme" });
      assertEquals(level.ok, false);
      assertMatch(String(level.error), /effort must be one of/);
      const refused = await bad.request({ op: "tail", provider: "acme" });
      assertEquals(refused.ok, false);
      assertMatch(String(refused.error), /unknown provider/);
      assertEquals(seen.length, 1);
      // the client leaves: the session it tuned goes back to the roster's, the other's untouched
      client.conn.close();
      await client.settle(() => seen.length === 2);
      assertEquals(seen[1], ["build", undefined]);
      plain.conn.close();
      bad.conn.close();
      await plain.settle(() => false, 100);
      assertEquals(seen.length, 2);
    } finally {
      await doors.close();
      await log.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "door: a control verb is the principal's word in the session's room, classified",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const { dir, log, down } = await up();
    try {
      const client = await rawClient(dir);
      const r = await client.request({ op: "control", kind: "cancel" });
      assertEquals(r.ok, true);
      const [row] = await log.read({ types: ["control"] }) as ControlEvent[];
      assertEquals(row.id, r.id);
      assertEquals(row.payload.control, "cancel");
      assertEquals(row.agent, { id: "ana", session_id: "mind" }); // the principal's half
      assertEquals(row.payload.turn_id, undefined);
      assertEquals(row.envelope.conversation.address, "mind@ana");
      // the vocabulary is closed: a word the classifier does not know is refused
      const bad = await client.request({ op: "control", kind: "faster" });
      assertEquals(bad.ok, false);
      assertMatch(String(bad.error), /one of cancel/);
      // …and a named session's room is where its own cancel lands
      const named = await client.request({ op: "control", kind: "cancel", session: "build" });
      assertEquals(named.ok, true);
      const rows = await log.read({ types: ["control"] });
      assertEquals(rows.at(-1)!.envelope.conversation.address, "build@ana");
    } finally {
      await down();
    }
  },
});

Deno.test({
  name: "door: a paused agent's door reads and refuses orders (mind: false, §4)",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "mu-door-" });
    const log = await openLog(`${dir}/log`);
    await members(log, "ana");
    const doors = await installDoors(dir, [{
      ...AGENT,
      paused: true,
      port: () => Promise.resolve(log),
    }]);
    try {
      const c = await rawClient(dir);
      // an order: refused with the sentence, and nothing lands
      const refused = await c.request({ op: "message", text: "hola" });
      assertEquals(refused.ok, false);
      assertStringIncludes(String(refused.error), "paused");
      assertEquals((await c.request({ op: "call", tool: "search", input: {} })).ok, false);
      assertEquals((await c.request({ op: "control", kind: "cancel" })).ok, false);
      assertEquals((await log.read()).length, 0);
      // a read: the tail opens, and what lands in the room reaches it
      assertEquals((await c.request({ op: "tail" })).ok, true);
      await log.publish(
        {
          ts: new Date().toISOString(),
          type: "message",
          envelope: {
            service: "local",
            connection_address: "default",
            conversation: { address: "mind@ana" },
            sender: { address: "matias" },
          },
          parts: [{ type: "text", kind: "text", text: "landed while paused" }],
        } satisfies Draft<MessageEvent>,
      );
      await c.settle(() => c.events.length === 1);
      assertEquals(c.events.length, 1);
      c.conn.close();
    } finally {
      await doors.close();
      await log.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "door: a tail names the asks still open — standing state, past any recall",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const { dir, log, down } = await up();
    try {
      await log.publish(
        {
          ts: new Date().toISOString(),
          type: "permission_request",
          payload: { ref_id: "u1" as Event["id"] },
          agent: { id: "ana", session_id: "mind" },
          envelope: {
            service: "local",
            connection_address: "default",
            conversation: { address: "mind@ana" },
          },
          parts: [{
            type: "data",
            kind: "permission_request",
            data: { tool: "send", call: "send(to: x)", detail: "send(to: x, text: hi)" },
          }],
        } satisfies Draft<PermissionRequestEvent>,
      );
      const client = await rawClient(dir);
      for (const t of ["uno", "dos", "tres"]) {
        await client.request({ op: "message", text: t, sender: { address: "matias" } });
      }
      // a recall of one reaches none of the card; the pile still opens on it
      const next = await rawClient(dir);
      const opened = await next.request({ op: "tail", recall: 1 });
      assertEquals(opened.open, ["u1"]);
      assertEquals(((opened.recalled ?? []) as Event[]).map(textOf), ["tres"]);
      // answered, it is no longer open — and a tail says nothing about asks
      await log.publish(
        {
          ts: new Date().toISOString(),
          type: "permission_response",
          payload: { ref_id: "u1" as Event["id"] },
          envelope: {
            service: "local",
            connection_address: "default",
            conversation: { address: "mind@ana" },
          },
          parts: [{
            type: "data",
            kind: "permission_response",
            data: { behavior: "deny", scope: "once" },
          }],
        } satisfies Draft<PermissionResponseEvent>,
      );
      const later = await rawClient(dir);
      assertEquals(await later.request({ op: "tail" }), { ok: true, status: "tailing" });
      for (const c of [client, next, later]) c.conn.close();
    } finally {
      await down();
    }
  },
});

Deno.test({
  name: "door: a tail recalls the room's last messages, both halves, and skips a silence",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const { dir, log, down } = await up();
    try {
      const sender = { address: "matias", name: "matias" };
      /** The agent's half of a complex: a turn_id and no sender (§3). */
      const said = (text: string, extra?: Record<string, Json>) =>
        log.publish(
          {
            ts: new Date().toISOString(),
            type: "message",
            payload: { turn_id: "t1" },
            agent: { id: "ana", session_id: "mind" },
            envelope: {
              service: "local",
              connection_address: "default",
              conversation: { address: "mind@ana" },
            },
            parts: [{ type: "text", kind: "text", text }],
            ...(extra ? { extra } : {}),
          } satisfies Draft<MessageEvent>,
        );
      const client = await rawClient(dir);
      await client.request({ op: "message", text: "uno", sender });
      await said("hola");
      await client.request({ op: "message", text: "dos", sender });
      // the turn that answered nothing drew no block in any prompt; it draws none here
      await said("<|SILENCE|>", { silence: true });
      await client.request({ op: "message", text: "tres", sender });

      const texts = (r: Record<string, unknown>) => ((r.recalled ?? []) as Event[]).map(textOf);

      // a fresh attachment opens on the exchange — what was asked AND what was answered
      const next = await rawClient(dir);
      const opened = await next.request({ op: "tail", recall: 10 });
      assertEquals(opened.ok, true);
      assertEquals(opened.status, "tailing");
      assertEquals(texts(opened), ["uno", "hola", "dos", "tres"]);

      // the most recent N, still in the order they were said
      const few = await rawClient(dir);
      assertEquals(texts(await few.request({ op: "tail", recall: 2 })), ["dos", "tres"]);

      // another session's room is another past
      const other = await rawClient(dir);
      assertEquals(
        (await other.request({ op: "tail", session: "build", recall: 10 })).recalled,
        [],
      );

      // a tail that asks for nothing is answered as it always was
      const bare = await rawClient(dir);
      assertEquals(await bare.request({ op: "tail" }), { ok: true, status: "tailing" });

      const bad = await rawClient(dir);
      const refused = await bad.request({ op: "tail", recall: 0 });
      assertEquals(refused.ok, false);
      assertStringIncludes(String(refused.error), "positive integer");

      for (const c of [client, next, few, other, bare, bad]) c.conn.close();
    } finally {
      await down();
    }
  },
});

Deno.test({
  name: "door: a recall carries every row the live screen drew — a voice note, a thumb on a card",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const { dir, log, down } = await up();
    try {
      /** A principal's row as the mirror copies one in from WhatsApp. */
      const copied = (parts: MessageEvent["parts"], payload?: MessageEvent["payload"]) =>
        log.publish(
          {
            ts: new Date().toISOString(),
            type: "message",
            ...(payload ? { payload } : {}),
            agent: { id: "ana", session_id: "mind" },
            envelope: {
              service: "local",
              connection_address: "default",
              conversation: { address: "mind@ana" },
              sender: { address: "matias", name: "matias" },
            },
            parts,
            extra: { via: { event: "w1", service: "whatsapp", conversation: "549" } },
          } satisfies Draft<MessageEvent>,
        );
      const card = await log.publish(cardFor("01USE"));
      await copied([{
        type: "file",
        kind: "audio",
        file: { uri: "file:///a.ogg", mime_type: "audio/ogg" },
      }]);
      const thumb = [{ type: "data", kind: "reaction", data: { unicode: "👍" } }] as MessageEvent[
        "parts"
      ];
      await copied(thumb, { ref_id: card!.id, action: "add" });
      await copied(thumb, { ref_id: card!.id, action: "remove" }); // an un-react draws nothing
      // a wake the agent scheduled: harness-written, and a row all the same
      await log.publish({
        ts: new Date().toISOString(),
        type: "alarm",
        envelope: {
          service: "local",
          connection_address: "default",
          conversation: { address: "mind@ana" },
        },
        parts: [{ type: "text", kind: "alarm", text: "recordarle a Mecha el mail" }],
      } as Draft<Event>);
      // …and the harness's own word: the live screen drew it, so the reopened one does
      await log.publish({
        ts: new Date().toISOString(),
        type: "error",
        envelope: {
          service: "local",
          connection_address: "default",
          conversation: { address: "mind@ana" },
        },
        parts: [{ type: "data", kind: "error", data: { error: "model stopped: refusal" } }],
      } as Draft<Event>);
      const client = await rawClient(dir);
      const opened = await client.request({ op: "tail", recall: 10 });
      const recalled = (opened.recalled ?? []) as Event[];
      assertEquals(
        recalled.filter((e) => e.type === "message").map(lineOf),
        ["[audio]", "👍"],
      );
      assertEquals(recalled.slice(-2).map((e) => e.type), ["alarm", "error"]);
      client.conn.close();
    } finally {
      await down();
    }
  },
});

Deno.test({
  name:
    "door: an observer's tail — the recall carries the thinking and its spend, and each call's spend follows its step",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "mu-door-" });
    const log = await openLog(`${dir}/log`);
    await members(log, "ana");
    const doors = await installDoors(dir, [{
      ...AGENT,
      port: () => Promise.resolve(log),
      spend: (turns) => log.spend({ agentId: "ana", turns }),
    }]);
    const room = {
      service: "local" as const,
      connection_address: "default",
      conversation: { address: "mind@ana" },
    };
    const self = { id: "ana", session_id: "mind" };
    const thought = (turn: string): Draft =>
      ({
        ts: new Date().toISOString(),
        type: "thinking",
        agent: self,
        envelope: room,
        payload: { turn_id: turn },
        parts: [{
          type: "data",
          kind: "thinking",
          data: { thinking: `on ${turn}`, signature: "s" },
        }],
      }) as Draft;
    const spent = (turn: string) => ({
      created_at: new Date().toISOString(),
      agent_id: "ana",
      turn_id: turn,
      kind: "think" as const,
      model: "m",
      input_tokens: 10,
      output_tokens: 1,
    });
    const watch = async (observe: boolean) => {
      const conn = await Deno.connect({ transport: "unix", path: `${dir}/agents/ana/door.sock` });
      const seen: string[] = [];
      const w = wire(conn, {
        event: (e) => seen.push(`event ${e.payload?.turn_id ?? e.type}`),
        delta: () => {},
        usage: (r) => seen.push(`usage ${r.turn_id}`),
      });
      const reply = await w.request({ op: "tail", recall: 10, ...(observe ? { observe } : {}) });
      return { conn, seen, reply };
    };
    try {
      await log.publish(thought("s1"));
      await log.meter(spent("s1"));
      const watcher = await watch(true);
      const principal = await watch(false);
      // the observer's recall is the thinking too, paid for; the principal's is neither
      assertEquals(watcher.reply.recalled?.map((e) => e.type), ["thinking"]);
      assertEquals(watcher.reply.spend?.map((r) => r.turn_id), ["s1"]);
      assertEquals(principal.reply.recalled, []);
      assertEquals(principal.reply.spend, undefined);
      // a call's spend is metered before its step lands: it waits for the step, then follows
      doors.usage("ana", spent("s2"));
      doors.usage("ana", spent("elsewhere")); // another session's step: never crosses
      await new Promise((r) => setTimeout(r, 50));
      assertEquals(watcher.seen, []);
      await log.publish(thought("s2"));
      const t0 = Date.now();
      while (watcher.seen.length < 2 && Date.now() - t0 < 3000) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assertEquals(watcher.seen, ["event s2", "usage s2"]);
      // and once the step has crossed, a later row of its spend goes straight through
      doors.usage("ana", { ...spent("s2"), kind: "checkpoint" });
      await new Promise((r) => setTimeout(r, 50));
      assertEquals(watcher.seen, ["event s2", "usage s2", "usage s2"]);
      assertEquals(principal.seen, ["event s2"]); // spend rides an observer's tail alone
      watcher.conn.close();
      principal.conn.close();
    } finally {
      await doors.close();
      await log.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "door: a secret op is done for the socket's agent and names no session; a door with none refuses",
  sanitizeResources: false,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "mu-door-" });
    const asked: unknown[] = [];
    const ports: string[] = [];
    const port = (session: string) => {
      ports.push(session);
      return Promise.reject(new Error("no session is asked for"));
    };
    const doors = await installDoors(dir, [
      {
        agentId: "ana",
        sessionId: "mind",
        port,
        paused: true, // a paused agent's jobs still ask it
        secret: (name, input) => {
          asked.push([name, input]);
          return Promise.resolve({ done: name });
        },
      },
      { agentId: "bo", sessionId: "mind", port },
    ]);
    const request = async (agent: string, req: Record<string, unknown>) => {
      const conn = await Deno.connect({
        transport: "unix",
        path: `${dir}/agents/${agent}/door.sock`,
      });
      await conn.write(new TextEncoder().encode(JSON.stringify(req) + "\n"));
      const buf = new Uint8Array(4096);
      const n = await conn.read(buf);
      conn.close();
      return JSON.parse(new TextDecoder().decode(buf.subarray(0, n!)));
    };
    try {
      assertEquals(
        await request("ana", { op: "secret", name: "sign", input: { a: 1 }, session: "build" }),
        { ok: true, output: { done: "sign" } },
      );
      assertEquals(await request("ana", { op: "secret", name: "x" }), {
        ok: true,
        output: { done: "x" },
      });
      assertEquals(asked, [["sign", { a: 1 }], ["x", {}]]);
      assertEquals(await request("ana", { op: "secret" }), {
        ok: false,
        error: "secret needs an operation's name",
      });
      assertEquals(await request("bo", { op: "secret", name: "sign" }), {
        ok: false,
        error: "bo's door offers no secrets service",
      });
      assertEquals(ports, []);
    } finally {
      await doors.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "door: a connection this machine could not take leaves the door open for the next",
  sanitizeResources: false,
  async fn() {
    const listen = Deno.listen;
    // every listener's first accept fails, as it does with no file descriptor left
    Deno.listen = ((opts: Deno.UnixListenOptions & { transport: "unix" }) => {
      const listener = listen(opts);
      const accept = listener.accept.bind(listener);
      let failed = false;
      listener.accept = () => {
        if (failed) return accept();
        failed = true;
        return Promise.reject(new Error("Too many open files (os error 24)"));
      };
      return listener;
    }) as typeof Deno.listen;
    const { mu, down } = await up().finally(() => Deno.listen = listen);
    try {
      const answered = mu.send({ to: "wa:+34600", text: "recordatorio" }).then(() => "answered");
      let timer: ReturnType<typeof setTimeout>;
      const late = new Promise((r) => timer = setTimeout(() => r("no answer"), 3000));
      assertEquals(await Promise.race([answered, late]), "answered");
      clearTimeout(timer!);
    } finally {
      await down();
    }
  },
});
