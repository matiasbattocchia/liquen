import { assertEquals, assertRejects } from "@std/assert";
import type { Log } from "../log.ts";
import { LeaseLost, LOCK_TTL_MS } from "../lock.ts";
import type { Draft, Event } from "../../types.ts";
import type { Store, Substrate } from "./mod.ts";

export function lockSuite(s: Substrate): void {
  /** A clock the test moves (§9): every lease comparison reads it, so a TTL is aged by
   *  advancing it rather than waited out. Starts at wall time so stamps stay plausible. */
  function clock() {
    let skew = 0;
    return { now: () => Date.now() + skew, advance: (ms: number) => (skew += ms) };
  }

  /** The lock lives in the store, so a second handle on it is another process's view of
   *  the same lease (§2). */
  async function withLogs(
    fn: (a: Log, b: Log, store: Store, t: ReturnType<typeof clock>) => Promise<void>,
  ): Promise<void> {
    const store = await s.fresh();
    const t = clock();
    const a = await store.open({ now: t.now });
    const b = await store.open({ now: t.now });
    try {
      await fn(a, b, store, t);
    } finally {
      await a.close();
      await b.close();
      await store.drop();
    }
  }

  /** A holder whose PROCESS died: it took the lease and stopped heartbeating without ever
   *  releasing. Closing its view of the store is that exactly — the beats stop with it, so
   *  `seen` stands still. Returns the token the zombie would quote if it ever came back. */
  async function crashedHolder(store: Store, name: string) {
    const dead = await store.open();
    const lock = dead.lock(name);
    assertEquals(await lock.acquire(), "acquired");
    const stale = lock.lease();
    await dead.close();
    return stale;
  }

  Deno.test("acquire is exclusive; release frees; safe to release when not held", async () => {
    await withLogs(async (one, two) => {
      const a = one.lock("turn-a1");
      const b = two.lock("turn-a1"); // another process's view of the same lock

      assertEquals(await a.acquire(), "acquired");
      assertEquals(await b.acquire(), "held");
      await a.release();
      assertEquals(await b.acquire(), "acquired"); // freed — a clean acquire, not a steal
      await b.release();
      await b.release(); // idempotent — a stale steal may have removed it already
    });
  });

  Deno.test("a holder's late release never frees a successor that took the lease in the same millisecond", async () => {
    const store = await s.fresh();
    const at = Date.now();
    const log = await store.open({ now: () => at }); // every stamp reads one instant
    try {
      const first = log.lock("turn-a1");
      assertEquals(await first.acquire(), "acquired");
      await first.release(); // the turn's end drops the row
      const next = log.lock("turn-a1");
      assertEquals(await next.acquire(), "acquired");
      await first.release(); // the ended turn's off-switch, run again after its successor took over
      assertEquals(await log.lock("turn-a1").acquire(), "held");
      await next.release();
    } finally {
      await log.close();
      await store.drop();
    }
  });

  Deno.test("a LIVE holder is never stolen from, however long its turn runs", async () => {
    // the one test that must wait real time: what it proves is that the heartbeat FIRES,
    // and a timer firing is the one thing a moved clock cannot stand in for. The TTL is what a
    // loaded machine may hold a beat back for
    await withLogs(async (one, two) => {
      const working = one.lock("turn-a1", 1_500);
      assertEquals(await working.acquire(), "acquired");
      await new Promise((r) => setTimeout(r, 2_000)); // longer than a TTL, of honest work
      assertEquals(await two.lock("turn-a1", 1_500).acquire(), "held");
      assertEquals(await working.held(), true);
      await working.release();
    });
  });

  Deno.test("a crashed holder stops beating, and its lease is stolen after the TTL", async () => {
    await withLogs(async (one, _two, store, t) => {
      await crashedHolder(store, "turn-a1");
      assertEquals(await one.lock("turn-a1").acquire(), "held"); // still within the TTL
      t.advance(LOCK_TTL_MS + 1);
      const stealer = one.lock("turn-a1");
      assertEquals(await stealer.acquire(), "stolen"); // the stealer sweeps
      await stealer.release();
    });
  });

  Deno.test("a zombie cannot write the log: its turn's events are refused, the successor keeps the lease", async () => {
    await withLogs(async (one, _two, store, t) => {
      // it held the lease, was declared dead, and comes back mid-publish still quoting it
      const stale = await crashedHolder(store, "turn-a1");
      t.advance(LOCK_TTL_MS + 1);
      const successor = one.lock("turn-a1");
      assertEquals(await successor.acquire(), "stolen");

      const draft: Draft<Event> = {
        ts: new Date().toISOString(),
        type: "message",
        envelope: {
          service: "local",
          connection_address: "default",
          conversation: { address: "mind@a1" },
        },
        parts: [{ type: "text", kind: "text", text: "the turn nobody is waiting for" }],
      };
      await assertRejects(() => one.publishAndRelease([draft], stale), LeaseLost);

      // nothing landed — the successor is redoing this window, and two turns publishing one
      // window is exactly what the lease exists to prevent
      assertEquals((await one.read()).length, 0);
      assertEquals(await successor.held(), true); // and the lease it works under is untouched
      await successor.release();
    });
  });

  Deno.test("two stealers race for one stale lease: exactly one wins", async () => {
    await withLogs(async (one, two, store, t) => {
      await crashedHolder(store, "turn-a1");
      t.advance(LOCK_TTL_MS + 1);
      // the steal is ONE atomic statement, so the loser sees a fresh lease, not a second steal
      const winner = one.lock("turn-a1");
      const first = await winner.acquire();
      const second = await two.lock("turn-a1").acquire();
      assertEquals([first, second], ["stolen", "held"]);
      await winner.release();
    });
  });

  Deno.test("held: true while someone is beating, false once nobody is", async () => {
    await withLogs(async (one, _two, store, t) => {
      const probe = one.lock("turn-a1");
      assertEquals(await probe.held(), false); // nothing there
      await crashedHolder(store, "turn-a1");
      assertEquals(await probe.held(), true); // freshly stamped
      t.advance(LOCK_TTL_MS + 1);
      assertEquals(await probe.held(), false); // the beats stopped — invoke; acquire will steal
    });
  });

  Deno.test("closing the store ends every heartbeat it started", async () => {
    // an abandoned turn (stop() gave up waiting on it) must not keep beating into a DB that
    // is gone — and a process that closes its store has no holder left to speak for
    const store = await s.fresh();
    try {
      const log = await store.open();
      const lock = log.lock("turn-a1", 60);
      assertEquals(await lock.acquire(), "acquired");
      await log.close(); // no release: the sanitizer would report a beat that survived this
    } finally {
      await store.drop();
    }
  });

  Deno.test("independent agents lock independently", async () => {
    await withLogs(async (one) => {
      const a1 = one.lock("turn-a1");
      const a2 = one.lock("turn-a2");
      assertEquals(await a1.acquire(), "acquired");
      assertEquals(await a2.acquire(), "acquired"); // different agent
      await a1.release();
      await a2.release();
    });
  });

  /** A `control` row in the session's room — the order a running turn is cut by (§2). */
  const control = (conversation: string): Draft => ({
    ts: new Date().toISOString(),
    type: "control",
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: conversation },
    },
    payload: { control: "cancel" },
    parts: [{ type: "text", kind: "control", text: "/cancel" }],
  } as unknown as Draft);

  Deno.test("the lease carries the interrupt: a control row this process lands fires it at once", async () => {
    await withLogs(async (a) => {
      const lock = a.lock("turn-mind@ana");
      assertEquals(lock.signal().aborted, false); // inert before an acquire
      assertEquals(await lock.acquire(), "acquired");
      const signal = lock.signal();
      assertEquals(signal.aborted, false);
      await a.publish(control("mind@bo")); // another room: not this turn's order
      assertEquals(signal.aborted, false);
      await a.publish(control("mind@ana"));
      assertEquals(signal.aborted, true); // the publish that landed it fired it, no beat waited for
      await lock.release();
      // the next turn starts unmarked, whatever landed for the last one
      assertEquals(await lock.acquire(), "acquired");
      assertEquals(lock.signal().aborted, false);
      await lock.release();
    });
  });

  Deno.test("the lease carries the interrupt: a control row from another process rings the holder, no beat waited for", async () => {
    await withLogs(async (a, b) => {
      const lock = a.lock("turn-mind@ana"); // the stock TTL: a beat is seconds away
      assertEquals(await lock.acquire(), "acquired");
      const signal = lock.signal();
      await b.publish(control("mind@bo")); // a ring for another room reads an unmarked lease
      await b.publish(control("mind@ana"));
      const t0 = Date.now();
      while (!signal.aborted && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 5));
      assertEquals(signal.aborted, true);
      await lock.release();
    });
  });
}
