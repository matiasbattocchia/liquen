import { assert, assertEquals, assertRejects } from "@std/assert";
import { BRIDGES } from "../bridges.ts";
import { DispatchError, SignedOut, Unconfirmed } from "../errors.ts";
import { Unreached } from "../http.ts";
import {
  answerOf,
  ask,
  bridgeError,
  FloodWait,
  NotServing,
  OldBridge,
  serves,
  speaking,
  Unsupported,
} from "./call.ts";
import { CAN, fakeBridge, refusal } from "./testing.ts";

Deno.test("a call names the contract and carries the token; its body goes as JSON", async () => {
  const { bridge, calls } = fakeBridge({ "POST /x": { ok: true } });
  assertEquals<unknown>(await answerOf(bridge, "POST", "/x", { a: 1 }), { ok: true });
  assertEquals(calls[0].headers.get("bridge-contract"), "2");
  assertEquals(calls[0].headers.get("authorization"), "Bearer tok");
  assertEquals(calls[0].body, { a: 1 });
});

Deno.test("a call that is never answered ends within its bound, as one the bridge may have heard", async () => {
  const { bridge } = fakeBridge();
  const hangs =
    ((_url: string, init?: RequestInit) =>
      new Promise((_, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
      )) as unknown as typeof fetch;
  const err = await assertRejects(
    () => ask({ ...bridge, fetch: hangs }, "GET", "/x", undefined, { timeoutMs: 20 }),
    Error,
    "no answer from bridge within 20ms",
  );
  assertEquals((err as Error & { asked?: boolean }).asked, true);
});

Deno.test("a refusal is an error of the class the retry reads, in the bridge's words", async () => {
  const of = async (res: Response) => {
    const err = await bridgeError(res);
    return [err.constructor, err.code, err.message];
  };
  assertEquals(await of(refusal(422, "invalid", "an empty text")), [
    DispatchError,
    422,
    "an empty text",
  ]);
  assertEquals((await of(refusal(404, "unknown_chat"))).slice(0, 2), [DispatchError, 404]);
  assertEquals(await of(refusal(409, "in_flight", "still running")), [
    DispatchError,
    503,
    "still running",
  ]);
  assertEquals(await of(refusal(501, "unsupported", "no lists here")), [
    Unsupported,
    422,
    "no lists here",
  ]);
  assertEquals((await of(refusal(504, "unconfirmed"))).slice(0, 2), [Unconfirmed, 504]);
  // the status decides, though the body breaks off
  const broken = new ReadableStream({ start: (c) => c.error(new Error("connection reset")) });
  assertEquals((await of(new Response(broken, { status: 504 }))).slice(0, 2), [Unconfirmed, 504]);
  assertEquals((await of(refusal(404, "unknown_session", "gone"))).slice(0, 2), [SignedOut, 401]);
  assertEquals((await of(refusal(429, "rate_limited"))).slice(0, 2), [DispatchError, 429]);
  // whoever could not be seated is named
  const seats = refusal(422, "not_added", "", { not_added: [{ address: "549", message: "left" }] });
  assertEquals((await of(seats))[2], "549: left");
  // something between answered in its place
  assertEquals(await of(new Response("<h1>Bad gateway</h1>", { status: 502 })), [
    NotServing,
    502,
    "<h1>Bad gateway</h1>",
  ]);
  assertEquals((await of(new Response(null, { status: 500 })))[2], "HTTP 500");
});

Deno.test("a refusal with no code was said by something between, and is no refusal of the bridge's", async () => {
  const classOf = async (res: Response) => (await bridgeError(res)).code;
  for (const status of [400, 403, 404, 413]) {
    assertEquals(await classOf(new Response("no such page", { status })), 502);
    assertEquals(await classOf(refusal(status, "bad_request")), status);
  }
  // our own token, and a rate limit, are what their status says whoever says it
  assertEquals(await classOf(new Response(null, { status: 401 })), 401);
  assertEquals(await classOf(new Response(null, { status: 429 })), 429);
});

Deno.test("a rate limit names its seconds, in the body or beside it", async () => {
  const body = await bridgeError(refusal(429, "rate_limited", "wait", { retry_after: 30 }));
  assert(body instanceof FloodWait);
  assertEquals([body.seconds, body.code], [30, 429]);
  const header = await bridgeError(
    new Response("{}", { status: 429, headers: { "retry-after": "7" } }),
  );
  assert(header instanceof FloodWait);
  assertEquals(header.seconds, 7);
});

Deno.test("a bridge before liquen's contract, or with no word of one, is an old one, said as such", async () => {
  const [kind] = BRIDGES;
  const says = (contract: string) => ({ "GET /capabilities": { contract } });
  for (const contract of ["2.1", "2.10", "3.0"]) {
    const can = await speaking(fakeBridge(says(contract)).bridge, kind);
    assertEquals(can.contract, contract);
  }
  // at 2.0 a push is still a post for each batch, as at 1; with no such route it is older yet
  const none = { "GET /capabilities": () => new Response(null, { status: 404 }) };
  for (const routes of [says("2.0"), says("1.4"), none]) {
    await assertRejects(
      () => speaking(fakeBridge(routes).bridge, kind),
      OldBridge,
      "liquen speaks 2.1: it needs a newer release of open-bsp-whatsmeow",
    );
  }
  // where no start asks, no such route is a bridge that did not say, and never one that
  // serves nothing
  const { bridge, calls } = fakeBridge(none);
  const unsaid = await assertRejects(() => ask(bridge, "GET", "/x", undefined, { needs: "media" }));
  assertEquals([unsaid instanceof Unsupported, calls], [false, []]);
  // one that is ill is not an old one
  const ill = fakeBridge({ "GET /capabilities": refusal(500, "internal") });
  const err = await assertRejects(() => speaking(ill.bridge, kind), DispatchError);
  assertEquals(err.code, 500);
});

Deno.test("serves: a key, one under it or a word of its list; what is left out, null or empty is not served", () => {
  const can = {
    delivery: ["push"],
    chats: { list: "all", join: [] },
    history: { at_pairing: false, read: null },
    people: {},
  };
  const served = ["delivery", "delivery.push", "chats.list", "people"];
  const not = [
    ...["delivery.pull", "chats.join", "chats.join.link", "history.read", "history.at_pairing"],
    ...["members", "pairing.steps.code"],
  ];
  assertEquals(served.filter((need) => !serves(can, need)), []);
  assertEquals(not.filter((need) => serves(can, need)), []);
});

Deno.test("a call that needs what the bridge does not serve is never made, and is refused for good", async () => {
  const { bridge, calls } = fakeBridge({
    "GET /capabilities": { ...CAN, people: undefined },
    "GET /people/7": {},
  });
  const err = await assertRejects(
    () => ask(bridge, "GET", "/people/7", undefined, { needs: "people" }),
    Unsupported,
    "does not serve `people`",
  );
  assertEquals([err.code, calls], [422, []]);
});

Deno.test("a call whose bridge did not say what it serves was not made, however that question ended", async () => {
  const { bridge } = fakeBridge();
  const lost = [new Unreached("no answer", true), new Unconfirmed("gateway timeout")];
  for (const why of lost) {
    const away = { ...bridge, can: () => Promise.reject(why) };
    const err = await assertRejects(
      () => ask(away, "POST", "/x", {}, { needs: "people" }),
      DispatchError,
    );
    assertEquals([err.constructor, err.code], [DispatchError, 503]);
  }
});
