import { assertEquals, assertThrows } from "@std/assert";
import { type ConnectionRow, modeMarks, modeOf, MODES } from "../store/connections.ts";
import { connectAs, modeFlag, modeFor, modeRefused } from "./mode.ts";

Deno.test("modeFlag: one way or none, taken off the arguments wherever it stands", () => {
  assertEquals(modeFlag(["ana", "--others", "--phone", "1"]), {
    mode: "others",
    args: ["ana", "--phone", "1"],
  });
  assertEquals(modeFlag(["ana"]), { args: ["ana"] });
  assertThrows(() => modeFlag(["--self", "--others"]), Error, "one way: --self or --others");
});

Deno.test("modeRefused: a mode is for an owned account, on a service that takes it", () => {
  for (const service of ["whatsapp", "telegram", "slack", "microsoft"]) {
    for (const mode of ["full", "others"] as const) {
      assertEquals(modeRefused({ service, agent: "ana", mode }), undefined);
    }
    assertEquals(modeRefused({ service }), undefined); // none asked, nothing to refuse
    assertEquals(
      modeRefused({ service, mode: "others" })?.message,
      "`others` is how an owner's account is connected, and a shared one has none",
    );
  }
  assertEquals(modeRefused({ service: "telegram", agent: "ana", mode: "self" }), undefined);
  assertEquals(
    modeRefused({ service: "slack", agent: "ana", mode: "self" })?.message,
    "slack takes no `self`: telegram, whatsapp do",
  );
  assertEquals(
    modeRefused({ service: "google", agent: "ana", mode: "others" })?.message,
    "google takes no `others`: telegram, whatsapp, slack, microsoft do",
  );
});

Deno.test("connectAs: the row says the mode, and then what waits on the account is looked at as the row stands", async () => {
  for (const mode of MODES) {
    const did: unknown[] = [];
    const store = {
      upsertConnections: (rows: ConnectionRow[]) => Promise.resolve(void did.push(...rows)),
      abandon: (service: string, address: string) => Promise.resolve(did.push([service, address])),
    };
    const row = { service: "telegram", address: "700", extra: { state: "connected" } };
    await connectAs(store, row, mode);
    assertEquals(did, [
      { ...row, extra: { state: "connected", ...modeMarks(mode) } },
      ["telegram", "700"],
    ]);
  }
});

Deno.test("modeFor: as asked, else as the account's row says, else full", async () => {
  for (const kept of MODES) {
    const row: ConnectionRow = {
      service: "telegram",
      address: "700",
      agentId: "ana",
      extra: modeMarks(kept),
    };
    assertEquals(modeOf(row), kept);
    const store = {
      connection: (service: string, address: string) =>
        Promise.resolve(service === row.service && address === row.address ? row : null),
    };
    assertEquals(await modeFor(store, "telegram", "700"), kept);
    for (const asked of MODES) {
      assertEquals(await modeFor(store, "telegram", "700", asked), asked);
    }
    assertEquals(await modeFor(store, "telegram", "800"), "full"); // a new one
    assertEquals(await modeFor(store, "telegram", undefined), "full"); // one nobody can name yet
    // one that was removed comes in as new, whoever it is connected for now
    const removed = { ...row, deletedAt: "2026-12-27T12:00:00Z" };
    const gone = { connection: () => Promise.resolve(removed) };
    assertEquals(await modeFor(gone, "telegram", "700"), "full");
  }
});
