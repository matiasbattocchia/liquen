/**
 * A send of several messages, end to end: the agent's turn and the mirror write the rows, the
 * dispatch says each to a bridge in memory, and what the platform hands back comes in through
 * the ingest. Every message the platform holds is one row of the log, whether its echo comes
 * after the answer, before it, or never. On SQLite, and on Postgres where `LIQUEN_TEST_PG`
 * names a database.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import type {
  Draft,
  Event,
  FilePart,
  MessageEvent,
  Part,
  PermissionRequestEvent,
  PolicyAction,
  ToolResultEvent,
} from "../../types.ts";
import type { Emission, ModelTransport } from "../../mu.ts";
import { type AgentConfig, xi, type XiPorts } from "../../xi.ts";
import { reportSends } from "../../late.ts";
import { policyFor, scoped } from "../../policy.ts";
import { outcomeLine, shortId } from "../../render.ts";
import { openFileDocs } from "../../store/docs.ts";
import type { Log } from "../../store/log.ts";
import { localFiles } from "../../store/media.ts";
import { bringSystemDocs, onFiles, seedOrg } from "../../store/seed.ts";
import { fileStorage } from "../../store/storage.ts";
import { postgres, sqlite, type Substrate } from "../../store/suite/mod.ts";
import { canned, members, scripted } from "../../testing.ts";
import { answer, answerRows, isRefusal } from "../../verdict.ts";
import { BRIDGES } from "../bridges.ts";
import { DispatchError, Unconfirmed } from "../errors.ts";
import { createMirror } from "../mirror.ts";
import { createBridgeDispatch, messagesOf, type SendCall, type Sent } from "./dispatch.ts";
import { createBridgeIngest } from "./ingest.ts";
import type { BridgeMessage } from "./wire.ts";

const url = Deno.env.get("LIQUEN_TEST_PG");
const ENGINES: [string, Substrate][] = [
  ["sqlite", sqlite],
  ...(url ? [["postgres", postgres(url)] as [string, Substrate]] : []),
];

type Bridged = "whatsapp" | "telegram";
/** The owner's account on each, whose chat with itself is a face of the mind, and somebody
 *  they write with. */
const ON = {
  whatsapp: { me: "5491100000000", other: "5491155550199", ids: "wmw" },
  telegram: { me: "700100", other: "700200", ids: "tgd" },
} as const;
const SERVICES = ["whatsapp", "telegram"] as const;

/** When the platform hands a message back: once its answer is home, while the call is still
 *  on its way, the same past the time the mirror waits for one, or never. */
type Echo = "after" | "before" | "late" | "none";

interface Opts {
  echo?: Echo;
  script?: Emission[][];
  gate?: PolicyAction;
  /** What the `nth` file to be sent (from 1) meets the `time` it is asked: an error it fails
   *  with (lost after it went out, where that is what the error says), or a wait. */
  meets?: (nth: number, time: number) => Error | Promise<void> | undefined;
}

interface World {
  log: Log;
  /** The files asked of the bridges, by row, in the order they were asked. */
  asked: string[];
  /** The model calls made, and the last one's whole request. */
  calls: () => number;
  request: () => string;
  /** The agent's mind, given every chance to take a turn. */
  think: () => Promise<void>;
  rows: (conversation: string) => Promise<MessageEvent[]>;
  /** A message the platform hands over that no send of ours made. */
  hears: (service: Bridged, message: Partial<BridgeMessage>) => Promise<void>;
  owner: (text: string) => Promise<unknown>;
  until: (cond: () => Promise<boolean>) => Promise<void>;
  /** Nothing waits to go out, and what came back has been read. */
  settled: () => Promise<void>;
}

const nap = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function world(engine: Substrate, opts: Opts, fn: (w: World) => Promise<void>) {
  const echo = opts.echo ?? "none";
  const store = await engine.fresh();
  const log = await store.open();
  const dir = await Deno.realPath(await Deno.makeTempDir());
  await seedOrg(onFiles(`${dir}/docs`));
  await bringSystemDocs(onFiles(`${dir}/docs`));
  for (const name of ["a", "b", "c"]) await Deno.writeTextFile(`${dir}/${name}.jpg`, name);
  await members(log, "a1");
  await log.upsertConnections(SERVICES.map((service) => ({
    service,
    address: ON[service].me,
    agentId: "a1",
    extra: { mirrors: { self: ON[service].me } },
  })));
  await log.upsertMemberships([{
    service: "local",
    connection: "default",
    conversation: "mind@a1",
    agentId: "a1",
    sessionId: "mind",
  }]);

  const ingests = Object.fromEntries(SERVICES.map((service) => [
    service,
    createBridgeIngest(service, {
      publish: log.publish,
      store: log,
      read: (q) => log.read(q),
      bearer: () => Promise.reject(new Error("nothing is posted here")),
    }),
  ]));
  let cursor = 0;
  const hears = (service: Bridged, over: Partial<BridgeMessage>) => {
    const { me, other, ids } = ON[service];
    const at = `${++cursor}`;
    return ingests[service].take({
      session: `${me}@acme`,
      cursor: at,
      items: [{
        cursor: at,
        type: "batch",
        body: {
          organization_address: me,
          messages: [{
            external_id: `${ids}.${me}.${other}.${other}.T${at}`,
            conversation_address: other,
            sender_address: other,
            content: { version: "1", type: "text", kind: "text", text: "hola" },
            timestamp: new Date().toISOString(),
            ...over,
          }],
        },
      }],
    });
  };

  const messages: NonNullable<XiPorts["messages"]> = Object.fromEntries(
    BRIDGES.map((k) => [k.service, (parts: Part[]) => messagesOf(k, parts)]),
  );
  const asked: string[] = [];
  const sent = new Map<string, string>(); // key → the platform's id
  const echoes = new Map<string, () => Promise<void>>();
  const loose: Promise<void>[] = [];
  const bridge = (service: Bridged) => async (call: SendCall): Promise<Sent> => {
    const { me, ids } = ON[service];
    const chat = call.record.conversation_address;
    const file = call.record.content.type === "file";
    if (file) asked.push(call.key);
    const met = file
      ? opts.meets?.(new Set(asked).size, asked.filter((k) => k === call.key).length)
      : undefined;
    if (met instanceof Error && !(met instanceof Unconfirmed)) throw met;
    const fresh = !sent.has(call.key);
    if (fresh) sent.set(call.key, `${ids}.${me}.${chat}.${me}.M${sent.size + 1}`);
    const external_id = sent.get(call.key)!;
    const back = () =>
      hears(service, {
        external_id,
        conversation_address: chat,
        sender_address: me,
        content: { version: "1", ...call.record.content } as BridgeMessage["content"],
        status: { sent: new Date().toISOString() },
      });
    if (fresh && (echo === "before" || echo === "late")) {
      await back();
      await nap(60); // the mirror reads it while the answer is on its way
    }
    if (met instanceof Error) throw met;
    await met;
    if (fresh && echo === "after") echoes.set(call.key, back);
    return { external_id };
  };

  const stops = [
    createMirror({
      subscribe: (l, o) => log.subscribe(l, o),
      publish: log.publish,
      read: (q) => log.read(q),
      gates: (scope) => log.gates(scope),
      aliases: () => log.aliases(),
      messages,
      setDelivery: (id, patch) => log.setDelivery(id, patch),
    }, echo === "late" ? 0 : 60_000), // longer than any test waits
    ...BRIDGES.map((kind) =>
      createBridgeDispatch(kind, {
        subscribe: (l, o) => log.subscribe(l, o),
        read: (q) => log.read(q),
        setDelivery: (id, patch) => log.setDelivery(id, patch),
        send: bridge(kind.service),
        onSent: (e) => void loose.push(echoes.get(e.id)?.() ?? Promise.resolve()),
      })
    ),
  ];

  const model = scripted(
    (opts.script ?? []).map((said) =>
      canned(said, said.some((s) => s.kind === "tool_use") ? "tool_use" : "end_turn")
    ),
  );
  let request = "";
  const transport: ModelTransport = (params, emit, ...rest) => {
    request = JSON.stringify(params);
    return model.transport(params, emit, ...rest);
  };
  const config: AgentConfig = {
    agentId: "a1",
    sessionId: "mind",
    model: "claude-x",
    maxTokens: 1024,
    gate: () => opts.gate ?? "allow",
    // the world wakes it only where it holds the floor
    digestAfterMessages: 100,
    digestMinutes: 600,
    sleepHours: null,
    retryDelaysMs: [0, 0],
  };
  const ports: XiPorts = {
    log: scoped(log, policyFor({ agentId: "a1", id: "mind" })),
    docs: await openFileDocs(`${dir}/docs`),
    transport,
    messages,
    files: localFiles({ home: dir, roots: [dir] }, fileStorage(`${dir}/data`)),
  };
  const until = async (cond: () => Promise<boolean>) => {
    for (const t0 = Date.now(); Date.now() - t0 < 20_000; await nap(20)) {
      if (await cond()) return;
    }
    throw new Error("waited too long");
  };
  try {
    await nap(50); // the subscriptions arm
    await fn({
      log,
      asked,
      calls: model.calls,
      request: () => request,
      think: async () => {
        for (let i = 0; i < 8; i++) await xi(config, ports);
      },
      rows: async (conversation) =>
        (await log.read({ conversation, types: ["message"] })) as MessageEvent[],
      hears,
      owner: (text) => log.publish(inMind({ parts: [saying(text)] })),
      until,
      settled: async () => {
        await until(async () => (await log.read({ state: "queued" })).length === 0);
        await Promise.all(loose);
        await nap(200);
      },
    });
  } finally {
    for (const stop of stops) await stop();
    await log.close();
    await store.drop();
    await Deno.remove(dir, { recursive: true });
  }
}

const saying = (text: string): Part => ({ type: "text", kind: "text", text });
const image = (name: string): FilePart => ({
  type: "file",
  kind: "image",
  file: { mime_type: "image/jpeg", uri: `https://example.org/${name}.jpg` },
});
/** A line in the agent's mind: the owner's at the terminal, unless it says otherwise. */
const inMind = (over: Partial<MessageEvent>): Draft<MessageEvent> => ({
  ts: new Date().toISOString(),
  type: "message",
  envelope: {
    service: "local",
    connection_address: "default",
    conversation: { address: "mind@a1" },
    sender: { address: "ana", name: "Ana" },
  },
  parts: [],
  ...over,
});
/** The agent's own line with three files, which the mirror copies to both chats. */
const VOICE = inMind({
  agent: { id: "a1", session_id: "mind" },
  payload: { turn_id: "t1" },
  parts: [saying("las fotos"), image("a"), image("b"), image("c")],
});
/** What a row says: words beside its file, or on it, as an echo brings them. */
const textOf = (e: MessageEvent) => e.parts.map((p) => p.text ?? "").join("");
const idsOf = (rows: MessageEvent[]) => rows.map((e) => e.envelope.external_id);

/** The turn that sends three files to `other`, and the one that says it did. */
const SENDS = (service: Bridged): Emission[][] => [
  [{
    kind: "tool_use",
    name: "send",
    input: {
      to: ON[service].other,
      connection: ON[service].me,
      text: "las fotos",
      files: ["a.jpg", "b.jpg", "c.jpg"],
    },
  }],
  [{ kind: "assistant", text: "listo" }],
];

/** The clock's sweep, once every rung so far has waited itself out. */
const sweep = (log: Log) => log.sweep(new Date(Date.now() + 61_000).toISOString());

for (const [engine, substrate] of ENGINES) {
  const test = (name: string, fn: () => Promise<void>) => Deno.test(`${engine}: ${name}`, fn);

  for (const echo of ["after", "before", "late", "none"] as const) {
    test(`a line with three files is three rows in each chat that mirrors the mind, and none comes back as the owner's (echo: ${echo})`, () =>
      world(substrate, { echo }, async (w) => {
        const line = await w.log.publish(VOICE);
        await w.until(async () =>
          (await Promise.all(SERVICES.map((s) => w.rows(ON[s].me))))
            .every((rows) => idsOf(rows).filter(Boolean).length === 3)
        );
        await w.settled();
        for (const service of SERVICES) {
          const { me } = ON[service];
          const rows = await w.rows(me);
          assertEquals(rows.map(textOf), ["`[agent]` las fotos", "`[agent]`", "`[agent]`"]);
          assertEquals(rows.map((e) => e.parts.filter((p) => p.type === "file").length), [1, 1, 1]);
          assertEquals(rows.map((e) => e.payload?.ref_id), [line!.id, line!.id, line!.id]);
          assertEquals(new Set(idsOf(rows)).size, 3);
          // each was asked once, in their order
          const ids = rows.map((e) => e.id);
          assertEquals(w.asked.filter((k) => ids.includes(k)), ids);
        }
        assertEquals((await w.rows("mind@a1")).map((e) => e.id), [line!.id]);
        await w.think();
        assertEquals(w.calls(), 0);

        // an answer to the last of them is an answer to the line, whose first copy it quotes
        // on the other surface
        const copies = await Promise.all(SERVICES.map((s) => w.rows(ON[s].me)));
        const [onWhatsapp, onTelegram] = copies.map(idsOf);
        const { me } = ON.telegram;
        await w.hears("telegram", {
          conversation_address: me,
          sender_address: me,
          content: {
            version: "1",
            type: "text",
            kind: "text",
            text: "esta sí",
            re_message_id: onTelegram[2]!.slice("telegram:".length),
          },
        });
        await w.until(async () => (await w.rows(ON.whatsapp.me)).length === 4);
        await w.settled();
        const answers = await w.rows("mind@a1");
        assertEquals(answers.map((e) => e.payload?.ref_id), [undefined, line!.id]);
        const [, , , quoting] = await w.rows(ON.whatsapp.me);
        assertEquals(quoting.payload?.ref_external_id, onWhatsapp[0]);
      }));
  }

  test("a file the owner sends while a copy is on its way is theirs, and wakes the agent", async () => {
    const [second, third] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    await world(substrate, {
      echo: "before",
      meets: (nth) => nth === 2 ? second.promise : nth === 3 ? third.promise : undefined,
    }, async (w) => {
      const { me, ids } = ON.telegram;
      await w.log.upsertConnections([{
        service: "whatsapp",
        address: ON.whatsapp.me,
        extra: { unmirrored: true },
      }]);
      await w.log.publish(VOICE);
      await w.until(() => Promise.resolve(w.asked.length === 2));
      await w.hears("telegram", {
        external_id: `${ids}.${me}.${me}.${me}.OWN`,
        conversation_address: me,
        sender_address: me,
        content: { version: "1", ...image("mine") } as BridgeMessage["content"],
      });
      // it waits for the one that was on its way, and not for the next
      second.resolve();
      await w.until(async () => (await w.rows("mind@a1")).length === 2);
      assertEquals((await w.log.read({ state: "queued" })).length, 1);
      third.resolve();
      await w.settled();
      const [, theirs, ...more] = await w.rows("mind@a1");
      assertEquals([theirs.payload?.turn_id, theirs.parts, more], [undefined, [image("mine")], []]);
      assertEquals((await w.rows(me)).length, 4);
      await w.think();
      assertEquals(w.calls(), 1);
      // the line it copied is there once, and its copies are not
      assertEquals(w.request().split("las fotos").length - 1, 1);
      assert(!w.request().includes("`[agent]`"));
    });
  });

  for (const service of SERVICES) {
    const { me, other, ids } = ON[service];

    for (const echo of ["after", "before", "none"] as const) {
      test(`a send of three files on ${service} is three lines of the agent's, which keeps the floor (echo: ${echo})`, () =>
        world(substrate, { echo, script: SENDS(service) }, async (w) => {
          await w.hears(service, {});
          await w.owner("mandale las fotos");
          await w.think();
          await w.until(async () => idsOf(await w.rows(other)).filter(Boolean).length === 4);
          await w.settled();
          const [, ...sent] = await w.rows(other);
          assertEquals(sent.map(textOf), ["las fotos", "", ""]);
          assertEquals(w.asked.filter((k) => sent.some((e) => e.id === k)), sent.map((e) => e.id));
          assertEquals(sent.map((e) => e.agent?.session_id), ["mind", "mind", "mind"]);
          const [result] = await w.log.read({ types: ["tool_result"] }) as ToolResultEvent[];
          assertStringIncludes(
            String((result.parts[0].data as { output: unknown }).output),
            `sent · ids ${sent.map((e) => shortId(e.id)).join(", ")} — `,
          );
          // the agent wakes for none of it
          const calls = w.calls();
          await w.think();
          assertEquals([calls, w.calls()], [2, 2]);
          // the floor is its own, so the answer reaches it at once, with each file said once
          await w.hears(service, {});
          await w.think();
          assertEquals(w.calls(), 3);
          for (const e of sent) {
            const file = e.parts.find((p) => p.type === "file")!;
            assertEquals(w.request().split(file.file.uri).length - 1, 1);
          }
          // the owner steps in with a file of their own: the floor is theirs
          await w.hears(service, {
            external_id: `${ids}.${me}.${other}.${me}.OWN`,
            sender_address: me,
            content: { version: "1", ...image("mine") } as BridgeMessage["content"],
          });
          await w.hears(service, {});
          await w.think();
          assertEquals(w.calls(), 3);
        }));
    }

    for (const echo of ["before", "none"] as const) {
      test(`a lost answer to the second file on ${service} is asked again and writes no row (echo: ${echo})`, () =>
        world(substrate, {
          echo,
          script: SENDS(service),
          meets: (nth, time) => nth === 2 && time === 1 ? new Unconfirmed("HTTP 504") : undefined,
        }, async (w) => {
          await w.hears(service, {});
          await w.owner("mandale las fotos");
          await w.think();
          await w.until(async () => (await w.log.read({ state: "failed" })).length === 2);
          assertEquals(w.asked.length, 2); // the third waits its turn
          await w.settled();
          await sweep(w.log);
          await w.settled();
          const [, ...sent] = await w.rows(other);
          const [first, second, third] = sent.map((e) => e.id);
          assertEquals(sent.map(textOf), ["las fotos", "", ""]);
          assertEquals(new Set(idsOf(sent)).size, 3);
          assertEquals(w.asked, [first, second, second, third]);
        }));
    }
  }

  for (const echo of ["before", "none"] as const) {
    test(`a copy whose second file lost its answer writes no row, and the mind hears nothing of it (echo: ${echo})`, () =>
      world(substrate, {
        echo,
        meets: (nth, time) => nth === 2 && time === 1 ? new Unconfirmed("HTTP 504") : undefined,
      }, async (w) => {
        const { me } = ON.telegram;
        await w.log.upsertConnections([{
          service: "whatsapp",
          address: ON.whatsapp.me,
          extra: { unmirrored: true },
        }]);
        await w.log.publish(VOICE);
        await w.until(async () => (await w.log.read({ state: "failed" })).length === 2);
        await w.settled();
        await sweep(w.log);
        await w.settled();
        const rows = await w.rows(me);
        assertEquals(rows.map(textOf), ["`[agent]` las fotos", "`[agent]`", "`[agent]`"]);
        assertEquals(new Set(idsOf(rows).filter(Boolean)).size, 3);
        assertEquals([...new Set(w.asked)], rows.map((e) => e.id));
        assertEquals((await w.rows("mind@a1")).length, 1);
      }));
  }

  test("the files of a send keep their order while the first is tried again", () =>
    world(substrate, {
      script: SENDS("telegram"),
      meets: (nth, time) => nth === 1 && time <= 2 ? new DispatchError("away", 503) : nap(20),
    }, async (w) => {
      await w.hears("telegram", {});
      await w.owner("mandale las fotos");
      await w.think();
      for (const tries of [1, 2]) {
        await w.until(async () => (await w.log.read({ state: "failed" })).length === 3);
        await w.settled();
        assertEquals(w.asked.length, tries);
        // the second rung is five minutes long
        await w.log.sweep(new Date(Date.now() + 301_000).toISOString());
      }
      await w.settled();
      const [, ...sent] = await w.rows(ON.telegram.other);
      const [first, second, third] = sent.map((e) => e.id);
      assertEquals(w.asked, [first, first, first, second, third]);
    }));

  test("a first file refused for good holds nothing back, and the agent is told its words stayed too", () =>
    world(substrate, {
      script: SENDS("whatsapp"),
      meets: (nth) => nth === 1 ? new DispatchError("too large", 413) : undefined,
    }, async (w) => {
      await w.hears("whatsapp", {});
      await w.owner("mandale las fotos");
      await w.think();
      await w.until(() => Promise.resolve(w.asked.length === 3));
      await w.settled();
      const [, ...sent] = await w.rows(ON.whatsapp.other);
      assertEquals(sent.map((e) => e.envelope.status), ["failed", "dispatched", "dispatched"]);
      assertEquals(await reportSends(w.log), 1);
      const told = (await w.log.read({ types: ["tool_result"] })).at(-1) as ToolResultEvent;
      const line = outcomeLine(told);
      assertStringIncludes(line, "files: 3)");
      assertStringIncludes(
        line,
        ` · ${shortId(sent[0].id)} [image] las fotos — not delivered: too large`,
      );
    }));

  for (const line of ["/y", "/n"]) {
    test(`a send of three files is one card, and one answer rules on all of it (${line})`, () =>
      world(substrate, { script: SENDS("telegram"), gate: "ask" }, async (w) => {
        await w.hears("telegram", {});
        await w.owner("mandale las fotos");
        await w.think();
        const cards = await w.log.read({ types: ["permission_request"] });
        assertEquals([cards.length, w.asked.length], [1, 0]);
        const ruled = answer({ line }, cards as PermissionRequestEvent[]);
        if (isRefusal(ruled)) throw new Error("no answer");
        await w.log.publish(answerRows(ruled, line, {
          agent: { id: "a1", session_id: "mind" },
          envelope: inMind({}).envelope,
        }) as Draft<Event>[]);
        await w.think();
        const out = line === "/y" ? 3 : 0;
        await w.until(async () => (await w.rows(ON.telegram.other)).length === 1 + out);
        await w.settled();
        assertEquals((await w.rows(ON.telegram.other)).length, 1 + out);
        assertEquals((await w.log.read({ types: ["permission_request"] })).length, 1);
        // the card and what was said cross to the owner's chats: the rest is the send
        const [, ...sent] = await w.rows(ON.telegram.other);
        assertEquals(w.asked.filter((k) => sent.some((e) => e.id === k)).length, out);
      }));
  }

  test("a service that takes several files in one message keeps them in one row", () =>
    world(substrate, {
      script: [
        [{
          kind: "tool_use",
          name: "send",
          input: { to: "C1", connection: "T1:U1", text: "las fotos", files: ["a.jpg", "b.jpg"] },
        }],
        [{ kind: "assistant", text: "listo" }],
      ],
    }, async (w) => {
      await w.log.upsertConnections([{ service: "slack", address: "T1:U1", agentId: "a1" }]);
      await w.owner("mandá las fotos al canal");
      await w.think();
      const rows = await w.rows("C1");
      assertEquals(rows.map((e) => e.parts.map((p) => p.type)), [["text", "file", "file"]]);
    }));
}
