import { assertEquals, assertRejects } from "@std/assert";
import { DispatchError, SignedOut } from "../errors.ts";
import { endSession, hear, reachOf, sessionOf, statusOf } from "./session.ts";
import { CAN, fakeBridge, refusal } from "./testing.ts";

const AT = "/sessions/549@acme";

Deno.test("statusOf: 404 is a session the bridge does not hold, a refusal is a bridge not there", async () => {
  const held = fakeBridge({ [`GET ${AT}`]: { connected: true } });
  assertEquals((await statusOf(held.bridge, "549@acme"))?.connected, true);
  assertEquals(held.calls[0].headers.get("authorization"), "Bearer tok");
  const none = fakeBridge({ [`GET ${AT}`]: refusal(404, "unknown_session") });
  assertEquals(await statusOf(none.bridge, "549@acme"), null);
  const shut = fakeBridge({ [`GET ${AT}`]: refusal(401, "unauthorized") });
  await assertRejects(() => statusOf(shut.bridge, "549@acme"), DispatchError);
});

Deno.test("hear: every chat of the account, or its chat with itself alone, as the session's rule", async () => {
  const { bridge, calls } = fakeBridge({ [`PUT ${AT}/filter`]: {} });
  await hear(bridge, "549@acme", true);
  await hear(bridge, "549@acme", false);
  assertEquals(calls.map((c) => c.body), [
    { revision: "self", mode: "none", watch: ["self"], ignore: [] },
    { revision: "all", mode: "all", watch: [], ignore: [] },
  ]);
  // a bridge that keeps no rule is told none
  const plain = fakeBridge({ "GET /capabilities": { ...CAN, filter: undefined } });
  await hear(plain.bridge, "549@acme", true);
  assertEquals(plain.calls, []);
});

Deno.test("endSession: the bridge is told, and a session it does not hold is out already", async () => {
  const { bridge, calls } = fakeBridge({ [`DELETE ${AT}`]: refusal(404, "unknown_session") });
  await endSession(bridge, "549@acme");
  assertEquals(calls.length, 1);
  const away = fakeBridge({ [`DELETE ${AT}`]: refusal(503, "not_connected") });
  await assertRejects(() => endSession(away.bridge, "549@acme"), DispatchError);
});

Deno.test("reachOf: an account's session is what its pairing answered, and one with none is signed out", async () => {
  const { bridge } = fakeBridge();
  const rows: Record<string, Record<string, unknown>> = { "549": { session: "549@acme" }, "7": {} };
  const reach = reachOf("telegram", () => Promise.resolve(bridge), {
    connection: (service, address) =>
      Promise.resolve(rows[address] ? { service, address, extra: rows[address] } : null),
  });
  assertEquals((await reach("549")).session, "549@acme");
  await assertRejects(() => reach("7"), SignedOut, "telegram 7 has no session on its bridge");
  await assertRejects(() => reach("8"), SignedOut);
  assertEquals(sessionOf({ extra: { session: "7@acme" } }), "7@acme");
  assertEquals(sessionOf({}), undefined);
});
