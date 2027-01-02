import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  type ConnectionRow,
  type Mode,
  modeMarks,
  modeOf,
  MODES,
} from "../../store/connections.ts";
import type { MessageEvent } from "../../types.ts";
import { BRIDGES } from "../bridges.ts";
import { fakeGate, ticket } from "../testing.ts";
import { FloodWait } from "./call.ts";
import { ingestUrlOf } from "./config.ts";
import type { BridgeKind } from "./kind.ts";
import { follow, land, openPairing, type Pairing, settle, type Step } from "./pairing.ts";
import { type Call, CAN, each, fakeDoor, refusal, type Route } from "./testing.ts";

const [WHATSAPP, TELEGRAM] = BRIDGES;

/** An account as each platform names it: a number, or a user id with its phone beside it. */
const ACCOUNT: Record<BridgeKind["service"], { address: string; phone: string }> = {
  whatsapp: { address: "5491100000000", phone: "5491100000000" },
  telegram: { address: "700100", phone: "5491100000000" },
};
const NOW = "2026-12-27T12:00:00.000Z";

const pending = (over: Partial<Pairing> = {}): Pairing => ({
  pairing: "p1",
  status: "pending",
  qr_code: "qr-one",
  ...over,
});
const paired = ({ service }: BridgeKind): Pairing => ({
  pairing: "p1",
  status: "paired",
  ...ACCOUNT[service],
  session: `${ACCOUNT[service].address}@acme`,
});

/** The world of a sign-in to `kind`'s bridge, whose account is named Ana. */
function world(
  kind: BridgeKind,
  routes: Parameters<typeof fakeDoor>[1] = {},
  opts: Parameters<typeof fakeDoor>[2] = {},
) {
  const { address } = ACCOUNT[kind.service];
  return fakeDoor(kind, {
    "POST /sessions": pending(),
    [`GET /sessions/${address}@acme/people/self`]: { address, name: "Ana Paz" },
    ...routes,
  }, { account: address, ...opts });
}

const asks = (calls: Call[], what: string) =>
  calls.filter((c) => `${c.method} ${c.path}` === what).map((c) => c.body);

Deno.test("openPairing: the tenant, the way the traffic comes and where, and no owner; with no mode asked, no rule", async () => {
  for (const kind of BRIDGES) {
    const { door, calls } = world(kind);
    await openPairing(door, { agent: "ana", phone: "+54 9 11 0000-0000" });
    const [body] = asks(calls, "POST /sessions");
    const { history_since, ...rest } = body!;
    assertEquals(rest, {
      owner: "acme",
      phone_number: "5491100000000",
      delivery: "push",
      webhook_url: `http://localhost:8787/${kind.service}/ingest`,
    });
    assertEquals(typeof history_since, "string");
  }
});

Deno.test("openPairing: an org no bridge can post to is asked, and names no address", async () => {
  const { door, calls } = world(TELEGRAM, {}, {
    cfg: { delivery: "pull", organizationId: "named", historyDays: 0 },
  });
  await openPairing(door, {});
  assertEquals(asks(calls, "POST /sessions"), [
    { owner: "named", delivery: "pull", no_history: true },
  ]);
});

Deno.test("openPairing: a sign-in that says how the account is connected has it heard so from its first line", async () => {
  for (const kind of BRIDGES) {
    for (const mode of MODES) {
      const { door, calls } = world(kind);
      await openPairing(door, { agent: "ana", mode });
      assertEquals(
        asks(calls, "POST /sessions")[0]!.filter,
        mode === "self"
          ? { revision: "self", mode: "none", watch: ["self"], ignore: [] }
          : { revision: "all", mode: "all", watch: [], ignore: [] },
      );
      // a shared one is heard whole: a member may write from any chat
      const shared = world(kind);
      await openPairing(shared.door, { mode });
      assertEquals(asks(shared.calls, "POST /sessions")[0]!.filter, {
        revision: "all",
        mode: "all",
        watch: [],
        ignore: [],
      });
      assertEquals(
        asks(shared.calls, "POST /sessions")[0]!.no_history,
        mode === "self" ? true : undefined,
      );
    }
    // a bridge that keeps no rule is named none
    const { door, calls } = world(kind, { "GET /capabilities": { ...CAN, filter: undefined } });
    await openPairing(door, { agent: "ana", mode: "self" });
    assertEquals("filter" in asks(calls, "POST /sessions")[0]!, false);
  }
});

Deno.test("openPairing: a bridge before liquen's contract pairs nobody", async () => {
  const { door, calls } = world(WHATSAPP, { "GET /capabilities": { contract: "1" } });
  await assertRejects(
    () => openPairing(door, {}),
    Error,
    "needs a newer release of open-bsp-whatsmeow",
  );
  assertEquals(asks(calls, "POST /sessions"), []);
});

Deno.test("openPairing: history from where the listening stopped on its number, within historyDays; none for --self", async () => {
  // the number is the one on the agent's row; the log last heard it yesterday
  const heard = new Date(Date.now() - 86_400_000).toISOString();
  const known = world(WHATSAPP, {}, { heard, phone: "+54 9 11 0000-0000" });
  await openPairing(known.door, { agent: "ana" });
  assertEquals(asks(known.calls, "POST /sessions")[0]!.history_since, heard);
  assertEquals([known.read[0].service, known.read[0].connection], ["whatsapp", "5491100000000"]);

  // one whose number nobody knows is asked the whole window
  const unknown = world(WHATSAPP, {}, { heard });
  const before = Date.now();
  await openPairing(unknown.door, { agent: "ana" });
  const since = Date.parse(String(asks(unknown.calls, "POST /sessions")[0]!.history_since));
  const window = 60 * 86_400_000;
  assertEquals(since >= before - window && since <= Date.now() - window, true);

  // asked for now, or how the account was kept already
  const row = { service: "whatsapp", address: "5491100000000", agentId: "ana" };
  const kept = { ...row, extra: modeMarks("self") };
  for (const [rows, mode] of [[[], "self"], [[kept], undefined]] as const) {
    const self = world(WHATSAPP, {}, { heard, phone: "5491100000000", rows: [...rows] });
    await openPairing(self.door, { agent: "ana", ...(mode ? { mode } : {}) });
    assertEquals(asks(self.calls, "POST /sessions")[0]!.no_history, true);
    assertEquals(self.read, []); // nothing to read where the listening stopped
  }
});

Deno.test("openPairing: an account is found by its number where the platform calls it something else, whoever gives the number", async () => {
  const heard = new Date(Date.now() - 86_400_000).toISOString();
  const { address, phone } = ACCOUNT.telegram;
  const row = { service: "telegram", address, agentId: "ana" };
  const other = { ...row, address: "700999", extra: { phone: "5491100000999" } };
  for (const by of [{ asked: phone }, { declared: phone }]) {
    const signIn = async (extra: Record<string, unknown>) => {
      const rows = [other, { ...row, extra: { phone, ...extra } }];
      const w = world(TELEGRAM, {}, { heard, rows, phone: by.declared });
      await openPairing(w.door, { agent: "ana", phone: by.asked });
      return { body: asks(w.calls, "POST /sessions")[0]!, read: w.read };
    };
    const { body, read } = await signIn({});
    assertEquals([body.history_since, read[0].connection], [heard, address]);
    assertEquals((await signIn(modeMarks("self"))).body.no_history, true);
  }
});

Deno.test("follow: what the pairing shows as it changes, until the account is in", async () => {
  const { door } = world(WHATSAPP, {
    "GET /sessions/pending/p1": each(pending({ qr_code: "qr-two" }), paired(WHATSAPP)),
  });
  const seen: (string | undefined)[] = [];
  const show = (p: Pairing) => void seen.push(p.qr_code);
  assertEquals(await follow(door, pending(), { show }, { pollMs: 1 }), {
    address: "5491100000000",
    session: "5491100000000@acme",
    phone: "5491100000000",
  });
  assertEquals(seen, ["qr-one", "qr-two"]);
});

Deno.test("follow: a bridge that for a moment does not say how the pairing stands is asked again, for a minute, and one that refuses is not", async () => {
  // a proxy in front of it, and the bridge itself on its way up
  const proxy = () => new Response("<h1>Bad gateway</h1>", { status: 502 });
  const nobody = () => Promise.reject(new Error("connection refused"));
  for (const kind of BRIDGES) {
    /** What comes of a pairing whose polls are answered so, one every ten seconds. */
    const followed = async (...polls: Route[]) => {
      const { door, calls } = world(kind, { "GET /sessions/pending/p1": each(...polls) });
      let at = 0;
      const now = () => at += 10_000;
      const how = await follow(door, pending(), {}, { pollMs: 1, now }).then(
        ({ address }) => address,
        (err) => err.message,
      );
      return [how, asks(calls, "GET /sessions/pending/p1").length];
    };
    const { address } = ACCOUNT[kind.service];
    const answered = () => pending();
    assertEquals(await followed(proxy, nobody, proxy, paired(kind)), [address, 4]);
    // each answer starts the minute again
    const turns = Array.from({ length: 20 }, () => [proxy, answered]).flat();
    assertEquals(await followed(...turns, paired(kind)), [address, 41]);
    assertStringIncludes(String((await followed(nobody))[0]), "connection refused");
    assertEquals(await followed(refusal(404, "unknown_pairing", "it is over")), ["it is over", 1]);
  }
});

Deno.test("follow: the code and the password the platform asks for, a wrong one asked again", async () => {
  const steps = "POST /sessions/pending/p1";
  const { door, calls } = world(TELEGRAM, {
    [steps]: each(
      refusal(422, "code_invalid"),
      pending({ status: "needs_password" }),
      refusal(422, "password_invalid"),
      paired(TELEGRAM),
    ),
  });
  const asked: [Step, boolean][] = [];
  const given = ["22222", "11111", "nope", "hunter2"];
  const { address } = await follow(door, pending({ status: "needs_code" }), {
    give: (step, wrong) => {
      asked.push([step, wrong]);
      return Promise.resolve(given[asked.length - 1]);
    },
  });
  assertEquals(address, "700100");
  assertEquals(asked, [
    ["code", false],
    ["code", true],
    ["password", false],
    ["password", true],
  ]);
  assertEquals(asks(calls, steps), [
    { code: "22222" },
    { code: "11111" },
    { password: "nope" },
    { password: "hunter2" },
  ]);
});

Deno.test("follow: a pairing that failed, a flood and a step nobody can answer end it, saying why", async () => {
  const over = world(WHATSAPP, {
    "GET /sessions/pending/p1": pending({ status: "error", error: "pairing timed out" }),
  });
  await assertRejects(
    () => follow(over.door, pending(), {}, { pollMs: 1 }),
    Error,
    "pairing failed: pairing timed out",
  );
  const flood = world(TELEGRAM, {
    "POST /sessions/pending/p1": refusal(429, "rate_limited", "wait", { retry_after: 90 }),
  });
  const code = pending({ status: "needs_code" });
  await assertRejects(
    () => follow(flood.door, code, { give: () => Promise.resolve("1") }),
    FloodWait,
  );
  await assertRejects(() => follow(flood.door, code, {}), Error, "asks for a code");
});

Deno.test("land: a member's account is one row at its address, theirs, with its self chat, its rule first and the note after", async () => {
  for (const kind of BRIDGES) {
    const { address, phone } = ACCOUNT[kind.service];
    const session = `${address}@acme`;
    const w = world(kind);
    const who = await land(
      w.door,
      { address, session, phone },
      { agent: "ana" },
      NOW,
    );
    assertEquals(who, `Ana Paz (${address})`);
    assertEquals(asks(w.calls, `PUT /sessions/${session}/filter`), [
      { revision: "all", mode: "all", watch: [], ignore: [] },
    ]);
    const { connected_at, history, ...extra } = w.connections[0].extra!;
    assertEquals(typeof connected_at, "string");
    const since = new Date(Date.parse(NOW) - 60 * 86_400_000).toISOString();
    assertEquals(history, { since });
    assertEquals([{ ...w.connections[0], extra }], [{
      service: kind.service,
      address,
      agentId: "ana",
      extra: {
        state: "connected",
        error: null,
        session,
        phone,
        organization_id: "acme",
        delivery: "push",
        mirrors: { self: address },
        self_only: null,
        unmirrored: false,
      },
    }]);
    assertEquals(w.connections.slice(1), [
      { service: kind.service, address, extra: { name: "Ana Paz" } },
    ]);
    assertEquals(w.memberships, [
      { service: kind.service, connection: address, conversation: "connect", agentId: "ana" },
    ]);
    // the note is what the running connection takes the account up by
    const note = w.published[0] as MessageEvent;
    assertEquals(note.envelope.connection_address, address);
    assertEquals(note.envelope.sender?.address, `${kind.service}-connect`);
    assertEquals(note.parts, [{
      type: "text",
      kind: "text",
      text: `${kind.label} connected: Ana Paz (${address}) → ana`,
    }]);
  }
});

Deno.test("land: a session still connecting cannot name its account: it is in by its address, and asked once its row stands", async () => {
  for (const kind of BRIDGES) {
    const { address } = ACCOUNT[kind.service];
    const self = `GET /sessions/${address}@acme/people/self`;
    let standing = 0;
    const w = world(kind, {
      [self]: () => {
        standing = w.connections.length;
        return refusal(503, "not_connected", "the session is not connected");
      },
    });
    const who = await land(w.door, { address, session: `${address}@acme` }, { agent: "ana" }, NOW);
    assertEquals(who, address);
    assertEquals(standing, 1);
    assertEquals(w.connections.length, 1);
    assertEquals("name" in w.connections[0].extra!, false);
    const [part] = (w.published[0] as MessageEvent).parts;
    assertEquals(
      part.type === "text" && part.text,
      `${kind.label} connected: ${address} → ana`,
    );
  }
});

Deno.test("land: --self hears its chat with itself alone, marks the row and imports no history", async () => {
  for (const kind of BRIDGES) {
    const { address } = ACCOUNT[kind.service];
    const session = `${address}@acme`;
    const w = world(kind, { "GET /capabilities": CAN });
    await land(w.door, { address, session }, { agent: "ana", mode: "self" }, NOW);
    assertEquals(asks(w.calls, `PUT /sessions/${session}/filter`), [
      { revision: "self", mode: "none", watch: ["self"], ignore: [] },
    ]);
    assertEquals(w.connections[0].extra?.self_only, true);
    assertEquals("history" in w.connections[0].extra!, false);
    const note = w.published[0] as MessageEvent;
    assertStringIncludes(
      note.parts[0].type === "text" ? note.parts[0].text : "",
      "→ ana, its chat with itself alone",
    );
  }
});

Deno.test("land: --others is a whole account in everything but its row's mark and the note", async () => {
  for (const kind of BRIDGES) {
    const { address } = ACCOUNT[kind.service];
    const account = { address, session: `${address}@acme` };
    const [full, others] = [world(kind), world(kind)];
    await land(full.door, account, { agent: "ana", mode: "full" }, NOW);
    await land(others.door, account, { agent: "ana", mode: "others" }, NOW);
    assertEquals(others.calls, full.calls); // every chat heard, its history asked
    const said = (w: typeof full) => {
      const { connected_at: _, unmirrored, history, ...extra } = w.connections[0].extra!;
      return { ...w.connections[0], extra, unmirrored, owed: history !== undefined };
    };
    assertEquals(said(others), { ...said(full), unmirrored: true });
    const note = others.published[0] as MessageEvent;
    assertStringIncludes(
      note.parts[0].type === "text" ? note.parts[0].text : "",
      "→ ana, the mind not mirrored on it",
    );
  }
});

Deno.test("land: an account signed in again stays as it was, unless the sign-in says", async () => {
  for (const kind of BRIDGES) {
    const { address } = ACCOUNT[kind.service];
    const account = { address, session: `${address}@acme` };
    for (const kept of MODES) {
      const row = { service: kind.service, address, agentId: "ana", extra: modeMarks(kept) };
      const w = world(kind, {}, { rows: [row] });
      await land(w.door, account, { agent: "ana" }, NOW);
      assertEquals(modeOf(w.connections[0]), kept);
      w.connections.length = 0;
      await land(w.door, account, { agent: "ana", mode: "full" }, NOW);
      assertEquals(w.connections[0].extra?.self_only, null);
      assertEquals(w.connections[0].extra?.unmirrored, false);
    }
  }
});

Deno.test("land: a shared account is nobody's: a credentialed row, no membership and no self chat", async () => {
  for (const kind of BRIDGES) {
    const { address } = ACCOUNT[kind.service];
    const session = `${address}@acme`;
    for (const mode of [undefined, ...MODES]) {
      const w = world(kind, { "GET /capabilities": CAN });
      await land(w.door, { address, session }, { ...(mode ? { mode } : {}) }, NOW);
      assertEquals(w.connections[0].agentId, undefined);
      assertEquals(w.connections[0].credentialKey, `${kind.service}:${address}`);
      assertEquals(w.connections[0].extra?.mirrors, undefined);
      assertEquals(modeOf(w.connections[0]), mode ?? "others");
      assertEquals(w.memberships, []);
      // its members may write from any chat, so it is heard whole
      assertEquals(asks(w.calls, `PUT /sessions/${session}/filter`)[0]?.revision, "all");
      const [part] = (w.published[0] as MessageEvent).parts;
      const said = part.type === "text" ? part.text : "";
      assertStringIncludes(said, "→ the org");
      assertEquals(said.includes("steering their own agent"), mode === "full" || mode === "self");
    }
  }
});

Deno.test("a sign-in asks from where an earlier one did, within historyDays, and one of an account removed since from where the listening stopped", async () => {
  const at = Date.now();
  const day = (n: number) => new Date(at - n * 86_400_000).toISOString();
  const NOW = day(0);
  const heard = day(1);
  const history = { since: day(20) };
  for (const kind of BRIDGES) {
    const { address } = ACCOUNT[kind.service];
    const signIn = async (extra: Record<string, unknown>, mode?: Mode, deletedAt?: string) => {
      const row = { service: kind.service, address, agentId: "ana", extra, deletedAt };
      const w = world(kind, {}, { heard, rows: [row] });
      await openPairing(w.door, { agent: "ana", ...(mode ? { mode } : {}) });
      const [asked] = asks(w.calls, "POST /sessions");
      const account = { address, session: `${address}@acme` };
      await land(w.door, account, { agent: "ana", ...(mode ? { mode } : {}) }, NOW);
      return { asked: asked!.history_since, owed: w.connections[0].extra!.history };
    };
    // none asked for before: from where the listening stopped
    assertEquals(await signIn({}), { asked: heard, owed: { since: heard } });
    // lines heard since say nothing of what was not brought
    assertEquals(await signIn({ history }, "others"), { asked: history.since, owed: history });
    // and one that imports none leaves it owed as it was
    assertEquals(await signIn({ history }, "self"), { asked: undefined, owed: undefined });
    // however long it was owed, a sign-in asks no further back than the window
    const old = await signIn({ history: { since: day(425) } });
    assertEquals(old.owed, { since: day(60) });
    assertEquals(Date.parse(String(old.asked)) - Date.parse(day(60)) < 60_000, true);
    // what was owed of an account that was removed is owed no more
    assertEquals((await signIn({ history }, undefined, day(2))).owed, { since: heard });
    assertEquals((await signIn({ history }, "self", day(2))).owed, null);
  }
});

Deno.test("a sign-in to a bridge whose pairings bring no history is asked for none and owes none", async () => {
  for (const kind of BRIDGES) {
    const { address } = ACCOUNT[kind.service];
    const w = world(kind, {
      "GET /capabilities": { ...CAN, history: { at_pairing: false } },
    });
    await openPairing(w.door, { agent: "ana" });
    const [body] = asks(w.calls, "POST /sessions");
    assertEquals([body!.history_since, body!.no_history], [undefined, undefined]);
    await land(w.door, { address, session: `${address}@acme` }, { agent: "ana" }, NOW);
    assertEquals("history" in w.connections[0].extra!, false);
  }
});

Deno.test("settle: the ticket judges the account by its address and its phone, and it lands", async () => {
  for (const kind of BRIDGES) {
    const { address, phone } = ACCOUNT[kind.service];
    const t = ticket("t1", {
      service: kind.service,
      agentId: "ana",
      extra: { mode: "others" },
    });
    const gate = fakeGate([t]);
    const w = world(kind);
    const done = await settle(
      w.door,
      { address, phone, session: `${address}@acme` },
      t,
      gate,
      NOW,
    );
    assertEquals(done, { who: `Ana Paz (${address})` });
    assertEquals(gate.seen.judged, [{ ticket: "t1", who: { address, phone } }]);
    assertEquals(gate.seen.landed, [{ ticket: "t1", account: address }]);
    assertEquals(w.connections[0].agentId, "ana");
    assertEquals(modeOf(w.connections[0]), "others"); // as the ticket asked
  }
});

Deno.test("settle: a refused account writes nothing and its session ends; one a connection stands on goes on, hearing what its row says", async () => {
  for (const kind of BRIDGES) {
    const { address } = ACCOUNT[kind.service];
    const session = `${address}@acme`;
    const t = ticket("t1", { service: kind.service, agentId: "ana", extra: { mode: "self" } });
    const sols: ConnectionRow = { service: kind.service, address, agentId: "sol" };
    for (const rows of [[], [sols], [{ ...sols, extra: modeMarks("self") }]]) {
      const w = world(kind, {}, { rows });
      const gate = fakeGate([t], { refuse: `${address} is sol's` });
      const done = await settle(w.door, { address, session }, t, gate, NOW);
      assertEquals(done, { refused: `${address} is sol's` });
      assertEquals([w.connections, w.memberships, w.published], [[], [], []]);
      const [call, ...more] = w.calls;
      assertEquals(more, []);
      if (rows.length) {
        assertEquals([call.method, call.path], ["PUT", `/sessions/${session}/filter`]);
        assertEquals(call.body?.revision, modeOf(rows[0]) === "self" ? "self" : "all");
      } else assertEquals([call.method, call.path], ["DELETE", `/sessions/${session}`]);
    }
  }
});

Deno.test("an account that is in and cannot be connected leaves no session behind, whichever door it came by and wherever it failed", async () => {
  for (const kind of BRIDGES) {
    const { address } = ACCOUNT[kind.service];
    const account = { address, session: `${address}@acme` };
    const ends = `DELETE /sessions/${address}@acme`;
    const ended = (calls: Call[]) => asks(calls, ends).length;
    const t = ticket("t1", { service: kind.service, agentId: "ana" });

    // the bridge takes no rule for it
    const down = {
      [`PUT /sessions/${address}@acme/filter`]: () =>
        refusal(503, "not_connected", "the line is down"),
    };
    const page = world(kind, down);
    const gate = fakeGate([t]);
    assertEquals(await settle(page.door, account, t, gate, NOW), { refused: "the line is down" });
    assertEquals(gate.seen.failed, [{ ticket: "t1", why: "the line is down" }]);
    assertEquals([page.connections, ended(page.calls)], [[], 1]);
    const terminal = world(kind, down);
    const asked = { agent: "ana" };
    await assertRejects(() => land(terminal.door, account, asked, NOW), Error, "the line is down");
    assertEquals([terminal.connections, ended(terminal.calls)], [[], 1]);

    // the log takes no row, or cannot say whose it may be
    const full = world(kind);
    full.door.log.upsertConnections = () => Promise.reject(new Error("the log is away"));
    await assertRejects(() => land(full.door, account, asked, NOW), Error, "the log is away");
    assertEquals(ended(full.calls), 1);
    const away = world(kind);
    const nobody = { ...fakeGate([t]), judge: () => Promise.reject(new Error("the log is away")) };
    assertEquals(await settle(away.door, account, t, nobody, NOW), { refused: "the log is away" });
    assertEquals([away.connections, ended(away.calls)], [[], 1]);
  }
});

Deno.test("follow: an account that is in is answered though its sign-in lapsed meanwhile, for it has a session", async () => {
  for (const kind of BRIDGES) {
    const { door } = world(kind);
    const signal = AbortSignal.abort(new Error("it lapsed"));
    assertEquals((await follow(door, paired(kind), {}, { signal })).address, paired(kind).address);
    await assertRejects(() => follow(door, pending(), {}, { signal }), Error, "it lapsed");
  }
});

Deno.test("ingestUrlOf: the declared address, else this machine's edge", () => {
  assertEquals(
    ingestUrlOf("telegram", { ingestUrl: null }, 8787),
    "http://localhost:8787/telegram/ingest",
  );
  const declared = "http://host.docker.internal:8787/whatsapp/ingest";
  assertEquals(ingestUrlOf("whatsapp", { ingestUrl: declared }, 8787), declared);
});
