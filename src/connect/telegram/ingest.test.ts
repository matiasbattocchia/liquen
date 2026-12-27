import { assert, assertEquals } from "@std/assert";
import {
  createTelegramIngest,
  followed,
  kindOf,
  roomChange,
  type TelegramIngestDeps,
} from "./ingest.ts";
import { externalId, messageIdOf } from "./wire.ts";
import { fakeWire, FORUM, message, refusal, SELF, SOL, TEAM } from "./testing.ts";
import type { ConnectionRow } from "../../store/connections.ts";
import type { Storage } from "../../store/storage.ts";
import type { Draft, Event, MessageEvent } from "../../types.ts";
import type { TgPeer } from "./wire.ts";

const NOW = "2026-11-13T16:00:00.000Z";

function memoryStorage(): Storage & { kept: Map<string, Uint8Array> } {
  const kept = new Map<string, Uint8Array>();
  return {
    kept,
    put: (key, bytes) => {
      kept.set(key, bytes);
      return Promise.resolve();
    },
    get: (key) => Promise.resolve((kept.get(key) ?? null) as Uint8Array<ArrayBuffer> | null),
    delete: (key) => {
      kept.delete(key);
      return Promise.resolve();
    },
    keys: async function* () {},
  };
}

/** A store's own publish, keeping what it is handed: where an owner hears of a sign-out. */
function keeper(): { publish: TelegramIngestDeps["publish"]; kept: Draft<Event>[] } {
  const kept: Draft<Event>[] = [];
  const publish = ((e: Draft<Event> | Draft<Event>[]) => {
    kept.push(...[e].flat());
    return Promise.resolve(null);
  }) as unknown as TelegramIngestDeps["publish"];
  return { publish, kept };
}

function harness(over: Partial<TelegramIngestDeps> = {}) {
  const published: Draft<MessageEvent>[] = [];
  const wire = fakeWire();
  const ingest = createTelegramIngest({
    wire,
    publish: ((drafts: Draft<MessageEvent>[]) => {
      published.push(...drafts);
      return Promise.resolve(drafts as unknown as Event[]);
    }) as TelegramIngestDeps["publish"],
    now: () => NOW,
    sleep: () => Promise.resolve(),
    ...over,
  });
  return { ingest, published, wire };
}

Deno.test("telegram ingest: kinds come from the chat's type, and a followed channel is no conversation", () => {
  assertEquals(kindOf(SOL), "direct");
  assertEquals(kindOf(TEAM), "group");
  assertEquals(kindOf(FORUM), "group");
  assertEquals(kindOf({ ...FORUM, username: "obra" }), "channel");
  const news: TgPeer = { id: "-1007000", kind: "channel", name: "Noticias" };
  assertEquals(kindOf(news), "broadcast");
  assert(followed(news));
  assert(!followed({ ...news, posts: true }));
});

Deno.test("telegram ingest: an id is scoped by its chat only where the chat numbers its own", () => {
  assertEquals(externalId("700100", "700200", 41), "telegram:700100.41");
  assertEquals(externalId("700100", "-4100", 41), "telegram:700100.41");
  assertEquals(externalId("700100", "-1009000", 41), "telegram:700100.-1009000.41");
  assertEquals(messageIdOf("telegram:700100.-1009000.41"), 41);
  assertEquals(messageIdOf("telegram:700100.41"), 41);
  assertEquals(messageIdOf("telegram:700100.41.deleted"), undefined);
  assertEquals(messageIdOf("telegram:700100.41.edit.1794582300"), undefined);
  assertEquals(messageIdOf("telegram:700100.41.react.700200.👍.1794582300"), undefined);
});

Deno.test("telegram ingest: a direct message maps to one row, named and addressed", async () => {
  const { ingest, published } = harness();
  await ingest.handle({
    type: "message",
    message: message({ text: "hola mundo", entities: [{ type: "bold", offset: 5, length: 5 }] }),
  });
  assertEquals(published, [{
    ts: "2026-11-13T15:00:00.000Z",
    type: "message",
    envelope: {
      service: "telegram",
      connection_address: "700100",
      conversation: { address: "700200", kind: "direct", name: "Sol Ruiz" },
      sender: { address: "700200", name: "Sol Ruiz" },
      external_id: "telegram:700100.41",
    },
    parts: [{ type: "text", kind: "text", text: "hola **mundo**" }],
  }]);
});

Deno.test("telegram ingest: the account's own line names the account; a saved sender is marked; marks ride", async () => {
  const { ingest, published } = harness();
  await ingest.handle({ type: "message", message: message({ out: true, sender: SELF }) });
  assertEquals(published[0].envelope.sender, { address: "700100", name: "Ana Paz" });
  assertEquals(published[0].extra, undefined);
  await ingest.handle({
    type: "message",
    message: message({
      id: 42,
      chat: TEAM,
      sender: { ...SOL, contact: true },
      muted: true,
      archived: true,
    }),
  });
  assertEquals(published[1].extra, { muted: true, archived: true, sender_saved: true });
  assertEquals(published[1].envelope.conversation, {
    address: "-4100",
    kind: "group",
    name: "Equipo",
  });
});

Deno.test("telegram ingest: a reply, a forward and the people a text names ride the payload", async () => {
  const { ingest, published } = harness();
  await ingest.handle({
    type: "message",
    message: message({
      chat: FORUM,
      reply: 30,
      forwarded: true,
      text: "che @Beto mirá",
      entities: [{ type: "mention_name", offset: 4, length: 5, user: "700300" }],
      mentioned: true,
    }),
  });
  assertEquals(published[0].payload, {
    action: "reply",
    ref_external_id: "telegram:700100.-1009000.30",
    mentions: [{ address: "700300", name: "Beto" }, { address: "700100", name: "Ana Paz" }],
  });
  await ingest.handle({ type: "message", message: message({ id: 43, forwarded: true }) });
  assertEquals(published[1].payload, { action: "forward" });
});

Deno.test("telegram ingest: a file is kept and its caption rides the part; one too big is named", async () => {
  const storage = memoryStorage();
  const { ingest, published } = harness({ storage });
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  await ingest.handle({
    type: "message",
    message: message({
      text: "el plano",
      file: {
        kind: "image",
        mime: "image/png",
        name: "plano.png",
        size: png.length,
        bytes: () => Promise.resolve(png),
      },
    }),
  });
  const part = published[0].parts[0];
  assert(part.type === "file");
  assertEquals(part.kind, "image");
  assertEquals(part.text, "el plano");
  assertEquals(part.file.mime_type, "image/png");
  assert(part.file.uri.startsWith("storage://"));
  assertEquals(storage.kept.size, 1);

  let fetched = false;
  await ingest.handle({
    type: "message",
    message: message({
      id: 44,
      text: "la obra",
      file: {
        kind: "video",
        mime: "video/mp4",
        name: "obra.mp4",
        size: 200 * 1024 * 1024,
        bytes: () => {
          fetched = true;
          return Promise.resolve(new Uint8Array());
        },
      },
    }),
  });
  assertEquals(published[1].parts, [
    { type: "text", kind: "text", text: "[obra.mp4: 200 MB, left on Telegram]\nla obra" },
  ]);
  assert(!fetched);
});

Deno.test("telegram ingest: a place, a card and media with no bytes are parts or a named line", async () => {
  const { ingest, published } = harness();
  await ingest.handle({
    type: "message",
    message: message({ text: "", location: { latitude: -32.89, longitude: -68.84 } }),
  });
  assertEquals(published[0].parts, [
    { type: "data", kind: "location", data: { latitude: -32.89, longitude: -68.84 } },
  ]);
  await ingest.handle({
    type: "message",
    message: message({ id: 45, text: "", contact: { name: "Beto Paz", phone: "5492615550103" } }),
  });
  assertEquals(published[1].parts, [{
    type: "data",
    kind: "contacts",
    data: [{ name: { formatted_name: "Beto Paz" }, phones: [{ phone: "5492615550103" }] }],
  }]);
  await ingest.handle({ type: "message", message: message({ id: 46, text: "", other: "poll" }) });
  assertEquals(published[2].parts, [{ type: "text", kind: "text", text: "[poll]" }]);
});

Deno.test("telegram ingest: a followed channel publishes nothing; one the account posts in is a broadcast", async () => {
  const { ingest, published } = harness();
  const news: TgPeer = { id: "-1007000", kind: "channel", name: "Noticias" };
  await ingest.handle({ type: "message", message: message({ chat: news, sender: undefined }) });
  assertEquals(published, []);
  await ingest.handle({
    type: "message",
    message: message({ chat: { ...news, posts: true }, sender: undefined }),
  });
  assertEquals(published[0].envelope.conversation.kind, "broadcast");
  assertEquals(published[0].envelope.sender, undefined);
});

Deno.test("telegram ingest: an edit is its own event at the edit's time, keyed on it", async () => {
  const { ingest, published } = harness();
  await ingest.handle({
    type: "edit",
    message: message({ text: "hola!", edited: "2026-11-13T15:05:00.000Z" }),
  });
  assertEquals(published, [{
    ts: "2026-11-13T15:05:00.000Z",
    type: "message",
    payload: { action: "edit", ref_external_id: "telegram:700100.41" },
    envelope: {
      service: "telegram",
      connection_address: "700100",
      conversation: { address: "700200", kind: "direct", name: "Sol Ruiz" },
      sender: { address: "700200", name: "Sol Ruiz" },
      external_id: "telegram:700100.41.edit.1794582300",
    },
    parts: [{ type: "text", kind: "text", text: "hola!" }],
  }]);
  // an edit with no edit time (a link preview arriving) is no edit
  await ingest.handle({ type: "edit", message: message() });
  assertEquals(published.length, 1);
});

Deno.test("telegram ingest: a delete is the event plus a stamp on the original, its chat remembered", async () => {
  const { ingest, published } = harness();
  await ingest.handle({ type: "message", message: message() });
  await ingest.handle({ type: "delete", ids: [41] });
  const [, event, stamp] = published;
  assertEquals(event.payload, { action: "delete", ref_external_id: "telegram:700100.41" });
  assertEquals(event.envelope.conversation, { address: "700200" });
  assertEquals(event.envelope.external_id, "telegram:700100.41.deleted");
  assertEquals(event.parts, []);
  assertEquals(stamp.envelope.external_id, "telegram:700100.41");
  assertEquals(stamp.status, { state: "deleted", deleted_at: NOW });
  assert(!("parts" in stamp));

  await ingest.handle({ type: "delete", ids: [9], chat: "-1009000" });
  assertEquals(published[3].payload?.ref_external_id, "telegram:700100.-1009000.9");
});

Deno.test("telegram ingest: a read receipt stamps the newest message the other side saw", async () => {
  const { ingest, published } = harness();
  await ingest.handle({ type: "read", chat: "700200", id: 77 });
  assertEquals(published.length, 1);
  assertEquals(published[0].envelope.external_id, "telegram:700100.77");
  assertEquals(published[0].status, { state: "read", read_at: NOW });
  assert(!("parts" in published[0]));
});

Deno.test("telegram ingest: service messages speak the room vocabulary", () => {
  const beto: TgPeer = { id: "700300", kind: "user", name: "Beto" };
  assertEquals(roomChange({ type: "added", members: [beto] }, SOL), {
    joined: [{ address: "700300", name: "Beto" }],
    reason: "added",
  });
  assertEquals(roomChange({ type: "added", members: [SOL] }, SOL), {
    joined: [{ address: "700200", name: "Sol Ruiz" }],
  });
  assertEquals(roomChange({ type: "joined", how: "link" }, SOL), {
    joined: [{ address: "700200", name: "Sol Ruiz" }],
    reason: "link",
  });
  assertEquals(roomChange({ type: "left" }, SOL), {
    left: [{ address: "700200", name: "Sol Ruiz" }],
  });
  assertEquals(roomChange({ type: "removed", member: beto }, SOL), {
    left: [{ address: "700300", name: "Beto" }],
    reason: "removed",
  });
  assertEquals(roomChange({ type: "created", title: "Obra", members: [SOL, beto] }, SOL), {
    state: "created",
    name: "Obra",
    joined: [{ address: "700200", name: "Sol Ruiz" }, { address: "700300", name: "Beto" }],
  });
  assertEquals(roomChange({ type: "title", title: "Obra 2" }, SOL), { name: "Obra 2" });
  assertEquals(roomChange({ type: "photo", photo: "removed" }, SOL), { picture: "removed" });
  assertEquals(roomChange({ type: "timer", seconds: 86400 }, SOL), {
    settings: { disappearing: 86400 },
  });
  assertEquals(roomChange({ type: "call", state: "missed", kind: "video" }, SOL), {
    call: { state: "missed", kind: "video" },
  });
  assertEquals(roomChange({ type: "moved", to: "-1009000" }, SOL), {
    moved: { to: "-1009000" },
  });
  assertEquals(roomChange({ type: "topic", title: "Planos", state: "created" }, SOL), {
    changed: ["topic created Planos"],
  });
  assertEquals(roomChange({ type: "other", name: "theme_changed" }, SOL), {
    changed: ["theme_changed"],
  });
});

Deno.test("telegram ingest: a room line is one room part from whoever made the change; a pin points", async () => {
  const { ingest, published } = harness();
  await ingest.handle({
    type: "message",
    message: message({
      id: 50,
      chat: TEAM,
      text: "",
      action: { type: "title", title: "Equipo A" },
    }),
  });
  assertEquals(published[0].parts, [{ type: "data", kind: "room", data: { name: "Equipo A" } }]);
  assertEquals(published[0].envelope.sender, { address: "700200", name: "Sol Ruiz" });
  assertEquals(published[0].envelope.external_id, "telegram:700100.50");
  await ingest.handle({
    type: "message",
    message: message({ id: 51, chat: TEAM, text: "", action: { type: "pinned", id: 41 } }),
  });
  assertEquals(published[1].parts, [{ type: "data", kind: "room", data: { pinned: true } }]);
  assertEquals(published[1].payload, { ref_external_id: "telegram:700100.41" });
});

Deno.test("telegram ingest: the classifier stamps a member by their own account, or their declared phone", async () => {
  const rows: Record<string, ConnectionRow> = {
    "700200": { service: "telegram", address: "700200", agentId: "sol" },
  };
  const store = {
    connection: (_s: string, address: string) => Promise.resolve(rows[address] ?? null),
    connections: () => Promise.resolve(Object.values(rows)),
    upsertConnections: () => Promise.resolve(),
    publish: keeper().publish,
    agents: () =>
      Promise.resolve([
        { agentId: "beto", phone: "+54 9 261 555-0103" },
      ]) as ReturnType<NonNullable<NonNullable<TelegramIngestDeps["store"]>["agents"]>>,
  };
  const { ingest, published } = harness({ store });
  await ingest.handle({ type: "message", message: message() });
  assertEquals(published[0].agent, { id: "sol" });
  await ingest.handle({
    type: "message",
    message: message({
      id: 60,
      sender: { id: "700300", kind: "user", name: "Beto", phone: "5492615550103" },
    }),
  });
  assertEquals(published[1].agent, { id: "beto" });
  await ingest.handle({
    type: "message",
    message: message({ id: 61, sender: { id: "700400", kind: "user", name: "Otro" } }),
  });
  assertEquals(published[2].agent, undefined);
});

Deno.test("telegram ingest: a member's DM with an owned account is recorded before its line lands", async () => {
  const BETO: TgPeer = { id: "700300", kind: "user", name: "Beto", phone: "5492615550103" };
  const rows: Record<string, ConnectionRow> = {
    "700100": { service: "telegram", address: "700100", agentId: "ana" },
    "700200": { service: "telegram", address: "700200", agentId: "sol" },
  };
  const order: string[] = [];
  const upserts: Partial<ConnectionRow>[] = [];
  const store = {
    connection: (_s: string, address: string) => Promise.resolve(rows[address] ?? null),
    connections: () => Promise.resolve(Object.values(rows)),
    upsertConnections: (patch: Partial<ConnectionRow>[]) => {
      order.push("record");
      upserts.push(...patch);
      const row = rows[patch[0].address!];
      row.extra = {
        ...row.extra,
        mirrors: {
          dms: {
            ...(row.extra?.mirrors as { dms?: object })?.dms,
            ...(patch[0].extra?.mirrors as { dms: object }).dms,
          },
        },
      };
      return Promise.resolve();
    },
    agents: () =>
      Promise.resolve([
        { agentId: "beto", phone: "+54 9 261 555-0103" },
      ]) as ReturnType<NonNullable<NonNullable<TelegramIngestDeps["store"]>["agents"]>>,
  } as unknown as NonNullable<TelegramIngestDeps["store"]>;
  const published: Draft<MessageEvent>[] = [];
  const ingest = createTelegramIngest({
    wire: fakeWire(),
    store,
    publish: ((drafts: Draft<MessageEvent>[]) => {
      order.push("publish");
      published.push(...drafts);
      return Promise.resolve(drafts as unknown as Event[]);
    }) as TelegramIngestDeps["publish"],
    now: () => NOW,
    sleep: () => Promise.resolve(),
  });

  // Sol, by her own account, and Beto, by his declared phone
  await ingest.handle({ type: "message", message: message() });
  await ingest.handle({ type: "message", message: message({ id: 42, chat: BETO, sender: BETO }) });
  assertEquals(upserts, [
    { service: "telegram", address: "700100", extra: { mirrors: { dms: { sol: "700200" } } } },
    { service: "telegram", address: "700100", extra: { mirrors: { dms: { beto: "700300" } } } },
  ]);
  assertEquals(order, ["record", "publish", "record", "publish"]);

  // once recorded, a chat is not written again; the account's own line and a stranger's
  // record nothing
  await ingest.handle({ type: "message", message: message({ id: 43 }) });
  await ingest.handle({
    type: "message",
    message: message({ id: 44, sender: SELF, out: true }),
  });
  const ZOE: TgPeer = { id: "700500", kind: "user", name: "Zoe" };
  await ingest.handle({ type: "message", message: message({ id: 45, chat: ZOE, sender: ZOE }) });
  // a member in a group is no DM
  await ingest.handle({ type: "message", message: message({ id: 46, chat: TEAM }) });
  assertEquals(upserts.length, 2);
});

Deno.test("telegram ingest: a shared account records no DM", async () => {
  const rows: Record<string, ConnectionRow> = {
    "700100": { service: "telegram", address: "700100" },
    "700200": { service: "telegram", address: "700200", agentId: "sol" },
  };
  let upserts = 0;
  const store = {
    connection: (_s: string, address: string) => Promise.resolve(rows[address] ?? null),
    connections: () => Promise.resolve(Object.values(rows)),
    upsertConnections: () => {
      upserts++;
      return Promise.resolve();
    },
    publish: keeper().publish,
  };
  const { ingest, published } = harness({ store });
  await ingest.handle({ type: "message", message: message() });
  assertEquals(published[0].agent, { id: "sol" });
  assertEquals(upserts, 0);
});

Deno.test("telegram ingest: a stranger's about rides their first line in each conversation", async () => {
  const waits: number[] = [];
  const bios = {
    of: (_user: string, waitMs = 0) => {
      waits.push(waitMs);
      return Promise.resolve<string | undefined>("Arquitecta. Obras en Mendoza.");
    },
    stop: () => {},
  };
  const { ingest, published } = harness({ bios });
  await ingest.handle({ type: "message", message: message() });
  await ingest.handle({ type: "message", message: message({ id: 42 }) });
  await ingest.handle({ type: "message", message: message({ id: 43, chat: TEAM }) });
  assertEquals(published[0].extra, { sender_about: "Arquitecta. Obras en Mendoza." });
  assertEquals(published[1].extra, undefined);
  assertEquals(published[2].extra, { sender_about: "Arquitecta. Obras en Mendoza." });
  // a direct chat's first line waits for the read; a group's does not
  assert(waits[0] > 0);
  assertEquals(waits[1], 0);
});

Deno.test("telegram ingest: nobody's about is read for a contact, a bot, a stub, the account or a public room", async () => {
  const asked: string[] = [];
  const bios = {
    of: (user: string) => {
      asked.push(user);
      return Promise.resolve<string | undefined>("x");
    },
    stop: () => {},
  };
  const { ingest } = harness({ bios });
  const from = (sender: TgPeer, over = {}) =>
    ingest.handle({ type: "message", message: message({ sender, ...over }) });
  await from({ ...SOL, contact: true });
  await from({ ...SOL, bot: true });
  await from({ ...SOL, min: true });
  await from(SELF, { out: true });
  await from(SOL, { chat: { ...FORUM, username: "obra" } });
  assertEquals(asked, []);
  // an about still unread leaves the line as it is, and the next line asks again
  const pending = {
    of: (user: string) => {
      asked.push(user);
      return Promise.resolve<string | undefined>(undefined);
    },
    stop: () => {},
  };
  const later = harness({ bios: pending });
  await later.ingest.handle({ type: "message", message: message() });
  await later.ingest.handle({ type: "message", message: message({ id: 42 }) });
  assertEquals(asked, ["700200", "700200"]);
  assertEquals(later.published[0].extra, undefined);
});

Deno.test("telegram ingest: a gap is read from the room's newest row on, and a room never heard is left", async () => {
  const stored = [
    { envelope: { external_id: "telegram:700100.-1009000.90" } },
    { envelope: { external_id: "telegram:700100.-1009000.95.edit.1794582300" } },
    { envelope: { external_id: "telegram:700100.-1009000.93" } },
    { envelope: { external_id: "telegram:700100.-1009000.91.react.700200.👍.1794582300" } },
  ] as unknown as Event[];
  const wire = fakeWire({
    history: (chat: string, since: number) =>
      Promise.resolve([
        message({ id: since + 1, chat: FORUM, text: "uno" }),
        message({ id: since + 2, chat: FORUM, text: "dos", edited: "2026-11-13T15:05:00.000Z" }),
      ].filter(() => chat === FORUM.id)),
  });
  const { ingest, published } = harness({
    wire,
    read: (q) =>
      Promise.resolve(
        q?.conversation === FORUM.id ? stored.filter(q.filter ?? (() => true)) : [],
      ),
  });
  await ingest.handle({ type: "gap", chat: FORUM.id });
  assertEquals(wire.calls.at(-1), { op: "history", args: ["-1009000", 93] });
  assertEquals(published.map((d) => d.envelope.external_id), [
    "telegram:700100.-1009000.94",
    "telegram:700100.-1009000.95",
    "telegram:700100.-1009000.95.edit.1794582300",
  ]);
  await ingest.handle({ type: "gap", chat: "-1008000" });
  assertEquals(published.length, 3);
});

Deno.test("telegram ingest: a publish that fails is tried again until it lands", async () => {
  let tries = 0;
  const errors: string[] = [];
  const { ingest } = harness({
    publish: (() => {
      if (++tries < 3) return Promise.reject(new Error("database is locked"));
      return Promise.resolve([]);
    }) as unknown as TelegramIngestDeps["publish"],
    onError: (what) => errors.push(what),
  });
  await ingest.handle({ type: "message", message: message() });
  assertEquals(tries, 3);
  assertEquals(errors, ["publishing", "publishing"]);
});

/** A store that is away for its first `away` asks, then holds the account's row and Sol's. */
function flakyStore(away: number) {
  const rows: Record<string, ConnectionRow> = {
    "700100": { service: "telegram", address: "700100", agentId: "ana" },
    "700200": { service: "telegram", address: "700200", agentId: "sol" },
  };
  const upserts: ConnectionRow[] = [];
  let asks = 0;
  const ask = <T>(answer: () => T): Promise<T> =>
    ++asks <= away
      ? Promise.reject(new Error("connection refused"))
      : Promise.resolve().then(answer);
  return {
    upserts,
    ask,
    connection: (_s: string, address: string) => ask(() => rows[address] ?? null),
    connections: () => ask(() => Object.values(rows)),
    upsertConnections: (more: ConnectionRow[]) =>
      ask(() => {
        upserts.push(...more);
      }),
    publish: keeper().publish,
  };
}

Deno.test("telegram ingest: a line waits for a log that is away, and lands as its sender's", async () => {
  // longer than a step that fails on its own is given
  const store = flakyStore(500);
  const { ingest, published } = harness({ store });
  await ingest.handle({ type: "message", message: message() });
  assertEquals(published.map((d) => d.agent), [{ id: "sol" }]);
});

Deno.test("telegram ingest: a delete, a reaction, a gap and the session's state wait for the log as a line does", async () => {
  const row = {
    envelope: {
      external_id: "telegram:700100.-1009000.90",
      conversation: { address: "-1009000/45" },
    },
  } as Event;
  const flaky = () => {
    const store = flakyStore(30);
    const wire = fakeWire({
      history: (_chat: string, since: number) =>
        Promise.resolve([message({ id: since + 1, chat: FORUM })]),
    });
    return { store, ...harness({ store, wire, read: () => store.ask(() => [row]) }) };
  };
  const deleted = flaky();
  await deleted.ingest.handle({ type: "delete", ids: [90], chat: FORUM.id });
  assertEquals(deleted.published[0].envelope.conversation.address, "-1009000/45");
  const reacted = flaky();
  await reacted.ingest.handle({
    type: "reactions",
    chat: TEAM,
    id: 41,
    reactions: [{ by: SOL, emoji: "👍", date: NOW }],
  });
  assertEquals(reacted.published.map((d) => d.payload?.action), ["add"]);
  const missed = flaky();
  await missed.ingest.handle({ type: "gap", chat: FORUM.id });
  assertEquals(missed.published.map((d) => d.envelope.external_id), [
    "telegram:700100.-1009000.91",
  ]);
  const state = flaky();
  await state.ingest.handle({ type: "state", state: "unavailable" });
  assertEquals(state.store.upserts.map((r) => r.extra?.state), ["unavailable"]);
});

Deno.test("telegram ingest: a stop cuts a wait short, and what waited is let go", async () => {
  let waiting = () => {};
  const reached = new Promise<void>((r) => waiting = r);
  const { ingest, published } = harness({
    store: flakyStore(Infinity),
    sleep: () => {
      waiting();
      return new Promise(() => {});
    },
  });
  const handled = ingest.handle({ type: "message", message: message() });
  await reached;
  ingest.stop();
  await handled;
  assertEquals(published, []);
});

Deno.test("telegram ingest: a gap Telegram makes wait is read after the wait, a forum's topics too", async () => {
  const flooded = new Set<string>();
  const afterAWait = <T>(read: string, answer: T) => {
    if (flooded.has(read)) return Promise.resolve(answer);
    flooded.add(read);
    return Promise.reject(refusal(420, "FLOOD_WAIT_40"));
  };
  const waits: number[] = [];
  const { ingest, published } = harness({
    wire: fakeWire({
      topics: () => afterAWait("topics", [45]),
      history: (_chat: string, since: number) =>
        afterAWait("history", [message({ id: since + 1, chat: FORUM })]),
    }),
    read: (q) =>
      Promise.resolve(
        q?.conversation === "-1009000/45"
          ? [{ envelope: { external_id: "telegram:700100.-1009000.90" } } as Event]
          : [],
      ),
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  });
  await ingest.handle({ type: "gap", chat: FORUM.id });
  assertEquals(published.map((d) => d.envelope.external_id), ["telegram:700100.-1009000.91"]);
  assertEquals(waits, [40_000, 40_000]);
});

Deno.test("telegram ingest: a file is fetched again until it comes, and kept once; one refused is named at once", async () => {
  const storage = memoryStorage();
  const put = storage.put;
  let puts = 0;
  storage.put = (key, bytes, ...rest) =>
    ++puts < 3 ? Promise.reject(new Error("503 from the bucket")) : put(key, bytes, ...rest);
  const errors: string[] = [];
  const { ingest, published } = harness({ storage, onError: (what) => errors.push(what) });
  let fetches = 0;
  const photo = (id: number, bytes: () => Promise<Uint8Array>) =>
    message({ id, text: "mirá", file: { kind: "image", mime: "image/jpeg", bytes } });
  await ingest.handle({
    type: "message",
    message: photo(
      41,
      () =>
        ++fetches < 3
          ? Promise.reject(new Error("the connection timed out"))
          : Promise.resolve(new Uint8Array([1, 2])),
    ),
  });
  assertEquals(published[0].parts.map((p) => p.type), ["file"]);
  assertEquals([fetches, puts, storage.kept.size], [3, 3, 1]);
  assertEquals(errors, Array(4).fill("fetching image"));

  let asks = 0;
  await ingest.handle({
    type: "message",
    message: photo(42, () => {
      asks++;
      return Promise.reject(refusal(400, "FILE_REFERENCE_EXPIRED"));
    }),
  });
  assertEquals(asks, 1);
  assertEquals(published[1].parts, [
    { type: "text", kind: "text", text: "[image: could not be fetched]\nmirá" },
  ]);
});

Deno.test("telegram ingest: a refusal for an account whose row was removed is final", async () => {
  let tries = 0;
  const live: ConnectionRow[] = [];
  const { ingest } = harness({
    publish: (() => {
      tries++;
      return Promise.reject(new Error("connection not registered: telegram:700100"));
    }) as unknown as TelegramIngestDeps["publish"],
    store: {
      connection: () => Promise.resolve(null),
      connections: () => Promise.resolve(live),
      upsertConnections: () => Promise.resolve(),
      publish: keeper().publish,
    },
  });
  await ingest.handle({ type: "message", message: message() });
  assertEquals(tries, 1);
});

Deno.test("telegram ingest: a message's reactions become adds and removes against the log", async () => {
  const stood = {
    id: "0190a",
    ts: "2026-11-13T15:00:00.000Z",
    type: "message",
    payload: { action: "add", ref_external_id: "telegram:700100.41" },
    envelope: {
      service: "telegram",
      connection_address: "700100",
      conversation: { address: "700200" },
      sender: { address: "700200", name: "Sol Ruiz" },
      external_id: "telegram:700100.41.react.700200.❤️.1794580000",
    },
    parts: [{ type: "data", kind: "reaction", data: { name: "❤️", unicode: "❤️" } }],
  } as unknown as Event;
  const { ingest, published } = harness({
    read: (q) => Promise.resolve([stood].filter((e) => !q?.filter || q.filter(e))),
  });
  await ingest.handle({
    type: "reactions",
    chat: SOL,
    id: 41,
    reactions: [{ by: SOL, emoji: "👍", date: "2026-11-13T15:05:00.000Z" }],
  });
  assertEquals(published.map((d) => [d.payload?.action, d.envelope.external_id]), [
    ["add", "telegram:700100.41.react.700200.👍.1794582300"],
    ["remove", "telegram:700100.41.react.700200.❤️.1794580000.removed"],
  ]);
  assertEquals(published[0].envelope.conversation, {
    address: "700200",
    kind: "direct",
    name: "Sol Ruiz",
  });
  // a followed channel's reactions are nobody's lines
  await ingest.handle({
    type: "reactions",
    chat: { id: "-1007000", kind: "channel", name: "Noticias" },
    id: 9,
    reactions: [{ by: SOL, emoji: "👍", date: NOW }],
  });
  assertEquals(published.length, 2);
});

Deno.test("telegram ingest: a reaction and a delete in a muted or archived chat are silenced as its messages are", async () => {
  const views: Record<string, { muted?: boolean; archived?: boolean }> = {
    "-4100": { muted: true },
    "-1009000": { archived: true },
  };
  const { ingest, published } = harness({
    wire: fakeWire({ view: (chat: string) => views[chat] ?? {} }),
    read: () => Promise.resolve([]),
  });
  await ingest.handle({
    type: "reactions",
    chat: TEAM,
    id: 41,
    reactions: [{ by: SOL, emoji: "👍", date: NOW }],
  });
  assertEquals(published[0].extra, { muted: true });
  await ingest.handle({ type: "delete", ids: [9], chat: "-1009000" });
  assertEquals(published[1].extra, { archived: true });
  // a chat the app holds plainly marks nothing
  await ingest.handle({
    type: "reactions",
    chat: SOL,
    id: 42,
    reactions: [{ by: SOL, emoji: "👍", date: NOW }],
  });
  assertEquals(published[3].extra, undefined);
});

const FORUMS: TgPeer = { ...FORUM, forum: true, members: 340, admin: false };

Deno.test("telegram ingest: a forum's line sits in its topic, named by it, in the forum's community", async () => {
  const { ingest, published } = harness();
  await ingest.handle({
    type: "message",
    message: message({ id: 77, chat: FORUMS, topic: { id: 45, title: "Ventas" } }),
  });
  const [line] = published;
  assertEquals(line.envelope.conversation, {
    address: "-1009000/45",
    kind: "group",
    name: "Ventas",
    members: 340,
    admin: false,
  });
  assertEquals(line.extra?.community, "Obra");
  // a line's identity is its supergroup's numbering, whatever topic it sits in
  assertEquals(line.envelope.external_id, "telegram:700100.-1009000.77");
  // General takes a line that names no topic of its own; a group that is no forum keeps
  // its own address and names no community
  await ingest.handle({
    type: "message",
    message: message({ id: 78, chat: FORUMS, topic: { id: 1, title: "General" } }),
  });
  assertEquals(published[1].envelope.conversation.address, "-1009000/1");
  await ingest.handle({
    type: "message",
    message: message({ id: 79, chat: { ...TEAM, members: 12, admin: true } }),
  });
  assertEquals(published[2].envelope.conversation, {
    address: "-4100",
    kind: "group",
    name: "Equipo",
    members: 12,
    admin: true,
  });
  assertEquals(published[2].extra, undefined);
});

Deno.test("telegram ingest: a supergroup's delete takes the conversation and the quiet of the line it deletes", async () => {
  const row = {
    envelope: { conversation: { address: "-1009000/45" } },
    extra: { crowded: true },
  } as unknown as Event;
  const { ingest, published } = harness({
    read: (q) => Promise.resolve(q?.externalId === "telegram:700100.-1009000.77" ? [row] : []),
  });
  await ingest.handle({ type: "delete", ids: [77], chat: "-1009000" });
  assertEquals(published[0].envelope.conversation, { address: "-1009000/45" });
  assertEquals(published[0].extra, { crowded: true });
  // a line the log never held is the chat's own
  await ingest.handle({ type: "delete", ids: [78], chat: "-1009000" });
  assertEquals(published[2].envelope.conversation, { address: "-1009000" });
});

Deno.test("telegram ingest: a reaction in a forum topic is that topic's line", async () => {
  const { ingest, published } = harness({ read: () => Promise.resolve([]) });
  await ingest.handle({
    type: "reactions",
    chat: FORUMS,
    topic: { id: 45, title: "Ventas" },
    id: 77,
    reactions: [{ by: SOL, emoji: "👍", date: NOW }],
  });
  assertEquals(published[0].envelope.conversation.address, "-1009000/45");
  assertEquals(published[0].extra, { community: "Obra" });
});

Deno.test("telegram ingest: after a sign-in, a line dated before it is history, its file named and its stranger unread", async () => {
  let fetched = 0;
  const bios = {
    of: () => Promise.resolve("Arquitecta."),
    stop: () => {},
  };
  const file = {
    kind: "image" as const,
    mime: "image/jpeg",
    name: "obra.jpg",
    bytes: () => {
      fetched++;
      return Promise.resolve(new Uint8Array([1]));
    },
  };
  const { ingest, published } = harness({
    signedIn: "2026-11-14T10:00:00.000Z",
    bios,
    storage: memoryStorage(),
  });
  await ingest.handle({
    type: "message",
    message: message({ id: 41, date: "2026-11-01T09:00:00.000Z", text: "vieja", file }),
  });
  assertEquals(published[0].extra, { backfill: true });
  assertEquals(published[0].parts, [{
    type: "text",
    kind: "text",
    text: "[obra.jpg: left on Telegram]\nvieja",
  }]);
  assertEquals(fetched, 0);
  await ingest.handle({
    type: "message",
    message: message({ id: 42, date: "2026-11-14T10:05:00.000Z", text: "nueva" }),
  });
  assertEquals(published[1].extra?.backfill, undefined);
  // an edit is history by when it was made, not by the message it edits
  await ingest.handle({
    type: "edit",
    message: message({
      id: 41,
      date: "2026-11-01T09:00:00.000Z",
      edited: "2026-11-14T10:06:00.000Z",
      text: "editada",
    }),
  });
  assertEquals(published[2].extra?.backfill, undefined);
});

Deno.test("telegram ingest: an opening that only resumes stamps no history", async () => {
  const { ingest, published } = harness();
  await ingest.handle({
    type: "message",
    message: message({ date: "2020-01-01T00:00:00.000Z" }),
  });
  assertEquals(published[0].extra?.backfill, undefined);
  assertEquals(await ingest.backfill("2019-01-01T00:00:00.000Z"), true);
});

Deno.test("telegram ingest: the import reads every chat but the followed, keeps what predates the sign-in, and sits out a flood", async () => {
  const news: TgPeer = { id: "-1007000", kind: "channel", name: "Noticias" };
  let tries = 0;
  const waits: number[] = [];
  const wire = fakeWire({
    dialogs: () => Promise.resolve([SOL, news, TEAM]),
    since: (chat: string) => {
      if (chat === TEAM.id && tries++ === 0) {
        return Promise.reject(refusal(420, "FLOOD_WAIT_17"));
      }
      return Promise.resolve([
        message({ id: 1, chat: chat === SOL.id ? SOL : TEAM, date: "2026-10-01T00:00:00.000Z" }),
        message({ id: 2, chat: chat === SOL.id ? SOL : TEAM, date: "2026-11-14T11:00:00.000Z" }),
      ]);
    },
  });
  const { ingest, published } = harness({
    wire,
    signedIn: "2026-11-14T10:00:00.000Z",
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  });
  assertEquals(await ingest.backfill("2026-09-15T10:00:00.000Z"), true);
  assertEquals(
    wire.calls.filter((c) => c.op === "since").map((c) => c.args[0]),
    [SOL.id, TEAM.id, TEAM.id],
  );
  assertEquals(waits, [17_000]);
  assertEquals(published.map((d) => [d.envelope.conversation.address, d.extra?.backfill]), [
    ["700200", true],
    ["-4100", true],
  ]);
});

Deno.test("telegram ingest: a forum's gap is read from the newest line across its topics", async () => {
  const rows: Record<string, Event[]> = {
    "-1009000/45": [{ envelope: { external_id: "telegram:700100.-1009000.90" } } as Event],
    "-1009000/1": [{ envelope: { external_id: "telegram:700100.-1009000.60" } } as Event],
  };
  const wire = fakeWire({ topics: () => Promise.resolve([1, 45]) });
  const { ingest } = harness({
    wire,
    read: (q) =>
      Promise.resolve((rows[q?.conversation ?? ""] ?? []).filter((e) => !q?.filter || q.filter(e))),
  });
  await ingest.handle({ type: "gap", chat: "-1009000" });
  assertEquals(wire.calls.find((c) => c.op === "history")?.args, ["-1009000", 90]);
});

Deno.test("telegram ingest: the session's state lands on the account's row", async () => {
  const upserts: ConnectionRow[] = [];
  const row: ConnectionRow = {
    service: "telegram",
    address: "700100",
    agentId: "sol",
    extra: { state: "connected" },
  };
  const told = keeper();
  const { ingest, published } = harness({
    store: {
      connection: () => Promise.resolve(row),
      connections: () => Promise.resolve([row]),
      upsertConnections: (rows) => {
        upserts.push(...rows);
        return Promise.resolve();
      },
      publish: told.publish,
    },
  });
  await ingest.handle({ type: "state", state: "connected" });
  assertEquals(upserts, []);
  await ingest.handle({ type: "state", state: "signed_out", error: "SESSION_REVOKED" });
  assertEquals(upserts[0].extra, {
    state: "signed_out",
    signed_out_at: NOW,
    error: "SESSION_REVOKED",
  });
  // the owner hears it in their mind, through the store and not the wire's marked publish
  assertEquals(told.kept.map((e) => [e.type, e.envelope.conversation.address]), [
    ["alarm", "mind@sol"],
  ]);
  assertEquals(published, []);
});

/** The account kept to its Saved Messages, owned by ana, with lu a member by her phone. */
function selfOnly(over: Partial<TelegramIngestDeps> = {}) {
  const row: ConnectionRow = {
    service: "telegram",
    address: SELF.id,
    agentId: "ana",
    extra: { mirrors: { self: SELF.id }, self_only: true },
  };
  return harness({
    store: {
      connection: (_service, address) => Promise.resolve(address === SELF.id ? row : null),
      connections: () => Promise.resolve([row]),
      upsertConnections: () => Promise.resolve(),
      publish: keeper().publish,
      agents: () =>
        Promise.resolve([
          { agentId: "ana", mind: "mind@ana" },
          { agentId: "lu", mind: "mind@lu", phone: "+54 9 261 555-0300" },
        ]),
    },
    ...over,
  });
}

const LU: TgPeer = { id: "700300", kind: "user", name: "Lu", phone: "5492615550300" };

Deno.test("telegram ingest: a self-only account hears its Saved Messages and maps nothing else, a member's DM included", async () => {
  let fetched = 0;
  const asked: string[] = [];
  const file = {
    kind: "image" as const,
    mime: "image/jpeg",
    name: "obra.jpg",
    bytes: () => {
      fetched++;
      return Promise.resolve(new Uint8Array([1]));
    },
  };
  const { ingest, published } = selfOnly({
    storage: memoryStorage(),
    bios: {
      of: (user: string) => {
        asked.push(user);
        return Promise.resolve<string | undefined>("Arquitecta.");
      },
      stop: () => {},
    },
  });
  await ingest.handle({ type: "message", message: message({ id: 1, file }) }); // a stranger
  await ingest.handle({ type: "message", message: message({ id: 2, chat: TEAM, file }) });
  await ingest.handle({ type: "message", message: message({ id: 4, chat: LU, sender: LU, file }) });
  await ingest.handle({
    type: "edit",
    message: message({ id: 1, edited: "2026-11-13T15:05:00.000Z", text: "editada" }),
  });
  await ingest.handle({
    type: "reactions",
    chat: TEAM,
    id: 2,
    reactions: [{ by: SOL, emoji: "👍", date: NOW }],
  });
  assertEquals([published, fetched, asked], [[], 0, []]);

  await ingest.handle({
    type: "message",
    message: message({ id: 3, chat: SELF, sender: SELF, out: true, text: "nota" }),
  });
  assertEquals(published.map((d) => d.envelope.conversation.address), [SELF.id]);
});

Deno.test("telegram ingest: a self-only account imports no history, and says the import is whole", async () => {
  const wire = fakeWire({ dialogs: () => Promise.resolve([SOL, TEAM, SELF, LU]) });
  const { ingest, published } = selfOnly({ wire, signedIn: "2026-11-14T10:00:00.000Z" });
  assertEquals(await ingest.backfill("2026-09-15T10:00:00.000Z"), true);
  assertEquals(wire.calls.filter((c) => c.op === "dialogs" || c.op === "since"), []);
  assertEquals(published, []);
});
