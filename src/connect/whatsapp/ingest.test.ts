import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  bridgeTokenOf,
  createWhatsAppWebhook,
  externalId,
  kindOf,
  type WABatch,
  type WAMessage,
  type WhatsAppWebhookDeps,
} from "./ingest.ts";
import type { Draft, Event, MessageEvent, RoomPart } from "../../types.ts";
import { newId } from "../../store/id.ts";
import { type Appender, openLog, type Reader } from "../../store/log.ts";
import { createMarks, marked } from "../marks.ts";
import type { ConnectionRow } from "../../store/connections.ts";
import { fileStorage } from "../../store/storage.ts";
import { saveMedia } from "../../store/media.ts";

const TOKEN = "wa-s3cret";

/** The map seam in miniature: grant rows in, connection upserts out. */
function fakeStore(conn?: ConnectionRow) {
  const upserts: ConnectionRow[] = [];
  const store: NonNullable<WhatsAppWebhookDeps["store"]> = {
    connection: (service, address) =>
      Promise.resolve(conn && conn.service === service && conn.address === address ? conn : null),
    upsertConnections: (rows) => {
      upserts.push(...rows);
      return Promise.resolve();
    },
  };
  return { store, upserts };
}

function harness(deps: Partial<WhatsAppWebhookDeps> = {}) {
  const published: Event[] = [];
  const handler = createWhatsAppWebhook({
    // the store's `publish` in miniature — the ingest publishes the batch as one array
    publish: ((e: Draft | Draft[]) => {
      const drafts = Array.isArray(e) ? e : [e];
      const stored = drafts.map((d) => ({ ...d, id: d.id ?? newId() }) as Event);
      published.push(...stored);
      return Promise.resolve(Array.isArray(e) ? stored : stored[0]);
    }) as Appender["publish"],
    ...deps,
  });
  return { handler, published };
}

function post(path: string, body: unknown, token?: string): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
}

const batch = (over: Partial<WABatch> = {}): WABatch => ({
  organization_address: "5491100000000",
  ...over,
});

const textMessage = (over: Partial<WAMessage> = {}): WAMessage => ({
  external_id: "wmw.5491100000000.5491199999999.5491199999999.ABC",
  conversation_address: "5491199999999",
  sender_address: "5491199999999",
  content: { version: "1", type: "text", kind: "text", text: "hola" },
  timestamp: "2026-08-11T12:00:00Z",
  ...over,
});

Deno.test("kindOf reads the jid shape", () => {
  assertEquals(kindOf("5491199999999"), "direct");
  assertEquals(kindOf("123456-789@g.us"), "group");
  assertEquals(kindOf("123@broadcast"), "broadcast");
  // a channel the account runs is a broadcast too: its followers are in no room
  assertEquals(kindOf("120363400000000001@newsletter"), "broadcast");
});

Deno.test("a list's message from somebody else lands in the direct chat with them; the account's own stays at the list", async () => {
  const { handler, published } = harness();
  const list = "1731234567@broadcast";
  await handler(post(
    "/whatsapp-web-webhook",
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
    "/whatsapp-web-webhook",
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
    "/whatsapp-web-webhook",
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
    "/whatsapp-web-webhook",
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
        sender_address: "5491199999999",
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
    "/whatsapp-web-webhook",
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

Deno.test("bridge token required when set — wrong or missing is 401", async () => {
  const { handler, published } = harness({ bridgeToken: TOKEN });
  assertEquals((await handler(post("/whatsapp-web-webhook", batch()))).status, 401);
  assertEquals(
    (await handler(post("/whatsapp-web-webhook", batch(), "wrong"))).status,
    401,
  );
  assertEquals(published.length, 0);
});

Deno.test("a text message maps: envelope, kind, prefixed external_id, parts", async () => {
  const { handler, published } = harness();
  const res = await handler(
    post("/whatsapp-web-webhook", batch({ messages: [textMessage()] })),
  );
  assertEquals(res.status, 200);
  assertEquals(published.length, 1);
  const e = published[0] as MessageEvent;
  assertEquals(e.type, "message");
  assertEquals(e.envelope.service, "whatsapp");
  assertEquals(e.envelope.connection_address, "5491100000000");
  assertEquals(e.envelope.conversation.address, "5491199999999");
  assertEquals(e.envelope.conversation.kind, "direct");
  assertEquals(e.envelope.sender?.address, "5491199999999");
  assertEquals(
    e.envelope.external_id,
    externalId("wmw.5491100000000.5491199999999.5491199999999.ABC"),
  );
  assertEquals(e.ts, "2026-08-11T12:00:00Z");
  assertEquals(e.parts, [{ type: "text", kind: "text", text: "hola" }]);
});

Deno.test("an echo (no sender, explicit status) keeps envelope.status, no sender — the bridge's `sent` moves nothing", async () => {
  const { handler, published } = harness();
  await handler(
    post(
      "/whatsapp-web-webhook",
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
      "/whatsapp-web-webhook",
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
    address: "5491199999999",
    agentId: "matias",
  });
  const { handler, published } = harness({ store });
  // pushname arrives in the same batch — the cache feeds later batches too
  await handler(
    post(
      "/whatsapp-web-webhook",
      batch({
        contacts: [{ address: "5491177777777", extra: { name: "Ana" } }],
        messages: [
          textMessage(),
          textMessage({
            external_id: "wmw.x.y.z.2",
            sender_address: "5491177777777",
            conversation_address: "5491177777777",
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
      "/whatsapp-web-webhook",
      batch({
        messages: [
          textMessage({ sender_name: "Gianvito", sender_saved: true }),
          textMessage({ external_id: "wmw.x.y.z.2", sender_name: "gv 🇮🇹" }),
        ],
      }),
    ),
  );
  assertEquals((published[0] as MessageEvent).envelope.sender, {
    address: "5491199999999",
    name: "Gianvito",
  });
  // the account's word for them rides `extra` (sender_saved), where the log keeps it
  assertEquals((published[0] as MessageEvent).extra?.sender_saved, true);
  assertEquals((published[1] as MessageEvent).envelope.sender, {
    address: "5491199999999",
    name: "gv 🇮🇹",
  });
  assertEquals((published[1] as MessageEvent).extra?.sender_saved, undefined);
});

Deno.test("the message's own names win: a row names its people without any cache", async () => {
  const { handler, published } = harness();
  const group = "123-456@g.us";
  await handler(
    post(
      "/whatsapp-web-webhook",
      batch({
        // a cache that disagrees — the pushname the wire once shouted, against the name
        // this account keeps for the same person in its address book
        contacts: [{ address: "5491177777777", extra: { name: "gv 🇮🇹" } }],
        messages: [
          textMessage({
            external_id: "wmw.n.a.m.1",
            sender_address: "5491177777777",
            conversation_address: "5491177777777",
            sender_name: "Gianvito",
            conversation_name: "Gianvito",
          }),
          textMessage({
            external_id: "wmw.n.a.m.2",
            conversation_address: group,
            sender_address: "5491177777777",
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
      "/whatsapp-web-webhook",
      batch({
        rooms: [{ address: group, name: "Asado" }],
        messages: [textMessage({ conversation_address: group, external_id: "wmw.a.b.c.1" })],
      }),
    ),
  );
  await handler(
    post(
      "/whatsapp-web-webhook",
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
    "/whatsapp-web-webhook",
    batch({
      rooms: [{ address: group, name: "Asado" }, change],
      contacts: [{ address: "5491100000003", extra: { name: "Caro" } }],
    }),
  ));
  await handler(post("/whatsapp-web-webhook", batch({ rooms: [change] }))); // posted again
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
    "/whatsapp-web-webhook",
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
    "/whatsapp-web-webhook",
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
    "/whatsapp-web-webhook",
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
    "/whatsapp-web-webhook",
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
    "/whatsapp-web-webhook",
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
    "/whatsapp-web-webhook",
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
    "/whatsapp-web-webhook",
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
    "/whatsapp-web-webhook",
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
    "/whatsapp-web-webhook",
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
    "/whatsapp-web-webhook",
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
      "/whatsapp-web-webhook",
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
      "/whatsapp-web-webhook",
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
      "/whatsapp-web-webhook",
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

Deno.test("an image the bridge landed carries its pixels, read off the file's header", async () => {
  const dir = await Deno.makeTempDir();
  try {
    // a PNG's signature and IHDR: 1600×1200
    const be32 = (n: number) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
    const ihdr = [..."IHDR"].map((c) => c.charCodeAt(0));
    const png = new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      ...be32(13),
      ...ihdr,
      ...be32(1600),
      ...be32(1200),
    ]);
    const storage = fileStorage(dir);
    const { uri } = await saveMedia(storage, png, { mime_type: "image/png" });
    const { handler, published } = harness({ storage });
    await handler(
      post(
        "/whatsapp-web-webhook",
        batch({
          messages: [
            textMessage({
              external_id: "wmw.f.2",
              content: {
                version: "1",
                type: "file",
                kind: "image",
                file: { mime_type: "image/png", uri, size: png.length },
              },
            }),
          ],
        }),
      ),
    );
    const [f] = published as MessageEvent[];
    assertEquals(f.parts[0], {
      type: "file",
      kind: "image",
      file: { mime_type: "image/png", uri, size: png.length, width: 1600, height: 1200 },
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("inline mention tokens get named: @<digits> → @name, unnamed stays digits", async () => {
  const { handler, published } = harness();
  await handler(post(
    "/whatsapp-web-webhook",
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
          text: "@5492605550108 y @5491177777777 vengan",
          mentions: [{ address: "5492605550108" }, { address: "5491177777777" }],
        },
      })],
    }),
  ));
  const e = published[0] as MessageEvent;
  // the known one wears its pushname; nobody has named the other, so digits stand
  assertEquals(e.parts, [{ type: "text", kind: "text", text: "@Euge y @5491177777777 vengan" }]);
  assertEquals(e.payload?.mentions, [
    { address: "5492605550108" },
    { address: "5491177777777" },
  ]);
});

Deno.test("reaction + reply ref: the target is payload.ref_external_id, action add", async () => {
  const { handler, published } = harness();
  await handler(
    post(
      "/whatsapp-web-webhook",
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
      "/whatsapp-web-webhook",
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
      "/whatsapp-web-webhook",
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

Deno.test("an edit carries the @name it adds: payload mentions + the token named", async () => {
  const { handler, published } = harness();
  await handler(
    post(
      "/whatsapp-web-webhook",
      batch({
        contacts: [{ address: "5491100000001", extra: { name: "Megavalo" } }],
        edits: [{
          original_message_id: "wmw.orig.1",
          text: "asado en tu casa el domingo @5491100000001 ?",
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
    text: "asado en tu casa el domingo @Megavalo ?",
  }]);
});

Deno.test("a revoke is TWO drafts: the delete event + deleted_at on the original", async () => {
  const { handler, published } = harness();
  await handler(
    post(
      "/whatsapp-web-webhook",
      batch({
        revokes: [{ original_message_id: "wmw.orig.1", timestamp: "2026-08-11T12:06:00Z" }],
      }),
    ),
  );
  const [del, stamp] = published as MessageEvent[];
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
      "/whatsapp-web-webhook",
      batch({
        statuses: [{
          external_id: "wmw.orig.1",
          conversation_address: "5491199999999",
          status: { read: { "5491177777777": "2026-08-11T12:07:00Z" } },
        }],
      }),
    ),
  );
  const e = published[0] as MessageEvent;
  assertEquals(e.envelope.external_id, externalId("wmw.orig.1"));
  assertEquals(e.status?.state, "read");
  assertEquals("parts" in e, false);
  assertEquals(e.status?.read_at, { "5491177777777": "2026-08-11T12:07:00Z" });
});

Deno.test("a played receipt is the stage past read: a voice note heard, its own stamp", async () => {
  const { handler, published } = harness();
  await handler(post(
    "/whatsapp-web-webhook",
    batch({
      statuses: [{
        external_id: "wmw.orig.1",
        conversation_address: "5491199999999",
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
    const say = (id: string, sender = "5491177777777") =>
      handler(post(
        "/whatsapp-web-webhook",
        batch({
          messages: [textMessage({
            external_id: id,
            conversation_address: "5491177777777",
            sender_address: sender,
          })],
        }),
      ));
    const type = (state: "composing" | "paused", timestamp: string) =>
      handler(post(
        "/whatsapp-web-webhook",
        batch({
          typing: [{
            conversation_address: "5491177777777",
            sender_address: "5491177777777",
            state,
            timestamp,
          }],
        }),
      ));
    const typing = async () =>
      Object.fromEntries(
        (await log.read({ conversation: "5491177777777" }))
          .map((e) => [e.envelope.external_id, e.status?.typing]),
      );
    await say("wmw.t.1");
    await type("composing", "2026-11-16T19:36:00Z");
    assertEquals(await typing(), {
      [externalId("wmw.t.1")]: { "5491177777777": "2026-11-16T19:36:00Z" },
    });
    await say("wmw.t.2", "5491100000000");
    await type("composing", "2026-11-16T19:36:10Z");
    assertEquals(await typing(), {
      [externalId("wmw.t.1")]: {},
      [externalId("wmw.t.2")]: { "5491177777777": "2026-11-16T19:36:10Z" },
    });
    await type("paused", "2026-11-16T19:36:20Z");
    assertEquals((await typing())[externalId("wmw.t.2")], {});
    // a chat with no row yet has nowhere to carry it
    const { handler: bare, published } = harness({ read: () => Promise.resolve([]) });
    await bare(post(
      "/whatsapp-web-webhook",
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
      "/whatsapp-web-webhook",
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
    post("/whatsapp-web-webhook", batch({ messages: [textMessage({ external_id: "wmw.l.1" })] })),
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
      "/whatsapp-web-webhook",
      batch({
        messages: [
          textMessage({ external_id: "wmw.m.1", muted: true }),
          textMessage({ external_id: "wmw.b.1", muted: true, archived: true }),
          textMessage({ external_id: "wmw.l.1" }), // live, unmarked chat — no extra at all
        ],
        edits: [{
          external_id: "wmw.e.1",
          original_message_id: "wmw.m.0",
          conversation_address: "5491199999999",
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

Deno.test("sessions/events: connected moves the row the pairing made, and makes none", async () => {
  const connected = {
    event: "connected",
    organization_id: "org-1",
    address: "5491100000000",
    agent_id: "matias",
  };
  // the pairing has not landed yet: the row is main's to make, with whether the number is
  // kept to its chat with itself, so the bridge's word is taken and left
  const none = fakeStore();
  const early = await harness({ store: none.store }).handler(
    post("/whatsapp-web-management/sessions/events", connected),
  );
  assertEquals(early.status, 200);
  assertEquals(none.upserts, []);

  const { store, upserts } = fakeStore({
    service: "whatsapp",
    address: "5491100000000",
    agentId: "matias",
    extra: { state: "unavailable", self_only: true },
  });
  const res = await harness({ store }).handler(
    post("/whatsapp-web-management/sessions/events", connected),
  );
  assertEquals(res.status, 200);
  assertEquals(upserts.length, 1);
  assertEquals(upserts[0].service, "whatsapp");
  assertEquals(upserts[0].address, "5491100000000");
  assertEquals(upserts[0].agentId, "matias");
  assertEquals(upserts[0].extra?.state, "connected");
  assertEquals("self_only" in (upserts[0].extra ?? {}), false); // the pairing's word stands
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
    post("/whatsapp-web-webhook", batch({ history: true, messages: [self] })),
  );
  assertEquals(old.status, 200);
  assertEquals(published, []);
  const live = await handler(post(
    "/whatsapp-web-webhook",
    batch({
      messages: [textMessage(), self],
      statuses: [{
        external_id: textMessage().external_id,
        conversation_address: "5491199999999",
        status: { read: "2026-08-11T12:01:00Z" },
      }],
      rooms: [{ address: "123-456@g.us", description: "", timestamp: "2026-08-11T12:00:00Z" }],
      typing: [{
        conversation_address: "5491199999999",
        sender_address: "5491199999999",
        state: "composing",
        timestamp: "2026-08-11T12:00:00Z",
      }],
    }),
  ));
  assertEquals(live.status, 200);
  assertEquals(published.map((e) => (e as MessageEvent).envelope.conversation.address), [own]);
});

Deno.test("sessions/events: a drop, a logout and a ban record the map's words, stamped — what the anchor reads", async () => {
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
      post("/whatsapp-web-management/sessions/events", {
        event,
        organization_id: "org-1",
        address: "5491100000000",
      }),
    );
    assertEquals(res.status, 200);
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

Deno.test("sessions/events: an owned number's logout tells its owner once; a shared one's tells nobody", async () => {
  const logout = { event: "logged_out", organization_id: "org-1", address: "5491100000000" };
  const owned = {
    service: "whatsapp",
    address: "5491100000000",
    agentId: "matias",
    extra: { state: "connected" },
  };
  const { store } = fakeStore(owned);
  const { handler, published } = harness({ store, now: () => "2026-11-14T14:02:00.000Z" });
  await handler(post("/whatsapp-web-management/sessions/events", logout));
  assertEquals(published.map((e) => [e.type, e.ts, e.envelope.conversation.address]), [
    ["alarm", "2026-11-14T14:02:00.000Z", "mind@matias"],
  ]);
  assertEquals(published[0].extra, {
    signed_out: { service: "whatsapp", address: "5491100000000" },
  });
  // the row as stored already says it: the word again tells nothing more
  const out = fakeStore({ ...owned, extra: { state: "signed_out" } });
  const again = harness({ store: out.store });
  await again.handler(post("/whatsapp-web-management/sessions/events", logout));
  assertEquals(again.published, []);
  const shared = fakeStore({ ...owned, agentId: undefined });
  const org = harness({ store: shared.store });
  await org.handler(post("/whatsapp-web-management/sessions/events", logout));
  assertEquals(org.published, []);
});

Deno.test("sessions/events: a word the row already says keeps its stamp; an unknown one is taken and left", async () => {
  const row = {
    service: "whatsapp",
    address: "5491100000000",
    extra: { state: "unavailable", unavailable_at: "2026-10-20T00:00:00.000Z" },
  };
  const { store, upserts } = fakeStore(row);
  const { handler } = harness({ store });
  const again = await handler(
    post("/whatsapp-web-management/sessions/events", {
      event: "disconnected",
      organization_id: "org-1",
      address: "5491100000000",
    }),
  );
  assertEquals(again.status, 200);
  assertEquals(upserts[0].extra?.unavailable_at, undefined); // since stays where it was
  const odd = await handler(
    post("/whatsapp-web-management/sessions/events", {
      event: "keepalive_timeout",
      organization_id: "org-1",
      address: "5491100000000",
    }),
  );
  assertEquals(odd.status, 200);
  assertEquals(upserts.length, 1);
});

Deno.test("media route keeps the bytes and answers their uri, named by what they are", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const storage = fileStorage(dir);
    const { handler } = harness({ storage });
    const upload = async (file: File) => {
      const form = new FormData();
      form.set("file", file);
      form.set("organization_address", "5491100000000");
      const res = await handler(
        new Request("http://localhost/whatsapp-web-webhook/media", { method: "POST", body: form }),
      );
      assertEquals(res.status, 200);
      return (await res.json() as { uri: string }).uri;
    };
    const jpeg = await upload(
      new File([new Uint8Array([0xff, 0xd8, 0xff, 1])], "foto.jpg", { type: "image/jpeg" }),
    );
    assert(/^storage:\/\/media\/[0-9a-f]{32}\.jpeg$/.test(jpeg), jpeg);
    assertEquals([...(await storage.get(jpeg.slice(10)))!], [0xff, 0xd8, 0xff, 1]);
    // a part labelled as bare bytes is named by its own: a voice note is an .ogg
    const ogg = await upload(
      new File([new TextEncoder().encode("OggS\0\x02")], "file", {
        type: "application/octet-stream",
      }),
    );
    assert(ogg.endsWith(".ogg"), ogg);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the served ingest needs the bridge token — unset is a refusal to bind", () => {
  assertEquals(bridgeTokenOf(TOKEN), TOKEN);
  assertThrows(() => bridgeTokenOf(undefined), Error, "WA_BRIDGE_TOKEN");
  assertThrows(() => bridgeTokenOf(""), Error, "WA_BRIDGE_TOKEN");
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
      "/whatsapp-web-webhook",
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

Deno.test("the account's own lines keep its name, from the feed or the wire — the window decides (§5)", async () => {
  const account = "5491100000000"; // = organization_address: the account's own side
  const { store, upserts } = fakeStore({ service: "whatsapp", address: account, agentId: "laura" });
  const { handler, published } = harness({ store });
  const feed = batch({
    // the contacts feed carries the account itself, under its public name
    contacts: [
      { address: account, extra: { name: "Dra. Suarez" } },
      { address: "5491177777777", extra: { name: "Ana" } },
    ],
    messages: [
      // a companion-device line: the wire names the account as sender
      textMessage({
        external_id: "wmw.own.1",
        sender_address: account,
        conversation_address: "5491177777777",
      }),
      // the same line with the bridge's own stamp on it — live behaviour, against the
      // contract ("absent on the account's own messages"): what the wire said, which the
      // row keeps
      textMessage({
        external_id: "wmw.own.2",
        sender_address: account,
        sender_name: "Dra. Suarez",
        conversation_address: "5491177777777",
      }),
      textMessage({
        external_id: "wmw.ana.1",
        sender_address: "5491177777777",
        conversation_address: "5491177777777",
      }),
    ],
  });
  await handler(post("/whatsapp-web-webhook", feed));
  await handler(post("/whatsapp-web-webhook", feed)); // the same feed again — a live bridge repeats itself
  // the row keeps the name whichever way it came — the feed fills the blank line, the wire's
  // own stamp stays on the other. It is the ACCOUNT's name, not an author: the log records
  // what it heard, and the window is where an author is decided (§5, render.test.ts)
  const own = published.filter((e) => (e as MessageEvent).envelope.sender?.address === account);
  assertEquals(own.length, 4); // two lines, and a live bridge repeats its batch
  for (const e of own) assertEquals((e as MessageEvent).envelope.sender?.name, "Dra. Suarez");
  // a customer is still named off the feed
  const ana = published.find((e) =>
    (e as MessageEvent).envelope.sender?.address === "5491177777777"
  );
  assertEquals((ana as MessageEvent).envelope.sender?.name, "Ana");
  // the name lands on the connection row instead — once, not per batch
  assertEquals(upserts, [{
    service: "whatsapp",
    address: account,
    extra: { name: "Dra. Suarez" },
  }]);
});

Deno.test("the account's own name on its own message reaches the row and the connection", async () => {
  const account = "5491100000000";
  const { store, upserts } = fakeStore({ service: "whatsapp", address: account, agentId: "laura" });
  const { handler, published } = harness({ store });
  // no contacts feed at all: the courtesy that may not carry the account for hours
  await handler(post(
    "/whatsapp-web-webhook",
    batch({
      messages: [textMessage({
        external_id: "wmw.own.1",
        sender_address: account,
        sender_name: "Dra. Suarez", // the bridge's stamp: the ACCOUNT's own name
        conversation_address: "5491177777777",
      })],
    }),
  ));
  assertEquals((published[0] as MessageEvent).envelope.sender?.name, "Dra. Suarez"); // said
  assertEquals(upserts, [{ // and a fact of the connection, whose row remembers it
    service: "whatsapp",
    address: account,
    extra: { name: "Dra. Suarez" },
  }]);
});

Deno.test("an account the map does not know gets no row written for its name", async () => {
  const { store, upserts } = fakeStore(); // no grant row at all
  const { handler } = harness({ store });
  await handler(
    post(
      "/whatsapp-web-webhook",
      batch({ contacts: [{ address: "5491100000000", extra: { name: "Dra. Suarez" } }] }),
    ),
  );
  assertEquals(upserts, []); // a name is not a grant — the row is the session route's to create
});
