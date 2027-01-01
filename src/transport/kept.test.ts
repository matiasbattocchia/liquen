import { assertEquals, assertRejects } from "@std/assert";
import type { CallMeta } from "../mu.ts";
import type { Answer, Sent } from "../store/requests.ts";
import { request } from "../store/suite/requests.ts";
import { canned } from "../testing.ts";
import { kept } from "./kept.ts";

const SOURCE = { since: "2026-07-16T00:00:00.000Z", drawn: { session: "mind" } };
const THINK: CallMeta = { turn_id: "t1", kind: "think", source: SOURCE };
const settled = () => new Promise((r) => setTimeout(r, 0));

/** A store that remembers what it was asked. */
function shelf() {
  const sent: Sent[] = [];
  const answers: [string, Answer][] = [];
  return {
    sent,
    answers,
    keepRequest: (r: Sent) => Promise.resolve(`r${sent.push(r)}`),
    answerRequest: (id: string, a: Answer) => Promise.resolve(void answers.push([id, a])),
  };
}

Deno.test("kept: a call that says what it was drawn from is kept with its answer; a decision's and a keeper's are not", async () => {
  const store = shelf();
  const message = canned([{ kind: "assistant", text: "hola" }]);
  const call = kept(() => Promise.resolve(message), store, { agentId: "ana", version: "1.0.0" });
  const params = request(["hola"]);
  assertEquals(await call(params, undefined, THINK), message);
  await call(params, undefined, { kind: "decision" });
  await call(params, undefined, { kind: "keepalive" });
  await call(params);
  await settled();
  const [{ created_at: _, ...row }] = store.sent;
  assertEquals(store.sent.length, 1);
  assertEquals(row, {
    agent_id: "ana",
    turn_id: "t1",
    kind: "think",
    version: "1.0.0",
    params,
    ...SOURCE,
  });
  assertEquals(store.answers, [["r1", { message }]]);
});

Deno.test("kept: a call that fails keeps its request and how it failed, and fails as it did", async () => {
  const store = shelf();
  const busy = Object.assign(new Error("overloaded"), { status: 529 });
  const call = kept(() => Promise.reject(busy), store);
  assertEquals(await assertRejects(() => call(request(["a"]), undefined, THINK)), busy);
  await settled();
  assertEquals(store.answers, [["r1", { error: "overloaded", status: 529 }]]);
});

Deno.test("kept: a request the store refuses costs its call nothing, and is said once", async () => {
  const said: string[] = [];
  const message = canned([{ kind: "assistant", text: "hola" }]);
  const call = kept(() => Promise.resolve(message), {
    keepRequest: () => Promise.reject(new Error("disk full")),
    answerRequest: () => Promise.reject(new Error("never asked")),
  }, { say: (line, err) => said.push(`${line} ${(err as Error).message}`) });
  assertEquals(await call(request(["a"]), undefined, THINK), message);
  await settled();
  assertEquals(said, ["[requests] one was not kept: disk full"]);
});

Deno.test("kept: a checkpoint that may call no tool says which way it was told", async () => {
  const store = shelf();
  const call = kept(() => Promise.resolve(canned([])), store);
  await call(request(["a"]), undefined, { ...THINK, kind: "checkpoint", abstain: true });
  assertEquals(store.sent[0].drawn, { session: "mind", abstain: true });
});
