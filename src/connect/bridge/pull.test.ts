import { assertEquals, assertRejects } from "@std/assert";
import { SignedOut } from "../errors.ts";
import { pulled, pullSession } from "./pull.ts";
import { type Call, fakeBridge, refusal, type Route } from "./testing.ts";
import type { BridgePage } from "./wire.ts";

const SESSION = "700100@acme";
const AT = `POST /sessions/${SESSION}/pull`;
const page = (cursor: string): BridgePage => ({ session: SESSION, items: [], cursor });

/** A session read until `last` is taken. */
function reading(route: Route, last: string, take = (_cursor: string) => Promise.resolve()) {
  const { bridge, calls } = fakeBridge({ [AT]: route });
  const abort = new AbortController();
  const taken: string[] = [];
  const failed: unknown[] = [];
  const done = pullSession(SESSION, {
    bridge: () => Promise.resolve(bridge),
    ingest: {
      take: async ({ cursor }) => {
        await take(cursor!);
        taken.push(cursor!);
        if (cursor === last) abort.abort();
      },
    },
    onError: (err) => void failed.push(err),
    sleep: () => Promise.resolve(),
  }, abort.signal);
  return { done, taken, failed, asked: () => calls.map((c) => c.body?.after) };
}

/** A bridge owing three pages: it answers the one behind the cursor it is given. */
const owing = ({ body }: Call) =>
  page({ "": "c1", c1: "c2", c2: "c3" }[String(body?.after)] ?? "none");

Deno.test("pull: each question acknowledges the page before it, and a page is taken before the next is asked", async () => {
  const { done, taken, asked } = reading(owing, "c3");
  await done;
  assertEquals(taken, ["c1", "c2", "c3"]);
  assertEquals(asked(), ["", "c1", "c2"]);
});

Deno.test("pull: a page the log cannot take yet is taken again, the bridge asked for nothing past it", async () => {
  let away = 2;
  const { done, taken, failed, asked } = reading(owing, "c3", (cursor) => {
    if (cursor === "c2" && away-- > 0) return Promise.reject(new Error("the log is away"));
    return Promise.resolve();
  });
  await done;
  assertEquals(taken, ["c1", "c2", "c3"]);
  assertEquals(asked(), ["", "c1", "c2"]);
  assertEquals(failed.length, 2);
});

Deno.test("pull: a bridge that is away is asked the same again; a session it does not hold ends the reading", async () => {
  let calls = 0;
  const flaky = (call: Call) => ++calls === 2 ? refusal(503, "internal") : owing(call);
  const { done, asked } = reading(flaky, "c2");
  await done;
  assertEquals(asked(), ["", "c1", "c1"]);
  await assertRejects(() => reading(refusal(404, "unknown_session"), "c1").done, SignedOut);
});

Deno.test("pull: an account is asked when it was signed in to be", () => {
  assertEquals(pulled({ extra: { delivery: "pull" } }), true);
  // one whose session ended has nothing to answer until it is signed in again
  assertEquals(pulled({ extra: { delivery: "pull", state: "signed_out" } }), false);
  assertEquals(pulled({ extra: { delivery: "push" } }), false);
  assertEquals(pulled({}), false);
});
