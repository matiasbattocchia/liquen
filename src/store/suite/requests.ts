import { assertEquals, assertRejects } from "@std/assert";
import type { Params, Sent } from "../requests.ts";
import { canned } from "../../testing.ts";
import { type Substrate, withStore } from "./mod.ts";

/** A request as render and mu lay one out: a marked system, a tool, `lines` of a window with
 *  its mark on the last, and the anchor closing it. */
export function request(lines: string[]): Params {
  const text = (t: string) => ({ type: "text" as const, text: t });
  const mark = { cache_control: { type: "ephemeral" as const } };
  return {
    model: "claude-x",
    max_tokens: 1024,
    messages: [{
      role: "user",
      content: [
        ...lines.slice(0, -1).map(text),
        { ...text(lines.at(-1)!), ...mark },
        { type: "mid_conv_system", content: [text("<now/>")] },
      ],
    }] as unknown as Params["messages"],
    tools: [{ name: "bash", description: "run", input_schema: { type: "object" }, ...mark }],
    system: [text("who you are"), { ...text("what you know"), ...mark }],
  };
}

export const DAY = 86_400_000;
export const iso = (ms: number) => new Date(ms).toISOString();

export const sent = (params: Params, over: Partial<Sent> = {}): Sent => ({
  created_at: iso(Date.now()),
  since: iso(Date.now()),
  agent_id: "ana",
  turn_id: "t1",
  kind: "think",
  provider: "anthropic",
  version: "0.0.0",
  params,
  ...over,
});

export function requestsSuite(s: Substrate): void {
  Deno.test("requests: one is read back key for key, by its id or its step, with what it was drawn from and what it got", async () => {
    await withStore(s, async (log) => {
      const params = request(["hola", "¿qué tal? 🌱"]);
      const since = iso(Date.now() - DAY);
      const drawn = { session: "mind", zone: "America/Montevideo" };
      const id = await log.keepRequest(sent(params, { since, drawn }));
      const open = await log.keptRequest(id);
      assertEquals(JSON.stringify(open!.params), JSON.stringify(params));
      assertEquals(open!.answer, undefined); // the call has not ended
      const message = canned([{ kind: "assistant", text: "bien" }]);
      await log.answerRequest(id, { message });
      const kept = (await log.keptRequest("t1"))!;
      assertEquals(
        { ...kept, hash: "", params: null, created_at: "", answer: null },
        {
          id,
          created_at: "",
          agent_id: "ana",
          turn_id: "t1",
          kind: "think",
          provider: "anthropic",
          version: "0.0.0",
          since,
          hash: "",
          params: null,
          drawn,
          answer: null,
        } as unknown,
      );
      assertEquals(JSON.stringify(kept.answer), JSON.stringify({ message }));
      assertEquals(await log.keptRequest("nothing"), undefined);
    });
  });

  Deno.test("requests: the same one sent again for its step is one row, its last answer standing; another for the step is a row of its own, and the last is the step's", async () => {
    await withStore(s, async (log) => {
      const first = await log.keepRequest(sent(request(["a", "b"])));
      await log.answerRequest(first, { error: "overloaded", status: 529 });
      assertEquals((await log.keptRequest("t1"))!.answer, { error: "overloaded", status: 529 });
      assertEquals(await log.keepRequest(sent(request(["a", "b"]))), first);
      const redrawn = await log.keepRequest(sent(request(["a", "left out"])));
      assertEquals((await log.keptRequest("t1"))!.id, redrawn);
      // the same words for another step are that step's
      const other = await log.keepRequest(sent(request(["a", "b"]), { turn_id: "t2" }));
      assertEquals(new Set([first, redrawn, other]).size, 3);
    });
  });

  Deno.test("requests: the retention takes one by its oldest line, and the blocks no other carries; what one still standing carries stays", async () => {
    await withStore(s, async (log) => {
      const now = Date.now();
      const old = iso(now - 60 * DAY);
      const past = await log.keepRequest(sent(request(["old", "shared"]), { since: old }));
      await log.answerRequest(past, { message: canned([{ kind: "assistant", text: "then" }]) });
      const params = request(["shared", "new"]);
      const stands = await log.keepRequest(sent(params, { turn_id: "t2" }));
      // a block both carry, kept last by the older: its moment is still the younger's
      await log.keepRequest(sent(request(["new", "old"]), { turn_id: "t3", since: old }));

      const done = await log.expire(iso(now), 30, []);
      assertEquals(done.requests, 2);
      assertEquals(await log.keptRequest(past), undefined);
      assertEquals(
        JSON.stringify((await log.keptRequest(stands))!.params),
        JSON.stringify(params),
      );
      // its answer finds no row, and adds none
      await log.answerRequest(past, { message: canned([{ kind: "assistant", text: "late" }]) });
      assertEquals(await log.keptRequest(past), undefined);

      assertEquals((await log.expire(iso(now + 60 * DAY), 30, [])).requests, 1);
      assertEquals(await log.keptRequest(stands), undefined);
      // and the same words are kept anew once every block of theirs is gone
      const again = await log.keepRequest(sent(params, { turn_id: "t4" }));
      assertEquals(
        JSON.stringify((await log.keptRequest(again))!.params),
        JSON.stringify(params),
      );
    });
  });

  Deno.test("requests: two processes keeping the same new blocks at once both keep them", async () => {
    await withStore(s, async (log, store) => {
      const other = await store.open();
      try {
        const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`);
        const ids = await Promise.all([
          log.keepRequest(sent(request(lines), { turn_id: "t1" })),
          other.keepRequest(sent(request(lines.toReversed()), { turn_id: "t2" })),
        ]);
        for (const [i, want] of [lines, lines.toReversed()].entries()) {
          assertEquals(
            JSON.stringify((await log.keptRequest(ids[i]))!.params),
            JSON.stringify(request(want)),
          );
        }
      } finally {
        await other.close();
      }
    });
  });

  Deno.test("requests: one the store cannot write down fails its promise and is never thrown at the caller", async () => {
    const store = await s.fresh();
    try {
      const log = await store.open();
      await log.close();
      for (
        const write of [
          () => log.keepRequest(sent(request(["a"]))),
          () => log.answerRequest("r", { error: "no" }),
        ]
      ) {
        const said = write();
        await assertRejects(() => said as Promise<unknown>);
      }
    } finally {
      await store.drop();
    }
  });
}
