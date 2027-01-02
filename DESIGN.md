# Harness Design — mu / nu / xi

*State of the design as of 2026-07-14 — pre-coding baseline. Product: an org-level agent harness for **agents**
(AI alter-egos) over messaging channels (WhatsApp, Slack/Teams, email, CLI/UI), with
human-in-the-loop steering. Own harness — not Claude Code / Pi / OpenClaw — informed by
all of them.*

**Terminology (pinned):** **agent** = the AI. **principal** = a human who steers it, through
its mind: an **alter-ego** has one, the member whose agent it is; a **shared agent** is the
org's, and whoever writes in its room steers it. **peer** = the other
party in a conversation (an external contact — a customer — or another agent). The
agent↔principal conversation is the **principal-DM**.

---

## 1. Vision & v0 scope

- **Agents**: each org member gets an alter-ego, an AI agent that acts under their
  identity and answers to them alone. A shared agent acts as the org through the org's
  accounts, and is steered from a room. Either way the agent reads one
  mind, and a principal's line wears their name (§5).
- Org-level (not personal-agent like OpenClaw/NanoClaw): shared inboxes, handoff between
  AI and humans, audit throughout.
- Proven seed: Mirlo's cabra-bot (one long-running Claude Code session + Slack polling +
  steering). This harness makes that pattern first-class, event-driven, and multi-channel.
- Deployment: **Docker per org** (env, credentials, tools per org) — same harness must
  also run on **edge functions** (Supabase). DB-backed state, not filesystem.
- v0 stack: **Deno · EventLog behind a storage port (files FIRST — a shared dir, multi-
  process; Postgres + edge later) · CLI as first control client · Anthropic-native protocol**.
  Reuses open-bsp-api concepts heavily (messages/parts model, producers/dispatchers,
  agents table).
- **Sessions** (§7): an agent runs many, over one identity — the MIND (the routed one,
  holding the principal-DM + all its peer conversations) and named siblings for work.
  Subagents/tree are **deferred** (§10).
- **Build order:**
  - **v0.0 — CLI-only.** One agent, one conversation (the CLI principal-DM, `local`
    service), files storage, single process, Anthropic-native mu, tools `send`+`search`+
    `bash`. Exercises the whole spine (mu/nu/xi, run-to-quiescence, Schema-B render, docs
    cascade, clock) with **zero channel machinery**.
  - **v0.1 — add Slack** → multiple conversations in the one session → exercises
    cross-conversation labeling, echo-dedup, coexistence-yield, thread hints.
  - **v0.2 — WhatsApp** (+ credentials/OAuth, media→openbsp), then Teams/email.

## 2. Core architecture

```
mu  — the step.     Pure: one model call. request in → emissions out.
nu  — the turn.     ONE think, assembled and stamped, no I/O: window + docs in →
                    render → mu (with the transport backoff) → stamped events out. The
                    turn's `stop` rides on its last event, so a paced/truncated turn
                    continues through the LOG, not through a loop.
xi  — the consumer. The log boundary, per principal — short-lived, one invocation
                    per POKE, and the only publisher. Reads the log, `decide`s once
                    (think | act | ignore), does the owed work, ends the turn with one
                    atomic publish+release, exits. Owns acts + gates + the turn lease.
                    Never subscribes, never re-triggers itself.
main — the process. Config (env + defaults; the registry scan), holds the subscriptions: EACH
                    agent tails the log through its own policy-scoped port (§6), so
                    delivery itself is filtered — Realtime-on-RLS — and every delivered
                    event invokes that agent's xi. Inspects nothing, decides nothing.
                    The only long-running piece. Picks the **transport** (the model
                    edge) and passes it down, metered and scoped per agent.
```

The purity gradient: **mu ⊂ nu ⊂ xi ⊂ main** — one model call, a pure-ish transform,
all substrate I/O + policy, the process shell. A rich principal interface (web UI/TUI)
is a *connection process* like any other: pub/sub on the log + the harness stream (§9).

Two planes:

- **EventLog** — durable, append-only. *The API and the queue.* Producers (webhooks)
  publish; consumers (dispatchers) subscribe to the log's change feed (a poll on SQLite /
  DB-webhook·Realtime·pgmq·cron on Postgres) — the `publish` is itself the trigger. On
  SQLite nothing but SQLite opens the database's files: its WAL coordination between
  processes is POSIX locks, and a process loses all of its locks on a file the moment any
  descriptor it holds on that file closes.
- **Stream** — ephemeral broadcast for token deltas, thinking, checkpoints, turn edges,
  and errors the operator watches. Every kind reaches every tailer, named; what a surface
  shows and what it folds away is its own call. Never stored. Rule: **stream the
  in-progress, log the completed.** It reaches attach clients through each agent's door
  (§9). What a chat surface gets of it is presence (§9): a few of its facts, as rows.

The ReAct loop is **unrolled across invocations** (invocation = step = one model call):

```
trigger → invoke:  read log (filtered) → build context → mu → write events → exit
continuation:      newly-written events re-trigger the next invocation (via xi)
```

Consequences: edge-compatible, crashproof (log = journal, recovery = replay),
suspension free (no verdict → no trigger), parallelism trivial.

### mu's contract

```ts
mu({system, messages, tools, model, maxTokens, effort?, turnId?}, transport, emit?) → StepResult
// transport = the model edge (one per provider, main picks by the agent's `provider`)
//   + CallMeta{turn_id, source}: what the call is FOR, and what its request was drawn from —
//     the provider never sees it; the meter and the keeper of requests do (§9)
  ok:    { emissions, usage, stop }     // usage → telemetry table, NOT the log
  fail:  { error }                      // nu owns retry policy; permanent → error event

// mu never: reads the log, writes, executes tools, stores, touches channels.
// emit = fire-and-forget deltas/thinking to the Stream (correctness never depends on it).
```

**mu emits three event types:** `message` (its bare assistant text to the
principal, §5), `tool_use`, and `thinking` (its extended-thinking block, logged
with signature so the unrolled next step can replay it — §5; requested with
`display: "summarized"`, which bills the same as the empty block the models return by
default and is the log's only view of the reasoning). Directed messages (to
peers/principal) are produced by nu via the `send` tool. Everything else is written by nu
(`tool_result`, `permission_request`, `summary`, `alarm/error`) or by producers (`message`
from the world, `control` from ingest).

### The Anthropic API loop signal (grounding)

- A response carries **text + tool_use together**; `stop_reason` drives the loop:
  **`tool_use` → run tools, continue** (a `tool_use` response *never* has `end_turn`);
  **`end_turn` → done** (text-only). So `stop_reason` *is* nu's continue/idle signal —
  no inference needed.
- Because ending requires `end_turn` (text), **every cycle ends with a final message** — the
  agent's **assistant** text to its principal (§5). A turn that acted on peers closes briefly;
  a turn with nothing to add closes tersely.

### xi's verdict (think / act / ignore — there is no await)

```
decide(log window)  →  think | act | ignore
```

The verdict **is** the owed-derivation (`decide`), computed **once** per invocation, from one
window, under the lease. The triggering event reaches xi, but only as a **gate**: `relevant`
can cheaply say *this cannot possibly matter*, never *this is the work*. What IS owed is
always a log query — which is why an invocation with no event at all (boot) is equally valid:
it skips the gate and reads.

main therefore delivers and decides nothing itself. Visibility filters at the STORE boundary
(`scoped`, §6): what an agent may not read is never delivered, never in its window, never in
its `search` — xi neither sees nor re-checks it. The class gate (`relevant`) keeps the rest
cheap: spectators cost nothing. Whatever survives pays one lease and one read — **read/write the store ·
decide · hold the lease** is xi's whole job.
**Awaiting IS ignoring**: there is no waiter — the obligation lives in the log, and the
event that completes it (the last `tool_result`, the `permission_response`) is just
another poke.

```
decide(window) →
  pending uses (ours, no result)                                   → act (answer them ALL)
  an answered ask whose call has not run yet                       → act (the late errand)
  the last event is a call the weather stopped, its wait not over  → ignore; once it is over,
                                                                      as if it had not failed
  last turn's `payload.stop_reason` was pause_turn / max_tokens (≤3) → think (CONTINUE it)
  any other trailing harness `error` (last event in the window)    → ignore (idle-after-error)
  unclosed chain (all uses resolved, no turn output after)         → think (the closing turn)
  unanswered news (non-self msgs beyond the last closing's CONSUMED horizon), down the LADDER:
    news where someone is WRITING (`status.typing`), younger than  → held (the rest of the
      `TYPING_HOLD_MS`                                                thought is coming)
    a summons — the mind alias, or a local room                    → think (never waits)
    a room the decision model lit green (`decision.enabled`),      → think (it cannot wait)
      at any hour
    an engaged conversation — the agent HOLDS THE FLOOR: our       → think (you don't drop
      complex's last word there is the agent's own, recent, and      out mid-conversation)
      the other side's line came after it; with the model on,
      unless all its news is lit red
    asleep (`sleepHours`)                                          → ignore (the world waits)
    a transcript for a note already LOOKED at                      → think (the words are
                                                                      that note, arriving)
    `digestAfterMessages` unread, across the whole world           → think (check early)
    `digestMinutes` since the agent last LOOKED                    → think (check the phone)
      (news lit red, and the principal's own lines, count toward neither)
  else                                                             → ignore (quiescence)
```

**The decision model** (`decision.enabled`, `decision.model`, `decision.effort`) is a cheap
call that sorts the world before the ladder weighs it. Under the lease, before `decide`, xi
judges each world room whose words no light covers yet (`judgeable`), one call per room
(`judge.ts`). The principal's own words there, typed or spoken in a note, are not judged:
nothing in them waits on the principal, and the judge reads them with the room. Each call reads the room's last lines with the news set off, the time and when
the agent looks next (`lookAhead`: the digest after its last look, or the night's end), the
day's calendar, and whose the room is, said outright: the principal holds the floor within
`engagedMinutes` of their line, the assistant is carrying it within the hour of its own,
and past that nobody holds it. It reads them under `system/decision.md`, whose rubric
lights a room the principal holds red unless a line there is green, a conversation the
assistant is carrying green when a line there wants an answer, a bot's menu included, by
night too, and red there only when the exchange is over, a change to the calendar the
principal settles in a chat green wherever the floor is, since the calendar keeps only
what the assistant writes, and a quarrel or a personal matter only the principal can
answer yellow at most. It reads the
principal's standing word too, the same for every room: the agent's own instructions, its
memories and the profiles that load always, the principal's among them. Those close the
system prompt on a cache mark, so a burst of rooms reads them back. The profiles about the
room itself, those whose `conversations` name it, ride with its lines. The rubric puts that
word above its own rules. It answers with a reason and a color, and the answer is a
`light` row in the mind's room. Its
`extra.consumed` is the room's last row the judge read, and it covers the room up to there:
**green** wakes the mind now, **yellow** waits for the next look, and **red** neither makes
a digest due nor counts toward one, read whenever something else opens a turn. The floor
has hysteresis: whoever holds it keeps it until the judge lights the other way. A room the
agent holds wakes it on any news but red, the goodbye; a room the principal holds stays
theirs on anything but green; a room nobody holds goes by its color. News the judge has
not lit, because the call failed or has not run, goes by the floor alone, and with the
model off the ladder is as it stands above. An answer that cannot be read is said in the run
log and lights the room yellow, which the ladder weighs the same way: a failed call is made
again at the next look, but this one was paid for, and the same lines would get it again.
The judge works at every hour, so it is what lets a room pull in an agent that is not in
it, and what keeps an engaged one from answering a goodbye; at night a green is the one way
the world wakes the mind. Nothing is judged for a named session, or when a summons, an
alarm or an update already wakes the mind, since that turn reads every room. Lights are no news and no input:
xi sets them aside from the window before any rule reads it, so no positional rule,
render or tool meets one, and `decide` reads them apart. The judge spends through the
agent's meter (`kind: decision`) on the agent's own provider, past the keeper, whose ping
a call of another kind would stand down. With the model on, the digest can be long (an
org sets `digestMinutes` itself): green carries what a short one was there to catch.

**Attention**: the baseline is that every message deserves a reaction, and the ladder above
is what cools that down — an agent sitting in busy group channels would otherwise spend a
turn per line. Every rung is a fact about the news; no rung is a timer deciding whether
something was worth reading. A **summons** is the **mind alias** or a **local room**, and
nothing else: the conversations that address the agent. Not a DM, not a reply to something
it said on a wire, not its name spoken as a word — those address the principal's account in
a room the agent is a bystander in, and waking on each is a full turn per line of somebody
else's conversation. What is genuinely said TO the agent arrives in its mind session,
through the mirror's fan-in (§4), or in a room of the org's own, which a member opened with
the agent in it: nothing local is the world talking around it, so a peer's word wakes it
at once, the night included. An owned account's sign-out (§5) lands in the mind room yet
is the world's news, so only the night and the digest govern it. The rest is the world, and the world waits. An **engaged** conversation wakes immediately too, and
engagement is **holding the floor**: the last thing our complex said there is the agent's
own voice, younger than `engagedMinutes`. Every reply refreshes the clock (ping-pong),
silence lets it decay. **When the principal is engaged, the agent is not**: a line the
principal typed or spoke there takes the floor at once, the conversation is theirs, and the
agent stays out of it until it speaks there again, as when the principal asks it to at
home. The principal's own line is never a reason to wake either. Once they have stepped
away, the agent takes on what it can answer as they would (a fact, a time, a place, a
confirmation), leaving them what only they can say and never repeating or contradicting
them (`send.md`). So the world never pulls the agent in by the ladder alone: it is engaged
only where it spoke, and only the judge's green brings it into a room it is not in.
Everything else is **ambient**, and the agent **checks the world** the way a person checks a
phone: every `digestMinutes`, counted from **the last time it looked** — the stamp on its
last closing message there. Not from the oldest unread, which is the difference between "I
check every fifteen minutes" and "every message sits fifteen minutes before I read it": on a
pile-age clock a line arriving fourteen minutes in waits fifteen more, and an agent quiet
since lunch makes the next message wait too. From the last look it reads that line at the
next check, and picks up after a long quiet at once. It checks early when
`digestAfterMessages` are unread **across the whole world** — the count measures how much has
arrived, not how much arrived in one room, and there is nothing to exclude from it: what the
principal says never accumulates, an engaged conversation wakes before it piles, a silenced one is not news.
A conversation someone is **writing** in holds its news on every rung, the summons and the
floor included: the rest of the thought is on its way, as a burst's is while the debounce
waits. The wire says who is writing (`status.typing`, §3); a wire that tells only a client
showing online hears it while a conversation the agent spoke in is engaged, since each send
names when that ends (`engagedMinutes` on). The hold ends when they stop,
when their stamp goes `TYPING_FRESH_MS` unrenewed, since a stop is not always said, or
`TYPING_HOLD_MS` after the oldest news there, so an endless writer still gets an answer.
The clock poke re-asks. It holds that conversation alone: news elsewhere still wakes the
agent, and that turn's anchor lists who is writing where (`typing —`, §5), so it answers
the rest and leaves the one still being written.
Both weigh words: a reaction or a deletion is a **mark** nobody is owed an answer for, read
when words make the check due and never making it due alone, and never counted unanswered.
The principal's own line in the world, typed or a voice note's words, weighs the same: where
they step in they carry the room themselves and leave the rest to the agent's hour, so their
line rides along with the next look, never opens one, and never counts toward the pile.
A room's change is not news at all, on any rung: a join, a rename, an archive, a call, a
read — in the mind, a local room, a named session or a conversation the agent holds the
floor in — informs about the room and wakes nobody. It is read when something else opens a
turn; in a local room that is the word the member who made the change says next.
One look answers for every conversation because one look SEES every conversation: the turn
reads a whole window, so the rooms it left alone were in front of the model too.
Inside `sleepHours` ("23-8"-style on the org clock, null ⇒ never sleeps) it checks nothing
and makes no first move: the ambient class wakes nobody until morning, however deep the
pile. Sleep sits between the classes, not over them, so what was addressed to someone still
lands at 3am — the principal's own line to the session, a conversation the agent holds the
floor in (one it opened at the principal's word, say), and a room the judge lit green. What
sleeps is the world's digest. (It replaces a stretched night interval,
which was a number tuned against a cache TTL nobody controls: past an hour every wake pays
a full uncached prefix write anyway, so three overnight wakes cost more than the ten they
replaced and each read a third of a night. The night now arrives once, whole.)
A **transcript inherits the attention of the note it names** — it is not a rung of its own,
because the words are not a new message: they are that message, becoming readable. A voice
note reaches the model as `<audio/>`, a marker saying somebody spoke with no way to tell
what, so a turn that "read" one did not read it. The words land out of band minutes later
(§4 processors), long after the wake that carried the note is spent, and queueing them for
the next digest would decide that message on a second chance when the first was never
usable. So a transcript whose note is already behind the last look wakes now. And while the
words are on the way — a processor is configured for the note's kind (`processors` in the
catalog, funneled to every agent's `Wake`) and the processor's deadline has not passed — the
note is **sealed**: not news at all, wherever it landed, the mind included. Waking on the
envelope only spends a turn learning it cannot be read; the words wake in its place, with
its attention. Past the deadline nobody is coming, and the note is news as it stands. One
whose note is still unread does not: its words are in the same pile the note is, and the digest reads
the two together — and the depth counts them as the single arrival they are, so a handful of
notes cannot fake a deep pile. The rung sits **below** sleep: a voice note is the ambient
world, and the night swallows it like everything else.
Deferring costs nothing and loses nothing: the news stays
owed in the log, and main's **tick** — the clock as a poke source, a trigger-less invoke on
a metronome — re-asks the same question until it comes due. The tick is a constant (60s),
not a knob: it is the RESOLUTION of the intervals above, not one of them, and raising it
would only make every interval in the catalog mean "give or take a tick". The four knobs
that ARE the ladder live in the catalog's `agent` section (§9), per-agent overridable, and
the decision model in its own org-wide `decision` section; the whole policy stays a pure
derivation over one window and its lights, so a DB-tier `decide` can say the same thing.

Before any of that runs, a world trigger is **debounced**. People type the way they talk —
three lines two seconds apart are one thing said — so main arms a `debounceMs` (5s) timer
instead of a turn, and the rest of the burst joins it; the turn that finally runs reads a
window holding the whole thought instead of answering its first line. One timer per AGENT:
a timer wakes the agent, not the conversation that armed it — it fires trigger-less and the
invoke reads the whole window — so the earliest pending timer already sweeps every room and
a per-conversation timer could only add wakes, never lengthen anyone's window. Which is the
honest limit: this bounds how long a burst may WAIT, not how little, and a room's lines can
be swept up early by another conversation's timer landing inside their burst. Fixing that
needs a wake that knows what it has already read — the per-conversation `consumed` marks,
not more timers. The trigger is dropped, not queued (the invocation IS the poke, §2), and only world
triggers wait: a trigger-less poke has no burst to wait for, and the agent's own writes are
how one turn CHAINS to the next.

Beneath all three classes sit the **silencing marks** — `extra.backfill` (imported
history), `extra.muted` · `extra.archived` (the chat's platform-synced state when the
message arrived; WhatsApp's phone-side mute/archive rides whatsmeow app state, stamped
per message by the bridge — the same denormalization as names, never retroactive), and
`extra.crowded` (a room with more than `crowd` members and more than `busy` lines in the
last day, that the account does not administer; `src/connect/marks.ts` decides it for
every wire from the facts each connector stamps on the draft's conversation, `members`
and `admin`, and the connection's knobs). A marked row is not news at all: it never wakes
— not even into a pile, so a muted group never comes due — never renders, never mirrors;
the turn window's read drops it in SQL (`silenced: false`) and `search` is the door. One
exception, as a phone badges it: a muted or crowded room's line FOR THE ACCOUNT (its
`mentions` name the account, or it replies to the account's line) is stamped
`extra.addressed`, and is news. History and an archived chat stay silent whatever they
say. What muted and crowded rooms left out is counted in the anchor, one line, so the
agent knows a search there would find something. Slack has no wire equivalent of mute (a
private client preference the bot can't see) — a liquen-side mute waits for the
conversations table; the crowd rule reaches it all the same.

`relevant` — authorship and class only, never payloads — and never visibility: the trigger
arrives through the agent's scoped subscription, already readable (§6).

| type | relevant? |
|---|---|
| `message` | **yes** — a peer's IS the work; our own closing message is the **self-poke** that catches mid-turn arrivals |
| `tool_use` · `tool_result` | ours **yes** · another session's **no** (never react to others' tools) |
| `permission_response` | **yes** (the human moved — the settlement is now derivable) |
| `alarm` | **yes** — a reminder arriving with its lines (§10) |
| `control` | **no** — it never *starts* work; it ENDS it. The interrupt is the turn lease's: the publish that lands a `control` row in a session's room marks that room's lease (`locks.cancel`), and the store fires the holder's signal — at once in the process that landed it, within a heartbeat in any other |
| `summary` | **yes** — a checkpoint is a turn of its own (§5): its insert is the next look, which idles or answers what a dead turn left owed |
| `permission_request` · `thinking` · `delta` · *(unknown)* | **no** (spectators) |
| `error` | **no** — and this one is policy, not economy: a logged error stands until something new arrives, or, for a call the weather stopped, until its wait is over and the clock's look makes it again (nu's own retries were spent before one was written). `decide` says the same from the window side, via the trailing-error rule. Waking here would hot-loop a failing think with no backoff |

The derivations are **position-aware**, so a late invocation that arrives after the work was
already done resolves to nothing — quiescence is a poke that finds nothing owed.

**The window's floor is the session's latest checkpoint** (§5): the read starts at the
record and takes every visible row after what it covers. A plain
tail would drop one event off the front on every append, and since a prompt cache matches a
PREFIX, that shift alone voids the whole rendered history and every breakpoint behind it —
the transcript re-written each turn at 1.25× instead of read back at 0.1×. The checkpoint
stands still until the next one, so the prefix does too, and each new checkpoint moves it
once. The floor is a POSITION in the log's own order, so a late-stamped row (an offline
sync, a lagged webhook) is inside the window by where it landed, whatever its clock says.
Nothing past the floor goes unread: the agent's own history is the checkpoints' to bound,
and a flood of the world's is render's, which caps each run of world lines (§5, the WUM
cap). Before the first checkpoint the floor is `since`, which bounds the BACKLOG: a fixed
instant, set once when the agent comes up to start − `backlogHours` (24,
org-configurable: `shared.backlogHours`), before which nothing is ever owed. An
agent coming up after a week off answers the last day, not the week, and the rest is history
it can still reach through `search` (§6).

The floor is an instant, not a distance from now, because what it answers is a one-time
question — *what backlog did this process inherit?* A bound that followed the clock would
keep re-deciding it: a conversation the agent already engaged with would age out from under
it mid-thread, and the cards, horizons and own-messages the derivations read would go with
it. Set once, it decides the inheritance and then holds still while the checkpoints do the
ongoing bounding. It stays in hours for the same reason it must not be tight: the window is
also where a turn finds its own last message and the `consumed` horizon that proves a peer
was answered, so a floor cutting BETWEEN a message and its reply would answer it twice.

**The consumed horizon** (live-bench find, 2026-07-20): the closing message carries
`extra.consumed` — the last event id in the window its step actually read. `unanswered`
measures against the horizon's POSITION, not the closing's: a message landing between the
window-read and the closing's publish sits before the closing in the log yet was never
seen. The position is a LOG position: render takes the unconsumed set in append order,
before event time reorders the world's runs, so a lagged message with an older `ts` is still
input. render renders them after the closing, as the next turn's input (which also keeps
the final user turn non-empty), and compaction keeps its cut below the first of them — `covers` is an id
range, and a range reaching past unconsumed input would hide it. Real model latency opens
this race seconds wide; scripted steps never could.

**`<|SILENCE|>`** — the word that closes a turn without speaking. Every turn ends with a
message in the session's own conversation, because that message is the close and the
horizon rides on it; so an agent
that looks at the world and finds nothing still had to write a sentence to somebody who
did not ask, and that sentence then sat in the window being re-read for days. Most of what
an always-on agent writes is that sentence. The sentinel is stamped `extra.silence` and
the event is kept verbatim — the log stays honest, the close is a real close, the horizon
holds — but the body goes nowhere: the mirror carries it to no surface (§4), render draws
no block for it (§5), and the REPL holds the deltas back until it knows which word it is.
`silent` is not `silenced` (§2): a silenced row is not ours and never enters the window
read at all; a silence note is ours, and it is only the body that is absent.

*(v0 has no `held`/park pre-check. **Coexistence** — the principal answering a customer
directly — is the floor (§2): while they answer, the room is theirs and the agent stays
out; once they step away, it answers what it can as they would and leaves them the rest,
by its own reading of the room, not by a state flag. Explicit **takeover/hold** is
deferred, §10.)*

**No wake-rule.** The agent wakes on **everything it can read** — access (the per-principal
readable filter / RLS, §6) *is* the wake filter. It decides relevance itself: act
(`send`/assistant text) or stay quiet. (Mention-only wake = deferred cost optimization, §10.)

- **The relational rule** (the discriminator): a message is `ignore` iff
  `event.agent` names this session — the `(agent_id, session_id)` PAIR; bare session
  names collide across agents (own output). The **same bit** assigns the
  LLM role (self → assistant, else → user; §5) *and* the wake verdict. One bit, two
  derivations.
- **Two error channels, never conflated**: **tool failure** → `tool_result{is_error}`
  → normal routing (barrier → think), the agent's self-correction path (~99% of "errors").
  **mu execution failure** (API/overload/parse) → nu retries (slow outer layer; the SDK
  client already retries fast); past them → `error` → ignore + render system (so the
  model knows) + stream (operator); idle, next message retriggers. A call the **weather**
  stopped (a rate limit, a server's error, no connection: `retryable`) is also made again
  with nobody writing, whatever it was for, a think, the next step of a turn cut short or a
  checkpoint: the clock's look finds its wait over. The wait is as long as the calls have been
  failing, from a minute to fifteen, so an outage of hours costs four tries an hour and the
  line it stopped is answered when it ends. It is read off the window (`againAt`): nothing is
  kept beside the log. The clock looks at minds alone, so what failed in a named session waits
  for its next message, a restart's look included.

### Scheduling = the log + one lock

The only scheduling state that outlives an event is the **turn lease** — one `locks` row per
agent, **in the store beside the events** (a DB advisory lock on Postgres — §9 symmetry). It
lives there, not in a file, so a turn's writes and its release can share one transaction.
Everything else is **derived by query** (the `decide` derivation above). The invocation shape:

```
main: anything changed → invoke xi for EVERY registered agent (no filter, no payload)
xi:   relevant(event)? no → exit                (free: no read, no lease)
      acquire-or-exit
      read → decide once:
        ignore     → release, exit               (someone already did this very work)
        think/act  → work → publishAndRelease: the last events + the release, ONE transaction
```

Two filters, answering the same question from opposite ends. **`relevant(config, event)`** is
pure over the ONE triggering event — can this agent SEE it (§6, the RLS predicate) and can its
CLASS imply work — so a spectator costs nothing, and it stays expressible as a Postgres
trigger's `WHEN` clause (§9). **`decide(window)`** is the authority, and it runs *under the
lease*: an invocation can be queued behind a holder who already did this work, so deciding
before acquiring would run a duplicate turn.

- **The log is the continuation engine.** Every publish is itself the next trigger; xi
  never re-triggers itself. Every turn ends in output — `tool_use` continues the cycle
  through the log; the **closing assistant message** self-pokes the next owed-check (it's
  also render's boundary event and the public end-of-turn signal — one event, three
  jobs). Mid-turn messages therefore batch into ONE follow-up, never one spawn each.
  Quiescence is a poke that finds nothing owed. `pause_turn` and `max_tokens` are the
  continuation, and they run through the log like everything else: nu stamps `payload.stop_reason` on
  the turn's last event, `decide` reads it, and the next invocation continues — one invocation,
  ONE model turn, no loop in xi. The server paced ONE turn (`pause_turn`) or cut it off at the
  output ceiling (`max_tokens`); the partial turn is committed, so re-entering CONTINUES it,
  neither a re-trigger nor a dead-end. `max_tokens` continuation is bounded (3 consecutive
  overflows) against a runaway generation and carries an advisory to steer large output to
  files; `refusal` alone is terminal (surfaced as an error, no continuation). Corollary:
  per-turn `maxTokens` must leave headroom under any wall-clock budget — a turn that runs
  to a 64k ceiling takes ~13min, so a deployment under a wall caps lower and lets the
  continuation span turns.
- **Costs, by case**: a `relevant`-rejected spectator is FREE (no read, no lease); a
  relevant event that decides ignore costs one lease pair + one read (the lease comes first
  — deciding before acquiring would act on a stale verdict); work costs the same plus the
  turn. Cannot acquire? Exit — no retry.
- **A turn ends with `publishAndRelease`** — its last events and its lease release in ONE
  transaction (§9). Not a detail: publishing first and releasing after cost us a real bug.
  The wake a turn's inserts fire arrives while the turn *still holds the lease*, so it bounces
  off the lock, and if it was the only wake in flight the obligation strands — measured at
  ~40% of runs stalling a tool cycle, because the wake arrives *sooner* than the rest of a
  turn's teardown ends. Committed together, an observer sees neither or both, so the wake always
  finds the lease free. This is why the lease lives in the store beside the events: two
  substrates can't share a transaction. Every turn publishes — a model with nothing to
  add still closes with the `SILENCE` sentinel (§5) — so every release re-fires whatever
  bounced off its lease; the millisecond-wide `ignore` path publishes nothing, and a poke
  lost there waits for the periodic poke, the liveness floor (§10).
- **The lease carries two stamps.** `born` is WHO holds it — minted once per acquisition,
  at random, and quoted by every write the holder makes; two acquisitions in one
  millisecond are still two holders, so a turn's late release can never free the lease its
  successor took right behind it. `seen` is WHETHER ANYONE IS THERE — re-stamped
  by a heartbeat (`LOCK_TTL_MS / 3`) for as long as the holder lives, and the only thing the
  TTL measures. Splitting them is what lets the TTL be small: a turn's length is not knowable
  from here — `think` spans a model call and its retry sleeps, `act` spans the slowest tool
  in a parallel batch, whose timeout the MODEL picks per call — so a single stamp would have
  to cover the longest turn imaginable. Against a heartbeat the TTL asks only *did the
  process die?*, which a timer answers in seconds, because a dead process cannot run one.
  Slow stops being confusable with dead, and `LOCK_TTL_MS` is 20s rather than minutes.
- **Crash recovery = the steal + the sweep.** A lease nobody has re-stamped within the TTL is
  *stolen*, and the steal is the crash signal — still a *guess*, since a holder wedged for
  three straight beats is declared dead while alive. The guess is made unfalsifiable
  afterwards: every write quotes `born`, and a row whose stamp moved on accepts none of them.
  A returning zombie can neither release the lease its successor works under nor land its
  turn's events (`LeaseLost` — dropped loudly), because that successor is already redoing the
  same window and two turns publishing one window is what the lock exists to prevent. Act
  then **sweeps** pending uses (error results: "orphaned by a crashed turn") instead
  of blindly re-running tools whose side-effects may already have happened — the model
  sees them and re-decides. A cleanly released lock over pending uses means
  nothing crashed: just run them. At boot, main simply invokes every agent once — whatever
  the log owes, unprompted. (A failed think leaves a trailing `error`, and `decide` reads that
  as nothing owed; the next message or alarm retries, or a mind's clock once a call the
  weather stopped has waited — idle-after-error is intended.)
- **Parallel principals**: reads may overlap (shared inboxes — the log's founding case),
  **writes partition by authorship**, so N consumers never contend. Concurrent invocations of
  the *same* agent are fine too — they bounce off the turn lock, which is the only
  concurrency control anywhere (a second main, DB triggers later, all the same).
- **No queue, and no coalescing mechanism.** N events during one turn produce N invocations
  that all fail to acquire; the turn's own closing message then invokes once more and its
  window read sees everything, so one think answers them all. The lock plus one window read
  *is* the coalescing (the `consumed` horizon, below, is what makes a batched answer count as
  having answered each). main's only per-agent state is the set of in-flight invocations, so
  `stop()` can await them — lifecycle, not scheduling: closing the log and reaping the exec
  plane must not happen under a live turn.
- Principle: *any poke does whatever the log owes; events carry no work, only the wake.*

### The send path

`send` is a **plain tool** — full act cycle, no special casing. Its existence, like every
tool's, is config: `agent.tools` (§9) names what the model is offered, so a deployment
that is a pure coding agent leaves `send` off the list and the door never exists.

```
think: mu emits tool_use(send)
act:   send-executor appends message(directed) + tool_result "sent"  (ONE transaction)
think: re-triggered; model continues (multi-send: "working on it" → work → results →
       final message). Cycle ends at end_turn (the final assistant text).
```

- **Invariant: dispatch to a *peer* is always the `send` tool; the agent's voice to its
  *principal* is bare `assistant` text** (auto-delivered to the principal-DM — no tool, like
  Claude Code answering; the mirror CCs it to every bound alias surface, §4). Three channels:
  **think** (`thinking`, private), **assistant** (bare
  text → principal), **send** (tool → peer). `send` is never mind-directed. (§5)
- **The closing call**: because `stop_reason=tool_use` never ends a turn, a think that sends
  needs a follow-up `end_turn` call — the model reacts if a send failed, then closes with its
  assistant text. ~1 extra call per *think*, amortized over parallel sends in a batch. A "terminal
  send" fast-path is deferred.
- Gated send = gated tool (outbound approval / future draft mode for free) — and gated
  never means blocked: the call returns `pending_approval` at once and the verdict runs it
  later (§3, the non-blocking gate).
- Failed send = errored tool (exchange kept in render as teaching material).
- Successful send: the tool pair stays, and the message line, a world line, opens the next
  turn's WUM.
- **The agent addresses; the executor envelopes.** `send` takes `{to, text}`: an address
  and a body, nothing else. The outbound message's envelope is written by the
  send-executor, and it completes `service · connection · kind` **from the conversation's
  own events**: the denormalized envelope on every event IS the conversation's record, so
  the log is the authority on a conversation's coordinates and a reply carries the same
  envelope its conversation always had. The lookup goes through the agent's **scoped**
  log, so an agent anchors only into conversations it can see. A conversation with no
  events gets the local channel — reaching a conversation the log has never seen is
  first contact, the address-book open (§5).

### Scheduling, interruption & steering

The unrolled model is a **tape computer — one per agent**: each agent is a *serial*
machine (one mu at a time; its conversations are timeshared, messages are interrupts, mu
is the CPU), and **different agents run in parallel**. So: **per-session serialization (the lease — the
one must) + cross-agent parallelism** (a global provider-rate cap is deferred, §10). Within a
step the calls run in parallel too, save its sends, which run one after another: a conversation
reads them in the order they were written.

- **Turns are atomic — interruption is admission, never preemption.** New events land in
  the log and are seen at the next spawn. A stop *interrupts acts* (killable processes),
  never a turn (atomic, brief; finish then process). The turn lock serializes turns only;
  acts run concurrently and are killable.
- **Coalescing scales with heat**: N messages during a busy period = one turn over a
  bigger window (the lock skips mid-turn arrivals; the closing message's self-poke
  batches them). The event log *is* the queue — a turn reads the window, not
  one-per-message. Strictly better than cabra-bot's fixed 5-min poll: responsive on
  arrival, batched when busy.
- **Steering** = any message authored by the agent's **principal** (anywhere, incl. WA
  coexistence). Never delayed — v0 has no debounce to skip (debounce itself: important, not
  urgent, §10). The model interprets it (steer / follow-up /
  add-to-TODO / leave-room) — no disambiguation syntax; authorship + envelope suffice.
- **Two stop paths**:
  - *Soft (model-mediated)*: "stop"/"wait" is a `message` → think; the model stops
    emitting and (if needed) kills a background process via the background-suite kill.
    (`cancel_pending` is **not** a dedicated tool — it decomposes into "stop emitting" +
    the existing kill.)
  - *Hard (harness-mediated, guaranteed)*: a `control` row in the session's room — the
    door's `control` verb (the REPL's Ctrl-C while the session is busy, or `/cancel`) —
    fires the running turn's interrupt, which the turn lease carries. What it cuts depends on where the turn is: a **think** has its model request aborted and
    answers nothing; an **act** has its running tools killed (bash: the whole process
    group), never starts the ones it reaches first — no card asked, nothing run — and
    writes **cancelled tool_results** for all of them (count toward barriers, `cancelled: true`),
    so no later turn runs a call the principal stopped:
    the model reads what each said, and a principal's surface draws none of them — the
    `/cancel` above them says why they stopped.
    The principal's row is the whole of the cut — the one row that says what they wanted,
    and the harness adds no word of its own. Landing, it fires the interrupt; standing, it
    closes the turn: while nothing but the cut turn's own rows (its tools' results, a
    failure, a checkpoint) follows it, `decide` idles (`cutStands`), so the agent does not
    narrate what it was told to drop until news arrives — a line from anyone but itself, a
    fired wake, a principal's ruling. Nothing failed, so it is not an `error`: a surface
    draws the principal's line and nothing under it, and the model reads the row, where it
    stands, as the harness's `<system kind="control">` line — never the word as typed.
    **Undirected — affects all the session's in-flight work.**
- **`control` is typed at its source** — the door emits it (Ctrl-C, a slash word, a
  button); a word typed on a chat surface is a `message`, a soft stop — and xi routes the
  type: it starts nothing (the wake table); the store fires the interrupt of the lease held
  in that room.

In v0's single session, `stop` = cancel the session's current work → idle. *(Per-conversation
**takeover/hold** and — in the deferred tree — `cause`-scoped stop are deferred, §10.)*

### The clock

The machine is **purely eventful and runs to quiescence**: event written → xi assigns →
nu processes the queue → queue empty and no in-flight acts → **halt**. No polling; resting
state is off (zero idle cost, edge-perfect). Every continuation has an event cause;
determinism for testing (insert events → run to quiescence → assert log).

Apparent clock-needs, all clock-free: step continuation (control flow / delay-0 re-enqueue),
debounce (write-time abort + coalescing), await timeouts (conversation is the timeout;
acts self-timeout), cron (a **peripheral producer**, like a webhook).

**The clock is an optional peripheral** (main's tick today; pg_cron / a delayed queue at
the edge): due reminders fire by **inserting `alarm` events**. An `alarm` is a
*harness-delivered word at a time* — the agent's own line asked for it, the **harness
fired** it (the sender), so it's `system`-authored (which is *required* — a self-authored
alarm would be ignored by the relational rule and never wake).

**The future lives in the docs.** A dated line may carry a reminder after its moment and
any repeat (`agenda.ts`): `- @7 Nov 17:30 remind 1 day before at 10:00 Leo V`. Writing the
line arms it, deleting it disarms it, and moving its date moves the reminder with it, so
what is due has one record, which the agent edits with the tools it already has and the
principal can read. A board's line carries the reminder its column's step needs, and the
move to the next column is the edit that changes it. Repeats run the same grammar a
calendar series is judged by, down to steps within the day (`every 90 minutes from 19:30
to 12:00`), so a deployment's standing poll is a line in a doc it lays, not a call.

**Every doc the agent reads reminds it**, whatever its scope: a line in the shared scope
reminds each agent that reads it. Each beat, the clock reads every agent's cascade on the
agent's own clock and fires the reminders that came due in its backlog before now
(`backlogHours`), each line once, at the latest of its due ones: a clock that was down
fires what came due meanwhile, and a repeat that missed a week fires once, not once per
step. One number says how far back a waking agent looks, for lines and reminders alike.
One alarm per doc and minute carries every line it reminds of, into the agent's mind
session. Its `external_id` is the agent, the doc and the minute, so the store keeps it
once whoever sweeps: a second clock, a later beat inside the backlog, a line edited after
it fired. The minute is read as a wall clock reads it, so a line at 9:00 fires at 9:00 on
either side of a change of offset. The past stays in the log and the future in the docs:
nothing beside them holds a fact about either.

**An alarm always informs.** Its part is a `text` part of kind `alarm`: each line that came
due, its occurrence, its words and where it stands, `7 Nov 17:30 Leo V — playas › Agendado,
remind 1 day before at 10:00`. A due line is always open, so it carries no checkbox. A
mirror shows the principal the occurrence and words alone (`extra.reminder.said`), since
the doc a line stands in is the agent's to know. One shape, no bare variant — a pure poke needs no event at
all (the tick invokes trigger-less), so an alarm that said nothing would be a row with no
reader. `decide` counts it as news like anything else that arrives with something to say,
and it wakes **now**: neither the digest nor `sleepHours` defers a time the agent's own
lines chose. What is stored is words, never a call — the agent re-decides at fire time
against today's window, which is what keeps the permission table meaningful (a canned
tool_use replayed blind is yesterday's judgment executing itself).

**An update is how work that goes on after its call reaches the agent** (`late.ts`). A
call can do more than its answer says: a send is accepted ("sent") and then refused or
delivered by its dispatcher; a command outlives its wait, or leaves a job running. What the
turn was told is then the beginning, and an agent that learns the end only if something
else wakes it goes on believing the beginning — it says "done" over a refused send. An
update is a `tool_result` the harness writes **against the call** (§3: `payload.update`,
`ref_id` its `tool_use`, `turn_id` its step, `final` once nothing it set in motion still
runs), so it lands in the session that made the call; render narrates it as
`<system kind="tool_result" update final>bash(npm test) → exit 0 after 4m …</system>`,
and it is news the agent acts on: try again, try another way, or tell its principal. A late
result is a result like any other: it leaves the chain unclosed and opens a turn, a shell's
updates among them — unless its tool marks it `quiet` (`ExecOutcome.quiet`, carried onto
the late result). A send does, for its gated outcome and its updates alike: the world's
tale like any reply. A quiet one wakes nobody; a running turn reads it at its next step,
or else the next turn, whatever opens it. The clock tells a send's tale, each
part claimed once by one conditional UPDATE on its own stamp, so two clocks tell a row once;
a send is one of the model's own (a row with `payload.turn_id`: a mirror's copy and a
presence line have no turn to tell):

- **undelivered** — the send failed **for good**: a permanent class (4xx, or a code that
  is not a number), a transient one the retry ladder (§5) has offered for the last time, or
  one the wire reported failed after naming the message. The final update on the send
  call, the reason as its output (`status.reported_at`). A send one of whose tries left and
  was never answered (`status.unconfirmed_at`) is said **not confirmed**: it may have gone
  out, whatever the tries after it met, and the log may not show it, since a platform may
  hand back nothing of what an account sends from here. A send that carried more than words
  may be several messages (§3), so the call names the one it is, by its handle and what it
  holds.
- **stalled** — the send is still not out fifteen minutes after it was made, queued or
  failed and waiting for the ladder: past the blips its first rungs absorb, soon enough to
  change course. Not final: the update says why (the wire's refusal, or no connector there
  to take it), how much longer the ladder tries, and how to take it back
  (`status.stalled_at`).
- **corrected** — a send told stalled or undelivered, or withdrawn, went out after all:
  the final update says how late (`status.corrected_at`).

A send not yet out is the agent's to take back: `cancel` with its id withdraws the row
(`state: withdrawn`), never offered again, and the dispatcher reads a row once more before
it posts, so one withdrawn while it waited its turn does not go. `send` cannot point at it:
the wire has no name for it yet, so a reply, reaction, edit or delete on it is refused,
naming `cancel` while it still waits. main also runs the report passes the moment the
update stream shows a row of the model's own go `failed`, or go out after it was told of,
so a refused send is told in seconds and the beat is the guarantee for one stamped while
nobody listened.

The shell tells the rest: a command's lines, its end, and what it left running (§9, the
exec plane).

Survey: **Pi** ships no scheduler; **Claude Code** makes the clock a harness peripheral
(Cron*, ScheduleWakeup, /loop, remote /schedule); **Agent SDK** embedders host their own
(nanoclaw `schedule_task`). Nobody puts the clock inside the machine.

The one honest hole: an obligation can strand until the next poke — an act that dies
**without writing its event**, or (before xi returned its decision, §2) a wake spent bouncing
off a still-held lease (fixed: `publishAndRelease`, §2). Mitigations, in order of directness:
one transaction for the turn's end, result-in-`finally`, the TTL steal-sweep, and — underneath
all of them — a **periodic poke** as the liveness floor. Any poke does whatever the log owes, so a heartbeat
makes every lost wake self-healing; that is the scheduler's first job, not its last (§10).
main's **tick** (§2 attention) is that heartbeat, live: a trigger-less
invoke per agent on a metronome — it re-asks the digest question AND floors liveness,
one peripheral for both.

## 3. Event schema

**Common base — every event:**

```ts
{
  id: string        // uuidv7 — sortable; the STORE mints it (§9), producers publish a Draft
  ts: string        // platform time inbound; append time otherwise
  type: "message" | "control" | "tool_use" | "tool_result"
      | "permission_request" | "permission_response" | "summary"
      | "thinking" | "alarm" | "error" | ...open set
  envelope: {       // WHICH CONVERSATION — every event names one (even internal ones)
    service: "whatsapp" | "slack" | "email" | "local" | ...   // local = harness's own channel
    connection_address: string                // account id / workspace; local's one: "default"
    conversation: { address, name?, kind? }  // kind: direct | group | channel (below)
    sender?: { address, name? }   // external identity on the wire
    external_id?: string          // backfilled by dispatcher on send
    status?: Status               // mutable field; dispatcher delivery bookkeeping
  }
  agent?: { id, session_id }      // internal authorship (present iff a handler authored it)
  payload?: {       // what the event MEANS beside its parts — its own column
    action?: "edit" | "add" | "remove" | "delete" | "reply" | "forward"
    ref_external_id? | ref_id?    // the referent (the reference rule, below)
    turn_id?          // groups one step's emissions (boundary rule §5, tool barrier §2)
    stop_reason?      // on a turn's LAST event: the stop, in the harness's vocabulary (decide reads it)
    covers?           // on a summary: [from,to] — the id range the checkpoint stands for
    mentions?         // wire mentions, canonical addresses; on a send, the people its @ tokens
                      // name, resolved by the send among the room's (src/mentions.ts) and
                      // encoded by the dispatcher
    control?          // the principal's hard stop, typed at the door (cancel)
  }
  extra?: {}        // the sidecar: backfill·muted·archived (silencing marks), consumed, silence, via, exec, sender_* (sender facts), <service> provenance, raw
  status?: {        // delivery lifecycle — ONE mutable json_patch-merged column, never events
    state?          // the stage whose stamp landed last (envelope.status is its shorthand view):
                    // queued · dispatched · failed · delivered · read · played · deleted
    queued_at? · dispatched_at? · failed_at?   // one stamp per state, named after it — the
                    // stamps stay as the row's history; an agent's message bound for a wire
                    // is born `queued` (the store stamps it), and `queued` again is the
                    // sweeper's re-offer
    delivered_at? · read_at?   // scalars in a DM; {participant: ts} maps in groups
    typing?         // {writer: ts}: when the wire last said each began, the latest overwriting;
                    // the conversation's state, riding its newest row, one row per writer,
                    // and gone when they stop (WhatsApp's chat states)
    deleted_at?     // a revoke stamps, never removes — content stays auditable
    attempts? · error? · error_code?   // the re-offer count; the last failure's text and class
    expired_at?     // the log's retention cleared the row's content (§9): who, where and when stand
  }
}
```

**The action vocabulary** — what a message DOES to its referent's parts; absent = create:
`edit` replaces them · `add`/`remove` add or remove some (a reaction is a part somebody
added to someone else's message) · `delete` removes them all · `reply`/`forward` are
relational, not mutational. A thread is a reply chain inside its conversation, never a
conversation of its own: a Slack or Teams thread reply is a `reply` to the thread's root,
filed in the channel it was posted to, and a `send` with `re` lands in the root's thread on
a wire that threads. A forward carries its original's parts and points at it wherever it
stands, usually another conversation: the wire marks it forwarded and quotes nothing, and
the window names the original only where it already draws it. An ingested forward has no
referent, since the wire never says where it came from. Edits and deletes are their OWN
events (own external_id = the carrier protocol message's id): the original row stays
sealed, past WUMs stay invariant, and the change renders in a later one (§5).

**The reference rule** — `ref_external_id` when the referent lives on a wire (the platform
id is the only stable name at ingest time); `ref_id` when both ends are ours (the log id
exists before the effect does: a reference always crosses an invocation boundary, so the
referent is stored by construction). LOCAL events adopt their own id as `external_id`, so
references live in one space; wire rows keep it NULL until their platform names them —
absence IS the "never confirmed" signal echo-dedup and the mirror's absorb guard read.

**Type-specific fields:**

```ts
message:  + parts: Part[]      // text | data | file, each with kind (open-bsp / A2A / MCP)
tool_use: + parts(data: {name, input}) + payload{turn_id}   // implicitly internal
thinking: + parts(data: {thinking, signature}) + payload{turn_id}  // replayed in-cycle, dropped after
tool_result: + parts(data: {output, is_error?, cancelled?}, text?)
             + payload{turn_id, ref_id, gated?, async?, update?, final?}
          // + extra.exec on an exec tool's run: {exit_code?, duration_ms, bytes} — the
          // shell's status, the wall time, the size of all it printed; the operator's, never
          // rendered
          // the flags place it in its call's life (§9). A call is answered ONCE, by the
          // result its turn welds; what is said of it after that is LATE — narration,
          // never a block, its `text` the call as a person reads it:
          //   gated  = the outcome of a call the principal approved later
          //   async  = the call answered before its work was done; updates follow
          //   update = a later word on a call already answered (late.ts) — news
          //   final  = the last update: nothing the call set in motion still runs
          // a gated call is sync or async like any other, and both kinds can have updates
permission_request:  + parts(data: {tool, call, detail}) + payload{ref_id→tool_use}
permission_response: + parts(data: {behavior, scope, reason?}, text?) + payload{ref_id→tool_use}
          // text = the principal's line that gave it, on the first row of what it settled
          // request and response BOTH point at the use — a star, not a chain
summary:  + parts(text) + payload{covers:[from,to]}
alarm/error: + parts(data)  // harness signals; no `agent` (harness-authored)
```

Decisions:
- **`address` for wire coordinates, `id` for store pkeys**: `connection_address`,
  `conversation.address`, `sender.address` name what the platform calls the thing; `id`
  names what the store mints (event ids). The store's
  columns (`conversation_address`, `sender_address`) follow the same rule.
- **An address is exactly what the platform calls the thing**: a Slack channel is `C123`,
  a GitHub issue is `owner/repo#42`, a WA chat is the jid. A CONNECTION address is the
  account coordinate, and it may be composite — a Slack user GRANT is `<team>:<user>`
  (both parts platform ids; the slack connector splits on `:`). EVENTS anchor to the
  workspace (`<team>`): a delivery is authorized for many grants at once, so no single
  user address can be an event's connection. The full coordinate is the (service,
  connection, address) triple, and each field lives once, on the envelope: dispatchers
  route on `envelope.service` and target with `connection_address` +
  `conversation.address`. `external_id` is the one prefixed string
  (`slack:T:C:ts`) — a global merge key in one store-wide map, where cross-service
  uniqueness is the point. Conversation addresses wear no prefix: the local service, whose
  one connection is `default`, names a session's room `mind@<agent>`, a direct room its sorted members joined by `,`
  (`mind@ana,mind@bo`), and a group or channel by a minted id whose name and kind the
  `conversations` table holds; a calendar is addressed by its id and named by its display
  name. An address is
  meaningful WITH its envelope (or its `<conv>` element); single-string positions
  (`send.to`, log filters) rely on addresses not colliding across services — acceptable:
  platform id spaces (Slack C/D ids, jids, `owner/repo#N`, `@` names) are disjoint in
  practice.
- **`envelope` is on the base** — every event belongs to a conversation (internal events
  carry the conversation's own coordinates; `visibility` keeps them off the wire).
- **`payload` vs `extra`, one admission rule**: `payload` is what the event MEANS — the
  action, the reference, the turn keys — typed, and the machine branches on it. `extra` is
  the sidecar — how the wire said it plus harness bookkeeping (`backfill` · `muted` ·
  `archived` — the silencing marks, §2 — `consumed`, `silence`,
  `via`, `exec` — a run's facts — `raw`, per-service provenance like `slack: {subtype, authorizations}`,
  and the sender facts a wire gives beyond `envelope.sender`'s address and name:
  `sender_email` (the email a Slack or Teams user id is known by; absent where the address
  is an email already), `sender_saved` (the name is the account's address-book word for
  them, WhatsApp: `contact` against `external`), and on a mirror CC `sender_name` (the
  name its tag wears, which a dispatcher knowing the person by the email writes in its
  place) — `sender.ts`) —
  mergeable JSON the machine never branches on service keys of. Admission test: dropping
  an `extra` key must cost only auditability, never correctness — what queries or policy
  enforce on is a COLUMN (envelope coordinates, kind, external_id, status, payload), what
  a table owns stays in the table (the map is the truth, extra is provenance), secrets go
  to the vault only. With refs, action and mentions typed, WhatsApp's sidecar is empty.
- **Store-wide column conventions**: `created_at` on every table (a datetime; integer
  clocks keep their own names — `locks.seen`, `oauth_states.born`); `updated_at` only
  where update operations exist; `agent_id` nullable with null meaning the org's;
  `extra` as the one JSON catch-all, always shallow-merged on update.
- **`visibility` is `message`-only — and PARKED (not in the v0 types).** The rationale
  stands for when it returns (with the subagent tree, §10): for every other type it's a
  constant (always internal), so it's not a variable; only a `message` would vary —
  **external** (delivered — a peer send, or the agent's assistant text to its principal)
  vs **internal** (a working note / to another session), and *the same conversation carries
  both*, so it couldn't be derived from the envelope. Until subagents exist, internal
  messages don't either — so the field was removed from the runtime types and the schema;
  every message is simply a message.
- **Class is derivable, not stored**: `agent` set → ai/human (authorship) · else (a
  message with only `sender`) → peer · a harness type (`alarm`/`error`) → system.
- **`park` dropped for v0** (session status derives from awaits; hold/takeover is the one
  imposed state — deferred with the tree).
- **`system` unfolded** into `alarm`/`error`/`summary` as top-level types
  (dropped the umbrella per "each type = a distinct handling contract").
- **`status` is a mutable field**, not events; delivery bookkeeping; render marks only
  `failed` — a pending mark buys nothing. Transient failures are retried by the sweeper
  (§5) without a word to the agent; a **final failure surfaces twice**: the `failed` mark
  on the message, with the dispatcher's reason beside it, and a final **update** on the
  send call (§2, the clock), told to the session that made it, quiet: read by its next turn.

### Event-type table

Common base = `id · ts · type · envelope · agent? · payload? · extra? · status?`.

| type | producer *(model→role)* | consumer *(→ LLM role)* | xi | type-specific fields |
|---|---|---|---|---|
| `message` | mu→**assistant** (say) · nu send-exec (directed) · ingest (incoming) | **user** (world) or **assistant** (this session's own) — by authorship | think (not-self) / ignore (self) | parts · payload{action?, ref_*?, mentions?} |
| `control` | the door (the REPL's Ctrl-C mid-turn, or `/cancel`), signed | `<system kind="control">`, where it stands — never the word as typed | **interrupts** the running turn (§2), never a wake; standing, it closes the turn — `decide` idles until news (`cutStands`) | parts(text: the word) · payload{control: cancel} |
| `tool_use` | **model → assistant** | **assistant** *(live only)* | **act** — always: a gated call is answered too (§9) | parts(data:{name,input}) · payload{turn_id} |
| `tool_result` | nu · xi (a gated outcome) · the harness (an update: the clock, the shell) | **user** *(live only)*; late (`gated`/`update`) ⇒ `<system kind="tool_result" …flags>` | think (barrier done; an update is news) / await (open) | parts(data:{output,is_error?,cancelled?}, text?) · payload{turn_id, ref_id→tool_use, gated?, async?, update?, final?} |
| `thinking` | **model → assistant** | **assistant** *(live turn only; dropped after)* | ignore | parts(data:{thinking,signature}) · payload{turn_id} |
| `permission_request` | xi, from inside the call | approver card; *n/a to model — the ANCHOR carries what waits* | ignore | parts(data:{tool,call,detail}) · payload{ref_id→tool_use} |
| `permission_response` | nu (auto) · the door (a terminal's `/y`·`/n`) · the mirror's fan-in (a surface's `/y`·`/n` or reaction) · xi (the agent's withdrawal) · main (a lapsed ask) | nu; `<permission_response re verdict>` in the session room — the ask itself draws nothing, its `pending_approval` result carries the handle | act on an allow; think on the principal's deny; a lapse wakes nobody | parts(data:{behavior,scope,reason?,lapsed?}, text? — the principal's line) · payload{ref_id→tool_use} |
| `summary` | nu, in the idle gap after a turn, or inside a turn that ran away (§5) | leading text block (§5) | look again (idle, the think a dead turn left owed, or the running turn's next step) | parts(text) · payload{covers, running?} |
| `alarm` | the clock, firing a timer row (§10) · task (stall-retry) · xi, raising an unload in the idle gap (§5) · a connector, when an owned account signs out (§5) | `<system kind="alarm">` carrying the note; an unload's `<system kind="unload" since="…">` carrying what to tidy; a sign-out's `<system kind="signed_out" since="…">` | **think** — news that wakes NOW (past the digest, past `sleepHours`); a sign-out waits as the world's lines do | parts(text, kind `alarm`) · payload{ref_id→the scheduling use} · extra{timer}, extra{unload: {since, through}} or extra{signed_out: {service, address}} |
| `error` | nu · xi · the checkpoint · the mirror | **system** + Stream | ignore | parts(data:{error}) · extra{consumed} — what a failed request read (the model's, a checkpoint's) · payload{ref_id} — the call a word is said of, or the line that settled no card |
| `delta` | main (presence, §9): the mind has started a kind of work | *n/a to model* — the mirror crosses it to every surface as `[agent thinking...]` | ignore | parts(data:{kind: thinking · checkpoint}) |
| `anchor` | nu, with a step's first row, when the state moved since the last (§5) | `mid_conv_system` where its step read it: the sections that moved; crosses to no surface | ignore | parts(text, kind anchor: `now:` and the ambient lines) · payload{turn_id} |
| `prefix` | nu, with a step's first row, when the live system prefix differs from the last since the checkpoint (§5) | the first since the checkpoint is the request's `system`; each later one a `mid_conv_system` notice where its step read it, the sections that changed; crosses to no surface | ignore | parts(data, kind prefix: {sections: [{key, text, doc?}]}) · payload{turn_id} |
| `light` | xi, the decision model's judgment of one room (§2), in the mind's room with no `turn_id` | never drawn: xi sets it aside from the window, and only `decide` reads it | ignore | parts(data, kind light: {color, reason, model, room}) · extra{consumed} — the room's last row the judge read |

- **mu emits 3**: `message` (say) + `tool_use` + `thinking`. Everything else is world + runtime.
- **Only inbound types: `message`, `control`.** Open-set holds: unknown → ignore, safe to add.

### Ingest is a classifier (deterministic, no model)

Every inbound passes through ingest, which classifies its AUTHOR — principal, member,
stranger — and never its words: an inbound is a `message` whatever it says. A "stop" typed on a chat surface is the soft
stop (§2), a customer's "stop" or "yes" is their own words (an unsubscribe, an answer),
and a principal's `/y` to a card is read where it enters the mind, below.

- **A principal's answer is a settlement, not a message.** Outside the mind everything is
  a message — a card crosses to a phone as one, and a `/y` comes back as one — so the
  translation happens at the two places a principal's words enter the mind: the door, for
  a terminal's line, and the mirror's fan-in, for a surface's line or reaction. Both read
  it by one rule (`verdict.ts`) against the open cards and write what comes back: a
  `permission_response` per card it settles, signed by the principal, the first carrying
  the line that gave it (and a surface's `extra.via`). The mind holds no message the
  model does not read, and xi reads settlements, never chat text. The line is
  `/{y,n} [once|conv|conn|always|all] [reason]` (`parseVerdict` — one syntax, every door),
  the settlement `{behavior, scope, reason?, every?}` + the use it settles. Two
  independent axes, one word each: HOW LONG (`once`, the bare form — or `conv` · `conn` ·
  `always`, which make it STANDING (§9): an allow/deny row remembered for that
  conversation, that connection, or the tool everywhere) and HOW MANY (`all` — every open
  card settled at once). The widest scope is `always` rather than `all` so that the two
  axes keep one word each: a bare `/y` reads as `/y once`, `/y always` is its natural
  opposite, and `all` is then free to mean what it plainly says. That keeps every surface
  equal and keeps the decision out of free text (Claude-Code discipline; its
  channels-relay does the same id-match). WHICH card an answer settles: the one it points
  at — a handle in the line (the terminal's way), or the card a surface reply quotes or a
  reaction sits on (a chat app's own pointing, arriving as `ref_external_id` and resolved
  through the card's copy on that surface, `extra.via.event`). A word that points at
  nothing settles the newest card. An answer that settles nothing — nothing waiting, a
  card already answered, a handle no card wears — is never silent: a terminal is refused
  on the wire, and a surface hears it from the HARNESS, on an `error` the mirror carries.
  **A reaction on the card is a verdict too**: 👍 or ❤️ reads as `/y`, 👎 or 😮 as `/n` —
  the bar a phone offers on a long press — and 🤖 as `/y conv`; Slack's names for the same
  glyphs alike (`reactionVerdict`, spelling normalised: no skin tone, no variation
  selector). A reaction has no words for a reason. It counts ONLY on a card: a
  thumb on any other row, a glyph off the table, an un-react cross into the mind as the
  lines they are.
- **A gate never blocks the mind** (landed 2026-08-18). The ask happens *inside* the call:
  `act` publishes the `permission_request` AND answers the `tool_use` in the same batch,
  with `{status: pending_approval}`. So the chain closes, the model keeps its voice while
  the principal decides, and the failure that forced the old design away is gone — a turn
  taken with an unresolved `tool_use` RE-ISSUES it (live: a bare `/y` against two cards
  produced two more cards), which is why the gate used to have to mute everything.
  - **The verdict is a second, later call.** When it lands, xi runs the tool on the model's
    behalf. That outcome cannot be a `tool_result` block — its pair is spent — so it is a
    `tool_result` EVENT marked `payload.gated`, which render narrates in the harness's
    voice (`<system kind="tool_result" gated async>send(to: Vivian) → sent</system>`) —
    a late result, as an update is (§3). The principal's surfaces draw a late result only
    when it failed (`✗ send(to: Vivian) — <the tool's words>`): the card asked for the
    call and their `/y` gave it. It stays in the window with the rest of the tool traffic
    until the checkpoint (§5).
  - **What is still waiting lives in the ANCHOR, not the transcript** (§5): a pending gate
    is state, not history — the transcript already closed those calls. The anchor is
    rewritten every turn, so an ask that gets answered simply stops being listed, and the
    model reads its own open business without anything having to be edited out of history.
  - **An open ask is STANDING state, read off the store** (`log.gates`, `log.owed`). Open
    is the absence of a
    `permission_response` for the use, and absence is a fact about the whole log, never
    about a window: the anchor's list, the card `cancel` withdraws, the one a surface `/y`
    lands on and the ruling `act` still owes an outcome to all read the same set, so a card
    asked before the window's floor is as open as one asked a minute ago, and the REPL's
    pile opens on it past any recall. `openCards`/`owedOf` in xi are the derivations the
    store's SQL implements; the store test holds the two to one answer.
  - **A card is settled once, by the store.** A terminal `/y` and a phone's 👍 in the same
    instant, a lapse a second behind a `/n`, the agent's withdrawal racing its principal's
    answer: each read the card open, and only one may close it. The publish that writes a
    `permission_response` stores it only when no ruling on that use exists yet, and writers
    take turns (SQLite's write lock, Postgres's `serial`), so the look and the insert never
    interleave. The loser is not stored — omitted from its batch, as an unstored merge-only
    draft is — and its writer says so: the door and the mirror refuse the answer as
    already given, the `cancel` tool reports the card answered, the lapse sweep counts it
    as not lapsed.
  - **An ask nobody answers lapses**, a day after it was asked (`GATE_HOURS`). Past it,
    main's tick settles the card with the harness's own deny, marked `lapsed` and carrying
    the hours — a row like any verdict, so the anchor drops the line, and a late `/y` is
    told the card was answered. It reaches the model as its `<permission_response
    verdict="lapsed">`, and like any deny it owes no errand: the call never ran, and may be
    made again if the moment is still right. It wakes nobody: the next turn reads it. A
    stale approval never runs yesterday's call, for the reason a wake stores words and not a
    call (§10).
- **Policy is a table, not a branch** (§9): `Rule[] = [{tool, ask}]`, first match wins, `*`
  the catch-all. There are no special tools — `bash` runs unasked because the default table
  says so, not because bash is bash. The ask being *inside* execution is what lets a rule be
  conditional (arguments in hand), and the table is the home a standing verdict needs.
- **Scope is parked at `once`** — `/always` · `/never` (per conversation) is the next rung:
  `PermissionVerdict.scope` already carries `always`, and a standing verdict writes into
  that same rule table.

## 4. Identity, services & the loopback problem

**Email is a service, not a tool** — org email lives in the EventLog like any channel,
riding the grant that reads it (`google`, `microsoft`) on the account's connection:
```
service: "google" · connection: "hi@org" | "matias@org"
conversation: {address: <the mailbox's thread id>, kind: "group", name: <subject>}
sender: {address: "customer@x.com"} · parts: [text, file(attachments)]
external_id: mail:<account>:<Message-ID>
extra.mail: {to, cc, replyTo?, references?}
```
A thread is a conversation addressed by the id its mailbox files it under — Gmail's
`threadId`, Graph's `conversationId` — so the log's thread is the one the account's inbox
shows, and a thread two accounts hold is two conversations, each answered from its own.
It is a `group`: the mailbox's id is its identity, so a Cc added mid-thread leaves it one
conversation. Membership is per message — its members are whoever the latest message went
to, and someone added later sees only what a message carries to them. Its name is the subject,
reply and forward prefixes off. A message is keyed per mailbox, since each mailbox keeps a
copy of its own. A first send is `send(to: <addresses>, connection: <account>, subject:)`,
which opens a thread; a send into a thread (`to` its name or address) is a reply-all to its
latest message — Reply-To in place of the sender when it names one — under `Re:`, and `re`
quotes a line without changing who it goes to. The wire answers with the thread it filed
the send in, and the row stands there. The mapping is one module for every mail wire
(`connect/mail.ts`). Shared inbox (`hi@org`) = an ownerless grant **every agent reads**;
personal = that principal's.
Shared-inbox coordination is left to **coexistence-yield** (an agent that sees another
already replied stays quiet) — observe whether they self-coordinate; patch (assignment/
ownership) only if double-answers show up.

- **Who a wire address IS — two homes (decided 2026-08-13)**: *declared* handles are
  roster columns (`agents.email` / `agents.phone`, §9) —
  the classifier's lookup is a column scan against the sender address. *Discovered*
  bindings ARE connections: a user grant is its own owned connection whose address
  carries the wire user (`<team>:<user>`, written by the connect flow from `auth.test`),
  so a sender matching the leg's own user IS the owner — the ownership edge and the
  handle binding are one row. Ingest's classifier (§3) reads both: principal → the
  mind-alias (the mirror copies it into the mind, below); agent → echo/coexistence. With connections + credentials + the registry
  the machinery is complete — N principals on one workspace are N owned legs, nothing
  shared to fight over.
- **`conversation.kind` = `direct | group | channel | broadcast`** (landed 2026-08-05,
  column `conversation_kind`; broadcast added 2026-08-11 with the WhatsApp connector):
  *direct* = member-DEFINED identity (Slack im AND mpim — the member set is the address;
  a local room's sorted members joined by `,` make that literal, and it scales to n parties unchanged);
  *group* = private room (a mail thread too: the mailbox's id is its identity); *channel* =
  public room (room-defined: identity survives membership churn); *broadcast* = fan-out, not a room anyone is in (a WA broadcast list
  — replies land in the individual chats; open-bsp carries `…@broadcast` in production).
  Stamped by INGEST from platform facts (Slack conversation types, WA jid shape) — never
  derived from counting members. Parked idea: a "public direct" (members write, anyone
  reads) is a read/write asymmetry on MEMBERSHIP rows if ever wanted, not a fifth kind.
- **Echo-dedup (loopback)**: dispatcher records the platform id at send (`external_id`);
  inbound matching `(channel, external_id)` = echo → **merge**, never insert. Own-identity
  inbound *not* matching any dispatch = **coexistence** (the human typed from the shared
  account) → insert as `human`. Deterministic.
- **小-window** (the "small window"): between the dispatch API call and the `external_id`
  backfill landing, the platform's webhook can echo our own message back first. No holding,
  no pending-record (an earlier design): the echo simply INSERTs, and `setDelivery`'s
  transaction **absorbs** it — merges its payload/status into our row and drops it (§9).
  The log converges to one row per artifact either way; the wake the echo fired finds a
  quiescent window and no-ops.
- **One row per message, from the start**: both of the above match by id, and a row holds
  one. So where a service takes a send as several messages, a file each, its connector says
  how the parts divide (`XiPorts.messages`), and whoever writes the send, `send` or the
  mirror (§4), writes a row for each. The mirror writes a copy's all at once and `send` one
  at a time, each an offer as it lands: a process that dies between two leaves the rest
  unwritten, and the call reads `orphaned by a crashed turn`. A service that takes them all
  in one message says nothing, and the send is one row.
- `sender` is the wire's fact, both fields: `address` — if we know it, we stamp it (the
  whatsmeow bridge knows its own number and says so; a Cloud-API-shaped service can't name
  its own side in the contact space, and only there absence remains) — and `name`, the
  service's display string (pushname), never a registry lookup of ours. Identity
  resolution (which grant binds a sender) is the classifier's business, not the
  envelope's.
- Principal↔own-agent conversations are **canonicalized across channels** via the alias
  bindings: one `local` conversation per principal (the mind), kept in sync with every
  bound surface by the mirror — copy in, CC out ("self-talk is special", below). Original
  wire in `extra.via`.
- **The log is the frontier (delivery identity is connector-internal).** Above the log an
  agent knows only *conversations and messages* — it addresses a conversation, never a
  token, a bot, or a transport. Below it, the connection owns credentials and delivery
  policy: *which* identity posts a given message (a bot token, the principal's user token)
  is the dispatcher's internal choice, invisible to the harness — the agent doesn't even
  know whether a "bot" exists on that service. Corollaries: onboarding/promotion of a
  connection inside a workspace is a *human* act (the admin shares a link), never a
  connector-orchestrated campaign; and anything the connector must tell the harness (a
  completed OAuth grant, a delivery failure) crosses the frontier the only legal way — as
  an **event published to the log**.

### Principal-DM bindings per platform

**A mind surface is a conversation whose every counterpart is a principal of the agent.**
Nobody else can read it or write into it, so whatever lands there is steering and
whatever the agent says there reaches its principals and no one else. Only messaging hosts
one: mail and calendar steer nobody, on Google or Microsoft, however the account is
connected.

**Steering by several takes a group.** An agent with exactly one principal is steered from a
chat of two, or from a chat with oneself. One with more, or a shared one, is steered from a
room alone, where everybody it answers to reads what each of them asked. A chat of two with
an agent that several steer is a conversation like any other, on an account the agent owns
too. Three shapes take an agent with one principal, and the fourth takes any:

- **Self-talk on an account the agent owns** — the alter-ego's, whose one principal is
  the account's owner: the WA self-chat, the Slack self-DM. The counterpart set is the
  principal alone.
- **The principal's DM with an account the agent owns** — its own number, its own Teams or
  Telegram account. A DM has no third party, so no membership is tracked and no admin on the
  wire can seat a stranger in it.
- **A member's DM with a shared account** — the Slack bot, and a WhatsApp, Telegram or
  Microsoft account whose mode mirrors (below): the DM is a surface of the member's own
  agent, the one the classifier stamps on their line, when that agent runs and answers to
  them alone. The ingest records it (`mirrors.dms`, member → conversation) before the
  member's first line there lands, so nothing of a mind goes to somebody who never wrote to
  the account. Only the member's lines steer: what the account itself writes there, a
  colleague on the org's phone, lands hidden, steers nothing and settles no card. While the
  agent is paused the DM stays hidden and steers nothing. On Slack every DM with the bot
  anchors to the workspace stub, which grants nothing of itself, and the member's lines, the
  agent's copies out and the echoes all ride the stub. A DM nobody's agent
  takes is read by no one on Slack and Teams; on WhatsApp and Telegram it is the shared
  inbox's, a customer's like the rest.
- **A steering room on a shared account** — the org-wide shape, and the one an account
  several agents share can host: a room where being in it is being a principal, so
  whoever writes there steers. None on WhatsApp or Telegram, whoever records it. One
  exception stands by default: a roster member the classifier stamped, who is not among the agent's principals, writes there as another
  agent among us — the copy keeps who (`extra.via.agent`) and their `/y` settles nothing.
  `principals: "*"` on the agent lifts it: everyone writing in its steering room steers,
  a member included, recorded as the person they are. `"*"` lives in the mirror alone —
  the `principals` view gives it no rows, so the chats of two and the policy built on the
  view are as `[]` leaves them. The room is recorded on the connection (`extra.mirrors.rooms`,
  agent → conversation; `extra` merges by RFC 7396 at every depth on both engines, so a
  route is one upsert that leaves every other agent's room as it was, and `null` takes it
  out; one room per agent per connection): the connector of a system the org runs writes
  its own, and may make the agent on the room's first line (`ensureRoute`,
  `src/connector.ts`: the agent made if missing — its identity every handle the connector
  knows, nobody steering it unless the connector names someone — then the route, then the
  poke; the line it publishes next is owed to the agent from its backlog floor, whether
  main has brought it up yet or not). The person behind such an agent has no Unix login
  and reaches it through its room: a line there the classifier stamps as the agent itself
  is its person's, which steers and whose `/y` settles a card. The
  Slack ingest adopts a channel named exactly as an agent, whatever the agent owns
  elsewhere, the first time the shared bot is met in it — by id, so a rename never moves
  it — and lets it go when the bot is out of the channel. Teams does the same for a shared
  account at `full`, by the account's own listing of its channels: a channel has one
  subscription for the whole app, and it may be another grant's. A group chat never steers
  there, whatever its name, since an outsider may be able to start one and add the account.
  Neither move is said: the
  record is the whole of it, and the room's own lines (a join, a rename) stay in the room,
  never fanned in. The room stays the agent's once recorded. A name is anyone's in the
  workspace to give, so an agent at `reach: own` (§6) gets no room by it, and one recorded
  before it was set steers it no more: nothing written there reaches its mind or settles a
  card, nothing of the mind's is copied there, and the channel stays hidden from the other
  agents, since what was said in it was said to that agent. An agent may hold its own
  lines and be steered from a shared room all the same: a support agent owns its number,
  so customers reach it alone, and the team steers it from `#support`, as its `principals`
  name. No binding can name one person, so each line is signed by
  the sender the wire names, and a line naming none crosses as nothing. The roster's
  `principals` does not reach it: `[]` says no member steers through a DM, and the
  room's writers steer all the same, save one: a roster member the classifier stamped on
  the line who is not among the agent's principals is another agent among us. Its copy
  keeps who (`extra.via.agent`), renders as `<agent name="…">`, and its `/y` settles no
  card. Who may enter the room is the rule of the system
  that hosts it, a deployment rule like the alter-ego's below — it cannot be checked
  here, only kept: a person's augmented self is steered from a room that holds that
  person alone.

**Workspaces and open networks.** The channel says how anyone proves they may steer. Slack
and Teams are workspaces, where being in the room is the proof: the workspace decided who
comes in. WhatsApp and Telegram reach anyone, so there the roster is: a member is known by
an account of theirs that is connected, or by the phone their entry declares. Anybody there
can open a group, name it after an agent and add the account, so no group on either steers.
The connector of a system the org runs (its CRM) records its own rooms on its own account.

No other room hosts a mind. A group or a channel on a wire is room-defined —
its identity survives churn, and whoever administers it on the wire decides who reads it;
a Slack mpim is member-defined and would qualify on paper, but it is a room all the same
and is served as one. They are world conversations the agent serves, whoever is in them,
its principals included (they are then *coexisting*, §2, not steering).

**Whose account.** The connection row carries ownership: `agent_id` names the agent whose
account it is — a member's alter-ego, or an agent given an account of its own — and null
says the org's: shared. A Slack bot is always shared and a Slack user grant always owned; a
WhatsApp number, a Telegram account, a Google account and a Microsoft account may be
either. An agent speaks through the accounts it owns and, unless its `reach` is `own` (§6),
through every shared account that holds a credential: a shared account is the world every
other agent reads, and reaches a mind only through a steering room or a member's DM recorded
on it. An account that hosts a mind must be liquen's alone, an agent's own and a shared one
alike: a person also running that number on WhatsApp Web would read the mind's traffic, and
on an agent's own number could write into it. That is a
deployment rule, not a classifier's — it cannot be checked, only kept.

**How much of an account, and whether the mind is on it.** The owner of an account connects
it one of three ways, said at the sign-in and kept on the row; a sign-in that says none
leaves the account as it was, and a new one is `full`.

- `full` (`--full`): every conversation on it is the agent's to read and to send in, and it
  hosts the mind's surfaces above.
- `others` (`--others`, `extra.unmirrored`): the same account with the mirror off. It hosts
  no surface, so nothing of the mind is written on it and nothing written there steers, its
  chat with itself and a principal's DM included: those are conversations like any other, to
  read and to send in. For WhatsApp, Telegram, Slack and Microsoft, the ones that can host a
  surface.
- `self` (`--self`, `extra.self_only`): the chat with itself alone, on WhatsApp and Telegram.
  The owner steers there, and nothing else on the account is the agent's. The log's frontier
  gate takes a new row on it only in that chat or in the grant note's conversation, whoever
  writes it, so nothing else the wire says on the account lands and no agent sends through
  it; the agent does not speak through it, its ingest leaves out the rest before the gate is
  asked, and it imports no history.

A shared WhatsApp, Telegram or Microsoft account takes a mode too, and one whose row says
none is `others`: an org turns its number into a place to steer from by asking for it.

| | A member's DM | Everyone else |
|---|---|---|
| `others` | the shared inbox | the shared inbox |
| `full` | steers the member's own agent | the shared inbox |
| `self` (WhatsApp, Telegram) | steers the member's own agent | nothing lands |

On Microsoft the mode is about Teams alone, since mail and calendar are the shared inbox in
any: at `others` Teams is not read (`readsTeams`), and at `full` it is, a member's DM and a
channel named after an agent steering, the other channels and the group chats the shared
inbox. The Slack bot takes no mode, nor does the account of an org's own connector.

In none of the modes does connecting an account change who steers an agent. What
waits to go out on an account is held to the same: a landing fails for good the sends the
account no longer takes as it is connected now, the mind's copies or the world's, and a
removal fails them all.

**A sign-in's history.** A sign-in imports what the log is missing of the account and no
more: from where the listening stopped, the newest line the wire brought before it, never
further back than the connection's `historyDays`. The pairing names that range to the bridge,
which brings it on the account's stream. Nobody says when all of it is in, so it stays owed on
the row, and a later sign-in begins no later than it does, within the same bound; an account
that was removed is owed nothing. What the bridge hands over as history is history, and what it
hands over live is news.

**Who steers.** The entry says it (`principals`, §9), and nothing about the accounts does:
connecting one, removing one or pausing the agent changes nobody's principals. An entry that
says nothing is a person's agent, and its one principal is itself, which is to say that
person. A list is the whole of who steers, roster usernames, the agent itself not implied: a
list of one ties a member to an agent that is not their own, an empty list says nobody
steers (a service agent, reached only through its door). `"*"` is a shared agent, which
whoever writes in its steering room steers. `liquen agent` says who steers each time it makes
or changes an entry. Every principal is a roster entry; one
with `mind: false` is a person alone — identity, handles, a door, no session runs for
them. The same knob on an agent that has a folder is a PAUSE: rows keep landing in the log
and are owed when it comes back (the backlog, §5); `shared.agents.mind: false` pauses every
agent that does not say otherwise — the org's doors stay up, its minds do not, which is the
half of "the org is up" that has memory behind it. A paused agent's door still opens: a tail
reads its rooms, and an order — a message, a call, a verdict — is refused in a sentence,
since nobody would take it and a row nobody takes reads as ignored. The mind has one floor: any principal's word takes it (§2), and any principal's
verdict rules on a card (§9).

```
slack:  self-DM (an alter-ego posts via its owner's xoxp — notes-to-self)
        a member's DM with the shared bot, for their own agent
        a steering room: a channel the shared bot is met in, named as the agent
wa:     self-chat ("Message Yourself") on the agent's own paired number
        the principal's DM with the agent's own number
        a member's DM with a shared number at `full` or `self`, for their own agent
teams:  the self-chat of an account the agent owns
        the principal's oneOnOne chat with an account the agent owns
        a member's oneOnOne chat with a shared account at `full`, for their own agent
        a steering room: a channel a shared account at `full` is in, named as the agent
tg:     Saved Messages on the agent's own account
        the principal's DM with the agent's own account
        a member's DM with a shared account at `full` or `self`, for their own agent
crm:    a steering room the connector of a system the org runs records on its shared account
email:  not a mind surface, nor is a calendar
cli/ui: native local conversations, through the door (§9) — the socket proves the
        speaker may, `sender` says which principal they are
        → all alias to the canonical local principal-DM (the agent's own DM)
```
- **The canonical principal-DM IS the mind session** (2026-08-04): `mind@<agent>` — the
  main session, the one with tools, where the agent is steered/controlled. The principal
  talks straight into it (the REPL does; platform DMs alias onto it at ingest via the rule
  below). The session IS the conversation `mind@<agent>` — there is no second "home" room
  beside it — and every other conversation is a peer conversation reached via connectors.
- **Self-talk is special, even across connections.** An envelope identified as the
  principal — a conversation whose counterpart IS the agent's principal (the WA self-chat,
  the Slack self-DM, the REPL) — maps **to and from the mind**, by COPY, never rewrite
  (an event with the right envelope must exist in the log for a dispatcher to carry it,
  and the wire original stays honest where it landed). The **mirror**
  (`connect/mirror.ts`, broker-side, one per org) holds both legs:
  - **fan-in**: an inbound on an alias conversation copies into `mind@<agent>` — the agent
    wakes on it exactly as on a REPL line (provenance in `extra.via`: origin event id +
    wire coordinates); in the agent's context every surface is the same **plain**
    user/assistant chat (§5 mind mode — one voice, one thread, whatever surface the
    principal picked up). A signed-out account's surfaces are heard too: a line read just
    before it went down, or as it comes back, is in the log like any other. Only a room that
    steers its agent no more (`steers` 0 in `aliases`: the account revoked, the agent off the
    roster, a Slack channel at `reach: own`) copies nothing.
  - **fan-out**: every mind event the REPL would show CCs to every live alias binding
    (neither revoked nor signed out: a copy there reaches nobody) except
    the origin surface (read off `extra.via`): the agent's voice as `[agent] …` (a
    self-conversation renders both speakers as the principal — the tag is the surface's
    only input/output distinction; the log needs none, authorship is the bit), a
    principal's own words as `[via <surface>] …` (input replayed as output — fan-out over
    fan-in's own copy is what cross-syncs surfaces; on a surface that is another
    principal's the tag names who spoke, by username: `[matias via whatsapp] …`, or by the
    wire's name for a steering room's writer, who is on no roster). A
    principal's answer crosses as the line its settlement carries — a `/y` typed at the
    terminal, a thumb on a card — quoting the card's own crossing, which is how a surface
    points where a terminal names the card by its handle. At the `tools` presence level,
    tool calls cross as redacted one-liners under a tag of their own
    (`[agent tool] bash(git status)`); at `waiting` each crosses unnamed, as
    `[agent working...]`, on work somebody asked for. What the harness says in the REPL
    crosses as
    `[system] …`: a failure (`✗` and the tool's words, at `tools`; an approved call's,
    which names the call, at every level), a
    model call that failed past its retries (what kept it: the model unreached, overloaded,
    or refusing the request, then the provider's own sentence, once until the model answers
    again, since every arrival wakes a mind whose last call failed), a fired wake (`⏰` and the agent's note), an account
    of the agent's signed out, in the org's tongue, a turn the principal cut (under their
    `/cancel`, which crosses as their line). An unload notice crosses as
    `[agent memorizing...]` unless presence is `off` or the stretch it ends was the
    world's, not asked for. A checkpoint written is the
    terminal's: a surface heard `[agent compacting...]` as it began. A settlement's own row is
    the terminal's too — a verdict (`— bbc24a refused once`), a lapse (`— bbc24a lapsed: unanswered
    for 24h`), the agent's withdrawal: on a surface the line that gave a verdict says it,
    and a call refused draws no outcome anywhere. The tags, the
    reply hint under a card, the presence words and a failed call's are the harness's own, so they speak the
    org's tongue (config `locale`, language subtag: `es_AR.UTF-8` ⇒ `[agente pregunta] …`;
    unknown or unset ⇒ English) — the model's voice needs no translating, the prefix states
    the locale and it answers in it. What never translates is what is read back or quoted:
    `/y` and `/n` are commands, a tool's detail is API surface, an error is upstream's
    words. Model-facing render (§5 stamps) stays English on purpose. A CC is an ordinary
    outbound event on its service — the dispatchers post it, the platform echo merges into it (§4 echo-dedup).
    One that makes several messages there is a CC for each, every one under the tag, and a
    quote of the line is a quote of the first.
    A **raw** surface (`extra.raw` on its connection) is one whose dispatcher renders a
    crossing itself — a UI the org owns, where a tool call is a card and presence a status
    line. Its CC carries what the event is instead of the tagged line: the event's own
    parts, and on `extra.via` its type, the step that produced it (`turn_id`), its author
    and the surface it came through, and the action it takes. What crosses is the same for
    every surface; only the rendering moves, and the log holds exactly what that
    dispatcher sends.
    Fan-in guards that echo twice, because in an alias conversation an unmerged one reads
    as the principal speaking and cross-broadcasts to the other surfaces, which echo in
    turn: a dispatcher stamps a row `posting_at` before it posts, so an echo can only be a
    post the store shows in flight since before it, and fan-in waits for those alone — none,
    and a person's line copies at once; some, and it lets them land and re-reads, so an early echo the
    backfill absorbs copies nothing (the 小-window, one layer up); and since an inbound
    always carries the platform's id, a CC of the same words, posted and still holding NONE, is
    that post returning unrecognized — the mirror stamps it, absorbing the echo the way the
    dispatcher would have, when a claim never lands (a crash between post and backfill, an
    answer that was lost, an API that returned no id). The words are the text's and the
    captions', compared without their formatting, which a platform hands back in marks of its
    own; a raw surface's copies wear no tag, so there they are compared as they are. A line
    with no words is nobody's echo.
  The alias conversation itself is **invisible to every agent** (policy, §6): the
  copies are its face in the window — nothing to hide from the world render, and `send`
  can't reach it. Every agent, not only its own: the classifier stamps a principal's line
  with THEIR agent id wherever it lands, and xi reads a principal's word anywhere as
  steering (§2) — so a member's DM with another agent's account, left visible there,
  would wake that member's alter-ego on an instruction meant for someone else. **Hidden for
  good**: the log's gate marks each row it takes on a surface (`extra.surface`), the
  member's lines, the copies and the echoes alike, and the law hides a marked row in the
  window and in `search`. So a surface that ends, by a mode, a removal or the roster, gives
  up nothing that was said on it, and what lands there later carries no mark. Where a chat is
  addressed by its other end, a member whose own number is connected sees the same DM from
  their side, a second row on their account: that side is hidden too and steers nothing, so
  one line reaches the mind once. **No backfill**: a surface connected
  mid-conversation starts mid-stream; history is asked of the log (an interface's `tail`
  takes a cursor), never replayed onto a surface. So a member's DM with the shared bot,
  written before their agent runs, reaches that agent from its first line after. A stop is
  no gap, though: at a start the mirror's tail opens at the newest row in the org's own
  rooms, the last thing the run before wrote, so a line that landed after it is copied then,
  and one already copied is not, since its copy is such a row. The mirror is therefore the
  last to end at a stop, once the turns have: it copies what the log holds by then, a turn's
  answer to the surfaces and a line that landed meanwhile to the mind. A copy keeps the time
  its line was written.
  Per-service identification of a mind surface (`aliases()`): **derived where platform structure gives it away, recorded where
  the id is opaque**, every record on the connection under `extra.mirrors` — WA, the
  self-chat is addressed by the connection's own number, so an owned connection IS the
  binding, nothing stored, and a principal's DM with an owned number is addressed by the
  principal's own number, a registry handle; Slack, the self-DM channel is resolved once
  at connect (`conversations.open` on the granting user's own id) and recorded as
  `mirrors.self` on the **grant row**, beside the ownership edge that already names the
  principal — the same "who a wire address IS" semantics as the sender check — and a
  member's DM with the shared bot is recorded by the ingest on the workspace stub
  (`mirrors.dms`, member → channel) the first time that member writes there, since the
  channel id is opaque, as a bridge's ingest records a member's DM with a shared number; the
  member's handle is the key to it, their phone on WhatsApp and Telegram, their email on
  Microsoft, so a handle the roster changes or drops takes the records it vouched for with
  it, and their next line opens the mirror again if the classifier still knows them;
  which member a Slack user is comes from the email on their
  profile (`users.info`, the `users:read.email` scope) scanned against the roster, never
  from a Slack user id; what a Slack user or room is CALLED comes from the same directory
  (`users.info`, `conversations.info`, the profile event, `channel_created` and the rename
  lines pushing changes), a
  display fact the row keeps; Teams, the ingest records both on the owned account's row
  the first time it meets them, read off the chat's members rather than the grant that
  delivered the line, since a chat two connected accounts share reaches both: the chat
  whose only member is the account (`mirrors.self`, by the id the notices carry, so a send
  and its echo are one row), and a oneOnOne chat another member writes in (`mirrors.dms`),
  that member named by their own grant or by the email the chat lists for them, and on a
  shared account at `full` the members' chats alone; a steering
  room is `mirrors.rooms` on a shared account; local, native.
  The agent must never treat any of its principals as a peer/customer.
- **`send` exteriorizes the mind.** The one door from the mind to the world: the mind is
  never a send target, because the voice reaches it as the reply and its surfaces by
  mirroring, not dispatch-by-address. The mind is the session, and from it the agent's own
  name and its principals', and the chats that mirror it on the account the send would ride.
  Everything else is a conversation like any other, whoever is in it: an account's chat with
  itself once the mirror is off it, its own mailbox, a principal's number on an account that
  mirrors nothing there. Enforced, not merely instructed: a `send` at the mind is
  refused with the hint **before the gate sees it**. It has to be before, because a card
  for such a call asks the principal to approve a message they were already going to
  receive — the live log grew both, a self-`send` that invented a conversation under their
  own name and an approval card for another. A call that can land nowhere is not a
  permission question.

### Credentials per service

| | read as principal | speak as principal | plumbing |
|---|---|---|---|
| Slack | `xoxp` per agent | `xoxp` per agent | `xoxb` + `xapp`, one per org |
| Teams | Graph delegated per principal | Graph delegated per principal | one Entra app registration |
| WhatsApp | org number webhook | org number (agent = account owner) | Cloud API creds |

- Slack has no all-seeing token: **the dollhouse is the union of per-principal `xoxp`
  views** (one app, N OAuth grants) — the alter-ego permission model as infrastructure:
  an agent sees exactly what its principal sees.
- Org container holds one plumbing credential per service + one identity credential per
  agent; where identity creds don't exist yet, agents degrade to signed-bot mode.
- **WhatsApp pairing (whatsmeow, unofficial) — the connect walk-through** (2026-08-04):
  linking needs the companion device in hand — scan a QR, or type a pairing code into the
  phone. *Local*: the dev pairs (device in hand, or relaying for the principal) and
  declares the connection the org's or owned (`liquen connect whatsapp [--agent <name>]`); the
  session keys land in the vault (`whatsapp × <number> × owner` — the blob's `session`
  field). *Docker*: credentials ride the DATA VOLUME, never the image (layers leak,
  registries cache); further pairing happens remotely through the agent itself — no
  dedicated UI: the pairing CODE is 8 chars of text and flows through the mind
  conversation; a QR renders in-terminal over SSH. Prefer the code flow remotely.

### The credential model (owner × consumer)

Credentials factor along two orthogonal axes, not one list:

- **Owner / scope** — **org · principal · agent** (whose credential it is / who grants it).
- **Consumer** — **connection · tool** (a channel's ingest/dispatch vs an exec-plane call).

The 3×2 grid, each cell real and distinct:

| | connection | tool |
|---|---|---|
| **org** | org's Slack app / GitHub App install — shared ingress for all agents | company-wide API key (shared search, Jira, a pooled LLM key) |
| **principal** | principal's own channel identity — agent acts **as** them (OAuth) | principal's OAuth to a SaaS used on their behalf (Drive, GitHub-as-user, calendar) |
| **agent** | agent's own bot identity, distinct from any human | agent's own service creds (its DB, its keys) |

- **Identity vs capability.** Principal creds are mostly *identity* (act **as** — attributable,
  hence OAuth: delegated, scoped, revocable, consented). Org/agent creds are mostly
  *capability* (access **to** — attribution matters less). The cut tells you which cells need
  real delegation machinery.
- **Two broker tables: `connections` and `credentials`** (decided 2026-08-04; the
  resource shape settled 2026-08-14). A *connection* is a GRANT the org vouches for:
  `(service, address, agent_id?, credential_key?, extra?)`. **Ownership is the privacy
  switch**: `agent_id` present ⇒ the owner's private account view; absent AND
  org-credentialed (`credential_key` — a bot, an org session) ⇒ the org's shared inbox,
  because that account itself reads as the org; absent WITHOUT a credential ⇒ a
  registration STUB — the gate's admission for a workspace whose only tokens are
  personal, visibility by membership alone (the acl table refines sharedness later;
  until then the row is the config). `credential_key` points at the grant's secret in the vault; `extra` holds
  what the connect flow discovers about the account (the Slack self-DM channel). Two
  teeth make the row load-bearing: **registration gates the log** — publish refuses any
  non-`local` event whose connection has no live row (an unknown account leaks to no
  one, and its events don't even land) — and **deletion is soft** (`deleted_at`),
  closing the GATE only: a cut grant stops ingesting, but identity and visibility over
  the history it already ingested persist — a revocation never empties a running
  session's window. A re-grant upsert REVIVES it, ownership intact. Conversations anchor to a connection
  (`envelope.connection_address`). A *membership* row (open-bsp's
  `conversations_agents`, address-keyed) enrolls an agent in one conversation — the
  Slack-shaped grain, and the local team-chat substrate. A membership is a LIFETIME:
  a live row grants the conversation whole; a channel leave stamps `deleted_at`, and
  the stamped row keeps granting events up to the stamp — the agent keeps what it has
  seen, never the conversation's future (reads and writes alike). A rejoin revives:
  the conversation whole again, Slack's own join-shows-history rule.
  **Slack: the shared bot beside the members' own grants, and every row is a grant.**
  A delivery anchors to the bot's own row `<team>:<bot user>` (ownerless +
  `credential_key: slack:<team>:org` ⇒ the shared inbox, §6) when the bot is among the
  installations that saw it, and otherwise to the bare `<team>` row — a registration
  STUB (gate admission, membership-only), because a delivery is authorized for MANY
  human grants and no single user address can be an event's connection; visibility
  there rides the memberships the deliveries themselves enroll (and each connect flow
  enrolls its principal in the grant-note conversation, so the note reaches them). A DM
  anchors to the stub whoever saw it (§4). Slack sends one event per app and names ONE
  installation, so when it names a member's grant the ingest asks
  `apps.event.authorizations.list` for the rest, on the delivering app's own app-level
  token (`authorizations:read`); a refusal leaves the one named, the stub's
  membership-only view, which no agent of another reads. Human grant rows
  (`<team>:<user>`, owned) are the identity/credential map: a sender classifies by
  point lookup of ITS grant row (→ registry name), and credentials hang off grants
  (`credential_key`: `slack:<team>:<owner>` / `slack:<team>:org` by the connector's
  own convention — dispatch resolves author's grant → team bot → env from exactly the
  envelope's anchor + author). The installations a row was read from survive verbatim in
  `extra.slack.authorizations`. The list is the delivering app's: with two apps in one
  workspace, each delivery knows only its own app's installations, and the row their merge
  makes keeps the anchor it got first.
  *Credentials* is **the vault**: a key:value store in log.db (one substrate; its OWN
  accessor, so a policy-scoped log never carries credential capability into the agent
  plane) — `(key, value, agent_id?, extra)`, `value` the service-shaped secret blob
  (`{token}`, `{app_token}`, `{client_id, client_secret}`, `{api_key}`); it serves
  connections AND tools (a tool config's `credential_key` points into the same vault).
  `put` MERGES `value`/`extra` fields: each door writes the field it holds and never
  clobbers a sibling's. Broker-side by construction: on Postgres, RLS deny-all (the
  agent's substrate tool IS SQL-with-RLS, so co-residence is safe); on SQLite the agent
  has **no SQL client at all** — it reaches the store only through xi's tools, and in
  Docker the files are broker-owned.
  **The vault is sealed at rest when the org names a key** (`deployment.vaultKey`, null
  by default: plaintext, as before). The org has one AES-256-GCM data key of its own,
  kept in the store wrapped (`vault_seal`) by what the knob names: a Cloud KMS key, called
  over REST with the metadata server's token (GKE's workload identity) or the application
  default credentials, or a key file in the WhatsApp bridge's `SEALER_KEY_FILE` format,
  refused when anyone but its owner can read it. KMS is called to wrap the key when it is
  made and to unwrap it once per process that opens the vault; the process holds it as a
  WebCrypto key nothing exports (src/store/seal.ts). Each field of a `value` is sealed on
  its own, bound to its row and its name, and stored marked `sealed:v1:`: a sealed field
  moved to another row or field does not open, and the store still merges a write field
  by field, so two processes writing different fields both land. The first open under a
  key seals every plaintext field in one transaction; from then on no write is plaintext,
  and a plaintext field read back is refused (src/store/sealed.ts). A vault whose key does
  not open — the file gone, wrong or readable by others; KMS down or refusing; a seal
  under another key, or a seal with no key named — never answers in plaintext: it stays
  closed and says why in the run log, every credential refused with that reason, and the
  org runs on; the proxy fronts no grant, a model key is the environment's, and the
  connectors that need a credential fail saying it, and are restarted by the supervisor.
  A closed vault tries again a minute after it failed. `liquen vault unseal` (the org
  stopped) opens every field and drops the seal; `liquen vault rewrap` wraps the same data
  key by the key the knob names now, and changes no value. The sign-ins in flight and the
  OAuth states are not sealed: a device code or a state lives minutes. The key, its IAM
  and the workload identity are the deployment's, never liquen's.
  Connecting is **interactive, dev-shaped** — `gh login` / `claude login` is the pattern
  devs expect (Claude-Code MCP logins likewise): a `liquen connect <service>` flow writes the
  connection row + vault rows.
  **Every sign-in is main's** (`src/connect/signin.ts`), asked for at the terminal or by an
  agent. A CLI door asks over main's socket and says what main streams back; the `connect`
  tool asks from a turn, gated `ask`, and answers at once with the link or the code, the
  outcome arriving later as the call's update, final. Both reach one table: a ticket in
  the vault per sign-in, keyed by service and by who signs in (the account when it is known
  before, else whom the grant is for), so two asks share one sign-in. A link service's
  handler is served by main while one of its tickets is open, and a code service's poll
  runs there, noting on the ticket what a restart needs. A secret a person types (a
  Telegram code, a pasted token) goes on a page main draws behind the link, never through
  a chat or the model. The handler hands the account the
  service vouched for to the ticket before anything is written: a reconnect lands only as
  its account, a grant for another agent only as the handle on their row, and nobody's
  account changes owner. The link carries the ticket's id alone, so whom it binds is the
  ticket's, never the link's. With the `agent` tool beside it, offered only where an
  agent's `tools` names it, one agent provisions another: the agent made with a member's
  email, then a sign-in for it sent to that member.
  **An artifact is a folder an agent publishes for WhatsApp conversations and for its
  principals** (`src/artifacts.ts`, the `publish` tool in `src/exec/publish.ts`), gated
  `ask` as a send is, its card naming each person by name and number, what it shows, and
  what its server reaches. The folder lies below the agent's own or below `shared/`, and
  what it holds says what it is: `public/`, read whole through the session's files port,
  dot-named entries left out, is what it shows; `server.ts` is its server; either one or
  both, a page, an API or an app. A folder is one artifact: publishing it again replaces
  its files, starts its server anew, and keeps its link, `/artifacts/<slug>`, the slug
  made from the title at the first publish. `public/`'s files are copied into the object
  store, each named by its content under the artifact's own id (`artifacts/<id>/<hash>`);
  what the server reads stays in the folder and is never copied. Its row is in the vault
  under `artifact:<slug>`, for `artifacts.days` from the last publish, owned by the agent
  that published it last: its view vouches for every conversation on the list, a group's
  roster is read through it, and the server runs on its ground. The agent's principals are
  always on the list, by the phone the roster holds for each. Any agent that reaches the
  folder publishes it again or takes it down with `cancel`, so an artifact in `shared/` is
  every agent's, and the anchor's `artifacts` section lists the live ones each agent
  reaches. **The server** (`src/artifact-servers.ts`) is `deno run` from the folder with
  what the artifact was published with and no more: its folder to read and write, the
  `hosts` it named, the socket it listens on, the environment the agent's shell is issued
  (the egress proxy fronts its tokens there), inside the agent's bubble when the org runs
  one, its imports mapped to the package's `artifact` module alone. Published `native`, it
  loads the native libraries npm packages ship, which run outside Deno's checks. Main
  starts it at the publish and at boot, again when it ends, and stops it at a `cancel` or
  when its days run out; its lines go to the run's log and to `.artifact.log` beside it.
  Main serves an artifact behind the edge, in two steps. The door, `/artifacts/<slug>`,
  admits a visitor whose login belongs to it: a direct chat's own number, a principal's,
  or a seat on a group's roster as the bridge reads it at that moment. The box,
  `/artifacts/<slug>/<view>/`, opens under a view key that names the visitor's phone,
  signed for that artifact alone: a path that is one of `public/`'s files is served from
  the store, and any other goes to the server on the socket in its folder, a link there
  never followed, with the phone in `liquen-visitor` and the login cookie left out. Every
  answer, the server's too, wears the headers that close it in: it loads only its own
  files (`default-src 'self'`) and runs in an origin of its own (`sandbox` without
  `allow-same-origin`), so it reaches neither other artifacts nor the login. The login is
  a cookie that names a phone, signed with the vault's `artifacts:sign` key. Each direct
  chat's and principal's link carries a token of its own that logs its person in once,
  posted by a button so a previewer that only fetches spends nothing. Anyone else types
  their number: main checks it belongs before anything is sent, DMs a code from the
  account of a conversation that admits it, through the bridge, with no line in the log,
  so no agent ever holds a code, and answers the same whether or not it sent one; a code
  to a principal goes out only from an account not their own, since their own would land
  in the chat with themselves. Where this is weak is `ARTIFACTS.md`.
  **The two Slack doors (`liquen connect slack {app,user}`, `connect/slack/connect.ts`)**: the dashboard's
  "Install to Workspace" button IS an OAuth flow with Slack hosting the redirect, so a
  dev self-serves tokens with zero public surface — `app` is one sitting at the console:
  the CLI prints the manifest prefill link (app creation and app-level tokens have no
  public API; the link is the automation ceiling) and takes what the console shows, the
  OAuth client (`slack:app:<id>`), its signing secret, the xapp socket carrier
  (`slack:socket:<app id>`), and with `--bot`/`--user` the tokens the install issued
  (`slack:<team>:org`, the dev's own leg). `auth.test` resolves the workspace (a token
  string never identifies one) before the map writes. A paste serves whoever is at the
  terminal; `user` serves a member who is not, through main's sign-in door at the org's
  public address (`<edge.publicUrl>/slack/oauth/callback`, which the manifest registers) —
  the ticket names the agent as Google's does, Slack's verified `authed_user.id` is what
  the terminal reports against it, and the grant lands through the same `landSlackUser` a
  paste lands through. Only user scopes are asked there: the bot is the org's, from the install. Facts
  that shaped it: one app × workspace = ONE bot (reinstall rotates the token, never a
  second bot; more bots ⇒ more apps — per-agent apps named after the agent), multiple
  apps coexist under ONE anchor row (per-bot identity lives in the vault, and the
  membership mirror scopes each bot's visibility with no flags); sockets are per-app
  (xapp is app-scoped, N apps = N carriers into the same handler; the same message
  arriving on two sockets merges by `external_id` — the merge key is TEAM-scoped while
  each copy anchors and enrolls its OWN leg first; which leg the merged row keeps, and
  cross-leg visibility of that one row, is the per-surface-delivery-rows open, PROJECT
  6). Each leg is asked for separately (a bot is a deliberate act, not a
  default), and a leg is only readable once **granted** — a carrier token reads nothing.
  (Slack's own install quirks live in PROJECT 5.5, not here.)
  **The grant WRITES the map** (landed 2026-08-06): both doors write the granted LEG —
  an owned connection row plus its one credential (paste: the dev's `<team>:<user>`;
  oauth: the bot anchor when the install grants it, and each consenting principal's own
  leg) — setup is what populates the map, and `deno task status` prints it (vault keys
  and blob field names only, secrets never print). **Use the platform's own types** (the open-bsp lesson: hand-rolled
  API shapes encode assumptions the API never promised — adopting official types surfaced
  real bugs there): oauth types against `@slack/web-api`'s `OauthV2AccessResponse`;
  ingest reads the `@slack/types` `SlackEvent` union and dispatch parses
  `ChatPostMessageResponse` (only the Events API *wrapper* stays hand-rolled — Slack
  ships no type for it; it's Bolt's, not the platform package's).
- **The wire fills the map (landed 2026-08-12 — the Slack messaging half).** Ingest is
  the classifier §3 promised *and* the membership mirror: `channel_type` stamps
  `conversation.kind` (im/mpim → direct); the wire id stays honest in `sender.address`
  and `sender.name` carries nothing of ours (Slack's events send no display name —
  identity resolution is the classifier's, not the envelope's); `member_joined_channel`/
  `member_left_channel` move membership rows when the mover is the leg's own user — a
  leave stamps the membership's `deleted_at` (the lifetime ends; seen history stays
  visible, §6) — and every delivery on an owned leg passively
  enrolls it (the delivery itself proves the leg's user sees the conversation), so
  ordinary traffic converges the map. Dispatch's
  token resolver is per-author now: the author's principal xoxp when the vault holds
  one (the alter-ego leg), else the shared bot — unchanged frontier: the agent never
  knows which. A mirror's crossing speaks as the account its surface is on, so one onto a
  member's DM with the shared bot, or onto a steering room, is the bot's. (Implementation
  status of the mind-alias: PROJECT item 6.)
- **"Lends" ≠ copies the token.** The principal grants a **scoped, revocable OAuth
  credential** held by the **broker** (the §8 credential table on DB, a sidecar on files);
  the agent gets a **capability, not the raw secret** — it never enters the exec context.
  OAuth is exactly "delegate access without the password, with scopes + revocation."
- **Ownership sets the authority ceiling; steering is a different set.** An alter-ego
  acts **as** its owner (the duality) and nobody else. A shared agent acts as the org —
  bounded to org+self creds, **cannot act as anyone** — a hard blast-radius limit, however
  many members steer it. Steering never lends a credential: a member who wants a shared
  agent to speak as them is asking for their own leg, which is their alter-ego's. So no
  context ever holds more than one identity's tokens, and the resolver below never picks
  between people.
- **Existence ≠ selection — a resolver.** When an action needs a credential, a **policy**
  picks which identity applies, keyed by (action/resource, available scopes, desired
  attribution). The design work is the resolver, not the store.
- **The two consumers sit on opposite sides of the security boundary.** **Connection** creds
  are consumed by the connection *process* — broker-side by construction, the agent never
  touches them (safe by default). **Tool** creds are consumed *inside the agent's turn* — the
  execution context, where a generic `bash` sees everything (§9). So "hide it from the agent"
  is entirely the **tool column**, where broker / egress-injection / scoped-ephemeral tokens
  are non-negotiable.
- **The model key is the harness's own, and sits in the vault like the rest.** A provider's
  API key is consumed by main's transport, broker-side like a connection's, and never
  fronted: `liquen connect ai <provider> [--agent <id>]` writes `ai:<provider>` (the org's)
  or `ai:<provider>:<agent>` (spent by that agent alone, before the org's). The transport
  reads it at every call, so a key connected or rotated while the org runs is spent from
  the next call; with none, the environment answers, the org's `.env` in it
  (`ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `ARCHITECT_API_KEY`,
  `OPENROUTER_API_KEY`).
- One **abstract authority model** (*who may act as / access what*), three realizations — Unix
  groups (host), orchestration RBAC (containers), RLS (Postgres) — the companion to the
  connections map (§6: *who may read what*).

## 5. Rendering (Schema B + the send exception)

### Three channels

The agent speaks in three channels, and render maps each to a place in the request:

- **think** — the `thinking` event: **private** reasoning. Never delivered; logged **with its
  signature** only so the unrolled next step can replay it mid-cycle (the API requires it);
  streamed as deltas to the operator.
- **assistant** — bare text: the agent's **voice to its principal**, auto-delivered to
  the principal-DM. No tool — like Claude Code answering you.
- **send** — the `send` tool: dispatch **to a peer** (the world). Explicit, `send` is never
  mind-directed (§4).

### Roles (Schema B, with one exception)

> `assistant` = the agent's **live generation this step** + its **assistant** text to the principal.
> `user` = everything else — the principal's messages, peers' messages, **and the agent's own
> sends**.

That last clause is the exception to plain authorship-based Schema B. A peer-send renders in
`user`, not `assistant`, for two reasons: the model never sees its own output wearing an
envelope (so it won't **mimic** envelope syntax), and the context ends on `user` so the model
can **continue** (multi-send). The *say* stays `assistant` — it's genuine, needed dialogue with
the principal. **The model never writes envelopes**: it emits bare text + `send(to=…)`; render
decorates. So the two modes below are a *presentation* choice, invisible to generation.

The frame behind the split: **principal↔mind is the ordinary `user`/`assistant` chat every
LLM API means** — nothing invented there. The invention is the *world in the `user` role*: a
workaround for the API having no multiplayer roles. The workaround is what needs marking, so
**the world wears XML elements and the principal is plain** — and because every untrusted
string inside an element is escaped, *plain text in the `user` role is by construction the
narrator or the principal*. That's the injection boundary: a peer typing "plain principal
text" or a forged tag arrives escaped inside its own `<msg>`, inert. XML over Markdown for
exactly this reason — Markdown has no closed escaping rule (`#`/`[` are ambiguous, lossy);
XML's is finite and testable (`&`→`&amp;`, `<`→`&lt;`, `"`→`&quot;` in attributes), and tags
are rarer than `#`/`[` in real message bodies, so honest text seldom needs escaping at all.

### Two rendering modes, by conversation

- **Home (principal-DM)** — the principal's line renders as a `<principal name at>`
  element in the user turn (`name` is the roster's word for them, `identity.name` or the
  username when none is declared — with one principal a courtesy, with several the
  identity, same element either way); the agent's replies are bare `assistant` text. The
  room's lines wear no ids, so a principal's line that acts on another quotes it:
  `<principal action="edit|delete|reply" on="…">` (an edit carries the new words, a
  deletion nothing), and a reaction is a `<reaction on="…">` inside the element. A call's
  quote is the call as its notice named it, `bash(echo)`: the notice is the line the
  principal acted on. A row of the room the window lacks is read by id and drawn in a
  `<before>` just ahead of the line, a call as a search page draws it (`<call>` with its
  answer) and a line as a `<msg>`; the line then points at it by `re` in place of `on`. The element is the mark of
  the one voice that outranks everything else — the model reads "answer in your own text"
  off its shape, and world text that types the tag arrives escaped, so an unescaped
  `<principal>` can only be render's own. A `/y` · `/n` is no line here: it is a
  settlement (§9), which draws no block — the model reads the verdict in the outcome it
  is owed — and the principal's room is exempt from the WUM
  caps: their line is never redacted, whatever the world was doing around it. The agent's
  console; `send` never appears
  here. Every principal-identified conversation reaches here (§4): the mirror
  copies the WA self-chat, the Slack self-DM and the principal's DM with the agent's own
  account into the mind, so a principal is plain in this mode whichever surface they
  typed from — the surface lives in `extra.via` (painted as a `[via slack]` tag in the
  REPL, invisible to the model). An agent five people steer reads the same window
  an alter-ego does: one thread, `<principal name>` lines, and the name is the only
  thing that tells them apart.
- **World (peer convos)** — one `<conv service connection address kind name>`
  element per run of a conversation's messages, one `<msg from at>` line each.
  Every non-null `Conversation` field is an attribute, plus the envelope's
  `connection_address`: the element carries the FULL envelope the agent acts on —
  `address` is what `send` targets — bare, exactly as the platform names it (§3) —
  `connection` disambiguates multi-account services, `kind` (§3, stamped at ingest) tells
  a public channel from a DM. A thread's replies are lines of their conversation, each
  wearing `re` at what it answers.
  `name`/`from` are display strings — attacker-controlled, hence attribute-escaped (a
  WhatsApp contact can name themself `Ana" from="matias`). `from` is the wire's word
  and nothing else: the sender's name as the service shows it, their address when it
  shows none — the account's own name on the echo of our own send, since every wire
  names its own side too. **Who, among
  us, is an attribute of its own**, so a name can never forge it: `self` = this agent's
  own voice (a `send`, or its echo — authorship, §3: `turn_id`); `principal` = a principal
  of this agent, whichever device they typed on (the ingest classifier stamps `agent.id`
  from the sender's grant row or handle, §3); `agent` = any other roster member, human
  or their alter-ego alike — one complex, one identity, and the difference is never the
  model's business; `org` = the account itself is the sender and nobody among us is
  stamped on the row — an org-wide account has companion devices, and which member
  held one is a fact the wire never carries, so the org has spoken and no member is
  invented for it (`<msg from="Dra. Acosta" org>`; the same account under `self` is
  `<msg from="Dra. Acosta" self>` — `from` is the wire's, the mark is ours).
  `principal` and `agent` carry the roster's word for the person,
  `identity.name` or the username, the same string `<principal name>` wears, so the
  model can tie the "Matías" in a room to the one steering it; the value is elided when
  it equals `from` (`<msg from="Sol" agent>`), written when the wire calls them
  something else (`<msg from="Sol R." principal="Sol">`). A mark is an identity, never a
  session: which hands of an agent are talking is the conversation's business (a direct
  room's address names its members), and on the local service `from` is the session's address,
  the one word that wire has. A customer's line carries no mark.
  The reply sits with what it answers. A dead delivery carries `status="failed"`, or
  `status="unconfirmed"` when it may have gone out, on a search page, never in the window,
  where a line is drawn once; wire mentions ride a `mentions=` attribute. **Two elements,
  the deviation marked** (§3): `<msg>` carries text — `action="edit"` renders the new
  content, its files among it, `action="delete"` the removed content; `<reaction>` carries
  the glyph — `action="remove"` = un-react. Bare defaults: create and add wear no attribute.
  **References**: every `<msg>` wears an `id`, and a line that answers, reacts to, edits or
  deletes another points at it with `re` — one handle, read and write, since `send` takes
  the same string back (§9). It is derived from the event id, so it names the same message
  in every render; `re="?"` says the referent is outside this window, and only then does a
  delete spell out what it removed. A `<reaction>` spends no id: nothing can point at one.
  Stamps format
  through the org's timezone (org config; stored ts is UTC, §3). Clustering: inbound runs
  are ts-sorted, then partitioned per conversation, groups ordered by their last
  message's ts (the room that just spoke renders nearest the answer point) —
  cross-conversation interleaving is arrival noise, not meaning; within a conversation,
  event time stands. **The WUM cap**: a run of world lines between two turns is one WUM,
  and it weighs at most `compactAt` est. tokens, the checkpoint's own unit. Past that the
  budget is shared equally among the run's rooms, lightest first, so a quiet room goes
  whole and what it leaves unused is split among the louder ones; each room keeps its
  newest lines, and a room whose share buys not even one is left out. What the cap cuts is
  said where it was cut — `… N earlier, not shown` in a room, `— N more messages in M other
  conversations not shown — search to read them —` for the rooms left out — and the
  session's own room is never capped. The cap is a pure function of the run, so an
  answered WUM renders the same bytes forever. **`<before>`**: a room's first drawn
  `<conv>` since the checkpoint opens on its last turns the model has not seen drawn — from
  below the floor, and what an earlier cap left out whole — runs of one side, the account
  or them, at most `BEFORE_TURNS` whole while they fit `BEFORE_LINES`, so a reply reads
  against what it answers. A room drawn in an earlier WUM has its past in view. It spends
  what the cap left unused, one budget with the new lines first: rooms the cap did not cut,
  lightest first, whole turns newest first, so in a flood the past gives way first and the
  run's lines keep the cap's bytes. A line's `re` at anything not drawn — hidden by the
  cap, below the floor, anywhere the log holds it — is pulled into the `<before>` of the
  `<conv>` it stands in, outside the budget, once across the window; one drawn already is
  pointed at, and `re="?"` means only an event that cannot be found. `… N not shown` counts
  the rows between two lines that are not neighbours. xi reads what lies beyond the window
  (`beforePool`) by id below a floor that stands still, back to `BEFORE_HOURS` before the
  checkpoint's own stamp, and render keeps a row by its write-once stamps against that
  moment, so a `<before>` renders the same bytes on every step and in every process: a
  restart changes none of them. A message that IS one part — a lone data part or a bare attachment —
  hoists the envelope onto that part's own element and spends no `<msg>` wrapper. A
  room's change is such a line on every service: `<room>` from whoever made it, its one
  `room` part in one vocabulary for every service (`RoomChange`, types.ts): who joined or
  left and how (`reason`: added · removed · link), who was promoted, the name and the one
  it `was`, topic and description, the room's `state` (created · archived · closed ·
  merged · …), its `settings`, a pin, a `call`, linked rooms, a tracker's labels and
  assignees, and `view` — how the account's own app shows it (archived, muted, read,
  labels), which nobody else in the room sees. A change the connector cannot name rides
  `changed` in the service's words rather than being dropped. Where each comes from:
  - **Slack** says a change twice, as a message subtype and as an event. The subtype is
    the line: the history API replays it, so catch-up reads back a missed one. An event
    with a subtype twin keeps caches, memberships and steering records only. Where Slack
    has no message for a change (creation, deletion, pins, Slack Connect sharing and
    invites, a new channel id, a history rewrite, a new DM, a rejected call) the event is
    the line, keyed on its `event_ts` or on what happens to a room once.
  - **WhatsApp** lines come from the bridge's `rooms` feed: a group's every announced
    change, calls (one line when over; a group call when it starts), a direct chat's
    disappearing timer, a group's picture, and the account's own view from app state
    (archive, mute, pin, read, clear, delete, labels, lock, favorites, blocks), the view
    at linking arriving as backfill. Every line carries the chat's silencing marks as a
    message does, except the line that archives, mutes or lifts either: it is the news of
    the silence, and is drawn. `was` is stamped by the bridge, so a re-posted batch merges.
  - **Telegram** lines come from the same feed of its own bridge: the service messages of a
    room, and the account's own view of its chats.
  - **Teams** reads every system event by its detail type, in its own fields; a
    team-wide event stands in the primary channel, and a deleted channel is also said
    deleted in itself. The account's chats are watched themselves too
    (`notifyOnUserSpecificProperties`): a new chat is its `created` line with everyone in
    it, and the account's hidden and read state are `view` lines.
  - **GitHub**: an issue, pull request or discussion is a room, its title the name and
    `owner/repo#N` the address. The opening is its first message, keyed on that address,
    and an edited body is that message's edit; every other change — lifecycle, labels,
    assignees, reviews, milestone, type and fields, pushes, resolved threads, an answer, a
    transfer, ties to other issues — is a room line.
  - **Mail**: the thread is the room and every change the account's own `view`. The wire
    says it per message, so each poll says a thread once, keyed by the cursor it read
    from. Gmail's history names the labels that moved; Graph's delta names only that a
    message changed, so each mail row keeps how the mailbox last showed it
    (`extra.microsoft.shown`) and a listing says the difference.
- **The address book, and what is still open beside it (outgoing first contact).**
  Everything above serves incoming traffic and replies: the model learns addresses from
  `address=` attributes, and `search` recovers off-window ones. An address the log has
  never seen comes from the service that keeps one — `search from:`, `contact(who:)` and
  `send(to:)` ask the accounts' address books through the same port `contact` writes
  through (§9), so a person saved on the account is reachable before they have ever
  written, and the book stays the service's. One name rule everywhere a name is looked up
  (`store/names.ts`, and the same three lines in the whatsmeow bridge's lookup): case and
  accents folded, every word of the query found in the name in any order — the calendar's
  `VIDAL EDGARDO` is the phone's `Edgardo Vidal`, and where one person must be picked
  the name proper beats a relation's parenthesis (`Isabel (Mamá De Ibañez Marcos)`). A full
  name nobody answers to is a send's error, never first contact with a stranger wearing it
  (landed 2026-09-23). Where `connection` names the account, a name is looked for there
  first: the same one on another account is somebody the call does not mean. A book that
  could not be asked stops a name the log has nobody by, for `send`, `contact` and a room's
  `who` alike, since nobody by that name is no fact while a book has not said so (an agent's
  name, on the roster, is one `send` knows without it, §9); and
  `search` says the same where its page would be empty. It stops no address (`isAddress`: a
  phone number, or one word with an `@` in it), which says who is meant without a book. An
  error speaks of the address books only where there was one to ask. Where a send
  cannot land is refused before the gate, so no card is
  raised for it (`unreachable` in xi.ts): a broadcast the agent receives — nobody answers
  there; a stranger on no account — first contact names the account, since `x@y` may be
  Gmail or Outlook and a number WhatsApp or Teams; and a stranger the wire's `profile` says
  has no account there — approving a send nothing would receive is no judgment at all. `send` resolves `to` among rooms, never a broadcast, so a primary calendar —
  addressed at its account's own email — leaves that string to mail.
  **Open:** a directory that is not an address book — a colleague on a workspace nobody has
  DM'd, a channel the agent was never in. Memberships are not rendered and the model cannot
  mint platform addresses, so what that surface is — a rendered index, a tool over the map
  tables, another leg on the connector — is undecided.

### The window only grows (turns derived, not tracked)

There are **no turns** in nu: it processes whatever is available and holds no turn state; every
step is a fresh `xi → nu → mu` over one flat log window. Render derives turns **from the
window's shape**, and lays every step out as its request held it, so each request is the one
before plus new rows, until a checkpoint moves the floor:

- **Event time wins for the world** — inbound messages render in **`ts`** order, not append
  order: `ts` is real-world event time, `id` is only where the store put it (§3), and a lagged
  webhook or a backfill appends 14:02 after 14:05. Then the run partitions per conversation
  (groups by last-message ts) so each room renders as one element. A run is every voice but
  the model's own in the session's room — the principal's phone-sent lines are lines of
  their rooms, the agent's own sends too — and the harness's narration between them
  (verdicts, late results) is transparent to it: it stands before the WUM, one per turn,
  explaining what the WUM then shows; what ends a run is a
  rendered block of the machine's chain, so it never reorders the machine (tool cycles,
  thinking, the weld) and never rewrites history — a straggler arriving after the agent
  already answered stays put, because the answer breaks the run.
- **A turn** is its opener (the WUM, the principal's lines, the session's news, the anchor),
  its steps, and its closing: the self-authored message *in the session's own conversation*
  whose step (`payload.turn_id`, stamped by nu) emitted no `tool_use`. A principal's cut or
  an error that is no continuation ends one too. A silent closing renders as it was said,
  `<|SILENCE|>`, so every turn ends on an assistant message.
- **The world waits for the closing** (`afterTurns`). A WUM renders once per turn, at its
  opening; between steps a turn reads everything but world lines — the principal's lines
  and verdicts, updates, lapses, alarms. A world line that lands past the turn's first
  step's horizon and before its end renders after that end, in the next turn's WUM, and
  nowhere while the turn is open. A send's own row is such a line: written during its call
  it waits; written by an errand between turns, it opens the next turn's WUM, since a
  send's outcome is quiet and opens no turn of its own.
- **Every step is welded API-faithfully** — `thinking` (replayed verbatim, with signature) +
  text + `tool_use`/`tool_result` pairs (per-use `ref_id` linkage), closing steps' thinking
  included. A thinking block's signature binds everything its request held before it, so
  nothing in the window may re-render: every step records the horizon it read
  (`extra.consumed`, on its first event), so an event that landed while the step's call was
  in flight — older than the step's own events by id, absent from the request that produced
  them — renders after the step, the first request that could carry it, rather than under
  its thinking. A checkpoint replaces the prefix the turns it keeps were signed over, so
  their thinking goes and their tool pairs, which carry no signature, stay; and a
  checkpoint waits for the turn to end for the same reason (Compaction, below). The
  Anthropic transport sets the binding explicitly (`prefix_mismatch_behavior: drop_block`,
  under the controls beta) and logs every block the API reports dropped — each one is an
  edit to a prefix that should not have moved. Such edits come from upgrades: main
  restarting on code that renders an old line anew drops the blocks signed over it, turn
  after turn, until the next checkpoint folds that line in.
- **Reasoning goes back to whoever wrote it.** A signature, or the ciphertext that stands in
  for one, opens only at the provider that made it, and most refuse a request that carries
  another's. An agent's provider is a setting that moves while its log stays, so the seal
  says whose it is (`openai:<ciphertext>`, `transport/signed.ts`) and each request carries its
  provider's own alone. Anthropic's and Google's seals are bare, so a bare one is one of
  theirs, and the two are not told apart. A session that changes
  provider keeps its words and its tool pairs, and loses only the other's thinking.
- **The anchor is an event** (`anchor`), written by nu with a step's first row when its text
  differs from the last the window holds, `now` to the minute: the state the step's request
  ended on. It renders where it was written, as a `mid_conv_system` block, showing the
  sections that moved since the anchor before it (`— none` for one that emptied); the first
  in the window shows whole.
- **The system prefix is an event too** (`prefix`), the anchor's shape: nu writes it with a
  step's first row, whole (the always-docs' bodies by handle, then `On-demand docs`,
  `Programs`, `Environment`), when the live prefix differs from the last the window holds
  since the checkpoint, or none is there yet. The first since the checkpoint is the
  request's `system` until the next one, so a doc edit moves no byte the window was signed
  over. Each later one renders where it was written, in the anchor's block, as the sections
  that changed: `<handle> — edited` and a line diff, `— added` whole, `— removed`. A
  change whose every line the agent's own calls since the prefix before wrote out (a call
  that ran: no error, no refusal, no `pending_approval`) is its head alone, `— edited by
  you` or `— added by you`: the call above it already shows the lines. A doc's heading
  stays out of both the diff and that test, since no call writes it; a memory's figure on
  it rides the head instead (`— edited by you · 97% of 2,200 chars`). One
  written before the checkpoint stands for a prefix the checkpoint replaced, and renders
  nothing. It weighs nothing toward `compactAt`: the system holds it.
- **A line draws no delivery state.** A failure or a withdrawal lands late, and a line is
  drawn once: the session that sent it hears of both by update, and a search page — written
  once, a snapshot of its moment — keeps `status="failed"`, `status="unconfirmed"` and
  `status="withdrawn"`. A room's name on a line is the one it had at or before that row. A
  transient failure (the post never reached the wire, a 5xx, a 429) is the **sweeper's** to
  retry: on the clock's tick it moves the row
  back to `queued` — one UPDATE, a backoff ladder as the WHERE clause, its length the
  ceiling — and the log's update stream hands the row to the dispatcher as one more offer,
  the same offer in whatever process the connector lives. An offer is a `queued` row, and
  a dispatcher opens by reading its service's `queued` rows before it listens: what was
  offered while no process was there to take it — a send made during a restart, a
  re-offer during an outage — waits in the row, not on a stream. Nothing posts but the
  dispatcher, and it never learns a row is a retry. The rungs wait 1m, 5m, 15m, 1h, 4h and
  12h, each from the last failure, so the ladder gives up about seventeen hours after the
  first. A row that has spent every rung stays `failed`, and its sending session is told.
  The rows of one send (`ref_id`) keep their order across it: one whose elder has failed and
  is to be offered again fails with it, and goes once the elder is out or given up.
- The log stays **lossless**; `search` re-fetches what scrolled out. Crashproof for free:
  recovery re-renders the same window and gets the same request.
- Two parts: the **window** (faithful, from the floor) · the **checkpoint** (`summary`) and
  the top-level `system`.
- **Cache breakpoints, every one an hour.** The request only ever grows, so the last
  request's tail — the block before the latest step — is this one's first mark, and this
  one's tail is the next one's: a tool round-trip, and the next turn after a wake, read back
  everything already paid for (0.1× input) and write only the new rows. The hour, because
  the next request is often more than five minutes away; a 2× write on each step's new rows
  buys 0.1× reads across the gaps between wakes. Four marks in all: the tools and the
  instructions (§5 The system prompt), the previous request's tail, this one's, and the
  pinned cut (§5 Compaction). A read lands only
  where an earlier request placed a mark, or within 20 blocks behind one, and a read
  refreshes every entry the request's marks reach; an entry no request reaches dies an hour
  after its last read. A tail that closes on the anchor carries its mark on the text inside
  the `mid_conv_system` block, so the next request reads the anchor back too.
- **A quiet mind keeps its cache.** A lapsed cache is written again whole at 2× input,
  where a read costs a tenth of input or less. So each mind has a keeper: a turn's call
  arms a replay of itself at `max_tokens: 0` 55 minutes after its start, which reads every
  entry the call's marks reach, answers nothing and starts the hour again. Each replay arms
  the next until `warmHours` (eighteen by default) past the start of the session's last
  call: the list prices put a write at 20 to 80 reads, so a run of some twenty replays that
  never meets a turn costs at most one write more than the lapse. The night is the gap it
  pays most across, so the run goes on through `sleepHours`: the morning's first turn reads
  what the evening's last one wrote. A call that answers takes the timer over, and a
  checkpoint arms none, since the next turn renders past it. A call that fails read
  nothing, so the replay armed before it stays armed. A timer stands still while the
  machine is suspended, so an armed keeper beats every minute on the wall clock: a laptop
  that wakes with the hour still running sends the replay within a beat, and a beat that
  lands late says how long the machine slept. A replay due after its hour ran out, as on a
  machine that slept through it, stands down: it would write the cache, not read it. A stopping process
  leaves each mind's owed replay in `data/run/<agent>.keep.json`, and the next boot's
  keeper takes it up, so a restart inside the hour keeps the cache. A named session has
  none: its work ends, and the next brief may be days away. Only an Anthropic transport is
  kept, and a replay is metered as `keepalive`.
- **A miss is said with its cause.** Each call the keeper passes names the session's call
  before it, the run's last carried over in the owed file, and the API answers where the
  two requests diverged: the tools, the system, the messages. The run log hears every call
  that read nothing back or changed its prefix, every ping that stood down past its hour,
  every ping a run left or took up, a run `warmHours` ended, and a sleep a beat found, under
  `[cache] <agent>`. A lapse and a changed
  prefix cost the same write and want opposite fixes, so the line says which it was.

### Media (kept like the rest, until the checkpoint)

`FilePart.uri` is a real URI, and the SCHEME is the whole distinction: `storage://` = an
object the harness keeps, received or sent, `http(s)://` = an external link, passed through untouched — never
downloaded nor uploaded broker-side (`size` is unknowable there, hence nullable). No host
path enters the log. Inbound uris are always kept — ingest downloads BROKER-side with the
connection's credential into the object store (`storage://media/<hash>.<ext>`,
`src/store/storage.ts`, behind one port): files under `data/storage/`, or a bucket over
the S3 API when `deployment.storage` names one (`src/store/s3.ts`: R2, S3, Supabase
Storage; SigV4 with the runtime's crypto, its keys in `.env`). The hash
is the bytes' SHA-256 cut to 32 hex in one namespace for the org, so re-downloads, the
dispatch echo and a file forwarded to three chats converge on one object; the extension
is the bytes' own, sniffed when the wire labels them `application/octet-stream` or with what
is no type at all, since a sender may write anything there. Platform URL + token never cross
the frontier (§9). Outbound uris are kept, local or public: `send` takes
`files: string[]` — paths statted broker-side, links kept as-is (no secret in a public
URL, the frontier rule is untouched). A path is resolved through its links and must land
inside the agent's own ground — its folder (relative paths are from there), `shared/`,
`system/` — before a byte is read, or name a kept object it may read: the same boundary the agent's uid
has, kept by the broker, since the broker reads as itself (`FileScope`, xi's `files`
port; tool-result attachments pass the same check).

**The log guards the store.** Publishing writes each kept uri an event's parts name into
`refs(uri, event_id)`, in the same transaction and from the parts the row stores, so a
re-statement moves them and a dropped echo takes its own. An agent reads an object when
an event it can read references it: a read filtered by `uri` under the agent's law, the
same law every read of its goes through. A reference grants nothing: a draft an agent
publishes may name a kept object only if it can read it already, or if no event
references it yet, which is how its own upload stands (`PublishOptions.reads`, beside the
`check`, inside the writing transaction on both engines). On Postgres the same answer is
the database's: `object_readable(uri)` is the agent's history law over `refs`, and where
the database keeps Supabase's bucket index, the policy on `storage.objects` asks it.
References keep an object: main sweeps the store hourly (`collect`) and lets go of what no
event references once it is a day old, the wait an upload is given for the message it
rides in to land. A row the log's retention expires (§9) drops its references, so the
bytes only expired rows named go at the next sweep.

A `FilePart` renders as its kind's element — `<image name path/>`, `<audio/>`, `<document/>` — the durable
handle (kept: its `storage://` uri; local: the plain path, re-viewable via `aread`/bash;
external: the url).
Inlineable files (images, PDFs) additionally render as REAL API blocks after their element
— local bytes as base64, external links as url-source blocks (the API fetches those
itself) — and stay until the checkpoint, like the rest of the window: turning one into a
marker at a close would rewrite a block mid-history. Two caps keep the base64 sane:
per-file (3MB raw) and a window budget (12MB raw, NEWEST first; url blocks are
budget-free); past it the oldest falls back to its marker, a rewrite accepted as rare.
What inlines is what the bytes show: the loader names the mime from their head, never from
the file's name or its sender's claim, so a file whose head is not an image's or a PDF's
keeps its marker. A file whose head is right and whose body the provider still cannot
read is refused by its place in the request (`messages.N.content.M.pdf.source…`): nu
draws the request again without it, a `<system kind="unreadable">` in its block's place,
and sends it again, and the step's first row names the uri (`extra.unreadable`). That row
is newer than every line carrying the file, so while one is in the window the row is too,
and no later request, think or checkpoint, carries it.
A run of pictures, one sender's back-to-back images in one room, inlines its first three
(`RUN_IMAGES`): the opening shots and their caption say what the run is, and the rest keep
their markers for `aread`. A line with words ends a run, a mark does not, and the count
starts at the run's first picture, so a run spread over two wakes shows the same ones.
The checkpoint weighs the pictures with the rows (`mediaTokens`), so a window heavy with
them reaches `compactAt` sooner, at the API's own rates: an image a token per 28×28 patch,
capped at 4,784 on the high-resolution tier, a PDF page its text and an image of the page.
An image's part carries its pixels (`file.width`, `file.height`), read off its header when
the bytes land: `saveMedia` reads the bytes it stores, `filePartOf` the object it names. A
sticker without them weighs WhatsApp's 512×512, any other image the cap. A part carries no
page count, so a PDF's pages are guessed from its size.

A file the agent sends or a tool attaches is kept the moment it is named (`Files`, §9):
the part names the object, and the path the agent named, relative to its folder, rides
`extra.paths` keyed by uri. The agent keeps rewriting a workspace path (`aread shot.png`
after every fix), and each read is its own object, so two reads of one path keep their own
pictures, a step re-sends exactly what the earlier step sent (the prefix holds, the cache
holds, the evidence holds), and a connector on any host sends what was sent. Every part's
uri IS its bytes, so the loader is memoized.

Dispatch is per-connector capability: Slack uploads kept files via the `files.uploadV2`
flow with the text as the share comment, and external links join the text as lines
(Slack's own idiom — the client unfurls them); WhatsApp (future) passes links natively.

**Audio becomes text by PROCESSOR** (the Messages API has no audio input, and a voice
note's words belong in the log — durable, searchable, cheap). A processor is a broker-side
log listener like the mirror (`processors.ts`, composed by main): connector-neutral
— by the time audio is an event, its origin doesn't matter — and its model is a SHELL
COMMAND from the org catalog (`processors.audio`: bytes on stdin → text on stdout), so the
implementation is swappable without touching the harness; the repo ships
`processors/qwen-asr/` (local Qwen3-ASR, CPU) as one. The transcript is an `action: "add"`
event — a `transcript` text part added to the audio message, `ref_external_id` pointing at
it — so the original row stays sealed, past WUMs stay invariant (§3), and the words render
as a later `<transcript re=…>` line whose wake IS the feature: the agent reads the note
when its words arrive (the instructions say to wait for them). Sender-less and agent-less
(the harness derived it — which is exactly what keeps it off dispatch's outbound predicate
and out of the mirror's absorb guard); render puts the AUDIO's author on the line, since the
words are the only part of the pair that reads as speech and the marker they point at may
be a turn behind or past the WUM caps. `external_id = transcript:<audio external_id>` (the
upsert makes one audio message exactly one transcript), and the same bytes forwarded again
take the words an earlier message that references the object was given (`refs`), so the
model hears them once. The words are capped (`PROCESSOR_TEXT_CAP`, a few KB): a longer
output rides as its head, and the event names the whole as a kept text object
(`storage://media/<hash>.txt`), which it references, so the agent reads on through its
door and the store keeps it while the event stands; the line shows it as `path`. Serial, one note at a time: transcription is CPU-bound and a burst of forwarded notes is
exactly when N model trees must not race each other; concurrency becomes a `processors`
knob if a GPU box ever runs it.

Tool results carry attachments the same way (the model-initiated half of the loop —
Claude Code's Read pattern): `aread` on a bytes file (image/audio/video/PDF) prints a
`[media …]` line plus a `MEDIA_MARK` sentinel; bash peels the mark (the CWD_MARK
pattern) into an `ExecOutcome {output, files}`, xi stamps the paths onto the
tool_result event as FileParts — GENERIC in the log — and render (the Anthropic-shaped
transform) inlines them INSIDE the tool_result content as image/document blocks (the
API allows text · image · document · search_result blocks there), under the same
newest-first budget. So the harness shows what's current, and the model pulls anything
from history back by its marker path. Switching providers touches render, never the
events.

### Batch order (observed before optimized)

Within a batch, render keeps **chronological order** — no priority reordering. Steering
priority is won at *scheduling* (steering is never delayed, §2), not by rewriting the timeline.
*Noted for later:* models weight the **end** of context most, so if principal messages prove
to get lost in busy batches, the fix is ordering groups by class with the **session's own
group last**
(nearest generation) — not first. Observe the model's behavior before reaching for this.

### The system prompt (cacheable prefix)

Built by render from `docs.list()` (§8) as three `---`-ruled sections, one block each.
**Instructions** lead = the bodies of `load:always` docs (system → org → agent), inlined,
each under the `[handle]` that is also the argument reading it takes. **`# On-demand docs`**
= one pointer per doc not inlined, `- [handle] description · keywords: …`, which the agent
pulls via `aread`;
**cron / projections** = always-on. **`# Environment`** closes = the facts config owns, one `##`
listing each. Two lines lead: who the agent is (`self · name · email · phone`, the id being
the word its own `self` mark wears) and where it stands (`home · timezone · locale`).
**`## Principals`** and **`## Agents`** are the roster split by who steers this agent (§4),
each member listed once, in the same `id · name: · email: · phone:` register as the `self:`
line — so the section doubles as the legend for the marks a `<conv>` line wears, and a
message from a declared handle is that member speaking. **`## Connections`** names the
surfaces it speaks through, `service · name · shown (yours|org)`: the connections it owns,
where it speaks as its principal, and the org's credentialed ones, where it speaks as the
org — a stub row is nobody's voice, and the voice is stated on every line because neither
is the quiet default. **`## Processors`**, when the org configured one, says once that media
of the listed kinds is made readable on its own, so the model waits for the `<transcript>`
instead of opening the file. A listing with nothing in it is absent, the way the anchor's
sections are. Harness-authored, so no doc edit can lose any of it, and stable between
grants, so the prefix stays cached. The section order is the model's reading order,
words before the facts they are spent on, and one of the request's four cache marks sits
inside it: after the words people write, before the memories. Those are two blocks the
model reads as one text, and the mark closes the first, so the tools and the instructions
are their own cached region. A checkpoint takes up the memories the agent rewrote since
the last one, and the call after it reads that region back and writes only the rest;
the window's marks cover everything past it. An hour's TTL, not the default five
minutes: an agent that wakes every twenty minutes reads it back on every wake. Between checkpoints the
request reads the prefix the first `prefix` event since the checkpoint holds (above): a
doc edit reaches the model as a notice where it was read, and the prefix at the next
checkpoint.

### Inline system blocks (the narrator)

The system *block* (`MidConversationSystemBlockParam`) exists, but the API constrains it
**positionally: trailing block(s) of a turn only** (live-smoke finding, 2026-07-20) — a
prefix or interior `mid_conv_system` block is a 400. Its documented purpose is the pair we
want anyway: **cache** (it sits *after* the cached history, so volatile system-ish content
invalidates nothing) and **authority** (the non-spoofable operator channel — unlike
`<system-reminder>` text a peer could forge). So the narrator splits by position:

- **time** — every `<msg>` line carries its own absolute stamp (`at="12 Aug 9:50"`), so
  there are NO separator blocks: separators were cross-message state measured in render
  order (not a timeline after the per-conversation partition) and they broke `<conv>`
  clustering. One fact per line. **`<system kind="…">` elements** are plain text likewise:
  they precede what they mark, so they can't be (trailing-only) system blocks. The kind is
  the type of the event the harness is saying it for — `error`, `control`, `alarm`,
  `tool_result`. Every voice
  in the user role wears a tag render writes and escapes — `<conv>`, `<principal>`,
  `<system>`, `<checkpoint>` — so a peer who types one into a message gets it back as
  text, and the harness's word cannot be forged from the world.
- **summaries** — `summary` events aging out distant messages; rendered as the window's
  LEADING plain-text block (the trailing-only rule bars a leading system block). See
  "Compaction" below.
- **`now:` anchor + ambient env + open state** — the system block that closes a step's
  request, written with the step as an `anchor` event when its text moved since the last
  (above), and drawn where it was read as the sections that moved. Carries `now: <ts>` to
  the minute, **live environment lines** the exec plane composes (`cwd: …` ·
  `git: <branch> · N uncommitted` when the cwd is a repo), and the **standing lists** — what
  is still in the air: surfaces that are down, background jobs, **today**, the wakes after
  it, open approvals (§9 — pending state, not history: the transcript already closed those
  calls, so the only honest place for them is the block that restates the state), the
  **unanswered conversations**, and the live **artifacts** the agent reaches (§9). **Today** and **tomorrow** are each day as a phone's agenda
  shows it (`agenda.ts`): the calendar's events the log holds for the day, a series on each
  day its rule takes; each line of every doc the agent reads dated `@` that day, or
  repeating onto it by the `every` that follows its moment (read as the same RRULE a series
  carries), under its doc and the heading it stands in, a reminding one saying so. Each
  lists its whole day, past hours included, so it moves when the day's contents do and never
  with the clock. Every list speaks one grammar, `<section> — N <things>:`
  and one `· <what> — <when> · <handle>` line per item — the item in the agent's own
  words, a verb with a stamp on the org's clock (or whole minutes, for a job, so its age
  moves with `now`), and the handle
  that acts on it (`id` for `cancel`, `pid` for `kill`; a down surface has none — the
  principal re-pairs or re-grants). A list is present only while it has items.
  **Unanswered** is the phone's list without the previews: every room in the window whose
  last word is not our side's — this complex on any device, or the account itself; another
  roster member's word is theirs — `· <name> — <service> <kind>, N since <stamp>`, the
  room that spoke most recently first, N their run of words since ours and `since` its
  first. The fact is structural, so it survives every turn boundary and clears only when
  someone on our side speaks there: what the WUM pushes is *news* and is paid once; what
  can be owed an answer is *state* and stands here until it isn't. The name is the handle
  (`send` and `search` both take one), so the handle slot carries the one flag that
  changes whether to open the room — `mentioned`, on a `group`/`channel` whose run names
  an account of ours (a `direct` is a mention by construction). It flags salience inside a
  read that something else already started; it wakes nothing (§2: the world never pulls
  the agent in without the principal). No bodies: a peer's words wear `<msg>` in the user
  turn or nowhere — this block is the harness's own voice, and a preview here would put
  world words in it. Broadcast rooms cannot be answered (a WA list's replies land in the
  DMs, a calendar has nowhere), so they are never unanswered; reactions, deletes and
  transcripts are marks on a message, not words. Capped (`UNANSWERED_ROOMS`) with the rest
  counted: the block is paid on every request, and a long standing list is furniture.
  **Typing** lists each room in the window someone is writing in (`status.typing`, §3, a
  stamp still fresh and no word of theirs since): `· <name> — <service> <kind>`, and
  `: <writers>` by the names their rows go by unless the only writer is a direct chat's
  other side. It is what the hold in §2 does not reach: a turn another room woke reads it,
  and leaves the room still being written for the next look (`send.md` asks that). The
  anchor is rewritten on any step whose state moved, so a writer starting mid-turn shows
  before the next send.
  A surface is down when its
  connector wrote a state other than `connected` on the row (`extra.state`, stamped
  `<state>_at` when the row moves to it, against the row as stored, so a restart never
  moves the "since"), one word for every connector (`ConnectionState`): `signed_out` (the
  service ended the access: an OAuth refresh refused as `invalid_grant`, an app
  uninstalled, a Slack token revoked, a phone that unlinked the device; the principal
  links it again, and the door's write brings the row back), `unavailable` (the link is
  down while the access stands: a WhatsApp socket dropped, every Slack socket gone two
  minutes), `failing` (the service answers with refusals or errors: a poll three sweeps
  without a read, each poll of the account keeping its own word on the row so it fails
  while any does), `bridge_down` (a bridged connector, WhatsApp's or Telegram's, asks after
  each session every 30s, and three rounds without an answer about one are a bridge not
  there for it, which says nothing of itself; a round it answers writes the bridge's word,
  `signed_out` for a session it does not hold), `suspended` (WhatsApp barred the number for
  a while). A send the service
  refused as signed out (`SignedOut`) marks the account too, and the next one that lands
  marks it back. An owned row's move to `signed_out` also writes one line into its owner's
  mind, `<system kind="signed_out" since="…">google ana@example.com is signed out</system>`,
  which names `connect` only to an agent offered it and waits out sleep hours as the world's
  lines do. It is written before the row moves, under an id made of that sign-out, so one
  that could not be told is found again, and one found twice is one line; a shared row's
  sign-out is the down line alone. Over all of them stands `connector_down`, which no row stores: a running
  connector stamps `extra.heard_at` on its rows every 30s, and a row unstamped for two
  minutes reads as its connector stopped, since the last stamp — the supervisor never
  opens the log and a dead process says nothing, so the silence is the signal. A row its
  door linked (`connected_at`) two minutes ago or more, and never stamped, reads
  `connector down, never heard` since the link: a connector that dies before its first
  beat shows as one that stopped beating does. The silence counts from the harness's own
  start or the machine's last wake at the earliest (`awake.ts`): a suspend stops every
  process at once, the reader included, so a beat it slept through is no beat missed.
  `connector_down` outranks the row's own word, which nobody is there to keep true. Next
  comes the path a pushed service dials (GitHub's webhooks, Graph's Teams notifications):
  its connector fetches its own public ingest each beat, on a connection of its own each
  time, so one the network dropped under it never wedges the next, and three misses in a
  row put `tunnel_down` on its rows, or `edge_down` when this machine's edge does not
  answer either (`extra.inbound`, stamped `inbound_at`); the first answer takes it off.
  It sits beside
  the row's word rather than in it, since it says nothing of the account. Its line is
  `· <name> — <service>, <state> since <stamp>`: every item in the block is named the
  same way, by the name the service shows and by the address only when there is none. Better than Claude Code's session-start env snapshot: we re-render
  every step, so it's *fresh*, not stale — and cache-free, since this block is already the
  only volatile one. Self-scoping: git appears only in a repo, jobs only when some run — so
  a conversational delegate sees a clean `cwd`+`now`, a coding/task agent sees the full set.
  The background-jobs line is also the agent's **handle** on what it left running: each job
  carries its **pid** (`kill <pid>` the leader, `kill -<pid>` the tree) — a kill handle the
  agent otherwise lacks, since every command runs in a fresh shell so bash job control
  (`jobs`/`fg`/`%1`) can't reach a job from a prior call. The `Job` keeps the *full* command
  (a UI/control-client shows it whole); the line clips it, and under it stands the last
  line the job printed into the pipe the harness reads (its **glance**). This is the
  passive-visibility half; the active half is the **updates** on the call that started
  it (§9, §10): the lines it was asked to wake on, and its end — events published into
  the log that *wake* the agent (Claude Code's completion callback and Monitor, done the
  liquen way: the log is the continuation engine, so an update just pokes).
  **Deployment-specific** (the env note): composed by the exec plane, so on **Docker** it's the one persistent container env; on **Postgres+edge**
  there is no persistent bash env (functions are remote and ephemeral, possibly several),
  so the ambient lines are absent — `ports.ambient` is simply unset there.
- **Future (with compaction/memories):** split the docs cascade by volatility — stable
  identity/instructions stay in top-level `system` under the cache breakpoint; the
  volatile tail (memory index, mode flags) moves into the trailing system block, so a
  memory write never invalidates the system cache.

### Compaction (v0 — the checkpoint layer; from the pi / Agent-SDK study)

The window keeps every turn as its requests held it — tool pairs and thinking included, as in
pi and Claude Code — so it only grows, and the one layer that bounds it is pi's **checkpoint
layer**:

- **The `summary` event** = pi's `CompactionEntry` in log clothes: agent-authored,
  `payload.covers: [fromId, toId]`, appended like everything else. The log stays append-only;
  compaction is just another event.
- **Trigger — the idle gap after a turn, and the checkpoint IS a turn.** `decide` has a
  fourth verdict, `compact`: nothing is owed — the turn just closed, or the error or cancel
  that ended it is the last row — and the **visible** (summary-applied) window exceeds
  `compactAt` (default 50K est. tokens, chars/4 over the RAW events plus the pictures the
  window inlines — above the prompt they render to, since the estimate counts ids and
  envelopes; our checkpoint is non-destructive, the log keeps everything and
  `search` reads it back). The closing's own insert is that look (the self-poke, §2), so
  the checkpoint runs the moment the turn ends, in the gap: **one model call over the
  window, no tool called**, leaving about `keepRecent` (~20K) uncovered, its
  summary committed as the batch (publishAndRelease). Its insert wakes the next look —
  `summary` is the one self-authored non-message that passes `relevant` (§2) — which finds
  the visible window light and idles, or thinks over the record when the input a dead
  turn was answering is still owed. This keeps the invariant *one invocation = at most one
  model call* (edge wall-clocks). The window is measured VISIBLE: the read starts at the
  floor's covered end, so an older checkpoint the floor folded in can still be in it, and
  only the latest one counts.
  **Never while a turn runs, and never in front of input.** A thinking block's signature
  binds everything its request held before it, and a summary lands at the head of the
  window: written while a turn runs — even over closed history only — it sits under every
  block the turn replays, and the API drops them all, on every step to the turn's end
  (measured 2026-09-26: nine blocks a request, for the last hundred seconds of a five-minute
  turn). So the span is null while the trailing chain is live, and `compactAt` is a soft
  budget: a window over it waits for the turn to end — until the turn **runs away**, its
  window more than `RUNAWAY` (10) times `compactAt` with its last step whole. Then the
  checkpoint is written inside the turn, cut at a step's end below any line the turn has
  not read, and the record carries `running`: the turn's steps it leaves render behind it
  as narration, as a dead turn's do (below), and the steps after it are signed over the
  new prefix, so no block is dropped. And the
  verdict comes after every other derivation — pending calls, a continuation, an unclosed
  chain, unanswered news — so input never waits behind a checkpoint: a wish arriving over a
  heavy window is answered first, and the gap after that answer compacts. The one hard
  ceiling is the API's own: a request refused as too long ("prompt is too long", the error
  as the last row) makes the next look `compact` whatever the estimate says — the estimate
  is chars/4 and blind to inlined media, the API's count is the one that binds. The
  refusal wakes its session at once, so the agent recovers while idle and the next input
  finds the window already shrunk. The cut falls at the end of a turn — after its
  closing's last row, the error that killed it, or the cancel and what the cut turn still
  wrote — so every turn a span touches is in it whole: a summarizer reading half a turn
  reads it as in flight, and records as open what the kept half settled. A dead turn (an
  error or a cancel as its last row) is the exception: nothing continues it, so the cut
  may also fall at the end of any of its steps, and it leaves `keepRecent` like any
  window. A turn refused for size is that case: what pushed it over the ceiling is its
  newest results, which the tail keeps, so the checkpoint's first try fits where the think
  did not. The steps the cut leaves render behind the record as narration, a
  `<system kind="tool_result">` line a call: their thinking was bound to the prefix the
  checkpoint replaced, and a dead turn never closed, so its last call would otherwise go
  out open without the thinking both wires want beside it. A dead turn the tail holds
  whole, one refused under the estimate, is covered whole. **The cut is pinned**: a pin is the first turn end past each
  multiple of `compactAt − keepRecent`, so it stands still while the window grows, and the
  cut is the latest pin the window's weight has reached — the first until the window
  outgrows `compactAt` by a whole span, the next after that — so a checkpoint due at
  `compactAt` leaves about `keepRecent`, and one that waited long leaves no more. Every
  think marks the cut with the fourth breakpoint, which keeps its entry warm for the
  checkpoint's read. Within that, the cut falls where no tool step straddles it — pi's
  never-cut-a-tool-result rule, structurally: a step (the events sharing a call's
  `turn_id`) replays as one API turn, and stays whole on either side of the cut — and never
  after unanswered input a closing left unconsumed: a world message is INPUT, and a
  checkpoint is a record, not an answer. The
  window the checkpoint works from carries a dead turn's tool calls, their outcomes and
  the error that ended it for the same reason — inside a loop they ARE the content.
  A checkpoint that cannot be written is an error event, not a record — the model wrote it
  badly (cut at the output cap or at the end of the context window, empty, or a tool call
  in its place), the API refused the request, too long or carrying what it cannot read, or
  the call never completed. The
  turn ends on it, unstamped: the window stays uncovered whichever it was, and a turn taken
  over it would cost more and say less. **Three tries**: a call that answered without a
  record, or that the API refused (a 4xx, the request's own fault: its size, or a document
  it cannot read), is a try (`attempt` on the error, counted since the floor) and wakes its
  session at once. The first try is the window as the thinks read it,
  which keeps the cache; the second is the window **lean**, at low effort, with the tools
  offered and none callable (no thinking, each call and its outcome one `<system
  kind="tool_result">` line clipped at 500 characters a side; words, the world's lines,
  media and the previous checkpoint as always); the third makes no call: the record is the
  previous one and a line saying what the span holds and from when, which the tag's
  `before` closes for `search`. So the floor moves within three looks whatever the window,
  and the agent is idle again. A call that never completed (weather, past nu's retries)
  cost nothing and is no try: it is made again as a think is, after its wait (§2). The output
  cap is half the span a record replaces, `(compactAt − keepRecent) / 2`, under the agent's
  own `maxTokens`, so a record that lands leaves the window well under `compactAt`.
- **Unload: the facts go to docs before the gist goes to the record.** A checkpoint keeps
  the gist; what a span taught as fact (who someone is, what they prefer, what was
  promised) belongs in a doc, as `70-memory` says, and the turn that writes it is the
  **unload** (`unload.ts`). `decide`'s fifth verdict, `unload`, spends the gap on a notice
  rather than a model call: an `alarm` the harness raises with
  `extra.unload: {since, through}`, rendered `<system kind="unload" since="…">`. Its text
  is what to tidy while the docs are open (`tidying`): each memory of the agent's scope or
  the shared one past its size, and each entry whose end has passed (a done item, a dated
  line whose last day is over, a grounding range that closed), by its doc and its opening
  words, ten quoted and the rest counted per doc. It is read when the notice is raised and
  stored with it, so the line never changes under the cache. It wakes
  like any alarm, and the turn it opens is an ordinary think: it reads the window, writes
  its docs, tidies what the notice names and closes on `<|SILENCE|>`. The instruction stands in the prefix from the
  start and the notice is a stored row, so neither is a tail of its own, and the writes
  stand in the window whether a checkpoint follows or not. Its **cursor** is the `through`
  of the latest notice a closing answered; one whose turn failed or was cut moves
  nothing. An unload is owed when the checkpoint about to run would fold away a line
  someone else wrote past the cursor. The gap asks for it before the checkpoint, so the
  next look, past the unload's turn, compacts. An
  unload's turn answers nobody, so it runs only while no news waits, and a checkpoint that
  would fold an unread line waits with it, until the digest answers what was waiting. A
  line that reaches the unload's turn while it runs is read and not answered: its closing
  answers through the notice alone (`answeredThrough`), so the line is still news, and no
  checkpoint folds it. A window the API refused takes neither wait: it compacts.
- **One call, attempted one way.** nu owns the retry ladder and the stream, and hands
  compaction a *step-caller* rather than the transport: the checkpoint is retried over
  weather exactly as a think is (`RETRY_DELAYS_MS`, stopping the moment a cancel lands),
  streams to the same place, and is metered as the same kind of fact. The spend row carries
  `kind` — `think` or `checkpoint` — beside its `turn_id`, so what maintenance costs is a
  query rather than an inference from the shape of the numbers.
- **The record streams, as its own kind.** `checkpoint` is a delta kind beside `text` and
  `thinking`: a checkpoint is neither the model reasoning nor the model answering, and a
  surface can only fold away what it can name. Every kind reaches every tailer whole
  (§9) — what to show and what to keep folded is the client's call, and the `summary` event
  itself gives even a folded surface one line saying the window was checkpointed.
- **The prompt is a FILE** — `system/compaction.md` (seeded): readable and
  editable like any instruction, never hidden in code, and its only source. It carries no
  frontmatter, so it is never indexed: the harness sends it as itself, and reads it by
  name; a doc that is gone is a checkpoint that cannot be written, on the error path a cut
  or empty one already takes. One unified instruction covers first-checkpoint and fold
  (it branches on the `<checkpoint>` block itself, so the code doesn't).
- **The request is the think's.** The checkpoint call carries the think's tools with no
  call wanted (`abstain`): on Anthropic's wire and OpenAI's that is `tool_choice: none`,
  which keeps the tools in the prompt; everywhere else `none` takes them out of it, so there
  they ride with no choice, as the think's do, and a call in place of the record is a try. A
  span cut inside
  a running turn, mid-loop where a call is the likelier answer, forbids it outright
  (`none`), as the lean try does. Then the
  system prefix the think reads — instructions, memories, environment — and the window as
  render laid it out for the thinks, through the cut and no further, closing on the
  instruction: the position is the boundary, with no anchor and nothing past the cut. The
  model sees what already stands in the agent's prompt and leaves it out of the record, and
  it reads the conversation in the form it works from. And the request reads its span from
  the cache: the tools, the system, then the window through the cut, all byte-identical to
  the thinks' and marked at the cut by each of them, so only the instruction is written.
  That is Anthropic's cache (`CacheKind` `marked`). The others' implicit one reads back only
  as far as an earlier request ran, give or take its last couple of thousand tokens, and no
  think ends at the cut; so there the first try carries the window **whole**, as the last
  think read it — its anchor included, drawn where it was read — and closes on the same
  instruction. The record still stands for the span, and says how far it read
  (`through`, below). The lean try, a span cut inside a running turn (whose `none` takes
  the tools out anyway) and a window the API refused keep the cut. After the agent's own words the instruction is a user turn of `<system
  kind="checkpoint">` text, since the API takes a `mid_conv_system` block only after other
  content in a user turn; after a user turn (an error, a cancel) it is that block. After a
  failed try the window goes lean (above).
- **Prompt shape** = open ends, not a record: what is still open (each by the name and
  address the window shows, whose move it is, with the figures that move needs) · what a
  principal said here that the prefix does not already say. Closed threads, standing facts
  of the org, threads that only wait on the other side and did not move, and second
  mentions of anyone stay out — the log keeps all of it and `search` reads it back. A
  heading with nothing under it is left out, and names, addresses, paths and figures are
  kept verbatim. **Iterative merge**: a later
  compaction folds the previous summary in (the `<checkpoint>` block the window opens on,
  + new span → merged);
  `covers` chains from the previous summary's start, so survivors get re-covered (pi's
  rule); `covers[1]` is the newest event folded in, so the range is always ordered.
- **Render**: drop everything with `id ≤ covers[1]` of the latest summary and every earlier
  summary (each is folded into the next); the summary body renders as the leading
  `<checkpoint before="<id>">` block, escaped like any world body — its text is a
  transcript's worth of peers' words, and a mark typed by one of them stays text. `before`
  names the first row past `covers[1]` (the checkpoint's own row at the latest), and
  `search` takes a line's id as a bound, strict, so `search before=<id>` reads back exactly
  what the checkpoint covers. A record written from the whole window adds `through="<id>"`,
  the last row its request held: the rows from `before` through it still show below, and
  what the record says of them is the same news.
- **Later**: the API's server-side compaction block (beta) could ride inside a summary
  event if we ever want it — noted, not planned.

### render is pure

`render({ events, docs, session, now }) → { system, messages }`. No I/O — nu resolves the
log window, docs, and tool set and feeds them. Output uses `@anthropic-ai/sdk` message /
content-block / system-block types, so it feeds `mu` untranslated. That shape is the
harness's request vocabulary, by decision: a provider whose wire differs adapts to it in
its transport (`transport/`), and `stop_reason`, usage and content come back in the same
vocabulary — nothing above the transport knows which provider answered.

### Three wires, five providers

An agent's `provider` names who answers it; the wire under it is one of three APIs, each
spoken by its maker's own SDK:

| provider | API | models |
| --- | --- | --- |
| `anthropic` | Messages | Claude |
| `google` | Interactions | `gemini-*` |
| `openai` | Responses | `gpt-*`, `o*` |
| `architect` | Responses | the exchange's own names, many makers' |
| `openrouter` | Messages | `<maker>/<model>`, many makers' |

Every call is **stateless**: the request carries the whole window and the provider is told
to keep nothing (`store: false` where there is something to tell), since the log is the only
record of a conversation (§3). What a provider would remember comes back sealed inside the
answer and is replayed from the log.

Two providers on one wire still differ, and the difference is data beside the edge, not a
branch inside the translation (`Dialect`, `transport/responses.ts`): whether a message says
if it is a remark on the way or the answer, whether `none` takes the tools out of the
prompt, whether a document is fetched by its URL, whether reasoning travels in the clear.
OpenRouter takes render's request nearly as it stands; its edge turns a `mid_conv_system`
block into a `system` message of its own.

## 6. Contexts

- **The conversation** = an envelope filter over the flat log (wire + internal events
  interleave; `visibility` keeps internals off the wire). `send` targets a conversation.
- **Logical views** = read-only queries over the log ("today's refund mentions"), pulled
  via `search`, permission-scoped (the cross-peer visibility surface).
- A thread is part of its conversation: its replies render among the channel's lines,
  each `re` its root (§3). (The agent wakes on everything it can read; no per-conversation wake-rule — §2.)

### `search` (the read half of `send`) — Slack-search semantics

`send` writes to `(service, connection, conversation)`; **`search` reads by the same
coordinates + text + time + sender** (Slack search: `in:`/`from:`/`before:` + FTS).
Returns **messages only** (never tool/permission noise), and returns them **as the window
would print them** — `renderHits`, a string, not a record: `<conn>` per account (named as the
window names it), `<conv>` per room (rooms ordered by their latest hit, so the freshest ends
nearest the model), and inside them the same `msgLine` the window draws — the same short
`id`, the same author attribute (`self` · `principal="…"` · `agent="…"` · `org` ·
`external="…" address="…"`, from the roster and the classifier's stamp, never a wire name),
a lone attachment hoisted onto its `<image>`/`<document>` element, a reply's `re` pointing at
a hit on the same page (`?` beyond it), and every stamp with its year, since a search reaches
where a bare `16 Sep` is ambiguous. A path read in a result works in bash. Nothing in a page
is new to a model that reads its window; that is the point. A mirror copy (`extra.via`) is
never a hit — its original is a row and matches on its own, so no sentence is shown twice.
A page is the most recent `limit` matches (5 when unset, 20 at most), and of those as many
as fit 16KB of lines (`SEARCH_PAGE_BYTES`), the oldest going first: a match is its whole
line, and one line can be a long mail. A wide search tells where something was said, and
each of those conversations is read with a call of its own, `in` it. When older matches were cut, a closing
harness line says so and names the moment the next call passes as `before` (strict, so a
shared instant at the cut moves whole to the next page). No filter is required: `in` with a
time bound and no `text` reads a stretch of a conversation as it happened. **`around: n`**
reads the `n` lines either side of every match in its own room (under no filter but the
port's law and the mirror rule — context is what was said there, whatever the search was
for): each match wears the bare `match` attribute after its stamp, stretches that share a
row are one, and a `… lines between, not shown` line stands where two do not meet — the
window's own elision voice. The neighbours are read by the log's own order (`beforeId` /
`afterId`, strict on the unique id), not by the clock: a burst stamped on the hit's second
would be neither before nor after it by time, and would vanish with nothing on the page to
say so. Capped at ten a side: context is for reading an exchange, and paging a room is `in`
with a time bound.

- **Push-default / pull-escape**: nu pushes the agent its recent window at buildContext;
  `search` is the escape hatch to reach beyond — older history, other *public*
  conversations, cross-conversation lookup.
- **Filters are exact, over addresses; a NAME is how you find one.** The model points with
  the handle it was shown, and what a render shows is a name — so `in`/`from` accept either
  and resolve a name against the names rows carry (`sender_name` / `conversation_name`,
  denormalized at ingest: a DM is named by its peer, a group by its subject). Results hand
  the `address` back, which is what `in` and `send(to:)` take. Ambiguity splits by
  direction, the same rule as `re`: a **read widens** across namesakes (two Anas cost a
  longer result), a **write refuses** (irreversible, so the model re-reads). A name nobody
  wears is an error, never an empty result — "I don't know who that is" and "they never
  said that" are different answers. An ADDRESS is spelled as `send` spells it (a phone's
  digits) and is a conversation whether or not anything was said there; one with no line in
  or from it and no book entry at it is asked of its wire instead (`ContactPort.profile`,
  every account whose wire takes that shape, narrowed by `connection`), and the page is the
  answer: a `<profile address exists name?>` per account under its `<conn>`, or a harness
  line for a wire that could not be asked. So an unknown number reads as who it reaches,
  not as "nothing matched".
- **The connections map** (landed 2026-08-05; sessions 2026-09-01): `policyFor(session)`
  derives the §6 Policy from the two tables — THE three-branch predicate, one law for
  readable and writable alike, written as the SQL boolean it is (`Law`: an expression over
  an event's columns joined to `memberships`, `connections` and the roster views, with
  named bindings for the agent and the session) and evaluated by the store in every
  statement it touches. The MEMBER is the (agent, session) pair:
  `member(service, connection, conversation, agent, session, ts)` (branch 3: Slack
  channel/DM · local team chat · **a session's own room is a one-member conversation** —
  its privacy is plain membership, no special case; the registry seeds
  `(local, agent, mind@<name>, <name>, mind)`; the event's `ts` rides in so a LEFT
  membership keeps granting what the agent has seen, §4). Branches 1–2 are CONNECTION
  grants, and a connection's traffic belongs to ONE of the agent's sessions — the ROUTED
  one (`routedSession`, today: the mind; the same single decision defaults a wire-filled
  membership's session and reads an unstamped echo row's authorship):
  ∨ routed here AND connection ownerless AND org-credentialed (branch 1: the org's — the
  bot or shared account IS the shared inbox) ∨ routed here AND `connection.agent_id → agent`
  (branch 2: owned ⇒ private) — all under one guard: an agent's own **mind-alias conversation is invisible
  to it** (§4 self-talk: the mirror's copies are its face in the window; the same
  predicate on the write side is what keeps the mind out of `send`'s reach).
  **Ownership is the privacy switch**; an ownerless row WITHOUT an org
  credential is a registration stub — like no row at all (the local service),
  membership is the only door; a soft-deleted grant KEEPS its visibility (revocation
  closes the publish gate, never a session's window) — and the write side is harder
  still: publish REFUSES any non-local event whose connection isn't registered live
  (§4, the gate). The law joins the live tables — like the Postgres RLS join it
  emulates: a mid-run bind is visible on the next event, no reload, no restart. Who steers
  whom is derived the same way, as views the law reads (`speaks` · `principals` ·
  `aliases`, `store/roster.ts`): the connections an agent speaks through, its principals,
  and the mind surfaces — an owned account's self-conversation, the one principal's DM with
  an account, a steering room — beside the mark the gate left on what was said on one (§4). Applied to folder-declared agents; explicit `principals` (tests) stay
  allow-all unless they pass their own.
  **How far an agent reaches is a setting, `reach`**, read by the law off `config` on every
  event, its own value over the org's. At `org`, which nobody has to say, an agent is a
  colleague: branch 1 gives it the org's shared accounts, and it is in rooms with other
  agents. At `own` the conversations it reads and writes are its principal's alone: branch 1
  and the public channels are closed to it, and of the local rooms it is in the ones its own
  sessions spell, alone. The memberships a wire records stay, because the principal is in those
  rooms themselves. One law covers reading, waking, `search`, `send` and `cancel`, and the rows
  say the same where a sentence is owed first (`holds`, `closedTo`): the accounts it speaks
  through are the ones it owns, and a `send` to another agent is refused before anybody is
  asked. **Talking takes two at `org`**: no agent writes to one at `own` either, since it
  would not hear; a room that already has one goes on without it. What reaches a mind through
  the mirror is not affected: a member's DM with the shared bot and a room a connector routes
  to the agent are its own; a Slack channel that wears its name is not (§4). What an agent
  wrote while it reached further, its checkpoints and its docs, is its own writing and stays.
  The setting is about conversations alone. The docs in `shared/` are every agent's to read
  and write at either value, and so are the org's tokens, which every agent's shell fronts:
  what an agent at `own` puts in `shared/`, the others read.
  **The history is the agent's** (`historyFor(agent, map)`): the same three branches keyed
  on the AGENT — a room any of its sessions is enrolled in, its connections whatever
  session their traffic routes to, the alias rule as ever — read-only, and it is what
  `search` reads from any session (`XiPorts.history`). The window is a session's context;
  the log is the agent's memory (§7): a named session's view stays its own rooms, so its
  prompt holds only its work, while its `search` reaches what the mind reads, the mind's
  own room included.
  **Local is a team chat**: a local conversation is visible iff you're a member, and
  `send` is what opens rooms. Its `to` takes one recipient or a `,`-separated list of
  them, each resolved as one would be — an agent's id, a session address, or the name
  the roster gives an agent, when no person goes by it too (§8). A list of agents
  unnamed is a DIRECT room: the sorted
  members joined by `,`, the sender always among them, up to 8 besides — Slack's group
  DM size, one rule on every service — so a copy of the address in any order lands in
  the same room and nobody can write themselves into a room they are not in. Named by
  `subject`, the list opens a room of its own with a minted address: `ops` a private
  GROUP, `#ops` a public CHANNEL; the name is unique per org and the `conversations`
  table holds it, so it may change while every row keyed on the address stays put. A
  name that exists with these very members is that room; with others, the send is
  refused and names the address. Every member is enrolled, and enrollment is the whole of
  waking and writing — a channel's history is every agent's to `search`, its window,
  wake and writes stay its members'. `send` never manages a room: who joins, who leaves
  and what it is called after are the `conversation` tool's — `show` (one's rooms and the
  public channels, or a room's members), `join` (a channel), `leave`, `add`, `remove` and
  `rename`. Any member may act, a rename keeps the kind, the last one out closes the room
  (its name freed, its rows kept; its leave says `closed`), and every change is said in
  the room as the agent's own line, so the member just added reads it where it happened.
  The line wakes nobody: what the adder says next does. A direct room is its
  members and takes no change. A wire's rooms are the wire's, reached through its rooms
  port (§9): `send` to a list of people there, or to one with a `subject` that names the
  room, opens one on the account, through the port. A room there that has the name and the
  people already takes the send instead, and the name with other people in it refuses it, as a
  local one does. The port opens last, once nothing else of the send can be refused,
  and the same verbs change it through the same port, as the agent on that account —
  nothing is said here, the wire says it. A wire with no port keeps its rooms.
  (The Slack membership mirror, landed 2026-08-12, fills the same rows from the wire —
  §4 "the wire fills the map".)
- **Privacy = a property of the conversation**: `public` (org-readable) | `private`
  (participants + owning agent). Slack native (public channel / DM); WhatsApp by
  **connection ownership** (ownerless org inbox = public; personal book = private);
  **principal-DM always private**. `search` returns all `public` + `private` where the
  agent participates — enforced as an **RLS predicate**, the cross-peer visibility guard.
- Agent-role log RLS: **SELECT + INSERT, no UPDATE/DELETE** (readable & appendable, not
  editable; edits/status-backfills via elevated RPC).
- **The seam exists in code** (`policy.ts`): `scoped(log, {using, check})` — the law
  applied where Postgres would, by the engine (USING in the read's WHERE, before LIMIT ·
  WITH CHECK inside the writing transaction, all-or-nothing · the tail's scan filtered at
  source). A test's hand-written scope is a law too, so every scope runs the engine's
  path. Main lifts the policy off the principal entry, so xi never sees it — locally the
  scope is a wrapper, on Postgres a credential.
- Dedicated control tools reduce to **`send` + `search`**; everything else is substrate
  CRUD (docs via SQL/RLS) or runtime-owned.

## 7. Sessions: many per agent, one identity

- **An agent runs MANY sessions**, each a long-running conversation of its own —
  `mind@<agent>` the default, `build@<agent>` a sibling — over ONE identity: one home,
  one docs cascade, one memory, one exec ground, one permission table, one registry row.
  A session's runtime identity is the `(agent_id, session_id)` pair (`session_id` holds
  the bare name; bare names collide across agents, so every authorship comparison takes
  the pair); its address is the pair's spelling.
- **The MIND is not a special shape** — the same machine, distinguished by ONE thing: it
  is the session world traffic is ROUTED to (`routedSession`, §6). It holds the
  principal-DM + all peer conversations, cross-labeled by envelope: *one coherent mind*
  with general workspace knowledge **and** in-context answers — a human-like alter-ego
  (one mind per principal, not a fragmented tree). Named sessions hold only the rooms
  they are ENROLLED in — their own room and the rooms they are a member of — which
  is the whole enforcement (§6 memberships on the pair). That is the window and the
  writes; the past is the agent's, one for all its sessions — `search` from any of them
  reads the agent's history (§6), the mind's room and the world routed to it included.
- **Sessions reach each other the way two agents do**: a direct room both are in (the
  sorted session addresses joined by `,`), so agent-to-agent contact is a case of one rule. No
  tree, no spawn, no inter-session message-passing beyond `send(→envelope)`.
- **Per session: the turn lock, the window, compaction.** The lease is
  `turn-<session address>`, so siblings run concurrently; the window is the session's
  scoped view; a checkpoint covers one session's transcript.
- **Reactive + coalesced, no cursor.** The event log *is* the queue; every readable event
  pokes an xi invocation, coalescing (the turn lock + the closing message's self-poke) →
  one turn per burst. The MIND keeps the attention ladder (§2: summons · engaged · the
  digest · the night); a NAMED session is purely reactive — only its own rooms reach it,
  so every piece of news is addressed to it, and no digest or sleep applies. main keeps
  no session registry: the trigger's own address names the session to invoke, a runner is
  built on first contact (born when first named — its own room enrolled then), and at
  boot every enrolled pair gets the same backlog look the mind does.
- **No processing cursor** (we're push-based, not polling — cabra-bot needed
  `last_checked_ts` only to *fetch* from Slack). **Context = a bounded query**: the
  session's relevant envelopes, from the last `summary` forward, up to a limit — the
  model responds to whatever's **unanswered** in that window (a peer message with no
  agent send after it). Scheduling state per session is **the turn lock alone**; pending
  work, barriers, and gates are log queries. **Recovery re-derives** everything (the boot
  alarm + the steal-sweep); re-processing an ignored message is cheap/idempotent.
- **Internal events anchor to the session's own room** — `thinking`/`tool_use`/
  `tool_result` have no single peer conversation when the agent reasons across many. The
  session's assistant text anchors there too; peer messages to their conversations; sends
  to their targets; render interleaves all into one chronological feed (the session's own
  room bare, world labeled — §5).
- **Agent memory dropped**: the long-running session **is** the memory. Only org memory
  (shared) and conversation working-state (optional projection) remain (§8).
- **Oversight & control are trivial** (one context per session; the principal reads and
  steers directly). Undirected `stop` cancels the in-flight work. Coexistence = the floor:
  a conversation the principal is answering in is theirs, and once they step away the agent
  answers what it can as they would (§2); explicit per-conversation takeover is deferred
  (§10).
- **The limit + the deferral signal**: context capacity — the mind holds all world
  conversations, so it **dilutes at high volume**. Named sessions are the split for WORK
  (a coding task, a project thread); a subagent tree stays deferred until compaction
  can't keep active conversations in useful detail.

### The principal's view is a projection (not the model's context)

The unified session is noisy *for the model* (all conversations cross-labeled), but what
the **principal reads** is a *separate projection*: the principal-DM — their messages + the
agent's reports — **not** the raw peer conversations (those go to the customers' channels).
So the principal's view can be made thinner independently of the model's context:

- **Thread the reports**: the agent posts updates in a **thread keyed by peer-conversation
  or task** (a root message the updates `reply` to, §3) → the principal's feed shows
  thread heads, detail on drill-in (same "collapsed heads" pattern as §5). Renders as native threads on
  **Slack** (DMs + channels) and **Teams channels**; degrades to a labeled flat line
  (`[re: customer X]`) on **Teams 1:1 chats** and **WhatsApp** (both flat). If an org wants
  threaded updates on Teams, bind the principal-DM to a **channel**, not a 1:1 bot chat.
- **A dedicated UI** (deferred, §10) is the rich view — a structured console (conversation
  list + status + drill-in) that displays *less*; Slack/Teams are the good-enough surfaces.
- **Curate**: the real volume lever is the agent reporting *selectively* (questions,
  exceptions, periodic digests), not every micro-update — the yield/reporting policy.

### Handoff (inter-agent, no primitive)

Handoff = a **speech act**: agent A `send`s agent B (in a shared real channel — visible to
the humans in situ — or a `local` workspace). B's ingest sees a coworker message → wakes B
(relational rule); A's ingest sees its own send → ignore. Consults, n-way, refusal, and
AI↔human symmetry come free. No handoff tool. **Ownership: none experimentally** — shared
conversations wake every bound agent; coordination from context; patch with an owner field
in conversation memory only if double-answers/dropped-threads show up.

### Deferred: the subagent tree (recorded for when volume demands it)

When one context can't hold an agent's conversations, split: a **main session**
(coordinator = principal-DM) + **subagents** (per-conversation focused sessions).
Message-passing, **not** fork (ephemeral) nor merge (histories combined):

- **Down**: delegation/brief/steer (`send` to a child; a *new* child = spawn). Schema B
  renders it `user` in the child (the task — and it *must* be `user`; the child's own
  outputs are `assistant`) and `assistant` in the main (visible to agent+principal).
- **Up**: results + questions (`send` back). The main is the **curated merge view** — the
  principal reads subagent activity *only* via the main session (agent→principal messages
  are invisible in the peer conversation), so the up-flow into the principal-DM is
  *required*, but it's **distilled** (results/questions), not raw histories. Few
  conversations → it feels like cabra-bot; many → summaries + drill-in (`search`).
- Steering/control: the principal steers *through* the main (their one interface); the
  main relays down; hard `stop` is undirected across in-flight subagents (per §2).
- Autoinvocation vs delegation = **await vs fire-and-forget** — same mechanism; the
  difference is whether the main's next step depends on the result.
- Global context reaches subagents via **shared memory + brief + `search`**, not the
  main's full history.

## 8. Memory & the docs cascade

Hierarchy (**agent memory dropped** — the session is the memory):

```
system        product base framing (world model, send, digest) + built-in skills/tools  [read-only]
shared        instructions + memories + skills   [shared across the org's agents]
agent         instructions (the persona) + memories + skills   [the agent's own]
```

Cascade `system → shared → agent`: concatenate in order, **more-specific wins on conflict**
(CLAUDE.md model). Same cascade builds instructions, tool set (tool-docs), and memory.
`system` scope is shipped via migration (RLS denies agent + org admin). Each of the two
lower scopes holds an `instructions.md` and a `memories.md` at its root, both `load:
always`; a scope's folders are the org's to make. *(The subagent worker-overlay scope is
deferred with the tree.)*

The system scope's instructions are one file per skill the harness teaches:
`instructions/10-core.md` holds the voices every other file leans on, and each other
`instructions/<NN>-<skill>.md` stands alone; the number is the load order. They describe
only what the render cannot say for itself, and what matters only while a tool is present
is in that tool's doc, so a tool comes and goes with its words. `RENDER.md` maps every item the model reads to the file that
describes it, or to none.

**What holds for one conversation** is a `load: conditional` doc in either scope, whose
`conversations` list names each chat as `service:address`, split at the first colon. It
loads while the session has one of them in view: an event of it stands in the window, since
a session's memberships are whole connections. Out of view, it is a pointer in the index,
its `keywords` with it. A chat that speaks mid-session brings its doc in as a prefix notice
(`— added`), and the index drops its line.

**What holds for some agents** is a `load: conditional` doc whose `agents` list names them,
by their roster ids. To an agent it does not name, the doc is nothing: `list` leaves it out,
so no index line, search or notice built from the listing reaches it, since another
agent's rules are noise in an index and a pointer invites the read. To one it names, it
loads whole, or, when it names conversations too, while one of them is in view. A list
with no agent's name left in it is a doc for none. What loads is the listing's to say; a
read by handle is the same read for every agent.

**A doc answers to its keywords.** A `search` whose `in` or `from` a doc's keyword holds
puts a `<doc handle keywords conversations>` line first and searches the conversations it
names as if they were named: a nickname that is nobody's saved name reaches its chat
through a profile. Profiles live in the agent's scope, one per person or group, and the
principal's own loads always (`80-people`).

**A person is their address; a name is a way to reach it.** The two ways a person is
named meet only there: a profile's keywords are the principal's names, and the wire names
the same address its own way, as a saved contact, a pushname, a group's new subject. So:

- **A doc wears its party's other names.** A doc about one party (at most one address per
  service, as a person's profile or a group's) shows `also: …` on its heading and its
  index line: every name its addresses wore in the log, as the chat's name or as a
  sender's, each once (case, accents and decoration aside), minus what its keywords and
  its description say, the first worn first, at most five (`worn.ts`). The harness keeps
  them, never the doc, so they cannot go stale. The log's `names` query reads them without
  reading rows, under the reader's law; a process reads an address's whole history once and
  then only the rows after its last read, and a new name joins at the end, so the prefix
  holds still. A doc naming several addresses on one service is about a matter, and its
  names are its members'.
- **A name brings the docs of the addresses it reached.** Past its keywords, a `search`
  whose `in` or `from` reached an address puts first every doc whose `conversations` hold
  it: a person found by a name their profile never wrote down still brings their profile.
- **A name that reached several says whose the lines are.** When `in` reaches more than
  one conversation, or `from` more than one person, with lines in the log (one only in an
  address book stands as its `<contact>`), the page opens with a line naming each,
  the latest heard first: the name it goes by now, its address, and its profile or that it
  has none. A person with several addresses is one, through the profile holding them all.
  The lines stay everyone's, since an ambiguity is search's answer, as `send` and a
  mention refuse one instead; past twelve, the line counts the rest and no docs come.

**A fact has one place to go** (`70-memory`), the first that fits: the profile of the
person or group it is about, made the first time there is something to keep; a doc of its
own for a matter several people share, conditional on their chats; and the memory that
loads always for what belongs to nobody in particular. So what loads every turn stays the
org's standing facts, and a person's facts load with their chats. An entry about a dated
event ends on its day, and the unload notice names what has ended (§5 "Unload").

**The model reads before it writes.** A model's `send` into a conversation the window holds
nothing of, no line since the checkpoint and no page that showed its newest line, is
answered before the gate: `not sent: read … first`, with the room's last lines and the
profiles that name it. The answer stands in the window, so the send made again goes. A
`search` page that reaches one room's newest line is the same reading: it carries the docs
that name the room, whole, and the send after it goes the first time. A page of older hits
shows the room without its last word, so it reads nothing. A script's send is exempt: it
carries its author's words. A room with no line at all has nothing to read.

**What the principal approves is what happens** (`settle`, xi.ts). Where a `send` or a
`contact` lands is settled by one piece of code, and everything takes it from there: the
standing rules that judge the call, the card that shows it and the run that makes it. A call
that lands nowhere (a name nobody or several go by, an account the agent does not hold, a
broadcast) is answered with why before anyone is asked. The card says the place on it
(`PermissionAsk.place`), and the run settles the call again and holds it to that: a name that
means somebody else by the time of the yes is not sent on that word, the answer says where it
would go now, and no rule is pinned for it. An agent that speaks through more than one
account has the account on the card too (`PermissionAsk.account`), by its name and number on
its service: a person with two numbers would read one card for either.

**A send is judged by the room it lands in.** A person goes by several addresses on some
wires, and the log files their lines under one. So for an address it has no line under, the
wire is asked which room that is (`RoomsPort.direct`), and everything before the send judges
that one, on every service alike: whether it is the agent's own mind (§4), whether it was
read, what the standing rules say, and what the card shows the principal. A wire that cannot
be asked leaves the address as it was typed, which a rule for that one room may not know:
what the rules allow there is asked of the principal.

**A name an agent and a person share is refused with both** (`peerOf`, xi.ts). An agent is
often called as the person it works for, and that person has a chat too. An agent's id and its
name in the roster are names like any other: where somebody the agent can write to goes by the
same one, every word of it a whole word of theirs, the send says who they are and goes to
neither. A session's address, `mind@laura`, is the agent's alone; a chat's address, or a
`connection`, says the person. When a book cannot be asked, the roster is enough to know the
agent by, and the send goes to the agent. The card of a room of agents marks each as one:
`Laura Pérez (agent)`.

**One discovery rule, every scope** (2026-08-04): walk the scope directory recursively; a
file is a doc **iff it is `.md` and opens with a `--- … ---` header** — *a doc declares
itself*. `kind` rides in the header (default `memory`); folder structure is pure
convention, plural by custom (`skills/`, `memories/`, `tools/`), invisible to the code. On
the §9 layout the scope dirs are `system/` · `shared/` · `agents/<name>/` — so **the agent
scope IS the agent's workspace**: a cloned repo's READMEs have no frontmatter and stay
files; the agent's frontmattered notes anywhere in its home are its docs. A doc's `name` is
its scope-relative path (`instructions`, `skills/workflows`).
A cascade is a PLACE, so whatever stands in it counts: a symlinked file is a doc and a
symlinked folder is walked, and only a dangling link is nothing.

**A header is Markdown that reads like YAML**, and the reader (`readHeader`) takes it as
its writers do: people and agents writing a line of prose. A line at the margin is
`key: value`, the value the rest of the line as written, so a colon, a `#` or a quote in
a description is text; an indented line continues the field above; `- ` lines under an
empty field are its list, beside `[a, b]` and a bare `a, b`; one pair of quotes around a
value is quoting. The header never fails whole. A line that is no field, a field set
twice, a `kind` or `load` the columns do not know, `conditional` with no conversations or
agents, a conversation that is not `service:address`, an agent that is no agent's name,
and `agents` on a doc that is not conditional are the header's **problems**, each
saying what to fix and what the doc does meanwhile; the doc's heading and its index line
show them (`· header: load "alwyas" is not always, lazy or conditional; loads lazily`), so
the writer sees what the header failed to say on every turn until it is fixed, however the
file was written.

Registers (same substrate, different rules):

| | instructions | memory |
|---|---|---|
| mode | prescriptive (how to behave) | descriptive (what is known) |
| author | humans; agent may **propose** (ratification) | agent writes freely |
| volatility | stable, versioned | churns, tolerates decay |
| authority | binding | evidence; instructions override |

- **Load policy (v0): progressive disclosure** (the `MEMORY.md`/CLAUDE.md lazy-load model).
  nu pushes an **always-loaded index** — every doc's `path + description` — plus the
  **bodies of `load:"always"` docs** (persona, core instructions). `load:"lazy"` docs appear
  as index pointers only; **mu pulls a body on demand via the substrate read** (`aread`/`read`
  — "doc-read = the substrate read", §9). **A doc is named by its absolute path**, which
  opens it wherever a command has gone (`cd ~/code/repo && aread …`).
  One handle — the provenance
  header over an inlined body, the index line, and the argument that opens the file are the
  same string, so nothing has to be translated to be read. The handle is a column of the
  header (`DocHeader.handle`), the adapter's word: the file adapter answers the file's
  absolute path, a table adapter the row's key, and render prints what it is
  given. nu stays dumb (no relevance matching); mu decides
  what to pull. Keeps the prompt (and its cache prefix) lean as doc volume grows.
- Media lands NATIVE (§5): images/PDFs the model reads directly, everything else a
  marker + path. The PREPROCESSOR step (voice→transcription, image→described for
  non-vision paths) stays deferred to openbsp at the producer boundary. (Anthropic API:
  images + PDFs, not audio.)
- **A memory shows its budget.** Its heading, inlined, or its index line, lazy, says how
  full it is against `MEMORY_CHARS` (2,200 characters of body): `[<handle>] 94% of 2,200
  chars`. Characters, so the model can judge them and the figure holds across models. The
  figure informs and nothing enforces it; `system/instructions/60-knowledge.md` says past 100%
  is time to merge or prune.
- Eviction = an **un-anchored maintenance step** (cron sweep): merge/supersede, size
  budget per scope, every eviction logged with cause.

### The `docs` table

```ts
docs {
  scope:  "system" | "shared" | "agent"                         // (subagent worker-overlay deferred)
  owner:  ""  |  the agent's id                                       // the two org scopes have none
  name                                                                // the scope-relative path
  text                                                                // what a file holds, frontmatter included
  updated_at
}                                                                     // key: (scope, owner, name)
```

A row is a doc as a file is: its `text` is the whole document, and `kind`
(`instruction · skill · memory · tool`, `tool` = MCP config), `description` and `load`
(`always · lazy · conditional`), `keywords`, `conversations` and `agents` are its header,
projected by the reader with its problems — one reader, both substrates, and a row with no
header is likewise not in the index. The handle is `scope/name`; the owner is whoever is asking, so
an agent names its own doc the way it names a system one. Where the docs live is the
catalog's `deployment.docs`: `filesystem`, files under the data root, or `database`, the
table of the database
`deployment.database` names — SQLite's in `log.db`, beside the log and the vault, or the
Postgres schema's. On the filesystem `shared/` is every agent's to write; in the database
an agent writes its own scope alone, and `shared` and `system` are the operator's.

Who may write a row is the substrate's rule — RLS on Postgres's table, the calls' own
resolution on SQLite's, unix ownership on files (§9) — never a column of the row. On the
table it is one rule, the container's restated: an agent reads the two org scopes and its
own, and writes its own. On SQLite, which has no roles, the rule
is the handle's resolution: the owner a handle names is always the asker, so no handle
reaches another agent's row, and the file is the harness's alone (a bubble shows nothing
of `data/log`, a gateway's sandbox nothing of this machine). An edit is safe against a
concurrent one the way `aedit` is: it names the text it replaces, and text that is no
longer there matches nothing.

- **No "memory subsystem"**: docs (all kinds) *and* cron are just rows/files managed via
  the generic substrate tool (the doc calls on DB, bash/Unix on files), bounded by the
  engine — full model in §9. On Postgres the table's functions (`docs_read · docs_write ·
  docs_edit`) are the binaries' contracts restated, `SECURITY INVOKER`: ergonomic (literal
  params → no escaping bugs), and never the security boundary — the policy is. On SQLite
  the same contracts are the edit engine and the truncation in TypeScript
  (`store/doctable.ts`), and one suite holds both engines to the same answers.

### Domain tools (MCP) & credentials

- **Setup is conversational**: the principal tells the agent "set up my calendar" → the
  agent runs an MCP-setup flow. The chat *is* the config UI (no dedicated UI).
- **`docs.kind: "tool"`** = what a tool is to the model, never rendered as a doc: a
  builtin's words (§9, read by name each turn) and an MCP registration (per-scope), loaded
  by nu into the tool registry as config.
- **Credentials in a table the agent cannot read** (RLS deny-all; its own accessor on
  SQLite). `docs.kind=tool` holds non-secret config + a `credential_key` into the vault
  (§4); nu/gateway resolves the token at call time
  (`SECURITY DEFINER`) and injects it. The agent sees the reference, never the secret
  (OneCLI/nanoclaw pattern).
- **OAuth callback endpoint**: agent sends the principal an auth link *in the chat* →
  browser consent → provider redirects to the harness callback → token written to
  `credentials` (agent-no-read), linked to the tool doc → agent notified. Teams-only UI is fine.

## 9. Deployment, storage, tools & security

- **Distribution (DX)**: target = **scaffold-the-surface, package-the-core** (shadcn C2):
  an init command copies what an org owns — `src/seed/**` templates, config, `main.ts`
  wiring, Dockerfile — while the harness core stays a JSR dependency (the `store/`/exec
  ports are the package boundary). Surface files are exactly what updates never touch;
  core updates are a version bump. The init is npx-shaped (`deno run -A jsr:@liquen/liquen/init .`;
  no folder → a short interview), additive and never-overwriting — re-run = update for
  added surface files. Init stays dumb (copy the scaffold, materialize the catalog, seed the org's docs); the
  intelligence is a doc. The **front door is agent-first**: a repo-root
  `SKILL.md` at a stable URL ("read this and follow it") — the developer's own agent is
  the installer, wrapping the deterministic steps and carrying the interview; plainly
  readable (it is also the trust artifact), every step idempotent. `liquen init` is the
  deterministic core the skill invokes. The core is the package `@liquen/liquen`, named in the org's
  `deno.jsonc` (a checkout stands in through Deno's `links`), kept
  **template-ready** — seeds live as real files under `src/seed/` (the system ones in the tree they install into, `system/<kind>/<name>.md`; the rest flat, `<scope>-<name>.md`), which the
  package carries as code (`seed/texts.ts`, written from them by `deno task seed`), so what
  caches an org's modules holds its docs too and a start fetches none; copied
  into the data root BY THE DOOR THAT NAMES THE THING: `liquen init` lays the org's half
  (`system/`, `shared/`) with the catalog, `liquen agent` lays that agent's
  (`agents/<name>/`) with its row, and boot lays whatever is still missing — an agent the
  file declares, a system doc a release added. The door that names a thing leaves the
  file to edit, so the persona does not wait on a run to become writable.
  **Seed vs data is template vs LIVING state**: agents co-author
  the data root at runtime (memories, later skills), so it drifts by design — git sees
  `src/seed/` (the org definition, reproducible; private repo if sensitive), volumes hold
  `data/`. The seeds are of two kinds, told apart by whose words they are once laid (the
  catalog below, "Scaffolding lays the org's files"): a SCAFFOLD (`instructions.md`,
  `memories.md`, the org's or an agent's) is the org's from that moment, laid wherever it
  is absent — an org that wants none empties it, since a file with no header is no doc; a
  SYSTEM DOC is the release's, brought to the org again by every boot and every
  `liquen update` against the manifest the store keeps, so one the org left alone follows
  the release and one it edited or deleted is its own until it says otherwise. The Docker image is the *deploy* artifact of whichever mode
  (`deno compile`), not the dev artifact. **Isolation is per
  folder**: all state lives under the project dir (log, locks, docs, keys) — N inits =
  N unrelated orgs, co-runnable on one machine; never write global state. **Deno-less
  envs**: `deno compile` (cross-target) ships self-contained binaries — operator-mode
  without Deno; hacking wiring/core needs it. **Version clamping, one per layer**: git
  tag (clone/SKILL.md) · `jsr:@liquen/liquen@x.y.z` + committed `deno.lock` (surface project)
  · binary release tag · Docker image tag.
- **Docker per org**: several processes in one container, coordinating through the shared
  log (`store/`). The **harness** process runs the agents (each a supervised async worker on
  an in-process scheduler, not process-per-conversation); **each channel connection is its
  own process** (Teams, Outlook mail, …) that publishes/subscribes to the same log. Config
  (env vars: Anthropic, Microsoft…) + bundled tools/binaries per org; filesystem substrate
  because it's a container. **Concurrency: one turn per session (the turn lease) — a MUST**, the invariant everything
  rests on (multiple sessions per agent are a likely future; each gets its own lease); agents/
  sessions run in parallel. A global provider-rate cap is a future happy problem (§10). Cross-process writes serialize on a
  file lock (flock); switching the whole substrate to Postgres is a config change.
- **The scheduler emulates edge**: the unit of execution is the stateless step; the
  scheduler is one invoker, the edge platform another. Same harness both places — only
  continuation-trigger and tool-transport drivers differ.
- **Tool planes**: control plane = **`send` + `search`** (the only dedicated control tools)
  + substrate CRUD (docs via SQL/RLS) + MCP domain tools (tool-docs + injected
  credentials), over the storage port; execution plane = bash + agent binaries (+ browser,
  code) in the **sandbox** (subprocess in the org container; micro-VM/E2B/Fly later behind
  a SandboxProvider). Exec-plane security = OS (Unix perms + mounts + egress), not tool gating.
- **Background processes are bash calls that outlive their wait** — one tool for the
  foreground, the background and the watch, and no registry the agent has to drive.
  - **The turn waits; the command doesn't have to.** A call holds the turn in the
    foreground up to its `wait` (`system.bashWaitMs`, 120s), then goes to the background. A command that ends inside it answers SYNC, as any tool
    does. One still running is never killed for it: the call answers ASYNC (§3) with what
    it printed so far and the file the rest goes to, and the command runs on as a **job**.
    `wait` is the agent's knob for how much it wants to see before going on — 0 for a
    server, a few seconds to see one boot, the default for a build it would wait for anyway.
    The update that tells its END carries the **exit status** and the lines printed since
    the answer, `final` when nothing the command started is still running.
  - **Every call is a job from its start, and the job's record is files** (`exec/jobs.ts`).
    The command runs under a small **job shell** of its own, in a session and process
    group of its own (`setsid`), and the job shell writes everything the harness needs to
    know under `.out/`, named by the call's id: what the command prints, both streams in
    arrival order (`bash-<id>.log`, the **spool** — a file in the workspace, **out of the
    log**, same principle as EventLog vs Stream), its group as it starts (`.pgid`, the
    job's record), where the command ended (`.cwd`) and its exit status once it did
    (`.rc`, renamed `.end` once told). Nothing about a job is held only in the harness:
    the call waits on the job and answers from its files, a job past its answer is
    **followed** — its log read on, at every change to its files where the host can see
    them (inotify locally) and on a probe (`JOB_PROBE_MS`, 2s locally; `REMOTE_PROBE_MS`,
    5s in a sandbox) — and a harness that goes down leaves the job running and its files
    written. A call that ended and left nothing running leaves nothing: its files go, the
    log kept only when the answer names it as the spill.
  - **Attention is a ladder over the spool.** The FILE holds everything (pulled with
    `aread`/`tail`). The **glance** is the latest line, standing beside the job's line in
    the ambient block (§5) — cheap, current, never news. A **wake** is a regular
    expression the call carries: each line printed after the answer that matches it is an
    update — news that wakes the agent — batched (`WAKE_BATCH_MS`), spaced
    (`WAKE_GAP_MS`) and capped (`WAKE_LINES`), so a flood wakes it every few seconds,
    never on every line. Condition-watching (Claude Code's Monitor tool) is therefore a
    call, `bash(tail -F app.log, wait: 0, wake: "ERROR")`, and a build watched for its
    errors is the build itself with a `wake`. The filter is declarative and lives at the
    harness, beside the log it reads.
  - **The spool is capped, and kept a week.** A log holding more than `SPOOL_CAP` (50 MB)
    on disk drops its older half as the harness reads it: a hole punched up to the newer
    half's first line (`fallocate --punch-hole`), so the offsets stay, nothing is rewritten,
    and what the job appends meanwhile is out of the hole's reach. The log keeps its size and
    reads as zeros where the hole is; the agent is told once, in the call's next update. A finished job's log stays `SPOOL_KEEP_MS` (seven days) from its
    last word, then a sweep removes it; a log whose job still runs is never swept.
  - **What a command leaves behind is a job too.** A group that still has members after
    the command ended (a `cmd &`) stays followed, its call's answer saying so (async, as an
    error when the command failed: an outcome can be both). A group with no member left is
    told ended, final, with what it printed since. Its exit status is unknowable — the
    group says "gone" — so the tool doc teaches the `echo "exit $?"` line, and prefers a
    `wait` to a `&`.
  - **A job ends when its group does: by itself, by a kill, or by a stop.** A job must
    outlive its *call* (that's the feature) and a *restart* of the harness (a reload, a
    deploy, a crash and the supervisor's respawn), and it is never ended on the agent's
    behalf. What ends the jobs is an explicit order: `liquen stop` (or a ctrl-c of
    `liquen start`) asks main with **SIGINT**, which kills every job, each told final, so
    the agent learns at its next turn what was killed; a restart asks with **SIGTERM**,
    which stops following and leaves them running (`main.stop({ jobs })`). A main the
    supervisor's grace kills before its close never ends them; for bubbles the stop holds
    anyway: once every process is down, the supervisor of a stopped run and `liquen stop`
    end every bubble the org's records still name, and what runs in it. An abort kills
    the call's whole group (a runaway foreground drags its children down, not just bash).
    Nothing caps a job's age: it is visible in the ambient block, with its kill handle, for
    as long as it runs.
  - **The next harness adopts what the last one left** (`adopt`), found by the call's id —
    the log says which calls are owed, the files say how each job stands. Every process
    of a job carries the call's id in its environment (`LIQUEN_JOB`), so a group found
    again is checked to be the job's (`/proc/<pid>/environ`) before it is believed: after
    a reboot its number may name a stranger, and a stranger's group means the job is gone.
    Two passes: at boot, before any turn, main reads the bash calls answered `async` with
    no `final` update (`unended`, the store's anti-join beside the open asks) and follows
    each job on, telling at once an end that came while nobody watched; a call that left no
    job to find is told final, **lost**. And a call a crashed turn left with no answer at
    all, which xi's orphan sweep would answer "orphaned", is answered from its job instead
    (`ExecTool.recover`): how it ended, or async and followed on while it still runs.
  - Every update lands against the call (§3, `late.ts`): a mid-turn one is consumed by the
    turn's next step; a **lone** one wakes a fresh turn. A remote sandbox's shell is the
    same contract over the gateway: the job shell runs in the container, a call waits on
    its job in the script it sends, and one script looks at all of a shell's jobs every
    `REMOTE_PROBE_MS`. A followed job holds the sandbox on (`lease`), and the probe is the
    request that keeps the gateway from putting it to sleep; a container found new under a
    followed job took the job with it, told final, lost. macOS lacks `setsid` → falls back
    to a bare spawn (isolation off, so what a command leaves is not followed).
  - **Shutdown itself is bounded** — `main.stop()` awaits the in-flight turn's queue to
    settle before it ends or leaves the jobs, but that wait is capped (`stopTimeoutMs`,
    default 5s). Without the cap a turn wedged on a hung model connection (an API/network
    outage exactly at shutdown) blocks teardown *forever* — a stop never kills the jobs and
    `log.close` never runs. The orphaned turn is swallowed by the fan-out queue's
    catch. The deeper
    fix — threading an `AbortSignal` through `step`→transport so shutdown actively cancels
    the model call — is deferred; the cap is the correctness floor. (Surfaced by a
    Terminal-Bench run where a mid-outage trial wrote its trace but hung in `stop()`.)
  - **A forgotten job is the agent's to kill.** Nothing ends a job on the agent's behalf,
    so a job it forgot (or a loop spawning jobs) runs until a stop. Two layers bound it:
    **(1) deploy floor** — container cgroup limits (`--pids-limit`, memory, CPU) so a
    runaway can't exhaust the host (Docker story, not harness code); **(2) agent
    visibility** — every job stands in the ambient block with its age, its last line and
    its kill handle, and the tool doc says nothing stops a job for the agent (only the agent
    knows if a job is still needed).
- **Control seam** (CLI, web console — clients that *drive* the harness): harness-as-server
  (OpenCode model), HTTP/WS + SSE, OpenAPI-defined. **Driver API** (the same for every
  control client): `submit(conversation, parts)` (write a principal `message` into the
  log) · `subscribe(filter)` → EventLog events (durable) + Stream (deltas/thinking/tool
  progress) · `approve(request_id, verdict)` · `stop`. A control client is a driver of this
  API; a channel adapter is the same driver bridging a platform (§4). *(The `local` CLI
  principal-DM is v0.0's only surface.)*
  - **Transport = RPC over a stream (pi reference).** RPC (*remote procedure call*) =
    invoke a procedure that runs in another process as if it were a local function; the
    transport (serialize args → send → run → return) is hidden. pi's **RPC mode** does the
    simplest possible version: **newline-delimited JSONL** over stdin/stdout — one JSON
    object per line, requests in, events out. Worth mirroring because it fits liquen exactly:
    (a) **language/runtime independence** — a web console, a Python ops script, a mobile
    app drive the harness without importing our Deno/TS core, just speaking the protocol;
    (b) **process isolation** — client and harness are separate processes (our whole
    topology), so a client crash never touches the mind; (c) it's a **thin façade over the
    log** — `submit` = publish a `message`, `subscribe` = tail + Stream, so the RPC layer
    adds framing/typing, not new state; (d) **transport-transparent** — the same procedures
    ride stdin/stdout (local), a unix socket, or WS/HTTP (remote/edge), matching the
    container⟺edge goal. JSONL over a stream beats REST here (native bidirectional
    streaming for events) and beats library-embedding (no runtime coupling). The granular
    embed API (`ModelRuntime` / `SessionManager.inMemory()` / `createAgentSession`) is the
    in-process counterpart, worth revisiting for `@liquen/liquen` as a dependency (C2).
  - **The typed verbs ARE the control-client's ingest.** A channel classifies raw text
    (is "stop" a command?); a control client emits already-classified events via UI (a
    Stop button → `control`, an Approve button → `permission_response`). Same job,
    button-press instead of NLP-guess — which is why the surface is verbs, not a text pipe.
  - **The RPC server is a log-driver like any other — so it need not live in `main`.** In
    the container `main` hosts it (a process is already running); detached, it's a
    standalone gateway (API survives a mind restart). **On Postgres + edge there is no
    `main.ts`**: `submit` = a row INSERT (serverless endpoint / PostgREST), `subscribe` =
    LISTEN/NOTIFY · Realtime — the "server" is the DB's realtime layer + a function, not a
    process we wrote. RPC decoupling is therefore **required** by the edge target, not
    optional: `main` is a container-only convenience that vanishes on edge, but the log and
    the four verbs survive, and the client code is byte-identical across both.
- **Channel seam**: producers/dispatchers publish/consume the EventLog (open-bsp model).
  MCP channels rejected for ingestion (wrong topology: harness-spawns-local-subprocess,
  can't publish to a log). Permission-relay UX worth copying from CC channels (request_id
  5 letters no 'l', first-answer-wins).

### Tools — `send` · `search` · one substrate primitive (`bash` / the doc calls)

The exec/durable primitive is **one tool per substrate** — never a bag of capability-tools.
Capability lives in **helpers** the one tool invokes: **binaries** in the sandbox PATH
(filesystem) or **functions** in the database (db). This is the move openbsp *didn't* make on
its SQL side (5 tools: `executeSql`/`getDbSchema`/`sampleTableRows`/`selectAsCsv`/`bulkInsert`)
— we collapse it to the three doc calls over a helper library.

| tool | plane | signature → returns |
|---|---|---|
| `send` | control (dedicated, nu-mediated) | `send(to?, parts, re?, react?, action?)` → `sent · id <handle> — <what comes next>`, in words. `to` defaults to the triggering conversation. `re` is a rendered line's `id` (§5) — text beside it replies on the wire; `react` lands a glyph on it; `action` names the verb (`create` · `edit` · `delete` · `add` · `remove` — `create` and `add` are what a body and a glyph already mean, and the two mutating ones reach only the account's own messages). **The only dispatch path** — which is why every one of these is a send and not a tool of its own — and the only call the default rule table asks about (§3: policy is data; no tool is special). |
| `search` | control (dedicated) | `search({in?, from?, connection?, before?, after?, text?, limit?, around?, calls?, id?})` → the page as a string in the window's grammar (`<conn>`/`<conv>`/`<msg>`, dated), RLS-scoped, closed by the next page's `before` when cut. `text` is a list of literal fragments, any one a hit, matched under the name rule's fold (case and accents, `fold` in both engines) with `%` and `_` escaped. Every line and call wears `seen`: `window` (the session's window draws it), `checkpoint` (its checkpoint stands for it: in the span, and read back through the session's own port), `never`. `calls` pages the agent's own calls from any of its sessions, searches aside, as `<call>` lines with the answer clipped; `text` matches the call or its answer. `id` reads one line or call whole. Clean sugar over the control-plane log read (SELECT / ripgrep). |
| `conversation` | control (dedicated) | `conversation(action?, which?, who?, name?)` → the room (`name`, `kind`, `address`, `members`), or `{rooms}` for a bare `show`. A room's members and name (§6): `join` · `leave` · `add` · `remove` · `rename` · `show`. Locally the tool says each change in the room; on a wire each verb goes through the service's rooms port (`XiPorts.rooms`, one per service whose API has it), as the agent on the account, and the wire says the change. Either way the room holds one `room` data part from whoever made it — `joined`, `left` or the new `name` — rendered `<room>`; a local room `send` makes opens with one, its founding members joined. |
| `bash` | exec + durable-on-files | `bash(command, wait?, wake?)` → the output, or — still running when its wait ran out — the output so far, with updates to follow (the exec plane, below). The **filesystem** substrate's one primitive; always present (scratch/task work). Capability via **binaries**: `aread` · `awrite` · `aedit` (Agent-SDK `Read`/`Write`/`Edit` semantics) + unix search/nav `grep` · `glob` · `ls`. |
| `read` · `write` · `edit` | durable-on-db | The **database** substrate's primitive, by handle: `read(handle, offset?, limit?)` → the text head-truncated with `aread`'s footer · `write(handle, content)` · `edit(handle, spec)` with `aedit`'s conflict-marker spec. Present only where the docs live in the table (the sandbox can't touch the DB, §9 invariant). The model writes no SQL. On Postgres each call is a function of the store (`docs_read · docs_write · docs_edit`, the binaries' contracts in PL/pgSQL) that the harness calls with bound parameters under the agent role, so one `NOLOGIN` role serves every agent and the row-level policy is the whole rule; on SQLite each is the store's own call, the owner its handle resolves to always the asker. |

**A tool owns how it READS.** The same call is shown in four places — the approval card, the
anchor's pending list, the harness's narration of a late result, the mirror's `[agent
tool]` line — so the rendering belongs to the tool, not to each consumer (`describeCall`,
optional `ExecTool.describe`). The default needs almost no overriding: a call with a single
string argument prints it bare (`bash(git status)`), everything else is `name(k: v, …)`. Two
verbosities, because the consumers differ: the LINE (bounded — a pending entry, a trace) and
the FULL form (the card: approving is judging exactly what will be said). `send` supplies its
own, and what it adds is the one thing no generic rule can know — a NAME where the wire has
an address: `send(to: Vivian, text: …)`, the address standing when nothing names it.

**A tool's words are a DOC** — `system/tools/<name>.md`, `kind: tool` (seeded, one per
builtin tool, `src/tooldoc.ts`), editable like any doc and the words' only source; the
code holds the schema the handler reads (names, types, enums, `required`) and no prose.
Render lays no tool doc out — its words reach the model as the request's `tools` — and
each turn reads it by name. After the frontmatter, the file is the description, then a last block with one item per
parameter (`- name: what it is`, an object's fields indented under it); `{{name}}` stands
for a number the code holds, filled from the tool's `vars`. The file and the schema must
agree item for item: boot checks every builtin's file and refuses to start on the first
that disagrees, naming it, and a turn whose read disagrees fails the same way.

**A parameter's bounds are its schema's** (`src/bounds.ts`). Each count a tool takes
declares its `default`, `minimum` and `maximum`, and each list its `maxItems`, from the
constants the code holds, so the schema is their one source and the model reads them
there. Tooldoc ends a bounded parameter's line with them (`optional; default 5; 1–20`),
and refuses a line that says its own. `bounded` holds every call to them before it is
gated, the model's and a script's alike: a value out of range or not of its kind, or a
list past its length, is refused with what it must be, never a card in front of the
principal, and the call that runs has every default filled in, so no handler keeps one of
its own. A number no schema bounds (a pin's latitude) is the handler's to read.

So the durable substrate is a config switch: **files (`bash` + binaries) ⟺ db (the doc
calls + functions)**; `bash`-for-scratch rides along regardless. The switch is the docs'
own, apart from where the store lives: an org whose log is on Postgres may keep its docs
as files. On the table, `read · write · edit` stand outside `agent.tools`: they are the
agent's one way to its docs, its instructions included, so no list can leave it without
them, and each call is still the gate's. `aread`/`awrite`/`aedit` ≈ `docs_read`/`docs_write`/`docs_edit` ≈ the same
read/write/edit triad, mediated by Unix perms (the agent's uid), RLS (the agent role on
Postgres) or the handle's resolution (SQLite).

### The exec plane, concretely (v0.0 — from the pi / Agent-SDK study)

The `bash` tool and the binaries take their semantics from the two references — pi's
truncation discipline and edit engine, Claude Code's timeout and workspace discipline:

- **`bash(command, wait?, wake?)`** — starts in the agent's **workspace**, which IS its own
  scope folder (`{dir}/agents/<id>`): one GROUND per agent — the folder, the PATH cascade,
  the uid — and one SHELL per session on it, so what a session left running is never
  another's, while the docs a shell writes land where the doc cascade already reads
  (`awrite memories/x.md`). Binaries stay org-wide. **The shell starts there on every exec
  plane, whoever is attached and from wherever**: an org is a project, and its agents work
  from their own folders, so an interface names no place and `--dir` names the org. A
  folder beside it is reached by its path, in a bubble one `deployment.mounts` shows.
  **A `cd` lasts its call**: every call starts in the workspace (a pwd sentinel appended to
  each command reports the shell's final dir + real exit code; keeping that dir as the next
  call's start — the sticky cwd, `STICKY_CWD` — is off, since the model writes `cd dir && …`
  at the head of a call by habit and a kept cwd made that `cd` fail, silently in a `;`
  chain; env/venv state does NOT persist either). The background jobs in the ambient block
  are listed by their live processes (first member's command line, its pid, the group when
  there are more), never by the call that launched them. The `.out` spool stays in the
  workspace wherever a command goes, so a spill never lands in a repo the agent walked
  into. PATH is prefixed with the scope cascade in binary form — `{dir}/system/bin` ·
  `{dir}/org/bin` · `{dir}/agents/<id>/bin` — ahead of the process's inherited PATH (in a
  bubble, the folders of it the bubble shows). stdout+stderr merged in arrival order.
  **Default wait 120s**: the turn holds its lock that long at most, and a command still
  running then answers async and runs on as a job (§9, background processes).
  Non-zero exit ⇒ `is_error` result carrying the output + exit code — the agent's
  self-correction path, not a harness failure.
- **Truncation discipline** (pi's, wholesale): two independent limits, whichever hits
  first — **2000 lines / 50KB** — and never partial lines. These are *defaults, not
  caps*: the model may override per call (`bash(max_lines, max_bytes)`;
  `aread path [offset] [limit] [maxBytes]`) when it deliberately needs a wider or
  narrower window. `bash` cuts the **middle** — what an output is shows at
  its start, how it went at its end; the head keeps 40% of the window, the tail the rest,
  and a line too long for what is left keeps its edges, so a response printed on one line
  shows how it opens and closes; the gap names the lines gone and the `aread` that reads
  them. Output whose head was never read (a job's look past `LOOK_BYTES`, a job update)
  keeps its **tail**; `aread` truncates from the **head**. When bash truncates, the
  **full output is persisted** to `{workspace}/.out/<id>.log` and the footer says so —
  the model pages the rest with `aread`. Nothing is silently lost.
- **`aread path [offset] [limit]`** — head-truncate + continuation footer; 1-indexed;
  offset-beyond-EOF is an error. **No line-number prefixes** — `aedit` is text-anchored,
  not line-anchored (pi's pairing).
- **`awrite path`** — content on **stdin** (heredoc-friendly); creates parent dirs;
  overwrites.
- **`aedit path`** — a conflict-marker **multi-edit spec on stdin** (`<<<<<<<` old
  `=======` new `>>>>>>>` blocks — a format models already know). pi's engine: every
  block matched against the **original** file (not incrementally), must be unique and
  non-overlapping; **exact match first, then trailing-whitespace-insensitive fallback**;
  BOM and CRLF preserved.
- **Shared-workspace hardening** (an SMB mount as a workspace *folder* — workspace root stays
  local, external file domains mount as subtrees, each with its own credentials/mode; the
  mount table is the access policy — the INBOUND half of "the filesystem is the integration
  surface"; the outbound half, sharing the agent's home DIRECTORY to the principal, is §9 remote
  steering): `aedit` holds an exclusive flock across its
  read-modify-write (cifs maps it to server byte-range locks → serializes against Office
  apps too; inode re-check after acquiring retries a rename-under-us), and both `aedit` and
  `awrite` commit via **temp + fsync + rename** — crash/disconnect-atomic, mode-preserving.
  Cross-turn concurrency needs no lock: the conflict-block match IS the optimistic guard (a
  colleague's change → no match → re-read).
- **`fetch [-X METHOD] [-H 'k: v']… [-d BODY|@-|@FILE] [-i] [-o PATH|-] URL [limit] [maxBytes]`**
  — HTTP as a binary, credential-blind: the credential boundary is the egress proxy
  (below), so the call needs nothing of main's, and an agent reaches an API by sending the
  `$VAR` handle its environment holds as a header. What it adds over a raw client is the
  read discipline: a status outside 2xx is a **failure** — status and body on stdout,
  exit 1, the same `is_error` path as any command, so a 500 is the model's
  self-correction and never a silent success; the body is **head**-truncated under
  `aread`'s rule (a response is a read; its beginning is the useful end) with `aread`'s
  two overrides in `aread`'s order, and `-o` saves the whole response for `aread` to
  page; JSON prints pretty; bytes the model cannot read are named, never dumped; `-d`
  implies POST and a JSON content-type unless a header says otherwise. An HTML page
  reads as **text** — its words as light markdown with absolute links, then every JSON
  data script it carries (`application/json`, `ld+json`), pretty, under its opening tag.
  No script runs, so the server's bytes are all there is: on a client-rendered page the
  data scripts are often the only copy of the content, and executable code, styles and
  hidden elements are what is dropped. `-o` keeps the HTML as served, so a truncated
  page's footer names the size overrides for reading further as text. The read
  discipline is for a model reading the answer; `-o -`, curl's spelling, is the answer
  for a program: on a 2xx the bytes as served, whole, on stdout (`fetch -o - URL | jq`),
  and on any other status an empty stdout with the status and body on stderr, so the
  consumer fails on nothing rather than parsing an error page. Transport
  failures are sentences (`cannot reach <host> — …`). The shim trusts the org's bundle
  (`system/ca-bundle.pem`) and dials through the proxy the environment names, so a
  fronted grant's handle is swapped on the way out like any other client's.
- **No `agrep`/`aglob`/`als`** — pi itself shells out to ripgrep/fd; bespoke binaries
  only earn their existence where semantics differ from stock tools. The image ships
  `rg` + `fd`, and the bash tool description points at them.
- **`bash` is deliberately ungated** — no per-command permission or audit granularity.
  Gates are for outward effects (`send`, §9 gating); the workspace is the agent's own.
  (Both references promote file-ops to dedicated tools chiefly to gate/schedule them —
  a need we've explicitly declined for the exec plane.)
- Shims: every boot lays `aread`/`awrite`/`aedit` and `fetch` under `{dir}/system/bin` as
  `deno run` shims of the package's `bin/afs.ts` and `bin/fetch.ts`, addressed where the package is — a checkout's file or
  the registry's URL — so the tool an agent runs answers for the version that booted. A shim
  runs as the agent's uid out of the harness's own module cache (`DENO_DIR` pinned in the
  shim line, `--cached-only`, the cache warmed at boot): the agent's uid has no cache of its
  own and no road to the registry, and the pin stays in the shim so the agent's own deno is
  untouched. `aread` reads a `storage://` uri through the agent's door (`object`,
  door.ts), which answers only when an event the agent can read references the object,
  and `--to <path>` lands the bytes for a program that needs a file. The shim finds the
  door where the shell is: `$HOME/door.sock` in a bubble or a container, whose HOME is the
  agent's folder, else beside the agent's own `bin/` on the PATH every spawn is issued,
  wherever the shell stands. PATH widens by scope — `{dir}/system/bin` (the harness's),
  `{dir}/shared/bin` (the org's, `gws`), `{dir}/agents/<id>/bin` (the agent's own), then the
  system's — narrowest first, so a wider layer is reachable but cannot shadow a harness
  contract, exactly as the doc cascade resolves. The binaries'
  *contracts* are the spec the db substrate's helper functions mirror later (§9 symmetry).

**Not tools** — deliberately, per the substrate principle (a generic tool + a skill
beats a bespoke tool):
- **Scheduling** = write a timer row (control-plane SQL/RLS) or `at`/cron (files/OS); a
  firing peripheral runs it (§2 clock). No `schedule_*` tool — a **skill** teaches it.
- **Background processes and watches** = `bash` with a short `wait` (and a `wake`), its
  end and its lines told as updates; `aread`/`tail` on the spool for the rest. No
  `check_output`/`kill`/monitor tool — the agent owns its processes via bash.
- **docs / memory / cron reads/writes** = substrate CRUD via the one primitive: `bash`
  (`aread`/`awrite`/`aedit` on files) or `read`/`write`/`edit` (the same contracts as
  functions on db).
  render reads them the privileged way — the in-process `Docs` port, not the agent's tool.
- **reply / spawn / handoff / ask-principal** = `send` (+ routing). **soft-stop** = stop
  emitting + `bash` kill. **doc-read** = the substrate read.
- **HTTP** = `bash` + the `fetch` binary. A tool exists where a call needs main's
  authority — the log, the agent's identity, the gate, the scoped port — and an HTTP call
  needs none of it: the credential boundary is the egress proxy, which fronts a grant as
  a handle in the agent's environment and swaps it on the wire whatever client sent it.
  A tool that injected the bearer itself would stand a second boundary beside the one
  that already holds, and could not be piped, looped over, or run from a script.
- **MCP domain tools** (calendar, CRM…) = **dynamic per agent** (from tool-docs), credentials
  injected by nu (§8) — real tools, but wired at runtime, not part of the core surface.

So the core surface is **`send` · `search` · the substrate primitive (`bash` / the doc
calls)** + **`cancel`**, which acts on the agent's own standing state (an open approval or
a send not yet out, §9) + dynamic MCP. What is due at a time is a reminder on a dated line
(§10). Everything else
is helpers (binaries/functions) + skill.

### The door (`src/door.ts` + `src/script.ts`) — a script's syscalls are tool_use events

A script an agent runs (`deno run job.ts`, foreground or `&`) reaches the log the way the
model does: **as a gated tool call**. `agents/<name>/door.sock` — one unix socket per
agent, served by main — takes `{tool, input, bash?}` and makes a **`tool_use`** in that
agent's name under a synthetic turn key (`job:<id>`, one per connection: a turn no session
ever held, so no step of the mind claims it). The same permission table rules the use and
the same branch `act` answers a fresh call with answers it, and the script reads that
answer; the model reads what the script printed, and narrates it to its principal ("sent
5 reminders; the one for Juan Pérez failed"). One gate, one table, one audit trail; the
door's whole authority is the session's runner acting as this socket's agent, and it holds
the agent's **scoped** port (§6), so even the boundary writes under visibility.

**Identity is the socket's.** The protocol has no field a script could claim an identity
in; the door stamps `agent` from the path it serves. Under the container split each
`agents/<name>/` is owned by that agent's unix user, so *connecting* proves you may —
filesystem permissions are the authenticator, no peer-credential syscall needed. Locally
one user owns everything: a bubble's view holds the agent's own folder and no peer's, so a
bubbled shell reaches its own door alone, and a bare shell reaches every door, where the
door is convention, like the rest of the exec plane. Under Postgres the door gives way to
RLS — the script client is unchanged. The same identity is the whole of the door's one
call on the root side, the `secret` op: an operation of the secrets service (below, "The
secrets service"), done for the socket's agent with a secret its shell never holds, and
naming no session.

**Each socket has one voice.** main serves each agent's door on two: the agent's own, in
its folder, which takes what its scripts ask — `call`, `object`, `secret` — and the
principal's, `run/doors/<name>.sock` (`principalDoor`), which takes what a person says and
watches — `message`, `permission_response`, `control`, `tail`. No verb is on both, and one
sent to the other's socket is refused before the rest of it is read, so nothing an agent
runs answers its own card, or speaks as its principal, through the door it is given. The
principal's is in the harness's own `run/`: 0700, the org's user's, absent from every
bubble's view, so wherever the exec plane fences an agent's shell, that shell does not
reach it; a gateway's sandbox reaches neither. **With no sandbox an agent's shell runs as
you and reaches the principal's socket as you do: there, that it does not approve its own
steps is a convention.** `liquen cli`, `liquen repl` and `liquen log tail` say they are
for a person when an agent's shell runs them (`forPerson`), which is a word on what the
door is for and holds nobody.

**The door is also the attach seam.** An interface — the REPL, a one-turn CLI, whatever
else — never holds a log handle: it speaks to its agent through the principal's socket, by
its four verbs: `message` (the principal's half of the complex, no `turn_id`), `control`
(the principal's hard stop, typed — `cancel` cuts the session's running turn, §2),
`permission_response` (a gate answered: the principal's line, read against the open cards
by the same rule the mirror reads a surface's by), and `tail` (the agent's scoped view
pushed from a cursor, model deltas riding the same wire — `onDelta` is a fan-out over the
tailers; its `recall` asks the reply to carry the last N messages of that session's room —
both halves of every complex, read off the scoped view like anything else — which is how a
surface that only ever holds the present opens knowing what was said through it; its
`model` · `effort` · `provider` are what the session thinks with for as long as the
connection lives — `liquen repl --model … --effort … --provider …`, the CLI alike —
checked as boot checks the roster, so a provider that cannot run the model at that effort
refuses the attach, and the hang-up puts the roster's values back; the tune lives in main
alone, laid back over the row each time a store write retunes the agent, and the store's
settings stay what the daemon thinks with on its own).
The tail also carries the turn's **edges**: `{status: "busy"}` when a turn begins,
`{status: "idle", after}` when `decide` answers `ignore` — the one fact an attach client
cannot compute, since only the deciding read runs under the lease. `after` is the last
event that read saw, so a client that wrote id M knows its line was weighed once
`after >= M` (UUIDv7 order) — an address comparison, never a judgment. Edge-triggered and
ephemeral like a delta: never stored, correctness never rides it. The door discloses the
whole session; what to do with a gate, `<|SILENCE|>`, an error row, or an idle over an
open approval is each interface's decision. A terminal surface owns its input line for the
same reason (`line.ts`): raw mode is what makes an arrow a movement rather than three bytes
of message, and a line the principal is half-way through survives the transcript printing
above it, under a rule that keeps the transcript's last `❯` and the line's empty one
apart. That surface opens on the tail's recall twice over: the room as it stands, and,
under the arrows, the principal's half of the messages in it. **The recall is what
HAPPENED, not only what was said**: the calls the agent made, how they went, the cards it
raised and the verdicts on them ride back with the words, and a card nobody answered
joins the surface's pile, so `/y` after a reopen answers what was asked before it. A
recall of messages alone hands back a mind that only ever talked, and drops the approval
still waiting at the moment its principal reopened the surface to look for it. **The
transcript is append-only**: a row written is a fact about what happened and is never
rewritten, so only the row being written may still change, and a recall of a window prints
exactly the rows the live screen printed for it (`paint.test.ts` holds the two to one
string). An approval is therefore two rows, each bought by its own event — the ask, and
later the answer — and never a mark added to the ask once it is settled; whatever is true
only for now, which cards are open and what answers them, is the surface's to show on the
input line, the one line allowed to move. The ask is named by the call's handle (the
`shortId` the anchor lists it under and `cancel(id)` takes), so the agent's own sentence
about a card and the row on screen point at the same thing, and the REPL's `/y <handle>`
is its way of quoting the card it means. A call the surface has already printed is not
printed again on its card: the card adds where it lands, the address the model's words
could not carry, and the account it goes through where the agent has more than one. Recalled
and live read the same: every message line is dated in the org's clock — a recalled row by
the clock that wrote it, a live block by the clock it opens on; the deltas inside need none —
and who spoke is a mark and never a name: `❯` heads the principal's line, `•` each block of the
agent's, a blank line between blocks; the agent's markdown is shown as terminal styles as
it streams (`md.ts`), a span the moment it closes; a turn that says nothing paints
nothing, so an idle hour leaves the screen as it was. **The painter asks for a shape and
the surface prints it**: `prompt` closes the row, `gap` leaves one blank row under what was
said, and each writes only what is not already standing — only the surface knows where its
cursor is, and a painter writing its own newlines would be a second guesser of the same
blank line, which is how a transcript grows an empty column. What a surface
remembers it remembers out of the log, never out of a file beside it. The daemon's life derives
from the same connections:
`liquen start`'s main runs regardless, while one an interface raised (`main.ts --ephemeral`)
reaps itself after a linger with zero attachments — and "is one running?" is a
`connect()`, never a `stat()`. That main runs alone, with no connectors, edge or tunnel,
so the REPL that raised it says on entry that the world is not connected: a send waits in
the log until the org is started.

**Watching is a tail that says nothing.** `liquen log tail` is the door's plainest client: it
opens the session's tail with `observe` and sends no other verb — no line, no verdict, no
cut, no model — so nothing it does reaches the agent. An observer's tail carries what a
watcher needs and a principal's surface folds away: the recall holds the thinking too,
the reply the spend of the steps it recalled, and each model call's spend crosses as
`{usage}` the moment the step it paid for has crossed that tail — metered before its step
lands, held until then, so it stands under its step and never reaches a tail that does not
hold the step. The painter draws it watching (every outcome a row, with the run's facts);
`--json` is the same rows, one object a line, for a program. A watcher never raises a
daemon: a boot answers whatever the log owes, and watching must never be what set the
agent working.

**A turn is read back, never tracked.** "Turn" has no row (§5): `turns.ts` derives one from
a session's room the way render derives the boundary — the steps (`turn_id`) from the look
that opened it to the closing, terminal error or cut that ended it, its opener the news its
first step read last (`extra.consumed`), its cost the spend its steps metered, and the
checkpoints written after it priced beside it. That one reading is main's line in the run
log when a session falls from busy to idle, `liquen log turns` over history, the turns
`liquen status` reports beside the lease, and the document `liquen log export` writes of
one. The room is walked back by id, and each turn is emitted once the rows before it are
read and let go once emitted, so a read reaches as far back as the room goes and holds one
turn: the reader stops it at a count, a time or the turn it names.

**What a turn read is a hash per input, stamped when it changes.** A step's request is
made of documents, tool specs, the programs on PATH, the agent's settings and the package;
xi hashes each (`inputs.ts`) and nu stamps the whole set on the step's first row
(`extra.inputs`) only when it differs from the last set that session stamped. The log
then says which turn first read an edited instruction or a swapped program without
holding a copy of either, and it says it the same over files or the docs table.

**The rest of the reading is `liquen log`'s views, each a pure function of rows.** The
errors group by message with what varies masked; the calls join each `tool_use` to its
latest result; the egress proxy's requests are a telemetry table beside `usage`
(`egress`: method, host, path, status, the grant's agent — never a header or a body),
matched to turns by time; and spend is priced at read time from rows that carry the day
a price took effect (`prices.ts` and `system.prices`), so a corrected price reprices
history and a call nobody can price is counted as unpriced, never as $0.

**What a model was sent is kept, and can be sent again.** The log says what happened, and a
request is more than that: the instructions of the day, the tools, the anchor, who was who.
So each think's and each checkpoint's is kept as it goes out (`transport/kept.ts`), in
render's own shape whichever provider it goes to, and its answer after it, or how the call
failed. A request repeats nearly all of the one before, so it is kept as its blocks, each
once under its hash, deflated, and a row that lists them in order (`store/requests.ts`): a
step costs what it added. A picture is kept by its uri, which names its bytes. What is read
back is held to the hash of what was sent. Two tables beside `usage`, and never the log:
keeping one wakes nobody, and one that cannot be kept costs its call nothing.

`liquen log request <step>` prints one, and `liquen replay <step>` sends it again, to the
same model or to another (`--model`, `--provider`), and prints both answers. A step is named
by its id, its handle, or the id of a call it made, which the call's command has as
`LIQUEN_JOB`: whatever a command stamps with it leads back to what the model read when it
chose that command. A replay runs no tool, writes no row and is metered as `replay`. A seal
is its provider's (§5), so a request that crosses between Anthropic and Google goes without
its reasoning, and Google, which refuses an open turn's call with no seal, is given the word it
takes for one. `--rebuild` sends the step drawn anew by the render that runs now
(`rebuilt.ts`): the system, the tools and the instructions are the ones it had, and its
messages come from the rows its window held, read no further than the last event it read,
with what the log does not hold (the anchor's lines, the roster, the accounts' names) as the
request kept it. The same code over the same rows draws the request itself, so a difference
is render's, or a row's that moved since. A checkpoint is only sent as it was.

**Presence is a typed fact in the mind, and a message on the wire — the gate's own
shape.** As a turn starts a kind of work, main writes a `delta` event into the mind's
room (`connect/presence.ts`): one data part naming the kind, harness-authored, once per
occurrence, the stream turning to the kind from another (a step's thinking after the last
step's words or call, a checkpoint's next try). What it names is the agent's `presence` level (config, per agent):
`off` names nothing; `waiting` and `tools` name `thinking` and `checkpoint`. The calls are
the mirror's own: each crosses where it lands, as `[agent working...]` at `waiting` and by
name at `tools`. Only work somebody asked for speaks: each decision carries its cause (`causeOf`),
`asked` when the principal spoke in the mind's room or the harness asked there (a reminder
coming due, a ruling on an ask), `world` when only other rooms did. The cause belongs to
the stretch: an unload, the turn over its notice and the checkpoint after it carry none of
their own and keep the one before them, however long the turn before them ran, so a
stranger's line in a group wakes a mind that thinks, memorizes and compacts in silence,
and the principal's question is followed by every word of the work it set off. A word the
principal speaks mid-stretch makes it theirs, and the kind running is said at once: that
is when they wonder why the answer is late. That is all the log holds. The mirror crosses it to every
live surface exactly as it crosses a `permission_request` — as a tagged line the surface can
show, `[agent thinking...]` or `[agent compacting...]`, the whole
line being the tag — and
that CC rides whatever dispatcher already serves the surface. No typed event ever touches a
wire, in either direction; a wire's only currency is a message, and the mirror is the one
translator. Nothing about it is a connector's business — a connector that is a serverless
function gets presence for nothing, which is what settles the design — and the platform's
echo merges into the CC by `external_id` exactly as every other echo does.

What keeps the words out of the mind is the type. Every reader of the mind is an allowlist:
render draws no block for it, `newsOf` counts only messages and alarms, `relevant` says no,
and `search` reads messages. So the event renders nowhere, is not news, wakes nothing, and
cannot be found, with no predicate to maintain. The CC carries one mark, `extra.delta`, for
one reader: the sweeper never re-offers it, because a durable queue exists to deliver
*later* and a `[agent thinking...]` delivered an hour late is worse than one never
delivered. Ephemera fails once, quietly.

Where a presence line goes is therefore not presence's question at all: the mirror's
fan-out rule decides — the agent's live alias bindings, for the MIND session only, so the
principal's own surfaces hear it, a group never does, and a named session says nothing
because it is mirrored nowhere. Whether one is written is the level's, and never while no
surface is bound, since a fact nobody can hear is not worth a row.

**Discovery is a skill, not a file.** The agent is taught two lines — import `bind` from
`@liquen/liquen/script` (the package export of `src/script.ts`, which the org's `deno.jsonc`
resolves from anywhere under it) and `bind` it to `new URL(".", import.meta.url).pathname` —
and writes them into the script it was writing anyway. The script's location is the whole of its addressing: it needs no
configuration to find the socket, and it can only ever find its own. A stub generated into
the folder instead would be one more artifact to keep in sync, and it read as furniture the
agent walks past rather than a capability it reaches for — nothing announced it. What
teaches a capability is a skill. The client is the
model's own vocabulary (`SendArgs`/`SearchArgs`/`ContactArgs`, one set of types), and
**every verb is the same wire op**: the door answers the call with the branch `act`
answers a fresh call with (`answerCall` — the same checks, the same table, the same card,
the same execute, on the session's runner) and replies with the answer the model would
have read: search's page, a send's receipt, `pending_approval` for an ask. The use and
everything its answer wrote land in **one write**, so no turn ever finds the use
unanswered and runs it again. The door answers outside the turn lease, which is what lets
a foreground script wait: it runs *inside* a bash call that holds the lease, and a call
that waited on the next turn would wait on itself. One path means one law: a policy of
`ask` on *any* tool — search included — rules a script's call exactly as it rules the
model's, and a search executes with the agent's eyes, no wider. **What comes after the
answer is the mind's**: a gated ask crosses to the principal as the usual card, a verdict
hours later runs through the errand path (§9 gating), and a send's fate arrives as an
update; each wakes the agent, and the script is never re-run.

**A script's calls fold into its bash call.** Every process of a bash call's job carries
the call's id (`LIQUEN_JOB`), and the client sends it with each call: the use and its
answer carry it as `extra.bash`. Such an answer is no reason to wake (`quiet`, and
`relevant` lets neither row invoke anyone), because the script already holds it and what
the script prints is the bash call's own output. The window draws the pairs nowhere and
folds them into one line under the row that closes them: the bash call's answer for the
calls made before it, the job's final word for those a script that outlived the answer
made after it. The line counts the calls by tool, says how many failed and how many asked,
and quotes each failure, named by its call. Each fold counts only what the log held
before the row it sits under, so the window only grows. A call that names no bash call (a
script someone ran by hand) welds to its answer like any call, and wakes the mind to
narrate it.

### Storage ports & backends (SQLite ⟺ Postgres — one SQL substrate, two coordinators)

The durable store is **SQL on both tiers**; only the coordinator differs. Locally the
**embedded SQLite engine** (`node:sqlite` — in the runtime, so it survives `deno compile`
with no external lib) provides it — WAL + `busy_timeout` serialize writers, dir-watch on WAL
commits is the change feed. On Postgres the **server** does — MVCC, LISTEN/NOTIFY·Realtime.
Because both are SQL, the local→edge jump is small. mu/nu/xi and run-to-quiescence are
identical; only the **ports** differ:

**The flattened `events` table** (open-bsp lineage — every queried scalar is a column):
`id` (uuidv7 pk — identity, internal-schema-only) · `external_id` (the platform id — the
upsert/merge key, mutable) · `type` · `service` · `connection_address` ·
`conversation_address`/`_name`/`_kind` · `session_id` (harness session) · `sender_address`/
`_name` · `agent_id` (null ⇒ the world wrote it; ≠ mine ⇒ a peer agent) · `timestamp` (event
time) · `created_at`/`updated_at` · `text` (derived from parts — the search column) ·
`parts` (the event body, JSON array; absent = a merge-only draft) · `payload` (what the
event MEANS: action · refs · turn keys, §3) · `extra` (the sidecar) · `status` (the
delivery-lifecycle JSON: `{state, <state>_at…, attempts?, error?, error_code?}` — receipt
stamps scalars in a DM, per-participant maps in groups, json_patch-merged on update; the
sweeper selects on `state` and an expression index over it). Wire ids are `*_address`
columns; `id` stays internal.

**The store owns `id`.** The column is `id uuid DEFAULT uuidv7()` on Postgres, and the SQLite
adapter is the *same DDL* (it binds a `uuidv7()` function, so the default is real there too).
Producers publish a **`Draft`** — an event without an id — and `publish` returns the stored
event with the id the store assigned; an explicit id is still accepted, as in any INSERT that
names the column. Three consequences: **(a)** every row's id is a UUIDv7 by construction, so
**append order = `ORDER BY id`** — that's the read order and the subscribe cursor, and no
`rowid` is needed (a SQLite-only crutch from when producers minted their own, possibly v4,
ids); **(b)** an upsert that MERGES returns the *surviving* row's id, so a dispatcher never
walks away holding an id that was never stored; **(c)** ids are minted while the write lock is
held, so mint order = commit order, except for two processes writing in the same millisecond,
where only the random tail separates them. That sub-ms inversion is accepted: it's below the
resolution of anything that reads the log, a subscriber gets both rows, and **what the agent
sees is ordered by `timestamp` (real-world event time), not by `id`** — `id` orders *storage
and delivery*, `ts` orders *the world*.

| port | SQLite (embedded, single container) | Postgres (server, edge / multi-instance) |
|---|---|---|
| Log · publish | **UPSERT on `external_id`**, id from `DEFAULT (uuidv7())`, `RETURNING id`: new ⇒ INSERT (wakes) · known ⇒ MERGE `payload`/`status` via `json_patch` — no new row, no wake | the same upsert, `INSERT … ON CONFLICT DO UPDATE`, `json_patch` defined in SQL with SQLite's semantics; writers take turns on an advisory lock and mint the id inside it |
| Log · read | indexed `SELECT … WHERE`, `ORDER BY id`; a room is read by its own index, `(conversation_address, id)` | the same builder over a `jsonb` dialect (the law in the WHERE; RLS on the edge tier); a JS filter walks a server-side cursor |
| Log · growth | native indexes — no scan, no segment rotation | table partitioning |
| Log · subscribe (the trigger) | dir-watch (WAL commits) + poll backstop, cursored on `id` — seeded **synchronously at subscribe time**, so everything appended after `subscribe()` returns is delivered. A subscriber that asks (`updates`) gets a second cursor, `(updated_at, id)` over rows whose lifecycle moved after they landed — the dispatcher's, never a mind's. The poll looks back 5 seconds behind either cursor for what comes late, and gives each row once, whatever was given before it: a row whose room opens to the subscriber just after it lands, or one landing under another that two processes wrote in one moment. A room that opens later than that is read in the window, at the next wake or the clock's. A listener that throws on a row is said in the log and gets the next one | `LISTEN` on `<schema>.events`, rung by a statement trigger on INSERT and UPDATE, with the same poll behind it and the same two cursors; the seed is a query, and this process's writes wait for the seeds in flight |
| retry / echo / edits (ONE mechanism) | the `external_id` upsert-merge above: a retried delivery, an edit, and our own dispatched artifact looping back all MERGE into the row | same, engine-native |
| delivery bookkeeping | `setDelivery(id, {external_id?, status})` — an UPDATE; backfills the echo key after dispatch; reaches the update stream, wakes no mind | same + `AFTER INSERT`-only trigger for minds |
| the dispatch sweeper (§5) | one UPDATE on the tick (`store/sweep.ts`): transiently `failed` → `queued`, the backoff ladder in the WHERE, an expression index on `state` | the same statement under pg_cron |
| retention (`system.retentionDays`) | main's daily pass (`store/retention.ts`): the content of rows past it cleared in batches, under `secure_delete`, the WAL truncated after | the same UPDATEs; the old tuples are dead and left to vacuum |
| privacy (`scoped(log, policy)`, §6) | the policy bakes into the port: reads filter BEFORE the window limit, writes are checked before landing (`WITH CHECK`), each agent's subscription delivers only its view | RLS (`USING`/`WITH CHECK`) + the agent's own credential — the wrapper vanishes |
| Stream | in-process EventEmitter → SSE | Supabase Realtime |
| the turn lease (§2) | a `locks` row **in the same DB** — `INSERT … ON CONFLICT DO NOTHING` to take, one atomic `UPDATE … WHERE seen <= cutoff` to steal a dead holder's, `DELETE` to release | the same row; a turn's last publish reads it `FOR UPDATE`, so a steal waits for the release |
| reminders / clock | dated lines in the docs + main's tick | pg_cron / pgmq |
| locks / atomicity | transactions (WAL + `busy_timeout`) | transactions · an advisory lock per writer section |
| agents (`store/agents.ts`) | `agents` table in `log.db`, MIRRORED from the `agents/` folders at start (§9 framework way) | `agents` table (openbsp lineage) |
| blob | filesystem | object store |
| search | `LIKE` (v0) → FTS5 | FTS / pgvector |
| producers & dispatchers | separate processes, shared `log.db` | separate processes via DB |

- **JSONL was the bootstrap, now dropped.** A flat append-only file was the simplest thing to
  get the harness alive and readable — but once it needed indexed reads, an idempotency index,
  updatable delivery bookkeeping, and privacy-filter-at-source, it was hand-rolling (worse)
  versions of database features. SQLite *is* those, embedded, single-file (the DX is kept), and
  a small jump to Postgres. The lost "just `cat` it" was never real: the agent can't read the
  raw log anyway (it holds other principals' private events — `log.read` is the privacy
  chokepoint), and a multi-producer log is human-unreadable regardless of format. Readability is
  served by an **export** (`liquen log export`, the log as documents), not by the
  on-disk format.
- **SQLite hardens "the sandbox never writes the durable store."** With JSONL the agent's `bash`
  could in principle `echo >> log.jsonl`; a binary SQLite db it has no tool for and no business
  touching — it reaches the log only through `send`/`search`. The exec plane's *workspace* stays
  filesystem+`bash` on both tiers (ephemeral scratch, §9); only the durable store is SQL.
  Scope precisely: the principle covers the **log and credentials** (broker plane). **Docs are
  the file plane** — agent-editable state, written with plain `bash`/`aedit` under unix
  permissions (below), no dedicated write tool and no port mediation.
- Producers and dispatchers are **separate processes sharing `log.db`**; concurrent publishes
  serialize on SQLite's WAL lock — no central writer, no funnel.
- **The log forgets what was said, when the org says so** (`system.retentionDays`, null
  by default: it keeps everything). What a log does not hold cannot leak, so past the
  retention a row keeps its skeleton — id, `external_id`, type, service, addresses, names,
  sender, stamps, `payload`, `status` — and loses its content: `text`, `parts` (a message's
  `[]`, any other row's first part a frame with nothing in it, so a reader of the row's type
  still finds the part it indexes) and the `extra` keys that are words (`sender_about`,
  `reminder`, `paths`, `unreadable`, `raw`). The row is stamped `status.expired_at`, so a
  line reads `expired` in a search page rather than as one that said nothing, and a
  redelivery of it merges into the row (the `external_id` dedups it, nobody wakes) and
  brings back none of its words. Expiry needs both the event time and the landing past the
  retention, so an import of old history stays whole as long as anything just received.
  Its `refs` go with it, so a kept object only expired rows name is let go by the hourly
  sweep (§8), and one a live row names stays. Never cleared, however old: what a window is
  built from — in each session's own room the newest checkpoint and every row after what it
  covers, and every row a running session's window and `<before>` read (`builtFrom`,
  read by main) — and what is still in play: a send still offered or that the ladder
  offers again, and its call; an open ask and its call; an allowed call still owed its
  outcome, and its ruling; a call answered async with no final word; a calendar event
  still to come. `usage`, the vault, the docs and the configuration are not the log's
  words and are never touched; the egress proxy's requests as old are deleted. A kept model
  request goes whole once the oldest line it carries is past the retention, by the same two
  stamps, and its blocks with it but for those a younger request carries, so no word
  outlives its row there; a window that still holds such a line has its requests let go at
  the next pass. main runs
  the pass at its clock's first beat and daily after, reading the knob at each pass (a
  reload applies from the next one), under a `retention` lease so two processes never
  pass at once, and says each pass in the run log in counts. It goes in batches of a few
  hundred rows, a transaction each, so no writer waits on it long. On SQLite it runs with
  `secure_delete` on, so the freed bytes are zeroed in the file, and ends with a
  truncating WAL checkpoint; on Postgres the same UPDATEs leave dead tuples, and their
  bytes are gone once vacuum reclaims them.
- **One opener** (`src/store/mod.ts`): every process of an org — main, the scheduler, each
  connector, the doors — reaches the log, the vault and the docs through `openStore(root)`,
  which reads the catalog's `deployment.database` and `deployment.docs` and answers the store they
  name; a process never learns which engine it got, and `liquen status` prints the same
  lines from either. `sqlite` is SQLite under `data/log`; a Postgres URL (its password in
  `PGPASSWORD`, `?schema=` for one schema of the database) is the adapter below. The docs
  are files under the data root, or the table's rows, and the store's `docs()` carries the
  agent's reach into the table where that is where they are.
- **The Postgres adapter** (`src/store/pg/`) is the same ports over a server: `openPgLog`
  and `openPgCredentials` open a store in one schema of a database, and the schema is the
  SQLite one column for column — JSON as `jsonb`, lease stamps as `bigint`, every text
  column `COLLATE "C"`, so ids, timestamps and keys compare byte by byte as they do in
  SQLite. What the shared SQL calls and Postgres lacks is defined in the schema: `routed`
  and `instr` for the law, `digits` and `same_handle` for the roster views, `fold` for
  names (its mark class is `\p{M}` enumerated by the runtime, so it strips what the code
  strips), `json_patch` for merges. A NUL in a draft, and an emoji cut in two, land as
  U+FFFD on both engines (`scrub`), since neither `text` nor `jsonb` holds them. Rows come
  back as SQLite hands them (JSON as text), so both adapters share the row mappers
  (`src/store/events.ts` and each port's own), and the locker is one implementation over
  each engine's lease rows (`LeaseRows`). Both adapters run the same suites
  (`src/store/suite/`). The schema carries its version on both engines, in the manifest
  (`schema`): opening a store behind the code's `VERSION`
  raises it in place under the setup lock, and a store ahead of it is refused as a newer
  liquen's.
- **`store/agents.ts`:** the roster and the org's configuration — `agents`, each agent's
  identity, its mind session (`mind`), who steers it and its backlog floor; `config`, every
  setting a leaf; `manifest`, what the org has taken from releases (the catalog below).
  The tables are primary: a put upserts and never deletes, and `dropAgent` is the one
  removal, total. Ingest/dispatch/main all read the roster; machine-discovered account
  bindings live on the connections map (§4), keyed to the same names, by a foreign key. Named `agents` (not `principals`) deliberately — agent↔principal
  is N:M in the limit (an agent managed by many or any principals), so the *agent* is the
  entity. `MainConfig.principals` remains the in-code seam (tests); process
  bootstrap (data dir, API key) stays env — it exists before any substrate is open.
  **An agent IS its row** — identity, bindings and `settings`, the resolved config its
  sessions run with (`AgentSettings`, `store/agents.ts`); docs, workspace, memory may all
  be empty and the agent still fully exists (agents start blank). main builds the running
  agent by reading the row back, never from what it compiled, so a host with nothing but
  the store — a cold isolate — builds the same one. Everything else is a *projection* of
  the row onto the substrate: its log streams and turn lease; its policy (`readable`/
  `writable` from bindings + the connections map, §6); on Docker a **legit linux user**
  (the row is the passwd entry, `useradd -m` is provisioning — unix-safe names / a reserved
  uid range decided at provisioning, not in the registry); on Postgres a **DB role / JWT
  claims** (the row mints the credential). One derivation chain on every tier:
  registry row → policy → credential.
- **Tool-adapter principle**: a tool's *schema* is backend-agnostic; its *implementation* is
  a per-backend adapter behind a port (`system cron vs pg_cron` = one tool, two adapters).

### The edge tier: main dissolves into the database

On Supabase the change feed is neither `NOTIFY` (a hint capped at 8 KB, no replay) nor
Realtime (RLS + one `eq` filter — an org harness wants *everything*): it is an `AFTER INSERT`
trigger doing **`pg_net.http_post`** into an **edge function**. Which means **main stops
existing** — every piece of it is already something the database does better:

| main (container tier) | Postgres tier |
|---|---|
| `log.subscribe` + cursor + synchronous seed + poll | the trigger IS the delivery — no subscription state at all |
| the fan-out (`for each agent: invoke xi`) | the trigger's body, one `pg_net.http_post` per registered agent |
| the future class pre-filter | the trigger's `WHEN` clause (pure over the NEW row — that's the constraint it must keep) |
| `readable`/`writable` (`scoped`, §6) | RLS, engine-enforced (the trigger body re-uses the same predicate function for economy — shared predicate, two call sites) |
| in-flight set + `stop()` | the platform's invocation lifecycle; safety is the lock TTL + steal-sweep |
| the poll backstop | `pg_cron` — a periodic poke, which is also the liveness floor (§2) |

So the split is: **main's roles are functions** that either host calls — the clock's beat
(`tick`, `src/tick.ts`: due wakes → alarms, unanswered asks → lapsed, failed sends →
queued) under main's ticker or a `pg_cron` job, and the named-session routing (`route`,
`src/route.ts`: pure over one row's address, what a trigger's body computes over `NEW`)
under main's raw-log subscription or the trigger — and **xi/nu/mu + the connectors become
functions** — `(Request) => Response` with injected ports, which the connectors already are
and which xi is one adapter-swap away from (`log` → Postgres, `lock` → an advisory lock or
`locks` row). The platform's function router is the edge there: `edge.publicUrl` is the
functions base (`https://<ref>.supabase.co/functions/v1`), each connector one function
named for its service, and the address grammar (§9, `/<service>/ingest`,
`/<service>/oauth/callback`) holds byte for byte with nothing forwarding at all. **The exec plane is one provider** (`Sandbox`, `src/sandbox.ts`):
`forAgent(id).session(sid)` is a session's shell and file scope, and the egress proxy
travels inside it because it exists for bash — the local provider starts it, a remote
sandbox brings its own, and a host with no exec plane has neither. The local provider runs
a shell bare, as the harness's user, or inside the agent's bubble (`deployment.sandbox:
"bwrap"`, below). The remote provider is
Cloudflare's (`openCloudflareSandbox`): one sandbox per agent behind a gateway Worker
(`sandbox/cloudflare/`, the Sandbox SDK's bridge), and a session's shell is the bash
contract carried by the scripts the harness sends (`src/exec/gateway.ts`) — the job shell
started in the container and waited on there, its files read back by a probe, `env -i` and
the issued names, the cwd a `cd` — so the container keeps nothing of ours but files and
the jobs that write them. The harness keeps each sandbox's life (`lease`): the agent's
first bash call starts it, and it stays on while a call runs or a job is followed, and for
`deployment.sandboxSleepMinutes` after the last of them ended. Only bash moves that clock. The
ambient probe runs at each step while the sandbox is on and never while it is off, since a
request is what starts a container; the first step past the window stops the container.
The gateway holds the same window counted from any request, carried on every call and set
on whichever container answered: a followed job's probe is such a request every
`REMOTE_PROBE_MS`, and a harness that goes quiet or dies still leaves nothing running
past the window. The platform keeps no promise past that: an instance can be replaced
(a host restart, an image rollout: SIGTERM, then SIGKILL after 15 minutes) and its disk
goes with it, so a job there can be lost however it is followed, and is told so. The
ambient block tells the agent the countdown, or that a job holds the sandbox on. **The runner is a
module** (`runnerFor`, `src/runner.ts`): a session is built from the store, the agent's
row and a `Host` — the ports a host wires once — so main and an edge function build the
same session from the same three things, and what main keeps of its own is the `Host`.
**Files are a port** (`Files`, `src/store/media.ts`): `resolve(ref)` is the `FilePart`
a reference sends as, the file kept in the object store as it is named, and the path the
agent named it by. The sandbox session carries the port because what an agent may attach
is the ground it stands on: one resolve (`groundFiles`) over the ground's reader and the
roots it allows, this filesystem with links followed locally, the gateway's reads in a
remote sandbox.

**A doc is a row with a handle** (`DocHeader`, `src/store/docs.ts`): the `docs` table's
columns and the adapter's address for the doc, which render prints and the agent's read
takes, one string — a home-relative path on files, the row's key on the table.

**The store's contract is its suites** (`src/store/suite/`): each port area's tests are a
function over a `Substrate` — a store nothing has written to, a handle per process, the
vault beside it — and an adapter is done when it runs them. The SQLite adapter runs them
under `src/store/*.test.ts`, beside what is the engine's own, and the Postgres adapter
runs them under `src/store/pg.test.ts`, against the database a test URL names.

Two asymmetries to plan around, not paper over: **(1) no bash on an edge function**, so an
edge-deployed agent can run connectors, dispatch, a verdict and a think, but the exec plane
(§9's substrate primitive) needs the container — or a sandbox service, which is a different
tool with different failure modes, not a port. **(2) Wall-clock limits** can kill a think
mid-turn — which the design already survives, because verdict-once + log-as-continuation was
built for crash recovery: the stale lock is stolen, the steal sweeps, the model re-decides.

### Substrate symmetry & security model

```
filesystem : bash+binaries : Unix perms   ::   database : the doc calls + functions : RLS/grants
       (mutable substrate + generic execution tool + engine-enforced permissions)
```

- **Sandbox never writes the DB** (invariant): durable self-state (DB) is separated from
  ephemeral task capability (sandbox). Self-modification is a *deliberate, gated act*.
- **Two-plane power mirror**: ephemeral scratch = max power / min gate; durable self =
  bounded, gated.
- **Security is substrate-native, not tool-identity** (tool gating is theater when a
  generic tool exists — deny Write, the model does `echo >`). Two orthogonal axes:
  1. **Access control** — filesystem: container (blast radius) + Unix perms + mounts/egress;
     DB: the agent role + RLS/grants (the engine bounds every statement the functions
     make). Full stack mirrors: RLS ≈ Unix perms · `EXECUTE` grants ≈ installed binaries ·
     `SECURITY DEFINER` ≈ setuid.
  2. **Outward authorization** — `permission_request` → human, for semantic effects with no
     substrate analogue (send *this* email, issue *this* refund). Unforgeable because the
     sandbox has no route/creds outward — `send` is the sole door.

| axis | protects | enforcer |
|---|---|---|
| containment (isolation) | host/tenant from the agent's **execution** | container / sandboxed DB — free |
| access control (Unix / RLS) | *what the role may touch* statically | kernel / DB engine |
| outward authorization (`permission_request`) | the *world* from the agent's **decisions** | harness + human |

Isolation and authorization **don't substitute**: "secure environment → lighter perms" is
true for exec (kernel handles it), false for control (only harness/human authorizes a refund).

### The execution boundary (hiding from bash is impossible — move the secret instead)

- **Arbitrary code execution = full access to the execution context.** `bash` *is* arbitrary
  code execution, so anything the *process* can reach — env (`printenv`, `/proc/self/environ`),
  readable files (`.env`, `/run/secrets/*`), the cloud metadata endpoint, mounted tokens — the
  agent can read. In-context or prompt-level hiding ("don't read the token") is **theater**,
  not a control (the substrate-native rule above, sharpened).
- **You hide a secret by moving it to a boundary bash isn't inside**, never by obfuscation.
  Two ways: a **broker** (the credential lives in a separate process/table the agent can't
  reach; the agent gets a capability — §8 `SECURITY DEFINER` on DB, a sidecar on files), or
  **egress-injection** (a proxy adds the auth header on the way out; the sandbox never holds
  the secret).
- **The credential-delivery rungs** (weakest → strongest; decided 2026-08-03):
  1. *Same-uid env injection at spawn* — hygiene, not a boundary: same uid can read
     `/proc/<child>/environ`, ptrace, or just re-invoke the injector. What the injected token
     decays to (scope × TTL × attribution) is service-dependent: pass-through (Slack) <
     expiring OAuth access half (refresh stays broker-side) < minted derived token (GitHub
     App installation, STS). TTL protects replay-after-exfil only — a live compromise just
     re-requests.
  2. *`secure_call` + conduit uids* — a wrapper runs the **allowlisted binary** as a
     per-service **conduit user** (`mu-github`…) that alone can read the token: root
     supervisor spawns on request over a socket (`SO_PEERCRED` = kernel-attested caller,
     policy from the registry row), `clearEnv`, conduit-owned `HOME`; stdio fds inherit, so
     `secure_call -- gh pr list | jq` composes. A real kernel boundary — but exactly as
     strong as the binary's resistance to argument injection (env scrubbed, config
     conduit-side), and **git collapses it**: an agent-writable repo's `.git/config`
     (hooks, `core.fsmonitor`) executes as the conduit. The §4 consumer axis becomes a uid:
     org/principal tokens readable by conduit uids, never agent uids — the matrix as
     literal file ownership (same move as docs-scopes → groups).
  3. *Egress proxy with header injection (MITM CA)* — **the one rung, for everything,
     live** (`src/proxy/`, mandatory at start): every shell, bare or in its bubble, is
     issued `HTTPS_PROXY` and `HTTP_PROXY` (both cases of the latter, since curl reads
     plain HTTP's only lowercase) with nothing left out of them — but in a bubble on a
     network of its own, whose loopback is its own and the proxy's this machine's, so
     `NO_PROXY` names loopback there — and a
     trust file — the system's roots followed by the liquen CA, minted once per install,
     its certificate under `data/system/` and its key under `data/log/`, which no shell
     sees: nothing trusts it but the children we hand it to, so
     it is plumbing that makes a tool accept our proxy, not a credential. The file is
     handed under every name the common clients read a bundle by (`SSL_CERT_FILE`,
     `GIT_SSL_CAINFO` — git's libcurl is built with a CA path of its own and never reads
     `SSL_CERT_FILE` — `REQUESTS_CA_BUNDLE`, `PIP_CERT`; `NODE_EXTRA_CA_CERTS` and
     `DENO_CERT` get the CA alone, each runtime adding it to its own roots) + a placeholder naming its
     variable (`GH_TOKEN=sentinel-GH_TOKEN`). **The proxy knows the agent from the
     connection**: each agent's shells are handed `http://<agent>:<nonce>@127.0.0.1:<port>`,
     which the common clients send as `Proxy-Authorization` on a CONNECT and on each plain
     request (curl, wget, git once challenged, pip and Python's `urllib`, Go, Deno, Rust's
     `reqwest`, npm, and Node's `fetch` under `NODE_USE_ENV_PROXY`, which the shells
     carry). A connection without the agent's own nonce is answered `407`, so a process
     outside the agents' shells reaches neither a grant nor a tunnel. The nonce and the
     port are kept beside the CA's key (`data/log/proxy.json`), so a job that outlives the
     harness reaches the next one at the address it was handed, and no shell reads a
     peer's nonce there; a `ca.key` or `proxy.json` an org keeps under `data/system/` is
     moved there when the proxy starts. The agent and the
     variable pick the grant: `frontedFor` fronts at most one row per variable for an
     agent — its own when it holds exactly one, the org's when it holds none and the org
     exactly one, the order its model keys take (`vaultKeys`): a member who connects a key
     of their own spends it, and one who has not spends the org's — so two grants on one host (the org's mailbox and a member's, a bot token and a
     user token) stay apart by the variable the agent reached for, and a placeholder for
     a variable the agent is not fronted answers `401`. The proxy terminates ONLY
     the authorities a fronted grant binds — where a placeholder can ride and the swap
     has to see plaintext — with a per-host leaf (`ca.ts`), on the tunnel's own socket,
     the decrypted stream handed to an HTTP server that listens on nothing, swaps the placeholder for a
     live token — refreshed broker-side against the vault, the refresh_token never
     leaving it (`grants.ts`) — re-originates over real TLS, and audits every request
     (method · host · path · status · agent, never the token). Plain HTTP arrives as
     requests in absolute form and takes the same swap toward `http://`, each request on
     its own, since a client reuses one proxy connection across hosts; a placeholder rides
     it only toward a host its grant names with its port, so a token declared for an
     HTTPS API is never sent in the clear; one that upgrades
     (a WebSocket, a dev server's reload channel) is bridged to its origin as it came. Every other tunnel is
     bridged blind to the origin and audited as the CONNECT it is: the world answers
     with its own certificates, so a tool verifying against its own roots (pip, python
     `requests`, npm) reaches it untouched, and one honoring the trust file reaches the
     fronted hosts too. A grant declaring no hosts binds every authority, and then every
     tunnel terminates. A grant may also declare paths (`extra.paths`): the token is then
     spent only on requests under them, by whole segments, so one key that opens every
     tenant of an API can be held to one tenant's `/organization/<id>/`; a path the origin
     could read as another (a dot segment, an escaped separator) is refused, not read. The sandbox never holds token material, binary-agnostic: the
     swap is a substitution over header values (the placeholder is the marker, not any
     particular header; an `Authorization: Basic` value is read decoded and encoded again,
     since Basic is an encoding — a scheme that signs over the token, SigV4, stays
     broker-side), so a new tool costs no proxy change — its connect door declares
     the placeholder's env var and the grant's hosts on the vault row (`extra.env`,
     `extra.hosts`; for a service with no connector, the shipped `token` door writes the
     row from a paste — the tool column of the §4 grid, one row and nothing else), main
     fronts what's declared PER AGENT, read off the vault at every spawn so a grant stored
     while the org runs is in the next command's pocket — the agent's own row, else
     the org's, never a peer's (`frontedFor`), and the audit's agent is the connection's
     — and the swap refuses any dial outside the declaration (so a placeholder can't be
     aimed at an echo endpoint to read the token back). A host in the declaration may carry a port, which then binds that port alone,
     so a grant can name a local service (`localhost:8080`). **git over HTTPS** needs each
     piece in git's own terms: it trusts the bundle by `GIT_SSL_CAINFO`; it sends a
     credential only once challenged, takes it only from a credential helper, never from
     the environment, and sends it as Basic (`x-access-token:<token>`, the one form
     GitHub's smart HTTP reads); and it speaks to the repo's host, not the API's. So a grant
     for a git host names that host (the GitHub connector's rows name `github.com` beside
     the API's), and an agent fronted such a grant is issued a helper for that host in
     git's config list, after any list its `export` hands it (`GIT_CONFIG_COUNT`, read
     after every config file, so an empty `credential.helper` in one clears nothing of
     it), which answers `get` with the placeholder; the proxy reads it out of the Basic
     header like any other (`GIT_HOSTS`, `sandbox.ts`). The proxy terminates an authority
     for every agent once any fronted grant names it, so an agent fronted no GitHub grant
     meets the liquen leaf on `github.com` too, and clones a public repo through the same
     bundle. The proxy fronts credentials
     and fences nothing of the world: it dials what it is asked, and what an agent reaches
     is its sandbox's to say (bare: everything; a bubble: below; a container: its network's
     policy). This machine is the one fence, for bubbles on networks of their own: the
     proxy is their one way to it, so it refuses it to them as their network does
     (`proxy/machine.ts`: a name resolved once, refused when an address is this machine's —
     loopback, the unspecified address, any of its interfaces' — and the address checked
     the one dialed where the proxy dials itself); elsewhere it dials this machine's loopback
     as readily as the world. A dial that fails or is refused says why, as its status line's
     phrase and its body, and is audited like a request. A client that leaves ends what its
     origin was asked, and a request nobody answered is audited all the same, since its
     token may have gone out: `499` when the client left, which may have been before its
     origin was dialed, and `502` when the origin failed. A connection with no request under
     way for a minute is closed, wherever its client stopped (`IDLE_MS`); a tunnel bridged
     blind is under way while it is open. The terminated plaintext is where further policy
     (method/path) would attach.
     Not the nicest (CA to manage, cert-pinning
     fights) but the most secure, with no per-service tiers and no interim mechanisms;
     rungs 1–2 above are recorded as the analysis of why they lost, not as options.
- **A grant is re-issued by one process at a time** (`grants.ts`). Every process that
  spends grants holds a broker of its own — main's proxy and its rooms, each connector's
  dispatch, poll and webhook — and GitHub's user tokens and Microsoft's rotate the refresh
  token at every use: spent twice, the second spend is refused as a revoked grant is, and
  the account reads signed out. So the re-issue is claimed in the vault (`reissues`, one
  statement on either engine): a row held for the issuer's round trip, never an open
  transaction, lapsing past the issuer's timeout and the write after it, so only a holder
  that died loses it. Under the claim the row is read again, and a token another process
  wrote meanwhile is spent as it is; a caller that finds the claim held waits for that
  token; a refusal is believed only of the refresh token the row still holds. A stopping
  process settles its brokers before their vault handles close: the issuer may have
  rotated a pair whose write has not landed, and that pair is the grant.
- **Smuggled credentials** (the proxy's complement): the proxy protects broker-held
  secrets from the sandbox, but cannot stop NEW secrets being born inside it — e.g. the
  agent social-engineers the principal into `gh auth login` (or a pasted token) so a real
  credential lands in agent env/context, bypassing the broker. Three controls, all at
  boundaries already owned:
  1. **Auth normalization at the proxy** — don't just inject: **strip/replace any
     sandbox-supplied `Authorization`** on allowed hosts. Outbound identity is whatever
     the broker says, period — a smuggled token is unusable for API calls, which also
     deletes the incentive to smuggle. Any non-broker auth header is anomalous by
     construction → alert.
  2. **Login flows live at the frontier, not in the sandbox** — grants enter the org only
     through the connection's OAuth door (§4: `/start` → callback → the vault; the grant
     crosses as a log event). Device-code/login endpoints (`github.com/login/*`) are
     simply not on the egress allowlist, so `gh auth login` cannot complete from inside.
  3. **Secret quarantine at ingest** — a principal who pastes a token into the DM would
     put it in the LOG (and thus in-context). Connections redact secret-shaped strings
     (`ghp_`, `xoxp-`, …) at ingest: the value goes to the vault, the event carries a
     reference. The trick becomes a donation — the credential ends up broker-held anyway.
  Residual, named honestly: payload-level exfiltration through *allowed* APIs (a gist, a
  Slack message containing stolen text) is a content problem the transport layer cannot
  close — that stays with gating consequential actions and treating channel input as
  injection (the trifecta bullet above).
- **The lethal trifecta.** A connector that ingests external content (any PR/issue/DM) into an
  agent with `bash` + credentials combines: access to secrets · attacker-controlled input · an
  exfil route. Treat all channel-sourced content as injection input. **Egress allowlist is the
  highest-leverage control** — reading a token is harmless if it can't be *sent* anywhere (lock
  egress to the APIs in use); then scope+TTL every in-context credential (ephemeral App
  tokens), broker the powerful ones out of context, and gate consequential actions.
- **Unix perms are per-UID, not per-process.** A child `bash` at the *same UID* as the harness
  has identical file access — `chmod 600 .env` stops *other users*, not *your own child* (which
  can also read the harness's `/proc/<pid>/environ`). Isolation needs a **different UID**: own
  secrets mode-600 by the harness UID, spawn bash under an agent UID, **and don't pass the
  secret in the child env** (env beats file perms) or leak an open fd (perms are checked at
  `open`, not `read`). `Deno.Command` exposes the primitives natively — **`uid`/`gid`** (privsep,
  needs `CAP_SETUID`), **`clearEnv`+`env`** (scrub/scope the child env) — so the cheap wins (drop
  privileges + scrub env) need no external wrapper.
- **Real users for agents.** user = **isolation** (the agent process's UID); group =
  **management ACL** (principals added to an agent's group may operate it; filesystem perms on
  the agent's data dir enforce it). Arbitrary numeric UIDs are legal (the kernel takes a number,
  no `/etc/passwd` needed) but break `HOME`-dependent tooling (`git`/`gh`/`npm` need a writable
  home) — so **pre-create the agent user with a home** in the image, or engineer for arbitrary
  UIDs (OpenShift-style: group-writable dirs, explicit `HOME`, `nss_wrapper`).
- **Deno's own sandbox is for the harness, not the agent.** Deno permissions
  (`--allow-*`/`--deny-*`) bound what *Deno code* touches and **stop at the subprocess
  boundary** — bash runs outside them. Use them to harden the **harness process** (liquen runs `-A`
  today; `--allow-net=<apis> --deny-read=<secrets>` bounds a harness compromise) — orthogonal to
  sandboxing the agent, which is the container/UID/egress layer.

### The secrets service (the root side does the work, the agent never holds the secret)

The root side is a secrets service: the vault holds the secrets, sealed at rest when
`deployment.vaultKey` names a key, and main does work WITH one on an agent's behalf,
answering with what the work made and never with the secret. The egress proxy is the
first shape of it, the secret spent on a request the agent sends: the token is swapped in
on the way out, and the shell holds a placeholder. The second shape is a **named
operation**, the secret spent on bytes the agent hands over: the door's `secret` op,
`{op: "secret", name, input}` → `{ok, output}`, answered by `secrets.ts` from its table of
operations. The proxy stays the proxy; a new operation is a row of that table and a client
that asks for it.

- **Whose it is: the socket's.** The agent an operation is done for is the one whose door
  was asked; nothing in the request names an agent. That is exactly as strong as the door
  is where the shell runs. As root (the container), `agents/<name>/` is the agent's user's,
  0700, and `door.sock` its own, 0600: a peer's uid cannot connect at all. In a bubble the
  view holds the agent's own folder and no peer's, so a bubbled shell reaches its own door
  alone. A bare shell (one user owns everything) reaches every agent's door, and there the
  boundary is convention, as it is for the proxy, whose nonces a bare shell can read in a
  peer's `/proc/<pid>/environ` or in `log/proxy.json`. A gateway's sandbox reaches no
  door: its shells are offered no operation.
- **The first operation signs.** Some repositories take signed commits alone, so an agent
  that commits there needs a key, and the key must stay out of its shell the way a token
  does. Each agent signs with an **Ed25519 key of its own**, a vault row (`sign:<agent>`)
  owned by the agent, so its removal takes it: the private key (PKCS #8) a secret field,
  sealed like every other, the public key in the row's `extra`, which is never sealed and
  which `liquen status` prints (`signing` in `--json`). That public half is what gets
  registered as a signing key on the account the agent pushes as.
- **git signs through the door.** An agent that signs is issued, in git's config list after
  the credential helper's and any its `export` hands it, `gpg.format=ssh`,
  `user.signingkey=key::<its public key>`, `gpg.ssh.program=<data>/system/libexec/liquen-sign`
  and `commit.gpgsign=true`: every commit is signed, and a tag when the agent asks
  (`git tag -s`), so a plain `git tag <name>` stays the lightweight tag it always was. With
  a `key::` literal git runs
  `<program> -Y sign -n git -f <a temp file holding the key> -U <buffer file>` and reads the
  armored signature from `<buffer file>.sig` (git 2.47, the pods', and 2.55 do exactly
  this). `liquen-sign` is a shim laid at every boot beside `system/bin` and off PATH, since
  git alone runs it; it runs `bin/sign.ts` on the harness's module cache, as `aread` does,
  and finds the agent's door the way `aread` does. It sends the buffer ITSELF, the
  namespace and the key to the door, and writes back what main answers: the signature
  OpenSSH's PROTOCOL.sshsig defines, sha512, byte for byte the one `ssh-keygen -Y sign`
  makes with the same key, which nothing in the image has to provide (the pods have git
  and no OpenSSH). The verbs that check a signature (`verify`, `find-principals`,
  `check-novalidate`, which git runs only once `gpg.ssh.allowedSignersFile` is set) are
  refused at once, naming ssh-keygen as what checks one.
- **The root side holds the guardrails**, never the client: the agent's `sign` is on; the
  namespace is `git`; the payload is at most `SIGN_MOST_BYTES` (1 MiB) and is a commit, a
  tag or a push certificate; a key the request names is the agent's. Every signature and
  every refusal is a line in the run log with the agent and what was signed — the object's
  kind, the headers that say what it is (a commit's tree, parents, author and committer; a
  tag's object, type, name and tagger) and its subject line:
  `[sign] a1 signed a commit · tree … · parent … · author … · committer … · "the subject"`.
  That is why the client sends the object and not its hash. The run log is the signatures'
  only record, and it is bounded (past `RUN_LOG_CAP` its older half is let go), so an old
  signature's line can be gone: the record is for watching what an agent signs, and the
  commits themselves carry their signatures.
- **Who signs is the org's choice, per agent, off by default** (`sign`, a `shared.agents`
  key an `agents.<name>` entry sets): a host marks a commit signed by a key it does not know
  Unverified, which reads worse than an unsigned one, so an agent signs only once the org
  says so. The key is made when signing turns on for the agent — at its ground on boot, and
  at the reconcile after the reload that turned it on — so its public half can be read and
  registered before the agent's first commit, and the literal git is issued has a key to
  name. Turning signing off keeps the key, so turning it on again needs no new
  registration. A vault that is closed signs nothing, as it fronts nothing: the shell is
  issued no signing config and commits unsigned, and the key is made at the next ask after
  it opens.

### Deployment tiers & DX (two knobs, graceful degradation)

Every deployment is a point in two orthogonal knobs — **sandbox provider** (isolation) × **store
backend** (data), the ports of this section — and the same `liquen start` runs all of them; config
picks the knobs.

| tier | sandbox | store | root? | Docker? |
|---|---|---|---|---|
| **local dev** | in-process (as you) | files | no | no |
| local, isolated (recommended on Linux) | a bubble per agent (bubblewrap, as you) | files | no | no |
| self-hosted box | real-user privsep + groups | files/volume | once, at setup | no |
| container hosting (Fly/DO/Cloud Run) | container-per-agent (starts as non-root user) | volume or SQL | no (container is the boundary) | yes |
| Postgres + edge | edge isolate (no bash) | SQL | n/a | n/a |

- **Isolation is a tier, not a constant.** Local dev's threat model differs — **the developer is
  the trust boundary**, acting with creds they already hold, often with untrusted channels
  unwired — so Tier 0 is **in-process, bash as you, no `uid` switch, no root, no Docker**:
  `cd folder && liquen init && liquen start`. Privsep/root enter only where the threat model changes
  (multi-principal, untrusted channels, real creds), i.e. the host/container tiers where "root
  once at setup" is normal. Skipping privsep locally is a correct read, not a compromise.
- **Parity on demand, not in the inner loop.** The dev↔prod isolation gap (HOME/env-scrub/egress/
  uid don't manifest locally) is closed by opting in — `liquen start --sandbox=container|user` — when
  validating, not on every run. Escape hatches for local privsep without host root: **rootless
  Podman / user namespaces**, or `setcap cap_setuid+ep` on the binary.
- **Deploy paths** all start from the `liquen init` folder (a git repo): **git push → hosting GitHub
  app** (DO/Render/Fly builds the scaffolded Dockerfile) · **image → registry → wrangler/Fly/
  Cloud Run** (wrangler nudges toward the Tier-3 edge, where there's no bash — the tool model
  changes). `liquen init` scaffolds; the knobs pick the tier; git-push or docker-push deploys.

### Bubbles: the local shell, isolated

`deployment.sandbox: "bwrap"` runs every agent's shells in a **bubble** of its own
(`src/exec/bubble.ts`): namespaces bubblewrap opens, held by their first process, the
holder, which only waits. A call enters the bubble (`setsid nsenter …`), so it is still
a process group the harness spawned, probes and kills, and its job's group is written from
outside, where the number is the one the harness knows. The bare shell stays the default;
the boot says so on Linux, once per run.

- **The view is the data classification**, enforced by mounts: the system read-only
  (`/usr`, `/etc`, `/opt`), the agent's folder writable and its `HOME`, `shared/` writable,
  `system/` read-only, everything else absent (`log/` with the vault, the egress CA's key
  and every agent's proxy nonce; `storage/`, the peers, the org's `.env`, the user's home
  and what is installed in it). What the shims run on is shown where the system does not
  hold it: the deno that runs the harness, the program and not its folder, and the module
  cache, both read-only. Of a package checkout the view shows what its tools run on
  (`src/`, `deno.json`, `lock.json`), never the checkout's root, its `.env` and `.git`
  among it.
  No bubble or container mounts the store: `aread storage://…` reads a kept object
  through the agent's door, and `--to` lands it for a program that needs the bytes (ffmpeg,
  a transcriber).
- **Nothing else a bubble shows holds the org's folder or lies in it** (`outsideOrg`), as
  written or by where its links lead: not the system, not what the shims run on, not a mount.
  The vault is in that folder, or in `data/` where that is a link to another disk, and the
  check is one, over all three and against both. `liquen start` makes it before it raises
  anything, so an org under `/opt`, or one that names its own folder in `deployment.mounts`,
  is told so and does not run; every opening of a bubble makes it again, for a main an
  interface raised and for a link that moved. It goes by path: a second name the same folder
  has, as a bind mount gives it, passes, and what is mounted under that name is shown.
- **One view and one bubble per agent**, whoever is attached and from wherever: its shells
  start in the agent's own folder, and reach the rest of the view by path.
- **The org shows more by naming it** (`deployment.mounts`): each entry a path of this
  machine, read-only unless it ends in `:rw`. What it names is shown whole, a `.env` or a key
  in it too: a file that is there for the person and not for the agent surprises both, so a
  secret is kept from the agents by its folder, one no view shows. The boot names a vault
  key (`deployment.vaultKey`) that lies in a folder every bubble shows, where every agent
  can read it, so it can be moved. Entries are laid a folder before what lies in it, so of
  two, one inside the other, the inner says how its folder shows, whichever the org names
  first. An entry that a link in a folder the bubble shows leads to is refused with what to
  name instead: the view has that name already, and bubblewrap lays nothing on a link. A
  PATH folder outside the system's is in view when an entry is it or holds it, and the PATH
  a shell is issued is the harness's without the folders its view leaves out. The boot
  prints both halves: the PATH folders a bubble shows, and the ones left out, each as the
  entry that shows it, which for a tool that runs on files beside its PATH folder
  (mise, nvm, uv, the Google Cloud SDK, Homebrew) is the tool's whole folder.
  A mount that lies in the user's home is also laid at the same place in the agent's
  folder, which is its shells' `HOME`, so a CLI finds the login it keeps (`~/.config/gh`)
  where it looks; a PATH folder is not, since PATH finds it and the agent's own installs go
  to the same place (`~/.local/bin`). What the agent has of its own there stays, and the
  run log says the mount is at its own path alone. A mount lies on something, so bubblewrap
  makes an empty folder or file in the agent's folder, all that this machine sees of it:
  the harness records each before it is made (`log/bubbles/<agent>/places`) and takes it
  away, still empty, when no bubble needs it: at a stop, or once the org names it no more.
  Every agent can read all that a mount shows, also while it answers someone outside the
  org, so an entry names one tool's folder and not the one that holds every login.
- **The processes are the bubble's own**: its own pid, IPC and UTS namespaces, so the
  harness and its peers are not in a shell's process table, and the environment is the
  one bash issues.
- **The network is the bubble's own** (`deployment.network: "own"`, the default): a
  network namespace whose way out is pasta (the passt package), with nothing of this
  machine in reach but the egress proxy. `unshare` makes the namespace around bubblewrap, in
  a user namespace of the harness user's, since bubblewrap's own nested one holds no
  capability over it; pasta attaches to bubblewrap's first process, configures the
  namespace from this machine's interface, forwards no port either way but the proxy's,
  out to this machine's loopback, so `HTTPS_PROXY`'s address answers inside, and maps no
  address of the namespace to this machine. pasta dials from this machine what the
  namespace sends, so each of this machine's own addresses (a container bridge's, a VPN's)
  is made unreachable inside (`ip`, iproute2), and one that appears later is at the next
  call. DNS is pasta's: the bubble's resolver file names one address, which pasta answers
  from this machine's resolver, a loopback one (systemd-resolved's) included. The proxy,
  the one way to this machine, refuses this machine to such a bubble, so a grant naming a
  local service is spent only by agents on `"host"`; the bubble's loopback is its own, so
  its shells are issued `NO_PROXY` for it, and a server an agent runs there answers them. pasta's life is the bubble's: it ends
  within a second of bubblewrap's first process, whoever ends that, an adopted bubble keeps
  its pasta, and a bubble's end kills it too. The proxy's port is part of a bubble's
  identity, since pasta forwards that one: the proxy keeps its port across restarts unless
  another process took it, and a bubble opened for another port is not adopted. Abstract
  unix sockets belong to the network namespace, so this machine's are out of reach too.
  `"host"` puts the bubbles on this machine's network, for an org whose agents should reach
  its services: they reach the world, this machine's loopback and the proxy as a bare
  shell does, a server an agent runs on loopback answers on this machine, and a grant
  naming a local service is spent there through the proxy. Where pasta is missing, or
  cannot attach to one bubble, that bubble is on this machine's network: the boot (and
  `liquen status`) says so loudly, naming the package, and so does a missing `ip`. A root
  harness's per-agent users and a gateway's sandboxes are not bubbles: the knob is theirs
  to ignore.
- **A bubble outlives the harness**, as its jobs do: each is recorded under
  `log/bubbles/<agent>/`, and the next harness adopts the one whose view (and holder) it
  would open itself, its folders the very ones it was laid on, by inode: a link that leads
  elsewhere since, or a folder cloned again, makes it another view. One opened for another
  view, by another version too, stays while a job runs in it and ends once none does. A
  stop ends them all, by their records once main is down, so a main killed before its
  close (a turn wedged past the supervisor's grace) leaves none; a restart and a reload
  leave them.
- **What it asks of the machine**: Linux, bubblewrap and util-linux (2.38 or later, for
  `unshare --map-current-user` and `nsenter --keep-caps`), pasta and iproute2 for a network
  of its own, and a harness that is not root (the per-agent users of a root harness are the other way to enforce the same
  classification).

### How a process ends when it cannot go on

Every entry point — the doors, the daemons, the file binaries — runs its body through
`entry` (`src/entry.ts`), and one rule decides what the terminal gets, by WHO raised it. An
`Error` this program modeled — a plain one, or a class of ours like `DispatchError` — is a
REFUSAL: a sentence written for the person standing there, printed alone. The runtime's
own — a `TypeError`, a `DOMException`, a `Deno.errors.*`, a thrown string — is the engine
naming a place the code did not mean to reach, and its stack prints whole. A seam that
meets the world translates at the seam (`connect/http.ts`: an absent host is a `TypeError`
to `fetch` and a sentence to us), so the rule stays about classes. A body's own
`Deno.exit` still ends the process on its own terms. The distinction costs nothing at the
throw site, since `throw new Error(...)` is already how a refusal is written and every
other class is already a fault, and it holds past the body: `entry` answers a rejected
promise and a throw from a callback the same way, so a daemon's later failure reads like
its boot's.

### The two planes (broker · agent) and where things live

Every tier splits the same way: a **broker plane** (main + connections: log, locks,
registry, credentials, connection state) and an **agent plane** (per-agent body: workspace
+ its docs). Broker data follows the log's substrate *always*; **docs follow it only when
there is no shared filesystem** (the edge tier — editing a file there would mean mounting
into a sandbox; on files, docs stay files: `$EDITOR`-able, git-able).

| port | local (dev) | Docker (self-hosted/container) | Postgres + edge |
|---|---|---|---|
| log + lock | `log.db` (locks inside — one transaction, non-negotiable) | same file on a **broker-owned volume**; agents reach the log only through xi | `events` + `locks` tables, RLS, `publish_and_release` RPC |
| docs | files | files (ownership table below) | `docs` table (RLS `UPDATE` policy = the group, below) |
| exec | host fs, one user — insecure by design | container; **agent = linux user, workspace = its home**; main = root supervisor spawning bash as the agent's uid | none in v0 (send/search/docs), rented sandbox later |
| agents · connections · credentials | sqlite under the data root | sqlite on the broker volume, **never under `/home`** | tables; credentials RLS deny-all |

The Docker layout, concretely — one volume, one project, root supervising:

```
/app/                        the project, baked into the image: config.yaml (what the
                             org declares, git-tracked) · connectors/ · processors/ ·
                             entrypoint.sh
/app/data/                   the single volume, mounted where the project addresses it:
                             the org's living state
  log/                       root:root 0700 — the substrate, the vault, the egress CA's
                             key and the proxy's nonces; no agent reads it directly
  shared/                    root:agents — the shared floor: folders 2775, files g+rw,
                             and a default ACL giving the group rwX
  system/                    read-only for everyone — the harness's docs and the egress
                             CA's certificate
  agents/<name>/             <name>:agents 0700 — personal, invisible to peers
/home/<name> → /app/data/agents/<name>    $HOME IS the workspace
```

The volume is mounted where the project addresses its data root: Deno's SQLite (2.9.7 on)
opens no database whose path passes through a symlink, and the log is a database.

A harness running as root gives Linux to its agents itself (`src/users.ts`): boot makes
the `agents` group, then each agent's user, then the owners — a container's `/etc/passwd`
is made anew at every start, so the users are made from the roster's rows at every boot,
and one more when an agent is made while the org runs. The uid is pinned by name-hash, so
ownership on the volume holds across rebuilds. An agent's user is one in the `agents`
group: a name the machine's own users hold (`root`, `mail`) is refused at the agent's
ground, and its removal leaves that user as it is, so nothing of an agent's runs as root
or as a user of the machine's. Boot gives the floors their owners before
anything is laid on them and makes `system/` read-only once everything is; the sweeps are
recursive, so a boot also mends ownership that drifted. The image holds the tools it runs
(`groupadd`, `useradd`, `userdel`, `chown`, `chmod`, `setfacl`), and boot refuses, naming
the tool, when one is missing. Off root — a laptop, bare or in bubbles — there is no user
to make and none of it runs. The entrypoint runs under tini, process 1, which reaps the
orphans an agent's commands leave; it does what is the org's own and execs
`liquen start`; bash spawns drop to the agent's own uid
(exec/bash.ts), so the kernel enforces the classification above. So does the git line of
the ambient block: a repo's config names commands git runs, and the agent writes the
config of any repo it stands in. What the HARNESS creates
inside an agent's folder it gives to the agent (exec/user.ts): the seeded docs and `bin/`
at plane install, an output spill as it lands, and `door.sock` — owned by the agent, mode
0600, so the socket a script connects to is its own agent's and no peer holds a bit on
it. A doc laid in an agent's folder through the docs' bed, by main or by a connector, is
the folder's whenever it lands, before boot hands the folder to the agent or after: its
owner and group are read off the folder, since the user may not be made yet, and a link
there is never written through. Only the owner is set: a new doc has the default mode and
a rewritten one keeps its own, since what an agent is to read and never edit is laid in
`system/`, never in its folder or `shared/`. The image carries no state and no secret: `.dockerignore` keeps `data/` and `.env` out of `COPY`, so nothing of the
image's lies under the volume mounted at `/app/data`. Its module cache holds, at the
release the org's lock pins, the modules the org runs by their URL, which no import
reaches: main and the edge, each connection's `run.ts` and `config.ts`, the connect doors,
the shims' modules and the exports the tasks name, listed off the release's own manifest.
The docs a boot lays and the release's `deno.json` come with them, as modules main imports,
so a container starts with the registry out of reach.
`liquen` on its PATH is the org's `deno task`, so `docker exec <container> liquen <task>`
runs one in the org.

Local (dev, one user — same shape, no enforcement): `<root>/data/{log/, system/,
shared/, agents/<name>/}` (the vault is a table in `log/log.db`) — `agents/<name>/` plays `/home/<agent>`. **An agent is a row
of the store's roster** (`agents`, `store/agents.ts`): `liquen agent <name>` makes one, a
connector makes one for a room it routes, and `config.yaml` declares the ones a repo wants
pinned; main brings each row up — its home folder, its ground, its tail of the log — and
a blank row is a blank agent. The REPL
principal is the **OS username**, trusted because localhost; when the roster carries that
name, principal name = agent name and **no identity map is
needed** — and when they share user/pass, user and agent are one (the vision line). The
roster is also the org: every principal is an entry, and an entry with `mind: false` is a
person alone — a unix user with identity and handles, no session, no process at `liquen start`.
**The same framework way extends to connectors**: the shipped ones live in
`src/connect/<service>/` (role-named files: `ingest.ts` · `dispatch.ts` · `oauth.ts` ·
`connect.ts`, each optional); an org's own live in **`connectors/<name>/`** at the
project root — code ships with the image, `data/` is the volume and carries state only.
Both import one seam module, `src/connector.ts` (log, vault, broker, config, types); the
contract and the per-service map are CONNECTORS.md. The github connector lives in
`connectors/` as the reference: a custom connector is a swap of places, nothing more.
**The same framework way extends to settings — the catalog** (`src/config.ts`): every
harness knob, its default, one place exposing them all. **The org's configuration lives
in the store**, in two tables (`store/agents.ts`). `agents` is the roster, the org's
`/etc/passwd`: who exists and who steers whom — the id, the mind session, `name`, `email`,
`phone`, `principals`, and the backlog floor, a fact of the agent written once when its
row is made (that moment less `backlogHours`), so the history a prompt opens on stays put
and its cache with it. These are the columns SQL joins: the roster views and the ingest
classifier read them, and policy stands on those views. `config` is `(scope, key, value)`,
the value JSON, a row per leaf; the scopes are the catalog's sections — `system`,
`shared`, `shared.agents`, `agents.<name>`, `processors`, `edge`, `connections.<service>`.
A row present is a key set, no row is a key inherited, and `null` is a value ("every
tool", "never sleeps"). An agent's setting resolves `agents.<name>` → `shared.agents` →
the catalog's constant WHEN IT IS READ (`configOf`, runner.ts), so a change to
`shared.agents` reaches every agent that does not set the key itself; `mind` is a setting
like the rest, and the `aliases` view resolves it with a `coalesce` over `config`, as
the law resolves `reach`. A
`connections.<service>` scope is that connector's knobs, and its standing in the store is
what makes `liquen start` spawn the connector.

**`config.yaml` is input only.** It sits at the PROJECT ROOT — git-tracked, deployed with
the image, and the project marker itself: `findRoot` walks up from cwd to the nearest one,
the way git finds `.git`, and everything else (`data/`, the connectors, the processors) is
addressed from the root it names — the org lives where you run liquen and cwd selects it;
`--dir <path>` is the one flag every entry point accepts, for whoever runs one from a
directory the org does not contain (a repo, a task's workdir). `liquen init` lays it
once, the catalog as a commented template; from then on humans and repos write it, and
no command does. Whoever raises main APPLIES it to the store first, and main only reads
the store: the supervisor at `liquen start`, an interface before it raises an ephemeral
main (attach.ts), an embedder through the package's `start` (raise.ts); and
`liquen reload` applies an edit to a running org. The apply is THREE-WAY (`applyFile`,
org.ts). The store keeps a base, what the file said at its last apply (`config_base`), and
each leaf the file states is weighed against it and against the store. A leaf the file
states as the base had it is left alone, so a command's write survives; one the file moved
and the store did not takes the file's value; one both moved apart is a conflict: the
store's value stays, and the apply says each one with both values and the two ways out,
`liquen reload --overwrite`, which takes the file's value wherever it differs from the
store's, and `liquen config`, whose output the file can take to match the store. A
conflict keeps its old base, so every apply says it until one of those settles it. A leaf
with no base compares as absent. Taking a key out of the file stops applying it and resets
nothing. The roster weighs the same way, each entry's leaves under `roster.<name>` in the
base, so an agent the file declares and a command removed stays removed while the file
says of it what it said, and comes back with `--overwrite`. Commands write any key, the
file's included. The org as it would stand is checked whole before a row is written, so a
file the org cannot run on changes nothing. `deployment` is the one section the store
cannot hold, since it names where the store is: it is read off the file by every process,
at its start. A phone is taken quoted or bare: YAML reads `+549…` as a number, and the
catalog takes a number there as its digits, which is all a handle is compared by.

**Every process reads the store on each use.** A unit of work, a turn, a tick, a
sign-in, a delivery, a poll, a send, reads the configuration as it starts and holds that
snapshot until it ends (`liveConfig`, `liveKnobs`, org.ts). A trigger moves one count on
every write to `config` or `agents`, a hand edit included (`config_version`), so a read
asks the count and reads the org again only when it moved; on the Supabase tier an
invocation already builds itself from the store. Main reads this way the machinery's
knobs, the clock, the policy, the processors, the edge a sign-in's link is made on and the
bridges' addresses, and when the count moved it brings every agent in line with
its row beside the work, never under it. What a process reads only at its start is the
exception, and short: where the store is, the edge's port, the tunnel's argv, and the keys
a connector's spec names (`ConnectorSpec.start`: the surfaces Google and Microsoft listen
to, the address Teams subscribes at, whether a bridge is liquen's own). `liquen
restart` takes those up, and code.

**Commands write the store, never the file.** `liquen agent <name>` is an upsert: it makes
the agent or changes it, a flag per setting (`--model`, `--tools '[send, bash]'`, the value
read as YAML), `--unset <key>` deleting a row so the key inherits again, `--remove`
taking the agent out whole; with no name it lists every agent — declared or not, running
or paused, its last turn. `liquen connect` declares the `connections.<name>` scope a grant
earns, and `--remove` of the service's last connection disables it: `enabled: false`, a
key every connection has, runs nothing for the service and keeps its knobs, accounts and
secrets, and a sign-in for it, or a port main serves for it, fails saying so. `liquen
connect` of a disabled service sets it true again before its door runs. `liquen config`
prints the store's state as YAML, read-only: a key the store holds is a line, what a
person copies into the file to pin; a key it does not is a comment with its default. A
command, a connector and a tool an agent calls make an agent by one path (`roster.ts`):
the store function checks and writes — the name a folder and a Unix user can be, every
principal a member, the org as it would stand one boot can run,
the provider able to run the model at its effort — then the row and its `config` scope in
one transaction, its docs laid beside it. Then the POKE: `POST {agent}` on
`data/run/main.sock`, which main serves; it reconciles that one agent from its row and
answers with what it did, or with the sentence it refused on. The socket is the harness's
own user's, 0600 — root's in a container, where an agent's user cannot connect to it. With
no main running the rows stand, and the next boot reconciles every row.

**main brings one agent up, down, or onto new settings, and boot is up for each row.**
Each agent's part is held by agent. UP is its entries and its subscription: its metered
transport; its mind's runner, in a map the named sessions and `tune` look it up in; its
ground in the sandbox (`add`: on this machine its folder, `bin/`, its proxy nonce; on the
gateway its sandbox); the writes that converge — the provider check, the mind's
membership, its docs, its Unix user and folder when root; its door; its tail of its own
view of the log, then the trigger-less look at what the log owes it. DOWN is the same,
undone: it leaves the maps so nothing new starts for it, its subscription and its burst's
timer go, its turns in flight are waited out, its keeper stops, and the sandbox ends its
shells and no one else's (`remove`). A command that adds an agent brings it up; one that
removes it, or pauses it (`mind: false`), brings it down; unpausing brings it up. A change
of settings is neither: the runner's config and transport are read at every invocation,
so main replaces them and the next turn runs on them, while one already running finishes
as it began. Nothing restarts, and no other agent's turn is cut.

**Removal is total, and the database enforces it.** `liquen agent --remove <name>` asks
main to bring the agent down, deletes it in one transaction (`dropAgent`), then its
folder and its Unix user. The store's references to an agent are foreign keys, enforced
on both engines (SQLite's `foreign_keys` on every connection): `memberships`,
`connections`, `credentials` and `rules` reference `agents` `ON DELETE CASCADE`, so what
the agent owns goes with its row, its keys and its grants included. A trigger on deleting
from `agents` refuses while another row's `principals` names the agent, naming who: a key
cannot point into a JSON array, so the trigger is the `RESTRICT` (an agent naming itself,
and `"*"`, name no one it waits on). The agent's `config` scope, its docs where they are
rows, and its turn leases — named for its rooms, which no key can reference — are deleted
in the same transaction. `events`, `usage`, `egress` and `requests` are history and reference
nothing: their `agent_id` stamps stay. Nothing the agent saw leaks by it: with its connection rows
and memberships gone its traffic is visible through no branch of the law, other agents'
memberships in shared rooms are their own, and a `mirrors.rooms` entry naming it stays in
`aliases`, `steers` 0: the room it was steered in is on an account every agent reads, and
what was said there is hidden from the others as it was. The account revoked, its rooms
stay hidden by the same row. A name added again is the agent coming back: its mind room
is `mind@<name>`, the log keeps it, and the new membership grants it whole. An agent the
file declares and a command removed stays removed, the apply leaving it so while the file
says of it what it said. An undeclared agent with no turn for 30 days
(`IDLE_DAYS`, its last `usage` row) is named at boot, one line for all of them.

What the system learns at runtime — grants, discovered handles, verdicts — is rows of the
store too. Every other knob is funneled to the deepest function that needs it (main → xi →
nu → mu). The catalog's sections are split by AUDIENCE — `system`
(machinery tuning, every deployment works on the defaults: bashWaitMs · debounceMs ·
prices · retentionDays, how long the log keeps what was said, null for ever),
`deployment` (where the org's parts live: database —
sqlite is SQLite in `data/log`, a Postgres URL is a schema of that database, its password in
`PGPASSWORD` · docs — filesystem, or database, the table of that database, either engine ·
vaultKey — what seals the vault at rest, a Cloud KMS key or a key file, null for nothing (§4) ·
sandbox — this machine bare or in bubbles,
or a gateway, which needs the docs in the database · mounts · network — a bubble's own,
through pasta, or this machine's · sandboxSleepMinutes),
`shared`
(what every agent shares: timezone · locale ·
backlogHours — the clock is the ORG's alone, one deployment one wall time — plus
`shared.agents`, the defaults every agent inherits: model · effort · maxTokens · the
window, compactAt · keepRecent · provider · tools · rules · the attention knobs · presence
· reach, whether the conversations it reads and writes are the org's too or its principal's
alone (§6) · sign, whether its git commits are signed by a key of its own (the secrets service),
and `shared.connections`, the defaults every connection inherits: crowd · busy, the crowd
rule of §2's silencing marks, each overridden by a `connections.<name>` subsection, which
also lists the rooms it always reads, `follow`), `processors` (media→text commands, §5), `agents`
(the roster: each entry sets `shared.agents` keys sparsely, plus `identity` —
`name`/`email`/`phone`, the agent's own: the name it goes by and the handles of the
account it acts as, the roster's columns; whether that account is a
member's or the org's is the connection row's fact, §4 — `principals`, the whole list of
who steers as roster usernames, `[]` for nobody, `"*"` for a shared agent, which anyone
writing in its steering room steers, and none for a person's agent, which that person steers
— and `mind: false`, a member with no agent of their own), and `connections` (one subsection per connector, OWNED by the
connector: its `config.ts` declares the defaults and validates its subsection through
`connectorConfig`, so custom connectors configure identically). `rules` is the
permission policy as data (§2): ordered rows
`{tool, action: allow|ask|deny, service?, connection?, conversation?}` — first match
decides, `*` matches any tool, and the scope fields pin a rule to where a call lands: a
conversation, a whole connection (the account/workspace — a WhatsApp number, a Slack
team), every connection of a service (`whatsapp`, or `local`: the rooms between agents),
or global (no scope). xi resolves where a `send` lands before ruling, so "the
WhatsApp number asks, the Slack workspace flows, #general is blocked" is three rows, most
specific first. The default table opens with `{send, service: local, allow}`: a word to a
peer stays in the org, so it goes unasked, while a send on a wire speaks in the
principal's name and asks. The config rows are the BASE half; the REMEMBERED half is the `rules`
table on the log (store/rules.ts), written by standing verdicts — the principal answers a
card `/{y,n} [once|conv|conn|always|all] [reason]`, and a scope word pins an allow/deny row to where
that call landed (upserted by scope: a later verdict replaces the action). The gate
compiles both, remembered first: the principal outranks the base, and among the
remembered the most specific wins: humans set the base, verdicts write rows, the reader
merges. Resolution, most specific wins: `agents.<name>` → `shared.agents` → the catalog's
constants — a key nothing sets takes its default, and an unknown key or malformed value
in the file fails the boot loudly: a typo must not run silently, and a silent fallback
would run the org on settings the human believes set. The functions are 100% parametrized —
`start`/`xi`/`nu`/`mu` take values as
arguments and never read env; their argument defaults are the same exported constants
(ergonomics for direct callers: tests), so code and file cannot drift. Env is for secrets only
(the tokens a service holds; `ANTHROPIC_API_KEY` belongs to the SDK's own credential
chain and every other provider's to its own edge, not to us — and a model key in the vault,
`liquen connect ai`, answers before any); session choices — which agent the REPL faces, which principal a connect
door binds — are CLI arguments, per-invocation by nature.
**Which numbers are knobs, and how a test moves the rest.** One question sorts every
number in the codebase: *would two healthy deployments ever want different values?* Yes
⇒ a catalog knob, funneled as a parameter. No ⇒ a constant, `const` in the module that
owns the mechanism (in `config.ts` only when two modules read it: `TICK_MS`,
`STOP_TIMEOUT_MS`). A number never enters the catalog because a test needs it smaller —
a constant made a knob is a setting a deployer can set to something incoherent, and the
test that wanted it has a better seam. Which seam depends on how the constant is USED,
and the split is mechanical. A constant that is *compared* against a stored timestamp
(`seen <= now − TTL`; the lease TTL, a media or OAuth-state TTL, the echo-claim window,
the window anchor's grid) is pure arithmetic on a clock, so the module takes
`now?: () => number` (epoch ms — the one shape at the store layer; ISO is derived where
an event is stamped) and the constant never moves: the test advances the clock and pays no
wall time. A constant that is *waited out* by a timer (a settle, a poll, a backoff, a
shutdown grace, the heartbeat interval) has to shrink for a test to run, and the value
itself is the seam — as a function parameter whose default is the constant
(`lock(name, ttlMs = LOCK_TTL_MS)`), or a field on the struct that IS a function's
argument list (`MainConfig`, `BashOptions`). Never on a ports/deps struct: those carry
collaborators (a log, a transport, a docs store), and a scalar among them reads as
configuration and drifts back toward the catalog. What a test cannot fake is that a
timer fires at all, so the one test that proves the heartbeat beats waits real time, and
it is the only one that does.
Machine-discovered bindings (a Slack user id from `auth.test`, the self-DM channel) land
on the connections map directly — so the two tables are the merged QUERY surface (the
classifier's lookups, the RLS substrate) and no human ever edits them: humans write
config, connectors write discoveries, the tables mirror both.
**Remote steering = SSH + the REPL** (2026-08-04, pi.dev-shaped): the easiest door into a
deployed agent's mind is `ssh <box>` and launching the REPL — auth is the OS's (the
user/pass unification makes SSH credentials the identity map), no web UI to build, and
interactive flows (a WhatsApp pairing code, an OAuth link) run in the same conversation.
The move generalizes: any OS-authenticated door projects the same identity — SSH for the
session plane, SMB/SFTP for the file plane (mount your agent's home, edit docs in your own
editor; uid/gid enforcement rides along, the broker plane simply isn't shared). This is the
OUTBOUND half of "the filesystem is the integration surface" — the inbound half (external
SMB domains mounted INTO the workspace, mount table as policy, `aedit` cifs-hardened) is
already in the exec-plane section above. One unix
account = agent identity, policy substrate, login, steering credential, file-share
credential — no bespoke auth layer anywhere. (Samba detail: `smbpasswd` syncs its own hash
db against the unix account — provision it in the same `useradd` step, from the row.)

**The docs cascade maps to unix ownership — permissions ARE the write policy**, no
harness code and no dedicated doc tool:

| docs scope | owner:group · mode | effect |
|---|---|---|
| system | `root:root · 0755/0644` | read-only to agents; the operator edits |
| org | `root:mu-org · 2775/0664` (setgid) | **any agent edits with plain `aedit`/`bash`, as itself** |
| agent | `agent:agent`, in `$HOME` | its own memory |

Group membership (`mu-org`) is provisioned at `useradd` time *from the registry row* —
the same derivation that mints RLS grants on Postgres (group ⇔ role grant on the docs
table's `UPDATE` policy). Later scopes (a team dir) are just another group. Audit/review,
if ever wanted, is git on the docs tree — commits per uid, orthogonal, free.

**Credentials stay in ONE broker store** — the vault tables in log.db (§4), not
per-connection secret files: the matrix is cross-service (a principal token consumed by a
*tool* belongs to no connection's folder), rotation wants one chokepoint, and "no
agent-reachable path" is easiest to prove about one path. Connection folders hold
non-secret state only.
Least-privilege *between* connections (Slack must not read GitHub tokens) is real but
deferred hardening: per-connection unix users with split stores, or — on Postgres — RLS
per connection role. The connections map thus feeds **three surfaces of the same boolean**:
agents over events (§6), connections over credentials, and the docs write policy above.
- The **real-users+groups** model is the *host-tier realization* of the manage-relation; the same
  relation is orchestration RBAC in containers and RLS in Postgres (one model, three substrates —
  as with credentials and connections).

**Process supervision — `liquen start` (src/start.ts).** An org runs several processes over the
shared log: `main` (the tail + fan-out, hosting the egress proxy) plus **one process per
enabled connection** (§7). The supervisor is a keep-alive loop and nothing more, and the
catalog is its manifest: `connections.<name>` declares a connection runs; the connector
folder (`src/connect/<name>/` shipped with core, `<root>/connectors/<name>/` for the org's
own) supplies its entry, `run.ts`. A declared connection with no `run.ts` fails the boot
loudly, the same law as an unknown config key.

- **A connection is ONE process.** `run.ts` starts both halves — ingest and dispatch — in a
  single process, so a connection is *up or down*: either half dying takes the connection
  down and the supervisor brings both back together. Half-alive (inbound flowing, outbound
  silently dead — the failure that reads as a broken agent) is not a representable state.
  WhatsApp's unit and Telegram's hold a third part when the org names no bridge: the
  service's own, started as the process's child, its lines tagged with the connection's,
  and ended with the process however the process ends (CONNECTORS §3).
- **One order, the door's, and no IPC.** The log is the bus; every process tails it, so
  main and the connections start in any order. The edge takes connections before the
  connections start (`raise`, src/start.ts), since a connection's start may be what makes
  its service push: WhatsApp's bridge connects within a second. The wait is bounded
  (`EDGE_WAIT_MS`), so an edge that does not come up keeps no connection down. A child
  finds the org the way every process does (cwd walks up to `config.yaml`) and env rides
  through untouched (secrets only).
- **Death is loud in the run log and nowhere else.** Exits restart with doubling backoff (1s
  → 60s cap, forgiven after a healthy minute); the supervisor never opens the event log. The outer layer
  supervises `liquen start` itself: docker restart policy in the container, the terminal
  locally. The supervisor waits only for the children it spawned, so the scaffold's image
  runs tini as process 1, which reaps every grandchild reparented to it: none lingers as a
  zombie holding its group alive. SIGTERM fans out to the children, waits
  `system.stopTimeoutMs`, then SIGKILLs.
- **Every child line arrives stamped** — `HH:MM:SS [name] …`, stdout/stderr split preserved
  (stdout is data, stderr is diagnostics) — so attribution is the harness's property, not a
  convention each service must remember: panics and stack traces land tagged too. The run
  log's copy carries the date as well, and the boot line names what runs, a checkout's
  commit included, so a restart and the lines after it can be set beside spend. Services
  never self-name; a line carries at most a MODULE tag (`[ingest]`, `[dispatch]`, `[oauth]`,
  `[exec]`, `[proxy]`), so a supervised line reads `[whatsapp] [dispatch] …` and a standalone
  run's terminal is its own tag. After the boot lines, silence means every process is up;
  process health is the run log, org health is the event log (`deno task status`, log.db).
- **One run log, whatever runs the org.** `data/run/liquen.log` takes every stamped line
  through one function (`say`, src/runlog.ts): the supervisor's own and its children's,
  attached or detached (`-D`), and main's when an interface raised it alone. Attached, the
  same lines print to the terminal, colored there. A process with nobody pumping its
  output sends its `console` there too, so a refusal at boot is read in the file. The
  file is bounded as a job's output is (`halve`, src/hole.ts): past `RUN_LOG_CAP` on disk,
  a hole is punched up to the newer half's first line, so the offsets stay and a `tail -f`
  reads on.
- **`data/run/` is the harness's own.** The roles' locks, the sockets the org's processes
  speak on, the owed replays and the run log, which carries every agent's proxied request
  paths and the dispatch lines, sit in a folder of mode 0700, the run log 0600 (src/run.ts):
  whichever process makes the folder first makes it so, and the first to open an older
  org's narrows what it finds. No agent needs it: a door lives in the agent's own folder
  and the egress proxy is a TCP port. The consequence is the operator's: whoever runs a
  `liquen` command on an org is the user the org runs as, root where root runs it. The
  principals' sockets are here too (`run/doors/`), so what is said and approved there is
  the org's user's (§9, the door).
- **One port, and the connectors listen where they live.** The org binds one port,
  `edge.port`, and nothing else: every connector serves its ingest on a Unix socket under
  the org's own folder, `data/run/ingest/<service>.sock`, and main serves a sign-in door on
  `data/run/oauth/<service>.sock` while one of its sign-ins is open (`socketOf`,
  src/edge.ts; `serveIngest`, src/connect/serve.ts). The location is the whole address, so a connector declares
  nothing to be reachable, two orgs on one machine never meet, and a socket somebody
  already answers on is refused rather than stolen. Whatever dials the org on this host —
  a browser here, a bridge, `gh webhook forward` — dials the edge,
  `http://localhost:<edge.port>/<service>/…`, and a door that needs the org up says so in
  a sentence and waits for it (`requireIngest` · `requireEdge`, src/connect/declare.ts).
- **One public door, and the tunnel is nobody's business.** Every address a service is
  handed hangs off one base by path — `<base>/<service>/ingest` is where it pushes,
  `<base>/<service>/oauth/callback` where its sign-in returns (`ingestAddress` ·
  `callbackAddress`, src/edge.ts) — and the base is `edge.publicUrl` from the internet,
  this machine's edge from this host. So the org asks one thing of whatever puts it on the
  internet: publish `edge.port` at that https address. A named tunnel, a host's reverse
  proxy, a cloud's function router each do exactly that, and the harness knows none of
  them by name; `edge.tunnel` is an argv `liquen start` keeps alive beside the org for the
  one that runs here. Behind the port stands the edge process, always one child of the
  supervisor: it forwards each path to the socket the grammar names, an ingest handed the
  path under its root, a door the path as it came. It forwards into the two leg folders
  alone, so no path reaches the sockets the org keeps beside them — main's and the run's,
  which answer whoever reaches them — and only for a connector the org has
  (`connectorsOf`: the shipped ones and its own under `connectors/`). Any other name is a
  404 its log names once, and the folders are kept to that (`keepLegs`): anything that
  appears in one that is not a socket named for a connector, a server another process
  put there or a link to another socket, is removed and said. Whose a post is, its ingest
  checks, before it reads a word of it; anybody can send one, there or to an artifact, so the
  edge takes no more than 32 MB of it (`BODY_MAX`), and answers a 413 past that. It listens
  on loopback, both families, when everything that dials it is on this machine — the org's
  own tunnel, a browser, the bridge — and on every interface when the `publicUrl` is
  answered by something the org does not run, a host's proxy or a platform's router
  (`listensOn`), so the port is no door to the LAN unless it must be. A delivery for a connection
  the org runs, whose ingest is not listening, is held until it does, up to `HOLD_MS`: a process
  that is starting costs the service a wait, not a delivery. Past that the answer is a 503
  with a `Retry-After`, and for a service the org runs no process for, a 502 naming the
  socket, at once. Nothing at a door is a 410 telling the person no sign-in is open, since
  a door stands only while one is, and a page reloaded after its sign-in finished meets it
  closed. The doors DERIVE the address rather than ask for it — the portal guides print it,
  Slack's manifest and GitHub's form carry it — and check it from the internet in while a
  human is there to read the answer: every ingest names itself to a `GET /`, so the fetched
  string says whether the tunnel is up, aimed at this port and in front of this org. A
  subscription that records an address (Teams) is remade when the address changes. With no
  `publicUrl` the org is reached on localhost only, and what needs the internet to dial in
  — Graph's push, a member's Slack sign-in, a GitHub webhook short of `gh webhook forward`
  — waits for the address to exist, said by the door.
- **Artifacts stand beside the grammar.** `<base>/artifacts/<slug>` is what an agent
  published, and the edge hands every path under `/artifacts/` to
  `data/run/artifacts.sock`, which main serves, as it came (`artifactsSocket`). With main
  down the edge answers 502, at once.
- **A crash comes back, a refusal does not.** `entry` picks the exit code by the same rule
  it picks the message: an `Error` the program modeled is a refusal and exits `REFUSAL`
  (2), the runtime's own is a fault and exits 1. The supervisor reads that code (`comesBack`, src/start.ts): a
  fault, a signal or an unasked-for clean exit are restarted with backoff; a refusal is
  logged once and left down until a reload, because a port already held or a key the file
  got wrong will be held and wrong again a second later. The org keeps running with
  whatever is left, and `liquen start` refuses when nothing is.
- **A reload applies the file, and restarts nothing.** `liquen reload` reads the file,
  refuses one the org cannot run on, applies it three-way, and pokes the run: the
  supervisor over the run's socket (`data/run/liquen.sock`, src/reload.ts), and main over
  its own. The supervisor brings its processes in line with the store: a connection
  declared or enabled since starts, one removed or disabled stops, and one that refused
  gets another go, since what it refused over may be what changed. Every other process
  reads the change itself, on its next use. A key a process reads only at its start that
  changed since it started (`startOnly`, src/start.ts) is owed, and the answer names it
  with the command that pays it: `edge.port changed: liquen restart edge takes it up`. A
  command that declares, disables or removes a connection pokes the supervisor the same
  way, and the poke may NAME processes to restart, for what a process reads once at its
  start from elsewhere: the Slack app door names its connection when it has stored a
  carrier, which the ingest picks off the vault as it starts. The supervisor answers with
  what moved, so the door or the command says it. Nothing watches the file, so a half-made
  edit changes nothing; a hand edit to the store is read by main and the connectors on
  their next use, and its connections are run as the next poke finds them. So a
  connection, a grant or an agent is added to an org that stays up. What main offers
  doesn't hang on the file either: every service's rooms and address-book ports stand from
  boot, reached only through an account the agent holds, and the grants are the vault's,
  read at each use.
- **A restart is for what only a start takes up.** `liquen restart <process>…` restarts
  those processes under the running supervisor. Bare, it restarts the whole run: the
  supervisor is asked with SIGHUP, which stops every child as a restart does, main leaving
  what the agents' commands run for the next main, and once its lock is free the run starts
  again detached from the command's own process, so it takes up `.env` too. A stop is only
  ever the operator's own order.
- **A role is a lock.** Every process in an org's run takes an exclusive lock on
  `data/run/<role>.pid` for its whole life and writes its pid inside (src/stop.ts):
  `liquen` is the supervisor, `main` is the mind — the tail, the fan-out, the doors —
  whoever raised it. The LOCK answers "is this role running", because the kernel drops it
  the moment the holder dies, however it dies, so no stale file is ever reasoned about; the
  number inside only says who to signal. Two rules fall out, and they are the same rule:
  - **One of each role.** A main that finds `main` taken refuses rather than become the
    second mind over one log — two tails, two fan-outs, and two mirrors of every line the
    agent speaks, which is a duplicate message on someone's phone. An interface raises an
    ephemeral main only when nothing answers its door, so the duplicate arrives the other
    way round: `liquen start` over a mind a REPL already raised. That refuses too, before a
    single child is spawned, and says which. The locks are taken after the catalog is read,
    so a manifest the run cannot serve refuses on its own terms.
  - **A stop is about the org.** `liquen stop` ends the run, not a process: the supervisor
    first and alone — its SIGTERM fans out to the children it keeps alive, and a child
    stopped ahead of its parent earns nothing but a restart — and then whatever is still
    standing, which was nobody's child. An interface-raised main is stopped like the rest
    and its REPL hangs up, because an explicit order is explicit. Each signal is followed by
    a wait for that lock to come free — the process actually gone, not merely asked, which
    is what makes `liquen stop && liquen start` safe to say in one breath. A holder that
    will not go is named, never escalated: SIGKILLing a wedged supervisor orphans whatever
    still holds its ports. Once every role is down, it ends the agents' bubbles the org's
    records still name.
- **`liquen update` is the org's version, not the harness's.** The org's `deno.jsonc` pins
  the package and its lock names the exact version every task runs, so updating is one
  `deno outdated --update --latest --minimum-dependency-age 0 @liquen/liquen` against that manifest
  (src/update.ts) — `--latest` because the package IS the harness and an org follows it past
  the range it was born with, `--minimum-dependency-age 0` because the registry is ours and Deno's
  default would resolve BACKWARDS past the release being asked for, and the package alone
  because an org's own dependencies are its business. New code reaches a running org at its
  next boot and never before, so the command says who is running — and an org that LINKS a
  checkout has no release to move to, because it runs that folder's files whatever the
  lock says, and a version printed about it would not be the code it runs. Either way the
  org is then synced to the release it runs, as that release (`update --sync`): the tasks
  it ships, and the docs under `data/system/` (below).
- **A release brings the versions it runs on** (src/versions.ts). `lock.json` is the record:
  every npm and jsr dependency, the ones they bring included, each with its version and the
  hash of its content. It is frozen, so CI fails when the code asks for what it lacks, and it
  is a module of the package, so a release carries it. Every process liquen starts runs on
  it, on whatever day the org is installed or its image built. Which way it gets there
  follows from the one lock deno reads per process:
  - *what runs by its URL* has no lock of its own. Main, the edge, the shipped connectors and
    the connect doors are given the record by path, laid at `data/run/liquen-<version>.lock`
    before each start (`moduleArgs`). The shims have a copy under `data/system/libexec/`,
    closed (`--frozen`) and read-only to the agents.
  - *a command, and a connector of the org's own*, are under the org's `deno.lock`, which
    names the org's dependencies too, so the record is brought INTO it, its versions winning.
    What the org's manifest and connectors lead to stays as it was, and a package nothing
    leads to goes: the lock is what an image caches from, and a second version left in it can
    be the only one it caches. `liquen init` lays it. After that each command has a front
    (src/front.ts, src/commands/) that imports nothing from outside the package: it compares
    the lock with the record, and only then loads the command. A lock with other versions
    (an org moved to another release, a checkout that moved, a lock deleted) is brought, said
    in a line, and the command runs again in a second deno, since the first has read the lock.
  - *a linked checkout* is on disk, where deno finds its `deno.json` and the record with it.

  A dependency at the recorded version with another content does not run: deno refuses what it
  downloads against the lock, and the front what deno has just written there. Deno never
  checks its cache again, so the front's sentence says how to take that package anew. The
  package's own pins are exact, for the two entries that run where no org is, `liquen init`
  and the global `liquen`: what they load brings nothing with it.
- **Scaffolding lays the org's files; updating brings `data/system/`** (store/seed.ts).
  SCAFFOLDS are the org's from the moment they are laid, and no release touches them
  again: `shared/instructions.md` and `shared/memories.md`, each agent's
  `instructions.md` and `memories.md`, `config.yaml`. A new agent starts from the default
  two, laid where missing, and its principal shapes it from there; what every agent of
  the org shares is `shared/`'s. SYSTEM DOCS are the release's words, kept as files in
  `data/system/` where agents read them — `instructions/`, `tools/`, `compaction.md`, the
  skills shipped and the ones a connector's door lays — and each is brought one by one,
  so a file a release adds reaches every org. THE MANIFEST is a table of the store,
  whatever `deployment.docs` says: the schema's version, the release last booted, and per
  system doc the hash of the release text the org last took or acknowledged. Against it a
  doc is unedited, edited or deleted, and a release changed it or did not:

  | release | the org's doc | applied by | what happens |
  |---|---|---|---|
  | ships it, no row | missing | boot | laid: new in this release |
  | ships it | as the release's | boot | recorded |
  | changed it | unedited | boot | replaced |
  | dropped it | unedited | boot | deleted |
  | changed it | edited | update | replaced, kept, or the release's laid beside it as `.md.new` |
  | changed it | deleted | update | laid again, or kept deleted |
  | dropped it | edited | update | deleted, or kept |
  | did not change it | edited or deleted | nobody | the org's choice stands |

  One function, `bringSystemDocs`, plans and applies: the unambiguous rows always, each
  ambiguous one through a `decide` its caller gives. Boot's decides nothing — the doc
  stays as the org left it, and every boot names the ones unresolved. `liquen update`
  moves the lock, then runs the same function through the org's import map, so the text it
  weighs is the new release's; its `decide` asks at a terminal and reads flags without
  one, printing the flags that settle each doc: `--restore [<doc>…]` lays again what the
  org deleted, `--replace [<doc>…]` takes the release's words over the org's and deletes
  what the release dropped, `--beside [<doc>…]` lays the release's text as `<doc>.md.new`,
  which nothing loads, and `--keep [<doc>…]` takes the org's as acknowledged — the row
  records the release's hash, and the doc is quiet until a release changes it again. No
  name means every doc the flag fits. The plan is idempotent, so the order of boot and
  update is free. An org with docs and no manifest ADOPTS it: each doc that matches the
  release is recorded as taken, and every other, a missing one included, is the org's
  choice.
- **Local dev keeps its inner loop.** `deno task cli` hosts main in-process behind the REPL,
  and `deno task run:<name>` runs one connection alone; `deno task start` is the same
  headless shape a deployment runs.

## 10. Deferred / parked

**The subagent tree** (§7 — split when one context can't hold an agent's conversations:
main + subagents, message-passing down/up, curated merge into the principal-DM, Schema B
makes delegation a `user` message) · **agent-level memory** (add back only if the unified
session's history proves insufficient) · **park/hold as a first-class state** (takeover) ·
bindings & multi-service fan-out · **debounce** (write-time abort — important, not urgent)
· **global provider-rate cap** (be kind to the API when agents multiply — a happy future
problem; the per-session lease is the correctness invariant and already exists) ·
drafts/suggest mode · plan mode (approval gate +
read-only tool filter) · task_*/todos · queues & routing (call-center: Queue/Assignment/
Capacity; handlers ai|human unified) · **mention-only wake-rule** (cost optimization for
very busy channels — v0 wakes on everything) · departments (sub-orgs) · sandbox providers
(E2B/Fly/Firecracker) · Stagehand as browser tool · memory eviction sweeps · yield-policy
formalization (currently: silence = no send emitted) · timezones in digest · atomic RPC
functions (flock gives cross-process append atomicity on files; formalize transactional RPCs
on Postgres).

**The scribe** (a daily pass that backfills: it reads through `search` the conversations
the mind never drew, `seen="never"`, and makes the cold start from the log, the principal's
profile and the people closest to them; the nightly unload, writing down what a day
taught; and a dreaming pass, rereading older entries against the lines they cite, the
dated and lapsing ones first, to fix, prune or confirm each, and mending links between
profiles that point nowhere. A note checked against its transcript is what moved the agent
past where it was stuck in Anthropic's "The components of agent memory", and every entry
here already ends with the ids of the lines that taught it) · **a reminder's own check** (a command a reminder runs first, exit 0 wakes, 1
skips the model, anything else wakes anyway, so a poll that finds nothing costs no call) ·
**a local group's lines batched** (each line wakes every member today) · **an index for
search's text** (a stored folded column, then FTS5 trigram beside `pg_trgm`, once a search
takes over a second; 71,000 messages scan in a fifth of one) · **a doc loaded by
path** (a `path` condition beside `conversations`, loading while the agent's working
directory lies under it) · **the Cloudflare sandbox's phase 2** (the proxy as the
gateway's outbound handler, so fronted credentials and the egress audit reach a sandbox
there; PROJECT.md, 2026-09-26), and with it the agent's door (a sandbox there reaches none,
so `aread storage://…` fails in it) · **the edge host**
(a `pg_net` trigger delivering each row, a `pg_cron` job running the clock, the doors over
HTTP) · **`install.sh` on macOS**, and a CI job that runs it · **checks on a live account**
(Teams: whether `getAllMessages` delivers the self-chat, whether `$expand=members` lists
the account alone, whether the org hears its own removal from a group; Slack: which leave
and archive events reach the bot) · **compaction's refinements** (the principal's
corrections kept verbatim, a stale checkpoint's age, each denial kept with its draft and
reason) · **model routing** (the decision model's other questions and a second model
family, below) · **wire
facts that land late** (Teams' kind lookup retried, an `external_id` for conversations) ·
**a script's call made whole** (the door writes the call's row before it answers, and main
answers at boot any it finds unanswered, so a crash between the answer and the row leaves
no sent message without its call; worth it once scripts see real use).

Low priority, from reorganizing matias's memory (2026-11-25):

- **The agent's docs under version control.** An org's `data/` is gitignored, so the
  agent's docs keep no history, and §8's unload deletes entries every time it runs: an
  entry pruned by mistake is gone without a trace. A commit of the agent's docs after each
  unload, and after any doc write outside one, makes every prune reversible and every day's
  learning and forgetting a diff the principal can read. To settle: one repo per agent
  under `data/agents/<name>/` or one for `data/`; how the anchor's `git` line reads with a
  repo nested in the org's; and the database tier, where the `docs` table needs a history
  table of its own instead.
- **Checking the docs.** Header problems already show where the doc is shown (§8). The rest
  of what silently fails in a doc could show the same way:
  - a cited id that names no line in the log, an invented citation
  - a link to a profile that does not exist
  - a dated line the agenda cannot read, which never reaches `today` nor fires its
    reminder
  - a `conversations` address the log has never seen

  Checking an entry's facts against the lines it cites is the scribe's dreaming pass,
  above.

- **The decision model's other questions.** Wake or wait is answered (§2, the traffic
  light); act or stay silent, which tier drafts, and which contact a name means are the
  same shape, one pass at a fraction of a think, and the principal's approvals are labels
  already on file for them. The LLM still writes every draft and every note. What the
  light leaves for later:
  - **The agenda first, with no model**: a room named in today's agenda counts as engaged
    for a few hours around its time, and the model takes the long tail.
  - **Jev**, from TypeSafe AI, a decision model known so far only through vendor claims:
    the lights on file are the bursts to replay it on beside Haiku.
- **An open model for an agent's daily work.** DeepSeek V4-Pro runs an agent like matias for
  about a tenth of Opus 5.5, priced on a real week, and trails it by 5 to 20 points on the
  benchmarks the two share. `openrouter` and `architect` reach it and its kin; what is left
  before an agent lives on one:
  - **The trial**: a replay of a few dozen real turns, side by side.
  - **`deepseek` as a provider of its own**, on its Messages endpoint: `^deepseek-` names, no
    keep-alive (its cache is free to write and lives hours to days), and price rows that
    know its off-peak half.
  - **Media**: V4-Pro reads no images and no route takes documents, so each becomes a text
    marker carrying its `path`, unless a processor describes it first.
  - **A price for a routed call.** An exchange sells each call at whoever's price serves it,
    so those calls are unpriced until the org writes a row. OpenRouter says what a call cost
    in its answer (`usage.cost`) and Architect in a receipt read apart; the usage table has
    no column for either.

## 11. Reference landscape (what we took from each)

- **Pi**: minimal loop, driver-API shape (prompt/steer/followUp/subscribe), 4-mode I/O.
  Barrier: sessions-as-files → mu drops storage. "mu: like pi but smaller."
- **OpenHands**: event-stream + append-only log + stateless agent + pub/sub + condensation-
  as-events + `cause`. Rejected the strict action/observation binary (open input vocabulary,
  small closed output vocabulary).
- **open-bsp-api**: parts/content model (A2A/MCP-derived), producers/dispatchers, agents
  table (ai|human), respond-tool pattern, abort-on-newer, media-preprocessor.
- **Claude Code**: hooks (PreToolUse = universal gate), skills' progressive disclosure,
  CLAUDE.md cascade + auto-memory, background-shell pattern, channels contract
  (capability flag + notification + reply tool + permission relay), system-reminders,
  compaction prompt, MidConversationSystemBlockParam, /recap vs /compact.
- **Claude Agent SDK**: canUseTool/hook callbacks, tool allowlists, in-process MCP.
- **Managed Agents**: brain/hands/session-log decoupling — the hosted twin of this
  architecture (wake + getEvents + events-in/out + tool_confirmation). Validation + possible
  backend, not foundation (Claude-only, server persistence).
- **nanoclaw**: container-per-session isolation, two-DB inbound/outbound, per-group config,
  approval gates, destination maps (send with `to`), OneCLI credential injection.
- **OpenClaw**: channel breadth, queue modes (steer/followup/collect ≈ xi + coalescing),
  per-channel-peer isolation.
- **Hermes (Nous)**: the learning loop as a SECOND agent over the same transcript. After a
  turn ends (every ~10th, not every one), a daemon thread forks the agent onto a snapshot
  of the messages and hands it one prompt: *what here is worth keeping?* The fork inherits
  the parent's provider, model and cached system prompt — so it rides the same prefix cache
  — and runs under a tool whitelist of memory + skill writes only, everything else denied at
  dispatch. Writes land on disk; the live conversation and its cache are never touched, and
  memory reaches the prompt as a frozen snapshot at the NEXT session's start. A separate
  idle-triggered curator (days, not turns) consolidates and archives what went stale, and
  writes only skills the agent itself authored — hand-written and pinned ones refuse
  autonomous edits *because no user is present to consent*. Three things worth stealing: a
  correction is a first-class learning signal ("stop doing X" edits the skill, not just
  memory); the review prompt names what NOT to learn (environment-dependent failures,
  "tool X is broken") because a wrong lesson becomes a permanent self-imposed constraint;
  and a `journey` view makes everything learned visible and prunable by the human.
- **OpenCode**: harness-as-server + OpenAPI + SSE; generate clients from spec.
- **Paper (arXiv 2604.14228)**: "minimal scaffolding, maximal operational harness"; no
  judge (environment ground truth); five-layer compaction; lazy CLAUDE.md; sidechain isolation.

## 12. Design log — key simplifications (all resolved)

- **No wake-rule** — wake on everything readable; the model decides relevance and stays
  quiet on noise (cabra-bot's scan model). §2/§5. *(Mention-only wake-rule = deferred cost
  optimization, §10.)*
- **No cursor** — push-based, so **context = a bounded query** from the last `summary`;
  recovery re-derives pending work from the log. §7.
- **Three channels** — think (`thinking`, private) · assistant (bare text → principal) ·
  send (tool → peer). `send` is never principal-directed. §2/§5.
- **Concurrency** — one turn per agent (the turn lock); agents parallel (global cap). §2/§9.
- **Tools** — core surface = **`send` · `search` · `cancel` · `bash`** +
  dynamic MCP; background / docs-memory = substrate + skill, *not tools*. The default
  OFFER is the surface minus `send`, which an org adds where its agents have peers or a
  world to write to. §9/§10.
- **Internal-event anchoring** — per-agent `local` scratchpad. §7.
- **Shared inbox** — every agent reads; coexistence-yield self-coordinates. §4.

## 13. Future work (recorded, not v0)

- Harness quality measurement (SWE-bench/Terminal-Bench + private CX suite; tokens-per-task;
  resume-correctness; interventions-at-fixed-quality; **yield precision**; A/B vs Claude Code).
- Prompt-injection gating at ingest (sender allowlists, gate on sender not room, pairing).
- Coordination-failure metrics (double-send / dropped-thread as queryable log patterns).
- Hydrate/dehydrate for sandboxes (materialize scoped docs in; snapshot working dir out).
- MCP tool-permission facts (annotations = untrusted hints; enforcement host-side).
- Parked models (relevant with the tree / scale): agentverse entity model (endpoints/
  wirings; **relationship class** as permission input; `peer_id` identity unification);
  call-center dynamics (Queue/Assignment/Capacity; handling vs supervising capacity);
  yield-policy inputs (confidence/presence/latency/sensitivity; `suggest` = draft-for-one-tap);
  operator-console UX (two-pane chat + pinned context; Teach/Whisper/Why/Promote);
  cross-contact info-flow (scrubbed up-promotion, memory-laundering guard).
- **An Android phone**, the principal's own. It runs Linux three ways: Termux, a userland
  with no root, where Deno runs inside a `proot-distro` Debian; Android's Linux Terminal, a
  Debian VM on Android 15 and later; or ADB from another machine, which drives the phone
  rather than running on it. By value:
  - **A surface**: SMS sent and received (Termux:API, or an SMS gateway app), the call log
    and who is calling, and the notification listener, which turns what any app posts (a
    bank alert, an Instagram DM, a delivery) into an event though the app has no API. A
    connector like the WhatsApp bridge.
  - **Senses as calls**: location, a camera shot, the clipboard, the battery, sensors,
    speech, a vibration for attention, a 2FA code arriving by SMS.
  - **Hands for apps with no API**: ADB and the UI tree read a screen as text and tap and
    type into it. Fragile, and acting as the principal inside an app goes through the gate
    like any call.
  - **An exec plane**, the weakest: Android kernels mostly refuse the unprivileged
    namespaces `bwrap` needs, `proot` traces every call, and Doze and the phantom process
    killer end background work without a wake lock and changed developer settings.
  
  The phone holds the principal's whole life, so what runs there offers a narrow set of
  gated calls (send this SMS, read the notifications since a moment), never an open shell.
- **One mind across many logs.** A person with a company agent and a personal one ends with
  two, like two mailboxes, yet an agent centralizes a life and should be one. One mind
  reads several logs, and each fact stays in the log of whoever owns it, since a copy
  breaks its owner's retention, legal hold and offboarding. By role:
  - **Reads** pull from every log the mind holds a grant for, merged by time when the
    window is read. A line's id names its log (`work:d5e566`).
  - **Actions** land in the log and room they belong to, through that org's permission
    table and gate.
  - **The mind** lives in the main log, the personal one: its thinking, its checkpoints,
    its identity.
  - **Memory** lives where its sources live: a note citing work lines under the work org, a
    personal one under the main agent, one citing both under the stricter owner. Revoking
    a grant takes the log and its notes together.
  - **Execution environments**: `bash` takes an `env`, named in the config as a bubble or
    an ssh host. The env's owner gates it: the ssh key's forced command lands in that
    org's own door, which applies its table and logs the command. The key lives in the
    vault, and a remote host that needs the egress guard runs its own bubble.

  Block's Buzz takes the other road: an identity is a keypair that travels, while memory
  and history stay with each relay. Three of its ideas carry over: identity links the orgs,
  not hosting; home and body apart, the log as home and each env a body; presence as a
  renewed lease, so one identity never runs two minds. An employer that wants its agent on
  its own servers gets two minds and a narrow, gated channel between them. Log-qualified
  ids serve both roads.
- **Typing out.** The agent would show it is writing where it holds the floor (§2): main
  stamps `status.typing` on the newest row it is answering when such a turn starts,
  renews it about every 15s while the turn runs (WhatsApp drops a composing state after
  some 25s), and takes it off when the turn ends without a send there or a send waits on
  the gate, since minutes of "typing…" for an approval read wrong. A digest's turn shows
  nothing: it is a glance at the phone. The dispatcher carries the stamp as it carries a
  send, to the bridge's `status` action (`SendChatPresence`, composing and paused), and
  read receipts could ride the same leg, the contact seeing blue ticks when the agent
  reads. Teams bots can send typing; Slack apps cannot.
- **Typing on the conversation.** A writer belongs to a conversation, not to a message: the
  stamp rides the newest row only because rows are where the log keeps state. A
  conversations row with a mutable status of its own would hold it whole, reach rooms the
  window no longer shows, and leave the rows' history untouched.
- **Requests to the harness as rows of the log.** A process asks main to act (bring an
  agent up, take a reload) by appending a harness event that names what changed, and main,
  which tails the log, acts and writes the outcome onto that row, as a dispatcher writes a
  send's delivery. A send is already this round trip between processes. What it buys over
  a socket: delivery across hosts where the log is Postgres, a request kept while main is
  down, and every roster change in the record with its outcome.
- Rejected & why (for future selves): **A2A** as gateway protocol (peer-protocol ceremony
  vs driver shape — open-bsp already ships A2A types); **MCP channels** for ingestion
  (local-subprocess topology, can't publish to a log).

## 14. Naming

- **mu** — the step (μ: smallest). **nu** — the turn. **xi** — the consumer, the log
  boundary (μ < ν < ξ: step ⊂ turn ⊂ consumer).
- **agent** = the AI (alter-ego) · **principal** = the human it belongs to · **peer** = the
  other party (external contact or another agent). **principal-DM** = the agent↔principal
  conversation.
- **EventLog** — durable plane. **Stream** — ephemeral plane.
- **小-window** — the dispatch-echo race window (小 = "small"; a fortunate glitch).
- **Schema B** — role = "did this session author it?" (self → assistant, else → user).
