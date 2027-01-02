import { assertEquals, assertThrows } from "@std/assert";
import { type ConnectionRow, modeMarks, modeOf, MODES } from "../store/connections.ts";
import { connectAs, modeFlag, modeFor, modeRefused, modeWords } from "./mode.ts";

Deno.test("modeFlag: one way or none, taken off the arguments wherever it stands", () => {
  assertEquals(modeFlag(["ana", "--others", "--phone", "1"]), {
    mode: "others",
    args: ["ana", "--phone", "1"],
  });
  assertEquals(modeFlag(["ana"]), { args: ["ana"] });
  assertThrows(() => modeFlag(["--self", "--others"]), Error, "one way: --self or --others");
});

Deno.test("modeRefused: a mode is for a service that takes it, and on a shared account for one that says who writes", () => {
  for (const service of ["whatsapp", "telegram", "slack", "microsoft"]) {
    for (const mode of ["full", "others"] as const) {
      assertEquals(modeRefused({ service, agent: "ana", mode }), undefined);
      assertEquals(
        modeRefused({ service, mode })?.message,
        service === "slack"
          ? "a shared slack account takes no mode: one of whatsapp, telegram, microsoft does"
          : undefined,
      );
    }
    assertEquals(modeRefused({ service }), undefined); // none asked, nothing to refuse
  }
  for (const service of ["whatsapp", "telegram"]) {
    assertEquals(modeRefused({ service, agent: "ana", mode: "self" }), undefined);
    assertEquals(modeRefused({ service, mode: "self" }), undefined);
  }
  assertEquals(
    modeRefused({ service: "microsoft", mode: "self" })?.message,
    "microsoft takes no `self`: telegram, whatsapp do",
  );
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

Deno.test("modeFor: as asked, else as the account's row says, else as a new one: full for an agent's, others for a shared one", async () => {
  for (const agent of ["ana", undefined]) {
    const fresh = agent ? "full" : "others";
    const of = (address?: string) => ({ service: "telegram", agent, address });
    for (const kept of MODES) {
      const row: ConnectionRow = {
        service: "telegram",
        address: "700",
        ...(agent ? { agentId: agent } : {}),
        extra: modeMarks(kept),
      };
      assertEquals(modeOf(row), kept);
      const store = {
        connection: (service: string, address: string) =>
          Promise.resolve(service === row.service && address === row.address ? row : null),
      };
      assertEquals(await modeFor(store, of("700")), kept);
      for (const asked of MODES) assertEquals(await modeFor(store, of("700"), asked), asked);
      assertEquals(await modeFor(store, of("800")), fresh); // a new one
      assertEquals(await modeFor(store, of()), fresh); // one nobody can name yet
      // one that was removed comes in as new, whoever it is connected for now
      const removed = { ...row, deletedAt: "2026-12-27T12:00:00Z" };
      const gone = { connection: () => Promise.resolve(removed) };
      assertEquals(await modeFor(gone, of("700")), fresh);
      // and so does a shared one that becomes an agent's
      if (!agent) assertEquals(await modeFor(store, { ...of("700"), agent: "ana" }), "full");
    }
  }
});

Deno.test("modeWords: an account says how it is connected when that is not how a new one is", () => {
  const said = (agent?: string) => MODES.filter((m) => modeWords(m, agent) !== "");
  assertEquals(said("ana").sort(), ["others", "self"]);
  assertEquals(said().sort(), ["full", "self"]);
});
