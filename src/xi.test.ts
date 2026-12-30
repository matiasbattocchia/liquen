import { assert, assertEquals } from "@std/assert";
import {
  type AgentConfig,
  attachmentsOf,
  beforePool,
  causeOf,
  decide,
  downOn,
  gateOf,
  HUSHED_READ,
  hushedOn,
  judgeable,
  type Lit,
  lookAhead,
  relevant,
  specsOf,
  typingOn,
  UNANSWERED_ROOMS,
  unansweredOn,
  unknownTool,
  type Wake,
  windowOf,
  type XiPorts,
} from "./xi.ts";
import type { Color, Draft, Envelope, Event, Session, ToolUseEvent } from "./types.ts";
import { type Log, openLog } from "./store/log.ts";
import { estTokens } from "./render.ts";
import { RUNAWAY } from "./compact.ts";
import { localFiles } from "./store/media.ts";
import { fileStorage } from "./store/storage.ts";
import { parseDirect } from "./session.ts";
import { signedOutLine } from "./connect/health.ts";

const MIND = "mind@a1"; // the session's own conversation (§4)
const SESSION: Session = { id: "mind", agentId: "a1", conversation: MIND };
const WAKE: Wake = {};

// a session's room and a room between sessions are local; any other address is the world's
const env = (conversation: string): Envelope =>
  parseDirect(conversation)
    ? { service: "local", connection_address: "default", conversation: { address: conversation } }
    : { service: "slack", connection_address: "T1", conversation: { address: conversation } };
const SELF = { agent: { id: "a1", session_id: "mind" } };

let n = 0;
/** Minimal event; ids are minted in call order so windows read as append order. */
function ev(type: Event["type"], over: Partial<Event> & { conv?: string } = {}): Event {
  const { conv, ...rest } = over;
  return {
    id: `e${String(++n).padStart(3, "0")}`,
    ts: "t",
    type,
    envelope: env(conv ?? MIND),
    parts: [],
    ...rest,
  } as Event;
}
const peerMsg = () => ev("message");
// a self message is turn OUTPUT: turn_id is the voice mark (§3 — the stamp alone no
// longer says which half, so ownVoice reads the turn)
const selfMsg = (conv = MIND) =>
  ev(
    "message",
    { ...SELF, conv, payload: { turn_id: "T0" } } as Partial<Event> & { conv?: string },
  );
const use = (id: string) =>
  ev("tool_use", {
    ...SELF,
    id,
    payload: { turn_id: "T1" },
    parts: [{ type: "data", kind: "tool_use", data: { name: "echo", input: {} } }],
  } as Partial<Event>);
const result = (refId: string) =>
  ev("tool_result", { ...SELF, payload: { turn_id: "T1", ref_id: refId } } as Partial<Event>);
/** The card a use is asked on. */
const card = (refId: string) =>
  ev("permission_request", {
    ...SELF,
    payload: { ref_id: refId },
    parts: [{
      type: "data",
      kind: "permission_request",
      data: { tool: "echo", call: "echo()", detail: "echo()" },
    }],
  } as Partial<Event>);

/* ── policy: a table, not a branch ────────────────────────────────────── */

Deno.test("downOn: one shape for every reason, and a connector gone silent outranks the row's own word", () => {
  const now = Date.parse("2026-10-20T14:30:00Z");
  const lines = downOn(
    [
      {
        service: "whatsapp",
        address: "549",
        extra: { name: "Ana", state: "bridge_down", bridge_down_at: "2026-10-20T01:19:00Z" },
      },
      {
        service: "google",
        address: "ana@x.io",
        extra: { state: "signed_out", signed_out_at: "2026-10-18T09:12:00Z" },
      },
      // its connector stopped beating at 13:55: the row's "connected" is nobody's word now
      {
        service: "slack",
        address: "acme",
        extra: { state: "connected", heard_at: "2026-10-20T13:55:00Z" },
      },
      // beating, and up: not listed
      { service: "github", address: "github", extra: { heard_at: "2026-10-20T14:29:40Z" } },
      // linked at 11:00 and never heard: its connector died before its first beat
      {
        service: "google",
        address: "bo@x.io",
        extra: { state: "connected", connected_at: "2026-10-20T11:00:00Z" },
      },
      // linked a minute ago: its first beat is not due yet
      {
        service: "google",
        address: "cy@x.io",
        extra: { state: "connected", connected_at: "2026-10-20T14:29:00Z" },
      },
      // beating, but the path Graph pushes over is not answering: that, not its own word
      {
        service: "microsoft",
        address: "bo@x.io",
        extra: {
          state: "failing",
          failing_at: "2026-10-19T08:00:00Z",
          heard_at: "2026-10-20T14:29:40Z",
          inbound: "tunnel_down",
          inbound_at: "2026-10-20T14:02:00Z",
        },
      },
    ],
    "UTC",
    now,
  );
  assertEquals(lines, [
    "down — 5 connections:",
    "· Ana — whatsapp, bridge down since 20 Oct 1:19",
    "· ana@x.io — google, signed out since 18 Oct 9:12",
    "· acme — slack, connector down since 20 Oct 13:55",
    "· bo@x.io — google, connector down, never heard since 20 Oct 11:00",
    "· bo@x.io — microsoft, tunnel down since 20 Oct 14:02",
  ]);
  assertEquals(downOn([{ service: "github", address: "github" }], "UTC", now), []);
});

Deno.test("downOn: silence the machine slept through says nothing until a beat is owed past the wake", () => {
  // asleep 9:33 to 10:04: the last beats are half an hour old, and nobody was awake to beat
  const slept = [
    {
      service: "whatsapp",
      address: "549",
      extra: { state: "connected", heard_at: "2026-11-11T09:33:20Z" },
    },
    {
      service: "google",
      address: "bo@x.io",
      extra: { state: "connected", connected_at: "2026-11-11T09:00:00Z" },
    },
  ];
  const woke = Date.parse("2026-11-11T10:04:27Z");
  assertEquals(downOn(slept, "UTC", Date.parse("2026-11-11T10:04:40Z"), woke), []);
  // still silent two minutes past the wake: down, since the last beat it gave
  assertEquals(downOn(slept, "UTC", Date.parse("2026-11-11T10:06:40Z"), woke), [
    "down — 2 connections:",
    "· 549 — whatsapp, connector down since 11 Nov 9:33",
    "· bo@x.io — google, connector down, never heard since 11 Nov 9:00",
  ]);
});

Deno.test("gateOf: the default asks for send and for nothing else — bash by rule, not by name", () => {
  const gate = gateOf();
  assertEquals(gate("send", {}), "ask");
  // a word to a peer stays in the org; a word on a wire speaks in the principal's name
  const peers = { service: "local", connection: "default", conversation: "mind@a1,mind@a2" };
  assertEquals(gate("send", {}, peers), "allow");
  assertEquals(
    gate("send", {}, { service: "whatsapp", connection: "549", conversation: "54" }),
    "ask",
  );
  assertEquals(gate("bash", { command: "rm -rf /" }), "allow");
  assertEquals(gate("anything-an-mcp-server-brought", {}), "allow");
  // an org that wants the opposite writes the opposite — no code knows a tool's name
  const strict = gateOf([{ tool: "search", action: "allow" }, { tool: "*", action: "ask" }]);
  assertEquals(strict("search", {}), "allow");
  assertEquals(strict("bash", {}), "ask");
});

Deno.test("gateOf: scoped rules — where a send lands decides, most specific first (§9)", () => {
  // the org's three gating levels: conversation · connection (workspace/account) · global
  const gate = gateOf([
    { tool: "send", action: "deny", connection: "T042", conversation: "C042" },
    { tool: "send", action: "allow", connection: "T042" }, // the Slack workspace flows…
    { tool: "send", action: "ask" }, // …the WhatsApp number (any other connection) asks
    { tool: "*", action: "allow" },
  ]);
  assertEquals(gate("send", {}, { connection: "T042", conversation: "C042" }), "deny");
  assertEquals(gate("send", {}, { connection: "T042", conversation: "C099" }), "allow");
  assertEquals(gate("send", {}, { connection: "549115550000", conversation: "wa:g1" }), "ask");
  assertEquals(gate("send", {}, { conversation: "mind@a1" }), "ask"); // local: the bare rule
  assertEquals(gate("send", {}), "ask"); // no target ⇒ scoped rules never match
  assertEquals(gate("bash", {}), "allow"); // a placed rule never leaks onto placeless tools
});

Deno.test("gateOf: a service pin holds on every account of that service, and on no other", () => {
  const gate = gateOf([
    { tool: "send", action: "deny", service: "whatsapp", conversation: "5491100000000" },
    { tool: "send", action: "allow", service: "whatsapp" },
    { tool: "send", action: "ask" },
  ]);
  const wa = (connection: string, conversation: string) =>
    gate("send", {}, { service: "whatsapp", connection, conversation });
  assertEquals(wa("549111", "5491155550199"), "allow");
  assertEquals(wa("549222", "5491155550199"), "allow"); // a second number, the same service
  assertEquals(wa("549111", "5491100000000"), "deny");
  assertEquals(gate("send", {}, { service: "slack", connection: "T1", conversation: "C1" }), "ask");
  assertEquals(gate("send", {}, { connection: "549111", conversation: "54" }), "ask"); // unknown
});

/* ── owed: the one derivation every poke shares ───────────────────────── */

Deno.test("decide: an unanswered peer message → think; answered → nothing", () => {
  assertEquals(decide([peerMsg()], SESSION, WAKE), "think");
  assertEquals(decide([peerMsg(), selfMsg()], SESSION, WAKE), "ignore");
  assertEquals(decide([selfMsg(), peerMsg()], SESSION, WAKE), "think"); // a new one after
});

Deno.test("decide: the principal's stamped line is INPUT — agent + session, no turn_id (§3)", () => {
  // a repl line / alias mind copy: the harness stamps both authorship fields, and only
  // the missing turn_id keeps it answerable — session equality would call it ours
  const principal = () =>
    ev("message", {
      agent: { id: "a1", session_id: "mind" },
      envelope: { ...env(MIND), sender: { address: "matias", name: "matias" } },
    } as Partial<Event>);
  assertEquals(decide([principal()], SESSION, WAKE), "think");
  assertEquals(decide([principal(), selfMsg()], SESSION, WAKE), "ignore");
  assertEquals(decide([selfMsg(), principal()], SESSION, WAKE), "think");
});

Deno.test("decide: a directed peer send is not a closing — the answer is still owed", () => {
  assertEquals(decide([peerMsg(), selfMsg("wa:x")], SESSION, WAKE), "think");
});

Deno.test("decide: pending uses → act, whichever event poked", () => {
  assertEquals(decide([peerMsg(), use("u1")], SESSION, WAKE), "act");
});

Deno.test("decide: resolved uses with no turn output after → the closing think is owed", () => {
  assertEquals(decide([peerMsg(), use("u1"), result("u1")], SESSION, WAKE), "think");
});

Deno.test("decide: a closed chain with nothing new → quiescence (a poke that finds nothing)", () => {
  assertEquals(
    decide([peerMsg(), use("u1"), result("u1"), selfMsg()], SESSION, WAKE),
    "ignore",
  );
});

Deno.test("decide: an answered ask whose call has not run yet → act (the harness's errand)", () => {
  const u = use("u1");
  const req = card("u1");
  const pending = result("u1"); // the `pending_approval` answer act gave the model
  const resp = ev("permission_response", {
    payload: { ref_id: "u1" },
    parts: [{
      type: "data",
      kind: "permission_response",
      data: { behavior: "allow", scope: "once" },
    }],
  } as Partial<Event>);
  // asked but unanswered: the call is closed as far as the transcript goes — the model may
  // think, and what it owes now is whatever the conversation owes
  assertEquals(decide([peerMsg(), u, req, pending], SESSION, WAKE), "think");
  // the verdict lands: the harness runs it and reports back
  assertEquals(decide([peerMsg(), u, req, pending, resp], SESSION, WAKE), "act");
  // …and once it has reported, that ask is done
  const done = ev("tool_result", {
    ...SELF,
    payload: { turn_id: "T1", ref_id: "u1", gated: true },
  } as Partial<Event>);
  assertEquals(decide([peerMsg(), u, req, pending, resp, done], SESSION, WAKE), "think");
});

Deno.test("decide: the principal's cancel idles the turn it cut until news, its tools' results behind it", () => {
  const cut = () =>
    ev("control", {
      payload: { control: "cancel" },
      parts: [{ type: "text", kind: "text", text: "/cancel" }],
    } as Partial<Event>);
  // the cut act: its tools report after the cancel landed, and no closing think is owed —
  // the principal said drop it
  const c = cut();
  assertEquals(decide([peerMsg(), use("u1"), c, result("u1")], SESSION, WAKE), "ignore");
  // the cut think: the message it was answering stays unanswered, and stays idle
  const d = cut();
  assertEquals(decide([peerMsg(), d], SESSION, WAKE), "ignore");
  // news wakes: a line, or a fired wake
  assertEquals(decide([peerMsg(), d, peerMsg()], SESSION, WAKE), "think");
  assertEquals(decide([peerMsg(), d, ev("alarm")], SESSION, WAKE), "think");
});

Deno.test("decide: the agent's own settlement (a cancel — turn_id) is never the errand", () => {
  const u = use("u1");
  const req = card("u1");
  const pending = result("u1");
  const settle = (payload: Record<string, string>, behavior: "allow" | "deny" = "deny") =>
    ev("permission_response", {
      payload,
      parts: [{
        type: "data",
        kind: "permission_response",
        data: { behavior, scope: "once", reason: "withdrawn by the agent" },
      }],
    } as Partial<Event>);
  // someone else's allow → the errand; their deny runs nothing, and is news to think on; the
  // model's own withdrawal (turn-marked, §3) → its cancel tool_result is already the record,
  // so nothing is owed and nothing is news
  assertEquals(
    decide(
      [peerMsg(), u, req, pending, settle({ ref_id: "u1" }, "allow"), selfMsg()],
      SESSION,
      WAKE,
    ),
    "act",
  );
  assertEquals(
    decide([peerMsg(), u, req, pending, selfMsg(), settle({ ref_id: "u1" })], SESSION, WAKE),
    "think",
  );
  assertEquals(
    decide(
      [peerMsg(), u, req, pending, settle({ ref_id: "u1", turn_id: "T2" }), selfMsg()],
      SESSION,
      WAKE,
    ),
    "ignore",
  );
  // a lapse is a deny nobody gave: news for the next turn, never a reason to open one
  const lapse = ev("permission_response", {
    payload: { ref_id: "u1" },
    parts: [{
      type: "data",
      kind: "permission_response",
      data: { behavior: "deny", scope: "once", reason: "unanswered for 24h", lapsed: true },
    }],
  } as Partial<Event>);
  assertEquals(decide([peerMsg(), u, req, pending, selfMsg(), lapse], SESSION, WAKE), "ignore");
});

Deno.test("decide: a use with no result is always act — asking IS executing", () => {
  // the gate lives inside `act` now, so a use the policy will stop looks like any other:
  // it gets answered this turn, with `pending_approval`. Nothing waits in the transcript.
  assertEquals(decide([peerMsg(), use("u2")], SESSION, WAKE), "act");
});

Deno.test("decide: another session's unresolved uses are not ours", () => {
  const other = ev("tool_use", {
    agent: { id: "a2", session_id: "s2" },
    payload: { turn_id: "TX" },
    parts: [{ type: "data", kind: "tool_use", data: { name: "echo", input: {} } }],
  } as Partial<Event>);
  assertEquals(decide([other], SESSION, WAKE), "ignore");
});

/* ── relevant: the free gate over the ONE triggering event ────────────── */

const CONFIG: AgentConfig = {
  agentId: "a1",
  sessionId: "mind",
  model: "m",
  maxTokens: 1024,
};

Deno.test("relevant: what can imply work — messages, own tools, the human's move, alarms", () => {
  assertEquals(relevant(CONFIG, peerMsg()), true); // a peer's message IS the work
  assertEquals(relevant(CONFIG, selfMsg()), true); // our closing message: the self-poke
  assertEquals(relevant(CONFIG, use("u1")), true); // our own batch, to settle
  assertEquals(relevant(CONFIG, result("u1")), true);
  assertEquals(relevant(CONFIG, ev("permission_response")), true);
  assertEquals(relevant(CONFIG, ev("alarm")), true);
});

Deno.test("relevant: a summary wakes — the checkpoint DISPLACED a turn; its insert carries it", () => {
  assertEquals(relevant(CONFIG, ev("summary", SELF)), true);
});

Deno.test("relevant: spectators cost nothing — no read, no lease", () => {
  for (const type of ["thinking", "permission_request", "control"] as const) {
    assertEquals(relevant(CONFIG, ev(type, SELF)), false);
  }
  // an error is a PERMANENT failure until something new arrives — `decide` agrees from the
  // window side (trailing error ⇒ ignore), so waking here would hot-loop a failing think
  assertEquals(relevant(CONFIG, ev("error")), false);
  assertEquals(relevant(CONFIG, { ...peerMsg(), type: "quantum" } as unknown as Event), false);
});

Deno.test("relevant: a refusal for size wakes its own session — the look compacts before the next input", () => {
  const refusal = (error: string, conv?: string) =>
    ev(
      "error",
      {
        ...(conv ? { conv } : {}),
        parts: [{ type: "data", kind: "error", data: { error } }],
      } as Partial<Event> & { conv?: string },
    );
  const TOO_LONG = "prompt is too long: 213462 tokens > 200000 maximum";
  assertEquals(relevant(CONFIG, refusal(TOO_LONG)), true);
  assertEquals(relevant(CONFIG, refusal(`checkpoint failed: ${TOO_LONG}`)), true);
  assertEquals(relevant(CONFIG, refusal("overloaded")), false);
  assertEquals(relevant(CONFIG, refusal(TOO_LONG, "mind@a2")), false); // another session's
  // a checkpoint's failed try wakes the next one, whatever failed it; weather does not
  const tried = refusal("checkpoint failed: cut off at the output ceiling");
  (tried.parts[0] as { data: object }).data = {
    error: "checkpoint failed: cut off at the output ceiling",
    attempt: true,
  };
  assertEquals(relevant(CONFIG, tried), true);
  assertEquals(relevant(CONFIG, refusal("checkpoint failed: fetch failed")), false);
});

Deno.test("relevant: another session's tool events are not ours", () => {
  const other = { agent: { id: "a2", session_id: "s2" } };
  assertEquals(relevant(CONFIG, ev("tool_use", other)), false);
  assertEquals(relevant(CONFIG, ev("tool_result", other)), false);
});

/* ── silenced (§5): backfill · muted · archived are readable, but owe nothing ── */

const oldMsg = () => ev("message", { extra: { backfill: true } } as Partial<Event>);

Deno.test("relevant: a backfilled message never pokes — a pairing sync is not the work", () => {
  assertEquals(relevant(CONFIG, oldMsg()), false);
  assertEquals(relevant(CONFIG, peerMsg()), true); // live traffic is untouched
  // the flag is service-neutral and rides beside the sidecar, not inside it
  assertEquals(
    relevant(CONFIG, ev("message", { extra: { whatsapp: { re: "x" } } } as Partial<Event>)),
    true,
  );
});

Deno.test("decide: backfilled peers are not unanswered — the NEXT live event sees past them", () => {
  // the import alone owes nothing, however much of it lands
  assertEquals(decide([oldMsg(), oldMsg(), oldMsg()], SESSION, WAKE), "ignore");
  // and a later live message is answered on its own terms, not the backlog's
  assertEquals(decide([oldMsg(), peerMsg()], SESSION, WAKE), "think");
  assertEquals(decide([oldMsg(), peerMsg(), selfMsg()], SESSION, WAKE), "ignore");
  // …including after a closing, where the horizon branch does the asking
  assertEquals(decide([selfMsg(), oldMsg()], SESSION, WAKE), "ignore");
});

Deno.test("silenced: a muted or archived chat's message never wakes — not even a summons", () => {
  const muted = ev("message", { extra: { muted: true } } as Partial<Event>);
  const archived = ev("message", { extra: { archived: true } } as Partial<Event>);
  // the trigger predicate skips the invocation outright…
  assertEquals(relevant(CONFIG, muted), false);
  assertEquals(relevant(CONFIG, archived), false);
  // …and the window side agrees: these land in MIND — the strongest summons — and still
  // wake nothing (the principal muted the chat; the agent honors it)
  assertEquals(decide([muted], SESSION, WAKE), "ignore");
  assertEquals(decide([archived, muted], SESSION, WAKE), "ignore");
  // a live message beside them is answered on its own terms
  assertEquals(decide([muted, peerMsg()], SESSION, WAKE), "think");
});

/* ── idle-after-error: the one policy the event-class filter used to hold ── */

Deno.test("decide: order-independent — a truncated turn continues, a failed one idles", () => {
  const advisory = ev("error", {
    payload: { stop_reason: "max_tokens" }, // nu stamps the turn's outcome on its last event
    parts: [{ type: "data", kind: "error", data: { error: "cut off mid-generation" } }],
  } as Partial<Event>);
  const failed = ev("error", {
    parts: [{ type: "data", kind: "error", data: { error: "overloaded" } }],
  } as Partial<Event>);
  // both are `error` events in trailing position; the STAMP tells them apart, so neither
  // rule depends on being tested first
  assertEquals(decide([peerMsg(), advisory], SESSION, WAKE), "think");
  assertEquals(decide([peerMsg(), failed], SESSION, WAKE), "ignore");
});

Deno.test("decide: the max_tokens continuation is bounded — 3 overflows and it stops", () => {
  const cut = () =>
    ev("error", {
      payload: { stop_reason: "max_tokens" },
      parts: [{ type: "data", kind: "error", data: { error: "cut off" } }],
    } as Partial<Event>);
  assertEquals(decide([peerMsg(), cut(), cut()], SESSION, WAKE), "think");
  assertEquals(decide([peerMsg(), cut(), cut(), cut()], SESSION, WAKE), "ignore"); // capped
});

/* ── the checkpoint is the idle gap's (§5) ────────────────────────────── */

const OVER: Wake = { compactAt: 1, keepRecent: 0 }; // every window is over budget
const decideOver = (events: Event[]) => decide(events, SESSION, OVER);
const err = (error: string) =>
  ev("error", { parts: [{ type: "data", kind: "error", data: { error } }] } as Partial<Event>);

/** An unload's notice over the span `[since, through]`, and the silent closing that answers
 *  it. */
const notice = (since: string, through: string) =>
  ev("alarm", {
    extra: { unload: { since, through } },
    parts: [{ type: "text", kind: "alarm", text: "" }],
  } as Partial<Event>);
const silence = () =>
  ev("message", {
    ...SELF,
    payload: { turn_id: "T9" },
    extra: { silence: true },
    parts: [{ type: "text", kind: "text", text: "<|SILENCE|>" }],
  } as Partial<Event>);

Deno.test("decide: nothing owed and the window over budget → unload, then compact; under budget → ignore", () => {
  const closed = [peerMsg(), selfMsg(), peerMsg(), selfMsg()];
  // the checkpoint would fold lines no unload read: the gap raises the unload first
  assertEquals(decideOver(closed), "unload");
  assertEquals(decide(closed, SESSION, WAKE), "ignore");
  // its notice wakes a think, and once that turn closes the span is read: the gap compacts
  const raised = [...closed, notice(closed[0].id, closed[3].id)];
  assertEquals(decideOver(raised), "think");
  assertEquals(decideOver([...raised, silence()]), "compact");
  // the summary's insert is the next look: it finds the visible window light, and idles
  const summary = ev("summary", {
    ...SELF,
    payload: { covers: [closed[0].id, closed[3].id] },
    parts: [{ type: "text", kind: "text", text: "## Open" }],
  } as Partial<Event>);
  assertEquals(decideOver([...closed, summary]), "ignore");
});

Deno.test("decide: input never waits for a checkpoint — and a running turn is never cut", () => {
  assertEquals(decideOver([peerMsg(), selfMsg(), peerMsg()]), "think"); // input first
  assertEquals(decideOver([peerMsg(), use("u1")]), "act"); // its call first
  const chain = [peerMsg(), use("u1"), result("u1")];
  const short: Wake = { compactAt: Math.ceil(estTokens(chain) / RUNAWAY), keepRecent: 0 };
  assertEquals(decide(chain, SESSION, short), "think"); // its closing first
  // …until the turn runs away: its last step whole, it is checkpointed where it stands
  assertEquals(decideOver(chain), "compact");
  assertEquals(decideOver([peerMsg(), use("u1")]), "act");
  assertEquals(
    decideOver([peerMsg(), selfMsg(), peerMsg(), use("u1"), result("u1"), selfMsg()]),
    "unload",
  );
});

Deno.test("decide: the unload's cursor is the latest notice a closing answered", () => {
  const first = [peerMsg(), selfMsg()];
  const answered = [...first, notice(first[0].id, first[1].id), silence()];
  // past the cursor only the notice and its own silence: nothing teaches, the gap compacts
  assertEquals(decideOver(answered), "compact");
  // a line after the cursor is owed again, once a checkpoint would fold it
  const later = [...answered, peerMsg(), selfMsg()];
  const reach = { compactAt: estTokens(later) - 1, keepRecent: estTokens(later.slice(-1)) };
  assertEquals(decide(later, SESSION, reach), "unload");
  // a notice whose turn died moves nothing: its news stands, and the dead gap compacts
  const died = [...first, notice(first[0].id, first[1].id), err("overloaded")];
  assertEquals(decideOver(died), "compact");
  assertEquals(decideOver([...died, peerMsg(), selfMsg()]), "unload");
});

Deno.test("decide: an unload runs only before a checkpoint", () => {
  // a closed window under budget owes nothing, however much it taught
  assertEquals(decide([peerMsg(), selfMsg()], SESSION, WAKE), "ignore");
});

Deno.test("decide: an unload waits for quiet news, and a checkpoint that would fold an unread line waits with it", () => {
  // the principal's line, unanswered under a sleeping world: news, so no unload can close
  // over it, and a patient gap does not fold what no unload read
  const asleep: Wake = { ...OVER, timezone: "UTC", sleepHours: "0-24" };
  const world = (conv: string) => ev("message", { conv } as Partial<Event> & { conv?: string });
  const quietNews = [world("C1"), selfMsg(), world("C1")];
  const now = Date.parse("2026-11-04T12:00:00Z");
  assertEquals(decide(quietNews, SESSION, asleep, now), "ignore");
  // once a notice answered the folded line, the checkpoint goes ahead under the waiting one
  const read = [world("C1"), selfMsg()];
  const after = [...read, notice(read[0].id, read[1].id), silence(), world("C1")];
  assertEquals(decide(after, SESSION, asleep, now), "compact");
});

Deno.test("decide: a line that reaches an unload's turn while it runs is still owed when the turn closes", () => {
  // the agent asked for a mail and an unload is writing memories when the answer lands: a
  // later step reads past it, and the turn closes silent, having answered nobody
  const asked = [peerMsg(), selfMsg()];
  const turn = (opener: Event): Event[] => {
    const write = ev("tool_use", {
      ...SELF,
      payload: { turn_id: "U1" },
      extra: { consumed: opener.id },
      parts: [{ type: "data", kind: "tool_use", data: { name: "bash", input: {} } }],
    } as Partial<Event>);
    const wrote = ev("tool_result", { ...SELF, payload: { turn_id: "U1", ref_id: write.id } });
    const answer = peerMsg();
    const edit = ev("tool_use", {
      ...SELF,
      payload: { turn_id: "U2" },
      extra: { consumed: wrote.id },
      parts: [{ type: "data", kind: "tool_use", data: { name: "bash", input: {} } }],
    } as Partial<Event>);
    const edited = ev("tool_result", { ...SELF, payload: { turn_id: "U2", ref_id: edit.id } });
    const closing = ev("message", {
      ...SELF,
      payload: { turn_id: "U3" },
      extra: { silence: true, consumed: edited.id },
      parts: [{ type: "text", kind: "text", text: "<|SILENCE|>" }],
    } as Partial<Event>);
    return [opener, write, wrote, answer, edit, edited, closing];
  };
  const unload = [...asked, ...turn(notice(asked[0].id, asked[1].id))];
  assertEquals(decide(unload, SESSION, WAKE), "think");
  assertEquals(decideOver(unload), "think"); // and no checkpoint folds it first
  // a turn the line itself opened read it to answer it: the same shape owes nothing
  assertEquals(decide([...asked, ...turn(peerMsg())], SESSION, WAKE), "ignore");
  // an unload whose turn died is no turn's opener: the turn after it answered what it read
  const died = [...asked, notice(asked[0].id, asked[1].id), err("overloaded")];
  assertEquals(decide([...died, ...turn(peerMsg())], SESSION, WAKE), "ignore");
});

Deno.test("decide: a turn that died over budget compacts in the gap it left — the refused one whatever the budget", () => {
  // idle-after-error still holds: the failed think is not retried, the window is tidied
  assertEquals(
    decideOver([peerMsg(), selfMsg(), peerMsg(), err("overloaded")]),
    "compact",
  );
  assertEquals(
    decide([peerMsg(), selfMsg(), peerMsg(), err("overloaded")], SESSION, WAKE),
    "ignore",
  );
  // the API's ceiling is the hard one: the window it refused shrinks before the next think
  const refused = [
    peerMsg(),
    selfMsg(),
    peerMsg(),
    err("prompt is too long: 213462 tokens > 200000 maximum"),
  ];
  assertEquals(decide(refused, SESSION, WAKE), "compact");
});

Deno.test("decide: a trailing harness error ⇒ nothing owed (idle-after-error, §2)", () => {
  const err = ev("error", {
    parts: [{ type: "data", kind: "error", data: { error: "model overloaded" } }],
  } as Partial<Event>);
  // the peer message is still unanswered, so every other derivation says "think" …
  assertEquals(decide([peerMsg()], SESSION, WAKE), "think");
  // … but a trailing error means the think just FAILED: publishing it is itself the next
  // trigger, so re-deriving would hot-loop with no backoff. Stay idle.
  assertEquals(decide([peerMsg(), err], SESSION, WAKE), "ignore");
  // the next real event retries — an incoming message lands after the error
  assertEquals(decide([peerMsg(), err, peerMsg()], SESSION, WAKE), "think");
});

/** The clock's looks over a model the weather keeps failing: a look a minute for `minutes`,
 *  each call it asks for ending in the error nu or `buildSummary` writes. The window at the
 *  end, and the minute of each call. */
function outage(events: Event[], wake: Wake, minutes: number) {
  const calls: number[] = [];
  const window = [...events];
  for (let m = 0; m < minutes; m++) {
    const verdict = decide(window, SESSION, wake, m * 60_000);
    if (verdict !== "think" && verdict !== "compact") continue;
    calls.push(m);
    window.push(ev("error", {
      ts: new Date(m * 60_000 + 40_000).toISOString(),
      parts: [{
        type: "data",
        kind: "error",
        data: {
          error: `${verdict === "compact" ? "checkpoint failed: " : ""}429 over the spending cap`,
          failed: { status: 429, tries: 3 },
        },
      }],
    } as Partial<Event>));
  }
  return { window, calls };
}

Deno.test("decide: what the weather stopped is made again later and later, a checkpoint as a think", () => {
  const line = peerMsg();
  const think = outage([line], WAKE, 8 * 60);
  const checkpoint = outage([selfMsg(), selfMsg()], OVER, 8 * 60);
  // a turn cut at the output ceiling, and one the server paced: the step that goes on with it
  const cutShort = (stop_reason: string) =>
    outage([line, ev("message", { ...SELF, payload: { turn_id: "T0", stop_reason } })], WAKE, 480);
  // the same waits for all: a minute at least, then twice the last, then a quarter of an hour
  assertEquals(think.calls.slice(0, 8), [0, 2, 5, 11, 23, 39, 55, 71]);
  assertEquals(checkpoint.calls, think.calls);
  assertEquals(cutShort("max_tokens").calls, think.calls);
  assertEquals(cutShort("pause_turn").calls, think.calls);
  assertEquals(think.calls.length, 33); // about four an hour, and not one a look
  // the model is back: the look that finds the wait over does the work, and nobody wrote
  const later = 8 * 60 * 60_000 + 15 * 60_000;
  assertEquals(decide(think.window, SESSION, WAKE, later), "think");
  assertEquals(decide(checkpoint.window, SESSION, OVER, later), "compact");
  // a line that lands while it waits is asked at once, and so is a failure of its own
  // counted from the outage's start: a busy chat does not begin the climb again
  const now = 8 * 60 * 60_000;
  assertEquals(decide([...think.window, peerMsg()], SESSION, WAKE, now), "think");
  const again = [...think.window, peerMsg(), think.window.at(-1)!];
  assertEquals(decide(again, SESSION, WAKE, Date.parse(again.at(-1)!.ts) + 60_000), "ignore");
  // the model's answer ends the climb: the next failure waits a minute, as the first did
  const answered = [...think.window, selfMsg(), peerMsg(), think.window.at(-1)!];
  const failed = Date.parse(answered.at(-1)!.ts);
  assertEquals(decide(answered, SESSION, WAKE, failed + 60_000), "think");
  // and until then nothing is owed: the look right after a failure is what says the session
  // is idle, and whoever waits for that word gets it
  assertEquals(decide(answered, SESSION, WAKE, failed), "ignore");
});

Deno.test("decide: what the weather stopped in a named session waits for its next message, whatever looks", () => {
  const s: Session = { id: "build", agentId: "a1", conversation: "build@a1" };
  const line = () => ev("message", { conv: "build@a1,mind@a1" });
  const failed = outage([line()], WAKE, 1).window;
  // a start looks at every named session: a request that failed is not asked again by it, a
  // minute after nor two months after
  for (const later of [60_000, 60 * 24 * 60 * 60_000]) {
    assertEquals(decide(failed, s, WAKE, later), "ignore");
    assertEquals(decide(failed, s, OVER, later), "ignore"); // nor by the checkpoint it owes
  }
  assertEquals(decide([...failed, line()], s, WAKE, 60_000), "think");
});

Deno.test("decide: a checkpoint the weather stopped after a cut owes the checkpoint, never the work", () => {
  const cut = ev("control", { parts: [{ type: "text", kind: "text", text: "/cancel" }] } as Partial<
    Event
  >);
  const { window, calls } = outage([peerMsg(), selfMsg(), peerMsg(), cut], OVER, 5);
  assertEquals(calls, [0, 2]);
  assertEquals(window.slice(4).every((e) => /checkpoint/.test(JSON.stringify(e.parts))), true);
});

Deno.test("decide: the errand is the store's word — a ruling the window never saw still wakes act", () => {
  // the window holds nothing owed; the store hands in a ruling on a use older than it
  const u = use("u0");
  const owed = [{
    use: u as ToolUseEvent,
    verdict: { behavior: "allow" as const, scope: "once" as const },
  }];
  assertEquals(decide([peerMsg(), selfMsg()], SESSION, WAKE, Date.now(), owed), "act");
  assertEquals(decide([peerMsg(), selfMsg()], SESSION, WAKE, Date.now(), []), "ignore");
});

Deno.test("decide: a waiting gate never mutes the mind — the principal is still answered", () => {
  const req = card("u1");
  const pending = result("u1"); // asked AND answered, in the same act
  // the principal says something while the ask is still up: the model is free to reply —
  // its tool_use is already answered (`pending_approval`), so a turn has nothing to re-issue
  const principal = ev("message", {
    agent: { id: "a1", session_id: "mind" },
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: MIND },
      sender: { address: "matias" },
    },
    parts: [{ type: "text", kind: "text", text: "y las otras?" }],
  } as Partial<Event>);
  assertEquals(decide([peerMsg(), use("u1"), req, pending, principal], SESSION, WAKE), "think");
});

/* ── attention: the ladder over the unanswered news (§2) ──────────────── */

const NOON = Date.parse("2026-08-19T12:00:00Z"); // UTC — WAKE carries no timezone
const at = (minAgo: number, base = NOON) => new Date(base - minAgo * 60_000).toISOString();
const world = (conv: string, minAgo: number, text = "shipping the report today") =>
  ev(
    "message",
    {
      conv,
      ts: at(minAgo),
      parts: [{ type: "text", kind: "text", text }],
    } as Partial<Event> & { conv?: string },
  );
/** A turn closing in the session's own room — where the agent last LOOKED, and so where
 *  rule 5 counts from. */
const looked = (minAgo: number, who: Partial<Event> = SELF) =>
  ev(
    "message",
    { ...who, conv: MIND, ts: at(minAgo), payload: { turn_id: "T0" } } as
      & Partial<Event>
      & { conv?: string },
  );

Deno.test("attention: the world is checked on the interval, counted from the LAST LOOK", () => {
  assertEquals(decide([looked(1), world("slack:C1", 0)], SESSION, WAKE, NOON), "ignore");
  assertEquals(decide([looked(16), world("slack:C1", 0)], SESSION, WAKE, NOON), "think");
  // the news landing 14 min into the interval is read at the next check, one minute later —
  // not fifteen minutes after ITSELF, which is what a pile-age clock would have done
  assertEquals(decide([looked(16), world("slack:C1", 14)], SESSION, WAKE, NOON), "think");
  // and an agent that has never looked is due now: it has been away, it picks the phone up
  assertEquals(decide([world("slack:C1", 0)], SESSION, WAKE, NOON), "think");
});

Deno.test("attention: someone writing holds their conversation's news, and only theirs", () => {
  const sec = (s: number) => new Date(NOON - s * 1000).toISOString();
  const typed = (stamp: string, minAgo = 0) => ({
    ...world("slack:C1", minAgo),
    status: { typing: { U1: stamp } },
  } as Event);
  assertEquals(decide([typed(sec(5))], SESSION, WAKE, NOON), "ignore");
  // a stamp the wire has not renewed in TYPING_FRESH_MS is a stop nobody said
  assertEquals(decide([typed(sec(31))], SESSION, WAKE, NOON), "think");
  // the writer's own word after the stamp is the thought arriving
  const theirs = (s: number) =>
    ({
      ...world("slack:C1", 0),
      ts: sec(s),
      envelope: { ...env("slack:C1"), sender: { address: "U1" } },
    }) as Event;
  assertEquals(decide([typed(sec(10)), theirs(2)], SESSION, WAKE, NOON), "think");
  // news that has waited TYPING_HOLD_MS is answered, writing or not
  assertEquals(decide([typed(sec(5), 2)], SESSION, WAKE, NOON), "think");
  // another conversation's news still wakes
  assertEquals(decide([typed(sec(5)), world("slack:C2", 0)], SESSION, WAKE, NOON), "think");
});

Deno.test("attention: marks never make the digest due — a reaction, a deletion, a room's change", () => {
  const mark = (minAgo: number, payload: Record<string, unknown>, parts: unknown[]) =>
    ev(
      "message",
      { conv: "wa:gym", ts: at(minAgo), payload, parts } as Partial<Event> & {
        conv?: string;
      },
    );
  const thumb = mark(5, { action: "add", ref_external_id: "w1" }, [
    { type: "data", kind: "reaction", data: { name: "👍", unicode: "👍" } },
  ]);
  const gone = mark(4, { action: "delete", ref_external_id: "w2" }, []);
  const joined = mark(3, {}, [{
    type: "data",
    kind: "room",
    data: { joined: [{ address: "730@lid" }], reason: "link" },
  }]);
  assertEquals(decide([looked(30), thumb, gone, joined], SESSION, WAKE, NOON), "ignore");
  // however many pile up
  const pile = Array.from(
    { length: 40 },
    (_, i) =>
      mark(i, { action: "add", ref_external_id: `r${i}` }, [
        { type: "data", kind: "reaction", data: { name: "😂", unicode: "😂" } },
      ]),
  );
  assertEquals(decide([looked(1), ...pile], SESSION, WAKE, NOON), "ignore");
  // words make it due, and the marks are read with them
  assertEquals(
    decide([looked(30), thumb, joined, world("wa:gym", 2)], SESSION, WAKE, NOON),
    "think",
  );
});

Deno.test("attention: a NAMED session is reactive — no digest cadence, no sleep window (§4)", () => {
  const s: Session = { id: "build", agentId: "a1", conversation: "build@a1" };
  const self = { agent: { id: "a1", session_id: "build" } };
  const dm = "build@a1,mind@a1";
  const line = world(dm, 0);
  const look = ev(
    "message",
    { ...self, conv: "build@a1", ts: at(1), payload: { turn_id: "T0" } } as
      & Partial<Event>
      & { conv?: string },
  );
  // a look one minute ago would defer the MIND to the digest; the named session answers now
  assertEquals(decide([look, line], s, WAKE, NOON), "think");
  // …and the night never falls on it either
  const night = Date.parse("2026-08-19T03:00:00Z"); // inside the default 23-8 span (UTC)
  assertEquals(decide([world(dm, 0, "seguí")], s, WAKE, night), "think");
});

Deno.test("attention: a pile deep enough wakes before the interval does", () => {
  const pile = Array.from({ length: 25 }, () => world("slack:C1", 0));
  assertEquals(decide([looked(1), ...pile], SESSION, WAKE, NOON), "think");
  assertEquals(decide([looked(1), ...pile.slice(0, 3)], SESSION, WAKE, NOON), "ignore");
  // the depth is the WORLD's, not one room's: the same 25 spread over five conversations
  // is the same amount of unread, and counts the same
  const spread = Array.from({ length: 25 }, (_, i) => world(`slack:C${i % 5}`, 0));
  assertEquals(decide([looked(1), ...spread], SESSION, WAKE, NOON), "think");
});

/** A voice note: all it can show the model is `<audio/>` — somebody spoke, contents sealed. */
const note = (conv: string, minAgo: number, id = "wa:n1") =>
  ev(
    "message",
    {
      ts: at(minAgo),
      envelope: { ...env(conv), external_id: id },
      parts: [{
        type: "file",
        kind: "audio",
        file: { mime_type: "audio/ogg", uri: "storage://media/n.ogg" },
      }],
    } as Partial<Event> & { conv?: string },
  );
/** Its words, landing minutes later as an `add` riding on the note (§3). */
const said = (conv: string, minAgo: number, ref = "wa:n1") =>
  ev(
    "message",
    {
      conv,
      ts: at(minAgo),
      payload: { action: "add", ref_external_id: ref },
      parts: [{ type: "text", kind: "transcript", text: "te comento por qué te escribo" }],
    } as Partial<Event> & { conv?: string },
  );

Deno.test("attention: the words of a note ALREADY LOOKED AT wake now — they are that note", () => {
  const C = "slack:C1";
  // the turn that read the note got `<audio/>` and could judge nothing; six minutes later
  // the words arrive, and that is the first moment the message can be read at all
  assertEquals(decide([note(C, 20), looked(10), said(C, 0)], SESSION, WAKE, NOON), "think");
  // …and it is the WORDS that wake: the same window without them has nothing owed
  assertEquals(decide([note(C, 20), looked(10)], SESSION, WAKE, NOON), "ignore");
  // a note still unread needs none of this — its words sit in the same pile it does, and
  // the digest reads the two together
  assertEquals(decide([looked(10), note(C, 5), said(C, 4)], SESSION, WAKE, NOON), "ignore");
  // inheritance is not an exemption: the night still swallows it, like the note itself
  assertEquals(
    decide([note(C, 20), looked(10), said(C, 0)], SESSION, { sleepHours: "0-23" }, NOON),
    "ignore",
  );
});

Deno.test("attention: a note and its words are ONE arrival, not two", () => {
  const notes = Array.from({ length: 13 }, (_, i) => note(`slack:C${i % 5}`, 5, `wa:n${i}`));
  const words = notes.map((_n, i) => said(`slack:C${i % 5}`, 4, `wa:n${i}`));
  // 26 rows, 13 things that happened — counting both halves would fake a pile deep enough
  assertEquals(decide([looked(10), ...notes, ...words], SESSION, WAKE, NOON), "ignore");
});

Deno.test("attention: a note whose words are on the way is SEALED — not news until they land", () => {
  const P: Wake = { processors: ["audio"] };
  // the summons case: the mirror carries the principal's own note into the mind, where any
  // line wakes now — but a processor is configured, so the note waits for its words
  assertEquals(decide([looked(1), note(MIND, 0)], SESSION, WAKE, NOON), "think");
  assertEquals(decide([looked(1), note(MIND, 0)], SESSION, P, NOON), "ignore");
  // …and the words are the wake, carrying the note with them
  assertEquals(decide([looked(1), note(MIND, 1), said(MIND, 0)], SESSION, P, NOON), "think");
  // the mirror's copy names the note by ROW where the wire id is the copy's own (§4)
  const copy = { ...note(MIND, 1, "copy:1"), id: "c1" } as Event;
  const named = {
    ...said(MIND, 0, "wa:n1"),
    payload: { action: "add", ref_external_id: "wa:n1", ref_id: "c1" },
  } as Event;
  assertEquals(decide([looked(1), copy], SESSION, P, NOON), "ignore");
  assertEquals(decide([looked(1), copy, named], SESSION, P, NOON), "think");
  // a forwarded note and a note in reply are notes of their own: their words are coming too
  for (const action of ["forward", "reply"] as const) {
    const sent = { ...note(MIND, 0), payload: { action } } as Event;
    assertEquals(decide([looked(1), sent], SESSION, P, NOON), "ignore");
  }
  // past the processor's deadline nobody is coming: the note is news as it stands
  assertEquals(decide([looked(20), note(MIND, 11)], SESSION, P, NOON), "think");
  // a kind no processor takes is never sealed
  assertEquals(
    decide([looked(1), note(MIND, 0)], SESSION, { processors: ["image"] }, NOON),
    "think",
  );
  // the world: a sealed note does not deepen the pile, and its words count once with it
  const notes = Array.from({ length: 25 }, (_, i) => note(`slack:C${i % 5}`, 1, `wa:n${i}`));
  assertEquals(decide([looked(2), ...notes], SESSION, P, NOON), "ignore");
  const words = notes.map((_n, i) => said(`slack:C${i % 5}`, 0, `wa:n${i}`));
  assertEquals(decide([looked(2), ...notes, ...words], SESSION, P, NOON), "think");
});

Deno.test("attention: the summons is the mind alias and the local rooms, NOTHING else", () => {
  assertEquals(decide([looked(1), world(MIND, 0)], SESSION, WAKE, NOON), "think");
  // a peer in a room of the org's own: no floor held, just looked, and asleep — still now
  const peer = ev(
    "message",
    {
      agent: { id: "a2", session_id: "mind" },
      conv: "mind@a1,mind@a2",
      ts: at(0),
      parts: [{ type: "text", kind: "text", text: "done: the report is in shared/" }],
    } as Partial<Event> & { conv?: string },
  );
  assertEquals(decide([looked(1), peer], SESSION, { sleepHours: "0-23" }, NOON), "think");
  // a DM is a hail to the PRINCIPAL's account, in a room the agent is a bystander in
  assertEquals(decide([looked(1), world("wa:5491155550109", 0)], SESSION, WAKE, NOON), "ignore");
  // its name said out loud, by someone who is not its principal, is still the world
  assertEquals(
    decide([looked(1), world("slack:C1", 0, "ping @a1 wdyt?")], SESSION, WAKE, NOON),
    "ignore",
  );
});

Deno.test("attention: a room's change wakes nobody — not the mind, a local room, a named session, nor the gate (§2)", () => {
  const change = (conv: string, by?: Partial<Event>) =>
    ev(
      "message",
      {
        ...by,
        conv,
        ts: at(0),
        parts: [{ type: "data", kind: "room", data: { joined: [{ address: "b@a3" }] } }],
      } as Partial<Event> & { conv?: string },
    );
  const peer = { agent: { id: "a2", session_id: "mind" } };
  assertEquals(decide([looked(1), change(MIND)], SESSION, WAKE, NOON), "ignore");
  assertEquals(decide([looked(1), change("mind@a1,mind@a2", peer)], SESSION, WAKE, NOON), "ignore");
  const build: Session = { id: "build", agentId: "a1", conversation: "build@a1" };
  assertEquals(decide([change("build@a1,mind@a2", peer)], build, WAKE, NOON), "ignore");
  assertEquals(relevant(CONFIG, change("mind@a1,mind@a2", peer)), false);
  // the word that follows it is what wakes, and the change is read with it
  assertEquals(
    decide([looked(1), change("mind@a1,mind@a2", peer), world(MIND, 0)], SESSION, WAKE, NOON),
    "think",
  );
});

Deno.test("attention: a reply to us wakes only while we hold the floor — else the digest", () => {
  const reply = (mine: Event, minAgo: number) =>
    ev(
      "message",
      {
        conv: "slack:C1",
        ts: at(minAgo),
        payload: { ref_id: mine.id },
        parts: [{ type: "text", kind: "text", text: "sure" }],
      } as Partial<Event> & { conv?: string },
    );
  const spoke = (minAgo: number) =>
    ev(
      "message",
      { ...SELF, conv: "slack:C1", ts: at(minAgo), payload: { turn_id: "T0" } } as
        & Partial<Event>
        & { conv?: string },
    );
  const fresh = spoke(3);
  assertEquals(decide([fresh, looked(1), reply(fresh, 0)], SESSION, WAKE, NOON), "think");
  const stale = spoke(60);
  assertEquals(decide([stale, looked(1), reply(stale, 0)], SESSION, WAKE, NOON), "ignore");
});

Deno.test("attention: engagement is HOLDING THE FLOOR — our word last, and recent", () => {
  const spoke = (minAgo: number) =>
    ev(
      "message",
      {
        ...SELF,
        conv: "slack:C1",
        ts: at(minAgo),
        payload: { turn_id: "T0" },
      } as Partial<Event> & { conv?: string },
    );
  // the look is recent in both, so rule 5 says wait: what answers is the floor, or nothing
  assertEquals(decide([spoke(3), looked(1), world("slack:C1", 0)], SESSION, WAKE, NOON), "think");
  assertEquals(decide([spoke(60), looked(1), world("slack:C1", 0)], SESSION, WAKE, NOON), "ignore");
});

Deno.test("attention: the principal speaking in a conversation takes the floor, and the agent is out of it", () => {
  // A wire echo carries `agent.id` (the classifier stamps it from their grant) and NO
  // session_id — an unstamped row reads as the ROUTED session's, the one world traffic
  // belongs to (§4): the mind, which this session is.
  const s: Session = { id: "mind", agentId: "a1", conversation: MIND };
  const self = { agent: { id: "a1", session_id: "mind" } };
  const byHand = (minAgo: number) =>
    ev("message", {
      agent: { id: "a1" }, // their phone in hand: no session_id, and never a turn_id
      ts: at(minAgo),
      envelope: { ...env("slack:C1"), sender: { address: "matias", name: "matias" } },
      parts: [{ type: "text", kind: "text", text: "yo sigo desde acá" }],
    } as Partial<Event>);
  const spoke = () =>
    ev(
      "message",
      { ...self, conv: "slack:C1", ts: at(4), payload: { turn_id: "T0" } } as
        & Partial<Event>
        & { conv?: string },
    );
  const look = looked(1, self); // recent, so rule 4 defers and only the floor can answer
  // the agent's word is 4 min old — engaged, and their line landing after it wakes it
  assertEquals(decide([spoke(), look, world("slack:C1", 0)], s, WAKE, NOON), "think");
  // the principal's word is the room theirs: the agent is not in it
  assertEquals(decide([byHand(3), look, world("slack:C1", 0)], s, WAKE, NOON), "ignore");
  // and it takes the floor from the agent at once, with no clock
  assertEquals(decide([spoke(), byHand(3), look, world("slack:C1", 0)], s, WAKE, NOON), "ignore");
  // their own line is never a reason to wake either
  assertEquals(decide([look, byHand(0)], s, WAKE, NOON), "ignore");
  // asleep, the agent still follows a conversation it holds the floor in, and only that one
  const night: Wake = { ...WAKE, sleepHours: "0-24" };
  assertEquals(decide([spoke(), look, world("slack:C1", 0)], s, night, NOON), "think");
  assertEquals(decide([byHand(3), look, world("slack:C1", 0)], s, night, NOON), "ignore");
});

Deno.test("attention: the principal's own lines in the world never make the digest due, nor count toward its pile", () => {
  const hourly: Wake = { digestMinutes: 60 };
  const byHand = (conv: string, minAgo: number) =>
    ev("message", {
      agent: { id: "a1" }, // their phone in hand: no session_id, and never a turn_id
      ts: at(minAgo),
      envelope: { ...env(conv), sender: { address: "matias", name: "matias" } },
      parts: [{ type: "text", kind: "text", text: "te encargo 4 kg de trucha" }],
    } as Partial<Event>);
  // the look is long past, and the principal's line is all that arrived: it waits for it
  assertEquals(decide([looked(98), byHand("wa:shop", 0)], SESSION, hourly, NOON), "ignore");
  // however many rooms they step into
  const rounds = Array.from({ length: 40 }, (_, i) => byHand(`wa:r${i}`, 0));
  assertEquals(decide([looked(1), ...rounds], SESSION, hourly, NOON), "ignore");
  // so the hour runs from the last look, and the other side's answer, past the floor's
  // ten minutes, finds the digest already due
  assertEquals(
    decide([looked(110), byHand("wa:shop", 18), world("wa:shop", 0)], SESSION, hourly, NOON),
    "think",
  );
  assertEquals(
    decide([looked(30), byHand("wa:shop", 18), world("wa:shop", 0)], SESSION, hourly, NOON),
    "ignore",
  );
});

Deno.test("attention: asleep, the ambient world waits for morning — the principal never does", () => {
  const night = Date.parse("2026-08-19T03:00:00Z"); // inside the default 23-8 span (UTC)
  const ambient = (base: number, minAgo = 10) =>
    ev(
      "message",
      {
        conv: "slack:C1",
        ts: at(minAgo, base),
        parts: [{ type: "text", kind: "text", text: "night shift" }],
      } as Partial<Event> & { conv?: string },
    );
  // by day the interval decides; at night nothing does — the same news, twice
  assertEquals(decide([ambient(NOON, 16)], SESSION, WAKE, NOON), "think");
  assertEquals(decide([ambient(night, 16)], SESSION, WAKE, night), "ignore");
  // and sleep BEATS the pile: a night that fills the room still waits for the morning,
  // which is the whole difference between sleeping and a slower cadence
  const pile = Array.from({ length: 40 }, (_, i) => ambient(night, 300 - i));
  assertEquals(decide(pile, SESSION, WAKE, night), "ignore");
  assertEquals(decide(pile, SESSION, { ...WAKE, sleepHours: null }, night), "think");
  // what still gets through at 3am: their own line to the session, and a conversation we hold
  const own = ev(
    "message",
    {
      ts: at(1, night),
      parts: [{ type: "text", kind: "text", text: "che" }],
    } as Partial<Event> & { conv?: string },
  );
  assertEquals(decide([...pile, own], SESSION, WAKE, night), "think");
});

/* ── the alarm (§10): a reminder is news the agent's own lines asked for ── */

/** A fired alarm, as the clock publishes it: harness-authored (no `agent`), its words as text. */
const alarm = (minAgo: number, base = NOON, conv = "slack:C1") =>
  ev(
    "alarm",
    {
      conv,
      ts: at(minAgo, base),
      parts: [{ type: "text", kind: "alarm", text: "send the appointment reminders" }],
    } as Partial<Event> & { conv?: string },
  );

Deno.test("alarm: a fired wake is answered NOW — no digest to wait for, no night to sleep", () => {
  // a turn closed five minutes ago, so the interval is not up: ambient news waits (§2)…
  const looked = (base = NOON) =>
    ev("message", { ...SELF, ts: at(5, base), payload: { turn_id: "T9" } } as Partial<Event>);
  assertEquals(decide([looked(), world("slack:C1", 3)], SESSION, WAKE, NOON), "ignore");
  // …but the agent set this one itself, at a time it chose: deferring it answers a question
  // nobody asked
  assertEquals(decide([looked(), alarm(3)], SESSION, WAKE, NOON), "think");
  // and 3am is exactly when a 3am alarm means to fire
  const night = Date.parse("2026-08-19T03:00:00Z"); // inside the default 23-8 span
  assertEquals(decide([looked(night), world("slack:C1", 3, "x")], SESSION, WAKE, night), "ignore");
  assertEquals(decide([looked(night), alarm(3, night)], SESSION, WAKE, night), "think");
});

Deno.test("signed out: the owner's line waits as the world's do, and the morning reads it", () => {
  const night = Date.parse("2026-08-19T03:00:00Z"); // inside the default 23-8 span (UTC)
  const morning = Date.parse("2026-08-19T08:30:00Z");
  const looked = (minAgo: number, base: number) =>
    ev("message", { ...SELF, ts: at(minAgo, base), payload: { turn_id: "T9" } } as Partial<Event>);
  const out = (minAgo: number, base: number) =>
    ev(
      "alarm",
      signedOutLine(
        { service: "google", address: "ana@x.io", agentId: "a1" },
        at(minAgo, base),
        "T0",
      ) as Partial<Event>,
    );
  // a reminder in the mind room wakes at once, night or day…
  const reminder = alarm(3, night, MIND);
  assertEquals(decide([looked(60, night), reminder], SESSION, WAKE, night), "think");
  // …but a sign-out sleeps through the night, however long since the last look, and the
  // turn that just closed in the mind room holds no floor over it
  assertEquals(decide([out(3, night)], SESSION, WAKE, night), "ignore");
  assertEquals(decide([looked(60, night), out(3, night)], SESSION, WAKE, night), "ignore");
  assertEquals(decide([looked(1, night), out(0, night)], SESSION, WAKE, night), "ignore");
  // the first look of the morning reads it, as the world's first digest
  const waiting = [looked(60, night), out(3, night)];
  assertEquals(decide(waiting, SESSION, WAKE, morning), "think");
  assertEquals(causeOf(waiting, SESSION, "think"), "world");
  // by day it waits for the digest like any line of the world's
  assertEquals(decide([looked(5, NOON), out(3, NOON)], SESSION, WAKE, NOON), "ignore");
  assertEquals(decide([looked(16, NOON), out(3, NOON)], SESSION, WAKE, NOON), "think");
});

Deno.test("update: a call's later word is answered NOW, until a turn reads past it", () => {
  const call = ev("tool_use", { ...SELF, ts: at(9), payload: { turn_id: "T1" } } as Partial<Event>);
  const answered = ev("tool_result", {
    ...SELF,
    ts: at(9),
    payload: { turn_id: "T1", ref_id: call.id, async: true },
  } as Partial<Event>);
  const looked = ev("message", {
    ...SELF,
    ts: at(8),
    payload: { turn_id: "T2" },
    extra: { consumed: answered.id },
  } as Partial<Event>);
  const update = (base = NOON) =>
    ev("tool_result", {
      ...SELF,
      ts: at(3, base),
      payload: { turn_id: "T1", ref_id: call.id, update: true, final: true },
    } as Partial<Event>);
  assertEquals(decide([call, answered, looked], SESSION, WAKE, NOON), "ignore");
  // the work the agent started, telling how it went on: no digest to wait for, no night
  const u = update();
  assertEquals(decide([call, answered, looked, u], SESSION, WAKE, NOON), "think");
  // …its call long out of the window: the update is news on its own
  assertEquals(decide([looked, u], SESSION, WAKE, NOON), "think");
  const night = Date.parse("2026-08-19T03:00:00Z");
  assertEquals(decide([call, answered, looked, update(night)], SESSION, WAKE, night), "think");
  // a turn that read it closed past it
  const read = ev("message", {
    ...SELF,
    ts: at(1),
    payload: { turn_id: "T3" },
    extra: { consumed: u.id },
  } as Partial<Event>);
  assertEquals(decide([call, answered, looked, u, read], SESSION, WAKE, NOON), "ignore");
  // a send's update is quiet: the world's tale, read by whatever turn comes next
  const told = ev("tool_result", {
    ...SELF,
    ts: at(3),
    payload: { turn_id: "T1", ref_id: call.id, update: true, final: true, quiet: true },
  } as Partial<Event>);
  assertEquals(decide([call, answered, looked, told], SESSION, WAKE, NOON), "ignore");
});

Deno.test("an errand's outcome is a result like any other, unless its tool marked it quiet", () => {
  const call = ev("tool_use", { ...SELF, ts: at(9), payload: { turn_id: "T1" } } as Partial<Event>);
  const pending = ev("tool_result", {
    ...SELF,
    ts: at(9),
    payload: { turn_id: "T1", ref_id: call.id },
  } as Partial<Event>);
  const closed = ev("message", {
    ...SELF,
    ts: at(8),
    payload: { turn_id: "T1b" },
    extra: { consumed: pending.id },
  } as Partial<Event>);
  const outcome = (quiet: boolean) =>
    ev("tool_result", {
      ...SELF,
      ts: at(7),
      payload: { turn_id: "T1", ref_id: call.id, gated: true, ...(quiet ? { quiet: true } : {}) },
    } as Partial<Event>);
  // a bash the principal approved ran: the chain owes the turn that reads how it went
  assertEquals(decide([call, pending, closed, outcome(false)], SESSION, WAKE, NOON), "think");
  // a send's outcome is the world's tale: the next turn, whatever opens it, reads it
  assertEquals(decide([call, pending, closed, outcome(true)], SESSION, WAKE, NOON), "ignore");
});

Deno.test("a script's answers wake nobody; the bash call that ran it still owes its step", () => {
  const bash = ev("tool_use", { ...SELF, ts: at(9), payload: { turn_id: "T1" } } as Partial<Event>);
  const call = (turn = "job:J") => {
    const u = ev("tool_use", {
      ...SELF,
      ts: at(8),
      payload: { turn_id: turn },
      extra: { bash: bash.id },
    } as Partial<Event>);
    const r = ev("tool_result", {
      ...SELF,
      ts: at(8),
      payload: { turn_id: turn, ref_id: u.id },
      extra: { bash: bash.id },
    } as Partial<Event>);
    return [u, r];
  };
  const answered = ev("tool_result", {
    ...SELF,
    ts: at(7),
    payload: { turn_id: "T1", ref_id: bash.id },
  } as Partial<Event>);
  const closed = ev("message", {
    ...SELF,
    ts: at(6),
    payload: { turn_id: "T1b" },
    extra: { consumed: answered.id },
  } as Partial<Event>);
  // inside the call: its answer is what continues the turn, whatever the script made
  assertEquals(decide([bash, ...call(), answered], SESSION, WAKE, NOON), "think");
  // a script that outlived the call: its answers, landing after the turn closed, are no news
  assertEquals(decide([bash, answered, closed, ...call()], SESSION, WAKE, NOON), "ignore");
});

Deno.test("alarm: once a turn has read past it, it stops asking — the horizon rules", () => {
  const a = alarm(5);
  // the closing message carries the horizon it consumed (§2): the alarm is behind it
  const closed = ev("message", {
    ...SELF,
    ts: at(1),
    payload: { turn_id: "T9" },
    extra: { consumed: a.id },
  } as Partial<Event>);
  assertEquals(decide([a], SESSION, WAKE, NOON), "think");
  assertEquals(decide([a, closed], SESSION, WAKE, NOON), "ignore");
});

/* ── windowOf (§5): the checkpoint is the floor, so the prompt prefix caches ── */

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
/** A world line `i` minutes past midnight. */
const lineAt = (i: number, ts = new Date(T0 + i * 60_000).toISOString()): Draft<Event> =>
  ({
    ts,
    type: "message",
    envelope: env(MIND),
    parts: [{ type: "text", kind: "text", text: `línea ${i}` }],
  }) as Draft<Event>;
/** The session's checkpoint over `covers`. */
const checkpointOver = (covers: [string, string]): Draft<Event> =>
  ({
    ts: new Date(T0).toISOString(),
    type: "summary",
    ...SELF,
    envelope: env(MIND),
    payload: { covers },
    parts: [{ type: "text", kind: "text", text: "## Open" }],
  }) as Draft<Event>;

async function withLog(f: (log: Log) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir();
  const log = await openLog(dir);
  try {
    await f(log);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("windowOf: before any checkpoint the window is everything past the boot floor", async () => {
  await withLog(async (log) => {
    const rows = await log.publish(Array.from({ length: 1203 }, (_, i) => lineAt(i)));
    const since = rows[2].ts; // the boot floor: strict, so the first three are backlog
    const window = await windowOf(log, since);
    assertEquals(window.map((e) => e.id), rows.slice(3).map((e) => e.id));
  });
});

Deno.test("windowOf: the latest checkpoint is the floor — the prefix stands still while rows arrive", async () => {
  await withLog(async (log) => {
    const rows = await log.publish(Array.from({ length: 10 }, (_, i) => lineAt(i)));
    const floor = (await log.publish(checkpointOver([rows[0].id, rows[5].id])))!;
    const head = (await windowOf(log)).map((e) => e.id);
    // what it covers is gone; what it left uncovered, and the record, are the window
    assertEquals(head, [...rows.slice(6).map((e) => e.id), floor.id]);
    // arrivals append: every byte before them is what the last turn sent
    const more = await log.publish([lineAt(10), lineAt(11)]);
    assertEquals(
      (await windowOf(log)).map((e) => e.id),
      [...head, ...more.map((e) => e.id)],
    );
    // the next checkpoint moves the floor, once
    const next = (await log.publish(checkpointOver([rows[0].id, rows[9].id])))!;
    assertEquals(
      (await windowOf(log)).map((e) => e.id),
      [floor.id, ...more.map((e) => e.id), next.id],
    );
  });
});

Deno.test("beforePool: each room's newest rows below the floor, and a far referent with what lies between", async () => {
  await withLog(async (log) => {
    const said = (i: number, extra: Partial<Envelope> = {}): Draft<Event> =>
      ({ ...lineAt(i), envelope: { ...env("C1"), ...extra } }) as Draft<Event>;
    await log.upsertConnections([{ service: "slack", address: "T1" }]);
    const rows = await log.publish([
      ...Array.from({ length: 50 }, (_, i) => said(i, i === 2 ? { external_id: "slack:far" } : {})),
      lineAt(50), // the session's own room: never a `<before>`
    ]);
    const window = () => windowOf(log);
    // no checkpoint, no floor: nothing below it, and the window lacks no referent
    assertEquals(await beforePool(log, await window(), SESSION), {
      rows: [],
      refs: [],
      between: {},
      home: [],
    });
    await log.publish(checkpointOver([rows[0].id, rows[50].id]));
    await log.publish([
      { ...said(51), payload: { ref_external_id: "slack:far" } } as Draft<Event>,
      lineAt(52),
    ]);
    const pool = await beforePool(log, await window(), SESSION);
    // the room's newest forty below the floor, and the referent they do not reach
    assertEquals(pool.rows.map((e) => e.id), rows.slice(10, 50).map((e) => e.id));
    assertEquals(pool.refs.map((e) => e.id), [rows[2].id]);
    // rows 3 to 9 lie between the referent and the newest forty
    assertEquals(pool.between, { [rows[2].id]: 7 });
  });
});

Deno.test("beforePool: a room's past reaches a day below the checkpoint, whatever the boot floor", async () => {
  await withLog(async (log) => {
    await log.upsertConnections([{ service: "slack", address: "T1" }]);
    const at = (hours: number) => new Date(T0 + hours * 3_600_000).toISOString();
    const said = (i: number, ts: string): Draft<Event> =>
      ({ ...lineAt(i, ts), envelope: env("C1") }) as Draft<Event>;
    const rows = await log.publish([said(0, at(-30)), said(1, at(-2)), said(2, at(-1))]);
    await log.publish(checkpointOver([rows[0].id, rows[2].id]));
    await log.publish([said(3, at(1))]);
    // two processes, booted a day apart: the same window draws the same pool
    const pools = await Promise.all(
      [at(-40), at(-3)].map(async (since) =>
        (await beforePool(log, await windowOf(log, since), SESSION)).rows.map((e) => e.id)
      ),
    );
    assertEquals(pools, [[rows[1].id, rows[2].id], [rows[1].id, rows[2].id]]);
  });
});

Deno.test("beforePool: a referent is found wherever the log holds it, a checkpoint or none", async () => {
  await withLog(async (log) => {
    await log.upsertConnections([{ service: "slack", address: "T1" }]);
    const said = (i: number, extra: Partial<Envelope> = {}): Draft<Event> =>
      ({ ...lineAt(i), envelope: { ...env("C1"), ...extra } }) as Draft<Event>;
    // before the boot floor: no window reads it, a reply still points at it
    const [old] = await log.publish([said(0, { external_id: "slack:old" })]);
    const since = new Date(T0 + 30 * 60_000).toISOString();
    await log.publish([{ ...said(60), payload: { ref_external_id: "slack:old" } } as Draft<Event>]);
    const pool = await beforePool(log, await windowOf(log, since), SESSION);
    assertEquals(pool.refs.map((e) => e.id), [old.id]);
    assertEquals(pool.between, { [old.id]: 0 }); // nothing lies between it and the reply
    // and a reply to nothing the log holds finds nothing: that is `re="?"`
    await log.publish([
      { ...said(61), payload: { ref_external_id: "slack:gone" } } as Draft<Event>,
    ]);
    const again = await beforePool(log, await windowOf(log, since), SESSION);
    assertEquals(again.refs.map((e) => e.id), [old.id]);
  });
});

Deno.test("beforePool: what the principal's lines act on in the session's room, a call with its answer", async () => {
  await withLog(async (log) => {
    await log.upsertConnections([{ service: "slack", address: "T1" }]);
    const ts = (i: number) => new Date(T0 + i * 60_000).toISOString();
    const [use] = await log.publish([{
      ts: ts(0),
      type: "tool_use",
      ...SELF,
      envelope: env(MIND),
      payload: { turn_id: "t1" },
      parts: [{
        type: "data",
        kind: "tool_use",
        data: { name: "bash", input: { command: "echo" } },
      }],
    } as Draft<Event>]);
    const [answer, own, world] = await log.publish([
      {
        ts: ts(0),
        type: "tool_result",
        ...SELF,
        envelope: env(MIND),
        payload: { turn_id: "t1", ref_id: use.id },
        parts: [{ type: "data", kind: "tool_result", data: { output: "(no output)" } }],
      },
      { ...lineAt(1), ...SELF, payload: { turn_id: "t2" } },
      { ...lineAt(2), envelope: env("C1") },
    ] as Draft<Event>[]);
    await log.publish(checkpointOver([use.id, world.id]));
    const acting = (i: number, ref: string, action?: string): Draft<Event> =>
      ({ ...lineAt(i), payload: { ref_id: ref, ...(action ? { action } : {}) } }) as Draft<Event>;
    await log.publish([
      acting(10, use.id, "reply"),
      acting(11, own.id, "reply"),
      // a row of another room is the world's, and `ref_external_id` is how a line points there
      acting(12, world.id, "reply"),
      // a plain line's `ref_id` is its provenance: it acts on nothing
      acting(13, own.id),
    ]);
    const pool = await beforePool(log, await windowOf(log), SESSION);
    assertEquals(pool.home.map((e) => e.id), [use.id, answer.id, own.id]);
  });
});

Deno.test("windowOf: a checkpoint stamped before the boot floor still leads the window", async () => {
  await withLog(async (log) => {
    const rows = await log.publish(Array.from({ length: 4 }, (_, i) => lineAt(i)));
    const floor = (await log.publish(checkpointOver([rows[0].id, rows[1].id])))!;
    const since = rows[2].ts; // the record's own stamp is midnight, before this
    assertEquals(
      (await windowOf(log, since)).map((e) => e.id),
      [floor.id, rows[3].id],
    );
  });
});

Deno.test("windowOf: a late-stamped row is inside by where it landed — position sets the floor", async () => {
  await withLog(async (log) => {
    const rows = await log.publish([lineAt(0), lineAt(1)]);
    await log.publish(checkpointOver([rows[0].id, rows[1].id]));
    // appended last, stamped before everything: an offline-synced message
    const late = (await log.publish(lineAt(2, new Date(T0 - 60_000).toISOString())))!;
    assertEquals((await windowOf(log)).at(-1)!.id, late.id);
  });
});

/* ── attachmentsOf: a tool's picture is kept the moment it is attached (§5) ── */

Deno.test("attachmentsOf: each read is kept as it was — a rewrite of the path leaves the earlier read its picture", async () => {
  const root = await Deno.realPath(await Deno.makeTempDir());
  try {
    const files = localFiles({ home: root, roots: [root] }, fileStorage(`${root}/data`));
    const shot = `${root}/shot.png`;
    await Deno.writeFile(shot, new Uint8Array([1, 2, 3]));
    const first = await attachmentsOf([shot], files);
    await Deno.writeFile(shot, new Uint8Array([9, 9, 9])); // the fix: same path, new bytes
    const second = await attachmentsOf([shot], files);
    const [a, b] = [first.parts[0].file.uri, second.parts[0].file.uri];
    assert(a !== b); // one path, two objects, each the picture it saw
    assertEquals([first.paths, second.paths], [{ [a]: "shot.png" }, { [b]: "shot.png" }]);
    // a vanished path is no attachment at all, and no refusal
    const gone = await attachmentsOf([`${root}/gone.png`], files);
    assertEquals([gone.parts, gone.refused], [[], []]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

/* ── specsOf: the offer is config's to shape ──────────────────────────── */

Deno.test("specsOf: `tools` names what the model sees — unset offers everything", () => {
  const bash = { spec: { name: "bash", description: "", input_schema: { type: "object" } } };
  const ports = { exec: { bash } } as unknown as XiPorts;
  const names = (tools?: string[]) => specsOf(ports, { ...CONFIG, tools }).map((t) => t.spec.name);
  assertEquals(names(), ["send", "search", "cancel", "conversation", "bash"]);
  // the coding-agent shape: built-ins and exec filter alike, by name
  assertEquals(names(["search", "cancel", "bash"]), ["search", "cancel", "bash"]);
  assertEquals(names([]), []); // an empty list is a model with no tools at all
  // the address book is offered where an account keeps one, and only there
  const withBook = {
    exec: { bash },
    contact: { whatsapp: { write: () => Promise.resolve({}) } },
  } as unknown as XiPorts;
  const offered = (held: { service: string }[]) =>
    specsOf(withBook, { ...CONFIG, tools: undefined }, held).map((t) => t.spec.name);
  assertEquals(offered([{ service: "slack" }]), names());
  assertEquals(offered([{ service: "slack" }, { service: "whatsapp" }]), [
    "send",
    "search",
    "cancel",
    "conversation",
    "contact",
    "bash",
  ]);
  const send = specsOf(ports, { ...CONFIG, tools: undefined })
    .find((t) => t.spec.name === "send")!;
  assert("connection" in (send.spec.input_schema.properties as Record<string, unknown>));
});

Deno.test("specsOf: where the docs are the table's, read · write · edit stand outside the list", () => {
  const shape = (name: string) => ({
    spec: { name, description: "", input_schema: { type: "object" } },
  });
  const exec = {
    bash: shape("bash"),
    read: shape("read"),
    write: shape("write"),
    edit: shape("edit"),
  };
  const names = (on: "filesystem" | "database") =>
    specsOf(
      { exec, docs: { on } } as unknown as XiPorts,
      { ...CONFIG, tools: ["search", "bash"] },
    ).map((t) => t.spec.name);
  // the scaffold's list names none of them, and the agent still reaches its own docs
  assertEquals(names("database"), ["search", "bash", "read", "write", "edit"]);
  // on files they are no docs tools of the harness's: the list decides, as for any exec tool
  assertEquals(names("filesystem"), ["search", "bash"]);
});

Deno.test("unknownTool: a program on PATH called as a tool is pointed through bash, with its usage", async () => {
  const bash = { spec: { name: "bash", description: "", input_schema: { type: "object" } } };
  const bins = () =>
    Promise.resolve([
      { dir: "/o/system/bin", programs: [{ name: "aread", usage: "aread <path>" }] },
      { dir: "/o/shared/bin", programs: [{ name: "gws" }] },
    ]);
  const ports = { exec: { bash }, bins } as unknown as XiPorts;
  assertEquals(
    await unknownTool("aread", CONFIG, ports),
    "unknown tool: aread is a program on your PATH, not a tool; run it through bash: aread <path>",
  );
  assertEquals(
    await unknownTool("gws", CONFIG, ports),
    "unknown tool: gws is a program on your PATH, not a tool; run it through bash: gws",
  );
  assertEquals(await unknownTool("grep", CONFIG, ports), "unknown tool: grep");
  // where bash is not offered, there is no door to name
  assertEquals(await unknownTool("aread", { tools: ["search"] }, ports), "unknown tool: aread");
  assertEquals(
    await unknownTool("aread", CONFIG, { bins } as unknown as XiPorts),
    "unknown tool: aread",
  );
});

/* ── unanswered: the rooms whose last word is not ours (§5) ─────────────── */

const ACCOUNT = "5491155550109";
const ACCOUNTS = new Set([ACCOUNT]);
/** A line in a wire room: a peer's by default (`sender` = the room, a DM), the account's
 *  own when `sender` is the connection, one of us when `agent` is stamped. */
const line = (
  conv: string,
  ts: string,
  over: {
    sender?: string;
    agent?: Event["agent"];
    kind?: "direct" | "group" | "channel" | "broadcast";
    name?: string;
    payload?: Record<string, unknown>;
    parts?: Event["parts"];
  } = {},
): Event =>
  ({
    id: `e${String(++n).padStart(3, "0")}`,
    ts,
    type: "message",
    ...(over.agent ? { agent: over.agent } : {}),
    envelope: {
      service: "whatsapp",
      connection_address: ACCOUNT,
      conversation: {
        address: conv,
        ...(over.kind ? { kind: over.kind } : {}),
        ...(over.name ? { name: over.name } : {}),
      },
      sender: { address: over.sender ?? conv },
    },
    parts: over.parts ?? [{ type: "text", kind: "text", text: "hola" }],
    ...(over.payload ? { payload: over.payload } : {}),
  }) as Event;
const T = (m: number) => `2026-09-16T14:${String(m).padStart(2, "0")}:00.000Z`;

Deno.test("hushedOn: what muted and crowded rooms left out is counted in one line, above the floor", async () => {
  const row = (room: string) => ({
    envelope: { service: "telegram", conversation: { address: room } },
  });
  const asked: unknown[] = [];
  const log = (rows: unknown[]) => ({
    read: (q: unknown) => {
      asked.push(q);
      return Promise.resolve(rows as Event[]);
    },
  });
  assertEquals(await hushedOn([], undefined, log([])), []);
  assertEquals(
    await hushedOn([], "2026-11-14T00:00:00Z", log([row("-4100"), row("-4100"), row("-4200")])),
    ["— 3 lines in 2 muted conversations not shown — search to read them —"],
  );
  assertEquals(asked[1], {
    after: "2026-11-14T00:00:00Z",
    types: ["message"],
    hushed: true,
    limit: HUSHED_READ + 1,
  });
  const many = Array.from({ length: HUSHED_READ + 1 }, () => row("-4100"));
  assertEquals(await hushedOn([], undefined, log(many)), [
    `— ${HUSHED_READ}+ lines in 1 muted conversation not shown — search to read them —`,
  ]);
});

Deno.test("unansweredOn: a room whose last word is a peer's is listed, newest room first, counting their run", () => {
  const lines = unansweredOn(
    [
      line("111", T(1), { name: "Ana", kind: "direct" }),
      line("222", T(2), { name: "Obra", kind: "group", sender: "333" }),
      line("111", T(3), { name: "Ana", kind: "direct" }),
      line("222", T(4), { name: "Obra", kind: "group", sender: ACCOUNT }), // our echo answers Obra
      line("111", T(5), { name: "Ana", kind: "direct" }),
    ],
    SESSION,
    ACCOUNTS,
    "UTC",
  );
  assertEquals(lines, [
    "unanswered — 1 conversation:",
    "· Ana — whatsapp direct, 3 since 16 Sep 14:01",
  ]);
});

Deno.test("typingOn: each conversation someone is writing in, and who when it is not the other side", () => {
  const now = Date.parse(T(10));
  const stamped = (e: Event, typing: Record<string, string>) =>
    ({ ...e, status: { typing } }) as Event;
  const named = (e: Event, name: string) =>
    ({ ...e, envelope: { ...e.envelope, sender: { ...e.envelope.sender!, name } } }) as Event;
  const fresh = new Date(now - 5_000).toISOString();
  const window = [
    named(line("333", T(1), { kind: "group", name: "Obra", sender: "777" }), "Ana"),
    stamped(line("111", T(2), { kind: "direct", name: "Facu" }), { "111": fresh }),
    stamped(line("333", T(3), { kind: "group", name: "Obra", sender: "888" }), { "777": fresh }),
    stamped(line("444", T(4), { kind: "direct", name: "Gero" }), {
      "444": new Date(now - 31_000).toISOString(),
    }),
  ];
  assertEquals(typingOn(window, now), [
    "typing — 2 conversations:",
    "· Facu — whatsapp direct",
    "· Obra — whatsapp group: Ana",
  ]);
  // the writer's word landing after the stamp drops the line
  assertEquals(typingOn([...window, line("111", T(10), { kind: "direct", name: "Facu" })], now), [
    "typing — 1 conversation:",
    "· Obra — whatsapp group: Ana",
  ]);
  assertEquals(typingOn(window, now + 30_000), []);
});

Deno.test("unansweredOn: a room's change of members is owed no answer", () => {
  const joined = line("444", T(6), {
    kind: "group",
    sender: "730@lid",
    parts: [{
      type: "data",
      kind: "room",
      data: { joined: [{ address: "730@lid" }], reason: "link" },
    }] as Event["parts"],
  });
  assertEquals(unansweredOn([joined], SESSION, ACCOUNTS, "UTC"), []);
});

Deno.test("unansweredOn: the fact is structural — a closed turn changes nothing, our word there does", () => {
  const asked = line("111", T(1), { name: "Ana", kind: "direct" });
  const closed = looked(0); // a turn closed in the mind: the horizon moved, Ana did not
  assertEquals(unansweredOn([asked, closed], SESSION, ACCOUNTS, "UTC").length, 2);
  const answered = line("111", T(2), { name: "Ana", kind: "direct", sender: ACCOUNT });
  assertEquals(unansweredOn([asked, closed, answered], SESSION, ACCOUNTS, "UTC"), []);
});

Deno.test("unansweredOn: a room whose newest row lacks a name still wears the one the window knows", () => {
  const lines = unansweredOn(
    [
      line("222", T(1), { name: "Obra", kind: "group", sender: "333" }),
      line("222", T(2), { kind: "group", sender: "333" }), // the bridge stamped no name here
    ],
    SESSION,
    ACCOUNTS,
    "UTC",
  );
  assertEquals(lines, [
    "unanswered — 1 conversation:",
    "· Obra — whatsapp group, 2 since 16 Sep 14:01",
  ]);
});

Deno.test("unansweredOn: our side is this complex or the account — a peer agent's word is theirs", () => {
  const principal = { id: "a1" }; // the classifier's stamp: no session, no turn — their own phone
  const peerAgent = { id: "a2", session_id: "mind" };
  const rooms = [
    line("111", T(1), { name: "Ana", kind: "direct" }),
    line("111", T(2), { name: "Ana", kind: "direct", sender: "549000", agent: principal }),
    line("222", T(3), { name: "Sol", kind: "direct" }),
    line("222", T(4), { name: "Sol", kind: "direct", sender: "549111", agent: peerAgent }),
  ];
  assertEquals(unansweredOn(rooms, SESSION, ACCOUNTS, "UTC"), [
    "unanswered — 1 conversation:",
    "· Sol — whatsapp direct, 2 since 16 Sep 14:03",
  ]);
});

Deno.test("unansweredOn: a local peer's DM carries no sender and is still theirs", () => {
  const dm = ev(
    "message",
    {
      conv: "mind@a1,mind@a2",
      ts: T(1),
      agent: { id: "a2", session_id: "mind" },
      parts: [{ type: "text", kind: "text", text: "can you take this one?" }],
    } as Partial<Event> & { conv?: string },
  );
  assertEquals(unansweredOn([dm], SESSION, ACCOUNTS, "UTC"), [
    "unanswered — 1 conversation:",
    "· mind@a1,mind@a2 — local, 1 since 16 Sep 14:01",
  ]);
  // and the agent's own reply there closes it
  assertEquals(unansweredOn([dm, selfMsg("mind@a1,mind@a2")], SESSION, ACCOUNTS, "UTC"), []);
});

Deno.test("unansweredOn: the session's own room and a broadcast are never unanswered", () => {
  const rooms = [
    ev(
      "message",
      { ts: T(1), envelope: { ...env(MIND), sender: { address: "matias" } } } as Partial<Event>,
    ),
    line("calendar:work", T(2), { kind: "broadcast" }),
    line("status@broadcast", T(3), { kind: "broadcast" }),
  ];
  assertEquals(unansweredOn(rooms, SESSION, ACCOUNTS, "UTC"), []);
});

Deno.test("unansweredOn: a reaction or a delete is a mark on a message, not a word owed an answer", () => {
  const rooms = [
    line("111", T(1), { name: "Ana", kind: "direct", sender: ACCOUNT }),
    line("111", T(2), {
      name: "Ana",
      kind: "direct",
      payload: { action: "add" },
      parts: [{ type: "data", kind: "reaction", data: { unicode: "👍" } }],
    }),
    line("111", T(3), { name: "Ana", kind: "direct", payload: { action: "delete" }, parts: [] }),
  ];
  assertEquals(unansweredOn(rooms, SESSION, ACCOUNTS, "UTC"), []);
});

Deno.test("unansweredOn: our reaction on their last line closes the room — theirs does not", () => {
  const react = (over: Record<string, unknown>) => ({
    name: "Ana",
    kind: "direct" as const,
    payload: { action: "add" },
    parts: [{ type: "data", kind: "reaction", data: { unicode: "❤️" } }] as Event["parts"],
    ...over,
  });
  // the shape the block was filling with: we answer, they close with a courtesy, and the
  // only thing our side has left to say is a reaction
  const closed = [
    line("111", T(1), { name: "Ana", kind: "direct", sender: ACCOUNT }),
    line("111", T(2), { name: "Ana", kind: "direct" }), // "gracias!!"
    line("111", T(3), react({ sender: ACCOUNT })), // the ❤️ from the phone
  ];
  assertEquals(unansweredOn(closed, SESSION, ACCOUNTS, "UTC"), []);
  // stamped by the agent rather than echoed by the account: the same close
  const byAgent = [closed[0], closed[1], line("111", T(3), react({ agent: { id: "a1" } }))];
  assertEquals(unansweredOn(byAgent, SESSION, ACCOUNTS, "UTC"), []);
  // theirs is still a mark: a thumbs-up on our word owes us nothing, and it must not open
  // the room either
  const theirs = [closed[0], line("111", T(2), react({}))];
  assertEquals(unansweredOn(theirs, SESSION, ACCOUNTS, "UTC"), []);
  // and it never answers FOR them: their words still stand after their own reaction
  const still = [line("111", T(1), { name: "Ana", kind: "direct" }), line("111", T(2), react({}))];
  assertEquals(unansweredOn(still, SESSION, ACCOUNTS, "UTC"), [
    "unanswered — 1 conversation:",
    "· Ana — whatsapp direct, 1 since 16 Sep 14:01",
  ]);
});

Deno.test("unansweredOn: a transcript rides `add` — it never closes a room, whatever sender it wears", () => {
  const audio = line("111", T(1), { name: "Ana", kind: "direct" });
  // the derived words of THEIR voice note: action `add`, here with no sender at all, which
  // the account-echo rule would read as ours — the part is what tells them apart
  const transcript = {
    ...line("111", T(2), {
      name: "Ana",
      kind: "direct",
      payload: { action: "add" },
      parts: [{ type: "text", kind: "transcript", text: "hola, te consulto por un turno" }],
    }),
    envelope: { ...audio.envelope, sender: undefined },
  } as Event;
  assertEquals(unansweredOn([audio, transcript], SESSION, ACCOUNTS, "UTC"), [
    "unanswered — 1 conversation:",
    "· Ana — whatsapp direct, 1 since 16 Sep 14:01",
  ]);
});

Deno.test("unansweredOn: `mentioned` when a word of theirs names an account of ours — in a room, never in a direct", () => {
  const named = { mentions: [{ address: ACCOUNT, name: "Estudio" }] };
  const rooms = [
    line("222", T(1), { name: "Obra", kind: "group", sender: "333" }),
    line("222", T(2), { name: "Obra", kind: "group", sender: "444", payload: named }),
    line("C07", T(3), {
      name: "obras",
      kind: "channel",
      sender: "U1",
      payload: { mentions: [{ address: "U9" }] },
    }),
    line("111", T(4), { name: "Ana", kind: "direct", payload: named }),
  ];
  assertEquals(unansweredOn(rooms, SESSION, ACCOUNTS, "UTC"), [
    "unanswered — 3 conversations:",
    "· Ana — whatsapp direct, 1 since 16 Sep 14:04",
    "· obras — whatsapp channel, 1 since 16 Sep 14:03",
    "· Obra — whatsapp group, 2 since 16 Sep 14:01 · mentioned",
  ]);
});

Deno.test("unansweredOn: past the cap the rest are counted, and a nameless room shows its address", () => {
  const rooms = Array.from({ length: UNANSWERED_ROOMS + 1 }, (_, i) => line(`r${i}`, T(i)));
  const lines = unansweredOn(rooms, SESSION, ACCOUNTS, "UTC");
  assertEquals(lines[0], `unanswered — ${UNANSWERED_ROOMS + 1} conversations:`);
  assertEquals(
    lines[1],
    `· r${UNANSWERED_ROOMS} — whatsapp, 1 since 16 Sep 14:${UNANSWERED_ROOMS}`,
  );
  assertEquals(lines.length, UNANSWERED_ROOMS + 2);
  assertEquals(lines.at(-1), "— 1 more");
});

Deno.test("causeOf: the principal's word or a reminder in the session's room asks; other rooms are the world's; the tail has no cause", () => {
  const word = ev("message"); // the principal's line, in the mind's own room
  const group = ev("message", { conv: "C-group" });
  const reminder = ev("alarm", { parts: [{ type: "text", kind: "alarm", text: "call Ana" }] });
  assertEquals(causeOf([word], SESSION, "think"), "asked");
  assertEquals(causeOf([group], SESSION, "think"), "world");
  assertEquals(causeOf([group, word], SESSION, "think"), "asked");
  assertEquals(causeOf([reminder], SESSION, "think"), "asked");
  // the turn over an unload's notice, the unload itself, the checkpoint: the stretch's tail
  assertEquals(causeOf([notice("a", "b")], SESSION, "think"), undefined);
  assertEquals(causeOf([group], SESSION, "unload"), undefined);
  assertEquals(causeOf([group], SESSION, "compact"), undefined);
  // an act runs a ruling the principal gave, or finishes calls the turn already made
  assertEquals(causeOf([], SESSION, "act", 1), "asked");
  assertEquals(causeOf([], SESSION, "act"), undefined);
  // news already answered asks nothing
  assertEquals(causeOf([word, selfMsg()], SESSION, "think"), undefined);
});

/* ── the decision model (§2): a light per room ───────────────────────── */

const LIT: Wake = { decision: { enabled: true, model: "m", effort: "low" } };
const light = (room: string, color: Color, consumed: string): Lit => ({
  parts: [{ type: "data", kind: "light", data: { color, reason: "r", model: "m", room } }],
  extra: { consumed },
});

Deno.test("attention: a green light wakes at once, and red news never makes the digest due", () => {
  const news = world("slack:C1", 0);
  // a recent look defers the world, unless the room's light is green
  assertEquals(decide([looked(1), news], SESSION, LIT, NOON), "ignore");
  const green = [light("slack:C1", "green", news.id)];
  assertEquals(decide([looked(1), news], SESSION, LIT, NOON, [], green), "think");
  // the interval is due, but red news is not what makes it so; yellow is weighed as ever
  const red = [light("slack:C1", "red", news.id)];
  assertEquals(decide([looked(16), news], SESSION, LIT, NOON, [], red), "ignore");
  const yellow = [light("slack:C1", "yellow", news.id)];
  assertEquals(decide([looked(16), news], SESSION, LIT, NOON, [], yellow), "think");
  assertEquals(decide([looked(1), news], SESSION, LIT, NOON, [], yellow), "ignore");
  // a light covers the room up to its horizon: a line after it is unjudged, and counts
  const later = world("slack:C1", 0);
  assertEquals(decide([looked(16), news, later], SESSION, LIT, NOON, [], red), "think");
  // the latest light of a room wins
  assertEquals(decide([looked(1), news], SESSION, LIT, NOON, [], [...green, ...red]), "ignore");
  // asleep, green still wakes, and yellow waits for the morning
  const night: Wake = { ...LIT, sleepHours: "0-24" };
  assertEquals(decide([looked(16), news], SESSION, night, NOON, [], green), "think");
  assertEquals(decide([looked(16), news], SESSION, night, NOON, [], yellow), "ignore");
});

Deno.test("attention: with the model on, the floor has hysteresis — only red takes the agent's, only green the principal's", () => {
  const spoke = ev(
    "message",
    { ...SELF, conv: "slack:C1", ts: at(4), payload: { turn_id: "T0" } } as
      & Partial<Event>
      & { conv?: string },
  );
  const bye = world("slack:C1", 0, "nos hablamos");
  const window = [spoke, looked(1), bye];
  // the agent holds the floor: with no light yet, the engaged rung answers
  assertEquals(decide(window, SESSION, LIT, NOON), "think");
  // a yellow there is still the conversation the agent is in
  assertEquals(
    decide(window, SESSION, LIT, NOON, [], [light("slack:C1", "yellow", bye.id)]),
    "think",
  );
  // the judge read the floor and lit the goodbye red
  const red = [light("slack:C1", "red", bye.id)];
  assertEquals(decide(window, SESSION, LIT, NOON, [], red), "ignore");
  // with the model off, lights are never read
  assertEquals(decide(window, SESSION, WAKE, NOON, [], red), "think");
  // the principal holds the floor: yellow leaves it theirs, green steps in
  const byHand = ev("message", {
    agent: { id: "a1" }, // their phone in hand: no session_id, and never a turn_id
    ts: at(3),
    envelope: { ...env("slack:C1"), sender: { address: "matias", name: "matias" } },
    parts: [{ type: "text", kind: "text", text: "yo sigo desde acá" }],
  } as Partial<Event>);
  const asks = world("slack:C1", 0, "¿a qué hora?");
  const theirs = [spoke, byHand, looked(1), asks];
  assertEquals(decide(theirs, SESSION, LIT, NOON), "ignore");
  assertEquals(
    decide(theirs, SESSION, LIT, NOON, [], [light("slack:C1", "yellow", asks.id)]),
    "ignore",
  );
  assertEquals(
    decide(theirs, SESSION, LIT, NOON, [], [light("slack:C1", "green", asks.id)]),
    "think",
  );
});

Deno.test("lookAhead: the next look is the digest after the last one, or the night's end", () => {
  const wake: Wake = { digestMinutes: 60, sleepHours: "23-8", timezone: "UTC" };
  const lastAt = (ts: string) =>
    ev(
      "message",
      { ...SELF, conv: MIND, ts, payload: { turn_id: "T0" } } as
        & Partial<Event>
        & { conv?: string },
    );
  const day = Date.parse("2026-08-19T14:10:00Z");
  assertEquals(lookAhead([lastAt("2026-08-19T13:40:00Z")], SESSION, wake, day), {
    night: false,
    next: Date.parse("2026-08-19T14:40:00Z"),
    dawn: false,
  });
  // a digest long due is due now
  assertEquals(lookAhead([lastAt("2026-08-19T09:00:00Z")], SESSION, wake, day).next, day);
  // one the night would hold comes at its end
  const late = Date.parse("2026-08-19T22:30:00Z");
  assertEquals(lookAhead([lastAt("2026-08-19T22:20:00Z")], SESSION, wake, late), {
    night: false,
    next: Date.parse("2026-08-20T08:00:00Z"),
    dawn: true,
  });
  const three = Date.parse("2026-08-20T03:00:00Z");
  assertEquals(lookAhead([lastAt("2026-08-19T22:20:00Z")], SESSION, wake, three), {
    night: true,
    next: Date.parse("2026-08-20T08:00:00Z"),
    dawn: true,
  });
});

Deno.test("judgeable: the rooms whose words no light covers, at every hour — none when off, or when the mind wakes anyway", () => {
  const a = world("slack:C1", 0);
  const b = world("slack:C2", 0);
  const rooms = (events: Event[], wake: Wake, lit: Lit[] = [], now = NOON) =>
    judgeable(events, SESSION, wake, now, lit).map((r) => r.room);
  assertEquals(rooms([looked(1), a, b], LIT), ["slack:C1", "slack:C2"]);
  assertEquals(rooms([looked(1), a, b], LIT, [light("slack:C1", "yellow", a.id)]), ["slack:C2"]);
  assertEquals(rooms([looked(1), a, b], WAKE), []);
  // the principal's word at home wakes the mind, and the turn reads every room
  const home = ev(
    "message",
    {
      ...SELF,
      conv: MIND,
      ts: at(0),
      parts: [{ type: "text", kind: "text", text: "¿algo nuevo?" }],
    } as Partial<Event> & { conv?: string },
  );
  assertEquals(rooms([looked(1), a, home], LIT), []);
  // asleep, the judge still reads the world: a green is the one way it wakes the mind
  const night = Date.parse("2026-08-19T03:00:00Z");
  assertEquals(rooms([a], LIT, [], night), ["slack:C1"]);
  // a mark is owed no answer, so it is never judged
  const reaction = ev(
    "message",
    {
      conv: "slack:C3",
      ts: at(0),
      payload: { action: "add" },
      parts: [{ type: "data", kind: "reaction", data: "👍" }],
    } as Partial<Event> & { conv?: string },
  );
  assertEquals(rooms([looked(1), reaction], LIT), []);
});

Deno.test("judgeable: the principal's own words are never judged, a voice note's transcript included", () => {
  // the principal typed into a world room from their phone: our complex, no turn
  const typed = ev(
    "message",
    {
      ...SELF,
      conv: "slack:C1",
      ts: at(0),
      parts: [{ type: "text", kind: "text", text: "hola" }],
    } as Partial<Event> & { conv?: string },
  );
  const rooms = (events: Event[]) =>
    judgeable(events, SESSION, LIT, NOON, []).map((r) => r.news.map((e) => e.id));
  assertEquals(rooms([looked(1), typed]), []);
  assertEquals(rooms([looked(1), ...notes(SELF, "w1")]), []);
  // their note's words are theirs, and judged
  const [, words] = notes({}, "w2");
  assertEquals(rooms([looked(1), words]), [[words.id]]);
});

/** A voice note and the words the transcriber gives it later, which wear the note's author:
 *  the stamp when our side spoke it, nothing of ours when they did. */
function notes(who: Partial<Event>, external: string): [Event, Event] {
  const note = ev("message", {
    ...who,
    ts: at(2),
    envelope: { ...env("slack:C1"), external_id: external },
    parts: [{
      type: "file",
      kind: "audio",
      file: { uri: "storage://media/a", mime_type: "audio/ogg" },
    }],
  } as Partial<Event>);
  const words = ev("message", {
    ...who,
    ts: at(0),
    envelope: { ...env("slack:C1"), external_id: `transcript:${external}` },
    payload: { action: "add", ref_external_id: external },
    parts: [{ type: "text", kind: "transcript", text: "ahí trato de organizar el domingo" }],
  } as Partial<Event>);
  return [note, words];
}

Deno.test("attention: the words of the principal's own voice note never wake, a look past it or not", () => {
  // the note landed before the last look; its words land after it
  const [mine, mineWords] = notes(SELF, "w1");
  assertEquals(decide([mine, looked(1), mineWords], SESSION, WAKE, NOON), "ignore");
  // the same for THEIR note: the words are the first legible copy, and wake now
  const [theirs, theirWords] = notes({}, "w2");
  assertEquals(decide([theirs, looked(1), theirWords], SESSION, WAKE, NOON), "think");
});
