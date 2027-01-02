# PROJECT — the roadmap to a working implementation

Companion to [DESIGN.md](DESIGN.md) (the what and why); this file tracks the arc (the
when). Status as of 2026-08-12 (Slack live, both directions, model in the loop).

## v0.0 — one agent, files, CLI (the "it's alive" milestone)

### Done — the spine, all tested (69)

- `store/` — log (publish/read/subscribe/lock, multi-process, store-owned uuidv7 ids), id
  (uuidv7 generator), docs (progressive disclosure; 2026-08-04: one discovery rule — a doc
  is a frontmattered .md, recursive, kind in frontmatter, on the `system/·org/·agents/`
  layout), lock (a `locks` row in the log's DB, steal-reporting TTL), agents (the registry:
  `agents/` folders declare — the framework way — and `syncAgents` mirrors the table at
  start; REPL principal = OS username, name-matched to its agent, auto-created on first
  run; later: N:M principals↔agents, autonomous agents)
- `render` — Schema B, no-turns boundary derivation, weld, docs cascade
- `mu(input, transport)` — the pure step; `transport` — the model edge (Anthropic today;
  the layer another provider adapts in). Chain: main → xi → nu → mu
- `nu` — the turn (render → mu w/ backoff → stamped events, `meta.stop` on the last)
- `xi` — short-lived invocation: `decide` once (think | act | ignore) from one window,
  lockless ignore, steal-sweep, gates, send/search; a turn ends with ONE atomic
  publish+release, so the wake it fires never finds the lease held
- `main` (2a) — the process: holds the subscriptions and nothing else — each agent tails
  the log through its own policy-scoped port (2026-08-01: `policy.ts`, the RLS seam —
  `scoped(log, {readable, writable})`: reads filter before the window limit, writes are
  WITH-CHECKed all-or-nothing, delivery itself is filtered à la Realtime; defaults
  allow-all until the connections map). No poke payload, no queue; the turn lease is the
  concurrency control, and it lives in the store. Keeps only the in-flight set, so
  teardown can await it
- `cli` (2b) — the line REPL over the log: stdin → principal message; streamed
  deltas (text live, thinking dim); tool/send/error lines; approval cards with
  `/y` / `/n`. Run: `deno task cli [agent]` (org in `./data`; knobs in
  `org/config.jsonc`; `ANTHROPIC_API_KEY` via `.env`).
- `exec/` — the exec plane (DESIGN §9, from the pi / Agent-SDK study): `bash`
  tool (workspace cwd, 120s default timeout, merged output, middle-cut
  2000 lines/50KB with full output persisted to `.out/`, non-zero exit →
  is_error, unasked by the default rule table) + `aread`/`awrite`/`aedit` binaries
  (one `afs.ts` source, PATH shims in `{dir}/bin`; head-truncated paging read, stdin write,
  conflict-marker multi-edit with exact→fuzzy matching, BOM/CRLF preserved).
  Installed by main by default; `rg`/`fd` come from the image, not from us.

### Remaining for a working v0.0

- ~~Live smoke~~ **done (2026-07-20)** — transport round-trip + tool cycle live; full
  CLI conversation: think → bash(awrite+aread heredoc) → act → closing reply, verified
  against the log and the workspace. Caught and fixed one real-API render bug:
  `mid_conv_system` blocks are only valid in TRAILING position — separators and error
  markers are now plain text blocks; `sys()` is reserved for the `now:` anchor.
- ~~Seed docs~~ **done (2026-07-20)** — `store/seed.ts` installs the cascade
  write-if-absent at boot: `harness/instruction/principal.md` (the machine contract,
  memory hygiene baked in), org + agent placeholders, one lazy example memory. Live
  verified: identity honesty, memory writing (one fact per file, frontmatter, deletes
  the placeholder), style adaptation.
- ~~Compaction~~ **done (2026-07-20)** — the checkpoint layer (`src/compact.ts`, from
  the pi study): `summary` event with `covers: [from, to]`; xi runs a bare checkpoint
  mu call — the checkpoint IS the turn (nu decides; the summary's insert wakes the
  displaced think) when the visible window outgrows `compactAt` (default 150K est.
  tokens — the API's server-side trigger; `keepRecent` ~20K uncovered); iterative merge folds the previous summary;
  render drops covered events and leads with the checkpoint. Pruning was already
  render's closed-region collapse.

- **World render as XML** (2026-08-13) — a formatter review of the multi-conversation
  window (2 WA DMs + a 3-sender group + Slack DM + channel) found the old
  `## service · peer` line derived its header from the *sender*, shredding groups into
  per-person headers, hiding channel identity, ignoring `kind`, and leaving every mark
  forgeable in plain Markdown (a peer's body could fake a principal line). Rework (§5):
  world messages render as `<conversation service id kind name>` elements of `<msg from
  at>` lines — inbound runs ts-sort then partition per conversation; the agent's sends
  join their element as `from="self"`; `&`/`<`/`"` escaping makes forged tags inert, so
  plain user-role text is by construction the narrator or the principal (the mind session
  stays the ordinary user/assistant chat — plain, separated from the tagged world). Delivery
  failure became visible the same pass: permanent dispatch failure stamps
  `envelope.status = failed` (setDelivery; store already round-trips `status.state`) and
  the line renders `status="failed"`. Element `name` is empty until ingest stamps it:
  `conversation.name` exists end to end (type, store column, render attribute) — the
  connector just never fills it. Stamping the group subject / #channel name is a
  connector task (whatever lookup/cache it takes lives below the frontier).
  Follow-up (2026-08-13): renamed wire coordinates to `address` (`connection_address`,
  `conversation.address`, `sender.address` — `id` reserved for store pkeys, matching the
  store's columns); the element is `<conv>` and carries the FULL envelope: every non-null
  `Conversation` field (`address`, `kind`, `name`, `thread`) plus `connection`. Addresses
  went bare the same pass (§3): a Slack channel is `C123`, a GitHub issue `owner/repo#42`;
  dispatchers route on `envelope.service` and target with `connection_address` +
  `conversation.address`; `external_id` stays prefixed (the store-wide merge key). The
  sanitizer is deliberately hand-rolled (`escText`/`escAttr`, three substitutions): we
  only EMIT XML, never parse it, so escaping-on-encode is the entire surface — a closed,
  exhaustively-testable rule, no dependency.

- **A transcript inherits the attention of its note — LANDED 2026-08-28**: found live. A new
  contact sent a voice note at 14:40; asked about it, the agent read `<audio/>`, said "te
  aviso cuando esté" and closed. The words landed at 14:44, correctly and on time — and then
  sat there, because to the ladder they were ambient news in a room the agent held no floor
  in, due at the next digest 13 minutes out. The principal then wrote "ok" at 14:56; the
  agent woke in 2s (rung 1 works), read the transcript, answered `<|SILENCE|>` — and that
  silent turn, being an own-voice closing at home, reset the last look and pushed the world
  another 15 minutes. Fix: a transcript is not new news, it is its note becoming readable, so
  it wakes once the note is behind the last look and never counts as a second arrival in the
  depth (§2). The other half of what the incident showed is DELIBERATE and stays: a turn that
  answers `<|SILENCE|>` still spends the whole world's digest clock, because it still read
  the whole window — the look is what the clock measures, not the output, and one look sees
  every conversation (§2). What the agent still lacks is any notion of a **debt**: "te aviso
  cuando esté" bought no attention, so the turn that finally read the words was free to drop
  the promise. Watching it before building anything; the scheduler (§10) is the obvious
  answer if it recurs — an undertaking to come back should arm the agent's own alarm.

- **Prompt-cache breakpoints on the conversation — LANDED 2026-08-11**: the request now
  carries three marks, not one. The system prefix (already there), the **closed/trailing
  boundary** (collapsed history: written once, then read forever), and the **last block
  before the anchor** (the live tool chain, which only grows while a turn runs). Caching is
  opt-in per breakpoint — nothing is cached without a `cache_control` mark, so the whole
  conversation was previously re-sent at full price on every tool round-trip. Transport
  needed no change (it passes `params` straight through) and `metered()` already recorded
  `cache_read_tokens`/`cache_write_tokens`, so the effect was measurable immediately.
  Measured on a 5-round-trip task: fresh input pinned at **84 tokens** (the anchor alone)
  for every request after the first, 9316 input tokens → **1834 billed-equivalent, 80%
  saved** — and the ratio improves with turn length, so a 19-tool bench task gains far
  more. Two invariants this rests on, both now tested: a `<conv>` element must not span the
  boundary (trailing messages joining it would rewrite the prefix's last block), and the
  chain appends across round-trips because each re-entry is a NEW step — `weldOrder` only
  groups uses-before-results *within* one turn (parallel calls), which is a single request
  anyway. A mid-turn message landing out of order costs a miss, i.e. a normal write.

- **Media, both directions — LANDED 2026-08-11** (plan of 2026-08-13, implemented as
  written, plus a request-level inline budget: 12MB raw NEWEST-first across the trailing
  region, so an attachment burst can't outgrow the API request cap — older files keep
  their markers; and per-file 3MB. Slack ingest downloads via org token → any authorized
  grant's token → env; dispatch uploads via `files.getUploadURLExternal` +
  `files.completeUploadExternal` with the text as `initial_comment`, best-effort ts from
  the share for the echo merge — absent, the echo lands as its own row. Deliberately NOT
  echo-deduped by content; revisit if live dupes annoy. Same day: `uri` is a real URI —
  `file://` local (canonical), `http(s)://` external, passed through untouched (no
  broker fetch/upload; `size` nullable). External images/PDFs reach the model as
  url-source blocks — the API fetches them itself, budget-free; Slack dispatch folds
  links into the text (unfurl), WhatsApp will pass them natively. Same day, the
  model-initiated half: `aread` on a bytes file → `MEDIA_MARK` sentinel → bash peels it
  into `ExecOutcome {output, files}` → FileParts on the tool_result event (generic; the
  transport shapes provider blocks) → render inlines them inside the tool_result
  content — the aread-a-picture loop, Claude Code's Read pattern.) Original plan:
  1. *Types*: `FilePart` already exists (open-bsp shape: `kind: MediaKind`, `file:
     {mime_type, uri, name?, size}`, `text?` caption) — `uri` becomes a LOCAL path; no
     new types.
  2. *Storage*: conversation-scoped, `${MU_DIR}/conversations/<safe(address)>/media/
     <content-hash>.<ext>` — content-named so re-downloads and the echo are idempotent;
     `safe()` = the address hashed/slugged for the filesystem. (Alternative flat
     `media/` rejected: the conversation dir is already the §8 conversation scope.)
  3. *Receive*: the connector downloads BROKER-side with its credential (Slack
     `url_private` + bearer; WA decrypt) and publishes the message with the FilePart
     pointing at the local path — the platform URL+token never cross the frontier (§9).
  4. *Render (the Anthropic side)*: inside the `<msg>` a media part renders as a
     its kind's element (`<image name path/>` — escaped like everything else); for images/PDFs in
     the TRAILING region render ALSO appends a real Messages-API content block after the
     element (`{type: "image", source: {type: "base64", …}}` / document block) — the
     model SEES the picture, not a filename. Closed region keeps only the marker (the
     tool-pair collapse pattern: heavy blocks are recent-only, the path is the durable
     handle the agent can re-view via `aread`/bash).
  5. *Send*: `send` gains optional `files: string[]` (workspace/media paths); same gate;
     the dispatcher uploads broker-side (Slack `files.uploadV2`, WA upload) and
     backfills `external_id` so the echo merges as today.
  6. *Anthropic mechanics*: SDK base64 image/document blocks, size-capped; no Files API
     initially (requests stay self-contained; only trailing carries weight).
  7. *Tests*: ingest writes file + part; render marker + trailing block + closed-region
     drop; dispatch upload; media echo merge.

- **Behavioral bench** (2026-07-20) — `deno task bench` (Terminal-Bench methodology:
  instruction + fresh org + programmatic check over log/workspace/docs state; Sonnet-tier,
  ~1min, 9 tasks: greet, file, memory, gate-approve/deny, truncation, burst, world,
  compaction). First runs found + fixed two real bugs: the **coalescing race** (messages
  landing between window-read and closing-publish were swallowed → `meta.consumed`
  horizon on closings, honored by owed/render/compaction) and a **render 400** (final
  user turn left empty by the race shape). Also hardened the memory format via a
  concrete example in the seed contract.

- **Terminal-Bench adapter** (2026-07-20) — `bench/tbench/` (Harbor `BaseInstalledAgent`,
  pi's pattern): headless task mode (`src/task.ts`, `deno task compile:task` → one
  binary: harness + transport + afs multi-call), uploaded per trial. First 16-task run
  on Sonnet 5: **11/16 (69%)** vs Claude Code + Sonnet 5 at 74.6% on the full 89-set.
  Findings fed back: timeout alignment (exit before the outer harness kills), the
  **stall-retry poke** (error-idle after an API outage burned a task; task mode now
  re-pokes bounded), and doc-index completeness assertions (killed self-discovery probes:
  greeting = 0 tool calls). A second cycle (pass-side trajectory audit → fix) found two
  more harness bugs: the **fresh-shell cd tax** (model re-cd'd every call → sticky cwd via
  a pwd sentinel that also preserves the real exit code) and a **background-pipe hang** (a
  detached `cmd &` held the stdout pipe open forever, hanging the call → pump-via-readers,
  wait for bash's own exit, grace-flush, cancel). Net: three tasks flipped fail→pass
  (mailman, configure-git-webserver, write-compressor), projected **~25/32 (78%)** —
  in/above the Claude Code + Sonnet 5 band (74.6%) at ~1/7th the cost (~$39 vs $288).
  Capability gap remaining: **no image/vision path** (chess-best-move, gcode-to-text
  unwinnable; arrives with v0.2 media).

v0.0 is **feature-complete**. Remaining before calling it: a long-session live smoke
(exercise compaction against the real model) and general hardening as usage reveals it.

- **Store → SQLite (done).** The event log moved off a JSONL file to embedded SQLite
  (`node:sqlite`, in the runtime → survives `deno compile`), behind the same store port.
  This subsumed the old "log growth" hardening item (indexed reads, no scan/segment-rotation),
  and brought the idempotency index, updatable delivery bookkeeping, and privacy-filter-at-
  source for free — all reimplementations the flat file would have needed by hand. Same port,
  so mu/nu/xi/main were untouched; only `store/log.ts` changed. Small jump to the Postgres
  substrate (both SQL). See DESIGN §9 "Storage ports & backends".
- **First connector (done, v0.1 preview).** GitHub, both halves, open-bsp shape:
  - **Ingest** (`connect/github.ts`) — portable webhook function: receive → verify HMAC → map →
    publish; injected `publish`, edge-portable; `deno task ingest:github` (fed by
    `gh webhook forward`). Cross-process wake (ingest → SQLite log → a `main` subscriber) is
    functionally tested.
  - **Dispatch** (`connect/github_dispatch.ts`) — subscribe → the agent's outbound `gh:owner/
    repo#N` sends → post via injected `post` (the `gh` CLI locally, holding the scoped write
    token *outside* the agent's context; a `fetch` on edge). `deno task dispatch:github`.
  - **Dedupe/echo/edits are the store's** — one mechanism: the flattened `events` table
    upserts on `external_id` (`json_patch` merge, the open-bsp trigger). The ingest stamps the
    artifact id (comment/review) or the delivery guid; dispatch backfills the posted comment id
    via `setDelivery` — so a retry, an edit, or our own comment looping back all MERGE (no new
    row, no wake). If the echo wins the race, `setDelivery` absorbs the echo row into the
    outbound one — so `selfLogin` (author-based skip) is fully retired; the ingest is
    authorship-blind. The in-memory `Dedupe` is gone.
  - **Flattened schema** (2026-07-24): every queried scalar a column (`*_address` naming,
    `agent_id`/`session_id`, `timestamp`/`created_at`/`updated_at`), `payload` + `status` JSON;
    append order = implicit rowid. See DESIGN §9 storage.
  - **Privacy-at-source mechanism** landed in the store (`read({conversations})` → `WHERE IN`;
    2026-08-01: `ReadQuery.filter` — a row predicate applied BEFORE `limit`, RLS `USING`
    semantics — which `policy.ts`'s `scoped()` pins per agent).
  - Still open: wiring the readable pushdown to the connections map (the scope that fills
    `conversations`).

## v0.1 — Slack + the org shape

5.5. **Connections + policy — LANDED 2026-08-05**: `connections` (`service, address,
   shared, owner_kind?, owner_id?`) + `memberships` (open-bsp's `conversations_agents`,
   address-keyed) in log.db; `policyFor` = the three-branch predicate (membership ∨ shared
   ∨ owned; the mind is a one-member conversation — privacy is plain membership), LIVE via
   read-through prepared statements (no snapshot-at-boot, no restart on bind); local =
   team chat (visible iff member; `send` to an agent's name → `dm:<sorted>` + both ends
   enrolled); derived for folder agents, explicit principals stay allow-all.
   `liquen connect` LANDED for Slack 2026-08-12 (`deno task connect:slack`): the PASTE door —
   prefill link (user-only manifest: the bot leg is not required and only breeds the
   wrong-token paste) → dashboard install → **Reinstall to Workspace** (the manifest
   declares user scopes; only re-consent GRANTS them — the one step that actually tripped
   the first live run) → paste xoxp (TTY prompt or piped stdin) → shape guard (`auth.test`
   vouches for a bot token too, returning the BOT's user id: binding it as a principal
   would poison the identities map) → `auth.test` resolves the workspace (a token string
   never identifies one) → the same three map writes as the oauth door, but bound to the
   REAL registry name (OS username), so the classifier and the alter-ego dispatch resolver
   light up. Paste = local/dev tier; the hosted oauth door = org tier (one shared link, N
   principals). Still open: `--bot` / `--agent <name>` / `--shared` connect options (bot
   paste via `auth.test` on xoxb; per-agent apps for per-agent bots — one bot per
   app×workspace, a reinstall only rotates); ingest carrier per vaulted app token (landed 2026-08-25 with `liquen connect slack bot`);
   WhatsApp pairs by QR/code locally, by code through the mind remotely; SSH+REPL is the
   remote steering door.

6. **The identities map for real** — table LANDED 2026-08-05 (`identities(service,
   address, owner_kind, owner_id)` beside the registry; `conversation.kind` column too).
   Setup/management (2026-08-06): the oauth callback WRITES the map (workspace anchor +
   identity binding + vault legs; test-pinned), `deno task status` inspects it (secrets
   redacted), and oauth types against the official `OauthV2AccessResponse` (the open-bsp
   lesson). Messaging half LANDED 2026-08-12: ingest/dispatch on `@slack/types` /
   `ChatPostMessageResponse`; `channel_type` stamps `conversation.kind`; the sender handle
   classifies through `identity()` (wire id stays honest, resolved name + `meta.slack.
   identity` ride along); memberships MIRROR the wire — join/leave events move rows
   (`deleteMemberships`: a leave is a revocation, policy is live) and each event's
   `authorizations` passively enrolls bound identities; dispatch picks the author's xoxp
   (alter-ego) before the org bot. Live-verified end to end 2026-08-12 (item 7).
   **The mind-alias — LANDED 2026-08-12** (§4 "self-talk is special"): a
   principal-identified conversation (WA self-chat, Slack self-DM) maps to AND from the
   mind by **COPY, never rewrite** — an event with the right envelope must exist in the
   log to be dispatched, and the wire original stays honest where it landed. One
   broker-side component, `connect/mirror.ts` (a subscription main holds), two rules: fan-in
   copies an alias inbound into `mind:<agent>` (provenance in `extra.via`; the agent
   wakes on it like a REPL line); fan-out CCs **every mind event the REPL shows** to
   every binding except the origin surface — the voice as `[agent] …` (a
   self-conversation renders both speakers as the principal; the tag is the surface's
   only input/output distinction), tool calls as redacted
   one-liners under a tag of their own (`[agent tool] bash(git status)`), and the principal's own
   words as `[you via whatsapp] …` (input replayed as output; fan-out over fan-in's own
   copy is what cross-syncs surfaces, and a REPL line CCs everywhere as `[you via repl]`).
   Every crossing line opens with WHO — one tag shape, no quoting.
   Each CC is an ordinary outbound event: the dispatchers post it unchanged and the
   platform echo merges by its own `external_id` — no per-surface delivery rows needed.
   Fan-in guards the echo on both sides of that merge: it settles (`settleMs`, default 1s)
   and re-reads before copying, so an echo the backfill absorbs copies nothing (the
   小-window one layer up); and when the backfill NEVER comes (a dispatcher that crashed
   between posting and stamping, a Slack file share that returned no `ts`), the same words
   sitting on a CC that still has no `external_id` identify the echo as ours — the mirror
   stamps that CC (`claimMs`, default 60s), which absorbs the echo exactly as `setDelivery`
   would have. Measured before the guard existed: with two alias surfaces the slip is not a
   duplicate but a runaway — each phantom copy fans out to the other surface, echoes again,
   and the mind grew 1 → 23 messages in ten seconds with the quoting nesting (`> > …`).
   Bindings (`log.aliases()`; `aliasOf` matches envelopes on the workspace root, so
   events anchored to the team/bot still hit the grant's binding) are DERIVED where
   platform structure gives them away and RECORDED where the id is opaque: an owned WA
   connection's self-chat IS its own address — nothing stored (don't record the
   derivable); the Slack paste door resolves the
   self-DM via `conversations.open` on the granting user's own id (no listing, no
   pagination — supersedes the `conversations.list` plan; the oauth door doesn't bind
   yet, backlog) and records it as `extra.self_conversation` on the grant row. Hiding is POLICY (§6): the alias conversation is invisible to its own
   agent, reads and writes alike — the copies are its face in the window, the world
   render never sees the surface, and `send` can't reach the principal. NO BACKFILL:
   the mirror tails live; only the REPL reads the log. The REPL paints alias-borne
   principal lines as `[via slack]` and stays silent on CC plumbing. Not mirrored v0:
   permission cards, edits/deletes of already-copied messages, mirror-downtime gaps.
   **Minds are user-scoped — decided 2026-08-12**: self-talk on an owned connection is
   the ONLY alias source. The declared-handle × shared-connection derivation (org-number
   DM as the principal's mind) was REJECTED on the secretary counterexample: a shared
   account has other humans behind it — the secretary holding the org WA would see the
   mind's traffic and could write into it as a third participant; those DMs are world
   conversations the agent serves. Explicit bindings (a `liquen alias` door — what Teams'
   1:1 bot chat would need) deferred until wanted. Side fact for the CLASSIFIER (not
   aliases): Slack ids never need declaring — grants carry them (`auth.test`); an
   ungranted principal could resolve by declared email via `users.info` /
   `users.lookupByEmail` (`users:read.email` scope) if bot-tier recognition ever wants
   it.
   **The resource-shaped tables — LANDED 2026-08-13** (the recap that killed identities):
   agents and connections are RESOURCES, and every table is either mirrored-from-files or
   written-by-flows, never hand-edited. (a) `agents` absorbed `config.json`: columns
   `provider · model · effort · email · phone`, mirrored at start (model/effort override
   MainConfig defaults and reach the transport — test-pinned; malformed config or unknown
   effort fails the boot loudly). (b) `connections` reduced to `(service, address,
   shared, agent_id?, meta?)`: `agent_id` = the owner, `meta` = discovered account facts;
   upsert PRESERVES absent agent_id/meta (a door writes what it knows); the paste door
   now OWNS the workspace row (`agent_id` + `meta.user`). (c) `identities` DISSOLVED:
   declared handles are agents columns, discovered bindings are the connection's
   ownership edge, and the log.db migration folds old identity rows into connections
   before dropping the table. (d) the vault dropped `kind`:
   key `(service, connection, owner_id)`, secret a service-shaped JSON BLOB
   (`{token, app_token}` — "store the app token with every slack connection credential");
   `put` merges fields so no door clobbers another's; creds.db migrated in place (tokens
   folded per owner, table dropped) with the live xoxp+xapp verified readable. Parked
   from the same recap: an **`acl` table** (actor × resource × action — agents AND
   connections are the resources), mirrored from an org-level config.json into POSIX
   ACLs on workspaces and broker checks at the frontier — `shared` is its degenerate
   "everyone" row until then; identity at the broker door is the per-agent socket's path,
   filesystem-enforced when multi-user lands (§9 the door).
   **Slack legs — LANDED 2026-08-14** (the beast dissolved): a Slack user grant is its
   own connection, addressed `<team>:<user>` (the connector splits on `:`); the bot leg
   is the bare `<team>`. Ingest reads the leg a delivery arrived through off
   `authorizations` (`user_id` + `is_bot`) and stamps it as the event's anchor, so the
   two judgment flags of the tables refactor closed structurally: the oauth door now
   writes each principal's OWN owned row (no shared anchor to fight over, no sidecar
   binding), and branch-2 visibility is per-leg (an owned leg's events are exactly what
   that leg's token saw — owner-sees-all is the account view by construction).
   `meta.user` gone (the address carries the user); classifier = split + ownership;
   passive mirror = any delivery on an owned leg enrolls it; join/leave mirror only the
   leg's own user (others' churn is their legs' fact). "One connection = one credential"
   now holds for Slack: the leg's blob is `{token, app_token}`, the bot's `{token}` at
   the bare team; dispatch resolves author's leg → team bot → env. The identities-fold
   migration mints leg rows directly (old identity addresses WERE leg addresses); the
   live db was rewritten in place (1 connection, 11 events, 2 memberships, 1 credential
   re-anchored — policy-visibility and token resolution verified post-move).
   **Ownership is the privacy switch + the vault is KV — LANDED 2026-08-14** (corrects
   the entry above: deliveries are per APP, not per grant — one app on a workspace is
   ONE socket, one copy, `authorizations` listing every grant; the "per-surface delivery
   rows for ingest visibility" open is RETRACTED — what survives of that need is the
   outbound mind-alias fan-out only). The batch: (a) `shared` column dropped — ownerless
   ⇒ the org's shared inbox, owned ⇒ private, no live row ⇒ membership-only (acl refines
   later; the open-bsp "never infer shared" lesson retired with its premise — the
   ownerless-but-private anchor row no longer exists as a shape). (b) The anchor rule
   per delivery: bot can read it → the shared pipe (bare `<team>`), only a grant can →
   that grant (`authorizations`/`is_bot`) — a personal DM never anchors to the shared
   pipe even with a bot coexisting. (c) Classifier = sender grant-row point lookup (any
   sender classifies); passive mirror enrolls EVERY bound authorized user from the one
   copy. (d) **The publish gate**: a non-local event on an unregistered (or
   soft-deleted) connection is REFUSED at publish — registration is what opens the log;
   grant notes anchor to the grant they register. (e) **Soft-delete + revive** on
   connections (`deleted_at`; closes the GATE only — visibility over ingested history
   persists, so a revocation never empties a session's window; upsert revives,
   ownership preserved). (f) **The vault is a key:value store in log.db** — one substrate, own
   accessor (never rides the scoped Log): `(key, value, agent_id?, extra)`, value the
   mergeable secret blob; keys by connector convention (`slack:<team>:<owner>`,
   `slack:<team>:org`); `connections.credential_key` points at them; creds.db folded in
   and removed. (g) `meta`/`extra` split: payload.meta = harness correlation
   (turnId/stop/consumed), `events.extra` = wire-derived sidecar (json_patch-merged;
   `extra.slack` slimmed to `{subtype, authorizations}` — team/channel/ts/owner were
   already on the envelope). (h) Column standards: `created_at` datetimes everywhere
   (`usage.ts` renamed; integer clocks keep their names — `locks.born`,
   `oauth_states.born`), `updated_at` only where updates exist, `extra` the one JSON
   catch-all. **The anchor is the workspace** (corrected 2026-08-15): an event's
   `connection_address` is the bare `<team>`, inevitably — a delivery is authorized for
   MANY grants, so no single user address can be its connection (the per-delivery
   grant-anchor rule above is retired, and with it the anchor arbitrariness and the
   `<conv>` attribute flicker). Both doors register the workspace row (the gate's
   admission); grant rows `<team>:<user>` remain the identity/credential map;
   memberships enroll under the workspace, and SHARED follows the bot (same day): the
   bot's own grant row `<team>:<bot user>` (ownerless + org `credential_key`) IS the
   shared inbox and anchors bot-witnessed deliveries; a personal-only workspace leaves
   the bare `<team>` as a STUB — gate admission, membership-only visibility — and each
   connect flow enrolls its principal in the grant-note conversation so the note
   reaches them. Simplifying assumption (same day): **a workspace runs in one mode** —
   bot installed ⇒ no personal grants, personal grants ⇒ no bot. A belief about
   reality, NOT enforced by code: the per-delivery anchor handles a mixed workspace
   gracefully anyway, and mixed-workspace privacy design (bot channels vs personal
   DMs on one team) is simply not carried as an obligation.
   **No in-code migrations pre-v1** (decided 2026-08-15): the system is not
   in production and carries one deployment — schema changes converge the live db by
   hand (or regenerate) and the code ships clean DDL only; the guarded-ALTER chains
   were deleted and the last old-shape residue (meta.slack in pre-refactor events)
   hand-moved to `extra`. Deferred from the same pass: local as a real team chat (a
   conversations table — agents chatting is the missing piece). The mind-alias
   aliasing question resolved 2026-08-12: neither rewrite nor read-time — COPY
   (the landed entry in item 6).
   **Memberships soft-delete — LANDED 2026-08-11**: a membership is a lifetime, not a
   flag. A channel leave stamps `deleted_at` (first stamp wins); `isMember` takes the
   event's `ts`, so a left row keeps granting events up to the stamp — agents keep
   what they have seen, lose the conversation's future, and can't post into it (one
   predicate, both sides). A rejoin revives the row — the conversation whole again,
   join-shows-history. No `ts` (a bare probe) asks about NOW: live rows only. Live db
   converged by hand (`ALTER TABLE memberships ADD COLUMN deleted_at`).
7. **Slack connection** — **built (2026-07-25), LIVE SMOKE PASSED 2026-08-12**, end to
   end on a real workspace, model in the loop. The walk: `connect:slack` (user-only
   manifest → dashboard install → **reinstall to consent** → paste `xoxp`) wrote anchor +
   identity + vault leg; `ingest:slack` over the socket carrier classified an inbound
   self-DM (`sender.name = matias`, the classifier verdict in meta), stamped `kind: direct` from
   `channel_type: im`, and enrolled the principal from `authorizations` — the membership
   map filled itself from traffic, nobody wrote a row; the REPL agent then took a turn,
   emitted `send`, parked on the gate, and on `/y` `dispatch:slack` posted with the
   AUTHOR's xoxp (no bot token exists anywhere in this org — the post itself proves the
   alter-ego resolver), backfilled the `ts`, and the socket echo MERGED into the agent's
   own row. Both directions, one row per artifact. The run also demonstrated the
   dollhouse unplanned: the principal was chatting from Slack while the REPL ran, and the
   agent answered those messages in the mind — one agent, two surfaces, one log.
   Bug it caught: `send` hardcoded `local/agent` as the outbound envelope, so a Slack
   reply was stamped local (delivered anyway — dispatch filters on the id prefix — but the
   row lied to connection-scoped policy). Patched by copying the anchor off the
   conversation's latest visible event — settled 2026-08-13 as the design (DESIGN §2):
   the denormalized envelope on the conversation's events IS its record, so the log is
   the authority on a conversation's coordinates; the scoped read bounds anchoring by
   visibility; a never-seen address is first contact (the §5 address-book open).
   Three portable
   pieces over the shared store, all edge-shaped `(Request) => Response` functions:
   - `connect/slack_oauth.ts` — `/start` (stable shareable door, one-time state per click)
     + `/callback` (exchange → xoxb as org×workspace, xoxp as principal×workspace, principal
     bound from the Slack-verified `authed_user`; grant crosses the frontier as a log
     event). `store/credentials.ts` is the broker store (tokens keyed by the owner matrix +
     one-time oauth states). BYO-app per org: `src/seed/slack-manifest.json` + the prefill link
     in the README (admin installs = workspace leg; everyone OAuths for their personal leg;
     promotion is the admin's, human, job — the log is the frontier, DESIGN §4).
   - `connect/slack.ts` — the ingest as ONE webhook function (Events API: challenge,
     signing-secret verify + replay guard, map → publish; `external_id =
     slack:<team>:<channel>:<ts>` so retries/edits/echo merge). **Socket Mode is a thin
     local carrier feeding the same handler** — the edge tier drops the carrier and serves
     the function at the app's request URL.
   - `connect/slack_dispatch.ts` — subscribe → outbound `slack:` sends → `chat.postMessage`
     (token resolver: the author's xoxp when the vault holds one, else the org bot —
     dispatcher-internal, §4) → backfill `ts` via `setDelivery` (echo merges; no
     author-based skip).
8. **`liquen init` (DX)** — JSR-published init scaffolding the surface (seed docs, config,
   `main.ts`, Dockerfile, template `AGENTS.md` for agent-driven customization); core as
   `jsr:@mu/core`. DESIGN §9 "Distribution (DX)".
9. **Docker image per org** — main + connections, env-var config, volume for the data
   dir. The deploy story.
10. **Alarms / the scheduler** — **LANDED 2026-08-28** (both halves). The liveness floor is
   main's tick: any poke does whatever the log owes, so a heartbeat self-heals every
   stranded obligation. The scheduler proper is the `timers` table + the `schedule` tool +
   alarms that inform — see the entry below. Still open: `control`→abort as a log query at
   tool boundaries.

## v0.2 — WhatsApp + maturity

10. **WhatsApp connection** — **LIVE since 2026-08-12** (paired +5491155550109 →
    `matias`, phone-code flow; ~28k messages / 434 conversations imported as
    `extra.backfill`). The live test drove the schema settlement (2026-08-16, all
    landed): the typed `payload` column (action · refs · turn keys — DESIGN §3), UTC
    in the store + org-config timezone at render, org `config.json` defaults,
    edits/deletes as first-class events, ReactionPart both directions (Slack reaction
    ingest was simply missing), action-attributed `<msg>`/`<reaction>` rendering, and
    two bridge fixes with live body counts: phone-pairing died at ~2 min (the QR
    channel's timeout), and receipts NEVER merged — self receipts (the phone reading
    the peer's messages) minted ids with our own address as author segment, 811 ghost
    stubs against 303 merges before the fix. **Mentions — LANDED 2026-08-17**: the
    bridge owns the wire namespace both directions, so liquen only ever sees canonical
    addresses (DESIGN §3). A lid-addressed chat (Communities, the LID rollout) names
    people by an opaque per-account id instead of their phone — inbound the bridge
    rewrites the inline `@digits` token and the mention list to canonical, outbound
    `encodeMentions` maps back through `Store.LIDs`, choosing the namespace from
    `AddressingMode` learned free off inbound traffic (`GetGroupInfo` only for a
    never-seen group). Before this, an outbound `@Euge` in a lid group both failed to
    bind AND published a phone number into a chat whose addressing exists to hide it.
    liquen's ingest just names what arrives: `@<digits>` → `@<pushname>`. Pending: live
    receipt-merge verification (needs organic traffic) and merge-only drafts still INSERT
    stubs for unknown referents (deferred).
    **References — LANDED 2026-08-17**: `ref_external_id` was ingested and never rendered,
    so a fifth of live WhatsApp traffic (119 reactions against 550 events in 48h) reached
    the model as glyphs pointing at nothing, and replies lost the relationship entirely.
    Every `<msg>` now wears an `id` and every referring line a `re` (DESIGN §5) — one
    handle both ways, since `send(re:)` takes it back and `send(react:)` lands a glyph on
    it. `xi.referent` resolves the handle against the conversation's recent rows: unknown,
    ambiguous, and not-yet-on-the-wire all throw into the model's own tool_result rather
    than answering the wrong message. WhatsApp dispatch already spoke both (quote +
    reaction content); Slack gained `thread_ts` for a reply and `reactions.add/remove` for
    a glyph — with the emoji-name translation Slack requires, and a `failed` stamp when it
    can't name one, because the reaction leg used to drop such sends silently.
    **Mutations — LANDED 2026-08-18**: `send(action:)` completes the vocabulary the window
    renders — `edit`, `delete`, `remove` — so the model can write back everything it can
    read. xi refuses to edit or delete anything the account did not author (a wire would
    accept the stanza and ignore it). Slack: `chat.update`/`chat.delete`. WhatsApp: the
    bridge gained data kinds `edit` and `revoke` over `BuildEdit`/`BuildRevoke`, and the
    reaction content moved to the DataPart shape `openbsp.go` always expected — liquen had been
    sending `type: "text", kind: "reaction"`, which the bridge's text case posted as an
    emoji quoting the target, so outbound WhatsApp reactions were text replies until now.
    Unreportable: WhatsApp ignores an edit past its 20-minute window (the tool description
    says so; the wire says nothing).
    **The window's clock — LANDED 2026-08-18**, the last thing between here and live
    WhatsApp: ingest ran for six days with the agent off, so the log holds ~1.8k live rows
    nobody answered (`extra.backfill` covers the July pairing import and nothing else —
    these arrived off the wire in real time). The boot read was count-bounded only, so the
    first turn would have opened on 500 events / 44 hours / 32 conversations, all of it
    unanswered and therefore owed. `since` bounds the read in event time — the agent comes
    up owing `backlogHours` of history and nothing older: 24 by default, `org/config.json`
    for the deployment, `MU_BACKLOG_HOURS` for one run (2 is the first-live-test value).
    A CUTOFF, not a rolling window (2026-08-18 call, after watching a rolling one): main
    resolves it once at start into a fixed instant, so what the agent inherited is settled
    when it comes up instead of being re-decided on every read. Under live traffic the
    500-event cap binds first anyway — 500 events reach back ~100 minutes of a busy
    WhatsApp account, so the hours are a boot policy and the count is the bill. Search
    still reaches everything outside both.
    **Names on every message — LANDED 2026-08-18**, found by asking whether the agent could
    search the conversation with a given contact. It could not, and the query was the lesser
    half of why: names reached liquen only through the batch `contacts`/`groups` feeds, cached in
    the ingest process, so a name existed only for whoever had spoken since the last restart
    — `conversation_name` was set on **0 of 364** WhatsApp DMs and 25 of 72 groups, and that
    contact's 77 messages carried no name on any row. Meanwhile the bridge's own whatsmeow
    store held 2,378 contacts, 1,050 with address-book names, his among them. So the bridge
    now stamps `sender_name`/`conversation_name` on every message (`pickName`: address book
    → live pushname → stored pushname → business name; a DM is named by its peer, a group by
    its subject, and the account's own rows need no name), history import included; the
    ingest prefers the message's names and keeps the feeds as fallback. Then `search`'s
    `in`/`from` resolve a name to addresses (DESIGN §6). No contacts table — deliberately:
    the name rides the row that needed it, and open-bsp's own consumer keeps the entity
    version through the same `contacts` feed, which still flows.
### Open from the live run (2026-08-18) — found by driving it, none of them loud

The first session where the agent sent to a real contact (a birthday message, then a 🎂
on it via `re`). Both landed; he answered with a reaction and two lines. What that
exposed, worst first — all three fail SILENTLY, which is why they are written down
rather than left to be noticed:

- **The gate answers from any surface — LANDED 2026-08-18**, the first thing this run
  broke. `permission_request` crossed to nothing (`mirror.ccParts` returned null for
  "permission plumbing") and only the REPL could publish a `permission_response`, so a
  principal steering from WhatsApp watched `[agent tool] send(→ …)` scroll by, never saw a
  prompt, and every send stalled with no sign of why — indistinguishable from being
  ignored. Now the card crosses as `[agent asks] approve <tool> <args>` carrying the
  arguments (approving IS judging what will be said) plus the reply syntax, and xi reads
  `/y [note]` · `/n [reason]` off the principal's own line and publishes the verdict
  before it reads one — one invocation settles and acts. It went in xi, not ingest (where
  DESIGN §3 had parked it): xi already derives which cards are open, so every surface gets
  the same mechanism and the REPL's key handling becomes a shortcut rather than the only
  road. Disambiguation is the principal's, not ours (2026-08-18 call): a bare `/y` settles
  the ONE open card, several waiting means they quote the one they mean. The quote had to
  survive the mirror too — the fan-in copy dropped `ref_external_id`, which is the only
  record of what they pointed at.

  Who speaks when a verdict settles nothing took two tries. Letting `decide` think while
  gates wait cost a real duplicate: the model, seeing its own unresolved `tool_use`,
  re-issued both sends (17:50:32 cards → bare `/y` → 17:51:01 a second identical pair). The
  HARNESS answers instead, on an `error` the mirror carries — ambiguity ("N waiting, quote
  the one you mean") and, since the same run produced two look-alike pairs on his phone, the
  newer-and-dead case ("that one was already answered"). Both are said ONCE: the latest
  principal line is re-read on every wake, so a line counts as spent when a verdict OR a
  harness word follows it — without that the phone got the same complaint three times in
  three minutes.
- **The gate stopped blocking — LANDED 2026-08-18.** The duplicate above was the symptom;
  the disease was that asking produced no `tool_result` at all, so the only safe verdict
  while a card waited was to ignore EVERYTHING, principal included. Live, that read as a
  dead agent: two cards open at 17:50 and nothing he said for the next forty minutes got an
  answer. The fix is to make asking part of executing — `act` publishes the card AND
  answers the call with `{status: pending_approval}` in the same batch. The chain closes,
  the mind stays free, and the reason for the mute is gone.
  - The verdict is a second, later call: `owedOf` finds asks that have been ruled on but not
    run, xi runs them, and the outcome comes back as a `tool_result` carrying
    `payload.deferred` — the record keeps its `ref_id`, but render narrates it
    (`[system] send(to: Vivian) → sent`) instead of welding a second block onto a pair
    that is already spent. The mirror carries the same sentence to whoever approved it. It
    collapses with the rest of the tool traffic at the boundary, which answers his "at some
    point the async result should be removed too".
  - What is still waiting moved to the ANCHOR (his line: "pending gate isn't history, it's
    state. State belongs in the anchor"). It self-corrects — an ask that gets answered stops
    being listed — and each line carries the ask's id (`shortId`, the `re` vocabulary),
    the handle `cancel(id)` takes.
  - Policy became DATA: `Rule[] = [{tool, ask}]`, `gateOf(rules)`, default `send` asks and
    `*` does not. `gate ?? ((name) => name === "send")` was a special case living in code,
    and there are no special tools (2026-08-18 call) — bash goes unasked because a rule says
    so. Asking from inside execution is also what makes a rule able to be CONDITIONAL
    (arguments in hand: bash on a destructive command), and the table is the home
    `/always` · `/never` has been waiting for (`scope: "always"` exists in the type; only
    reading the table from org/agent config is left).
  - One rendering per tool, finally: `describeCall` (+ optional `ExecTool.describe`)
    replaced three divergent versions — `redact()` in the mirror, the card's
    `JSON.stringify(input).slice(0, 200)`, and what the anchor would have grown. Default is
    `name(k: v, …)`, with a single-string-argument call printing bare (`bash(git status)`)
    so bash needs no override; `send` supplies `to: <name | address>` (his call: name first,
    address the fallback). Two verbosities — the bounded line for traces and the anchor, the
    full form for the card, because approving is judging what will actually be said.
- **Ids the wire mints go through ONE namespace — LANDED 2026-08-18.** The bridge
  canonicalized the chat and sender of a message ROW
  (`conversationAddressFor`/`senderAddressFor`) but not the segments of the ids it built
  around one, so on a LID-addressed chat every id came out under the lid and matched
  nothing liquen had stored from the other side. Three symptoms, one cause: his 😂 arrived
  with `ref_external_id = wmw.…<lid>.…` against our stored
  `wmw.…15555550123.…` (same stanza, unmatchable) so render showed `re="?"`; no
  delivery/read receipt ever merged onto a message we sent; and — the expensive one — a
  quoted `/y`·`/n` from his phone pointed at a card liquen could not find, so the gate dropped
  his verdict without a word. `chatSegment()` now supplies the chat segment of every id the
  bridge mints or parses (message ids, quoted refs, reaction refs, protocol-message
  originals, receipts, the history import), resolving through `canonicalUser` — which
  already owned the LID→PN lookup. Verified live: the next quoted reply resolved.
- **A bridge-originated send has no wire confirmation but `dispatched_at`.** whatsmeow
  does not echo its own client's messages, so `status.sent` (stamped from an echo) only
  ever appears for phone-typed messages. The missing echo is FINE and stays that way —
  waking an agent on its own send has no use case (2026-08-18 call; the self-reaction test
  that surfaced it was a one-off). What is worth having is the receipt half above:
  delivered/read merge for phone-addressed chats today and vanish for LID ones, so
  "left the process" is currently the strongest claim liquen can make about a LID chat. Treat
  the absence as unknown, not as failure.
- **Nothing supervises the mirror.** It died mid-session with an empty log and no exit
  trace, and the failure presents exactly like a broken agent: cards stop crossing, `/y`
  stops arriving, and both ends wait. The processes are hand-started shells today; the
  first thing `liquen init` (item 2b) owes is a supervisor with a heartbeat, because a relay
  that fails closed and quietly is worse than one that never existed.
- **A card can outlive its window.** `openCards` reads the window, so a
  `permission_request` that falls out of it simply stops existing: it vanishes from the
  anchor, a verdict for it resolves to nothing, and the call it was holding is never run.
  Nobody is told. The boot cutoff removed the clock half of this (a fixed floor cannot
  drift past a card), but the 500-event cap still can — a busy hour buries one. Cheap
  guard: read open cards outside the count bound (they are few, and they are the one thing
  whose position must not matter), or expire them explicitly with a denial the principal
  can see.
- **Spend joins the log — LANDED 2026-08-18.** `usage` gained `turn_id`, stamped by the
  metered transport from `CallMeta` (nu mints the turn BEFORE the call rather than after
  the emissions, which is the whole change). Cost per conversation is now a join instead of
  a guess from timestamps. Found while reading a day's bill: 123 calls, 1.80M input tokens
  of which 99.6% was cache traffic, and 18 full misses (5-minute TTL expiring between
  wakes) accounting for 206k of the 380k written. A 1h TTL was costed and rejected — at 2x
  write against 1.25x it lands within ~5% of the same money. The levers that matter are
  prompt size and model price.

### The config funnel (2026-08-19) — decided and LANDED

Prompted by the attention design ("N, T, W should be configurable… as always don't
hardcode"), an audit of every knob found three castes: read-from-config-with-fallback
(model, effort), settable-only-in-code (compactAt, retryDelaysMs, windowLimit, the
mirror's settle/claim), and purely hardcoded. One discipline replaces all three
(DESIGN §9, "the catalog"):

- **The catalog** (`src/config.ts`): every knob, its default as an exported constant, and
  the reader. `org/config.jsonc` (JSONC — the comments are documentation) always exposes
  the whole catalog: materialized when absent, healed when the catalog grows (missing keys
  appended, your values survive), loud on unknown keys and malformed values. Seed and code
  share the constants, so they cannot drift.
- **Sections by audience, funnel by depth**: `organization` holds org-wide facts,
  `agent` holds every agent's defaults (the section an agent's own file re-declares),
  `system` holds harness machinery — but each value funnels to the deepest function that
  needs it (`timezone` reads as org identity, lands in nu's render). Agent files are
  sparse: an `agent` section overriding key by key, plus `identity` (email/phone).
  Precedence: agent file → MainConfig (tests) → org file → constant.
- **100% parametrized functions**: `start`/`xi`/`nu`/`mu` never read env; mu gained
  argument defaults (`maxTokens`, `tools: []`) — purity means no reads, not no defaults.
  Rules (the permission table) joined the catalog under `agent.rules`, closing the
  "only reading the table from org/agent config is left" gap above.
- **Env shrank to secrets plus one pointer**: `ANTHROPIC_API_KEY`, and `MU_DIR` only for
  standalone connector processes (their launch contract, until the supervisor owns it).
  `MU_MODEL` · `MU_EFFORT` · `MU_BACKLOG_HOURS` · `MU_AGENT` · `USER` are gone. Session
  choices became arguments (`deno task cli [agent]`, connect doors take the principal);
  the REPL's data root is the constant `./data` — the org lives where you run liquen. Task
  mode keeps its tiny env surface (`MU_MODEL`, `MU_MAX_TOKENS`, `MU_TASK_TIMEOUT_S`): it
  is the config-less entry, and env is a container's interface.
- Defaults changed while the constants moved: model `claude-sonnet-5`, timezone `"UTC"`
  (the deployment-zone fallback was hidden nondeterminism — same org, different stamps
  per box).
- Next chore, sequenced after this one: `rules?`/`gate?` move from `AgentConfig` to
  `XiPorts` — then config carries only values and ports carry only capabilities.

### Policies + attention (2026-08-19) — LANDED, same day

Two follow-ups on the catalog, both live (DESIGN §2 "Attention", §9):

- **The org file grew a third section**: `organization` (org-wide facts) / `agent` (every
  agent's defaults) / `system` — so an agent's config.jsonc reads as what it is:
  `{"agent": {…}, "identity": {…}}`, the same section re-declared, never "organization"
  inside an agent.
- **Rules became policies**: `{tool, action: allow|ask|deny, connection?, conversation?}`
  — first match decides; the scope fields are the org's three gating levels (conversation
  · connection · global — a "service" seat was considered and dropped: the account IS the
  level, and two workspaces of one service can differ). xi resolves where a `send` lands
  (peer-DM canonicalization included) before ruling; `deny` answers the call as a refused
  tool_result without asking anyone. The base table lives in `agent.rules`.
- **Verdicts grew scopes**: `/{y,n} [conv|conn|all] [reason]` — the bare form settles the
  one call; a scope word writes the REMEMBERED half (the `rules` table on the log,
  store/rules.ts, upserted by scope so a later verdict replaces the action). The gate
  compiles remembered-over-base, most specific first — the principal outranks config.
  One parser (`parseVerdict`) serves every door: xi's surface path and the REPL.
- **Attention**: `decide`'s unanswered-news rule classes per conversation — summons (the
  mind alias, nothing else) and engaged (the agent holds the floor: our complex's last word
  there was the model's, younger than `engagedMinutes`) wake now; ambient piles wait for the
  digest (`digestAfterMessages` deep, or `digestMinutes` old) and, inside `sleepHours` on
  the org clock, for morning. main's tick (`system.tickMs`) is the metronome that
  re-asks — and doubles as the liveness heartbeat §2 always wanted. All knobs in the
  catalog's `agent` section; the policy stays a pure window derivation (DB-tier ready).
- Live org: model `claude-sonnet-5` org-wide; `agents/matias` keeps only `effort: low`.

### Silenced rows: muted · archived join backfill (2026-08-19) — LANDED

`extra.backfill` was the first member of a class; muted and archived chats complete it
(DESIGN §2 "silencing marks", §3 sidecar). One predicate — `silenced` (render.ts) — reads
all three marks: a marked row never wakes — not even into a pile, so a muted group never
comes due — never renders, never mirrors; the turn window
drops it in SQL (`read({silenced: false})`, the renamed backfill option) and `search` is
the door. The WhatsApp wire contract grew `muted?`/`archived?` per message (and per edit —
an edit is its own event, so it carries the chat state too), stamped by the bridge from
whatsmeow's phone-synced chat settings (`ChatSettings{MutedUntil, Archived}`) at webhook
time — the same per-message denormalization as names, never retroactive, so an unmute
wakes only what arrives after it. **Bridge side is pending**: open-bsp-whatsmeow doesn't
send the fields yet (absent ⇒ unmarked, so nothing breaks meanwhile). **Slack has no wire
equivalent** — mute is a private client preference the bot can't see; a liquen-side mute
deferred until the conversations table exists, someday.

### Token spend: the prompt cache was dead below the system prefix (2026-08-19) — LANDED

Read from the `usage` table, not guessed: 202 turns on 2026-08-19 cost ≈ $14.23, of which
$11.68 was cache *writes*. Every turn showed the same shape — `cache_read` pinned at 4,048
(the docs+tools block, and nothing else) with ~45K written fresh. Three causes, three fixes,
all mechanical (the attention-semantics ideas below are NOT done):

1. **The window was a sliding tail.** `read({limit: 500})` returns the most recent N, so
   every append dropped one event off the front and changed the prompt's first bytes; a
   cache matches a PREFIX, so render's boundary breakpoint never once hit in production.
   The floor now snaps down to a half-hour grid (`anchored`, xi.ts): it stands still for a
   bucket of turns and jumps once. The read carries `WINDOW_SLACK` (200) beyond the limit
   for the snap to keep. Time, not position, because position is exactly what slides.
2. **The durable breakpoints expired.** Four turns that day read 0 — all after >5min idle
   gaps. The system prefix and the boundary mark now take `ttl: "1h"` (2× write, 0.1×
   reads across the gaps); the within-turn mark keeps 5m, which outlives any tool chain.
3. **A turn per line typed.** 79 of 202 turns produced under 80 output tokens, most of them
   `(sin novedad)` — one full window spent per incoming message in a live DM. A world
   trigger now arms a `settleMs` (5s) timer instead of a turn and the burst joins it
   (main.ts); trigger-less pokes and the agent's own writes still fire immediately, so
   turn-to-turn chaining keeps its latency.

These three are mechanical. What attention MEANS was the other half, decided next.

### Compaction was unreachable code (2026-08-19) — LANDED

Zero `summary` events had ever been written, in any store. `compactionSpan` returned null on
its first line every time: `compactAt` was 150K est. tokens while `windowLimit` (500) caps
the window at ~95K on live traffic — the count cap always binds first, so the checkpoint
could not fire and DESIGN §5's "later: the window read starts at the latest summary" was
waiting on something that never arrives. Compounding it, the two numbers were in different
currencies: `estTokens` is chars/4 over the RAW events (ids, envelopes, the tool traffic the
closed region drops), which runs ~1.8x the prompt those events render to — so 150K "est"
was never the ~150K real-token trigger its comment claimed.

`compactAt` is now **50K** (org config + catalog default), and on the live log it fires at
once: a 525-event / 95K window covers 420 events and leaves 105 faithful (~20K est), so the
next checkpoint is ~165 events out — four or five a day at current volume. The prompt shrinks
with it: post-checkpoint the render is a summary plus ~105 events instead of 525.

`compact.test.ts` now guards reachability with a fixture shaped like a real row (uuidv7 ids,
external_id, phone addresses, denormalized names, delivery status — ~177 est. tokens each,
against ~76 for a stripped test message). **Known gap**: an org whose traffic is nothing but
short one-line messages weighs ~38K per full window and still would not compact. The count
cap can still shadow the token cap; it just no longer does for real traffic. The structural
fix is the §5 "later" — read from the latest summary rather than a count.

### Attention means: only the mind alias, and the floor is the principal's (2026-08-20) — LANDED

The other half of the token work, and this one is semantic. The 19–20 UTC hour on 2026-08-19
cost $14.43 across 95 turns; the driver was one friend's DM, 51 lines typed live, each a
summons under `conv.kind === "direct"` and each answered with a full window and the words
"(sin novedad — sigo en silencio)". The agent had *said* it was staying out of that chat,
in prose, sixteen minutes earlier.

Two changes, both mostly deletion:

1. **The summons is the mind alias and nothing else.** `summons` had four clauses; three are
   gone. A DM, a reply to something the agent said, its name spoken as a word — none of them
   address the agent, they address the principal's account in a room the agent is a bystander
   in. What is genuinely said TO the agent arrives in the mind session through the mirror's
   fan-in, and `conv.address === session.conversation` catches it (always `mind:<agent>`,
   never a wire
   address — so the `dm:` clause was redundant besides). Nothing is lost that `engaged` did
   not already hold: a reply landing while the agent has the floor still wakes it; one landing
   after the floor decayed is the world talking, which is what the digest is for. With
   `summons` a one-liner, `mention` and the helper itself dissolved into `attention`, and
   `Wake` lost `agentId` — the wake policy no longer reads it.
2. **Engagement is holding the floor, and the principal takes it back by speaking.**
   `engaged` scanned back for the agent's own last word, skipping *past* the principal's — so
   an agent that spoke once kept waking for a conversation its principal had since taken over
   by hand, answering over them for a whole engagement window. The scan now stops at whichever
   half of the complex spoke last (`ownComplex`) and engagement holds only if that half was
   the model (`ownVoice`; the discriminator is `payload.turn_id`, §3 — a wire echo from their
   phone carries `agent.id` and neither `session_id` nor `turn_id`). Their line ends it at
   once, without a clock. To hand the floor back they say so in the mind session.

The property that falls out: **the world can never pull the agent in without the principal.**
It is only ever engaged where it was sent. Replayed against that hour, Luciano's 51 lines are
ambient (and engagement would have been cut anyway, since the principal was replying there by
hand) — 95 turns becomes ~10, on top of the anchored cache.

With everything but the mind session ambient, the digest becomes the main path — and the per-conversation
pile it counted could not count, because `extra.consumed` is ONE global high-water mark
stamped by every closing session message, so any turn at all drained every pile. That is settled
in "The attention ladder" (2026-08-27) below, which stopped counting per conversation
altogether. Still open from here: whether a digest wake gets its own framing in the prompt.
At 19:32 the model emitted the same 49-token "(sin novedad)" twenty-five times in a row, and
a digest that renders identically to a summons will do it again, just less often.

### `<|SILENCE|>` — the model can finally say nothing (2026-08-21) — LANDED

Measured on the first full day of the new attention rules (Sonnet 5 at $2/$10): 70 session
messages, **44 of them "(sin novedad …)"**, and in the window the agent actually reads its own
messages were 45KB against the world's 97KB — a third of the context it pays to re-read, and
the third that says nothing. The instruction had told it "close quietly — silence is valid"
for weeks; it could not comply, because a turn ends with a session message and there was no way
to write one that was not a message.

`SILENCE` is that way: the model answers `<|SILENCE|>` alone, nu stamps `extra.silence`, and
the event stays in the log verbatim — it is still the close, and the `consumed` horizon still
rides on it, so nothing about attention changes. What changes is that the body goes nowhere:
`ccParts` returns null so no surface hears it (§4), render draws no block in either region
(§5), and the REPL holds text deltas back while they could still turn out to be the sentinel,
so a quiet turn prints nothing. `silent` is deliberately NOT a fourth silencing mark — a
silenced row never enters the window read, and dropping a silence note from the read would
strand the horizon on some real reply hours back and re-wake the agent for everything since.

Same day, on the live agent's first uses of it: the word arrived, but twice it came after a
paragraph explaining what had been read and why nothing was owed — a paragraph addressed to
nobody, which then crossed to WhatsApp because the strict rule (`trim() === SILENCE`) had
already decided the turn was speech. Two fixes: nu now takes the sentinel ANYWHERE in the
reply (it is a directive, not content — if the model said it, the reply goes nowhere, prose
and all), and the instruction says so in the imperative: the word and NOTHING else, no
summary, no "understood", not one line, because a message saying you have nothing to say is
still a message.

The saving is indirect and that is the point: the turn still runs and still costs its ~$0.014,
but it stops feeding the window, and window growth is what fires checkpoints — which at 4/day
were ~$1.10 of a $2.64 day (each checkpoint is ~$0.28: the summarizer call plus two cold
re-warms). It also settles half of the "digest framing" question above: the digest does not
need a different prompt so much as a way to end without speaking.

### Nights are sleep, not a slower clock (2026-08-21) — LANDED

`digestQuietMinutes` (180) and `quietHours` are one knob now, `sleepHours`: inside the span
the ambient class wakes nobody, however deep the pile. The number was never a saving.
Overnight wakes 3h apart each pay a full uncached prefix write — measured at $0.13 against
$0.009 for a warm one — so the three it bought cost more than the ten they replaced, and
each of the three read a third of a night. Under sleep the night arrives once, whole, as the
first digest of the morning: one cold wake instead of three, and one coherent read instead of
three fragments. The WUM caps already handle an oversized pile (`— N more … search to read
them —`), so nothing new was needed for the morning.

The guard sits BETWEEN the classes, not over them — after summons and engaged, before the
piles — so it never silences anything that was addressed to someone: the principal's own line
in the mind session is answered at 3am, and a conversation the agent is holding the floor in is one it is
IN. And sleep beats `digestAfterMessages`, deliberately: a pile-triggered 4am wake is exactly
the thing a slower cadence could not rule out, and ruling it out is the difference between
sleeping and ticking slowly.

### Voice notes become text — the audio processor (2026-08-23) — LANDED

`src/processors.ts` + `processors/qwen-asr/` (DESIGN §5 Media). The architecture note
lives there; what belongs here is the operational record. The processor is
huanglizhuo/QwenASR (Rust, Qwen3-ASR 0.6B, CPU) — release binaries ≤0.9.1 hang on short
clips on x86 (unbounded spin-join, fixed post-release; our build-fix PR:
https://github.com/huanglizhuo/QwenASR/pull/54), so the README says build HEAD. Measured on
the i7-1365U: a note transcribes in ≈ its own duration (5.4s → 9s, 57s → 37s), near-verbatim
Spanish; `OPENBLAS_NUM_THREADS=1` is mandatory (a pooled BLAS under qwen-asr's own threads
burned 25s of sys for 1.7s of work), `-t 4` beats more threads on the hybrid core layout,
`-S 20` is upstream's own batch recommendation. `--stdin` takes raw s16le 16k (a wav header
can't be backpatched on a pipe), hence the ffmpeg leg in `transcribe.sh`. Binary and model
are gitignored — each deployment builds/downloads its own (the README walks it). En route:
`saveMedia` now strips mime params, so `audio/ogg; codecs=opus` lands as `.ogg`, not
`.bin`.

### The egress proxy — the credential meets the request at the wire (2026-08-24) — LANDED

`src/proxy/` (DESIGN §9 credential-delivery rung 3 — the architecture lives there; this is
the operational record). Mandatory at start: bash issues every spawn `HTTPS_PROXY` +
`SSL_CERT_FILE` and — while the org holds exactly one google grant — the `mu-grant-…`
placeholder (logged at boot: a capability, not a secret; more than one grant is the
per-agent plane's call). `SSL_CERT_FILE` REPLACES the child's trust store (verified: `gws`
rejects Google's real cert as UnknownIssuer once it's set), so user space can only reach
what the proxy fronts. openssl does the X.509 (no JS cert dep); leaves mint lazily per
host with a random serial (a shared `.srl` would race concurrent mints). CONNECT bridges
through per-authority loopback `Deno.serve` backends because TLS-server-on-a-hijacked-conn
isn't a stable Deno primitive; a non-443 dial keeps its port to the origin, and a tunnel
that can't stand up answers 502 rather than hanging the client. The broker refreshes an
expired token single-flight and writes back through the vault's merging `put`
(refresh_token and client_id survive the write); a placeholder it can't honor 401s at the
proxy — the handle never leaves the box. Deno's `fetch` strips `content-encoding`/
`content-length` when it auto-decompresses and re-frames forwarded bodies as chunked
(both probed), so the verbatim header copy on re-origination is sound. Policy (allowlist,
auth normalization) is a seam on the terminated plaintext, deliberately unused.

11. **Background completion** — early-return for long tools generally; `escalation` as its
    first instance. The gate already walks this path (ask → `pending_approval` → a deferred
    outcome the harness narrates), so what is left is a tool that returns early on its own
    account rather than on a verdict. `cancel(id)` landed: a built-in tool that withdraws an
    open ask by the id the anchor's pending line names (`shortId`, the `re` vocabulary).
    It publishes the one settlement the gate already understands — a `permission_response`
    ref'ing the use, turn-marked (§3 authorship) so `owedOf` never mistakes it for a ruling
    to run — and the mirror carries it to the surfaces the card went to as
    `[system] withdrawn: send(…)`. A principal's later verdict on the withdrawn card gets
    gateVerdict's already-answered reply; with one card left, a bare `/y` is unambiguous
    again.
12. **Postgres substrate** — the same ports as SQL: events table + LISTEN/NOTIFY (log),
    advisory lock, RLS as the readable filter, per-row trigger invoking `handle`. The
    verdict-before-acquire race guard (fresh re-read) is already in place for this
    world.
13. **Egress policy at the proxy** (the landed proxy's unused seam — DESIGN §9): the
    egress allowlist and outbound auth normalization (strip/replace sandbox-supplied
    headers, so smuggled credentials are unusable) attach to the plaintext the proxy
    already terminates. Plus secret quarantine at ingest (pasted tokens → the vault, a
    reference in the log).

### Connectors became the plugin surface (2026-08-25) — LANDED

The restructure that makes connectors the most plugin-able part of the system, in one
move plus a proof:

- **Per-service folders, role-named files**: `src/connect/<service>/{ingest,dispatch,
  oauth,connect}.ts` (slack · google · whatsapp — google's poll is `calendar.ts`, named
  what it is). Cross-service helpers stay at the connect root; the audio processor is
  broker machinery rather than any connector's, and lives at `src/processors.ts`.
  `mentions.ts` stayed shared — it serves WhatsApp too, not just Slack.
- **One import seam**: `src/connector.ts` — the log, the vault + grant broker, the org
  config, `newId`, the event types, the dispatch error contract. A connector imports this
  and nothing deeper; the contract is documented in CONNECTORS.md §1.
- **Custom connectors live at `connectors/<name>/`**, repo root: code ships with the
  image, `data/` is the volume and carries state only. The experiment that set the bar:
  **github moved there by swapping places** — it imports only the seam, its cross-process
  test spawns the real entry, everything worked unchanged. That is the promise custom
  connectors inherit.
- **`liquen connect` front door** (`deno task connect`): bare = the map (status); named =
  two-step resolution, shipped services first then `connectors/<name>/connect.ts`, spawn
  the door as a child with the remaining args (every door is an `import.meta.main`
  entry, so spawning keeps one contract for shipped, custom, and pasted-path doors).
- **Env shrank to secrets**: `MU_DIR` removed — the data root is the constant `./data`
  everywhere (the org lives where you run liquen); `ANTHROPIC_API_KEY` is the SDK's own
  credential chain, not our knob.

### Config went the framework way for connectors (2026-08-25) — LANDED

The catalog moved to **`data/config.jsonc`** (data/ is the org's root the way `/` is
linux's; `data/agents/` is its `/home`) and the `connections` section became **one
subsection per connector, owned by the connector**: each ships a `config.ts` (its
DEFAULT_s, the config rules) and heals `connections.<name>` through
`ensureConnectorConfig` — missing keys appended with the spec's comments, unknown keys a
boot error, `check`s at boot. Main preserves subsections it does not know, so custom
connectors configure identically (github's `config.ts` sits in `connectors/github/`,
importing the seam). `PORT` and every remaining env knob died in the same pass —
`connections.<service>` now carries ingest/oauth ports (whatsapp ingest moved
8791 → 8793: it collided with google's oauth door), the bridge url, scopes, github's
event list. Env is secrets, full
stop; `transport.ts` no longer reads `ANTHROPIC_API_KEY` at all (an explicit key wins,
else the SDK's own chain). Also promoted while auditing: bash's tool timeout became
`system.bashTimeoutMs`. The one tracked exception left: task.ts's `MU_*` env vars,
pending the task-mode redesign.

A heal rewrites the WHOLE file while the writer holds only one connector's spec, so the
comments of every other subsection are read back off the file first (`harvest`, a line
scanner over the `connections` block) and re-emitted verbatim. Only the healing connector's
own annotations come from its spec — the catalog's word on its own knobs. Notes a human
wrote on a subsection no connector claims survive the same way.

### Slack's per-principal leg was never actually requested (2026-08-25) — FIXED

Found while auditing the default scopes. The hosted oauth door supports the user leg
(`user_scope` on `/start`, and a callback branch that writes the principal's own grant from
`authed_user.access_token`), but the entry point passed only `botScopes` — and without
`user_scope` Slack returns an `authed_user` carrying an id and no token, so that branch
never ran. The shared link re-installed the bot and nothing else; the only route to an xoxp
was the paste door. `userScopes` is now a catalog knob and the door asks for it.

The two lists differ for a reason worth keeping straight: the bot is ONE identity for the
org and sees a channel only once invited, so `channels:read` + histories + `chat:write`
is the job. A user token acts AS that human, so enumerating their private channels, DMs and
group DMs needs `groups:read`/`im:read`/`mpim:read`, and `search:read`/`files:read` have no
bot equivalent at all.

Same pass: the scope lists lived twice — in the catalog and in the slack manifest — kept in
sync by hand. The seed now carries only the app's shape and the door fills the consent from
the catalog (`withScopes`). And the manifest's relative path was one directory short, so
the user door died on `NotFound` before printing its link; the new test reads the seed,
which is what surfaced it.

### Outbound media: one door in, and liquen stopped stating its own address (2026-08-25) — LANDED

Found by asking why a `mediaHost` knob existed at all. Inbound media is **pushed** to us
(the bridge decrypts and POSTs multipart before the message); outbound was **pulled** from
us (dispatch ran a second HTTP server and minted `http://<mediaHost>:<mediaPort>/m/<token>`
against an in-memory map). So liquen had to be told its own hostname — a fact the bridge
already held as `OPENBSP_URL`, duplicated with nothing keeping the two equal, and wrong by
default the moment the bridge runs in a container.

Symmetry (liquen POSTs the bytes) was the wrong fix: it moves CUSTODY. The bridge answers
`accepted` on a dispatch, so bytes it has taken but not yet uploaded would need a real
spool with crash recovery. The pull leg is what avoids that — liquen keeps the only copy in
`data/media` and hands over a reference the bridge fetches when it is ready.

So the leg stayed and its two defects went:

- **Signed, not remembered.** `signMediaPath` mints `/m/<expiry:path>.<hmac>`, key in the
  vault (`media:sign`, minted on first use, read per use so two processes cannot disagree).
  Verification holds no state — which fixed a real bug: the token map died with the
  dispatch process, so a restart 404'd every path the bridge had not fetched yet, silently
  turning a media send into a message with no file. Same shape open-bsp-api gets from
  Supabase's signed URLs.
- **Relative, so the ingest can serve it.** Statelessness is what lets a DIFFERENT process
  verify, so `/m/…` is served by the ingest — the door the bridge already delivers to —
  and `media_url` ships as a path. The bridge resolves it against `OPENBSP_URL`
  (`resolveMediaURL`, absolute URLs untouched so open-bsp-api's storage links still work).

`system.mediaPort`/`mediaHost` are gone, the second server is gone, and the deployment
states where liquen is exactly once, on the bridge. The store's boundary is checked
independently of the signature: a signed path outside `data/conversations` is a 404,
because a signature proves who minted a path, never that the path is innocent.

### GitHub's user door signs people in, instead of asking for a secret (2026-08-26) — LANDED

The user door's route is now the **device flow**, off the app's own client id: `liquen connect
github user` asks GitHub for a code, the human types it at github.com/login/device, and the
poll returns a user-to-server token. Nobody mints a credential by hand, nobody pastes one
into a terminal, and the grant is bounded by the app's permissions and its installations
rather than by whatever a PAT's checkboxes happened to allow. It is what `gh auth login`
does with its own client id, done with ours.

The token that comes back is **refreshable**, and that is the point of preferring it: with
"expire user authorization tokens" left ON (what the app door now tells you to do), the
grant is an 8h `access_token` plus a rotating `refresh_token`, so the broker re-issues it
the way it already re-issues Google's and the installation's. A non-expiring `ghu_` sitting
in the vault forever is the same liability as the PAT, so the door prefers the expiring
shape and the broker gained the third branch: an `extra.app_id` with **no**
`installation_id` is the app's user leg, spent against that app's client secret at
github.com/login/oauth/access_token. GitHub rotates the refresh token on every use, so the
answer's is written back — miss that and the grant dies at the second refresh.

The paste survives as `--token`, and as the fallback when no app is vaulted (or when stdin
is piped: a device flow wants a human at a browser, and a secret manager is not one). Both
routes land on the same `connectGithubUser`, which writes **both credential slots every
time** — the unused one blanked. The vault merges what it is given, so re-connecting by the
other route without that would leave the old credential behind to shadow the new one.

### The door — scripts syscall by publishing tool_use events (2026-08-26) — LANDED

The execution-model discussion (scheduler thread) settled two calls and this ships them:
**a script's syscalls write `tool_use` events instead of executing** (even through the
door, tools gate — no second gate, no bypass lane), and **script-published tool
use/results wake the model**, which narrates outcomes to the principal. `src/door.ts`
(main-composed: one socket per agent at `agents/<name>/door.sock`, serving that agent's
scoped port) + `src/script.ts` (the zero-import user-space client) + the generated
`agents/<name>/mu.ts` stub that binds the client by its own location — **no `MU_DOOR`
env var**; the stub beside the socket is the pointer. Nothing in xi changed: `pendingOf`
already finds the script's uses (they carry the agent stamp), the `job:<id>` turn key
keeps them out of every session's turn machinery, `unclosedChain` is what wakes the
narrating think once act answers them, and a steal still cancels rather than re-runs
(a door use may have been mid-execution in the crashed act — same unknown, same sweep).
The client API is two verbs in the model's own vocabulary (`SendArgs`/`SearchArgs` from
`types.ts` — one set of types, no redefinition), and both are the same wire op: publish
the gated tool_use, return `queued` the moment the ask is in the log. Search included —
one path, so a policy on any tool rules scripts and model alike, and the hits land in the
log for the mind, never in the script (a first cut answered search at the door, gateless;
Matias called it: that re-branches the paths we had just unified and plants a policy
bypass — 2026-08-27). No waiting call at all: a foreground script runs inside the turn
that would answer it (bash holds the lease), so a script fires and forgets and the model
narrates; no close either — a script's exit is its hang-up. Scheduler itself (item 10)
still open — this is its execution half, trigger-agnostic: bash today, alarms later.

### `home` is gone — a session is a place (2026-08-28) — LANDED

The word named a conversation that was already the mind session (`home = mind:<agent>` since
2026-08-04), so it carried a distinction the machine did not have: `Wake.home`,
`TurnConfig.home`, `RenderInput.home`, an `agents.home` column and a `(session, home)` pair
threaded through every helper that had to ask "is this ours?". Two names for one fact is how
`use.envelope` came to look like a plausible anchor for a scheduled wake — it agreed with
`config.home` in production and disagreed in the fixtures.

`Session` now carries where it speaks: `{ id, agentId, conversation }`. `closingBoundary`,
`newsOf`, `lastLook`, `unclosedChain`, `compactionSpan` and `render` take the session and
nothing else; `Wake` lost its only non-knob field; the config field is `mind` — the mind
session's conversation (§4) — and so is the registry column (migration v4 renames it, and
backfills `timers.session_id` from the agent id, which is what v0's session ≈ agent means).
nu stamps one envelope instead of two: thinking, calls and the closing message all land in
the session's conversation, which in production they always did.

### The scheduler — a wake is a row, an alarm, and a note (2026-08-28) — LANDED

Roadmap item 10's second half. The agent arranges its own future: `schedule({note, at | in
| cron})` arms a row in the new `timers` table, main's tick fires whatever is due as an
`alarm` carrying the note, and the alarm's own fan-out is the wake — no special path, no
direct invoke. `cancel` gained the second half of its job (unset an armed wake, not just an
open approval), and the anchor lists what THIS session has armed beside the jobs and the
open asks, which is where the ids come from.

Three calls settled it. **A tool, not a skill** — DESIGN said "timer-row write or at/cron,
skill-guided, no dedicated tool", which predates the door: every verb is a gated tool_use
now, so scheduling rides the same table and a policy on `schedule` binds scripts and model
alike. **A note, never a canned call** — a stored tool_use would execute yesterday's
judgment blind against today's state, which is the thing the permission table exists to
prevent; the note costs nothing, subsumes the "run this job" case (the mind reads it and
issues the calls itself), and keeps the veto. **One alarm shape** — the data-part variant
is gone from the type: every alarm carries a text part of kind `alarm` and informs, because
a pure poke needs no event at all (the tick invokes trigger-less). That closes the §9/§10
open question about what carries a wake that must inform; the planned background-job exit
watcher now has its answer for free.

Alarms wake NOW — past the digest, past `sleepHours`: the agent chose the time, and
deferring it would answer a question nobody asked. Cron is five fields on the org's clock,
minute resolution (the tick's own), with `Intl` doing the zone math and DST measured at the
fire rather than assumed; firing consumes the row in the same pass, so a week of downtime
costs one late fire instead of one per missed occurrence. Recovery needed no code: rows
outlive the process and the first tick sweeps them.

**A wake belongs to a session.** The row carries `session_id`, so the session that armed it
is the one that lists it in its anchor, the only one that can `cancel` it, and the one the
alarm wakes — in `session.conversation`, the mind (§4), which is where that session speaks.
Deliberately not read off the `tool_use` envelope: that address names the plane a call is
stamped on, so it would be right by coincidence today and wrong the day sessions multiply.
The alarm also carries its provenance — `payload.ref_id` the `schedule` call, `extra.timer`
the row, who armed it and when — because a note read cold deserves to be traceable to the
moment it was written.

One implementation note worth keeping: the first `nextFire` walked minutes and hung the
suite. The cost was never the date arithmetic — it was asking "what is the org's wall clock
here?" once per candidate, on a path that built a fresh `Intl.DateTimeFormat` every time
(73µs measured; ~2.1M candidates to reach a leap-day cron ≈ 150s, which is exactly the
120s kill). Two fixes, both kept: walk DAYS and convert only on the ones that match
(~1400 integer comparisons), and do the conversion with `Temporal` — `PlainDateTime
.toZonedDateTime(tz)` is the instant←wall-clock direction `Intl` has no API for, so
`zonedTime`'s measure-the-offset-twice hack is gone, DST disambiguation is named rather
than emergent, and an impossible reading (31 February) is refused instead of slid. The zone
cases in the timers suite went 76ms → 3ms.

### The empty-turn quiesce probe — reverted (2026-08-27)

The 2026-08-26 fix (on an empty-batch release, probe the log and re-poke self if act-class
work landed under the lease) chased a test flake and overbuilt: production already holds
the invariant without it. A model turn always publishes — the `SILENCE` sentinel is the
terse close — so every real release re-fires whatever bounced off its lease; a poke lost
in the millisecond-wide `ignore` window is caught by main's clock tick (the liveness
floor, ≤`TICK_MS`), and a door script's sends land under a bash act turn whose
`tool_result` batch wakes them. The flake was the test environment lacking both defenses:
`scripted()` when dry closed with an empty batch (a model breaking the SILENCE
convention) and `TICK_MS` never fires inside a test. Root fix instead: `scripted()` now
closes with the sentinel like a compliant model. The quiesce closure, its two call sites,
its regression test, and the 20s `waitFor` caps (a diagnostic to tell stall from slow)
are gone.

### The attention ladder — six rules the principal can actually tune (2026-08-27) — LANDED

The rules were right but not legible, and a knob nobody can predict is a knob nobody tunes.
Restated as a LADDER over one baseline — every message deserves a reaction; these are the
rungs that cool it down — and three of them changed meaning in the restating.

**The interval now runs from the last look, not from the oldest unread.** `digestMinutes`
read as "let messages age fifteen minutes before reading them", so a line arriving fourteen
minutes in waited fifteen more, and an agent quiet since lunch made the next message wait
too. It now reads as "check the phone every fifteen minutes", counted from the stamp on the
last closing session message. Same knob, opposite behavior at the edges, and the human version
is the intuitive one.

**The depth counts the whole world, not one room.** `digestAfterMessages` was per
conversation, which made the wake rate depend on how the same volume happened to be spread.
It is now `news.length` — and nothing needs excluding from it, because the principal's news never
accumulates (answered on arrival, the horizon eats it), an engaged conversation wakes before
it piles, and a silenced one never becomes news.

**Which killed the conversations table** (`read_through`/`defer_until`), planned above as
"not optional". Its premise was that `consumed` answers *seen* while the digest needs
*handled* — but the turn reads a WHOLE window, so the conversations a turn left alone were
in front of the model too. Seen and handled are the same fact here; one global mark is
honest, and per-conversation bookkeeping was buying a distinction that does not exist.

Two renames for the same legibility reason: `settleMs` → `debounceMs` (it is a debounce),
and `tickMs` left the catalog to become the constant `TICK_MS` (60s) — it is the resolution
of the intervals, not one of them, and as a knob it silently added "give or take a tick" to
every other one. The debounce stays keyed per AGENT: keying it per conversation looks like
the fix for "a line landing 4.9s into somebody else's burst gets 0.1s of debounce", and
isn't — a timer fires trigger-less and the invoke sweeps the whole window, so the earliest
pending timer reads every room anyway and a second timer only adds wakes. The real fix is a
wake that knows what it has already read, which is per-conversation `consumed` marks; parked
until those exist. Rule 4 (the principal's floor) turned out to need no code at all: `engaged`
already requires the agent's own word to be the last one AND recent, and the principal's
line always lands after the agent's, so the two clocks can never disagree.

### `send` at the principal is refused, not asked (2026-08-27) — LANDED

Two live misfires in one morning, both the same root: the instructions said "never `send`
to your principal" and the model did it anyway. Once it reached them as a third-person
message about their own friend ("Gryngo pregunta si hay juntada… ¿le confirmás vos?"), once
as an approval card asking permission to send them a message they were already receiving.
An instruction that only the model enforces is a hope; this is the guard. `selfSend` runs at
the top of act's fresh batch — **before the gate** — and refuses any `send` naming the
agent's own id, its mind session `mind:<id>`, the principal's declared `email`/`phone`, or an alias
conversation bound to it. Before, because a call that can land nowhere is not a permission
question, and the card is the worse of the two failures: it spends the principal's attention
to tell them nothing.

The error carries the fix rather than just the refusal ("that address is your principal —
what you say to them is the assistant channel"), the `to` schema says it where the model
picks the value, and §9's send bullet now says enforced rather than forbidden. `xi`'s log
port gained `aliases` for the surface check.

Second fix, instructions and the tool schema: the agent QUOTES almost everything it answers
(`send(re: …)`), which on the wire is a visible quote block above an ordinary reply — the
loudest tell that a machine is typing. What it says is fine; that it says it as a
reply-to-a-message is not. There was already a `re`-is-for-disambiguation bullet and the
model read straight past it, because it was written as guidance between two reasonable
options. It now states the default outright — do not quote, bare `send(to:, text:)` almost
every time — and makes the exception carry a burden: reach for `re` only when you can name
the confusion it prevents, since "it is the message I am answering" is true of every reply
ever sent. Same wording in the `re` schema, where the model actually picks the value, with
the fact it hides made explicit: with plain `text` this QUOTES, it is not a bookkeeping
field. The distinction both places have to keep is that `re` is REQUIRED for `react` and
every `action` — those act on a specific message and have no object without it (xi already
throws "a reaction needs `re`"), so the don't-quote rule is about `text` alone. Instructions
only for now — a mechanical guard is available (an `re` naming the conversation's own last
message is redundant by construction) and unbuilt, pending whether the wording holds.

### One config to declare the org — root catalog, roster, `liquen init`, the Docker shape (2026-08-29) — LANDED

The framework way completed its arc: **the org is a project, and `config.jsonc` at the
project root is both its marker and its whole declaration**. `findRoot` walks up from cwd
the way git finds `.git` (the `./data` constant is gone from every entry point — ~20 of
them now derive `<root>/data`), and the file carries five sections split by audience:
`system` (machinery tuning), `org` (deployment identity — timezone/locale/backlogHours,
one clock for the whole org, plus `org.agent` defaults), `processors`, `agents` (the
roster: sparse overrides + `identity` handles), `connections`. Per-agent
`data/agents/<a>/config.jsonc` died with the move, and so did every write the system made
to config: no materialize-on-boot, no heal-appends — `liquen init` writes the full commented
catalog ONCE, git is its history, a key left out takes its default, an unknown key still
fails the boot loudly. Direction of truth flipped with it: **config → tables → folders** —
boot compiles the roster into registry rows and creates the missing homes; what the system
learns at runtime (grants, discovered handles, verdicts) lands in log.db tables, never in
the file. main stopped reading files altogether: the entry point resolves the catalog and
hands main the VALUE (`MainConfig.catalog`); `connectorConfig` replaced
`ensureConnectorConfig` (read-only, same specs, same checks).

`liquen init <path> [agent…]` landed as the scaffolder (`deno task init` until `liquen start`
exists): materialize the catalog, copy `src/scaffold/` (AGENTS.md · Dockerfile ·
entrypoint.sh · deno.jsonc · .env · .gitignore), interpolate the name, mkdir
connectors/·processors/·data/. The scaffold's Docker pieces are the settled shape written
down: one volume (`-v ./data:/data`, `/app/data` symlinked to it), the entrypoint turns
the roster into Linux users (uid pinned by name-hash so volume ownership survives
rebuilds), lays `/home/<a> → /data/agents/<a>` and the permission sweep (log/ 700 root ·
org/ 2775+ACL · system/ read-only · homes 700), then execs `liquen start`. The harness's half
is live now: when the process runs as root and `/etc/passwd` knows the agent, every bash
spawn drops to that uid with HOME/USER/LOGNAME following (exec/bash.ts) — the kernel,
not the prompt, enforces the classification. Local dev keeps running as one user,
unchanged; the repo's own org migrated to the root catalog in the same landing.

Still open from this arc: `liquen start` itself (the supervisor — roster the connector
processes from `connections.<name>`), and the JSR split that makes a scaffolded project's
`deno.jsonc` import `@mu/core` (local dev via Deno's `links`).

The seed template is now identical to what runs; it had drifted four blocks behind.

### `liquen start` — the org as one command (2026-08-31) — LANDED

The supervisor (`src/start.ts`) is a keep-alive loop and nothing more, written from zero
because every off-the-shelf option (process-compose, supervisord, s6) is configured by its
own manifest — and ours must derive from config.jsonc, so the generator keeping a second
file in sync would outweigh the supervisor itself. The log-as-bus had already removed what
supervisors are big for: no dependency order, no readiness probes, no IPC, no launch
contract beyond `cwd: root`. What remains: spawn main + one child per `connections.<name>`
(`Deno.execPath() run -A <run.ts>`, env untouched), respawn on exit with doubling backoff
(1s → 60s, forgiven after a healthy minute), SIGTERM fan-out with `system.stopTimeoutMs`
then SIGKILL. Death is loud on stderr and nowhere else; the outer layer (docker restart,
the image's tini as process 1 for reaping, the terminal) supervises `liquen start` itself.

Two decisions shaped it beyond the loop:

- **A connection is ONE process.** Ingest and dispatch merged into a per-connector
  `run.ts` (the files stay separate; the halves became exported `runIngest`/`runDispatch`).
  The mirror incident (2026-08-18) was a half-dead connection — one direction alive, cards
  not crossing, both ends waiting. One process per connection makes half-alive
  unrepresentable: either half dying takes the connection down, and the supervisor brings
  both back together. Discovery collapsed with it: `connections.<name>` declared → spawn
  the connector folder's `run.ts` (core's `src/connect/<name>/`, else the org's
  `connectors/<name>/`); a declared connection with no `run.ts` fails the boot loudly.
- **main gained a headless entry** (`import.meta.main` in main.ts): findRoot → readConfig →
  start, SIGTERM-clean. cli.ts stays the interactive wrapper hosting start() in-process.
  The egress proxy needs no seat of its own — main already hosts it (`installProxy`).

The parallel-boot crash from the pending list died in passing: all processes open log.db
at startup and the DDL takes the exclusive lock, but `PRAGMA busy_timeout` was set *after*
`journal_mode=WAL` — which itself takes that lock — so a simultaneous boot's loser threw
`database is locked` before the timeout applied. The pragma now comes first in both opens
(log.ts, credentials.ts); losers wait instead of dying.

Tasks renamed with the merge: `run:<name>` replaces each `ingest:`/`dispatch:` pair;
`deno task start` is the headless org. Still open: the JSR split (`@mu/core` + `links`)
that makes a scaffolded project's `liquen start` real outside this repo.

Two DX follow-ups landed the same day, prompted by a test flake traced to parallel
harnesses fighting over ports (the suite's freePort() binds :0 and RELEASES it — a
window another org's run can steal):

- **`ingestPort: 0` = any free port, announced.** An ingest port is an address something
  dials, and the dialer sets the rule: a peer that holds the org's address (the WA
  bridge's URL, an Events API request URL) needs a declared port; a dialer that reads
  your terminal (`gh webhook forward`, a test) can take 0. `serveIngest`
  (src/connect/serve.ts) is the one front door: bind, announce the bound port, and on a
  taken port fail naming the knob to set (`connections.slack.ingestPort`). The xproc
  test now spawns on 0 and reads the announcement — the steal window is gone.
- **The supervisor stamps every child line** — `HH:MM:SS [name] …`, stdout/stderr split
  preserved — so attribution is the harness's property: panics and stack traces land
  tagged, greppable by process, by devs and agents alike. After the boot lines, silence
  from `liquen start` means every process is up. Services stopped self-naming with it: the
  process tag is the supervisor's (standalone, the terminal is the tag), and inside a
  connection process a line carries at most a MODULE tag — `[ingest]`, `[dispatch]`,
  `[oauth]`, `[exec]`, `[proxy]` — so a supervised line reads `[whatsapp] [dispatch] …`.

### The system is a daemon, interfaces attach (2026-08-31) — LANDED

Headless main and the container split settle what the harness is: a daemon holding the
substrate, and interfaces that attach to it. Two axes, decided independently.

The RUN mode answers "do the agents run while nobody is attached?" — `liquen start` (the
daemon: main plus a process per connection) against a run whose life is the command's.
The ATTACH mode is what a human or a script drives it through: `liquen repl` (the TUI),
`liquen task` (one input, streaming deltas and messages until the agent settles — a gate ends
the turn like any other stopping point, since the interface decides what to do with a
disclosed request), and whatever else. The illusion the user gets: `liquen start` spins the
org up; `task` and `repl` attach to it, and when nothing is running they bring a daemon up
themselves and take it down when done. The REPL (`cli.ts`) holds no log handle and hosts
nothing — the attach path is the only path it has; `liquen task` owes the same shape when it
is reconciled (below).

CONNECTIONS BELONG TO `liquen start`. A daemon an interface raised is main alone: the world's
doors are the org's standing commitment, not a side effect of someone opening a REPL.

A daemon's life is its ATTACHMENTS, never an interface's exit. One raised for an
interface (`main.ts --ephemeral`, what a REPL that found nothing listening spawns and
unrefs) reaps itself once nothing is attached and stays that way for a linger
(`LINGER_MS`, 30s) — long enough that consecutive `liquen task` runs reuse one org instead of
paying for seeding, exec planes and the proxy three times over; one `liquen start` raised
never reads the count. The count (`main.attachments()`) is the door's live connections
rather than bookkeeping, so a killed interface and a clean one are the same event — a
hang-up — and the decision sits with the participant that is certainly still alive. "Is
one running?" is a `connect()` whose refusal means no: the socket file outlives a hard
kill, which is why `installDoors` unlinks a stale one before binding.

**A STOP WAITS FOR THE SERVICES TO BE IDLE.** An in-flight turn is covered already
(`system.stopTimeoutMs`), and a hard death leaves the lease recoverable — a `locks` row
with a steal-reporting TTL. A connection answers SIGTERM in the shape main does: each
half of every `run.ts` returns a stop — a dispatcher unsubscribes and settles the chain
of posts in flight, an ingest server refuses new deliveries and finishes the ones it
holds, the poller disarms and awaits its sweep — and `exitOnStop` (`connect/stop.ts`, on
the connector seam) drives them all off the signal before exiting, so the supervisor's
grace is a window the process actually uses.

What that leaves is bounded and accepted. `send` answers **queued**, to agents and humans
alike, and pending is simply the absence of a dispatch stamp — nothing claims delivery
before `dispatched_at`. The exposure is one request/response cycle: a dispatcher torn down
between its request and the bridge's answer restarts still holding queued work and asks
again, so the wire may carry the message twice. That is the right trade against inventing
a second source of truth for a state the log cannot observe, and nobody was ever promised
otherwise. SIGKILL and crashes are known to have side effects — the exec plane is another
of them: `stop()` reaps each agent's background jobs, and a hard death skips it, leaving
those jobs attributable by uid in the container and leaked locally.

The attach seam is the door (`door.ts`) — an interface never holds a log handle. The
container makes that a fact rather than a style: `/data/log` is root's at 700, so an
SSH'd principal reaches its agent only through the socket main serves. The door speaks
four ops: `call` (a `tool_use` in the agent's name, gated as ever), `message` (the
PRINCIPAL's half of the complex — no `turn_id`), `permission_response` (a gate answered),
and `tail` (the agent's scoped view pushed from a cursor, model deltas riding the same
wire). `onDelta` is a fan-out: zero tailers headless, N with three interfaces watching —
and the tailer registry lives on the same live connections the attachment count reads.

**The door discloses the whole session.** What to do with a permission request, with
`<|SILENCE|>`, with a deferred outcome, is the interface's decision, not the door's — the
REPL paints an approval card, an audio surface may refuse to carry approvals at all, a
one-turn CLI may exit on the first gate. The door owes them everything that happened and
no policy about it.

**One door per (principal, agent) pair, when we get there.** One agent, one principal is
the rule until then, and it is also what makes the pairing unbuildable today: the catalog
declares `agents` (each with an `identity`) and no principals at all, so the roster stands
in for both ends. Principals as declared things are the prerequisite, not the doors. The
socket's path is the
whole of a caller's identity and the filesystem is the enforcement, which holds exactly
while agent and principal coincide. Once an agent has no principal, or several share one,
the path still says which agent but no longer who is speaking — fine for `call` (the
script acts as the agent), wrong for a principal `message`. The fix is another socket, not
another field: a door per pair keeps identity in the path, so the protocol still has
nowhere to claim someone else's. Peer credentials cannot rescue the single socket —
Deno 2.7 exposes no socket options, no descriptor to reach `getsockopt` through FFI, and
an accepted unix connection's `remoteAddr.path` is null; a kernel check on directory
permissions at connect time is the same guarantee, one step earlier.

`task.ts` sits on the other run mode and will be reconciled when it gets attention: it
holds explicit principals, supplies its own exec plane, skips the seed, wants no
connectors, and is the one module where env still carries knobs that are not secrets.

### The CLI is an attach client; the daemon discloses the turn (2026-08-31) — LANDED

Task mode is gone. `src/task.ts` — the second harness: `start()` in-process, a hand-rolled
exec plane and shims, a temp org, the stall-repoke, the `MU_MODEL`/`MU_EFFORT`/
`MU_MAX_TOKENS`/`MU_TASK_TIMEOUT_S`/`MU_TASK_TRACE` env knobs, the compiled multi-call
binary (`compile:task`) — is deleted, and `liquen cli` (`src/cli.ts`) replaces it as a pure
attach client: resolve the agent from the catalog like the REPL, connect (raising an
ephemeral daemon on refusal), `tail`, publish ONE `message`, stream the transcript, exit
when the daemon goes quiet over it. The old file's polling loop guessed at quiescence from
outside (`age > 3s`, five repokes, a wall clock) because the harness had the verdict and
wasn't saying; now it says.

**The turn's end is the harness's disclosure, not the client's calculation.** `decide()`
under the lease is the only honest source of "nothing is owed", so xi now returns the
verdict it acted on and reports it the moment it is made (`XiPorts.onDecision`); main
collapses the stream to edges (`disclose` — the ticker's steady ignores dedup away) and
the door pushes `{status: "busy"}` / `{status: "idle", after}` to tailers, beside `{event}`
and `{delta}` — a sibling line shape, not a `Delta` kind: `Delta` stays the model's
in-progress output. `after` is the last event the deciding read saw; a client that wrote
id M is done when `after >= M` (UUIDv7 order). The daemon discloses, the client decides:
no `reason` field (an error row already reaches the client on its own tail — a failed
command; the fix is running it again, and `nu` already retried transients before writing
it), no `waiting` count (an idle over an open approval is the interface's call), no exit-1
on empty output (whether the work succeeded is stdout's reader's judgment). CLI contract:
stdout = the transcript as the REPL paints it (thinking stays silent), stderr = error
rows and the CLI's own failures, exit 0 = idle arrived over our message, 1 = no daemon /
hang-up / `--timeout` (no default), 2 = usage.

**One painter, one wire.** `src/paint.ts` renders deltas and events for every attach
surface (the `<|SILENCE|>` hold-back included); what differs — the prompt redraw, where
errors land, whether thinking streams, the approval pile — arrives as surface hooks.
`src/attach.ts` holds the shared client half: `resolveAgent` (catalog roster), `attach`
(connect-or-raise), `wire` (requests answered in order; pushes demuxed by shape — a reply
always carries `ok`, a push never does). `cli.ts` → `repl.ts` carries the interactive
surface over it; `liquen cli` is smaller than the REPL, as it should be. `MainConfig` lost the
seams only task mode used (`exec`, `ambient`, `seed`, `onDelta`): the proxy, the per-agent
exec planes and the doc seeding now install unconditionally.

Verified live against a scratch org: dummy key → three retry deltas and the terminal error
row on stderr, empty stdout, exit 0 on the idle that followed; real key → the closing
message alone on stdout, exit 0; the REPL attaches to the daemon the CLI raised. Still
open: `bench/tbench`'s Harbor adapter uploads the compiled `mu-task` binary that no longer
builds — re-point it at `liquen cli` next time the bench gets attention.

### A fresh org is a coding agent; a grant declares its own process (2026-08-31) — LANDED

The default tool offer is `search · schedule · cancel · bash` — `send` is out. A reply to
one's own principal is the model's plain answer, never a call, so in a one-agent org with
no connections `send` addressed nothing; an org adds it where its agents have peers or a
world. The `rules` default keeps `send: ask` for when it comes back.

`liquen connect <service>` now writes `connections.<name>: {}` into config.jsonc itself
(`declareConnection`, reported by `connect/declare.ts`'s `declared`, called by all four
doors when a grant lands). Until now a grant wrote the map and nothing ran: `liquen start`
spawns per DECLARED connection, and the operator was never told the file needed a line.
The edit is surgical — the `connections` block gets one line, every other byte stays as
found (comments, layout, order), and the result is parsed before it lands, restoring the
original if it would not read back. The catalog's rule is now "only the setup doors write
it": `liquen init` materializes it, `liquen connect` declares what a grant earned, both at human
time with a human watching, both leaving a diff for git. The running system still never
writes it.

Where a coding agent STANDS was open here in two shapes: (A) attaching in a directory makes
that directory the agent's working directory; (B) `liquen repl` outside an org scaffolds one,
harness files under `.mu/` rather than scattered at the project root. A landed on 2026-09-06
(§ "The shell stands with its principal"): the tail carries the client's cwd, the door places
THAT session's shell there, and the hang-up takes it home — so whose cwd wins is per session,
not per agent. B is not built: attach walks up from cwd for a `config.jsonc`, so a repo
outside every org has nothing to attach to. Still open either way: what the agent READS is
its home's cascade — standing in the repo moves the shell and shows in the ambient block,
it pulls no doc from the work.

### Many sessions per agent (2026-09-01) — LANDED (all six steps)

DESIGN §7 deferred subagents and settled for `session_id ≈ agent id`. This is the design
that lifts it: an agent runs MANY sessions, each its own window, lock, compaction and
timers, over one identity — one home, one docs cascade, one memory, one exec plane, one
permission table. `liquen repl --session build` is the entry point; the session is born when
first named.

**A session is a conversation.** `mind@matias` is the default; `build@matias` is a session
of the same agent. The pair `(agent_id, session_id)` is the key — both columns already
exist on `events` and `timers` — and `session_id` holds the BARE name (`mind`, `build`),
the address being how the pair is written in an envelope, a prompt or a `send` target. `@`
because `:` is already the segment separator of world addresses (`slack:T0AB:C123`), so
`dm:mind@matias:build@matias` splits cleanly; and because a local address lands in paths
(`conversations/<address>/` is a doc scope walked as a directory) where `/` could not.

**A session is a mini mind.** Not a special shape: the same machine, minus the world. The
mind is distinguished by ONE thing — it is the session world traffic is routed to. So no
"non-mind sessions load only local" rule lives in the code: `connections` and credentials
stay AGENT-owned (tomorrow's routing criteria may be finer than per-agent), and a single
routing function answers "which session does this connection's traffic belong to" for both
purposes that need it — whose window may see those rows, and whose xi is woken. Today it
answers `mind`.

**Memberships key on (agent, session).** That is the whole enforcement: a session reads
and writes where it is enrolled. "Sessions don't mix" stops being etiquette and becomes
the WITH-CHECK — a session is not enrolled in a sibling's room, so it can neither read it
nor write into it. Sessions reach each other the way two agents do: a DM room both are in,
`dm:` + the sorted pair of session addresses, which makes today's agent-to-agent
`dm:<a>:<b>` a case of one rule rather than its own. A bare name in `send(to=…)` means an
AGENT, canonicalizing to its mind; a session must be addressed in full.

**Render.** `here` is already a parameter (`session.conversation`), so a session renders
by the same path the mind does: its own room bare, everything else a `<conv>` element —
its DMs included. A sibling's line reads `<msg from="build@matias">`; `<principal>` stays
the human's alone. A session's own sends stay visible after the tool pair collapses
because the window includes rows it authored, which is what `events.session_id` is for.

**Wakes and attention.** A session wakes on its own rooms' events only. World traffic and
mirrors reach the mind. Named sessions are reactive — no digest cadence, no sleep window;
the mind keeps the ambient ladder. Idle sessions are never poked: the trigger's own
address names the session to invoke, so main needs no session registry and a quiet session
costs nothing. Backlog applies at boot as it does for the mind.

**The knobs stay the agent's**: `compactAt`, `windowLimit`, `keepRecent`, the model, the
rules. A session that needs more window is a config edit on the agent.

#### The quirks this refactor has to survive

- **Session identity is a bare string, compared by `===`, in 33 places** (`ownVoice`,
  `ownComplex`, `isSelf`, xi's tool-ownership filters, main's debounce `own` check). Today
  that is safe because the value is the agent id, globally unique. Bare names COLLIDE —
  every agent has a `mind` — so ana's row would read as matias's own voice. The refactor
  must make the runtime identity the pair and let the type system enumerate the sites; a
  missed one mis-attributes voice silently, and only in a multi-agent org.
- **`timers(sessionId)` and `disarm(id, sessionId)` key on the session alone.** With bare
  names one agent could list and cancel another's wakes. They take the pair.
- **`selfSend`'s refusal set is `[agentId, mind, email, phone]`** — "that address is your
  principal". Per session it becomes "your own room": otherwise a session could never
  write to `mind@matias`, and the mind could never be reached at all.
- **`scoped()` reads filter-before-limit**: a `filter` disables the SQL `LIMIT` and scans
  the table backwards until N visible rows. One scan per agent today; one per SESSION per
  turn after. The fix is already in the query builder — pass the session's enrolled rooms
  as `q.conversations` (an IN clause) and keep `filter` only for the authored-rows leg.
- **Two escapes for one address.** The doc scope walks `conversations/<address>/` raw
  while media writes `conversations/<safe(address)>/`, where `safe` maps `@` to `_`. `@`
  is harmless in both; it is worth knowing they differ.
- **`agents.mind` and `mirror.ts`'s `mindOf`** parse the `mind:` prefix to recover an
  agent. They become an `@` split, and the registry column is derivable from the pair.
- **The fixtures.** 16 test files carry `mind:`/`session_id` literals, plus `dm:ana:bo`
  and `mind: "dm:ana"` — addresses that only work because nothing parses them today. After
  this, something does.
- **Prompt caches multiply.** Each session anchors its own window floor, so the cache
  prefix per session is its own. Cheaper per turn, more of them.

#### Sequence

Each step is a green-tests checkpoint: (1) **landed** — the address (`mind:<agent>` →
`mind@matias`), `session_id` to the bare name, `dm:` to the sorted pair of session
addresses, and every authorship comparison to the `(agent_id, session_id)` pair
(`SessionRef` — the predicates take the pair, so the compiler enumerated the sites); the
timers pair-keying (`timers`/`disarm` take agent + session) came forward from step 4
because bare names collide the moment they land. `src/session.ts` is the vocabulary:
`MIND`, `sessionAddress`, `parseSession`, `dmAddress` — one name grammar, checked at the
one door every construction passes through. (2) **landed** — `TurnConfig` lost `mind`:
xi and nu derive the turn's conversation from the pair (`sessionAddress(agentId,
sessionId)`), and main derives the registry's `mind` column and the seed membership the
same way — the pair is the anchor, the address only its spelling. (3) **landed** —
memberships key on the pair (`session_id` joined the primary key, migration v5 backfills
`mind`); a row that names no session enrolls the ROUTED one, so the wire writers never
decide; `policyFor(session, map)`'s branch 3 checks the pair and branches 1–2 open only
the routed session (`routedSession` in session.ts — the one decision policy, enrollment
defaults, and unstamped-row authorship all consult). (4) **landed** — the lease is
`turn-<session address>` (siblings run concurrently); a NAMED session is purely reactive
in `attention` (only its rooms reach it, so its news never waits for a digest or sleeps);
main keeps no session registry — the trigger's own address names the session (its room,
or a `dm:` it is an end of), a runner is built on first contact (its own room enrolled
then: born when first named), and at boot every `enrolled()` pair gets the mind's backlog
look. The window and compaction were already per-session through the scoped port and the
session-anchored boundary. DESIGN §7 now describes many sessions per agent. (5)
**landed** — every door verb takes an optional `session` (bare name; absent, the mind)
and speaks through THAT session's scoped port (asking is what births it — the port
resolver is main's runner); deltas and status fan only to tailers of the same session, so
the wire needs no tag and a CLI's idle-cursor logic works per session unchanged;
`liquen repl --session build` and `liquen cli --session build` on both clients. `send` now takes
session targets: a bare agent name is its mind, `mind@matias` (any roster session
address) canonicalizes to the `dm:` pair with both ends enrolled as the sessions they
are; `selfSend` refuses the session's OWN room (the bare agent name only from the mind),
so a sibling can always reach `mind@matias`. (6) **landed** — a peer session's line
wears its address, `<msg from="build@matias">`; another agent's mind wears the bare agent
name (an agent IS its mind) — either way the label is the handle `send` takes back.
`<principal>` stays the human's alone.

A live pre-sessions org needs its ROWS migrated too, not just its schema: old logs stamp
`session_id` with the agent id and name the mind's room `mind:<agent>`, and under pair
semantics the mind would fail to recognize its own closings and re-answer its backlog on
the first post-upgrade boot. Migration v6 settles them — stamp = agent id becomes `mind`,
local `mind:` rooms take the `@` spelling, in events, memberships and timers. Restart
every process of an org together: an old-code writer beside a migrated database
re-creates old-format rows.

### The google grant's silent shortfall (2026-09-01) — LANDED

A re-consent came back carrying `openid` and `email` but not `calendar`, the account door
printed `✓ connected` over it, and the poller reported the truth a minute later as a 403.
`scope` on the token response is the authority on what a grant can DO — the ask is only a
request, and a member ticks permissions one at a time — so the callback compares the two
and names the difference everywhere a grant is reported: the page, the grant event, and
`onGrant` for a door with a terminal in front of it. `missingScopes` canonicalizes
Google's `email`/`profile` shorthands against the `userinfo.*` URLs they expand to, or
every healthy grant reads as partial.

The account verb asks for `connections.google.scopes` (the catalog, not the module
default), prints the ask before opening the browser, names the localhost callback that has
to be registered on the client — `redirect_uri_mismatch` is what Google rejects first, and
this door waits on localhost, so the app's hosted callback is the served door's, not this
one's — and exits 2 with one line when the vault holds no app.

Slack answers the same question in two other places, so its doors ask it too: a PASTED
token states its reach only in `x-oauth-scopes` on the auth.test response, and an install
states it in the exchange's `scope` / `authed_user.scope`. Both paste doors weigh the
paste against `connections.slack.{bot,user}Scopes` and the hosted callback weighs the
install against what /start asked for. The shape guards were already there — xoxp at the
user door, xoxb (+ xapp second) at the bot door, checked before auth.test so a paste-slip
never reaches Slack — and the user and bot doors need no app row at all: the paste IS the
grant, and `slack:app:` exists only for the hosted door.

## The honest framing

After 2b, nothing structural remains — the machine is complete and every later item is
either a capability (bash, compaction), a connection (Slack/WA), or a substrate swap
(Postgres) behind ports that already exist. The riskiest unknown left is not code but
behavior: how the model actually drives the three channels (think/assistant/send) once
real traffic hits it — which is exactly what 2b + the live smoke will show.

### Four seams closed against the second process (2026-09-04) — LANDED

Every one of these was a race or a hole that only shows once something runs beside main:
an ephemeral main raised by attach while `liquen start` backs off, the calendar process beside
the broker, an interface that wedges. Each landed test-first.

**The alarm claim is one SQL statement.** `due` is a scan and only a scan; `claim` is
`UPDATE timers SET fire_at = <now + CLAIM_LEASE_MS> WHERE id = ? AND fire_at <= ?
RETURNING *`, so two sweeps that list the same row get exactly one winner, and only the
winner publishes the alarm before `settle` consumes the row as before (one-shot gone, cron
advanced past now in the agent's zone). The lease is written into `fire_at` itself — no
claimed column, no third row state: a winner that dies between claim and settle leaves a
row that comes due again five minutes later, and `timers()` keeps reading one meaning
from one column. Main's `fireDue` is also non-reentrant in-process: a tick that lands
mid-sweep joins the running sweep instead of opening a second.

**Credential merges are the database's.** `put` is one upsert whose `DO UPDATE` merges
`value` and `extra` in SQL, under the write lock, so the broker refreshing a token beside
a connector door recording a sibling field both land — proven by two Workers hammering
different fields of one row, which lost updates every run under a JS read-merge-write.
The merge stays FIELD-WISE, which is the contract the calendar's cursor map relies on (it
drops a cursor by rewriting the map without it): `json_patch` alone would merge nested
objects, so the expression first removes every field the new blob names, then patches —
`json_patch(json_patch(old, {each new key: null}), new)`. A field set to null is removed.
`oauth_states` is swept of rows past the ten-minute TTL at open and at every mint,
consumed ones included.

**The door checks what it stores.** A `permission_response` verdict must carry a
`behavior` in {allow, deny} and a `scope` in {once, conversation, connection, always};
`reason` a string and `every` a boolean when present; anything else is `{ok: false}` and
nothing is published. The scope is never defaulted — an unscoped verdict would be a
connection-wide standing rule the moment xi read it. A `call`'s `input` must be a JSON
object (absent means `{}`; null, arrays and primitives are refused). And a connection's
write chain is bounded at `MAX_PENDING_LINES` (1000): a tailer that stops reading has its
socket closed by the daemon rather than an unbounded promise chain built behind it — the
log keeps the history, a client that comes back re-tails from its cursor.

**`liquen init` refuses a bad agent name before it writes.** The same grammar `readConfig`
enforces on the roster (`^[a-z][a-z0-9-]{0,30}$`), checked first, so a typo fails with the
catalog's own message and no folder appears. config.ts exports `AGENT_NAME`, and init.ts
imports it — one grammar, one place.

### Connectors: bounded API calls, ack-first Slack events, one dispatch loop (2026-09-04) — LANDED

Every connector call to a third-party API carries a timeout. `src/connect/http.ts` holds
the bound (`API_TIMEOUT_MS`) and `timedFetch`, the global fetch under it; `withTimeout`
wraps any injected fetch the same way, which is how a test drives a wire against a hung
request and sees it fail inside the bound. The Slack wire (`slackWire`: post, react,
amend over one token resolver) and the WhatsApp bridge sender (`bridgeSend`) take the
fetch as a dep; the Slack ingest's `users.info`, `apps.connections.open` handshake and
`url_private` downloads, both OAuth exchanges, the Slack doors' probes and the WhatsApp
bridge's session calls go through `timedFetch`. The GitHub connector reaches liquen only
through `src/connector.ts`, so it carries its own constant on its four default edges and
on the `gh` spawn. The Socket Mode WebSocket is a carrier, not a request, and takes no
bound. A timed-out send stamps `failed` without an `error_code` — it never reached the
service.

Slack's HTTP events mode answers 200 as soon as a delivery is verified and parsed, and
processes behind the response: Slack re-delivers anything unanswered within its window,
and each re-delivery is a duplicate the store's upsert has to absorb. Signature
verification and the `url_verification` challenge stay ahead of the ack. A processing
failure lands on stderr — the wire has already been answered, so stderr is the only place
it can go. `SlackWebhookDeps.track` hands each acked delivery's processing to the entry,
which awaits the in-flight set before closing its handles.

Outbound mention boundaries: a sigil inside a word is spelling, not addressing
(`foo@here.com` keeps its `@here`; `euge@Euge` claims nothing), and a bare Slack id is a
type letter followed by a DIGIT — every id Slack mints has that shape — so `@UPDATES123`
is a name (the directory claims it when it knows the address) and `@U0AAAAAAAA9` still
encodes bare.

`src/connect/dispatcher.ts` is the dispatch loop every shipped connector runs: filter the
service's outbound rows, serialize, `select` the send shape, `post`, stamp `external_id`
+ `sender` + `dispatched_at` from what the post answered — and stamp `failed` when the
post throws, uniformly. Slack, WhatsApp and GitHub dispatch are `select`/`post` over it —
GitHub through `src/connector.ts`, which re-exports the skeleton.

Left untouched, known: the Slack paste door registers the bare team while the ingest
anchors `team:bot`; GitHub device-flow token selection; Slack `thread_ts`; Slack entity
escaping; Socket Mode acks before it handles; the bot's `files:read` scope.

### The model loop and the tools, audited (2026-09-04) — LANDED

**Retries cover weather only.** mu's failure carries the HTTP status when the error has
one; nu's slow retries run for 408 · 409 · 429 · 5xx and connection failures (no status),
and a 4xx ends the turn on the first answer — the same request fails the same way however
often it is sent, and each retry held the lease and re-streamed the deltas.

**A cut inside a tool_use is dropped.** The SDK hands back whatever of a truncated
`tool_use`'s JSON arrived; nu drops the trailing call when the stop is `max_tokens` and
keeps the continuation, so the model re-issues it whole instead of the harness running
half a command. Every block before the last one closed before the cut and stays.

**Every step closes.** A reply that is only whitespace is `silence` (the API refuses an
empty text block, and render draws nothing for it); a step with no words and no call still
mints the silent closing message that carries the horizon — without it the window never
closed and every tick re-thought the same input. `redacted_thinking` is kept as its own
emission and replayed verbatim (`ThinkingBlock` is now `{thinking, signature} | {data}`).

**Checkpoints.** `covers` is an ordered range — from the previous checkpoint's own start to
the newest event folded in — and `applySummary` drops every earlier summary, so a
checkpoint whose range ends below the previous summary's id no longer leaves it visible
twice. The cut falls where no tool step straddles it, and inside a long open loop it falls
between steps after a tool outcome, so a window whose weight is the loop itself compacts
too; the transcript carries the calls and their outcomes (`describeCall`, `outcomeLine`),
because inside a loop they are the content. A checkpoint cut at the ceiling
(`SUMMARY_MAX_TOKENS`, 16K) or written empty is an error event, not a record and not a
silent retry on every wake. `estTokens` skips `extra` — the raw delivery never renders.
The checkpoint renders as `<checkpoint>` with its body escaped like any world body.

**Media.** A file over `INLINE_CAP` spends nothing of the request budget (it would never
load), so a smaller image behind it still inlines; the loader is memoized across steps
(`memoizedLoader`, bounded by bytes held, misses not remembered).

**The store.** `events(timestamp)` is indexed; a filtered read with a limit walks a cursor
and stops when the window is full instead of materializing the table. A commit whose
`BEGIN IMMEDIATE` comes back BUSY after the engine's own wait sits out one more wait with
the loop free (the heartbeat keeps the lease) — one, because each wait blocks the loop and
two stay inside the TTL. The transaction itself is one synchronous block.

**Tools and process.** `aedit`'s whitespace-insensitive fallback matches in normalized
space and splices the original, so only the matched spans change; a CRLF spec parses. Tail
truncation and `describeCall`'s cuts never split a surrogate pair (`clipStart`/`clipEnd`).
A wire filename yields an extension only when it carries one. `readConfig` treats only
NotFound as "no file" — an unreadable file is a boot error, not an empty org; `model`,
`maxTokens` and `provider` are type-checked per agent. `liquen start`'s restart backoff is cut
short by SIGTERM (`pause`). An attach request in flight when the daemon hangs up is
answered `{ok: false}`. The Google account door settles on the first callback whichever
way it went and exits non-zero on a failure. `MU_LOCALE` reaches bash spawns as it reaches
processors.

Not done, on purpose: an AbortSignal into `messages.stream` — nothing publishes a
`control` event yet, so nothing could fire it. The principal instructions doc and bash's
sticky-cwd `.out/` placement are parked for a separate look.

## Silent loss and wrong dispatch, audited (2026-09-04) — LANDED

Every fix below has a test that failed first. Full suite green; nothing here changes the
schema.

**The window and the horizon.** The unconsumed set is taken over the LOG order before
event time reorders the world's runs, so a lagged webhook with an older `ts` renders as
input, not history. Compaction keeps its cut below the first unconsumed message: `covers`
is an id range, and a range reaching past one hid it from both the transcript and the
window. The anchored floor is a position (the first row stamped inside the bucket, and
everything after it), so an offline-synced message with an old platform time stays in the
window. `ReadQuery.externalId` is an exact match on the wire id — how a dispatcher finds
the row a `re` points at.

**Slack.** The paste bot door registers the same two rows the hosted door does — the bare
workspace stub and `<team>:<bot user>` carrying the credential — so bot-witnessed
deliveries pass the gate. A threaded reply carries `action: reply` and a `ref_external_id`
naming the thread root; dispatch resolves a `re` at a reply to that root (`rootOf`) before
posting, since Slack threads on the root's `ts` alone. `toSlack` escapes `&`, `<`, `>`
everywhere (code included) before the mrkdwn transforms, and `fromSlack` unescapes them
last. The bot leg holds `files:read`; a `text/html` answer to a non-HTML `url_private` is
Slack's sign-in page and lands nowhere (`looksLikeSignIn`). Without a `track` dep the
webhook handler answers only once the publish landed (500 on failure), and the Socket Mode
carrier acks an envelope only on a 2xx, so a refused delivery is redelivered and the upsert
dedupes; the carrier's `open` is injectable. A `message_changed` is an edit only when the
inner message carries `edited` or its text differs from `previous_message` — a link unfurl
is neither.

**GitHub.** The author's own grant is chosen when the row holds a static `token` or a
device-flow `access_token` (`grantKeyFor`); dispatch has an amend leg (`GhAmend`) so an
edit PATCHes and a delete DELETEs the referent comment (`gh:<id>`) instead of posting anew;
a reference naming no comment fails with 400.

**The mirror.** Alias rows carry `live` (no `deleted_at`). A revoked binding keeps
recognizing its history, but fan-out sends only to live surfaces: the batched CC publish
was refused whole at the gate for the dead one, so the live surfaces lost their copies too.

Items of the audit's section that the earlier pass had already closed: the `max_tokens`
cut inside a `tool_use`, the alarm double-fire (atomic claim), `credentials.put` merging in
SQL, the unscoped door verdict, and the GitHub failure stamp (the shared dispatcher).

## Isolation and secrets, audited (2026-09-04) — LANDED

Every fix below has a test that failed first, except the ownership pass, which needs root
to observe. Full suite green; nothing here changes the schema.

**One pocket per agent.** The proxy env is built per agent (`frontedFor`): a var is
fronted with the org's row, or the agent's own, never a peer's, and a var several rows
contend for stays unset. The handle in an agent's pocket names a grant that agent holds,
so the egress audit's agent is the caller.

**Broker-side reads stay on the agent's ground.** `send({files})` and tool-result
attachments resolve through `FileScope` (xi's `files` port, set by main): the path is
followed through its links and must land in the agent's folder, `org/`, `system/` or the
media store, else the tool_result carries the refusal. Relative paths are from the agent's
folder. Dispatchers read only uris the log holds, which entered through this check.

**The container scaffold.** `.dockerignore` keeps `data/`, `.env` and `.git/` out of the
image. The entrypoint's `/app/data` link replaces an empty folder and refuses a populated
one (`ln -sfnT`), so state can no longer land off-volume behind a nested link. The harness
gives what it creates inside an agent's folder to the agent (`exec/user.ts`): the seeded
docs and `bin/` when the plane installs, an output spill as it lands, and the door socket
— owned by the agent, mode 0600 (the socket was 0755, so agent-uid scripts got EACCES
connecting). The Dockerfile's `jsr:@mu/core` install stays as it is: the JSR split is the
open item above, and the scaffold names the package it will resolve to.

**No unauthenticated ingest binds.** Slack HTTP mode verifies against every app row's
signing secret and refuses to serve with none (`httpSigningSecrets`); a delivery signed by
any installed app passes. The WhatsApp ingest requires `WA_BRIDGE_TOKEN` (`bridgeTokenOf`)
and refuses to bind without it.

Open, not taken here: the CA key shipped with the source (mint per install) and the
proxy's egress allowlist and Authorization normalization, which DESIGN lists as controls
the proxy does not yet have. Also seen in passing: `conversations/` is created by the
connectors with the process umask, so on the container every agent uid can read every
conversation's media shelf — the log hides the rows, the disk does not hide the bytes.

## The shell stands with its principal, the org speaks in LANG, and `/cancel` cuts a turn (2026-09-05) — LANDED

Three parked items from the audit, closed together.

### Locale

`org.locale` is live: it reaches every agent shell and every media processor as `LANG`,
over the harness's own inherited value (`main.ts` issues it into the ground's env;
`processors.ts` sets it on the spawn). Linux draws no line between a locale and a
language, and neither does the catalog: the shipped transcriber takes the language half of
`LANG` for qwen-asr's language name. No `MU_`-prefixed variable is issued anywhere: the
environment carries only secrets, pointers, and facts under the names programs already
read. `config.jsonc` here now says `es_AR.UTF-8` — the bare `es_AR` is not an installed
locale name, and glibc falls back to C silently.

### cwd

The exec plane is split: one GROUND per agent (`installExecGround` — the workspace, the
PATH cascade, the uid, prepared once) and one SHELL per session on it (`ExecGround.shell()`
— its own sticky cwd and job set). Main opens a session's shell on first contact and reaps
every shell at teardown. The truncation spill lives at `{workspace}/.out/` whatever
directory the shell stands in. A door client's `tail` carries the directory it attached
from (`liquen repl` and `liquen cli` send `Deno.cwd()`); the door hands it to THAT session's shell
(`DoorAgent.stand(session, path)`) before the tail opens, and the hang-up returns every
shell the client placed to the workspace. `stand` tries the place first — a bash spawn
there, as the agent's uid — so a directory the agent cannot enter refuses the attach:
`liquen repl` and `liquen cli` exit with the place named and nothing is written. A cwd lost AFTER
the placement — removed under the shell — fails the spawn once with the place named, and
the next call starts from the workspace, so the shell never wedges on a directory `cd`
cannot leave because bash never starts.

### Cancel

The REPL's `/cancel` is the door's `control` verb: a `control` row in the session's room,
the principal's half like a message (stamped, no `turn_id`), kind in the payload, the word
as text. It is transparent in render (a run flows across it, nothing draws) and never
wakes. xi arms an `AbortController` as it takes the lease and hands it to main through the
new `interrupt` port; main's raw tail fires it when a `control` row lands in that session's
room. A think passes the signal down `nu → mu → transport` (a fourth transport parameter,
metered forwarded; the Anthropic stream takes it as its request `signal`), the request is
aborted and the step is not retried. An act passes it to every tool in the batch — bash
already killed its process group on it — and the cut results carry `cancelled: true`. Both
close the turn on the harness's own `control` row (`cancelled` in `render.ts`: unstamped,
`payload.control: "cancelled"`, text "cancelled by your principal — the turn stopped here"),
so `decide` idles until the next input. It is not an error row because nothing failed: the
REPL paints it dim, the CLI does not count it as failure, and the model reads it as a
`[system]` line without the `error:` prefix. A cancel that
lands while the window is being read still closes that turn. Ingest reclassification of a
principal's "stop"/"cancel" on a chat surface stays open: the door is the only producer.

### The bench runs `liquen cli` (2026-09-08) — LANDED

`bench/tbench`'s Harbor adapter runs the harness a resident org runs. It uploads the
host's `deno` and this checkout's `src/`, scaffolds the org with `liquen init` under
`/installed-agent/org` (the container's user is the one agent; `-m` sets the catalog's
model, `MU_EFFORT` its effort, `maxTokens` 32k so a maxed turn fits Harbor's 900s wall),
and a trial is one `liquen cli --session task --timeout 840` in the task's working directory.
stdout, stderr and the org's `data/log` are copied beside the trial for audits. Harbor is
0.22 (`--agent <module:Class>` replaced `--agent-import-path`); the dataset id is
`terminal-bench/terminal-bench-2-1`.

**`--dir <org>` names the org.** Every entry point that locates the org accepts it, from
anywhere on disk; without it `findRoot` walks up from cwd. The agent stands where the
client attached from (a task's workdir, a repo) while the org lives elsewhere — a
per-invocation choice, so a flag, never a variable.

Verified live from a directory outside the org: real key → the agent ran `pwd` in the
attach directory, the closing on stdout, exit 0. Open: the egress proxy is the org's only
egress (`HTTPS_PROXY` + `SSL_CERT_FILE` trusting the liquen CA alone), and a task's tool that
honors neither — pip, python `requests`, node without `NODE_EXTRA_CA_CERTS` — fails TLS
verification inside the trial; the first batch measures how often that costs a task.

### The dispatch sweeper — a failed send is offered again as a state move (2026-09-08) — LANDED

The harness-led half of retry (item 10's remainder). A dispatcher still posts what it is
offered and stamps what the wire answered; the retry is `store/sweep.ts`, one UPDATE on
main's tick: a `failed` row of the dispatcher's own (`message`, ours, no `external_id`)
with a transient class (`error_code` absent · 429 · 5xx) whose `failed_at` has waited its
rung out goes back to `queued` — `queued_at` now, `attempts` + 1 — and the log's update
stream hands it to the dispatcher as one more offer. The ladder is a constant beside nu's
(`RETRY_BACKOFF_MS`: 1m · 5m · 15m · 1h · 4h · 24h) and its length is the ceiling: a row
that spent every rung stays `failed`, and the `status="failed"` mark on the window is the
agent's.

An offer is a `queued` row, and the row is where an offer waits: the store stamps an
agent's message bound for a wire `queued` at insert, and a dispatcher opens by reading its
service's `queued` rows (`read({state})`, the expression index on `state`) before it
listens. A send made while the connector was mid-restart, or a re-offer made during an
outage, is taken when the process next opens — the dispatcher holds no cursor and the
sweeper repeats nothing. The same lifecycle serves as the position the harness itself
derives from rows (the lease, the consumed horizon): one write, the `dispatched` stamp,
and nothing beside the row to fall out of step with it.

What had to move for that: the tail grew a second, opt-in cursor (`subscribe({updates})`,
`(updated_at, id)` over rows with `updated_at > created_at`), so an UPDATE can reach the
one consumer that wants it while a mind's subscription stays appends-only; the lifecycle
vocabulary became one name per timestamp (`queued` · `dispatched` · `failed` · `delivered`
· `read` · `deleted`, each with its `_at`), and the dispatcher now writes `dispatched`
where before only failure had a state — which is also what `isOutbound` reads, so a
re-delivered row on the wire (a reaction, no artifact of its own) never re-posts. A
classless failure writes `error_code: null` so the json_patch removes the class the last
failure carried. Each dispatcher process posts an offer (row + `queued_at`) once, however
often it sees it — the stream and the opening read can hand over the same row.

Verified with the store's own clock in the tests (`store/sweep.test.ts`): the rungs, the
ceiling, the class filter, the external-id exclusion, an offer standing in the row for a
dispatcher that opens after it, and a mind's subscription seeing none of it. Open: the
agent-led half — a final `failed` stamp reaching the mind as a wake — stays deferred; the
stream it needs now exists.

### The trial's record is the org's log, and the log speaks ATIF (2026-09-08) — LANDED

The adapter scaffolds the org inside the trial's mounted logs directory, so the log is on
the host from its first row and a Harbor kill loses nothing; `liquen cli` runs with no
timeout — the task's agent timeout is the wall — and the catalog's output cap stands. The
run waits out the raised daemon's linger so the database is checkpointed before the host
reads it. After the run the adapter reads the log and writes `trajectory.json` beside it
in ATIF (one user step, one agent step per turn with its text, thinking, tool calls,
results and spend from the usage table, a system step per error row), built with Harbor's
own models so it validates as written; Harbor's token totals come from the same numbers.
Verified live on regex-log (terminal-bench 2.1): reward 1.0, seven steps, totals in
`result.json`, an empty error file.

The leaderboard target is `terminal-bench/terminal-bench@4.0.0`: 66 tasks, an 8-hour
agent timeout each, three needing an H100, `-k 5` minimum, `--upload --public`, then the
maintainers attach the job to the board. Open: every agent shell is issued `HTTPS_PROXY`
and `SSL_CERT_FILE` trusting the liquen CA alone, and the proxy terminates every tunnel's
TLS, so a client that verifies against its own bundle (pip, python `requests`, npm) fails
inside a trial; the sound shape is to terminate only the hosts a grant fronts, tunnel the
rest blind, and hand shells the system bundle plus the liquen CA.

### The proxy terminates what a grant fronts, and tunnels the rest (2026-09-08) — LANDED

The bench surfaced the cost of terminating every tunnel: a client that verifies against
its own roots — pip, python `requests`, npm — was handed the liquen leaf for every host and
refused it, so a task's first `pip install` failed before the model had acted. Now the
proxy terminates only the authorities a fronted grant binds (`ProxyDeps.terminates`, main
derives it from the vault's `extra.env` rows and their `extra.hosts`) and bridges every
other tunnel blind to the origin, audited as the CONNECT it is. User space is handed a
trust file the system's roots followed by the liquen CA, written at boot to
`data/system/ca-bundle.pem`, under `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` and `PIP_CERT`
(`NODE_EXTRA_CA_CERTS` gets the CA alone, node adding to its own roots). A grant that
declares no hosts still binds every authority and every tunnel terminates, as before.
What changed hands: a tool that ignores `HTTPS_PROXY` now reaches the world unaudited,
where before it could not complete a handshake; it never held a credential either way.

### A search hit is the rendered line, and the page says when it was cut (2026-09-08) — LANDED

An agent asked to settle a trip's expenses found the group's receipts in the window as
`<image>` markers and, in a `search` result, as empty strings: a hit carried its text parts
only, so a bare photo had nothing to show and a caption came back without its picture. The
agent guessed money words for two turns, then opened the store with `sqlite3` to find the
files. Now a hit's `text` is render's `bodyOf` — the words, one marker per attachment with
the `path` bash takes, one element per data part — so a message reads the same in a result
as in the window, and a search on a caption or a filename (both already in the text column)
lands on the file. The page grew a `limit` (default `SEARCH_LIMIT`, 50, the bash-caps
shape: a default the model overrides) and reads one row past it, so `more.before` — the
oldest hit's moment, what the next call passes as `before` — stands only when older
matches were cut; a full page is never mistaken for the whole. The tool's description says
that no filter is required: `in` with a time bound reads a stretch of a conversation.
The store stays readable from the exec user's shell in a local deployment — accepted there;
a container is the boundary, and the shelf plus the workspace are what it mounts, not
`data/` whole.

### `liquen init` scaffolds, `liquen agent` declares (2026-09-08) — LANDED

Init writes the org and nothing about who works in it: the catalog with an empty roster,
the scaffold, the machine's clock. Each agent is its own declaration — `liquen agent <name>
[--name] [--email] [--phone]` (`src/agent.ts`, `declareAgent`) puts `agents.<name>` at the
head of the roster block with every identity handle in view, the flags' values where they
were given and null elsewhere, refusing a name the roster already holds and one the grammar
would refuse, before it writes. The two doors that add to the file share one surgical edit
(`declareIn`): the member's own lines inside the existing block, a comma only when a member
already follows, the result parsed before it lands. The bench adapter runs both steps;
`attach` points a missing agent at the command.

### Many principals, one mind: org agents (2026-09-09) — LANDED

An agent's principals are whoever may steer it through its mind, and the window they
produce is the one it reads today: `<principal name>` lines in one thread, the name the
only mark of who spoke. The door has this already — the socket proves the speaker may,
`sender` says which principal — so the work is the connector side, and the mirror is the
piece that takes it (DESIGN §4). Settled:

- **No new mark in the catalog.** `identity` stays one object: the agent's own name and
  the handles of the account it acts as. Ownership is the connection row — `agent_id` a
  member's, null the org's — and the agent behind a connection is the roster entry whose
  handle is the connection's address. A member's account makes an alter-ego, steered by its
  owner; an org account a handle claims makes an org agent, steered by the whole roster,
  since the org connection is every agent's to read already. `principals`, roster
  usernames, replaces the derivation with the whole list — one entry ties a member to an
  agent not their own, `[]` says nobody steers. Four shapes, all unix users: 1:1 (identity
  alone), 1:n (identity + `principals`), 1:0 (`principals: []`), 0:1 (`mind: false` — a
  member with identity and handles and no agent of their own, so no session ever runs).
- **Mind surfaces are DMs.** Self-talk on the account (as today) and each principal's DM
  with the agent's own number or bot — N surfaces of one mind, no membership tracked, no
  wire admin able to seat a stranger. Nothing with a third party does: groups and channels
  are room-defined, and a Slack mpim, member-defined and qualifying on paper, is served as
  a room too. They stay world conversations, principals included. Rejected on WhatsApp: the self-chat as a shared
  surface (no sender, so no way to tell principals apart — an org overloading one number
  across many phones is the 1:1 duality, not this) and a group as the mind.
- **Ownership caps authority; steering lends nothing.** An org agent acts as the org and
  as nobody, however many steer it; a member who wants it to speak as them is asking for
  their own alter-ego's leg (§8).
- **The alias hides from every agent**, not only its own: a principal's line is stamped
  with their agent id and reads as steering anywhere, so a member's DM with an org agent
  left visible on the org connection would wake that member's alter-ego on it.
- **`from` is the wire's word; who among us is a mark.** A world line's `from` is the
  sender's name as the service shows it (address when it shows none, the account's roster
  name when the account itself spoke) — external conversations look as they look. Three
  attributes say who is one of us: `self` (this agent's voice), `principal` (a principal
  of this agent), `agent` (any other roster member, human or alter-ego without
  distinction). The mark's value is the roster's word for the person — `identity.name`,
  else the username, the same string `<principal name>` wears — elided when it equals
  `from`. The `self (you)` / `self (principal)` labels and the display-name collision
  rule go with it: a name can forge a label, never an attribute.

Built: `principals` and `mind` in the catalog (`liquen agent --principal … --no-mind`) and
the registry (`name`, `principals`, `runs`; schema v7); `store/roster.ts` derives who
steers and the DM aliases off the registry and the connections map, and the log serves
both live (`principalsOf`, `aliases`); render reads `<principal name>` and the three
marks off a `Roster` xi hands nu; the policy hides every alias from every agent; the
mirror signs a copy with the binding's principal and tags fan-out `[<name> via
<surface>]`; the send refusal covers every principal's handles and, from the mind, their
names; the WhatsApp ingest classifies a declared phone with or without a grant, and
`connect:whatsapp --org` pairs a number nobody owns (ownerless, credentialed on the
bridge session). Slack: a member is known by the email on their Slack profile
(`users.info`, one call per user shared with the name directory, the `users:read.email`
scope added to both scope lists and to this deployment's file), a member's DM with the bot
is recorded on the bot's row at first sight (`extra.dms`), and the bot paste takes
`--agent <name>` to say which agent speaks through it (`extra.agent`), the one account
with no handle a human could declare. The hosted OAuth install writes no `extra.agent`:
an org agent on Slack is declared at the paste door.

### The package and the org part ways (2026-09-09) — LANDED

`@liquen/liquen` is the repo (`matiasbattocchia/liquen`): `src/`, the docs, the scaffold.
An org is a folder the package's `init` makes — `config.jsonc`, `data/`, `.env`, its own
`connectors/` and `processors/`, and a `deno.jsonc` that names the package and whose
tasks run it (`deno task start`, `cli`, `repl`, `agent`, `connect`, `status`, the OAuth
doors); the Dockerfile caches the package with `deno install` and the entrypoint execs
`deno task start`. The org's own connectors import `@liquen/liquen/connector`; the front
door and the roster find them under the org root. A checkout stands in for the registry
through Deno's `links` (`"links": ["../liquen"]`): the package's own import map resolves
its bare imports wherever the org runs it from, and a child spawned by file path into
the checkout resolves the same way, so `start`, `connect` and the REPL's raised daemon
need no knowledge of which side they run from. The github connector ships with the
package (`src/connect/github/`). The behavior bench and the Terminal-Bench adapter live
in the org that runs them (`bench/`), importing the package; the adapter uploads the
linked checkout and stamps its commit. What is published is `src/` less tests, plus the
seed docs and the README.

Run off the registry, the package is URLs, not files, and everything that once located a
sibling by path is addressed through `import.meta.url` and laid on disk only where a file
is required: the connect doors and each shipped connection's `run.ts` run by URL (shipped
is a name, not a stat); the seed templates and the proxy CA are fetched and written under
`data/system/`; the `aread`/`awrite`/`aedit` shims are laid under `data/system/bin` on
every boot, each running `bin/afs.ts` by the package's own URL, so the tool answers for
the version that booted. An agent runs as its own uid, whose Deno cache is not the
harness's and whose network is the egress proxy, which does not front the registry — so a
shim reads the harness's cache (`DENO_DIR` pinned in the shim line, `--cached-only`) and
every boot warms it with `deno cache` of the module by its URL. A module the harness loaded
through the `jsr:` specifier is not what `deno run <https-url>` looks for in the cache,
so the warm is by URL, not implied by the package's own load; `deno install` alone does
not cache it either. A read-only cache serves the run, emit included. The container's
Dockerfile puts the cache at `/deno-dir`, readable by every uid; the shim module joins it at
first boot, a fetch the harness (root, with the network) makes.

### The proxy spoke gzip over plaintext (2026-09-11) — LANDED

An agent asked `gws` for the day's calendar and got
`error[discovery]: EOF while parsing a string`, at a different offset each run. The
discovery document Google serves is 169,810 bytes; what reached the tool was 23,239 — a
valid PREFIX of the JSON, which is the signature of a reader stopping early rather than of
corruption.

**Cause:** `fetch` negotiates compression with the origin and hands back a DECODED body,
but the headers it exposes still describe the ENCODED entity — `content-encoding: gzip`
over bytes that are no longer gzip, and `content-length` counting the compressed ones
(22,828 against a 169,810-byte body, measured). `proxyRequest` copied every non-hop-by-hop
header onto the decoded body, so every client through the proxy truncated at the compressed
length. Nothing in the org had pulled a large response through the proxy until now: a small
one fits inside the reader's own buffering, and the mismatch never shows.

**Fix:** the proxy speaks IDENTITY to its client. The request's own `accept-encoding` is
dropped on the way out, so `fetch` asks for what it can decode rather than for the client's
terms; `content-encoding` and `content-length` are dropped on the way back, and the runtime
frames the stream. The hop is loopback, where a compressed body buys nothing. Verified
against the live origin: 169,810 bytes through the proxy, semantically identical to a
direct fetch.

**The blast radius was outside the org.** `gws` caches discovery documents under the
user's own `~/.config/gws/`, so the truncated ones broke the tool for the human too, not
just for the agent. Both were deleted; they refetch.

### The two attach clients were never under the rule (2026-09-11) — LANDED

`liquen repl --help` answered `no agent "--help" in config.jsonc`, printed as a stack
trace. Three faults in one line, and the audit found the shape of each.

**`repl.ts` and `cli.ts` ran no `entry`.** Every other entry point wraps its body; these
two were plain top-level scripts, so a refusal printed frames and exited 1 — the same gap
`run.ts` had. Both now run inside `entry`, which also installs the listeners that catch a
rejection from the attached session, not just the boot.

**Neither answered `--help`.** `helpFlag` existed and only the connect doors called it.
Both now carry a `USAGE` and answer it on stdout, exit 0 — as does `liquen agent`, which
the roster's own error message points people at.

**A flag was taken as an agent name.** The REPL passed `args[0]` straight to
`resolveAgent`, so any mistyped flag was looked up in the roster and reported as a missing
agent, sending the reader to the wrong file. A leading `-` is now a usage error naming the
flag, and the missing-agent sentence points at `--help`.

### Errors: what the program modeled is a sentence, what the runtime raised is a fault (2026-09-11) — LANDED

**What was wrong:** `entry`'s rule read "a plain `Error` is a refusal, anything else a
fault" — and the proxy was too narrow in both directions. Too narrow one way: three
classes this program models as expected conditions (`DispatchError`, `LeaseLost`,
`SyncTokenGone`) would print frames if they ever reached an entry point, because their
constructor is not `Error`. Too narrow the other way: a bridge that is not there is a
`TypeError` from `fetch`, so the whatsapp door printed a stack for the most ordinary
failure a door has.

**What changed:** the rule is now about WHO raised it. The runtime's own classes —
`TypeError`, `RangeError` and their siblings, `DOMException`, every `Deno.errors.*` — are
faults: nobody in this program chose them to say something, so the frames are the message.
Any other `Error` — plain or subclassed — was modeled by someone, and prints as its
sentence. And the one seam where a runtime error carries an expected fact is translated
there: `timedFetch` (`connect/http.ts`) says `cannot reach <host> — <cause>` and `no
answer from <host> within <bound>` as plain errors, so every door and dispatcher gets the
line for free. `withTimeout` stays the primitive and keeps its TimeoutError.

### The doors ask whether anyone is home (2026-09-11) — LANDED

**What was wrong:** a door would take a grant into an org that was not running. A granted
service delivers from that second on — the bridge posts the phone's history within seconds
of a pairing, an installed Slack app was already sending — and a delivery that finds no
listener is dropped by everyone; WhatsApp's history is sent once. So the connects that
cannot be re-run had no precondition. And the fix has a trap: `liquen start` runs a
connector only once `connections.<name>` is declared, and the door declared it only after
the grant — so "start first" on a fresh org could never be satisfied.

**What changed:** `requireIngest` (`connect/declare.ts`), the door's FIRST step for
whatsapp, slack and github: declare the connection if the file does not (running the door
is the decision), then probe the connector's own port — a connect to loopback (`ingestUp`,
`connect/serve.ts`), the mirror of `serveIngest`. Nobody there ⇒ the sentence, then a
bounded wait (`INGEST_WAIT_MS`) so `liquen start` in the next terminal lets the same run go
on; still nobody ⇒ refuse. `ingestPort: 0` skips the probe: an OS-picked port is held by
no service. The `app` verbs (a manifest link, an App registration form) land no grant and
are not gated. Google is a poller with a from-now bootstrap and has no ingest to ask for.

**What it deliberately does not check:** whether MAIN is running. The probe is the
connector's port, so an org whose doors are up and whose agents are paused connects fine —
the log takes the rows and the backlog hands them over when the agents come back.

### `mind` is a knob in view, and the section is `organization` (2026-09-11) — LANDED

`agents.<name>.mind: false` was "a person alone" — a roster entry that never had an agent.
It is also, on an entry that has a folder, a PAUSE: the session does not run, the folder
stays, rows keep landing in the log, and the backlog owes them when the knob flips back.
Three things follow. It is an org-wide key like the rest — `organization.agents.mind`,
materialized `true` — and `false` there pauses every agent that does not say otherwise: the
doors stay up, the minds do not. It is WRITTEN on every roster entry (`liquen agent`
writes `mind: true`; `--no-mind` writes `false`), because a switch someone flips is a knob
in view, never a default the file leaves to be looked up. And a paused agent's door still
opens: main installs one for every roster entry, a tail reads the rooms, and an order — a
message, a call, a verdict, a control — is refused with the sentence that says why
(`DoorAgent.paused`); the attach client no longer refuses on its own.

The section that held the org's identity is now `organization`, and its agent defaults
`organization.agents` — the file reads as the sentences it stands for. The doc scope
`org` is `organization` and its folder `data/org/` is `data/organizations/`, the way the
`agent` scope lives in `agents/`. Existing files
rename the two keys by hand: no compatibility path reads the old ones. The command that
flips the knob is deferred; the file is the path.

### The bridge delivers where the pairing said (2026-09-11) — LANDED

**What was wrong:** the whatsmeow bridge is multi-tenant everywhere but the destination:
`bridge_sessions` files each device under an org, and one global `OPENBSP_URL` said where
every org's traffic went. Two orgs on one sidecar (`~/new` and `~/sole-bot`) could each
declare their own `ingestPort` and only one of them would ever hear a message. All four
bridge→liquen contracts (webhook batch, media upload, session events, the relative
`/m/<signed>` fetch) dial the same base, so inverting one of them to a websocket or a
poll would not have helped; fusing whatsmeow into the connector would have shipped a Go
binary per org.

**What changed:** `bridge_sessions.webhook_url`, set from `POST /sessions` and kept with
the mapping; each `Session` holds the `*OpenBSP` client aimed at it (`at`), and every post
about the session rides that client, including the base a relative `media_url` resolves
against. `OPENBSP_URL` is now the fallback for a pairing that names none, and optional: a
bridge whose sessions all name their receiver needs none, and a pairing that names none on
such a bridge is refused at the door. On liquen's side `liquen connect whatsapp` sends
`webhook_url: ingestUrlOf(cfg)` — `connections.whatsapp.ingestUrl`, null ⇒ localhost on
`ingestPort` (an `ingestPort` of 0 is refused there: the bridge keeps the address).

**The limit, stated:** a session paired before this carries an empty `webhook_url` and
keeps delivering to `OPENBSP_URL`. Re-pair it, or set the column by hand.

### A refusal is not retried, and `run.ts` was never under the rule (2026-09-11) — LANDED

The port collision printed a stack, which the error rule was supposed to have ended. The
rule was fine; it was not reaching the file. `entry` sat on the standalone mains
(`if (import.meta.main) await entry(runIngest)`) and every connector is spawned through
`run.ts`, which was a bare top-level await — so `liquen start` got Deno's
`Uncaught (in promise)` and the frames, and a running connector had no
`unhandledrejection` listener at all. All four `run.ts` are wrapped now, and
`whatsapp/ingest.ts`'s own main, which was the last one still unwrapped.

Then the supervisor kept retrying it, every 60s, forever. A refusal is a decision about the
world as it is — a port already held, a key the file got wrong — and a second run reads the
same world, so `entry` now exits `REFUSAL` (2) for a plain Error and 1 for everything else;
`report` returns the code it chose rather than printing and leaving the choice to the
caller. `comesBack(status)` is the supervisor's whole rule: a fault, a signal or an
unasked-for clean exit all come back, a refusal stays down, and a signalled child is never a
refusal whatever code it reports, because that code is the killer's. The org runs on with
whatever is left; when nothing is left and someone meant it, `liquen start` refuses too,
naming who gave up.

### The door picks the port, because it is the only moment anyone can (2026-09-10) — LANDED

A second org on one machine took the first one's whatsapp ingest port, and said so in a
restart loop: `port 8793 in use — another org running? set connections.whatsapp.ingestPort`,
every two seconds, doubling. The message names the exact knob and is still the wrong place
to learn it — boot has no human at the terminal and no file open.

`declared` takes the connector's SPEC now instead of its name, and before writing the
subsection it binds every knob the catalog validates with `checkPort`. A default that is
free stays unwritten, so the subsection is still empty and the connector's default still
rules; a default that is taken is stepped over and the free one is declared, out loud, on
the same line that says the connection landed. `checkPort` is the whole declaration — a new
connector gets this by writing its spec.

The bind is the honest test: a port is held by a RUNNING process, not by a config file, so
a sibling org that is merely installed does not move this one. Two orgs installed and never
run together will still collide at the boot that runs them both — and that is when the old
message, which is still there, is the right one.

### The door that declares lays the file (2026-09-10) — LANDED

Every seeded doc waited for the first boot, so the one thing a person does between
declaring an agent and running it — write who it is — had nowhere to happen. `liquen agent
laura` answered with a line about what `liquen start` would eventually give her.

The cascade is cut along the doors now: `seedOrg` (`system/`, `org/`) is `liquen init`'s,
`seedAgent` (the home itself, `instructions/agent.md`, one memory) is `liquen agent`'s, and
boot calls both for whatever is missing — a roster entry typed into `config.jsonc` by hand
still gets its home. `--no-mind` seeds nothing, which also fixes a contradiction boot
carried: `compileRoster` made no folder for a person alone, and the seeding loop right after
made one anyway, with a persona in it.

Seeding three times a day made the old if-absent unit wrong. Per FILE, a deployment that
deleted `org/instructions/organization.md` got it back at the next boot, forever. The unit
is the FOLDER now: an absent doc is an answer, and a folder that exists is the org's — its
edits and its deletions alike. A folder two templates share is decided once, before either
is written, so the pair still lands together on a first pass. What it costs is a template
added to a folder live orgs already have: it reaches new orgs and new agents only, and
deleting the folder is how an org asks for the set again.

### A door knows what the console is about to ask (2026-09-10) — LANDED

Both app doors sent a person to a vendor form and then asked for what came back, saying
nothing about the fields the form itself asks for — and those fields have answers only the
org knows. Google's console asks for the authorized redirect URIs while the client is being
created, and the only URI a sign-in from that terminal can return to is the localhost
callback the account door serves, on `connections.google.oauthPort`. The door printed it
afterwards, at the account door, when the client already existed and the sign-in was already
failing with `redirect_uri_mismatch`. It prints it first now, read from the org's own knob.

GitHub's form takes URL parameters, so the github app door prints a link that fills it: the
name, the two permissions a commenter needs, and the events — `connections.github.events`,
so what the App subscribes to and what the ingest maps are the one list, the way slack's
manifest link already worked. Four fields no link can carry are named instead of assumed:
the webhook secret (offered as fresh hex, and stored only if the person says the form holds
it — a secret in the vault that the App does not have makes the ingest refuse every
delivery), the webhook URL (only for an org the internet can reach; `gh webhook forward`
otherwise), Enable Device Flow, and the private key button.

### The github doors take the setup they are given (2026-09-10) — LANDED

The connector assumed the fullest configuration and refused the rest. The bot door demanded
exactly one App in the vault and had no way to name a second; the user door's route was
decided by silence; and an org with no App at all — the shape where a machine user's token
is the org's hands — could not be expressed, because the only writer of `github:org` was the
installation. The `--help` named none of it.

The identity doors now separate WHAT is being connected from WHOSE it is, google's shape.
`pickGithubApp` replaces the one-app rule with `--app <app_id>`, and the bot door takes both
choices it can face: which App, and which installation. The user door takes `--org`, so one
route — device flow or paste — writes either an agent's owned leg or the org's ownerless
anchor, and the org's row is byte-for-byte what the installation route writes, so neither
dispatch nor the proxy can tell them apart. `bot` keeps its one route, the installation,
because that is the thing a paste cannot be.

`githubNext` reads the vault and says what is still owed, as slack's has. The App is one
row carrying three separable purchases — the key that mints the org's token, the secret the
ingest verifies deliveries with, the client that signs a person in — and an org may stop at
any of them, so each unbought part is named with what it would buy rather than treated as an
error.

One silent failure went with it. GitHub asks for no client secret when refreshing a token
the device flow minted, but the broker required one, so an App registered with a client id
and no secret signed people in and then dropped every grant at its first re-issue, eight
hours later. The secret now rides only when the vault holds one.

### A refusal is a sentence, a bug is a stack (2026-09-10) — LANDED

Every entry point ran its own error handling, and no two agreed. Twelve wrapped their body
in a try that printed `err.message`; seven printed nothing of their own, so a bad
`config.jsonc` under `liquen start` reached the operator as Deno's `Uncaught (in promise)`
above a frame in a jsr.io URL. Worse, where the catch existed it flattened everything: a
`TypeError` in a door lost its stack and arrived as a bare sentence with nowhere to look.

`src/entry.ts` holds the rule now, and every entry point runs its body through `entry`.
A plain `Error` prints as its message alone; every other throwable prints its stack. The
type IS the classification, so no throw site changed and none has to: the codebase throws
`new Error` 156 times and a built-in subclass never, because a sentence written for a
person is exactly what a refusal already was. `report` is the same rule as a function, for
the two places that end differently — `liquen`'s and `liquen connect`'s "not here" exit 2,
and `afs`, which answers its shim with a code rather than exiting.

The rule reaches past the body. `entry` listens for a rejected promise nobody awaited and
for a throw from a callback, so a daemon whose boot succeeded and whose serving later fails
reads the same way its boot would have. What a body prints and exits on its own terms —
a usage line, a missing app, `--help` — is untouched: only what THROWS meets the rule.

Open: `connect/whatsapp/ingest.ts` is the one entry point still on the old line.

### An OAuth server is a door's, not the operator's (2026-09-09) — LANDED

The OAuth handlers (`connect/slack/oauth.ts`, `connect/google/oauth.ts`) are served by a
door for the length of one sign-in — `liquen connect google account` on localhost — and
by nothing standing: no `oauth:*` task, no export, no port the operator fronts with a
tunnel. The app row keeps its public redirect URI (`extra.redirect_uri`, pasted with the
client): it is what the OAuth client has registered, and any sign-in served for a member
elsewhere must land there. Open: that member still has no way in. The shape is a connect
tool a connector exposes, which spins the handler up, hands the member a link over the
channel the agent already holds, and stops after the callback — the account door's
one-shot, addressed from the org's side, reachable at the app's redirect URI for the
seconds it lives. Slack's twin of the account door does not exist yet; the paste door
serves the developer's own leg.

Still open: vibes runs on Bun, which resolves neither `@std/*` nor `node:sqlite`, so its
`@mu/*` path mapping onto the checkout serves the type checker; `attach.ts` and
`describe.ts` cannot load there at runtime.

### A note whose words are on the way is sealed (2026-09-09) — LANDED

Two voice notes in the principal's self chat each cost two wakes and a wrong reply: the
raw audio woke the mind (a line in the mind alias is the summons), the model tried to open
the file with `aread` — the bash spec says that is how an image or PDF is seen, and
nothing said a transcript was coming — failed, answered "no pude leer", and the transcript
landed twenty seconds later as a second wake. Now attention treats such a note as
**sealed**: with a processor configured for its kind (`Wake.processors`, funneled from the
catalog's `processors` section) and the processor's deadline unspent, it is not news; the
transcript is, and wakes with the note's own attention. The deadline is the transcriber's
own timeout (`PROCESSOR_TIMEOUT_MS`), so a note that arrived while the daemon was down, or
that the processor gave up on, is news as it stands ten minutes later. The system prompt's
env block gains a `processors:` line naming the kinds and saying the words follow on their
own, so the model has a reason to wait. The mirror's copy of a note is matched to its words
by row (`ref_id`) as well as by wire id, since the copy's wire id is its own.

Seen in the same window, not fixed here: a group message landed one second after it was
sent as "…el domingo@" — 43 bytes, no hidden characters, no mention in its payload — while
the phone's export of the same chat shows "…el domingo @Cometa ?", and the principal's
later forward carried "@5492615550186" with a mentions entry. Nothing on the way cuts
text: the bridge's mention rewrite and markdown pass return that string verbatim in a
probe, mu's ingest only renames tokens, and the store keeps bytes. What fits is a message
sent as "domingo@" and edited seconds later, since an export renders an edited message
by its final text — and **no WhatsApp edit has ever reached the log**, against 40 revokes,
36 of them from LID groups through the same protocol-message branch of the bridge. The
bridge's inbound edit code reads right offline and has no test; whether whatsmeow hands
it the edit, or the branch returns on empty text, only a live edit will show. The
checkpoint then recorded "asado en casa de Matías" as fact, and every later turn inherited
it. The compaction instruction is the other lever: it lists threads and commitments
without asking whose, so an open question in any chat reads as the principal's.

### The checkpoint is a call like any other (2026-09-10) — LANDED

A checkpoint whose model call failed returned null and fell through to a think over the
window it had just failed to cover: no retry, no record, no line on any surface. It bought
a second call on the next wake, and the one after, for as long as the reason stood — the
invisible kind of failure, since nothing anywhere said an attempt had been made. Now nu
hands compaction a **step-caller** rather than the transport, so the checkpoint takes the
turn's own ladder (`RETRY_DELAYS_MS`, cut short the moment a cancel lands) and what
outlasts it is an error event like the other two: unstamped, so the turn ends there and
the next input retries. One call, one retry policy, one failure shape.

Along the same seam the call says what it is for. `CallMeta.kind` rides beside `turn_id`
to the metered transport, and `usage` gains a `kind` column (schema 8) — the 52-second
compaction that had to be identified from the shape of its numbers, 14,763 in and 5,032
out with zero cache, is now `WHERE kind = 'checkpoint'`.

And it streams. `Delta` gains a `checkpoint` kind beside `text` and `thinking`, and nu
wraps the emit it passes down so the record's own words arrive named. The door already
fans every delta to every tailer, so what changed is that the words exist at all: paint
puts a head line before the dim text and one closing line on the `summary` event, so a
surface that keeps the machine's inner text folded still sees that the window was
checkpointed. Which display is right is the client's call, and the client can only make it
if it gets everything.

Read from the SDK's own vocabulary and taken as confirmation rather than as code:
`compaction_delta` sits beside the text and thinking deltas, and their compaction block is
part of the conversation rather than an out-of-band event — both choices mu had already
made. Left alone deliberately: `inputJson` and `contentBlock` would let a surface show a
tool call while it is still being written, which means emitting a use before the turn's
batch commits, across publish-and-release; `abort` needs nothing, since the SDK routes a
cancel to its own listener rather than to `error` and `cancelled` is already the log's
word for it.

### Presence: the mind says what it is doing (2026-09-11) — LANDED

The motive was concrete: the harness looked stuck a couple of times, and from the other side
of a chat a mind that has been thinking for forty seconds and a mind that is wedged are the
same silence. So a `thinking` delta becomes `[thinking...]` and a `checkpoint` delta becomes
`[compacting...]`. WhatsApp has no ephemeral text, so these are real messages that stay in
the chat — the accepted price of saying more than a typing bubble can.

It went through three shapes in one sitting, and the third is the one that is right.

The first sent them out of band. A socket beside the log (`stream.sock`) carried the turn's
edges and **what the turn was about** — the unanswered conversations translated out of
session terms into `{service, connection, conversation, since}` — to the org's other
processes, and the connector watched it and posted with its own client. That ran into the
echo. The bridge deliberately posts everything
it sends back as a webhook, and Slack does the same; a poke has no committed row to dedupe
against, so it would land as a fresh event stamped with the agent's own id — waking nothing,
and doing something worse: rendering in the next window as the agent's own prior words,
teaching it to say `[thinking...]` itself. Stopping that needs a rule at every ingest door,
and every version of the rule is unhappy. Remembering the id of each line sent needs memory
in every connector, and the memory is gone exactly when it is needed, after a crash between
the send and the echo. Recognizing the line by what it SAYS needs none — but N connectors
carrying a copy of one rule is N chances to drift.

The third shape removes the question instead of answering it: **presence is an event**. An
`extra.delta` row, published by main beside the mirror, carried by whatever dispatcher
already serves that surface. The echo merges into the committed row by `external_id` exactly
as every other echo does. No door filter anywhere, no vocabulary to reserve, no socket, no
client — a connector does nothing at all to get presence, including a connector that is a
serverless function, which is the argument that settled it.

What keeps the words out of the mind is one flag in one predicate. `extra.delta` joins
`silenced()` — the family `backfill`/`muted`/`archived` already named — so the row wakes
nothing, renders nowhere, is not news, is not mirrored, is not processed, all from one edit.
Two places part company with the rest of the family, and both follow from the row being
transport rather than history: `search` skips it (the mind never said it, so there is nothing
to find), and the sweeper never re-offers it. That last one is the sharpest thing the
comparison turned up: a durable queue exists to deliver LATER, and a `[thinking...]`
delivered an hour late is worse than one never delivered. Ephemera fails once, quietly.

Where a line goes was the other correction, and the mirror had already answered it: the
agent's live alias bindings, for the MIND session only. Deltas are the mind's, so they go
where mind events go. That dissolved the question that started as "do groups get these too?"
— a group is not a surface the mind speaks on. Whether one is sent is `about`: only while the
turn's freshest unanswered conversation is inside the minute, read across every service,
because the mind is one, so a line typed on Slack is a reason to say `[thinking...]` on
WhatsApp. A 3am tick says nothing to anybody.

Presence is not a knob. A `connections.whatsapp.presence` entry was written and then taken
back out — this is how the harness behaves, and a switch would only have offered to make it
silent again.

The socket went with the first shape. Once presence was an event it had no consumer, and a
channel nobody reads is a promise the org would have to keep for nothing. What survived it
is the translation: `aboutOf` still names the turn's unanswered conversations in the wire's
terms, because that is what presence reads to know whether anyone is there. A service's
own ephemera — a typing indicator, Slack's `assistant.threads.setStatus` — has no carrier
today; the bridge's typing far side (`server.go`'s `status` op) stands uncalled, and whether
an account that never announces availability can have its chatstate delivered at all is
unverified.

Also fixed here: `aboutOf`'s map key held a raw NUL byte, which parsed fine and made
`src/xi.ts` a binary file to every tool that reads it — `file` called it "data" and grep
refused it (it is an escape now, same value, still text). And the presence test in main
wakes a whatsapp conversation through the ambient ladder, so `asleep()` would decide its
outcome by the hour: pinned with `sleepHours: null`.

### Presence takes the gate's shape (2026-09-11) — LANDED

The row was a message, and a message was the wrong thing for it to be: the mind never said
`[thinking...]`. The question "what else is on the menu?" had one honest answer — nothing
fits, `thinking` least of all, since that type is the model's own reasoning replayed
verbatim into the next prompt — and one precedent that settles it: `permission_request`.

A gate is a typed event in the mind's room, and it reaches a phone only because the mirror
translates it into a message CC tagged `[agent asks]`. The principal's `/y` comes back as a
plain message, and the mind parses the verdict out of the words itself. No typed event ever
touches a wire, in either direction. That is the law presence now obeys: a `delta` event in
the mind, one data part naming the kind; the mirror crosses it as `[agent thinking...]` or
`[agent compacting...]`, the whole line being the tag, exactly the shape every crossing line
opens with.

The type turned out cheaper than the flag, not dearer. Every reader of the mind is already
an allowlist — render's chain has no else, `newsOf` is messages and alarms, `relevant` is a
switch, `search` reads messages — so the event is invisible everywhere with no predicate to
maintain, and `ephemeral()` and its seat in `silenced()` came out. Along the way a fact I had
not made explicit: policy hides alias conversations from every agent, reads and writes
alike, so the old rows' seat in `silenced()` had been belt and braces. The one reader that
genuinely needs a mark is the sweeper, and the mark rides the CC, which is the row it would
otherwise re-offer.

Presence shrank to the two questions that are its own — whether anyone is waiting, and once
per kind per turn — and stopped choosing surfaces. Where a line goes is the mirror's rule,
which is what was asked for two rounds earlier and is now literally true. The cost is a
gate's: one event plus its CCs.

### The registered redirect URI is the door's whole address (2026-09-11) — LANDED

The account door used to build its callback inline from the catalog while the app door
printed the string to register from a second template, and the two had to agree character
for character or Google answered `redirect_uri_mismatch` — 2026-09-01. Now there is one
expression, `localCallback(oauthPort)`, and one address per sign-in: the app row's public
`extra.redirect_uri` when it has one, that loopback URL when it does not. Either way it is
sent verbatim, so what Google matches against its own list is exactly what was registered.
An absent public URI is not a gap to fill — it says the dev never set one up, so the
sign-in is their own. A pasted URI the handler could never answer (no `/callback` suffix) is
refused at paste time rather than after a member has already consented.

One rule, read off that URI's host, covers both audiences and needs no flag. A loopback host
is the dev's own browser, which Google permits in plain http, and it names the port the door
binds because that browser dials the door directly; the command opens it. Any other host is a
member's, so the command prints the link to send and binds `connections.google.oauthPort` for
whatever terminates TLS to forward to. That closes the "member still has no way in" left open
on 2026-09-09: a public app row plus a tunnel or a real host makes the same one-shot door
reachable by the person whose link it is.

The one thing that must NOT follow the dev is the browser launch. The Google link carries
`?agent=` and the door is one-shot, so opening a member's link here would spend that sign-in
on whoever this browser is logged in as, and the grant would land under someone else's name
looking perfectly successful. `doorAddress` is the seam that decides all of it, and it is
pure: `{callback, start, port, loopback}` from the URI plus the configured port.

Open: Slack's twin. Its redirect URLs must be HTTPS with no loopback exception, and its
`/start` asks for bot scopes on every click, so under one shared app every member's sign-in
re-installs the workspace leg.

### The REPL's line is the REPL's own (2026-09-11) — LANDED

The REPL read stdin as a stream of lines, which means the kernel was doing the editing —
and the kernel's editor has no memory and no arrows: pressing ← sent `^[[D` into the
message, and everything said in an earlier REPL was gone the moment it exited. `line.ts`
takes the job: raw mode, `keys()` turning bytes into intents, `edit()` applying one to a
buffer, a ring the arrows walk. The three are pure and separate on purpose — the editor is
proved without a terminal, and the parts that can only be seen on one (wrapping, repaint)
were driven through a pty and read back as a rendered screen.

Owning the line is what let the second thing fall out: the screen owns its bottom rows, so
every transcript write erases the line, prints above it, and draws it back where the cursor
was. A reply streaming in no longer walks over what you are half-way through typing, and
`erase` puts the cursor back mid-row when the transcript stopped mid-row, so a streamed
sentence continues rather than breaking.

Where the past comes from was the real decision. A `.history` file beside the org would
have been zero protocol, but the log already holds every line the principal sent, and a
surface keeping a second copy of that is a second truth. So `tail` grew one field, `recall`,
and its reply carries the last N lines this principal sent to this session — read through
the same scoped port as everything else, which means no new authority and no new verb. The
query is exact rather than heuristic: the input half of a complex is the row with a sender
and no `turn_id` (§3), which is precisely what the door's own `message` op writes. Nothing
about the screen changed — it is still the present, never a replayed transcript.

The consequence worth naming: lines sent from WhatsApp come back under the up arrow too,
because the mirror puts the principal's word in the mind's room and that is the room the
REPL recalls. One mind, several mouths — the ring reflects it for free.

### Slack has two doors, and its served one is Google's twin (2026-09-12) — LANDED

Four verbs (`app`, `bot`, `socket`, `user`) were four trips to the same console for pieces
Slack hands out in one sitting, and the default `user` verb minted a per-member app from a
trimmed manifest — one app per person, when the whole point of an app is that a workspace
installs it once. Meanwhile `createSlackOAuth` was served by nothing: its header called the
link "shared" and the callback promised to auto-register whoever Slack said clicked, through
a `bindPrincipal` that existed only in a test. Slack ids name nobody in the roster, so that
promise could never have been kept.

Now `app` is the sitting: manifest link, then every paste the console shows, each empty to
skip — client, signing secret, app-level token, public redirect URI — and `--bot` / `--user`
add the two tokens the install just issued, with the agent asked beside each token rather
than as flags, because the bot's agent and the dev's own are two different names. There is
no `--socket`: ingest already reads the carrier off the vault, an xapp row is the socket and
a signing secret is HTTP, so a flag would have chosen nothing.

`user` is the served sign-in and mimics Google's exactly. The link carries `?agent=` and is
good for one person; the door mounts the handler with `oneShot`, prints the link, waits, and
reports `slack user U… → <agent>` — the verified id Google cannot give, put to its real use:
letting the dev notice a link that reached the wrong hands. `/start` asks user scopes only,
so a member's sign-in can neither reinstall nor rescope the bot, and the callback lands the
grant through `landSlackUser`, the same function a paste lands through, so a leg looks the
same however it arrived. Slack registers https only with no loopback exception, so this door
works only through the app row's public URI; `slackDoor` refuses a loopback or plain-http one
at paste time, and a `user` on an app with no URI says what to put in front of
`connections.slack.oauthPort`. The dev's own leg on the dev's own machine is `app --user`.

`oneShot` and `doorAddress` moved to `connect/door.ts`, shared by both services. That closes
the Slack twin left open on 2026-09-11.

### Dialling back in: the REPL opens on the room, not on a blank screen (2026-09-14) — LANDED

`recall` landed on 2026-09-11 as a ring for the arrows, and the screen deliberately stayed
the present. Driving it says that was half an answer: you dial into a mind you left two
days ago and the terminal shows a banner and a prompt, as if nothing had happened while you
were gone — and everything that did happen is one query away, in the room you are standing
in.

So the recall widened from the principal's lines to the room's last 25 messages, both halves
of every complex, and the screen paints them before the tail opens on the present. The ring
is now a projection of that same page — the rows the principal did not speak, filtered out
in the surface — so there is still ONE past, asked for once, and 25 is the one constant that
sets both.

The recap is the only place a transcript says who and when. Live it needs neither: the
principal's own line is on screen because they just typed it, and the model's answer streams
in as it is said. A page of history has neither, so each line carries a stamp in the ORG's
clock — the same one the model reads (§5), because a mind and its principal have to agree on
what "yesterday" was — and the name that wrote it. A turn that answered `<|SILENCE|>` draws
nothing here either, which is the same rule as every other reader of the log.

The banner now names the build: `liquen v0.1.23 — mind@laura · claude-sonnet-5 (high)`. The
version comes from `deno.json` itself, imported as JSON, so a release stays the one-line
bump it has always been and no second copy can drift from it. The effort rides beside the
model because they are one decision. The log path left: it answered a question nobody
standing at that prompt was asking.

Found the same day, in the same session: sole-bot's daemon had been up since 0.1.22, and an
old door parses `recall`, does not recognise it, and answers without it. The client asks,
the reply is silently short, and the feature looks unbuilt. Nothing to fix in the code — a
door is allowed not to know a field yet — but it is worth knowing that the failure mode of
a new tail field is "looks like it was never written".

### A second provider, and the request vocabulary it adapts to (2026-09-14) — LANDED

`provider: "google"` runs an agent on Gemini through Google's Interactions API. The seam
was always the transport (`mu` takes the model call as a parameter), but its request
vocabulary — the Anthropic Messages shape `render` emits — had been the only one spoken, so
the first question was whether to lift the seam to a neutral request type or to name that
shape the harness's own. It is the harness's own: `render`, `mu`, `nu` and `xi` are
unchanged, and `transport/steps.ts` translates both ways at the leaf — the request into a
flat timeline of typed steps, the assembled interaction back into the message `mu` parses,
with `stop_reason` and usage in the same words. `transport/` is now a directory: `mod.ts`
picks a transport by the agent's `provider` and holds one client per provider for the
whole process; `anthropic.ts` and `google.ts` are the two edges.

Google has two surfaces. `generateContent` is the stable one and the closer cousin of the
Messages shape; the Interactions API is in beta, warns of breaking changes, and is where new
models and capabilities land. Interactions it is — with `store: false` on every call, since
the log is the only record of a conversation and a server-held `previous_interaction_id`
would be a second one. Its schema is pinned by the SDK version (`@google/genai@2.22.0`,
exact) and confined to `google.ts` and `steps.ts`, so a schema break is a diff in one pure
module with its own tests.

What the wire actually does, learned with a key rather than from the reference:

- A stateless, streamed interaction works (`stream: true` + `store: false`); the docs never
  show the pair together but list nothing against it. `interaction.completed` carries the
  status and usage and no steps, so the transport assembles the steps itself from
  `step.start`/`step.delta`/`step.stop` — a function call's arguments arrive as JSON string
  fragments to concatenate and parse.
- A `function_result` must carry the tool's `name` — the reference calls it optional; the
  server answers `invalid_request` without it. The Messages `tool_result` block has no name,
  so the mapping reads it off the `tool_use` the result answers, earlier in the same request.
- The `thought` step's `signature` is mandatory inside a tool cycle: drop the step, or its
  signature, and the replay is a 400. Its `summary` is the exception, not the rule — the
  common thought step is a signature and nothing else, so a Google `thinking` event usually
  has an empty body and a load-bearing signature. `thinking_summaries: auto` is sent; when a
  summary comes, it streams as the `thinking` delta and is what the body holds.
- The `function_call.id` is the server's (`call_123`), and its result answers by `call_id`.
  This is the one change above the transport: `ToolCall` carries an optional `call_id`,
  `mu` reads it off every `tool_use` block, `nu` stamps it, and `render` replays it as the
  block's id — on both sides of the pair — falling back to the event id for a row without
  one. The Anthropic edge rides the same path, so a Messages tool cycle now replays under
  the ids that API minted rather than re-minted ones; it accepts both. Google, today,
  also accepts a wrong `call_id` (it matched by position or name in the probe) — the handle
  is kept because the documentation says the id is exact, and lenience in a beta is not a
  contract.
- Usage: `total_input_tokens` includes the cached prefix and `total_output_tokens` leaves
  the thought tokens out, each the reverse of the Messages convention, so the mapping
  subtracts and adds respectively; `total_tokens = input + output + thought` confirmed it.
  There is no cache write to report — Interactions has no explicit caching, only implicit.
- Errors arrive two ways: the SDK throws with a numeric HTTP `status` (a 404 for an unknown
  model), and the stream can carry an `error` event whose `code` is a string. The weather
  codes map to their HTTP twins for `retryable`; every other code — and none — reads as the
  request's own fault, so a standing failure never buys a second call in silence.

Two facts the org's config is checked against at boot, never mid-turn: a google agent's
model must be a `gemini-*` name (the provider's list is closed and prefixed; Anthropic's
names are the API's to judge), and its `effort` must be one `thinking_level` can express —
`low`, `medium`, `high`. The catalog's `xhigh` and `max` are refused for a google agent
rather than collapsed. `provider` itself is validated against the known names
(`anthropic`, `google`) where it used to accept any string.

What the wire has no home for, and how each degrades: `cache_control` marks are dropped
(the system blocks join into one `system_instruction` string); a `redacted_thinking` block
is never produced to a Google model, so none is replayed; media by URL becomes a text marker
naming the link, since the API fetches nothing itself; a document inside a tool result
becomes a `<document/>` marker (results take text and images). Server-side tools —
`google_search`, `url_context`, `code_execution` — are not declared: a capability the
permission gate never sees is a side door.

Open, in order:

- **Audio.** Gemini takes audio natively; the rule is decided and not yet built: inline the
  bytes iff the provider accepts the kind and no processor covers it. `inlineable`
  (`store/media.ts`) is the Anthropic modality set hardcoded and becomes provider-derived;
  `env.processors` is already in render. Audio only, reusing `INLINE_CAP`. Gated on a smoke
  with a real WhatsApp voice note: the supported list says OGG *Vorbis*, and voice notes are
  opus in ogg under the same `audio/ogg` label. The per-request budget moves with it —
  Gemini's 20MB is the whole request including the prompt, below `MEDIA_BUDGET` plus a
  window.
- **Rate limits.** The free tier meters `gemini-3.5-flash` at 20 requests per window
  (`too_many_requests`, "retry in 30s"), which a tool cycle's smoke plus a few probes
  exhausts; the SDK retries before nu's ladder does, so a limited call takes tens of
  seconds to fail or pass. Each model is metered on its own — `GEMINI_SMOKE_MODEL` picks
  the one the smoke runs on. `gemini-2.5-flash` is in the documented model table and
  answers `not_found` ("no longer available to new users"); the table lags the service.
- `@google/genai` declares npm build scripts it does not need. With `"nodeModulesDir": "auto"`
  Deno materializes `node_modules/` (ignored by git) on the first run and stays quiet after;
  without it every run warns that the scripts were skipped.

### The org has spoken: a fourth mark, and the account's own name on the wire (2026-09-14) — LANDED

Every one of the clinic's 9,787 own lines in sole-bot's log carried the account's address
and no name, and rendered with no mark at all — or, sender-less, as `principal="Laura"`:
a member invented for a line nobody could attribute. Two causes, two fixes.

**The bridge dropped its own name.** whatsmeow provides it twice over (`evt.Info.PushName`
on an echo, `Client.Store.PushName` always), but one variable in `events.go` fed both the
sender's name and the DM's — so the guard that keeps a peer's chat from being named after
us also threw our own name away, on the live path and in `history.go`'s import alike.
Split: an echo's `SenderName` now comes off the device store (`ownName`: push name, else
the business name), and the DM lookup keeps its empty `live`. Both logs were backfilled
with a one-off `UPDATE` where `sender_address = connection_address` and the name was
empty — the value read out of the bridge's `session.db`, not typed.

**`markOf` invented a member.** Its sender-less fallback assumed `session.agentId`. The
marks now follow one rule (§5): `self` = own voice (`turn_id`); `principal` / `agent` =
the classifier's stamp (`connections.agent_id` or an `identity` handle), a principal by
`principalsOf` — the declared list, else everyone on an org account, else itself;
**`org`** = the account itself is the sender (its own address, or none) and nobody among
us is stamped — an org-wide account has companion devices, and which member held one the
wire never says, so no member is invented. `from` stays the wire's word throughout, which
is why the same account reads `<msg from="Dra. Soledad Acosta" self>` when laura sent it
and `<msg from="Dra. Soledad Acosta" org>` when a phone did.

Checked on the way: GitHub already names our side (`sender.name = login`); Slack resolves
the bot's user id through `users.info` like any other and its dispatcher stamps `sender`
from the send response, so the same shape holds; Google discloses a name and we never ask
for it — `DEFAULT_SCOPES` omits `profile` and `claimsOf` reads only `email`/`sub` (the
Workspace `hd` claim is dropped too). Open, and a consent-screen decision: add `profile`
and record `name`/`hd` on the connection row.

### The REPL reads like a chat: marks, blank lines, markdown (2026-09-14) — LANDED

The recap named every line (`14 Sep 8:16 laura`) in a room where who speaks is never in
doubt, and the agent's markdown arrived as asterisks. Now `❯` heads the principal's line —
the screen's own head and the recalled lines alike — and `•` each block of the agent's,
re-marked after a tool line so a reply that paused reads as what it is; a blank line
stands between blocks, live and recalled; every message line is dated, dim, in the org's
clock — a recalled row by its own, a live block by the clock it opens on, the sent line
rewritten with its time as it joins the transcript — so live and recalled read alike. A
rule stands between the transcript and the line, as Claude Code draws one, so the last
`❯` said and the empty one waiting are never confused. A silent turn paints nothing, not
even a line's end: an idle hour of ticks used to leave a column of blank lines under the
last thing said. A sentinel the model appends after words is dropped, not shown.
The agent's text goes through `md.ts`, a streaming formatter for the marks a chat answer
uses — headings, fences, bold, italic, inline code — that holds text from an unclosed
opener until it closes or the line ends, the `<|SILENCE|>` bargain again: a plain
sentence streams untouched, a span appears whole. Tables and links stay as written.

### A linked doc is a doc (2026-09-15) — LANDED

Found by rendering ~/new's system message and reading it: `system/instructions/system.md`
was not in it. The file is there, as a symlink into the repo's seed so a doc can be edited
where it is version-controlled — and `Deno.readDir` describes the LINK, which is neither a
file nor a directory, so the cascade walked straight past it. The matias agent had been
running without the legend (`<conv>`, `<principal>`, `<system>`, `<checkpoint>`) and without
the `<|SILENCE|>` rule since the link was made on 2026-09-09; sole-bot, whose `system.md`
is a copy, was never affected. A cascade is a place: `markdownUnder` now stats a link and
takes the target for what it stands for — a linked file is a doc, a linked folder is
walked, a dangling link is nothing. Silent by nature, which is why it lasted: nothing fails
when a doc is missing, the agent simply knows less.

### A doc is named by the way to it (2026-09-15) — LANDED

The prefix used to name a doc by scope and name — `[agent/instructions/agent]` — and then,
in the index, repeat the whole substrate path so the doc could actually be opened:
`- agent/memories/react-funny — … → aread /home/matias/new/data/agents/matias/memories/react-funny.md`.
Two names for one file, neither of them the one the agent types. Now there is one: the path
from the workspace, which is where the shell stands. `instructions/agent.md` for its own,
`../../organizations/instructions/organization.md` for a scope above, and the index line is
the path and its description, nothing else. The provenance header, the pointer and the
argument to `aread` are the same string. ~/new's index went from 1460 to 1120 chars and says
more. The substrate path stands in when there is no workspace to count from.

### The screen owns the blank line (2026-09-15) — LANDED

Blank lines kept appearing in the REPL that nobody meant. The silent-turn fix took the
worst of it, but the cause was structural and survived: the painter printed its own
newlines — `"\n"` before a tool line, `"\n\n"` between blocks, a `prompt()` that always
wrote one — while only the screen knows what column the cursor is on. Two parts guessing
the same blank line is an empty column, and which sequence of events produced one depended
on the order the tail happened to hand things over in.

Now the painter asks for a shape and the surface prints it. `prompt` closes the row, `gap`
leaves exactly one blank row under what was said, and both write only what is missing:
`tailOf` (line.ts) keeps what the transcript stands as — mid-row, closed, or clear — and
answers what is owed, for the editor, the pipe screen and the CLI's stdout alike. Asking
twice is asking once, so no run of events can grow a column. A tool call made mid-sentence
sits on the row under its words; one that opens a turn stands clear as its own block; the
sent line stands clear too. Verified on a real pty (a gate, a denial, a bash call, three
turns) by replaying the capture through a terminal emulator — reading the capture as BYTES,
since text mode eats the `\r` that every erase is built from.

### A reopened surface reads what happened, not just what was said (2026-09-15) — LANDED

Reported from a live session: the REPL "is omitting agent asks". It was — but only in
history, which is why every live reproduction looked fine. The door's `recall` read
`types: ["message"]` and `recap()` skipped anything that was not a message, so reopening
the REPL rewrote the past as a mind that only ever talked: no `⚙` calls, no outcomes, and
— the part that matters — no approval cards. An approval raised while the surface was
closed was invisible the moment its principal reopened it to look, and `/y` answered
"nothing pending" because the card never reached the pile.

Now the recall carries the classes a surface draws (message, tool_use, tool_result,
permission_request, permission_response, summary, control) and the page paints them the way
the live transcript does, one blank row between blocks, through the same `tailOf` the
screen uses. A card already answered reads as history, dim and without its hint; one still
open is painted live and handed to `onGate`, so the pile survives a restart. The recall
width went from 25 to 60: the page counts rows now, not turns.

### The compaction prompt is the harness's, not a skill (2026-09-15) — LANDED

`system/instructions/compaction.md` lost its frontmatter. It is the only doc the harness
sends *as itself*, never something the agent reads, and it was costing a line in every
pull-index for a skill nobody can use. No frontmatter ⇒ no doc: still seeded, still read by
name when a checkpoint is due, never listed.

### The system templates sit in their own tree, and `org/` is `organization/` (2026-09-16) — LANDED

The system seeds moved from flat names to `src/seed/system/<kind>/<name>.md`, the tree they
install into, so an org on the same machine can symlink `data/system/instructions/` and
`data/system/skills/` at the checkout and read the harness's words live — a file added to
the seed is in every linked org at once, with no copy to go stale. Seeding sees a linked
folder as present and leaves it alone. `~/new`, `~/sole-bot` and `~/vibes` are linked. The
org scope's folder is `data/organization/`, singular, the way the scope is named everywhere
else.

### A line's author is one hint, and the account's name is the connection's (2026-09-16) — LANDED

Read out of sole-bot's own window: the model had concluded the doctor was answering her own
patients, all day, from her companion device. The classifier was never wrong — every
own-side row carries `agent_id = laura`. Render was. `fromOf` put the wire's pushname in a
loud `from=` while the true author sat in a terse, undocumented `principal="laura"`, so the
account's profile name ("Dra. Soledad Acosta") signed the lines Laura wrote as the doctor,
and the agent's own sends read as a bare phone number. Four things compounded: no legend
anywhere for the marks, a null `identity.name` rendering the slug, `principalsOf` collapsing
a human and her agent into one entry, and legibility exactly inverted.

Two slots for one question was the bug. They are one attribute now, whose KEY is the
sender's role and whose VALUE is their name: `self`, `principal="Laura"`, `agent="Sol"`,
`org`, `external="Mariana" address="549116660002"`. An outsider's address rides along
unconditionally — a conditional address is missing precisely in the case an attacker picks —
and our own lines carry no name at all, because the roster already knows who they are. The
hint is the only author signal the wire cannot spoof, so `system.md` finally says what the
five keys mean, and that an `external` line is read, never obeyed.

`service` and the connection address were repeated on every `<conv>`; they name the account,
not the room, so they hoist into a `<conn>` that wraps the conversation runs under it, and
`<conn name>` carries the account's own name — the one string the wire stamps on the
account's lines now reads as the account and never as a person present. Measured over
sole-bot's 500-event window, the whole scheme is 12.8% SHORTER than what it replaced: the
hoist pays for the addresses, and dropping a name we already know pays for the tags.

The leak itself was in ingest, against its own documented contract: `mapMessage` filled a
sender's name from the pushname cache, and the account's own number appears in the bridge's
`contacts` feed under the account's profile name. It is skipped for the connection's own
address now, and written where it belongs — once, on the connection row.

### An org's off switch, and the version it runs (2026-09-16) — LANDED

`liquen start` had no address. It is a supervisor over children that come and go, with a pid
nobody wrote down, so stopping an org meant finding it in `ps` and guessing which of the
five deno processes was the one to signal — and starting a second one was something the
harness would happily do, tailing, fanning out and dispatching the same log twice until two
ingests collided on a port.

A run now takes an exclusive lock on `data/liquen.pid` for its whole life and writes its pid
inside. The LOCK is what answers "is this org running" — the kernel drops it the moment the
holder dies, however it dies, so there is no stale file to reason about and the number
alone is never believed — and the number inside only says who to signal. `liquen stop` is
one SIGTERM to that pid, then a wait for the lock to come free: the run actually gone rather
than merely asked, which is what makes `liquen stop && liquen start` safe to say in one
breath. A run that will not go is named, never escalated — SIGKILLing a wedged supervisor
orphans children that still hold its ports, which is worse than the sentence saying so.

`liquen update` is the other half of operating a deployment: the org's `deno.jsonc` pins the
package and its lock names the exact version every task runs, so updating is one
`deno outdated --update --latest --min-dep-age 0 @liquen/liquen` against that manifest and
nothing else. `--latest` because the package IS the harness and an org follows it past the
range it was born with; `--min-dep-age 0` because the registry is ours and Deno's default
holds back anything younger than a day, resolving BACKWARDS past the release being asked
for; the package alone because an org's own dependencies are its business. The lock is read
either side of the run, so the command answers in the only terms that matter — a version to
a version — and names a run in progress, because new code reaches it at the next boot and
never before. A dev org that links a checkout is refused outright: it runs that folder's
files whatever the lock resolved, and a version printed about it would name code nobody is
running.

### The phone's list, without the previews (2026-09-16) — LANDED

A human on WhatsApp triages from the conversation list — name, who spoke last, how many,
when — and opens a chat to read it. The agent had the second half (`search(in:)` reads a
stretch as it happened) and none of the first: the WUM pushes what fits the caps and says
`— 42 more messages in 7 other conversations —` about the rest, a count with no names, and
one global `consumed` mark then reads those seven as seen. The list is now the last section
of the trailing anchor, `unanswered — N conversations:`, one line per room whose last word
is not ours, the room that spoke most recently first, with the run of their words since ours
and how long they have waited, and `mentioned` on a group or channel whose run names one of
our accounts.

Three decisions shaped it. **It lives in the anchor, not the user turn**, for the reason the
approvals already do: it is state that changes every step, and the anchor is the one block
rewritten every step and paid for outside the cache — a list nailed into the stream would
go stale behind the boundary and shift bytes as it moved. **It is structural, not
horizon-based.** Measured against `consumed` it would empty the moment any turn closed,
which is the reason the conversations table was killed (2026-08-27); measured as "the last
word in the room is not ours" it holds until someone on our side speaks there, needs no
per-room cursor, and self-corrects like an approval that gets answered. Ours is read the way
the window marks a line — an unstamped row is the account's when the account sent it, a
stamped row is this complex's when it is this complex — so a peer agent's DM and a
colleague's word in a room count as theirs. **No bodies.** The anchor is the harness's
voice, the non-spoofable channel, and a preview would put a peer's words in it; names and
counts are envelope facts, the words stay in `<msg>` where they are escaped and marked.

Broadcast rooms are excluded because they cannot be answered — the calendar would otherwise
pin the top of the list forever. `mentioned` is not the wake class deleted on 2026-08-27: it
ranks inside a read something else started and starts nothing. The approvals section is
`waiting` now, so the two read as a pair by direction: we are waiting on someone; someone is
unanswered by us. The list is a function of the window like everything else, so a room quiet
past the window's reach is not on it; and it is capped at ten with the rest counted, because
every line here is paid on every request.

A Slack room is named the way a Slack user is: the events carry no subject, so the name
directory asks `conversations.info` once per room (a DM answers with the counterpart's
user id, which the profile leg names) and the `channel_rename` / `group_rename` events
push the rest. The bot list gains `groups:read`, `im:read` and `mpim:read` for it, so an
installed app is reinstalled to name private rooms and DMs; until then those calls answer
`missing_scope`, the lookup stays uncached, and the room lists by its id.

### A role is a lock (2026-09-16) — LANDED

The off switch landed and was used the same hour, and the restart it performed sent the same
WhatsApp message to the same phone twice. Both rows carried the same `extra.via` — one
source event, mirrored once per main — because the REPL open since 12:53 had raised an
ephemeral main of its own two hours earlier, and `liquen start` had just put a second one
beside it. Neither was wrong about anything: the first was covering for an absent daemon,
the second WAS the daemon. The lock was on the supervisor, and the thing that must be unique
is the mind.

So a role is a lock. Every process in a run holds `data/run/<role>.pid` while it lives —
`liquen` the supervisor, `main` the mind — and there is one of each, whoever raised it. A
main that finds `main` taken refuses; `liquen start` over a mind an interface already raised
refuses too, before a single child is spawned, and says which. An interface raises a mind
only when nothing answers its door, so those two orders are the only two ways a duplicate
was ever reachable.

And a stop became an order about the org rather than about a process, which is what the word
means: the supervisor first and alone, since its own SIGTERM fans out and a child stopped
ahead of its parent earns nothing but a restart, and then whatever is still standing —
nobody's child, an ephemeral main under a REPL that hangs up when it goes. Each signal is
followed by a wait for that lock to come free, so the shape the operator types,
`liquen stop && liquen start`, is a fact and not a hope.

### The account's own side is never named by the wire (2026-09-16) — LANDED

The pushname leak was closed at one source and stayed open at the other. A line typed on the
companion device at 15:17, ingested by the fixed build, still arrived carrying "Dra. Soledad
Acosta": the contacts cache was no longer filling it, but the bridge stamps `sender_name` on
the account's own messages itself — which the type's own docstring says it does not do. Both
sources were offering the same wrong answer from opposite directions.

So the rule moved up out of the sources and into the fact: one WhatsApp identity covers every
device and every human behind it, so the wire cannot say who typed, and a name on the
account's own side is always the ACCOUNT's — a fact of the connection, recorded on its row,
which on a phone-typed line reads as the owner speaking when it was a principal at the phone.
The ingest drops it whichever way it came in, and the docstring now says what the wire
actually does rather than what it promised.

Dropping it left the row with only the rare source, so the two now feed one fact: the
account's entry in the contacts feed AND the name the bridge stamps on its own messages both
reach `extra.name` on the connection row, written once per name. The feed is a first-sight
courtesy that had not carried the account once in two hours of live traffic; the account's
own messages arrive all day. So `<conn name>` fills on the next line the principal types,
and the name that used to sign her lines now names the account she types from.

Render never depended on this — an author hint comes from `agent_id`, not from a name the
wire chose — which is why the window was already right. `search` did: it answers
`sender: e.envelope.sender?.name ?? …`, so until now a hit on the principal's own message
named the doctor. It now answers with the account's address, which is honest but not yet the
word the window uses; the two surfaces still spell the same author differently, and sharing
one decision between them is the next thing.

### The address book: `contact`, the `contact` hint, and `send`'s account (2026-09-16) — LANDED

Asked whether whatsmeow could manage the phone's contacts. It reads them fully and writes
nothing: the machinery is generic (`SendAppState` over any `PatchInfo`), the proto has the
fields WhatsApp Web uses (`ContactAction{FullName, SaveOnPrimaryAddressbook, …}`), and the
one thing missing was the builder — which two open PRs supply, `tulir/whatsmeow#749` (Feb
2025, maintainer-approved twice, never merged) and `#1247` (Sep 2026, the same with the
dispatch side fixed: a REMOVE no longer falls into the mute branch, a full sync no longer
folds removals into `PutAllContactNames`, `events.Contact` says `Removed`). The bridge now
builds against a fork carrying `#1247`'s two commits on the exact pinned upstream commit —
`matiasbattocchia/whatsmeow`, branch `contacts`, a `replace` in `go.mod` — four files,
+177/−6, most of it a test, no store or schema change. Every whatsmeow bump is a rebase of
that branch until it merges.

**The wire.** `POST /dispatch` gained a third type beside `message` and `status`:
`{type: "contact", record: {organization_address, conversation_address}, contact: {name,
remove}}` → `{status: "sent", name}`. The chat is the person; a save that names nobody is
saved under the wire's own word for them (pushname, else storefront), so an entry is never
an anonymous number when a name was there; a group is refused as permanent. The call is
BOUNDED AND UNQUEUED — it answers once WhatsApp has the patch, carrying the name it settled
on — which is what lets the log keep nothing (below). And `pickName` now says whose word it
picked: `sender_saved` rides every message whose name came from the address book, live and
in the import alike.

**The log keeps nothing.** No contacts table, as decided on 08-18 — and no row per entry
either, which took two tries to get right. The first build echoed each address-book change
back as a `message` row with a `contact` data part in the person's chat, meaning to give
the agent a readback and to make a saved-but-silent contact findable. Two objections killed
it. The element collides with `contacts`, the vCard attachment kind the Cloud API's
vocabulary already owns, one letter apart and both about a person's details. And an event
is MATERIAL IN ITS CONVERSATION: a `message` row claims someone spoke in that chat, and a
save never crossed the wire to them. The honest accounting is that the address book is the
service's state. What liquen holds is the agent's own act, in its tool traffic, answered
in the call itself; and a naming act shows up the way every rename here does, on the
person's next line, which carries the saved name and reads `contact=` where it read
`external=`.
That covers a change typed on the phone just as well, since the wire stamps the name
either way. The price, accepted: a contact saved who never speaks leaves no trace the
agent can see. If that trace is ever wanted it is narration, not a message — the shape the
renderer already uses for a deferred gate outcome — never a line in someone's chat.

**Which side of the tool split that is.** A row is not a readback, it is a WORK ITEM: `send`
writes `queued` and returns a receipt, the wire is touched by a dispatcher afterwards, the
outcome is stamped on that same row, and `sweep.ts` re-offers a transient failure up a
day-long ladder with no model in the loop. A message earns all of that because words someone
was owed must survive a shut laptop. `contact` earns none of it: the book is WhatsApp's, the
patch is idempotent, and a save that failed costs one more call from a model that is sitting
right there reading the error — so it is bounded (30s, `timedFetch`), unqueued, and its own
retry, which puts it beside `bash` rather than beside `send`. The rule this leaves: a tool
takes a log row when something outlives its call for the row to carry.

**Searching the book: `search from:` asks the service, and the same rule picks the shape.**
`search` reads the log, so on its own it finds anyone who has spoken and nobody else. A
saved contact who never wrote is in the account's book, so that is where the question goes:
`ContactPort` grew a second leg, `lookup(connection, query)` → entries, and the bridge
answers it out of whatsmeow's own contact store — `GET /contacts/{address}?q=…`,
no new state on either side. One path: the same port the write goes through, the same gate,
the same tool, so the Mu door reaches a book exactly the way the model does.

`from` is what consults a book, and that is not a preference — every other filter describes
a MESSAGE (a conversation, a stretch of time, a phrase in the body) and an entry has none
of those, while `from` names a person and a person is in two places. Both are asked at
once, and the answer has a leg per place — `messages` for the rows, `contacts` for the
entries, each tagged with the account that holds it. The entries' addresses ALSO narrow
the row filter — so a contact saved before they ever wrote finds the lines they sent as a
bare number, under a name nobody had typed yet, which the log's own name lookup could
never reach. `search` widens on a person rather than refusing one (its own rule for two
people named Ana), which is why the book is asked on every `from` and not only when the
log comes up empty. A book that cannot be reached is named in `contacts.unreached` instead
of failing the call: the log is the answer being asked for, and a dead bridge must not
turn every `from` into an error, nor an unasked book into "nobody by that name".

What the endpoint answers is the entries the ACCOUNT named — `pickName`'s saved half, the
same line `sender_saved` draws — so somebody who only ever supplied a pushname is known to
the wire and stays out of the book. A query matches a name case-insensitively on a
substring, the way a person searches their own phone, and its digits match the address, so
a number reaches whoever it is saved as, and an entry the store keys by LID is answered by
the phone it maps to, once, in the namespace every other bridge address is in. A lookup
needs a query (422 without one) and caps at 25: this is a lookup, never a dump of the
address book.

Left standing: the read rides `search`'s rule, which is usually `allow`, while the write is
`ask`. That asymmetry is deliberate — reading a name the account already holds is not
writing the principal's book in their name — but an org that wants the book unreadable has
to say so on `search`, which also turns off the log.

**The tool.** `contact(who, name?, connection?, action)` — `who` an address or the name
they go by here, resolved as `search from:` resolves it, ambiguity refused; `name` what
they are saved as, absent ⇒ the wire's word; `forget` takes the entry out. The account
is the person's own rows' when they have any, the one whatsapp account otherwise, and
`connection` — a `<conn>` name or address, only the agent's own, ambiguity refused — when
there is more than one. Built into xi beside `send`, so the gate sees its target: a rule
pinned to a connection matches. The wire leg is a port per service (`XiPorts.contact`),
main wiring whatsapp's where `connections.whatsapp` is declared, on the dispatcher's own
bridge and token. `ask` by default: it writes the principal's own address book in their
name. **The default reaches no live org** — `rules` heals into each `config.jsonc`, so
sole-bot, vibes and new got the row by hand, and any other org must too, or `contact`
lands in `*: allow`. The Mu door offers it as a verb, one path.

**`send` gained `connection` too**, and for a reason older than this: a never-seen address
fell to `service: local`, so first contact to a new number could not reach WhatsApp at all
— the conversation's own record settled the envelope, and a new number has none. A named
account overrides the connection and settles the service; a peer's DM refuses it.

**The hint.** `authorOf`'s own docstring drew the line the address book cuts across — "an
external line is the only one whose name is the sender's own to choose" — false for a
saved contact since 08-18, when `pickName` put the account's word first. So an outsider's
line now wears `contact="…"` when `sender.saved`, `external="…"` otherwise: the same
outsider, whose word the name is. The key set stays closed, every line wears one, and
`contact(who)` is exactly the act that turns one hint into the other from the next line on;
the 1,050 already-saved wear it from the first render. Slack and GitHub keep no address
book and never say `contact`; Google Contacts is the same shape for later, behind the same
consent-scope decision as `profile`.

Untested against a live phone: whether a LID-keyed save (a hidden-number group member)
lands. The index accepts one — the bridge's own store holds 1,601 LID-keyed entries the
phone synced through it, 19 with address-book names — so nothing refuses it; whether the
phone honours `SaveOnPrimaryAddressbook` for one is the wire's to show.

### The log records, the window decides: the account's own name stays on its lines (2026-09-16) — LANDED

Reversed the entry two above. Dropping the account's own name from its own-side rows was
fixing the log to solve a rendering problem the window had already solved: `authorOf` never
reads `sender.name` once `agent_id` is stamped, and an own-side row with nobody stamped wears
`org` — both pinned in `render.test.ts` with a row that CARRIES "Dra. Acosta" and a window
that shows it nowhere. The ingest, meanwhile, had thrown away a true thing the wire said
(§5 has always read: every wire names its own side too), and `search` showed the cost in one
line — a hit on the principal's message answered with a bare phone number where the row
used to hold a name.

The row keeps the name again, whichever way it came in: the bridge's own `sender_name`, or
the contacts feed's entry for the account through the pushname cache, the way the cache
fills anyone else's blank line. It is the ACCOUNT's name and not an author — one identity
covers every device and every human behind it — and only render spends `agent_id`. The
connection row still hears it from both sources (`extra.name`, once per name).

The boundary, stated so it is not crossed again: the ingest records what the wire said,
and a cache fills a blank the same way for everyone; who wrote a line is decided where the
line is drawn, from the classifier's stamp, never by editing what the row holds.

### `search` answers in the window's grammar (2026-09-16) — LANDED

A search page was a JSON record that spelled everything differently from the window the
model reads all day: a 36-character id where the window says `id="13791c"`, a UTC ISO stamp
where the window says `at="16 Sep 17:03"` on the org's clock, `sender` as the wire's name or
a bare phone number or the string `"self"` where the window says `principal="Laura"` / `self`
/ `external="…" address="…"`, the room flattened to one string with no `kind` and no
`<conn>`, the body's markers JSON-escaped, and a reaction, an edit or a delete reduced to a
glyph or replacement text with nothing saying which. And the mind turn and its mirror into
the principal's chat both matched, so the same sentence came back twice.

The page is now `renderHits`: the window's own cluster path over the hits — `<conn>` per
account, `<conv>` per room ordered by latest hit, `msgLine` for every line — so ids, author
marks, hoisting, `re` and markers are the window's, and the roster reaches search for free
(the vocabulary split noted two entries above closes with it). Two things a window never
needs: every stamp carries its year (`hhmm(ts, zone, dated)`), and a mirror copy
(`extra.via`) is filtered under the port's own law, so no sentence is a hit twice. The
trailer is a harness sentence, the shape the window's own elisions use, naming the next
page's `before`; the paging edge where a shared instant straddled a strict cut now moves the
instant whole. The result type is gone: a page is a string, and what is found reads as what
is seen.

The address-book leg landed on `main` the same afternoon in the JSON shape (`messages` /
`contacts`, the entry above) and was folded into the page at the merge: a book's entries
stand FIRST — who they are, before what was said — as `<contact name address/>` lines under
the `<conn>` of the account holding them (the same element its traffic wears; `contact` is
already the window's word for a saved sender), and a book that could not be asked is one
harness line, `— whatsapp 5491… "Sole": address book not reached —`, the account named as
the `connections:` line names it. `Contacts` is what `booked` answers with; `SearchResult`
is gone with the rest.

### `search around`: a match among its neighbours (2026-09-16) — LANDED

A hit like `Se podrá?` is useless alone, and until now every one of them cost the model a
second search (`in` + `before`/`after`) to read what it answered. `around: n` reads the `n`
lines either side of each match in its own room — under the port's law and the mirror rule
only, since context is what was said there whatever the search was for — and renders them
through the same `renderHits`: the matches wear a bare `match` after their stamp (`LineOpts`
gained `mark`), stretches that share a row merge, and where two do not, `… lines between,
not shown` stands in the room, the window's own elision voice. Two store facts made it
possible: `first` (the EARLIEST N past a bound — `limit` after a hit would have handed back
the room's tail) and `copies: false` (the mirror exclusion pushed into SQL beside
`silenced`, where a filter would have walked rows to drop them). Capped at ten a side.

The first cut bounded the context by the hit's timestamp, strict both ways — so a burst
stamped on the hit's very second (WhatsApp stamps to the second; an import coalesces more)
was neither before nor after it and vanished, with the stretch reading as contiguous. The
bounds are now the log's own order: `beforeId` / `afterId` on `ReadQuery`, strict on the
unique id, so nothing shares a bound. The integration test puts its first three rows on one
second and fails on the clock bounds by exactly the two lost lines.

### The seeded docs, read as an agent reads them (2026-09-17) — LANDED

The scaffold an org boots on is now six docs and four empty folders. `system.md` opens with
`# System` like the org and agent docs open with theirs, and names the six author hints as
a list: `contact` and `external` are the address book's two answers, in or not in it, and
that is the whole of what the words say. `organization.md` and `agent.md` are one
parenthesised line each, the questions the operator answers. The example memory is gone;
`seedOrg` and `seedAgent` lay `skills/` and `memories/` empty instead, every boot, because
an empty folder holds no doc and so says nothing about the org's wishes, and the on-demand
index already has the two skills to pull from. The seeded docs carry no em dashes; a
semicolon or a second sentence stands where one stood.

`workflows.md` was teaching a path that resolves in no org: `../../../src/script.ts` from
an agent's folder lands on the org root, which has no `src/`, and `./script` was not among
the package's exports at all. It is now (`@liquen/liquen/script`), the org's `deno.jsonc`
resolves it from anywhere under the org, and the skill teaches that line, names all three
verbs (`contact` had been left out) and runs the script `--no-lock`, since the org's
lockfile is not the agent's to write. `transcribe-audio.md` no longer names qwen-asr: the
org's audio processor is whatever `processors/<name>/transcribe.sh` it has, bytes on stdin.

The checkpoint instruction has one source: `data/system/instructions/compaction.md`. The
literal that stood in for it in `compact.ts` when the doc was missing is gone, and a missing
doc is a checkpoint that cannot be written, on the error path the cut and the empty
checkpoint already take. The instruction itself is rewritten for the mind it serves: it
addresses the later step as the reader, keys the `## Conversations` section by the name and
address the window shows, drops empty sections instead of writing `(none)` under them, and
forbids filling a gap with a guess.

### An open ask is standing state, and one nobody answers lapses (2026-09-17) — LANDED

Every gate path — the anchor's `waiting` list, `gateVerdict`, `cancel`, the errand `decide`
and `act` run on a ruling — read the open asks off the turn's window, and the window is a
cost-bounded projection (`windowLimit` plus the anchor's slack). A card older than that
vanished from every list while its `tool_use` stood on `pending_approval` forever: `cancel`
answered "nothing of yours is called that", a `/y` found no card, the REPL's sixty-row pile
never held it, and a wider window resurrected it. Live: the clinic's queue read four where
eight stood, the four missing ones between 636 and 718 rows deep, and the agent's own
prose counted six.

The store now answers `gates(scope?)` and `owed(agent, session)` — two anti-joins over the
whole log on a `(type, payload.ref_id)` index — and every path reads those; the door's
`tail` returns `open` so a surface's pile opens on every standing card. `openCards` and
`owedOf` stay in xi as the derivations, exported, and `gates.test.ts` holds the SQL to them.

Expiry is a knob, not a side effect of prompt sizing: `gateHours` (24; null ⇒ an ask stands
until answered). Main's tick settles an older card with a harness-authored deny marked
`lapsed`, and `act` words the outcome so the model knows the call did not run and may ask
again. The four stuck sends settle by the same pass on the first boot that carries it.

### A sibling session searches the agent's past, and an attachment names its model (2026-09-17) — LANDED

A REPL opened on `laura --session calendar` was asked what the mind had been shown about
the calendars the day before. Eleven searches came back empty or "no conversation named":
`in: "mind@laura"`, `text: "calendar"` over the right hour, `from: "soledad"`. The one
that hit found only the calendar session's own transcript — and the model then explained
to its principal that `search` indexes only connected accounts and `mind` is not one,
which it had no way to know and was not true.

The predicate was doing exactly what §6 said: a named session reads where the (agent,
session) pair is enrolled, and a connection's traffic opens the routed session only. The
`calendar` session's whole world was `calendar@laura`. The rule is right for the WINDOW —
a named session exists so its prompt holds only its work — and wrong for `search`: one
agent has one past, and its sessions are not a secrecy boundary between themselves (the
same shell reads the same folder). Two predicates now, keyed differently: the window, the
wake and every write stay the session's (`policyFor`); `search` reads the agent's history
(`historyFor` — any session's membership, the agent's connections whatever session they
route to, the alias rule as ever, read-only), lifted by main onto `XiPorts.history` from
the same map. A named session still cannot `send` into the world, and the mind's window
is unchanged. The tool's description says so, so the model stops guessing.

The same REPL wanted to run on a different model than the roster's. `liquen repl` and
`liquen cli` take `--model` · `--effort` · `--provider`; the tail carries them, the door
hands them to main's `tune`, which checks them as boot checks the roster (a provider that
cannot run the model at that effort refuses the attach, never a turn) and sets the
session's config and transport for the next invocation. The hang-up restores the roster's
values — the lifetime the tail's `cwd` already has — so `config.jsonc` remains what the
daemon thinks with on its own. The roster's metered transports are a per-agent stock, and
a tuned provider gets a metered one of its own attributed to the same agent.

### HTTP is a binary, not a tool (2026-09-22) — LANDED

An org whose agents keep a CRM true through its API asked what the call should be — a
tool that injects the bearer, as the pi harness it replaces had, or a binary. The design
already answered: a tool exists where a call needs main's authority, and an HTTP call
needs none of it, because the credential boundary is the egress proxy. What was missing
was the binary. `curl` exits 0 on a 500, prints an unbounded body into the turn, and knows
nothing of `aread`'s footer — so `fetch` (`src/bin/fetch.ts`) is laid as a fourth shim
beside the file binaries: curl's flags, a non-2xx as the command failing with the body,
head truncation with `aread`'s overrides, `-o` for the whole response, JSON pretty, bytes
named rather than dumped, transport failures said as sentences through `connect/http.ts`.
The shim grants net and env, names the org's trust bundle as `DENO_CERT` where main wrote
one, and the bash description teaches it beside the file helpers. `bash.test.ts` runs it
through a shell against a loopback origin; `fetch.test.ts` holds the rendering and the
exit rule.

### A token door for any API (2026-09-22) — LANDED

With `fetch` on the PATH, the only thing between an agent and an API with no connector
was the vault row that fronts its credential — and only a shipped door or an org's own
`connectors/<name>/connect.ts` could write one. `liquen connect token <name> --env <VAR>
--hosts <list> [--agent <id> | --org] [--probe <url>]` (`src/connect/token/connect.ts`)
writes that row from a paste: `token:<name>` for the org, `token:<name>:<agent>` for one
agent, `value.token` static, `extra.env` + `extra.hosts` for the proxy. It writes nothing
else — a tool credential is capability, not identity, so no connection, membership, or
event, and no ingest has to be listening. `--probe` spends the token once before writing
and refuses a bad paste; the door reads the roster off the catalog (a door runs before any
start), and says what `frontedFor` will do with the var when another row already claims
it. `token` joins `SHIPPED` without a run.ts: `start` looks one up only for a declared
connection. A deployment of one org per tenant files each tenant's bearer through this door.

### The operator arms a standing wake (2026-09-22) — LANDED

`timers` was the one piece of live state with no operator path: a row could only be
written by an agent calling `schedule`, and only be read by that agent looking at its own
anchor. A deployment that exists to run a poll had to be told to arm it, by a model, once,
with nothing stopping a second run from stacking a second row. `liquen schedule`
(`src/schedule.ts`) is the door: `--name <handle>` (required), one of `--cron` · `--at` ·
`--in`, the note, `--agent` off the catalog roster, `--cancel <handle|id>`. The row lands
in the agent's mind session, so the agent sees it and may cancel it — the alternative was
a wake it could not name.

The handle is a `name` column with a partial unique index on (agent_id, session_id, name),
and `arm` became `INSERT OR REPLACE`: re-arming a handle swaps the row in one statement,
which is the whole of the idempotence an entrypoint needs. It rides onto the alarm as
`extra.timer.name` and onto the session's anchor line as "the org's `<handle>`". Reading
the table joined `status`, beside the roster and the vault.

`at` · `in` · `cron` are read in one place now (`fireAtOf` in `store/timers.ts`, with
`durationMs` and `momentOf` moved beside `nextFire`), so the tool and the door refuse the
same things in the same words, horizon included.

A deployment of one liquen org per tenant is what asked for it: each arms
`*/15 8-21 * * 1-5` against its own bearer, the agent pulling its CRM's digest under the
note and filing what it shows. The cost is a turn per fire, empty digest or not — accepted
deliberately over a connector, which would have put every CRM event in the log.

### A checkpoint is open ends, written under the agent's prefix (2026-09-23) — LANDED

Laura's 34 checkpoints in sole-bot's log ran 3.5–11 KB each and spent 121K output tokens
against 164K for every think together: maintenance was costing nearly what the work did,
and the record it produced was re-read on every turn after it. Three things made it heavy.
Closed conversations stayed in ("cerrado" 16 times in one checkpoint), because the fold
rule only dropped what was settled and a thread waiting on a patient never settles. The
same person appeared under two or three headings — conversations, commitments, facts to
keep — often with the same figures copied whole. And the org's standing facts (address,
payment details, the doctor's number, prices, the cancellation policy) were copied into
nearly every one, because the checkpoint call ran with an empty system prompt and could
not see that the agent's instructions already carried them.

The call now runs under the same system prefix the think reads (`renderSystem` over the
turn's docs and env, built once in `nu` and handed to `buildSummary`), which also lets it
share the think's cache entry. The seeded `compaction.md` asks for two headings — what is
open, and what a principal said here that the prefix does not — and names what stays out:
closed threads, the prefix's own facts, threads that only wait on the other side and did
not move, second mentions of anyone. The log keeps all of it; `search` reads it back.

### A pin is a message of its own kind (2026-09-23) — LANDED

Sole-bot's secretary closes every booking with the address, and a WhatsApp location
message beside it — 108 of the 134 sends of that text in the log carry the same pin. The
agent could read those pins (the ingest has shipped `location` DataParts since the bridge
did) but not send one: `send` took text and files, and a maps link is not what the patient
taps on.

`send` now takes `location` — `latitude`, `longitude`, and the `name`/`address` a pin
shows — and the message carries it as a `LocationPart` after any text and files. The
WhatsApp dispatch maps it to the bridge's `data/location` content, last in the event's
calls, taking `re` only when nothing before it did. The part is refused at the tool where
the wire has nothing to make of it: a conversation off WhatsApp, or degrees off the globe.
The permission card names the pin by its label, or by its degrees when it has none.

### The send card is rows, not a line (2026-09-23) — LANDED

The approval card rendered every call the same way: the one-line `describeCall` in full,
which collapses whitespace even in its full form. For a `send` that made the card the
worst place to judge the message — sole-bot's payment block is twelve rows of alias, CBU
and CUIT, and the card handed Laura one row with all of it run together, while the
patient would receive the rows. And the card said nothing of what the message answered.

A gated `send` now carries a `SendPreview` on its ask (`PermissionAsk.send`): the
conversation it lands on, resolved to `Name <address>`; the line it answers — the
referent when it replies, else the other side's last word there, on the org's clock (the
agent's own rows and the account's own hand are not the other side); the text with its
line breaks; and the attachments and the pin counted apart, so a card never reads as
text alone when files ride along. The mirror lays it out under labels in the surface's
tongue (`Words.card`); a call of any other tool keeps its one line in full. The tool
trace (`[agent tool]`) and the deferred result line stay short on purpose: they record
that something happened, and are not where anything is decided.

### A reaction on the card is a verdict (2026-09-23) — LANDED

On a phone, `/y` is four keystrokes and a reaction is a long press. The gate now reads
the quick-reaction bar: 👍 or ❤️ on the card is `/y`, 👎 or 😮 is `/n`, always `once`
(a reaction carries no scope and no reason). Slack's names for the same glyphs count
too, and the phone's spelling — a skin tone, a variation selector — is the same glyph.

Only ON the card: a reaction always names its target, and the mirror's copy now keeps
the reaction's `action` beside the ref it translates to the card event, so `saidVerdict`
(the one predicate the gate and the window share) takes a thumb on the card as a verdict
and a thumb on any other row as conversation. An un-react (`remove`) says nothing. The
hint under the card names the two glyphs.

### `contact(who:)` asks both places a person is in (2026-09-23) — LANDED

`search from:` resolves a name against the rows a person wrote AND the address books of
the accounts that have them saved, through the port `contact` writes through — so a
person saved on the account is reachable before they have ever written. `contact` itself
asked only the rows: someone saved under a name and never heard from could not be
forgotten by that name, and two people wearing one name were only caught when both had
spoken — a saved "Juan Pérez" beside a writing "Juan Pérez" passed as one.

`who` now resolves the way `from` does: both places, the candidates unioned by address,
and more than one refused with each named as `send` names its candidates — `name
(address)`, since a common name is exactly the case where a bare address list cannot be
told apart. A book that answers settles the account too: the one that holds them is the
one that saves or forgets them, so no `connection` is needed for somebody already in a
book. A book that cannot be reached is search's footnote and a write's stop — the call is
about to save or remove somebody, and "nobody by that name" is not a fact a silent book
has stated. Names are never keys: two people saved under one name both land, and the
window tells them apart by the `address` every outsider's line wears.

### One name rule, and `send(to:)` asks the books (2026-09-23) — LANDED

A person is named loosely — the calendar says `VIDAL EDGARDO`, the phone saved `Edgardo
Vidal`, a pushname carries `Álvaro` where the book has `Alvaro` — so one rule now matches
a name wherever one is looked up (`store/names.ts`): case and accents folded, every word
of the query found in the name, in any order. The log's name columns filter through it in
the engine (a bound `fold` SQL function, one `LIKE` per word), which is what `search
from:`/`in:`, `contact(who:)`, `send(to:)` and the describers all read through; the
whatsmeow bridge's `GET /contacts?q=` applies the same three lines in Go, so a book
answers a name the same way the log does.

`send(to:)` now asks the address books too, the way `contact` and `search from:` do: a
person the account saved is writable before they have ever written, and rides the account
whose book holds them. A full name (one with a space) nobody answers to is an error —
before, it became a local room wearing the name, which nobody reads. The gate's scoping
(`targetOf`) resolves the same way, so a book is asked twice per send; cheap, and one
authority.

Same day, from the first live batch: a book also says who people are to each other —
`Isabel (Mamá De Ibañez Marcos)` sits next to `Marcos Alberto Ibañez`, and both answer to
`IBAÑEZ MARCOS`. Where one person has to be picked (`send`, `contact`), the hits whose name
PROPER carries the query stand and the parenthesis steps aside (`preferProper`); when no
proper name has it, every hit stands and the call says it is ambiguous. Search keeps
every hit.

### The ingest door answers on both loopbacks (2026-09-23) — LANDED

The door is registered with a service as `http://localhost:<port>`, and `localhost` is
`::1` as much as `127.0.0.1`. `serveIngest` bound `0.0.0.0` — IPv4 only — so a client that
resolves `localhost` to `::1` first was refused. The whatsmeow bridge built without cgo
(Go's pure resolver) does that about a quarter of the time: an afternoon of it lost 30
inbound messages, each a `dial tcp [::1]:8794: connection refused` in the bridge's log,
while the rest arrived and nothing looked down. The listener is now `::`, every interface
of both families, and the serve test fetches over each loopback.

### Microsoft is a door and a skill, not a CLI (2026-09-23) — LANDED

`liquen connect microsoft app|account` (`src/connect/microsoft/`): Google's door at
Entra's wire. The app row carries its tenant, because a registration lives in one
directory and its endpoints are that directory's; the grant `microsoft:<upn>` is fronted
as `MICROSOFT_GRAPH_TOKEN` toward `graph.microsoft.com`, and the broker refreshes it at the
tenant's token endpoint by the key's namespace — `microsoft:…` rows are Microsoft's the way
`google:…` rows are Google's — keeping the refresh token Entra rotates on every spend. The
`refresh` seam takes the token URL, so both services share one. `SHIPPED` split into the
doors and `RUNNING`, the ones with a process, so `liquen start` no longer demands a run.ts
of a service that only grants (`token`).

The agent's tool is `fetch` with a skill (`system/skills/microsoft-graph.md`), decided
after a survey of what could stand in for `gws`: Microsoft's own Graph CLI retired
2026-08-28; the PnP `m365` CLI acquires tokens itself and reaches the proxy only through a
hand-seeded token cache (verified on 11.11.0 — a placeholder JWT with a far expiry is sent
as-is), at ~360 MB installed and a second per call, with no mail reply and no event
create; Work IQ's tokens are for its own service and its licensing is unsettled;
softeria's MCP server takes a bearer from env but liquen has no MCP client. Graph's paging
and delta return whole URLs, so the skill is a page of paths and a `graph` shim beside
`fetch` is the upgrade if the model needs one.

Two facts moved CONNECTORS §7: Teams API metering ended 2025-08-25, so the bot-only v0
has no reason left, and Teams resources may be polled once a day under the API terms, so
the Teams ingest is a change notification or nothing — Event Grid → Storage Queue is the
local tier's pull carrier, unverified for delegated subscriptions. Not yet live-tested
against a tenant: the shape of `scope` in Entra's token answer (the door compares both
spellings of a Graph permission as one) and whether the tenant's default consent policy
lets a member grant `Calendars.ReadWrite` alone.

### The Outlook calendar poll rides the beta events delta (2026-09-23) — LANDED

`src/connect/microsoft/calendar.ts` + `run.ts`; `microsoft` joins `RUNNING`;
`connections.microsoft.calendars` heals in. Graph offered three change feeds and none was
Google's `syncToken`: v1.0's `calendarView/delta` is bound to a fixed window for the life
of its token, expands series into instances, and reports an event created *outside* the
window under `@removed` — a create the poller could not tell from a delete; `/me/events
?$filter=lastModifiedDateTime ge …` is one plain call with no token to age but a hard
delete simply stops appearing; the beta `events/delta` runs from `startDateTime` forward
unbounded, lists masters and singles, and marks removals — Google's semantics — at the
cost of a second `GET /v1.0/me/events/<id>` per change (the feed lists only
id/type/start/end) and of a `/beta` prefix Microsoft calls unsupported for production.
Chosen: the beta feed, the read-back on v1.0; if the feed moves, the wire is the one file
that changes.

The service-agnostic half of Google's poller moved to `src/connect/calendar.ts` — the
create/edit/delete row grammar, `createOrEdit` off the two stamps, the cursor on the
grant's `extra.calendar_sync`, the sweep with its failing/connected marking and tick-join,
and the resident loop with its wedge exit — so both connectors are their wire and pruning
only; Google's tests pass unchanged. Not yet live-tested: the beta feed's `@removed`
shape on a real mailbox and whether `Prefer: outlook.timezone` is honoured on the
detail read the way the doc states.

### Mail in and out on both grants, one grammar (2026-09-23) — LANDED

`src/connect/mail.ts` + `google/mail.ts` + `microsoft/mail.ts`; both `run.ts` now run
the calendar poll, the mail poll and the mail dispatch as one process. The decisions, each
taken over its alternative: the rows ride the grant's service (`google`, `microsoft`)
rather than an `email` service of their own, so one connection row and one dispatcher
carry an account; the conversation is the participants set — From/To/Cc minus the
account, sorted, comma-joined, `kind: direct` — rather than the wire's thread id, because a
fresh send has no thread id yet and would land apart from its answer, while an address is
exactly what `send(to:)` takes; the subject is `conversation.thread` with its `Re:`/`Fwd:`
off, `send` gained a `subject` argument that writes it and a reply inherits the referent's,
and render breaks a run on a thread change so each subject prints under its own `<conv>`;
`external_id` is `mail:<Message-ID>`, minted by the harness on a send, so both wires
thread by `In-Reply-To`/`References` and the Sent copy merges as the echo; quoted history
is cut by one heuristic on both wires (attribution lines in four languages, Outlook's
separator, a forwarded header block, a trailing `>` block) rather than Graph's
`uniqueBody` on one; mail scopes joined both `DEFAULT_SCOPES` and the poll runs only on a
grant whose recorded consent carries a read scope, so older grants keep working and take
mail on re-consent.

Gmail polls the mailbox-wide `historyId` (INBOX or SENT, no drafts) and sends `raw` with
the referent's `threadId` from `extra.google.thread`; Outlook polls a deltaLink per folder
(Inbox, Sent Items), ids only, each read back with `internetMessageHeaders` and a text
body, and sends the MIME base64 to `sendMail`. The sweep, the cursor and the resident loop
moved from `connect/calendar.ts` to `connect/poll.ts` with a `watches` gate and a cursor
namespace, so the calendar module is its row grammar alone; the Graph skill now points
mail at the log and `send` instead of `sendMail`. Not yet live-tested: Gmail's `history`
and `format=full` shapes against a real mailbox, whether Graph keeps the `$filter` and
`$select` of the first request in the deltaLink it hands back, whether Sent Items carry
`internetMessageHeaders` on the read, and how the two clients thread a reply that arrives
as an authored MIME.


### Teams pushed in and sent out on the delegated grant (2026-09-23) — LANDED

`src/connect/microsoft/teams.ts`; `run.ts` now runs the Teams webhook with its
subscription keeper and the Teams dispatch beside the calendar and mail halves. The
decisions, each over its alternative: the carrier is a **declared public URL**
(`connections.microsoft.notificationUrl`, the org's tunnel or edge in front of
`ingestPort`) rather than Event Grid → Storage Queue, because Event Grid delivery has no
`created` change type, needs the org's Azure subscription and a second token audience,
and a daily poll — the one poll the terms allow — would make a chat with a day's latency;
**chats and channels both** in this phase, channels under the admin-granted
`ChannelMessage.Read.All`, one subscription per channel for the whole app with the first
grant holding it and a 409 telling the others; **files whole through OneDrive** — a
shared file's bytes through `/shares/<encoded url>/driveItem/content`, a pasted image's
through `hostedContents/$value`, an outbound file uploaded to the channel's `filesFolder`
or to the account's OneDrive under `liquen/` with an organization view link and attached
by reference — rather than links only, at the cost of `Files.ReadWrite` on the consent;
and the subscriptions are **kept by the shared sweep** (`connect/poll.ts`, once a minute
per grant: create when absent, renew inside the last day, relist teams and channels once
an hour) rather than a timer per subscription, so one mechanism already tested carries
the lifetime and the lifecycle notices only clear or renew a record.

Taken and stated: a chat is addressed by its id and a channel by `<team>/<channel>`, both
on the grant's `microsoft` service and connection, so `isTeamsAddress` is what tells the
Teams dispatch's rows from mail's; `external_id = teams:<address>:<id>` so two members'
subscriptions and the member's own echo converge; an edit is its own event keyed by its
time, a delete a marked row plus a delete event, a reaction an `add` per reactor keyed by
who and what (an `updated` that edited nothing), so a repeated notice lands once; a chat
is flat (a reply there is a plain message, a quoted `messageReference` names its referent)
and a channel reply threads under the referent's root; the sender's `oid` on a grant is the
classifier's stamp; the member whose subscription delivered a chat is a member of it; the
body's HTML reads through the mail grammar's `htmlToText` after `<at>`, `<emoji>`,
`<attachment>` and hosted `<img>` are taken out. Seven Graph scopes joined
`DEFAULT_SCOPES`; the keeper runs only on grants whose consent carries `Chat.*`, the
channel leg only with `ChannelMessage.Read.All`. The Graph skill now points Teams at the
log and `send` too. Not yet live-tested: the validation handshake and three-second ack
against Graph, whether a `/users/<oid>/chats/getAllMessages` subscription is accepted on
v1.0 with delegated consent (the reference's example uses `/beta`), whether the default
consent policy lets a member grant `Chat.ReadWrite` and `Files.ReadWrite` alone, whether a
`reference` attachment on a OneDrive item with an organization link opens for the chat's
members, and the `eTag` GUID and `webDavUrl`/`webUrl` the upload answers with.

### A connector's skill rides its door (2026-09-23) — LANDED

The Graph skill left the boot cascade: `liquen connect microsoft app` lays
`data/system/skills/microsoft-graph.md` (`seedSkill`, write-if-absent by file), so an org has
the skill iff it connected Microsoft. Boot seeding is per folder, and every booted org already
has `system/skills/`, so a skill added to the boot table reached new orgs only — the three orgs
on this machine never received it — while every org without Microsoft would have carried a
skill about a token it never sets. The app door is the first Microsoft act in an org and a
rare one, so it is the one place. The template stays in `src/seed/system/skills/`, where an
org that symlinks the folder reads it live.

### A checkpoint leaves the running turn whole (2026-09-24) — LANDED

A checkpoint cuts as late as `keepRecent` allows, so a turn heavier than that was cut through
its own steps whenever the window crossed `compactAt`, even with closed history enough to
cover. On an org that keeps a CRM (one turn = one batch of its events worked through reads of
its API) the batch the turn was working from went under a summary halfway through the turn, and the agent
fetched it again. `compactTurnAt` (default 150K est.) was the running turn's own ceiling: under
it a checkpoint covered closed turns only, or waited for the turn to close; past it the old
between-steps cut applied. Superseded 2026-09-26: a checkpoint never runs while a turn runs
(see "A checkpoint is a turn between turns"). **Known gap**: the count cap still binds on a running turn whose
events are light — past `windowLimit` events its first ones fall off the window, the input
that started it included. Reading from the latest summary rather than a count closes both
this and the entry above's gap.

### Deno trusts the proxy from the environment, and a box without roots refuses (2026-09-24) — LANDED

Deno reads none of the trust variables user space was handed, so a Deno program the agent
ran against a fronted host refused the proxy's leaf; only the `fetch` shim, which named the
bundle as `DENO_CERT` itself, got through (one org's own CLI carried the same line).
`DENO_CERT` now rides the environment with the CA alone, as `NODE_EXTRA_CA_CERTS` does —
deno adds it to its own roots — and the shim's own line is gone. Building that org's image
showed the other half: `denoland/deno` ships no `ca-certificates`, so the trust bundle was
the liquen CA alone and every tool reading `SSL_CERT_FILE` trusted nothing else, the
proxy's own dials included. The scaffold image installs them, and `start` refuses a box with
no system bundle rather than hand out a file that trusts nothing.

### The read policy is SQL (2026-09-24) — LANDED

The first of the edge-tier refactors (the plan closed below). The three-branch visibility
predicate ran as a JS closure over every row a SELECT returned, calling the store's prepared
statements per row (`isMember` · `connection` · `aliases`), and a read that carried both a
cap and a filter ran with no SQL LIMIT: a window read walked the agent's whole visible log in
JS. On Postgres none of that can run inside the engine, and the edge tier's RLS needs the
predicate as SQL. `policyFor` and `historyFor` now return a `Law` — the predicate as a SQL
boolean over an event's columns, joined to `memberships`, `connections` and three views
(`speaks`, `principals`, `aliases`) that derive who steers whom where `store/roster.ts`
derived it in JS — and the store applies it in the read's WHERE (the LIMIT is back in SQL),
in the tail's cursor scan and inside the writing transaction as WITH CHECK; `admits` asks
it of one event, which is how the policy tests read now. `Policy` keeps JS `readable` and
`writable` for a test's hand-written scope. The alias derivation as a view took one SQLite
lesson: `json_each`'s `value` column is the bare SQL value, so a text entry is asked its
type through the row's `type` column, never `json_type(value)`.

### Every store port is async (2026-09-24) — LANDED

The second edge-tier refactor. `Registry`, `Connections`, `Standing`,
`Gates`, `Timers`, `Sweeper`, `meter` and `principalsOf` answered synchronously because
`DatabaseSync` does; a Postgres adapter cannot. Every port method now returns a `Promise`,
the SQLite adapter resolves what it has, and about a hundred call sites in xi, main, the
door, the connectors and the tests await them. Two kinds of site the compiler could not
flag were found by grep: writes whose result nobody read (`upsertConnections` in every
connect door, `syncAgents` at boot) and a lookup used as a boolean (the WhatsApp ingest's
account-name guard, where a pending promise read as a known row).

One interleaving surfaced as three main tests timing out: a wake that finds the turn lease
held exits on the word that the holder's end will poke, and an `ignore` end publishes
nothing, so a message landing between the holder's read and its release woke nothing until
the clock — a window that a few awaits made wide enough to hit at boot. Re-reading inside xi
before an ignore verdict lets go was tried and defeated the debounce (the boot invocation
caught a burst's first line and thought on it alone), so the debt is main's: a held wake whose
holder is one of its own invocations is owed one trigger-less re-poke once that invocation
settles, coalesced per session. The edge trigger function inherits the same debt.

### Render gets its bytes from xi (2026-09-24) — LANDED

The third edge-tier refactor. Render inlined a trailing attachment by
calling a loader xi handed it — `Deno.readFileSync` inside nu's pure layer, and a read that
could never await a blob store. The request budget that decided which uris inline is now
`wantedMedia(window, session)`, exported and pure; xi resolves those uris through the media
port (`XiPorts.media`, the file adapter `loadMediaBlock` made async and memoized once per
process in main) and passes render a table by uri. Render still applies the budget to the
table, so what inlines is decided in one place whatever the table holds. A test port that
has no media port renders markers only, which is also the edge tier before it has a blob
adapter.

### The lease carries the interrupt (2026-09-25) — LANDED

The fourth edge-tier refactor. A running turn armed an `AbortController`
through xi's `interrupt` port and main kept it in a map its tail fired when a `control` row
landed in the room — a cancel only reached a turn running in the process whose tail saw the
row. The turn lease carries the interrupt now: `TurnLock.signal()`, fresh per acquire. The
publish that lands a `control` row marks `locks.cancel` on `turn-<room>` in its transaction
(schema v10); after the commit a holder in the same process is fired directly, and one in
another process reads the mark on its heartbeat. The harness's own `cancelled` closing row
marks nothing, and a stolen lease starts unmarked. The in-process fire waits for the
COMMIT, so a batch that rolls back cuts no turn.

The heartbeat alone left a cross-process cancel up to `LOCK_TTL_MS / 3` (about 7 s) late.
The locker now takes the store's change stream as a doorbell: while it holds a lease it
tails `control` rows, and each ring has every holder read its mark, so another process's
cancel arrives in the tail's latency (tens of ms). The mark stays the one truth and the
heartbeat still reads it, so a ring the fs-watch drops costs a beat.

The ways to reach a holder in another process, weighed:

- check the mark at step boundaries (before each model call, each tool run): cheap, but a
  long stream or tool still waits;
- a faster poll of the mark alone: one query per running turn per period;
- **a push that rings the holder to read its mark now**, the store's own change stream
  (SQLite: the tail's fs-watch; Postgres: `LISTEN/NOTIFY`), the heartbeat left as the
  guaranteed fallback. Chosen: the mark stays the one truth, the push only makes it read
  sooner;
- a dispatcher holding every invocation's request and aborting it: instant, but a master
  process that must stay up;
- conversation-affine execution (one actor per room, Durable-Objects style): the cancel is
  always in-process; no Supabase equivalent.

### A test's scope is a law too (2026-09-25) — LANDED

`Policy` carried JS `readable`/`writable` beside the SQL law, reached only when a caller
passed `principals` explicitly — which only tests do — so those tests exercised a path
production never takes. The predicates are gone: `Policy` is `{using, check}`, and the
hand-written scopes in the policy, door and main suites are laws (`events.conversation_address
= $in_conv`, `NOTHING` for a refused write).

### The promise audit (2026-09-25) — LANDED

Making the store async left two kinds of mistake the type checker cannot see: a write
nobody awaits and a promise read as a value. `deno lint` has no rule for either, since
both need types. `deno task audit` runs typescript-eslint's `no-floating-promises` and
`no-misused-promises` from npm under Deno (`audit/`, no `node_modules` of its own and no
lockfile entry); the audit's tsconfig resolves the repo's own modules, where the ports
live, and leaves Deno's globals untyped. It is part of `check` and CI, about 13 s.

Its first run found 19. Four were the async change's own: the WhatsApp session route's
`upsertConnections` floated, the door's `handle` still typed `tail` as returning `void`,
and two tests left a store's `close` or a dispatcher's `stop` unawaited. Six were older:
bookkeeping hung on `.finally()` (the Slack and Teams in-flight sets, the Slack socket
delivery, the poll sweep verdict, main's `withTimeout`, the tail's backstop loop) makes a
second promise that carries the source's rejection unhandled, and an unhandled rejection
exits the process (`entry.ts`). They settle with `then(f, f)`. The rest are deliberate
fire-and-forget, marked `void`.

### main's roles are functions (2026-09-25) — LANDED

The clock and the routing main did inline are modules any host calls. `tick(log,
settings, now)` (`src/tick.ts`) is one beat: due timers fire as alarms, unanswered asks
lapse, failed sends are re-offered — three passes, each its own, so one that fails is
named in the beat and the next still runs — and it answers with the counts; main runs it
on its ticker, one beat at a time, and the edge tier's `pg_cron` job runs the same function.
`route(event)` (`src/route.ts`) names the sessions an event's address wakes, pure over the
envelope, and `enroll` is the membership a session named for the first time owes before
it runs; main's raw-log subscription calls both, and the edge trigger will.

The runner is one builder now: `portsFor(principal, sessionId)` in main serves the mind
and every named session, where each had its own near-copy. Two things changed for a named
session in the merge: it carries the agent's `contact` port like the mind does, and it is
born from the roster's settings rather than from whatever an attachment had tuned the
mind to. `portsFor` stays in main until the sandbox provider and the row as config take its
process-bound inputs.

### A running turn's requests only append (2026-09-25) — LANDED

Opus 5.5 and Fable 5.1 bind a thinking block's signature to everything its request held
before it; an account created on or after 2026-08-31 gets a 400 when a replayed block's
prefix changed, an older one only has the mismatch recorded. The anchor broke it on every
step after a turn's first tool call: it was rebuilt each request and sat only on the newest
user turn, so the previous step's anchor vanished from where its thinking had read it. A
probe against `claude-opus-5-5` with `drop_block` reported `thinking_dropped …
prefix_binding_mismatch` for that shape and nothing for the append-only one. A step that
calls a tool now records its anchor (`extra.anchor`) and render places it again ahead of
the step; `render.test` checks each request of a three-step turn against the next, block
for block. The transport sends the controls beta with `drop_block` (the live smoke runs the
replay on Opus 5.5 under `error`) and logs `input_transformations`.

Thinking is requested with `display: "summarized"`: Sonnet 5 and Opus 5.5 default to
`omitted`, which logged empty blocks with only a signature, and the display bills the same
either way.

Two of the three prefix edits left open here landed the next day ("A checkpoint is a turn
between turns", below). Still open: a docs change mid-turn rebuilds the system prompt.

### A checkpoint is a turn between turns (2026-09-26) — LANDED

The append-only fix above held on the plain loop, and the warning kept coming. A run on
Opus 5.5 (chiche, 2026-09-26T03-24-21) showed the two edits it had left open: a
checkpoint inside a five-minute turn dropped all nine of the turn's replayed thinking
blocks on every step for its last hundred seconds — the summary lands at the head of the
window, under every block the turn replays, even when it covers closed history only, which
that one did (the turn weighed far under `compactTurnAt`) — and a message that landed
while a step's call was in flight dropped that step's block on the four steps after it.
The usage rows said the cache was not the casualty: one write after the checkpoint, near
full reads after; what the model lost was its own reasoning.

Three changes. A checkpoint runs only between turns: `compactionSpan` is null while the
trailing chain is live, whatever the window weighs, and `decide` gains a fourth verdict,
`compact`, taken after every other derivation — the closing's own insert is the look that
finds nothing owed and the window over budget, so the gap after a turn is when a
checkpoint runs, and input never waits behind one (nu no longer checkpoints before a
think; `checkpoint` is its own turn in nu, with the same ladder, meter and stream).
`compactTurnAt` is gone, `compactAt` is a soft budget, and the one hard ceiling is the
API's: a request refused as "prompt is too long" (the error as the last row) makes the
next look `compact` under any budget, and a dead turn — error or cancel as its last row —
is covered whole, chain and input, so nothing replays under the summary and the record
carries what the turn was asked, what its tools found and how it ended; the summary's
insert then wakes the think over the record. And a tool step records the horizon its
request read (`extra.consumed`, beside `extra.anchor`), so `weldOrder` places an event
newer than the horizon and older than the step after the step's group — the first request
that could carry it — instead of under its thinking. `render.test` checks the three-step
turn with a line landing during step 2, `compact.test` the running, closed, dead and
refused windows, `xi.test` the verdict's place in the order, and the integration test the
two gaps of a two-exchange conversation.

chiche's side: `compactTurnAt` leaves its config, and a checkpoint arriving on the door in
an idle gap is not work the voice reports on.

### The agent row is enough to run xi (2026-09-25) — LANDED

The registry row carries `settings`: the catalog funnel's whole result past the identity
columns — `maxTokens`, `tools`, `rules`, the backlog floor `since`, the attention knobs,
`gateHours`, the compaction thresholds — with the nulls the funnel keeps on purpose
(every tool, never sleeps, an ask stands). `compileRoster` compiles the catalog into
rows, `syncAgents` mirrors them (migration v11 adds the column), and main builds each
`AgentConfig` by reading the table back through `configOf`. Explicit principals compile
to rows the same way and take the same round trip, so the suites prove the row is enough:
a field it cannot carry fails a test. What stays in code is what no row can hold — `home`
is the data root's folder for the agent, and a test's `gate` and `retryDelaysMs` are a
function and a pace.

### One sandbox provider owns the exec plane (2026-09-25) — LANDED

`Sandbox` (`src/sandbox.ts`) is the exec plane's provider: `forAgent(id).session(sid)`
answers a session's `exec`, `ambient`, `stand`, `reap` and `files`, and `close` reaps
every shell and stops the proxy. `openLocalSandbox` is the local one — the egress proxy
and its trust bundle, one ground per agent, one shell per session, the file scope beside
the shell — and main holds only the provider: the proxy, the bundle, the grounds, the
shells map and `filesOf` left main together, since all of them exist for bash. The file
scope rides with the sandbox because it names the ground the uid can read; the edge tier
runs without any of the three ports, and a remote sandbox answers all of them.

### The runner is a module (2026-09-25) — LANDED

`runnerFor(host, agentRow, sessionId, seams)` (`src/runner.ts`) builds a session from
the store, its agent's row and a `Host`: the ports a host wires once — the policy per
session, the history law, the stock transport per agent, the sandbox, the address book,
the media loader, and the delta and decision fan-outs. Without a sandbox the session has
no `exec`, `files` or `ambient`, which is the edge tier's shape; `home` is the sandbox's
fact. `configOf(row, sessionId)` is the row as the config a session runs with, and the
seams (`gate`, `retryDelaysMs`) ride beside it from code. main works over rows now: the
roster is what `agents()` returns, and main's own part is the `Host` it builds — the
metered transports and the door's fan-outs.

### The files port (2026-09-25) — LANDED

`Files` (`src/store/media.ts`) is what `send({files})` and a tool's attachments resolve
through: `resolve(ref)` answers the `FilePart` a reference sends as, async, and throws for
a reference that does not exist or points outside what the agent may attach. `localFiles
(scope)` is the local adapter — the scope check, the stat and the mime sniff over this
filesystem — and the sandbox session carries the port beside its `home`, so the file
scope left main's runner with the rest of the ground. Without a files port xi resolves
over the process's own filesystem, unscoped, which is a test's shape.

### Docs are addressed by a handle (2026-09-25) — LANDED

`DocHeader` (`src/store/docs.ts`) is a row of the `docs` table: `scope · kind · name ·
description · load · handle`, in place of a free-form frontmatter map and a substrate
path. The handle is the adapter's word for the doc, one string: render prints it over an
inlined body and in the index line, and the agent's read takes it as printed. The file
adapter computes it as the way from the agent's folder to the file, so render does no
path arithmetic and the prompt is byte-identical.

Two columns the §8 table used to list are dropped, decided the same day. `write` (who
may change the doc) duplicated the substrate's own rule — RLS on the table, unix
ownership on files — as a column nothing enforced. `version` (a counter for detecting a
lost update) is unnecessary because the edit primitive names the text it replaces, the
way `aedit` does: text a concurrent edit changed matches nothing, and the editor is told
to re-read. A file has no counter to offer either, so the column would have been optional
on the very tier that writes docs most.

### The store suites run over a substrate (2026-09-25) — LANDED

`src/store/suite/` is the store's contract as tests. Each port area's tests are a
function over a `Substrate` (`suite/mod.ts`): `fresh()` opens a `Store` nothing has
written to, `open()` on it is one process's handle — the cross-process cases are two
handles on one store — and `vault()` is the same store's credentials. `sqlite` is the
local substrate (a temp folder laid out as an org's data root), and every
`src/store/*.test.ts` runs its area's suite over it beside the tests that are SQLite's
own: the v6 and v9 migrations, the timestamp index, the busy-timeout wait, the
heartbeat-only locker, and the worker-thread merge of one credential row. The timers'
two-clock claim tests moved onto two store handles from a raw table of their own, so
they run against any adapter. The count is unchanged: 133 store tests before and after.
The Postgres adapter is done when it is a `Substrate` these suites pass; the docs port's
tests stay on the file adapter, since they exercise discovery over a folder.

### The Postgres adapter (2026-09-25) — LANDED

`src/store/pg/` implements every store port on Postgres, and passes all 81 tests of the
store suites against a local `postgres:17` (plus six of its own: the SQL restatements of
`fold`, `same_handle`, `digits`, `routed` and `json_patch` held to the code's answers, two
processes opening one store at once, two vault handles merging one row). Run it with
`LIQUEN_TEST_PG=<url> deno test -A src/store/pg.test.ts`; each test's store is a schema of
its own, dropped at the end. Without the variable the file registers one ignored test.

Decided while writing it:

- **The schema is SQLite's, not an idealized one.** `id` stays `text` (tests name their
  own ids, `"01"`; the column default is a `uuidv7()` defined in SQL, which Postgres 18
  ships), timestamps stay ISO text, JSON is `jsonb`. Every text column is `COLLATE "C"`:
  the test database's `en_US` collation sorts `slack:T1:U7` after `slack:T1:org`, which
  SQLite does not.
- **Writers take turns** on a transaction-scoped advisory lock, and the id is minted
  inside it, so `ORDER BY id` is commit order as under SQLite's write lock. A publish,
  `setDelivery` and the sweep are the writer sections. The lease a turn ends under is read
  `FOR UPDATE` in that transaction.
- **The tail's seed is a query**, and `subscribe()` returns before it lands. Every write
  this process makes waits for the seeds in flight, which keeps "a publish after
  `subscribe()` returns is delivered" exact within a process; across processes there is no
  order to keep.
- **The view definitions are the last opener's.** SQLite's roster views are `TEMP`, per
  connection; a pooled Postgres client cannot hold those, so opening a store runs `CREATE
  OR REPLACE` for functions and views, under an advisory lock on the schema's name.
- Shared with SQLite now: `src/store/events.ts` (row mapping, the read builder over a
  `Dialect`, the offer and cut rules of a write), the row mappers of each port, and the
  locker, which runs over `LeaseRows`. `aliases()` and `enrolled()` state their order;
  the empty law is `FALSE`, a boolean on both engines.

### The two engines answer alike (2026-09-25) — LANDED

Three places where the adapters had parted:

- **`fold`** stripped the Latin combining blocks on Postgres, where the code strips every
  `\p{M}` — an Arabic name with harakat folded differently on each engine. Postgres's
  regexes know no Unicode property, so the SQL function's bracket expression is the
  property enumerated: `marks()` walks the code points once per process, under the
  same runtime that applies `\p{M}` in `foldName`, and the Postgres suite holds the two to
  the same answers on Arabic, Devanagari and Hebrew names.
- **A NUL** in a draft made `jsonb` refuse the row, where SQLite stored it. It lands as
  U+FFFD now (`scrub`, on every draft and delivery patch): a message is not refused for one
  byte the wire let through.
- **A non-numeric `error_code`** — out of the contract, which says number — was retried by
  SQLite, where text compares above every number, and left standing by Postgres. The
  SQLite sweep tests the JSON type now, so both engines leave it: a code the ladder cannot
  class is no class.

### The Postgres schema carries its version (2026-09-25) — LANDED

`schema_version` is one row of the schema, stamped `VERSION` (`src/store/pg/schema.ts`)
when a store is created. `prepare` runs at every open, under the schema's advisory lock:
a store behind the code's version takes the `RAISE` steps between — the ALTERs the DDL's
`IF NOT EXISTS` cannot express, run before the DDL so a replaced view finds its columns —
then the whole DDL, then the stamp; a version with no step is raised by the DDL alone. A
store ahead of the code is refused with the two numbers, so an org rolled back does not
write a newer schema with older statements. One `prepare` sets up the log's tables and the
vault's together, as one file holds both on SQLite, so either opener raises the store.

### The store is wired through the catalog (2026-09-25) — LANDED

`system.database` names the store: null is SQLite in `data/log`, a Postgres URL
(`postgres://user@host:5432/db`, `?schema=` for one schema of it) is the adapter above.
The URL carries no password — `readConfig` refuses one — and the driver reads
`PGPASSWORD`, libpq's own name, so the scaffold's `.env` gains that line and the
`schedule` task loads the file like the others that open the store. `openStore(root)`
(`src/store/mod.ts`) reads the catalog and answers a `Store` — `log()` and `vault()` —
and it is the one way in: main (through the catalog it was handed; a test's explicit
principals bring none and run on SQLite under their data root), the scheduler, the proxy
door, every connector's ingest, dispatch and connect flow, and the sandbox's proxy, which
now takes the store from main. The connector seam exports `openStore` and no longer the
two engine openers, so an org's own connector opens the store where the catalog put it or
does not compile.

`liquen status` printed its tables by opening `log.db` itself; it reads through the ports
now, so it prints the same from either engine. Two reads were added for it, on both
adapters and in the suites: `memberships()` (every enrollment, ended ones stamped) and
`armed()` (every wake, next first). The connections line lists the live map, as the
anchor sees it.

### The edge-tier plan is closed (2026-09-25)

The ten refactors that paved main, xi, nu and mu for the edge tier have landed, each in its
entry above: the async ports, the read policy as SQL, render's bytes from xi, the lease's
interrupt, the doc handle, the files port, the sandbox provider, main's roles as functions,
the agent row as config, and the store suites over a substrate. The Postgres adapter runs
those suites and is wired through the catalog. The plan's file is gone; what it alone held
is here.

The edge host inherits two debts. A trigger told the turn lease is held must re-enqueue
the session or leave it to `pg_cron`, as main owes a held wake one re-poke. `tune`
overrides live in memory as long as an attachment does, and the edge tier's attachments
are the doors' redesign.

Open, the build that follows:

- **The edge host.** The `pg_net` trigger that delivers each row, the `pg_cron` job that
  runs `tick`, the doors over HTTP, and the law installed as a role's row-level policy.
- **The database as the agent's durable substrate.** Without it an agent on Postgres
  keeps its docs as files and edits them with bash: the `aread`/`awrite`/`aedit` triad has
  no counterpart. It needs a `docs` table and its adapter behind the docs port, an agent
  identity the database can scope by, the `sql` tool through the one gate, and the triad
  as functions (`docs_read` truncating from the head with `aread`'s footer, `docs_write`,
  `docs_edit` anchored on the text it replaces).

Decided: a Postgres org may keep its docs as files. Where docs live is a switch of its
own, not implied by `system.database`, and a file org moving its store to Postgres keeps
its docs where they are.

The reference for the tool is open-bsp-api's `agent-client/tools/sql.ts`: five tools
(`executeSql`, `getDbSchema`, `sampleTableRows`, `selectAsCsv`, `bulkInsert`) over a
database the org configures, not an RLS-scoped store. Its introspection (tables, columns,
constraints, enums, and the comments `pg_description` holds) is what `db_schema` answers,
and the sample is a query the agent can write. `selectAsCsv` and `bulkInsert` are not
carried over: a row reaches a table through a statement the agent writes, and a file
reaches a doc through the agent reading it and writing what it read.

Decided: the triad's engines are SQL. `docs_edit` is `src/exec/edit.ts` restated in
PL/pgSQL (the conflict-marker spec, unique non-overlapping blocks matched against the
original, the trailing-whitespace fallback that matches in normalized space and splices
the original, BOM and CRLF kept), and `docs_read` is `truncateHead` with `aread`'s footer.
Each is held to the TypeScript by running its tests' cases through both, as `fold` is.
One unit differs and the port must answer for it: JavaScript offsets count UTF-16 code
units, Postgres counts code points.

Decided: **the tool is for docs, and it is three calls.** The model writes no SQL: the
database tier's substrate tool is `read · write · edit` by handle, the binaries' contracts
one for one, each a function the harness calls with bound parameters. No schema tool: a
fixed set of docs has nothing to introspect, and the prompt's index already lists them.
Raw SQL would need a login role per agent, because a statement the model writes can
`RESET ROLE` or overwrite a session setting; a call the harness builds cannot, which is
what lets one shared role serve every agent.

Decided: **the rule is row-level policy, Supabase's shape.** One role, `liquen_agent`,
NOLOGIN, created once per cluster and granted to the store's owner; the harness opens a
transaction, `SET LOCAL ROLE` to it, sets the agent and the conversation as settings the
policies read, and calls the function. The functions are `SECURITY INVOKER`, so the
policy on `docs` is the boundary and a bug in an editor's splicing cannot write past it.
An edge function calling through the platform's own gateway with the agent's token meets
the same policy. A role belongs to the cluster, not to a schema, so the tests share the
one name; it is created if absent and never dropped.

### The docs table, its policy and the three functions (2026-09-25) — LANDED

`docs` (schema version 2) is a row per doc, keyed `(scope, owner, name)`, holding the
whole text a file would — frontmatter included — so `kind`, `description` and `load` are
projected by the same parser on both substrates (`columnsOf`, `frontmatterOf` in
`store/docs.ts`). `openPgDocs` (`store/pg/docs.ts`) is the read port over it, and `as(ctx)`
is the agent's reach: `read · write · edit` by handle, `scope/name`, each one transaction
under `liquen_agent` with `liquen.agent` and `liquen.conversation` set for the policies.
The policy is the container's rule: read the two org scopes, the agent's own and its
conversation's; write the last two. `docs_read`, `docs_write` and `docs_edit` are
`bin/afs.ts` in PL/pgSQL — the head truncation with its footer, the blind overwrite, the
conflict-marker engine with its trailing-whitespace fallback mapped back to the original,
BOM and CRLF kept — and the Postgres suite runs `exec/edit.ts`'s cases through both,
past the BMP included, plus the read's windows against `aread`'s answers. A row an agent
may see but not edit says "not yours to edit"; one it may not write is refused by the
policy in the engine's words. `aread` of an empty file prints nothing, as the function does.

### The docs live where the catalog says (2026-09-25) — LANDED

`system.docs` is the switch: `files` (the default, wherever the store is) or `table`, the
docs table of the Postgres database `system.database` names — the catalog refuses `table`
without one. `Store.docs()` answers a `DocStore`: the read port, the bed the seeds go in,
and — on the table — `as(ctx)`, the agent's reach. main hands the reach to the runner as
the host's `reach`, and every session gets `read · write · edit` (`exec/docs.ts`) over its
own agent and the conversation it speaks in, beside bash when there is a sandbox; the
index line in the prompt names `read` where the shell's `aread` would not open a handle.
Seeding is over a `Seedbed` (`store/seed.ts`): `onFiles(root)` lays files and the empty
kind folders, the table's bed lays rows, and the if-absent unit is the folder on both — a
row under `skills/` is the org's say on that folder, so deleting every row of it asks for
the set again. `liquen init` seeds files (a starter catalog says so); boot, `liquen agent`
and a connector's door seed wherever the org's docs are. The Postgres suite seeds the
cascade into a table and lists it back as the file test does.

### A tool's attachment is pinned on its result (2026-09-26) — LANDED

Found by driving the disquería build: the builder fixed a sprite, `aread` the same path
and saw the old picture, then spent 45 s suspecting a cache and renaming files. The
memoized loader keyed by uri assumed content-named files; a tool's attachment is a
workspace path that changes under it, and the two ways it could fail — the memo hit
(the old picture answers the new read) and the memo miss (every earlier result silently
shows the new one, and the prefix moves) — both rewrite what the model saw. On the edge
the memo does not exist at all, so the fix could not be a better cache. `Files.snapshot
(part)` reads the bytes the moment a tool attaches them and xi pins the block on the
`tool_result` (`extra.media`, keyed by uri); render (`pinnedMedia`) takes a result's
picture off the result, before the port's table, so the port is never asked for a tool's
path. The closing that turns the cycle into history sheds the bytes in the same
transaction (`PublishOptions.shed`, both adapters): the rows keep their markers, the
window read stays light. Received media is untouched — content-named on the shelf, where
the memo is right.

### Cloudflare Sandboxes are the first remote exec plane (2026-09-26)

main stays on the Supabase side; a remote sandbox is only where an agent's bash runs. The
first provider is Cloudflare's Sandbox SDK, because its outbound handlers put the egress
proxy where no provider without them can: Worker code beside the container, which every
HTTP and HTTPS request passes through (HTTPS intercepted with a per-sandbox CA whose key
never enters the container), with parameters the Worker sets per sandbox. The agent's
identity at the proxy is then the platform's word, not a secret the sandbox holds.

The alternatives, for the record. E2B has an allow/deny firewall and per-host header
injection from stored secrets; Deno Sandbox and microsandbox swap placeholders for
secrets at their own proxy, which is our model. Keeping our proxy for a provider without
handlers means making it reachable from the provider's cloud, and then something must
say which agent is calling: a proxy token in the agent's env leaks with one `env | curl`;
a relay holding it as another user is exactly as strong as the user boundary inside the
VM (E2B's default user has passwordless sudo); a connection our side dials INTO the
sandbox, on a port the provider guards with a token only the creator holds, leaves
nothing in the sandbox worth taking. That last is the shape for a provider without
handlers.

Decided: the provider is a **gateway Worker of ours**, in this repo (`sandbox/cloudflare/`,
a wrangler project beside the Deno package, not published to JSR). A sandbox is reachable
only through a Durable Object binding and the outbound handler is Worker code, so the
gateway exposes the exec plane over HTTPS behind a bearer token main holds (the one
secret in main's environment), and later hosts the handler. **One sandbox per agent**, as
the local ground: sessions are shells on it, the cwd tracked on our side and sent with
every call. **A workspace lost to sleep is accepted** for now: docs are on the table, the
workspace is scratch; how often the loss bites decides persistence (R2 backup, a mounted
bucket, `keepAlive`).

Phase 1, the sandbox working with no credentials in play, ran (the next entry):

1. The gateway: the container on Cloudflare's sandbox image plus deno and the
   `aread`/`awrite`/`aedit`/`fetch` shims pinned to the package version; a JSON API (exec
   with cwd, env and timeout answering output, code and the final cwd; background jobs;
   a file's bytes; destroy); egress open, no handler.
2. `openCloudflareSandbox(url, token)` implementing `Sandbox` over it: `exec`,
   `ambient`, `stand`, `reap`, and `files` fetching the bytes into the media store.
3. `system.sandbox` in the catalog, `local` or `cloudflare` with the gateway URL; the
   token in the environment; `cloudflare` requires `system.docs: "table"`, since docs on
   files sit on main's disk where the sandbox's `aread` cannot reach them.
4. A suite against a live gateway, gated on an env var as Postgres is: exit codes, the
   sticky cwd, timeouts, a background job and its reaping, the triad round trip inside
   the sandbox, `fetch` to a public URL, a written file read back, cold start, what
   survives a sleep. Then one live turn from a local main with a Postgres store.

Open, phase 2 — the proxy as the outbound handler:

1. `proxyRequest` as the handler, the agent from `setOutboundHandler`'s params.
2. Handles named by the credential row and checked with `frontedFor`: a Worker isolate
   keeps no in-memory handle table.
3. The vault through Hyperdrive, the refresh under `SELECT … FOR UPDATE`: isolates do not
   share the broker's in-flight map, and GitHub rotates a user grant's refresh token on
   every use.
4. Deno trusting Cloudflare's CA in the image (`DENO_CERT`); whether tools that verify
   against their own roots survive interception of every host.
5. `enableInternet = false` once the handler is the only way out.

### Phase 1 ran: a turn on a Cloudflare sandbox (2026-09-28)

The gateway is deployed at `liquen-sandbox.<account>.workers.dev` (Containers need the
Workers Paid plan; the first deploy leaves the application `provisioning` for two minutes,
during which every start fails with `pool error`). The live suite passes on it, and a
local main with the docs on a scratch Postgres ran turns through it: `read` off the table,
`bash` in the container, a file written in one turn read back in the next. What the live
run showed, each now carried by the code:

- Cold start: 2 s from the first exec to its answer. A shell call is 2–5 s round trip
  from here; `fetch` is 5.5 s, most of it Deno starting.
- The bridge's exec stream stays open while any child holds the output pipe, so a plain
  `sleep 30 &` would hold the call for 30 s. The remote shell's script sends the command's
  output to a log file and reads the file back, so a background job holds the file, and
  the call returns when the foreground is done.
- The container's init (`sandbox`, PID 1) does not reap orphans: a finished job stays in
  the table as a zombie until the container goes. A job is live while its group has a
  member that is not `Z`; the zombies themselves accumulate for the container's life.
- `GET /file/<missing>` answers 200 with an empty body, the same as an empty file; an
  empty read asks `test -f` to tell them apart.
- An attach (`cli`, `repl`) tells the session's shell to stand where the principal stands,
  `Deno.cwd()`. That path is on this machine; in the sandbox the shell stands in the
  workspace whoever is connected.
- No `/etc/cloudflare/certs` CA is in the container without an outbound handler; Deno and
  curl reach the world on the system roots.
- The container sleeps 10 minutes (`sleepAfter`) after the last request, whatever runs in
  it: a sandbox given a detached `sleep 3000` and a file, then left without requests for
  13 minutes, answered the next call from a fresh container, both gone. The SDK counts
  requests in flight, never processes; an exec whose stream a job holds open counts as in
  flight, which is how a raw `sleep 1200 &` kept another sandbox up for 26 minutes. So an
  agent's background job lives only while the agent keeps calling. `keepAlive` would hold
  a container until someone clears it, so a main that dies holding it bills forever; the
  window is bounded instead: `system.sandboxSleepMinutes` (10) rides every call as
  `x-sleep-after`, the gateway sets it on the container that answered, and the ambient
  block tells the agent, whose own calls, scheduled wakes included, keep a job alive.
  Measured: a 30-minute window kept a job and a file past 13 quiet minutes; a 1-minute
  window stopped the container inside five and a half, not one — the SDK checks the
  deadline on an alarm that sleeps up to three minutes, so a window shorter than that is
  kept late.

The docs-table tools never reached the model: `agent.tools` in the scaffold names four
(`search`, `schedule`, `cancel`, `bash`), and the offer is filtered by that list, so
`read`, `write` and `edit` were absent until the scratch org set `tools: null`.

### The harness keeps the sandbox's life (2026-09-28)

The ambient probe was a gateway call at every step, so a busy agent's sandbox never slept
even when the agent had stopped using it, and an agent that only chatted started a
container at its first step. Now main holds a lease per sandbox (`lease` in
`src/exec/gateway.ts`), and one knob sets two limits:

- **Soft, main's.** The agent's first bash call starts the sandbox. Only bash moves the
  clock: the sandbox is on while a call runs and for `system.sandboxSleepMinutes` after
  the last one ended. The probe runs only while it is on, and the first step past the
  window stops the container (the bridge's `DELETE`). There is no timer: a quiet agent
  takes no step, and the gateway's limit covers that.
- **Hard, the gateway's.** The same window rides every request as `x-sleep-after`, counted
  from any request, probes included. It is never earlier than main's, so it only acts when
  main is quiet or gone, up to three minutes late (the SDK's alarm).

The anchor says `sandbox: off · a bash call starts it`, `sandbox: idle · stops in 6m ·
jobs and files go with it`, or, once per session, `sandbox: restarted · stops in 6m ·
earlier jobs and files are gone`. A restart is a container found without the `/tmp`
marker while the lease is warm, by a bash call or the probe; a start after main's own stop
is none. A stop or a restart forgets the sessions' jobs, whose pgids a new container may
reuse. A file read while off answers "no such file" without starting a container.

Measured live: the stop past the window took 1.1 s, and the note file was gone. The next
bash call started a new container (a different PID 1 start time) in 4 s, and no restart
was reported. The exec suite passes against the gateway (68).

### A daily quota is not weather, and a refusal keeps its words (2026-09-27) — LANDED

Found in a chiche run with a child: the builder (`gemini-3.8-flash`, a free-tier key)
used up its 20 requests per day mid-build. Each wish then sat 123 s and 132 s with no event —
the Interactions client's own retries on a 429 (5 requests, 8 s apart, measured on a
local server) under nu's ladder (3 attempts, 5 s and 20 s) — and ended in `429 API error
occurred: {"httpMeta":…}`, which told the voice nothing, so it went on promising the game.
The API sends a refusal as an event stream (`event: error`, `data: {"error":{…}}`) the
SDK does not parse; `explained` in the Google transport reads the server's words from the
raw body, and `retryable` gives up at once on a quota counted per day (the API says "limit:
20 requests per day on Free Tier", measured). What stays: the SDK's own 32 s before the
error reaches nu, since it retries on the status alone.

### Local is a team chat: `send` opens rooms, addresses wear no prefix (2026-09-28) — LANDED

Agents could reach each other one pair at a time — `send(to: "bo")` made the pair's room —
and nothing could open a room of three. Now `send(to:)` takes a `,`-separated list, each
part resolved as a single recipient is (an agent's id, a session address, the roster's
name for an agent — `Laura` reaches agent laura, and a name two agents answer to is
refused with both named), and the list is a local room: unnamed, a DIRECT room whose
address is its sorted members joined by `,` (`mind@ana,mind@bo,mind@cy`, the sender always
in it, up to 8 besides — Slack's `conversations.open` takes 1 to 8 users and adds the
caller, one rule on every service); with `subject`, a room of its own — `ops` a private
group, `#ops` a public channel — at a minted address, its name and kind in the new
`conversations` table (both engines; a local name is unique per org by a partial index),
every member enrolled. A name that exists with these very members is that room; with
other members the send is refused and names the address; `subject` on a direct room, or
one that differs from a room's name, is refused: `send` creates and never manages —
join, leave and rename are a follow-up verb. A list the roster does not answer to stays
whole for the wire (a mail to several addresses was already one conversation); one that
mixes agents and strangers is refused. The whole `to` is tried first — a known conversation,
a room by its name — so a copied address in any order lands in the same room.

`route` (§4) reads a direct room's members off the address and asks the memberships for a
group's, so a named session wakes in either; a mind sees a room through its enrollment as
ever. A channel's history is every agent's to `search` (`historyFor` gained the public
branch); its window, wake and writes stay its members'. A broadcast (a calendar) is
refused as a send target.

Conversation addresses wear no prefix anywhere now: `dm:` is gone, and a calendar is
addressed by its id (its merge key keeps `calendar:`, as every external id keeps its
service word). Migration v12 (SQLite) and v3 (Postgres) rewrite events, memberships and
timers in place. A pre-existing org's doc folders under `conversations/dm:…/` and media
under `conversations/dm_…/` are files the store does not rewrite: rename them by hand,
`dm:a:b` → `a,b` (media: `dm_a_b` → `a_b`).

Decided along the way, recorded for the follow-ups: `direct` covers im AND mpim (a fixed
roster, any size, member-defined); `group` and `channel` are rooms whose members change,
and are what the table is for; `kind` is never counted from members. The table holds
local rooms only — a wire room's facts ride its events, and a connector gains nothing
from a copy it cannot keep in sync. Mail threads as groups (a Cc added mid-thread moves
the thread to a new `direct` conversation today) is its own rework.

### Ctrl-C in the REPL cancels the running turn (2026-09-28) — LANDED

The REPL follows the door's turn edges (`status` lines, which it read and dropped before):
Ctrl-C while the session is busy sends the door's `control` cancel, the same request
`/cancel` makes, and leaves the typed line as it was; while idle it clears the line, as a
shell's does. The line editor offers Ctrl-C to its surface first (`interrupt`). A tail
that opens mid-turn gets the busy edge it missed: the door keeps which sessions are
between a busy and an idle and pushes `busy` on the tail's open, so a REPL attached late
can still cut the turn it walked in on.

The hard stop is the door's alone. Ingest reclassifying a principal's "stop" typed on a
chat surface into a `control` row, which DESIGN promised and nothing built, is dropped:
that word is a `message`, the soft stop, and the model decides what to drop.

### The command line reads as one (2026-09-28) — LANDED

- `liquen connect --remove <service>:<address>` takes a grant back, the target as `liquen
  status` prints it (`connect/remove.ts`): the row soft-deleted, its secret out of the vault
  (`Credentials.delete`, both engines) unless another live connection shares it, and
  `connections.<service>` out of the catalog with the service's last connection
  (`undeclareConnection`). A token grant has no row and is removed by its vault key; the
  harness's own keys (`media:sign`) are no target.
- `liquen connect` bare prints its usage, naming the org's doors, as `agent`, `schedule` and
  `cli` already did; the map is `liquen status` alone.
- `liquen start -D` detaches: the supervisor in its own session, its bytes appended to
  `data/run/liquen.log`, the prompt back once it holds its lock. On a terminal each process's
  tag has its own color.
- Found: an org's task list is frozen at `init`, so `liquen` bare named only the commands of
  the release it was made from (`~/new` had no `schedule`, `stop` or `update`). `liquen
  update` now syncs the tasks from the release it lands on, and the scaffold's tasks carry
  descriptions, so `liquen` bare reads as a usage.
- `lq` is installed as a second name for the same command (`deno install -n lq`); no widely
  used tool holds it.

### Every connect door closes with what to do next (2026-09-28) — LANDED

The Microsoft and Google app doors print the whole portal walk before they ask for
anything (`appGuide`): Entra's registration, secret, delegated permissions ticked by hand
and admin consent; Google's project, the APIs its scopes reach, the consent screen's
audience and the client. Both lists are read off the catalog's `scopes`, the ones a
sign-in asks for. Every door closes on one `next:` list (`printNext`): the app doors name
the account door, and a door that wrote a fronted grant (Google, Microsoft, GitHub,
token) names `liquen start`, or `liquen stop` then `liquen start` when the org is up
(`startStep`), because main picks the rows it fronts at boot and the supervisor reads the
catalog once. Microsoft's account door also names `notificationUrl` while it is null.
Slack's and GitHub's owed pieces moved onto the same heading.

### `search` narrows to one account (2026-09-28) — LANDED

`search(connection:)` keeps only the rows that rode one of the agent's accounts, named
the way `send(connection:)` names one (`accountNamed`: the `<conn>` name, any part of it,
or the address); an account nobody wears, or a name two wear, is the call's error with
the agent's accounts listed. The store's read already filtered on the connection; the
tool now exposes it.

### A mail thread is a conversation (2026-09-28) — LANDED

A mail conversation was the set of other parties, comma-joined, with the subject a label
on each row: a Cc added mid-thread moved the thread to another conversation, every thread
with one person shared a room, and a new subject to the same people opened nothing. Now a
thread is a `group` addressed at its ROOT, the Message-ID of the message that opened it,
and named by its subject (`Re:`/`Fwd:` off). `threadRoot` reads the root off a message:
the conversation the log already files the answered message under, else `References`'
first id, else `In-Reply-To`, else the message's own id — so a reply joins the thread
however its client spelled the headers, and a thread the log holds is joined at the log's
word. Both wires parse `References`; the poll gets the log to read (`PollIngestDeps.read`).
Every row keeps its recipients (`extra.mail`: To and Cc), and a send into a thread goes to
the CAST — everyone the thread's rows name but the account, senders included — answering
the line `re` names or else the thread's latest, under `Re:` its name, with `References`
root-then-parent. A send to addresses opens a thread: the dispatcher mints the id, and
the row MOVES to it (`DeliveryPatch.conversation`, both engines), where the replies will
land. `send(subject:)` names the conversation a first send opens, on mail as on a local
list; on a conversation that wears another name it is refused — a send carries no rename,
a new subject is a new thread. `conversation.thread` is stamped by nothing now.

Migration v13 (SQLite) and v4 (Postgres) file every mail row by thread: the reply chain
walked up through the log (`MAIL_THREADS`, a recursive CTE per engine), the furthest id
reached the root — the last the log holds, or the one answered and never seen — the
subject the name. Attachments already on the shelf stay where they are (a file part's
URI is absolute); new ones land under the thread's root. Timers armed in a mail
conversation keep their old address.

### The `conversation` tool: a local room's members and name (2026-09-28) — LANDED

`send` opens rooms and never changes them; `conversation(action, which?, who?, name?)`
is the verb that does. `show` with no `which` lists the agent's rooms and the public
channels (each with its members and whether the agent is in it); with one, the room.
`join` enters a channel (a group needs a member's `add`), `leave` leaves, `add` and
`remove` take `who` — agents by id, name or session address, `,`-separated, as `send(to:)`
takes them — and `rename` takes `name`, the kind kept (`#` is what a channel wears, not
what makes one; `renameConversation` in both engines, the name unique as at creation).
Any member may act; taking yourself out is `leave`. The last one out closes the room
(`closeConversation`: soft, the rows stay, the name is free). Every change is said in the
room as the agent's own line — `added mind@cy`, `renamed to ops-q4`, `left` — so the
members read it where it happened and the one just added wakes on it; a leave is said
before the leaving, the one write the law would refuse after. A direct room is its
members and takes no change; `which` on a wire conversation is refused, its members
being the wire's. The tool joins the offer the way `send` does: named in an agent's
`tools`.

### One public door: `edge.publicUrl`, the edge process, the tunnel as an argv (2026-09-28) — LANDED

Every address a service is handed now hangs off one base by path: `<edge.publicUrl>/
<service>/ingest` is where it pushes, `<edge.publicUrl>/<service>/oauth/callback` where
its sign-in returns (`ingestAddress` · `callbackAddress`, `src/edge.ts`). The org asks one
thing of whatever puts it on the internet — publish `edge.port` at that https address —
so cloudflared, ngrok, Tailscale Funnel, a host's nginx and a cloud's function router are
all the same tool to it, and none is named in the harness. `edge.tunnel` is an argv that
`liquen start` keeps alive beside the org (a `Proc` is a name and a command now, not a
module); `edge.port` (8787) is what it publishes. The edge process stands behind that
port under a `publicUrl`, one more child of the supervisor: it reads each connection's
spec for `ingestPort` and `oauthPort` and forwards `/<service>/ingest/…` to the ingest
with the prefix stripped, `/<service>/oauth/…` to the door with the path as it came,
answering 502 with the port's number when nothing is there. On the edge tier the same
grammar is a function per service under the functions base, and nothing forwards.

The doors derive the address instead of asking for it. The Google and Microsoft app rows
lose their pasted `redirect_uri`; the guides print `callbackAddress`, the account doors
send it, and the loopback callback reads `http://localhost:<oauthPort>/<service>/oauth/
callback` — the same grammar as the public one, so an app registered before this entry
needs the new spelling added to its redirect URIs. Slack's manifest carries
`oauth_config.redirect_urls` when the org has a public door, and the user door refuses
without one. GitHub's form link turns the webhook on at `<publicUrl>/github/ingest`.
Teams' `connections.microsoft.notificationUrl` is gone: the keeper dials
`ingestAddress(publicUrl, "microsoft")`, every subscription record carries the `url` it
was made for, and one made for another address is deleted and made anew — the gap where a
changed address never reached a live subscription is closed. Every ingest names itself to
a `GET /` (`serveIngest`, the middle word of its knob), which is what `reached` reads:
the GitHub app door and the Microsoft account door fetch the address they just handed
out and print whether it answered as the service, so a tunnel that is down, aimed at
another port or in front of another org is said at the terminal, not by a webhook that
never arrives.

Left out on purpose: capturing the random hostname a quick tunnel prints. It is one
tool's output format, and it changes on every restart, which breaks every redirect URI
and webhook already registered — only a fixed hostname works as `publicUrl`. WhatsApp's
`ingestUrl` stays as it is: the bridge's private address for this org, which may be a
Docker alias no tunnel ever sees. A door that is a one-shot process (the sign-ins) is not
checked end to end; the link the human opens fails visibly if the path is down.

### One port: the connectors listen on sockets, the edge always stands (2026-09-28) — LANDED

The org binds one port, `edge.port`, and nothing else. Every connector serves its ingest
on a Unix socket under the org's own folder, `data/run/<service>.sock`, and a sign-in door
on `data/run/<service>-oauth.sock` while it is open (`socketOf`, `src/edge.ts`;
`serveSocket` · `serveIngest` · `serveLeg`, `src/connect/serve.ts`; `serveDoor`,
`src/connect/door.ts`). The location is the whole address: `ingestPort` and `oauthPort`
are gone from every connector spec, `checkPort` from the catalog, `freePort` and
`pickPorts` from the doors, and with them the port-moving lines a door printed on a busy
machine and the `port in use — set connections.<x>.<knob>` restart loop. Two orgs on one
machine collide on `edge.port` alone. A socket somebody answers on is refused
(`already served`), a file nobody answers on is a run that ended and is replaced, and a
path past `sun_path`'s length is refused in a sentence at bind time.

The edge is one child of the supervisor always, not only under a `publicUrl`, and it
forwards each path to the socket the grammar names through a Unix-socket HTTP client
(`Deno.createHttpClient({ proxy: { transport: "unix" } })`, one per socket, cached), so
its door table and the spec import it needed are gone. Whatever dials the org on this
host dials the edge: the loopback callback reads `http://localhost:<edge.port>/<service>/
oauth/callback` (`callbackAddress(edge, service)`), the whatsmeow bridge posts to
`http://localhost:<edge.port>/whatsapp/ingest` (`ingestUrlOf(cfg, edge.port)`; `ingestUrl`
still overrides it for a bridge in a container), and `gh webhook forward` targets
`http://localhost:<edge.port>/github/ingest`. `ingestAddress(base, service)` takes the
base the dialer can reach — `publicUrl`, or `localBase(port)` — and the callers that need
the internet (Teams, the Slack Events URL, the GitHub webhook) check `publicUrl` for null
themselves.

Two doors change order. The Google and Microsoft account doors need the org running,
because the callback lands on the edge: `requireEdge` (`src/connect/declare.ts`) probes
`edge.port` and waits the way `requireIngest` waits on the socket, so `liquen start` in
the next terminal lets the door go on. The loopback redirect URI moved with it, from the
connector's port to `edge.port`: an app registered before this entry needs
`http://localhost:8787/<service>/oauth/callback` added to its redirect URIs. Every org's
`config.jsonc` loses its port keys, because an unknown key is a boot error.

Kept: Slack's Socket Mode and the polls, which go through no socket and no edge; the
GitHub xproc test now dials the child's socket instead of scraping an announced port.

A custom connector reaches the edge the same way, with nothing to add to it: the edge
routes by the grammar, so `serveIngest` and `serveDoor` under the connection's name are
the whole of it. `serveDoor`, `doorAddress`, `oneShot` and `openBrowser` are exported
through `@liquen/liquen/connector` for an org's own sign-in door, and a connection whose
name the edge cannot route (`acme_crm`, `Acme`) is a boot error instead of a connector
that starts and is never reached (`SERVICE_NAME`, `src/config.ts`).

### Slack and Teams read the gap back: the log is the cursor (2026-09-28) — LANDED

Neither wire holds what it could not deliver. Slack drops an event that has no socket to
take it and gives up an HTTP delivery after minutes of retries; Graph retries a notice for
a few hours and lets a subscription lapse after three days. A laptop closed for a night
lost every message, join and leave in between, and nothing ever filled it. Now both
ingests read the gap back from the history APIs, and the CURSOR IS THE LOG: the newest row
the log holds at the account's anchor is where the listening stopped, the newest row in a
room is where that room stopped, and the API is asked from there. Nothing new is stored to
know where to resume, an account with no row at all was never heard and is left alone,
and a workspace connected an hour ago catches up from its connect note.

Slack (`src/connect/slack/catchup.ts`): at boot on either carrier, and whenever a socket
comes back after more than five seconds — a `disconnect` refresh now opens the successor
before the old socket closes (`slackSocket`, the carrier's `onOpen` says how long it was
down), so a routine refresh leaves no gap and asks for nothing. `users.conversations` on
the bot's token and every bound user's gives the rooms and, per room, the tokens that see
it — the delivery's `authorizations`, so the read-back anchors and enrolls as the events
would; a user token's list is that member's membership now, and the leaves the gap
swallowed are deleted from it. `conversations.history` from the room's newest row, and
`conversations.replies` for a thread whose `latest_reply` is newer, through `mapMessage`.
Every Slack row is now stamped with the message's own time (`slackTime`), live too, so
the read-back and the live delivery of one message are one row and the batch reads in the
room's order. Internal apps keep the standard rate limits; a 429 is waited out once.

2026-10-27: one room's refusal used to be the workspace's — the sweep threw on the first
room `conversations.history` refused (`channel_not_found`, every boot on one live
workspace) and dropped what it had read, so no restart ever caught anything up. Now each
room tries its tokens in listing order, a room none reads is skipped and named
(`onSkipped`: `catch-up skipped N room(s): …`), and the rest is published; a second 429
still stops the sweep, after publishing what was read.

Teams (`createTeamsCatchUp`): at boot, with or without a public door — the one poll the
terms allow, once per process — so an org with no `edge.publicUrl` now hears Teams at
every restart instead of never. Per grant, from its newest Teams row (mail and calendar
rows share the connection and are filtered out): `/me/chats` newest first by
`lastMessagePreview`, stopping at the first chat that last spoke before the gap, each
chat's messages by `lastModifiedDateTime gt` its own newest row; every channel of every
joined team with `$expand=replies`, walked newest chain first until one that last moved
before the gap. The mapping the webhook used is hoisted (`teamsMapper`) and shared. A
message the log already holds is told only what changed on it — its edit when newer than
the row, else its reactions (the message with `lastEditedDateTime` cleared takes the
reaction path), else its deletion — and a deletion of a message never heard is nothing.

Teams kinds switch with the user's decision: a group chat is a `group` (a roster people
are added to under a topic, not a member-defined pair), a meeting's chat stays `group`,
oneOnOne stays `direct`; a private channel is a `group`, standard and shared channels
`channel`. `kindOf` reads Graph's `chatType` / `membershipType`, and the directory stamps
the kind onto every row the place already has the first time it resolves in a process —
`Log.stampKind(service, conversation, kind)`, an UPDATE on both substrates that moves no
`updated_at` and wakes nobody — so the rows labelled `direct` before this entry relabel
themselves as they are met.

The rows are LIVE on both wires, one batch per account, each row at its message's time:
what is owed is decided by the attention rules and the boot floor exactly as for the
WhatsApp bridge's offline queue, and a message already in the log merges on its
`external_id` and wakes nobody. Not read back on Slack: an edit or a delete of a message
the log already had, reactions, and replies to a thread whose root is older than the gap
(history lists roots only, and a reply moves no root). Both are reachable by `search`.

### The rooms port: a wire's rooms, opened and changed through its own API (2026-09-28) — LANDED

`XiPorts.rooms` is the seam: one `RoomsPort` per service whose API opens and changes
conversations, with the legs that API has — `open`, `members`, `join`, `leave`, `add`,
`remove`, `rename` — each answering within its call and keeping no queue, the `contact`
port's shape. Every leg takes a `RoomsActor`: the connection the act rides and the agent
acting, so a port posts with the grant the dispatcher would post with. The gate is the
grant's consent: a leg whose scope the grant lacks refuses by naming the scope, which is
how an account signed in before the scope was asked stays unable until it signs in
again. Main wires a port where the connection is declared, as it wires `contact`; the
runner's host carries it. No service implements one in this entry: the seam lands first,
and Slack, Teams and WhatsApp plug in one at a time.

Two callers use it. `conversation(which:)` at a conversation the log holds on a wire
reaches the wire's port instead of refusing: `show` answers the record's name and kind,
the account, and the people as the port lists them (with the names the wire gives them);
the verbs go through the port's legs, and a verb the service has no leg for is refused by
name. Nothing is said in the room — the wire says the change, and the ingest brings that
line back. `who` names people the way `contact` takes one, by address or by the name they
go by here, kept to the account the room is on (`personOn`, the resolver `contact` used
inline, now shared), and a bare handle nobody has spoken as is an address. A direct
conversation takes no change, on a wire as locally. `send(to:)` at a list of people on
one wire opens a room there through `open`, unnamed a direct room and named by `subject`
a group or a channel, on the account the model names or the one the people are on — two
accounts are refused, and strangers to every record fall to the one account of the
agent's that can open a room, or ask for `connection`. The room is opened by the send
itself, after the gate has judged the call: the target a rule sees is the account alone,
since the room has no address yet, and the send lands under the address, kind and name
the wire answered. A wire with no port keeps the list whole, the mail case, as before.

The permission target of `conversation` on a wire is the account and the conversation,
so a rule pinned to either matches; the tool's description and `tools` doc say what a
wire's rooms take. Not in this entry: the scopes each wire's legs need, which land with
each port.

### Slack rooms: the port over `conversations.*`, opened by the grant that posts (2026-09-28) — LANDED

The first `RoomsPort` (`src/connect/slack/rooms.ts`): `open` is `conversations.open` for
a direct room and `conversations.create` plus `conversations.invite` for a named one,
private for a group and public for a channel; `members` pages `conversations.members`;
`join`, `leave`, `add`, `remove`, `rename` are the method of the same name, a kick one
person a call. Each leg resolves its token through the dispatcher's own resolver, now
`slackTokenFor` in `dispatch.ts`, so the grant that opens or changes a room is the one
that posts in it. Slack's `missing_scope` answer names the scope it needed, and the leg's
refusal carries that name with the remedy: the account signs in again. Every other named
refusal — `too_many_users`, `name_taken`, `cant_leave_general` — passes through as the
wire's word, code 400 as the dispatcher classes it.

The catalog's two scope lists are restructured around the port's writes: the reads are
one shared list, the bot adds `chat:write`, `channels:manage`, `channels:join`,
`channels:write.invites`, `groups:write`, `groups:write.invites`, `im:write` and
`mpim:write`; the user adds `chat:write`, `search:read` and the same writes under the
user's own names, `channels:write` standing where the bot has `channels:manage` and
`channels:join`. The lists are defaults: an org whose `config.jsonc` already wrote
`botScopes` or `userScopes` keeps what it wrote, and a token granted under the shorter ask
refuses each write by naming its scope until it signs in again (the manifest `liquen
connect slack app` prints carries the new lists; a bot needs the app reinstalled to the
workspace).

Main wires the port when `connections.slack` is declared, over the vault, closed with the
rest at stop. One harness change beside it: a wire's `members` come back as addresses,
and `conversation(show)` names each the way the log knows them, from the newest line
they wrote on the account, for whoever the port left bare — so a Slack roster reads as
people, not ids, wherever they have spoken. Tests: `rooms.test.ts` (the calls each leg
makes, the token each rides, the scope refusal, the channel name), `connect.test.ts`
(the two lists), `integration.test.ts` (the log naming). Next in the order: Teams rooms,
then WhatsApp rooms once the bridge has group routes.

### SIGBUS in the org's processes: a file watcher released SQLite's locks (2026-09-28) — LANDED

The org's children died of SIGBUS together, main and WhatsApp most often, a few times a day
on `../new` (18 in one log; `log.db.corrupt-20260910` may be the same cause, unproven). The
kernel's lock table showed it: long-lived processes held `log.db` and `log.db-shm` open and
mapped but no lock on either, and every one of them lost both in the same instant another
process of the org exited. Reproduced off the org: a SQLite connection beside a
`Deno.watchFs` on the database's folder (Deno 2.9.6, recursive or not) loses its locks when
another process exits; without the watch the locks survive. POSIX drops every lock a
process holds on a file when any descriptor it has on that file closes, and the watch opens
and closes what changed.

SQLite's WAL coordination between processes is exactly those locks, so a process that lost
them is invisible: the next one to open the database finds the shared-memory file unclaimed
and rebuilds it under everyone's mapping (SIGBUS on the next touch), and a connection closing
takes the exclusive lock and deletes `-wal` and `-shm` as the last one out — seen live with
five processes running. Google standing down every five minutes on an expired grant made
the exits frequent.

The tail no longer watches: a subscription polls every `POLL_MS` (300ms), the backstop it
already had, and a publish wakes the subscriptions of the process that made it at once. The
wake is not a nicety: the mind moves from step to step on its own writes, and with the poll
alone a cancel landing in that gap reached a lease whose doorbell subscribed after it, left
for the heartbeat (6.7s) — three tests caught it. Another process's row waits at most one
poll. The rule
is in `store/log.ts` and DESIGN §2: nothing in a process opens the database's files but
SQLite. Left for later if the poll's cost ever shows: gate it on `PRAGMA data_version`, a
per-connection counter that moves when another process commits (checked here).

### Teams rooms: the port over Graph chats and channels, on the member's own grant (2026-09-28) — LANDED

The second `RoomsPort` (`src/connect/microsoft/rooms.ts`): `open` with one person and no
name is the oneOnOne chat of the two, found or made through `POST /chats`; a named
`group` is a group chat under its topic, the member first among its people; a `channel`
is named `#Team / Channel`, the team found by name among the ones the member is in and a
standard channel made there. An unnamed list of two or more is refused: a Teams group
chat is made anew on every call and is named by its topic, so there is no room a list
finds again the way Slack's mpim or a local direct room is found, and the refusal says to
name it. `members` pages the roster and answers user ids with Teams' display names;
`add` posts one member a call (a chat member sees the whole history); `remove` and
`leave` look the membership id up on the roster and delete it; `rename` is the topic or
the display name. There is no `join`, since Teams has no way for a member to join a chat
or a channel by their own hand. Every leg rides the account's own grant through a grant
broker, as the dispatcher posts, and reads the member's own user id off the grant row.

Graph refuses a call short of its permission with a 403 that does not always name the
permission, so each leg carries the name of the one it needs and its refusal says it
with the remedy. The five the port needs — `Chat.Create`, `ChatMember.ReadWrite`,
`Channel.Create`, `ChannelMember.ReadWrite.All`, `ChannelSettings.ReadWrite.All` — join
the catalog's default `scopes`; all but `Chat.Create` are the tenant admin's to consent
to on the registration, which the app guide now says. An org whose `config.jsonc` already
wrote `scopes` keeps what it wrote, and a grant made under the shorter ask refuses each
leg by name until it signs in again, consent adding up.

Main wires the port when `connections.microsoft` is declared, over the vault it already
opens for Slack's, with a grant broker of its own. Tests: `rooms.test.ts` (the calls each
leg makes and the body each carries, the one-to-one rule, the team lookup, the paged
roster, the 403 wording, the topic and channel-name folding). Not live-smoked: the
Teams grant on this machine's org has not been re-consented under the longer ask. Next
in the order: WhatsApp rooms once the bridge has group routes.

### WhatsApp rooms: the port over the bridge's group routes, on the session's own account (2026-09-28) — LANDED

The bridge (`~/open-bsp-whatsmeow`, commit aac58b7) gained six routes at
`/groups/{session}`: create, read, rename, leave, add members, remove members, each on
the session its messages ride and each answering when WhatsApp has. Members are canonical
digits both ways; a removal is resolved against the roster and sent under the JID the
group holds the person by, so a LID-addressed group is no exception. WhatsApp's own
refusals pass through as 4xx (its 401 as a 403, since a 401 from the bridge is the
bearer), and a seat the server would not fill is named with the code and what it means
for the person — 403 their settings keep strangers from adding them, 409 already in: a
create keeps the group and lists them under `not_added`, an add fails naming them.

The third `RoomsPort` (`src/connect/whatsapp/rooms.ts`): `open` with a name posts the
group and answers its JID and subject; one person unnamed is their own chat, answered
without a call; a bare list of two or more is refused with the way to name it, and so is
`#name`, since WhatsApp makes no channel. `members`, `add`, `remove`, `rename` and `leave`
are one call each. No `join`: a group is entered by invite, which no address carries.
Main wires the port when `connections.whatsapp` is declared, on the bridge and bearer the
address book already uses; it needs no vault. Tests: `rooms.test.ts` (the calls each leg
makes, the two refusals, the roster naming, the bridge's refusal class); `groups_test.go`
on the bridge (the JID rules, the error mapping, the seat failures, the roster
resolution). Not live-smoked: the bridge running on this machine predates the routes.
The rooms order the user confirmed — Slack, Teams, WhatsApp — is complete.

### WhatsApp group roster changes reach the log as the group's own line (2026-09-28) — LANDED

whatsmeow announces every roster change (`events.GroupInfo`'s `Join`/`Leave`, and
`events.JoinedGroup` for the account's own arrival), and the bridge read only the subject
off it: OpenBSP's contract had no slot for a roster, and OpenBSP keeps none. The bridge
(`~/open-bsp-whatsmeow`) now posts the change on the `groups` feed — `joined`/`left` in
canonical digits with the account's name for each, `by`, `reason`, `timestamp`, the
chat's marks — and OpenBSP, which applies the subject and reads nothing else of an entry,
is untouched. The same branch now keeps a new subject in the bridge's cache, so messages
after a rename carry the new name rather than the one the process first fetched.

liquen's ingest maps a change to a `members` data line in the group from whoever made it
(`mapRoster`), deduped on the change itself. Wire memberships were not the place: a
WhatsApp conversation is read through the account's own grant, so no membership row moves
when someone else joins; what the agent lacked was the line. Tests: `ingest.test.ts` (the
line's shape, a subject alone making none, a retry merging, the link join and the
account's own arrival); `groups_test.go` on the bridge. Slack's `channel_join` messages
and Teams' system messages are still dropped at ingest, so on those wires only the
membership mirror moves.

### `liquen reload`: an org takes up its file without a stop (2026-09-28) — LANDED

A connect door ended on "`liquen stop`, then `liquen start`" whenever the org was up
(`startStep`). The user ruled it out: the org is started before any door runs, so a door
cannot ask for a stop, not even for a service's first connect. Three things read at boot
only, and each now reads live. The supervisor re-reads `config.jsonc` on `RELOAD` (SIGUSR2,
sent by `liquen reload` and by every door that writes the file: `declared`, `liquen agent`,
`connect --remove`). It restarts a process only when the part of the file that process
reads changed (`reads`, `plan` in start.ts), starts a newly declared connection, stops a
removed one, and retries one that refused. Main sets up every service's rooms and
address-book ports from boot, and `contact` is offered only to an agent holding an account
whose service keeps an address book. The egress proxy reads the vault at each spawn.

The signal was chosen by elimination. SIGHUP comes from a closing terminal, and it has to
keep ending a foreground run. SIGUSR1 opens V8's inspector on 127.0.0.1:9229, which the
end-to-end run caught on the supervisor. Nothing watches the file, so an edit takes effect
only when `liquen reload` runs. The reload reports nothing back to the caller; the
supervisor's lines say what moved (`config.jsonc taken up — slack restarted`). Verified by
hand on a throwaway org: a custom connection declared, edited, left alone, then removed; a
typo refused with the run untouched; an agent added (main restarted); a refused connection
retried. `update` still asks for a stop: the supervisor launches children from its own
package version, so new code needs a new supervisor.

### A room's change is one `<room>` line on every service (2026-09-28) — LANDED

A join, a leave and a rename now read the same wherever the room is: one message whose
single data part is `room` (`src/room.ts`, `RoomPart` in types.ts) — `joined`/`left` as
`{address, name?}`, or the `name` the room now wears — sent by whoever made the change,
hoisted by render to `<room … data="{joined:[…]}"/>`. The event type is `message`, so the
line inherits the room's visibility, the merge on the wire's id, the attention ladder and
`search` with nothing new to teach the store.

- **Slack**: `channel_join` (its `inviter` the sender when someone added them),
  `channel_leave` and `channel_name` map to the line instead of being dropped; the catch-up
  reads a swallowed one back through the same mapper, and a rename teaches the directory.
- **Teams**: `systemEventMessage` with members added, joined, deleted or left, or the chat
  or channel renamed, maps to the line from Graph's `initiator`; a rename drops the place
  from the name cache (`TeamsNames.forget`). Other system events are still no row. Not
  live-checked that change notifications deliver system messages; the catch-up's listing
  does return them.
- **WhatsApp**: the ingest's roster line took the same kind, and renames joined it — the
  bridge marks a subject WhatsApp announced (`renamed`, `~/open-bsp-whatsmeow` f591458)
  so the subject a group is first seen with makes no line.
- **Local**: the `conversation` tool says its change as the same part in place of the
  text notes ("added mind@cy", "renamed to ops-q4"), which rendered as the agent
  speaking. The terminal paints a room line in words (`roomWords`: `joined mind@cy`).

The `conversation` tool's description names the element. Tests: `render.test.ts`,
`paint.test.ts`, the ingest tests of each wire, Slack's catch-up, `main.test.ts`'s local
room walk.

### A local room opens with its founding line (2026-09-28) — LANDED

A group or channel `send` makes is born with a `room` line ahead of the message — its
founding members joined, from the agent that made it — the way a WhatsApp group made with
the account in it arrives with its roster. A room found by name (the same members again)
opens nothing; a direct room is its members and has no line. Test: `main.test.ts`'s local
room walk (two sends to `ops`, one founding line).

### The Slack doors stop waiting for the ingest (2026-09-28) — LANDED

`liquen connect slack app --bot/--user` and `liquen connect slack user` waited, as their
first step, for Slack's ingest socket to answer (`requireIngest`). The wait could not be
met twice over: the app door asked for it before storing the app, and the ingest refuses
to start without a carrier; and in Socket Mode the ingest dials out and serves no socket,
so nothing ever answered. It also protected nothing. Slack sends from *Install to
Workspace* on, before either door runs, a paste only stores a token the process reads at
each use, and the ingest reads the gap back from history every time it connects. The
wait stays where the grant itself triggers a one-time delivery: the WhatsApp pairing and
the GitHub doors.

The app door now declares the connection and reloads the org once it has stored anything
(`declared`), and its closing lines say when the vault holds neither an app-level token
nor a signing secret, the one thing without which the connection refuses to start
(`slackNext`, which now counts a signing secret as a carrier). The user door waits for the
edge only (`requireEdge`), since the sign-in comes back through it.

The carrier is read when the process starts, and a reload restarted Slack only when its
config section changed or it refused, so a carrier added to a Slack already running (a
second app, or a socket where HTTP was) waited for the next start. The reload now travels
over a socket the supervisor serves, `data/run/liquen.sock`, as a POST of `{ restart:
string[] }` (`reload`, `runSocket` in reload.ts): the processes named restart whatever the
file says of them (`plan` takes them), and the answer is what moved, so `liquen reload`
and every door print it (`the running org took it up: slack restarted`) instead of pointing
at the run's lines. The Slack app door names `slack` once it has stored an app-level token
or a signing secret. `liquen reload <process>…` names them by hand; a name the run has no
process for is refused with the run's roster, a bad file with boot's own sentence, and the
run goes on as it was either way.

### The Microsoft end-to-end run: CLI verdicts, unheld accounts, Teams rows (2026-09-29) — LANDED

A run against a fresh tenant (`../new`, `matias@liquendev.onmicrosoft.com`), driven through
`liquen cli`, turned up three gaps.

- **The CLI answers cards.** Only the REPL had `/y` and `/n`, so a card raised under the CLI
  waited for a REPL. `liquen cli /y <handle>`, `/n <handle> [reason]`, `/y all` and
  `/cancel` now say the answer through the door and exit on its reply (`steer` in cli.ts).
  Both surfaces read the line through one function (`answering` in attach.ts), which also
  refuses a handle no open card wears; a mistyped handle had been read as the reason and
  approved the newest card.
- **An account the agent does not hold is refused before the gate.** The model passed the
  service name (`connection: "microsoft"`) twice, and `accountNamed` refused it only after
  the principal had approved. `unheld` in xi.ts runs `accountNamed` ahead of the gate, as
  `selfSend` does for a send to the principal.
- **Teams rows were taken by the mail dispatch.** Outlook mail and Teams dispatch in one
  process and both subscribe to Microsoft's queued rows; mail took a channel post, failed it
  as "not a mail address", and Teams never saw it queued. The mail dispatch now leaves an
  address another wire of its service carries (`elsewhere`, `isTeamsAddress`).

Seen in the run, outside liquen: outbound mail from the new tenant did not arrive. Riseup
bounced an invite with `550 5.7.708 … traffic not accepted from this IP` (a new tenant's
sending pool), and Gmail never showed the reply in its thread.

### Absolute doc paths, the terminal label, CONNECTORS.md brought to the code (2026-09-29) — LANDED

- **A doc's handle is its absolute path** on the files substrate (`openFileDocs`): the
  index, an inlined doc's header and the argument `aread` takes are one string that opens
  from any directory, so a shell standing where `liquen cli` was run finds a skill without
  searching. `system.md` names the scopes from the home, not from the shell.
- **The mirror tags a line typed at the door `via terminal`** (`por terminal`): the REPL and
  `liquen cli` both speak through the door, which cannot tell them apart.
- **CONNECTORS.md**: a Google-and-Microsoft table heads the file; a mail thread is a group
  addressed at its root; Google Calendar is the landed poll and `gws`; Microsoft runs a
  process; the rooms ports are wired from boot. Two stale comments in `google/oauth.ts`
  went with it.
- **Where a send cannot land is refused before the gate** (`unreachable` in xi.ts, run
  again when the send executes):
  - a broadcast the agent receives — "nobody answers there; to reach its people, send to
    their addresses";
  - a stranger on no account — "new here — say `connection`". First contact to a bare
    address had landed in a local room nobody reads while the tool said `sent: true`;
  - the account itself — a send from an account to its own address.
  Every lookup `send` makes of its `to` reads with `broadcasts: false` (ReadQuery, in
  SQL; `true` reads broadcasts alone). The primary calendar is addressed at its
  account's own email — Google's `calendarId` for it, so the address in the window is the
  one `gws` takes — and that string is still a mailbox: from another account it is a
  mail, from its own a self-send. A message about an event (running late) is a mail the
  model writes to its people. `contact` and `search` read broadcasts as before.
  The integration scenarios' agent holds a WhatsApp account, `wa`, which their first
  sends name.

The Exchange-made calendar change of the Microsoft run came about a minute and a half after
the agent's create, not after an edit, and was one in five creates. Deduplicating it waits
for more cases.

Delivery on the new tenant: Outlook shows the sends, and nothing reached Gmail (spam
included) or Riseup's forward — Microsoft holds the tenant's outbound, which is its own
limit and not liquen's.

### A boot race read as a corrupt log; failures in red (2026-09-29) — LANDED

- **The log's health check waits for locks like any read** (`openLog`): `busy_timeout` is
  set before `quick_check`. Every child of a start opens `log.db` at once, and the first to
  open a WAL left by an unclean stop replays it under a lock that shuts readers out; the
  check ran with no busy handler, took the `SQLITE_BUSY` as a throw, and reported the file
  "corrupt (unreadable)". On `../new` the Microsoft process lost that race and refused
  until reload while `integrity_check` said `ok` and its three siblings ran on the same
  file. A lock still held past the wait is now `Deno.errors.Busy` — a fault the supervisor
  retries — and a check that throws for another reason names the engine's message ("file
  is not a database") instead of "unreadable". The corruption the check was written for
  (2026-09-10: a page count outrunning the file by 17MB, under bcachefs) still refuses.
- **`liquen start` paints failures red** on a terminal: a child's line with `FAILED`,
  `failed`, a `…Error:` head, a stack frame, a Go `panic:` or a tunnel's `ERR`/`FTL`
  level, plus the indented lines under it; and the supervisor's own `refused`, `exited`
  and `not taken up`. The refusal sentence a child prints before exiting is not matched —
  the red `refused after` line beneath it points at it.

### What a connection listens to (2026-09-29) — LANDED

`connections.google.listen` (`calendar`, `mail`) and `connections.microsoft.listen`
(`calendar`, `mail`, `teams`), everything by default, pick the ingests `run.ts` starts; the
dispatches run whatever it says. The grant's scopes were the only switch, and they serve two
readers: the poll and the agent's own tool, so an org that reads Gmail through `gws` and
wants none of it in the log had no way to say so. A surface left out is said once at boot
(`not listened`). Replies to the agent's mail on an unlistened mailbox wake nobody — the
agent finds them with its tool or not at all. Teams left out keeps no subscription, and
Graph pushes into a socket nobody serves until the ones it holds expire.

### A second front's lines show in the REPL; aedit takes git's markers (2026-09-29) — LANDED

From chiche's run `noquis` (vibes `log/2026-09-29T22-52-58`), where a REPL sat on the same
session as chiche's voice:

- **The REPL painted none of the voice's messages.** Both attach as the same principal,
  and the painter dropped every live principal line in the home room as already on
  screen. A surface now lists what it typed (`Surface.typed`), and a principal line it
  did not type is painted as `❯`. The REPL lists a line before sending it and matches the
  echo by its words: the door's event arrived 3 ms before its answer to the request. The
  CLI lists nothing and paints as before.
- **aedit refused `<<<<<<< old`**, git's labelled form, and its error did not say what
  it wanted: the builder (Gemini Flash) spent about 100 s and then 50 s reading
  `afs.ts` and `exec/edit.ts` to find out. The bash tool's description had put the
  shape on one line, `<<<<<<< old ======= new >>>>>>>`, which reads as a marker labelled
  `old`; it and the docs `edit` tool now say each marker stands on a line of its own, with
  the old text and the new between them. A label after a marker is accepted where a
  bare marker would open or close a block (elsewhere it is the block's text, so a file
  holding conflict markers can still be edited), and every malformed-spec error ends with
  the shape. `docs_edit` does the same; the parity test covers both new cases (Postgres
  run: 103 passed).

### Mail threads are the mailbox's, `direct`, answered reply-all (2026-09-30) — LANDED

A review of how mail is threaded and answered found the reply's recipients the worst of it:

- **A reply went to everyone the thread ever named.** The cast was the union of every
  row's From, To and Cc, so a thread that branched (a private answer, a dropped Cc, a
  forward whose `References` filed it in the thread) had the agent write the dropped
  people back in. A reply is now a reply-all to the thread's latest message whose
  recipients the log knows, with Reply-To answering for the sender (Reply-To was never
  read before). `re` picks the line answered (`In-Reply-To`) and nothing else: an email
  thread is shaped like a group DM, so it is `kind: direct`, its members whoever the
  latest message went to.
- **The thread was ours, not the mailbox's.** A thread was addressed at a root
  Message-ID read off `References[0]`, else the parent's filing in the log, which split
  threads whose clients cut `References` and depended on the order messages arrived in.
  It is now Gmail's `threadId` and Graph's `conversationId`. Gmail's send answers with the
  thread it filed the message in. Outlook's `sendMail` answers nothing, so an Outlook send
  makes a draft from the MIME (`POST /me/messages`), whose answer carries its
  `conversationId`, and sends the draft. That needs `Mail.ReadWrite`, which replaces
  `Mail.Read` in the default scopes; an existing grant takes it on re-consent, and until
  then its sends fail naming the scope.
- **One message in two mailboxes was one row.** `external_id` was `mail:<Message-ID>` and
  is unique log-wide, so the second account's copy merged into the first and kept the
  first's thread and account. It is `mail:<account>:<Message-ID>`. The dispatch reads the
  thread and the referent on the sending account only, and `send` to an address two
  accounts share, without `connection`, is refused with both accounts named.
- **Localized prefixes** (`RV:`, `RES:`, `ENC:`, `TR:`, `WG:`, `Antw:`, `Doorst:`, `R:`,
  `I:`, `Rif:`) now come off the name, so `RV: Factura` and `Factura` are one name.

Migration (SQLite v14, Postgres v5): mail keys and every `ref_external_id` naming one are
re-keyed by account; a Gmail row moves to the `threadId` it kept in `extra.google.thread`,
or its thread's other rows kept; every mail thread becomes `direct`. Outlook rows never
kept a `conversationId` and stay at their root Message-ID, so an old Outlook thread splits
once: its next message lands at the `conversationId`.

Checked on the liquendev tenant (a draft made and deleted, nothing sent): a reply MIME
carrying only `In-Reply-To`/`References` is filed in its parent's `conversationId`, both as
a draft and as the reply `sendMail` sent on 09-29; the draft answers with that
`conversationId` and keeps the Message-ID the MIME wore. Postgres run: 103 passed.

### A mail thread is a `group` (2026-09-30) — LANDED

A mail thread was `kind: direct`, which contradicted the kind's own definition: a direct
conversation is its member set, the address spelling it, while a thread is addressed by the
id its mailbox files it under, keeps that id when someone is Cc'd in, and is named by its
subject — a room-defined identity, the shape of a `group`. Per-message membership (whoever
the latest message went to) is who sees what, not what the conversation is. Addressing a
thread by its participants and carrying the mailbox id in `conversation.thread` was weighed
and dropped: the address would change mid-thread whenever the recipients did, and the
subject, the conversation's name, would clash across two threads between the same people.

What changes with the kind: a person's name no longer finds every thread they wrote in
(a direct chat goes by the other side's name; a thread goes by its subject, and `from`
finds a person), and a subjectless thread stays unnamed instead of taking its sender's name.
Migration (SQLite v15, Postgres v6): every row of a mail thread, an unconfirmed send
included, is stamped `group`.

### `conversation.thread` is gone (2026-09-30) — LANDED

A thread is a property of a message, not of a conversation: a Slack or Teams thread reply
is a `reply` to the thread's root (`ref_external_id`), filed in the channel it was posted
to, and it renders among the channel's lines wearing `re`; the dispatchers find the wire
thread from `re`. Mail threads are conversations in their own right, addressed by the
mailbox's id. Nothing had stamped `conversation.thread` since mail moved its subject into
the name (SQLite v13, Postgres v4), yet render still opened a new `<conv thread="…">` run
whenever it changed and DESIGN still said a Slack thread was its own conversation.

Removed: the `Conversation.thread` field, the column, render's per-thread run and
attribute. The deferred "thread the reports" idea keys on a root message instead.
Migration (SQLite v16, Postgres v7): the column is dropped. A fresh SQLite store is
created without it, so the v13 step, which read the old subject out of it, runs only on a
store that still has it.

### A tool's words are a doc (2026-10-01) — LANDED

Every builtin tool's description and parameter lines moved out of code into
`system/tools/<name>.md`, a doc of `kind: tool` that render leaves out of the system prompt
— `send`, `search`, `schedule`, `cancel`,
`conversation`, `contact`, `bash`, and the db substrate's `read`/`write`/`edit` — so an org
tunes how a tool reads the way it tunes `system.md`. The code keeps the schema; the file is
prose, then one `- name: …` item per parameter; `{{max_lines}}`-style placeholders take the
numbers code owns. `tooldoc.ts` words each shape every turn and refuses any disagreement,
and boot runs the same check over every builtin. The bash description gained paragraph
breaks and a line per helper on the way; the words are otherwise the ones code held.

### A series is one event wearing its rule; an occurrence wears its series (2026-10-01) — LANDED

Both calendar wires list a recurring series as its master, and the canonical shape kept
nothing of the recurrence: a weekly standup read as a one-off on its first date, and an
occurrence that departed from the rule (`<masterId>_<originalStart>` on Google, an
`exception` on Graph) read as an edit or delete of a referent nobody could place. Three
optional fields on `CalendarData`: `rrule`, the master's rule as RFC 5545 RRULE text
(Google's `RRULE:` line as it comes; Graph's pattern and range rendered — a relative pattern
is `BYDAY` with `BYSETPOS`, a range that ends is `UNTIL` as a date or `COUNT`); on an
occurrence, `series` (the master's `gid`) and `was` (the start the rule gave it). A delete's
handle carries `series` and `was` beside `gid`, so a cancelled occurrence says which date
went. The log holds the series, never its expansion: a day's view is a fetch
(`calendarView` on Graph, `singleEvents=true` on Google). An occurrence's rows still ref its
own referent, which has no create — the dangling tolerance the log already has.

Live on the tenant the same night: a "this and following" edit on Outlook splits the series
the way Google does — the old master edited, a new master created — and an occurrence
cancelled on Outlook lands as an edit of its master with nothing changed, the stamp moved.

### A master's cancelled dates and exceptions ride its `/beta` read (2026-10-01) — LANDED

Graph's events delta lists masters and singles only, and a change to one occurrence moves
the master's stamp: the detail read is now `/beta/me/events/<id>` with
`cancelledOccurrences` selected and `exceptionOccurrences` expanded. The cancelled
occurrence ids (`OID.<master>.<date>`) are the master's `exdates`, a field of
`CalendarData` beside `rrule` (Google's `EXDATE` lines ride it too, as stamps); each
exception is published as its own change, series and original start on it, a cancelled one
as a delete. So on Outlook a cancelled occurrence reads as the series minus a date, and on
Google as a delete of the occurrence — each wire's own truth, a date either way. An
exception's rows key on its own stamp, so a master listed again re-reads them and the log
dedupes. Verified on a tenant: a master with two deleted occurrences lands as an edit whose
`exdates` holds both dates; an occurrence moved an hour lands as its own create with
`series` and `was`, its clock a `Z` instant, so the expanded exceptions honour the UTC/text
`Prefer`; a "this and following" split lands beside them as the old master's `UNTIL` and a
new master.

### An edit wears its diff; an event wears its organizer (2026-10-01) — LANDED

An edit row is the whole trimmed event again, so a reader whose window no longer holds the
earlier row sees the current state only, and a master edit that adds a date to `exdates`
does not say which date went. Decided, both wires, in the shared `connect/calendar.ts`:

- **An edit carries the whole event and a diff of it.** `data` stays whole (the handle with
  it), whether or not the referent is in the window; the diff rides beside it, rendered
  first.
- **The diff wears the data's shape.** A plain field is `{old, new}`; a list entry that
  changed keeps its identity as plain fields and wears `{old, new}` on what moved (invitees
  matched by email, by name where there is none); an entry added or removed goes whole under
  `new` or `old` (`exdates: [{new: '2026-10-09'}]`). The description is the line's text, so
  its diff carries only `old`.
- **An edit that changes no mapped field is dropped.** A change to something unmapped
  (attachments) stays silent.
- **No earlier row, no diff.** An edit of an event the connector never wrote carries the
  whole event alone.
- **One row per change the poller sees.** Two replies, or a reply and a moved start, read in
  one poll land as one row with every change in its diff.
- **The voice is the organizer, on every row.** Google's `organizer`, falling back to its
  `creator` when the organizer is a calendar rather than a person; Graph's `organizer`. An
  invitation from another account reads as that account, external with its address when
  unsaved, which is the trust signal for a line a stranger can place. An RSVP stays voiced by
  the organizer; the diff says who replied.

The previous state is read back from the log: `lastState` asks the calendar's conversation
for the event's latest create or edit row (a delete's handle is no state) and the diff is
against its part. The poller holds no copy of its own, so a restart changes nothing, and a
master Graph re-lists with nothing mapped moved — an exception re-read on the master's
stamp, a change key — diffs empty and lands no row. The part carries the diff as `diff`
beside `data` (`DataPart.diff`, any kind); render prints it ahead of `data` in the same
literal, clocks included.

### The checkpoint request is the think's (2026-10-01) — LANDED

A checkpoint call used to carry a transcript of its own — the covered span flattened to
`[who @ conv] text` lines, no tools — so nothing past the system prefix ever matched the
cache the turn had just written, and the whole span was paid for again at full price. The
call is now the think's request: its tools (offered, `tool_choice: none`), its system
prefix, and the window as render lays it out for the next think, closing on the instruction
where the anchor goes. Render also marks the previous closing's block, so the entry the
closed turn wrote is named outright rather than found by the API's short lookback; the
checkpoint and the first think over the new boundary both read it back and write only the
collapsed turn. The instruction names where the archive ends (`<archived-through>` quotes
the last archived line) and folds the `<checkpoint>` block the window opens on. A window
the API refused as too long, or a span that draws no block, still goes as the transcript.
The seeded `compaction.md` changed with it: an org that holds its own copy diffs it.

### A silent stream is a dropped connection; `export` (2026-10-02) — LANDED

A laptop suspended mid-call (chiche's agent on `gemini-3.8-flash`, 12:23:37 to 12:32:34)
left the turn waiting on its stream for good: 25 minutes after the wake, nothing logged and
nothing failed, until a restart ran the owed turn again and it finished. Nothing bounded the
wait. The turn's signal fires only on a cancel or a lost lock, and the SDK's Interactions
client sets no timeout on a request that carries a signal (`timeout_ms` defaults to -1). A
local server that sends one event and then holds the stream open reproduced it.

- **The silence deadline.** `silenced` (transport/mod.ts) wraps a transport and aborts a
  call that goes `SILENCE_MS` (120 s) without a delta. Every delta re-arms it, so a call
  may run as long as the model works. The call fails with no status, which nu's ladder
  already retries as a dropped connection. The turn's own interrupt still surfaces as
  itself. Timers stop while the machine sleeps: the CLI's 1500 s timeout took 2036 s of
  wall time across that 537 s suspend.
  Every provider's transport is wrapped. The Anthropic SDK also arms its timeout around
  `fetch` alone and clears it once headers arrive, and drops `ping` events before a
  listener sees them, so only the deltas can tell.
- **`tool` deltas.** A tool call's arguments reach the Stream as `{kind: "tool", name,
  text}`, so a model writing a file is not silent to the deadline. Measured 2026-10-02 with
  a 250-line `write_file` call:
  - Anthropic holds a call's arguments whole by default: 42.7 s with no delta on
    `claude-opus-5-5`, 24.1 s on `claude-sonnet-5`. The transport sets
    `eager_input_streaming` on every tool, and the longest gaps fell to 6.5 s and 2.8 s.
  - Google sent a 3,700-token call as one `arguments_delta` after 9.3 s of nothing on
    `gemini-3.8-flash`, about 400 tok/s, and the request has no switch for it. The docs'
    "Stream tool calls" section says arguments *can* arrive as partial deltas, but its
    Python and JS examples read `type: "arguments"` and `partial_arguments`, which neither
    the wire nor the SDK (2.22.0, 2.27.0) has: it is `arguments_delta` with `arguments`.
    At that rate a single call of about 48k tokens, which the 64k output cap allows, would
    trip the deadline.
- **`export`.** An agent's shell inherits the harness's environment variables its
  `organization.agents` / `agents.<name>` `export` knob names, read at each bash call, on
  this machine's shells only. A name ending as a secret's does (`…KEY`, `…TOKEN`,
  `…SECRET`, `…PASSWORD`) is a boot error, and so are `PATH` and `TERM`. The case: a
  headed browser the principal watches needs `DISPLAY`, `WAYLAND_DISPLAY` and
  `XDG_RUNTIME_DIR`, none of which the allowlist issues.

### A wake gives a dead stream thirty seconds (2026-10-02) — LANDED

The silence deadline counts time awake, so a call the sleep killed still waited the whole
deadline after the lid opened. Nothing else could tell sooner:

- **Pings.** Anthropic's wire sends one `ping`, 2.6 s in, then nothing through the call's
  longest quiet (22.9 s on `claude-sonnet-5`, a 250-line `write_file` without eager
  streaming, read off the raw SSE). Nothing keeps a held stream talking.
- **TCP keepalive.** It would be the right layer: a probe after the wake meets a peer with no
  connection and the read fails. But `Deno.createHttpClient` offers no keepalive and no
  HTTP/2 ping, and `ss -o` shows no keepalive timer on Deno's sockets (2.9.6).

So `silenced` watches the wall clock. A call in flight ticks every 5 s; a tick that finds
`Date.now()` more than 10 s past its interval means the machine slept, since the wall clock
runs through a sleep and timers do not. The deadline then drops to `WAKE_MS` (30 s) rather
than cutting the call: a short sleep leaves the connection standing, and its stream picks
up where it was. The next delta restores the full deadline; if none comes, the call fails
as a connection that died while the machine slept, and nu retries it.

`SILENCE_MS` rose from 120 s to 300 s with it. A wake no longer waits on it, so it only has
to bound the half-open connection the clock cannot see (a network change, a NAT that
forgot), and it outlasts any one tool call the output cap allows: at Google's 400 tok/s, a
64k-token call is 160 s of quiet.

### A verdict stands under the line that gave it (2026-10-03) — LANDED

In `../new`, a card answered from WhatsApp read `2 Oct 17:36 ❯ [via whatsapp] /y conv`
then `— 2c1f1a allowed for this conversation`; one answered at the REPL read only
`— bbc24a allowed once`, with no time and no hand. The door's verdict op logged the
verdict alone, so the REPL's typed `/y` lived only on that screen, and WhatsApp heard of
the approval only through the outcome's JSON.

- **The door logs the line with its verdicts.** `permission_response` takes `{refs,
  verdict, text, sender}` and appends the principal's line and one verdict per use in one
  publish, the line first. A line answering one card quotes it (`ref_id` = the card); a
  ref with no open card is refused. The gate reads a quote off `ref_id` alone now, so it
  finds that card settled and says nothing. The REPL and `liquen cli` speak it.
- **The REPL reopens as it was.** The recall keeps every row the live screen drew
  (`lineOf`, describe.ts, shared by both): a voice note, an uncaptioned image, a pin, a
  thumb on a card, which `70965ce`'s `[audio]` line lost on reopen. A reaction paints as
  its glyph: `❯ [via whatsapp] 👍`, then the verdict row.
- **The mirror carries verdict lines.** A `/y` typed at the terminal crosses as
  `[por terminal] /y`, a thumb as `[por whatsapp] 👍`, each quoting the card's crossing
  on that surface; the handle a terminal line names the card by is dropped, since the
  quote says it. The tag names the sender by username only on a surface that is another
  principal's. A principal's file without words crosses too.
- **The `→ <address>: text` row is gone.** A send's row in another conversation repeated
  its `⚙` row, by raw address, and no recall reached it.

### A wake shows; a surface reads what the REPL reads (2026-10-03) — LANDED

The reminder to Mecha fired at 17:56 as an `alarm` in `mind@matias`, and nothing drew it:
the painter had no case for it, the recall left it out, the mirror skipped it. The
transcript showed a `⚙ search` nobody asked for. The note said "si ya mandó el correo, no
mandar nada", which is why the agent searched first.

- **The REPL paints a wake** as a stamped row, `2 Oct 17:56 ⏰ <note>`, live and recalled.
- **The mirror carries every row the REPL draws** as `[system] …`: a wake, a failed call
  (`✗` and the tool's words), a verdict in the REPL's words quoting its card (a lapse
  included), a turn the principal cut, a checkpoint. The verdict words are the i18n row
  (`verdictSaid`), which the REPL reads in English.

Still not drawn, here or there:
- An `error` paints live as `! {"error":"…"}`, JSON, and the recall leaves it out.
- A principal's `/cancel` and Ctrl-C log a `control` row that no recall draws and no
  surface receives; the REPL echoes a typed `/cancel` but not a Ctrl-C.
- A delivery that fails after the send went out (`envelope.status` failed) moves the row's
  lifecycle, which the door's tail does not follow; the REPL never hears of it.
- Thinking streams in the REPL; a surface gets `[agent thinking...]` alone.

### A refusal is its `/n`; a cut is its `/cancel` (2026-10-03) — LANDED

A refused call reached WhatsApp as the model's sentence, `send(to: Emiliano Soto, …) —
refused by your principal: en este caso Emi…`, and the REPL drew it twice: the verdict row
with the reason, then that sentence. The verdict rows that crossed as `[sistema] aprobado
para esta conversación` repeated the line that gave them.

- **A refused call draws no outcome.** Its deferred result carries `refused: true`
  (`ToolOutput`), set wherever a deny settles a use: a principal's `/n`, a lapse, the
  agent's withdrawal. The model still reads why; the REPL and the mirror draw nothing for
  it. A refusal reads as `❯ /n <reason>` then `— bbc24a refused once` at the terminal and
  as `[por terminal] /n <reason>` on a surface, as an approval does.
- **A verdict's row is the terminal's.** It names the card by handle, which a surface has
  no use for; the line that gave the verdict crossed already. A principal's reason is left
  off the row, since their line shows it; a lapse and a withdrawal keep theirs. The
  mirror's `verdictSaid` and its i18n row went with it. A withdrawal still crosses as
  `[sistema] retirado: send(…)`, now quoting its card.
- **`/cancel` is a principal line.** The door signs the `control` row (`sender`), the REPL
  paints it as `❯ /cancel` (a Ctrl-C too, which the screen never echoed) live and
  recalled, and the mirror crosses it as `[por terminal] /cancel` ahead of `[sistema]
  cancelled by your principal — the turn stopped here`. The REPL's "cancel sent" is gone.

### An approved call speaks only when it fails; a settlement's row stays home (2026-10-07) — LANDED

- **An approved call that went fine draws nothing**, at the terminal or on a surface: the
  card asked for it and the `/y` gave it, and the outcome was raw JSON on both. One that
  failed draws `✗ send(to: Vivian) — <the tool's words>` (`failedCallOf`), naming the call
  because its own row scrolled by long before. The model still reads every outcome.
- **A lapse reads `— bbc24a lapsed: unanswered for 24h`.**
- **A withdrawal no longer crosses.** Every settlement row — a verdict, a lapse, the
  agent's withdrawal — is the terminal's; `[sistema] retirado: …` and its i18n row are gone.
- **A checkpoint written no longer crosses.** A surface hears `[agente compactando...]`
  while it is written; `[sistema] ≡ punto de control escrito` and its i18n row are gone.

### An error reads as its sentence, and a reopened REPL draws it (2026-10-07) — LANDED

- A harness `error` paints as `! <its sentence>` — no `{"error":…}` wrapper — and the
  door's recall carries `error` rows, so a reopened REPL draws them where the live one did.
  `liquen cli` still writes them to stderr. A stream's error delta has no row and stays
  live-only.
- The agent's withdrawal reads `— bbc24a withdrawn by the agent`, not as a refusal.

### A principal's answer is its settlement, not a message (2026-10-07) — LANDED

A `/y` was logged in the mind twice — a `message` the model never read (`saidVerdict`
dropped it from the transcript) beside the `permission_response` — and a surface's `/y`
became a settlement only when xi's gate read chat text on its next wake. The REPL read a
bare `/y` against several cards as the newest; the gate called it ambiguous.

- **One rule, two doors** (`src/verdict.ts`). `answer` reads a line or a reaction against
  the open cards: a handle or a quoted card picks its own, a bare word the newest, `all`
  every card open now; what settles nothing comes back as the sentence that says why.
  `answerRows` writes a `permission_response` per card, signed, the first carrying the
  line. The door's `permission_response` op takes `{text, sender?, session?}` and runs it
  (the REPL and `liquen cli` send the line as typed); the mirror's fan-in runs it for a
  surface's `/y` line or a verdict reaction on a card, and logs a harness `error` for what
  settles nothing. The original stays in the alias conversation, which xi never sees.
- **xi reads settlements only.** `gateVerdict`, its ambiguity and spent-line rules, and
  `saidVerdict`'s transcript filter are gone: every message in the mind is one the model
  reads. A mind that still holds `/y` messages from before shows them to the model as the
  principal's lines.
- **The room draws the answer off the settlement**: the REPL paints its line (`❯ /y`,
  `❯ [via whatsapp] 👍`) then the verdict row, live and recalled; the mirror crosses the
  line quoting the card, its handle dropped, and a `/y all` once.

### A card is settled once; a cut is one row; a lease token is not a clock (2026-10-07) — LANDED

- **Settled once.** The store's write stores a `permission_response` only when no ruling on
  its use exists (`settles`, both adapters, inside the serialized write), and omits the
  loser from its batch. `settle` in `verdict.ts` publishes an answer and refuses it as
  already given when nothing was stored; the door and the mirror's fan-in both run it.
  The `cancel` tool throws when the principal's answer got there first; the lapse sweep
  counts only what it stored. Closes the race the entry above left open.
- **The principal's `control` row is the whole of a cut.** The harness's `cancelled` row
  (`payload.control: "cancelled"`, unstamped, `CANCELLED` as its text) is gone: nu and xi
  write nothing for a cut turn, the act's killed tools still report `cancelled: true`.
  `decide` idles while the cut stands — the last `control` row, followed by nothing but
  the turn's own rows (`cutStands`, render.ts) — and compaction treats a standing cut as a
  dead turn the same way. Render draws the row, where it stands, as the `<system
  kind="cancelled">` line (no longer transparent to a run; the weld floats it under a
  tool it cut). The REPL draws `❯ /cancel` and nothing under it, and a surface gets
  `[por terminal] /cancel` alone. `cutOf` takes every `control` row. Old logs keep their
  `cancelled` rows; they now render as the same `<system>` line, a second time.
- **The flaky `search \`connection\`` test was a lock bug.** `born`, the lease's holder
  token, was the acquire's millisecond, so a turn ending and the next taking the lease in
  the same millisecond shared a token, and xi's `finally` release of the first deleted
  the second's row: its `publishAndRelease` threw `LeaseLost` and its events were dropped
  (`lease … was stolen`). Fast scripted turns hit it about one run in three under the
  `search` filter, and in production a fast pair of turns could too. `born` is now 53
  random bits (`mint`); `take`/`steal` carry it beside `seen`. The lock suite pins it with
  a frozen clock.

### One line installs liquen, and the README says what it is for (2026-10-09): LANDED

- **`install.sh`** at the repo root, served from GitHub's raw URL. It installs Deno when
  missing, then `liquen` and `lq` with `deno install -g -f`. Given a folder name it runs
  init, adds the login name (or the one typed) to the roster and appends the API key to
  `.env`. Questions go through `/dev/tty`, so `curl | sh` can ask them, and a run with no
  terminal skips them. A second run keeps the org, the roster and the key. Tried on Linux
  with and without a terminal. Not yet run on macOS, and no CI job runs it.
- **The README is value and usage only.** Knobs, the store, the sandbox, standing wakes
  and each door's setup steps left it: DESIGN.md holds the architecture, and every door's
  own prompts and `--help` hold its setup.

### A checkpoint covers whole turns (2026-10-13) — LANDED

A live org ran one turn of 24 tool steps, and the checkpoint written after it covered the
turn's opening message through step 20: `keepRecent` (20K) fell inside the turn, and the
cut only had to avoid splitting a tool step. The steps left in view included the decisive
one (the batch's ack), so the record said the batch was unworked and unacked under
`## Open` while the visible tail showed it acked; the next turn opened on a checkpoint that
contradicted its own window. A cut now falls only where a turn ends (`turnEnds`,
`compact.ts`): after a closing step's last row, the error that killed a turn, or a standing
cancel and what the cut turn still wrote. When the budget falls inside a turn the span ends
at the turn before it; when no turn ends before it, the turn it falls in is covered whole
(it is closed: the span only runs between turns). The seeded `compaction.md` also leaves
out what the in-view tail settles, for the same contradiction across turns; an org that
holds its own copy diffs it.

### Gemini's thinking and its prompt cache, read off a live run (2026-10-13) — MEASURED

An org's run on `gemini-3.8-flash` (25 steps, effort null) looked as if it logged no reasoning
and paid full price for its first five steps. Both came down to the API, not the transport.

- **Thinking is recorded where the API gives it.** 13 of the 25 `thinking` rows hold a
  summary (300–6,700 chars, one `**heading**` per `thought_summary` delta); the 12 empty ones
  are the steps whose whole output was 28–182 tokens. Under `thinking_summaries: "auto"`
  the API omits the summary of a slight thought: a one-line tool call measured 67 thought
  tokens, a signature and no summary. `auto` and `none` are the only values the wire takes
  (`detailed` is refused by name). Every step of 250+ output tokens, the 1.5–4.7K ones
  included, carries its summary. The `text` column is null on every `thinking` row, as on
  `tool_use`/`tool_result`: the summary lives in `parts[0].data.thinking`. A slight thought's
  token count is not on its own row anywhere: the step's `usage` row folds
  `total_thought_tokens` into `output_tokens`. A `thought_tokens` column would carry it.
- **The prompt cache is the API's to give, and below ~13K tokens it gives none at first.**
  The Interactions API has implicit caching only (no `cachedContents`; explicit caching is
  `generateContent`'s). The request is byte-stable step to step (render keeps a turn's
  chain append-only, and from step 6 every hit reaches past the 9.3K system-plus-tools
  head), yet steps 1–5 (9.3–12.2K input) read 0 cached and step 6 read 10.7K. Probes with a
  fresh stable prefix reproduce it: 10K and 13K prefixes hit nothing over five calls and 75
  s, streamed or not, stateless or `store: true` with `previous_interaction_id`; a 28K
  prefix hit 26.8K on the second call, 3 s later. Open: explicit caching would need the
  Google edge on `generateContent` — a second wire, a cache resource per system-plus-tools
  prefix with its TTL and hourly storage fee, created by an extra call and recreated when a
  doc edit changes the prefix — for at most ~45K cached-rate tokens a turn at today's size.

### An operator can watch an agent work, and read a turn back (2026-10-13): LANDED

Watching one real wake took opening `data/log/log.db` with sqlite and hand-decoding
`parts`; the run log carried boot lines only, and both door clients joined as a principal.

- **`liquen tail [--agent] [--session] [--recall n] [--follow] [--json]`** (`src/tail.ts`):
  the door's tail with `observe: true` and no other verb. The recall carries thinking and
  the recalled steps' spend; each model call's spend is pushed as `{usage}` after the step
  it paid for (main's meter fans it to the doors, `Doors.usage`). The painter's `watch`
  mode draws every outcome with its facts. Never raises a daemon (`attach(a, {raise:
  false})`). `--json`: one object a line, `id`/`turn_id`/`type`/`ts` always present.
- **Turns** (`src/turns.ts`): derived from a session's room — the steps from the look to
  the closing (`end_turn` or another terminal stop), a trailing harness error, or the
  principal's cut; a first think that failed is a turn of its own, handled by the error's
  id. The opener is the news at or before the first step's `extra.consumed`, looked up by
  id when it was said in another room. main writes `turn <session> <handle> · opened by …
  · N steps · N calls · N tool errors · tokens in / out / cache-read · <end> · <duration>
  · checkpoint <id>|no checkpoint` on each busy → idle edge; `liquen turns [--agent]
  [--session] [--limit] [--json]` prints the same per turn from history.
- **`liquen log export --turn <id|last> [--md]`** (`src/export.ts`, task `log`): one turn
  as markdown — opener, each step's thinking, words and calls with full output and facts,
  per-step spend, totals, and the first checkpoint whose `covers` reaches into it.
- **`extra.exec`** on an exec tool's result: `{exit_code?, duration_ms, bytes}`. Bash
  (both planes) reports the exit status and the size of everything it printed through
  `ExecTool.execute`'s `report`; act times the call. It is `extra` by the admission rule
  (dropping it costs only auditability); the parts the model reads are unchanged.
- **`liquen status --json`**, and status's text now ends with each agent's mind: the turn
  holding its lease, the last turn's end, the next wake, the last error.
- **`liquen cli --fail-on-tool-error`**: exit 3 when a call of the session's that ran after
  the CLI's message failed (refusals and cancels excluded).
- **`log.spend(query)`** reads the usage table back on both adapters (suite-tested).

Verified against a real org's log (one 25-step wake, read-only): `liquen turns` and `log
export --turn last` read it; the per-step tokens sum to the usage table's.

`turns`, `log export` and `status` read the store directly, as `status` always has: they
must answer for an org that is not running, which the door cannot.

### The scope everyone writes is `shared` (2026-10-14) — LANDED

"Organization" meant four things: the deployment itself, the config section that holds its
clock, locale and agent defaults, the tenant id a bridge files its sessions under, and the
docs scope every agent reads and writes. The scope is the odd one out — the seed already
explained it by its access rule, not by its owner — so it is `shared` now: the folder
`data/shared/`, the `DocScope` value, the handle prefix (`shared/memories/contacts`), the
table's scope value and its RLS, the PATH layer `data/shared/bin`, and the scaffold's
`entrypoint.sh`. The cascade reads as a narrowing: system · shared · agent · conversation.
The org's own instruction keeps its name, `shared/instructions/organization.md`, since it is
still about the org. `organization` in `config.jsonc` and `connections.whatsapp.organizationId`
are untouched: they name the deployment and the tenant, which is all the word means now.

A live org renames its folder (`mv data/organization data/shared`) before the boot that
brings the package in; the docs inside need no change, since the index reprints handles
every turn. The orgs on this machine were moved with it.

### Work that ends after its turn is reported to the session (2026-10-15) — LANDED

Seen on `~/new`: the agent pressed a bank bot's button, the send tool answered `sent`, the
agent told its principal "Apreté ¡Sigamos!" and ended its turn; a second later the bridge
refused the press (422, WhatsApp's 479). The row went `failed`, which wakes nobody, so the
agent's last word stood until the principal asked what happened. The same shape holds for a
background job: the ambient block dropped a dead job without a word.

A **report** (`src/report.ts`) is how such an end arrives: an `alarm` the harness writes into
the session that did the work, `extra.report.kind` naming the end, `payload.ref_id` the row
it is about; render shows `<system kind="report">` and the system instruction tells the agent
to recover. Two kinds:

- `undelivered` — the model's own send (`payload.turn_id`) failed for good: a permanent
  class, a transient one past the ladder's last rung, or a failure the wire reported after
  naming the message. `log.undelivered(now)` claims such rows once (`status.reported_at`, one
  conditional UPDATE on SQLite and Postgres, suite-tested on both) and the clock's fourth
  pass publishes their reports; main runs the same pass the moment the update stream shows
  a row of the model's own go `failed`.
- `job_ended` — main probes the local shells every 2s (`sandbox.ended()`); the ambient look
  settles dead jobs into the same list, so either look tells a death once.

### A call's later word is a late tool_result, and bash is its own monitor (2026-10-17) — LANDED

The report alarms of 2026-10-15 told how work ended, but in a voice of their own, apart from
the call they were about, and only at the end. Two things followed from looking at them
beside Claude Code's Monitor: what a call does after its answer is the call's business, and
a watch over a command's output is a property of the call that runs it, not a tool.

**Late results** (`src/late.ts`, §3, §9). A `tool_result` carries flags that place it in its
call's life: `gated` (the approved call's outcome, the field's new name), `async` (the call
answered before its work was done: a wire send, a command past its wait), `update` (a later
word the harness writes against the call) and `final` (nothing it set in motion still runs).
A late result renders `<system kind="tool_result" …flags>call → output</system>` and drops
with the tool traffic when its turn closes; an update is news that wakes now, as an alarm
does. The undelivered send is the final update on its send call; reports and
`<system kind="report">` are gone. `liquen turns` reads an update as a turn's opener.

**Bash** (`src/exec/bash.ts`). `timeout` became `wait` (`system.bashWaitMs`): a command still
running at its wait is answered async with what it printed so far and runs on; its end is an
update carrying the exit status and the lines printed since. The harness keeps reading the
pipe into the spool (`.out/bash-<id>.log`), which also ends a quiet killer: the readers used
to be cancelled 150ms after bash exited, so a `cmd &` that wrote to the call's output died of
SIGPIPE on its next write. `wake` (a regular expression) turns matching lines printed after
the answer into updates, batched and spaced; each job's ambient line wears its glance, the
last line it printed. Jobs are told final when reaped at shutdown ("stopped with the
harness"). The shell probes its own jobs; main only publishes what it tells.

Migration: `payload.deferred` → `payload.gated` in each org's events (one UPDATE), and
`system.bashTimeoutMs` → `system.bashWaitMs` in each org's `config.jsonc`.

### A steering room on an org account, and surfaces that render (2026-10-19) — LANDED

The CRM an org runs wants a group chat with its agent: every user of the CRM
talks to the agent in one room, and the room shows the agent's work as the UI draws
it (a tool call as a card, presence as a status, a turn folded by its steps). Neither fit:
a mind surface was a self-talk or a DM, and every crossing reached a surface as a tagged
line in the org's tongue.

**The steering room** (§4, `store/roster.ts`, both backends). A fourth branch of the
`aliases` view: on an org account that names its agent (`extra.agent`) and declares a room
(`extra.steering`), the conversation addressed by the agent's own name is a surface of its
mind, `principal` null. Fan-in signs a room line with the sender the wire names; a line
naming none crosses as nothing. A room line on another surface is tagged with the writer's
name. The declaration is what keeps a Slack bot row, which also names its agent, from
having a room that `chat.postMessage` would resolve as a channel named after the agent.

**Raw surfaces** (`connect/mirror.ts`). `extra.raw` on a connection: its crossings carry the
event's own parts, and `extra.via` gains `type`, `turn_id`, `sender`, `surface` and
`action`. `AliasRow` gains `raw`; `principal` became optional.

### One `liquen log` reads what the agents did (2026-10-19) — LANDED

Reading a week of a live agent to find what broke took SQL against `log.db`: the commands
and their outcomes joined by hand, failures found by grepping output, spend summed without
prices, and an instruction swap found only by file times. The readers it had were spread
over three commands (`turns`, `tail`, `log export`), and `export` covered one turn.

**One command, views over one set of filters** (`log.ts`, `views.ts`). `liquen log` prints
the views and what each is for; every view that reads history takes `--agent`, `--session`,
`--turn`, `--since`, `--until`, `--match` and `--json`. The views: `turns`, `export` (every
session the filters keep, markdown or JSON lines), `errors` (grouped by message, kinds
tool · provider · system · proxy), `tool-calls`, `requests`, `spend` (by day, turn,
session, model or agent) and `tail`. The `turns` and `tail` commands are gone: `liquen
update` removes the package's own tasks for commands a release no longer exports, and
names an org's own task that runs one.

**Requests** (`store/log.ts`, `store/pg/log.ts`, `sandbox.ts`). The egress proxy's audit
line is also a row of a new `egress` table — method, host, path, status, the grant's
agent, whether a credential was swapped in. A request carries no turn; the view matches
it to the turn of its agent whose span holds its time. The Cloudflare sandbox's egress
does not pass through this proxy and has no rows.

**Errors' kinds.** A model call's failure carries `origin: "model"` on its error row; an
error row without it is the harness's own. Rows written before read as `system`.

**Inputs** (`inputs.ts`, `xi.ts`, `nu.ts`). A step stamps `extra.inputs`, a hash per input
— each doc but memories, each tool spec, each file under a program folder on PATH, the
agent's settings, liquen's version — when the set differs from the session's last stamp.
`turns` prints `── changed: …` before the turn whose inputs changed; only hashes are
kept.

**Prices** (`prices.ts`, `system.prices`). Rows of model, `valid_since` and rates per
million tokens, the package's list under the org's; cost is computed when read, never
stored. The package's Anthropic rows start on the day they were read off the pricing page,
since the page dates no model; earlier Claude calls read as unpriced.

### A command the harness went down with is told lost (2026-10-18) — LANDED

Every job ends in a final update while the harness lives, and shutdown reaps each one told
"stopped with the harness". A harness that dies without its shutdown (SIGKILL, OOM, the
machine) tells nothing, and the agent waits on an end that never comes, with nothing to say
it should stop waiting. The log is what survives, so it is what remembers: a call that left
work running answers `async` (a `cmd &` now does too, not only one past its wait), and at
boot main reads the bash calls answered `async` with no `final` update (`Log.unended`, the
store's anti-join beside the open asks, SQLite and Postgres) and tells each final, lost.
The group is not adopted: its pgid may name a stranger after a reboot.

Left: a `cmd &` whose own command fails is answered as an error, which carries no `async`,
so if the harness goes down before that job ends, nothing is told.

### Jobs are files, and outlive the harness (2026-10-19) — LANDED

Every bash call runs as a job from its start (`exec/jobs.ts`): a small job shell, in a
session of its own, writes the command's output, its group and its exit status under
`.out/`, named by the call's id, and carries the call's id in its environment. The harness
answers from those files and follows a job past its answer from them, so nothing about a
job lives only in the harness. Decided with the user:

- A restart leaves jobs running: reload, deploy (`liquen reload main`), crash and respawn.
  Jobs are closed explicitly, by `liquen stop` (main is asked with SIGINT and kills them,
  each told) or by a kill. A restart is SIGTERM, which leaves them for the next main.
- The next harness adopts what the last left. At boot, each call answered async with no
  final word is followed on (its end told at once when it came meanwhile); one that left
  no job is told lost. A call a crashed turn left unanswered is answered from its job
  instead of "orphaned" (`ExecTool.recover`). A group found again is believed only when one
  of its processes carries the call's id (`/proc/<pid>/environ`): after a reboot the
  number may be a stranger's.
- The spool is capped at 50 MB (its older half dropped, the agent told once) and a
  finished job's log is swept 7 days after its last word: constants, not knobs.
- A remote sandbox runs the same job shell; one script looks at all of a shell's jobs
  every 5s, a followed job holds the lease on, and `sandboxSleepMinutes` counts from the
  last job's end. Cloudflare promises no runtime: an instance replaced takes its jobs and
  files, and that is told as lost.
- An outcome can be an error and async at once (`ExecOutcome.is_error`): a `cmd &` whose
  command failed is owed its end like any other.

The cap first cut by emptying the log and writing its newer half back, which lost what the
job wrote between the read and the emptying (a flaky test caught it). It now punches a hole
over the older half (`fallocate --punch-hole`, here and in the remote script): offsets
stay, nothing is rewritten, and the job's appends lie past the hole. The cap is measured in
blocks on disk, so a punched log is not cut again and a restarted harness needs no record of
earlier cuts. The cost: the log keeps its apparent size and reads as zeros where the hole
is, so `cat` or `grep` over a whole cut log meets them; `tail` does not.

Run live on 2026-10-20 against the deployed gateway (`LIQUEN_TEST_SANDBOX`, a `lite`
container): every gateway case passes, the cap included (the punch works on its ext4), and a
live-only case shows a sandbox destroyed under a running job told as lost, once. A 150s job
under a 1-minute gateway sleep ran to its end: the probe's requests keep the container on.
The harness-side lease (main stopping the sandbox past `sandboxSleepMinutes`) was not run
live; an org with `sandbox` set is its first live run.

### Bubbles, and an egress proxy that judges every dial (2026-10-19) — LANDED

Prompted by Deno's future (Deno Land joined Cloudflare 2026-10-09; the runtime gets a year
of fixes), which made the sandbox seam worth having on its own terms, apart from the
runtime. `system.sandbox: "bwrap"` runs each agent's shells in a bubblewrap bubble (DESIGN
§9, "Bubbles"); the proxy work came from comparing ours with Anthropic's
`@anthropic-ai/sandbox-runtime` (srt 0.0.80), which shares the skeleton (bubblewrap, no
network namespace, a host proxy over a unix socket, a CA, placeholder swap) but is a policy
engine first. Decided with the user:

- **Bubbles stay opt-in.** The bare shell is the default; the catalog and the boot line
  recommend the bubble on Linux. Named "bubble", not "jail".
- **The proxy refuses this machine** (`proxy/guard.ts`): resolve once, drop refused
  addresses, dial the survivor. Before it, a bubble could reach any loopback service of
  the host through `CONNECT 127.0.0.1:<port>`. `system.egressRefuses` adds ranges.
- **One socket per agent**, so attribution needs no handle and a peer's handle is refused.
- **Transparent egress in bubbles**: the holder is the resolver (127.64.0.0/10, a name per
  address, listeners per name on 22, 80, 443, 3306, 5432, 9418), so ssh, plain http and
  database clients go out with no proxy setting and no per-tool shims (srt sets
  `GIT_SSH_COMMAND`, a SOCKS proxy and a JVM agent instead, and lists clients that ignore
  proxy variables as a known gap). Listeners per name, not per port on the wildcard, so
  the agent's own servers on loopback keep those ports. bubblewrap's own network namespace
  refuses ports below 1024 even with the capability added, so the harness prepares the
  namespace (`unshare -r -n`, port floor 0) and bubblewrap shares it.
- **Refusals say why**, as the status phrase and the body, and are audited.
- **TLS is decrypted on the tunnel itself** (node:tls server-side over the tunnel's
  socket, node:http fed the decrypted stream), replacing a loopback TLS server per host.
- **Bubbles outlive the harness** with the jobs (the entry above): recorded per agent,
  adopted by matching view, and a stale one kept while it holds a job.

Left: UDP has no way out (QUIC falls back to TCP); a port off the list is unreachable; a
tool installed under the user's home sees only its PATH directory (mise's python lacks its
library); a fronted host's name is checked by the guard but re-resolved by `fetch`.

### A bubble's reach: any port by proxy, the org's ports by name, its tools' folders (2026-10-20) — LANDED

The four points the bubbles entry left, decided.

- **Ports.** `system.egressPorts` names the ports a name answers on with no proxy setting
  (default ssh, http, https, mysql, postgres, git). Each costs a listener per name the
  bubble has looked up, so the list stays short. A bubble's shell is now issued
  `HTTPS_PROXY` too, pointing at its holder (`127.0.0.53:3128`), which hands the bytes to
  the proxy as they came: a client that reads it reaches any port, through the same guard.
  `HTTP_PROXY` and `ALL_PROXY` are not issued: a plain-HTTP client may reuse a proxy
  connection for a second host, which a CONNECT-per-connection holder would send to the
  first, and a `socks5h://` value breaks Python `requests` without PySocks.
- **Tools in the home.** `system.bubbleMounts` shows more of the machine, read-only; a
  mount that holds the org's folder or lies in it is refused at open. The boot names a
  tool folder PATH reaches into that no mount shows whole (mise, nvm, uv). Mounting the
  parent of every `bin` on PATH was set aside: the explicit list says what every agent
  reads. A shim (mise's, pyenv's, asdf's, rustup's) finds its tool from `HOME`, which in a
  bubble is the agent's folder, so tools reach a bubble by their own folders on PATH
  (mise activate does that).
- **UDP** stays without a way out.
- **A fronted host resolved twice** stays: the guard checks the name, then `fetch` resolves
  it again. Only hosts a grant names are terminated, and their DNS is the org's to trust.
  Pinning the address means forwarding through `node:https` with a `lookup`, and redoing
  the compression handling that rests on `fetch`.

Checked end to end with the real proxy and guard: mise's Python 3.12 runs with
`~/.local/share/mise` mounted and fails without it (the boot names the folder); curl and
Python's `urllib` reach `tls-v1-2.badssl.com:1012` through `HTTPS_PROXY`, and curl
without it cannot connect; `127.0.0.1.nip.io:8443` is refused 403.

### A send's tale, and a bridge that is not there (2026-10-20) — LANDED

A send that failed transiently was told nothing until the ladder's last rung failed, about
29 hours after the first failure (the rungs wait from each failure, so they add up), and
the agent believed it sent all along. The realistic cause was the WhatsApp bridge down
after a reboot, which nothing reported either: its rows went on saying `connected`.

- The ladder's last rung is 12h: the ladder gives up about 17h20m after the first failure.
- **Stalled:** a send still not out 15 minutes after it was made, queued or failed, is
  told once, not final: why (the wire's error, or "nothing has taken it: its connector is
  not running" for an offer nobody took in a minute), how much longer the ladder tries,
  and how to take it back. 15 minutes falls while the row waits for its third retry.
- **Corrected:** a send told stalled or undelivered, or withdrawn, that goes out after all
  is told final, with how late.
- **Withdraw:** `cancel` with the id of one of ours that has not gone out marks it
  `withdrawn`: the one "withdraw by id" verb, beside open asks and scheduled wakes. `send`
  pointing `re` at a message not yet out (reply, react, edit, delete) is refused, naming
  `cancel` when the message is still waiting to go. The sweeper never offers it again, the
  claims skip it, and the window shows `status="withdrawn"`. The dispatcher reads a row
  once more before posting, so one withdrawn while waiting its turn does not go; one
  withdrawn while its post is already on the wire may still land, and is
  then told as corrected.
- **Bridge probe:** the WhatsApp connector asks `GET /sessions/{address}` every 30s; three
  silent rounds mark the sessions `bridge_unreachable`, which the anchor's down block
  shows. A round it answers sets each row to the bridge's own word wherever the row says
  otherwise (`connected`, `disconnected`, or `unpaired` for a session it does not hold). A
  `logged_out` row is left to the bridge. The first run on this machine found the org's
  second WhatsApp row (`5492615550118`) saying `connected` while the bridge answered 404
  for it: a session the bridge no longer holds, which the map had kept.

Each tale is one conditional UPDATE on its own stamp (`stalled_at`, `reported_at`,
`corrected_at`), in SQLite and Postgres alike; the store suite passes on both (the two
Postgres failures in the suite are this machine's Spanish locale and a lease test, and
fail on main too).

### One word for a down account, and a connector that is not there (2026-10-20) — LANDED

The anchor's down block read whatever each connector wrote: WhatsApp's bridge words
(`disconnected`, `logged_out`), the probe's (`bridge_unreachable`, `unpaired`), the polls'
`failing`; Slack and GitHub wrote nothing, so a revoked token left the row silent. Now
every row speaks `ConnectionState`, and the line is `<reason> since <time>`:

- `signed_out`: the service ended the access. An OAuth refresh refused as `invalid_grant`
  (the broker now keeps the issuer's reason instead of a bare null: `refusal`, `tokenOf`),
  an installation GitHub no longer knows, a vault grant gone, a Slack `token_revoked` /
  `invalid_auth` / `account_inactive` on a send or on the socket's open, a gh 401, a phone
  that unlinked the device (and a session the bridge does not hold, which is the same
  thing heard late). A send refused so is `SignedOut`, permanent, and marks the account;
  the next post that lands, or the door, brings it back.
- `unavailable`: a WhatsApp socket dropped; every Slack socket gone two minutes.
- `failing`: a poll three sweeps without a read. Each poll keeps its own word on the row
  (`error_calendar`, `error_mail`, `error_teams`), so the row fails while any does.
- `bridge_down`: the probe's three silent rounds.
- `suspended`: WhatsApp's `TemporaryBan`, which the bridge now posts as `temporary_ban`.
- `connector_down`, never stored: each connector process stamps `heard_at` on its rows
  every 30s (`heartbeat`), and the anchor reads two minutes of silence as the connector
  stopped, since the last stamp, over whatever the row says.

Silent faults this closed: the polls' "since" moved with every restart (a state was
written when a process's memory changed, not the row), and Microsoft's three polls on one
row flipped it between `connected` and `failing`; one revoked grant restarted the whole
Google or Microsoft process every five minutes (the wedge counted any failure, now only a
sweep that reached nothing); a gh failure had no class, so a revoked token was retried for
17 hours; a missing access token was a permanent 401 even when the token endpoint was
merely unreachable.

The org's stale WhatsApp row `5492615550118` (a sole-bot session whose device WhatsApp
removed on 401 `device_removed`, its logout posted to sole-bot's webhook while sole-bot
was down) was removed with `liquen connect --remove`.

### The path a pushed service dials is watched (2026-10-20) — LANDED

A tunnel that died left GitHub's webhooks and Graph's Teams notifications with nowhere to
land, while every connector stayed up and beating: nothing said so, and what was missed
was read back only at the next boot's catch-up. Now a pushed connector (`heartbeat(service,
{ pushed: true })`: GitHub, and Microsoft when it listens to Teams) fetches its own
`<publicUrl>/<service>/ingest` on each 30s beat, the same `GET /` the doors check by
hand. Three misses in a row ask the edge on this machine too, and put `tunnel_down` (the
edge answers) or `edge_down` (it does not) on the service's rows as `extra.inbound`,
stamped `inbound_at` when it moves; the run log says it once each way. It is not the
row's `state`: the account is whatever it was, and the anchor shows the path over it
until the first answer takes it off. Slack rides its socket and WhatsApp its bridge on
this host, so neither probes.

### Mind surfaces are recorded under `extra.mirrors`, and ownership decides who steers (2026-10-20) — LANDED

Decided with the user while wiring a CRM's room: three ways a mind meets a wire, each with
its own condition, and every record in one place on the connection row.

- **Self-talk** only on a connection an agent owns (`mirrors.self`; WhatsApp derives it).
- **DMs** only with an account the agent owns: a principal of the agent, identified by a
  handle (phone, email), writing to the agent's own number or bot (`mirrors.dms`; WhatsApp
  derives it from the roster phone). An org account's DMs stay the world's.
- **Steering rooms** only on an org account (`mirrors.rooms`, agent → conversation), the
  one mechanism an account several agents share can host. Slack adopts a channel named
  exactly as an agent that owns no account, once, by id, and lets it go when the bot is
  out; both moves are a `room` line in the mind, crossing to surfaces as `[system]`.
  A CRM's connector writes `{ <agent>: <room> }` at connect.

`extra.agent` and `extra.steering` are gone, and so is the `speaks` view with its handle
scan of ownerless rows. An agent speaks through what it owns and every credentialed org
account (`speaksThrough`, the same rule as the env's surfaces). Its principals, undeclared:
itself when it owns an account (revoked ones count — a person stays a person), else the
org's people — members who own an account, and people alone — never another agent that
holds none, so a local team with no accounts does not become everyone steering everyone.
`liquen connect slack bot --agent` now makes the bot that agent's own account. The Slack
manifest gains `channel_left`, `group_left`, `channel_archive`, `group_archive`; an app
made from the old manifest needs them added.

No heal: rows written with `self_conversation`, `dms` or `extra.agent` stop binding until
their account is connected again.

### Teams mind surfaces: the self-chat, a principal's DM, and steering rooms (2026-10-20) — LANDED

An owned Teams account now has Slack's two surfaces, and an org account hosts steering
rooms. All three are written by the Microsoft connector on the `(microsoft, <upn>)` row; the
alias view needed no change.

- **Self-chat** (`mirrors.self`): recorded at ingest, at the first line in an owned
  account's chat whose only member is the account, by the id the notices carry. The plan
  was to write `48:notes` at sign-in, but the dispatch takes only `19:…@…` ids, and a
  record that differs from the notices' id would let the echo of a CC land as a separate
  row in an alias chat, which fan-in copies into the mind. Recording at ingest is right
  whichever id Graph uses.
- **DMs** (`mirrors.dms`): a member writing to an owned account in a oneOnOne chat, named by
  the grant that is their account, else by the email the chat lists for them
  (`$expand=members` already carries it; no new scope). The account's own agent is never
  recorded. The email lookup also stamps `agent.id` on lines and reactions from members
  with no grant.
- **Rooms** (`mirrors.rooms`): on an org account, a group chat whose topic is exactly an
  agent's name (one that runs and owns no account), adopted at its first line or room
  change and let go when the account is taken out. Channels come from the keeper instead:
  a channel's one subscription belongs to whichever grant reached it first, so the org
  account's own hourly listing adopts a channel named as the agent and lets go one it no
  longer shows. Both moves are a room line in the mind (`mindRoomLine`, now shared with
  Slack).

A chat two connected accounts share reaches both subscriptions, and the row merges into
whichever landed first, so a principal with a grant of their own could write to the agent's
account and the row would anchor to the principal's. Two changes cover it: records are read
off the chat's members, so either delivery writes the same, and `aliasOf` matches a
Microsoft account on its domain, the way Slack matches its workspace.

### A decrypted tunnel answered once and closed (2026-10-21) — FIXED

Every terminated tunnel was destroyed the moment its first answer was out, while that
answer said `Connection: keep-alive`. A client that pools connections sent its next request
down the dead one: curl redials on its own, but `fetch` does not, so a CLI firing reads in
parallel from a bubble lost two to four of them a wake as `fetch failed`, and the proxy's log
never saw them, since they died before a request was parsed. The runtime's HTTP server
treats a server that is not `listening` as closing and destroys a connection when its
response finishes; the decrypting server listens on nothing, so it was closing to the
runtime from the start. It now reports `listening` until `shutdown`, and a tunnel stays
open between requests until its keep-alive timeout.

### A principal's edit, deletion and reply say what they act on (2026-10-21) — LANDED

A surface's edit, deletion or reply reaches the mind as a copy carrying its `action` and a
`ref_id` the mirror translated to the line it names, and the home render drew it as a plain
`<principal>` line: an edit read as a new line, a deletion as an empty one, a reply as if
it answered nothing. The element now wears `action` and `on`, the quote a reaction already
used, since the room's lines have no ids to point at (the agent's own are bare text). A
copy whose quote resolved to nothing names its own surface row, and stays a plain line.

### A number typed with `+` hung its send (2026-10-22) — FIXED

The mind wrote two first contacts as `+542615550103` and `+542615550104`, numbers it read
off two clinics' websites. A first contact's address was kept as typed, so the log opened a
`+…` conversation and the bridge built `+542615550103@s.whatsapp.net` from it. WhatsApp
never answered the lookup for that JID; whatsmeow waits 75 s for an answer, the dispatcher
30 s, so each attempt read `no answer from localhost:8081 within 30s`, the rows stalled, and
the bridge's log said nothing, because it never wrote a refused dispatch down. `aimOf`
now spells a phone-shaped `to` as its digits after the exact address finds no conversation,
so a typed form of a known chat lands in that chat and a stranger opens under the wire's
own address; a list's members are spelled the same way. On the bridge (open-bsp-whatsmeow),
a dispatch to a number in any other spelling is a 422; a send to a number with no LID on
file asks `IsOnWhatsApp` first (the answer files the LID, so each number is asked once) and
is a 422 when nobody is there; and every refused or failed dispatch is logged with its row
id. Both numbers were landlines
with no mobile `9`, so whether they are on WhatsApp at all is the check's to say.

### A token is held to its paths (2026-10-22) — LANDED

A grant was bound to hosts only, so a service key that opens every tenant of an API opened
every tenant for the agent too: a CRM's agent bearer is one such key, and its CLI pinning
the tenant is a courtesy the agent's own `fetch` does not owe. `liquen connect token` takes
`--paths`, written as `extra.paths` beside the hosts, and the broker spends the token only
on a request whose path lies under one of them, by whole segments (`/organization/42/`
holds `/organization/42`, never `/organization/420`). The path judged is the one the proxy
re-originates, dot segments already resolved by the URL parser; one the origin could still
read as another, an escaped slash, backslash or dot, is refused rather than read, since an
origin that decodes before it routes would walk `…/42/events/..%2F..%2F7/` into tenant 7. A
refusal is the host binding's 401. Rows written before declare no paths and stay unbound.

### A model key lives in the vault (2026-10-22) — LANDED

The model key was the one secret the harness took from its environment, so a container got
it as an env var, a laptop as a `.env` line, and a key per agent was not expressible.
`liquen connect ai <provider> [--agent <id>] [--no-probe]` stores it as `ai:<provider>`, or
`ai:<provider>:<agent>`, an agent's own, after one model listing through the provider's own
client has taken it. `transports` now holds a client per provider and key, and every call
asks the vault which key to spend: the agent's own, else the org's, else nothing, which
leaves the SDK to read the environment as before. So a key connected or rotated while the
org runs is spent from the next call, and agents spending one key share its client. The
row is the harness's own, never fronted, and `connect --remove ai:<provider>` takes it
back. Tried on Gemini: a bogus key refused with Google's sentence, a real one stored, and a
call with no `GEMINI_API_KEY` in the environment answered from the agent's row.

### An agent's shell is on the org's clock (2026-10-22) — LANDED

The system prompt names the org's timezone and every stamp the harness renders is on it,
but a program the agent ran printed on the machine's: the laptop's zone in a bubble, UTC in
a container. So a tool's own stamps (a CRM's digest, `date`) stood beside the harness's on
another clock, and the model converted between them. The shell now gets `TZ` from
`organization.timezone`, beside `LANG` from the locale, locally and in a Cloudflare
sandbox alike, and a tool reads the zone the way every program does, with no flag or
variable of its own. `date` honours it only where the box holds tzdata; Deno carries its
own zones.

### The docs tools outlive the list, and `update` brings the tool docs (2026-10-23) — LANDED

Two open items, both an org losing its tools' words to a list or a folder it already had.

- **`agent.tools` and the docs table.** With `system.docs: "table"`, `read · write · edit`
  are the agent's one way to its docs, and the scaffold's list (`search`, `schedule`,
  `cancel`, `bash`), written into every org's `config.jsonc`, filtered them out, so the
  agent could not read its own instructions. They now stand outside the list where the
  docs are the table's (`specsOf`), each call still the gate's. Chosen over a list that
  must name them, which would have stopped every table org at boot until its file was
  edited; on files the list decides as before, since there they are no tools of the
  harness's.
- **Tool docs on `liquen update`.** Seeding never returns to a folder that exists, so a new
  tool's doc never reached an org's `system/tools/` (boot: `… is missing`) and a parameter
  a release added stopped the boot (`no item for \`x\``). The sync that follows the lock
  now runs as `update --sync <from>` and brings the tool docs (`bringToolDocs`): one
  missing is laid, one still word for word what `<from>` published (fetched from
  `jsr.io/@liquen/liquen/<from>/src/seed/…`) takes the new words, one the org edited is
  kept and named, with the way to take the release's (delete it, run `liquen update`). A
  doc the release did not reword is never mentioned; a folder linked at a checkout is left
  alone. The sync reads the org's `.env`, since a docs table is reached with PGPASSWORD,
  and works through a `Relaybed` (`text`, `swap` while unchanged) on files and on the
  table alike. Tried against the registry: a scratch org laid with 0.1.60's tool docs took
  this release's for the four unedited, kept the edited one, and a second run changed
  nothing.

An org moving from a release before this one runs the new sync as `--tasks`, which
names no `<from>`, so every tool doc that differs is kept and named rather than brought,
once; releases before 0.1.60 published no tool docs to compare against, with the same
effect. Deleting the named files and running `liquen update` again takes the release's.

### The proxy fronts credentials, and a bubble shares the machine's network (2026-10-23) — LANDED

Decided with the user: what a sandbox buys is protection, and direct internet access is
fine. Every mode reaches the world directly; the proxy is the credential mechanism, used
in every mode, and fences nothing. A bubble had made the proxy its only way out, which is
what kept an org from spending a token on a local service (an API on `localhost:8080`).

- **A bubble shares the machine's network** (bubblewrap with no network namespace). It
  fences files, processes and the environment. The holder only holds the namespaces open
  (a shell that waits), so the resolver, the listeners per name, the per-agent egress
  socket, `unshare -n` and iproute2 went. The user accepted the near side: from a bubble
  the agent reaches this machine's loopback, the LAN and the machine's abstract unix
  sockets (X11's among them), as a bare shell does. Of the three ways to a direct internet
  weighed (no namespace; `pasta`; an nft redirect inside the bubble's namespace to the
  holder, read back by `SO_ORIGINAL_DST`, which was checked to work unprivileged), the
  first was chosen for now.
- **The guard went, and with it `system.egressRefuses` and `system.egressPorts`.** No mode
  uses the proxy as a fence any more, and in a bare shell a refusal protected nothing,
  since the agent dials around it. A config naming either is a boot error.
- **Plain HTTP goes through the proxy.** Shells are issued `HTTP_PROXY` and `http_proxy`
  (curl reads plain HTTP's only lowercase) beside `HTTPS_PROXY`, and `NO_PROXY` is no
  longer issued: the proxy shares the agent's loopback, so a local request through it
  arrives one hop later. The proxy serves absolute-form requests one by one through the
  same swap, toward `http://`, and bridges an upgrade (WebSocket, a dev server's reload
  channel) as it came. Checked by hand: Deno's `fetch`, curl (lowercase) and Python's
  `urllib` send a `localhost` request to the proxy when `NO_PROXY` is unset; Go's
  `net/http` never proxies `localhost`, by its documentation, so a grant on a loopback
  name reaches only clients that do.
- **A grant may bind a port**: `--hosts localhost:8080` spends only there; a host without
  one binds every port, as before. A placeholder rides plain HTTP only toward a host its
  grant names with its port: a grant for `api.crm.io` is refused on `http://api.crm.io`,
  so its token never crosses a network in the clear. The door now takes single-label names and refuses a
  wildcard over a whole top-level domain.
- **`system.bubbleMounts` is `system.mounts`**, an entry ending in `:rw` writable (a
  repository a coding agent works in).

Left: attribution of a blind tunnel. A bubble's connection came over its agent's own
socket; now a tunnel that swaps nothing is anonymous, as from a bare shell. A swapped
request still names its agent through the handle.

### Agents talk to each other unasked and at once (2026-10-24) — LANDED

Seen live: the user's agent said hola to a new peer, `dubiku`. Its send asked, and the
card reached the user's WhatsApp. Dubiku's answer asked too, but dubiku holds no account,
so its mind has no surface, and the card sat in `mind@dubiku`, seen only from the REPL.
Decided with the user: a room between agents is the org talking to itself.

- **A rule can pin a service.** `{tool, action, service?, connection?, conversation?}`;
  `service` holds on every connection of that service. The gate's target carries the
  service, and a send into a brand-new local room now resolves to the local connection
  instead of to none (a rule pinned to it used to miss the opening line). Weighed against
  overloading `connection` with service names: `send`'s `connection: "whatsapp"` picks the
  one account held there, so in a rule the same spelling would have meant something else.
- **The default table opens with `{send, service: local, allow}`.** A send on a wire still
  asks.
- **A local room summons.** The mind's attention ladder wakes now for news in any local
  room, as it does for the mind alias, sleep included. Under the digest a peer's report
  after a long task waited up to `digestMinutes` once the floor had decayed, and a night
  until morning. Left to watch: a local group of many agents, where every line wakes
  every member; the digest's batching was the defence for that shape.
- **The local connection is `default`** (it was `agent`, which read as a member's name in
  the prompt's connection clusters). One constant, `LOCAL_CONNECTION`. The live orgs'
  rows were rewritten by hand.

### Where the parts live is a section, and an ask lapses a day on (2026-10-24) — LANDED

Decided with the user, from the lines parked on 2026-09-28.

- **`deployment` is its own section**: `database`, `docs`, `sandbox`, `mounts` and
  `sandboxSleepMinutes`, out of `system`. They form a ladder, each remote value needing
  the one before it (a docs table needs Postgres, a gateway needs the docs table), and they
  say where the org runs rather than how its machinery is tuned. A section, not one mode
  knob: the user wanted each rung named. Any of them under `system` is an unknown key.
- **`gateHours` is `GATE_HOURS`**, a day, for every agent alike. An agent the clock does
  not know (a paused one) now has its asks lapse too, where before they stood.
- **`bashWaitMs` says what it is**: how long a call holds the turn in the foreground before
  it goes to the background.
- The orgs on this machine moved with it. `sole-bot` still named `system.bashTimeoutMs`,
  which no release reads, and was failing at boot on it; it says `bashWaitMs` now.

### The checkpoint is the window's floor, and a flood is skipped (2026-10-24) — LANDED

Decided with the user. The window was bounded by three numbers that only worked together: a
count cap (`windowLimit`, 500 events), a half-hour grid the floor snapped to so the prompt
prefix stood still between jumps, and 200 events of read slack for the snap. `compactAt`
had to sit below what 500 events weigh or no checkpoint ever ran, and only the defaults
were checked. A burst of more than 200 events inside one half hour put the floor back on a
sliding tail, voiding the cache every turn with no sign.

- **The floor is the latest checkpoint.** The read starts at what the session's newest
  `summary` covers and takes every visible row after it, so the prefix stands still from
  one checkpoint to the next by construction. Before the first checkpoint the floor is
  `since`.
- **The cap is `compactAt` × `FLOOD_FACTOR` (2), in est. tokens.** The read pages newest
  first and stops at the first row past it. A window that reaches it is a flood: `decide`
  asks for a checkpoint before answering anything, and that checkpoint takes no call. It
  carries the previous record forward with one line naming, as a UTC stamp, how far the
  unread stretch runs, for `search`. Its cut may fall past unanswered input; the
  `keepRecent` tail is what the agent answers.
- **Gone:** `windowLimit` (config, agent settings, the funnel), `WINDOW_ANCHOR_MS`,
  `WINDOW_SLACK`, `anchored`, and the test that `compactAt` sits under 500 events.
- **New boot check:** `keepRecent` below `compactAt`, both positive. A tail as large as
  the budget leaves a checkpoint nothing to cover, so it never runs.
- **Trade-off, chosen:** the cap applies to the agent's own work too. A turn heavier than
  twice `compactAt` reads only its newest steps (render skips the ones whose start fell
  out), and the gap after it is a flood, so it is skipped rather than summarized. Vibes
  raised `compactAt` to 150000 for turns that read a whole game, which gives it a 300000 cap.
- Tests that forced a checkpoint with `compactAt: 1` now set a budget just under the
  window's weight, since 1 makes every window a flood.
- The orgs on this machine dropped `windowLimit`.

### A flood is the world's, and the WUM cap is `compactAt`, shared equally (2026-10-25) — LANDED

The flood half of the entry above misread the user. The proposal was to bound the WORLD by
`compactAt`, one WUM at a time, not the window. Capping the whole read cut the agent's own
history like a flood: a long turn lost the ask that opened it and slid its cache again.

- **The read caps nothing past the floor.** Checkpoints bound the agent's own history,
  and the API's "prompt is too long" stays the hard ceiling. The read's cost in rows does
  not matter here: the measure is for the agent, not the store.
- **One WUM weighs at most `compactAt` est. tokens** (render.ts `capRun`). Past it the
  budget is shared equally among the run's rooms, lightest first: a quiet room goes whole
  and its unused share is split among the louder ones, each room keeps its newest lines,
  and a room whose share buys not even one is left out and counted in the rest line. The
  session's own room is never capped. The cap is a pure function of the run, so an
  answered WUM renders the same bytes forever and needs no checkpoint of its own.
- **Gone:** the flood checkpoint, `FLOOD_FACTOR`, the flood check in `decide`, and the
  count caps `WUM_PER_CONVERSATION` (8) and `WUM_TOTAL` (50).
- The checkpoint's transcript (the path a refused window takes) caps the world's runs
  the same way, so a covered flood cannot make the transcript itself too long.
- `estTokens` lives in render.ts now: the cap and the checkpoint share the unit.

### The docs table runs on SQLite too (2026-10-26) — LANDED

`deployment.docs: "table"` no longer needs Postgres. On SQLite the table lives in
`log.db`, beside the log and the vault, so an org keeps one database file on either
engine. A laptop org on SQLite can now set `docs: "table"`, then a gateway `sandbox`.

- **The rule is the handle's resolution** (`store/doctable.ts`). SQLite has no roles, so
  the owner a handle names is always the asker, and only the agent's scope and its
  conversation's take a write. No sandbox mode needed refusing: a bare shell already reads
  all of `data/`, a bubble shows nothing of `data/log`, and a gateway's sandbox nothing of
  this machine.
- **The contracts are the TypeScript ones** the PL/pgSQL restates: `parseEdits` and
  `applyEdits` for `edit`, `truncateHead` for `read`, with `read`'s footer as the Postgres
  function words it.
- **One suite holds both engines** (`store/suite/docs.ts`), moved out of `pg.test.ts`.
  Postgres keeps a test of its own for the policy under the functions.
- **`docs_write` refuses in words** ("not yours to write") before the policy refuses it
  in its own, so both engines answer an agent the same.
- `DocCalls` and `DocTable` live in `store/docs.ts`; a SQLite address carries `docs`.
- A boot test (`main.test.ts`) runs an agent's `write` and `read` against SQLite's table.
- The section comment drops "each remote value needs the one before it": only shells off
  this machine still need the docs in the table. The orgs on this machine carry the new
  words.

Open: switching an org from files to the table copies nothing across, on either engine.
The system docs are laid again, but what the agents wrote under `agents/<name>/` stays
behind as files they no longer see. A one-time carry-over on the switch is parked.

### The window only grows, and the event log says what the model read (2026-11-01) — LANDED

The "mem" batch, its first half: the event log and render. Every request is now the one
before plus new rows, until a checkpoint moves the floor; CHANGES.md holds the decisions.

- **Nothing collapses at a turn's close.** Thinking (closing steps' too), tool pairs, late
  results and inlined media stay until the checkpoint, as in pi and Claude Code. Past a
  checkpoint the turns it kept lose their thinking, whose signatures bind a prefix it
  replaced. Every cache mark is an hour: the last request's tail and this one's.
- **A turn is opener, steps, closing.** The world waits for the closing: a world line
  that lands mid-turn, the agent's own send rows among them, opens the next turn's WUM.
  One WUM per turn, its narration (rulings, late results) before it. A silent closing
  renders as said.
- **The anchor is an event** (`anchor`), written with a step when its text moved, `now`
  to the minute, and drawn where it was read as the sections that moved. A job's age
  reads in whole minutes.
- **Permission events.** Only the ruling renders; the ask is its tool_use and its
  `pending_approval` result, which carries the handle. A deny owes no errand and wakes the
  turn that redrafts; a lapse wakes nobody.
- **Quiet is a tool's word on its late results.** A send's outcome and updates wake
  nobody; any other tool's late result opens a turn like any result.
- **`<before>`.** A room's first drawn `<conv>` since the checkpoint opens on the lines
  the model never saw drawn, below the floor or hidden by an earlier cap; a reference to
  anything undrawn is pulled from wherever the log holds it. `<checkpoint before="<id>">`,
  and `search` takes a line's id as a bound.
- **Sends end with a final word**: a withdrawal is told to the sending session, and any
  session that may send to a room may withdraw what waits there.
- `compactAt` and `keepRecent` are each agent's (`organization.agents`).

Open: whether the API keeps every anchor and thinking block through a long day is measured
on `liquen start`'s stderr (`[anthropic] turn …` drops). Memory (cards, compaction, memory
instructions, unloading) is the batch after.

### A script reads its calls' answers, and they fold into its bash call (2026-11-02) — LANDED

Compared against code mode in pi (`codemode`, QuickJS) and DeepSeek Harness (`run_code`,
a sandboxed Node process): both hand the program each nested call's result and show the
model only what the program prints, while both still record every nested call. The door
answered `queued` for every call, search included, because the script runs inside the
bash call that holds the turn lease, and the use waited for a later invocation to run it.
So a script could fan out sends and never read what it had asked for. Decided with the
user:

- **The door answers.** `answerCall` (xi) is the branch `act` answers a fresh call with,
  pulled out as `answerer` so both run it: the same checks, table, card and execute, on
  the session's runner, outside the lease. The use is minted with its id and published
  with its card and result in one write, so no invocation finds it pending. The script
  gets `{id, output, is_error?}`: the page, the receipt, `pending_approval`.
- **Late words stay the mind's.** A ruling, the errand it allows, a send's fate: each
  wakes the agent as before. Only the answer in the call's own step goes to the script.
- **`extra.bash`.** The client sends `LIQUEN_JOB`, the bash call's id every process of
  its job carries; the use and its answer carry it. Such an answer is `quiet`, and
  `relevant` drops both rows, so a script that outlives its bash call wakes nobody per
  call. A late result of the call does not carry it.
- **The fold.** The window draws a script's pairs nowhere. One line under the bash call's
  answer (calls before it) or the job's final word (calls after it) counts the calls by
  tool, the failures and the asks, and quotes each failure clipped to 300 characters,
  named by its call. Compaction's transcript skips the pairs too; the bash output stands
  for them.

With it, `search` grew three things (dsh's session-query tools were the reference):

- **`calls`.** The agent's own calls, from any of its sessions, as `<call>` lines: the
  call as a card names it and its answer clipped to `CALL_CLIP`. `text` matches either
  half; `in`/`from`/`connection` are refused. Searches are left out: a page quotes other
  rows, and the search asking matched its own words.
- **`id`.** One line or call whole, by its handle or its whole id (an answer's id names its
  call); a line takes `around`.
- **`seen`** on every line and call: `window`, `checkpoint` (in the checkpoint's span and
  read back through the session's own port, so a sibling session's room is not this one's
  record), `never`.

Errors name what they ended: a failed request's error carries the horizon it read
(`extra.consumed`, the model's and a checkpoint's), a harness word about a call its
`ref_id`, a line that settled no card its `ref_id`. No `trace` tool reads them yet.

Open: a call already being answered when its script hangs up or
the principal cancels finishes (its signal never aborts): its effects may be under way. A
crash between a send's dispatch and the door's write leaves the send's row with no use row
beside it, where `act` leaves a pending use that a steal answers `orphaned`. Two ways to
close it, undecided: the door writes the use first, xi leaves `job:` uses to the door, and
main answers any it finds unanswered at boot `orphaned` (no connection outlives main); or a
lock per call, which only pays once xi runs outside main (the edge tier).

### The system prefix holds between checkpoints; pictures weigh their pixels (2026-11-02) — LANDED

A day of the growing window on Matías' org (1 Nov) showed what it costs. At 18:16 an
`aedit` of `memories/grabaciones.md`, a `load: always` doc, rewrote the system prefix
mid-turn: the API dropped every thinking block the window held (messages 11, 17 and 21),
on the next step and again on the checkpoint. A replay of each step's request from the log
showed render's own prefix held byte for byte from 15:52 to 18:17, so the edit was the
whole cause. Three checkpoints landed in 22 minutes (15:51, 16:09, 16:13) while a family
group posted photos and stickers, each weighed at the 4,784-token cap; the week's 1,677
JPEGs average 1,707 tokens by their headers, its 405 stickers 346. And every turn's log
line read `opened by unknown`, since the anchor became the step's first row and carried no
horizon.

- **The prefix is an event** (`prefix`), the anchor's shape. The first since the
  checkpoint is the system until the next one; a doc edit, a new surface, a roster change
  is a notice where its step read it, `<handle> — edited` and a line diff. Claude Code
  does the same with `CLAUDE.md` and its memory: loaded once, changes appended, all of it
  read again at compaction.
- **The agent's own edit is named, not repeated.** When every changed line stands in the
  input of one of its own calls that ran since the prefix before, the notice is its head
  alone, `— edited by you`. The test is lines, not a replay of the tool: on the files
  substrate the agent edits through `aedit` in bash, or any script, so no `edit` call
  exists to replay. A change the calls don't account for draws the diff.
- **A picture weighs its pixels.** `file.width` and `file.height` are read off the header
  where the bytes land (`saveMedia`, `filePartOf`, the WhatsApp webhook); a sticker without
  them weighs 512×512.
- **The step's first row carries the horizon**, whatever it is, so `turnsOf` names the
  opener again. The closing keeps its own, where xi measures what is owed.

Open: a prefix written on a version upgrade carries the new templates only as notices
until the next checkpoint; whether that ever misleads the model is to be seen. Tool
definitions stay live, and a changed tool doc still moves the cache.

### Search folds accents and takes a list of phrases (2026-11-02) — LANDED

`new`'s log held 201 searches from 11 Aug to 2 Nov, and 55 came back empty or named
nobody. None wanted a wildcard. Most were right to miss: the name lived only in the
principal's request, or the send asked about was still waiting for approval. Others named
the wrong room. One burst in "Gira Norte" spent 34 calls in five minutes guessing the
words for trip costs (`nafta`, `peaje`, `pago`, `plata`, `pesos`…), 20 of them empty, and
was answered at last by reading the group by time. The literal match also split the org's
Spanish in two: before 8 Sep at least 50 messages say `cuánto` and 44 say `cuanto`.

- **`text` folds case and accents**, by the name rule's `fold`, so `cuanto` finds `CUÁNTO`.
  A run of whitespace folds to one space, so a phrase matches across a line break.
- **`text` is a list**, any phrase a hit; a bare string is a list of one. The calls page
  matches the same way.
- **`%` and `_` are themselves.** The text needles never pass through a LIKE pattern on
  SQLite, and Postgres escapes them; the name columns escape them on both.
- **A row is folded once per search**, however many phrases: `holds(text, …)` on SQLite,
  `fold(text) LIKE ANY` on Postgres. On SQLite that costs about a quarter of a second over
  `new`'s 59,000 messages, against 75 ms for `lower()`, and half of it is the whitespace
  fold.
- The tool doc says to guess words together in one call, and to read the conversation by
  time when they all miss.

Open: no index serves `text`; every search scans. A stored folded column, or FTS5 with
its trigram tokenizer beside `pg_trgm`, is the step when a search grows slow.

### A principal's reply names what it answers, a call or a line out of view (2026-11-02) — LANDED

On `new`, Matías replied on WhatsApp to the `[agente usa] bash(echo)` notice, "cuál fue la
intención de esto?". The mirror pointed the mind's copy at the echo's `tool_use` row, but
the quote came out empty, because a call has no text parts. The model read a bare
question, took it to mean the send it had just made to Luciano, and explained that.

- **A call's quote is its notice's words**, `describeCall`'s one line: `on="bash(echo)"`.
- **A row of the room the window lacks is pulled.** `beforePool` reads by id what the
  room's principal lines act on (`actedOn`: a reply, edit, delete or reaction; a plain
  line's `ref_id` is provenance). Render draws it in a `<before>` ahead of the line, a call
  as `callLine` does with its answer, and the line points at it by `re`.

### Three scopes, a doc per conversation, no kind folders, and a memory's budget (2026-11-03) — LANDED

The `conversation` scope was the session's own room (`mind@matias`), which nobody wrote to,
while what holds for one chat had nowhere to go: a session's memberships are whole
connections, so the WhatsApp account was one membership.

- **`load: conditional`** names a `service` and an `address`, and loads while an event of
  that conversation stands in the window (`inViewOf` in `xi.ts`). Out of view, the doc is not
  listed, not even in the index. The scopes are `system`, `shared` and `agent`.
- **A scope's two files**: `instructions.md` and `memories.md` at the root of `shared/` and
  of each agent's folder; `system/` holds `instructions.md`, `compaction.md`, `tools/` and
  `skills/`. Seeding lays a root file wherever it is absent and never a kind folder.
- **A memory shows its budget**: `MEMORY_CHARS = 2_200`, Hermes's figure, counted on the
  body in characters. The adapters size every memory, lazy ones too (`DocHeader.chars`), and
  render prints `N% of 2,200 chars` on its heading or its index line. A notice compares a
  doc's body alone and carries the new figure in its head.
- **Open**: on the table only the agent's own scope takes a write, so a shared conditional
  doc there is the operator's to write. On files `shared/` is everyone's.

### What is due lives in the docs, as reminders, and the anchor shows tomorrow (2026-11-05) — LANDED

A board needs a step taken at a time: confirm the day before, warn the reception an hour
before. A wake set beside the board kept a second record of the plan, and a line moved to
another date left its wake behind.

- **A reminder follows the moment and any repeat** (`agenda.ts`): `remind`, `remind 1 hour
  before`, `remind at 9:00`, `remind 1 day before at 10:00`. A line for the whole day names
  its time; a done line reminds of nothing.
- **Steps within the day**: `every 15 minutes`, `every 2 hours`, `from 19:30 to 12:00`. A
  deployment's poll is a line in a doc it lays.
- **The clock fires them** (`remindDue` in `tick.ts`): every doc each agent reads, any scope,
  on the agent's clock, within `REMIND_GRACE_MINUTES` (a day), each line once at its latest
  due minute. One alarm per doc and minute, keyed by `external_id`, lands in the mind
  session with `extra.reminder: {doc, at}`.
- **Gone**: the `schedule` tool, `liquen schedule`, the `timers` table (SQLite v17, Postgres
  v8 drop it), the anchor's `scheduled` section, `cancel` for wakes, and `status`'s wakes.
- **`tomorrow — N:`** follows `today`, in its grammar, and both read every doc the agent
  reads, a shared or system doc named under its scope.
- **Open**: an org that arms its polls with `liquen schedule --cron` moves to a doc it lays,
  `every 90 minutes from 19:30 to 12:00` for a poll and `every day` at 13:00 for a report,
  before it takes this release. An org whose
  `config.jsonc` still lists `schedule` among its tools offers nothing under that name.

### The deployment section names its places (2026-11-05) — LANDED

`database` is `"sqlite"` or a Postgres URL, and `docs` is `"filesystem"` or `"database"`:
each value names where the part lives, and a sandbox off this machine needs the docs in the
database. The old `null`, `files` and `table` are boot errors. `new` and `vibes` changed in
step. **Open**: any other org's `config.jsonc` moves to the new words when it takes this
release.

### A quiet mind keeps its cache, and a cache write is priced at the hour (2026-11-06) — LANDED

Over three days on `new`, the matias agent rewrote its prefix whole eleven times after a
gap of more than an hour, about 38k tokens each. A rewrite costs 2× input and a read a
tenth or less, and a read starts the hour again.

- **A keeper per mind** (`warmth` in `transport/mod.ts`, one per mind's runner, stopped
  with the org; a named session has none): 55 minutes after a turn's call starts, it
  replays that call at `max_tokens: 0`, through the sleep hours too, up to `WARM_PINGS`
  (20) in a row. Each replay is metered as `keepalive`, with no `turn_id`.
- **The Anthropic transport sends `max_tokens: 0` unstreamed**, as the API requires. A
  live check on claude-sonnet-5-5: the streamed call wrote 20,660 tokens; the replay, with
  the same tools (`eager_input_streaming` included), thinking, effort and beta, read all
  20,660 and billed no output.
- **`cache_write` in `PRICES` is the 1-hour rate** (2× input), the TTL every mark asks for.
  The 5-minute rate it held priced every write at 62.5% of its bill, so earlier totals read
  low wherever writes weighed.
- **Open**: rewrites with no gap behind them. On the same days, five came 0 to 16 minutes
  after the call before, by their reads restarts or doc edits, not traced one by one. A
  `load: always` board rewrites every block after it on each edit.

### Small fixes (2026-11-06) — LANDED

- **A reminder's grace is the backlog.** The clock fires what came due within
  `backlogHours`, in place of a fixed day (`Clock.backlogHours`, `tick.ts`).
- **Removing an account says where to finish.** `--remove` names where each service's side
  is revoked: Slack, Google, Microsoft, WhatsApp and GitHub (`REVOKE_AT`, `remove.ts`).
- **The proxy's CA is minted per install.** `openCA` makes the pair with openssl where it
  is not whole under `data/system/`; the package ships none. An org that has its pair keeps
  it, so the orgs running today keep the root they were laid; a new key there is a delete
  of both files and a restart.
- **The containers name tzdata.** Both Dockerfiles install it. Their bases (Debian trixie
  under `denoland/deno`, and the Sandbox SDK's) already carry it, so `date` honored `TZ`
  before; the line keeps it so when a base changes. The scaffold's image also gains
  `openssl`, which its base lacks and the proxy needs for its CA and its leaves.
- **The bridge unescapes incoming cards** (`open-bsp-whatsmeow` d6742ef, `vcardUnescape`):
  `FN` and `TEL` are read back as `vcardText` writes them, so "Pérez, Juan" arrives whole.
  **Open**: the running bridge takes it at its next build and restart.
- **A connector never heard reads as down.** `downOn` reads a row with no `heard_at`, linked
  `SILENT_AFTER_MS` ago or more, as `connector down, never heard` since `connected_at`.
- **`log turns` walks a cursor.** `walkTurns` reads the room back by id and yields each
  turn once the rows before it are read, letting its rows go; `readTurns` and `seekTurn`
  stop it at a count, `--since` or the turn named. `PAGES`, the views' `pages: 50` and
  export's `ROWS` are gone: a turn's transcript reads its span whole (`spanRows`).
- **One run log, bounded.** `say` (`runlog.ts`) writes `data/run/liquen.log` for the
  supervisor, attached or detached, and for main raised alone (`--ephemeral`), which routes
  its `console` there; the detach's shell redirect is gone. The bound is `halve`
  (`hole.ts`), shared with the job spool, at `RUN_LOG_CAP` (16 MiB). Checked on a scratch
  org: `-D`, an attached run, a refused second start and main alone each wrote stamped
  lines. `liquen init --help` made an org named `--help`, and `liquen stop --help` stopped
  the org; both print their usage now, as `update` does, and a word they do not know is
  refused.
- **A member's sign-in can leave mail out.** `CONNECTORS.md` says how, beside `listen`:
  `--scopes` or `?scopes=` without the mail read scope, a revoke first on Google, whose
  consent keeps what was granted before, and no mail sent on Microsoft without
  `Mail.ReadWrite`.
- **The REPL says when the world is not connected.** `attach` tells its caller when it
  raised main (`raised`), and a REPL that did says so under its banner, naming `liquen
  stop` then `liquen start -D`, since a start refuses while main runs alone.
- **An agent's line in a steering room is an agent's.** Fan-in keeps the classifier's stamp
  on the copy (`extra.via.agent`) when it names a member other than the mind's own; render
  draws it as `<agent name="…">` when that member is not among the agent's principals, and
  such a line's `/y` settles no card (`principalsOf` on the mirror). `10-core.md` and
  `RENDER.md` say what `<agent>` is. An adopted room already stayed the agent's after it got
  an account (the alias view reads the record alone); DESIGN §4 now says so.
- **The proxy knows the agent from the connection.** Shells get
  `http://<agent>:<nonce>@127.0.0.1:<port>`; the proxy reads `Proxy-Authorization` on a
  CONNECT and on each plain request, answers `407` with a Basic challenge without the
  agent's own nonce, and audits every request with its agent. A fronted variable holds
  `sentinel-<VAR>`, and `grantFor` (agent and variable, through `frontedFor`) picks its
  grant; one the agent is not fronted answers `401`. The broker's handles stay inside the
  harness (`resolve` is gone). The nonces and the port are kept in
  `data/system/proxy.json` (600); the port is reused while free, since a kept nonce at a
  new port would leave a surviving job unreachable all the same.
  - **The client check**, through a recording proxy that challenged a bare request: curl,
    wget, pip, Python's `urllib`, Go, Deno, Rust's `reqwest` and npm send the URL's
    credentials up front; git sends them once challenged; Node's `fetch` uses the proxy
    only under `NODE_USE_ENV_PROXY=1` (and went straight out before), which the shells
    now carry.
  - **Open**: a job started before this change holds the old proxy URL and a `mu-grant-…`
    handle, so its requests are refused after the upgrade; it is restarted by hand.

### Media is kept in an object store (2026-11-06) — LANDED

The storage batch of `CHANGES.md`, a step at a time.

- **The port.** `Storage` (`store/storage.ts`, `Store.storage()`), one backend so far:
  files under `data/storage/`. Media is `storage://media/<hash>.<ext>`, the hash 32 hex of
  SHA-256 in one namespace, the extension the bytes' (sniffed behind
  `application/octet-stream`). Every ingest keeps through it, every dispatcher reads
  through `bytesOf`, the loader and the transcriber read through it, and the signed `/m/`
  path names a key. A workspace file sent on WhatsApp is kept first: the ingest served
  only `conversations/`, so such a send got a path the bridge was refused. The transcript
  sidecar is gone; a forwarded note is heard once through `refs` (below). The bridge
  labels an upload's part with its medium's type (`open-bsp-whatsmeow` 27eae8f).
- **The log guards it.** `refs(uri, event_id)` on both engines, written with each row from
  the parts it stores. `ReadQuery.uri` reads the rows that reference an object, so under
  an agent's law it says whether the agent may read it. `scoped()` hands publish the
  agent's read law (`reads`), and a draft naming an object the agent cannot read is
  refused unless nothing references it yet: the agent's own upload is told apart by that
  alone, with no table of who uploaded what.
- **`aread` reads a kept object through the agent's door.** The door's `object` verb reads
  the uri's rows through the session's port and answers the bytes only if one is there.
  The `aread` shim finds the door itself: `$HOME/door.sock` in a bubble or a container,
  else beside the agent's own `bin/` on its PATH, so a bare shell finds it wherever it
  stands; it grants Deno that one socket. `aread <uri>` prints text or the media mark (the
  uri itself, which attaches through the Files port); `--to <path>` lands the bytes. A
  Cloudflare sandbox reaches no door; that waits beside its proxy (DESIGN §10).
- **A forwarded note is heard once.** The transcriber asks `refs` for another message
  carrying the same object and takes its transcript, in place of the sidecar.
- **No mounts.** A bubble binds no `conversations/` and sees no `storage/`, and the Files
  roots drop it: a received file is reached as `storage://`, through the door. Checked in a
  real bubble: `aread storage://…` and `--to` work from inside. The `aread` shim may reach
  its own door's socket alone (`--allow-net=unix:<door>`), which the first door test, run
  with `-A`, did not show was missing.
- **References keep an object.** `collect` lets go of an object no event references once
  it is older than `UNREFERENCED_KEEP_MS` (a day); main runs it hourly (`COLLECT_MS`).
- **A bucket backend.** `deployment.storage` is `"filesystem"` or a bucket's URL,
  path-style, `?region=` where wanted; `s3.ts` speaks the S3 API with SigV4 over `fetch`,
  its keys `STORAGE_ACCESS_KEY_ID` and `STORAGE_SECRET_ACCESS_KEY`. Checked against MinIO
  (`bitnamilegacy/minio`; Docker Hub and Quay no longer serve MinIO's own image): a round
  trip, a listing, collection, and a forged secret refused. `LIQUEN_TEST_S3` runs it.
  The same suite passes on R2, against a bucket of the Cloudflare account
  (`https://<account>.r2.cloudflarestorage.com/<bucket>`, region `auto`). `new` ran on R2
  for a while: a received picture landed in the bucket and nowhere on disk, the agent saw
  it when asked, and a voice note was transcribed from the bucket's bytes. It went back to
  `filesystem` after; what it kept meanwhile stays in the bucket.
- **The policy on `storage.objects`.** On Postgres, `object_readable(uri)` is the agent's
  history law over `refs`, run as the store's owner so the agent role gets the answer and
  never the rows. Where the database keeps Supabase's bucket index, the log lays a policy
  on `storage.objects` with it: the agent role reads an object of the org's bucket when the
  function says so. Checked on Postgres 17 against a stand-in `storage.objects`, not yet
  on Supabase. The agent is the one `liquen.agent` names, as for the docs; through
  Supabase's Storage API it would be named by its token's claims, which waits with the
  edge.

### A restart keeps the thinking it finds (2026-11-08) — LANDED

`new` logged `thinking_dropped … (prefix_binding_mismatch)` on every call after five of its
restarts, until the next checkpoint: the reasoning minted before the restart, set aside.
The boots that dropped nothing came soon after the one before them.

- **The cause.** `beforePool` read each room's rows below the checkpoint `after: since`,
  and `since` is boot time less `backlogHours`. A restart moved it, so every room in view
  with rows between the two floors drew a shorter `<before>`, and the thinking after it
  was bound to bytes that were gone. On 7 Nov the floor jumped twenty hours; Gryngo had 35
  rows in that span, Florencia 27, Sol 13, the principal's own chat 32. The first call
  wrote 11,860 tokens to cache, and five blocks dropped on each call until the checkpoint.
- **The fix.** The pool reaches `BEFORE_HOURS` (24) below the checkpoint's own stamp, a
  row of the log, so every process reads the same rows. `windowOf` keeps `since`: past a
  checkpoint it bounds what a long downtime leaves owed, and in steady running it bites
  only on a row stamped older than the floor.

### What the harness derives and sends is kept (2026-11-08) — LANDED

- **A long transcript.** Past `PROCESSOR_TEXT_CAP` (4 KB) the transcript carries its
  head, cut at a word and marked `…`, and a `document` part naming the whole output as a
  kept `.txt`. The event references it, so the agent reads on with `aread`, and a note
  forwarded again takes both. The line wears it as `path`, and the Processors note says
  so.
- **A sent file.** `send({files})` and a tool's attachments keep a file of the agent's
  ground as it is named: the part is its `storage://` uri, and the path it was named by,
  from the agent's folder (or headed by the folder it lies in, `shared/plan.pdf`), rides
  `extra.paths` keyed by uri. `localFiles` and `gatewayFiles` are one resolve
  (`groundFiles`) over a reader and its roots. WhatsApp's dispatch signs the object as it
  is and keeps nothing of its own.
- **The pin goes.** Each read of a workspace path is its own object, so its bytes never
  change and the loader serves them like any received file. `extra.media`,
  `Files.snapshot` and the checkpoint's shed (`PublishOptions.shed`) are gone. A row an
  older harness pinned keeps its bytes in `extra`, unread.

### A failed model call says what kept it (2026-11-08) — LANDED

On 7 Nov the internet went for about an hour and a half. The turn at 10:47 spent its three
attempts and the principal's chat got `[sistema] Connection error.`, the SDK's words with
nothing on what failed or what came next. WhatsApp held its messages until 12:08, and the
mind answered the moment they came.

- **The event keeps the call.** An error from a call that failed past its retries carries
  `failed`: the last attempt's `status`, none when the request never reached the provider,
  and the attempts it took.
- **The mirror says it.** No status reads as the model unreached, weather the retries
  cover (`retryable`) as overloaded, and anything else as the request refused. The first
  two say the mind picks up with the next message, which is what `decide` does after a
  failed turn. The words are the org's tongue, and the provider's close the line as they
  came. The model reads the English error as before.

### Presence has levels, and the section is `shared` (2026-11-08) — LANDED

The mind compacted after every unload, but a surface heard only the unload: presence spoke
only when the principal had written in the minute before the turn, and an unload and its
checkpoint run when no news waits.

- **Levels.** `presence` is an agent knob, `shared.agents` or an `agents.<name>` entry:
  `off`, `waiting` (the default) or `tools`. `waiting` says memorizing, compacting,
  thinking and working (the model writing a call), each once a turn as it starts. `tools`
  crosses each call by name in place of working, and a call's failure with it. An approved
  call's failure crosses at every level, since its card did. `off` keeps a surface to the
  agent's words, its cards and its errors.
- **Every turn speaks.** The minute is gone, and with it `About`, `aboutOf` and the `about`
  that `onDecision` carried: presence was their only reader.
- **The section.** `organization` in `config.jsonc` is `shared`: what every agent shares,
  the clock, the backlog and `shared.agents`. Every org's file changes with it.

### A window too long recovers in three tries, while the agent is idle (2026-11-09) — LANDED

A request the API refused as too long left the agent stalled: errors woke nothing, so the
tick found it a minute later, and an input landing first was refused over the same
window. A checkpoint whose transcript was refused too failed again on every tick, with no
end, and a record cut at the output cap did the same, paying for each call.

- **The refusal wakes.** A "too long" error, and every failed try, wakes its own session:
  the look compacts at once, and the agent is idle and ready before the next input.
- **A dead turn leaves `keepRecent`.** Its cut may fall at the end of any of its steps,
  so the first try sends the window without the newest results, the ones that pushed it
  over. The steps it leaves render behind the record as narration, one
  `<system kind="tool_result">` line a call: their thinking went with the prefix, and a
  dead turn's last call would otherwise go out open without it (Gemini refuses that).
- **Three tries.** A call that answered without a record (cut, empty) or was refused for
  its size is a try (`attempt` on the error). The window first, as the thinks read it, so
  its cache holds; then lean at low effort: no thinking, each call and its outcome one
  line clipped at 500 characters a side, the rest as the window draws it; then no call:
  the previous record and what the span holds from when, for `search`. Weather is no try.
- **The output cap is derived**: `(compactAt − keepRecent) / 2` under `maxTokens`, 15K
  on the defaults. `SUMMARY_MAX_TOKENS` (16,384) is gone, and with it the transcript,
  `<previous-summary>` and `<conversation>`.
- **Gemini's wording with the count**, "input token count (N) exceeds the maximum", now
  reads as a refusal for size; it had read as no overflow at all.
- **`model_context_window_exceeded`**, the Claude 4.5+ stop when the input fits and the
  output runs into the window, was read as an ordinary ending. A think now continues as
  from the output cap; a checkpoint cut by it is a try.
- Anthropic accepts input plus `max_tokens` over the window on Claude 4.5 and later, so a
  "prompt is too long" means the input alone did not fit; older models refused the sum.

### A failure crosses once, and a run of pictures shows three (2026-11-10) — LANDED

On 10 Nov the account ran out of credit at 17:34. Sixteen calls were refused in six
minutes, and each put the API's raw JSON in the principal's chat. Earlier that day a
broadcast brought fourteen photos in twenty seconds; all of them inlined, the window grew
by 33k tokens in one step, and it checkpointed four minutes later.

- **Once until the model answers.** The mirror keeps, by mind, the failure line it last
  crossed, and the same line again crosses nothing. The model's thinking, its call, its
  voice, its silence or a presence line ends the failure.
- **The provider's sentence.** An SDK error reads `<status> <body>`; the line says the
  body's `message` and leaves the request id to the log.
- **Three pictures a run.** `RUN_IMAGES` caps what one sender's back-to-back images in one
  room inline; the rest keep their markers, and `mediaTokens` weighs only what inlines.

Open: why the calls came so often. After an error `decide` idles only while the error is
the window's last event, and the overdue digest fires on whatever lands next, so a busy
chat wakes a failing mind on every line. The refused calls cost nothing, but each is a
round trip.

### Mercado Pago: the account's payments come in (2026-11-10) — LANDED

`src/connect/mercadopago/` ingests an account's payments, both ways, by poll, and a
payment created with a `notification_url` by notification too. It has no dispatch: an
agent acts on the account through Mercado Pago's own CLI, `mpcli`, which reads
`MP_ACCESS_TOKEN`, and the door's grant fronts that variable toward `api.mercadopago.com`.

- **The door** takes an application's production Access Token, checked with
  `/users/me`. One vault row, `mercadopago:<user_id>`, holds it; one connection row maps
  the account to its owner. Its note tells the owner's agent the ingest's address, the
  `notification_url` a payment link it creates names.
- **No application webhook.** The docs set one in the panel (Your integrations → the
  application → Webhooks), but the panel of the application this account's token is from
  offers none, and `mpcli` has no webhook command yet (`listen`, `events` and `trigger`
  are announced). So nothing signs what reaches the ingest, and nothing needs to.
- **A row per state.** `external_id` is the payment id with `status` and
  `status_detail`: an authorization, its capture, a partial refund and a chargeback
  (`in_mediation`, `charged_back`) are each an event, and the same state read again merges.
- **A conversation per counterparty**, by Mercado Pago user id, a `broadcast`. The wire
  carries no names or phones; a payer's email comes on money in, a payee is its id alone,
  and the conversation is called by the email or else the `/users/<id>` nickname. The
  counterparty speaks on money in, the account on money out. A processor's merchants
  share its id, and so its conversation. Test-mode payments are dropped.
- **The poll is the carrier**: it reads `/v1/payments/search` by `date_last_updated`
  every minute, ten minutes behind its cursor, and the search lists every payment of the
  account, paid or collected; a first run seeds the cursor at now and imports nothing.
- **A notification is a pointer**: the ingest reads the payment back with the grant and
  publishes that, so a forged notification publishes nothing that is not the account's
  own.
- `poll.ts`'s `appPrefix` is optional: these grants have no client rows beside them.
- **What the search reaches**, on the live account (2026-11-11): a $2 transfer in from the
  owner's own bank (`account_fund`) landed 36 seconds after Mercado Pago stamped it. A $1
  transfer out to a bank alias is in no endpoint the token reads: not
  `/v1/payments/search`, and `/mercadopago_account/movements/search` answers 403 "Public
  access not allowed". The release report (`/v1/account/release_report`, configured
  unscheduled on that account) lists withdrawals per its docs, but a manual report sat at
  `data-ready` with no file for over twenty minutes — a day's latency at best, so the
  connector leaves transfers out to banks unread. Money received is what it is for.

### The voice speaks the locale's language (2026-11-11) — LANDED

On 10 Nov an agent paying a debt wrote two working notes between calls, in English, and
both crossed to its principal's self-chat. Its answers to them were in Spanish: the core
instruction said only "Bare text is your own voice", and the prefix names the locale only
among the env lines. `10-core` now says the principal reads every line of that voice as it
is written, in their chat, so it goes in the language the `locale` names, and notes to
oneself go in the thinking.

The same turn ran a blind dedupe on its memory doc: a checkpoint had folded away the
unload that appended two entries, and the agent, unsure it had not written them twice,
ran `awk '!seen[$0]++'` before looking. There were no duplicates; the awk took the header's
closing `---`, the one line equal to an earlier one, and the agent put it back. A model
slip, not a harness one; if it recurs, `70-memory` wants a line on looking before
rewriting.

### A turn that runs away is checkpointed inside, at a step's end (2026-11-11) — LANDED

A checkpoint waited for the turn to end, so one long turn grew its window unbounded: a
production agent reading its own logs back at 50–250 KB a read ran a turn of 72 steps
and an hour and forty minutes, its window near Gemini's 1M ceiling, every step re-sending
all of it.

- **`RUNAWAY` = 10.** A running turn whose visible window weighs more than ten times
  `compactAt`, its last step whole (every call answered), is checkpointed where it stands:
  `decide` answers `compact` instead of `think`, and the record's insert is the look that
  thinks on. Short of that, a checkpoint still waits for the turn to end.
- **The cut falls at a step's end**, as a dead turn's does, leaves `keepRecent`, and stays
  below any world line that landed since the last step's request opened: the turn has not
  read it.
- **The record says so** (`payload.running`). The turn's steps it leaves uncovered render
  behind it as narration, one `<system kind="tool_result">` line a call, as a dead turn's
  do: their thinking went with the prefix, and the API wants a live turn's calls beside
  theirs. The steps written after the record are signed over the new prefix and replay
  whole.
- **`liquen log turns`** puts such a record on the turn it was written inside.

### A checkpoint on Gemini reads the tools and system from the cache (2026-11-11) — LANDED

Over seven days in production a checkpoint call read the cache, in four orgs, 17 times of 233,
7 of 65, 0 of 47 and 0 of 29, while thinks read it routinely; the log of one of them showed
it within 20–90 s of the think before it, so the entry had not expired. Probes on
`gemini-4-argon` (Interactions, stateless, 55K-token think: 7K system, 5K tools, the rest
window; each probe in a fresh prefix) put it down to two facts of the wire:

- **`tool_choice: none` takes the tools out of the prompt.** The same checkpoint request
  counted 45,983 input tokens without it and 40,877 with it, and with it read 0 cached
  after thinks that had cached 53K. A request with no tools at all then read 38,809 from
  the `none` one's entry. A checkpoint now abstains (`toolChoice: abstain`): Anthropic's
  wire says it with `none`, which keeps the tools in the prompt (the Anthropic orgs'
  checkpoints read the cache all along), and Gemini's offers the tools with no choice, as
  the think does. The lean try, whose window is not the thinks' anyway, and a span cut
  inside a running turn, mid-loop where a call is the likelier answer, forbid the call
  (`none`). A call in place of the record is a try.
- **The implicit cache reads back only as far as an earlier request ran.** With the
  think's own tools and choice, a checkpoint cut 9K tokens before the thinks' end read
  12,106 (the system and tools) and one cut 6K before it read 0; after a request that
  ended just past the cut, the same checkpoint read 43,933 of 45,982. No think ends at the
  pinned cut, so on Gemini the head is the cached part, ~13K of a ~17K checkpoint in
  the largest org. A `thinking_level` the thinks did not send read 0 (the lean try's `low`);
  `max_output_tokens` changes nothing.

### On Gemini a checkpoint reads the window whole, and says how far (2026-11-11) — LANDED

Gemini's implicit cache reads a request back only as far as an earlier one ran, so a
checkpoint cut at the span read the tools and the system and nothing more. Measured on
`gemini-4-argon` over a 107K-token window, one think then one checkpoint, each in a fresh
prefix: the whole window and the unchanged instruction read 105,481 of 107,957 from the
cache; the same without the last anchor, 105,480; cut three turns short of the end, as
before, 11,795 of 94,801.

- **`CacheKind`**, a provider fact: Anthropic's is `marked`, Gemini's `implicit`. The turn
  config carries it, and only the checkpoint reads it.
- **The first try carries the window whole** on an `implicit` provider: the last think's
  request, its reply, the instruction. The record still covers the span (`covers`), so
  `keepRecent` stays in the window word for word. The lean try, a span cut inside a running
  turn, and a window the API refused keep the cut.
- **`through`** on the summary and on the tag, `<checkpoint before through>`: the last row
  the request held. `20-continuity.md` says what the overlap is.

### `log turns` and `spend --by turn` say what a checkpoint cost (2026-11-11) — LANDED

A turn's line named its checkpoint by id alone, and `spend --by turn` joined usage to a
turn through its steps, so a checkpoint's call stood as a row of its own under its raw
`turn_id`. On one org's log a checkpoint ran 4–21K input tokens and $0.04–0.10 against a
turn's $0.10–0.79.

- **The line prints the checkpoint's tokens and cost** after its id, in the turn's words:
  `checkpoint 811c7d 17k in / 2.8k out / 0 cache-read $0.06`. The turn's own tokens and
  `$` stay its steps'.
- **A gap may write more than one checkpoint**, until the window weighs under the
  threshold. The turn keeps every call (`checkpoint.turn_ids`), the latest record's id,
  and their sum: `2 checkpoints, the last fa48a7 21k in / 5.7k out / 14k cache-read $0.10`.
- **`spend --by turn` folds a turn's checkpoint calls into its row**, with no column of
  their own, as the other keys sum every call they hold; `--turn` keeps the same calls.
  A failed checkpoint try writes no summary, so its call has no turn to join and stands
  as its own row.

### A suspend is no outage (2026-11-11) — LANDED

On 11 Nov the laptop running `new` slept from 9:33 to 10:04. Thirteen seconds after it
woke, a turn's anchor read every row's last beat as half an hour old and listed all
three connections as `connector down since 9:33`; the agent told its principal so. Then
Mercado Pago's own probe of its public ingest timed out every beat from 10:05 on, while
the same address answered a shell in 0.3s and the tunnel had re-registered at 10:04:31:
`tunnel down`, for as long as that process lived.

- **Silence counts from the wake.** `awake.ts` compares the wall clock with the monotonic
  one, whose gap grows only while the machine sleeps; a gap grown past `SLEPT_MS` stamps
  a wake. `downOn` counts a row's silence from the later of its last beat and the wake
  (or the process's start), so a connector still silent two minutes past either reads
  down, since its last beat as before. A read looks first; the clock's tick looks too.
- **Each probe dials afresh.** `reached` fetches on a client of its own and closes it.
  The wedged probe is read as a pooled connection the suspend left dead, which every later
  fetch reused into the 10s timeout; the live process was not probed to confirm it.

Open: the turn that said so took five minutes, 10:04:40 to 10:09:49, likely a model call
on the same dead network; how long the SDK waits before it gives up is not traced.

### Presence speaks for work somebody asked for (2026-11-11) — LANDED

Presence once spoke only when the principal had written in the minute before a turn, so
the checkpoint after a memorizing turn longer than that minute went unsaid. Then every
turn spoke, and a stranger's line in a busy group painted `[agente pensando...]` on the
principal's self-chat.

- **A cause per decision.** `causeOf` reads the news a decision answers: `asked` when the
  principal spoke in the mind's room or the harness asked there (a reminder, a ruling),
  `world` when only other rooms did. A checkpoint, an unload, the turn over its notice, a
  cut turn going on and an act finishing its calls carry none. `onDecision` hands it to
  main with each decision, not only the edges.
- **The stretch keeps it.** Presence holds the last cause per agent across idles, so the
  memorizing and compacting after a turn say what it would have said. The mirror's
  `[agente memorizando...]` asks presence the same question (`asked`).
- **A word mid-stretch.** The principal's line landing in the mind's room makes the stretch
  theirs, and the kind of work running is said at once.
- **A working line per call.** `[agente trabajando...]` was said once a turn as the model
  began a call, so it came before the text that call's step wrote, and a second call
  passed unmarked: a memory edit between two messages showed nothing between them. Now the
  mirror crosses each `tool_use` at `waiting` as the line, where the call lands, the
  `tools` line unnamed. Presence keeps thinking and compacting.
- **Each occurrence speaks.** Thinking and compacting were said once per kind a turn, so a
  turn of five steps said `[agente pensando...]` before the first and never again. Now
  the stream turning to a kind from another is a new occurrence, said as it starts: each
  step's thinking, each checkpoint try. Whether any is said is still the level's and the
  cause's.

### Room events inform and never wake, in one vocabulary (2026-11-11) — LANDED, experimental

A survey of every room event the connectors can hear (142, across Slack, WhatsApp, Teams,
GitHub, mail, local rooms and the mind) found 29 reaching the log and 26 of those waking
the agent: a join in a steering room was a summons, a local room's change woke every
member, a rename in a conversation the agent held the floor in woke it. None is owed an
answer; each tells the agent about its surroundings.

- **No room line wakes** (`roomOnly`, room.ts): `newsOf` and the cheap gate leave out a
  message made of `room` parts alone, so no rung counts it, a named session's and the
  mind's included. It is read when something else opens a turn.
- **One vocabulary** (`RoomChange`, types.ts): beside `joined`/`left`/`name`, `reason`
  (`added` · `removed` · `link`, which replaces `invite`), `was`, topic, description,
  promotions, `state`, `settings`, pins, calls, linked rooms, a tracker's facts, and
  `view` for the account's own app (archived, muted, read, labels). `roomPart` keeps only
  what moved.
- **The mind says nothing of rooms.** A steering room adopted or let go is recorded on
  the account and no longer said in the mind (Slack, Teams), fan-in copies no room-only
  line, and the mirror's `[system] joined …` is gone. A released room goes quiet without
  a word: accepted while this runs, to revisit.
- **Local rooms** say `created` with the name, `added`/`removed`, the name it `was`, and
  the last leave says `closed`.
- To tune after a day or two of running: whether the read lines (`view.read`) earn their
  place, and whether a released steering room needs a word after all.
- **Slack**: every room subtype the ingest dropped maps to a line (the `group_` forms,
  topic, purpose, archive, posting rule, conversion, reminder, locked thread, huddle), and
  events with no subtype twin are lines. The manifest drops the rename and archive events
  and adds those events, and both legs ask for `pins:read`: the app wants a reinstall.
  Steering release moved onto the archive subtype.
- **WhatsApp**: the bridge's `groups` became `rooms` (deploy the bridge with this liquen),
  carrying every group field, calls, the DM timer and the app-state view. Newsletters wait
  until channel posts are read.
- **Teams**: every v1.0 `eventMessageDetail` by its type; a channel added or deleted is
  no longer read as a rename. Each grant holds a third subscription, the chats with the
  user-specific properties on. A path Graph refuses no longer costs the subscriptions made
  in the same sweep.
- **GitHub**: every conversation action is a line; `DEFAULT_EVENTS` adds `discussion`,
  `pull_request_review_thread`, `sub_issues`, `issue_dependencies`, `issue_relates_to`,
  and the app form asks Discussions: read. A registered app's subscription is updated by
  hand.
- **Mail**: Gmail reads label changes and permanent deletes; Outlook compares each listing
  with the showing kept on the row. One view line per thread per poll.
- Open, by connector:
  - Slack: `channel_id_changed` writes `{moved}` but does not re-key the room;
    `*_history_changed` has no channel in Slack's documented payload; the
    `channel_left`/`channel_leave` twin check is in memory and one order only; the huddle
    reads undocumented fields; a shared team is named by its id.
  - WhatsApp: a label is named only after an edit this bridge process saw; the first
    favorites change after a bridge restart sets the baseline; an answered call depends on
    the phone relaying its accept, unverified live.
  - Teams: unverified live that the chats subscription delivers without resource data
    and accepts `deleted`; `channelSharingUpdated` is beta-only (falls to `changed`); the
    chat-resource lines have no catch-up.
  - GitHub: a push's line counts the PR's total commits; `stacked` says only `changed`; a
    cross-repo relation arrives without the other side; discussion comments are not
    ingested, so an answer's reference has nothing behind it.
  - Mail: an Outlook message deleted for good is placed only if this process read it;
    emptying Deleted Items says nothing; Gmail view lines carry no thread name.

### The cache outlives a failed call, a restart and a checkpoint (2026-11-12) — LANDED

From 5 to 11 Nov on `new` the matias agent spent about $20 on Opus 5.5, 73% of it writing
the cache. Thirty-five calls read nothing and wrote 20–60k tokens each, half the bill.
Nineteen came after a checkpoint, the rest after an hour with no keep-alive: a suspended
laptop, a restart, or a call that failed, which cleared the armed ping and armed none.

- **A failed call leaves the ping armed.** Only a call that answers takes the timer over.
- **A ping past its hour stands down** (`CACHE_HOUR_MS`). After a suspend it would write
  the cache, and the next turn writes it anyway.
- **A restart keeps the cache.** `stop` hands back the owed ping, main leaves it in
  `data/run/<agent>.keep.json`, and the next boot's keeper sends it when it is due.
- **The system's mark closes the words people write**, before the memories. Every
  checkpoint took up memories the agent had rewritten, so the call after it read none of
  the system back; now it reads the tools and the instructions, some 30k characters on
  `new`. The two body blocks read as one text, as before.
- **`new` checkpoints at 80k** (`compactAt`), so a checkpoint and its rewrite come about
  three times less often, against a larger window read on every call. To weigh after a
  week: checkpoints a day, the mean window, and the spend.
- Open: a `search` page is bounded by its count of matches, not its size, and one of 40
  matches came to 29k characters.

### A tool's numbers and lists are bounded in its schema, and a search page in bytes (2026-11-12) — LANDED

An audit of the builtin tools found eight numeric parameters and three lists. Defaults lived
in each handler and in the doc's words, and no schema said any of them. Only `around` had a
range; `bash` and `read` took any number, zero and negatives too. The 29k-character page
was a 40-match search over voice notes for a monthly-fees record, and its default was 50.

- **The schema is the one source** (`src/bounds.ts`): `default`, `minimum`, `maximum` and
  `maxItems`, from constants. Tooldoc ends the parameter's line with them and refuses a
  line that says its own. `bounded` holds every call before the gate, the model's and a
  script's, refusing what is out of range with the range, and fills the defaults.
- **The values**: `search.limit` 5, 1–20; `around` 0–10; `search.text` up to 10 phrases;
  `send.files` and `send.contacts` up to 10, a card's phones up to 5; `bash.max_lines` and
  `read.limit` 2000, up to 8000; `bash.max_bytes` and `read.max_bytes` 50KB, up to 200KB;
  `bash.wait` 0–600 seconds, or the org's own default when that is longer; `read.offset`
  1 or more.
- **A search page holds 16KB of lines** (`SEARCH_PAGE_BYTES`), its calls page too: past
  it the oldest matches wait for `before`, as past `limit`.
- **One call per conversation**: `search.md` says a wide search tells where something was
  said, and each conversation is then read `in` it, by a call of its own.
- Gemini's Interactions API takes `default`, `minimum`, `maximum` and `maxItems` in a
  function's parameters (a live call on `gemini-4-argon`, 200), so both transports send the
  schema as it is.

### The org's configuration lives in the store (2026-11-13) — LANDED

The batch of `CHANGES.md`, driven by one deployment's eight requirements for agents made at
runtime. The architecture is DESIGN §9 ("the catalog") and §4 (the steering room); this is
what landed, and where it differs from the plan.

- **Two tables hold what the file declared** (`store/agents.ts`, both engines): `agents`
  is who exists and who steers, with the backlog floor a column written once; `config` is
  `(scope, key, value)`, a row per leaf; `runs` is read back resolved from `mind`.
  `putAgents` upserts and never deletes, `dropAgent` is the one removal. SQLite's schema is
  v18, Postgres's v9: the old rows keep their identity and the floor their settings held,
  the settings themselves are set again by the file at the first boot, and the version
  moves to the manifest (`user_version` and `schema_version` are read once, then left).
- **`config.yaml`, input only** (`config.ts`, `org.ts`): `applyFile` at boot and reload,
  rule by rule as DESIGN states it; `readConfig` is the store's state with the file's
  `deployment`. The JSONC member editors moved to `jsonc.ts`, which `liquen update` still
  uses on `deno.jsonc`.
- **One write path** (`roster.ts`): `upsertAgent`, `removeAgent`, `poke`,
  `declareConnection`, `ensureRoute`; `liquen agent` is its command line, `liquen config`
  (`catalog.ts`) prints the store.
- **main per agent** (`main.ts`): `ground` · `run` · `down` · `retune` · `reconcile`,
  served on `data/run/main.sock`; the sandbox and the doors add and remove one agent
  (`Sandbox.add`/`remove`, `Doors.open`/`shut`). The supervisor's `reads` no longer holds
  the roster or `shared.agents`, so neither restarts main.
- **Linux for the agents is boot's** (`users.ts`): the group, the users, the owners, the
  ACL, `system/` sealed. Run as root in a container against the scaffold's image shape:
  users made at boot and by a poke, `main.sock` root's alone, `userdel` on removal.
- **System docs by a manifest** (`store/seed.ts`): `bringSystemDocs` for boot and
  `liquen update`, with `--restore` · `--replace` · `--beside` · `--keep`. The folder rule
  and the symlinked system folders are gone; `bringToolDocs` and the fetch of a previous
  release's templates with them.
- **An agent's own credential wins** (`frontedFor`), and **`principals: "*"`** is read by
  the mirror alone.

Where it differs from `CHANGES.md` as written:

- `locks` takes no foreign key: a lease is named for a room and carries no agent column,
  so `dropAgent` deletes the agent's turn leases in its transaction.
- A connection declared with no knob of its own stands in `config` by one row under the
  empty key.
- `liquen config` prints a key the store does not hold as a comment with its default,
  beside the lines it holds.
- `ensureRoute` takes the org's root and the caller's open store before the route, and
  answers whether the agent was made.
- `MainConfig` lost `catalog`, `model`, `effort` and `maxTokens`: main takes the org's
  `root`, and a test names its model in the file.

**Open**

- An org's own `agent` and `reload` tasks run without `--env-file=.env`; the scaffold's
  now carry it, since both open the store. On Postgres an org that keeps its own task
  needs the flag for `PGPASSWORD`, and `liquen update` only names the difference.
- A command run before the org's first boot reads the catalog's defaults for what the
  file declares (`edge.port`): the file is applied by a boot or a reload, not by a door.
- An org made by `liquen init` on one release and first booted on another adopts the docs
  that differ as its own choice, since `init` writes no manifest.
- `Sandbox.remove` on the Cloudflare gateway forgets the agent's sandbox and does not
  destroy the container: it ends by its own sleep.
- A named session's attachment that tuned its model keeps the tune only until the agent
  is next reconciled, which puts the store's settings back.

### Telegram: an account's own session, over MTProto (2026-11-13) — LANDED

`src/connect/telegram/` connects a Telegram ACCOUNT, a person's or the org's, through
mtcute (`jsr:@mtcute/deno`), the MTProto SDK that ships for Deno. The map of it is
CONNECTORS §10; what the building showed:

- **One session, one holder.** A second client on a session costs the account the session
  (`AUTH_KEY_DUPLICATED`). So the connector's process
  alone holds each account's connection, and main's ports ask it across
  `data/run/telegram.port.sock`. The dot keeps the path out of the edge's grammar, and
  the file opens for its owner alone.
- **The SDK stops at one file.** `client.ts` fills the plain shapes of `wire.ts`; the
  ingest, the dispatcher and the ports read those alone, so their tests hand them a wire
  made of literals and no test opens a connection.
- **The credential and the cache are kept apart.** The vault holds the session string;
  mtcute's SQLite file under `data/telegram/` holds the peers and the update cursors.
- **The cursor moves whether or not the handler did.** A publish that fails is tried again
  until it lands, and a replayed update merges on its `external_id`.
- **A delete in a direct chat or a basic group names an id and no chat.** Those ids are
  the account's whole inbox's, so the `external_id` there carries no chat, and the ingest
  remembers the chat of the last 8192 ids for the delete's line.
- **A stranger's about text** is the one fact the connector asks Telegram for unprompted:
  one read at a time, three seconds apart, a week remembered, a flood wait obeyed. It
  rides `sender_about` on their first line in a direct chat or a private group, and
  `<profile about>` on a search or a first contact.
- **First contact is by handle.** `@name` is a shape `send` knows; the wire resolves it
  and the row moves to the person's id, where their answer arrives.

Open:

- Nothing here has met a live account: the sign-in (QR, code, two-step password), the
  replay after downtime, a channel's gap, uploads and each port leg are tested against
  the wire's shapes, not against Telegram.
- The about text's memory is the process's: a restart reads a stranger again.
- Reactions in a room past a few hundred reactors, or one whose list the account may not
  see (a channel's), are not read: a set cut short says nothing, since a person missing
  from it would read as a reaction taken back. Whether Telegram pushes a supergroup's
  reaction changes to a member at all is for the live run to show.

### Telegram: a sign-in touches only its account, and reactions come in (2026-11-13) — LANDED

- **The process follows the store.** `accounts.ts` keeps the open sessions in line with
  the live rows that have a session in the vault: at boot, when a door's grant note lands
  in the log, and every minute. A sign-in opens that one account, a new sign-in of an
  account swaps its session and ends the old one on Telegram, and a removal closes it.
  The door no longer restarts the process; the application's door still does, since the
  application is read at boot.
- **A new sign-in keeps the cache.** The session string is imported at every opening, and
  mtcute's forced import replaces the key and nothing else: the peers and the cursors are
  the account's, so the new session replays what the old one missed.
- **A removed account's refusal is final.** The log refuses a publish for a removed row,
  and the ingest used to try it again forever, stalling that account's events. It now
  lets the drafts go once the row is gone.
- **Reactions are read.** Telegram says the whole set a message wears; `reactions.ts`
  compares it with the log and writes an add or a remove per person and glyph. The
  dispatcher stamps the agent's own reaction with the id the ingest would give it, so
  the next set finds it standing, and writes the remove line of a glyph the account's
  own replaced, which Telegram never says.
- **A message id is parsed strictly.** A reaction's id ends in a number too, and the gap
  read took it for the newest message.

### Telegram: a principal's DM with an owned account steers (2026-11-14) — LANDED

- **The DM is recorded.** On an account an agent owns, a member's direct chat is written
  as `mirrors.dms` the first time they write there, before that line lands, and the
  `aliases` view keeps the agent's principals among them. A WhatsApp DM is derived from
  the principal's number; a Telegram chat's address is a user id no roster holds, so it
  is recorded, as Teams records a oneOnOne.
- **A shared account steers nobody.** Telegram reaches anyone, as WhatsApp does: anyone
  can open a group, name it after an agent and add the account. A shared account's DMs
  and groups stay the shared inbox (CHANGES, 14 Nov: steering on a shared connection is
  a workspace's, Slack's). The open item on a shared account adopting no steering room
  is closed by that.

Open:

- A member is known by their own connected account or by the phone Telegram shows; one
  who hides their number and connects nothing writes as a stranger, and their DM steers
  nothing.

### Big rooms stay quiet, forums split, and a sign-in brings sixty days (2026-11-14) — LANDED

The CHANGES batch of 14 Nov, all eight items. The core was built first; Telegram, WhatsApp
and Slack with Teams were built on it in parallel.

- **A crowded room is silenced.** `connect/marks.ts` stamps `extra.crowded` on a line in a
  room past `crowd` members (20) and `busy` lines a day (40) that the account does not
  administer, unless the connection follows it. Each connector stamps the two facts on the
  draft's conversation (`members`, `admin`) and publishes through `marked`; the row drops
  them. The knobs are `shared.connections`, which every connection inherits.
- **Muted lets the account's own line through.** A muted or crowded room's line that
  mentions the account or replies to its line is stamped `addressed` and is news;
  archived and history stay silent. `silenced` and the SQL on both engines read the same
  rule, and the anchor counts what muted and crowded rooms left out in one line.
- **A conversation names its community.** `extra.community`, rendered `<conv community>`:
  a Telegram topic's forum, a WhatsApp group's community, a Teams channel's team (whose
  `name` is now the channel's own).
- **Telegram forums.** A topic is `<chat>/<topic>`, named by its title; ids stay the
  supergroup's numbering, a delete takes its line's conversation from the log, a send to a
  topic goes into it.
- **A removal ends the Telegram session.** Through the process's socket before the key
  goes, or by the removal itself when nothing answers; the reconcile ends one only on a
  soft-deleted row whose key is gone (`connection()` now says `deletedAt`).
- **Sixty days at a sign-in.** Telegram imports every chat's last `historyDays` (60) as
  backfill, and any line dated before the sign-in is history. The WhatsApp bridge asks for
  a full sync of 60 days (`HISTORY_DAYS`).
- **WhatsApp lists and channels.** A list's message from somebody else lands in the direct
  chat with them; a channel the account runs is a broadcast, one it follows is dropped.

Open:

- None of it has met a live account: Telegram's topics, import and removal, WhatsApp's
  channels and lists, the crowd rule on any wire.
- The bridge's share is on branch `batch` (cd7b093, worktree `~/open-bsp-whatsmeow-batch`),
  neither merged nor deployed: the bridge serves OpenBSP too. Two of its changes reach
  OpenBSP: the account's own list messages in history are addressed by the list's jid, and
  a group's first message in a bridge process waits up to ten seconds for its group info.
- Whether a linked device receives the posts of a channel the account runs is unconfirmed;
  every post there is taken as the account's.
- A reply that quotes a received list message finds no target: its id does not match the
  stored row.
- A number paired before whatsmeow stored the account's own LID may mention it as a LID,
  which `marks.ts`'s default `self` misses.
- On Slack, a channel's admin is its creator alone; a normal token sees no channel managers.
- A Teams group chat the rooms port makes lists every member as owner, so it never reads
  as crowded.
- `community` is a sidecar key, not a column: nothing searches by it.
- Each Telegram account owes its last sign-in's history at the first boot of this code
  (no marker yet), so each imports sixty days once. One chat's import stops at 5,000
  messages.

### Witnesses, and a Teams DM with an org account (2026-09-27) — NEVER MERGED

Two pieces of work written on 26 and 27 Sep never reached main, whether forgotten or
abandoned, and their code is not kept: main answered both needs another way. This is the
record of them.

- **A principal's Teams DM with an org account as a mind surface.** The first line a
  member sends in a oneOnOne with the org account records the chat on the account's row,
  and the chat is hidden and mirrored into `mind@<agent>` as a Slack bot DM is. Main went
  another way on 2026-10-20: a DM is a mind surface only on an account the agent owns, and
  an org account reaches a mind through a steering room alone.
- **A row names every account it reached the log through.** `events.witnesses` lists them,
  the upsert unites the lists on a merge, and the law reads a witness as it reads the
  anchor. Slack asks `apps.event.authorizations.list` for every installation a delivery
  reached, since the event names only one; Teams anchors to the tenant and names the
  grants in the place; dispatch picks the account it speaks through with `speakerOf`.
  The column never reached main. The Slack ask did, in a form of its own, on 2026-11-14
  (below): a row the bot saw anchors to the bot, and no column is needed.

### Who steers an agent, and through which connection (2026-11-14) — LANDED

Who steers an agent and what kind of connection it rides are two axes now. An agent's
principals are a list of any length; a connection is owned (one agent's world) or shared
(the org's). DESIGN §4 holds the whole of it; what the building did:

- **A Slack bot is shared.** `connectSlackBot` takes no agent, and the door asks for none.
- **A member's DM with the shared bot steers their own agent.** The ingest records the `im`
  on the bot's row (`mirrors.dms`, member → channel), and the `aliases` view takes it, on
  both engines, when that agent runs and counts the member among its principals. A
  stranger's DM stays in the shared inbox.
- **A steering room takes any agent.** `adoptRoom` adopts a channel named as an agent
  whatever it owns elsewhere, so the "What is open" note on a room that could not tell a
  person's agent from an org's is closed.
- **A crossing speaks as the account its surface is on.** The Slack dispatcher sends a
  mirror's copy onto a shared row with the bot's token, never the author's own grant, so
  an augmented self steered through the bot never posts as its person there.
- **Teams is owned only.** `readsTeams` keeps subscriptions, the catch-up and notices to
  owned grants; a shared Microsoft account is its mail and calendar. Teams' steering rooms
  (group chats by topic, channels by the hourly listing) are gone.

`new` and `vibes` held no owned bot and no live shared Microsoft account, so nothing there
changed shape.

Open:

- Nothing here has met a live workspace.

### Every installation a Slack delivery reached, and a DM with the bot kept private (2026-11-14) — LANDED

Driven by an org where the shared bot steers its agent from a channel named after it and each
member's DM with the bot is their augmented self's. CONNECTORS §4 holds the mechanics; what the building
did:

- **The installations, completed.** Slack names one installation per event. When it names
  a member's grant, the ingest asks `apps.event.authorizations.list` for the rest
  (`slackInstallations`, on the delivering app's own app-level token), so a line the bot
  saw anchors to the bot and every member grant is enrolled. A delivery naming the bot
  asks nothing; no token or a refusal leaves the one named, said once per app and reason.
- **A DM with the bot is nobody's but its sender's agent.** Every `im` anchors to the
  workspace stub, live, in the catch-up and on reactions (a reaction knows its DM by the
  `D` of its channel id). A member's DM is recorded there when the bot is among the
  installations, so their lines, the agent's copies out and the echoes all ride the stub,
  and a paused agent's own lines never fall into the shared inbox. A stranger's DM is read
  by nobody: the org's agent never sees, nor answers, a DM meant for someone's own agent.
- **The door lists the app-level token's scopes**, `connections:write` and
  `authorizations:read` (`APP_TOKEN_SCOPES`), at the paste and in what it says is owed.

Open:

- A bot-named delivery enrolls no member, which nothing reads while a row the bot saw is
  read by every agent; per-agent access to shared rows would revisit it.
- Nothing here has met a live workspace; an app-level token made before needs
  `authorizations:read` added by hand.

### An agent signs accounts in, and makes agents (2026-11-14) — LANDED

The CHANGES batch of 14 Nov, all six items. The signed-out line was built beside the rest
and merged in.

- **Main holds every sign-in.** `connect/signin.ts` keeps one table in the vault
  (`sign_ins`, both engines): a ticket per sign-in, at most one open per service and key,
  the key being the account when it is known before the sign-in, else whom the grant is
  for. Each link service's handler is served by main on its oauth socket while one of its
  tickets is open, and takes a ticket instead of `?agent=`; WhatsApp's pairing and
  GitHub's device flow run their polls in main, noting what a restart takes up. At boot
  main lapses what ran out, serves the rest, and tells a call whose ticket is gone that
  nothing more is coming.
- **The judge.** A handler or a poll hands the vouched account to the ticket before it
  writes: a reconnect lands only as its account, a grant for another agent only as the
  email or phone on their row, and an account someone else owns, or a shared one asked
  for as anyone's own, is never taken over. A reconnect goes through the app that made the
  grant and asks the scopes it held; Google's and Microsoft's links preselect the account.
- **The CLI runs main's door.** `connect google account`, `microsoft account`, `slack
  user`, `whatsapp` and `github user`'s device flow ask main over `data/run/main.sock` and
  print what it streams back. Leaving the CLI leaves the sign-in open, and the same command
  finds it. The per-service app pickers gave way to one (`appOf`), which names the CLI's
  `--app` when the vault holds several.
- **The tools.** `connect({service, account?, for?})` joins the default offer, gated
  `ask`; its answer is the link or the code, and the outcome is the call's update, final.
  `agent({id, name?, email?, phone?})` makes an agent and brings it up, gated `ask` and
  offered only where an agent's `tools` names it; an id that exists is refused.
- **A first WhatsApp pairing declares the service.** Main reads the bridge's address as it
  resolves (`reads`, start.ts), so declaring WhatsApp leaves main running, and the tool's
  pairing declares it and waits for its ingest, as the CLI door does.
- **A sign-out says so.** An owned row that moves to `signed_out` writes one alarm into its
  owner's mind (`signedOutLine`, health.ts), including the WhatsApp session route that
  writes the state itself. It waits out the night and the digest as world lines do, and
  names `connect` only to an agent offered it.

Open:

- Nothing has met a live sign-in: a Google reconnect of a grant refused as `invalid_grant`
  is the first to try, through the tool and through the CLI.
- A first WhatsApp pairing needs a bridge at `bridgeUrl` and `WA_BRIDGE_TOKEN` in the env
  `liquen start` read. Without the token the ingest refuses, and the call waits two
  minutes before it says so; either way WhatsApp is left declared, as the CLI leaves it.
- A pairing code sent over WhatsApp itself is untried. WhatsApp's help names no bar on it,
  and the phone shows the device's name and place, asking to confirm an unknown one.
- The mirror, the REPL, export, tail and turns show the signed-out line as a plain alarm.
- An org's own connectors keep their one-shot doors (`oneShot`, `serveDoor`), outside
  main's table.
- An org whose `config.yaml` pins `tools` offers `connect` only once it is added there.

### Reload applies the file, and every process reads the store (2026-11-15) — LANDED

The CHANGES batch of 15 Nov, all seven items.

- **The three-way apply.** `config_base` keeps what the file said at its last apply, and
  `applyFile` weighs each leaf three ways: the file unchanged leaves a command's write
  alone, the file moved takes the file's value, both moved apart keeps the store's and says
  so, with `--overwrite` and `liquen config` as the ways out. The roster weighs under
  `roster.<name>`, so a file-declared agent a command removed stays removed. `liquen
  agent` and the tools no longer refuse a key the file declares.
- **Whoever raises main applies.** The supervisor at boot, `attach` before an ephemeral
  main, an embedder through `raise.ts`. Main never applies.
- **Read on each use.** `config_version`, moved by a trigger on `config` and `agents`,
  lets `liveConfig` and `liveKnobs` read again only when something changed. Main refreshes
  at each turn, tick and sign-in and reconciles every agent when the count moved, laying
  an attached interface's tune back over the row; the
  sandbox asks the locale and clock per command and the bash wait per shell; the mirror and
  the transcriber ask per line. The connectors read their knobs per batch, delivery, send,
  probe or account opening. A spec's `start` names what only a start takes up: Google's
  and Microsoft's `listen`, and the public address Teams subscribes at.
- **`enabled`.** Every connection has it. False stops the process and keeps the rest;
  a sign-in for it fails, and main's ports for it refuse. Removing a service's last
  account sets it false instead of deleting the section, and `liquen connect` of the
  service sets it true before the door runs.
- **The supervisor reconciles.** A poke starts what is declared and enabled, stops what is
  not, retries what refused, and restarts what it is told to. A changed start-only key is
  answered as owed, with the `liquen restart` that takes it up.
- **`liquen restart`.** Named processes restart under the supervisor. Bare, SIGHUP stops
  the run as a restart does, and the command starts it again detached, on its own `.env`.

Open:

- Turning a disabled service back on from the file meets the store's `false` as a
  conflict, since the file never said it before: it takes `liquen connect`, or
  `--overwrite`, which takes every other file value too.
- An org's own connectors keep reading their knobs once, until each moves to `liveKnobs`.

### A sign-in page: Telegram, Mercado Pago and tokens through `connect` (2026-11-16) — LANDED

The CHANGES batch of 16 Nov, all six items.

- **The tool offers what main holds.** The `service` enum is the keys of the flows main
  hands its table, and the call is checked against the same list; the doc names none.
- **A page is a link.** `connect/page.ts` draws every form: plain HTML, no script, each
  value escaped, `no-store`, no referrer, no framing, a policy that loads nothing and posts
  only to itself. A failure before the judge draws the form again with the ticket open; a
  refusal from the judge settles it. A flow with `declares: false` lands without declaring.
- **Mercado Pago** asks for the access token, vouched for by `/users/me` (the user id, and
  the email a grant for another matches). **Telegram** asks for the number, filled from the
  row, then the code, then the two-step password; a wrong one is asked again, and the
  sign-in runs in main's memory, the library loaded only for it. **A token** carries
  `{name, env, hosts, paths?, probe?}`, checked before the ticket opens and shown on the
  page before the paste; it is the caller's or `for`'s with no handle to match, and a row
  another claims the variable over is said in the call's update. Each grant is written by
  its CLI door's path (`connectMercadopago`, `connectTelegram`, `grantToken`).

Open:

- Nothing here has met a live account or a browser.
- Telegram's page goes by code alone. A QR would serve a person at a computer; a phone
  cannot scan its own screen.
- A restart mid-Telegram begins the page again, the code Telegram sent spent.
- A shared token, like a new shared account, stays the CLI's. So does renewing one, which
  a shared account allows through `account`: an agent asking again writes its own, which
  wins for it alone.

### A token's contention follows the rule main fronts by (2026-11-16) — LANDED

`contention` said what a landed row loses to as if the shared row won its variable, while
`frontedFor` gives an agent's own row the win. It now speaks the same rule: an agent's own
row is contended only by another of that agent's for its variable, and a shared row by
another shared one, or by the agents it misses because they hold their own. The CLI doors
and the token page say what it says.

### A person's line on a surface reaches the mind at once (2026-11-16) — LANDED

Fan-in no longer waits a fixed second before copying a surface line home. A dispatcher
stamps `posting_at` on a row before it posts, so the store shows which posts are in flight,
and only one of those can come back as an echo before its row holds its id. Fan-in waits
for the posts in flight in that conversation and nothing else: none, and the line copies
at once; some, and it copies the moment they land, an echo among them absorbed by the
backfill as before. A post stamped longer ago than `POSTING_MS` (5s) is a dispatcher that
died mid-post and holds nothing; its echo is the unclaimed-CC guard's, unchanged. A row a
dispatcher never takes (its `select` sends nothing) is never in flight.

### Pages, and a login by WhatsApp (2026-11-16) — LANDED

The CHANGES batch of 16 Nov, all five items.

- **The tool.** `page({to, files, dir?, title?, id?})` reads the files through the
  session's files port and copies them under `pages/<id>/`; `remove` takes a page down.
  The conversation is one the agent's scoped log reads, by address or by name, and only
  WhatsApp's. Gated `ask`, in `DEFAULT_TOOLS`.
- **The box.** Every file is served under a view key with `sandbox allow-scripts
  allow-forms allow-popups` and `default-src 'self' 'unsafe-inline' data: blob:`, open to
  any origin (`access-control-allow-origin: *`), since the sandbox makes its own fetches
  cross-origin and the key in the path is their lock.
- **The door.** A login cookie that names a phone, checked against the conversation at
  each opening; a direct chat's token spent by a button; a code by DM through the bridge,
  sent only to a number that belongs, capped at one a minute and five an hour, answered
  the same either way. Codes and caps live in main's memory: a restart asks for a new
  code.
- **The row.** In the vault, owned by the agent, so the agent's removal takes it; the
  sweep, at boot and hourly, lets go of the files a row no longer stands for.

Open:

- Nothing here has met a browser or a live WhatsApp account. Whether a sandboxed page's
  `'self'` admits its own files in every browser is untested.
- A page's script can still move its window elsewhere, carrying what it shows.
- The pages and the code speak English, as the sign-in pages do.
- The code DM leaves no line in the log, but its receipts reach the ingest as a stub row
  the message never fills, and a later history sync of the chat brings the message in.
- Only WhatsApp logs a visitor in, so a page is for a WhatsApp conversation alone.

### `publish`: a folder is its page (2026-11-16) — LANDED

The first live try of `page` on new: matias's agent asked dubiku for a mock to show a
friend on WhatsApp. dubiku read `page` as binding the link to one chat, and the chat was
one only matias's agent reads, so it deployed the mock to a public host with a login it
held from earlier work, and matias's agent sent that address on. Nothing in the tool's
words pointed it away from a public host, and no path let one agent build a page another
would hand over.

- **The tool.** `publish({path, with?, title?})`: the folder lies below the agent's own or
  below `shared/`, read whole by the files port (`Files.folder`, over a `list` both
  grounds have), dot-named entries left out. One page per folder, keyed
  `agents/<agent>/<path>` or `shared/<path>`; a republish keeps the link, and `with`
  left out keeps the list, checked again against the agent publishing.
- **The people.** `with` holds up to ten conversations. Each direct chat has a token of
  its own, kept until spent; a code goes out from the account of the conversation that
  admits the number.
- **Standing.** The anchor's `pages` section lists the live pages an agent reaches;
  `cancel` takes one down by folder or link. The doc says a page is how work reaches
  people, never a public host, and that what another agent will publish is built in
  `shared/`.

Open:

- A page in `shared/` goes with the agent that published it last, when that agent is
  removed.
- `cancel` is gated as `cancel` is, so taking a page down asks nobody.
- The mock dubiku deployed is still up on its public host.

### Typing in: someone writing holds their conversation (2026-11-16) — LANDED

On new, Facu del Olmo answered matias's opening in three messages over three minutes. The
first reached a digest turn, which stayed silent, and so did not interrupt him; the other
two waited for the next digest. Whether the agent waits for the rest was luck of the
clock: nothing told it he was still writing.

- **The bridge** (`open-bsp-whatsmeow`): `events.ChatPresence` becomes a `typing` entry of
  the webhook batch (chat, writer, composing or paused, `media` audio while recording, the
  moment the bridge heard it), each one logged. Presence is left as it was: whatsmeow
  says WhatsApp sends chat states to clients it deems present, and the log is what shows
  which reach a session that never declared itself available.
- **The stamp.** Ingest merges `status.typing[writer]` onto the conversation's newest row
  and takes the writer's stamp off any older row among its 50 newest; paused takes it
  off.
- **The hold.** A conversation with a fresh stamp (`TYPING_FRESH_MS`, 30s) from a writer
  whose word has not landed since holds its news on every rung, until its oldest news has
  waited `TYPING_HOLD_MS` (2 min). News elsewhere still wakes.
- **The anchor.** `typing — N conversations:` lists who is writing where, and `send.md`
  says to wait for the rest there.

Open:

- A stamp lives on a row in the window, so a conversation whose newest row is below the
  window's floor shows no typing.
- Typing out is recorded in DESIGN §13, and so is the conversation as the stamp's home.

### Online while engaged: the bridge hears typing (2026-11-17) — LANDED, not yet run live

Overnight on new, 70 messages arrived and not one chat state did. whatsmeow's own word on
`events.ChatPresence`: WhatsApp sends them only to a client marked online, and the bridge
never declares a presence. Online all the time would cost the phone its notifications
(whatsmeow bridges report the phone goes quiet while a linked device shows online), so the
session shows online only while a conversation the agent spoke in is engaged.

- **The dispatch** stamps each agent send with `engaged_until`: now plus the sending
  agent's `engagedMinutes`, read from the org as it stands.
- **The bridge** goes online on a send that names a future `engaged_until`, keeps the
  latest window, goes offline when it closes, and shows online again on a reconnect inside
  it. It logs `Session <n>: Online for …` and `Offline`.

Open:

- Whether chat states now arrive, and in direct chats as well as groups.
- Whether the phone's notifications go quiet in the window, as reported.
- Typing is heard only after the agent speaks: the first answer in a conversation it opens
  has no hold.

### Where matias's spend goes, and logs to see it (2026-11-17) — LANDED

matias on Opus 5.5 cost $3.42 a day over 7 to 16 November: 791 calls, read off `usage` at
the list prices. Half of it, $1.79 a day, is 55 calls that wrote the whole prefix again:

- **After a checkpoint**, $0.69: 25 thinks wrote the new prefix whole. The design's cost.
- **Over an hour with no ping**, $0.68: 17 lapses. Before `c1ef991` booted on new
  (12 November, 20:50Z) a restart dropped the owed ping and a failed or interrupted call
  stopped the keeper. Every lapse since lines up with the machine suspending, by the
  journal: a ping due while it sleeps wakes past its hour and stands down.
- **Within the hour**, $0.33: 10 calls. Six followed a restart whose update changed the
  tool docs or the instructions, so the prefix truly changed; restarts that changed code
  alone kept the cache. Two were a tool loop writing a large result. Two read nothing a
  few minutes after a full write, tools and system included, and nothing on record says
  why.

Silent closes were 315 calls at about $0.038 each: 16 tokens out, the cost being the
47k-token read and some 3.5k written.

The run log stamped `HH:MM:SS` alone, so lining restarts up with spend meant dating its
lines backwards from the file's end. What landed:

- **The run log's file lines carry the date**, and the supervisor's boot line names what
  runs (`liquen 0.1.x at <commit>` for a checkout).
- **The keeper says what its cache went through**, as `[cache] <agent>:` lines: a call
  that read nothing back or changed its prefix, with the reason the API gives (cache
  diagnostics, `cache-diagnosis-2026-04-07`, on every request), a ping that stood down
  past its hour, and a ping left for the next run or taken up from the last.

Run live on Haiku 5.5 through the transport and the keeper: the API takes `diagnostics`
under the SDK's `anthropic-version` with the beta header, streamed and at `max_tokens: 0`
alike; the same prefix twice read back with `diagnostics: null`, and a changed system
prompt came back `system_changed` and was said as such.

Open:

- The two unexplained misses; the next one is named in the log.
- The suspend lapses ask for a machine that stays awake while an org runs, or none at all.

### The decision model: a light per room (2026-11-17) — LANDED, on in new

matias's silent wakes and a 15-minute digest were much of his spend, and a longer digest
would have kept a line that matters waiting. The `decision` section (`enabled`, `model`,
`effort`; off, `claude-haiku-5-5`, `low`) turns on a judge: under the lease, before
`decide`, each world room whose words no light covers gets one call, which answers a
reason and a color, and the answer is a `light` row in the mind's room (DESIGN §2).

- **Green** wakes the mind now; **yellow** waits for the next look; **red** neither makes
  a digest due nor counts toward one. A room the judge has not lit falls back to the
  engaged rung, and with the model off the ladder is unchanged.
- **Lights are set aside in xi** before any rule reads the window, so a light behind a
  failed turn cannot end the idle the failure holds.
- **The judge spends past the keeper**, on its own meter kind (`decision`).
- **The judge reads the principal's standing word**: the agent's instructions, memories
  and always-loaded profiles in a cached system prompt (about 7,000 characters for
  matias), and the profiles that name the room beside its lines.
- `engagedMinutes` now defaults to 10.

Live on Haiku 5.5, through the branch's code with the seed prompt: "estoy abajo" came back
green, "nos hablamos" after the agent's own goodbye red, and a request for a quote yellow.
With matias's own docs, Carlos Varela asking about the property records came back yellow,
its reason naming him as a friend from his profile.

Its first live quarter hour on new judged two rooms nine times, all yellow or red, and woke
no think. Four of the calls were about matias's own words: his "hola" and hearts to Sol,
and the transcripts of two voice notes of his to Gasti. A transcript row has no sender, so
the room read it as "someone", and the judge took his note for Gasti's. Since then the
principal's own words, a note's transcript included, are not judged.

The same gap woke a think on the transcript of his own note to Franco: the rule that wakes
on words for a note already looked at never asked whose note it was. Each reader that asked
who spoke had to find the note first, and one that did not was a bug. So the transcriber
now copies the note's `agent` and `sender` onto the transcript, and every reader asks the
row. It stays an inbound row: its wire id (`transcript:<note id>`) keeps it from ever being
an offer (`offerOf`), and fan-in's guard skips only rows with an agent and no wire id. A
transcript stored before carries no author and reads as nobody's: legacy stays legacy.

new runs it from its next start: `decision.enabled: true`, `digestMinutes: 60`,
`engagedMinutes: 10` in its `config.yaml`. The other orgs keep it off.

Open:

- The class gate restated in SQL (CHANGES, the wakes batch) needs `light` among the types
  that wake nobody.
- What the lights on file say against what the turns after them did, once new has run on
  them a while.

### The agent backs a conversation its principal is in (2026-11-17) — LANDED, on in new

When matias wrote in a room, the agent's floor there ended at once, and with the hourly
digest the other side's answer could wait an hour. The floor is now our side's: the last
word the agent or its principal said there, younger than `engagedMinutes`. The other side's
next line wakes the agent, and `send.md` tells it to take on what it can answer as its
principal would (a fact, a time, a place, a confirmation), to leave them the rest, and never
to repeat or contradict them. The principal's own line, typed or a voice note's words, is
the floor and never wakes. The judge's rubric lights such a line green.

There is no wait for the principal to answer first, and no field beside the color: whether
the agent can answer is its own reading of the room. With the decision model off, as on
vibes, a reply within ten minutes of the principal's line now wakes a think.

Open:

- Whether it talks over matias: the fix then is a window in which he answers first.

### The judge's floor is an hour, and a detail to go on is green (2026-11-18) — LANDED, on in new

matias ordered fish from his phone at 13:09; the shop answered at 13:27, "Siii mañana
vuelve a ingresar trucha fresca y lo enviamos" and "A donde ?". Haiku lit both bursts
yellow, the second with a reason that named the green rule ("la conversación está activa y
el principal habló hace 18 min") and still chose the next look. His own line had opened
that hour's digest at 13:09, so the question waited until about 14:10. The rubric's
"spoke there lately" gave the judge no number to read the floor line's "18 min ago"
against, and the yellow rule "a question that can wait an hour" overlapped it.

`decision.md` now says "within the hour" for the floor, the yellow rule holds only where
nobody on the principal's side spoke within the hour, and a rule of its own lights green
someone taking up what the principal's side asked for who needs a detail to go on (where,
when, which one, how to pay), whatever the floor's age.

Replayed on Haiku 5.5, `effort: low`, with matias's standing word, five calls a case, old
rubric then new: the real "A donde ?" 1/5 then 5/5 green; a friend asking back 18 minutes
after the principal 1/5 then 4/5 green, and 3 hours after 1/5 green either way; the shop's
price list red 5/5 either way; the greeting alone mostly yellow either way; the same "A
donde ?" 3 hours after the order 0/5 then 5/5 green, by the new rule.

### The principal's own lines never make the digest due (2026-11-18) — LANDED, on in new

In the same case, matias's order at 13:09 was the only news since the 11:37 look, and it
opened that hour's look, a silent one, which restarted the hour the shop's answer then
waited. When matias steps in, he does it in a few rooms he carries himself and leaves the
rest to the agent. His own lines in the world, typed or a voice note's words, now weigh on
the digest as marks do: they ride along with the next look, never open one, and never count
toward `digestAfterMessages`. On that morning the 11:37 look would have stood, and the
shop's 13:27 answer would have found the digest due and been read at once, yellow light
and all.

### When the principal is engaged the agent is not, the judge works all night, and the cache is kept 18 hours (2026-11-19) — LANDED, on in new

On the evening of 18 Nov matias argued with Sol in their direct chat from 22:00 to 23:11,
typing and in voice notes. The mind woke 35 times on that one room and answered 28 of them
with silence, about $0.70. From 22:00 to 23:00 the judge lit 20 of Sol's bursts green, each
reason citing the rubric's "a conversation the principal is carrying" (one even said only
matias could answer it); from 23:00, inside `sleepHours`, nothing was judged, and his own
lines held the floor for the agent, so the engaged rung woke it 11 times more. matias's
rules, which the floor of 17 Nov had turned around:

- inside `sleepHours` the agent makes no first move, and the digest is off; a conversation
  it holds the floor in, as one it opened at his word, it still follows;
- when the principal is engaged, the agent is not: his line takes the floor from it at once;
- the judge works at every hour, and it is what can pull a disengaged agent in (green) or
  keep an engaged one from answering (any other light).

`engaged` again holds only for the agent's own voice. `judgeable` no longer skips the night.
The judge's slice says the time and when the agent looks next (the night's end when the
night holds the next digest), and says whose the room is outright: the principal holds the
floor within `engagedMinutes` of his line, the assistant is carrying it within the hour of
its own, nobody past that. Haiku read the minutes against "within the hour" badly when
left to itself, taking a principal's line 18 minutes old for a floor he held. The rubric
lights a room the principal holds red whatever it says, puts the assistant's conversation
and the emergency rules green at any hour, and keeps a quarrel, a reproach or a personal
matter yellow at most. `send.md` says to stay out of a conversation the principal is
answering in, and to take on what it can once he has stepped away.

Replayed on Haiku 5.5, `effort: low`, with matias's standing word, Sol's real lines at four
moments and eight built cases: the old rubric lit the held moments green 4/4, 4/4 and 1/4
(three yellow at 23:10); the new one, five calls a case, lit all 12 cases as wanted 5/5 —
Sol's held moments red, her reproach at 22:31 (his line 27 minutes old, the next look at
08:00) yellow, the shop's "A donde ?" green 18 minutes after the order and red 2 minutes
after, a friend asking back 18 minutes later yellow, the agent's own conversation green by
day and at 23:36, its goodbye red, a lunch invitation at 01:30 yellow, a neighbour's leak at
02:09 green.

The keep-alive ran twenty pings in a row; it now runs until `warmHours` (18) past the start
of the mind's last call, through the night. Named sessions keep only the hour a call buys.
A laptop closed at 13:39 and opened at 13:57 sent the 14:04 ping late, after the hour, since
a timer stands still while the machine sleeps, and the next turn wrote 68k tokens, $0.54. An
armed keeper now beats every minute on the wall clock, sends the ping within a beat of
waking, and says `the machine slept N min`.

### A file the agent sends reaches the bridge through the edge (2026-11-19) — LANDED, on in new

At 12:09 on 19 Nov the agent sent José four photos Carlos had sent matias on 12 Nov, and
the send failed with `fetch media: storage responded 404`, a permanent 422. It was the first
kept file an agent sent over WhatsApp: the vault's `media:sign` row was written in that same
send. The bridge resolved the signed path `/m/<signed>` against the session's receiver,
`http://localhost:8787/whatsapp/ingest`. A path from the root replaces the receiver's whole
path, so the bridge dialed `http://localhost:8787/m/<signed>`, and the edge, which has no
such route, answered `no such door`. The same path under `/whatsapp/ingest` served the
82 KB photo. No agent's file could have reached WhatsApp since the edge took the port on
28 Sep. The agent read the failure, told matias, and sent José the numbers as text.

`signMediaPath` mints `ingest/media/<signed>`, relative to the ingest's address. A relative
reference replaces the address's last segment, so it names `ingest` again and lands at
`<base>/whatsapp/ingest/media/<signed>`, keeping any prefix in `publicUrl` or `ingestUrl`.
The ingest serves `/media/`. A test in `edge.test.ts` resolves a minted path against the
ingest's address and fetches it through the edge.

### Forwards both ways on WhatsApp (2026-11-19) — LANDED, on in new

The agent had no way to forward. To pass Carlos's photos on to José it re-attached their
`storage://` files, and José would have read them as matias's own. Nothing marked a forward
on the way in either: the bridge never read WhatsApp's mark, so no WhatsApp line in the log
was a forward, and render drew none from any service.

`send` takes `forward`, message ids. Each goes as a row of its own, in the order named,
with the original's words, files with their captions, pin or cards, `action: "forward"` and
the original's `ref_external_id`; `text` follows as a message of the agent's own. It rides
WhatsApp only, as a pin and a card do: the other dispatchers read `ref_external_id` as the
line to answer or thread under. The dispatch marks each content `forwarded` and quotes
nothing, and a file now carries its own caption, so a received photo keeps its words. The
bridge (`messageContext`) answers `forwarded` with `IsForwarded` and a `ForwardingScore`
of 1, and reads `IsForwarded` off whichever message type carries it, live and in history
sync. The window draws `action="forward"` on a forwarded line. The agent's own points `re`
at its original only where the window already draws it, and never pulls it into the room
it went to. The approval card lists each line forwarded, who wrote it and when.

The bytes still go up again. WhatsApp's own forward reuses the CDN copy, which would need
the bridge to keep every received message's media keys.

### The send card quotes the chat's last line and lists its files (2026-11-19) — LANDED, on in new

matias asked for two changes to the approval card. "Último mensaje" was the other side's
last word, skipping our own side's lines; it is now the conversation's last message,
whoever wrote it, and it says who: the other side by their name, our side by the account's
(`extra.name` on the connection, since an agent's send carries no sender name). A send of
ours that failed or was taken back is no line of the chat and is skipped. A line named by
`re` reads the same way. "Adjuntos" was a count; it is now a line per file, its kind in
the surface's word and its name when it has one worth reading: a workspace file's, or the
name a kept file arrived with, read off the log, since a `storage://` key is a content
hash. The card reads the reference and the log, never the bytes, as nothing is kept until
the send runs. The files block stands above the text that captions the first of them.

### An account kept to its chat with itself, and a sign-in's history from where the listening stopped (2026-11-20) — LANDED

matias asked to connect his Telegram only to steer from, with no outside traffic and no
history, and the same wherever it applies. `liquen connect telegram|whatsapp --self` (and
the `connect` tool's `self`) marks the owned account's row `extra.self_only`; each sign-in
says it anew. Such an account is its owner's chat with itself and nothing more, both ways:

- The log's frontier gate takes a new row on it only in its self chat (the `aliases`
  view's self row) or in `connect`, on both engines; a patch passes, since it stamps a row
  already in. It refuses an agent's send elsewhere as it refuses an ingest's line.
- Its ingest publishes through `keptToSelf`, which leaves out what the gate would refuse,
  so a publish tried again never meets a refusal. Telegram's ingest maps nothing but Saved
  Messages: no other file fetched, no about text read.
- It imports no history: Telegram's import is skipped, a WhatsApp pairing asks the phone
  for none, and the ingest drops a history batch on the row whatever the bridge sends.
- `speaksThrough` leaves it out, so the agent's send, book and rooms never reach it; the
  anchor still says when it is down. It still makes its agent a person's, steered by
  itself.

A WhatsApp row is made by main alone, when the pairing lands: the bridge's session events
move only the state of a row that stands, and the batches it posts first are refused at
the gate and posted again (a 500 is retried for five minutes). So the mark is on the row
before the first line. The bridge pushes a file before its message and names no chat with
it, so a stranger's file on a self-only number is kept until the unreferenced sweep lets
it go, a day later; no row ever names it.

A sign-in imports what the log is missing and no more (`connect/history.ts`): from the
newest line the wire brought before it, never further back than `historyDays`. What lands
whether the wire is up or not says nothing of where it stopped: imported history, the
mirror's copies, an agent's sends, the door's note, and the account's own mind surfaces,
which a self-only account goes on hearing while the rest of it is not heard. Telegram's
import reads every chat from there. WhatsApp gains `connections.whatsapp.historyDays`
(60), and a pairing names the range to the bridge (`history_since`, or `no_history`) for
the number it will most likely land as: the one it names, the phone on its agent's row,
or the one number its agent owns; a QR pairing that names none asks the whole window. The
bridge (open-bsp-whatsmeow, `historyask.go`) registers the pairing with device props
asking the phone for the whole days back to that moment, through the pairing client's own
payload hook so other pairings keep the default, and posts no message older; with
`no_history` it posts nothing of the sync, contact names included. The ask lives with the
session for the bridge process's life: a session a restart brings back posts whatever
history still comes, limited by what its phone was asked.

Applies to WhatsApp and Telegram (`SELF_SERVICES`): an owned account there has a chat
with itself. A Slack member already steers through their DM with the shared bot, with no
grant of their own. Microsoft is left: a Teams self-chat steers, but the account is also
its mail, calendar and the Graph token the agent's shell is handed, and keeping it to its
self chat means holding all three back.

### The edge forwarded to the org's own sockets (2026-11-20) — FIXED

The edge turned `/<name>/ingest` into `data/run/<name>.sock` for any name the grammar
took, and the org's control sockets lived in the same folder. Making them owner-only
kept nothing out, since the edge runs as their owner. So, from the internet, through
`new.liquen.dev`, with nothing asked of the caller:

- `/liquen/ingest` reached the run's socket: `{ restart }` restarted any process.
- `/main/ingest` reached main's: `{ agent, down }` took an agent down, and a GET listed
  every agent.
- `/main/ingest/sign-in` opened a sign-in for any service and agent, and streamed back its
  link, QR or pairing code. Someone could pair their own phone to an agent, and that
  account's chat with itself steers the agent.
- `/buscador/ingest` reached a site an agent serves from its folder: the agent had found
  the route and published through it.

A malformed POST to the first two answered from outside, the run with its own words. Now
the connector sockets live in a folder per leg, `data/run/ingest/` and `data/run/oauth/`,
and the edge forwards into those two and to the pages alone. It forwards only for a
connector the org has (`connectorsOf`: the shipped ones and each folder under
`connectors/`): any other name is a 404, said once in its log. `keepLegs` keeps the
folders to that: anything in one that is not a socket named for a connector, a server
another process put there or a link to another socket, is removed as it appears and
said. And the edge listens on loopback, 127.0.0.1 and ::1, unless a `publicUrl` is
published by something the org does not run (no `edge.tunnel`), as a container behind a
platform's router is (`listensOn`). Until now it listened on every interface, which put
every org on the LAN and the tailnet.

Left as it was: a process of the org's own user can still bind a connector's socket while
that connector is down, and the edge would forward to it. With `sandbox: null` an agent
is that user and reaches main's socket anyway; `bwrap` shows it neither.

### A Telegram session Telegram no longer took hung its connector at a prompt (2026-11-20) — FIXED

Restarted an hour after its sign-in, `--self` Telegram never came back: `client.start`
found the session dead and asked for a phone the way mtcute's Deno client does, on stdin,
and the prompt waited for good. The log showed `phone >` only when the process was killed,
since a line without its newline is held until it ends, and the row went on saying
`connected`. Now the open passes a `phone` that fails at once, so a dead session is
`SignedOut` as `openTelegram` says, and the row says `signed_out` with why. Why Telegram
dropped that session an hour in is not known; the account's device list says whether it
was ended there.

### Artifacts: a folder is a page, an API or an app (2026-11-20) — LANDED

Lucas's buscador needed what a page could not hold: a 14.5 GB SQLite file with full-text
and vector search, and a Voyage key to embed each query. dubiku served it itself, a Python
server under a systemd unit of its own on a socket the edge reached, with a token of its
own for a login, and the page published beside it carried the token. Pages are artifacts
now, and an artifact can have a server.

- **The folder says what it is.** `public/` is what it shows, copied into the store;
  `server.ts` is its server, run from the folder, so what it reads is never copied. Either
  or both: a page, an API, an app.
- **The link is the title's,** `/artifacts/<slug>`, taken at the first publish and kept
  after; a title another live artifact's link took is refused, naming its folder. The row
  holds an id of its own that the files and every view key are bound to.
- **The server** is `deno run` with its folder, the `hosts` it was published with, its
  socket and the agent's environment, where the proxy fronts the agent's tokens; `native`
  adds the npm cache's native libraries. Main starts it at the publish and at boot, again
  when it ends, stops it at a cancel or when its days run out, and its lines go to the
  run's log and to `.artifact.log` beside it. It imports `@liquen/liquen/artifact`, whose
  `serve(handler)` hands it the visitor's phone, and which run by hand serves the app at
  `127.0.0.1:8000`.
- **The box** serves `public/`'s files and hands every other request to the server with
  the visitor's phone, which the view key now names, and the login cookie left out.
- **The principals** are on every artifact's list, by the roster's phone, each with a link.
- **The card** says who it is for by name and number, what it shows, and what its server
  reaches, in the surface's tongue.
- **The tool's doc** carries what a skill would: the layout, a server's first lines,
  `hosts`, `native`, tokens through `connect`, and trying it by hand.

The store's filesystem backend never writes a key twice, and a page's files were kept
under their paths, so a page published again with a file changed went on serving the old
one. Files are kept under their content's hash now.

Open: everything `ARTIFACTS.md` lists. `native` is for the buscador, for a few days, until
its vector search moves off libsql's index. The page `Lucas c/ la Jurisprudencia` on new
went with the old routes; the buscador comes back as an app once its server is Deno's.

### Root ran a command an agent wrote, and an agent could be root (2026-11-24) — FIXED

A security advisor reported, of an org in production, that liquen gives the agent a git tool that
runs as root. The model has no git tool, but the harness read the ambient block's git line
as itself, root in that image, in the directory the agent stood in, and `git status` runs
the repo's `core.fsmonitor`. Git's ownership check refused a repo the agent owned, so the
hole stood only where that check gave way: `safe.directory=*`, or a root-owned repo whose
config the agent could write. A trial in the image's base confirmed both halves. The line
is read through the agent's ground now, as its uid and in its bubble, and a trial as root
saw a planted fsmonitor run as the agent's uid.

The same look found that an agent named `root` ran as uid 0: `ensureUser` found the user
there and made none, and `agentUser` handed its uid to every spawn. Any name the machine's
users held went the same way (`mail`, `daemon`), and removing such an agent `userdel`'d
the machine's user. An agent's user is now one in the `agents` group; `ensureUser` and
`agentUser` refuse any other, and `dropUser` leaves it. The advisor's other proposal,
dropping git from the image, stays out: agents use git in their own shells, as their uid.

### The floor has hysteresis under the decision model (2026-11-24) — LANDED

On new the mind started a complaint with LEXA, the Mendoza prosecutor's WhatsApp bot, and
went quiet: the judge read "the assistant is carrying this conversation" and still lit
each of LEXA's menus yellow ("an automated bot, it can wait"), and a room whose news was
all lit was not woken for by the engaged rung. LEXA drops a session after five minutes, so
the conversation went cold twice before the principal stepped in. Now whoever holds the
floor keeps it until the judge lights the other way: a room the agent holds wakes it on
anything but red, a room the principal holds stays theirs on anything but green, and a
room nobody holds goes by its color. `decision.md` lets green step into a room the
principal holds, which it lit red whatever it said, says what red means where the
assistant is carrying the conversation, and counts a bot's question or menu as a line
wanting an answer.

### A send resolves its mentions, and refuses a name it cannot place (2026-11-25) — LANDED

On new the mind asked Cristina in the Travesía group whether there was still room, and told
the principal it could not tag her: `send.md` never said how. The dispatchers did claim
`@Name`, but only on a name spelled whole as the log had it (`@Cristina Cerámica`), so
the `@Cristina` a person types went out as text, and nothing told the agent. Now the send
resolves each `@` among the room's people, the wire's roster and whoever wrote there, the
way `conversation` resolves `who`: a name one person wears is the mention, one several
wear or nobody wears refuses the send with the names it could mean, and the row carries
what it resolved (`payload.mentions`, the token as written), which each dispatcher encodes.
Each wire's rooms port says whether its lines mention (a Teams chat does, the same
account's mail does not) and which handles it links itself (Slack's `@here`, Telegram's
`@username`).

### A line that reached an unload's turn went unanswered (2026-11-25) — FIXED

On new the mind asked Juani (OpenBSP) for his mail to invite him to the 11:30 call. A
checkpoint was due, so the gap raised an unload, and his mail landed while that turn was
writing memories. Its next step read the line, the turn closed on `<|SILENCE|>` as an
unload does, and the closing's horizon, past the mail, counted it answered: no light, no
wake, and the invitation never went. A closing that ends an unload's turn now answers
through its notice alone (`answeredThrough` in `render.ts`, read by `newsOf` and by
compaction's deferred input), so a line that reached the turn is news when it closes. The
turn is told by what its first step read, the steps since the session's last closing or
failure, so the turn after an unload that died is not taken for it.

### The mirror kept copying to a signed-out Telegram (2026-11-25) — FIXED

On new the principal had disconnected Telegram from the phone days before; the row stood
`signed_out` but not removed, and the mirror CC'd every line of the mind there: about 1,400
failed posts in the run log. A surface was live while its row was not deleted, and
Telegram's dispatcher answered an account with no session `503`, which the sweep offers
again up to its ceiling. Now a signed-out account's surfaces are not live (the `aliases`
view, SQLite and Postgres), so fan-out skips them until it signs in again, and Telegram
tells an account that will not open by itself from one still opening (`Accounts.downOf`):
signed out is a `401`, removed a `404`, both final, and only the rest a `503`. Removing the
connection then left its 254 failed copies on the ladder: the sweep would have queued them
with no dispatcher to take them, and a sign-in of the same account would have posted them
all. A removal now gives up the sends still waiting on the connection (`Sweeper.abandon`:
failed, `404`, "the connection was removed"), and says how many.

### Memories piled into the doc that loads always, and nothing ended (2026-11-25) — FIXED

On new the mind's `memories.md`, which loads every turn, stood at 592% of its 2,200
characters: about 75 entries, a quarter of them about days already past, a fifth about
people whose profile existed, and some 25 people with no profile at all. `70-memory` said
to keep "facts about the organization or a person" in the memory that loads always, while
`80-people` gave everyone a profile; the one-liner an unload writes fit the first rule and
cost one append. Nothing ended either: entries rarely carried the day they lapse, "prune
from time to time" never came up, and the heading's percentage was read when nothing was
being written. `70-memory` now orders where a fact goes: the person's or group's profile,
then a doc for a matter several people share, conditional on their chats, then the memory
that loads always for what belongs to nobody. An entry about a dated event ends on its day
and is deleted at the next unload (a board's record keeps its words without the `@`), and
what the calendar or a chat holds with nothing waiting needs no memory, while a standing
obligation keeps its state. The unload notice names the memories over their size and the
entries past their end (`tidying` in `unload.ts`: done items, dated lines whose last day is
over, grounding ranges that closed), read off the agent's and the shared docs when the
notice is raised and stored as its text, so the agent prunes in the turn it already spends
on its docs.

### A doc's header is read as written, and what it fails to say shows (2026-11-25) — LANDED

On new the principal corrected the mind for asking whether to check that his son's
football fee was paid: its `pagos-mensuales.md` said November was paid on the 10th. The
note's header held `description: Cuotas y pagos mensuales de Matías (club, fútbol, …):
montos vigentes y qué está pago`; YAML reads the `): ` as a second key and throws, and the
reader took a header that threw as empty. Since Nov 14 the note had no description and no
keywords, lazy by default, and its index line was the path and its fill alone. Nothing told
the mind. A header is now read by its own grammar (`readHeader`): `key: value` lines whose
value is the rest of the line, indented continuations, `- ` items, one pair of quotes as
quoting; it never fails whole. What it cannot read, a field set twice, a `kind` or `load`
it does not know, `conditional` with no conversations (which went lazy in silence too) and
a conversation that is not `service:address` ride the header as `problems`, which render
puts on the doc's heading and index line. Every header in the seed and in five live orgs
reads the same columns as before, but for that note, which got its
description and keywords back.

### A person is their address, and a name only reaches it (2026-11-25) — LANDED

Reorganizing matias's memory on new showed names doing the work addresses should: three
Lautaros, two of them in one car sale, whose facts the mind had merged under one; a
saved contact filed in a profile while his lines under his pushname, another name, went to
the memory that loads always; and a contact the wire calls by another surname. The log
already held every name each address wore. Now:

- the log answers `names(query)`, each distinct set of service, addresses and names its
  rows wear with their first and last id, under the reader's law (SQLite and Postgres,
  one builder);
- a doc about one party shows `also: …`, the names its addresses wore that it does not say
  (`worn.ts`), each once, the first worn first, read whole once per address and then from
  the rows after the last read: 149 ms the first step on new's log, 1 ms after;
- a `search` whose name reached an address brings the docs naming it, keyword or not;
- a name that reached several conversations or people opens the page with a line naming
  each, with its address and its profile or none.

On new, the first pass found thirteen profiles with names they never wrote: a parent under
their full name, a friend under a nickname, a contact saved with a word before the name.

### A meeting the principal moved in a chat stayed at its old time (2026-11-26) — FIXED

On new the mind had put the principal's 8:15 meeting with Claudia on the calendar and
invited three people. At 8:15 Claudia asked to start at 8:30, and the judge lit it yellow:
"it can wait for the next look (9:08), though the meeting starts now", a decision only the
principal can make being capped at yellow. The principal answered by voice note with 11:00
and Claudia agreed; the judge lit that red, the room being the principal's and the matter
settled. The red covered the room up to its last line, the 8:30 request included, and every
other room was red too, so the 9:08 digest never came due: the mind slept until the
principal complained at 9:34, and moved the event in seconds. `decision.md` now lights
green a change to the calendar that the principal and someone settle, a meeting set, moved
or called off, wherever the floor is, since the calendar learns only what the assistant
writes; a line about an event that starts before the next look is green, and the yellow cap
holds only for a decision that can wait.

### A "PDF" that was not one stopped the mind for hours (2026-12-04) — FIXED

On new a contact's iPhone sent `B5A8CDA6-….pdf` over WhatsApp: 239 bytes, an Apple binary
property list naming the CV he had meant to share from LinkedIn, not the CV. The loader
took the mime from the file's extension and inlined it as a PDF document block, and the
provider refused every request that carried it (`messages.38.content.5.pdf.source.base64
.data: The PDF specified was not valid`), the checkpoint included, so the window could
not compact it away. From 16:13 to 18:45 every wake of matias's mind ended on that 400.
`loadMediaBlock` now takes the mime from the bytes: the extension only spares the read of
a file that could never inline, and a file whose head is not an image's or a PDF's stays a
marker.

The window was over budget, so each minute's tick asked for a checkpoint, and each failed
one was an error the principal's WhatsApp received: 107 `[sistema] checkpoint failed`
messages in under two hours. The ladder that ends a checkpoint which cannot be written counted only a
refusal for size as a try, so this refusal went again at every tick. A refusal of any
kind, a 4xx that is not weather, is now a try: the whole window, the lean one, then the
record written with no call, and the floor moves within three looks.

A file whose head is right and whose body is broken, a download cut short, passes the
sniff and still reaches the provider. Anthropic names the block it refuses by its place in
the request, so nu reads that place, finds the file the block was drawn from, and sends the
request again drawn without it, a `<system kind="unreadable">` where the block stood; the
step's first row, or the checkpoint's record, names the uri in `extra.unreadable`, which
render reads off the window so no later request carries it. One step leaves out at most 8
files. `refusedMedia` reads Anthropic's wording only: on Gemini, how a refused inline file
is worded is untested, and a refusal that names no block's place leaves the request as it
was, so the file fails each think that carries it and the checkpoint ladder is what ends
it.

### A forwarded voice note never got its words (2026-12-07) — FIXED

On new Lautaro forwarded the escribana's voice note at 13:12. The mind thought "waiting on
the forwarded audio, since there's no transcript yet" and closed on `<|SILENCE|>`, and the
words never came: the transcriber skipped any message carrying an `action`, and WhatsApp
ingests a forward as `action: "forward"` and a quoted reply as `action: "reply"`. Attention
skipped the same rows, so nothing waited and nothing failed; the prompt's own promise that
voice notes turn readable was the only thing it broke. Since November, 12 notes, all 7
replies and all 5 forwards, got no transcript, while 348 of 349 plain ones did. When the
principal asked at 19:53, the mind transcribed it through the `transcribe-audio` skill and
answered. `ownNote` is now the one shape both read: a wire message that is not the model's
voice and changes no other row (`edit`, `add`, `remove`, `delete`), so a reply and a
forward transcribe, and attention holds them for their words. The notes skipped before
stay without words.

### The WhatsApp bridge runs beside its connection (2026-12-14) — LANDED

With `connections.whatsapp.bridgeUrl` null, now its default, the connection's process
starts the bridge itself: the open-bsp-whatsmeow release this package pins (v0.2.0), a
static binary fetched once into the user's cache and checked against its SHA-256 at every
start. Its store is `data/whatsapp/bridge.db`, its door the socket
`data/run/whatsapp.bridge.sock`, and its bearer the vault's `whatsapp:bridge`. Nobody
installs Go, runs Docker or sets `WA_BRIDGE_TOKEN`. A URL in `bridgeUrl` names a bridge
someone else runs, on `WA_BRIDGE_TOKEN`, which is how OpenBSP keeps using the same code.
CONNECTORS §3 has the shape; `whatsapp/bridge.ts` and `whatsapp/release.ts` hold it.

- **The bridge learned to be a child**, in its v0.2.0: `LISTEN_ADDR=unix:<path>` serves a
  socket only its own user may open, and refuses to start over a bridge already answering
  there; `EXIT_WITH_STDIN` ends it when the parent's end of the pipe closes, a SIGKILL
  included; and its lines are plain off a terminal. v0.1.0 added the release workflow:
  a tag publishes the four binaries and their `SHA256SUMS`.
- **The unit starts the bridge first**, then the ingest and the dispatch, so a door that
  waits for the ingest finds the bridge answering. What the bridge posts before the ingest
  opens waits in its outbox.
- **One process mints the bearer.** The connection's process mints it before the bridge
  first starts; main and the doors only read it, so two processes never race two tokens
  into the vault.
- **A scratch org showed it whole.** `liquen connect whatsapp --shared` got a real QR over
  the socket. A SIGKILL of the connection's process took the bridge with it within a second,
  and the supervisor brought both back; a SIGKILL of the bridge ended the process with
  code 1, and the same followed. `liquen stop` left no bridge behind.
- **The image fetches at build.** The scaffold's Dockerfile runs
  `@liquen/liquen/whatsapp-bridge`, so a container starts with the binary.
- Taking `bridgeUrl` out of `config.yaml` leaves a URL the store holds: going back to the
  bridge liquen runs is `bridgeUrl: null`, with `liquen reload --overwrite` when the
  store's value conflicts.

Open:

- `~/new` declares `bridgeUrl: http://localhost:8081` and stays on the shared bridge.
  Moving it is unlinking the device on the phone (WhatsApp → Linked devices), so the shared
  bridge lets it go, then pairing again with `bridgeUrl: null`: one device held by two
  bridges fights itself.
- No phone has paired through the child yet: the QR came back and nobody scanned it.
- An org scaffolded before this has no fetch in its Dockerfile, so its container fetches
  the bridge at first start into a cache that a recreated container loses.
- Windows and other platforms have no build: there `bridgeUrl` names one.

### Voice notes leave as voice notes (2026-12-14) — FIXED

An Ogg Opus audio an agent sent over the whatsmeow bridge got a WhatsApp id and never
arrived: the bridge declared it as the bare `audio/ogg` liquen gives, and sent it as a
plain audio file. open-bsp-whatsmeow v0.2.1, which liquen now pins, sends an audio whose
bytes are Ogg Opus as a voice note: PTT, its length in seconds, and
`audio/ogg; codecs=opus`, the mime WhatsApp delivers. Any other audio goes as the file it
is. The same report's other half, a relative media path that lost the receiver's folder,
was already settled on liquen's side: the path names `ingest/media/…`, so it resolves
under `/whatsapp/ingest`.

Open: no voice note has gone through a phone on v0.2.1. The reporter's own patch, the
same three fields, was delivered and played as a voice note. `~/new`'s shared bridge is
its own build and gets none of this until it is rebuilt and restarted.

### A doc laid in an agent's folder is the folder's, whoever lays it (2026-12-14) — FIXED

`liquen start` runs main and the connectors at once, as root. Main gives each agent its
folder at boot (`chown -R`, `ensureUser`), and a connector laying a doc there through the
store's bed wrote as root and gave it no owner: a doc laid before main's sweep became the
agent's, one laid after stayed root's until the next boot. In production one connector lays
every member agent's `instructions/member.md` at start; in one org, slow to boot, those files
were `root:root`, in the others the agent's. The start order decided it.

As root, the bed now writes a doc in an agent's folder as the folder's: the file and every
folder the write makes take the owner and group the agent's folder has, read off it with a
stat, since the agent's user may not be made yet. Only the owner is set: a file the write
makes has the default mode, and one it rewrites keeps its own. What an agent is to read and
never edit belongs in `system/`, never in its folder or `shared/`, so no writer has a mode
to ask there. The owner is set through the open file, and a link in the folder is never
followed: at the doc's name it is replaced, on the way to it the write is refused. Off root,
and where docs are rows, nothing changes. The tests run the root path in a user namespace
(`unshare --map-root-user --map-auto`) and skip where none can be made.

### `~/new` runs its own bridge (2026-12-15) — LANDED

`~/new` moved off the shared bridge without pairing again. That bridge held one session,
`~/new`'s, so its whole store was `~/new`'s: with the org and the bridge stopped, SQLite's
backup copied it, WAL included, to `data/whatsapp/bridge.db`, and `bridgeUrl: null` applied
at start with no conflict, since the store and its base both held the old URL. The child
bridge authenticated as the same linked device and came up `connected`, with its polls,
profiles and sessions row, the webhook address included. Nobody scanned a code and no
history was asked for again. A store that holds other orgs' sessions copies the same way,
less their rows; or the org pairs again.

- **The bridge speaks before the edge listens.** On a whole-org start the bridge connects
  in about a second, before the edge takes `:8787`: its `connected` event was refused, and a
  profile picture it stored in that window failed. A batch waits in the outbox, but a
  session event and a picture are tried once. The probe sets the row to `connected` within
  30 seconds, and the picture is stored again when the profile is next read.

Open:

- The shared bridge is stopped, and `~/open-bsp-whatsmeow/session.db` still holds the
  device. Starting it there (`./start.sh`) puts one device in two bridges, which fight; it
  goes stale as the child's keys move on.

Traffic went both ways within the hour: after the laptop slept, the bridge reconnected,
drained the 24 messages WhatsApp had queued and posted them as one batch, and two sends
went out.

### A doc names the agents it is for (2026-12-15) — LANDED

An org whose agents do different work, one the CRM's and another the knowledge base's,
keeps each agent's rules in `system/` or `shared/`, and every agent's cascade
listed them all. A `load: conditional` doc now takes an `agents` list beside
`conversations`, in the same list forms, naming roster ids. An agent it does not name is
listed nothing of the doc: no body, no index line, no search hit, no reminder. One it names
loads it whole, or while one of its conversations is in view when it names those too. A
name no agent can have (`AGENT_NAME`) is a header problem and left out; a list with no name
left is a doc for none. On `always` or `lazy`, `agents` is ignored and said. The rule is
`entryOf`'s, so the files, SQLite and Postgres adapters list alike; a read by handle is
unchanged.

### The log forgets what was said past `system.retentionDays` (2026-12-17) — LANDED

The log held every message and transcript in plaintext for as long as the org ran. An org
now says how many days it keeps them (`system.retentionDays`, null by default), and main
runs a pass at its first beat and daily after, under a `retention` lease, saying each pass
in the run log in counts. A row past the retention by its event time and its landing keeps
its skeleton and loses its words (`store/retention.ts`), is stamped `status.expired_at`,
reads `expired` in a search page, and drops its references, so the hourly sweep lets go of
the bytes only it named; the upsert merges a redelivery into it and brings nothing back.
The egress proxy's old requests are deleted; spend is never touched. What windows are built
from is held — each session's room after its newest checkpoint, and every row a running
session's window and `<before>` read (`builtFrom`) — and so is what is in play: sends still
going out, open asks, owed rulings, running calls, each with its call, and calendar events
still to come, which the agenda folds the day from.

Open: a session room keeps every row after its newest checkpoint, so a session that never
checkpoints again keeps its own room's words past the retention. A series whose `rrule`
ended (`UNTIL`) is held as a series still to come. A paused agent's `<before>` lines and
`re` referents are not held, and read `expired` when it comes back.

### Every agent's user could read the run log (2026-12-17) — FIXED

On the production pods liquen runs as root and each agent's shell as its own user, and
`data/run/liquen.log` was 644 in a 755 folder: any agent could read every agent's proxied
request paths and the dispatch lines. `data/run/` is now 0700 and the run log 0600
(`run.ts`), whichever process makes the folder first, and the first open narrows what an
older org has. Nothing an agent runs needs the folder. An operator runs `liquen` commands
as the org's user.

### The vault is sealed at rest when the org names a key (2026-12-17) — LANDED

`credentials.value` (Slack tokens, members' API keys, OAuth client secrets) was plaintext
in log.db and on Postgres. `deployment.vaultKey` (null by default) names a Cloud KMS key
or a key file in the WhatsApp bridge's format; the org's own AES-256-GCM key is kept
wrapped by it (`vault_seal`), each field is sealed bound to its row and name, the first
open seals what was plaintext in one transaction, and a key that does not open leaves the
vault closed and the org running (`seal.ts`, `sealed.ts`). `liquen vault` says what seals
it, `unseal` turns sealing off with the org stopped, and `rewrap` moves the key.

Open: a field's name stays readable (`token`, `client_secret`): only its value is sealed,
which keeps the store's field-by-field merge. An ADC file of type `external_account`
(workload identity federation off GCP) is refused; the metadata server and a user's or a
service account's file are read. A connector started on its own, outside `liquen start`,
is not seen by `unseal`'s check that the org is stopped.

### git over HTTPS never worked through the proxy (2026-12-18) — FIXED

DESIGN §9 said the sandbox held no token "binary-agnostic (git included)", and `gh` did
work, but `git clone` of a private GitHub repo from an agent's shell failed three ways at
once. git's libcurl is built with a CA path of its own and never reads `SSL_CERT_FILE`, so
on any host the proxy terminated git failed TLS (`unable to get local issuer
certificate`) where curl and gh accepted the same leaf. The GitHub grant named
`api.github.com` and `uploads.github.com` only, so `github.com`, where git's smart HTTP
is, was bridged blind and GitHub got the placeholder. And git sends a credential as Basic
(`x-access-token:sentinel-GH_TOKEN`, base64'd), the only form GitHub's smart HTTP reads,
where the swap looked for `sentinel-` in raw header values and base64 never spells it;
git also takes a credential from a helper alone, and pods have git and no gh to be one.

Now the shells are issued `GIT_SSL_CAINFO`, the same bundle; the GitHub connector's rows
name `github.com` first, and the store raises the rows it wrote before (`github:` less its
apps, under `GH_TOKEN`, naming the two API hosts exactly) at the next open, SQLite v19 and
Postgres v10, leaving a row whose hosts were written any other way (a `token` door's) as it
was; the proxy reads an `Authorization: Basic` value decoded, swaps either half under the
same grant rules, and encodes it again; and an agent fronted `GH_TOKEN` with `github.com`
in its hosts is issued a helper for `https://github.com` in git's config list
(`GIT_CONFIG_COUNT`, after any list the agent exports), answering `get` with
`x-access-token` and `$GH_TOKEN`. The CA and the hosts land together: the proxy terminates
`github.com` for every agent once any row names it, and git without the bundle would fail
there, public repos included. An end-to-end test in `sandbox.test.ts` runs real git and gh
in an agent's shell against `git http-backend` behind the real proxy: clone, push,
submodules, `gh repo clone`, a chunked push, a public clone by an agent with no grant, and a
host no grant names. It passes too in a pod image in production, whose Debian git runs on
libcurl-gnutls (no gh there, so that case is skipped), when the container has an init.

Open: without one it does not. The pods `exec` `liquen start` as PID 1, which reaps no
orphan, and a `git clone` over HTTP(S) that fails (refused, unauthenticated, unreachable)
exits leaving a child `git` unreaped: it stays a zombie in the job's group, so the bash
tool answers "left running" for an end that never comes. An init in the image
(`tini`) or `shareProcessNamespace` reaps it. Git LFS is untried (its batch API is on `github.com` and asks the same helper; its
objects come from hosts no grant names, bridged blind). A tool that reads neither bundle
variable, nor the system roots through OpenSSL (a binary with roots compiled in), now meets
the liquen leaf on `github.com` as it already did on the API hosts. A store raised to v19 or
v10 is refused by an older liquen, as every raise is. A `token` row an operator declared
for GitHub names the hosts given at `liquen connect token`, and needs `github.com` added
there for git.

### An agent signs its commits, and the key stays in the vault (2026-12-20) — LANDED

Agents push to GitHub through the proxy, and some repositories take signed commits alone, so
an agent's commits were rejected there at push. The key has to stay out of the agent's
shell the way the token does. The root side was already a secrets service in all but name
(the vault holds the secrets, the proxy spends tokens for the agent); it now answers named
operations through the door's `secret` op (`secrets.ts`), and its first is `sign`.

Each agent whose `sign` is on (a `shared.agents` key, off by default) has an Ed25519 key
of its own, the vault row `sign:<agent>`: the private key a secret field, sealed like the
rest, and the public key in `extra`, which `liquen status` prints. main makes it when
signing turns on, at boot or at the reload's reconcile, so its public half can be
registered before the agent's first commit. The agent's shells are issued, in git's config
list, `gpg.format=ssh`, `user.signingkey=key::<its key>`, `commit.gpgsign`, and
`gpg.ssh.program` pointing at `liquen-sign`, a shim under `system/libexec` (off PATH)
running `bin/sign.ts`. Every commit is signed; a tag only when the agent asks
(`git tag -s`), so a plain `git tag <name>` stays lightweight and needs no message. git hands it what it hands ssh-keygen,
`-Y sign -n git -f <key file> -U <buffer>` (checked on git 2.47, the pods', and 2.55); it
sends the buffer itself to the agent's door, and main signs: PROTOCOL.sshsig, sha512, byte
for byte what `ssh-keygen -Y sign` makes with the same key, so the pods need no OpenSSH.
The root side signs only for an agent whose `sign` is on, only in namespace `git`, only a
commit, a tag or a push certificate of at most 1 MiB, and only with the agent's own key,
and says every signature and refusal in the run log with the object's headers and subject.
The run log is the one record of what was signed, with no table in the store, and it is
bounded: past its cap its older half is let go, signature lines with it. That loss is
accepted; the commits carry their own signatures.
The checking verbs are refused at once. Who may ask is the door's identity: as root a peer's
uid cannot connect to another agent's door, a bubble shows its agent no peer's door, and a
bare shell reaches every door, as it reaches every proxy nonce.

Tests: the signature against ssh-keygen's own for the same key and message; the
guardrails; a sealed vault; and an end-to-end run of a running org in which real git
commits, amends and a `git tag -s` in an agent's shell, `git verify-commit`,
`git verify-tag` and `ssh-keygen -Y verify` accept the signatures, a plain `git tag` stays
lightweight and an annotated one unsigned, `git log --show-signature` is refused without a wait, and an agent
with signing off is refused by its own door. It runs bare, in a bubble, and in a
pod image in production (git 2.47, no ssh-keygen) as root, each agent its own
user, where a peer's shell cannot reach the door and the signature is checked by a reading
of the format made apart from the writer; a commit and a tag signed in that image verify
with ssh-keygen on the host. No schema change: to roll back to 0.1.85, take `sign` out of
`config.yaml`, which that release refuses as an unknown key; the store's `sign` rows and
the `sign:` vault rows are inert to it.

Open: nothing registers the public half on the member's GitHub account, and until it is
there a signed commit shows Unverified. Follow-up: key
rotation has no command, and waits for what will register keys; until then a
key goes only by its row's removal by hand (`connect --remove` takes connector rows alone),
after which main makes a new one. A gateway sandbox's shells get no signer.

### A bubble read every agent's proxy nonce and the egress CA's key (2026-12-21) — FIXED

Every bubble shows `data/system/`, read-only, and the proxy kept two secrets there:
`proxy.json`, its port and every agent's nonce, and `ca.key`, the liquen CA's private key.
A nonce is the password an agent's `Proxy-Authorization` carries, so a shell that read the
file reached the proxy as any other agent and spent that agent's grants, and one that read
the key could mint a leaf every agent's shell trusts. Both were 0600, which keeps them from
the agents' users of a root harness and from no bubble: its shells run as the harness's own
uid. A root harness let them out another way: a file an agent names to attach is read by
the harness, as root, anywhere under the agent's folder, `shared/` or `system/`, so a
`send` could carry either away.

Laying an unreadable file over each in the bubble, as the org's `.env` is laid over in a
bubble standing in the org's folder, does not hold. bwrap lays nothing over a file that is
not there under a read-only folder: `--ro-bind-try` forgives a missing source and never a
missing target, and the bubble fails to open (`Can't create file …: Read-only file
system`). And the harness writes `proxy.json` by renaming a scratch file over it, which
detaches a mount another namespace holds on the file it replaces: a bubble read the new
state, every nonce in it, from the first nonce issued after it opened.

Both secrets, and the scratch files they are written through, now lie in `data/log/` beside
the vault (`keptOutOfView` in `ca.ts`): no bubble shows it, no attach reaches it, and an
agent's user of a root harness cannot enter it. The certificate and the trust bundle stay in
`system/`. The proxy's start moves an org's `system/ca.key` and `system/proxy.json` there,
the CA and every nonce as they were, so a job that outlived the harness reaches the next
one as before. A bubble also lays an unreadable file over the key files a folder in its view
may hold: the vault's (`deployment.vaultKey`), and the `.env` of the package checkout an org
links to, which the bubble shows whole. It lays one only over a file that is there as the
bubble opens, since bwrap would make the file where it is not.

Tests: a bubbled shell spends its grant over TLS through the proxy, trusting the liquen leaf
through the bundle, and nothing under the data root in its view holds a peer's nonce or a
private key (the same test finds both files on the code before); the move keeps the CA and
the address a restarted harness answers at; a key file in a mount reads as nothing, and one
missing from a read-only mount or a writable one opens the bubble and makes no file. By hand,
a throwaway org in bubbles, first on 0.1.85: an agent's shell read the other's nonce in
`system/proxy.json` and reached the proxy as it; then on this change, the same org moved
both files to `log/` with the CA and the nonces unchanged, the shell found neither nonce nor
key, read nothing of the vault's key file in its mount, and reached a fronted host over TLS
(the liquen CA's leaf) and an unfronted one through a tunnel.

The files laid over keys are gone (the entry of 2026-12-24, "What a person mounts or stands in
is shown whole"). The two secrets in `data/log/` are out of every view as before.

### The scaffold's image had no init (2026-12-20) — FIXED

The scaffold's Dockerfile ran the entrypoint as process 1, and with it `deno task start`.
Linux hands every orphan to process 1, and neither `deno task` nor `liquen start` waits for
any process but its own children, so an orphan an agent's command left (the child `git` of
a failed clone, above) stayed a zombie, kept its process group alive, and the bash tool
answered "left running". The image now runs `/tini -- ./entrypoint.sh`: tini, which every
Deno base image ships at `/tini` (their own entrypoint runs it), is process 1 and reaps
them. `docker stop` still reaches `liquen start`, which stops its processes as before. An
org's Dockerfile is its own from `liquen init` on, so an org scaffolded earlier takes the
line by hand.

### The scaffold's org did not boot on Deno 2.9.7 (2026-12-21) — FIXED

The scaffold mounted the volume at `/data` and its entrypoint linked `/app/data` to it. From
Deno 2.9.7 on, `node:sqlite` will not open a database whose path passes through a symlink,
a linked folder or a linked file alike (`unable to open database file`), while `Deno.open`
through the same link still works. liquen adds no check of its own there: `liquen start`
opens `<root>/data/log/log.db` as the path reads (only main resolves its data root to the
real path), so an org built on `denoland/deno:latest` (2.9.8) died at that first open. The image now declares
`VOLUME /app/data` and the run mounts the volume there (`-v ./data:/app/data`), with no link;
the entrypoint is down to `exec deno task start`, and an agent's home is
`/home/<name> → /app/data/agents/<name>`. An
org scaffolded earlier moves its mount and drops the two lines of its entrypoint by hand.

### The scaffold's image has python3, rg and fd (2026-12-21) — LANDED

An agent reaches for python3 to read a file or a JSON answer, and DESIGN.md's exec plane
already said the image ships `rg` and `fd`, which the bash tool's description points at;
the scaffold's image had none of them. It now installs `python3`, `ripgrep` and `fd-find`,
with `/usr/local/bin/fd` linked to Debian's `fdfind`. Its apt
layer grows from 105 MB to 156 MB. Each runs in an agent's shell as the agent's own user.

### The scaffold's image caches what the org runs by URL, and has `liquen` (2026-12-21) — LANDED

`deno install` caches the graph the org's imports reach, which left out what liquen runs by
its URL: `liquen start` spawns each connection's `run.ts`, boot warms the shims' modules
(`bin/afs.ts`, `bin/fetch.ts`, `bin/html.ts`) once an agent's ground is laid, and
`liquen connect` runs its door's `connect.ts`. Each of them was fetched from jsr.io when
first run in a container. The image now reads the locked version off `deno.lock`, lists
off that release's `_meta.json` every export and every `src/main.ts`, `src/edge.ts`,
`src/connect/<service>/{run,connect,config}.ts` and `src/bin/*.ts`, and caches them, so the
list follows the release with no names in the template. `/usr/local/bin/liquen` runs
`@liquen/liquen/liquen` with `/app/deno.jsonc`, so `docker exec <container> liquen status`
works where the exec lands.

Built from the scaffold on denoland/deno:2.9.8 at 0.1.85: with the network cut, 37 of the
49 listed modules loaded before and all 49 after; making an agent in a running container
fetched `bin/afs.ts`, `bin/fetch.ts` and `bin/html.ts` before and nothing after. The cache
layer grows from 64.8 MB to 81.6 MB; with the tools above, the image goes from 373 MB to
436 MB.

### Where a session stands is the principal's to say (2026-12-21) — FIXED

A `tail`'s `cwd` is where the session's shell stands while the attach lives, so that the
agent works where its principal does (§9). The door took it from any connection, and the
agent's door is in the agent's folder, where its own commands reach it: the choice of a
place was the agent's as much as the principal's, and in a bubble a place outside the view
is a wider view.

main now serves each agent's door on a second socket, `run/doors/<name>.sock`
(`principalDoor`): `run/` is 0700, the org's user's, and in no bubble's view. Both speak
every op. On the agent's own a `cwd` must lie in the agent's folder, `shared/` or
`system/`, read with its `..` resolved, and any other place refuses the tail before the
shell moves, on a paused agent's door as on a running one's. `liquen cli`, `liquen repl`
and `liquen log tail` attach on the principal's socket, and on the agent's own when that
one cannot be reached, as from inside the agent's sandbox, where a `cwd` is the agent's
own place anyway. By mode: in a bubble this is what keeps the view the agent's; as root,
a place was already tried as the agent's uid, and the principal's socket is root's alone,
which is who `docker exec … liquen cli` runs as; bare, the agent's uid is the org's and
reaches `run/`, so the line is convention there, like the rest of a bare shell; a
gateway's sandbox reaches neither socket and stands in its workspace whatever is named.

Weighed and left: telling a connection from inside the sandbox by its peer (credentials,
pid namespace) needs `SO_PEERCRED`, which Deno's unix sockets do not expose; a token the
principal reads out of `log/` would put a secret on the wire for what a socket's location
already proves, as it proves the agent for every door.

Tests: on the agent's own socket a place outside its folder, `shared/` and `system/` is
refused however it is spelled and the shell is never stood, one in `shared/` is stood, and
the principal's socket stands a session anywhere, running or paused; in a bubble, a tail
sent from inside on the agent's door naming a folder outside is refused, the shell stays
home and the folder out of view, and the same folder named on the principal's door is
where the next call runs; `liquen cli` run from a folder outside the org gets the agent's
`pwd` there; the principal's socket is 0600 in a 0700 folder.

### `liquen stop` left an org's bubbles running (2026-12-21) — FIXED

On an org started with `liquen start -D`, `liquen stop` left both of its bubbles, the
agent's own and the one a `liquen cli` session stood in, and every job in them. The stop
took the right path: the supervisor asks main with SIGINT, the signal whose close ends the
jobs and the bubbles. But it SIGKILLs main `STOP_TIMEOUT_MS` after asking, and main spends
up to that same bound settling a turn in flight before it reaches the sandbox's close. With
a turn waiting on its model, main died first, and the bubbles, each in a session of its own
so that a restart's next harness can adopt it, stayed as a restart would leave them.
Reproduced on a throwaway org with a turn hung on a model endpoint that never answers.

The grace stays as it is (the comment on `STOP_TIMEOUT_MS` says why). Instead a stop's end of
the bubbles no longer rests on main living through its close: once every process of a
stopped run is down, the supervisor ends every bubble the org's records still name
(`endBubbles`, exec/bubble.ts), and says how many it ended in the run log, and `liquen stop`
does the same once every role is down, which also clears bubbles a crashed run left. A
restart (SIGHUP) and a reload's restart of main (SIGTERM) leave them for the next main,
which adopts them as before.

Tests: `endBubbles` ends the agent's bubble and a wider one a session stood in, each with
its job, after the harness left them, and removes their records; an org started with `-D`
whose main is stopped (SIGSTOP), so the grace kills it before its close, keeps no bubble
after `liquen stop`, and the run log says the supervisor ended it (the same test fails on
the code before). By hand on a throwaway org: a stop with a turn in flight, in daemon mode
and at a ctrl-c of a foreground run, leaves no bubble; a `liquen restart` keeps the same
bubble, adopted by the next main.

Open: an agent's bare-shell jobs (no bubble) of a main the grace kills keep running until
the next main adopts them, since nothing but main's close ends them.

### A cover over a secret held only until a rename (2026-12-21) — COVERS REMOVED 2026-12-24

The covers this entry repairs are gone, with their checks and the watch ("What a person mounts
or stands in is shown whole", 2026-12-24). Its first bullet stands, and so does the boot line
that names a vault key every bubble shows.

The entry on the proxy's nonces left this open: a bubble covers a key file with
`/dev/null`, and a mount on a file holds while that file is the one there. A rename that
replaces it (an editor's save, `sed -i`, write-and-rename) detaches the mount in every other
namespace, and the bubble sees the new file. The org's `.env` cover had a second fault:
`--ro-bind-try /dev/null <root>/.env` under a stand that holds the org's folder made an
empty `.env` on this machine when the org had none, since bwrap makes the file it lays a
mount on, and that stand is a writable bind of the folder.

The rule now is to keep a secret out of view by its folder, and to cover a file only where
its folder has to be shown:

- **A package checkout shows what its tools run on.** A bubble bound a linked checkout
  whole, `.env` and `.git` included, and covered its `.env`. It binds `src/`, `deno.json`
  and `deno.lock` now, and nothing else of it. Checked in a bubble: without `deno.json` the
  shims' bare imports do not resolve, and without the lock Deno sets up the npm packages
  the config names on every call; with the three, `aread`, `fetch` and `liquen-sign` run
  as before. A file bind keeps the file it was laid on, so the inodes of the two files are
  part of the view's identity: a checkout whose config or lock was replaced (a pull, a
  `deno add`) is another view, and its bubble is not adopted.
- **The org's `.env`, under a stand that holds the org's folder**, is the one cover a
  view cannot do without, since showing the org's code is what the stand is for. It is
  covered when it is there, and a missing one is left missing. Every call checks each of
  its bubble's covers, through the holder's root (`/proc/<holder>/root`), and a watch on
  the key files' folders checks every bubble at once. A bubble whose cover is gone, or
  whose key file was made after it opened, ends with its jobs, says so in the run log, and
  the next call opens one that covers what is there.
- **The vault's key file** keeps its cover as a second line, under the same checks, and the
  boot names it (`[vault] deployment.vaultKey … lies in …`) when it lies in a folder every
  bubble shows: the system, the tools' folders and PATH, the org's mounts, any agent's
  folder, `shared/`, `system/`.

Laying the cover again inside the running bubble was tried first and cannot work without a
helper of our own: with `--dev`, bwrap makes its namespaces in a user namespace that maps
root, mounts devpts there, and then moves the sandbox into a nested one, so the bubble's
mount namespace belongs to a user namespace no process remains in. A process that enters
the holder's has every capability there and none over those mounts (`mount(2)` answers
EPERM), and `mount(8)` refuses any caller that is not root besides. Ending the bubble is
what is left.

The trade-off: between the replacement and the watch's check, milliseconds while a harness
runs, a process in the bubble could read the file; with no harness running (a restart) the
window lasts until the next harness checks the bubble as it adopts it. And the jobs of a
bubble whose cover went end with it: a stood session's, for an edit of the org's `.env`, or
an agent's own, for a rotation of a vault key kept in a folder it shows.

Tests: a bubble lists `deno.json`, `deno.lock` and `src` at the checkout's root, and the
shims run; a stand in an org with no `.env` makes none; a `.env` renamed into place ends
the stood bubble and its job with no call made, and the next call reads nothing of it,
nor of one made after the bubble opened; `shownFolder` names the folder a bubble shows a
path in, and none for the data root's state or a checkout's root.

### A bubble has a network of its own, through pasta (2026-12-21) — LANDED

Decided with the user: a bubble shared this machine's network, so its shells reached every
service on the machine's loopback (a database, a dev server, another org's edge). Now each
bubble gets a network of its own by default, with pasta (the passt package) as its way to
the internet, and `deployment.network: "host"` keeps the shared network for an org whose
agents should reach local services.

- **The namespace and pasta.** `unshare --user --map-current-user --net` makes the network
  namespace around bubblewrap, in a user namespace of the harness user's. It cannot be
  bubblewrap's own: with `--dev`, bubblewrap makes its namespaces in a user namespace that
  maps root and moves the sandbox into a nested one, so nothing that enters the sandbox's
  user namespace holds a capability over its network (or its mounts). pasta attaches to
  bubblewrap's first process from outside (`pasta --config-net … <pid>`), joins that user
  namespace and the network one, configures the interface from this machine's, and forks
  into the background with a pid file. Every forward is explicit, since pasta forwards
  every bound port in both directions unless told: `-t none -u none -U none`, and `-T
  <proxy port>` alone, which carries the shells' `HTTPS_PROXY` address to the proxy on this
  machine's loopback. `--no-map-gw` keeps the gateway address from meaning this machine.
  A call enters the network namespace with the rest (`nsenter -n`).
- **This machine's other addresses.** pasta dials from this machine whatever the namespace
  sends, so a service of this machine's that listens on every address answered at each of
  its other addresses (a Docker bridge's, tailscale's); only the main interface's address
  is the namespace's own. Each of this machine's addresses is made unreachable inside the
  namespace (`ip route replace unreachable`, entered through the outer user namespace), and
  a call that finds an address that came since (a container network brought up, a VPN)
  fences it too. Checked by hand on this laptop: before, a bubble reached a wildcard
  listener at every bridge and tailscale address.
- **The proxy is the one way to this machine**, so for such an org it refuses this machine
  as the network does (`proxy/machine.ts`): a name is resolved once by the system's
  resolver, refused (403, the reason as the phrase) when any address is loopback, the
  unspecified one, or an interface's, and the address checked is the one dialed for a
  bridged tunnel and an upgrade. A name that resolves to nothing is dialed as named and
  fails there. A grant naming a local service (`--hosts localhost:8080`) is spent only by
  an org on `"host"`, and the refusal says so. The bubble's loopback is its own, so its
  shells are issued `NO_PROXY` (and `no_proxy`) for `localhost`, `127.0.0.1` and `::1`:
  without it a shell's request to a server it runs itself (the `publish` tool tells it to
  try one at `127.0.0.1:8000`) went to the proxy, which dials this machine's loopback.
- **DNS.** The bubble's resolver file names `169.254.1.1`, which pasta answers
  (`--dns-forward`) from this machine's first nameserver, a loopback one included
  (systemd-resolved's `127.0.0.53`), following that file's changes. The file is laid over
  `/etc/resolv.conf`, or where its link leads when that is outside the view. A bubble on
  this machine's network resolved no name at all on a machine whose `/etc/resolv.conf`
  links to `/run/systemd/resolve/stub-resolv.conf`, since no bubble shows `/run`; it now
  gets a copy of the machine's file laid there.
- **Lifetime.** pasta ends within a second of the process it attached to, whoever ends the
  bubble, and a bubble's end (`close("end")`, a stop's `endBubbles`, an idle one left for
  another view) kills it too, by its recorded pid and start. An adopted bubble keeps its
  pasta. The proxy's port is part of a bubble's identity, since pasta forwards that one:
  the proxy keeps its port across restarts unless another process took it, and then the
  bubble is not adopted and ends once no job runs in it. A bubble's record is named by its
  place and its view now: one left for another view at the same place had the same file,
  and its end deleted the record of the bubble that replaced it, which no stop could then
  find.
- **Degrade, never refuse.** With no pasta, every bubble is on this machine's network, and
  the boot says `[exec] DEGRADED: …`, naming the package, as `liquen status` does in a
  `bubbles` section; with no `ip`, the boot and status say this machine's other addresses
  stay in reach. A bubble pasta cannot attach to (or `unshare` cannot make a namespace
  for) is opened on this machine's network, says so in the run log, and `liquen status`
  names its agent.
- **Scope.** A root harness's per-agent users and a gateway's sandboxes are not bubbles and
  read no `deployment.network`. The scaffold's image runs a root harness,
  so neither needs passt or iproute2.

What changes for an agent on the default: a server it runs on its bubble's loopback is no
longer reached from this machine, since nothing is forwarded in; `deployment.network:
"host"` is the way back.

Tests: a config takes `own` (the default) or `host` and refuses anything else; with
pasta on the machine, a bubble reaches the proxy's port and nothing else of this machine's
loopback, nor a wildcard listener at any of its other IPv4 addresses (the test fails with
the fence taken out), its resolver names pasta's address, and it resolves a name this
machine resolves; a shell the sandbox issues the proxy reaches a server it runs on its own
loopback; without pasta, or with a pasta that refuses (`/bin/false`), the bubble
is on this machine's network; pasta is adopted with its bubble, ends with it at another
proxy port and at an end, and goes within seconds when the bubble's first process is
killed from outside; the proxy refuses a tunnel, a plain request and an upgrade to this
machine, audited, and dials a name at the address it resolved to; `ofThisMachine` and
`offThisMachine` on literals, `localhost`, an interface's address and a name that does not
resolve. End to end on a throwaway org with a local HTTP server on a random loopback port
(pasta 2026_12_04, systemd-resolved): by default, a shell in the agent's bubble with the
proxy settings it is issued got the proxy's refusal for the server, could not connect to
it directly, fetched `https://example.com` through the proxy (200) and resolved names;
with `network: host` it reached the server both ways; no pasta or bubble outlived the
stops.

Open: the proxy checks a name once and pins the address only where it dials itself; a
request it serves through `fetch` (a terminated tunnel, plain HTTP) is resolved again
there, so a name whose answer changes between the two reaches what the second answer
names. An address that appears on this machine is reachable from a bubble until its next
call fences it. A pasta that dies before its bubble leaves the bubble with no network
until it ends; nothing attaches a new one. A resolver file laid over a regular
`/etc/resolv.conf` is dropped by a rename of that file (a network manager's), which then
shows the machine's own, so DNS stays up only where that names a non-loopback server.

### A bubble shows the system's PATH, and what the org names (2026-12-22) — LANDED

Decided with the user: "stricter by default". A bubble showed every PATH folder `liquen
start` inherited, so on a developer's laptop every agent had what was installed in the
home (`~/.local/bin`, `~/.cargo/bin`, the Google Cloud SDK, mise's tools), and a tool that
runs on files beside its PATH folder was in view and did not run. Now a bubble shows the
system's folders (`/usr`, `/etc`, `/opt`), what the shims run on and the org's own folders by
the classification, and `deployment.mounts` is the one way to show more. No knob was added.

- **The deno alone, not its folder.** The shims need the deno that runs the harness, which
  may be installed among the user's own programs (`~/.local/bin`, `~/.deno/bin`), so the
  program is bound by itself. A file bind keeps the file it was laid on, so the inode of
  every file a view binds is part of its identity: after a `deno upgrade` the bubble is not
  adopted.
- **The shell's PATH is the view's.** It is the inherited one without the folders the view
  leaves out, worked out for where the shell stands: a session its principal stood in a
  folder has the PATH folders under it. deno puts a folder of the module cache on its own
  PATH when there is no `node` on it (`node_compat_bin`, a `node` that is deno), and that
  one is in view, as the cache is. `nsenter` is run by the path it has on this machine's
  PATH, since the one a shell is issued may not hold it.
- **The boot says both halves**, in two lines: the PATH folders a bubble shows, and the ones
  it leaves out, each as the `deployment.mounts` entry that shows it. For a tool that runs
  on files beside its PATH folder the entry is the tool's whole folder, also where a mount
  shows the PATH folder alone, which takes the place of the notice about mise, nvm and uv;
  the Google Cloud SDK and Homebrew are on that list too. A folder that is not there or is
  empty is not named, nor one of the org's own (`node_modules/.bin`), which no mount may
  name.
- **An entry is read as the folder it is.** The check that no mount holds the org's folder
  compared the text, so `~/`, with its slash, passed it for an org in the home, and every
  bubble read `data/log/`. Entries are normalized before they are compared, and `~/` and `/`
  are refused like any folder that holds the org.

What an org in bubbles notices: a program its agents ran from the home is "command not
found" until its folder is named, and the first boot opens new bubbles; one of the version
before that holds a running job keeps the wider view until that job ends.

Tests: a program under a home on PATH is not in view, not found and not on the shell's PATH,
and every folder on that PATH exists; named, it runs, and so does one that reads a file
beside its PATH folder; a harness run by a deno copied beside another program shows the deno
alone, its shims run, and the boot lines say so; a bubble left with a mount is not adopted
without it; the boot lines with some folders left out, with all of them mounted and with
none outside the system. By hand: a bubble opened by the code before, with
`~/.cargo/bin` in view, is ended and not adopted by this one, at the same package path.

### A login the org mounts is where its CLI looks (2026-12-22) — LANDED

Asked by the user: adding a config folder to `deployment.mounts` should let an agent use a
CLI with the user's login. In a bubble `HOME` is the agent's folder, so `gh` looked in
`agents/<id>/.config/gh` and never at the mounted `/home/<user>/.config/gh`.

A mount in the user's home is now laid at the same place in the agent's folder too, with the
same mode. What was weighed:

- **What it lies on.** Every mount needs a folder or a file under it, and the agent's folder
  is a bind of this machine's, so one is made there: bubblewrap makes it, inside the
  bubble's own view, where a link of the agent's leads nowhere the agent could not write
  itself. This machine sees an empty `.config/gh`, never the login, so a `send` cannot
  attach it. The places are recorded before they are made, and go when the bubbles end (a
  stop, an agent removed), when the org names the mount no more, or at the next start after
  a crash; one the agent or a person put something in is left, and so is a parent the agent
  has filled since. A link in the agent's folder on this machine would have been simpler,
  and would have led every host-side reader of that folder to the login.
- **The agent's own stays.** Where the agent has anything at the place, even an empty
  folder, the mount is at its own path alone, and the run log says which folder to move
  away. An agent that ran `gh` before has a `.config/gh` of its own.
- **Not a PATH folder.** Its programs are found on PATH, and laid read-only at the agent's
  `~/.local/bin` it would refuse the agent's own `pip install --user`.
- **Key files are shown at both places**, as all the folder holds (the covers they had here went
  on 2026-12-24).

Tests: a CLI that reads `$HOME/.config/fakecli/token` prints the user's from a bubble, cannot
write there, and with `:rw` writes to the user's folder; the agent's folder on this machine
holds an empty folder meanwhile and nothing after, but what the agent wrote beside it; the
agent's own login wins; a link at `.config` is neither followed nor cleaned through; the
bubble is adopted with its places by the next harness, and they go when the entry does, or
at `endBubbles`; a file mount. By hand, a throwaway mise and a `node` of its
own behind a shim: `~/.local/bin` and `~/.local/share/mise` find no version, and with
`~/.config/mise` the shim runs.

Open: a login the desktop's keyring holds is in no folder, and no bubble reaches the keyring;
the comment on `mounts` says so for `gh`. A mount that is one file (`~/.netrc`) keeps the
file it was laid on, so one replaced by a rename shows as it was until the org restarts.
A place left by a crash stays, empty, until the next start or stop.

### An installed org did not start without jsr.io (2026-12-23) — FIXED

A start read two things of the package with `fetch`, which no module cache serves, so an org
that runs off the registry needed jsr.io at every boot:

- **The seed docs.** `seedOrg` and `bringSystemDocs` fetched each template before weighing it
  against what the org has, so an org with all its docs in place needed them too. With the
  network cut, main exited with `fetch failed` and the supervisor restarted it in a loop.
- **The release's version.** `liquen start` awaited the release's `_meta.json` for the line it
  prints, and main again for the manifest's row. A refused connection degraded to `liquen ?`;
  one that never answers held each of them until the system gave up. With jsr.io's name on an
  address that drops packets, the supervisor waited 2m13s before it launched anything and
  main 2m15s more.

Both are modules now. `deno task seed` (`audit/seed.ts`) writes the markdown of `src/seed/`
into `src/seed/texts.ts`, which `store/seed.ts` imports; `deno task check` and CI fail when
the two are out of step. The markdown stays what a person edits, and stays in the published
package. `package.ts` imports `deno.json`, and the Slack door its app manifest, as JSON. So
nothing of the docs is left to fail at a start, and there is no fallback to the org's own.
`liquen init` and `liquen update` still fetch the scaffold's files, which no start reads.

Text imports (`with { type: "text" }`) would have needed no generated file. JSR's analysis
refused a package that uses them until jsr-io/jsr#1535 (2026-08-27), which `deno publish
--dry-run` does not show, and Deno runs them without a flag only from 2.8.0. `install.sh`
takes any Deno 2, and liquen runs on one without them: on 2.7.14 `liquen init` and the tests
of the store, the config, main and start pass.

Tests: laying every doc runs in a process that may read nothing of the package and reach no
network (it fails on the code before). By hand, as an installed package: the tree packed by
`deno publish` for a local stand-in answering as jsr.io, an org made by that package's
`liquen init`, and its scaffolded Dockerfile, unchanged, built on denoland/deno:2.9.8. With
`docker run --network none`, a new org and one with its docs and an agent both loop on
`fetch failed` before; after, both start, name their version, and an agent made in the
running container comes up. With jsr.io dropping packets the org starts in a second.

Open: boot warms the shims' modules (`bin/afs.ts`, `bin/fetch.ts`, `bin/sign.ts`) with `deno
cache`, and one missing from the cache stops main. The scaffold's image holds them; an image
that lists its modules by hand has to name them.

### The edge holds what arrives while a connection starts (2026-12-23) — LANDED

On a whole-org start the edge came up beside the connections, and what a connection's start
made its service push met a closed port, then a 502: the whatsmeow bridge's `connected`
event and a profile picture were lost that way (the `~/new` entry above). Three changes, in
the edge and the supervisor, and no connector knows of them:

- **The edge holds.** A delivery for a connection the org runs waits for its ingest to
  listen, up to 8 seconds: past the 4 to 6 a loaded `~/new` takes, under the 10 `reached`
  waits. The socket is dialed first and the delivery sent once, so one a dying process had
  already taken is a 502 and not sent again.
- **Then it is a 503 with `Retry-After`.** A service the org runs no process for (not
  declared, disabled, or one that only grants a credential) is still a 502 at once. The
  edge asks the store which it is, one read at a time for each service.
- **The edge first.** The supervisor launches main, the edge and the tunnel, and the
  connections when the edge's port answers, or after 10 seconds without it. The boot is the
  first of the supervisor's turns, so a reload that lands during it starts nothing twice.

In a scratch org, pushed at every 100 ms from `liquen start` on: before, refused six times,
502 twice, then answered; after, refused five times, all of them before any connection ran,
then answered, five of them held for 0.6 seconds at most. With the connector killed, twelve
were held, for 1.3 seconds at most.

Open:

- A push from the internet still fails while the edge itself is down.
- The bridge tries a session event and a picture once. A gap longer than the hold (the org
  stopped, the laptop asleep, an OpenBSP deploy) still loses them, until it sends them
  through its outbox.

### An org ran on the newest dependencies of the day (2026-12-23) — FIXED

Deno finds no config, and so no lock, for a module run by its https URL. That is how `liquen
start` runs main and the edge, and `liquen connect` its doors, so each took the newest version
its ranges allowed on the day it was first fetched, or its image built. Measured with a
stand-in for jsr.io and the npm registry that had a newer postgres, ws, @std/streams and
@std/bytes to offer:

- **An org locked on its first day**, its cache emptied: the commands, the supervisor and a
  connector of its own stayed on `deno.lock`. Main ran the newer four, the edge and every
  connect door the newer postgres, and so did all of a detached run.
- **An org made after they came out** ran them everywhere: `deno.lock` records the versions of
  the day the org is made, which are not the ones the release was tested with.
- **A linked org**: main and the edge on the checkout's lock, the commands on the org's.
- The shims resolved `@std/encoding` with no lock either.

`deno.lock` is `lock.json` now, the pins in `deno.json` are exact, and DESIGN §9 has how each
process gets the record. No dependency moved: the record has the versions and the hashes the
lock had, less two entries nothing imported. What was weighed:

- **Exact pins alone** leave open what a dependency brings: ws comes with `@google/genai`,
  @std/bytes with `@std/streams`.
- **Every process on the org's lock** (`--config` with the org's manifest) is one mechanism
  fewer, and makes what liquen runs hang on a file the org edits. A dependency the org adds
  makes deno read npm's metadata again and write over the hashes the lock had, on 2.7.14 and
  2.9.8 alike: a registry that serves an altered package and vouches for it is then believed,
  the recorded hash notwithstanding. Under a lock that has all it is asked for, it is refused.
  So liquen's own processes have a lock nobody else writes, and a command compares the org's
  with the record before anything loads.
- **`--frozen` for main and the rest** needs the release's own hash in the lock, which the
  release cannot carry in itself. Deno adds it as the process starts. The shims run as users
  who may not write the lock, so theirs is completed as boot caches them, and closed.
- **The name.** Deno imports `deno.lock` as JSON off a registry and refuses it from a disk.

`deno task deps` moves the record, and CI fails when it is out of step.

Tests: a lock is compared, brought and written back as deno writes it, byte for byte; an
altered hash is refused; a front loads nothing from outside the package, `start` and `connect`
load all that an org's connector shares with it, and `init` and the global `liquen` load only
what brings nothing. By hand, packed by `deno publish` for the stand-in, with the newer four on
offer: a new org, one with its lock deleted, one moved by `liquen update` from the release
before, a linked one whose checkout moved, and images built from scratch of a new org, of the
updated one with the Dockerfile it was born with, and of one with no lock, ran none of them in
what was started of it. The images start with `--network none`. An altered postgres and an
altered @std/streams are refused, by deno or by the front, for a command, main and a door, and
with an import in the org's `deno.jsonc` that its lock lacks.

Open:

- Deno trusts its cache: a package altered there, by another project of the same user, is not
  noticed.
- A connector run by hand (`deno run connectors/<name>/run.ts`) before any command has filled
  the cache is under the org's lock with no front before it.
- `liquen update` from a release without fronts resolves the new release's dependencies to the
  newest and downloads them; the front brings the lock before any of them runs.
- An org whose `deno.jsonc` names another lock, or none, has its commands on the versions it
  resolves. The processes of its run have the record.
- The image caches none of what an org's own connectors import, as before: they are fetched at
  the first start.

### A quiet agent's tail read the same rows at every poll (2026-12-24) — FIXED

`~/new`'s main, up nine days, held 14.5% of a core at rest and had read 14 TB, nearly all of
it from the page cache. A tail's cursor moved only on a row its scan returned, and an
agent's scan returns only what the law lets it see: one of the org's two agents had seen
nothing since the start, so its cursor stood there and every poll, each 300 ms, put the law
to the 7,484 rows that had landed since. The cost grew with the uptime and went at a restart.

The cursor now ends each pump at the newest row there was before the scan, on both stores.
On a copy of that log the quiet agent's tail went from 5,181 reads a second and 12.2% of a
core to 1 and 0.2%. A row hidden when it landed is therefore not delivered if its room opens
to the agent later: the agent reads it in its window, at its next wake or the clock's beat.

Read once more before it shipped, that passed a row too soon. A room may open just after a
line lands in it: one Teams message two members' subscriptions deliver is one row, and each
delivery enrolls its own member, so the first line of a chat could wait up to a minute for the
clock where it was read at once before. And two processes minting in one millisecond may land
out of id order, so a row could land under a hidden one the cursor had passed. A tail now
looks at a hidden row for up to five seconds. Measured from the room's opening
to the model call, a line that landed up to 4 seconds before: 0.3 s before all of this and
with it now, 58 s in between; one that landed 7 seconds before waits for the clock. Over
20,000 rows a quiet agent may not see, its tail takes 18% of a core, and now that for five
seconds and 0.2% after.

What an agent may read did not change, and neither did what wakes it once it is in the room:
a wake's news is what lies past its last turn, so a row that lay before it woke nobody by
being delivered late. A restart starts every cursor at the newest row, as before, and each
agent looks at its whole window as it comes up. What the five seconds did not hold for is
closed in "A row that comes late is given all the same" (2026-12-27).

### A subscriber that threw once heard nothing more (2026-12-24) — FIXED

On SQLite a tail's passes are one chain of promises, and a throw in one, a listener's or the
store's, left the chain rejected: every later pass was skipped, in silence, until a restart.
On Postgres the next ring or poll went on from the row after, also in silence. Both stores now
hand each row over in one place (`handing`): what the filter or the listener throws is logged
with the event's id, and the next row is delivered. On SQLite a pass that cannot read the store
is logged once per run of failures, and the next one tries again.

Tests, on both stores: a listener that throws on the first of two rows gets the second and one
that lands later, and the throw is in the log.

### A call cancelled as it started ran to its end (2026-12-24) — FIXED

A cancel kills the process group of the call's shell, and that group is there only once
`setsid` has run, a moment after the spawn. A cancel that came before found no group, said
nothing, and the command ran on, with its call answered "Command aborted". A group that is not
there now means the one process there is, and that is killed.

Tests: five calls cancelled before they spawn leave nothing of their commands. By hand, in a
bubble, before: 12 of 12 calls cancelled before they entered ran to their end, and 1 of 12
cancelled within 15 ms; after, none of 65 and none of 65.

### A client could take main down through the egress proxy (2026-12-24) — FIXED

Main stopped with `NotConnected: Transport endpoint is not connected (os error 107)`, and
`liquen start` raised it again within the minute. A client had reset its connection to the
proxy before the proxy accepted it, the runtime says that as the accept's own failure, and
the loop that read the listener ended on it with nobody to catch it. The proxy lives in
main, so an error nobody caught there is main's end.

Every way a client may leave was then tried, 38 of them: before the accept, in the CONNECT
head, in the handshake, half way through a request, a body and an answer. Four more ended
main, none of them the client's leaving:

- a GET with a body, which `curl -X GET -d` sends, and a TRACE: `fetch` has no form for them,
  and the refusal was thrown where nobody waited. They are answered 501 now, with the reason.
- an origin that hangs up half way through its answer, decrypted or plain. The client's side
  is broken with it now.

A review of these found a fifth: a user name in `Proxy-Authorization` that does not decode
(`%:x`), on a plain request or an upgrade, with no nonce needed. It is answered 407, on a
CONNECT too. The server's two event handlers, whose throw nobody catches, hand each event to an
async function whole now, so what fails in one ends its own connection.

And a client that reset while its CONNECT was being read left its connection open in main for
good, one descriptor each, until none was left for anybody.

The doors' sockets were read by the same loop, and there a failed accept (no descriptor left)
closed the agent's door in silence until the next start. Both go by `accept.ts` now. The
edge, the ingests' sockets and the artifacts' are `Deno.serve`'s, which reads its own
listener and answers for its handlers: 800 clients leaving at random moments, on the port and
on the socket, ended none of it.

Tests: the proxy, run in the test's own process, outlives each of these and serves the next
client; 30 resets leave no descriptor; a door whose first accept fails takes the next. By
hand, 1,200 clients reset at a random moment each: 21 uncaught errors before, none after; and
6,000 requests with odd words in the authority, the URL, the headers and the credentials, plain
and in a tunnel: none.

### An updated org's lock kept the versions of the day beside the release's (2026-12-24) — FIXED

`liquen update` from 0.1.85, whose commands have no front, resolves the new release's
dependencies to the newest of the day. The front then set the record's versions and left the
others where they were: `deno.lock` had `jsr:@mtcute/core@~0.32.8` at 0.32.8 and `@~0.32.9` at
0.32.9, and 18 packages more than the release's. An image built from that org cached 0.32.9
alone, since `deno cache` fills itself from that lock, and main, which runs on the record, asked
jsr.io for 0.32.8 at each start. With no network it did not find it; behind a firewall that
drops packets it waited minutes.

`bring` follows the lock now from what is the org's (its manifest's section, and the
specifiers no package asks for, which are its connectors' imports) and leaves out what neither
that nor the record leads to. An org updated earlier is cleaned by the first command of a
release that has this.

By hand, packed by `deno publish` for a stand-in of jsr.io: an org of 0.1.85, one with a
connector of its own that imports a newer axios, one of 0.1.86, and one that went from 0.1.85 to
0.1.86. After `liquen update` each lock is the record, the release, and the connector's own four
npm packages and two of jsr. An image built from the first starts with `--network none` and
fetches nothing.

### `liquen update` did not run on Deno 2.7 (2026-12-24) — FIXED

It asked `deno outdated` for `--min-dep-age 0`, a flag 2.7.14 refuses (`unexpected argument`), and
stopped with the org as it was. The long form, `--minimum-dependency-age`, is taken by 2.7.14,
2.9.6 and 2.9.8, and is the one it asks with. The test runs the words it asks with by the Deno
the suite runs on.

The update that brings this in is still the old one's: an org on Deno 2.7 moves to it with
`deno outdated --update --latest --minimum-dependency-age 0 @liquen/liquen`, then `liquen
update`, or with a newer Deno.

### What a person mounts or stands in is shown whole (2026-12-24) — LANDED

Decided with the user: the covers a bubble laid over the org's `.env`, under a stand that holds
the org's folder, and over the vault's key file (`deployment.vaultKey`), wherever a folder in
view held it, are removed. The reason: a file that exists in a folder a person mounts or stands
in, and is not there for the agent, is a surprise. Who does not want to share a secret should
think twice about what they mount.

What went with them: the check of every cover at every call, the watch on the key files'
folders, and the bubble ended, its jobs with it, when a cover was gone. That end could also
take a bubble from under a call as it entered, which was answered "exited with code 1" with
nothing of it run. Nothing of liquen's ends a bubble now while calls enter it: a stop and an
agent's removal come after its calls. The agent can still end its own (`pkill sleep` takes the
holder): the call that did it is answered 137, and the next one, 120 of 120 by hand, runs in a
new bubble.

What stays:

- **A folder nobody mounted or stands in is not shown**, and a package checkout shows what its
  tools run on alone.
- **`data/` keeps its classification under a stand**: it is the harness's own store, not a
  person's file.
- **The boot names a vault key in a folder every bubble shows**, now with what that means:
  every agent can read it there.

It is said where a person decides: the comment on `mounts`, and the help of `liquen cli` and
`liquen repl`, whose folder the shell stands in. `cd <org> && liquen repl` stands it in the
org's own, so its `.env` is in the agent's view.

A bubble's identity is a hash of its whole view and network, and a bubble 0.1.86 opened hashes
otherwise, so one with a cover in it is never adopted: it ends at the start if nothing runs in
it, else at the next stop or start once its job is over.

Tests: a mount and a stand show their key files and the org's `.env`, at each place they are
seen; one replaced by a rename is read at once, and the bubble's job runs on; a stand makes no
`.env` where there is none. By hand, three bubbles left by 0.1.86, two with jobs and one with
none: the new harness ended the idle one, opened its own beside the others, and ended all at its
close; and 0.1.86 did the same with bubbles this one left.

### A bubble shows what is declared, whoever is attached (2026-12-27) — LANDED

Decided with the user: a bubble shows the agent's own folder, `shared/`, `system/`, and what
`deployment.mounts` declares. The folder `liquen repl` or `liquen cli` attached from used to add
itself, writable, to a second and wider bubble, with the org's `data/` emptied and laid again
where the folder held it: a view nobody had declared, one per place. The simpler rule covers it,
and a folder an agent should work in is an entry of `mounts`.

What went: the wider view, the bubble per place, the empty layer over `data/`, and the attached
folder on the shell's PATH. An agent has one bubble, and its record is named by its view alone.

- **Where the shell stands.** The attach still names its folder. Where the view holds it, by its
  real path, the shell stands there as the view shows it, read-only where the mount is; elsewhere
  it stands in the agent's own folder.
- **A mount is held to the org's folder by where its links lead** too, at every opening of a
  bubble: a link to the org's folder passed as an entry before. Main does not start on one.
- **With no sandbox**, as a user of the agent's own and through a gateway, nothing changed.

A bubble the release before left is adopted when its view is the one this harness would open; a
wider one is another view, which ends at the start if nothing runs in it, else at the next stop,
or start, once its job is over.

Open: the org's own command hands over to `deno task` in the org's folder, so what `liquen repl`
and `liquen cli` name as their folder is the org's, wherever the person ran them. In a bubble the
shell then stands in the agent's own folder; bare, in the org's. Whether an attach names a folder
at all is to be decided. *Decided the same day: it names none (below).*

Tests: a stand in each declared place, a link into a mount and one out of it, a place inside
`data/` that is not the agent's, and the org's folder; a read-only mount stays so; one bubble for
all of them; a mount that is a link to the org's folder is refused.

### Nothing a bubble shows holds the org's folder (2026-12-27) — LANDED

The check on `deployment.mounts` covered what the org declares, and a bubble shows more: `/usr`,
`/etc`, `/opt`, the deno that runs liquen and its module cache, a checkout's code. An org kept
under one of them, `/opt/acme` say, was in every bubble whole, the vault with it. One check over
everything a bubble shows, by real path, takes the place of the one on mounts (`outsideOrg`). It
looks at the org's folder and at `data/` where that is a link to another disk: the folder was read
off `data/`'s real path, so with a link there a mount of the org's own folder passed. The boot's
word on a vault key every bubble shows goes by real path too.

`liquen start` makes it before it raises anything. Main alone refused before, and with an edge
that could listen the run went on without a mind. A bubble makes it again at every opening.

**What stops starting:** an org with `sandbox: bwrap` whose folder is under `/usr`, `/etc` or
`/opt`, or whose folder holds the deno that runs it or its module cache, as one whose user has the
org's folder for a home does. The first moves; the second moves too, or keeps deno and its cache
(`DENO_DIR`) elsewhere. With no sandbox nothing changed.

The check goes by path, so it does not see a second name of the org's folder: a bind mount of it
elsewhere, named in `deployment.mounts`, is shown.

### A mount shows what its entry says, in any order and after a restart (2026-12-27) — LANDED

- **A bubble is adopted only over the folders it was laid on.** Its identity held the inodes of the
  files it binds, not of the folders, so after a restart a link that led elsewhere, a folder cloned
  again or one made since still showed the old thing, or nothing. Every source's inode counts now.
- **Entries are laid a folder before what lies in it.** `["/a/b", "/a:rw"]` made `/a/b` writable,
  and `["/a/b:rw", "/a"]` lost its `:rw`.
- **An entry that is a link in a folder the bubble shows**, or lies past one there, is refused with
  what to name instead, by `liquen start` too. Main stopped on bubblewrap's own "Can't mount on
  symlink destination". Laying the entry where the link leads was tried and dropped: with the outer
  entry itself a link the inner one lost its `:rw`, and a link through a second link led nowhere in
  the view. A relative link on the way to an entry (`/a/current/sub`) worked, and is refused with
  the rest: the rule is one.

The first start on this release adopts no bubble the release before left, since each one's identity
changed: one with nothing running in it ends, and one with a job stays until the job is over.

### A shell starts in the agent's own folder, on every plane (2026-12-27) — LANDED

Decided with the user. A coding agent installed once makes a project of any folder it is started
in; a liquen installation is itself the project, so running it from another folder takes `--dir`,
and its sessions open in the agent's folder. There is no start folder in the protocol.

What went: `cwd` from the door's `tail`, with the rule on which places the agent's own socket could
name; `stand` from the door, the shell, the gateway and main; `Bubble.place`; and the recovery of a
shell whose folder was gone, which nothing could put there any more. An older client's `cwd` is
ignored.

**What changes with no sandbox:** `liquen repl` and `liquen cli` used to start the agent's shell in
the folder they ran from, or, through the org's own command, in the org's. It starts in the agent's
now, and a relative path in a message is from there: another folder is named by its path.

What is left of a moving cwd is the sticky one, off since 2026-10-09 (`STICKY_CWD`): the job's
`.cwd` file, `ExecPlane.cwd` and the files port's `cwd` serve it alone. Turned on, it needs the
recovery back.

### Each socket of a door has one voice (2026-12-27) — LANDED

The agent's own socket took every verb, `permission_response`, `message`, `control` and `tail`
among them, so a script an agent ran could answer the card its own call had raised, or speak as its
principal, inside a bubble too: the socket is in the folder a bubble shows. Decided with the user:
one voice to a socket. Who uses each verb was read off the code, and none is used by both:

| Socket | Verbs | Who asks them |
| --- | --- | --- |
| the agent's own | `call` | its scripts (script.ts) |
| | `object` | `aread` (bin/afs.ts) |
| | `secret` | `liquen-sign` (bin/sign.ts) |
| the principal's | `message`, `permission_response`, `control` | `liquen repl`, `liquen cli` |
| | `tail` | those two and `liquen log tail` |

A verb sent to the other's socket is refused before the rest of the request is read. An attach
dials the principal's socket alone, and the three commands say, from an agent's shell, that they
are for a person.

What else writes an answer to a card, read and not tested: the mirror, for a line whose writer
steers the agent; `cancel`, always a no; and the tick's lapse, always a no. None goes through the
agent's socket.

**What stops working:** `liquen cli`, `liquen repl` and `liquen log tail` from an agent's shell,
against its own org or another. And against a main of 0.1.85 or older, which serves no socket for
the principal: it answers after a restart.

With no sandbox an agent runs as the user and reaches the principal's socket as the user does, so
there the line is a convention. The docs say so.

### Everything Telegram's session says is tried again, as a publish is (2026-12-23) — LANDED

matias asked for one treatment of all that the bridges send. In the Telegram connector only
the publish was tried until it landed; what comes before it had one try, and the session
does not say a thing twice. A log away for a moment lost the message, the delete or the
reactions being mapped then, a file that failed to download was named and never fetched, and
a gap that met a flood wait was never read.

- **One retry for every step** (`connect/telegram/again.ts`): the account's row, the sender's
  classification, where a delete's message sits, the reactions against the log, a file, a
  gap's history, the import, the session's state on the row.
- **What ends it.** A log that is away is waited for however long. Telegram's flood wait is
  waited as long as it says, and its refusal is final at once. A step that keeps failing
  with the log there is dropped after 5 minutes (an hour for a chat's import), since the
  account's other events wait behind it; a file dropped so leaves its line, saying so.
- **Reactions** are read in the client, off the order of the rest, so a set a newer one
  overtook is dropped.
- **What arrives while the account opens** waits for the ingest. One event of it that failed
  took the ones behind it along; now it is said and they go on, as after the opening.

Open:

- The connector holds what waits in memory: a restart while the log is away loses it, a
  message's as well.
- None of it has met a live account.

### Telegram runs on a bridge, and shares WhatsApp's connector (2026-12-27) — BUILT, its bridge tried on an account

matias asked for open-bsp-gotd as liquen's local Telegram, the way open-bsp-whatsmeow is its
local WhatsApp, and for one treatment of both: what one channel gets, the other gets. The two
bridges serve one contract (2.1), so the connector is one, `src/connect/bridge/`, and a
service's folder keeps its door and its `KIND`. The map of it is CONNECTORS §3, and what is
Telegram's own is §10. The in-process client went, with mtcute out of `deno.json`.

What the move settled:

- **The bridge holds the queue.** It keeps what a session said until liquen takes it, in
  order, across a restart of either. So the retries of the entry above went with the client,
  and what they left open went too: nothing waits in liquen's memory. A page is taken or it is
  not, and the bridge hands it over again. The only reads tried again here are the two nobody
  repeats for liquen: a stream that is asked for, and the history after a sign-in.
- **One way in.** A page posted and a page asked for are the same page (`take`), so there is
  no upload route for files and no second address for a session's words. The files are fetched
  from the bridge before their line lands.
- **A send goes out once.** Every call carries an `Idempotency-Key` made of the row's id. A
  WhatsApp send whose answer was lost was offered again with nothing to tell it by, and could
  go out twice. One whose outcome nobody knows, a 504 or an answer that was lost, goes on the
  sweeper's ladder like any 5xx, and its key settles it: the last offer comes at about 17
  hours and a bridge keeps a key for 24. The row keeps when that happened
  (`unconfirmed_at`), so one still unknown at the end is told `not confirmed`, never `not
  delivered`, whatever the later tries met.
- **What acts on a message the log does not hold** needed no code: the log already lands a
  line that names an id it has not seen, and lets go of a stamp with no row.
- **The sign-in is one**, steps and all, and judges the account before anything of the
  account is written. A session's word used to carry the agent it was paired for and write it
  on the row, so an account refused to one agent could still change hands.
- **A removal ends the session on WhatsApp too.**

**On upgrading, every WhatsApp number and Telegram account is signed in again**, once:
`liquen connect whatsapp` and `liquen connect telegram`, as at first. A row signed in before
names no session on its bridge, and a row that names none is `signed_out`: the owner's agent
is told, and `liquen status` lists it. The row, its conversations and their history stay. It is
done soon after upgrading: what an account hears until then is not in the log, and comes with
the sign-in's history, which wakes nobody and reaches back to the last line heard, within
`historyDays`. 0.1.88 had no Telegram bridge of its own, so an org that uses Telegram goes from
0.1.87 to 0.1.89 or later.

**On WhatsApp, the restart into this version waits for a quiet moment.** The bridge 0.1.87
runs, v0.2.1, holds what WhatsApp had queued for the number in memory for up to 90 seconds
after it connects, and a stop in that time loses it. So liquen is restarted once WhatsApp has
stood `connected` in `liquen status` for a couple of minutes, not right after a start or after
the network was away. liquen cannot wait for it by itself: it is 0.1.87 that stops the old
bridge. The new one keeps that queue in its store, and no later restart needs the wait.

On WhatsApp the bridge takes the number's new session in the old one's place and logs the old
device out, so the phone lists one (read in the code of v0.5.0, not run). When WhatsApp is not
reached within 30 seconds, the bridge writes the old device down and logs it out at its next
start. Only one whose keys could not be opened is taken out of the phone's list by hand. Until
the sign-in the old session goes on hearing, and what it posts in the older contract is
refused, which the run log says (`Receiver refused batch …, dropping it`).

On Telegram the address is the user id as it was. The old session, the one liquen held
itself, is nobody's from here on and still open: its login stays in the vault and in
`data/telegram`, and it works until its owner ends it on the phone (Settings → Devices).
Message ids are the bridge's from then on (`telegram:tgd.…`), so an edit or
a reaction to an older line does not find it, and a line around the sign-in can be there
twice. A forum's topics are one conversation, since the
contract names none, and a supergroup is not made from here.

**Going back to 0.1.87** needs no copy of anything until the number is signed in again: its
bridge opens the store as the new one left it, and the log too. It is done with WhatsApp quiet
as well, since what the new bridge holds of a queue waits there until it is back. From the
sign-in on the old device is logged out, and going back is one more sign-in. And 0.1.87 does
not know `--others`: an account connected with it is mirrored again there, so it is
disconnected first. A Telegram account that was not signed in again is as 0.1.87 left it, and
takes up its own session; what was sent on it meanwhile is offered then.

**open-bsp-gotd was tried on one real account**, in its Saved Messages and before its release,
by itself and not through liquen: a pairing by QR with the two-step password, its stream asked
for and posted, messages sent, edited, deleted and answered, formatted text, files each way, a
restart, a sign-out, and a pairing whose code nobody scanned, which ran out by itself. Not
tried: groups, channels, chats with other people, a pairing by phone number, polls and a chat's
history.

Checked by hand with liquen, each bridge as released, the binary an org downloads, with no
network and no real account, so neither platform was reached.

open-bsp-gotd v0.1.0, started by liquen in an org made up for it: it answered its
capabilities and an empty list of sessions; a row whose session it does not hold went
`signed_out`, and a send on it failed saying so; and it ended with liquen, on a second start
too.

open-bsp-whatsmeow v0.5.0, on stores made up for it:

- **0.1.87 with v0.2.1, then this version, then back, then this version again**, on one store.
  What the old bridge still owed was in the log, the number's row went `signed_out`, its
  owner was told once, and no stop took much over a second.
- **A number signed in under the new contract**, its store written by the bridge's own code: a
  few thousand lines, posted and asked for, with the connection's process killed, the bridge
  killed and liquen stopped while they were handed over. Each was in the log once and in
  order. So were an edit, a delete, a reaction, a file with its bytes, a group's line, the
  owner's own from the phone and its read receipt.
- **With WhatsApp out of reach**, a send waits to be offered again, and a sign-in says it could
  not connect. When the phone unlinks the number, the row and its owner are told.

Open:

- No Telegram account has been signed in through liquen on this bridge, so its sign-in and the
  reading of the history after it have met only made-up ones.
- A machine that sleeps in the middle of the ladder may offer a send again past the 24 hours of
  its key. The bridge has forgotten it by then, and only the platform's own message id, made
  of the same key, tells it is the same one.
- A `gap` is said in the run log and not read back, though the bridge can be asked for a
  chat's history.
- A stop in the first five seconds after a start can take those five, where an account is asked
  for its lines: liquen's client has opened a connection it has not used yet, and the bridge's
  server waits that long before it lets go of one. Nothing is lost by it, and later stops take
  under half a second.

### `--others`: an account with the mirror off (2026-12-27) — BUILT

matias asked for a third way to connect an account, "a way to turn off the mind mirroring in
that account", on every service that mirrors. It takes the mirror off and changes nothing
else. Leaving the chat with oneself out too, as the complement of `--self`, was drawn first
and dropped by matias: it would have been an exception to it.

- **One place.** A mind surface is a row of the `aliases` view, for the mirror, the ingest,
  the visibility law, `send` and presence alike. So the mode is a mark on the account's row
  that the view reads (`extra.unmirrored`), in both stores, and no connector has a line for
  it.
- **A mode, and three names for it.** `--self` was a yes or no that every sign-in said anew,
  so signing in again without it opened the account whole. It is now `full`, `self` or
  `others`, by a flag at the door or `mode` in the `connect` tool (`self: true` before), and
  a sign-in that names none keeps the row's, for `self` as well. `--full` is the way back.
- **What was already on the chat with oneself comes into view.** The mirror's copies there are
  rows of the log like any other, and an account turned to `others` shows them to its agent
  in that conversation. They are its own words and its owner's.
- **`send` is refused toward the mind and nowhere else** (matias: "the agent has the mind
  session and the channels that mirror that mind"; the chat with oneself off the mirror is
  "any other external world conversation", the same on every channel). The mind is the
  session, and from it the agent's name and its principals', and the `aliases` rows of the
  account the send lands on. Two rules went: one refused any address the roster gives a
  principal, and one a send from an account to itself, so on WhatsApp and Telegram, where the
  chat with oneself has the account's address, the agent read it and could not write there. An
  agent may write to its own mailbox by the same rule.
- **The chat with oneself had been a case in three more places**, now like any other: Teams
  left it unnamed and WhatsApp did unless the address book held the owner's own number (it is
  named by who is in it, as on Telegram and Slack), and an answer into a mail thread with
  oneself failed with nobody to write to.

### A row that comes late is given all the same (2026-12-27) — FIXED

A tail's cursor also stood on the last row it had delivered, so whatever came into reach under
that row was passed for good. Three rows did:

- a line whose room opens to the agent just after it lands, when a line of another room was
  delivered in between: the agent read it at its next wake, or the clock's;
- of two rows two processes mint in one millisecond, the lower id, when it lands second;
- a move (`updates`) stamped before one already delivered and written after it: its writer had
  waited for the write lock, or the clock's beat it belongs to had taken long. A send offered
  again that way waited for a restart.

One rule holds for every subscriber and both streams now (`placeIn`), on both stores: a tail
remembers what it gave in the last five seconds, and each poll looks at those five seconds
again for what it did not. The five seconds are counted from when that look began, so a loop
that stood still or a listener slow over one row takes nothing from them. Each row is given
once. A write's own ring looks only past the last look, so an import costs each row once.

And a row is stamped when it is written, once the write lock is held, whoever writes it: a
publish, a delivery, the sweep, a withdrawal, what an account no longer takes. So the stream's
order is the order of the writes, however long one waited.

Ten tails of one process while it writes 10,000 rows at once take 19% of a core in the two
seconds after, 7% in the next five and about 1% at rest, where they took 1% throughout: the
price of a burst is remembering it. The import itself took 3.7 s, against 3.2.

Open:

- **A line hidden from a turn is counted as read by it.** A turn reads its window between the
  line's landing and its room's opening, and holds a later line of another room. A wake's news
  is what lies past the last row that turn held, so the hidden line is none: it is drawn in
  the next window, among lines already answered, and wakes nobody by itself. It takes no
  special turn. The principal's, an alarm's or a tool's starts at once; and the wait for a
  burst runs from the burst's first line, so an ordinary line near its end has less than the
  five seconds. Any later step of a turn does it too. With no line after the hidden one, the
  line is news and is answered.

  How it closes, as a change of its own: the step's first row records, beside `consumed`, the
  rows it held from the five seconds before it, the tail's own rule applied to a turn; a line
  from those seconds that is not among them reached the agent after that turn. The renderer
  draws such a line after the turn, as it does one that lands while a turn runs
  (`afterTurns`): in its own place it would stand under the turn's thinking, whose signature
  covers a request without it, and read as answered. The news (`newsOf`) and the checkpoint
  (`deferredInput`) go by the same rule, in one function. The list is bounded, since a history
  that lands in those seconds is thousands of rows: only what could be news is on it.
- A script's call through its door takes its id as it starts. One that runs for over five
  seconds, with another row landing meanwhile, is never given to a console as a call, only its
  result is.
- A writer whose clock is behind the reader's by more than the five seconds is passed over, on
  a store two machines share.
- What lands in the five seconds before a subscription starts, and comes into reach after, is
  not given to it. Each agent looks at its whole window as it comes up.

### What a client leaves at the proxy, the proxy leaves (2026-12-27) — FIXED

- **A request outlived its client.** Decrypted or plain, a request the proxy had passed on
  stayed open until its origin answered, for as long as the origin took, though the client
  that asked was gone. Its leaving ends it now. A client that left half way through an answer
  already did. So a script that posts and leaves without waiting may never have its request
  made: one that wants it made reads the answer.
- **A client could stay for ever and ask nothing.** A connection with no request under way for
  a minute is closed: one that sent no byte, half a CONNECT, a CONNECT and no more, half a
  handshake or half a head, and one whose last answer is out. One that never said what it
  wanted is told so, `408`. A request its origin takes long over, a tunnel bridged blind and
  an upgrade are under way for as long as they are open.
- **A request nobody answered was in no audit**, though its token may have gone out: the line
  was written with the answer. It is written as `499` when the client left, which may have been
  before its origin was dialed, and `502` when the origin failed.
- **A request the site had served could read as failed.** With the SQLite file locked for over
  five seconds, writing its audit line threw at the proxy, which answered `502`, and a client
  that takes that at its word asks twice. What the audit cannot write is said in the log now,
  and the answer goes through. The meter of the model's calls, written the same way, is the
  same. The wait for the lock is still main's.

A tunnel bridged blind already ended whole when either side did, whatever its comment said:
closing one direction of a connection closes both in the runtime. So a client that stops
sending and waits for the answer gets none, there or over plain HTTP, before and now. The code
says so (RFC 9110 §9.3.6), and is shorter for it.

By hand, before and after, an origin that takes the request and never answers: its connection
stood open for the 15 seconds watched, and ends within 10 ms, in a tunnel and in plain HTTP,
whether the client closes or resets.

### What a bridge of contract 2.1 says, and liquen passed over (2026-12-27) — FIXED

open-bsp-gotd ran with liquen for the first time, over a Telegram made up on the same machine,
its stream asked for and posted. It showed what reading its contract had not. Each is mended
in the shared connector, so both services have it:

- **A chat read marked its last line alone.** Telegram says how far a chat was read, once, and
  not each message (`up_to`). The stamp now goes on every line before that one, of the side
  that was read, back to where the last receipt reached. It follows the log's order, so a line
  offered again and sent late can take the stamp of a receipt it was not part of, or wait for
  the next.
- **A file changed by an edit was dropped**, so the old one stood under the new words. The
  edit's line carries it, fetched like any other, and a bot's new choices with it. The window
  drew an edit's words alone, whatever it carried; it is drawn as any message is now, so an
  edit on Slack or Teams, which says the whole message again, shows the files it still has.
- **An account could stand without its name.** It was asked for right after the pairing, when
  the session is often still connecting and cannot say, and not again. It is asked once the
  row stands, and again when the session says it is connected. The sign-in's note may still
  give the address alone.

### A bridge is asked only for what it serves (2026-12-27) — FIXED

A server of the contract that declared no history to read and nobody to tell of was asked for
both all the same. A sign-in owed the history wherever the pairing brought none, so the list
of chats was asked for every minute, refused with a 501 each time and never let go. Each
stranger who wrote had their profile asked for, three seconds apart, with their address in the
run log. The contract says it plainly: a key that is missing means unsupported.

Every call that some bridge may not take names the capability it needs now, and `ask` makes no
call whose capability the bridge does not declare. The calls are the people, the list of chats,
the history, the members, the ways into a room, a pairing's steps and its delivery, the filter,
the files and the sends. The history a pairing asks for (`history_since`, `no_history`) goes
only to a bridge that brings one. The run log names no person or chat for a profile or a
history that failed. The dispatcher's own lines (`sent →`, `FAILED →`) name the chat as they
always did.

### A sign-in's history is owed until it is in (2026-12-27) — FIXED

Two ways lost lines for good, both found in review. A second sign-in wrote what was owed anew,
from the last line heard, so whatever the first one's reading had not reached was forgotten as
soon as one live line had come. And a session that ended half way through refused every chat
left, each was passed over as if the platform had refused that chat, and the history was
marked as read.

- **What is owed is only ever extended.** A sign-in that finds some of it owed keeps its start.
  The mark says up to where it was read (`read`), which a reading writes in a field of its own,
  so one that ends behind a new sign-in does not take that one's away.
- **Only a chat's own refusal passes a chat over** (`ChatRefused`: `unknown_chat`,
  `unknown_peer`, `refused`). Anything else that is final ends the reading, which starts again
  within a minute while the account is signed in.
- **On WhatsApp it stays owed.** Its pairing brings the history by itself and no word says when
  all of it is in, so each pairing asks from where the first one owed began. The cost is
  bringing again what the log holds, which merges by its id, at a sign-in and no other time.
- **A line said while the account was signing in woke nobody**, since a history brought it. The
  row keeps when the pairing was opened, and a line from then until the row stood is taken as
  a live one, its file with it, unless the log holds it already. Ending the history at the
  opening instead would have lost the lines said before the login, where Telegram's live
  stream begins.

Open: a WhatsApp number signed in again has a live row while its pairing goes on, so a history
its phone hands over in the second or two before the sign-in lands reads the old mark, and a
line said during the pairing is history there.

### A sign-in leaves an account connected as it was asked, or not at all (2026-12-27) — FIXED

- **An account connected with `--self` was heard whole for a moment.** Its rule was written once
  the account was in, and until then the bridge took in every chat. The pairing names it now
  (`filter`), which holds from the first line. A sign-in that says no mode names no rule, since
  which account comes in is a guess then: the bridge keeps the one the account had, and the
  landing writes what the row says.
- **A sign-in that failed on its way in left a live session nobody owned**, unfiltered. Whatever
  ends one that is not a landing goes through `dropped` now, at a page and at a terminal: a
  refusal, a failure while it lands, a judge that could not be asked. It ends the session, or
  leaves it to the connection that stands on it with the rule that row says.
- **An account connected again after its removal took the mode of the removed row**, though it
  was another agent's. A removed row says nothing of how an account is connected.

Open: a pairing cannot be called off by the contract. A person who answers one while main is
down, after the time their sign-in had, leaves a session nobody lands: with main up, the
sign-in goes on until its pairing ends, and the late account is refused and its session ended.
Such a session hears the account and hands over nothing until the account is signed in, which
takes it up.

### An owner is told of a sign-out, once (2026-12-27) — FIXED

The row moved to `signed_out` before its owner was told, on every service. When the telling
failed, the next look found the row where it should be and said nothing, so nobody heard. And a
bridge's page with a sign-out and the sign-in after it, handed over twice, told it twice. The
line is written first now, and carries an id made of the sign-out: the bridge's own id of the
word, or the connection that ended (`connected_at`). Whatever finds it again writes the same
line.

### The mirror knows its own words in any platform's marks (2026-12-27) — FIXED

A copy whose post went out and whose answer was lost is known by its words when it comes
back, so that the mind does not hear itself as its owner. The words were compared as written,
and a platform hands them back in marks of its own: `*two*` as `_two_`, a link as its text and
address, a heading as bold. So the agent woke on them. They are compared by letters, digits
and emoji now. And a copy that had waited more than a minute for its bridge was not looked at,
since its age was counted from when it was written; it counts from the post.

The id would settle it without comparing words, and cannot: a bridge makes the platform's id
out of the send's key, but its answer, the one thing that says which id that is, is what was
lost.

### An account takes only what it is connected for, what waits included (2026-12-27) — FIXED

`--others` kept new copies of the mind off an account, and one that waited there from before
still went out, up to seventeen hours later. Every landing now looks at what waits on the
account (`connectAs`), with the one rule a removal uses (`Sweeper.abandon`), which asks the
connection as it stands: removed, it takes nothing; a copy goes only to a surface of the mind;
an account kept to its chat with itself takes nothing for anywhere else. What it no longer
takes fails for good, and an agent is told of its own as of any send that does not go out.

### What a bridge says is read as what it is (2026-12-27) — FIXED

Four on one side or the other of a bridge, each the same for WhatsApp and Telegram:

- A member is known by the phone the roster declares, and a sender's address was compared with
  it whatever it was. Telegram's addresses are ids of its own, so a stranger whose id has the
  digits of a member's phone was read as that member. Only a phone is compared now: WhatsApp's
  address, or the phone Telegram shows beside its own (`phoneOf`).
- A file's address other than `media/…` was taken as one of the store's, so a line could name
  a file of this machine. It is a file the store keeps, a link, or a placeholder.
- A send of several messages that stopped at a later one failed as if none had gone out. Its
  error says how many did. The row stays without an id: giving it the first one's would let
  that one's receipts say the whole was delivered.
- The edge read a post whole, of any size, before anybody looked at its token. It stops at 32
  MB, for every service. The token is the ingest's to check, and it does before it reads.

### What a bridge says wrong holds up nobody (2026-12-27) — FIXED

A consumer that cannot read an item takes it all the same, says the contract, posted or asked
for. liquen did for an item with no account, an entry with no id and content of a kind it does
not know. A field of another kind than the contract's was not looked at: a sender's name that
is an object, a time that is a list, a `null` among the messages. It broke where it was used,
in the mapping or in the store, which looks like the log being away. So the page was not
taken, came again, and held up its account until the window ended. Given 3,630 items with one
field wrong each, 313 were never taken.

What a bridge hands over is held to the contract where it comes in now (`shape.ts`): the text
a line is filed and compared by, and its time, which has to be one. What is not leaves by
itself, said in the run log by its ids and where it was wrong. So the two kinds of failure are
told apart by when they come: before that check it is the item's, which is let go, and after
it liquen's, which takes nothing and has the page again.

Of the 3,630, the ones still waiting name an account liquen has no row of, on a session the
bridge holds: that is a sign-in about to land, for all the ingest can tell.

### One chat, or one file, holds up nothing else (2026-12-28) — FIXED

The reading of a Telegram history knew a chat's own refusal by three codes and took any other
for the session's. A chat Telegram forbids answers a fourth, so the reading stopped there and
began again from the first chat every minute; one that always failed was waited on for ever.
The rule is the other way round now (`again.ts`): what is said of the session is named, a 401
and a rate limit, and anything else is said of the thing asked for. A chat that is refused is
passed over at once, and one that goes on failing for twenty minutes too, while its session
stands connected. A bridge that is away, or a session that is not connected, fails every chat
alike and is waited for.

A file goes by the same rule. A placeholder stands for one only when the bridge refuses it, or
has failed to hand it over for twenty minutes. A store of ours that does not take the bytes and
a token the bridge does not accept used to count, and the file was lost; the item waits now.

And the bridge's refusals carry a code. One with none was said by something between, a proxy
with no route for a moment, and it was read as the bridge's: its 404 signed an account out,
said nobody goes by an address, or said the bridge serves nothing, which ended a history half
read. It refuses nothing now and is tried again.

### A file's type is its sender's word, and may be none (2026-12-28) — FIXED

Whoever sends a document writes its type, and the bridge answers the file with it as the
`Content-Type`. A control character there makes the runtime's `fetch` fail, which looked like a
bridge that is away: one such document held up its account for twenty minutes, on WhatsApp and
on Telegram, posted or asked for. That failure is told apart now (`Unreadable`): the bridge did
answer, and will answer the same again, so the message is in the log at once with a placeholder
for its file, and the lines behind it follow.

A type in other odd characters came through and went on into headers of liquen's own. An S3
store refused the file, for ever, and a mail that forwarded it carried whatever lines the type
held. What is no type (RFC 6838) is no label now, on every channel: the file is what its bytes
or its name say (`mimeFor`).

Tried with the released open-bsp-whatsmeow, posted and asked for, before the fix and after it.
On Telegram a test stands for its bridge, on the same code. A bridge that answered with a clean
type would let the first file through too.

### A sign-in asks for no more history than `historyDays` (2026-12-28) — FIXED

What an earlier sign-in left owed was asked for from where it began, however long ago, and on
WhatsApp it stays owed: a year later a sign-in asked for 425 days, with `historyDays` at 7 too.
The floor holds for what is owed as for the rest. And an account that was removed is owed
nothing: signed in again, its history starts at the last line heard, as any does.

### The mirror takes back only what it sent (2026-12-28) — FIXED

Three more on the words that tell a copy whose answer was lost (2026-12-27):

- **A copy with a file was not known.** The words of a message with a file are its caption, and
  only a line's text was read. They are read wherever they ride.
- **A line with no words matched any copy with none**, so an owner's voice note could be taken
  for one, and the agent never saw it. A line with no words is nobody's echo. And only a copy
  that was taken to the wire (`posting_at`) can come back from it.
- **An org's own connector that takes the words `raw`** shows its copies with no tag before
  them, so an owner who says the same in other marks was taken for the copy. There the words
  are compared as they are.

A copy with several files goes out as a message for each, and each is known by its tag ("A row
is one message of the platform", below).

### A send is judged by the room it lands in, whatever address is typed (2026-12-28) — FIXED

A person goes by several addresses on some platforms, and the log holds one. `send` was judged
by the one typed. So toward a chat of the agent's own mind it was refused by the chat's address
and asked for approval by a phone or an @username on Telegram, or by a user id on Slack. The
rules an org writes for one conversation and the check that it was read had the same hole.

The platform is asked now (`RoomsPort.direct`), before anything is judged and without opening
a room: the bridges resolve the person, and Slack answers the DM a user id has. Teams, mail,
GitHub and an org's own connectors keep no such leg, since the address typed is the one their
lines are filed under. One effect is seen: the card of a first message to `@somebody` on
Telegram names the person and their id, not the @username.

### Text that Postgres does not take (2026-12-28) — FIXED

A text cut inside an emoji, which a formatting span or a platform's own cut can do, is half a
character. Postgres refuses it, so the page it came in was handed over for ever and held up the
account; SQLite took it. A NUL character does the same. Both stores scrub what is written now
(`scrub`), keys included: the half and the NUL each become `U+FFFD`.

### The edge bounds every request (2026-12-28) — FIXED

What is posted to an artifact's server was the one body with no bound. It stops at the same 32
MB, so a larger upload to one is answered a 413.

### An upload keeps its connection until it is in (2026-12-28) — FIXED

An origin may answer before it has read all of a request, with a 413, and the client goes on
sending. The minute a connection may stand with nothing under way was counted from the answer,
so an upload that went on for longer was cut and its client never read why. A request is under
way until its body is in and its answer is out, whichever comes last.

### A send's stamp waits for the lock as a publish does (2026-12-28) — FIXED

With the SQLite file locked for over five seconds, by an import of another process, the word
that a send went out was refused after the send had gone out. The row was marked failed, the
sweep offered it again, and it could go out twice; the refusal also ended the dispatcher. A
stamp takes the lock as a publish does now (`writing`), with the second wait that one had.

Open: a lock held for longer than both waits, about ten seconds, still loses the stamp. A bridge
knows the send by its key and does not repeat it; a service that takes no key may.

### An account that comes in late is let go (2026-12-28) — FIXED

A sign-in that ran out of time was abandoned with its pairing still open, so a person who
answered then left a session nobody owned. The sign-in goes on until its pairing ends; the
judge refuses what comes in late, and its session is ended like any that is refused.

Open: a write that fails right after the account's row is written tells the person that the
sign-in was refused, while the row stands connected. It is connected, and `liquen status` says
so.

### A look back that fails is made again (2026-12-28) — FIXED

A tail looks back over five seconds for rows that came late (2026-12-27), and what is behind
them is settled. When that look failed, on a locked store, the next row's own ring could settle
those seconds without having looked at them, and a late row in them was never given. A ring's
look settles nothing.

### Only a stranger's first line waits for who they are (2026-12-28) — FIXED

A direct chat's first line waits up to four seconds for what its writer says of themselves.
Where that could not be read, every line of theirs waited, and the account's other lines behind
it. The trial with WhatsApp out of reach (2026-12-27, above) showed it: a line every three
seconds, where 400 come in one now. The first waits, the rest go as they come, and the text
rides the first that comes once it is known.

### A chat or a file is let go only for a failure of its own (2026-12-28) — FIXED

What is let go is gone: the bridge drops a file once its line is taken, and nobody reads a chat
again that was passed over. And the twenty minutes of failing (above) counted more than the
thing's own failures:

- **A file's never asked for the session.** With the platform's line down for that long, the
  line landed with a placeholder.
- **They ran on the clock.** One failure, a machine asleep for twenty minutes and one failure
  on waking let a file go.
- **A chat's asked for the session once, at the end**, so a line that came and went lost it.
- **Telegram in trouble fails every chat while the session stands connected.** An hour of it
  lost the chats one by one, and the history was marked read.

One rule holds for both now (`askFor`). A failure counts only when it can be the thing's own,
asked at each: the session is connected and, for a chat, the platform answers for another one.
Any other starts the count again, and so does a time in which nobody asked. So a platform in
trouble loses no chat, however long it lasts. An account with no other chat that can be read
goes on asking for the one that fails. A refusal of another does not count as the platform's
answer, since a bridge gives some by itself: a chat the account was put out of is in
Telegram's list, and the bridge refuses it without asking.

A file has no other to be told by, and holds the lines behind it, so a platform that fails for
twenty minutes with the session connected still leaves a placeholder. Each file has twenty
minutes of its own, and they are asked for one after another. So with the platform failing, an
album can hold the account for as long as that lasts, and still lose a file every twenty
minutes.

A page of history is waited for three minutes, where it was thirty seconds: the bridge gives
Telegram one, and then asks once more over a new line. A stop does not wait for it.

What a failure is of is the bridge's word since 2027-01-01 (below).

### A rule for one chat is not missed while the platform cannot be asked (2026-12-28) — FIXED

A send to an address the log has no line under is judged by the room the platform says it is
(above). When it could not be asked, the address stood as typed. An org that denies one chat
and allows the rest had its rule passed over then, and the send was queued to that chat. What
the rules allow is asked of the principal in that case, on every channel. A verdict given
there for that room alone (`/y conv`, `/n conv`) is not written, since nobody can name the
room, and the answer says so.

Each wire says apart what it answered from what it could not be asked: a person with no room
there, or an address that is nobody's, a group's or a channel's, stands as typed as before. On
Slack a grant with no scope for the question could not ask it, so its principal is asked.

### A sign-in outlasts a moment in which its bridge says nothing (2026-12-28) — FIXED

A sign-in asks its bridge once a second how the pairing stands, and one failed answer ended it:
a single 502 of a proxy in front of the bridge told the person they were not signed in, with the
proxy's page for a reason. The pairing was open still, so whoever then typed the code left a
session nobody owned. The rule is the one every read of a bridge has (`refused`): a refusal
ends it, and anything else is asked again, for a minute from the first failure since the last
answer. A WhatsApp sign-in taken up after a restart asked once by itself before that, often
of a bridge still on its way up, and goes by the same rule now.

Open, on Telegram alone: the code or the password given back is sent once, and its answer can be
lost with the account in. The page asks for the number again, and the terminal's command ends,
to be run again. The next sign-in lands the account in the same session's place, and only
someone who stops there leaves such a session. In `follow`, an answer that is neither a refusal
(`refused`) nor of the session (`ofSession`) can set the pairing back to `pending`, so the next
poll asks the bridge whether the code was taken.

### A row is one message of the platform (2026-12-28) — FIXED

A send with three files was one row and three messages. The row held the first one's id, and
the other two came back as strangers with the account's name on them. In the owner's chat with
the agent they were read as the owner's lines, so the agent woke to its own second file as
something it was sent. In anybody else's chat they took the floor from the agent, as a line the
owner types does. A bridge that hands back what its own session sent does it every time, and
Telegram's does. Where nothing comes back, as on WhatsApp, a reply to the second file found no
message and its receipts landed nowhere.

What was considered and left: a row written for each later message as it is answered. It leaves
the time between the post and the answer uncovered, which is when most echoes land, and gives
the log two ways to write a send.

The rule is one: a message on the platform is one row, one key and one answer.

- **The connector says how many messages a send makes** (`messagesOf`, handed to core as
  `XiPorts.messages`): on a bridge each file, a pin, and the contact cards, together or one
  each. `send` and the mirror write a row for each: the mirror all of a copy's at once, `send`
  one at a time, so its first may go out before its next is written. If the process dies
  between two, only the files already written go out, and the agent reads the call as
  `orphaned by a crashed turn`. Slack and mail take several files in one message and hand core
  nothing, so there a send stays one row.
- **They go out in their order.** The dispatcher holds a row whose elder of the same send has
  failed and is to be offered again: it fails with it, on the same ladder, and goes once the
  elder is out or given up. So a second file never passes a first that is slow.
- **A send is approved once.** The gate judges the call, before any row is written: three files
  are one card, and a refusal writes none.
- **Each file of a copy opens with the tag**, one with no words too. It says whose the file is,
  and it is what tells an echo whose answer was lost.
- **A line waits for a post that began before it, and no other.** With a row for each file, one
  of them is on its way for as long as the send lasts, and an owner's line would have waited
  for all of them. An append is dated by its id.
- **What did not go out is named.** An update on a send that carried more than words says which
  message it is about, by its handle and what it holds. So when a first file fails the agent
  reads that its words stayed too.
- **"Not confirmed" says what is true on every platform**: the message may have gone out and the
  log may not show it, so the agent is told to ask its principal or look at the phone.

A row that holds several messages, written before this and still waiting, is refused and not
split, since its one id could name only the first. The agent that sent it is told to send it
again. A mirror's copy is dropped, its line being in the mind, and the run log names the line
and the chat.

Known limits, read in the code and not tested:

- On WhatsApp the words sent with a voice note or a sticker go nowhere, and nobody is told: the
  platform has no caption for either. The bridge's next version says in its answer that they
  were left out (`left_out`), and liquen can tell the agent then.
- In the owner's own chat, a file that takes over a minute to upload, and whose echo arrives
  before its answer, is read as the owner's: a post is looked for up to a minute back
  (`CLAIM_MS`). One file is enough for it.

### A slow line gets its bridge (2026-12-28) — FIXED

The download of a bridge had five minutes for all of it. A line that needed more lost what had
come, the connection's process ended on a fault, and its next start began from the first byte:
for ever, with nothing in the run log but the fault. Tried on a line made that slow, WhatsApp's
bridge and Telegram's were each cut with nearly nine tenths in.

What is bounded now is the silence: sixty seconds without a byte, connecting included, and the
download is given up. However long it takes, a line that goes on gets the bridge. The run log
says when a download starts, so a connection that is not up yet says why.

Open:

- A sign-in waits two minutes for the connection to come up, and says nothing listens there when
  a download takes longer. It goes on meanwhile, and the sign-in works once it is done.
- A download that is cut starts from the first byte again.

### What the weather stopped is made again, later and later (2026-12-28) — FIXED

An account reached its spending cap at noon. An agent whose window was over budget owed a
checkpoint, which the provider refused with a 429, and it was made again about every two
minutes all afternoon. Each failure crossed to the agent's chats as a new line, near two
hundred of them in one channel.

A think that failed stood until something new arrived. A checkpoint that failed did not: the
gap after a dead turn asks for one while the window is over budget, and the clock looks every
minute. A checkpoint's failure also crossed every time, since only a think's error said that a
call had failed (`failed`), which is what the mirror tells once by.

One rule for every call now. One the weather stopped is made again after as long as the calls
have been failing, from a minute to fifteen: some two, five, eleven and twenty-three minutes
after the first failure, then four an hour. The next step of a turn cut short (`max_tokens`,
`pause_turn`) waits the same, where it was made again at every look. Any other failure stands
as it did. The rule reads the window (`againAt`), so a restart waits the same, and the look
that follows a failure finds nothing owed: the session is idle, and a client that waits on it
is let go. A checkpoint's error carries `failed`, so the same failure crosses once.

It gives a think something it had not. A line written during an outage, to an agent nobody
wakes on a schedule, waited for the next line, or for a checkpoint owed besides: a record's
insert is a look, once the outage ended. A record cut past the turn that died on the line
stood for it, though, and then that look found nothing owed and the line got no answer. Now
the think comes before the checkpoint, and the line is answered within a quarter of an hour of
the end. The chat's words follow: "I'll keep trying on my own" where they said "I'll pick up
again with the next message".

Open:

- A named session has no clock, so what failed there waits for its next message. A start looks
  at every named session, and that look makes nothing again either, however old the failure.
- What arrives is asked at once, so a busy chat still makes a call a line during an outage, as
  the note of 2026-11-10 left open.

### A line written while the org was down reaches its agent (2026-12-28) — FIXED

A line on one of an agent's surfaces is copied into its mind by the mirror, which listened from
the moment it was up. The connectors start beside main and read back what they missed, so a line
written during a stop was often stored before the mirror listened: it stood in the log, and
the agent never had it. A line in a common room had no such gap, since a mind's first look
reads what the log owes it.

The mirror's tail opens now where the last run left off: at the newest row in a room of the
org's own, read as main starts, before it writes one. Everything a surface took in after that
row was never copied. Nothing is stored for it. An org that never ran has no such row and
starts mid-stream, at the newest row of any.

What a surface took in before that row has been copied when the run before ended as it should.
The mirror ended first at a stop, and the turns after it: an answer that came in those seconds
was a row of the org's own, so it never reached the chat, and a line that landed before it
never reached the agent. The mirror ends last now, and copies what the log holds by then.

A copy carries the time its line was written. It was stamped as it was made, so an agent read a
line from two days before as one just said.

Open:

- A process killed while it copies, at a start or while the agent writes, loses what it had not
  copied by the last row it wrote: the rest of a stop's lines, or a line that waited for a post
  in flight on its surface, up to five seconds.
- A turn that outlasts the seconds a stop gives it is cut there, as it was, and is asked again
  at the next start.
- The transcriber listens from the moment it is up, and ends first at a stop, so a voice note
  taken in outside of that gets no words.

### A look back starts at what was heard, not at what was said (2026-12-28) — FIXED

Slack and Teams keep no queue, so at a start their history is read from the newest line the
log holds of each room. A post of the org's own was such a line. An org that posted in a room
before the look back read it (a line crossing from another surface, a reminder come due) moved
the mark past what people had written there while it was down, and those lines were never read.

The mark is now the newest line the wire brought (`brought`, history.ts), the rule a sign-in's
history already had: not a send, not a copy of the mirror's, not imported history. The three
share it. A room where only the org has spoken lately is read from further back, and what the
log holds of it merges.

An account that brought no line yet, one where only the org has written, has no such mark, and
the first line a person wrote there while the org was down was never read. The gap begins then
at the org's own first line (`gapStart`): the first and not the last, since the last may be a
post this very start made, after what the person wrote.

### An account's login codes on Telegram stay out of the log (2026-12-28) — FIXED

Telegram sends an account its login codes as ordinary messages, in the chat of `777000` and of
three accounts more. open-bsp-gotd v0.1.0 passed them on like any other line, so they were in
the log, where the agent on that account read them. liquen runs v0.2.1 now, which lets nothing
of those chats out: no line, no past, no contact, and what an earlier version still owed of
them is dropped as it starts.

An org takes it by upgrading: the new bridge opens the store the old one left, and nobody signs
in again. What the log already holds of those chats stays there, old codes and all.

Checked by hand with liquen, the bridge built from the release's commit, on a made-up Telegram
with no network: an account signed in on v0.1.0, stopped with lines, a file and codes still
owed, and started on v0.2.1, posted and asked for. Every line and file came once, the codes did
not, edits, deletes and sends went on, the reading of the history was taken up where it was,
and v0.1.0 opened the store again after. The binary as released, which an org downloads, was
started on such a store too, with no Telegram to reach: it held the session it found.

### An agent reaches a gateway on its own key, and a connector connects its account (2026-12-29) — DONE

A gateway speaks a bridge's contract for accounts it holds already, each signed in there by its
owner. An org whose agents work on their members' accounts needed three things of liquen to use
one, and had none: `bridgeUrl` came with one secret for the whole org, so every agent went
under the same name; an account was signed in by a person at a terminal or a chat, though the
gateway asks nobody for anything; and a connection with a `bridgeUrl` refused to start without
that secret, even one that only pulls.

One rule covers it, both ways: an account is spoken about on its own agent's key, else on the
org's secret (`bridgeReach`). A call to the bridge says whose account it is about, by its type,
so none can be written that forgets. The ingest takes a post on that same bearer, which closes
what a shared one left open: whoever held it could write on any account of the org. An org with
one secret and no keys goes on as it was.

What followed from it:

- Nothing refuses to start for a missing secret. The call that needs a bearer and finds none
  says so, on the account it is about, and the others go on. It is a 503 and never a 401: a
  bridge drops what is refused, and a refused send has failed for good, so an org that ran
  without its secret for an hour would lose the hour. A post about an account with no live row
  is the same case, since a gateway may post before the sign-in has written whose it is.
- A post that waits is answered one fixed sentence, whatever it waits for. Nobody knows yet
  who is posting, and the reason names the bridge, the secret and the agent. The run log says
  it, once for as long as it is the same one, and quotes nothing of a post nobody vouches for.
- A page writes on the lines of the account it is about and on no other's. The store merges by
  the id alone, so a post on bo's key that named the id of a line of ana's put new words in it
  or marked it deleted. The rule is the bridges' ingest's and not the store's: a message that
  two members hear on Slack or on Teams is one row on purpose, and a bridge's ids carry their
  account, so nothing of theirs meets across two.
- The probe judges each account by its own answers. It used to take one silence for the whole
  bridge's, and a bridge that refuses one key serves the rest.
- What a bridge says it can do is kept by bearer, since it may answer two of them differently.
- A stream is no longer asked for once its session has ended: the row says `signed_out`, and
  the question was made every minute from then on.
- A row keeps the number its account was paired by (`extra.phone`). Telegram's address is a user
  id, and whoever asks for an account names its number.

`connectAccount` and `disconnectAccount` are on the connector seam. They are the sign-in and the
removal there were, with nobody asked: `connectAccount` throws where the bridge would show a
code. Left out on purpose:

- A knob for how the key is chosen, or a list of keys in the config: the vault row's name says
  whose it is, and it goes with its agent.
- The key handed to `connectAccount`. It had to be handed over again for every account whenever
  it changed, and until then the old one was spent. The connector files it once, by the name
  the seam gives (`bridgeKey`), where it files whatever else that key opens.
- The agent's name in the pairing (`agent_id`). Whose an account is stays liquen's to say, and
  open-bsp-gotd answers `flood` for minutes to a number tried again under another one.
- Changing a mode without pairing again. It would be a second way in beside the sign-in's, and
  the pairing costs a gateway nothing.

Open:

- A gateway that serves no `people` never says what an account is called, so its row and its
  note carry the address alone.

### The judge works on Google (2026-12-29) — FIXED, not run live

The decision model asks for its answer in a shape, and its prompt says nothing of JSON since
the shape does. The Google edge carried the request's effort and not the shape, so a Gemini
judge would have answered in prose: nothing read, nothing said, no light, and the same news
paid for again at every look. The shape now goes as the Interactions API takes it,
`response_format` with the JSON schema.

The answer that cannot be read had the same loop on either provider, for a cut one or a
model that ignores the shape. It is said in the run log and lights the room yellow, which the
ladder weighs as it weighs news with no light. A third state, a light with no color, would
have been a new thing for every reader of lights to know, for the same result. The words of
the answer stay out of the run log: they are about somebody's chats. A call that fails is
still made again at the next look, since it costs nothing.

Open: a call on a real Gemini, to see it answer in the shape at `low` within the cap of 1,024
tokens, which counts its thinking there.

### A room keeps its secret when its agent is gone (2026-12-30) — FIXED

An agent's steering room on a shared account is hidden from every agent by its row in
`aliases`, and that row was joined to the roster: with the agent removed the row went, and the
room, on an account every agent reads, was open to all of them, the old lines and the new,
live and in `search`. A revoked account did the same to all its rooms. The row now stays, as an
owned account's self chat already did, and the hiding holds. A room one agent left and another
took is on two rows, and the one that steers says whose it is. The law is held on both engines
by a suite of its own (`store/suite/law.ts`); until now only SQLite ran it.

The row says two things apart, for the mirror. `steers`, a column of its own at the end of the
view, is 0 on a room that steers its agent no more, and nothing written there is copied in.
`live` is 0 there too, and on a signed-out account, and decides only what is copied out. The
two were one word at first, and a line lost for it: a connector publishes a page of lines
before it says its account is back, so the first ones after a sign-out found their room not
live, and the mirror does not come back to a line.

No schema version moves. On Postgres, going back to 0.1.91 takes `DROP VIEW aliases` in the
store's schema first: it lays its views with `CREATE OR REPLACE`, which takes no column away.

### What the principal approves is what happens (2026-12-30) — FIXED

An agent is often called as the person it works for. `send` to that name went to the agent,
since the roster is asked first, while the card had looked the name up in the log alone and
showed the person's chat, with its last line. The principal said yes to one and the message
went to the other. Two resolvers answered one question, and a third, for the rules, agreed
with the send.

- `settle` (xi.ts) is the only one: it says where a `send` or a `contact` lands, for the
  rules, the card and the run. `describe.ts` no longer looks a name up; a name nobody settled
  prints as it was written.
- A name an agent and a person share is refused with the address of each. "A person" is
  somebody the name would have reached with no such agent, whose name holds every word of it
  whole: `Ana` is not Juliana, though a search for it finds both.
- What keeps a call from landing is said before anyone is asked: a new subject on a thread,
  an account that keeps no address book. They were asked and then failed. What it carries is
  still read at the run, so a file that is not there, a `re` that names no line and a send
  with nothing in it fail after the yes.
- The card carries the place (`place`), account included, and the run is held to it. The name
  is what moves, in an address book or in the log, between the ask and the yes.
- The card says the account (`account`) when the agent speaks through more than one, for a
  `send` and a `contact` alike. A person with two numbers read the same card for either, and
  said yes without knowing which one would speak.
- A `contact` is judged on the account it writes to, named by the call or not, so a rule for
  one account holds for it.

Rejected: a mark on the agent's name in the roster, or telling the agent to say which one it
means. The model does not know that two share a name until somebody looks.

### An address needs no address book (2026-12-30) — FIXED

With a bridge's address book out of reach, a first message to a number was refused: "cannot
tell who +54… is, give their address". An address says who is meant whatever a book holds.
And `search` said "no address book of yours has them" of a book that never answered, as
`send` did of an account that keeps none.

- `isAddress` (xi.ts) is the line: a phone number, or one word with an `@` in it, which is a
  mailbox, a public handle or a platform's own id. `send`, `contact` and a room's `who` go on
  with one when no book answers; a name still waits.
- An agent's name on the roster needs none either: `send` goes to the agent while a book is
  out of reach, and its card says it is one. With a `connection` named, or an agent out of
  reach (`reach: own`), the name is a person's, and waits for the book.
- One sentence (`unfound`) for all of them and for `search`: which book did not answer, or
  that nobody by the name is known, with the books named only where there is one.
- `contact` takes an address of any shape, where it took a number alone, and the account is
  one whose wire takes it: `@vero` is saved on Telegram as a number is on WhatsApp.

### An agent that reaches only what is its person's: `reach` (2026-12-30)

Every agent read every shared account, by design: an agent was a colleague. In an org whose
shared account is a Slack bot in many channels, a person's own agent then read, woke for and
could write in rooms its person is not in. The way to quiet it was a digest a day long, which
hid the noise and left the reading.

- `reach: org | own`, a setting like `mind`: on one agent, or in `shared.agents` for all.
  Nobody has to say it: `org` is what an agent had.
- The law reads it (`policy.ts`), the same text on SQLite and Postgres, so it holds for
  reading, waking, `search`, `send` and `cancel` at once and from the next event. At `own`
  the shared accounts, the public channels and the rooms between agents are closed.
- Talking between agents takes two at `org`. `send` says so before anybody is asked, and a
  name an agent out of reach shares with a person is the person's.
- A Slack channel named as the agent does not steer it. Anyone in a workspace can name a
  channel, so one called `#ana` would have had Ana's words, her agent's answers and its
  cards, and whoever wrote there could settle them. None is adopted at `own`, and one
  adopted before stops: its row in `aliases` has `steers` 0, so the mirror copies nothing in
  or out, and the channel stays hidden from the other agents, as a removed agent's does. A
  room a connector routed (`ensureRoute`) steers as before: the connector says whose it is.
- `liquen status` and `liquen agent` print it.

What an agent wrote before the setting changed stays, in its checkpoints and in its docs.

It is about conversations, and closes nothing else. The docs in `shared/` are every agent's to
read and write, and so are the org's tokens in its shell, so what an agent at `own` writes in
`shared/` is no longer its person's alone. Its instructions are what keeps it from there.

**Open:** a person with a Slack account of their own, in an org that has a bot too. Slack
records the rooms they are in on the workspace, and a line the bot also saw on the bot's
account, so their agent at `own` reads their DMs and the rooms the bot is not in, and none it
is in. Matching the two is not enough: a membership outlives the account it came from, so
the removal of an account has to end the rooms it gave.

Rejected: leaving the shared accounts out of each tool and of the wake, one check for each
door, and a mark on the account saying who reads it.

### The bridges liquen runs, brought up to date (2027-01-01)

WhatsApp's from v0.5.0 to v0.7.6 and Telegram's from v0.2.1 to v0.5.0. Nobody signs in again:
each opens the store the other left. liquen asks for contract 2.1 as before, so an org whose
`bridgeUrl` names an older bridge keeps it.

- WhatsApp's files are downloaded as liquen asks for them, where the bridge had them before it
  handed the line over. A line with a file waits for its session to be connected, and the
  lines after it wait too. The rules for a file that fails held without a change.
- Telegram's pairing can bring the history itself, sixty days of it when it is told nothing.
  liquen reads that history after the sign-in and knows when it is done, which the bridge never
  says of a pairing's, so it asks the pairing for none (`no_history`) and reads as it did. An
  account whose reading a restart cuts short goes on with it.
- Reactions in Telegram's direct chats arrive.

Rehearsed with the released binaries under liquen, offline, in an org made up for it: lines and
files the old bridges owed, pulled and posted, landed once each under the new ones, and so they
did going back and forward again. A file whose session was offline held its lines and lost
none. Each bridge took what a sign-in asks of it.

**Not checked:** a live account on either, so neither a file downloaded from WhatsApp nor a
sign-in carried to its end.

**Going back** to WhatsApp's v0.5.0 with a file nobody has read yet: the old bridge answers
`500` for it, and the lines behind it wait. Read the streams first, or give those files up with
the statement in the bridge's README.

### Three more providers: OpenAI, Architect and OpenRouter (2027-01-01)

An agent ran on Claude or on Gemini. It runs now on OpenAI too, and on two exchanges that
sell many makers' models. `provider` names it, `liquen connect ai <provider>` keeps its key.

- **Responses, and no Chat Completions.** The plan was one transport for the old API
  everybody speaks. OpenAI's Responses carries what that one lost: reasoning that can be
  replayed, and the order of words and calls inside an answer. Architect speaks it, and
  OpenRouter and DeepSeek speak Anthropic's Messages, which is render's own shape.
- **OpenRouter is not the Anthropic edge at another address.** A `mid_conv_system` block got a
  400 from every model tried, Claude among them, and `block_binding` from every one but Claude.
  A `system` message in the block's place was obeyed by the four makers tried.
- **A seal names its writer** (`transport/signed.ts`). OpenAI answers 400 to another's
  signature, and Claude on OpenRouter to OpenAI's. A session moved from OpenAI to OpenRouter
  and back went on, each request with its own provider's reasoning.
- **`phase` is worked out, not logged.** OpenAI marks each message as a remark on the way or as
  the answer, and wants the mark back. What follows a text in its message says the same, so
  the log has no field for it.
- **A broken file is the newest of its kind.** OpenAI says a file is bad and not which one.
  The ones before it were read by the requests before, so the edge names the newest, in the
  words nu reads, and nu leaves it out.
- **The tools stay in a checkpoint's prompt.** `tool_choice: none` keeps them on OpenAI and
  takes them out on Architect and on most of OpenRouter, so there a request that abstains
  offers them with no choice, as on Gemini.
- A window too big is said by each in its own words, and `compact.ts` knows the three.
- OpenAI's list prices are in `prices.ts`. The exchanges' calls have a price each, so they
  read as unpriced until the org writes its own rows.

The edge's tests run the SDK over a scripted `fetch`. Live, on `gpt-6-luna` and on DeepSeek
V4.1 Flash through OpenRouter: a tool cycle and the judge on both, an interrupt and a broken
PDF on OpenAI, and a new org whose agent worked on one, changed to the other in the same
session, and wrote its checkpoints on each.

**Open:**

- Architect's stream. Its requests were tried one by one, unstreamed, until the account ran
  out of balance: tools, notices, the shape of an answer and the ceiling hold. The streamed
  cycle (the smoke in `openai.test.ts`) and sending back reasoning that came in the clear
  have not run.
- A PDF through OpenRouter, which asks for a balance of $0.50 before it reads one.
- A checkpoint of a span with nothing open. Its instruction leaves out every empty heading, so
  `gpt-6-luna` answered with silence, twice, and the harness's own record stood in its place.
  Nothing is lost by it but two calls; a word for "nothing open" in `compaction.md` would
  save them.
- An agent moved between Google and Anthropic still sends one the other's signatures, since
  both are bare.

Rejected: a transport per provider, where two that speak one API would each carry its
translation; and keeping reasoning by the model that wrote it, which OpenAI sorts out itself.
It drops what another of its models sealed and says so, and the run log repeats it.

### A sign-in's history comes one way, WhatsApp's and Telegram's (2027-01-01)

Telegram's bridge brings the history with the pairing since v0.3.0, as WhatsApp's always did,
and liquen had a reader of its own for it. The reader is gone: both pairings name from when,
and the history comes on the stream.

- **What comes as history is history.** A line said while the account was signing in was taken
  out of it and made news, by when the pairing was opened and when the row stood. Nobody is
  woken by one now, and its file stays on the platform. The person is at their phone then, and
  the rule missed the lines of an account signed in again anyway (the open note of 2026-12-27,
  which this closes).
- **The row keeps one date**, from when the history was asked for (`extra.history.since`). It
  stays owed on both, since neither bridge says when all of it is in.
- **A Telegram account signed in again by its number is found by it.** Telegram names an
  account by an id, so the number found no row: the whole window was asked for, and a `--self`
  account was asked for history.

**On upgrading:** a Telegram account whose history liquen was still reading keeps what it has,
and the rest comes when it is signed in again. A `bridgeUrl` that names a Telegram bridge before
v0.3.0 brings no history.

**Not checked:** a live pairing under liquen, on either.

### What a model was sent is kept, and sent again (2027-01-01)

To compare two models on real work, or to teach one, a step's request is needed as it was. The
log could not give it back: the instructions change, rows move, and the roster, the accounts'
names and the anchor's lines are read live and written nowhere. So each request is kept as it
is sent, and `liquen log request` and `liquen replay` read it.

- **The request, and not a recipe for it.** Naming the version that drew it does not draw it
  again: a linked checkout has none, and an old render needs the old xi and the rows as they
  stood.
- **A rebuild keeps the instructions and the tools the step had.** What a model did is judged
  against what it was told. Only the drawing is today's.
- **It is the X of an eval.** What was right is the integration's to say: a command stamps its
  `LIQUEN_JOB` on what it changes, and that id leads to the request. liquen keeps no labels
  and does not remember which call changed what.
- **No knob, and no backfill.** Steps from before this are not kept and cannot be rebuilt.

**Measured** on copies of two orgs' logs, each step drawn again and kept in an empty store. In
one of long tool loops, 1,026 steps of 4.8 days came to 8.8 MB, where whole they are 172 MB and
the log grew 15.4 MB. In a person's, 138 steps of 3.1 days came to 1.7 MB, 23.3 MB whole, the log
7.7 MB. Keeping one takes 5 to 7 ms of main's thread.

Every think of every scenario in `integration.test.ts` is drawn again at its end and held to
what was sent, character for character. By hand, a scratch org over a local stand-in for
Anthropic's API: what the API received is what is kept, for the step, its replay and its
rebuild, and the `LIQUEN_JOB` a command printed found its request.

**Live**, an agent ran a tool on `gemini-3.5-flash` and `claude-sonnet-5` answered each step of
its turn, and the same with the two changed about, each step as it was sent and drawn again
(`deno task smoke`, `replay.test.ts`). Gemini refused Claude's step amid the tool cycle, for
want of a thought signature. It takes `skip_thought_signature_validator` in the place of one,
for calls in parallel and cycle after cycle, so a request handed to it carries that word. Its
documentation of today does not name it, and a refusal there would be the word's end.

**Not checked:** OpenAI, Architect and OpenRouter, on either side of a replay.

### Two processes re-issuing one rotating grant signed it out (2027-01-01) — FIXED

Main's egress proxy and the github connector's dispatch each hold a broker, and each
re-issued an expired grant on its own. A member's GitHub user token (eight hours, its
refresh token rotated at every use) found expired at the same moment by an agent's `gh` and
by a post under the member's name was spent twice; the second spend was refused as
`invalid_grant`, which reads as the grant's end, and the member had to sign in again. A row
read before the other process wrote did the same. Microsoft's grants rotate too, and main
alone held two brokers, the proxy's and the Teams rooms'. A re-issue is now claimed in the
vault (`reissues`) by one broker at a time across processes: under the claim the row is read
again, a caller that finds the claim held spends the holder's token, a refusal of a refresh
token that moved meanwhile uses the row's new pair, and a stopping process settles its
brokers before their vault handles close. The issuer's call times out at ten seconds, inside
the thirty-second claim. A store an earlier release made gains the table when it is opened,
on either engine, and the earlier release opens it again.

Open: the pair an issuer rotated is lost when the process dies between the answer and the
write (a SIGKILL, the supervisor's five-second grace run out, a crash), or when the call is
abandoned at its timeout after the issuer acted: the next re-issue spends a refresh token
already replaced, and the grant reads signed out. Whether GitHub then revokes the whole
grant is unknown. A process of an older release takes no claim, so a roll that runs both for
a moment can still spend one token twice; the refusal check covers this release's side
once the other's write has landed.

### Whose a file's failure is, by the bridge's word (2027-01-01)

A file that kept failing was let go after twenty minutes with its session connected, and
liquen asked the bridge how the session stood at each failure. The question was for contract
2.1, whose `503 not_connected` is both a session with no line and a call the platform failed.
From 2.2 on the second is `503 upstream`, and both bridges liquen runs say it, so the word is
enough and the question is gone (`connectedNow`). A failure counts against the file unless it
is of the session or of its bridge (`ofSession`): `not_connected`, `keys_unavailable`,
`standby`, a 401, a rate limit, an answer with no code, which is a proxy's, and a call that
reached nobody.

liquen still takes a bridge of contract 2.1. Asking for 2.2 would have refused one that hands
over no files, to which none of this matters. One that hands them over and words the platform's
failure as `not_connected` has the file waited for until it comes or is refused, and the lines
behind it wait too: a newer release of the bridge is the way out.

### A think read every message of the org for each of its rooms (2027-01-01) — FIXED

On a 183 MB log of 120,931 rows, the `<before>` lines of one think took 2.1 s of main's thread:
17 rooms, about 130 ms each, whatever a room held. A store has no statistics, so SQLite took
`events_ref` for its `type` and walked every message there is, where the room had an index of
its own.

- **The room's index carries the id** (`events_room`, in the place of `events_conv`), and the
  planner takes it with no statistics to go by. The same 17 reads take 112 ms. It is laid at the
  next open, in 0.3 s on that log, and costs 4.5 MB more than the one it replaces.
- **Rejected:** `ANALYZE`, which does as well (102 ms) for as long as somebody runs it; and
  `events_ref` with its columns turned around, which costs nothing and leaves the sweep of open
  asks, which reads by type alone, unfinished after 50 s.

### The sends of one step keep their order, and a pasted secret is not shown (2027-01-01) — FIXED

**Order** (issue #1). A model writes a burst as several `send` calls in one step, and the calls
of a step ran in parallel. Each recorded its line when it was ready, and a line goes out in the
order it was recorded, so a send that took longer to prepare, one with a file, was passed by the
next: 1, 2 with a file, 3 went out as 1-3-2 every time. The sends of a step now run one after
another, whoever each is for, and everything else in it is still parallel. Left out: a line of
waiting for each destination. It has to know that two spellings are one chat, which is found out
inside the call, and what it saves is the time a slow send takes from sends to other people.

**Secrets** (issue #2, its fourth point). Every door that asks for a secret at a terminal reads
it without showing it (`promptSecret`): tokens and keys, client and signing secrets, Telegram's
`api_hash` and its two-step password. Names, ids and paths are still shown, and so is a sign-in
code, which is spent as it is given. A piped secret is read as before.

Two more points of that issue were answered earlier: a file sent from the agent's folder is kept
as it is sent (v0.1.74), and a send answers that its delivery is still to come and a failure is
told (v0.1.73).

Open, the issue's third: an agent cannot give its principal a file. `send` refuses them, since
they read the reply, and a reply is words alone. The mirror would carry a reply's files as they
are; nothing writes one with any.

### Who steers an agent, and the org's number (2027-01-02)

An org may give out one WhatsApp or Telegram account as its contact, and a member who writes
there steers their own agent. Settled beside it, who steers at all, which had been derived from
whoever owned an account.

- **Steering by several takes a group.** An agent with one principal is steered from a chat with
  it or with oneself, and one with more from a room alone. A person who adds a second principal
  to their own agent steers it from a room from then on.
- **The entry says who steers.** One with no `principals` is a person's agent and answers to that
  person; `"*"` is the org's. Connecting an account or pausing an agent changes nobody's.
  `liquen agent` says who steers each time it makes or changes one. An agent an org shares and
  whose entry says nothing needs its `"*"` before the org runs this.
- **Only messaging steers**, and no group on WhatsApp or Telegram does: anybody there can open
  one, name it after an agent and add the account.
- **A shared WhatsApp, Telegram or Microsoft account takes a mode**, `others` until a sign-in says
  otherwise, so every account connected before goes on as it was. At `full`, and at `self` on the
  first two, a member's DM steers the agent of the same name when it answers to them alone. Their
  first line opens the mirror, only their lines steer, and a phone or an email the roster changes
  closes it until the classifier knows them again.
- **Teams follows Slack.** At `full` a shared account's Teams is read: a member's DM and a channel
  named after an agent steer, and any other DM with it lands nowhere.
- **What was said on a mirror stays hidden for good.** The gate marks the row (`extra.surface`) and
  the law hides it, so an account turned to `others`, removed, or a phone that changed hands shows
  nobody what was said. Rows from before carry no mark.

Found while building: a member whose own number is connected sees the DM with the org's number on
their account too, addressed by its other end. Left alone, their agent would have read its own
mirrored words there as a stranger's and answered them. The far side is hidden as well and steers
nothing (`FAR_SIDE`).

**Not run live:** any of it. No org of ours has a shared Teams account, and no number of an org's
has been connected at `full`.

Left as they are: the Slack bot, the accounts of an org's own connectors, and a number on an
official API, whose 24-hour window would cut the mirror short.

### A group with one person, and a sign-out that is no reminder (2027-01-02) — FIXED

On 2 Dec the principal asked for a WhatsApp group with one neighbour, named, and the agent
answered that it could not: `send` opened a room on a wire for a list alone, and a `subject`
on a send to one person was refused as a rename of their chat. A person nobody had written to
was worse off: the send went to their chat and the subject to its name.

- A `subject` on a send to one person, where the wire's port opens rooms, opens a group (or a
  `#channel`) with them, as it does on a list (`groupWith`). It is judged before the group
  exists, on the card that names who is in it. A mail's subject is its thread's still, a group
  takes no rename from a send, and with `re` the send is a line in the chat it answers.
- On Slack and Teams a chat has an id of its own, so the person is the one who writes in it
  besides the account; where that is not one person, the send is refused and asks for their
  address.
- The card named each person by the sender of the newest row found for them, so somebody who
  had never answered went by the account's own name. A row names them only when they wrote it;
  else the chat's name does.
- The `send` doc said "agents by name, or mail addresses", and now names the people of an
  account too.
- A sign-out crossed to a surface as a fired wake, `⏰` and the model's English. It has words of
  its own in each tongue (`signedOut`), and the REPL and the export draw it with no clock.

Not run live: a group of one on a bridge. Still open: a group's invite link, which the bridge
answers on no route.

### One name and its people are one room, on a wire too (2027-01-02) — FIXED

WhatsApp and Telegram let two groups wear one name, and a send that named a group opened it
with no look at the ones there: asked for twice, it was two groups. And the port opened ahead
of the send's own checks, so a wrong file path left an empty group behind the error, and the
try after it made another.

- `roomThere` asks before a room is opened: the rooms the log knows by that name now, and the
  wire's roster of each. One with these very people takes the send, which is judged, read first
  and answered as any send into it, and the answer says the room was there. The name with other
  people in it refuses the send and says who they are, since which is meant is the principal's
  word. A room the account is no longer in counts for nothing; a wire that cannot be asked
  fails the send.
- The port opens last. The files, the pin, the cards, the action and the reference are settled
  ahead of it.

What it does not see: a group the log has no line of.

### What is open (2026-10-20)

Every open note from 2026-09-26 on was read against the code at 0.1.63, with the older ones
a later note leaned on. What still holds is gathered here and taken out of its entry; a
note from that span that is not here was closed by later work. Notes older than that span
were checked only in part: the ones confirmed open are here, the rest stand unverified in
their entries.

**Agents and surfaces**

- An agent's edit of its own line names no row on its way out. A raw surface gets
  `action: "edit"` with no `ref_external_id`, since a crossing resolves its target only
  for a principal's line or a settlement (`fanOut`), and every other surface takes it as a
  new `[agent]` line (`ccParts`).
- A lapse reaches no surface. The card stays on the phone, and a `/y` quoting it is
  answered "that approval was already answered"; only the terminal draws the lapse.
- A connector process that never stamped a row, one that dies at boot, shows nowhere:
  `connector_down` is read off `heard_at`, and the first beat waits one interval.
- Unsent messages are no standing list in the anchor; the agent hears of one only when it
  stalls.

**Wakes and the run log**

- A wake that finds nothing still costs a model call. A check that skips the model is
  designed (exit 0 work, 1 nothing, else wake anyway) and not built.
- Wakes missed while the host slept are not logged: a cron fires once, late, and its alarm
  carries neither the occurrences it missed nor when it was due.
- A turn of a daemon the REPL raised writes no line to `liquen.log`, since the REPL drops
  its stderr. The store keeps the turn, and `log turns` lists it.
- `log turns` and a one-turn export page back at most 20,000 rows of a session's room.
- `data/run/liquen.log` only grows.

**Config, seeding, accounts**

- Listening is one knob per connection. It cannot take the org's mailbox in and leave a
  member's out, nor read a mailbox only in the threads the agent took part in.
- Removing an account leaves its platform side, a Slack install or a Google grant, to be
  revoked by hand.

**Infrastructure**

- The Cloudflare sandbox's phase 2, the five steps in "Cloudflare Sandboxes are the first
  remote exec plane" (2026-09-26). Until the proxy is its outbound handler, its egress
  passes the proxy by and leaves no audit rows.
- The proxy's CA key ships with the package; it wants minting per install.
- A link swapped between `outsideOrg`'s check and bubblewrap's bind is laid unchecked. It takes
  someone who can write where the link is, so a mount whose path passes through a folder an agent
  writes in (`:rw`, or on a plane beside the bubble). Comparing the bubble's inodes with the checked
  ones once it is open, before a call enters it, closes it.
- Gemini audio is not inlined: `inlineable` is the Anthropic set, hardcoded. The rule and
  its smoke are in "A second provider" (2026-09-14).
- The edge host, in "The edge-tier plan is closed" (2026-09-25), is deferred.
- Gemini's explicit caching is not built: it needs the Google edge on `generateContent`
  and a cache resource per prefix, weighed in "Gemini's thinking and its prompt cache"
  (2026-10-13).

**On a live account**

- Teams, with no tenant connected on this machine: whether
  `/users/<oid>/chats/getAllMessages` delivers the self-chat at all (if not, the self-chat
  is no surface until a poll of that one chat exists); whether `$expand=members` lists the
  account alone for it, and a post to its id is accepted; whether the org account hears
  its own removal from a group chat. A new channel named as an agent waits for the next
  hourly listing, as its subscription does.
- Slack: which of the leave and archive events reach the bot.
- Mercado Pago (2026-11-10): what a payment link's `notification_url` delivers, on a live
  payment — the ingest reads the webhook shape (`type`, `data.id`, `user_id`); a delivery
  in IPN's (`?topic=payment&id=`) is acknowledged and dropped, and the poll reads that
  payment a minute later. And how money from someone else lands: only the owner's own
  top-up has been seen; a third party's transfer into the CVU, by bank or by alias, has
  not.

**Not traced against the code**

- Whether a digest wake gets its own framing in the prompt (2026-08-21).
- A final `failed` stamp reaching the mind as a wake (2026-09-08).
- Slack's twin of the member sign-in door (2026-09-11).
