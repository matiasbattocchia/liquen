import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import type { ConnectionRow } from "../../store/connections.ts";
import { DispatchError, SignedOut } from "../errors.ts";
import { dueOf, owedOf, readHistory } from "./history.ts";
import { type Call, each, fakeBridge, refusal, type Route } from "./testing.ts";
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
    [new Response("no such page", { status: 404 }), DispatchError],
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
});

Deno.test("history: a channel only followed is left, one the account runs is read, and a chat that is refused is passed over", async () => {
  const { taken, failed, rows } = await read({
    [`GET ${HERE}/chats`]: {
      chats: [
        { address: "-1", kind: "channel" },
        { address: "-2", kind: "channel", admin: true },
        { address: "-3", kind: "group" },
        { address: "-4", kind: "group" },
      ],
    },
    [`GET ${HERE}/chats/-2/messages`]: { batch: lines(["ours", "05"]) },
    [`GET ${HERE}/chats/-3/messages`]: refusal(422, "refused", "you were removed"),
    [`GET ${HERE}/chats/-4/messages`]: { batch: lines(["after", "05"]) },
  });
  assertEquals(taken, [["ours"], ["after"]]);
  assertEquals(failed.length, 1);
  assertStringIncludes(failed[0], "passed over: you were removed"); // and the chat not named
  assertEquals(rows.length, 1);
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
