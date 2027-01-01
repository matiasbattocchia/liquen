import { assertEquals, assertRejects } from "@std/assert";
import { DispatchError } from "../errors.ts";
import { Unreached } from "../http.ts";
import { again, askFor, ofSession, type One, ONE_MS } from "./again.ts";
import { bridgeError, FloodWait } from "./call.ts";
import { refusal } from "./testing.ts";

const MINUTE = 60_000;

/** Work that fails with each of `errors` before it goes through, and how long each was
 *  waited out. */
function world(errors: unknown[]) {
  const waits: number[] = [];
  const failed: unknown[] = [];
  const abort = new AbortController();
  const run = () =>
    again(() => errors.length ? Promise.reject(errors.shift()) : Promise.resolve("in"), {
      signal: abort.signal,
      failed: (err) => void failed.push(err),
      sleep: (ms) => Promise.resolve(void waits.push(ms)),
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

/** One thing that never comes, asked for once a minute. `tries` asks for it so many times and
 *  answers whether it was let go; the clock stands a minute after the last. */
function never() {
  const one: One = {};
  const at = { now: 0, err: new Error("no answer") as unknown };
  const deps = {
    letGo: () => {},
    now: () => at.now,
  };
  const tries = async (times: number): Promise<boolean> => {
    for (let i = 0; i < times; i++) {
      const left = await askFor(one, () => Promise.reject(at.err), deps).catch(() => "waited for");
      at.now += MINUTE;
      if (left === undefined) return true;
    }
    return false;
  };
  return { at, tries };
}
const RUN = ONE_MS / MINUTE;

Deno.test("askFor: what fails for so long by its own fault is let go, and what is refused at once", async () => {
  const { at, tries } = never();
  assertEquals([await tries(RUN), await tries(1)], [false, true]);
  at.err = await bridgeError(refusal(403, "forbidden"));
  assertEquals(await tries(1), true);
});

Deno.test("askFor: what says nothing of the thing is no part of how long it failed, which is counted from the start after it", async () => {
  const down = await bridgeError(refusal(503, "not_connected"));
  for (const other of [down, new FloodWait("wait", 30)]) {
    const { at, tries } = never();
    const { err } = at;
    assertEquals(await tries(RUN), false);
    at.err = other;
    assertEquals(await tries(RUN * 3), false); // however long that lasts
    at.err = err;
    assertEquals([await tries(RUN), await tries(1)], [false, true]);
  }
  // nor when it comes and goes
  const { at, tries } = never();
  const { err } = at;
  for (let i = 0; i < RUN * 3; i++) {
    at.err = i % 2 === 0 ? err : down;
    assertEquals(await tries(1), false);
  }
});

Deno.test("askFor: the time in which nobody asked is no failure, the bridge away or the machine asleep", async () => {
  const { at, tries } = never();
  assertEquals(await tries(1), false);
  at.now += ONE_MS;
  assertEquals([await tries(RUN), await tries(1)], [false, true]);
  // asleep: the wall clock alone runs on
  const wall = Date.now;
  const one: One = {};
  const ask = () =>
    askFor(one, () => Promise.reject(new Error("no answer")), {
      letGo: () => {},
    });
  try {
    await assertRejects(ask, Error, "no answer");
    Date.now = () => wall() + ONE_MS;
    await assertRejects(ask, Error, "no answer");
  } finally {
    Date.now = wall;
  }
});

Deno.test("ofSession: a token refused, a session gone, a rate limit and a bridge that does not serve say nothing of what was asked for", async () => {
  const of = async (status: number, code: string) =>
    ofSession(await bridgeError(refusal(status, code)));
  assertEquals(
    [await of(401, "unauthorized"), await of(404, "unknown_session"), await of(429, "slow")],
    [true, true, true],
  );
  for (const code of ["not_connected", "keys_unavailable", "standby"]) {
    assertEquals(await of(503, code), true, code);
  }
  // no word of the bridge's: what stands between it and here
  for (const status of [404, 500, 502, 503]) {
    const err = await bridgeError(new Response("no route", { status }));
    assertEquals(ofSession(err), true, String(status));
  }
  for (
    const [status, code] of [
      [403, "forbidden"],
      [404, "gone"],
      [500, "internal"],
      [503, "upstream"],
      [503, "unavailable"],
    ] as const
  ) assertEquals(await of(status, code), false, code);
  // a bridge nobody reached, and one that heard and did not answer
  assertEquals([false, true].map((asked) => ofSession(new Unreached("away", asked))), [
    true,
    false,
  ]);
  assertEquals(ofSession(new Error("cut off")), false);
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
