import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { createMirror } from "./mirror.ts";
import { words } from "../i18n.ts";
import { SILENCE } from "../render.ts";
import { answerLine, parseVerdict } from "../verdict.ts";
import { type Log, openLog } from "../store/log.ts";
import { members } from "../testing.ts";
import type {
  CallFailure,
  Draft,
  Event,
  FilePart,
  MessageEvent,
  Part,
  PermissionResponseEvent,
  PresenceLevel,
  TextPart,
  ToolUseEvent,
} from "../types.ts";
import type { Connections } from "../store/connections.ts";
import type { DeliveryPatch } from "../store/log.ts";

/** A live org with two alias surfaces bound to `ana`: the Slack self-DM `D1` (grant
 *  `T1:U1`) and the WA self-chat `549` (paired own number). The mirror under test rides a
 *  REAL log — the upsert/absorb machinery is half the contract. */
async function withMirror(
  fn: (t: {
    publish: (e: Draft<Event>) => Promise<Event>;
    inConv: (conversation: string) => Promise<MessageEvent[]>;
    /** ana's mind, rows of one type — what a settlement or a harness word lands as. */
    inMind: (type: string) => Promise<Event[]>;
    setDelivery: (id: string, patch: DeliveryPatch) => Promise<void>;
    waitFor: (cond: () => boolean | Promise<boolean>, ms?: number) => Promise<void>;
    log: Pick<Connections, "deleteConnections" | "upsertConnections">;
  }) => Promise<void>,
  postingMs = 30, // the waited constant, shrunk (§9) — the echo tests widen it past any wait
  locale?: string, // the org's tongue — unset, the harness speaks English
  presence: PresenceLevel = "tools", // the loudest level: every line a surface can hear
  asked = true, // whether the mind's stretch was asked for (presence's `asked`)
): Promise<void> {
  const dir = await Deno.makeTempDir();
  const log = await openLog(dir);
  await members(log, "ana");
  await log.upsertConnections([
    { service: "slack", address: "T1" }, // the workspace anchor inbounds carry (§4)
    { service: "slack", address: "T1:U1", agentId: "ana", extra: { mirrors: { self: "D1" } } },
    { service: "whatsapp", address: "549", agentId: "ana" }, // WA binding is DERIVED (§4)
  ]);
  const stop = createMirror({
    subscribe: (l, o) => log.subscribe(l, o),
    publish: log.publish,
    read: (q) => log.read(q),
    gates: (scope) => log.gates(scope),
    aliases: () => log.aliases(),
    setDelivery: (id, patch) => log.setDelivery(id, patch),
    locale: () => locale,
    presence: () => presence,
    asked: () => asked,
  }, postingMs);
  const waitFor = async (cond: () => boolean | Promise<boolean>, ms = 20_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("waitFor timeout");
  };
  try {
    await new Promise((r) => setTimeout(r, 50)); // let the subscription arm
    await fn({
      publish: (e) => log.publish(e) as Promise<Event>, // mirror drafts always store
      inConv: async (conversation) =>
        (await log.read({ conversation, types: ["message"] })) as MessageEvent[],
      inMind: (type) => log.read({ conversation: "mind@ana", types: [type as Event["type"]] }),
      setDelivery: (id, patch) => log.setDelivery(id, patch),
      waitFor,
      log,
    });
  } finally {
    await stop();
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
}

const aliasInbound = (
  text: string,
  over: Partial<{ external_id: string; extra: Record<string, unknown> }> = {},
): Draft<MessageEvent> => ({
  ts: new Date().toISOString(),
  type: "message",
  envelope: {
    service: "slack",
    connection_address: "T1", // events anchor to the workspace, the binding is the grant (§4)
    conversation: { address: "D1", kind: "direct" },
    sender: { address: "U1", name: "ana" },
    ...(over.external_id ? { external_id: over.external_id } : {}),
  },
  parts: [{ type: "text", kind: "text", text }],
  ...(over.extra ? { extra: over.extra } : {}),
});

const mindMsg = (
  text: string,
  over: Partial<MessageEvent> = {},
): Draft<MessageEvent> => ({
  ts: new Date().toISOString(),
  type: "message",
  envelope: {
    service: "local",
    connection_address: "default",
    conversation: { address: "mind@ana" },
    sender: { address: "ana", name: "ana" },
  },
  parts: [{ type: "text", kind: "text", text }],
  ...over,
});

const textOf = (e: MessageEvent) =>
  (e.parts ?? []).filter((p) => p.type === "text").map((p) => (p as { text: string }).text)
    .join("\n");

Deno.test("mirror fan-in: an alias inbound copies to the mind and cross-CCs the other surface", async () => {
  await withMirror(async ({ publish, inConv, waitFor }) => {
    const origin = await publish(aliasInbound("pick up milk", {
      external_id: "slack:T1:D1:111.1",
    }));

    // the mind copy: wakes like a REPL line — signed with the principal the binding
    // names (§4), provenance in `via`, cause home
    await waitFor(async () => (await inConv("mind@ana")).length === 1);
    const [copy] = await inConv("mind@ana");
    // the principal's stamp (§3): whose mind + through the harness — and no turn_id,
    // which is what keeps the copy input rather than voice
    assertEquals(copy.agent, { id: "ana", session_id: "mind" });
    assertEquals(copy.payload?.turn_id, undefined);
    assertEquals(copy.envelope.sender, { address: "ana", name: "ana" });
    assertEquals(textOf(copy), "pick up milk");
    assertEquals(copy.payload?.ref_id, origin.id);
    assertEquals(copy.extra?.via, {
      event: origin.id,
      service: "slack",
      connection: "T1",
      conversation: "D1",
      external_id: "slack:T1:D1:111.1",
    });

    // the cross-broadcast: fan-out over the copy reaches WA — tagged, agent-legged
    await waitFor(async () => (await inConv("549")).length === 1);
    const [cc] = await inConv("549");
    assertEquals(cc.agent?.id, "ana");
    assertEquals(textOf(cc), "`[via slack]` pick up milk"); // her own surface: no name
    // …and never back to the origin surface
    await new Promise((r) => setTimeout(r, 150));
    assertEquals((await inConv("D1")).length, 1);
  });
});

Deno.test("mirror fan-in: a line reaches the mind with the time it was written, however late it is copied", async () => {
  await withMirror(async ({ publish, inConv, waitFor }) => {
    const ts = new Date(Date.now() - 48 * 3_600_000).toISOString(); // written during a stop
    await publish({ ...aliasInbound("pick up milk", { external_id: "slack:T1:D1:1.1" }), ts });
    await waitFor(async () => (await inConv("mind@ana")).length === 1);
    assertEquals((await inConv("mind@ana"))[0].ts, ts);
  });
});

Deno.test("mirror fan-out: the agent's voice CCs tagged to every alias, and CCs never re-enter", async () => {
  await withMirror(async ({ publish, inConv, waitFor }) => {
    await publish(
      mindMsg("done!", { agent: { id: "ana", session_id: "mind" }, payload: { turn_id: "t9" } }),
    );

    await waitFor(async () =>
      (await inConv("D1")).length === 1 && (await inConv("549")).length === 1
    );
    for (const conv of ["D1", "549"]) {
      const [cc] = await inConv(conv);
      // tagged: on a self-conversation surface both speakers render as the principal —
      // the tag is what tells the agent's output from the principal's input there
      assertEquals(textOf(cc), "`[agent]` done!");
      assertEquals(cc.agent?.id, "ana");
      assertEquals(cc.extra?.via, {
        event: cc.payload?.ref_id,
        service: "local",
        conversation: "mind@ana",
      });
    }
    // the loop guard: the CCs are copies (agent + via) — nothing fans back in or out again
    await new Promise((r) => setTimeout(r, 200));
    assertEquals((await inConv("mind@ana")).length, 1);
    assertEquals((await inConv("D1")).length, 1);
    assertEquals((await inConv("549")).length, 1);
  });
});

Deno.test("mirror fan-out: a logged-out surface gets no copy — the live bindings still do", async () => {
  await withMirror(async ({ publish, inConv, waitFor, log }) => {
    await log.deleteConnections([{ service: "slack", address: "T1:U1" }]);
    await publish(
      mindMsg("done!", { agent: { id: "ana", session_id: "mind" }, payload: { turn_id: "t9" } }),
    );
    await waitFor(async () => (await inConv("549")).length === 1);
    await new Promise((r) => setTimeout(r, 200));
    assertEquals((await inConv("D1")).length, 0);
  });
});

Deno.test("mirror: an unmirrored account hears nothing of the mind and steers nothing — the other surface still does both", async () => {
  await withMirror(async ({ publish, inConv, waitFor, log }) => {
    await log.upsertConnections([
      { service: "slack", address: "T1:U1", extra: { unmirrored: true } },
    ]);
    await publish(aliasInbound("a note to myself", { external_id: "slack:T1:D1:111.2" }));
    await publish(
      mindMsg("done!", { agent: { id: "ana", session_id: "mind" }, payload: { turn_id: "t9" } }),
    );
    await waitFor(async () => (await inConv("549")).length === 1);
    await new Promise((r) => setTimeout(r, 200));
    assertEquals((await inConv("D1")).map(textOf), ["a note to myself"]);
    assertEquals((await inConv("mind@ana")).map(textOf), ["done!"]);
    assertEquals((await inConv("549")).map(textOf), ["`[agent]` done!"]);
  });
});

Deno.test("mirror fan-out: a terminal-typed principal line CCs tagged with where it was typed", async () => {
  await withMirror(async ({ publish, inConv, waitFor }) => {
    await publish(mindMsg("hola"));
    await waitFor(async () => (await inConv("D1")).length === 1);
    assertEquals(textOf((await inConv("D1"))[0]), "`[via terminal]` hola");
    assertEquals(textOf((await inConv("549"))[0]), "`[via terminal]` hola");
  });
});

/** A card in ana's mind, for the use whose handle is `bbc24a`. */
const sendCard = (): Draft<Event> => ({
  ts: new Date().toISOString(),
  type: "permission_request",
  payload: { ref_id: "01a0fd7f-cde6-7000-8000-412733bbc24a" },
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
} as Draft<Event>);

/** A principal's answer to `sendCard`, as the door or fan-in writes it: the settlement,
 *  signed, carrying the line that gave it. */
const answered = (
  line: string,
  data: Record<string, unknown>,
  extra?: Record<string, unknown>,
): Draft<Event> => ({
  ts: new Date().toISOString(),
  type: "permission_response",
  payload: { ref_id: "01a0fd7f-cde6-7000-8000-412733bbc24a" },
  agent: { id: "ana", session_id: "mind" },
  envelope: {
    service: "local",
    connection_address: "default",
    conversation: { address: "mind@ana" },
    sender: { address: "ana", name: "ana" },
  },
  parts: [
    { type: "data", kind: "permission_response", data },
    { type: "text", kind: "text", text: line },
  ],
  ...(extra ? { extra } : {}),
} as unknown as Draft<Event>);

Deno.test("mirror fan-out: a line that answers a card quotes the card's crossing, its handle said by the quote", async () => {
  await withMirror(async ({ publish, inConv, waitFor, setDelivery }) => {
    await publish(sendCard());
    await waitFor(async () =>
      (await inConv("D1")).length === 1 && (await inConv("549")).length === 1
    );
    // the dispatchers stamp what they posted
    for (const [conv, id] of [["D1", "slack:T1:D1:200.1"], ["549", "whatsapp:wmw.card"]]) {
      const [cc] = await inConv(conv);
      await setDelivery(cc.id, { external_id: id });
    }
    await publish(
      answered("/n bbc24a not today", { behavior: "deny", scope: "once", reason: "not today" }),
    );
    await waitFor(async () =>
      (await inConv("D1")).length === 2 && (await inConv("549")).length === 2
    );
    const wa = (await inConv("549"))[1];
    assertEquals(textOf(wa), "`[via terminal]` /n not today");
    assertEquals(wa.payload?.ref_external_id, "whatsapp:wmw.card");
    assertEquals((await inConv("D1"))[1].payload?.ref_external_id, "slack:T1:D1:200.1");
  });
});

Deno.test("mirror fan-out: a thumb on a card crosses as its glyph, quoting the card", async () => {
  await withMirror(async ({ publish, inConv, waitFor, setDelivery }) => {
    const card = await publish(sendCard());
    await waitFor(async () => (await inConv("549")).length === 1);
    await setDelivery((await inConv("549"))[0].id, { external_id: "whatsapp:wmw.card" });
    // a thumb given on Slack, settled at fan-in: the settlement carries the glyph
    await publish(answered("👍", { behavior: "allow", scope: "once" }, {
      via: { event: "x", service: "slack", conversation: "D1" },
    }));
    await waitFor(async () => (await inConv("549")).length === 2);
    const wa = (await inConv("549"))[1];
    assertEquals(textOf(wa), "`[via slack]` 👍");
    assertEquals(wa.payload?.ref_external_id, "whatsapp:wmw.card");
    // an un-react says nothing
    await publish(mindMsg("", {
      payload: { ref_id: card.id, action: "remove" },
      parts: [{ type: "data", kind: "reaction", data: { unicode: "👍" } }],
      extra: { via: { event: "y", service: "slack", conversation: "D1" } },
    }));
    await new Promise((r) => setTimeout(r, 150));
    assertEquals((await inConv("549")).length, 2);
  });
});

Deno.test("mirror fan-out: the agent's cancel of an ask crosses as a reply to its card", async () => {
  await withMirror(async ({ publish, inConv, waitFor, setDelivery }) => {
    await publish(sendCard());
    await waitFor(async () => (await inConv("549")).length === 1);
    await setDelivery((await inConv("549"))[0].id, { external_id: "whatsapp:wmw.card" });
    const cancel = (id: string): Draft<ToolUseEvent> => ({
      ts: new Date().toISOString(),
      type: "tool_use",
      payload: { turn_id: "t1" },
      agent: { id: "ana", session_id: "mind" },
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: "mind@ana" },
      },
      parts: [{ type: "data", kind: "tool_use", data: { name: "cancel", input: { id } } }],
    });
    // the card's handle, as the model reads it
    await publish(cancel("bbc24a"));
    await waitFor(async () => (await inConv("549")).length === 2);
    assertEquals((await inConv("549"))[1].payload?.ref_external_id, "whatsapp:wmw.card");
    // an id nothing open wears quotes nothing
    await publish(cancel("ffffff"));
    await waitFor(async () => (await inConv("549")).length === 3);
    assertEquals((await inConv("549"))[2].payload?.ref_external_id, undefined);
  });
});

Deno.test("mirror fan-out: a tool call crosses as one redacted line", async () => {
  await withMirror(async ({ publish, inConv, waitFor }) => {
    const use: Draft<ToolUseEvent> = {
      ts: new Date().toISOString(),
      type: "tool_use",
      payload: { turn_id: "t1" },
      agent: { id: "ana", session_id: "mind" },
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: "mind@ana" },
      },
      parts: [{
        type: "data",
        kind: "tool_use",
        data: { name: "bash", input: { command: "git status\n# extra" } },
      }],
    };
    await publish(use);
    await waitFor(async () => (await inConv("D1")).length === 1);
    assertEquals(textOf((await inConv("D1"))[0]), "`[agent tool]` **bash**(git status # extra)");
    // a long call crosses in one line's worth (256), not a terminal row's
    const command = `sonar api GET '/events?conversationAddress=${"x".repeat(400)}'`;
    await publish({
      ...use,
      parts: [{ ...use.parts[0], data: { name: "bash", input: { command } } }],
    });
    await waitFor(async () => (await inConv("D1")).length === 2);
    const line = textOf((await inConv("D1"))[1]).replace("`[agent tool]` ", "").replaceAll("*", "");
    assertEquals(line.length, 256);
    assert(line.startsWith("bash(sonar api GET '/events?conversationAddress=xxx"));
  });
});

Deno.test("mirror fan-out: a tool line names the addresses it points at, off the log", async () => {
  await withMirror(async ({ publish, inConv, waitFor }) => {
    // the group has to be IN the log for its name to be knowable — that is the directory
    await publish({
      ts: new Date().toISOString(),
      type: "message",
      envelope: {
        service: "whatsapp",
        connection_address: "549",
        external_id: "wa-g1",
        conversation: {
          address: "120363000000000481@g.us",
          name: "Sprinters Friends",
          kind: "group",
        },
        sender: { address: "5493", name: "Germán" },
      },
      parts: [{ type: "text", kind: "text", text: "salimos jueves" }],
    });
    await publish({
      ts: new Date().toISOString(),
      type: "tool_use",
      payload: { turn_id: "t2" },
      agent: { id: "ana", session_id: "mind" },
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: "mind@ana" },
      },
      parts: [{
        type: "data",
        kind: "tool_use",
        data: { name: "search", input: { in: "120363000000000481@g.us", text: "Catamarca" } },
      }],
    } as Draft<ToolUseEvent>);
    await waitFor(async () => (await inConv("D1")).length === 1);
    // the principal reads the call on a surface: it must say WHERE, not a wire handle
    assertEquals(
      textOf((await inConv("D1"))[0]),
      "`[agent tool]` **search**(in: Sprinters Friends, text: Catamarca)",
    );
  });
});

Deno.test("mirror fan-out: a send's card is laid out in rows, in the surface's tongue", async () => {
  await withMirror(async ({ publish, inConv, waitFor }) => {
    await publish({
      ts: new Date().toISOString(),
      type: "permission_request",
      payload: { ref_id: "01a0-use" },
      agent: { id: "ana", session_id: "mind" },
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: "mind@ana" },
      },
      parts: [{
        type: "data",
        kind: "permission_request",
        data: {
          tool: "send",
          call: "send(to: Vivian)",
          detail: "send(to: Vivian, text: hola! nos vemos)",
          send: {
            conversation: { name: "Vivian", address: "5492605550107" },
            last: { from: "Vivian", text: "llegás?", at: "23 Sep 16:42" },
            text: "hola!\nnos vemos",
            files: [{ kind: "image", name: "mapa.png" }],
          },
        },
      }],
    } as Draft<Event>);
    await waitFor(async () => (await inConv("D1")).length === 1);
    assertEquals(
      textOf((await inConv("D1"))[0]),
      "`[agent asks]` approve **send**\n\n" +
        "**Conversation**: Vivian (5492605550107)\n\n" +
        "**Last message** (Vivian, 23 Sep 16:42):\nllegás?\n\n" +
        "**Attachments**:\n[image] mapa.png\n\n" +
        "**Reply**:\nhola!\nnos vemos\n\n" +
        "`reply /y to approve · /n <reason> to refuse · or react 👍 / 👎 · 🤖 approves the whole conversation`",
    );
  });
});

Deno.test("mirror fan-out: the approval card crosses, arguments and reply syntax included", async () => {
  await withMirror(async ({ publish, inConv, waitFor }) => {
    // a gate is only a gate if the approver can see it: on a surface there are no key
    // bindings, so the card carries what will be said AND how to answer
    await publish({
      ts: new Date().toISOString(),
      type: "permission_request",
      payload: { ref_id: "01a0-use" },
      agent: { id: "ana", session_id: "mind" },
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: "mind@ana" },
      },
      parts: [{
        type: "data",
        kind: "permission_request",
        data: {
          tool: "send",
          call: "send(to: Vivian)",
          detail: "send(to: Vivian, text: hola)",
        },
      }],
    } as Draft<Event>);
    await waitFor(async () => (await inConv("D1")).length === 1);
    const line = textOf((await inConv("D1"))[0]);
    // the FULL rendering, not the short one: what the anchor lists and what a person
    // approves are different questions (§9)
    assertStringIncludes(line, "`[agent asks]` approve **send**(to: Vivian, text: hola)");
    assertStringIncludes(line, "/y");
    assertStringIncludes(line, "/n");
  });
});

Deno.test("mirror fan-out: under a Spanish locale the harness speaks Spanish — the keys stay `/y` `/n`", async () => {
  await withMirror(
    async ({ publish, inConv, waitFor }) => {
      await publish({
        ts: new Date().toISOString(),
        type: "permission_request",
        payload: { ref_id: "01a0-use" },
        agent: { id: "ana", session_id: "mind" },
        envelope: {
          service: "local",
          connection_address: "default",
          conversation: { address: "mind@ana" },
        },
        parts: [{
          type: "data",
          kind: "permission_request",
          data: { tool: "send", call: "send(to: Vivian)", detail: "send(to: Vivian, text: hola)" },
        }],
      } as Draft<Event>);
      await publish({
        ts: new Date().toISOString(),
        type: "delta",
        agent: { id: "ana", session_id: "mind" },
        envelope: {
          service: "local",
          connection_address: "default",
          conversation: { address: "mind@ana" },
        },
        parts: [{ type: "data", kind: "delta", data: { kind: "thinking" } }],
      });
      // a verdict's refusal: the model reads the English `error`, the surface its own tongue
      await publish({
        ts: new Date().toISOString(),
        type: "error",
        envelope: {
          service: "local",
          connection_address: "default",
          conversation: { address: "mind@ana" },
        },
        parts: [{
          type: "data",
          kind: "error",
          data: {
            error: "that approval was already answered — 2 still waiting, /y answers the newest",
            refusal: { refusal: "answered", waiting: 2 },
          },
        }],
      } as Draft<Event>);
      await waitFor(async () => (await inConv("D1")).length === 3);
      const [card, presence, refused] = (await inConv("D1")).map(textOf);
      assertEquals(
        refused,
        "`[sistema]` esa aprobación ya fue respondida — quedan 2 esperando, /y responde la más reciente",
      );
      // the frame translates; the tool detail (API surface) and the commands the verdict
      // parser reads do not — a principal typing off the hint still settles the card
      assertStringIncludes(
        card,
        "`[agente pregunta]` aprobar **send**(to: Vivian, text: hola)\n\n" +
          "`responder /y para aprobar · /n <motivo> para rechazar · o reaccionar 👍 / 👎 · 🤖 aprueba toda la conversación`",
      );
      assertEquals(parseVerdict("/y"), { behavior: "allow", scope: "once" });
      assertEquals(presence, "`[agente pensando...]`");
    },
    30,
    "es_AR.UTF-8",
  );
});

Deno.test("words: the tongue is the locale's language subtag; one we don't speak is English", () => {
  assertEquals(words("es_AR.UTF-8").agent, "agente");
  assertEquals(words("es").agent, "agente");
  assertEquals(words("pt_BR.UTF-8").agent, "agent");
  assertEquals(words(null).agent, "agent");
  assertEquals(words(undefined).agent, "agent");
});

/** A card in ana's mind asking about `use` — gated, so the store counts it open. */
const cardOn = (use: string, to: string): Draft<Event> => ({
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
    data: { tool: "send", call: `send(to: ${to})`, detail: `send(to: ${to}, text: hola)` },
  }],
} as Draft<Event>);

Deno.test("mirror fan-in: a line that answers a card is its settlement — no message, the quote translated (§9)", async () => {
  await withMirror(async ({ publish, inConv, inMind, setDelivery, waitFor }) => {
    // two cards cross to the self-DM, and the dispatcher claims each CC
    await publish(cardOn("01a0-use-a", "Vivian"));
    await publish(cardOn("01a0-use-b", "Lucas"));
    await waitFor(async () => (await inConv("D1")).length === 2);
    const [ccA, ccB] = await inConv("D1");
    await setDelivery(ccA.id, { external_id: "slack:T1:D1:666.6" });
    await setDelivery(ccB.id, { external_id: "slack:T1:D1:666.7" });
    const settled = async () => (await inMind("permission_response")) as PermissionResponseEvent[];

    // the principal replies to the OLDER card: the quote names a surface row, the mirror
    // joins it to the card, and the mind gets the settlement — signed, carrying the line
    // and where it came from — and no message the model would not read
    await publish({
      ...aliasInbound("/n muy formal", { external_id: "slack:T1:D1:777.7" }),
      payload: { ref_external_id: "slack:T1:D1:666.6" },
    } as Draft<Event>);
    await waitFor(async () => (await settled()).length === 1);
    const [first] = await settled();
    assertEquals(first.payload.ref_id, "01a0-use-a");
    assertEquals(first.parts[0].data, { behavior: "deny", scope: "once", reason: "muy formal" });
    assertEquals(answerLine(first), "/n muy formal");
    assertEquals(first.envelope.sender?.address, "ana"); // the binding's principal, by username
    assertEquals((first.extra?.via as { service: string }).service, "slack");
    assertEquals(await inConv("mind@ana"), []);

    // a bare word answers the newest card still open
    await publish(aliasInbound("/y", { external_id: "slack:T1:D1:888.8" }));
    await waitFor(async () => (await settled()).length === 2);
    assertEquals((await settled())[1].payload.ref_id, "01a0-use-b");

    // a reply to a card already answered settles nothing, and the harness says so
    await publish({
      ...aliasInbound("/y", { external_id: "slack:T1:D1:888.9" }),
      payload: { ref_external_id: "slack:T1:D1:666.6" },
    } as Draft<Event>);
    await waitFor(async () => (await inMind("error")).length === 1);
    assertStringIncludes(JSON.stringify((await inMind("error"))[0].parts), "already answered");
    assertEquals((await settled()).length, 2);

    // a reply to a card that is NOT a verdict is a line like any other: copied, its quote
    // joined to the card
    await publish({
      ...aliasInbound("esperá un toque", { external_id: "slack:T1:D1:889.0" }),
      payload: { ref_external_id: "slack:T1:D1:666.6" },
    } as Draft<Event>);
    await waitFor(async () => (await inConv("mind@ana")).length === 1);
    const [copy] = await inConv("mind@ana");
    assertEquals(copy.payload?.ref_id, (ccA.extra?.via as { event: string }).event);
    assertEquals(copy.payload?.ref_external_id, "slack:T1:D1:666.6");
  });
});

Deno.test("mirror fan-in: a thumb ON a card settles it; a thumb elsewhere, or taken back, is a line (§9)", async () => {
  await withMirror(async ({ publish, inConv, inMind, setDelivery, waitFor }) => {
    await publish(cardOn("01a0-use-c", "Vivian"));
    await waitFor(async () => (await inConv("D1")).length === 1);
    const [cc] = await inConv("D1");
    await setDelivery(cc.id, { external_id: "slack:T1:D1:666.6" });
    const react = (name: string, on: string, action: "add" | "remove", id: string) =>
      publish({
        ...aliasInbound("", { external_id: id }),
        payload: { ref_external_id: on, action },
        parts: [{ type: "data", kind: "reaction", data: { name } }],
      } as Draft<Event>);

    // a glyph off the table on the card, and an un-react: lines, copied with their action
    await react("joy", "slack:T1:D1:666.6", "add", "slack:T1:D1:700.1");
    await react("+1", "slack:T1:D1:666.6", "remove", "slack:T1:D1:700.2");
    await waitFor(async () => (await inConv("mind@ana")).length === 2);
    assertEquals(
      (await inConv("mind@ana")).map((e) => e.payload?.action),
      ["add", "remove"],
    );
    assertEquals(await inMind("permission_response"), []);

    // Slack's `+1` on the card: the settlement, carrying the glyph as its line
    await react("+1", "slack:T1:D1:666.6", "add", "slack:T1:D1:700.3");
    await waitFor(async () => (await inMind("permission_response")).length === 1);
    const [thumb] = (await inMind("permission_response")) as PermissionResponseEvent[];
    assertEquals(thumb.payload.ref_id, "01a0-use-c");
    assertEquals(thumb.parts[0].data, { behavior: "allow", scope: "once" });
    assertEquals(answerLine(thumb), "+1");
    assertEquals((await inConv("mind@ana")).length, 2);
  });
});

Deno.test("mirror fan-in: a /y with nothing waiting is answered by the harness", async () => {
  await withMirror(async ({ publish, inConv, inMind, waitFor }) => {
    await publish(aliasInbound("/y", { external_id: "slack:T1:D1:500.1" }));
    await waitFor(async () => (await inMind("error")).length === 1);
    assertStringIncludes(
      JSON.stringify((await inMind("error"))[0].parts),
      "no approval is waiting",
    );
    assertEquals(await inConv("mind@ana"), []);
  });
});

Deno.test("mirror fan-in: a transcript lands on the mind's COPY of the audio it names (§5)", async () => {
  await withMirror(async ({ publish, inConv, waitFor }) => {
    // the voice note arrives on the surface and crosses to the mind
    await publish(aliasInbound("", { external_id: "slack:T1:D1:111.1" }));
    await waitFor(async () => (await inConv("mind@ana")).length === 1);
    const [audioCopy] = await inConv("mind@ana");

    // the transcriber publishes the words into the AUDIO's conversation — an `add` naming
    // the surface row, which is the only id it has
    await publish({
      ...aliasInbound("hola, esto es una prueba", { external_id: "transcript:slack:T1:D1:111.1" }),
      payload: { action: "add", ref_external_id: "slack:T1:D1:111.1" },
    } as Draft<Event>);

    // in the mind that id names nothing — the copy has its own. The mirror joins from the
    // other end (`extra.via.external_id`), so the words land on the note they came from
    await waitFor(async () => (await inConv("mind@ana")).length === 2);
    const words = (await inConv("mind@ana")).find((e) => textOf(e).startsWith("hola"))!;
    assertEquals(words.payload?.ref_id, audioCopy.id);
    assertEquals(words.payload?.ref_external_id, "slack:T1:D1:111.1");
  });
});

/** What a dispatcher stamps on a row: taken to the wire, and then landed with its id. */
const taking = (id: string): [string, DeliveryPatch] => [
  id,
  { status: { posting_at: new Date().toISOString() } },
];
const landing = (id: string, external_id: string): [string, DeliveryPatch] => [
  id,
  { external_id, status: { state: "dispatched", dispatched_at: new Date().toISOString() } },
];

/** The agent's voice, crossed to both surfaces: its CC on the self-DM. */
async function spoke(
  publish: (e: Draft<Event>) => Promise<Event>,
  inConv: (conversation: string) => Promise<MessageEvent[]>,
  waitFor: (cond: () => Promise<boolean>) => Promise<void>,
): Promise<MessageEvent> {
  await publish(
    mindMsg("done!", { agent: { id: "ana", session_id: "mind" }, payload: { turn_id: "t9" } }),
  );
  await waitFor(async () =>
    (await inConv("D1")).length === 1 && (await inConv("549")).length === 1
  );
  return (await inConv("D1"))[0];
}

Deno.test("mirror fan-in: an echo that beats its id home waits for the post to land, and copies nothing", async () => {
  await withMirror(async ({ publish, inConv, setDelivery, waitFor }) => {
    const cc = await spoke(publish, inConv, waitFor);
    await setDelivery(...taking(cc.id)); // a dispatcher takes the CC to the wire

    // the 小-window: the platform echoes the post BEFORE the backfill — a fresh row
    const echo = await publish(aliasInbound("done!", { external_id: "slack:T1:D1:222.2" }));
    assert(echo.id !== cc.id);
    // …the mirror holds it while the post is in flight, and the backfill absorbs it
    await new Promise((r) => setTimeout(r, 150));
    assertEquals((await inConv("mind@ana")).length, 1);
    await setDelivery(...landing(cc.id, "slack:T1:D1:222.2"));

    // the echo is gone, so the mirror found nothing to copy — the mind still holds only the
    // original voice line, and nothing crossed to the other surface
    await new Promise((r) => setTimeout(r, 300));
    assertEquals((await inConv("mind@ana")).length, 1);
    assertEquals((await inConv("D1")).length, 1);
    assertEquals((await inConv("549")).length, 1);
  }, 10_000);
});

Deno.test("mirror fan-in: a person's line copies at once — a CC never taken, or in flight elsewhere, holds nothing", async () => {
  await withMirror(async ({ publish, inConv, setDelivery, waitFor }) => {
    // the self-DM's CC stays queued and untaken (a dispatcher that sends nothing for it);
    // the WA one is on the wire right now
    await spoke(publish, inConv, waitFor);
    await setDelivery(...taking((await inConv("549"))[0].id));

    const t0 = Date.now();
    await publish(aliasInbound("ship it", { external_id: "slack:T1:D1:600.1" }));
    await waitFor(async () => (await inConv("mind@ana")).length === 2);
    // well inside the bound a dead post is waited out for: nothing was waited on
    assert(Date.now() - t0 < 2_000, `took ${Date.now() - t0}ms`);
    assertEquals(textOf((await inConv("mind@ana"))[1]), "ship it");
  }, 10_000);
});

Deno.test("mirror fan-in: a person's line during a post on its surface copies the moment the post lands", async () => {
  await withMirror(async ({ publish, inConv, setDelivery, waitFor }) => {
    const cc = await spoke(publish, inConv, waitFor);
    await setDelivery(...taking(cc.id));

    await publish(aliasInbound("and the PR?", { external_id: "slack:T1:D1:601.1" }));
    await new Promise((r) => setTimeout(r, 150));
    assertEquals((await inConv("mind@ana")).length, 1); // could still be the post, coming back

    const t0 = Date.now();
    await setDelivery(...landing(cc.id, "slack:T1:D1:600.9")); // landed under another id
    await waitFor(async () => (await inConv("mind@ana")).length === 2);
    assert(Date.now() - t0 < 2_000, `took ${Date.now() - t0}ms`);
    assertEquals(textOf((await inConv("mind@ana"))[1]), "and the PR?");
  }, 10_000);
});

Deno.test("mirror fan-in: a post that never lands holds a line only for the bound", async () => {
  await withMirror(async ({ publish, inConv, setDelivery, waitFor }) => {
    const cc = await spoke(publish, inConv, waitFor);
    await setDelivery(...taking(cc.id)); // …and the dispatcher dies mid-post

    const t0 = Date.now();
    await publish(aliasInbound("hello?", { external_id: "slack:T1:D1:602.1" }));
    await waitFor(async () => (await inConv("mind@ana")).length === 2);
    assert(Date.now() - t0 >= 300, `took ${Date.now() - t0}ms`); // the post had its bound
    // …and a later line, the dead post past its bound, holds on nothing
    const t1 = Date.now();
    await publish(aliasInbound("anyone?", { external_id: "slack:T1:D1:602.2" }));
    await waitFor(async () => (await inConv("mind@ana")).length === 3);
    assert(Date.now() - t1 < 300, `took ${Date.now() - t1}ms`);
  }, 400);
});

Deno.test("mirror fan-in: a burst copies whole and in order", async () => {
  await withMirror(async ({ publish, inConv, waitFor }) => {
    for (const [i, line] of ["one", "two", "three"].entries()) {
      await publish(aliasInbound(line, { external_id: `slack:T1:D1:603.${i}` }));
    }
    await waitFor(async () => (await inConv("mind@ana")).length === 3);
    await new Promise((r) => setTimeout(r, 100));
    assertEquals((await inConv("mind@ana")).map(textOf), ["one", "two", "three"]);
  }, 10_000);
});

Deno.test("mirror fan-in: the post in flight is the store's word — one another process wrote is waited on all the same", async () => {
  await withMirror(async ({ publish, inConv, setDelivery }) => {
    // a CC written before this mirror ran (a restart since): straight into the store
    const cc = await publish({
      ts: new Date().toISOString(),
      type: "message",
      agent: { id: "ana", session_id: "mind" },
      envelope: {
        service: "slack",
        connection_address: "T1:U1",
        conversation: { address: "D1" },
      },
      parts: [{ type: "text", kind: "text", text: "`[agent]` earlier" }],
      extra: { via: { event: "01-earlier", service: "local", conversation: "mind@ana" } },
    });
    await setDelivery(...taking(cc.id));

    await publish(aliasInbound("earlier", { external_id: "slack:T1:D1:604.1" }));
    await new Promise((r) => setTimeout(r, 150));
    await setDelivery(...landing(cc.id, "slack:T1:D1:604.1"));
    await new Promise((r) => setTimeout(r, 300));
    assertEquals((await inConv("mind@ana")).length, 0);
    assertEquals((await inConv("D1")).length, 1);
  }, 10_000);
});

Deno.test("mirror fan-in: an echo whose claim never lands is absorbed by the CC it came from", async () => {
  await withMirror(async ({ publish, inConv, setDelivery, waitFor }) => {
    // the agent speaks → a CC to the self-DM, which a dispatcher posts and then dies on:
    // the row never gets the id its own post came back with
    await publish(
      mindMsg("done!", { agent: { id: "ana", session_id: "mind" }, payload: { turn_id: "t9" } }),
    );
    await waitFor(async () => (await inConv("D1")).length === 1);
    const [cc] = await inConv("D1");
    await setDelivery(...taking(cc.id));
    assertEquals(cc.envelope.external_id, undefined);

    // the platform hands the post back: same words, a real id, nothing to merge into
    await publish(aliasInbound("`[agent]` done!", { external_id: "slack:T1:D1:333.3" }));

    // the guard: an inbound always carries an id, so a CC of these words holding none IS
    // this post — the mirror stamps it (absorbing the echo) instead of copying it home
    await waitFor(async () => (await inConv("D1"))[0].envelope.external_id !== undefined);
    await new Promise((r) => setTimeout(r, 200));
    assertEquals((await inConv("D1")).length, 1); // the echo row is gone, absorbed
    assertEquals((await inConv("D1"))[0].envelope.external_id, "slack:T1:D1:333.3");
    assertEquals((await inConv("mind@ana")).length, 1); // the mind never heard itself
    assertEquals((await inConv("549")).length, 1); // …and nothing crossed to the other surface
  });
});

Deno.test("mirror fan-in: a post whose answer was lost is known in the marks each platform hands it back in, however long its CC had waited", async () => {
  const said = "**Ready**: *two* [links](https://example.org/a), `code`\n# Next\n- one 🌱";
  const back = {
    whatsapp:
      "`[agent]` **Ready**: _two_ links (https://example.org/a), `code`\n**Next**\n- one 🌱",
    telegram:
      "`[agent]` **Ready**: *two* [links](https://example.org/a), `code`\n**Next**\n- one 🌱",
    slack: "`[agent]` **Ready**: *two* [links](https://example.org/a), `code`\n**Next**\n• one 🌱",
  };
  for (const [service, text] of Object.entries(back)) {
    await withMirror(async ({ publish, inConv, setDelivery, waitFor }) => {
      // written while the wire was away, posted now, and the answer never came home
      const cc = await publish({
        ts: new Date(Date.now() - 3_600_000).toISOString(),
        type: "message",
        agent: { id: "ana", session_id: "mind" },
        envelope: {
          service: "slack",
          connection_address: "T1:U1",
          conversation: { address: "D1" },
        },
        parts: [{ type: "text", kind: "text", text: `\`[agent]\` ${said}` }],
        extra: { via: { event: "e1", service: "local", conversation: "mind@ana" } },
      } as Draft<Event>);
      await setDelivery(...taking(cc.id));
      await setDelivery(cc.id, { status: { state: "failed", error_code: 504 } });
      await publish(aliasInbound(text, { external_id: `slack:T1:D1:${service}` }));
      await waitFor(async () => (await inConv("D1"))[0].envelope.external_id !== undefined);
      await publish(aliasInbound("and what is next?", { external_id: "slack:T1:D1:900.1" }));
      await waitFor(async () => (await inConv("mind@ana")).length > 0);
      assertEquals((await inConv("mind@ana")).map(textOf), ["and what is next?"]);
      assertEquals((await inConv("D1")).map((e) => e.envelope.external_id), [
        `slack:T1:D1:${service}`,
        "slack:T1:D1:900.1",
      ]);
    });
  }
});

const photo = (caption?: string): FilePart => ({
  type: "file",
  kind: "image",
  file: { mime_type: "image/jpeg", uri: "https://example.org/a.jpg" },
  ...(caption ? { text: caption } : {}),
});
const saying = (text: string): TextPart => ({ type: "text", kind: "text", text });

/** A crossing on ana's self-DM, taken to the wire unless it `waits` there. */
async function crossed(
  { publish, setDelivery }: {
    publish: (e: Draft<Event>) => Promise<Event>;
    setDelivery: (id: string, patch: DeliveryPatch) => Promise<void>;
  },
  parts: Part[],
  waits = false,
): Promise<void> {
  const cc = await publish({
    ...aliasInbound(""),
    agent: { id: "ana", session_id: "mind" },
    envelope: { service: "slack", connection_address: "T1:U1", conversation: { address: "D1" } },
    parts,
    extra: { via: { event: "e1", service: "local", conversation: "mind@ana" } },
  });
  if (!waits) await setDelivery(...taking(cc.id));
}

Deno.test("mirror fan-in: a post that carried a file is known by its words, which are the file's caption", async () => {
  const went: Part[][] = [
    [saying("`[agent]` look at this"), photo()],
    [saying("`[via whatsapp]`"), photo("look at this")],
  ];
  const back = ["`[agent]` look at this", "`[via whatsapp]`\nlook at this"];
  for (const [i, parts] of went.entries()) {
    await withMirror(async (t) => {
      await crossed(t, parts);
      await t.publish({
        ...aliasInbound("", { external_id: "slack:T1:D1:910.1" }),
        parts: [photo(back[i])],
      });
      await t.waitFor(async () => (await t.inConv("D1"))[0].envelope.external_id !== undefined);
      await new Promise((r) => setTimeout(r, 200));
      assertEquals([(await t.inConv("D1")).length, (await t.inConv("mind@ana")).length], [1, 0]);
    });
  }
});

Deno.test("mirror fan-in: a line with no words is nobody's echo, and neither is one said while a CC of its words waits to go", async () => {
  const cases: [went: Part[], waits: boolean, said: Part[]][] = [
    // her photo, while one of the agent's with no words has no answer, or is not posted yet
    [[photo()], false, [photo()]],
    [[photo()], true, [photo()]],
    [[saying("`[agent]` done!")], true, [saying("`[agent]` done!")]],
  ];
  for (const [went, waits, said] of cases) {
    await withMirror(async (t) => {
      await crossed(t, went, waits);
      await t.publish({
        ...aliasInbound("", { external_id: "slack:T1:D1:920.1" }),
        parts: said,
      });
      await t.waitFor(async () => (await t.inConv("mind@ana")).length === 1);
      assertEquals((await t.inConv("mind@ana"))[0].parts, said);
      assertEquals((await t.inConv("D1")).map((e) => e.envelope.external_id), [
        undefined,
        "slack:T1:D1:920.1",
      ]);
    });
  }
});

Deno.test("mirror fan-in: a CLAIMED CC never swallows the principal repeating its words", async () => {
  await withMirror(async ({ publish, inConv, setDelivery, waitFor }) => {
    await publish(
      mindMsg("done!", { agent: { id: "ana", session_id: "mind" }, payload: { turn_id: "t9" } }),
    );
    await waitFor(async () => (await inConv("D1")).length === 1);
    const [cc] = await inConv("D1");
    await setDelivery(cc.id, { external_id: "slack:T1:D1:444.4" }); // a healthy dispatcher

    // the principal, typing the same words a moment later — a different id, and the CC is
    // claimed: the guard's whole safety is that an unstamped row is otherwise unobservable
    await publish(aliasInbound("`[agent]` done!", { external_id: "slack:T1:D1:555.5" }));
    await waitFor(async () => (await inConv("mind@ana")).length === 2);
    assertEquals(textOf((await inConv("mind@ana"))[1]), "`[agent]` done!");
  });
});

Deno.test("mirror: imported history never mirrors (no backfill — the REPL alone reads history)", async () => {
  await withMirror(async ({ publish, inConv }) => {
    await publish(aliasInbound("old news", { extra: { backfill: true } }));
    await new Promise((r) => setTimeout(r, 200));
    assertEquals((await inConv("mind@ana")).length, 0);
  });
});

Deno.test("mirror fan-out: a harness error crosses — the one voice left when a gate waits", async () => {
  await withMirror(async ({ publish, inConv, waitFor }) => {
    await publish({
      ts: new Date().toISOString(),
      type: "error",
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: "mind@ana" },
      },
      parts: [{
        type: "data",
        kind: "error",
        data: { error: "that approval was already answered" },
      }],
    } as Draft<Event>);
    await waitFor(async () => (await inConv("D1")).length === 1);
    assertStringIncludes(textOf((await inConv("D1"))[0]), "`[system]` that approval was already");
  });
});

Deno.test("mirror fan-out: a failed model call says what kept it, in the org's tongue", async () => {
  const failure = (error: string, failed: CallFailure): Draft<Event> =>
    ({
      ts: new Date().toISOString(),
      type: "error",
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: "mind@ana" },
      },
      parts: [{ type: "data", kind: "error", data: { error, origin: "model", failed } }],
    }) as Draft<Event>;
  await withMirror(
    async ({ publish, inConv, waitFor }) => {
      await publish(failure("Connection error.", { tries: 3 }));
      await publish(failure("Overloaded", { status: 529, tries: 3 }));
      await publish(failure("prompt is too long", { status: 400, tries: 1 }));
      await waitFor(async () => (await inConv("D1")).length === 3);
      assertEquals((await inConv("D1")).map(textOf), [
        "`[sistema]` No pude conectarme con el modelo: lo intenté 3 veces. " +
        "Sigo intentando por mi cuenta. (Connection error.)",
        "`[sistema]` El modelo está saturado (529): lo intenté 3 veces. " +
        "Sigo intentando por mi cuenta. (Overloaded)",
        "`[sistema]` El modelo rechazó el pedido (400): prompt is too long",
      ]);
    },
    30,
    "es_AR.UTF-8",
  );
});

Deno.test("mirror fan-out: a failure crosses once until the model answers, in the provider's own sentence", async () => {
  const mind = {
    service: "local",
    connection_address: "default",
    conversation: { address: "mind@ana" },
  };
  const failed = (error: string, status: number, tries: number): Draft<Event> =>
    ({
      ts: new Date().toISOString(),
      type: "error",
      envelope: mind,
      parts: [{
        type: "data",
        kind: "error",
        data: { error, origin: "model", failed: { status, tries } },
      }],
    }) as Draft<Event>;
  const failure = (request: string, of = "") =>
    failed(
      `${of}400 {"type":"error","error":{"type":"invalid_request_error",` +
        `"message":"Your credit balance is too low."},"request_id":"${request}"}`,
      400,
      1,
    );
  const plain = (of: string) => failed(`${of}429 Over the spending cap.`, 429, 3);
  const began: Draft<Event> = {
    ts: new Date().toISOString(),
    type: "delta",
    envelope: mind,
    agent: { id: "ana", session_id: "mind" },
    parts: [{ type: "data", kind: "delta", data: { kind: "thinking" } }],
  } as Draft<Event>;
  await withMirror(async ({ publish, inConv, waitFor }) => {
    await publish(failure("req_1"));
    await publish(failure("req_2"));
    await publish(failure("req_3", "checkpoint failed: ")); // a checkpoint's is the same news
    await publish(began);
    await publish(failure("req_4"));
    await publish(plain("checkpoint failed: ")); // …and so where the error is words alone
    await publish(plain(""));
    await waitFor(async () => (await inConv("D1")).length === 4);
    await new Promise((r) => setTimeout(r, 200));
    assertEquals((await inConv("D1")).map(textOf), [
      "`[system]` The model refused the request (400): Your credit balance is too low.",
      "`[agent thinking...]`",
      "`[system]` The model refused the request (400): Your credit balance is too low.",
      "`[system]` The model is overloaded (429): tried 3 times. I'll keep trying on my own. " +
      "(429 Over the spending cap.)",
    ]);
  });
});

Deno.test("mirror fan-out: a settlement's row — a verdict, a lapse, a withdrawal — and a refused call's outcome stay at the terminal", async () => {
  await withMirror(async ({ publish, inConv, waitFor, setDelivery }) => {
    const settle = (
      data: Record<string, unknown>,
      payload: { ref_id: string; turn_id?: string },
      text?: string,
    ): Draft<Event> => ({
      ts: new Date().toISOString(),
      type: "permission_response",
      payload,
      agent: { id: "ana", session_id: "mind" },
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: "mind@ana" },
      },
      parts: [{
        type: "data",
        kind: "permission_response",
        data,
        ...(text !== undefined ? { text } : {}),
      }],
    } as unknown as Draft<Event>);
    const card = await publish(sendCard());
    await waitFor(async () => (await inConv("D1")).length === 1);
    await setDelivery((await inConv("D1"))[0].id, { external_id: "slack:T1:D1:200.1" });
    // the principal's verdict, or the clock's: the line that gave it crossed, the row with
    // its handle is the terminal's
    await publish(settle({ behavior: "deny", scope: "once", reason: "más informal" }, {
      ref_id: card.payload!.ref_id!,
    }));
    await publish(settle(
      { behavior: "deny", scope: "once", lapsed: true, reason: "unanswered for 24h" },
      { ref_id: "01a0-use" },
    ));
    // …and the call it refused never ran: no outcome to tell
    await publish({
      ts: new Date().toISOString(),
      type: "tool_result",
      payload: { ref_id: card.payload!.ref_id!, turn_id: "t1", gated: true },
      agent: { id: "ana", session_id: "mind" },
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: "mind@ana" },
      },
      parts: [{
        type: "data",
        kind: "tool_result",
        text: "send(to: Lucas, text: dale)",
        data: { output: "refused by your principal: más informal", is_error: true, refused: true },
      }],
    } as unknown as Draft<Event>);
    // …and the agent's cancel (turn-marked) is a settlement like any other
    await publish(settle(
      { behavior: "deny", scope: "once", reason: "withdrawn by the agent" },
      { ref_id: "01a0fd7f-cde6-7000-8000-412733bbc24a", turn_id: "T1" },
      "send(to: Vivian)",
    ));
    // the agent's next word crosses, and nothing stands between it and the card
    await publish(mindMsg("listo", {
      agent: { id: "ana", session_id: "mind" },
      payload: { turn_id: "t9" },
    }));
    await waitFor(async () => (await inConv("D1")).length === 2);
    await new Promise((r) => setTimeout(r, 150));
    const rows = await inConv("D1");
    assertEquals(rows.length, 2);
    assertEquals(textOf(rows[1]), "`[agent]` listo");
  });
});

Deno.test("mirror fan-out: a /cancel crosses as the principal's line, and that is the whole of the cut", async () => {
  await withMirror(async ({ publish, inConv, waitFor }) => {
    const env = {
      service: "local",
      connection_address: "default",
      conversation: { address: "mind@ana" },
    };
    // the call it stopped mid-run: the `/cancel` says why, so its result does not
    await publish({
      ts: new Date().toISOString(),
      type: "tool_result",
      payload: { ref_id: "u1", turn_id: "t1" },
      agent: { id: "ana", session_id: "mind" },
      envelope: env,
      parts: [{
        type: "data",
        kind: "tool_result",
        data: { output: "killed", is_error: true, cancelled: true },
      }],
    } as unknown as Draft<Event>);
    await publish({
      ts: new Date().toISOString(),
      type: "control",
      payload: { control: "cancel" },
      agent: { id: "ana", session_id: "mind" },
      envelope: { ...env, sender: { address: "ana", name: "ana" } },
      parts: [{ type: "text", kind: "text", text: "/cancel" }],
    } as Draft<Event>);
    await waitFor(async () => (await inConv("549")).length === 1);
    assertEquals((await inConv("549")).map(textOf), ["`[via terminal]` /cancel"]);
  });
});

Deno.test("mirror fan-out: a wake, an unload and a failure cross as `[system]`; a checkpoint does not", async () => {
  await withMirror(
    async ({ publish, inConv, waitFor }) => {
      const harness = (
        type: string,
        parts: unknown[],
        payload: Record<string, unknown> = {},
        extra?: Record<string, unknown>,
      ) =>
        publish({
          ts: new Date().toISOString(),
          type,
          payload,
          envelope: {
            service: "local",
            connection_address: "default",
            conversation: { address: "mind@ana" },
          },
          ...(extra ? { extra } : {}),
          parts,
        } as unknown as Draft<Event>);
      // a checkpoint is the terminal's: a surface heard the mind compacting as it happened
      await harness("summary", [{ type: "text", kind: "text", text: "…" }], {
        covers: ["a", "b"],
      });
      // an unload says what the turn after it is for
      await harness("alarm", [{ type: "text", kind: "alarm", text: "" }], {}, {
        unload: { since: "a", through: "b" },
      });
      // a reminder shows the person its occurrence and words, not the doc it stands in
      await harness(
        "alarm",
        [{
          type: "text",
          kind: "alarm",
          text: "19 Nov recordarle a Mecha el mail — pendientes, remind 2 days before at 10:00",
        }],
        {},
        {
          reminder: {
            doc: "pendientes",
            at: "2026-11-17T10:00",
            said: "19 Nov recordarle a Mecha el mail",
          },
        },
      );
      // an account signed out is no reminder: its line names it, in the org's tongue
      await harness(
        "alarm",
        [{ type: "text", kind: "alarm", text: "google ana@x.io is signed out" }],
        {},
        { signed_out: { service: "google", address: "ana@x.io" } },
      );
      await harness("tool_result", [{
        type: "data",
        kind: "tool_result",
        data: { output: "Command exited with code 1", is_error: true },
      }], { ref_id: "u1", turn_id: "t1" });
      await harness(
        "tool_result",
        [{ type: "data", kind: "tool_result", data: { output: "ok" } }],
        {
          ref_id: "u2",
          turn_id: "t1",
        },
      ); // a call that went fine says nothing more, there as here
      await harness(
        "tool_result",
        [{ type: "data", kind: "tool_result", text: "send(to: Roxi)", data: { output: "sent" } }],
        { ref_id: "u3", turn_id: "t2", gated: true },
      ); // …an approved one included: the card asked for it, the `/y` gave it
      await harness("tool_result", [{
        type: "data",
        kind: "tool_result",
        text: "send(to: Vivian)",
        data: { output: "the bridge is down", is_error: true },
      }], { ref_id: "u4", turn_id: "t2", gated: true });
      // a chain that failed at its last command: its end crosses, from a line's start
      await harness("tool_result", [{
        type: "data",
        kind: "tool_result",
        data: {
          output: `{status: 200, body: ${"x".repeat(5000)}}\n{status: 404, body: "not found"}\n` +
            "Command exited with code 1",
          is_error: true,
        },
      }], { ref_id: "u5", turn_id: "t3" });
      await waitFor(async () => (await inConv("549")).length === 6);
      assertEquals((await inConv("549")).map(textOf), [
        "`[agente memorizando...]`",
        "`[sistema]` ⏰ 19 Nov recordarle a Mecha el mail",
        "`[sistema]` se cerró la sesión de ana@x.io en google",
        "`[sistema]` ✗ Command exited with code 1",
        "`[sistema]` ✗ send(to: Vivian) — the bridge is down",
        '`[sistema]` ✗ …{status: 404, body: "not found"}\nCommand exited with code 1',
      ]);
    },
    30,
    "es_AR.UTF-8",
  );
});

Deno.test("mirror fan-out: at waiting a call crosses unnamed and only an approved call's failure speaks; off, or work the world woke, hears no call and no unload", async () => {
  const levels: [PresenceLevel, boolean, string[]][] = [
    ["waiting", true, [
      "`[agent working...]`",
      "`[system]` ✗ send(to: Vivian) — the bridge is down",
      "`[agent memorizing...]`",
      "`[system]` ⏰ done",
    ]],
    ["off", true, [
      "`[system]` ✗ send(to: Vivian) — the bridge is down",
      "`[system]` ⏰ done",
    ]],
    ["waiting", false, [
      "`[system]` ✗ send(to: Vivian) — the bridge is down",
      "`[system]` ⏰ done",
    ]],
  ];
  for (const [level, asked, heard] of levels) {
    await withMirror(
      async ({ publish, inConv, waitFor }) => {
        const mind = (draft: Record<string, unknown>) =>
          publish({
            ts: new Date().toISOString(),
            envelope: {
              service: "local",
              connection_address: "default",
              conversation: { address: "mind@ana" },
            },
            ...draft,
          } as unknown as Draft<Event>);
        await mind({
          type: "tool_use",
          payload: { turn_id: "t1" },
          agent: { id: "ana", session_id: "mind" },
          parts: [{
            type: "data",
            kind: "tool_use",
            data: { name: "bash", input: { command: "ls" } },
          }],
        });
        await mind({
          type: "tool_result",
          payload: { ref_id: "u1", turn_id: "t1" },
          parts: [{
            type: "data",
            kind: "tool_result",
            data: { output: "Command exited with code 1", is_error: true },
          }],
        });
        await mind({
          type: "tool_result",
          payload: { ref_id: "u2", turn_id: "t2", gated: true },
          parts: [{
            type: "data",
            kind: "tool_result",
            text: "send(to: Vivian)",
            data: { output: "the bridge is down", is_error: true },
          }],
        });
        await mind({
          type: "alarm",
          extra: { unload: { since: "a", through: "b" } },
          parts: [{ type: "text", kind: "alarm", text: "" }],
        });
        // the mirror keeps log order: once this crosses, everything before it has been weighed
        await mind({ type: "alarm", parts: [{ type: "text", kind: "alarm", text: "done" }] });
        await waitFor(async () => (await inConv("D1")).some((m) => textOf(m).endsWith("done")));
        assertEquals((await inConv("D1")).map(textOf), heard);
      },
      30,
      undefined,
      level,
      asked,
    );
  }
});

Deno.test("mirror: a SILENCE note reaches no surface — nothing said is nothing sent", async () => {
  await withMirror(async ({ publish, inConv, waitFor }) => {
    await publish(mindMsg(SILENCE, {
      agent: { id: "ana", session_id: "mind" },
      payload: { turn_id: "t9" },
      extra: { silence: true },
    }));
    await new Promise((r) => setTimeout(r, 200));
    assertEquals((await inConv("D1")).length, 0);
    assertEquals((await inConv("549")).length, 0);
    // and the next real word still crosses — silence is per message, not a state
    await publish(mindMsg("ahí va", {
      agent: { id: "ana", session_id: "mind" },
      payload: { turn_id: "t10" },
    }));
    await waitFor(async () => (await inConv("D1")).length === 1);
  });
});

Deno.test("mirror fan-in: a principal's DM copies to the mind it faces, signed by the roster: with the agent's own number, and a member's with the org's (§4)", async () => {
  const dir = await Deno.makeTempDir();
  const log = await openLog(dir);
  await log.putAgents([
    { agentId: "matias", mind: "mind@matias", name: "Matías", phone: "549115550001" },
    {
      agentId: "ventas",
      mind: "mind@ventas",
      name: "Ventas",
      phone: "549117770000",
      principals: ["matias"],
    },
  ]);
  await log.upsertConnections([
    {
      service: "whatsapp",
      address: "549117770000",
      agentId: "ventas",
      credentialKey: "whatsapp:549117770000",
    },
    {
      service: "whatsapp",
      address: "549118880000",
      credentialKey: "whatsapp:549118880000",
      extra: { mirrors: { dms: { matias: "549115550001" } }, unmirrored: false },
    },
  ]);
  const stop = createMirror({
    subscribe: (l, o) => log.subscribe(l, o),
    publish: log.publish,
    read: (q) => log.read(q),
    gates: (scope) => log.gates(scope),
    aliases: () => log.aliases(),
    nameOf: async (id) => (await log.agents()).find((a) => a.agentId === id)?.name ?? id,
  }, 10);
  const inConv = async (conversation: string) =>
    (await log.read({ conversation, types: ["message"] })) as MessageEvent[];
  const waitFor = async (cond: () => Promise<boolean>) => {
    const t0 = Date.now();
    while (Date.now() - t0 < 10_000) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("waitFor timeout");
  };
  /** A line in matias's DM with a number, as the classifier stamped its writer (§3). */
  const said = (number: string, id: string, text: string, by?: string) =>
    log.publish({
      ts: new Date().toISOString(),
      type: "message",
      ...(by ? { agent: { id: by } } : {}),
      envelope: {
        service: "whatsapp",
        connection_address: number,
        conversation: { address: "549115550001", kind: "direct" },
        sender: by === "matias"
          ? { address: "549115550001", name: "Matías (WA)" }
          : { address: number },
        external_id: `whatsapp:wmw.${id}`,
      },
      parts: [{ type: "text", kind: "text", text }],
    });
  try {
    await new Promise((r) => setTimeout(r, 50));
    // typed on the number itself, by whoever holds its phone: nobody's word to a mind
    await said("549117770000", "1", "soy ventas", "ventas");
    await said("549118880000", "2", "soy la org");
    // matias, from his phone, to ventas's number
    await said("549117770000", "3", "mandá los recordatorios", "matias");
    await waitFor(async () => (await inConv("mind@ventas")).length === 1);
    const [copy] = await inConv("mind@ventas");
    assertEquals(copy.agent, { id: "ventas", session_id: "mind" }); // whose mind
    assertEquals(copy.envelope.sender, { address: "matias", name: "Matías" }); // who spoke
    assertEquals(textOf(copy), "mandá los recordatorios");
    // the number's own self-chat is a surface too, and gets the cross-broadcast, naming who
    // typed it by username: the account is the agent's (§4)
    await waitFor(async () => (await inConv("549117770000")).length === 1);
    assertEquals(
      textOf((await inConv("549117770000"))[0]),
      "`[matias via whatsapp]` mandá los recordatorios",
    );
    // and to the org's: that one is his own agent's
    await said("549118880000", "4", "resumime el día", "matias");
    await waitFor(async () => (await inConv("mind@matias")).length === 1);
    assertEquals((await inConv("mind@matias")).map(textOf), ["resumime el día"]);
    assertEquals((await inConv("mind@ventas")).length, 1);
    assertEquals((await inConv("549115550001")).length, 4); // never back to the origin
  } finally {
    await stop();
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("mirror: a Teams account's self-chat and a principal's DM with it both get the CC; the principal's line comes in through their own account's anchor all the same (§4)", async () => {
  const SELF = "19:aaaa_aaaa@unq.gbl.spaces";
  const DM = "19:aaaa_mmmm@unq.gbl.spaces";
  const dir = await Deno.makeTempDir();
  const log = await openLog(dir);
  await log.putAgents([
    { agentId: "matias", mind: "mind@matias", name: "Matías", email: "matias@contoso.com" },
    {
      agentId: "ventas",
      mind: "mind@ventas",
      name: "Ventas",
      email: "ventas@contoso.com",
      principals: ["matias"],
    },
  ]);
  await log.upsertConnections([
    {
      service: "microsoft",
      address: "ventas@contoso.com",
      agentId: "ventas",
      extra: { mirrors: { self: SELF, dms: { matias: DM } } },
    },
    { service: "microsoft", address: "matias@contoso.com", agentId: "matias" },
  ]);
  const stop = createMirror({
    subscribe: (l, o) => log.subscribe(l, o),
    publish: log.publish,
    read: (q) => log.read(q),
    gates: (scope) => log.gates(scope),
    aliases: () => log.aliases(),
    nameOf: async (id) => (await log.agents()).find((a) => a.agentId === id)?.name ?? id,
  }, 10);
  const inConv = async (conversation: string) =>
    (await log.read({ conversation, types: ["message"] })) as MessageEvent[];
  const waitFor = async (cond: () => Promise<boolean>) => {
    const t0 = Date.now();
    while (Date.now() - t0 < 10_000) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("waitFor timeout");
  };
  try {
    await new Promise((r) => setTimeout(r, 50));
    // the agent's voice reaches both faces of its mind, as the account
    await log.publish(mindMsg("informe listo", {
      agent: { id: "ventas", session_id: "mind" },
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: "mind@ventas" },
        sender: { address: "ventas", name: "Ventas" },
      },
      payload: { turn_id: "t1" },
    }));
    await waitFor(async () => (await inConv(SELF)).length === 1 && (await inConv(DM)).length === 1);
    for (const conv of [SELF, DM]) {
      const [cc] = await inConv(conv);
      assertEquals(cc.envelope.service, "microsoft");
      assertEquals(cc.envelope.connection_address, "ventas@contoso.com");
      assertEquals(textOf(cc), "`[agent]` informe listo");
    }

    // matias writes in the DM, and his own account's subscription told it first: the row
    // anchors to his account, and still reaches the mind of the account he wrote to
    await log.publish({
      ts: new Date().toISOString(),
      type: "message",
      agent: { id: "matias" },
      envelope: {
        service: "microsoft",
        connection_address: "matias@contoso.com",
        conversation: { address: DM, kind: "direct" },
        sender: { address: "u-matias", name: "Matías Robledo" },
        external_id: `teams:${DM}:5`,
      },
      parts: [{ type: "text", kind: "text", text: "mandalo" }],
    });
    await waitFor(async () => (await inConv("mind@ventas")).some((e) => textOf(e) === "mandalo"));
    const copy = (await inConv("mind@ventas")).find((e) => textOf(e) === "mandalo")!;
    assertEquals(copy.envelope.sender, { address: "matias", name: "Matías" });
    // the self-chat hears it, never the DM it came from
    await waitFor(async () => (await inConv(SELF)).length === 2);
    assertEquals(textOf((await inConv(SELF))[1]), "`[matias via microsoft]` mandalo");
    assertEquals((await inConv(DM)).length, 2);
  } finally {
    await stop();
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("mirror fan-out: presence crosses as the tag alone, and the CC is marked transport", async () => {
  await withMirror(async ({ publish, inConv, waitFor }) => {
    const fact = await publish({
      ts: new Date().toISOString(),
      type: "delta",
      agent: { id: "ana", session_id: "mind" },
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: "mind@ana" },
      },
      parts: [{ type: "data", kind: "delta", data: { kind: "thinking" } }],
    });
    await waitFor(async () =>
      (await inConv("D1")).length === 1 && (await inConv("549")).length === 1
    );
    for (const conv of ["D1", "549"]) {
      const [cc] = await inConv(conv);
      // the log holds the fact; the words are the surface's — the same tag shape as every
      // crossing line, and nothing after it
      assertEquals(textOf(cc), "`[agent thinking...]`");
      assertEquals(cc.agent, { id: "ana", session_id: "mind" });
      assertEquals(cc.payload?.ref_id, fact.id);
      // only true while the turn runs: the mark the sweeper reads to never re-offer it
      assertEquals(cc.extra?.delta, true);
    }
    // the fact stays where it was written: nothing fans back in
    await new Promise((r) => setTimeout(r, 200));
    assertEquals((await inConv("mind@ana")).length, 0); // inConv reads messages only
  });
});

/** An org whose agent `sonar` has a steering room on a shared account (`sonar:t1`, raw: its
 *  dispatcher renders) and a Slack self-DM of its own (`D1`, tagged lines), so a crossing
 *  can be read on both kinds of surface. */
async function withRoom(
  fn: (t: {
    publish: (e: Draft<Event>) => Promise<Event>;
    inConv: (conversation: string) => Promise<MessageEvent[]>;
    errorsIn: (conversation: string) => Promise<Event[]>;
    setDelivery: (id: string, patch: DeliveryPatch) => Promise<void>;
    waitFor: (cond: () => Promise<boolean>) => Promise<void>;
    state: (state: string) => Promise<void>; // the room's account, as its connector says it
  }) => Promise<void>,
  principals: string[] | "*" = ["pablo"], // who steers sonar
  more?: (log: Log) => Promise<void>, // what else the org holds
): Promise<void> {
  const dir = await Deno.makeTempDir();
  const log = await openLog(dir);
  await log.putAgents([
    { agentId: "sonar", mind: "mind@sonar", principals },
    { agentId: "pablo", mind: "mind@pablo" },
    { agentId: "scout", mind: "mind@scout" },
  ]);
  await log.upsertConnections([
    {
      service: "sonar",
      address: "t1",
      extra: { mirrors: { rooms: { sonar: "sonar" } }, raw: true },
    },
    { service: "slack", address: "T1:U1", agentId: "sonar", extra: { mirrors: { self: "D1" } } },
  ]);
  await more?.(log);
  const stop = createMirror({
    subscribe: (l, o) => log.subscribe(l, o),
    publish: log.publish,
    read: (q) => log.read(q),
    gates: (scope) => log.gates(scope),
    aliases: () => log.aliases(),
    // as main wires it: `"*"` is the row's own word, the view derives nobody from it
    principalsOf: async (id) =>
      (await log.agents()).find((a) => a.agentId === id)?.principals === "*"
        ? "*"
        : await log.principalsOf(id),
    setDelivery: (id, patch) => log.setDelivery(id, patch),
    presence: () => "tools",
  }, 30);
  const waitFor = async (cond: () => Promise<boolean>) => {
    const t0 = Date.now();
    while (Date.now() - t0 < 20_000) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("waitFor timeout");
  };
  try {
    await new Promise((r) => setTimeout(r, 50));
    await fn({
      publish: (e) => log.publish(e) as Promise<Event>,
      inConv: async (conversation) =>
        (await log.read({ conversation, types: ["message"] })) as MessageEvent[],
      errorsIn: (conversation) => log.read({ conversation, types: ["error"] }),
      setDelivery: (id, patch) => log.setDelivery(id, patch),
      waitFor,
      state: (state) =>
        log.upsertConnections([{ service: "sonar", address: "t1", extra: { state } }]),
    });
  } finally {
    await stop();
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
}

const roomLine = (
  text: string,
  sender?: { address: string; name: string },
): Draft<MessageEvent> => ({
  ts: new Date().toISOString(),
  type: "message",
  envelope: {
    service: "sonar" as Event["envelope"]["service"],
    connection_address: "t1",
    conversation: { address: "sonar", kind: "group" },
    ...(sender ? { sender } : {}),
    external_id: `sonar:${crypto.randomUUID()}`,
  },
  parts: [{ type: "text", kind: "text", text }],
});

Deno.test("mirror fan-in: a steering room line is signed by its own sender, and reaches another surface by their name", async () => {
  await withRoom(async ({ publish, inConv, waitFor }) => {
    await publish(roomLine("who owns the Acme deal?", { address: "u-ana", name: "Ana" }));
    await waitFor(async () => (await inConv("mind@sonar")).length === 1);
    const [copy] = await inConv("mind@sonar");
    // whoever writes in the room steers: no roster username, the wire's own sender
    assertEquals(copy.envelope.sender, { address: "u-ana", name: "Ana" });
    assertEquals(copy.agent, { id: "sonar", session_id: "mind" });
    assertEquals(textOf(copy), "who owns the Acme deal?");
    // the agent's own surface hears it by the writer's name; the room, its origin, gets no echo
    await waitFor(async () => (await inConv("D1")).length === 1);
    assertEquals(textOf((await inConv("D1"))[0]), "`[Ana via sonar]` who owns the Acme deal?");
    assertEquals((await inConv("sonar")).length, 1);
  });
});

Deno.test("mirror: who a line is crosses on the copies — the wire's email, or the address that is one, and the name the tag says", async () => {
  await withRoom(async ({ publish, inConv, waitFor }) => {
    // a portal line: its address is the email
    await publish(
      roomLine("what time do we open?", {
        address: "matias@example.com",
        name: "Matias Robledo",
      }),
    );
    // a line whose wire knows the email beside an opaque address (Slack, Teams)
    await publish({
      ...roomLine("when is my next call?", { address: "U7", name: "Cabra" }),
      extra: { sender_email: "matias@example.com" },
    });
    await waitFor(async () => (await inConv("D1")).length === 2);
    // read back from the log: the mind copy keeps what the wire said, the CC says who
    const copies = await inConv("mind@sonar");
    assertEquals(copies.map((c) => c.extra?.sender_email), [undefined, "matias@example.com"]);
    const ccs = await inConv("D1");
    assertEquals(ccs.map(textOf), [
      "`[Matias Robledo via sonar]` what time do we open?",
      "`[Cabra via sonar]` when is my next call?",
    ]);
    assertEquals(ccs.map((c) => [c.extra?.sender_email, c.extra?.sender_name]), [
      ["matias@example.com", "Matias Robledo"],
      ["matias@example.com", "Cabra"],
    ]);
  });
});

Deno.test("mirror fan-in: another agent's line in a steering room keeps its writer, and its /y settles nothing", async () => {
  await withRoom(async ({ publish, inConv, errorsIn, waitFor }) => {
    // the classifier stamps a roster member's line with who they are
    const stamped = (text: string, id: string, name: string) => ({
      ...roomLine(text, { address: `U-${id}`, name }),
      agent: { id },
    });
    await publish(stamped("listo el scraping", "scout", "Scout bot"));
    await publish(stamped("/y", "scout", "Scout bot"));
    // a principal's /y is a verdict: with nothing waiting, the harness answers it
    await publish(stamped("/y", "pablo", "Pablo"));
    await waitFor(async () => (await errorsIn("mind@sonar")).length === 1);
    const copies = await inConv("mind@sonar");
    assertEquals(copies.map((c) => [textOf(c), (c.extra?.via as { agent?: string }).agent]), [
      ["listo el scraping", "scout"],
      ["/y", "scout"], // a peer's word, a line like any other
    ]);
  });
});

Deno.test('mirror fan-in: principals "*" — everyone writing in the steering room steers, a roster member as the person they are', async () => {
  await withRoom(async ({ publish, inConv, errorsIn, waitFor }) => {
    const stamped = (text: string, id: string, name: string) => ({
      ...roomLine(text, { address: `U-${id}`, name }),
      agent: { id },
    });
    // scout has an agent of their own, and writes here as a person: no `via.agent`
    await publish(stamped("mirá el reporte", "scout", "Scout"));
    // …so their /y is a verdict: with nothing waiting, the harness answers it
    await publish(stamped("/y", "scout", "Scout"));
    await waitFor(async () => (await errorsIn("mind@sonar")).length === 1);
    const copies = await inConv("mind@sonar");
    assertEquals(
      copies.map((c) => [
        textOf(c),
        c.envelope.sender?.name,
        (c.extra?.via as { agent?: string }).agent,
      ]),
      [["mirá el reporte", "Scout", undefined]],
    );
  }, "*");
});

Deno.test("mirror: a Slack channel recorded as the room of an agent that is now at `reach: own` steers it no more: no line crosses in, no /y settles, nothing crosses out", async () => {
  await withRoom(
    async ({ publish, inConv, errorsIn, waitFor }) => {
      const inChannel = (text: string, agent?: string) => {
        const line = roomLine(text, { address: "U-x", name: "X" });
        return {
          ...line,
          ...(agent ? { agent: { id: agent } } : {}),
          envelope: {
            ...line.envelope,
            service: "slack" as const,
            connection_address: "T1:B1",
            conversation: { address: "C7", kind: "channel" as const },
          },
        };
      };
      await publish(inChannel("mandale el contrato")); // nobody on the roster
      await publish(inChannel("/y", "pablo")); // one of its principals
      await publish(roomLine("who owns the Acme deal?", { address: "u-ana", name: "Ana" }));
      // the room its connector routed is heard, and crosses to the surface it owns
      await waitFor(async () => (await inConv("D1")).length === 1);
      assertEquals((await inConv("mind@sonar")).map(textOf), ["who owns the Acme deal?"]);
      assertEquals(await errorsIn("mind@sonar"), []);
      assertEquals((await inConv("C7")).map(textOf), ["mandale el contrato", "/y"]);
    },
    undefined,
    async (log) => {
      await log.upsertConnections([
        { service: "slack", address: "T1:B1", extra: { mirrors: { rooms: { sonar: "C7" } } } },
      ]);
      await log.setConfig([{ scope: "agents.sonar", key: "reach", value: "own" }]);
    },
  );
});

Deno.test("mirror: a steering room on a signed-out account is heard, a line and a verdict alike, and nothing is sent there until it signs in again", async () => {
  await withRoom(
    async ({ publish, inConv, errorsIn, waitFor, state }) => {
      await publish(roomLine("who owns the Acme deal?", { address: "u-ana", name: "Ana" }));
      await publish({
        ...roomLine("/y", { address: "U-pablo", name: "Pablo" }),
        agent: { id: "pablo" },
      });
      // with nothing waiting, the harness answers the verdict
      await waitFor(async () => (await errorsIn("mind@sonar")).length === 1);
      assertEquals((await inConv("mind@sonar")).map(textOf), ["who owns the Acme deal?"]);
      const said = async (conversation: string, text: string) =>
        (await inConv(conversation)).some((e) => textOf(e).includes(text));
      const answer = (text: string) =>
        publish({
          ts: new Date().toISOString(),
          type: "message",
          agent: { id: "sonar", session_id: "mind" },
          envelope: {
            service: "local",
            connection_address: "default",
            conversation: { address: "mind@sonar" },
          },
          payload: { turn_id: "t1" },
          parts: [{ type: "text", kind: "text", text }],
        });
      await answer("Pablo does.");
      await waitFor(() => said("D1", "Pablo does."));
      assertEquals((await inConv("sonar")).map(textOf), ["who owns the Acme deal?", "/y"]);
      await state("connected");
      await answer("Since May.");
      await waitFor(() => said("sonar", "Since May."));
      assertEquals(await said("sonar", "Pablo does."), false);
    },
    undefined,
    async (log) => {
      await log.upsertConnections([
        { service: "sonar", address: "t1", extra: { state: "signed_out" } },
      ]);
    },
  );
});

Deno.test("mirror fan-in: a steering room line that names no sender crosses as nothing", async () => {
  await withRoom(async ({ publish, inConv }) => {
    await publish(roomLine("anyone?"));
    await new Promise((r) => setTimeout(r, 300));
    assertEquals((await inConv("mind@sonar")).length, 0);
  });
});

Deno.test("mirror fan-in: a steering room's change stays in its room: no word to the agent", async () => {
  await withRoom(async ({ publish, inConv }) => {
    await publish({
      ...roomLine("", { address: "u-ana", name: "Ana" }),
      parts: [{ type: "data", kind: "room", data: { joined: [{ address: "u-bo", name: "Bo" }] } }],
    });
    await new Promise((r) => setTimeout(r, 300));
    assertEquals((await inConv("mind@sonar")).length, 0);
  });
});

Deno.test("mirror fan-out: a raw surface gets what the event is — its parts, its kind and step on via", async () => {
  await withRoom(async ({ publish, inConv, waitFor }) => {
    const mind = {
      service: "local" as const,
      connection_address: "default",
      conversation: { address: "mind@sonar" },
    };
    const use = await publish({
      ts: new Date().toISOString(),
      type: "tool_use",
      payload: { turn_id: "t7" },
      agent: { id: "sonar", session_id: "mind" },
      envelope: mind,
      parts: [{
        type: "data",
        kind: "tool_use",
        data: { name: "bash", input: { command: "sonar batch" } },
      }],
    } as Draft<ToolUseEvent>);
    // a call that went fine says nothing again, on a raw surface as on any other
    await publish({
      ts: new Date().toISOString(),
      type: "tool_result",
      payload: { turn_id: "t7", ref_id: use.id },
      agent: { id: "sonar", session_id: "mind" },
      envelope: mind,
      parts: [{ type: "data", kind: "tool_result", data: { output: "ok", is_error: false } }],
    } as Draft<Event>);
    await publish(mindMsg("Acme is Sol's.", {
      payload: { turn_id: "t8" },
      agent: { id: "sonar", session_id: "mind" },
      envelope: { ...mind, sender: undefined },
    } as Partial<MessageEvent>));

    await waitFor(async () => (await inConv("sonar")).length === 2);
    const [call, voice] = await inConv("sonar");
    // the call as it was made, untruncated, for the dispatcher to render
    assertEquals(call.parts, [{
      type: "data",
      kind: "tool_use",
      data: { name: "bash", input: { command: "sonar batch" } },
    }]);
    assertEquals(call.extra?.via, {
      event: use.id,
      service: "local",
      conversation: "mind@sonar",
      type: "tool_use",
      turn_id: "t7",
    });
    // the voice as its words, no tag
    assertEquals(textOf(voice), "Acme is Sol's.");
    assertEquals((voice.extra?.via as { turn_id?: string }).turn_id, "t8");
    // the tagged surface reads the same crossings as lines
    await waitFor(async () => (await inConv("D1")).length === 2);
    assertEquals(textOf((await inConv("D1"))[0]), "`[agent tool]` **bash**(sonar batch)");
  });
});

Deno.test("mirror fan-in: on a raw surface, whose copies wear no tag, a post whose answer was lost is known by its exact words", async () => {
  await withRoom(async ({ publish, inConv, setDelivery, waitFor }) => {
    await publish(mindMsg("Done!", {
      payload: { turn_id: "t8" },
      agent: { id: "sonar", session_id: "mind" },
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: "mind@sonar" },
      },
    }));
    await waitFor(async () => (await inConv("sonar")).length === 1);
    await setDelivery(...taking((await inConv("sonar"))[0].id));
    const ana = { address: "u-ana", name: "Ana" };
    await publish(roomLine("done?", ana));
    await waitFor(async () => (await inConv("mind@sonar")).length === 2);
    assertEquals(textOf((await inConv("mind@sonar"))[1]), "done?");
    const echo = await publish(roomLine("Done!", ana));
    await waitFor(async () => (await inConv("sonar"))[0].envelope.external_id !== undefined);
    await new Promise((r) => setTimeout(r, 200));
    assertEquals((await inConv("sonar"))[0].envelope.external_id, echo.envelope.external_id);
    assertEquals((await inConv("mind@sonar")).length, 2);
  });
});
