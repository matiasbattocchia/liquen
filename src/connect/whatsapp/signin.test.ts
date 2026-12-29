import { assertEquals, assertRejects } from "@std/assert";
import type { TicketRow } from "../../store/credentials.ts";
import type { Pairing } from "../bridge/pairing.ts";
import { each, fakeDoor, type Route } from "../bridge/testing.ts";
import type { FlowCtx } from "../signin.ts";
import { fakeGate, ticket } from "../testing.ts";
import { KIND } from "./release.ts";
import { createWhatsappSignIn, PAIRING_WHERE } from "./signin.ts";

const pending = (over: Partial<Pairing> = {}): Pairing => ({
  pairing: "p1",
  status: "pending",
  qr_code: "2@qr-one",
  ...over,
});
const PAIRED: Pairing = {
  pairing: "p1",
  status: "paired",
  address: "5491100000000",
  phone: "5491100000000",
  session: "5491100000000@acme",
};
const ANA = ticket("t1", { service: "whatsapp", agentId: "ana" });

/** One pairing as main runs it: the bridge answers `first`, then each of `polls`. */
function pairing(t: TicketRow, first: Pairing, ...polls: Route[]) {
  const at = fakeDoor(KIND, {
    "POST /sessions": first,
    "GET /sessions/pending/p1": each(...polls),
    "GET /sessions/pending/p7": each(...polls),
  });
  const gate = fakeGate([t]);
  const doors: (string | undefined)[] = []; // whose each door asked for was
  const door = (_ctx: FlowCtx, agentId: string | undefined) => {
    doors.push(agentId);
    return Promise.resolve(at.door);
  };
  const flow = createWhatsappSignIn({ door, pollMs: 1 });
  const run = () => flow.run!(t, {} as FlowCtx, gate, new AbortController().signal);
  const creates = () => at.calls.filter((c) => c.path === "/sessions").map((c) => c.body!);
  return { ...at, gate, run, creates, doors };
}

Deno.test("WhatsApp QR: every code once, the pairing noted, and the number lands on its ticket's agent", async () => {
  const p = pairing(ANA, pending(), pending(), pending({ qr_code: "2@qr-two" }), PAIRED);
  await p.run();
  assertEquals(p.creates()[0].phone_number, undefined);
  // the pairing is noted, with when it opened, so a restart goes on from it
  assertEquals(Object.keys(p.gate.seen.noted.t1), ["pending", "opened"]);
  assertEquals(p.gate.seen.noted.t1.pending, "p1");
  assertEquals(p.gate.seen.said.map(({ word }) => "qr" in word ? word.qr : ""), [
    "2@qr-one",
    "2@qr-two",
  ]);
  assertEquals(p.gate.seen.landed, [{ ticket: "t1", account: "5491100000000" }]);
  assertEquals([p.connections[0].agentId, p.doors], ["ana", ["ana"]]);
});

Deno.test("WhatsApp by number: it rides the pairing, and the code to type is the word", async () => {
  const t = { ...ANA, extra: { pair: "+54 9 11 0000-0000" } };
  const p = pairing(t, pending({ qr_code: undefined, pairing_code: "ABCD-EFGH" }), PAIRED);
  await p.run();
  assertEquals(p.creates()[0].phone_number, "5491100000000");
  assertEquals(p.gate.seen.said.map((s) => s.word), [
    { code: "ABCD-EFGH", where: PAIRING_WHERE, until: t.deadline },
  ]);
});

Deno.test("WhatsApp: a restart goes on from the noted pairing, opening none, its bridge still on its way up", async () => {
  const none = () => Promise.reject(new Error("connection refused"));
  const p = pairing({ ...ANA, extra: { pending: "p7" } }, pending(), none, pending(), PAIRED);
  await p.run();
  assertEquals(p.creates(), []);
  assertEquals(p.calls[0].path, "/sessions/pending/p7");
  assertEquals(p.gate.seen.landed.length, 1);
});

Deno.test("WhatsApp: a pairing that fails throws and writes nothing", async () => {
  const p = pairing(ANA, pending(), pending({ status: "error", error: "pairing timed out" }));
  await assertRejects(p.run, Error, "pairing timed out");
  assertEquals([p.connections, p.memberships, p.published], [[], [], []]);
});
