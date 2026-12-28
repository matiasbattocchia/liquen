import { assert, assertEquals, assertRejects } from "@std/assert";
import type { ConnectionRow } from "../../store/connections.ts";
import { DispatchError, SignedOut } from "../errors.ts";
import { dueOf, owedOf, readHistory } from "./history.ts";
import { type Call, CAN, each, fakeBridge, refusal, type Route } from "./testing.ts";
import type { BridgeBatch } from "./wire.ts";

const SESSION = "700100@acme";
const ROW: ConnectionRow = {
  service: "telegram",
  address: "700100",
  agentId: "ana",
  extra: {
    session: SESSION,
    history: {
      since: "2026-12-01T00:00:00Z",
      opened: "2026-12-19T23:58:00Z",
      until: "2026-12-20T00:00:00Z",
    },
  },
};
const READ = { history: { read: "2026-12-20T00:00:00Z" } };
const HERE = `/sessions/${SESSION}`;
const lines = (...sent: [id: string, day: string][]): BridgeBatch => ({
  organization_address: "700100",
  messages: sent.map(([external_id, day]) => ({
    external_id,
    conversation_address: "700200",
    timestamp: `2026-12-${day}T12:00:00Z`,
    content: { type: "text", kind: "text", text: external_id },
  })),
});

/** What reading `ROW`'s history brings, from a bridge with these routes; `rows` is where it
 *  writes, for a reading that throws. */
async function read(
  routes: Record<string, Route>,
  signal = new AbortController().signal,
  rows: ConnectionRow[] = [],
) {
  const { bridge, calls } = fakeBridge(routes);
  const taken: string[][] = [];
  const failed: string[] = [];
  await readHistory(ROW, SESSION, owedOf(ROW)!, {
    bridge: () => Promise.resolve(bridge),
    ingest: {
      take: ({ session, items: [{ body }] }) => {
        const batch = body as BridgeBatch;
        assertEquals([session, batch.history], [SESSION, true]);
        taken.push(batch.messages!.map((m) => m.external_id));
        return Promise.resolve();
      },
    },
    store: { upsertConnections: (r) => Promise.resolve(void rows.push(...r)) },
    onError: (err) => void failed.push(String(err)),
    sleep: () => Promise.resolve(),
  }, signal);
  return { calls, taken, failed, rows };
}

Deno.test("history: every chat's lines from where the listening stopped until the sign-in, page by page, and then it is owed no more", async () => {
  const { calls, taken, rows } = await read({
    [`GET ${HERE}/chats`]: ({ query }: Call) =>
      query.cursor
        ? { chats: [{ address: "-100", kind: "group" }] }
        : { chats: [{ address: "700200", kind: "direct" }], next_cursor: "p2" },
    [`GET ${HERE}/chats/700200/messages`]: ({ query }: Call) =>
      query.cursor
        ? { batch: lines(["c", "10"]) }
        : { batch: lines(["a", "21"], ["b", "19"]), next_cursor: "older" },
    [`GET ${HERE}/chats/-100/messages`]: { batch: lines(["d", "05"]), next_cursor: null },
  });
  assertEquals(taken, [["b"], ["c"], ["d"]]); // "a" came after the sign-in, by itself
  assertEquals(calls[2].query, { since: "2026-12-01T00:00:00Z", cursor: "" });
  assertEquals(rows, [{ service: "telegram", address: "700100", extra: READ }]);
  const mark = { ...owedOf(ROW)!, ...READ.history };
  assertEquals(owedOf({ extra: { history: mark } }), undefined);
  // a sign-in that landed while it was read is owed its own still
  const later = { ...mark, until: "2026-12-21T00:00:00Z" };
  assertEquals(owedOf({ extra: { history: later } }), later);
});

Deno.test("history: what is refused of the session, and not of a chat, ends the reading and leaves it owed", async () => {
  const chats = {
    chats: [{ address: "700200", kind: "direct" }, { address: "-3", kind: "group" }],
  };
  const ends = [
    [refusal(404, "unknown_session", "it was logged out"), SignedOut],
    [refusal(401, "unauthorized"), DispatchError],
  ] as const;
  for (const [end, kind] of ends) {
    const rows: ConnectionRow[] = [];
    const routes = {
      [`GET ${HERE}/chats`]: chats,
      [`GET ${HERE}/chats/700200/messages`]: { batch: lines(["b", "19"]) },
      [`GET ${HERE}/chats/-3/messages`]: end,
    };
    await assertRejects(() => read(routes, undefined, rows), kind);
    assertEquals(rows, []);
  }
});

Deno.test("history: an account that is signed out, or kept to its chat with itself, has none read and is owed it all the same", () => {
  assertEquals(dueOf(ROW), owedOf(ROW));
  for (const off of [{ state: "signed_out" }, { self_only: true }]) {
    const row = { ...ROW, extra: { ...ROW.extra, ...off } };
    assertEquals(dueOf(row), undefined);
    assertEquals(owedOf(row), owedOf(ROW));
  }
  // one that was removed is owed none
  assertEquals(owedOf({ ...ROW, deletedAt: "2026-12-21T00:00:00Z" }), undefined);
});

Deno.test("history: a channel only followed is left, and one the account runs is read", async () => {
  const { calls, taken } = await read({
    [`GET ${HERE}/chats`]: {
      chats: [{ address: "-1", kind: "channel" }, { address: "-2", kind: "channel", admin: true }],
    },
    [`GET ${HERE}/chats/-2/messages`]: { batch: lines(["ours", "05"]) },
  });
  assertEquals(taken, [["ours"]]);
  assertEquals(calls.length, 2);
});

/** The routes of an account whose second chat of three answers so. */
const second = (route: Route): Record<string, Route> => ({
  [`GET ${HERE}`]: { connected: true },
  [`GET ${HERE}/chats`]: {
    chats: ["-1", "-2", "-3"].map((address) => ({ address, kind: "group" })),
  },
  [`GET ${HERE}/chats/-1/messages`]: { batch: lines(["before", "05"]) },
  [`GET ${HERE}/chats/-2/messages`]: route,
  [`GET ${HERE}/chats/-3/messages`]: { batch: lines(["after", "05"]) },
});

Deno.test("history: whatever is refused of one chat is said and the chat passed over at once, in whichever words", async () => {
  const said = [
    [403, "forbidden"],
    [404, "unknown_chat"],
    [400, "bad_request"],
    [422, "refused"],
    [501, "unsupported"],
  ] as const;
  for (const [status, code] of said) {
    const { calls, taken, failed, rows } = await read(second(refusal(status, code, "not there")));
    assertEquals(taken, [["before"], ["after"]]);
    assertEquals(failed, ["Error: a chat's history is passed over: not there"]); // and not which
    assertEquals([calls.length, rows.length], [4, 1]);
  }
});

Deno.test("history: a chat that goes on failing while the session stands is waited for so long, and then passed over", async () => {
  // the platform's own error for the chat, which a bridge answers as its line down
  for (const code of ["internal", "not_connected"]) {
    const { calls, taken, failed, rows } = await read(
      second(() => refusal(code === "internal" ? 500 : 503, code, "try later")),
    );
    assertEquals(taken, [["before"], ["after"]]);
    assertEquals(rows.length, 1);
    assertEquals(failed.at(-1), "Error: a chat's history is passed over: try later");
    const asked = calls.filter((c) => c.path.endsWith("/-2/messages")).length;
    assert(asked > 40 && asked < 50, `asked ${asked} times`); // twenty minutes, by halves of one
  }
});

Deno.test("history: a bridge that is away for as long as it likes loses no chat, whoever answers for it", async () => {
  const away = [
    () => refusal(503, "not_connected"),
    // a proxy with no route to it, for the chat's page and for the session's standing
    () => new Response("no such page", { status: 404 }),
  ];
  for (const down of away) {
    let asked = 0;
    const back = () => ++asked > 200;
    const { taken, rows } = await read({
      ...second(() => back() ? { batch: lines(["there", "05"]) } : down()),
      [`GET ${HERE}`]: () => down().status === 404 ? down() : { connected: false },
    });
    assertEquals(taken, [["before"], ["there"], ["after"]]);
    assertEquals(rows.length, 1);
  }
});

Deno.test("history: a bridge that does not say what it serves is asked until it does, and one that pages none is asked for none", async () => {
  const none = () => new Response("no such page", { status: 404 });
  const { taken, rows } = await read({
    ...second({ batch: lines(["there", "05"]) }),
    "GET /capabilities": each(refusal(503, "not_connected"), none, CAN),
  });
  assertEquals([taken.length, rows.length], [3, 1]);
  const plain = await read({ "GET /capabilities": { ...CAN, history: { read: null } } });
  assertEquals([plain.calls, plain.failed, plain.rows], [[], [], []]); // and it stays owed
});

Deno.test("history: a rate limit and a bridge that is away are waited out, no chat lost to them", async () => {
  const { taken } = await read({
    [`GET ${HERE}/chats`]: { chats: [{ address: "-3", kind: "group" }] },
    [`GET ${HERE}/chats/-3/messages`]: each(
      refusal(429, "rate_limited", "wait", { retry_after: 400 }),
      refusal(503, "not_connected"),
      { batch: lines(["b", "05"]) },
    ),
  });
  assertEquals(taken, [["b"]]);
});

Deno.test("history: one cut short leaves the mark, and is owed still", async () => {
  const abort = new AbortController();
  const { rows } = await read({
    [`GET ${HERE}/chats`]: () => {
      abort.abort();
      return { chats: [{ address: "-3", kind: "group" }] };
    },
  }, abort.signal);
  assertEquals(rows, []);
  assertEquals(owedOf({}), undefined);
  assertEquals(owedOf(null), undefined);
});
