/**
 * connect/mirror.ts — the mind-alias mirror (DESIGN §4): one agent, many surfaces, one log.
 *
 * A principal-identified conversation on a connected surface (the WA self-chat, the Slack
 * self-DM) IS the mind — the same chat as the REPL, picked up from a phone. The mirror is
 * the broker-side component that keeps every such surface and the mind in sync, by COPY
 * (never rewrite — an event with the right envelope must exist in the log for a dispatcher
 * to carry it, and the wire original stays honest where it landed):
 *
 *   fan-in    an inbound on an alias conversation → a COPY into `mind@<agent>` — the agent
 *             wakes on it exactly as on a REPL line. `extra.via` holds the provenance
 *             (origin event id + wire coordinates); `cause` points home. A line or a
 *             reaction that answers a card enters as its settlement instead, carrying the
 *             line (`verdict.ts`): the mind holds no message the model does not read.
 *   fan-out   every mind event the REPL would show → a CC to every alias binding EXCEPT
 *             the origin surface (read off `extra.via`). Every crossing line opens with
 *             WHO, because a self-conversation renders both speakers as the same account
 *             and the tag is the surface's only input/output distinction: the agent's
 *             voice as `[agent] …`, its tool calls as `[agent tool] **bash**(git status)`
 *             (redacted to one line of `LINE`), a gate waiting on the principal as `[agent asks] …`,
 *             the harness's own word as `[system] …`, and the principal's own words as
 *             `[via <surface>] …` — input replayed as output, a `/y` and a thumb on a
 *             card among them, quoting the card's own crossing. Every tag ships wrapped
 *             in backticks, so a surface that reads markdown sets it apart from the words
 *             around it (WhatsApp renders it monospace; the bridge passes code spans
 *             through untouched). The log needs no tag: authorship is the bit.
 *
 * Fan-out applied to fan-in's own mind copy is what cross-broadcasts surfaces: a WA line
 * copies to the mind, and that copy CCs — tagged `[via whatsapp]` — to Slack, origin
 * skipped. A CC is a
 * plain outbound event on its service: the dispatchers post it and backfill `external_id`,
 * so the platform echo MERGES into it like any other send (§4). The loop is closed by
 * construction: CCs are agent-authored AND carry `extra.via`, so fan-in skips them; they
 * live in alias conversations, so fan-out never re-reads them.
 *
 * NO BACKFILL: the mirror skips imported history — a surface that connects mid-conversation
 * starts mid-stream; only the REPL reads the log, so only the REPL has history. It takes up
 * where the last run left off (main's `left`): a line that landed with nobody mirroring is
 * copied at the next start, once, since every line it took in left a later row in a mind.
 *
 * THE ECHO, twice over (§4). Every CC we write is posted, and the platform hands it back
 * through the ingest as an ordinary inbound — in an alias conversation that reads as the
 * principal speaking, so fan-in would copy our own words into the mind, fan them out to the
 * other surfaces, and let two aliases feed each other. Reconciliation is by id, never by
 * author (a self-conversation shows the same account both ways — that is what `[agent]` is
 * for), and it has two failure modes, each with its own defence:
 *
 *   the echo lands EARLY, before the dispatcher's backfill claims the CC (the 小-window) —
 *     an early echo can only be a post in flight, and a dispatcher stamps `posting_at` on
 *     the row before it posts, so the store says which posts those are. With none in the
 *     conversation the line is a person's and copies at once; with some, fan-in waits for
 *     them to land (`POSTING_MS` at most) and re-reads the origin row: the backfill has
 *     absorbed an echo by then, and a row that is gone copies nothing.
 *   the claim NEVER lands — the dispatcher died between posting and backfilling, or the API
 *     returned no id to stamp (a Slack file share). Then the echo stays a first-class
 *     inbound forever. But an inbound always carries the platform's id, so a CC of the same
 *     words, posted and still holding NONE, can only be that post: fan-in stamps it
 *     (`unclaimed`), which absorbs the echo exactly as the dispatcher would have, and copies
 *     nothing. The words are a file's caption as much as a line's text, and a line with none
 *     is nobody's echo: a voice note of the principal's is copied whatever waits there.
 *
 * Both read the store, never the mirror's memory: a restart between a post and its echo
 * changes nothing.
 */

import { aliasOf, type AliasRow } from "../store/connections.ts";
import { LOCAL_CONNECTION, MIND, parseSession, sessionAddress } from "../session.ts";
import {
  failedCallOf,
  failureOf,
  isLate,
  reactionOf,
  shortId,
  silenced,
  silent,
  unloadOf,
} from "../render.ts";
import { describeArtifactCard, describeCall, describeSendCard, nameResolver } from "../describe.ts";
import { roomOnly } from "../room.ts";
import { clipStart } from "../exec/truncate.ts";
import { SENDER_EMAIL, SENDER_NAME, senderEmail, senderFacts } from "../sender.ts";
import { type Words, words } from "../i18n.ts";
import { retryable } from "../mu.ts";
import { DEFAULT_PRESENCE } from "../config.ts";
import {
  answer,
  answerLine,
  isRefusal,
  parseVerdict,
  reactionVerdict,
  refusalText,
  type Said,
  settle,
} from "../verdict.ts";
import type { Gates } from "../store/gates.ts";
import type { Appender, DeliveryPatch, Reader, Subscriber } from "../store/log.ts";
import { timeOf } from "../store/id.ts";
import { RETRY_BACKOFF_MS } from "../store/sweep.ts";
import type {
  AlarmEvent,
  CallFailure,
  ControlEvent,
  DeltaEvent,
  Draft,
  ErrorEvent,
  Event,
  EventId,
  MessageEvent,
  Part,
  PermissionRequestEvent,
  PermissionResponseEvent,
  PresenceLevel,
  Service,
  ToolUseEvent,
} from "../types.ts";

export interface MirrorDeps {
  subscribe: Subscriber["subscribe"];
  /** The row it takes up after: where the last run left off (main's `left`). Absent ⇒ live. */
  from?: EventId;
  /** → the EventLog: copies and CCs are ordinary published events (§4 frontier rule). */
  publish: Appender["publish"];
  /** The echo re-read (小-window): is a post still in flight, is the origin row still
   *  there, or absorbed? */
  read: Reader["read"];
  /** The open cards, off the store (§9): what a surface's `/y` is read against. */
  gates: Gates["gates"];
  /** The live bindings (§4): connect flows write them, the mirror reads through. */
  aliases: () => Promise<AliasRow[]>;
  /** What a copy's parts are on a surface, a message at a time (`XiPorts.messages`): a service
   *  with none takes them all in one. */
  messages?: Record<string, (parts: Part[]) => Part[][]>;
  /** The roster's word for a member (§4) — what a principal's copy is signed with, and
   *  what the replayed-input tag names. Absent ⇒ the username. */
  nameOf?: (agentId: string) => Promise<string>;
  /** Who steers an agent (§4): a roster member writing on its surface who is not among
   *  them is a peer, whose line settles no card; `"*"` ⇒ everyone writing there steers.
   *  Absent ⇒ the binding's own principal. */
  principalsOf?: (agentId: string) => Promise<string[] | "*">;
  /** The org's language (config `locale`) — the harness's own words on a surface: the tags,
   *  the reply hint, the presence line. The model's voice needs no translating: the prefix
   *  states the locale and it answers in it. Unset, or a tongue we don't speak ⇒ English.
   *  Asked for each line it carries. */
  locale?: () => string | null | undefined;
  /** An agent's presence level (§9): what its surfaces hear of it at work, beyond its
   *  words, its cards and its errors. Unset, `waiting`. */
  presence?: (agentId: string) => PresenceLevel;
  /** Whether the stretch a mind is on was asked for (`Presence.asked`): an unload's line is
   *  presence too, and says nothing on work the world woke. Unset, every stretch was. */
  asked?: (agentId: string) => boolean;
  /** The unclaimed-CC repair: stamp a CC with the id its own post came back carrying —
   *  the dispatcher's `setDelivery`, run late by the mirror (it absorbs the echo row). */
  setDelivery?: (id: EventId, patch: DeliveryPatch) => Promise<void>;
  now?: () => string;
  onError?: (event: Event, err: unknown) => void;
}

/** Wire the mirror to the log. Returns its end, which copies what the log holds by then: the
 *  next start takes up after the last row of the org's own, so nothing before it may be left.
 *  Serialized: copies keep log order. `postingMs` is `POSTING_MS` — a waited constant, so the
 *  value is the seam (§9): a test passes a smaller one rather than sitting out a dead post's
 *  bound. */
export function createMirror(
  deps: MirrorDeps,
  postingMs: number = POSTING_MS,
): () => Promise<void> {
  const now = deps.now ?? (() => new Date().toISOString());
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (e: Event, work: () => Promise<void>) => {
    chain = chain.then(work).catch((err) => deps.onError?.(e, err));
  };

  // a failed model call's line, by mind, since the model last answered: the same failure
  // again is the same news, so it crosses once, and a wake on every arrival cannot fill a
  // chat with it
  const told = new Map<string, string>();

  let at = deps.from; // the newest row it has been handed
  const hear = (e: Event) => {
    if (at === undefined || e.id > at) at = e.id;
    if (silenced(e)) return; // silenced rows are not news (§5) — history never mirrors,
    //   and a muted chat's traffic never reaches a surface the principal silenced it from
    const mind = mindOf(e);
    if (mind !== null) {
      enqueue(e, async () => {
        const w = words(deps.locale?.());
        if (answered(e)) told.delete(mind);
        if (e.type === "error" && (e as ErrorEvent).parts[0].data.failed) {
          const said = errorLine(e as ErrorEvent, w);
          if (told.get(mind) === said) return;
          told.set(mind, said);
        }
        const level = deps.presence?.(mind) ?? DEFAULT_PRESENCE;
        const cc = await ccParts(e, deps, w, level, deps.asked?.(mind) ?? true);
        if (cc) await fanOut(deps, e, mind, cc, now);
      });
      return;
    }
    // CCs and copies never re-enter. A CC is OURS-not-yet-on-the-wire: agent-stamped with
    // no external_id at insert (§4). Agent presence ALONE no longer means ours — the
    // classifier stamps the principal's inbound rows too, and those (external_id always
    // present: ingests refuse to mint without one) must still fan in. A room's change is
    // no word to the agent: it stays in its room (§3).
    if (
      e.type !== "message" || (e.agent && !e.envelope.external_id) || viaOf(e) || roomOnly(e)
    ) return;
    const { service, connection_address, conversation } = e.envelope;
    enqueue(e, async () => {
      const binding = aliasOf(
        await deps.aliases(),
        service,
        connection_address,
        conversation.address,
      );
      if (binding) await fanIn(deps, e as MessageEvent, binding, postingMs, now);
    });
  };
  const close = deps.subscribe(hear, { from: deps.from });
  return async () => {
    close();
    for (;;) {
      await chain;
      // what the tail had not handed over yet, and then the copies those made: a line in the
      // mind goes on to the other surfaces
      const rest = at === undefined ? [] : await deps.read({ afterId: at });
      if (rest.length === 0) return;
      rest.forEach(hear);
    }
  };
}

/* ── fan-in: alias surface → the mind ─────────────────────────────────── */

/** How long a post stays in flight, at most, for fan-in to wait on: a `posting_at` older
 *  than this is a dispatcher that died mid-post, whose echo the unclaimed-CC guard takes.
 *  A live post lands well inside it, and fan-in waits only as long as one takes. */
const POSTING_MS = 5_000;

/** How often fan-in looks again while a post is in flight. */
const POSTING_POLL_MS = 20;

/** How far back the unclaimed-CC guard looks for an echo's twin. A false-positive bound,
 *  not a latency budget: past it, saying the same words again stops being confusable with
 *  a post whose claim never landed. */
const CLAIM_MS = 60_000;

/** How long after it was written a CC may still be posted: the ladder's last offer. */
const LADDER_MS = RETRY_BACKOFF_MS.reduce((all, wait) => all + wait, 0);

async function fanIn(
  deps: MirrorDeps,
  e: MessageEvent,
  binding: AliasRow,
  postingMs: number,
  now: () => string,
): Promise<void> {
  // who signs the copy. The binding says who is on the other side (§4): the row is signed
  // with their username and the roster's word for them, never the wire's display name — a
  // self-chat carries no sender at all (the account spoke), a principal's DM carries the
  // phone's. A steering room names nobody: whoever writes there steers, so the line is
  // signed by the sender the wire names, and a line that names none crosses as nothing.
  const wire = e.envelope.sender;
  const sender = binding.principal !== undefined
    ? {
      address: binding.principal,
      name: (await deps.nameOf?.(binding.principal)) ?? binding.principal,
    }
    : wire && { address: wire.address, name: wire.name ?? wire.address };
  if (!sender) return;

  // a post in flight here may be this row coming back early: let it land, then re-read. The
  // dispatcher's backfill absorbs an early echo of our own CC (dropped, merged into the CC)
  // — if the row is gone, there is nothing to copy. Nothing in flight, nothing to wait for
  while (await posting(deps, e, postingMs)) {
    await new Promise((r) => setTimeout(r, POSTING_POLL_MS));
  }
  const still = await deps.read({
    conversation: e.envelope.conversation.address,
    after: new Date(Date.parse(e.ts) - 1).toISOString(),
    filter: (x) => x.id === e.id,
    limit: 1,
  });
  if (still.length === 0) return;

  // still there — but is it US? An inbound always carries the platform's id (the ingests
  // refuse to mint an event without one), so a CC of the same words still holding NONE is
  // a post whose claim never happened: the dispatcher died between posting and backfilling,
  // or the API returned no id to stamp (a Slack file share). Repair what it missed — the
  // stamp absorbs this row into the CC — and copy nothing. Without it the echo reads as the
  // principal speaking, and fan-out sends that reading to the OTHER surfaces, which echo in
  // turn: two aliases feed each other and the mind fills with its own words (§4).
  const twin = await unclaimed(deps, e, binding.raw === true);
  if (twin) {
    if (e.envelope.external_id) {
      await deps.setDelivery?.(twin.id, { external_id: e.envelope.external_id });
    }
    return;
  }

  // the quote, TRANSLATED (§9): a surface quote names a surface row, but the agent reads
  // the mind — and its scoped port never sees the alias conversation (policy hides it), so
  // only the mirror, reading unscoped, can make the join. A quoted CC resolves to the mind
  // event it was made from (`extra.via.event`); that id rides the copy as `ref_id`, which
  // is how a `/y` quoting one of several cards names the card itself.
  const mind = sessionAddress(binding.agentId, MIND);
  const origin = await quotedOrigin(deps, e, mind);
  // a roster member other than the mind's own wrote it (the classifier's stamp): the copy
  // keeps who, so the mind reads another agent's line as that agent's (`extra.via.agent`).
  // Where everyone steers (`principals: "*"`), a member writes as the person they are
  const stamped = e.agent?.id !== undefined && e.agent.id !== binding.agentId
    ? e.agent.id
    : undefined;
  const steering = stamped === undefined ? [] : await deps.principalsOf?.(binding.agentId) ?? [];
  const writer = steering === "*" ? undefined : stamped;
  // whose, and where from, whatever the row becomes in the mind
  const from = {
    // the principal's stamp (§3): whose mind + entered through the harness — a surface is
    // the mind's face, so the row is the MIND session's. No turn_id: input, not voice —
    // exactly a REPL line in wire clothing.
    agent: { id: binding.agentId, session_id: MIND },
    envelope: {
      service: "local" as const,
      connection_address: LOCAL_CONNECTION,
      conversation: { address: mind },
      sender,
    },
    extra: {
      via: {
        event: e.id,
        service: binding.service,
        connection: e.envelope.connection_address,
        conversation: e.envelope.conversation.address,
        ...(e.envelope.external_id ? { external_id: e.envelope.external_id } : {}),
        ...(writer !== undefined ? { agent: writer } : {}),
      },
      // what the wire said of the sender beyond the envelope (`sender.ts`): the copy is the
      // same person speaking, and the mind's readers find it where the line's would
      ...senderFacts(e),
    },
  };

  // a line or a reaction that answers a card is the principal settling it (§9): the mind
  // gets the settlement, carrying the line, and no message — read by the same rule the door
  // reads a terminal's `/y` by (`verdict.ts`). What settles nothing is the harness's to say.
  // Only who steers rules on an ask: a peer's `/y` is a line like any other
  const steers = writer === undefined || writer === binding.principal ||
    steering.includes(writer);
  const card = origin && steers ? await cardAt(deps, mind, origin) : undefined;
  const said = steers ? verdictSaid(e, card) : undefined;
  if (said) {
    const a = answer(said, await deps.gates({ agentId: binding.agentId, sessionId: MIND }), card);
    const settled = isRefusal(a) ? a : await settle(
      (rows) => deps.publish(rows),
      a,
      "line" in said ? said.line : said.glyph,
      from,
    );
    if (isRefusal(settled)) {
      await deps.publish({
        ts: now(),
        type: "error",
        payload: { ref_id: e.id }, // the line that settled nothing
        envelope: {
          service: "local",
          connection_address: LOCAL_CONNECTION,
          conversation: { address: mind },
        },
        parts: [{
          type: "data",
          kind: "error",
          data: { error: refusalText(settled), refusal: settled },
        }],
      } as Draft<ErrorEvent>);
    }
    return;
  }

  await deps.publish({
    ts: e.ts, // when it was written: the copy of a line from a stop may land days after
    type: "message",
    // `ref_external_id` still rides along as the mark that they quoted AT ALL — a quote
    // that resolves to nothing falls back to provenance, not to silence. The action rides
    // too: a reaction is an `add` or a `remove` naming what it sits on.
    payload: {
      ref_id: origin ?? e.id,
      ...(e.payload?.ref_external_id ? { ref_external_id: e.payload.ref_external_id } : {}),
      ...(e.payload?.action ? { action: e.payload.action } : {}),
    },
    ...from,
    parts: e.parts ?? [],
  } as Draft<MessageEvent>);
}

/** A surface row as a verdict, if it is one: a `/y` · `/n` line, wherever it points, or a
 *  reaction from the verdict table ON a card. A thumb on any other row, a glyph off the
 *  table, an un-react — conversation, copied like any line. */
function verdictSaid(e: MessageEvent, card: PermissionRequestEvent | undefined): Said | undefined {
  const glyph = reactionOf(e);
  if (glyph === undefined) {
    const line = textOf(e);
    return parseVerdict(line) ? { line } : undefined;
  }
  if (!card || e.payload?.action === "remove" || !reactionVerdict(glyph)) return undefined;
  return { glyph };
}

/** The card a mind row id names, if it names one. */
async function cardAt(
  deps: Pick<MirrorDeps, "read">,
  mind: string,
  id: EventId,
): Promise<PermissionRequestEvent | undefined> {
  const [card] = await deps.read({
    conversation: mind,
    types: ["permission_request"],
    limit: 1,
    filter: (x) => x.id === id,
  });
  return card as PermissionRequestEvent | undefined;
}

/** The mind event a quoted surface row was made from, if the quote can be joined. Both
 *  directions of the crossing carry the join, at opposite ends:
 *
 *    OURS   — the quoted row is one of our CCs, and its `extra.via.event` names the mind
 *             event it was made from (the approval card, the agent line, whatever crossed).
 *    THEIRS — the quoted row is an inbound, and the mind's own copy of it carries the
 *             surface id in `extra.via.external_id`. The transcriber's case (§5): a
 *             transcript is an `add` naming the audio it transcribes, and in the mind it has
 *             to name the audio's COPY, which is the only row the agent can see.
 *
 *  A quote that joins to neither (a row outside the log) resolves to nothing and the copy
 *  keeps plain provenance. */
async function quotedOrigin(
  deps: MirrorDeps,
  e: MessageEvent,
  mind: string,
): Promise<EventId | undefined> {
  const quoted = e.payload?.ref_external_id;
  if (!quoted) return undefined;
  const ours = await deps.read({
    conversation: e.envelope.conversation.address,
    limit: 1,
    filter: (x) => x.envelope.external_id === quoted,
  });
  const via = ours[0]?.extra?.via as { event?: EventId } | undefined;
  if (via?.event) return via.event;
  const theirs = await deps.read({
    conversation: mind,
    limit: 1,
    filter: (x) => (x.extra?.via as { external_id?: string } | undefined)?.external_id === quoted,
  });
  return theirs[0]?.id;
}

/** Is a post of ours in flight in the conversation `e` landed in — taken to the wire before
 *  it by a dispatcher (`posting_at`, stamped before the post goes out, so before any echo of
 *  it) for the offer it stands at, and not answered yet? Only such a post can come back as
 *  `e` without the row that sent it holding its id. One that has been in flight past
 *  `postingMs` is a dispatcher that died mid-post: no longer waited on. */
async function posting(deps: MirrorDeps, e: MessageEvent, postingMs: number): Promise<boolean> {
  const since = new Date(Date.now() - postingMs).toISOString();
  const landed = new Date(timeOf(e.id)).toISOString();
  const rows = await deps.read({
    conversation: e.envelope.conversation.address,
    types: ["message"],
    state: "queued",
    beforeId: e.id,
    limit: 1,
    filter: (x) => {
      const at = x.status?.posting_at;
      return x.agent !== undefined && x.envelope.external_id === undefined &&
        at !== undefined && at >= (x.status?.queued_at ?? "") && at > since && at <= landed;
    },
  });
  return rows.length > 0;
}

/** Our own post, returning unrecognized: a CC on this surface saying the same (`saidBy`),
 *  taken to the wire (`posting_at`) and with no `external_id`. A healthy dispatcher stamps its
 *  row in milliseconds, so an unstamped one means the claim never landed — the state is
 *  otherwise unobservable, which is what makes the match safe. How far back it lies is counted
 *  from the post, since a CC that waited goes out long after it was written. Newest first: the
 *  last thing we said is what just came back. */
async function unclaimed(
  deps: MirrorDeps,
  e: MessageEvent,
  raw: boolean,
): Promise<Event | undefined> {
  const said = saidBy(e, raw);
  if (said === "") return undefined;
  const since = (ms: number) => new Date(Date.parse(e.ts) - ms).toISOString();
  const posted = since(CLAIM_MS);
  const rows = await deps.read({
    conversation: e.envelope.conversation.address,
    types: ["message"],
    after: since(LADDER_MS + CLAIM_MS),
    filter: (x) =>
      x.agent !== undefined && x.envelope.external_id === undefined &&
      (x.status?.posting_at ?? "") > posted && saidBy(x as MessageEvent, raw) === said,
  });
  return rows.at(-1);
}

/** What a line says, in whichever of its parts: its text, the captions of its files. A
 *  platform writes the words it is given in its own marks, and hands them back in what its
 *  marks read as, so a line that went and came is known by its letters, digits and emoji; one
 *  that has none, by its text. A `raw` surface's copies open with no tag that tells them from
 *  a person's words, so there the words are compared as they are. */
function saidBy(e: MessageEvent, raw: boolean): string {
  const text = (e.parts ?? []).map((p) => p.text ?? "").filter((t) => t !== "").join("\n").trim();
  return raw ? text : text.replace(/[^\p{L}\p{N}\p{Extended_Pictographic}]+/gu, "") || text;
}

/* ── fan-out: the mind → every alias surface but the origin ───────────── */

async function fanOut(
  deps: MirrorDeps,
  e: Event,
  agentId: string,
  cc: CC,
  now: () => string,
): Promise<void> {
  const via = viaOf(e);
  // a copy goes to every surface the principal HOLDS: a revoked or signed-out binding still
  // names its history, but nothing sent there reaches anyone
  const targets = (await deps.aliases()).filter((a) =>
    a.live && a.agentId === agentId &&
    !(via && via.service === a.service && via.conversation === a.conversation)
  );
  if (targets.length === 0) return;
  // a principal's line that points at a mind row — the card a `/y` answers, the card a
  // thumb sits on — quotes that row's crossing on each surface, the surface's own way of
  // pointing: a reply there, where a terminal names the card by its handle
  const pointed = e.type === "message" && e.payload?.turn_id === undefined
    ? e.payload?.ref_id
    : e.type === "permission_response" && !e.parts[0].data.every
    ? (await cardOf(deps, e.envelope.conversation.address, e.payload.ref_id))?.id
    : e.type === "tool_use"
    ? await withdrawnBy(deps, e as ToolUseEvent)
    : undefined;
  // the email they are known by: the wire's, or the address itself where it is one (the
  // portal's) — on the CC either way, where a dispatcher looks
  const email = senderEmail(e);
  const quotes = await Promise.all(
    targets.map((a) => pointed ? crossingOf(deps, a.conversation, pointed) : undefined),
  );
  // a copy is a row for each message it makes there, the first with the quote and all of them
  // under the tag: a file with no words of its own still says whose it is, there and when it
  // comes back. A raw surface's dispatcher renders the crossing itself, so its copy carries
  // what the event is — its own parts, and on `via` the facts the tagged line would have
  // spelled. What crosses is decided above, the same for every surface
  const copies = targets.flatMap((a, i) => {
    const { parts, tag, tagged } = cc(a);
    const each = a.raw ? [(e.parts ?? []) as Part[]] : deps.messages?.[a.service]?.(parts);
    return (each ?? [parts]).map((message, n) => ({
      a,
      tagged,
      quote: n === 0 ? quotes[i] : undefined,
      parts: n === 0 ? message : [{ type: "text", kind: "text", text: tag! } as Part, ...message],
    }));
  });
  await deps.publish(copies.map(({ a, tagged, quote, parts }): Draft<MessageEvent> => ({
    ts: now(),
    type: "message",
    payload: { ref_id: e.id, ...(quote ? { ref_external_id: quote } : {}) },
    // the CC is the agent's leg speaking on that surface (dispatch resolves the author's
    // alter-ego token off `agent.id`) — mind content, so the MIND session's row (§4)
    agent: { id: agentId, session_id: MIND },
    envelope: {
      service: a.service as Service, // the map stores wire strings; bindings are known services
      connection_address: a.connection,
      conversation: { address: a.conversation },
    },
    parts,
    extra: {
      // who a principal's line is, for a dispatcher that knows people its own way: the
      // email they are known by, and the name the tag says — which it may write in its
      // place (`sender.ts`)
      ...senderFacts(e),
      ...(email ? { [SENDER_EMAIL]: email } : {}),
      ...(tagged ? { [SENDER_NAME]: tagged } : {}),
      via: {
        event: e.id,
        service: "local",
        conversation: sessionAddress(agentId, MIND),
        ...(a.raw ? rawVia(e) : {}),
      },
      // presence is only true while the turn runs: the sweeper never re-offers it
      ...(e.type === "delta" ? { delta: true } : {}),
    },
  })));
}

/** What a raw surface reads off a crossing besides its parts: what kind of event it was,
 *  the step that produced it (`turn_id`, the voice and its calls), who said it and through
 *  which surface (a principal's line), and the action it takes on what it points at. */
function rawVia(e: Event): Record<string, unknown> {
  const origin = viaOf(e)?.service;
  return {
    type: e.type,
    ...(e.payload?.turn_id !== undefined ? { turn_id: e.payload.turn_id } : {}),
    ...(e.envelope.sender ? { sender: e.envelope.sender } : {}),
    ...(origin ? { surface: origin } : {}),
    ...(e.payload?.action ? { action: e.payload.action } : {}),
  };
}

/** The mind row an agent's `cancel` takes back, as the line its crossing answers: the card
 *  of the call it withdraws, or the call that wrote the message it keeps from going out.
 *  The id is the one `cancel` reads, a full id or its handle. */
async function withdrawnBy(
  deps: Pick<MirrorDeps, "read">,
  use: ToolUseEvent,
): Promise<EventId | undefined> {
  const { name, input } = use.parts[0].data;
  if (name !== "cancel") return undefined;
  const id = String((input as { id?: unknown } | null)?.id ?? "");
  if (id === "") return undefined;
  const named = (ref: unknown) => typeof ref === "string" && (ref === id || shortId(ref) === id);
  const [card] = await deps.read({
    conversation: use.envelope.conversation.address,
    types: ["permission_request"],
    limit: 1,
    filter: (x) => named(x.payload?.ref_id),
  });
  if (card) return card.id;
  const mine = (x: Event) => named(x.id) && x.agent?.id === use.agent?.id;
  for (const state of ["queued", "failed"] as const) {
    const [message] = await deps.read({ types: ["message"], state, limit: 1, filter: mine });
    if (message?.payload?.ref_id) return message.payload.ref_id;
  }
  return undefined;
}

/** The card raised for a use, in the room it was raised in. */
async function cardOf(
  deps: Pick<MirrorDeps, "read">,
  conversation: string,
  use: EventId,
): Promise<Event | undefined> {
  const [card] = await deps.read({
    conversation,
    types: ["permission_request"],
    limit: 1,
    filter: (x) => x.payload?.ref_id === use,
  });
  return card;
}

/** The wire id a mind row's crossing landed under on one surface, its first message's: what a
 *  quote of that row names there. Undefined until the dispatcher stamps it, or where it never
 *  crossed. */
async function crossingOf(
  deps: Pick<MirrorDeps, "read">,
  conversation: string,
  event: EventId,
): Promise<string | undefined> {
  const [cc] = await deps.read({
    conversation,
    afterId: event,
    first: 1,
    filter: (x) => viaOf(x)?.event === event,
  });
  return cc?.envelope.external_id;
}

/** A crossing's parts for one surface, under the `tag` they open with where they may go out as
 *  several messages: most read the same everywhere, but a principal's line names its author
 *  only where the surface is somebody else's — and says by `tagged` which name its tag wears
 *  there. */
type CC = (target: AliasRow) => { parts: Part[]; tag?: string; tagged?: string };
const same = (parts: Part[]): CC => () => ({ parts });

/** What was said and the files sent with it, under a tag, which stands alone over files with
 *  no words. */
const under = (tag: string, said: string, files: Part[]) => ({
  tag,
  parts: [{ type: "text", kind: "text", text: said ? `${tag} ${said}` : tag } as Part, ...files],
});

/** What a mind event looks like on a surface — exactly what the REPL shows (§4). Every
 *  line opens with WHO, because a self-conversation renders both speakers as the same
 *  account: `[agent] …` for the voice, `[agent tool] …` for a redacted tool call,
 *  `[agent asks] …` for a gate waiting on the principal, `[via <surface>] …` for a
 *  principal's own words replayed as output — `[<username> via <surface>]` on a surface
 *  that is another principal's — a `/y`, a `/n`, a `/cancel` among them — and `[system] …`
 *  for what the harness says there: a failure, a wake, an unload, a cut turn, a room joining
 *  or leaving the mind. Null ⇒ nothing to say
 *  there: a checkpoint (the presence line said the mind was compacting), a result that
 *  went fine, an approved call's included (the card asked for it, the `/y` gave it), a
 *  call refused (its `/n` said so) or cut (its `/cancel` said so), a settlement (the line that gave it said so; its row
 *  — handle, lapse and withdrawal all — is the terminal's). */
async function ccParts(
  e: Event,
  deps: Pick<MirrorDeps, "read" | "aliases">,
  w: Words,
  level: PresenceLevel,
  asked: boolean,
): Promise<CC | null> {
  const read = deps.read;
  const line = async (words: string, files: Part[]) =>
    principalLine(e, words, files, w, await fromRoom(deps, e));
  if (silent(e)) return null; // the model said nothing (§5) — nothing crosses to a surface
  if (e.type === "tool_use") {
    // below `tools` a call is its line unnamed, and like presence only on work somebody
    // asked for
    if (level === "off" || (level === "waiting" && !asked)) return null;
    if (level === "waiting") {
      return same([{ type: "text", kind: "text", text: `\`[${w.working}]\`` }]);
    }
    // the same rendering the card gets (§9), addresses and all: a surface is where the
    // principal READS the call, so `in: Sprinters Friends` beats `in: 1203…@g.us`
    const call = (e as ToolUseEvent).parts[0].data;
    const resolve = await nameResolver(read, [call]);
    return same([{
      type: "text",
      kind: "text",
      text: `\`[${w.tool}]\` ${boldName(describeCall(call, { resolve, width: LINE }))}`,
    }]);
  }
  if (e.type === "tool_result") {
    // a call says itself as it is made, so only a failure speaks again — the REPL's `✗`,
    // in the tool's own words; a late one (an approved call's, an update's) names the
    // call, its row long gone. A call refused never ran: the line that refused it crossed
    // already, as did the `/cancel` that cut one.
    // Below `tools` no call crossed by name, so only a late one's failure speaks: its card
    // did.
    const { is_error, refused, cancelled } = e.parts[0].data;
    if (!is_error || refused || cancelled) return null;
    if (!isLate(e) && level !== "tools") return null;
    const said = isLate(e) ? failedCallOf(e) : failureOf(e);
    return same([{ type: "text", kind: "text", text: `\`[${w.system}]\` ✗ ${lastOf(said)}` }]);
  }
  // an unload opens a turn that writes docs and ends silent: its label says what that turn
  // is for, as presence does for the rest of the mind's work, and like it only on work
  // somebody asked for
  if (unloadOf(e)) {
    return level === "off" || !asked
      ? null
      : same([{ type: "text", kind: "text", text: `\`[${w.unload}]\`` }]);
  }
  if (e.type === "alarm") {
    // a reminder of the agent's own lines, handed back: what the turn after it acts on, in
    // the words a person reads, without the doc it stands in
    const said = (e.extra?.reminder as { said?: unknown } | undefined)?.said;
    const note = typeof said === "string" ? said : (e as AlarmEvent).parts[0]?.text ?? "";
    return same([{ type: "text", kind: "text", text: `\`[${w.system}]\` ⏰ ${note}` }]);
  }
  if (e.type === "control") {
    // the principal's hard stop is their line (`/cancel`), and the whole of the cut
    const said = (e as ControlEvent).parts[0]?.text ?? "";
    return said ? line(said, []) : null;
  }
  if (e.type === "error") {
    // the harness's own voice reaching the principal (§2): it speaks when the model can't
    // — a gate is waiting, so no turn will be taken to relay this
    return same([{ type: "text", kind: "text", text: errorLine(e as ErrorEvent, w) }]);
  }
  if (e.type === "delta") {
    // presence (§9): what the mind is doing, for the principal on the other side of a
    // chat — the log holds the fact, the words are the surface's. The whole line is the
    // tag, the same shape every crossing line opens with
    const { kind } = (e as DeltaEvent).parts[0].data;
    return same([{ type: "text", kind: "text", text: `\`[${w.presence[kind]}]\`` }]);
  }
  if (e.type === "permission_request") {
    // the approval card, wherever the principal is (§9). It carries the ARGUMENTS, not
    // just the tool: approving is judging what will be said, and this chat is the
    // principal's own. The reply syntax rides along — the surface has no key bindings.
    const ask = (e as PermissionRequestEvent).parts[0].data;
    // a send is laid out in rows — where, what it answers, what it says — because the
    // judgment is over the words as the other end will read them; a publish in rows too,
    // who it is for and what its server reaches; any other call is its one line in full
    const body = ask.send
      ? `**${ask.tool}**\n\n${describeSendCard(ask.send, w.card)}`
      : ask.artifact
      ? `**${ask.tool}**\n\n${describeArtifactCard(ask.artifact, w.artifact)}`
      : boldName(ask.detail);
    return same([{
      type: "text",
      kind: "text",
      // a blank row between them: the legend reads apart from the call it is about
      text: `\`[${w.asks}]\` ${w.approve} ${body}\n\n\`${w.hint}\``,
    }]);
  }
  if (e.type === "permission_response") {
    // a principal's answer crosses as the line that gave it. A terminal names the card by
    // its handle; on a surface the crossing quotes the card instead (fanOut), so the handle
    // is said already. A settlement with no line — a lapse, a withdrawal, the rest of a
    // `/y all` — is the terminal's row.
    const said = answerLine(e as PermissionResponseEvent);
    if (said === undefined) return null;
    const handle = shortId(e.payload.ref_id);
    return line(said.replace(new RegExp(`(^|\\s+)${handle}(?=\\s|$)`), ""), []);
  }
  if (e.type !== "message") return null;
  const m = e as MessageEvent;
  const parts = m.parts ?? [];
  const text = textOf(m);
  if (e.payload?.turn_id !== undefined) {
    // the voice — turn_id is the mark (§3: the principal's rows carry `agent` too, so
    // presence alone can't tell the halves). Tagged: in a self-conversation BOTH speakers
    // are the same account on the surface (everything renders as the principal), so the
    // tag is the only thing that tells output from input there.
    const files = parts.filter((p) => p.type === "file");
    if (!text && files.length === 0) return null;
    return () => under(`\`[${w.agent}]\``, text, files);
  }
  // a principal's own line, coming back as output on another surface: what they said — a
  // reaction says its glyph — and whatever they sent with it
  const glyph = reactionOf(m);
  const said = glyph === undefined ? text : e.payload?.action === "remove" ? "" : glyph;
  const files = parts.filter((p) => p.type === "file");
  if (!said && files.length === 0) return null;
  return line(said, files);
}

/** An error as a surface reads it, tag and all. */
function errorLine(e: ErrorEvent, w: Words): string {
  const { error, refusal, failed } = e.parts[0].data;
  const said = refusal ? refusalText(refusal, w) : failed ? failureText(failed, error, w) : error;
  return `\`[${w.system}]\` ${said}`;
}

/** A model call that failed past its retries, in the surface's tongue: no status means the
 *  request never reached the provider, weather the retries covered means it is overloaded,
 *  and anything else is the request's own fault. The provider's words ride along. */
function failureText({ status, tries }: CallFailure, error: string, w: Words): string {
  const said = providerWords(error);
  if (status === undefined) return w.failed.unreached(tries, said);
  return retryable(status, error)
    ? w.failed.busy(status, tries, said)
    : w.failed.refused(status, said);
}

/** The provider's own sentence out of an API error, a checkpoint's as a think's: which of
 *  the two calls failed is the log's. The SDK writes one as its status and the response body
 *  (`400 {"type":"error","error":{"message":…},"request_id":…}`): the status is the line's
 *  already, and the request id is the log's. Anything else is already words. */
function providerWords(error: string): string {
  const said = error.replace(/^checkpoint failed: /, "");
  const body = /^\d{3} (\{[\s\S]*\})$/.exec(said)?.[1];
  if (body === undefined) return said;
  try {
    const parsed = JSON.parse(body);
    const message = parsed?.error?.message ?? parsed?.message;
    return typeof message === "string" && message ? message : said;
  } catch {
    return said;
  }
}

/** Did the model answer? Its thinking, its call, its voice or its silence, or presence
 *  saying it began: a call reached it, so the failure before is over. */
function answered(e: Event): boolean {
  return e.type === "thinking" || e.type === "tool_use" || e.type === "delta" ||
    (e.type === "message" && e.payload?.turn_id !== undefined);
}

/** A principal's row on a surface: the same tag shape as the voice, saying where it was
 *  typed — the terminal when the mind itself is where it landed (the REPL and `liquen cli`
 *  both speak through the door). On a surface that is another principal's (§4), it says
 *  who, by username — by the wire's name for them when the line came through a steering
 *  room, whose writers are on no roster. */
function principalLine(e: Event, words: string, files: Part[], w: Words, room: boolean): CC {
  const where = viaOf(e)?.service ?? "terminal";
  const by = e.envelope.sender?.address;
  // a steering room's writer is no roster username: the wire's name for them says who
  const named = room ? e.envelope.sender?.name ?? by : by;
  return (a) => {
    const tagged = by && by !== a.principal ? named : undefined;
    return {
      ...under(`\`[${w.via(where, tagged)}]\``, words, files),
      ...(tagged ? { tagged } : {}),
    };
  };
}

/** How much of a tool call or a failure crosses: one line's worth on any surface. The
 *  whole of either is the log's, and the terminal's (`liquen log export`). */
const LINE = 256;

/** A failure, bounded: its END, where a failure says itself — the exit, the refusal, the
 *  last answer of a chain — from a line's start when one falls inside the bound. A whole
 *  output that failed at its last command is the log's to keep, not a chat's to carry. */
function lastOf(said: string): string {
  if (said.length <= LINE) return said;
  const tail = clipStart(said, said.length - (LINE - 1));
  const line = tail.indexOf("\n");
  return `…${line >= 0 && line < tail.length - 1 ? tail.slice(line + 1) : tail}`;
}

/** `send(to: …)` → `**send**(to: …)` — the tool name in bold. Common markdown, like every
 *  harness line: the log speaks one flavour, and translating it to a surface's own dialect
 *  is the dispatcher's job, not the mirror's. The REPL shows it raw, which is fine. */
function boldName(call: string): string {
  return call.replace(/^([\w-]+)\(/, "**$1**(");
}

/** The message's words — what a surface shows and what an echo comes back carrying. */
function textOf(e: MessageEvent): string {
  return (e.parts ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
}

/* ── plumbing ─────────────────────────────────────────────────────────── */

/** The agent whose MIND this event lives in, or null. A sibling session's room is a
 *  session address too, and it never mirrors: surfaces are the mind's faces alone (§4). */
function mindOf(e: Event): string | null {
  const s = parseSession(e.envelope.conversation.address);
  return s !== null && s.sessionId === MIND ? s.agentId : null;
}

interface Via {
  event?: string;
  service?: string;
  connection?: string;
  conversation?: string;
}

/** Did a mind row come in through a steering room — the binding of the surface it was
 *  copied from names no principal? */
async function fromRoom(deps: Pick<MirrorDeps, "aliases">, e: Event): Promise<boolean> {
  const via = viaOf(e);
  if (!via?.service || !via.conversation || !via.connection) return false;
  const binding = aliasOf(await deps.aliases(), via.service, via.connection, via.conversation);
  return binding !== undefined && binding.principal === undefined;
}

function viaOf(e: Event): Via | undefined {
  const via = e.extra?.via;
  return typeof via === "object" && via !== null ? via as Via : undefined;
}
