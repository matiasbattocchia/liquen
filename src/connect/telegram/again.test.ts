import { assertEquals, assertRejects } from "@std/assert";
import { again, type AgainOptions, FAULT_MS } from "./again.ts";
import { refusal } from "./testing.ts";

/** A step that fails with each of `errs` in turn and then answers, and what became of it. */
function trying(errs: unknown[], over: Partial<AgainOptions> = {}) {
  const waits: number[] = [];
  const failed: unknown[] = [];
  let tries = 0;
  const step = () => {
    const err = errs[tries++];
    return err === undefined ? Promise.resolve("done") : Promise.reject(err);
  };
  const answer = again(step, {
    failed: (err) => failed.push(err),
    wanted: () => true,
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
    ...over,
  });
  return { answer, waits, failed, tries: () => tries };
}

const LOCKED = new Error("database is locked");

Deno.test("telegram again: a step is tried until it goes through, each wait twice the last up to the cap", async () => {
  const step = trying(Array(8).fill(LOCKED));
  assertEquals(await step.answer, "done");
  assertEquals(step.waits, [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
  assertEquals(step.failed.length, 8);
});

Deno.test("telegram again: Telegram's own wait is waited, and its refusal is final at once", async () => {
  const flood = trying([refusal(420, "FLOOD_WAIT_17")]);
  assertEquals(await flood.answer, "done");
  assertEquals(flood.waits, [17_000]);
  const refused = trying([refusal(400, "FILE_REFERENCE_EXPIRED")]);
  await assertRejects(() => refused.answer, Error, "FILE_REFERENCE_EXPIRED");
  assertEquals([refused.tries(), refused.failed.length], [1, 0]);
  // its servers' errors, and a limit with no seconds, are neither
  const servers = trying([refusal(500, "RPC_CALL_FAIL"), refusal(420, "SLOWMODE_WAIT_30")]);
  assertEquals(await servers.answer, "done");
});

Deno.test("telegram again: what keeps failing is final past its time, but for an outage's", async () => {
  const faulty = trying(Array(1_000).fill(LOCKED));
  await assertRejects(() => faulty.answer, Error, "database is locked");
  assertEquals(faulty.waits.reduce((sum, ms) => sum + ms, 0) <= FAULT_MS, true);
  const away = trying(Array(1_000).fill(LOCKED), { outage: () => Promise.resolve(true) });
  assertEquals(await away.answer, "done");
  assertEquals(away.tries(), 1_001);
});

Deno.test("telegram again: a step that matters no more is let go, asked before and after the wait", async () => {
  const gone = trying([LOCKED], { wanted: () => false });
  assertEquals(await gone.answer, undefined);
  assertEquals([gone.tries(), gone.waits], [1, []]);
  let asked = 0;
  const stopped = trying([LOCKED], { wanted: () => ++asked < 2 });
  assertEquals(await stopped.answer, undefined);
  assertEquals([stopped.tries(), stopped.waits], [1, [1_000]]);
});
