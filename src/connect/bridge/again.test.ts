import { assertEquals, assertRejects } from "@std/assert";
import { DispatchError } from "../errors.ts";
import { again, ofSession } from "./again.ts";
import { bridgeError, FloodWait } from "./call.ts";
import { refusal } from "./testing.ts";

/** Work that fails with each of `errors` before it goes through, and how long each was
 *  waited out. */
function world(errors: unknown[], mostMs?: number) {
  const waits: number[] = [];
  const failed: unknown[] = [];
  const abort = new AbortController();
  const run = () =>
    again(() => errors.length ? Promise.reject(errors.shift()) : Promise.resolve("in"), {
      signal: abort.signal,
      failed: (err) => void failed.push(err),
      sleep: (ms) => Promise.resolve(void waits.push(ms)),
      ...(mostMs !== undefined ? { mostMs } : {}),
    });
  return { run, waits, failed, abort };
}

Deno.test("again: a failure is waited out, twice as long each time up to a cap, and said", async () => {
  const { run, waits, failed } = world([
    ...Array.from({ length: 6 }, () => new Error("away")),
    new DispatchError("ill", 503),
    new DispatchError("slow down", 429),
  ]);
  assertEquals(await run(), "in");
  assertEquals(waits, [1, 2, 4, 8, 16, 30, 30, 30].map((s) => s * 1_000));
  assertEquals(failed.length, 8);
});

Deno.test("again: a rate limit is waited for as long as it says", async () => {
  const { run, waits } = world([new FloodWait("wait", 400), new Error("away")]);
  assertEquals(await run(), "in");
  assertEquals(waits, [400_000, 2_000]);
});

Deno.test("again: a failure is thrown once it was waited out for the most there is, a rate limit aside", async () => {
  const { run, waits } = world([
    new FloodWait("wait", 3_600),
    ...Array.from({ length: 9 }, () => new Error("ill")),
  ], 20_000);
  await assertRejects(run, Error, "ill");
  assertEquals(waits, [3_600, 2, 4, 8, 16].map((s) => s * 1_000));
});

Deno.test("ofSession: a token refused, a session gone and a rate limit say nothing of what was asked for", async () => {
  const of = async (status: number, code: string) =>
    ofSession(await bridgeError(refusal(status, code)));
  assertEquals(
    [await of(401, "unauthorized"), await of(404, "unknown_session"), await of(429, "slow")],
    [true, true, true],
  );
  assertEquals(
    [await of(403, "forbidden"), await of(404, "gone"), await of(500, "internal")],
    [false, false, false],
  );
  assertEquals(ofSession(new Error("away")), false);
});

Deno.test("again: a refusal is the last word, and so is a bridge's that does not do that", async () => {
  for (const [status, code] of [[404, "unknown_chat"], [501, "unsupported"]] as const) {
    const { run, waits } = world([await bridgeError(refusal(status, code, "no such thing"))]);
    await assertRejects(run, DispatchError, "no such thing");
    assertEquals(waits, []);
  }
});

Deno.test("again: the signal cuts a wait short, and nothing is tried after it", async () => {
  const abort = new AbortController();
  let tries = 0;
  const done = again(() => {
    tries++;
    return Promise.reject(new Error("away"));
  }, { signal: abort.signal, failed: () => {}, sleep: () => new Promise(() => {}) });
  await new Promise((r) => setTimeout(r, 0));
  abort.abort();
  assertEquals([await done, tries], [undefined, 1]);
});
