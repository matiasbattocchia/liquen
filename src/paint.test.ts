import { assertEquals } from "@std/assert";
import { painter, type Surface } from "./paint.ts";
import { tailOf } from "./line.ts";
import { roomPart } from "./room.ts";
import { ownVoice, textOf } from "./render.ts";
import type { Event, Json, MessageEvent } from "./types.ts";

const AGENT = "laura";
const HOME = `mind@${AGENT}`;
const SESSION = { agentId: AGENT, id: "mind" };
const ZONE = "America/Argentina/Buenos_Aires";

// the colours are the surface's, not the transcript's: what a test reads is the words
// deno-lint-ignore no-control-regex
const COLOURS = /\x1b\[\d+m/g;
const plain = (s: string) => s.replaceAll(COLOURS, "");

/** The screen, as a string — the painter's whole output, escapes and all. */
function surface(over: Partial<Surface> = {}) {
  let screen = "";
  // the fake screen keeps its tail the way a real one does: the painter asks for a closed
  // row or a blank one, and gets only what is missing
  const tail = tailOf();
  const put = (t: string) => {
    tail.note(t);
    screen += t;
  };
  const s: Surface = {
    session: SESSION,
    home: HOME,
    zone: ZONE,
    write: put,
    // the REPL's: a block of its own, marked
    error: (t) => {
      put(tail.owed(2));
      put(`! ${t}`);
      put(tail.owed(1));
    },
    prompt: () => put(tail.owed(1)),
    gap: () => put(tail.owed(2)),
    thinking: true,
    clock: () => new Date("2026-09-11T14:14:00Z"),
    ...over,
  };
  return { p: painter(s), screen: () => screen };
}

/** The principal's half of a complex: a sender, no turn_id (§3). */
function asked(ts: string, text: string, name = "matias"): MessageEvent {
  return {
    id: `i-${ts}`,
    ts,
    type: "message",
    agent: { id: AGENT, session_id: "mind" },
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: HOME },
      sender: { address: "matias", name },
    },
    parts: [{ type: "text", kind: "text", text }],
  };
}

/** The agent's half: a turn_id, and nobody else's name on it. */
function answered(ts: string, text: string, extra?: Record<string, Json>): MessageEvent {
  return {
    id: `o-${ts}`,
    ts,
    type: "message",
    payload: { turn_id: `t-${ts}` },
    agent: { id: AGENT, session_id: "mind" },
    envelope: {
      service: "local",
      connection_address: "default",
      conversation: { address: HOME },
    },
    parts: [{ type: "text", kind: "text", text }],
    ...(extra ? { extra } : {}),
  };
}

// The recap says when and who the way the live transcript does — the same stamps, the
// same marks — so the page reads like the transcript it precedes.
Deno.test("recap: every message wears its mark and its time, in the org's clock, a blank line between", () => {
  const { p, screen } = surface();
  p.recap([
    asked("2026-09-11T14:13:00Z", "qué calendarios podés ver?"),
    answered("2026-09-11T14:14:00Z", "el tuyo y el de la clínica"),
    asked("2026-09-11T14:15:00Z", "gracias"),
  ]);
  assertEquals(
    plain(screen()),
    "11 Sep 11:13 ❯ qué calendarios podés ver?\n\n" +
      "11 Sep 11:14 • el tuyo y el de la clínica\n\n" +
      "11 Sep 11:15 ❯ gracias\n",
  );
});

Deno.test("recap: a turn that said nothing shows as nothing", () => {
  const { p, screen } = surface();
  p.recap([
    asked("2026-09-11T14:13:00Z", "hola"),
    answered("2026-09-11T14:20:00Z", "<|SILENCE|>", { silence: true }),
  ]);
  assertEquals(plain(screen()), "11 Sep 11:13 ❯ hola\n");
});

Deno.test("recap: a line that came through a wire says which, as the live copy does", () => {
  const { p, screen } = surface();
  const wired: Event = {
    ...asked("2026-09-11T14:13:00Z", "buen día", "Matías (WhatsApp)"),
    extra: { via: { service: "whatsapp" } },
  };
  p.recap([wired]);
  assertEquals(plain(screen()), "11 Sep 11:13 ❯ [via whatsapp] buen día\n");
});

Deno.test("recap: the agent's markdown is shown as styles", () => {
  const { p, screen } = surface();
  p.recap([answered("2026-09-11T14:14:00Z", "## Plan\nprimero **esto**, después `eso`")]);
  assertEquals(
    screen(),
    `\x1b[2m11 Sep 11:14\x1b[0m • \x1b[1mPlan\x1b[22m\nprimero \x1b[1mesto\x1b[22m, después \x1b[36meso\x1b[39m\n`,
  );
});

Deno.test("recap: a row with nothing to say is not a line", () => {
  const { p, screen } = surface();
  const media: Event = {
    ...asked("2026-09-11T14:13:00Z", ""),
    parts: [{ type: "data", kind: "search", data: {} }],
  } as Event;
  p.recap([media, answered("2026-09-11T14:14:00Z", "listo")]);
  assertEquals(plain(screen()), "11 Sep 11:14 • listo\n");
});

/* ── live: the agent's text, block by block ───────────────────────────────────── */

Deno.test("live: the agent's text opens with a blank line, the time and its mark, and closes with a blank line", () => {
  const { p, screen } = surface();
  p.delta({ kind: "text", text: "el tuyo " });
  p.delta({ kind: "text", text: "y el de la clínica" });
  p.event(answered("2026-09-11T14:14:00Z", "el tuyo y el de la clínica"));
  assertEquals(plain(screen()), "11 Sep 11:14 • el tuyo y el de la clínica\n\n");
});

// a send, a room change: the row the agent wrote into another conversation is its call's
// doing, and the call's own `⚙` row already says it — live, and in a recall of this room
Deno.test("live: a row the agent wrote into another conversation paints nothing", () => {
  const { p, screen } = surface();
  const sent = answered("2026-09-11T14:14:00Z", "Mecha, no te olvides de pasarme tu mail");
  sent.envelope.conversation = { address: "5491155550122", kind: "direct" };
  p.event(sent);
  const line = answered("2026-09-11T14:14:00Z", "");
  line.envelope.conversation = { address: "grp_ops", kind: "group", name: "ops" };
  line.parts = [roomPart({ joined: [{ address: "mind@cy" }] })];
  p.event(line);
  assertEquals(plain(screen()), "");
});

Deno.test("live: markdown streams as styles, a span held until it closes", () => {
  const { p, screen } = surface();
  p.delta({ kind: "text", text: "es **muy" });
  assertEquals(plain(screen()), "11 Sep 11:14 • es ");
  p.delta({ kind: "text", text: " simple** sí" });
  assertEquals(screen(), "\x1b[2m11 Sep 11:14\x1b[0m • es \x1b[1mmuy simple\x1b[22m sí");
});

// an idle hour is sixty silent turns: each one painting a line's end would be a column
// of blank lines under the last thing said
Deno.test("live: a turn that says nothing paints nothing at all", () => {
  const { p, screen } = surface();
  p.delta({ kind: "text", text: "<|SIL" });
  p.delta({ kind: "text", text: "ENCE|>" });
  p.event(answered("2026-09-11T14:20:00Z", "<|SILENCE|>", { silence: true }));
  assertEquals(plain(screen()), "");
});

Deno.test("live: the sentinel after words is not a word", () => {
  const { p, screen } = surface();
  p.delta({ kind: "text", text: "listo." });
  p.delta({ kind: "text", text: "\n\n<|SILENCE|>" });
  p.event(answered("2026-09-11T14:14:00Z", "listo.\n\n<|SILENCE|>"));
  assertEquals(plain(screen()), "11 Sep 11:14 • listo.\n\n");
});

Deno.test("live: the principal's line through a wire is dated and marked like a recalled one", () => {
  const { p, screen } = surface();
  p.event({
    ...asked("2026-09-11T14:13:00Z", "buen día", "Matías (WhatsApp)"),
    extra: { via: { service: "whatsapp" } },
  });
  assertEquals(plain(screen()), "11 Sep 11:13 ❯ [via whatsapp] buen día\n");
});

/** A voice note through a wire, and its transcript: the row that carries it, as ingest
 *  writes it after the file has landed. */
function voiceNote(): [MessageEvent, MessageEvent] {
  const via = { via: { service: "whatsapp" } };
  const audio: MessageEvent = {
    ...asked("2026-10-02T20:50:31Z", "", "Matías (WhatsApp)"),
    extra: via,
    parts: [{
      type: "file",
      kind: "audio",
      file: { mime_type: "audio/ogg", uri: "file:///n.ogg", size: 21840 },
    }],
  };
  const transcript: MessageEvent = {
    ...asked("2026-10-02T20:50:41Z", "", "Matías (WhatsApp)"),
    id: "i-transcript",
    extra: via,
    payload: { ref_id: audio.id, action: "add" },
    parts: [{ type: "text", kind: "transcript", text: "mandale a Mecha" }],
  };
  return [audio, transcript];
}

Deno.test("live: a line that is not words says what it carried, and its transcript follows", () => {
  const { p, screen } = surface();
  for (const e of voiceNote()) p.event(e);
  assertEquals(
    plain(screen()),
    "2 Oct 17:50 ❯ [via whatsapp] [audio]\n\n2 Oct 17:50 ❯ [via whatsapp] mandale a Mecha\n",
  );
});

Deno.test("recap: a line that is not words says what it carried, as the live copy does", () => {
  const { p, screen } = surface();
  p.recap(voiceNote());
  assertEquals(
    plain(screen()),
    "2 Oct 17:50 ❯ [via whatsapp] [audio]\n\n2 Oct 17:50 ❯ [via whatsapp] mandale a Mecha\n",
  );
});

Deno.test("live: a caption and a pin's label read after what carried them", () => {
  const { p, screen } = surface();
  p.event({
    ...asked("2026-09-11T14:13:00Z", "", "Matías (WhatsApp)"),
    extra: { via: { service: "whatsapp" } },
    parts: [
      {
        type: "file",
        kind: "image",
        file: { mime_type: "image/jpeg", uri: "file:///f.jpg", size: 1 },
        text: "el flyer",
      },
      {
        type: "data",
        kind: "location",
        data: { latitude: -32.9, longitude: -68.8, name: "Hippocampus" },
      },
    ],
  });
  assertEquals(
    plain(screen()),
    "11 Sep 11:13 ❯ [via whatsapp] [image] [location] el flyer Hippocampus\n",
  );
});

Deno.test("live: contact cards read by the names they show, after their mark", () => {
  const { p, screen } = surface();
  p.event({
    ...asked("2026-09-11T14:13:00Z", "", "Matías (WhatsApp)"),
    extra: { via: { service: "whatsapp" } },
    parts: [{
      type: "data",
      kind: "contacts",
      data: [
        { name: { formatted_name: "Carlos" }, phones: [{ phone: "+54 9 261 555-0101" }] },
        { name: { formatted_name: "" }, phones: [{ phone: "+54 9 261 555-0102" }] },
        { name: { formatted_name: "Ana" }, phones: [] },
      ],
    }],
  });
  assertEquals(plain(screen()), "11 Sep 11:13 ❯ [via whatsapp] [contact] Carlos, Ana\n");
});

Deno.test("live: a line typed on this surface is not painted twice", () => {
  const typed = ["hola"];
  const { p, screen } = surface({
    typed: (t) => typed.includes(t) && typed.splice(typed.indexOf(t), 1).length > 0,
  });
  p.event(asked("2026-09-11T14:13:00Z", "hola"));
  assertEquals(plain(screen()), "");
  assertEquals(typed, []);
});

Deno.test("live: a line another attachment sent for the principal is painted", () => {
  const { p, screen } = surface({ typed: () => false });
  p.event(asked("2026-09-11T14:13:00Z", "hacé que el arquero salte"));
  assertEquals(plain(screen()), "11 Sep 11:13 ❯ hacé que el arquero salte\n");
});

Deno.test("live: another attachment's line closes the agent's block, which reopens marked", () => {
  const { p, screen } = surface({ typed: () => false });
  p.delta({ kind: "text", text: "miro el juego" });
  p.event(asked("2026-09-11T14:13:00Z", "mostrame lo que tengas"));
  p.delta({ kind: "text", text: "acá está" });
  assertEquals(
    plain(screen()),
    "11 Sep 11:14 • miro el juego\n\n11 Sep 11:13 ❯ mostrame lo que tengas\n\n11 Sep 11:14 • acá está",
  );
});

Deno.test("live: a surface that lists no typed lines paints none of the principal's", () => {
  const { p, screen } = surface();
  p.event(asked("2026-09-11T14:13:00Z", "hola"));
  assertEquals(plain(screen()), "");
});

Deno.test("live: text after a tool line is a block of its own, marked again", () => {
  const { p, screen } = surface();
  p.delta({ kind: "text", text: "miro el calendario" });
  p.event({
    id: "u1",
    ts: "2026-09-11T14:14:00Z",
    type: "tool_use",
    payload: { turn_id: "t1" },
    agent: { id: AGENT, session_id: "mind" },
    envelope: { service: "local", connection_address: "default", conversation: { address: HOME } },
    parts: [{ type: "data", kind: "tool_use", data: { name: "search", input: {} } }],
  } as unknown as Event);
  p.delta({ kind: "text", text: "tenés dos turnos" });
  const out = plain(screen());
  assertEquals(out.startsWith("11 Sep 11:14 • miro el calendario\n⚙ "), true);
  assertEquals(out.endsWith("\n\n11 Sep 11:14 • tenés dos turnos"), true);
});

Deno.test("live: thinking streams dim in a block of its own, and the answer follows marked", () => {
  const { p, screen } = surface();
  p.delta({ kind: "thinking", text: "veamos" });
  p.delta({ kind: "text", text: "listo" });
  assertEquals(plain(screen()), "veamos\n\n11 Sep 11:14 • listo");
});

// The screen's shape is asked for, never printed: whatever order the tail hands things
// over in, one blank row stands between blocks and no run of events grows a column.
Deno.test("live: blocks stand one blank row apart, however the turn goes", () => {
  const { p, screen } = surface();
  const gate: Event = {
    id: "g1",
    ts: "2026-09-11T14:14:00Z",
    type: "permission_request",
    payload: { ref_id: "u1" },
    agent: { id: AGENT, session_id: "mind" },
    envelope: { service: "local", connection_address: "default", conversation: { address: HOME } },
    parts: [{ type: "data", kind: "permission_request", data: { detail: "send(...)" } }],
  } as unknown as Event;
  const use = {
    ...gate,
    id: "u1",
    type: "tool_use",
    payload: { turn_id: "t1" },
    parts: [{ type: "data", kind: "tool_use", data: { name: "send", input: {} } }],
  } as unknown as Event;
  const done = {
    ...use,
    id: "r1",
    type: "tool_result",
    parts: [{ type: "data", kind: "tool_result", data: { is_error: false, output: "ok" } }],
  } as unknown as Event;

  p.delta({ kind: "text", text: "mando" });
  p.event(use);
  p.event(gate);
  p.event(done);
  p.delta({ kind: "text", text: "listo" });
  p.event(answered("2026-09-11T14:14:00Z", "listo"));
  p.event(use); // a second call, straight after a closed turn
  p.event(done);

  const out = plain(screen());
  assertEquals(out.includes("\n\n\n"), false, `a column of blank lines:\n${JSON.stringify(out)}`);
  assertEquals(out.includes("mando\n⚙ send"), true); // the call sits under the words
  // the card stands under the call it asks about, in its block; the words are the next block
  assertEquals(out.includes("⚙ send(to: )\n? approve u1\n\n11 Sep 11:14 • listo"), true);
  // a call that did what it says adds no row of its own: the second one closes the screen
  assertEquals(out.endsWith("⚙ send(to: )\n"), true, JSON.stringify(out));
});

// A failure is the one outcome a reader has to act on, so it arrives with the reason
// already in hand: what the tool said, as it said it, under a call printed whole.
Deno.test("live: a call that failed says why, in the tool's own words", () => {
  const { p, screen } = surface();
  const use = {
    id: "u1",
    ts: "2026-09-11T14:14:00Z",
    type: "tool_use",
    payload: { turn_id: "t1" },
    agent: { id: AGENT, session_id: "mind" },
    envelope: { service: "local", connection_address: "default", conversation: { address: HOME } },
    parts: [{
      type: "data",
      kind: "tool_use",
      data: { name: "read", input: { path: "data/media/agenda de la clínica" } },
    }],
  } as unknown as Event;
  const broke = {
    ...use,
    id: "r1",
    type: "tool_result",
    parts: [{
      type: "data",
      kind: "tool_result",
      data: {
        is_error: true,
        output: "No such file or directory (os error 2):\n  data/media/agenda de la clínica\n",
      },
    }],
  } as unknown as Event;

  p.event(use);
  p.event(broke);

  const out = plain(screen());
  assertEquals(
    out,
    "⚙ read(data/media/agenda de la clínica)\n" +
      "✗ No such file or directory (os error 2):\n  data/media/agenda de la clínica\n",
  );
});

// Reopening a surface must not rewrite history into a mind that only ever talked: the
// calls it made, the outcomes and the cards it raised were the transcript too.
Deno.test("recap: the work shows, not just the words — and an open card is still answerable", () => {
  const gates: string[] = [];
  const { p, screen } = surface({ onGate: (ref) => gates.push(ref) });
  const at = (id: string, type: string, data: Json, payload: Record<string, Json> = {}): Event => ({
    id,
    ts: "2026-09-11T14:14:00Z",
    type,
    // a turn stamps what it writes; a principal's verdict is no turn's
    payload: type === "permission_response" ? payload : { turn_id: "t1", ...payload },
    agent: { id: AGENT, session_id: "mind" },
    envelope: { service: "local", connection_address: "default", conversation: { address: HOME } },
    parts: [{ type: "data", kind: type, data }],
  } as unknown as Event);

  p.recap([
    asked("2026-09-11T14:13:00Z", "mandale el saludo a Verónica"),
    at("u1", "tool_use", { name: "send", input: {} }),
    at("r1", "tool_result", { is_error: false, output: "ok" }),
    at(
      "g1",
      "permission_request",
      { tool: "send", call: "send(…)", detail: "send(to: Verónica)" },
      {
        ref_id: "u1",
      },
    ),
    at("g2", "permission_request", { tool: "send", call: "send(…)", detail: "send(to: Sofía)" }, {
      ref_id: "u2",
    }),
    at("p1", "permission_response", { behavior: "allow", scope: "once" }, { ref_id: "u2" }),
    answered("2026-09-11T14:14:00Z", "queda pendiente tu aprobación"),
  ]);

  const out = plain(screen());
  assertEquals(out.includes("⚙ send"), true); // the call it made
  assertEquals(out.includes("✓"), false); // which went fine, and so says nothing else
  // a card under a call the page shows is the ask and its handle, nothing repeated; one
  // whose call the page never showed names it whole
  assertEquals(out.includes("⚙ send(to: )\n? approve u1\n"), true);
  assertEquals(out.includes("? approve u2 send(to: Sofía)\n— u2 allowed once"), true);
  assertEquals(out.includes("answered"), false); // the answer is a row, not a mark on the ask
  assertEquals(gates, ["u1"]); // only the open one joins the pile `/y` answers
  assertEquals(out.includes("\n\n\n"), false);
});

// The transcript is append-only: a row written is never rewritten, so what a reopened
// surface prints for a window is exactly what the live screen printed as it happened —
// the ask, the answer, the outcome each on the row its own event bought.
Deno.test("a recap prints exactly what the live screen printed", () => {
  const TS = "2026-09-11T14:14:00Z";
  const at = (id: string, type: string, data: Json, payload: Record<string, Json> = {}): Event => ({
    id,
    ts: TS,
    type,
    // a turn stamps what it writes; a principal's verdict is no turn's
    payload: type === "permission_response" ? payload : { turn_id: "t1", ...payload },
    agent: { id: AGENT, session_id: "mind" },
    envelope: { service: "local", connection_address: "default", conversation: { address: HOME } },
    parts: [{ type: "data", kind: type, data }],
  } as unknown as Event);
  // the principal's own lines are the screen's to echo, not the painter's: they stand
  // outside the comparison, as does the blank row a live screen stands ready on
  const history: Event[] = [
    at("u1", "tool_use", { name: "send", input: { to: "Roxi", text: "a las diez" } }),
    at("g1", "permission_request", {
      tool: "send",
      call: "send(to: Roxi)",
      detail: "send(to: Roxana Campo (5492615550111), text: a las diez)",
      lands: ["Roxana Campo (5492615550111)"],
      account: "Sole (5491100000000) · whatsapp",
    }, { ref_id: "u1" }),
    at("r1", "tool_result", { is_error: false, output: { status: "pending_approval" } }, {
      ref_id: "u1",
    }),
    at("p1", "permission_response", { behavior: "allow", scope: "conversation" }, { ref_id: "u1" }),
    {
      ...at("r2", "tool_result", { is_error: false, output: "sent" }, {
        ref_id: "u1",
        gated: true,
      }),
      parts: [{
        type: "data",
        kind: "tool_result",
        text: "send(to: Roxi)",
        data: { is_error: false, output: "sent" },
      }],
    } as unknown as Event,
    at("u2", "tool_use", { name: "bash", input: { command: "date" } }),
    at("r3", "tool_result", { is_error: true, output: "Command exited with code 1" }, {
      ref_id: "u2",
    }),
    answered(TS, "listo, enviada"),
  ];

  const live = surface();
  for (const e of history) {
    if (e.type === "message" && ownVoice(e, SESSION)) {
      live.p.delta({ kind: "text", text: textOf(e) });
    }
    live.p.event(e);
  }
  const again = surface();
  again.p.recap(history);

  const seen = plain(live.screen());
  assertEquals(plain(again.screen()).trimEnd(), seen.trimEnd());
  assertEquals(
    seen.includes(
      "⚙ send(to: Roxi, text: a las diez)\n" +
        "? approve u1 → Roxana Campo (5492615550111) on Sole (5491100000000) · whatsapp\n" +
        "— u1 allowed for this conversation\n\n" +
        "⚙ bash(date)\n✗ Command exited with code 1\n",
    ),
    true,
    JSON.stringify(seen),
  );
});

// who answered, how and when stands above the answer: a thumb given on a phone, a `/y`
// typed at another terminal — principal lines like any other, painted live and recalled
Deno.test("a verdict reads under the line that gave it, live and reopened alike", () => {
  const TS = "2026-09-11T14:14:00Z";
  const at = (id: string, type: string, data: Json, payload: Record<string, Json> = {}): Event => ({
    id,
    ts: TS,
    type,
    // a turn stamps what it writes; a principal's verdict is no turn's
    payload: type === "permission_response" ? payload : { turn_id: "t1", ...payload },
    agent: { id: AGENT, session_id: "mind" },
    envelope: { service: "local", connection_address: "default", conversation: { address: HOME } },
    parts: [{ type: "data", kind: type, data }],
  } as unknown as Event);
  const card = (id: string, use: string) =>
    at(id, "permission_request", { tool: "send", call: "send(…)", detail: "send(to: Lucas)" }, {
      ref_id: use,
    });
  // a principal's answer: the settlement, signed, carrying the line that gave it
  const answered = (
    id: string,
    ts: string,
    use: string,
    data: Json,
    line: string,
    via?: Record<string, Json>,
  ): Event => ({
    ...asked(ts, ""),
    id,
    type: "permission_response",
    payload: { ref_id: use },
    parts: [
      { type: "data", kind: "permission_response", data },
      { type: "text", kind: "text", text: line },
    ],
    ...(via ? { extra: { via } } : {}),
  } as unknown as Event);
  const history: Event[] = [
    card("g1", "u1"),
    answered("p1", "2026-09-11T14:15:00Z", "u1", { behavior: "allow", scope: "once" }, "👍", {
      event: "w1",
      service: "whatsapp",
      conversation: "549",
    }),
    card("g2", "u2"),
    answered("p2", "2026-09-11T14:16:00Z", "u2", {
      behavior: "allow",
      scope: "conversation",
    }, "/y conv u2"),
  ];
  // another attachment's lines: this screen never echoed them
  const live = surface({ typed: () => false });
  for (const e of history) live.p.event(e);
  const again = surface();
  again.p.recap(history);
  const seen = plain(live.screen());
  assertEquals(plain(again.screen()).trimEnd(), seen.trimEnd());
  assertEquals(
    seen.trimEnd(),
    "? approve u1 send(to: Lucas)\n\n" +
      "11 Sep 11:15 ❯ [via whatsapp] 👍\n— u1 allowed once\n\n" +
      "? approve u2 send(to: Lucas)\n\n" +
      "11 Sep 11:16 ❯ /y conv u2\n— u2 allowed for this conversation",
  );
});

// a wake is why the agent acts with nobody having spoken: its note stands ahead of the
// work it set off, stamped like a line
Deno.test("a fired wake paints its note, live and reopened alike", () => {
  const wake = {
    id: "a1",
    ts: "2026-10-02T20:56:23Z",
    type: "alarm",
    payload: {},
    envelope: { service: "local", connection_address: "default", conversation: { address: HOME } },
    parts: [{ type: "text", kind: "alarm", text: "recordarle a Mecha el mail" }],
  } as unknown as Event;
  const use = {
    id: "u1",
    ts: "2026-10-02T20:56:25Z",
    type: "tool_use",
    payload: { turn_id: "t1" },
    agent: { id: AGENT, session_id: "mind" },
    envelope: { service: "local", connection_address: "default", conversation: { address: HOME } },
    parts: [{ type: "data", kind: "tool_use", data: { name: "search", input: { in: "549" } } }],
  } as unknown as Event;
  const live = surface();
  live.p.event(wake);
  live.p.event(use);
  const again = surface();
  again.p.recap([wake, use]);
  const seen = plain(live.screen());
  assertEquals(plain(again.screen()).trimEnd(), seen.trimEnd());
  assertEquals(seen.trimEnd(), "2 Oct 17:56 ⏰ recordarle a Mecha el mail\n\n⚙ search(549)");
});

// a sign-out is the harness's alarm too, and no clock fired it
Deno.test("a sign-out paints its account with no clock on it", () => {
  const s = surface();
  s.p.event({
    id: "a1",
    ts: "2026-10-02T20:56:23Z",
    type: "alarm",
    payload: {},
    extra: { signed_out: { service: "google", address: "ana@x.io" } },
    envelope: { service: "local", connection_address: "default", conversation: { address: HOME } },
    parts: [{ type: "text", kind: "alarm", text: "google ana@x.io is signed out" }],
  } as unknown as Event);
  assertEquals(plain(s.screen()).trimEnd(), "2 Oct 17:56 google ana@x.io is signed out");
});

// a refusal reads as the principal's `/n` and the row under it: their reason is their line,
// and the call it refused never ran, so no outcome follows. A cut turn reads as their
// `/cancel` — a Ctrl-C, typed nowhere, included — and nothing under it: the row is the cut,
// and the call it stopped mid-run draws no failure.
Deno.test("a /n and a /cancel read as the principal's lines, live and reopened alike", () => {
  const TS = "2026-10-02T16:42:59Z";
  const env = { service: "local", connection_address: "default", conversation: { address: HOME } };
  const history = [
    {
      ...asked(TS, ""),
      id: "p1",
      type: "permission_response",
      payload: { ref_id: "01a0fd7f-cde6-7000-8000-412733bbc24a" },
      parts: [
        {
          type: "data",
          kind: "permission_response",
          data: { behavior: "deny", scope: "once", reason: "en este caso Emi es un contacto" },
        },
        { type: "text", kind: "text", text: "/n en este caso Emi es un contacto" },
      ],
    },
    {
      id: "r1",
      ts: TS,
      type: "tool_result",
      payload: { ref_id: "u1", turn_id: "t1", gated: true },
      agent: { id: AGENT, session_id: "mind" },
      envelope: env,
      parts: [{
        type: "data",
        kind: "tool_result",
        text: "send(to: Emiliano Soto, …)",
        data: { output: "refused by your principal: …", is_error: true, refused: true },
      }],
    },
    {
      id: "u2",
      ts: "2026-10-02T16:44:00Z",
      type: "tool_use",
      payload: { turn_id: "t2" },
      agent: { id: AGENT, session_id: "mind" },
      envelope: env,
      parts: [{
        type: "data",
        kind: "tool_use",
        data: { name: "bash", input: { command: "sleep 60" } },
      }],
    },
    {
      id: "r2",
      ts: "2026-10-02T16:45:00Z",
      type: "tool_result",
      payload: { ref_id: "u2", turn_id: "t2" },
      agent: { id: AGENT, session_id: "mind" },
      envelope: env,
      parts: [{
        type: "data",
        kind: "tool_result",
        data: { output: "killed", is_error: true, cancelled: true },
      }],
    },
    {
      id: "c1",
      ts: "2026-10-02T16:45:00Z",
      type: "control",
      payload: { control: "cancel" },
      agent: { id: AGENT, session_id: "mind" },
      envelope: { ...env, sender: { address: "matias", name: "matias" } },
      parts: [{ type: "text", kind: "text", text: "/cancel" }],
    },
  ] as unknown as Event[];
  const live = surface({ typed: () => false }); // another attachment's lines, and a Ctrl-C
  for (const e of history) live.p.event(e);
  const again = surface();
  again.p.recap(history);
  const seen = plain(live.screen());
  assertEquals(plain(again.screen()).trimEnd(), seen.trimEnd());
  assertEquals(
    seen.trimEnd(),
    "2 Oct 13:42 ❯ /n en este caso Emi es un contacto\n— bbc24a refused once\n\n" +
      "⚙ bash(sleep 60)\n\n2 Oct 13:45 ❯ /cancel",
  );
});

// a lapse says why the card closed; an approved call that went fine says nothing more —
// the card asked for it and the `/y` gave it — and one that failed names the call, its own
// row long scrolled by
Deno.test("a lapse reads its reason; an approved call speaks only when it failed", () => {
  const TS = "2026-10-02T16:42:59Z";
  const env = { service: "local", connection_address: "default", conversation: { address: HOME } };
  const settled = (id: string, ref: string, data: Json) => ({
    id,
    ts: TS,
    type: "permission_response",
    payload: { ref_id: ref },
    envelope: env,
    parts: [{ type: "data", kind: "permission_response", data }],
  });
  const ran = (id: string, ref: string, call: string, data: Json) => ({
    id,
    ts: TS,
    type: "tool_result",
    payload: { ref_id: ref, turn_id: "t1", gated: true },
    agent: { id: AGENT, session_id: "mind" },
    envelope: env,
    parts: [{ type: "data", kind: "tool_result", text: call, data }],
  });
  const history = [
    settled("p1", "01a0fd7f-cde6-7000-8000-412733bbc24a", {
      behavior: "deny",
      scope: "once",
      lapsed: true,
      reason: "unanswered for 24h",
    }),
    ran("r1", "u2", "send(to: Roxi)", { is_error: false, output: { ok: true } }),
    ran("r2", "u3", "send(to: Vivian)", { is_error: true, output: "the bridge is down" }),
  ] as unknown as Event[];
  const live = surface();
  for (const e of history) live.p.event(e);
  const again = surface();
  again.p.recap(history);
  const seen = plain(live.screen());
  assertEquals(plain(again.screen()).trimEnd(), seen.trimEnd());
  assertEquals(
    seen.trim(),
    "— bbc24a lapsed: unanswered for 24h\n\n✗ send(to: Vivian) — the bridge is down",
  );
});

// the harness's own word reads as its sentence, never its wire shape, and a reopened
// screen draws it where the live one did; the agent taking its ask back is no verdict
Deno.test("an error reads as its sentence and a withdrawal as itself, live and reopened alike", () => {
  const TS = "2026-10-02T16:42:59Z";
  const env = { service: "local", connection_address: "default", conversation: { address: HOME } };
  const history = [
    {
      id: "e1",
      ts: TS,
      type: "error",
      envelope: env,
      parts: [{
        type: "data",
        kind: "error",
        data: { error: "that approval was already answered — 1 still waiting" },
      }],
    },
    {
      id: "p1",
      ts: TS,
      type: "permission_response",
      payload: { ref_id: "01a0fd7f-cde6-7000-8000-412733bbc24a", turn_id: "t1" },
      agent: { id: AGENT, session_id: "mind" },
      envelope: env,
      parts: [{
        type: "data",
        kind: "permission_response",
        text: "send(to: Vivian)",
        data: { behavior: "deny", scope: "once", reason: "withdrawn by the agent" },
      }],
    },
  ] as unknown as Event[];
  const live = surface();
  for (const e of history) live.p.event(e);
  const again = surface();
  again.p.recap(history);
  const seen = plain(live.screen());
  assertEquals(plain(again.screen()).trimEnd(), seen.trimEnd());
  assertEquals(
    seen.trim(),
    "! that approval was already answered — 1 still waiting\n— bbc24a withdrawn by the agent",
  );
});

// a `/y` typed on this screen is on it already: only the settlement's row is painted under it
Deno.test("live: a verdict typed here paints its row, not its line again", () => {
  const live = surface({ typed: (t) => t === "/y" });
  live.p.event({
    ...asked("2026-10-07T12:00:00Z", ""),
    id: "p1",
    type: "permission_response",
    payload: { ref_id: "01a0fd7f-cde6-7000-8000-412733bbc24a" },
    parts: [
      { type: "data", kind: "permission_response", data: { behavior: "allow", scope: "once" } },
      { type: "text", kind: "text", text: "/y" },
    ],
  } as unknown as Event);
  assertEquals(plain(live.screen()).trim(), "— bbc24a allowed once");
});

/* ── a watching surface (`liquen log tail`) ─────────────────────────── */

const watched = (): Event[] => {
  const room = {
    service: "local" as const,
    connection_address: "default",
    conversation: { address: HOME },
  };
  const self = { id: AGENT, session_id: "mind" };
  return [
    asked("2026-09-11T14:10:00Z", "revisá"),
    {
      id: "w1",
      ts: "2026-09-11T14:10:05Z",
      type: "thinking",
      agent: self,
      envelope: room,
      payload: { turn_id: "s1" },
      parts: [{
        type: "data",
        kind: "thinking",
        data: { thinking: "**Mirando**", signature: "x" },
      }],
    },
    {
      id: "w2",
      ts: "2026-09-11T14:10:05Z",
      type: "tool_use",
      agent: self,
      envelope: room,
      payload: { turn_id: "s1", stop_reason: "tool_use" },
      parts: [{ type: "data", kind: "tool_use", data: { name: "bash", input: { command: "ls" } } }],
    },
    {
      id: "w3",
      ts: "2026-09-11T14:10:06Z",
      type: "tool_result",
      agent: self,
      envelope: room,
      payload: { turn_id: "s1", ref_id: "w2" },
      extra: { exec: { exit_code: 0, duration_ms: 7, bytes: 12 } },
      parts: [{ type: "data", kind: "tool_result", data: { output: "a.txt\nb.txt" } }],
    },
  ] as Event[];
};

Deno.test("watch: the recap reads the thinking, every outcome with its facts, and the spend under its step", () => {
  const { p, screen } = surface({ watch: true, typed: () => false });
  p.recap(watched(), [{
    created_at: "",
    turn_id: "s1",
    kind: "think",
    model: "m",
    input_tokens: 900,
    output_tokens: 12,
    cache_read_tokens: 300,
  }]);
  assertEquals(
    plain(screen()),
    [
      "11 Sep 11:10 ❯ revisá",
      "",
      "**Mirando**",
      "",
      "⚙ bash(ls)",
      "Σ think 900 in / 12 out / 300 cache-read",
      "↳ a.txt",
      "  b.txt (exit 0 · 7 ms · 12 B)",
      "",
    ].join("\n"),
  );
  // a principal's surface paints neither the thinking nor a call that went fine
  const repl = surface();
  repl.p.recap(watched());
  assertEquals(plain(repl.screen()), "11 Sep 11:10 ❯ revisá\n\n⚙ bash(ls)\n");
});

Deno.test("watch: live, each outcome is a row under its call, and spend a row of its own", () => {
  const { p, screen } = surface({ watch: true, typed: () => false });
  const [, , use, result] = watched();
  p.event(use);
  p.usage({ created_at: "", turn_id: "s1", model: "m", input_tokens: 5, output_tokens: 1 });
  p.event(result);
  assertEquals(
    plain(screen()),
    "\n⚙ bash(ls)\nΣ think 5 in / 1 out\n↳ a.txt\n  b.txt (exit 0 · 7 ms · 12 B)\n".slice(1),
  );
});
