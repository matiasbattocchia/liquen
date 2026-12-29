import { assertEquals, assertStringIncludes } from "@std/assert";
import { type Call, fakeDoor, refusal } from "../bridge/testing.ts";
import { door, fakeGate, pageCtx, ticket } from "../testing.ts";
import { KIND } from "./release.ts";
import { createTelegramSignIn } from "./signin.ts";

const AT = "POST /sessions/pending/p1";
const paired = {
  pairing: "p1",
  status: "paired",
  address: "777",
  phone: "5492610000002",
  session: "777@acme",
};

/** Telegram as its bridge tells it: the code is 11111, and the password is asked when the
 *  account has one; a wrong one leaves the pairing where it was. */
function telegram(opts: { password?: string; fail?: Response } = {}) {
  return fakeDoor(KIND, {
    "POST /sessions": () => opts.fail ?? { pairing: "p1", status: "needs_code" },
    [AT]: ({ body }: Call) => {
      if (body?.code !== undefined) {
        if (body.code !== "11111") return refusal(422, "code_invalid");
        return opts.password ? { pairing: "p1", status: "needs_password" } : paired;
      }
      return body?.password === opts.password ? paired : refusal(422, "password_invalid");
    },
    "GET /sessions/777@acme/people/self": { address: "777", name: "Ana", username: "ana" },
  }, { account: "777" });
}

/** `doors` is told whose each door asked for is. */
const flowOf = (at: ReturnType<typeof telegram>, doors: (string | undefined)[] = []) =>
  createTelegramSignIn({
    ready: () => Promise.resolve(),
    door: (_ctx, agentId) => {
      doors.push(agentId);
      return Promise.resolve(at.door);
    },
    pollMs: 1,
  });

Deno.test("Telegram page: the number, the code (a wrong one asked again), the password, and the account lands", async () => {
  const t = ticket("t1", {
    service: "telegram",
    agentId: "ana",
    extra: { hint: "+5492610000002" },
  });
  const gate = fakeGate([t]);
  const at = telegram({ password: "hunter2" });
  const doors: (string | undefined)[] = [];
  const page = door(flowOf(at, doors), pageCtx().ctx, gate);

  const first = await (await page.get("t1")).text();
  assertStringIncludes(first, "ana&#39;s Telegram account");
  assertStringIncludes(first, `value="+5492610000002"`);

  const code = await page.post("t1", { phone: "+5492610000002" });
  assertStringIncludes(await code.text(), `autocomplete="one-time-code"`);
  const opened = at.calls.find((c) => c.path === "/sessions")!;
  assertEquals(opened.body?.phone_number, "5492610000002");

  const wrong = await page.post("t1", { code: "22222" });
  assertStringIncludes(await wrong.text(), "That code was wrong: try again.");
  const password = await page.post("t1", { code: "11111" });
  assertStringIncludes(await password.text(), "two-step verification password");
  const wrongPassword = await page.post("t1", { password: "nope" });
  assertStringIncludes(await wrongPassword.text(), "That password was wrong");

  const done = await page.post("t1", { password: "hunter2" });
  assertStringIncludes(await done.text(), "Telegram @ana (777) is connected.");
  assertEquals(gate.seen.judged, [{
    ticket: "t1",
    who: { address: "777", phone: "5492610000002" },
  }]);
  assertEquals(gate.seen.landed, [{ ticket: "t1", account: "777" }]);
  assertEquals([at.connections[0].address, at.connections[0].agentId], ["777", "ana"]);
  assertEquals(new Set(doors), new Set(["ana"]));
});

Deno.test("Telegram page: an account the ticket refuses is told so, and is not connected", async () => {
  const gate = fakeGate([ticket("t1", { service: "telegram", agentId: "ana" })], {
    refuse: "paired 777, which is not ana's number",
  });
  const at = telegram();
  const page = door(flowOf(at), pageCtx().ctx, gate);
  await (await page.post("t1", { phone: "+5492610000002" })).body?.cancel();
  const res = await page.post("t1", { code: "11111" });
  assertEquals(res.status, 403);
  assertStringIncludes(await res.text(), "which is not ana&#39;s number");
  assertEquals(at.connections, []);
});

Deno.test("Telegram page: a failure before anyone is judged asks for the number again, the ticket open", async () => {
  const gate = fakeGate([ticket("t1", { service: "telegram", agentId: "ana" })]);
  const at = telegram({ fail: refusal(422, "phone_invalid", "no account has that number") });
  const page = door(flowOf(at), pageCtx().ctx, gate);
  const res = await page.post("t1", { phone: "+1 555" });
  assertEquals(res.status, 400);
  const body = await res.text();
  assertStringIncludes(body, "Telegram said: no account has that number. Try again.");
  assertStringIncludes(body, `autocomplete="tel"`);
  assertEquals(gate.seen.failed, []);
  assertEquals((await gate.view("t1"))?.ticket, "t1");
  // a code with no sign-in waiting on it asks for the number
  const stray = await page.post("t1", { code: "11111" });
  assertStringIncludes(await stray.text(), "That step is over: give the number again.");
});

Deno.test("Telegram page: the number is filled from the row, or is the phone a grant for another must match", async () => {
  const flow = flowOf(telegram());
  const { ctx } = pageCtx([{ agentId: "ana", phone: "+54 9 261 000-0002" }]);
  assertEquals(await flow.prepare({ service: "telegram", agent: "ana" }, ctx), {
    hint: "+54 9 261 000-0002",
  });
  assertEquals(
    await flow.prepare({ service: "telegram", agent: "ana", phone: "+5492610000002" }, ctx),
    { hint: "+5492610000002" },
  );
});
