/**
 * connections: memberships move with the wire (§4, §6). Upsert-only means a restart never
 * erases — and a channel LEAVE is a soft-delete: the membership's lifetime ends, but the
 * agent keeps what it has seen (events up to the stamp). A rejoin revives.
 */

import { assertEquals, assertRejects } from "@std/assert";
import { aliasOf } from "../connections.ts";
import { cast, type Substrate } from "./mod.ts";

export function connectionsSuite(s: Substrate): void {
  Deno.test("connections(): the live map, extra and all — a soft-deleted grant is not listed", async () => {
    const store = await s.fresh();
    const log = await store.open();
    try {
      await cast(log);
      await log.upsertConnections([
        { service: "whatsapp", address: "549", agentId: "ana", extra: { state: "connected" } },
        { service: "slack", address: "T1", credentialKey: "slack:T1:org" },
        { service: "google", address: "gone@x.io", agentId: "ana" },
      ]);
      await log.deleteConnections([{ service: "google", address: "gone@x.io" }]);
      assertEquals(await log.connections(), [
        { service: "slack", address: "T1", credentialKey: "slack:T1:org" },
        { service: "whatsapp", address: "549", agentId: "ana", extra: { state: "connected" } },
      ]);
      const gone = await log.connection("google", "gone@x.io");
      assertEquals(gone?.agentId, "ana"); // identity persists
      assertEquals(typeof gone?.deletedAt, "string"); // and says it was removed
      assertEquals((await log.connection("slack", "T1"))?.deletedAt, undefined);
    } finally {
      await log.close();
      await store.drop();
    }
  });

  Deno.test("memberships: a lifetime — leave keeps seen history, refuses the future, rejoin revives", async () => {
    const store = await s.fresh();
    const log = await store.open();
    const row = { service: "slack", connection: "T1", conversation: "slack:T1:C1", agentId: "ana" };
    const member = (ts?: string) => log.isMember("slack", "T1", "slack:T1:C1", "ana", "mind", ts);
    try {
      await cast(log);
      assertEquals(await member(), false);
      await log.upsertMemberships([row, row]); // re-enroll: no duplicate, no error
      assertEquals(await member(), true);

      await log.deleteMemberships([row]);
      assertEquals(await member(), false); // no ts asks about NOW — the lifetime is over
      assertEquals(await member("2020-01-01T00:00:00Z"), true); // what ana has seen stays hers
      assertEquals(await member("2100-01-01T00:00:00Z"), false); // the conversation's future is not
      await log.deleteMemberships([row]); // stamping again is harmless
      assertEquals(await member(), false);

      await log.upsertMemberships([row]); // rejoin revives — the conversation whole again
      assertEquals(await member(), true);
      assertEquals(await member("2100-01-01T00:00:00Z"), true);
    } finally {
      await log.close();
      await store.drop();
    }
  });

  Deno.test("conversations: a room of its own — recorded once, read by address, its members the live enrollments", async () => {
    const store = await s.fresh();
    const log = await store.open();
    const ops = {
      service: "local",
      connection: "default",
      address: "0192abc",
      name: "ops",
      kind: "group" as const,
    };
    try {
      await cast(log);
      await log.createConversation(ops);
      assertEquals(await log.conversation("local", "default", "0192abc"), ops);
      assertEquals(await log.conversation("local", "default", "nope"), null);
      // a local name is one room's: the same name at another address is refused
      await assertRejects(
        () => log.createConversation({ ...ops, address: "0192def" }),
        Error,
        'a room named "ops" already exists',
      );
      await log.createConversation({ ...ops, address: "0192ghi", name: "#all", kind: "channel" });
      assertEquals((await log.conversations()).map((r) => r.name), ["#all", "ops"]);

      await log.upsertMemberships([
        {
          service: "local",
          connection: "default",
          conversation: "0192abc",
          agentId: "bo",
          sessionId: "mind",
        },
        {
          service: "local",
          connection: "default",
          conversation: "0192abc",
          agentId: "ana",
          sessionId: "build",
        },
        {
          service: "local",
          connection: "default",
          conversation: "0192abc",
          agentId: "cy",
          sessionId: "mind",
        },
      ]);
      await log.deleteMemberships([
        {
          service: "local",
          connection: "default",
          conversation: "0192abc",
          agentId: "cy",
          sessionId: "mind",
        },
      ]);
      assertEquals(await log.membersOf("local", "default", "0192abc"), [
        { agentId: "ana", sessionId: "build" },
        { agentId: "bo", sessionId: "mind" },
      ]);
      assertEquals(await log.membersOf("local", "default", "0192ghi"), []);

      // a rename keeps the kind, and a taken name is refused the same way
      await log.renameConversation("local", "default", "0192abc", "ops-q4");
      assertEquals((await log.conversation("local", "default", "0192abc"))?.name, "ops-q4");
      await assertRejects(
        () => log.renameConversation("local", "default", "0192abc", "#all"),
        Error,
        'a room named "#all" already exists',
      );
      // a closed room keeps its row and frees its name
      await log.closeConversation("local", "default", "0192ghi");
      assertEquals((await log.conversations()).map((r) => r.name), ["ops-q4"]);
      assertEquals((await log.conversation("local", "default", "0192ghi"))?.name, "#all");
      await log.createConversation({ ...ops, address: "0192jkl", name: "#all", kind: "channel" });
    } finally {
      await log.close();
      await store.drop();
    }
  });

  Deno.test("aliases: owned rows with a recorded self-conversation, matched on the workspace root (§4)", async () => {
    const store = await s.fresh();
    const log = await store.open();
    try {
      await cast(log);
      await log.upsertConnections([
        { service: "slack", address: "T1" }, // no owner, no binding — not an alias
        { service: "slack", address: "T1:U1", agentId: "ana", extra: { mirrors: { self: "D1" } } },
        { service: "whatsapp", address: "549", agentId: "ana" }, // DERIVED: self-chat == own number
        { service: "whatsapp", address: "550" }, // ownerless (org number) — never a mind (§4)
        { service: "email", address: "ana@org", agentId: "ana" }, // owned, no binding
      ]);
      assertEquals(await log.aliases(), [
        {
          service: "slack",
          connection: "T1:U1",
          conversation: "D1",
          agentId: "ana",
          principal: "ana",
          live: true,
        },
        {
          service: "whatsapp",
          connection: "549",
          conversation: "549",
          agentId: "ana",
          principal: "ana",
          live: true,
        },
      ]);

      const rows = await log.aliases();
      // events anchor to a SIBLING of the grant (the workspace, the bot) — the root matches
      assertEquals(aliasOf(rows, "slack", "T1", "D1")?.agentId, "ana");
      assertEquals(aliasOf(rows, "slack", "T1:UBOT", "D1")?.agentId, "ana");
      assertEquals(aliasOf(rows, "whatsapp", "549", "549")?.agentId, "ana");
      // same conversation id on ANOTHER workspace/number is someone else's chat
      assertEquals(aliasOf(rows, "slack", "T2", "D1"), undefined);
      assertEquals(aliasOf(rows, "whatsapp", "550", "549"), undefined);
      assertEquals(aliasOf(rows, "slack", "T1", "C7"), undefined);

      // a revocation closes the gate, never the hiding: the binding keeps answering — but
      // the surface is no longer one somebody holds
      await log.deleteConnections([{ service: "slack", address: "T1:U1" }]);
      assertEquals(aliasOf(await log.aliases(), "slack", "T1", "D1")?.agentId, "ana");
      assertEquals((await log.aliases()).map((a) => a.live), [false, true]);
      // a re-grant revives it
      await log.upsertConnections([{ service: "slack", address: "T1:U1", agentId: "ana" }]);
      assertEquals((await log.aliases()).map((a) => a.live), [true, true]);
      // a signed-out account still names its surface, and nothing sent there reaches anyone
      // until it signs in again
      const state = (state: string) =>
        log.upsertConnections([{ service: "whatsapp", address: "549", extra: { state } }]);
      await state("signed_out");
      assertEquals(aliasOf(await log.aliases(), "whatsapp", "549", "549")?.agentId, "ana");
      assertEquals((await log.aliases()).map((a) => a.live), [true, false]);
      await state("connected");
      assertEquals((await log.aliases()).map((a) => a.live), [true, true]);
    } finally {
      await log.close();
      await store.drop();
    }
  });

  Deno.test("aliases: a shared account's recorded rooms are its agents' steering rooms (§4)", async () => {
    const store = await s.fresh();
    const log = await store.open();
    try {
      await log.putAgents([{ agentId: "sonar", mind: "mind@sonar", principals: [] }]);
      await log.upsertConnections([
        {
          service: "sonar",
          address: "t1",
          extra: { mirrors: { rooms: { sonar: "sonar" } }, raw: true },
        },
        {
          service: "sonar",
          address: "t2",
          agentId: "sonar",
          extra: { mirrors: { rooms: { sonar: "sonar" } } },
        }, // owned: a room is a shared account's, and the agent's account leaves its rooms be
        { service: "slack", address: "T1:B1", extra: { mirrors: { rooms: { sonar: "C7" } } } },
      ]);
      const slack = {
        service: "slack",
        connection: "T1:B1",
        conversation: "C7",
        agentId: "sonar",
        live: true,
      };
      const room = {
        service: "sonar",
        connection: "t1",
        conversation: "sonar",
        agentId: "sonar",
        live: true,
        raw: true,
      };
      // nobody on the roster steers it, and the room still does: whoever writes there
      assertEquals(await log.principalsOf("sonar"), []);
      assertEquals(await log.aliases(), [slack, room]);
      // a released room is no surface: the record's key removed by a null patch
      await log.upsertConnections([
        { service: "slack", address: "T1:B1", extra: { mirrors: { rooms: { sonar: null } } } },
      ]);
      // signed out, nothing is sent there, and the room steers as it did: what was written in
      // it before is still the agent's to hear
      await log.upsertConnections([
        { service: "sonar", address: "t1", extra: { state: "signed_out" } },
      ]);
      assertEquals(await log.aliases(), [{ ...room, live: false }]);
      // a revoked shared account still names its room, which steers nobody
      await log.deleteConnections([{ service: "sonar", address: "t1" }]);
      assertEquals(await log.aliases(), [{ ...room, live: false, steers: false }]);
    } finally {
      await log.close();
      await store.drop();
    }
  });

  Deno.test("aliases: a room whose agent is off the roster still names it, and the agent on the roster that takes the room answers for it, its account signed out too (§4)", async () => {
    const store = await s.fresh();
    const log = await store.open();
    try {
      const rooms = async () =>
        (await log.aliases()).map((a) => [a.agentId, a.live, a.steers !== false]);
      const account = (extra: Record<string, unknown>) =>
        log.upsertConnections([{ service: "sonar", address: "t1", extra }]);
      const takenBy = async () => aliasOf(await log.aliases(), "sonar", "t1", "r1")?.agentId;
      await log.putAgents([{ agentId: "ana", mind: "mind@ana", principals: [] }]);
      await account({ mirrors: { rooms: { ana: "r1" } } });
      assertEquals(await rooms(), [["ana", true, true]]);
      await log.dropAgent("ana");
      assertEquals(await rooms(), [["ana", false, false]]);
      // the name added again is the agent coming back
      await log.putAgents([{ agentId: "ana", mind: "mind@ana", principals: [] }]);
      assertEquals(await rooms(), [["ana", true, true]]);
      await log.dropAgent("ana");
      await log.putAgents([{ agentId: "bo", mind: "mind@bo", principals: [] }]);
      await account({ mirrors: { rooms: { bo: "r1" } } });
      assertEquals(await rooms(), [["ana", false, false], ["bo", true, true]]);
      assertEquals(await takenBy(), "bo");
      await account({ state: "signed_out" });
      assertEquals(await rooms(), [["ana", false, false], ["bo", false, true]]);
      assertEquals(await takenBy(), "bo");
    } finally {
      await log.close();
      await store.drop();
    }
  });

  Deno.test("aliases: a Slack channel steers no agent at `reach: own`, and still names whose it was; a room a connector routed steers it all the same (§4, §6)", async () => {
    const store = await s.fresh();
    const log = await store.open();
    try {
      await log.putAgents([{ agentId: "ana", mind: "mind@ana", principals: [] }]);
      await log.upsertConnections([
        { service: "slack", address: "T1:B1", extra: { mirrors: { rooms: { ana: "C7" } } } },
        { service: "sonar", address: "t1", extra: { mirrors: { rooms: { ana: "r1" } } } },
      ]);
      const rooms = async () =>
        (await log.aliases()).map((a) => [a.conversation, a.live, a.steers !== false]);
      assertEquals(await rooms(), [["C7", true, true], ["r1", true, true]]);
      // the org's word reaches it, and its own word is the last
      await log.setConfig([{ scope: "shared.agents", key: "reach", value: "own" }]);
      assertEquals(await rooms(), [["C7", false, false], ["r1", true, true]]);
      await log.setConfig([{ scope: "agents.ana", key: "reach", value: "org" }]);
      assertEquals(await rooms(), [["C7", true, true], ["r1", true, true]]);
    } finally {
      await log.close();
      await store.drop();
    }
  });

  Deno.test("aliases: a principal's DM with the number the agent owns is a surface of its mind (§4)", async () => {
    const store = await s.fresh();
    const log = await store.open();
    try {
      await log.putAgents([
        { agentId: "matias", mind: "mind@matias", name: "Matías", phone: "549115550001" },
        {
          agentId: "ventas",
          mind: "mind@ventas",
          name: "Ventas",
          phone: "549117770000",
          principals: ["matias", "ventas"],
        },
      ]);
      await log.upsertConnections([
        { service: "whatsapp", address: "549115550001", agentId: "matias" },
        { service: "whatsapp", address: "549117770000", agentId: "ventas" },
      ]);
      assertEquals(await log.principalsOf("ventas"), ["matias", "ventas"]);
      assertEquals(await log.principalsOf("matias"), ["matias"]);
      assertEquals(await log.aliases(), [
        // the store's own: each number's self-chat
        {
          service: "whatsapp",
          connection: "549115550001",
          conversation: "549115550001",
          agentId: "matias",
          principal: "matias",
          live: true,
        },
        // derived: matias's DM with ventas's number, a surface of ventas's mind
        {
          service: "whatsapp",
          connection: "549117770000",
          conversation: "549115550001",
          agentId: "ventas",
          principal: "matias",
          live: true,
        },
        {
          service: "whatsapp",
          connection: "549117770000",
          conversation: "549117770000",
          agentId: "ventas",
          principal: "ventas",
          live: true,
        },
      ]);
    } finally {
      await log.close();
      await store.drop();
    }
  });

  Deno.test("memberships(): every enrollment, ended ones stamped, in key order", async () => {
    const store = await s.fresh();
    const log = await store.open();
    try {
      await cast(log);
      await log.upsertMemberships([
        { service: "slack", connection: "T1", conversation: "slack:T1:C9", agentId: "bo" },
        { service: "slack", connection: "T1", conversation: "slack:T1:C1", agentId: "ana" },
        { service: "mail", connection: "ana@x.io", conversation: "thread-1", agentId: "ana" },
      ]);
      await log.deleteMemberships([
        { service: "slack", connection: "T1", conversation: "slack:T1:C9", agentId: "bo" },
      ]);
      const found = await log.memberships();
      assertEquals(found.map((m) => `${m.service} ${m.conversation} ${m.agentId}/${m.sessionId}`), [
        "mail thread-1 ana/mind",
        "slack slack:T1:C1 ana/mind",
        "slack slack:T1:C9 bo/mind",
      ]);
      assertEquals(found.map((m) => m.deletedAt !== undefined), [false, false, true]);
    } finally {
      await log.close();
      await store.drop();
    }
  });
}
