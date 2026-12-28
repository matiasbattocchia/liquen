import { assertEquals } from "@std/assert";
import type { Log } from "../log.ts";
import { ABANDONED, retried, RETRY_BACKOFF_MS, STALLED_AFTER_MS } from "../sweep.ts";
import { modeMarks, MODES } from "../connections.ts";
import type { Draft, Event, MessageEvent, Service } from "../../types.ts";
import { cast, type Substrate, withStore } from "./mod.ts";

export function sweepSuite(s: Substrate): void {
  // a clock of its own, far past any real stamp the store writes while the test runs
  const T0 = Date.parse("2030-01-01T00:00:00.000Z");
  const iso = (ms: number) => new Date(ms).toISOString();
  const MIN = 60_000;

  const withLog = (fn: (log: Log) => Promise<void>) =>
    withStore(s, async (log) => {
      await cast(log);
      await log.upsertConnections([{ service: "slack", address: "T1", agentId: "ana" }]);
      await fn(log);
    });

  const outbound = (text: string): Draft<MessageEvent> => ({
    ts: iso(T0 - 10 * MIN),
    type: "message",
    agent: { id: "ana", session_id: "mind" },
    envelope: { service: "slack", connection_address: "T1", conversation: { address: "C1" } },
    parts: [{ type: "text", kind: "text", text }],
  });

  /** Our row, failed `ago` before T0 with `attempts` re-offers behind it. */
  async function failed(
    log: Log,
    code: number | undefined,
    ago: number,
    attempts = 0,
  ): Promise<string> {
    const e = (await log.publish(outbound(`m-${code}-${ago}-${attempts}`)))!;
    await log.setDelivery(e.id, {
      status: {
        state: "failed",
        failed_at: iso(T0 - ago),
        error: "boom",
        error_code: code ?? null,
        ...(attempts ? { attempts } : {}),
      },
    });
    return e.id;
  }

  /** The session that sent every outbound row here, taking its own back. */
  const ANA = { id: "ana", session_id: "mind" };

  const row = async (log: Log, id: string): Promise<Event> =>
    (await log.read()).find((e) => e.id === id)!;

  Deno.test("a transient failure past its rung is offered again: queued, stamped, counted — the failure stays as history", async () => {
    await withLog(async (log) => {
      const id = await failed(log, 503, 2 * MIN);
      assertEquals(await log.sweep(iso(T0)), 1);
      const e = await row(log, id);
      assertEquals(e.envelope.status, "queued");
      assertEquals(e.status?.state, "queued");
      assertEquals(e.status?.queued_at, iso(T0));
      assertEquals(e.status?.attempts, 1);
      assertEquals(e.status?.failed_at, iso(T0 - 2 * MIN));
      assertEquals(e.status?.error_code, 503);
      // offered: nothing more to do until it fails again
      assertEquals(await log.sweep(iso(T0 + MIN)), 0);
    });
  });

  Deno.test("a send that may have gone out is offered again as any 5xx, and says so through whatever comes after", async () => {
    await withLog(async (log) => {
      const id = await failed(log, 504, 2 * MIN);
      const unsure = iso(T0 - 2 * MIN);
      await log.setDelivery(id, { status: { unconfirmed_at: unsure } });
      assertEquals(await log.sweep(iso(T0)), 1);
      assertEquals((await row(log, id)).envelope.status, "queued");
      await log.setDelivery(id, {
        status: { state: "failed", failed_at: iso(T0), error: "away", error_code: null },
      });
      const e = await row(log, id);
      assertEquals([e.envelope.status, e.status?.unconfirmed_at], ["failed", unsure]);
    });
  });

  Deno.test("the class decides: 4xx stays failed; 429 and a failure with no class go again", async () => {
    await withLog(async (log) => {
      const refused = await failed(log, 422, 5 * MIN);
      const limited = await failed(log, 429, 5 * MIN);
      const unreached = await failed(log, undefined, 5 * MIN);
      // a code that is not a number is no class the ladder knows: it stands as written
      const odd = await failed(log, "ECONNRESET" as unknown as number, 5 * MIN);
      // what waits behind a send reads the same word off its row (`retried`)
      const again = [];
      for (const id of [refused, limited, unreached, odd]) again.push(retried(await row(log, id)));
      assertEquals(again, [false, true, true, false]);
      assertEquals(await log.sweep(iso(T0)), 2);
      assertEquals((await row(log, refused)).envelope.status, "failed");
      assertEquals((await row(log, limited)).envelope.status, "queued");
      assertEquals((await row(log, unreached)).envelope.status, "queued");
      assertEquals((await row(log, odd)).envelope.status, "failed");
    });
  });

  Deno.test("the ladder: each re-offer waits its own rung, and the last rung is the ceiling", async () => {
    await withLog(async (log) => {
      // one re-offer behind it ⇒ the second rung (5 min) governs
      const early = await failed(log, 503, 2 * MIN, 1);
      const due = await failed(log, 503, 6 * MIN, 1);
      // every rung spent ⇒ never again, however old
      const spent = await failed(log, 503, 48 * 60 * MIN, RETRY_BACKOFF_MS.length);
      assertEquals([retried(await row(log, early)), retried(await row(log, spent))], [true, false]);
      assertEquals(await log.sweep(iso(T0)), 1);
      assertEquals((await row(log, early)).envelope.status, "failed");
      assertEquals((await row(log, due)).status?.attempts, 2);
      assertEquals((await row(log, spent)).envelope.status, "failed");
    });
  });

  Deno.test("a failure the wire reported after naming the artifact is not the harness's to retry", async () => {
    await withLog(async (log) => {
      const e = (await log.publish(outbound("named")))!;
      await log.setDelivery(e.id, {
        external_id: "slack:T1:C1:1.0",
        status: {
          state: "failed",
          failed_at: iso(T0 - 5 * MIN),
          error: "bounced",
          error_code: null,
        },
      });
      assertEquals(retried(await row(log, e.id)), false);
      assertEquals(await log.sweep(iso(T0)), 0);
    });
  });

  Deno.test("an offer nobody took stands in the row: a dispatcher opening later reads it, and the sweep does not repeat it", async () => {
    await withLog(async (log) => {
      const id = await failed(log, 503, 2 * MIN);
      assertEquals(await log.sweep(iso(T0)), 1);
      // a dispatcher that comes up now starts its update stream live: the re-offer is behind it
      const seen: Event[] = [];
      const off = log.subscribe((e) => seen.push(e), { updates: true });
      await new Promise((r) => setTimeout(r, 400));
      off();
      assertEquals(seen.length, 0);
      // what it opens on instead
      const standing = await log.read({ service: "slack", types: ["message"], state: "queued" });
      assertEquals(standing.map((e) => [e.id, e.status?.queued_at]), [[id, iso(T0)]]);
      assertEquals(await log.sweep(iso(T0 + 60 * MIN)), 0);
    });
  });

  Deno.test("the re-offer rides the update stream to a subscriber that asked — and to no one else", async () => {
    await withLog(async (log) => {
      const id = await failed(log, 503, 2 * MIN);
      const offers: Event[] = [];
      const wakes: Event[] = [];
      const offOffers = log.subscribe((e) => offers.push(e), { updates: true });
      const offWakes = log.subscribe((e) => wakes.push(e));
      await new Promise((r) => setTimeout(r, 50));
      assertEquals(await log.sweep(iso(T0)), 1);
      await new Promise((r) => setTimeout(r, 400));
      offOffers();
      offWakes();
      assertEquals(offers.map((e) => [e.id, e.envelope.status]), [[id, "queued"]]);
      assertEquals(wakes.length, 0); // a state move is not news
    });
  });

  Deno.test("a move takes its place in the update stream by when it is written: a pass that speaks for an earlier moment is heard all the same", async () => {
    await withLog(async (log) => {
      const now = Date.now();
      const again = await failed(log, 503, T0 - now + 5 * MIN);
      const back = await sent(log, "back");
      const other = await sent(log, "other");
      const heard: string[] = [];
      const off = log.subscribe((e) => heard.push(`${e.id} ${e.envelope.status}`), {
        updates: true,
      });
      /** What the subscriber heard since the last time, two polls on. */
      const since = async () => {
        await new Promise((r) => setTimeout(r, 700));
        return heard.splice(0).toSorted();
      };
      // another row's move comes first, so the stream's cursor stands on it
      await since();
      await log.setDelivery(other, { external_id: "slack:T1:C1:o", status: { state: "sent" } });
      assertEquals(await since(), [`${other} sent`]);
      const before = iso(now - MIN);
      assertEquals(await log.sweep(before), 1);
      assertEquals(await log.withdraw(back, before, ANA), true);
      assertEquals(await since(), [`${again} queued`, `${back} withdrawn`].toSorted());
      await log.deleteConnections([{ service: "slack", address: "T1" }]);
      assertEquals(await log.abandon("slack", "T1", before), 1);
      assertEquals(await since(), [`${again} failed`]);
      off();
    });
  });

  Deno.test("presence is never re-offered: ephemera fails once, quietly", async () => {
    await withLog(async (log) => {
      const e = (await log.publish({ ...outbound("[thinking...]"), extra: { delta: true } }))!;
      await log.setDelivery(e.id, {
        status: { state: "failed", failed_at: iso(T0 - 10 * MIN), error: "boom" },
      });
      // a transient failure with no class, ten minutes past the first rung — an ordinary
      // row would go again; this one is only true while its turn runs
      assertEquals(await log.sweep(iso(T0)), 0);
      assertEquals((await row(log, e.id)).status?.state, "failed");
    });
  });

  Deno.test("a send that failed for good is claimed once to be reported; one the ladder still offers is not", async () => {
    await withLog(async (log) => {
      // the model's own sends: the claim reads authorship off the turn key
      const mine = async (text: string, status: Record<string, string | number>) => {
        const e = (await log.publish({ ...outbound(text), payload: { turn_id: text } }))!;
        await log.setDelivery(e.id, { status: { state: "failed", ...status } });
        return e.id;
      };
      const permanent = await mine("p", { failed_at: iso(T0 - MIN), error_code: 422 });
      await mine("t", { failed_at: iso(T0 - MIN), error_code: 503 }); // offered again
      const spent = await mine("s", {
        failed_at: iso(T0 - MIN),
        error_code: 503,
        attempts: RETRY_BACKOFF_MS.length,
      });
      await failed(log, 422, MIN); // no turn: nobody's to tell
      assertEquals(await log.undelivered(iso(T0)), [permanent, spent].sort());
      assertEquals((await row(log, permanent)).status?.reported_at, iso(T0));
      assertEquals(await log.undelivered(iso(T0 + MIN)), []); // told once
    });
  });

  /** A send of the model's own, born an offer (`queued`) as the store makes it. */
  const sent = async (log: Log, text: string) =>
    (await log.publish({ ...outbound(text), payload: { turn_id: text } }))!.id;

  Deno.test("a send still not out past the stall is claimed once, queued or failed; one told, or no turn's, is not", async () => {
    await withLog(async (log) => {
      // the stall counts from when the row landed: the store's clock, not the test's
      const now = Date.now();
      const waiting = await sent(log, "w");
      const failing = await sent(log, "f");
      await log.setDelivery(failing, {
        status: { state: "failed", failed_at: iso(now), error_code: 503 },
      });
      const refused = await sent(log, "r");
      await log.setDelivery(refused, {
        status: { state: "failed", failed_at: iso(now), error_code: 422 },
      });
      assertEquals(await log.undelivered(iso(now)), [refused]); // told for good already
      const out = await sent(log, "o");
      await log.setDelivery(out, { status: { state: "dispatched", dispatched_at: iso(now) } });
      await failed(log, 503, MIN); // no turn: nobody's to tell
      assertEquals(await log.stalled(iso(now + 14 * MIN)), []);
      const later = iso(now + STALLED_AFTER_MS + MIN);
      assertEquals(await log.stalled(later), [waiting, failing].sort());
      assertEquals((await row(log, waiting)).status?.stalled_at, later);
      assertEquals(await log.stalled(iso(now + 60 * MIN)), []); // told once
    });
  });

  Deno.test("a send told stalled or undelivered, or withdrawn, that goes out after all is claimed once; one never told is not", async () => {
    await withLog(async (log) => {
      const now = Date.now();
      const stalled = await sent(log, "s");
      const taken = await sent(log, "t");
      await log.stalled(iso(now + STALLED_AFTER_MS + MIN));
      const plain = await sent(log, "p");
      // `taken` was stalled too; its withdrawal lands while its post is on the wire
      assertEquals(await log.withdraw(taken, iso(now), ANA), true);
      assertEquals(await log.corrected(iso(now)), []); // nothing is out yet
      for (const id of [stalled, plain, taken]) {
        await log.setDelivery(id, {
          external_id: `slack:T1:C1:${id}`,
          status: { state: "dispatched", dispatched_at: iso(now) },
        });
      }
      assertEquals(await log.corrected(iso(now)), [stalled, taken].sort());
      assertEquals((await row(log, stalled)).status?.corrected_at, iso(now));
      assertEquals(await log.corrected(iso(now + MIN)), []); // told once
    });
  });

  Deno.test("a withdrawn send is never offered again nor told stalled, whatever a post in flight stamps: its word is the withdrawal, claimed once", async () => {
    await withLog(async (log) => {
      const now = Date.now();
      const id = await sent(log, "w");
      // any session that can write to the room takes it back: the row names which
      const bo = { id: "bo", session_id: "mind" };
      assertEquals(await log.withdraw(id, iso(now), bo), true);
      const e = await row(log, id);
      assertEquals(
        [e.envelope.status, e.status?.withdrawn_at, e.status?.withdrawn_by],
        ["withdrawn", iso(now), bo],
      );
      assertEquals(await log.withdraw(id, iso(now), ANA), false); // once
      // the post that was already on its way fails after: the row stays taken back
      await log.setDelivery(id, {
        status: { state: "failed", failed_at: iso(T0 - 60 * MIN), error_code: 503 },
      });
      assertEquals(await log.sweep(iso(T0)), 0);
      assertEquals(await log.stalled(iso(now + 60 * MIN)), []);
      assertEquals(await log.undelivered(iso(T0)), [id]);
      assertEquals((await row(log, id)).status?.reported_at, iso(T0));
      assertEquals(await log.undelivered(iso(T0 + MIN)), []); // told once
      // one that went out is not withdrawn: it is the wire's to delete
      const out = await sent(log, "o");
      await log.setDelivery(out, {
        external_id: "slack:T1:C1:o",
        status: { state: "dispatched", dispatched_at: iso(now) },
      });
      assertEquals(await log.withdraw(out, iso(now), ANA), false);
    });
  });

  Deno.test("a withdrawal whose post was already out is no withdrawal to tell: the correction says it went", async () => {
    await withLog(async (log) => {
      const now = Date.now();
      const id = await sent(log, "r");
      assertEquals(await log.withdraw(id, iso(now), ANA), true);
      await log.setDelivery(id, {
        external_id: "slack:T1:C1:r",
        status: { state: "dispatched", dispatched_at: iso(now) },
      });
      assertEquals(await log.undelivered(iso(now)), []);
      assertEquals(await log.corrected(iso(now)), [id]);
    });
  });

  Deno.test("a removed connection's sends not out are given up for good — never offered again, the model's told — and the rest are left as they are", async () => {
    await withLog(async (log) => {
      const transient = await failed(log, 503, 2 * MIN); // a mirror's copy, the ladder's
      const waiting = await sent(log, "w"); // the model's own, still queued
      const out = await sent(log, "o");
      await log.setDelivery(out, {
        external_id: "slack:T1:C1:o",
        status: { state: "dispatched", dispatched_at: iso(T0) },
      });
      await log.upsertConnections([{ service: "slack", address: "T2" }]);
      const elsewhere = (await log.publish({
        ...outbound("x"),
        envelope: { ...outbound("x").envelope, connection_address: "T2" },
      }))!.id;
      assertEquals(await log.abandon("slack", "T1", iso(T0)), 0); // it takes them as it stands
      await log.deleteConnections([{ service: "slack", address: "T1" }]);
      assertEquals(await log.abandon("slack", "T1", iso(T0)), 2);
      for (const id of [transient, waiting]) {
        const e = await row(log, id);
        assertEquals([e.status?.state, e.status?.error_code], ["failed", 404]);
        assertEquals(e.status?.error, ABANDONED);
      }
      assertEquals((await row(log, out)).status?.state, "dispatched");
      assertEquals((await row(log, elsewhere)).status?.state, "queued");
      assertEquals(await log.sweep(iso(T0 + 2 * MIN)), 0);
      assertEquals(await log.undelivered(iso(T0)), [waiting]);
    });
  });

  Deno.test("what waits on an account is given up when the account no longer takes it: the mind's copies where it is not mirrored, all but its chat with itself where it is kept to that", async () => {
    const accounts = {
      whatsapp: ["549115550001", "549115550001"],
      telegram: ["700", "700"],
      slack: ["T1:U1", "D1"],
      microsoft: ["ana@contoso.com", "48:notes"],
    } as const;
    for (const [service, [address, self]] of Object.entries(accounts)) {
      for (const mode of MODES) {
        await withLog(async (log) => {
          const account = { service, address, agentId: "ana" };
          await log.upsertConnections([{ ...account, extra: { mirrors: { self } } }]);
          const wait = async (conversation: string, extra?: Event["extra"]) =>
            (await log.publish({
              ...outbound("x"),
              envelope: {
                service: service as Service,
                connection_address: address,
                conversation: { address: conversation },
              },
              ...(extra ? { extra } : {}),
            }))!.id;
          const copy = await wait(self, { via: { event: "e1", service: "local" } });
          const word = await wait("another chat");
          await log.upsertConnections([{ ...account, extra: modeMarks(mode) }]);
          const given = await log.abandon(service, address, iso(T0));
          const standing = [];
          for (const id of [copy, word]) standing.push((await row(log, id)).envelope.status);
          const want = {
            full: [0, "queued", "queued"],
            others: [1, "failed", "queued"],
            self: [1, "queued", "failed"],
          };
          assertEquals([given, ...standing], want[mode], `${service}, ${mode}`);
        });
      }
    }
  });
}
