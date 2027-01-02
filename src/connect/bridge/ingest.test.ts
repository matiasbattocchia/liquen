import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  ABOUT_WAIT_MS,
  type BridgeIngestDeps,
  createBridgeIngest,
  externalIdOf,
  kindOf,
} from "./ingest.ts";
import type {
  BridgeBatch,
  BridgeEdit,
  BridgeItem,
  BridgeMessage,
  BridgePage,
  BridgeWord,
} from "./wire.ts";
import type { Draft, Event, MessageEvent, RoomPart } from "../../types.ts";
import { newId } from "../../store/id.ts";
import { type Appender, openLog, type Reader } from "../../store/log.ts";
import { DispatchError } from "../errors.ts";
import { createMarks, marked } from "../marks.ts";
import { type ConnectionRow, type Mode, modeMarks } from "../../store/connections.ts";
import type { AgentRow } from "../../store/agents.ts";

const TOKEN = "wa-s3cret";
const externalId = (id: string) => externalIdOf("whatsapp", id);

/** The map seam in miniature: grant rows in, connection upserts out. */
function fakeStore(conn?: ConnectionRow) {
  const upserts: ConnectionRow[] = [];
  const store: NonNullable<BridgeIngestDeps["store"]> = {
    connection: (service, address) =>
      Promise.resolve(conn && conn.service === service && conn.address === address ? conn : null),
    upsertConnections: (rows) => {
      upserts.push(...rows);
      return Promise.resolve();
    },
  };
  return { store, upserts };
}

function harness(
  deps: Partial<BridgeIngestDeps> = {},
  service: "whatsapp" | "telegram" = "whatsapp",
) {
  const published: Event[] = [];
  const { take, handler } = createBridgeIngest(service, {
    // the store's `publish` in miniature — the ingest publishes the batch as one array
    publish: ((e: Draft | Draft[]) => {
      const drafts = Array.isArray(e) ? e : [e];
      const stored = drafts.map((d) => ({ ...d, id: d.id ?? newId() }) as Event);
      published.push(...stored);
      return Promise.resolve(Array.isArray(e) ? stored : stored[0]);
    }) as Appender["publish"],
    bearer: () => Promise.resolve(TOKEN),
    ...deps,
  });
  return { take, handler, published };
}

/** A page of the session's stream: each batch and each word an item, in this order. */
const page = (...said: (BridgeBatch | BridgeWord)[]): BridgePage => ({
  session: "5491100000000@acme",
  items: said.map((body, i) =>
    ({ cursor: `c${i}`, type: "event" in body ? "event" : "batch", body }) as BridgeItem
  ),
  cursor: `c${said.length - 1}`,
});

/** A page as a bridge posts it, with no bearer when `token` is empty. */
function posted(said: BridgePage, token = TOKEN): Request {
  return new Request("http://localhost/", {
    method: "POST",
    body: JSON.stringify(said),
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
}

/** One thing said, as the bridge posts it. */
const post = (said: BridgeBatch | BridgeWord, token?: string): Request => posted(page(said), token);

const batch = (over: Partial<BridgeBatch> = {}): BridgeBatch => ({
  organization_address: "5491100000000",
  ...over,
});

const textMessage = (over: Partial<BridgeMessage> = {}): BridgeMessage => ({
  external_id: "wmw.5491100000000.5491155550199.5491155550199.ABC",
  conversation_address: "5491155550199",
  sender_address: "5491155550199",
  content: { version: "1", type: "text", kind: "text", text: "hola" },
  timestamp: "2026-08-11T12:00:00Z",
  ...over,
});

Deno.test("kindOf reads the jid shape", () => {
  assertEquals(kindOf("5491155550199"), "direct");
  assertEquals(kindOf("123456-789@g.us"), "group");
  assertEquals(kindOf("123@broadcast"), "broadcast");
  // a channel the account runs is a broadcast too: its followers are in no room
  assertEquals(kindOf("120363400000000001@newsletter"), "broadcast");
});

Deno.test("a list's message from somebody else lands in the direct chat with them; the account's own stays at the list", async () => {
  const { handler, published } = harness();
  const list = "1731234567@broadcast";
  await handler(post(
    batch({
      messages: [
        textMessage({
          external_id: "wmw.5491100000000.1731234567.5491100000001.L1",
          conversation_address: list,
          sender_address: "5491100000001",
          sender_name: "Ana",
        }),
        textMessage({
          external_id: "wmw.5491100000000.1731234567.5491100000000.L2",
          conversation_address: list,
          sender_address: "5491100000000",
          conversation_name: "Clientes",
          status: { sent: "2026-08-11T12:00:00Z" },
        }),
      ],
    }),
  ));
  const [theirs, ours] = published as MessageEvent[];
  assertEquals(theirs.envelope.conversation, {
    address: "5491100000001",
    kind: "direct",
    name: "Ana",
  });
  assertEquals(theirs.envelope.sender, { address: "5491100000001", name: "Ana" });
  // the bridge's id is the merge key: a receipt for the list's message still finds it
  assertEquals(
    theirs.envelope.external_id,
    externalId("wmw.5491100000000.1731234567.5491100000001.L1"),
  );
  assertEquals(ours.envelope.conversation, { address: list, kind: "broadcast", name: "Clientes" });
});

Deno.test("an edit and a delete of a list's message land where the message did", async () => {
  const { handler, published } = harness();
  const list = "1731234567@broadcast";
  await handler(post(
    batch({
      edits: [{
        original_message_id: "wmw.5491100000000.1731234567.5491100000001.L1",
        conversation_address: list,
        sender_address: "5491100000001",
        text: "hola, corregido",
        timestamp: "2026-08-11T12:05:00Z",
      }, {
        original_message_id: "wmw.5491100000000.1731234567.5491100000000.L2",
        conversation_address: list,
        sender_address: "5491100000000",
        text: "a todos, corregido",
        timestamp: "2026-08-11T12:05:00Z",
      }],
      revokes: [{
        original_message_id: "wmw.5491100000000.1731234567.5491100000001.L1",
        conversation_address: list,
        sender_address: "5491100000001",
        timestamp: "2026-08-11T12:06:00Z",
      }],
    }),
  ));
  const [theirs, ours, deleted] = published as MessageEvent[];
  assertEquals(theirs.envelope.conversation, { address: "5491100000001", kind: "direct" });
  assertEquals(ours.envelope.conversation, { address: list, kind: "broadcast" });
  assertEquals(deleted.payload?.action, "delete");
  assertEquals(deleted.envelope.conversation, { address: "5491100000001", kind: "direct" });
});

Deno.test("a channel the account runs is a broadcast, and its posts are the account's", async () => {
  const { handler, published } = harness();
  await handler(post(
    batch({
      messages: [textMessage({
        external_id: "wmw.5491100000000.120363400000000001.5491100000000.P1",
        conversation_address: "120363400000000001@newsletter",
        conversation_name: "Obra al día",
        sender_address: "5491100000000",
        status: { sent: "2026-08-11T12:00:00Z" },
      })],
    }),
  ));
  const [post_] = published as MessageEvent[];
  assertEquals(post_.envelope.conversation, {
    address: "120363400000000001@newsletter",
    kind: "broadcast",
    name: "Obra al día",
  });
  assertEquals(post_.envelope.sender?.address, "5491100000000");
});

Deno.test("a group's line carries its facts on the conversation and its community on the row", async () => {
  const { handler, published } = harness();
  const group = "120363001234567890@g.us";
  const facts = {
    conversation_members: 312,
    conversation_admin: false,
    conversation_community: "Obra",
  };
  await handler(post(
    batch({
      messages: [
        textMessage({ conversation_address: group, conversation_name: "Ventas", ...facts }),
        // a group in no community, the account an admin there
        textMessage({
          external_id: "wmw.a.b.c.2",
          conversation_address: "120363001234567891@g.us",
          conversation_members: 4,
          conversation_admin: true,
        }),
      ],
      edits: [{
        original_message_id: "wmw.orig.1",
        conversation_address: group,
        sender_address: "5491155550199",
        text: "corregido",
        timestamp: "2026-08-11T12:05:00Z",
        ...facts,
      }],
      rooms: [{
        address: group,
        joined: [{ address: "5491100000002" }],
        by: { address: "5491100000001" },
        timestamp: "2026-08-11T12:06:00Z",
        members: 313,
        community: "Obra",
      }],
    }),
  ));
  const [message, plain, edit, room] = published as MessageEvent[];
  assertEquals(message.envelope.conversation, {
    address: group,
    kind: "group",
    name: "Ventas",
    members: 312,
    admin: false,
  });
  assertEquals(message.extra, { community: "Obra" });
  assertEquals(plain.envelope.conversation.members, 4);
  assertEquals(plain.envelope.conversation.admin, true);
  assertEquals(plain.extra, undefined);
  assertEquals(edit.envelope.conversation, {
    address: group,
    kind: "group",
    members: 312,
    admin: false,
  });
  assertEquals(edit.extra, { community: "Obra" });
  assertEquals(room.envelope.conversation.members, 313);
  assertEquals(room.envelope.conversation.admin, undefined);
  assertEquals(room.extra, { community: "Obra" });
});

Deno.test("the marked publish reads a group's facts: a crowded group is silenced, a line for the account is news", async () => {
  const published: Event[] = [];
  const publish = ((e: Draft | Draft[]) => {
    const stored = (Array.isArray(e) ? e : [e]).map((d) => ({ ...d, id: newId() }) as Event);
    published.push(...stored);
    return Promise.resolve(Array.isArray(e) ? stored : stored[0]);
  }) as Appender["publish"];
  // a log holding the day's 41 lines of every room
  const read = (() => Promise.resolve(Array.from({ length: 41 }, () => ({})))) as Reader["read"];
  const marks = createMarks({
    read,
    knobs: () => Promise.resolve({ crowd: 20, busy: 40, follow: [], enabled: true }),
  });
  const { handler } = harness({ publish: marked(publish, marks) });
  const group = "120363001234567890@g.us";
  await handler(post(
    batch({
      messages: [
        textMessage({
          conversation_address: group,
          conversation_members: 312,
          conversation_community: "Obra",
        }),
        // the account's own number, as the bridge writes a mention of it
        textMessage({
          external_id: "wmw.a.b.c.2",
          conversation_address: group,
          conversation_members: 312,
          content: {
            version: "1",
            type: "text",
            kind: "text",
            text: "@5491100000000 ¿venís?",
            mentions: [{ address: "5491100000000" }],
          },
        }),
        textMessage({
          external_id: "wmw.a.b.c.3",
          conversation_address: "120363001234567891@g.us",
          conversation_members: 312,
          conversation_admin: true,
        }),
      ],
    }),
  ));
  const [crowded, named, run] = published as MessageEvent[];
  assertEquals(crowded.extra, { community: "Obra", crowded: true });
  assertEquals(crowded.envelope.conversation, { address: group, kind: "group" });
  assertEquals(named.extra, { crowded: true, addressed: true });
  assertEquals(run.extra, undefined);
});

Deno.test("a post is taken on the bearer of every account it names, a batch's and a word's, and on no other's", async () => {
  const bearers: Record<string, string> = { "549111": "ana's", "549222": "bo's" };
  const why: string[] = [];
  const { handler, published } = harness({
    bearer: (account) => {
      if (account === "549333") throw new DispatchError("no key for https://bridge.example", 503);
      if (account === "549444") throw new Error("the vault is away");
      return Promise.resolve(account && bearers[account] || TOKEN);
    },
    onError: (err) => why.push((err as Error).message),
  });
  const line = (account: string) =>
    batch({ organization_address: account, messages: [textMessage()] });
  const word = (address: string): BridgeWord => ({ address, event: "connected" } as BridgeWord);
  const status = async (token: string, ...said: (BridgeBatch | BridgeWord)[]) =>
    (await handler(posted(page(...said), token))).status;

  for (const token of ["", "wrong", TOKEN, "bo's"]) {
    assertEquals(await status(token, line("549111")), 401, token);
    assertEquals(await status(token, word("549111")), 401, token);
  }
  // one that is not theirs, wherever the page names it
  assertEquals(await status("ana's", line("549111"), line("549222")), 401);
  assertEquals(await status("ana's", line("549111"), word("549222")), 401);
  assertEquals(await status("ana's", { ...line("549111"), address: "549222" } as BridgeBatch), 401);
  // for an account there is no key for yet, or whose cannot be looked up now, it is posted again
  // whoever posts, on a bearer nobody could judge, is told that alone: why is the run's to say
  for (const account of ["549333", "549444"]) {
    for (const token of [TOKEN, "ana's"]) {
      const res = await handler(posted(page(line(account)), token));
      assertEquals([res.status, await res.text()], [503, "not taken yet: post it again"]);
    }
    assertEquals(await status("", line(account)), 401);
  }
  const [noKey, away] = ["no key for https://bridge.example", "the vault is away"];
  assertEquals(why, [noKey, noKey, away, away]);
  assertEquals(published, []);

  assertEquals(await status("ana's", line("549111"), word("549111")), 204);
  assertEquals(await status(TOKEN, line("549555")), 204);
  assertEquals(published.map((e) => e.envelope.connection_address), ["549111", "549555"]);
  assertEquals((await handler(posted({ session: "s", items: [] }, TOKEN))).status, 204);
  assertEquals((await handler(posted({ session: "s", items: [] }, "ana's"))).status, 401);
});

Deno.test("a text message maps: envelope, kind, prefixed external_id, parts", async () => {
  const { handler, published } = harness();
  const res = await handler(
    post(batch({ messages: [textMessage()] })),
  );
  assertEquals(res.status, 204);
  assertEquals(published.length, 1);
  const e = published[0] as MessageEvent;
  assertEquals(e.type, "message");
  assertEquals(e.envelope.service, "whatsapp");
  assertEquals(e.envelope.connection_address, "5491100000000");
  assertEquals(e.envelope.conversation.address, "5491155550199");
  assertEquals(e.envelope.conversation.kind, "direct");
  assertEquals(e.envelope.sender?.address, "5491155550199");
  assertEquals(
    e.envelope.external_id,
    externalId("wmw.5491100000000.5491155550199.5491155550199.ABC"),
  );
  assertEquals(e.ts, "2026-08-11T12:00:00Z");
  assertEquals(e.parts, [{ type: "text", kind: "text", text: "hola" }]);
});

Deno.test("an echo (no sender, explicit status) keeps envelope.status, no sender — the bridge's `sent` moves nothing", async () => {
  const { handler, published } = harness();
  await handler(
    post(
      batch({
        messages: [
          textMessage({ sender_address: "", status: { delivered: "2026-08-11T12:00:00Z" } }),
          textMessage({ sender_address: "", status: { sent: "2026-08-11T12:00:00Z" } }),
        ],
      }),
    ),
  );
  const [delivered, sent] = published as MessageEvent[];
  assertEquals(delivered.envelope.sender, undefined);
  assertEquals(delivered.envelope.status, "delivered");
  assertEquals(sent.envelope.status, undefined); // dispatched already says it
});

Deno.test("the classifier stamps the principal (§3): a granted sender gets agent.id alone", async () => {
  const { store } = fakeStore({
    service: "whatsapp",
    address: "5491100000000",
    agentId: "matias",
  });
  const { handler, published } = harness({ store });
  await handler(
    post(
      batch({
        messages: [
          textMessage({ sender_address: "5491100000000" }), // own side: the principal's phone
          textMessage({ external_id: "wmw.x.y.z.2" }), // a peer — no grant row
        ],
      }),
    ),
  );
  // id alone — a phone is not the harness, so no session_id; and never a turn_id
  assertEquals((published[0] as MessageEvent).agent, { id: "matias" });
  assertEquals((published[0] as MessageEvent).payload?.turn_id, undefined);
  assertEquals((published[1] as MessageEvent).agent, undefined);
});

Deno.test("sender.name is the SERVICE's display fact: the pushname, never a lookup", async () => {
  const { store } = fakeStore({
    service: "whatsapp",
    address: "5491155550199",
    agentId: "matias",
  });
  const { handler, published } = harness({ store });
  // pushname arrives in the same batch — the cache feeds later batches too
  await handler(
    post(
      batch({
        contacts: [{ address: "5491155550177", extra: { name: "Ana" } }],
        messages: [
          textMessage(),
          textMessage({
            external_id: "wmw.x.y.z.2",
            sender_address: "5491155550177",
            conversation_address: "5491155550177",
          }),
        ],
      }),
    ),
  );
  assertEquals((published[0] as MessageEvent).envelope.sender?.name, undefined); // no lookup
  assertEquals((published[1] as MessageEvent).envelope.sender?.name, "Ana"); // pushname
});

Deno.test("sender.saved rides the row: the address book's word is marked as the account's", async () => {
  const { handler, published } = harness();
  await handler(
    post(
      batch({
        messages: [
          textMessage({ sender_name: "Gianvito", sender_saved: true }),
          textMessage({ external_id: "wmw.x.y.z.2", sender_name: "gv 🇮🇹" }),
        ],
      }),
    ),
  );
  assertEquals((published[0] as MessageEvent).envelope.sender, {
    address: "5491155550199",
    name: "Gianvito",
  });
  // the account's word for them rides `extra` (sender_saved), where the log keeps it
  assertEquals((published[0] as MessageEvent).extra?.sender_saved, true);
  assertEquals((published[1] as MessageEvent).envelope.sender, {
    address: "5491155550199",
    name: "gv 🇮🇹",
  });
  assertEquals((published[1] as MessageEvent).extra?.sender_saved, undefined);
});

Deno.test("the message's own names win: a row names its people without any cache", async () => {
  const { handler, published } = harness();
  const group = "123-456@g.us";
  await handler(
    post(
      batch({
        // a cache that disagrees — the pushname the wire once shouted, against the name
        // this account keeps for the same person in its address book
        contacts: [{ address: "5491155550177", extra: { name: "gv 🇮🇹" } }],
        messages: [
          textMessage({
            external_id: "wmw.n.a.m.1",
            sender_address: "5491155550177",
            conversation_address: "5491155550177",
            sender_name: "Gianvito",
            conversation_name: "Gianvito",
          }),
          textMessage({
            external_id: "wmw.n.a.m.2",
            conversation_address: group,
            sender_address: "5491155550177",
            sender_name: "Gianvito",
            conversation_name: "Asado",
          }),
        ],
      }),
    ),
  );
  const dm = published[0] as MessageEvent;
  assertEquals(dm.envelope.sender?.name, "Gianvito");
  assertEquals(dm.envelope.conversation.name, "Gianvito"); // a DM is named by its peer
  const grp = published[1] as MessageEvent;
  assertEquals(grp.envelope.sender?.name, "Gianvito");
  assertEquals(grp.envelope.conversation.name, "Asado");
});

Deno.test("group subject denormalizes onto messages (same batch and later ones)", async () => {
  const { handler, published } = harness();
  const group = "123-456@g.us";
  await handler(
    post(
      batch({
        rooms: [{ address: group, name: "Asado" }],
        messages: [textMessage({ conversation_address: group, external_id: "wmw.a.b.c.1" })],
      }),
    ),
  );
  await handler(
    post(
      batch({
        messages: [textMessage({ conversation_address: group, external_id: "wmw.a.b.c.2" })],
      }),
    ),
  );
  for (const e of published as MessageEvent[]) {
    assertEquals(e.envelope.conversation.kind, "group");
    assertEquals(e.envelope.conversation.name, "Asado");
  }
});

Deno.test("a roster change is the group's own line: who joined and left, from whoever did it", async () => {
  const { handler, published } = harness();
  const group = "123-456@g.us";
  const change = {
    address: group,
    joined: [{ address: "5491100000002", name: "Bea" }],
    left: [{ address: "5491100000003" }],
    by: { address: "5491100000001", name: "Ana" },
    timestamp: "2026-09-28T12:00:00Z",
    muted: true,
  };
  await handler(post(
    batch({
      rooms: [{ address: group, name: "Asado" }, change],
      contacts: [{ address: "5491100000003", extra: { name: "Caro" } }],
    }),
  ));
  await handler(post(batch({ rooms: [change] }))); // posted again
  assertEquals(published.length, 2, "a subject alone is no line; a change is one");
  const [line, again] = published as MessageEvent[];
  assertEquals(line.ts, "2026-09-28T12:00:00Z");
  assertEquals(line.envelope.conversation, { address: group, kind: "group", name: "Asado" });
  assertEquals(line.envelope.sender, { address: "5491100000001", name: "Ana" });
  assertEquals(line.parts, [{
    type: "data",
    kind: "room",
    data: {
      joined: [{ address: "5491100000002", name: "Bea" }],
      left: [{ address: "5491100000003", name: "Caro" }],
      reason: "added",
    },
  }]);
  assertEquals(line.extra, { muted: true });
  assertEquals(again.envelope.external_id, line.envelope.external_id, "a retry merges");
});

Deno.test("a rename is a room line with the new name and the old; the subject first seen is none", async () => {
  const { handler, published } = harness();
  await handler(post(
    batch({
      rooms: [
        { address: "123-456@g.us", name: "Asado" },
        {
          address: "123-456@g.us",
          name: "Asado 2",
          renamed: true,
          was: "Asado",
          by: { address: "5491100000001", name: "Ana" },
          timestamp: "2026-09-28T12:00:00Z",
        },
      ],
    }),
  ));
  assertEquals(published.length, 1);
  const [line] = published as MessageEvent[];
  assertEquals(line.envelope.conversation.name, "Asado 2");
  assertEquals(line.envelope.sender, { address: "5491100000001", name: "Ana" });
  assertEquals(line.parts, [{
    type: "data",
    kind: "room",
    data: { name: "Asado 2", was: "Asado" },
  }]);
});

Deno.test("a join by the group's link is the joiner's own line; the account's is its own", async () => {
  const { handler, published } = harness();
  await handler(post(
    batch({
      rooms: [
        {
          address: "123-456@g.us",
          joined: [{ address: "5491100000002" }],
          reason: "invite",
          timestamp: "2026-09-28T12:00:00Z",
        },
        {
          address: "789@g.us",
          name: "Nuevo",
          joined: [{ address: "5491100000000" }],
          by: { address: "5491100000001" },
          timestamp: "2026-09-28T12:01:00Z",
        },
      ],
    }),
  ));
  const [link, added] = published as MessageEvent[];
  assertEquals(link.envelope.sender, { address: "5491100000002" });
  assertEquals(link.parts[0], {
    type: "data",
    kind: "room",
    data: { joined: [{ address: "5491100000002" }], reason: "link" },
  });
  assertEquals(added.envelope.conversation.name, "Nuevo");
  assertEquals(added.envelope.sender, { address: "5491100000001" });
  assertEquals(added.parts[0], {
    type: "data",
    kind: "room",
    data: { joined: [{ address: "5491100000000" }], reason: "added" },
  });
});

/** What a room line says. */
const said = (e: Event) => ((e as MessageEvent).parts[0] as RoomPart).data;

Deno.test("who moved says how: taken out by another, or gone alone; a group made whole is created", async () => {
  const { handler, published } = harness();
  const at = "2026-09-28T12:00:00Z";
  await handler(post(
    batch({
      rooms: [
        { address: "1@g.us", left: [{ address: "0" }], by: { address: "1" }, timestamp: at },
        { address: "1@g.us", left: [{ address: "2" }], by: { address: "2" }, timestamp: at },
        {
          address: "3@g.us",
          name: "Asado",
          created: true,
          joined: [{ address: "1" }, { address: "0" }],
          by: { address: "1" },
          timestamp: at,
        },
      ],
    }),
  ));
  const [removed, alone, created] = published as MessageEvent[];
  assertEquals(said(removed), { left: [{ address: "0" }], reason: "removed" });
  assertEquals(removed.envelope.sender, { address: "1" });
  assertEquals(said(alone), { left: [{ address: "2" }] });
  assertEquals(said(created), {
    joined: [{ address: "1" }, { address: "0" }],
    name: "Asado",
    state: "created",
  });
});

Deno.test("every field of a group's change is the room vocabulary's", async () => {
  const { handler, published } = harness();
  const at = "2026-09-28T12:00:00Z";
  const ana = { address: "5491100000001", name: "Ana" };
  const g = "123-456@g.us";
  await handler(post(
    batch({
      rooms: [
        { address: g, promoted: [{ address: "5491100000002" }], by: ana, timestamp: at },
        { address: g, description: "", by: ana, timestamp: at },
        { address: g, announce: true, locked: false, by: ana, timestamp: at },
        { address: g, disappearing: 604800, approval: true, by: ana, timestamp: at },
        { address: g, invite_link: "https://chat.whatsapp.com/abc", by: ana, timestamp: at },
        {
          address: g,
          linked: [{ address: "999@g.us", name: "Barrio", type: "parent_group" }],
          by: ana,
          timestamp: at,
        },
        { address: g, deleted: true, by: ana, timestamp: at },
        { address: g, suspended: true, timestamp: at },
        { address: g, unknown: ["membership_approval_request"], timestamp: at },
        { address: g, picture: "removed", by: ana, timestamp: at },
      ],
    }),
  ));
  assertEquals(published.map(said), [
    { promoted: [{ address: "5491100000002" }] },
    { description: "" },
    { settings: { send: "admins", info: "all" } },
    { settings: { disappearing: 604800, approval: true } },
    { invite_link: "reset", link: "https://chat.whatsapp.com/abc" },
    { linked: [{ address: "999@g.us", name: "Barrio", as: "community" }] },
    { state: "deleted" },
    { state: "suspended" },
    { changed: ["membership_approval_request"] },
    { picture: "removed" },
  ]);
  const ids = new Set(published.map((e) => (e as MessageEvent).envelope.external_id));
  assertEquals(ids.size, published.length, "changes in one second are each their own line");
  const suspended = published[7] as MessageEvent;
  assertEquals(suspended.envelope.sender, undefined, "WhatsApp's own hand is the account's line");
});

Deno.test("a pin is its chat's line, by who pinned, naming the message it is of", async () => {
  const { handler, published } = harness();
  const at = "2026-09-28T12:00:00Z";
  const g = "123-456@g.us";
  const pinnedID = "wmw.5491100000000.123-456.5491100000001.M1";
  await handler(post(
    batch({
      rooms: [
        {
          address: g,
          pinned: true,
          message: pinnedID,
          until: "2026-09-29T12:00:00Z",
          by: { address: "5491100000001" },
          timestamp: at,
        },
        {
          address: g,
          pinned: false,
          message: pinnedID,
          by: { address: "5491100000002" },
          timestamp: at,
        },
      ],
    }),
  ));
  const [pin, unpin] = published as MessageEvent[];
  assertEquals(said(pin), { pinned: true, until: "2026-09-29T12:00:00Z" });
  assertEquals(pin.payload?.ref_external_id, `whatsapp:${pinnedID}`);
  assertEquals(pin.envelope.sender, { address: "5491100000001" });
  assertEquals(said(unpin), { pinned: false });
  assertEquals(unpin.payload?.ref_external_id, `whatsapp:${pinnedID}`);
});

Deno.test("a message the account starred is its own view of the chat, naming the message", async () => {
  const { handler, published } = harness();
  const starredID = "wmw.5491100000000.5491100000001.5491100000001.M1";
  await handler(post(
    batch({
      rooms: [{
        address: "5491100000001",
        view: { starred: true },
        message: starredID,
        timestamp: "2026-09-28T12:00:00Z",
      }],
    }),
  ));
  const [star] = published as MessageEvent[];
  assertEquals(said(star), { view: { starred: true } });
  assertEquals(star.payload?.ref_external_id, `whatsapp:${starredID}`);
  assertEquals(star.envelope.sender, undefined); // the account's own view: nobody else's line
});

Deno.test("a call and a direct chat's timer are lines in their chat, by who did it", async () => {
  const { handler, published } = harness();
  await handler(post(
    batch({
      rooms: [
        {
          address: "5491100000001",
          name: "Ana",
          call: { state: "ended", kind: "audio", seconds: 312 },
          by: { address: "5491100000001" },
          timestamp: "2026-09-28T12:05:12Z",
        },
        {
          address: "5491100000001",
          disappearing: 86400,
          by: { address: "5491100000001" },
          timestamp: "2026-09-28T12:06:00Z",
        },
      ],
    }),
  ));
  const [call, timer] = published as MessageEvent[];
  assertEquals(call.envelope.conversation, {
    address: "5491100000001",
    kind: "direct",
    name: "Ana",
  });
  assertEquals(call.envelope.sender, { address: "5491100000001" });
  assertEquals(said(call), { call: { state: "ended", kind: "audio", seconds: 312 } });
  assertEquals(timer.envelope.conversation.name, "Ana", "the room's name, from the cache");
  assertEquals(said(timer), { settings: { disappearing: 86400 } });
});

Deno.test("the account's own view of a chat is drawn, and the silence it brings keeps after it", async () => {
  const { handler, published } = harness();
  const dm = "5491100000001";
  await handler(post(
    batch({
      // the archive itself carries no mark; the message after it is archived, as before
      rooms: [{ address: dm, view: { archived: true }, timestamp: "2026-09-28T12:00:00Z" }],
      messages: [textMessage({
        conversation_address: dm,
        external_id: "wmw.a.b.c.9",
        timestamp: "2026-09-28T12:01:00Z",
        archived: true,
      })],
    }),
  ));
  await handler(post(
    batch({
      rooms: [
        {
          address: dm,
          view: { muted: true, until: "2026-11-18T09:00:00Z" },
          timestamp: "2026-09-28T12:02:00Z",
        },
        { address: dm, view: { read: true }, timestamp: "2026-09-28T12:03:00Z", muted: true },
        {
          address: dm,
          view: { labels: { added: ["Pendiente"] } },
          timestamp: "2026-09-28T12:03:00Z",
        },
      ],
    }),
  ));
  const [message, archive, mute, read, label] = published as MessageEvent[]; // a batch maps messages first
  assertEquals(said(archive), { view: { archived: true } });
  assertEquals(archive.extra, undefined, "the line of the silence is drawn");
  assertEquals(archive.envelope.sender, undefined, "the account's own act");
  assertEquals(message.extra, { archived: true });
  assertEquals(said(mute), { view: { muted: true, until: "2026-11-18T09:00:00Z" } });
  assertEquals(mute.extra, undefined);
  assertEquals(read.extra, { muted: true }, "any other line in a muted chat is muted with it");
  assert(read.envelope.external_id !== label.envelope.external_id, "one second, two lines");
});

Deno.test("a chat's view at linking is history, like the rest of the import", async () => {
  const { handler, published } = harness();
  await handler(post(
    batch({
      history: true,
      rooms: [{ address: "123-456@g.us", name: "Asado", view: { archived: true, muted: true } }],
    }),
  ));
  const [line] = published as MessageEvent[];
  assertEquals(said(line), { view: { archived: true, muted: true } });
  assertEquals(line.extra, { backfill: true });
  assertEquals(line.envelope.conversation.name, "Asado");
});

Deno.test("a message that names its room feeds the cache: the next bare one is named too", async () => {
  const { handler, published } = harness();
  const group = "123-456@g.us";
  // no groups feed at all — the way a restarted process sees a room it already knew
  await handler(
    post(
      batch({
        messages: [
          textMessage({
            conversation_address: group,
            conversation_name: "Asado",
            external_id: "wmw.f.e.d.1",
          }),
        ],
      }),
    ),
  );
  await handler(
    post(
      batch({
        messages: [textMessage({ conversation_address: group, external_id: "wmw.f.e.d.2" })],
      }),
    ),
  );
  assertEquals(published.length, 2);
  for (const e of published as MessageEvent[]) assertEquals(e.envelope.conversation.name, "Asado");
});

Deno.test("file content maps to a FilePart with caption; data to a DataPart", async () => {
  const { handler, published } = harness();
  await handler(
    post(
      batch({
        messages: [
          textMessage({
            external_id: "wmw.f.1",
            content: {
              version: "1",
              type: "file",
              kind: "image",
              text: "mirá",
              file: { mime_type: "image/jpeg", uri: "file:///data/x.jpg", size: 123 },
            },
          }),
          textMessage({
            external_id: "wmw.d.1",
            content: {
              version: "1",
              type: "data",
              kind: "location",
              data: { latitude: -34.6, longitude: -58.4 },
            },
          }),
          textMessage({
            external_id: "wmw.i.1",
            content: {
              version: "1",
              type: "data",
              kind: "interactive",
              text: "¿Seguimos chateando?",
              data: { form: "buttons", options: [{ id: "si", title: "Sí" }] },
            },
          }),
        ],
      }),
    ),
  );
  const [f, d, i] = published as MessageEvent[];
  // a bot's words over its buttons ride the part as its text
  assertEquals(i.parts[0], {
    type: "data",
    kind: "interactive",
    data: { form: "buttons", options: [{ id: "si", title: "Sí" }] },
    text: "¿Seguimos chateando?",
  });
  assertEquals(f.parts[0], {
    type: "file",
    kind: "image",
    file: { mime_type: "image/jpeg", uri: "file:///data/x.jpg", size: 123 },
    text: "mirá",
  });
  assertEquals(d.parts[0], {
    type: "data",
    kind: "location",
    data: { latitude: -34.6, longitude: -58.4 },
  });
});

Deno.test("inline mention tokens get named: @<digits> → @name, unnamed stays digits", async () => {
  const { handler, published } = harness();
  await handler(post(
    batch({
      contacts: [{ address: "5492605550108", extra: { name: "Euge" } }],
      messages: [textMessage({
        conversation_address: "123456-789@g.us",
        content: {
          version: "1",
          type: "text",
          kind: "text",
          // canonical digits both in the text and in mentions — the bridge already put
          // the token in our namespace (a lid group's lids never reach us)
          text: "@5492605550108 y @5491155550177 vengan",
          mentions: [{ address: "5492605550108" }, { address: "5491155550177" }],
        },
      })],
    }),
  ));
  const e = published[0] as MessageEvent;
  // the known one wears its pushname; nobody has named the other, so digits stand
  assertEquals(e.parts, [{ type: "text", kind: "text", text: "@Euge y @5491155550177 vengan" }]);
  assertEquals(e.payload?.mentions, [
    { address: "5492605550108" },
    { address: "5491155550177" },
  ]);
});

Deno.test("reaction + reply ref: the target is payload.ref_external_id, action add", async () => {
  const { handler, published } = harness();
  await handler(
    post(
      batch({
        messages: [textMessage({
          external_id: "wmw.r.1",
          content: {
            version: "1",
            type: "text",
            kind: "reaction",
            text: "👍",
            re_message_id: "wmw.orig.1",
          },
        })],
      }),
    ),
  );
  const e = published[0] as MessageEvent;
  assertEquals(e.parts[0], { type: "text", kind: "reaction", text: "👍" });
  assertEquals(e.payload?.ref_external_id, externalId("wmw.orig.1"));
  assertEquals(e.payload?.action, "add"); // a reaction ADDS a part to its referent (§3)
});

Deno.test("a GLYPHLESS reaction is a removal — the wire truth outranks the bridge's label", async () => {
  // WhatsApp spells "un-react" as an empty reaction; a bridge that ships `{}` without
  // classifying it must still land as remove, never as an empty add
  const { handler, published } = harness();
  await handler(
    post(
      batch({
        messages: [textMessage({
          external_id: "wmw.r.2",
          content: {
            version: "1",
            type: "data",
            kind: "reaction",
            data: {},
            re_message_id: "wmw.orig.1",
          },
        })],
      }),
    ),
  );
  const e = published[0] as MessageEvent;
  assertEquals(e.payload?.action, "remove");
});

Deno.test("an edit is its OWN event: action edit + ref to the original, new parts", async () => {
  const { handler, published } = harness();
  await handler(
    post(
      batch({
        edits: [{
          original_message_id: "wmw.orig.1",
          text: "hola (corregido)",
          timestamp: "2026-08-11T12:05:00Z",
        }],
      }),
    ),
  );
  const e = published[0] as MessageEvent;
  // its own identity (synthetic here — an older-bridge batch without external_id),
  // NEVER the original's: the original row stays sealed, the edit renders later (§3)
  assertEquals(e.envelope.external_id?.includes("edit.wmw.orig.1"), true);
  assertEquals(e.payload?.action, "edit");
  assertEquals(e.payload?.ref_external_id, externalId("wmw.orig.1"));
  assertEquals(e.parts, [{ type: "text", kind: "text", text: "hola (corregido)" }]);
});

Deno.test("an edit says what the message says now: the file put in its place with the words under it, and a bot's choices", async () => {
  for (const service of ["whatsapp", "telegram"] as const) {
    const { handler, published } = harness({}, service);
    const edit = (external_id: string, over: Partial<BridgeEdit>): BridgeEdit => ({
      external_id,
      original_message_id: "1",
      conversation_address: "5491155550199",
      timestamp: "2026-08-11T12:05:00Z",
      text: "",
      ...over,
    });
    const pdf = { mime_type: "application/pdf", uri: "storage://media/plan.pdf", name: "plan.pdf" };
    const choices = { form: "buttons", options: [{ id: "1", title: "Sí" }] };
    const { uri: _, ...gone } = pdf;
    const mentions = [{ address: "549", name: "Sol" }];
    await handler(post(batch({
      edits: [
        edit("e1", { file: pdf, text: "el plano de @549", mentions }),
        edit("e2", { file: { mime_type: "image/webp", uri: "storage://media/1.webp" } }),
        edit("e3", { file: gone, text: "el plano" }),
        edit("e4", { text: "¿sí?", interactive: choices }),
      ],
    })));
    assertEquals<unknown>((published as MessageEvent[]).map((e) => e.parts), [
      [{ type: "file", kind: "document", file: pdf, text: "el plano de @Sol" }],
      [{
        type: "file",
        kind: "image",
        file: { mime_type: "image/webp", uri: "storage://media/1.webp" },
      }],
      [{ type: "data", kind: "media_placeholder", data: gone, text: "el plano" }],
      [
        { type: "text", kind: "text", text: "¿sí?" },
        { type: "data", kind: "interactive", data: choices },
      ],
    ]);
    for (const e of published as MessageEvent[]) {
      assertEquals(e.payload?.action, "edit");
      assertEquals(e.payload?.ref_external_id, externalIdOf(service, "1"));
    }
  }
});

Deno.test("an edit carries the @name it adds: payload mentions + the token named", async () => {
  const { handler, published } = harness();
  await handler(
    post(
      batch({
        contacts: [{ address: "5491100000001", extra: { name: "Cometa" } }],
        edits: [{
          original_message_id: "wmw.orig.1",
          text: "¿abrimos el sábado @5491100000001 ?",
          mentions: [{ address: "5491100000001" }],
          timestamp: "2026-08-11T12:05:00Z",
        }],
      }),
    ),
  );
  const e = published[0] as MessageEvent;
  assertEquals(e.payload?.mentions, [{ address: "5491100000001" }]);
  // the inline token reads as a name, exactly as it does on a message
  assertEquals(e.parts, [{
    type: "text",
    kind: "text",
    text: "¿abrimos el sábado @Cometa ?",
  }]);
});

Deno.test("a revoke is TWO drafts: the delete event + deleted_at on the original", async () => {
  const { handler, published } = harness();
  await handler(
    post(
      batch({
        revokes: [{
          original_message_id: "wmw.orig.1",
          conversation_address: "5491155550199",
          timestamp: "2026-08-11T12:06:00Z",
        }],
      }),
    ),
  );
  const [del, stamp] = published as MessageEvent[];
  assertEquals(del.envelope.conversation, { address: "5491155550199", kind: "direct" });
  assertEquals(del.payload?.action, "delete");
  assertEquals(del.payload?.ref_external_id, externalId("wmw.orig.1"));
  assertEquals(del.parts, []); // delete removes ALL parts — the event carries none
  assertEquals(stamp.envelope.external_id, externalId("wmw.orig.1"));
  assertEquals("parts" in stamp, false); // the json_patch no-op — stored parts survive
  assertEquals(stamp.status?.deleted_at, "2026-08-11T12:06:00Z");
});

Deno.test("a receipt maps to a merge-only status draft: state + read_at map", async () => {
  const { handler, published } = harness();
  await handler(
    post(
      batch({
        statuses: [{
          external_id: "wmw.orig.1",
          conversation_address: "5491155550199",
          status: { read: { "5491155550177": "2026-08-11T12:07:00Z" } },
        }],
      }),
    ),
  );
  const e = published[0] as MessageEvent;
  assertEquals(e.envelope.external_id, externalId("wmw.orig.1"));
  assertEquals(e.status?.state, "read");
  assertEquals("parts" in e, false);
  assertEquals(e.status?.read_at, { "5491155550177": "2026-08-11T12:07:00Z" });
});

Deno.test("a played receipt is the stage past read: a voice note heard, its own stamp", async () => {
  const { handler, published } = harness();
  await handler(post(
    batch({
      statuses: [{
        external_id: "wmw.orig.1",
        conversation_address: "5491155550199",
        status: { read: "2026-08-11T12:07:00Z", played: "2026-08-11T12:08:00Z" },
      }],
    }),
  ));
  const e = published[0] as MessageEvent;
  assertEquals(e.status?.state, "played");
  assertEquals(e.status?.read_at, "2026-08-11T12:07:00Z");
  assertEquals(e.status?.played_at, "2026-08-11T12:08:00Z");
});

Deno.test("typing rides the conversation's newest row, one row per writer, and a stop takes it off", async () => {
  const dir = await Deno.makeTempDir();
  const log = await openLog(dir);
  try {
    await log.upsertConnections([{ service: "whatsapp", address: batch().organization_address }]);
    const { handler } = harness({ publish: log.publish.bind(log), read: (q) => log.read(q) });
    const say = (id: string, sender = "5491155550177") =>
      handler(post(
        batch({
          messages: [textMessage({
            external_id: id,
            conversation_address: "5491155550177",
            sender_address: sender,
          })],
        }),
      ));
    const type = (state: "composing" | "paused", timestamp: string) =>
      handler(post(
        batch({
          typing: [{
            conversation_address: "5491155550177",
            sender_address: "5491155550177",
            state,
            timestamp,
          }],
        }),
      ));
    const typing = async () =>
      Object.fromEntries(
        (await log.read({ conversation: "5491155550177" }))
          .map((e) => [e.envelope.external_id, e.status?.typing]),
      );
    await say("wmw.t.1");
    await type("composing", "2026-11-16T19:36:00Z");
    assertEquals(await typing(), {
      [externalId("wmw.t.1")]: { "5491155550177": "2026-11-16T19:36:00Z" },
    });
    await say("wmw.t.2", "5491100000000");
    await type("composing", "2026-11-16T19:36:10Z");
    assertEquals(await typing(), {
      [externalId("wmw.t.1")]: {},
      [externalId("wmw.t.2")]: { "5491155550177": "2026-11-16T19:36:10Z" },
    });
    await type("paused", "2026-11-16T19:36:20Z");
    assertEquals((await typing())[externalId("wmw.t.2")], {});
    // a chat with no row yet has nowhere to carry it
    const { handler: bare, published } = harness({ read: () => Promise.resolve([]) });
    await bare(post(
      batch({
        typing: [{
          conversation_address: "549",
          sender_address: "549",
          state: "composing",
          timestamp: "2026-11-16T19:36:00Z",
        }],
      }),
    ));
    assertEquals(published, []);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a history batch stamps extra.backfill; the reply ref rides payload", async () => {
  const { handler, published } = harness();
  await handler(
    post(
      batch({
        history: true,
        messages: [
          textMessage(),
          textMessage({
            external_id: "wmw.h.2",
            content: {
              version: "1",
              type: "text",
              kind: "text",
              text: "reply",
              re_message_id: "wmw.orig.1",
            },
          }),
        ],
      }),
    ),
  );
  // live traffic for comparison — no flag
  await handler(
    post(batch({ messages: [textMessage({ external_id: "wmw.l.1" })] })),
  );
  const [h1, h2, live] = published as MessageEvent[];
  assertEquals(h1.extra?.backfill, true);
  assertEquals(h2.extra?.backfill, true); // the service-neutral key…
  assertEquals(h2.payload?.ref_external_id, externalId("wmw.orig.1")); // …beside the typed ref
  assertEquals(h2.payload?.action, "reply");
  assertEquals(live.extra?.backfill, undefined);
});

Deno.test("a muted or archived chat stamps its state per message — the silencing marks (§5)", async () => {
  const { handler, published } = harness();
  await handler(
    post(
      batch({
        messages: [
          textMessage({ external_id: "wmw.m.1", muted: true }),
          textMessage({ external_id: "wmw.b.1", muted: true, archived: true }),
          textMessage({ external_id: "wmw.l.1" }), // live, unmarked chat — no extra at all
        ],
        edits: [{
          external_id: "wmw.e.1",
          original_message_id: "wmw.m.0",
          conversation_address: "5491155550199",
          text: "edited",
          timestamp: "2026-08-11T12:01:00Z",
          muted: true,
        }],
      }),
    ),
  );
  const [m, both, live, edit] = published as MessageEvent[];
  assertEquals(m.extra, { muted: true });
  assertEquals(both.extra, { muted: true, archived: true });
  assertEquals(live.extra, undefined);
  // an edit is its OWN event, so it carries the chat state too — else an edit in a muted
  // chat would wake what the chat can't
  assertEquals(edit.extra, { muted: true });
});

Deno.test("a word: connected moves the row the pairing made, and makes none", async () => {
  const connected = {
    event: "connected",
    organization_id: "org-1",
    address: "5491100000000",
    agent_id: "somebody", // whom a sign-in was for is main's to judge, never the bridge's
  };
  // the pairing has not landed yet: the row is main's to make, with whether the number is
  // kept to its chat with itself, so the bridge's word is taken and left
  const none = fakeStore();
  const early = await harness({ store: none.store }).handler(
    post(connected),
  );
  assertEquals(early.status, 204);
  assertEquals(none.upserts, []);

  const { store, upserts } = fakeStore({
    service: "whatsapp",
    address: "5491100000000",
    agentId: "matias",
    extra: { state: "unavailable", self_only: true },
  });
  const res = await harness({ store }).handler(
    post(connected),
  );
  assertEquals(res.status, 204);
  assertEquals(upserts.length, 1);
  assertEquals(upserts[0].service, "whatsapp");
  assertEquals(upserts[0].address, "5491100000000");
  assertEquals(upserts[0].agentId, undefined); // whose it is stays as the sign-in wrote it
  assertEquals(upserts[0].extra?.state, "connected");
  assertEquals("self_only" in (upserts[0].extra ?? {}), false); // so does how much is heard
});

Deno.test("a word: connected names an account whose sign-in could not, and asks nothing of one that has a name", async () => {
  for (const service of ["whatsapp", "telegram"] as const) {
    const connected = { event: "connected", organization_id: "acme", address: "5491100000000" };
    const asked: string[] = [];
    const says = async (extra: Record<string, unknown>, answer: Record<string, string>) => {
      const { store, upserts } = fakeStore({ service, address: connected.address, extra });
      const self = (session: string) => {
        asked.push(session);
        return Promise.resolve(answer);
      };
      assertEquals((await harness({ store, self }, service).handler(post(connected))).status, 204);
      const { name, username, state } = upserts[0].extra!;
      return { name, username, state };
    };
    const ana = { name: "Ana Paz", username: "anapaz" };
    // the sign-in wrote the row as connected, before the session could say
    assertEquals(await says({ state: "connected" }, ana), { ...ana, state: "connected" });
    assertEquals(asked, ["5491100000000@acme"]);
    // one the bridge still cannot say stays unnamed, for its messages or the next time
    const unnamed = { name: undefined, username: undefined, state: "connected" };
    assertEquals(await says({ state: "unavailable" }, {}), unnamed);
    assertEquals(await says({ state: "unavailable", name: "Ana" }, ana), unnamed); // as it was
    assertEquals(asked.length, 2);
  }
});

Deno.test("a number kept to its chat with itself hears that chat alone, and none of its history", async () => {
  const own = "5491100000000";
  const { store } = fakeStore({
    service: "whatsapp",
    address: own,
    agentId: "matias",
    extra: { self_only: true },
  });
  const { handler, published } = harness({ store });
  const self = textMessage({
    external_id: `wmw.${own}.${own}.${own}.SELF`,
    conversation_address: own,
    sender_address: own,
  });
  const old = await handler(
    post(batch({ history: true, messages: [self] })),
  );
  assertEquals(old.status, 204);
  assertEquals(published, []);
  const live = await handler(post(
    batch({
      messages: [textMessage(), self],
      statuses: [{
        external_id: textMessage().external_id,
        conversation_address: "5491155550199",
        status: { read: "2026-08-11T12:01:00Z" },
      }],
      rooms: [{ address: "123-456@g.us", description: "", timestamp: "2026-08-11T12:00:00Z" }],
      typing: [{
        conversation_address: "5491155550199",
        sender_address: "5491155550199",
        state: "composing",
        timestamp: "2026-08-11T12:00:00Z",
      }],
    }),
  ));
  assertEquals(live.status, 204);
  assertEquals(published.map((e) => (e as MessageEvent).envelope.conversation.address), [own]);
});

Deno.test("a word: a drop, a logout and a ban record the map's words, stamped — what the anchor reads", async () => {
  const { store, upserts } = fakeStore({
    service: "whatsapp",
    address: "5491100000000",
    agentId: "matias",
    extra: { state: "connected" },
  });
  const { handler } = harness({ store });
  for (
    const event of ["disconnected", "logged_out", "temporary_ban", "replaced", "client_outdated"]
  ) {
    const res = await handler(
      post({
        event,
        organization_id: "org-1",
        address: "5491100000000",
      }),
    );
    assertEquals(res.status, 204);
  }
  assertEquals(upserts.length, 5);
  assertEquals(upserts[0].extra?.state, "unavailable");
  assert(typeof upserts[0].extra?.unavailable_at === "string");
  assertEquals(upserts[0].agentId, undefined); // the owner is already on the row; unchanged
  assertEquals(upserts[1].extra?.state, "signed_out");
  assert(typeof upserts[1].extra?.signed_out_at === "string");
  assertEquals(upserts[2].extra?.state, "suspended");
  assertEquals(upserts[3].extra?.state, "unavailable"); // another connection took it over
  assertEquals(upserts[4].extra?.state, "failing"); // WhatsApp refuses the bridge's client
});

Deno.test("a word: an owned number's logout tells its owner once; a shared one's tells nobody", async () => {
  const logout = { event: "logged_out", organization_id: "org-1", address: "5491100000000" };
  const owned = {
    service: "whatsapp",
    address: "5491100000000",
    agentId: "matias",
    extra: { state: "connected" },
  };
  const { store } = fakeStore(owned);
  const { handler, published } = harness({ store, now: () => "2026-11-14T14:02:00.000Z" });
  await handler(post(logout));
  assertEquals(published.map((e) => [e.type, e.ts, e.envelope.conversation.address]), [
    ["alarm", "2026-11-14T14:02:00.000Z", "mind@matias"],
  ]);
  assertEquals(published[0].extra, {
    signed_out: { service: "whatsapp", address: "5491100000000" },
  });
  // the row as stored already says it: the word again tells nothing more
  const out = fakeStore({ ...owned, extra: { state: "signed_out" } });
  const again = harness({ store: out.store });
  await again.handler(post(logout));
  assertEquals(again.published, []);
  const shared = fakeStore({ ...owned, agentId: undefined });
  const org = harness({ store: shared.store });
  await org.handler(post(logout));
  assertEquals(org.published, []);
});

Deno.test("a word: a sign-out is told once, though its telling fails first or its page is handed over again", async () => {
  for (const service of ["whatsapp", "telegram"] as const) {
    const dir = await Deno.makeTempDir();
    const log = await openLog(dir);
    try {
      const { organization_address: address } = batch();
      await log.putAgents([{ agentId: "ana", mind: "mind@ana" }]);
      await log.upsertConnections([{
        service,
        address,
        agentId: "ana",
        extra: { state: "connected", connected_at: "2026-12-01T00:00:00.000Z" },
      }]);
      const state = async () => (await log.connection(service, address))?.extra?.state;
      const told = async () => (await log.read({ types: ["alarm"] })).length;
      let away = true;
      const { take } = harness({
        store: log,
        publish: ((e: Draft) =>
          away ? Promise.reject(new Error("away")) : log.publish(e)) as Appender["publish"],
      }, service);
      const word = (event: string, id: string) => ({ event, id, organization_id: "acme", address });
      // the owner could not be told: the row has not moved, and the page comes again
      const out = page(word("logged_out", "w1"));
      await assertRejects(() => take(out), Error, "away");
      assertEquals([await state(), await told()], ["connected", 0]);
      away = false;
      await take(out);
      assertEquals([await state(), await told()], ["signed_out", 1]);
      // a page with a sign-out and the sign-in after it, whose taking was not heard of
      const both = page(word("logged_out", "w2"), word("connected", "w3"));
      await take(page(word("connected", "w0")));
      await take(both);
      await take(both);
      assertEquals([await state(), await told()], ["connected", 2]);
    } finally {
      await log.close();
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("a word: one the row already says keeps its stamp; an unknown one is taken and left", async () => {
  const row = {
    service: "whatsapp",
    address: "5491100000000",
    extra: { state: "unavailable", unavailable_at: "2026-10-20T00:00:00.000Z" },
  };
  const { store, upserts } = fakeStore(row);
  const { handler } = harness({ store });
  const again = await handler(
    post({
      event: "disconnected",
      organization_id: "org-1",
      address: "5491100000000",
    }),
  );
  assertEquals(again.status, 204);
  assertEquals(upserts[0].extra?.unavailable_at, undefined); // since stays where it was
  const odd = await handler(
    post({
      event: "keepalive_timeout",
      organization_id: "org-1",
      address: "5491100000000",
    }),
  );
  assertEquals(odd.status, 204);
  assertEquals(upserts.length, 1);
});

Deno.test("the classifier reads the roster too (§4): a declared phone is that member, grant or no grant", async () => {
  const { store } = fakeStore();
  const { handler, published } = harness({
    store: {
      ...store,
      agents: () =>
        Promise.resolve([
          { agentId: "sol", mind: "mind@sol", phone: "+54 9 11 555-0002", runs: false },
        ]),
    },
  });
  await handler(
    post(
      batch({
        messages: [
          textMessage({ sender_address: "549115550002" }), // sol's own phone, never paired
          textMessage({ external_id: "wmw.x.y.z.2", sender_address: "549116660002" }),
        ],
      }),
    ),
  );
  assertEquals((published[0] as MessageEvent).agent, { id: "sol" });
  assertEquals((published[1] as MessageEvent).agent, undefined);
});

Deno.test("a member's phone is compared with what the platform calls one: the address on WhatsApp, the phone beside it on Telegram", async () => {
  const digits = "549115550002";
  const lines = [
    textMessage({ external_id: "a", sender_address: digits, conversation_address: digits }),
    textMessage({
      external_id: "b",
      sender_address: "777",
      sender_phone: digits,
      conversation_address: "777",
    }),
  ];
  for (
    const [service, who, dms] of [
      ["whatsapp", ["sol", "sol"], [{ sol: "777" }]],
      ["telegram", [undefined, "sol"], [{ sol: "777" }]],
    ] as const
  ) {
    const { organization_address: address } = batch();
    const { store, upserts } = fakeStore({ service, address, agentId: "ana" });
    const { handler, published } = harness({
      store: {
        ...store,
        agents: () =>
          Promise.resolve([{ agentId: "sol", mind: "mind@sol", phone: "+54 9 11 555-0002" }]),
      },
    }, service);
    for (const line of lines) await handler(post(batch({ messages: [line] })));
    assertEquals(published.map((e) => (e as MessageEvent).agent?.id), [...who]);
    // the chat the roster gives away by its number is not recorded; the other is
    assertEquals(
      upserts.flatMap((r) => (r.extra?.mirrors as { dms?: unknown } | undefined)?.dms ?? []),
      [...dms],
    );
  }
});

Deno.test("the account's own lines keep its name, from the feed or the wire — the window decides (§5)", async () => {
  const account = "5491100000000"; // = organization_address: the account's own side
  const { store, upserts } = fakeStore({ service: "whatsapp", address: account, agentId: "laura" });
  const { handler, published } = harness({ store });
  const feed = batch({
    // the contacts feed carries the account itself, under its public name
    contacts: [
      { address: account, extra: { name: "Dra. Acosta" } },
      { address: "5491155550177", extra: { name: "Ana" } },
    ],
    messages: [
      // a companion-device line: the wire names the account as sender
      textMessage({
        external_id: "wmw.own.1",
        sender_address: account,
        conversation_address: "5491155550177",
      }),
      // the same line with the bridge's own stamp on it — live behaviour, against the
      // contract ("absent on the account's own messages"): what the wire said, which the
      // row keeps
      textMessage({
        external_id: "wmw.own.2",
        sender_address: account,
        sender_name: "Dra. Acosta",
        conversation_address: "5491155550177",
      }),
      textMessage({
        external_id: "wmw.ana.1",
        sender_address: "5491155550177",
        conversation_address: "5491155550177",
      }),
    ],
  });
  await handler(post(feed));
  await handler(post(feed)); // the same feed again — a live bridge repeats itself
  // the row keeps the name whichever way it came — the feed fills the blank line, the wire's
  // own stamp stays on the other. It is the ACCOUNT's name, not an author: the log records
  // what it heard, and the window is where an author is decided (§5, render.test.ts)
  const own = published.filter((e) => (e as MessageEvent).envelope.sender?.address === account);
  assertEquals(own.length, 4); // two lines, and a live bridge repeats its batch
  for (const e of own) assertEquals((e as MessageEvent).envelope.sender?.name, "Dra. Acosta");
  // a customer is still named off the feed
  const ana = published.find((e) =>
    (e as MessageEvent).envelope.sender?.address === "5491155550177"
  );
  assertEquals((ana as MessageEvent).envelope.sender?.name, "Ana");
  // the name lands on the connection row instead — once, not per batch
  assertEquals(upserts, [{
    service: "whatsapp",
    address: account,
    extra: { name: "Dra. Acosta" },
  }]);
});

Deno.test("the account's own name on its own message reaches the row and the connection", async () => {
  const account = "5491100000000";
  const { store, upserts } = fakeStore({ service: "whatsapp", address: account, agentId: "laura" });
  const { handler, published } = harness({ store });
  // no contacts feed at all: the courtesy that may not carry the account for hours
  await handler(post(
    batch({
      messages: [textMessage({
        external_id: "wmw.own.1",
        sender_address: account,
        sender_name: "Dra. Acosta", // the bridge's stamp: the ACCOUNT's own name
        conversation_address: "5491155550177",
      })],
    }),
  ));
  assertEquals((published[0] as MessageEvent).envelope.sender?.name, "Dra. Acosta"); // said
  assertEquals(upserts, [{ // and a fact of the connection, whose row remembers it
    service: "whatsapp",
    address: account,
    extra: { name: "Dra. Acosta" },
  }]);
});

Deno.test("an account the map does not know gets no row written for its name", async () => {
  const { store, upserts } = fakeStore(); // no grant row at all
  const { handler } = harness({ store });
  await handler(
    post(
      batch({ contacts: [{ address: "5491100000000", extra: { name: "Dra. Acosta" } }] }),
    ),
  );
  assertEquals(upserts, []); // a name is not a grant — the row is the session route's to create
});

/* ── the stream: what is taken, what waits, what is let go ───────────────────────────── */

/** A batch of one message, by its id. */
const one = (id: string, over: Partial<BridgeMessage> = {}) =>
  batch({ messages: [textMessage({ external_id: id, ...over })] });
const idsOf = (events: Event[]) => events.map((e) => e.envelope.external_id?.split(":")[1]);

Deno.test("a page is its items in order; one the log cannot take yet stops it there, and the page comes again whole", async () => {
  const landed: string[] = [];
  let away = true;
  const { take, handler } = harness({
    publish: ((drafts: Draft[]) => {
      const ids = idsOf(drafts as Event[]) as string[];
      if (away && ids.includes("b")) return Promise.reject(new Error("the log is away"));
      landed.push(...ids);
      return Promise.resolve(drafts);
    }) as unknown as Appender["publish"],
  });
  const stream = page(one("a"), one("b"), one("c"));
  const res = await handler(posted(stream));
  assertEquals([res.status, await res.text()], [503, "not taken yet: post it again"]);
  assertEquals(landed, ["a"]);
  // asked for, it is not taken either
  await assertRejects(() => take(stream), Error, "the log is away");
  away = false;
  assertEquals((await handler(posted(stream))).status, 204);
  await take(stream);
  assertEquals(landed, ["a", "a", "a", "b", "c", "a", "b", "c"]); // the store merges by id
});

Deno.test("what is no page is refused; an item or a line that cannot be read is let go alone", async () => {
  const { handler, published } = harness();
  const posted = async (body: string) =>
    (await handler(
      new Request("http://localhost/", {
        method: "POST",
        body,
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
    )).status;
  assertEquals(await posted("{"), 400);
  assertEquals(await posted(JSON.stringify({ items: [] })), 400);
  assertEquals(await posted(JSON.stringify({ session: "s@acme" })), 400);
  assertEquals((await handler(new Request("http://localhost/"))).status, 405);

  const odd = {
    session: "s@acme",
    items: [
      null,
      { cursor: "1", type: "something", body: {} },
      { cursor: "2", type: "batch" },
      { cursor: "3", type: "event", body: { event: "connected" } },
      {
        cursor: "4",
        type: "batch",
        body: batch({
          messages: [
            { external_id: "bare", conversation_address: "549" } as BridgeMessage,
            textMessage({ external_id: "" }),
            textMessage({ external_id: "x", content: { type: "hologram" as "text", kind: "x" } }),
            textMessage({ external_id: "good" }),
          ],
          edits: [{ original_message_id: "", text: "x", timestamp: "" }],
          revokes: [{ original_message_id: "", timestamp: "" }],
          statuses: [{ external_id: "", conversation_address: "549", status: {} }],
        }),
      },
      { cursor: "5", type: "batch", body: one("after") },
    ],
  };
  const { error } = console;
  const lines: string[] = [];
  console.error = (line: string) => void lines.push(line);
  try {
    assertEquals(await posted(JSON.stringify(odd)), 204);
  } finally {
    console.error = error;
  }
  assertEquals(idsOf(published), ["good", "after"]);
  assertEquals(lines.length, 10);
});

Deno.test("what is not as the contract says is said by its id and never its words, and taken without it, posted or asked for", async () => {
  // deno-lint-ignore no-explicit-any
  const odd = (over: any) => textMessage({ external_id: "odd", ...over });
  const secret = { text: "the secret words" };
  const batches = [
    { messages: [null, odd({ sender_address: 5 }), odd({ sender_name: secret })] },
    { messages: [odd({ timestamp: "some day" }), odd({ timestamp: [] })] },
    { messages: [odd({ content: secret }), odd({ content: { type: "text", mentions: 5 } })] },
    { messages: [odd({ content: { type: "file", file: { mime_type: 5, uri: "media/1" } } })] },
    { contacts: [null, { address: "5491155550199", extra: { name: secret } }] },
    { rooms: [null, { address: "1@g.us", joined: [{ address: 5 }] }] },
    { edits: [{ original_message_id: "odd", text: secret, timestamp: "" }] },
    { revokes: [null, { original_message_id: "odd", sender_address: secret, timestamp: "" }] },
    { typing: [null, { conversation_address: secret, sender_address: "5", state: "composing" }] },
    { statuses: [null, { external_id: secret, status: { read: "" }, up_to: true }] },
    ...["messages", "contacts", "rooms", "edits", "revokes", "typing", "statuses"]
      .map((list) => ({ [list]: secret })),
  ];
  const items = [
    ...batches.map((said) => ({ type: "batch", body: { ...batch(), ...said } })),
    { type: "batch", body: { organization_address: secret } },
    { type: "event", body: { address: secret, event: "connected" } },
    { type: "batch", body: batch({ messages: [odd({ external_id: "good" })] }) },
  ].map((item, i) => ({ ...item, cursor: `c${i}` })) as BridgeItem[];
  const stream = { session: "s@acme", items };

  const { error } = console;
  for (const service of ["whatsapp", "telegram"] as const) {
    const dir = await Deno.makeTempDir();
    const log = await openLog(`${dir}/log.db`);
    const lines: unknown[][] = [];
    console.error = (...line: unknown[]) => void lines.push(line);
    try {
      await log.upsertConnections([{ service, address: "5491100000000", credentialKey: "k" }]);
      const { take, handler } = createBridgeIngest(service, {
        publish: log.publish,
        read: (q) => log.read(q),
        store: log,
        bearer: () => Promise.resolve(TOKEN),
      });
      await take(stream);
      const said = lines.length;
      assertEquals((await handler(posted(stream))).status, 204);
      assertEquals([said, lines.length], [28, 56]);
      assertEquals(lines.flat().filter((l) => String(l).includes("secret")), []);
      assertEquals(idsOf(await log.read({ service })), ["good"]);
    } finally {
      console.error = error;
      await log.close();
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("a line for an account with no live row waits for the sign-in to land, and is let go once the bridge holds no session", async () => {
  const refused = () => Promise.reject(new Error("connection not registered: 5491100000000"));
  const gone = { service: "whatsapp", address: "5491100000000", deletedAt: "2026-12-27T12:00:00Z" };
  for (const row of [undefined, gone]) {
    const { store } = fakeStore(row);
    const post_ = async (held: boolean) => {
      const { handler } = harness({ store, publish: refused, held: () => Promise.resolve(held) });
      return (await handler(post(one("a")))).status;
    };
    assertEquals(await post_(true), 503);
    assertEquals(await post_(false), 204);
  }
  // a row that is there is a log that is away
  const { store } = fakeStore({ service: "whatsapp", address: "5491100000000" });
  const { handler } = harness({ store, publish: refused, held: () => Promise.resolve(false) });
  assertEquals((await handler(post(one("a")))).status, 503);
});

Deno.test("a batch's files are kept before its lines land, and one still to come holds them", async () => {
  const photo = {
    type: "file" as const,
    kind: "image",
    file: { mime_type: "image/jpeg", uri: "media/1" },
  };
  const stream = one("a", { content: photo });
  const waiting = harness({ files: () => Promise.reject(new Error("the bridge is away")) });
  assertEquals((await waiting.handler(post(stream))).status, 503);
  assertEquals(waiting.published, []);
  const kept = harness({
    files: (session, { messages, ...rest }) => {
      assertEquals(session, "5491100000000@acme");
      const uri = "storage://media/1.jpeg";
      const content = { ...photo, file: { ...photo.file, uri, width: 1600, height: 1200 } };
      return Promise.resolve({ ...rest, messages: messages?.map((m) => ({ ...m, content })) });
    },
  });
  await kept.handler(post(stream));
  const [part] = (kept.published[0] as MessageEvent).parts;
  const uri = "storage://media/1.jpeg";
  assertEquals<unknown>(part, {
    type: "file",
    kind: "image",
    file: { mime_type: "image/jpeg", uri, width: 1600, height: 1200 },
  });
});

/* ── what acts on a message ──────────────────────────────────────────────────────────── */

Deno.test("a delete whose chat the platform does not name lands where its message is, with its quiet", async () => {
  const held = {
    ...textMessage(),
    type: "message",
    envelope: {
      connection_address: batch().organization_address,
      conversation: { address: "123-456@g.us", kind: "group" },
    },
    extra: { muted: true, community: "Vecinos", backfill: true },
  } as unknown as Event;
  const read =
    ((q: { externalId?: string }) =>
      Promise.resolve(q.externalId === externalId("m.1") ? [held] : [])) as Reader["read"];
  const { handler, published } = harness({ read });
  const revoke = (id: string) =>
    post(batch({ revokes: [{ original_message_id: id, timestamp: "2026-08-11T12:06:00Z" }] }));
  await handler(revoke("m.1"));
  const [del, stamp] = published as MessageEvent[];
  assertEquals(del.envelope.conversation, { address: "123-456@g.us", kind: "group" });
  assertEquals(del.extra, { muted: true, community: "Vecinos" });
  assertEquals(stamp.status?.state, "deleted");
  // one the log never held, in a chat nobody names, has no line to be
  await handler(revoke("m.2"));
  assertEquals(published.length, 3);
  assertEquals("parts" in published[2], false);
});

Deno.test("what acts on a message the log does not hold: a line lands naming it, a stamp is let go", async () => {
  const dir = await Deno.makeTempDir();
  const log = await openLog(dir);
  try {
    await log.upsertConnections([{ service: "whatsapp", address: batch().organization_address }]);
    const { handler } = harness({ publish: log.publish.bind(log), read: (q) => log.read(q) });
    const chat = "5491155550199";
    const at = "2026-08-11T12:06:00Z";
    const early = batch({
      messages: [textMessage({
        external_id: "r.1",
        content: {
          type: "data",
          kind: "reaction",
          data: { action: "added", name: "👍", unicode: "👍" },
          re_message_id: "m.1",
        },
      })],
      edits: [{
        external_id: "e.1",
        original_message_id: "m.1",
        conversation_address: chat,
        sender_address: chat,
        text: "hola!",
        timestamp: at,
      }],
      revokes: [{ original_message_id: "m.1", conversation_address: chat, timestamp: at }],
      statuses: [{ external_id: "m.1", conversation_address: chat, status: { read: at } }],
    });
    assertEquals((await handler(post(early))).status, 204);
    const lines = async () =>
      ((await log.read({ conversation: chat })) as MessageEvent[]).map((e) => [
        e.payload?.action,
        e.payload?.ref_external_id,
        e.status?.state,
      ]);
    const of = externalId("m.1");
    assertEquals((await lines()).toSorted(), [
      ["add", of, undefined],
      ["delete", of, undefined],
      ["edit", of, undefined],
    ]);
    // the message itself, when a history brings it, stands beside them
    await handler(post({ ...one("m.1"), history: true }));
    assertEquals((await log.read({ externalId: of })).map((e) => e.status?.state), [undefined]);
    assertEquals((await lines()).length, 4);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

/** An ingest of `service` on a log of its own, whose account is `batch()`'s. `said` posts a
 *  batch, `states` answers each line of a chat with its state and when it was read, `pages`
 *  how many times a chat was read back. */
async function onLog(
  service: "whatsapp" | "telegram",
  body: (at: {
    said: (over: Partial<BridgeBatch>) => Promise<void>;
    states: (chat: string) => Promise<Record<string, unknown[]>>;
    pages: () => number;
  }) => Promise<void>,
) {
  const dir = await Deno.makeTempDir();
  const log = await openLog(dir);
  try {
    await log.upsertConnections([{ service, address: batch().organization_address }]);
    let pages = 0;
    const read: Reader["read"] = (q) => {
      if (q?.conversation) pages++;
      return log.read(q);
    };
    const { handler } = harness({ publish: log.publish.bind(log), read }, service);
    await body({
      said: async (over) => assertEquals((await handler(post(batch(over)))).status, 204),
      states: async (conversation) =>
        Object.fromEntries(
          (await log.read({ conversation })).map((e) => [
            e.envelope.external_id!.split(":")[1],
            [e.status?.state, e.status?.read_at],
          ]),
        ),
      pages: () => pages,
    });
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
}

const OWN = batch().organization_address;
const THEM = "5491155550199";
const line = (external_id: string, over: Partial<BridgeMessage> = {}) =>
  textMessage({ external_id, ...over });

Deno.test("a receipt that speaks for its chat reaches the lines before it, those of the side that was read", async () => {
  for (const service of ["whatsapp", "telegram"] as const) {
    await onLog(service, async ({ said, states }) => {
      const mine = { sender_address: OWN };
      const elsewhere = { conversation_address: "5491155550177", sender_address: OWN };
      await said({
        messages: [
          line("1", mine),
          line("2"),
          line("3", mine),
          line("4", mine),
          line("5"),
          line("6", mine),
          line("x", elsewhere),
        ],
      });
      await said({
        revokes: [{ original_message_id: "3", conversation_address: THEM, timestamp: "" }],
      });
      const read = (external_id: string, by: string, at: string, up_to = true) => ({
        statuses: [{ external_id, conversation_address: THEM, status: { read: at }, by, up_to }],
      });
      const now = async () => {
        const { 1: a, 2: b, 3: c, 4: d, 5: e, 6: f } = await states(THEM);
        return [a, b, c, d, e, f];
      };
      const [none, gone] = [[undefined, undefined], ["deleted", undefined]];
      // they read it: the account's own, up to the one named
      await said(read("4", THEM, "T1"));
      const theirs = ["read", "T1"];
      assertEquals(await now(), [theirs, none, gone, theirs, none, none]);
      // the account read it on its phone: what they wrote
      await said(read("5", OWN, "T2"));
      const own = ["read", "T2"];
      assertEquals(await now(), [theirs, own, gone, theirs, own, none]);
      // the next one leaves what was read when it was
      await said(read("6", THEM, "T3"));
      assertEquals(await now(), [theirs, own, gone, theirs, own, ["read", "T3"]]);
      assertEquals(await states("5491155550177"), { x: none });
      // one of a message the log does not hold says nothing of the rest
      await said({ messages: [line("7", mine)] });
      await said(read("99", THEM, "T4"));
      assertEquals((await states(THEM))[7], none);
      // and one that speaks for itself alone is that line's
      await said({ messages: [line("8", mine)] });
      await said(read("8", THEM, "T5", false));
      assertEquals((await states(THEM))[7], none);
      assertEquals((await states(THEM))[8], ["read", "T5"]);
    });
  }
});

Deno.test("a receipt goes back as far as the last one, over the lines it comes with", async () => {
  await onLog("telegram", async ({ said, states, pages }) => {
    const lines = (from: number, to: number) =>
      Array.from(
        { length: to - from + 1 },
        (_, i) => line(String(from + i), { sender_address: OWN }),
      );
    const receipt = (id: number, at: string) => ({
      external_id: String(id),
      conversation_address: THEM,
      status: { read: at },
      by: THEM,
      up_to: true,
    });
    const count = async () => {
      const at = Object.values(await states(THEM)).map(([, read]) => read);
      return ["T1", "T2", undefined].map((t) => at.filter((read) => read === t).length);
    };
    await said({ messages: lines(1, 252), statuses: [receipt(250, "T1")] });
    assertEquals(await count(), [250, 0, 2]);
    const before = pages();
    await said({ messages: lines(253, 260), statuses: [receipt(260, "T2")] });
    assertEquals(await count(), [250, 10, 0]);
    assertEquals(pages() - before, 1);
  });
});

Deno.test("a group's receipt adds its reader where the platform names them, and says when where it does not", async () => {
  await onLog("telegram", async ({ said, states }) => {
    const group = { conversation_address: "-4001" };
    const mine = { ...group, sender_address: OWN };
    await said({
      messages: [line("1", mine), line("2", group), line("3", mine), line("4", group)],
    });
    const status = { ...group, up_to: true };
    await said({
      statuses: [
        { ...status, external_id: "3", status: { read: "T1" } },
        { ...status, external_id: "4", status: { read: { [OWN]: "T2" } }, by: OWN },
      ],
    });
    const [own, theirs] = [["read", "T1"], ["read", { [OWN]: "T2" }]];
    assertEquals(await states("-4001"), { 1: own, 2: theirs, 3: own, 4: theirs });
  });
});

/* ── Telegram: user ids, a text's formatting beside it, a room's facts ───────────────── */

const ACCOUNT = "700100";
const NORA = "700200";
const onTelegram = (over: Partial<BridgeBatch>): BridgeBatch => ({
  organization_address: ACCOUNT,
  ...over,
});
const fromNora = (over: Partial<BridgeMessage> = {}): BridgeMessage => ({
  external_id: `tgd.${ACCOUNT}.${NORA}.7`,
  conversation_address: NORA,
  conversation_name: "Nora Díaz",
  sender_address: NORA,
  sender_name: "Nora Díaz",
  content: { type: "text", kind: "text", text: "hola" },
  timestamp: "2026-12-27T12:00:00Z",
  ...over,
});

Deno.test("Telegram: a room anybody opens by its handle is a channel, one to many a broadcast, any other a group", async () => {
  const { handler, published } = harness({}, "telegram");
  const room = "-1001234";
  await handler(post(onTelegram({
    messages: [
      fromNora({ external_id: "1", conversation_address: room, conversation_username: "vecinos" }),
      fromNora({ external_id: "2", conversation_address: room, conversation_broadcast: true }),
      fromNora({ external_id: "3", conversation_address: room, conversation_members: 9 }),
      fromNora({ external_id: "4" }),
    ],
  })));
  const conversations = (published as MessageEvent[]).map((e) => e.envelope.conversation);
  assertEquals(conversations.map((c) => c.kind), ["channel", "broadcast", "group", "direct"]);
  assertEquals(conversations[2].members, 9);
  assertEquals(published[0].envelope.external_id, "telegram:1");
});

Deno.test("Telegram: formatting beside a text is markdown in it, an edit's too, and a bot's choices are a part", async () => {
  const { handler, published } = harness({}, "telegram");
  const bold = { text: "hola Ana", entities: [{ type: "bold", offset: 5, length: 3 }] };
  const choices = { form: "buttons", options: [{ id: "1", title: "Sí" }] };
  await handler(post(onTelegram({
    messages: [
      fromNora({ content: { type: "text", kind: "text", ...bold } }),
      fromNora({
        external_id: "photo",
        content: {
          type: "file",
          kind: "image",
          file: { mime_type: "image/jpeg", uri: "storage://media/1.jpeg" },
          ...bold,
          interactive: choices,
        },
      }),
    ],
    edits: [{
      original_message_id: "7",
      conversation_address: NORA,
      sender_address: NORA,
      timestamp: "2026-12-27T12:01:00Z",
      ...bold,
    }],
  })));
  const [text, photo, edit] = (published as MessageEvent[]).map((e) => e.parts);
  assertEquals(text, [{ type: "text", kind: "text", text: "hola **Ana**" }]);
  assertEquals(photo.map((p) => p.kind), ["image", "interactive"]);
  assertEquals(photo[0].type === "file" && photo[0].text, "hola **Ana**");
  assertEquals<unknown>(photo[1], { type: "data", kind: "interactive", data: choices });
  assertEquals(edit, [{ type: "text", kind: "text", text: "hola **Ana**" }]);
});

Deno.test("a member is known by the phone beside their address, and their chat with an owned account is recorded before the line", async () => {
  const row: ConnectionRow = { service: "telegram", address: ACCOUNT, agentId: "ana" };
  const { store, upserts } = fakeStore(row);
  const order: string[] = [];
  const agents = () =>
    Promise.resolve([
      { agentId: "ana", mind: "mind@ana" },
      { agentId: "sol", mind: "mind@sol", phone: "+54 9 11 5555-0101" },
    ]);
  const { handler, published } = harness({
    store: {
      ...store,
      agents,
      upsertConnections: (rows) => {
        order.push("row");
        return store.upsertConnections(rows);
      },
    },
    publish: ((drafts: Draft[]) => {
      order.push("line");
      published.push(...drafts as Event[]);
      return Promise.resolve(drafts);
    }) as unknown as Appender["publish"],
  }, "telegram");
  await handler(post(onTelegram({ messages: [fromNora({ sender_phone: "5491155550101" })] })));
  assertEquals(published[0].agent, { id: "sol" });
  assertEquals(upserts, [{
    service: "telegram",
    address: ACCOUNT,
    extra: { mirrors: { dms: { sol: NORA } } },
  }]);
  assertEquals(order, ["row", "line"]);
});

/** A shared account in a mode, over a roster where sol is known by a phone. */
function sharedBy(mode: Mode | undefined, sol: Partial<AgentRow> = {}) {
  const row: ConnectionRow = {
    service: "telegram",
    address: ACCOUNT,
    ...(mode ? { extra: modeMarks(mode) } : {}),
  };
  const { store, upserts } = fakeStore(row);
  const agents = () =>
    Promise.resolve([
      { agentId: "ana", mind: "mind@ana" },
      { agentId: "sol", mind: "mind@sol", phone: "+54 9 11 5555-0101", ...sol },
    ]);
  return { ...harness({ store: { ...store, agents } }, "telegram"), upserts };
}
const fromSol = (over: Partial<BridgeMessage> = {}) =>
  fromNora({ sender_phone: "5491155550101", ...over });

Deno.test("a member's chat with a shared account is recorded as their own agent's when the account mirrors, the agent runs and it answers to them alone", async () => {
  const recorded = [{
    service: "telegram",
    address: ACCOUNT,
    extra: { mirrors: { dms: { sol: NORA } } },
  }];
  const cases: [Mode | undefined, Partial<AgentRow>, boolean][] = [
    ["full", {}, true],
    ["self", {}, true],
    ["full", { principals: ["sol"] }, true],
    ["others", {}, false],
    [undefined, {}, false], // a row that says nothing is `others`
    ["full", { runs: false }, false],
    ["full", { principals: ["sol", "ana"] }, false],
    ["full", { principals: ["ana"] }, false],
    ["full", { principals: "*" }, false],
  ];
  for (const [mode, sol, opens] of cases) {
    const { handler, upserts, published } = sharedBy(mode, sol);
    await handler(post(onTelegram({ messages: [fromSol()] })));
    assertEquals(upserts, opens ? recorded : [], JSON.stringify([mode, sol]));
    assertEquals(published.map((e) => (e as MessageEvent).agent), [{ id: "sol" }]);
  }
});

Deno.test("only a line the member writes opens their chat with a shared account: not the account's own, a stranger's, a group's or an import's", async () => {
  const { handler, upserts } = sharedBy("full");
  await handler(post(onTelegram({ messages: [fromNora()] }))); // no phone: a stranger
  await handler(post(onTelegram({ history: true, messages: [fromSol({ external_id: "h" })] })));
  assertEquals(upserts, []);
  const known = sharedBy("full");
  await known.handler(post(onTelegram({
    messages: [
      fromSol({ external_id: "g", conversation_address: "-1" }),
      fromSol({
        external_id: "o",
        sender_address: ACCOUNT,
        sender_phone: undefined,
        sender_name: undefined,
      }),
    ],
  })));
  assertEquals(known.upserts, []);
  await known.handler(post(onTelegram({ messages: [fromNora({ external_id: "2" })] })));
  assertEquals(known.upserts.length, 1); // known by then by the phone of an earlier line
});

Deno.test("a shared account in `self` hears its members' chats alone, whoever writes there, and none of its history", async () => {
  const { handler, published } = sharedBy("self");
  await handler(post(onTelegram({ history: true, messages: [fromSol({ external_id: "h" })] })));
  assertEquals(published, []);
  await handler(post(onTelegram({
    messages: [
      fromSol({ external_id: "1" }),
      fromSol({ external_id: "2", sender_address: ACCOUNT, sender_phone: undefined }),
      fromNora({ external_id: "3", conversation_address: "999", sender_address: "999" }),
      fromSol({ external_id: "4", conversation_address: "-1" }),
      fromNora({ external_id: "5", conversation_address: ACCOUNT, sender_address: ACCOUNT }),
    ],
    rooms: [{ address: "-1", description: "", timestamp: "2026-08-11T12:00:00Z" }],
  })));
  assertEquals(
    published.map((e) => (e as MessageEvent).envelope.external_id),
    ["telegram:1", "telegram:2"],
  );
});

Deno.test("the account's chat with itself lands as any direct chat does, named by who is in it, on either service", async () => {
  for (
    const [service, own, ana] of [
      ["whatsapp", "5491100000000", "5491155550199"],
      ["telegram", "700", "555"],
    ] as const
  ) {
    const { store } = fakeStore({ service, address: own, agentId: "matias" });
    const { take, published } = harness({ store }, service);
    const mine = { sender_address: own, sender_name: "Matías" };
    await take(page({
      organization_address: own,
      messages: [
        // a chat a bridge has no name for: nobody saves their own number
        textMessage({ ...mine, external_id: "1", conversation_address: own }),
        textMessage({
          ...mine,
          external_id: "2",
          conversation_address: ana,
          conversation_name: "Ana",
        }),
      ],
    }));
    const [note, line] = published as MessageEvent[];
    assertEquals(note.envelope.conversation, { address: own, kind: "direct", name: "Matías" });
    assertEquals(note.agent, { id: "matias" });
    const { conversation, external_id } = line.envelope;
    assertEquals(
      { ...note, id: line.id, envelope: { ...note.envelope, conversation, external_id } },
      line,
    );
  }
});

Deno.test("a stranger's about rides their first line in a conversation, and nobody else's is read", async () => {
  const asked: [string, boolean][] = [];
  const { handler, published } = harness({
    about: (person, waitMs) => {
      asked.push([person, waitMs > 0]);
      return Promise.resolve("Kinesióloga");
    },
  }, "telegram");
  const group = { conversation_address: "-1001234" };
  await handler(post(onTelegram({
    messages: [
      fromNora({ external_id: "1" }),
      fromNora({ external_id: "2" }), // once per conversation
      fromNora({ external_id: "3", ...group }), // where a line does not wait for it
      fromNora({ external_id: "4", ...group, conversation_username: "vecinos" }),
      fromNora({ external_id: "5", sender_address: "8", sender_saved: true }),
      fromNora({ external_id: "6", sender_address: "9", sender_bot: true }),
      fromNora({ external_id: "7", sender_address: ACCOUNT }),
    ],
  })));
  await handler(post(onTelegram({
    history: true,
    messages: [fromNora({ external_id: "0", sender_address: "10" })],
  })));
  assertEquals(asked, [[NORA, true], [NORA, false]]);
  assertEquals(
    (published as MessageEvent[]).filter((e) => e.extra?.sender_about).map((e) => [
      e.envelope.external_id,
      e.extra?.sender_about,
    ]),
    [["telegram:1", "Kinesióloga"], ["telegram:3", "Kinesióloga"]],
  );
});

Deno.test("only the first line waits for a stranger's about: the next ones go as they come, and carry it once it is known", async () => {
  const waits: number[] = [];
  let known: string | undefined;
  const { handler, published } = harness({
    about: (_person, waitMs) => {
      waits.push(waitMs);
      return Promise.resolve(known);
    },
  }, "telegram");
  for (const external_id of ["1", "2", "3", "4"]) {
    if (external_id === "3") known = "Kinesióloga";
    await handler(post(onTelegram({ messages: [fromNora({ external_id })] })));
  }
  assertEquals(waits, [ABOUT_WAIT_MS, 0, 0]);
  assertEquals(
    (published as MessageEvent[]).map((e) => e.extra?.sender_about),
    [undefined, undefined, "Kinesióloga", undefined],
  );
});
