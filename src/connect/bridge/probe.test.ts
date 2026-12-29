import { assertEquals } from "@std/assert";
import { createProbe, MISSES } from "./probe.ts";
import type { ConnectionRow } from "../../store/connections.ts";
import type { Appender } from "../../store/log.ts";
import type { Draft, Event } from "../../types.ts";

/** The connections map as the probe reads and writes it: `extra` merges, a null drops; what
 *  it publishes is kept in `told`. */
function map(rows: ConnectionRow[]) {
  const byKey = new Map(rows.map((r) => [`${r.service}:${r.address}`, r]));
  const told: Draft<Event>[] = [];
  return {
    told,
    publish: ((e: Draft<Event> | Draft<Event>[]) => {
      told.push(...[e].flat());
      return Promise.resolve(null);
    }) as Appender["publish"],
    connections: () => Promise.resolve([...byKey.values()]),
    upsertConnections: (put: ConnectionRow[]) => {
      for (const r of put) {
        const was = byKey.get(`${r.service}:${r.address}`);
        const extra = { ...was?.extra, ...r.extra };
        for (const [k, v] of Object.entries(extra)) if (v === null) delete extra[k];
        byKey.set(`${r.service}:${r.address}`, { ...was, ...r, extra });
      }
      return Promise.resolve();
    },
    state: (address: string) => byKey.get(`whatsapp:${address}`)?.extra?.state,
    extra: (address: string) => byKey.get(`whatsapp:${address}`)?.extra ?? {},
  };
}

const T = "2026-10-20T12:00:00.000Z";

Deno.test("probe: a bridge silent MISSES rounds running marks its sessions bridge_down", async () => {
  const store = map([
    { service: "whatsapp", address: "549111", extra: { state: "connected" } },
    { service: "whatsapp", address: "549222", extra: { state: "signed_out" } },
    { service: "slack", address: "T1", extra: { state: "connected" } },
  ]);
  let asked = 0;
  const probe = createProbe({
    service: "whatsapp",
    status: () => {
      asked++;
      return Promise.reject(new Error("connection refused"));
    },
    store,
    now: () => T,
  });
  for (let i = 1; i < MISSES; i++) await probe.tick();
  assertEquals(store.state("549111"), "connected"); // a restart passes without a word
  await probe.tick();
  // the outermost broken piece is what the rows say: nothing past the bridge is known
  assertEquals(store.state("549111"), "bridge_down");
  assertEquals(store.extra("549111").bridge_down_at, T);
  assertEquals(store.state("549222"), "bridge_down");
  assertEquals((await store.connections())[2].extra?.state, "connected"); // not this bridge's
  assertEquals(asked, 2 * MISSES);
});

Deno.test("probe: a bridge that refuses one agent and answers another marks the refused one's account alone", async () => {
  const store = map([
    { service: "whatsapp", address: "549111", agentId: "ana", extra: { state: "connected" } },
    { service: "whatsapp", address: "549222", agentId: "bo", extra: { state: "connected" } },
  ]);
  let refused = "ana";
  const said: string[] = [];
  const probe = createProbe({
    service: "whatsapp",
    status: ({ agentId }) =>
      agentId === refused
        ? Promise.reject(new Error("no such key"))
        : Promise.resolve({ connected: true }),
    store,
    now: () => T,
    onError: ({ address }, err) => said.push(`${address}: ${(err as Error).message}`),
    onAnswered: ({ address }) => said.push(`${address} answered`),
  });
  for (let i = 0; i < MISSES; i++) await probe.tick();
  assertEquals([store.state("549111"), store.state("549222")], ["bridge_down", "connected"]);
  assertEquals(new Set(said), new Set(["549111: no such key", "549222 answered"]));
  // the misses are each account's own: the other's begin at its first
  refused = "bo";
  await probe.tick();
  assertEquals([store.state("549111"), store.state("549222")], ["connected", "connected"]);
});

Deno.test("probe: the bridge's first answer sets each session to its word", async () => {
  const store = map([
    { service: "whatsapp", address: "549111", extra: { state: "bridge_down" } },
    { service: "whatsapp", address: "549222", extra: { state: "bridge_down" } },
    { service: "whatsapp", address: "549333", extra: { state: "bridge_down" } },
    { service: "whatsapp", address: "549444", extra: { state: "unavailable" } },
  ]);
  const said: Record<string, { connected: boolean } | null> = {
    "549111": { connected: true },
    "549222": { connected: false },
    "549333": null,
    "549444": { connected: true },
  };
  const probe = createProbe({
    service: "whatsapp",
    status: (row) => Promise.resolve(said[row.address]),
    store,
    now: () => T,
  });
  await probe.tick();
  assertEquals(store.state("549111"), "connected");
  assertEquals(store.extra("549111").connected_at, T);
  assertEquals(store.state("549222"), "unavailable");
  assertEquals(store.state("549333"), "signed_out"); // a session the bridge does not hold
  assertEquals(store.state("549444"), "connected");
});

Deno.test("probe: an answered round sets a row the bridge disagrees with to its word, and keeps the since of one it agrees with", async () => {
  const store = map([
    // the map kept it after the bridge forgot it (a device unlinked while nobody heard)
    { service: "whatsapp", address: "549111", agentId: "ana", extra: { state: "connected" } },
    {
      service: "whatsapp",
      address: "549222",
      extra: { state: "unavailable", unavailable_at: "x" },
    },
    { service: "whatsapp", address: "549333", extra: { state: "suspended", suspended_at: "y" } },
    // a re-paired number the row still calls signed out
    { service: "whatsapp", address: "549444", extra: { state: "signed_out" } },
  ]);
  const said: Record<string, { connected: boolean } | null> = {
    "549111": null,
    "549222": { connected: false },
    "549333": { connected: false },
    "549444": { connected: true },
  };
  const probe = createProbe({
    service: "whatsapp",
    status: (row) => Promise.resolve(said[row.address]),
    store,
    now: () => T,
  });
  await probe.tick();
  assertEquals(store.state("549111"), "signed_out");
  assertEquals(store.extra("549222").unavailable_at, "x"); // agreed: the since stays
  assertEquals(store.extra("549333").suspended_at, "y"); // a ban is truer than not connected
  assertEquals(store.state("549444"), "connected");
  // the owner hears of the forgotten device once, and the next round says nothing more
  assertEquals(store.told.map((e) => e.envelope.conversation.address), ["mind@ana"]);
  await probe.tick();
  assertEquals(store.told.length, 1);
});
