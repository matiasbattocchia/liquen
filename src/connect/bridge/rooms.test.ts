import { assertEquals, assertRejects } from "@std/assert";
import { BRIDGES } from "../bridges.ts";
import { DispatchError } from "../errors.ts";
import { Unsupported } from "./call.ts";
import { bridgeRooms } from "./rooms.ts";
import { CAN, fakeBridge, refusal } from "./testing.ts";

const [WHATSAPP, TELEGRAM] = BRIDGES;
const OWN = "5491100000000";
const GROUP = "120363001234567890@g.us";
const AT = `/sessions/${OWN}@acme`;
const actor = { connection: OWN, agent: "ana" };

Deno.test("rooms: open — one person unnamed is their own chat, at the address their lines come under", async () => {
  const { calls, reach } = fakeBridge({
    [`GET ${AT}/people/5492605550107`]: {
      address: "5492605550107",
      on_platform: true,
      name: "Vivian",
    },
    [`GET ${AT}/people/@nadie`]: refusal(404, "unknown_peer"),
  });
  const port = bridgeRooms(WHATSAPP, reach);
  assertEquals(
    await port.open!({ ...actor, members: ["5492605550107", OWN], kind: "direct" }),
    { address: "5492605550107", kind: "direct", name: "Vivian" },
  );
  assertEquals(calls.map((c) => c.method), ["GET"]);
  const nobody = await assertRejects(
    () => port.open!({ ...actor, members: ["@nadie"], kind: "direct" }),
    DispatchError,
    "nobody on WhatsApp answers at @nadie",
  );
  assertEquals(nobody.code, 404);
});

Deno.test("rooms: direct — the chat of whoever an address is, asked and never opened; none where nobody answers", async () => {
  const vivi = { address: "800", on_platform: true, name: "Vivi" };
  for (const kind of BRIDGES) {
    const { calls, reach } = fakeBridge({
      [`GET ${AT}/people/@vivi_costa`]: vivi,
      [`GET ${AT}/people/5492605550107`]: refusal(404, "unknown_peer"),
      [`GET ${AT}/people/+5492605550107`]: vivi,
      [`GET ${AT}/people/@nadie`]: refusal(404, "unknown_peer"),
      [`GET ${AT}/people/${GROUP}`]: refusal(400, "bad_request", "it is no person"),
      [`GET ${AT}/people/@luego`]: refusal(503, "not_connected", "the line is down"),
    });
    const direct = (member: string) => bridgeRooms(kind, reach).direct!({ ...actor, member });
    assertEquals(await direct("@vivi_costa"), "800");
    assertEquals(await direct("5492605550107"), "800");
    assertEquals(await direct("@nadie"), undefined);
    assertEquals(await direct(GROUP), undefined);
    // what keeps the question from being asked is no answer to it
    await assertRejects(() => direct("@luego"), DispatchError, "the line is down");
    assertEquals(new Set(calls.map((c) => c.method)), new Set(["GET"]));
  }
});

Deno.test("rooms: open — a bare list of two, and a `#channel`, are refused with the way in", async () => {
  const { calls, reach } = fakeBridge();
  for (const kind of BRIDGES) {
    const port = bridgeRooms(kind, reach);
    const list = await assertRejects(
      () => port.open!({ ...actor, members: ["5491", "5492"], kind: "direct" }),
      DispatchError,
      "name it with `subject`",
    );
    assertEquals(list.code, 400);
    const channel = await assertRejects(
      () => port.open!({ ...actor, members: ["5491"], name: "ops", kind: "channel" }),
      DispatchError,
      `only a group is opened on ${kind.label}`,
    );
    assertEquals(channel.code, 400);
  }
  assertEquals(calls, []);
});

Deno.test("rooms: open — a named list makes a group on the session, named as the bridge answers", async () => {
  const { calls, reach } = fakeBridge({
    [`POST ${AT}/chats`]: {
      address: GROUP,
      name: "Q3 launch",
      members: [{ address: OWN, admin: true }, { address: "5491" }],
    },
  });
  assertEquals(
    await bridgeRooms(WHATSAPP, reach).open!({
      ...actor,
      members: ["5491", "5492"],
      name: "Q3 launch",
      kind: "group",
    }),
    { address: GROUP, kind: "group", name: "Q3 launch" },
  );
  assertEquals(calls[0].body, { name: "Q3 launch", members: ["5491", "5492"] });
});

Deno.test("rooms: members — every page of the roster, named where the bridge names them", async () => {
  const pages: Record<string, unknown> = {
    "": { members: [{ address: OWN, name: "Ana", admin: true }], next_cursor: "p2" },
    p2: { members: [{ address: "5491" }], next_cursor: null },
  };
  const { reach } = fakeBridge({
    [`GET ${AT}/chats/${GROUP}/members`]: ({ query }: { query: Record<string, string> }) =>
      pages[query.cursor],
  });
  assertEquals(await bridgeRooms(WHATSAPP, reach).members!({ ...actor, conversation: GROUP }), [
    { address: OWN, name: "Ana" },
    { address: "5491" },
  ]);
});

Deno.test("rooms: add, remove, rename and leave are one call each on the chat", async () => {
  const { calls, reach } = fakeBridge({
    [`POST ${AT}/chats/${GROUP}/members`]: {},
    [`DELETE ${AT}/chats/${GROUP}/members`]: {},
    [`PATCH ${AT}/chats/${GROUP}`]: {},
    [`DELETE ${AT}/chats/${GROUP}`]: {},
  });
  const port = bridgeRooms(WHATSAPP, reach);
  const at = { ...actor, conversation: GROUP };
  await port.add!({ ...at, members: ["5491", "5492"] });
  await port.remove!({ ...at, members: ["5491"] });
  await port.rename!({ ...at, name: "ops 2" });
  await port.leave!(at);
  assertEquals(calls.map((c) => [c.method, c.path, c.body]), [
    ["POST", `${AT}/chats/${GROUP}/members`, { members: ["5491", "5492"] }],
    ["DELETE", `${AT}/chats/${GROUP}/members`, { members: ["5491"] }],
    ["PATCH", `${AT}/chats/${GROUP}`, { name: "ops 2" }],
    ["DELETE", `${AT}/chats/${GROUP}`, undefined],
  ]);
});

Deno.test("rooms: join goes by the handle or by the link, and one that asks its admins says so", async () => {
  const { calls, reach } = fakeBridge({
    [`POST ${AT}/chats/join`]: ({ body }: { body?: Record<string, unknown> }) =>
      body?.link ? Response.json({ asked: true }, { status: 202 }) : { address: "-1001" },
  });
  const port = bridgeRooms(TELEGRAM, reach);
  await port.join!({ ...actor, conversation: "@mendoza_dev" });
  await assertRejects(
    () => port.join!({ ...actor, conversation: "https://t.me/+abc" }),
    Error,
    "its admins were asked",
  );
  assertEquals(calls.map((c) => c.body), [
    { handle: "@mendoza_dev" },
    { link: "https://t.me/+abc" },
  ]);
});

Deno.test("rooms: what the bridge does not serve is refused without asking it, and a direct chat is the address as written", async () => {
  const { calls, reach } = fakeBridge({
    "GET /capabilities": {
      ...CAN,
      people: undefined,
      members: undefined,
      chats: { join: ["link"] },
    },
  });
  const port = bridgeRooms(TELEGRAM, reach);
  assertEquals(await port.open!({ ...actor, members: ["777000111"], kind: "direct" }), {
    address: "777000111",
    kind: "direct",
  });
  await assertRejects(() => port.members!({ ...actor, conversation: "-1" }), Unsupported);
  await assertRejects(
    () => port.join!({ ...actor, conversation: "@mendoza_dev" }),
    Unsupported,
    "does not serve `chats.join.handle`",
  );
  assertEquals(calls, []);
});

Deno.test("rooms: a handle the platform writes by itself is its own mention", async () => {
  const { reach } = fakeBridge();
  assertEquals(await bridgeRooms(WHATSAPP, reach).mentions!(GROUP), {});
  const native = (await bridgeRooms(TELEGRAM, reach).mentions!("-1001"))?.native;
  assertEquals(["nora_diaz", "ab"].map((h) => native?.test(h)), [true, false]);
});

Deno.test("rooms: the bridge's refusal is the call's failure, class and all, naming who was left out", async () => {
  const { reach } = fakeBridge({
    [`POST ${AT}/chats/${GROUP}/members`]: refusal(422, "refused", "not everybody is in", {
      not_added: [{ address: "5491", message: "their settings keep strangers from adding them" }],
    }),
    [`DELETE ${AT}/chats/${GROUP}`]: refusal(503, "not_connected", "session not connected"),
    [`GET ${AT}/chats/${GROUP}/members`]: () => new Response("", { status: 502 }),
  });
  const port = bridgeRooms(WHATSAPP, reach);
  const at = { ...actor, conversation: GROUP };
  const add = await assertRejects(() => port.add!({ ...at, members: ["5491"] }), DispatchError);
  assertEquals([add.message, add.code], [
    "not everybody is in · 5491: their settings keep strangers from adding them",
    422,
  ]);
  const leave = await assertRejects(() => port.leave!(at), DispatchError);
  assertEquals([leave.message, leave.code], ["session not connected", 503]);
  // a body that says nothing leaves the status line to say it
  const who = await assertRejects(() => port.members!(at), DispatchError);
  assertEquals([who.message, who.code], ["HTTP 502", 502]);
});
