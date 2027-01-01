import { assertEquals } from "@std/assert";
import { cast, type Substrate } from "./mod.ts";

export function credentialsSuite(s: Substrate): void {
  /** An OAuth state is one-shot and short-lived: consumed once, and only within its TTL.
   *  The TTL is compared against the store's clock (§9), so the test ages it by moving the
   *  clock — never by waiting the ten minutes out. */
  Deno.test("an OAuth state is consumed once, and not at all past its TTL", async () => {
    const store = await s.fresh();
    let skew = 0;
    const creds = await store.vault({ now: () => Date.now() + skew });
    try {
      const fresh = await creds.mintState("slack", { agentId: "ana" });
      assertEquals(await creds.consumeState("google", fresh), null); // another service's door
      assertEquals(await creds.consumeState("slack", fresh), { agentId: "ana" });
      assertEquals(await creds.consumeState("slack", fresh), null); // spent

      const aged = await creds.mintState("slack");
      skew = 10 * 60_000 + 1; // a TTL and a millisecond later…
      assertEquals(await creds.consumeState("slack", aged), null); // …the door is closed
    } finally {
      await creds.close();
      await store.drop();
    }
  });

  /** One sign-in is open per service and key: a second open finds the first, a settled one
   *  makes room, and a ticket settles once. */
  Deno.test("a sign-in opens once per service and key, and settles once", async () => {
    const store = await s.fresh();
    const log = await store.open();
    await cast(log);
    await log.close();
    const creds = await store.vault();
    try {
      const deadline = Date.now() + 60_000;
      const first = await creds.openTicket({
        service: "google",
        key: "agent:ana",
        agentId: "ana",
        extra: { scopes: ["email"] },
        deadline,
      });
      assertEquals(first.opened, true);
      assertEquals(first.row.agentId, "ana");
      const again = await creds.openTicket({
        service: "google",
        key: "agent:ana",
        agentId: "ana",
        extra: { scopes: ["other"] },
        deadline,
      });
      assertEquals(again, { row: first.row, opened: false });
      const other = await creds.openTicket({
        service: "microsoft",
        key: "agent:ana",
        extra: {},
        deadline,
      });
      assertEquals(other.opened, true);

      await creds.noteTicket(first.row.ticket, { pending: "s1" });
      assertEquals((await creds.ticket(first.row.ticket))?.extra, {
        scopes: ["email"],
        pending: "s1",
      });
      assertEquals((await creds.tickets()).map((t) => t.service).sort(), ["google", "microsoft"]);

      assertEquals(await creds.settleTicket(first.row.ticket), true);
      assertEquals(await creds.settleTicket(first.row.ticket), false); // once
      assertEquals(await creds.ticket(first.row.ticket), null);
      const next = await creds.openTicket({
        service: "google",
        key: "agent:ana",
        extra: {},
        deadline,
      });
      assertEquals(next.opened, true);
    } finally {
      await creds.close();
      await store.drop();
    }
  });

  /** A grant's re-issue is claimed by one holder at a time across handles — two processes'
   *  — and a claim is let go only by its holder, or lapses at the time it named. The clock
   *  is the caller's: every claim quotes when it is asked and when it lapses. */
  Deno.test("a re-issue is claimed by one holder at a time, until let go or lapsed", async () => {
    const store = await s.fresh();
    const [a, b] = [await store.vault(), await store.vault()];
    try {
      assertEquals(await a.claimReissue("github:ana", "one", 1_000, 2_000), true);
      assertEquals(await b.claimReissue("github:ana", "two", 1_500, 2_500), false); // held
      assertEquals(await b.claimReissue("google:ana", "two", 1_500, 2_500), true); // its own
      await b.releaseReissue("github:ana", "two"); // not the holder: nothing is let go
      assertEquals(await b.claimReissue("github:ana", "two", 1_999, 2_999), false);
      assertEquals(await b.claimReissue("github:ana", "two", 2_000, 3_000), true); // lapsed
      await a.releaseReissue("github:ana", "one"); // a holder past its lapse lets nothing go
      assertEquals(await a.claimReissue("github:ana", "three", 2_100, 3_100), false);
      await b.releaseReissue("github:ana", "two");
      assertEquals(await a.claimReissue("github:ana", "three", 2_100, 3_100), true);
    } finally {
      await a.close();
      await b.close();
      await store.drop();
    }
  });

  /** A deleted secret is gone from every read, and a second delete finds nothing. */
  Deno.test("delete drops the row, and says whether there was one", async () => {
    const store = await s.fresh();
    const log = await store.open();
    await cast(log); // a key's owner is a row of the roster
    await log.close();
    const creds = await store.vault();
    try {
      await creds.put({ key: "token:openai", value: { token: "t" } });
      await creds.put({ key: "token:openai:ana", value: { token: "u" }, agentId: "ana" });
      assertEquals(await creds.delete("token:openai"), true);
      assertEquals(await creds.get("token:openai"), null);
      assertEquals((await creds.list("token:")).map((r) => r.key), ["token:openai:ana"]);
      assertEquals(await creds.delete("token:openai"), false);
    } finally {
      await creds.close();
      await store.drop();
    }
  });

  /** The merge is FIELD-WISE: a top-level field lands whole, replacing what was under it —
   *  a door that rewrites a map (the calendar's cursors) drops a key by leaving it out. */
  Deno.test("put merges by top-level field: a nested object is replaced whole, not merged", async () => {
    const store = await s.fresh();
    const creds = await store.vault();
    try {
      await creds.put({
        key: "google:ana",
        value: { refresh_token: "r1" },
        extra: { expiry: "t1", calendar_sync: { primary: "tok1", team: "tok2" } },
      });
      await creds.put({ key: "google:ana", value: {}, extra: { calendar_sync: { team: "tok3" } } });
      await creds.put({
        key: "google:ana",
        value: { access_token: "a1" },
        extra: { expiry: "t2" },
      });
      assertEquals(await creds.get("google:ana"), {
        key: "google:ana",
        value: { refresh_token: "r1", access_token: "a1" },
        extra: { expiry: "t2", calendar_sync: { team: "tok3" } },
      });
    } finally {
      await creds.close();
      await store.drop();
    }
  });
}
