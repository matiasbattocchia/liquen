import { assertEquals, assertRejects } from "@std/assert";
import { DispatchError, SignedOut } from "../errors.ts";
import { Unsupported } from "./call.ts";
import { bridgeContact } from "./contact.ts";
import { CAN, fakeBridge, refusal } from "./testing.ts";

const OWN = "5491100000000";
const AT = `/sessions/${OWN}@acme`;

Deno.test("contact: one dispatch of type contact, the person as the chat, on the account's session", async () => {
  const { calls, reach } = fakeBridge({
    [`GET ${AT}/people/5492605550107`]: { address: "5492605550107", on_platform: true },
    [`POST ${AT}/dispatch`]: { status: "sent", name: "Vivian Costa" },
  });
  const out = await bridgeContact(reach).write!({
    connection: OWN,
    address: "5492605550107",
    name: "Vivian Costa",
  });
  assertEquals(out, { name: "Vivian Costa" });
  const sent = calls.at(-1)!;
  assertEquals(sent.headers.get("authorization"), "Bearer tok");
  assertEquals(sent.headers.get("bridge-contract"), "2");
  assertEquals(sent.body, {
    type: "contact",
    record: { organization_address: OWN, conversation_address: "5492605550107" },
    contact: { name: "Vivian Costa", remove: false },
  });
});

Deno.test("contact: a nameless save asks the bridge for the platform's word; a remove carries none", async () => {
  const names = ["vivi 🌸", ""];
  const { calls, reach } = fakeBridge({
    [`GET ${AT}/people/5492605550107`]: { address: "5492605550107", on_platform: true },
    [`POST ${AT}/dispatch`]: () => ({ status: "sent", name: names.shift() }),
  });
  const port = bridgeContact(reach);
  const who = { connection: OWN, address: "5492605550107" };
  assertEquals(await port.write!(who), { name: "vivi 🌸" });
  assertEquals(await port.write!({ ...who, remove: true }), {});
  assertEquals(calls.filter((c) => c.method === "POST").map((c) => c.body!.contact), [
    { name: "", remove: false },
    { name: "", remove: true },
  ]);
});

Deno.test("contact: a number the platform files under another address is saved there", async () => {
  const { calls, reach } = fakeBridge({
    [`GET ${AT}/people/5492605550107`]: refusal(404, "unknown_peer"),
    [`GET ${AT}/people/+5492605550107`]: { address: "7000111222", on_platform: true },
    [`POST ${AT}/dispatch`]: { name: "Vivian" },
  });
  await bridgeContact(reach).write!({ connection: OWN, address: "5492605550107", name: "Vivian" });
  assertEquals(calls.at(-1)!.body!.record, {
    organization_address: OWN,
    conversation_address: "7000111222",
  });
});

Deno.test("contact: the bridge's refusal is the call's failure, class and all", async () => {
  const { reach } = fakeBridge({
    [`GET ${AT}/people/120363@g.us`]: refusal(404, "unknown_peer"),
    [`POST ${AT}/dispatch`]: refusal(422, "refused", "120363@g.us is not a person"),
  });
  const err = await assertRejects(
    () => bridgeContact(reach).write!({ connection: OWN, address: "120363@g.us" }),
    DispatchError,
    "is not a person",
  );
  assertEquals(err.code, 422);
});

Deno.test("contact: a profile is who the address reaches, their name and what they wrote about themselves", async () => {
  const { reach } = fakeBridge({
    [`GET ${AT}/people/5492615550103`]: {
      address: "5492615550103",
      on_platform: true,
      name: "Clinica Andina",
      profile: { about: "Turnos de 8 a 20" },
    },
    [`GET ${AT}/people/5492615550104`]: { address: "5492615550104", on_platform: false },
    [`GET ${AT}/people/@nadie`]: refusal(404, "unknown_peer"),
  });
  const port = bridgeContact(reach);
  assertEquals(await port.profile!({ connection: OWN, address: "5492615550103" }), {
    exists: true,
    name: "Clinica Andina",
    about: "Turnos de 8 a 20",
  });
  for (const address of ["5492615550104", "@nadie"]) {
    assertEquals(await port.profile!({ connection: OWN, address }), { exists: false });
  }
});

Deno.test("contact: a session the bridge does not hold is an account signed out, not a stranger", async () => {
  const { reach } = fakeBridge({
    [`GET ${AT}/people/5492615550103`]: refusal(404, "unknown_session"),
  });
  await assertRejects(
    () => bridgeContact(reach).profile!({ connection: OWN, address: "5492615550103" }),
    SignedOut,
  );
});

Deno.test("contact: a page that is not there between here and the bridge is no word on whether anybody is", async () => {
  const { reach } = fakeBridge({
    [`GET ${AT}/people/@vivi_costa`]: () => new Response("no such page", { status: 404 }),
  });
  const err = await assertRejects(
    () => bridgeContact(reach).profile!({ connection: OWN, address: "@vivi_costa" }),
    DispatchError,
  );
  assertEquals(err.code, 502);
});

Deno.test("contact: a bridge that tells of nobody is not asked who they are: the book takes the address as written, and a profile cannot be had", async () => {
  const { calls, reach } = fakeBridge({
    "GET /capabilities": { ...CAN, people: undefined },
    [`POST ${AT}/dispatch`]: { name: "Vivian" },
  });
  const who = { connection: OWN, address: "5492605550107" };
  await bridgeContact(reach).write!({ ...who, name: "Vivian" });
  assertEquals(calls.map((c) => [c.method, c.body?.record]), [
    ["POST", { organization_address: OWN, conversation_address: "5492605550107" }],
  ]);
  // never "nobody is there", which would refuse a send to them
  await assertRejects(() => bridgeContact(reach).profile!(who), Unsupported);
  assertEquals(calls.length, 1);
});

Deno.test("contact: a lookup reads the account's book, and a nameless entry is none", async () => {
  const { calls, reach } = fakeBridge({
    [`GET ${AT}/contacts`]: {
      contacts: [
        { address: "5492615550105", name: "Verónica Prado" },
        { address: "5491155550145" }, // no name: known to the platform, not saved in the book
      ],
    },
  });
  assertEquals(await bridgeContact(reach).lookup!({ connection: OWN, query: "veró nica" }), [
    { name: "Verónica Prado", address: "5492615550105" },
  ]);
  assertEquals(calls[0].query, { q: "veró nica" });
});
