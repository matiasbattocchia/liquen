import { assert, assertEquals, assertRejects } from "@std/assert";
import { BRIDGES } from "../bridges.ts";
import { DispatchError, SignedOut, Unconfirmed } from "../errors.ts";
import { answerOf, ask, bridgeError, capabilitiesOf, FloodWait, OldBridge } from "./call.ts";
import { fakeBridge, refusal } from "./testing.ts";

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
  assertEquals(await of(refusal(422, "refused", "no such chat")), [
    DispatchError,
    422,
    "no such chat",
  ]);
  assertEquals(await of(refusal(409, "in_flight", "still running")), [
    DispatchError,
    503,
    "still running",
  ]);
  assertEquals(await of(refusal(501, "unsupported", "no lists here")), [
    DispatchError,
    422,
    "no lists here",
  ]);
  assertEquals((await of(refusal(504, "unconfirmed"))).slice(0, 2), [Unconfirmed, 504]);
  assertEquals((await of(refusal(404, "unknown_session", "gone"))).slice(0, 2), [SignedOut, 401]);
  assertEquals((await of(refusal(429, "rate_limited"))).slice(0, 2), [DispatchError, 429]);
  // whoever could not be seated is named
  const seats = refusal(422, "not_added", "", { not_added: [{ address: "549", message: "left" }] });
  assertEquals((await of(seats))[2], "549: left");
  // something between answered in its place
  assertEquals(await of(new Response("<h1>Bad gateway</h1>", { status: 502 })), [
    DispatchError,
    502,
    "<h1>Bad gateway</h1>",
  ]);
  assertEquals((await of(new Response(null, { status: 500 })))[2], "HTTP 500");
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
    const can = await capabilitiesOf(fakeBridge(says(contract)).bridge, kind);
    assertEquals(can.contract, contract);
  }
  // at 2.0 a push is still a post for each batch, as at 1; with no such route it is older yet
  for (const routes of [says("2.0"), says("1.4"), {}]) {
    await assertRejects(
      () => capabilitiesOf(fakeBridge(routes).bridge, kind),
      OldBridge,
      "liquen speaks 2.1: it needs a newer release of open-bsp-whatsmeow",
    );
  }
  // one that is ill is not an old one
  const ill = fakeBridge({ "GET /capabilities": refusal(500, "internal") });
  const err = await assertRejects(() => capabilitiesOf(ill.bridge, kind), DispatchError);
  assertEquals(err.code, 500);
});
