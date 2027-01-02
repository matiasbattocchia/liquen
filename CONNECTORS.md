# CONNECTORS — the channel roadmap

*Companion to [DESIGN.md](DESIGN.md) (§3 ingest-as-classifier, §4 identity/credentials, §9
deployment tiers) and [PROJECT.md](PROJECT.md) (the arc). This file is the per-service map:
what each connector costs, what it reuses, and where it breaks the mould. Status
2026-12-27. Landed: GitHub (v0.1 preview), Slack, WhatsApp and Telegram (a bridge each, one
connector), Google (Gmail in and out, the calendar poll, the `gws` grant), Microsoft
(Outlook mail in and out, the calendar poll, Teams pushed both ways, the Graph skill).*

| | Google | Microsoft |
|---|---|---|
| Mail in | Gmail history, polled; Sent merges our sends | Inbox and Sent Items deltas, polled; Sent merges our sends |
| Mail out | new thread, reply to the cast, attachments | the same |
| Calendar in | `syncToken` poll: create, edit, delete | events delta poll: create, edit, delete |
| Calendar out | the agent, through `gws` | the agent, through `fetch` and the Graph skill |
| Chat | — | Teams chats and channels, pushed in, dispatched out |
| Rooms port | — | Teams chats and channels |
| Address book | — | — |
| Files | mail attachments | mail attachments; OneDrive only for Teams files |
| Agent's tool | `gws` toward `*.googleapis.com` | `fetch` toward `graph.microsoft.com` |

The "in" rows are the ones `connections.<name>.listen` picks — `calendar` and `mail`, and
`teams` on Microsoft, all by default. One left out runs no ingest: nothing of it reaches
the log, the agent still reaches it through its tool on the grant, and the sends still go
out, since a send needs only the grant.

`listen` is the org's, for every account. One member's mailbox stays out while the org's
is read when that member signs in without the mail scope: the scopes the sign-in asks for
are the catalog's `connections.<name>.scopes`, and the door's `--scopes "…"` replaces them
for that one sign-in; a reconnect asks what the grant held. With no `gmail.readonly` (or
`gmail.modify`) on Google, or no `Mail.Read`/`Mail.ReadWrite` on Microsoft, the mailbox is
neither polled nor readable through the tool:

```
liquen connect google account ana --scopes "openid email https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/gmail.send"
```

Google's consent is incremental: a scope the member granted before stays in the grant, so a
mailbox once read is left out by revoking the app in the account's third-party access
first. On Microsoft a send drafts before it sends, and the draft needs `Mail.ReadWrite`:
an account signed in without it sends no mail.

---

## 1. The shape a connector fills

GitHub and Slack established it. Five pieces, and every new service either fits or breaks
exactly one of them:

1. **Ingest** — one portable `(Request) => Response` function: verify → map → `publish`.
   Plus a **carrier** for the local tier (Slack's Socket Mode, `gh webhook forward`)
   feeding the SAME handler; the edge tier drops the carrier and serves the function.
2. **Dispatch** — a log subscriber picking the agent's outbound `send`s for its service →
   post → `setDelivery` backfills the platform id (§4 echo-dedup: the echo MERGES).
3. **A connect door** — a paste, or an OAuth handler the door serves for the length of one
   sign-in — writing the same three places: `connections` (the account anchor),
   `identities` (handle → registry name), and the vault (`credentials`).
4. **A stable `external_id`** so retries, edits, and our own loopback upsert instead of
   insert. This is the one mechanism (§4); there is no author-based skip anywhere.
5. **Classifier duties at ingest** (§3) — `conversation.kind` from platform facts (never
   from counting members), sender resolved through `identity()`, membership mirrored from
   the wire.

Nothing below needs a sixth piece. What some of them need is **new state**, which is §2.

### Where a connector lives — and the import contract

A connector is a **standalone process over the org's store**: it opens the store where the
catalog says it is (`openStore(root)` — SQLite under `./data` or a Postgres schema, and the
connector never learns which) and imports only the seam module, **`src/connector.ts`** — the
store (`openStore`: the log's `publish`, subscribe/`setDelivery`, the vault, the grant broker),
`connectorConfig`, the event types, the dispatch error contract, `connectAccount` for an
agent's account on a gateway (§3), and `entry` — the rule every liquen process ends by. A deep
import from a connector is a contract violation, not a convenience. A grant broker writes what
it re-issues through the vault handle it was made over, so a stop awaits `broker.settle()`
before that handle closes.

Run an `import.meta.main` body through `entry` and a custom connector fails the way a
shipped one does: `throw new Error("the bridge did not answer within 120s")` reaches the
operator as that sentence and nothing else, while a `TypeError` keeps the stack that
locates it. Whatever the body prints and exits on its own — a usage line, a missing
credential — is its own business; the rule is only for what throws.

Configuration follows the harness's own config rules: the connector ships a `config.ts`
declaring its DEFAULT_s and its `ConnectorSpec` as `SPEC`; `connectorConfig` reads the
`connections.<name>` scope of the org's configuration, as the store holds it — set by
`config.yaml` at a start or a reload, or by the connector's door — over the spec's defaults
(missing keys default, unknown keys a boot error, `check`s run at boot) and returns the
merged values — nothing is ever written back. A running connector reads its knobs on each
use, a delivery, a poll or a send, through `liveKnobs(root, SPEC, log)`, which reads the
store again only when its config version moved. A key the process can only take up as it
starts, the shape it takes, goes in the spec's `start` list, and `liquen reload` names a
change to it with the `liquen restart <name>` that takes it up. Every connection has
`enabled` beside its own knobs: false runs nothing for it and keeps the rest, and `liquen
connect <name>` sets it true again. Secrets never enter the file — they live in the vault
(slack and github keep their app, bot, and grants there; a bridge liquen runs its bearer, and
an agent its own key to a bridge someone else runs) or, for the secret an org shares with
such a bridge, in env (`WA_BRIDGE_TOKEN`, `TG_BRIDGE_TOKEN`).

A connector is reached through the org's edge (DESIGN §9, `src/edge.ts`), and it listens
where it lives: `serveIngest(root, name, handler)` serves the ingest on
`data/run/ingest/<name>.sock`, where the edge forwards `<base>/<name>/ingest` with the
prefix stripped, and `serveDoor(root, name, handler)` serves a sign-in on
`data/run/oauth/<name>.sock`, handed `<base>/<name>/oauth/…` as it came — so a connector,
shipped or the org's own, is on the internet the moment the org is, with nothing to
declare, no port of its own and nothing to add to the edge. The edge routes by the
grammar, so the connection's name is the route: lowercase letters, digits and dashes,
starting with a letter, which boot checks. And it routes only for a connector the org
has, shipped or a folder under `connectors/`: any other name is a 404 the edge's log
names, and a socket under such a name in a leg's folder, or a link there in place of a
socket, is removed as it appears and said. Those two folders are the edge's alone to
forward into: nothing else is served there, and a socket the org keeps for itself lives
beside them in `data/run`. A listener on a TCP port of its own is not behind the edge. A
delivery that arrives while the connection is starting is held until its ingest listens,
for a few seconds, and past them answered 503. An org's own sign-in door is `serveDoor`
over a handler that answers `/start` and `/callback` by suffix, wrapped in `oneShot` so
the door returns when the first callback lands; `doorAddress` reads the start link off the
registered callback and says whether it is this machine's browser (`openBrowser`) or a
link to send.

A shipped service's sign-in is main's (`src/connect/signin.ts`), whoever asks for it: the
`connect` tool, or a CLI door over main's socket (`signInHere`, door.ts). Each sign-in is a
ticket in the vault (`sign_ins`), keyed by service and by who signs in: the account when it
is known before the sign-in (a reconnect, a WhatsApp pairing code's number, a token's vault
key), else whom the grant is for. A second ask under an open key gets the first one back,
so a link goes out once and a phone is never linked twice. The tool offers the services
main holds a flow for, and nothing else.

- **A link service** (Google, Microsoft, Slack's user leg) has its handler served by main on
  the oauth socket while any of its tickets is open, and shut when the last one ends. The
  link carries the ticket alone, so nobody holding it can change whom it binds. Each click
  mints a state pointing at the ticket, and the first callback settles it.
- **A page service** (Telegram, Mercado Pago, a pasted token) is a link whose door draws a
  form (`connect/page.ts`): the person types the secret there, and it goes through main to
  the vault without the model seeing it. Telegram's page asks for the number, the code and
  the two-step password in turn, its sign-in held in main's memory; Mercado Pago's asks for
  the access token, which `/users/me` vouches for; a token's page shows the variable, the
  hosts and the paths before the paste, and runs the probe. A failure before the judge
  draws the form again, the ticket open. Each grant is written by its CLI door's path, and
  a token declares no connection.
- **A code service** (WhatsApp's pairing code or QR, GitHub's device flow) runs its poll in
  main, noting on the ticket what a restart needs to take it up (the bridge's pending
  session, the device code). The device code itself never leaves the vault.
- **The judge.** Before anything is written, the handler or the poll hands the account the
  service vouched for to the ticket (`Gate.judge`). A reconnect lands only as its account; a
  grant for another agent only as the handle on their row (email, or phone for WhatsApp and
  Telegram; a token, capability rather than identity, matches none);
  and an account someone else owns, or a shared one asked as anyone's own, is never taken
  over. The first callback settles the ticket whatever it brings.
- **The outcome** is said once: to each call that asked, as its update, final, and to each CLI
  still listening. A ticket past its deadline (15 minutes for a link, the service's life for
  a code) lapses the same way. Leaving the CLI leaves the sign-in open, and the same command
  finds it again.

A door hands a service that address
with `ingestAddress(base, name)` — `edge.publicUrl` for a dialer on the internet,
`localBase(edge.port)` for one on this host — or `callbackAddress(edge, name)`, and says
whether it answers with `reachLine`: `serveIngest` makes every ingest name itself to a
`GET /`, which is what the check reads. A door that needs the org up first asks
`requireIngest` (a delivery would be lost) or `requireEdge` (a sign-in comes back to it).

A connector whose CLI should work from agent bash **fronts its grant through the egress
proxy by declaration, not by code**: the connect door writes two sidecar fields on the
credential row — `extra.env`, the env var the placeholder is issued under (what the tool
reads: `GH_TOKEN`, which holds `sentinel-GH_TOKEN`), and `extra.hosts`, the only origins the
token may be spent toward (exact hostnames or `*.suffix`), and optionally `extra.paths`, the
only paths there (whole segments). main fronts every row that
declares an env var (the agent's own row wins over the org's; several contenders for one
var at the level that wins → none is fronted), and the proxy substitutes the grant the calling agent is fronted under that
variable wherever the placeholder appears in a header value — no proxy or main change
per tool. A service with no connector at all takes the same row
from the shipped `token` door (`liquen connect token <name> --env <VAR> --hosts <list>
[--paths <list>]`,
`src/connect/token/connect.ts`): a pasted bearer under `token:<name>` (the org's) or
`token:<name>:<agent>` (an agent's own), and nothing else — no connection, no membership,
no event, because a tool credential is capability, not identity. A connector that
provisions such tokens (an agent's own, minted by the service it fronts) writes them by
the door's own path: `connectToken(store, args, token)` from `@liquen/liquen/connector`
checks the declaration and the roster, probes when asked, writes the row and says what
`frontedFor` will make of it; `src/connect/token/grant.ts`. A handle a tool sends as
Basic rides it, read decoded; one a tool signs over (SigV4) can't, and such schemes belong
broker-side. git takes a credential from a helper alone, never from the environment: an
agent fronted a grant for a git host is issued one for that host, and the grant names the
host git speaks to (`github.com` for the GitHub connector's rows, beside the API's);
`GIT_HOSTS` in `src/sandbox.ts` lists the git hosts, each with its variable and the user
the host takes a token as.
The model key is not a tool credential and is never fronted: `liquen connect ai <provider>
[--agent <id>]` (`src/connect/ai/connect.ts`) writes `ai:<provider>` or
`ai:<provider>:<agent>`, which main's transport reads at every call (DESIGN §4).

A connector's subsection holds what is **that service's**: the addresses of its wire, the
scopes it asks for, the events it maps, the tenant it files the org under. A value that is
merely *arbitrary and fixed* is a constant at the top of the file that uses it, not a knob:
how often a pairing asks its bridge is `POLL_MS` in `bridge/pairing.ts`. And
liquen's own address is stated once at most — to a service that keeps it, by the door
that hands it over (below).

A door may **decide** a knob's value the way `liquen init` decides the org's clock — what a
human would otherwise type, typed once and written with the connection's scope in the
store, so the org says it from then on. `connections.whatsapp.organizationId` is the case,
and Telegram's: a bridge is multi-tenant, orgs sharing one each name their own, and the
first pairing, whether `liquen connect` or the `connect` tool asked it, names the tenant
after the org's folder. Set it beforehand to
choose otherwise, in `config.yaml`; a connection already declared is left as found.

When a connector also **prints an app definition** — slack's manifest, the prefill link
`liquen connect slack` opens — that definition is filled from the same knobs at print time
(`withScopes`). The seed template holds the app's shape (name, events, redirect, socket
mode); what the app may do comes from `connections.slack`, so the consent the door asks
Slack for and the consent the app declares are one list, not two that drift.

### Down: one word per account, and a heartbeat

The agent's anchor lists the accounts that are down (DESIGN §5), off the account's
`connections` row: `extra.state`, one of `ConnectionState`'s words (`connected`,
`signed_out`, `unavailable`, `failing`, `bridge_down`, `suspended`), stamped `<state>_at`
when the row moves. A connector writes it with `setState` from the seam, which compares
against the row as stored, so a restarted process never moves the "since". What a
connector owes:

- **The heartbeat.** Put `heartbeat("<service>")` among the stops `exitOnStop` takes: it
  stamps `extra.heard_at` on the service's rows every 30s, and a row unstamped for two
  minutes reads `connector down`. Without it, a connector that dies says nothing. A
  service that pushes to the org over the internet passes `{ pushed: true }`: with an
  `edge.publicUrl`, each beat fetches the service's public ingest, and three misses in a
  row mark the rows `tunnel down` (or `edge down`, when this machine's edge does not
  answer either) until it answers again.
- **A refusal for good is `SignedOut`.** A token the service revoked, a grant it ended:
  throw `SignedOut` from `post`, and the dispatcher marks the account `signed_out` (the
  grant named by `key`, else the row the send rode) and marks it back when a later post
  lands. `tokenOf(broker, key)` already throws it for a grant the issuer refused.
- **A door writes the account up** (`state: connected`, `error` cleared): it is how a
  signed-out account comes back.

### Presence: nothing to build

`[agent thinking...]` and `[agent compacting...]` reach a surface as ordinary log rows: the
mirror's CC of a `delta` event in the mind, carried by whatever dispatcher already serves
that surface, the way a gate's `[agent asks]` card is. A connector does nothing to get them
— no filter, no code at all, including a connector that is a serverless function. Your
service's echo of the send merges into the committed row by `external_id` the way every
echo does. The CC is marked `extra.delta`, and the one thing that mark means is that the
sweeper never re-offers it. See §9 in DESIGN.md.

### A surface that renders: `raw`, and the steering room

A connector serving a UI the org owns can draw a crossing better than a tagged line: a
tool call as a card, presence as a status, the agent's words as a bubble. Its connect door
writes `extra.raw: true` on the connection row, and every mind crossing bound for that
connection carries the event's own parts instead of the line, with what the line would
have said on `extra.via`: `type` (the event's: `message`, `tool_use`, `delta`, …),
`turn_id` (the step that produced it — distinct ones count the steps of a turn), `sender`
(who said it), `surface` (the service a principal's line came through) and `action`. The
mirror still decides what crosses; the dispatcher maps those parts onto its wire and adds
nothing, so the row in the log is what was sent. A copy wears no tag there that tells it from
a person's words, so one that comes back with its answer lost is known by its exact words.

An approval card crosses there as its own part too (`via.type` `permission_request`, a
`PermissionAsk` in its data part). `describeAsk` says it in the words every other surface
shows, with no line on how to answer, so a UI can ask with buttons. The press comes back as
the line it stands for, `/y`, or `/n <why>`, in a message that quotes the row
(`ref_external_id`): the mirror settles the card by it and copies nothing into the mind. A
card can be settled on another surface, or by its lapse: the mind's `permission_response` with
the card's `ref_id` says so, and a UI still asking stops there.

### Mind surfaces: `extra.mirrors`

Where a conversation on your wire is a face of an agent's mind (DESIGN §4), the connector
records it on the connection row under `extra.mirrors`, and the alias view reads it there:

- `self` — the account's self-conversation, on a row an agent owns: the Slack self-DM, a
  WhatsApp number's chat with itself, Telegram's Saved Messages. The last two are the
  account's own address, written by the sign-in.
- `dms` — member → conversation: a member's DM with an account. On one an agent owns it is
  that agent's surface when the member is its one principal; on a shared one, the Slack bot or
  an account whose mode mirrors, it is the surface of the member's own agent, when that agent
  runs and answers to them alone (`opensMirror`). Written by the ingest before the member's
  first line there lands, never off an imported history. The store lets a record on a shared
  account go when the roster changes or drops the handle it was made by.
- `rooms` — agent → conversation: an agent's **steering room** on a shared account (no
  owner). Whoever writes there steers, so the mind copy is signed with the sender the
  ingest stamps: stamp a stable id as `address` and the person's name as `name`, and stamp
  none on a row of your own making. A service the org runs writes its own at connect; a
  workspace whose rooms anyone can open adopts one for any agent of the room's name, by
  id (Slack's ingest, §4).
  None steers on WhatsApp or Telegram (`OPEN_NETWORKS`), whoever wrote it.
  A roster member writing there who is not among the agent's principals is another agent
  among us; an agent whose `principals` is `"*"` is steered by everyone in its room, a
  member included.

The chats take an agent with exactly one principal and the rooms take any (DESIGN §4). The
log's gate marks every row it takes on a surface, `extra.surface`, and a marked row is hidden
from every agent for good. A connector writes the record and nothing else.

**A room routed to an agent, made on its first line.** A connector that gives each person
or each room an agent of its own calls `ensureRoute` (the seam, `src/connector.ts`) before
it publishes the room's line:

```ts
await ensureRoute(root, log, { service, connection, room, agent }, {
  identity: { name, email, phone }, // every handle you know: the agent is its person
  // principals: [] unless you name someone — nobody steers it but its room
}, { docs: (await store.docs()).bed });
await log.publish(line);
```

The agent is made if missing — its name a folder and a Unix user can be, its settings the
org's unless `set` gives its own — then the route is one merge of `extra.mirrors.rooms`
that leaves every other agent's room as it was (`null` takes one out; one room per agent
per connection), and a new agent is poked up on main's socket. The line is owed to the
agent from its backlog floor, its creation, whether main has brought it up yet or not.
`upsertAgent`, `removeAgent` and `poke` are the same path `liquen agent` takes, for a
connector that manages its agents further. A key `config.yaml` declares is the file's:
the call refuses to change it, in a sentence.

Teams reads every record off a chat's members, never off the grant whose notice brought the
line. A chat two connected accounts share reaches both subscriptions, and the row anchors to
whichever landed first, so `aliasOf` matches a Microsoft account on its domain. The ingest
writes `self` at the first line in an owned account's chat with itself, by the id the
notices carry, so a send there and its echo are one row. Someone writing to an owned
account in a oneOnOne chat is written as `dms.<member>`: the owner of the grant that is
their account, else the roster entry declaring the email the chat lists for them. Teams is
read on a shared account at `full` too (`readsTeams`), and there the ingest writes the DM of
a member whose own agent takes it, lets every other oneOnOne with the account land nowhere,
and records a channel named after an agent as its room, off the account's listing of its
channels. At `others` a shared Microsoft account is its mail and calendar, and holds no Teams
subscription.

The store merges `extra` as an RFC 7396 patch, so a connector writes only the key it
learns — `{ mirrors: { dms: { sol: "D77" } } }` — and removes one by patching it to `null`.

### How an account is connected: its mode

A sign-in connects an account one of three ways (DESIGN §4), named by a flag at the
door or by the `connect` tool's `mode`: `full`, `self` or `others`. The row says it in
`extra`: `self_only: true` is `self`, `unmirrored: true` is `others`, and `unmirrored: false`
is `full`. A row that says none of it is `full`, save a shared account on WhatsApp, Telegram
or Microsoft (`MODED_SHARED`), which is `others`. The door that lands the account asks
`modeFor` (`connect/mode.ts`) which one it is — what the sign-in asked for, else what the row
says — and writes `modeMarks` beside `linked`, so a sign-in that names none leaves the account
as it was. A service whose accounts can mirror the mind takes `others`, and one whose sign-in
can hear the chats it is steered from alone takes `self` too: the table in that file says
which. Any other shared account takes no mode, and `modeRefused` says so before a sign-in
opens.

**`others`: `extra.unmirrored`.** The `aliases` view leaves the account out, and everything
that knows a mind surface reads that view: nothing is mirrored there, nobody steers from
there, and the chat with itself is a conversation the ingest lands, the agent sees and the
agent may answer in, like the rest. A connector does nothing for it. What its ingest records
in `mirrors` stands unread, for the day the mirror is back on.

**`self`: `extra.self_only`.** The account is its mind surfaces and nothing more: an owned
one's chat with itself, a shared one's members' DMs. The log's gate takes a new row on it only
there (the `aliases` view's rows whose principal is the agent itself) or in `connect`, the grant note's conversation, whoever writes it; a patch, which stamps a row
already in, passes. So an ingest on such an account publishes through `keptToSelf` beside
`marked`:

```ts
const publish = keptToSelf(marked(log.publish, createMarks({ read, knobs })), log);
```

which leaves out what the gate would refuse, by the same rows, so a publish tried again
never meets a refusal. Skip the rest of the account before mapping it where the wire
costs something. On WhatsApp and Telegram the sign-in of an owned account has the bridge hear
that chat alone (`self` in the session's rule, §3), so nothing else reaches the ingest. A
shared one hears its DMs, since any member may write in one. The ingest
leaves out any other chat's lines before it reads them: no file of theirs is fetched, no
about text read, no typing placed. Such an account imports no history: its pairing asks
for none, and the ingest drops a history batch on the row whatever the bridge sends. The
agent does not speak through the account (`speaksThrough`), so no send, book or room
reaches it.

A row must say it before its first line lands. The sign-in writes the row of a bridged
account when its pairing lands (`land`, `bridge/pairing.ts`); the bridge's words only move
the state of a row that stands, and what it hands over before then waits there and comes
again.

### A sign-in's history: from where the listening stopped

A connector that imports history at a sign-in imports what the log is missing and no more
(`connect/history.ts`): `heardUntil` reads the newest line the wire brought of the
account before the sign-in, leaving out what lands whether the wire is up or not
(imported history, the mirror's copies, an agent's sends, the door's note, the account's
own mind surfaces), and `historySince` starts the range there, never further back than
the connection's `historyDays`. A bridged pairing names it to the bridge as `history_since`
(or `no_history`), and the bridge brings it on the account's stream. WhatsApp's phone hears the
ask at pairing alone, so the bridge asks it for the whole days back to that moment and hands
over no message older. Telegram keeps its history on the server, and the bridge asks for it
chat by chat, the latest first.

Nobody says when all a pairing brings is in, so it stays owed on the account's row
(`extra.history`), and the next sign-in takes the listening to have stopped where that began,
however recent the last line heard. `historyDays` bounds it like any other, and what the log
holds already merges by its id. An account that was removed is owed nothing: signed in again,
its import starts at the last line heard, as any does.

An import is history: it wakes nobody and brings no files. What the bridge hands over live is
news. So a line said while the account was signing in is whichever the bridge says it is: the
ones from before its session first connected come as history.

### The address book: the service keeps it, the name carries it

A service that keeps an address book — the phone's, behind WhatsApp; Google Contacts —
keeps it, and what liquen holds of it is the names it already receives. The connector's
port (`XiPorts.contact`, one per service that keeps a book) has both legs, and each
answers within its call and keeps no queue behind it: the tool result is the whole
outcome, and a failed call is the model's to make again.

`write` is the `contact` tool's. Saving someone is a naming act, and a name reaches rows
from their next message on, the way every rename here does. `lookup` is `search`'s: a
`from` names a person, and a person is in two places — the rows they wrote and the books
they are saved in — so both are asked and the page has a place for each: the entries first,
as `<contact>` lines under the `<conn>` of the account holding them, then the rows. That is
what makes somebody saved and never heard from findable, and it puts the read on the same
port, the same gate and the same tool the write already goes through. A service may keep
one leg and not the other; the `contact` tool is offered where `write` is, and `search`
asks whichever accounts have `lookup`. A book that cannot be reached is named in a line of
its own rather than failing the search, because the log is the answer being asked for.

What the connector does report, on every message, is whose word the sender's name is:
`sender.saved` when it came from the account's address book, absent when it is the
sender's own (a pushname, a storefront). The line's hint reads it — `contact="…"` against
`external="…"`, the same outsider — and `contact(who, name)` is what moves a person from
one to the other. That hint is also how a change made elsewhere arrives: a save typed on
the phone shows up as the name and the hint on the next line from them. A service with no
address book stamps nothing: every outsider wears `external`, and the tool is not offered
on its accounts.

### The rooms: the service opens them, the port asks

A service whose API opens and changes conversations — Slack's `conversations.*`, Graph's
chats and channels, a bridge's chats — keeps them, and the connector's port
(`XiPorts.rooms`, one per service) asks it: `open` for `send` to a list of people there, or
to one person under a `subject`,
`members` · `join` · `leave` · `add` · `remove` · `rename` for the `conversation` tool. Each
leg answers within its call and keeps no queue, so the tool result is the whole outcome
and a failed call is the model's to make again. What the log holds of a change is the
wire's own line about it — the join, the leave, the rename — brought back by the ingest
as one `room` data part (`src/room.ts`: `joined` and `left` as `{address, name?}`, or the
`name` the room now wears; `<room>` to the model) from whoever made the change, and the
membership mirror fills the map from there; the harness says nothing in the room itself.
A local room's change is the same part, said by the `conversation` tool, and a room
`send` makes opens with one naming its founding members.

Every leg is per account: it takes the connection the act rides — the one a `send` there
would ride — and the agent acting, and posts with the grant the dispatcher would post
with, the agent's own when the vault holds one. A grant is able exactly as far as its
consent goes, so a leg whose scope the grant lacks is the leg's own refusal, naming the
scope; an account signed in before the scope was asked cannot until it signs in again.
A service keeps the legs its API has and no more; `conversation` refuses the missing
verb by name, and a service with no port at all keeps its rooms — mail, whose thread is
its recipients. `members` are the wire's addresses, as `sender.address` spells them:
the harness resolves a name to one the way `contact` does, kept to the account the room
is on, and takes a bare handle nobody has spoken as for an address. An unnamed list
opens the direct room of its members, up to the same cap as a local list, and whether
the wire has such a room is the service's own rule to refuse; a list named by `subject`
opens a group (`ops`) or a channel (`#ops`), and the port answers the address, kind and
name the wire gave it, which is what the send lands under.

One more leg opens nothing: `direct` answers the address of the room with one person, by any
address of theirs the wire takes. A person goes by several on some wires, a phone and a public
handle on Telegram, a user id on Slack, while the log holds one conversation. So a `send` to an
address the log has no line under is judged by the room this leg answers (DESIGN §9): whether
it is the agent's own mind, whether it was read, what the rules say of it, and what its card
shows. A wire that files a person's lines under the address given keeps no such leg.

### Outbound media: the pull leg, signed and relative

Most services take a file by **push** — Slack's `files.uploadV2`, Gmail's MIME body: liquen
reads the bytes and sends them. Some take a **link** the service fetches instead (the
WhatsApp and Telegram bridges, Twilio's `MediaUrl`, the Cloud API's `link`), and that link has to
point back at liquen. It names a kept object: a file of the agent's workspace is put in
the object store first.

It points back **relatively**. `signMediaPath` (`store/media.ts`) mints
`ingest/media/<payload>.<mac>` — the object's key and an expiry, HMAC'd with a key in the
vault — and it is resolved against the address the service delivers to. That
address is the connector's own ingest, `<base>/<service>/ingest`; a relative reference
replaces its last segment, so the path names `ingest` again and lands at
`<base>/<service>/ingest/media/…`, a prefix in the base included. The edge hands the ingest
`/media/…`, and the same door the service posts to serves it, so the ingest's address is
said once, in `connections.<service>.ingestUrl`: a bridged pairing registers it as the
session's `webhook_url`, and each send resolves its file's link against it. Null is this
machine's edge (`http://localhost:<edge.port>/<service>/ingest`), which holds for the
bridge liquen runs and for any bridge on the same host; for a bridge elsewhere the org
declares the one it can reach.

Three properties come from signing rather than remembering: verification holds no state,
so the ingest and the dispatch can be different processes; a restart doesn't invalidate a
path the service hasn't fetched yet; and a retry re-fetches freely, since serving one
doesn't consume it. The store's boundary is still checked on its own — a signature proves
who minted a path, never that the path is innocent.

Two homes, one shape (role-named files, each optional — `ingest.ts` · `dispatch.ts` ·
`oauth.ts` · `connect.ts`):

- **Shipped** — `src/connect/<service>/` (slack, google, whatsapp, telegram, github,
  microsoft, mercadopago).
  Cross-service helpers (`flavor.ts`, `mentions.ts`, `mirror.ts`, `errors.ts`, `status.ts`)
  and the grammars a kind of connector shares (`poll.ts`, `calendar.ts`, `mail.ts`) live at
  `src/connect/` root, and the connector the bridged services share in `src/connect/bridge/`
  (§3).
- **Custom** — `<org>/connectors/<name>/`, beside the org's `config.yaml`. Connectors are
  code and ship with the org's image (`data/` is the volume — state only); an org's
  deployment is the package + `connectors/` + config, and a package upgrade is a version
  bump that never touches them. A custom connector imports the seam as
  `@liquen/liquen/connector` and nothing else — the bar the shipped ones meet too, by
  path. Its config lands under `connections.<name>` in the org catalog; its secrets in
  env/vault as ever.

The front door is **`liquen connect`** (`deno task connect`, `src/connect/connect.ts`): bare,
it prints its usage, naming every door the org has; `liquen connect <name> [args...]` resolves
the shipped services first, then `<org>/connectors/<name>/connect.ts`, and runs the door as a
child process with the remaining args — a name with a slash is taken as a module path.
`liquen connect --remove <service>:<address>` takes a grant back whichever door wrote it: the
row soft-deleted (the gate closes, the ingested history stays readable), its secret out of
the vault unless another live connection shares it, and `connections.<service>` out of the
catalog with the service's last connection. A token grant, which has no row, is removed by
its vault key. A bridged account is logged out through its bridge; elsewhere the platform's
side, the app install or the OAuth grant, is revoked on the platform, and the door's last
line says where. `deno task start` runs
every declared connection the same way: `src/connect/<name>/run.ts` if it ships,
else `<org>/connectors/<name>/run.ts`.

## 2. The split that decides everything: pushed content vs. bare change signal

- **Slack · WhatsApp · Teams · GitHub push the CONTENT.** Ingest maps and publishes. This
  is the shape the harness already has, end to end.
- **Gmail · Google Calendar · Outlook mail · Outlook Calendar push "something changed"
  and nothing else.** Verified against the platform docs (2026-08-06):
  - Google Calendar `watch`: *"notification messages … do not include a message body …
    you will need to make another API call to see the full change details"* — headers only
    (`X-Goog-Resource-State`, `X-Goog-Resource-ID`). And explicitly: *"notifications are
    not 100% reliable. Expect a small percentage of messages to get dropped."*
  - Gmail `users.watch`: the Pub/Sub message carries `{emailAddress, historyId}`; you then
    call `history.list` from your last known `historyId`.
  - Microsoft Graph **basic** notifications carry the resource `id` only. **Rich**
    notifications (with resource data) exist but cost subscription lifetime — Outlook
    message/event drops from 10,080 min (~7d) to 1,440 min (~1d) — and require
    certificate-based payload encryption.

**Consequence — the one genuinely new piece of state.** That family needs a per-connection
**cursor**: `historyId` (Gmail) / `syncToken` (Google Calendar) / `deltaLink` (Graph), plus
the watch-channel id and its expiry. A small table beside `connections`:

```
subscriptions(service, connection_address, resource, cursor, channel_id, expires_at)
```

The notification becomes **a wake, not a payload**; the truth comes from the delta query.
That is the same logic as §9's *"an alarm only re-derives what's owed"* — it fits the
grain, and it makes dropped notifications a non-event (the next sync catches up). It is
built ONCE and shared by all four.

**Consequence — the scheduler is a prerequisite, not a peer.** PROJECT #10 (alarms) must
land BEFORE the Google/Microsoft family: every subscription expires and must be renewed on
a timer.

| subscription | max lifetime | renewal |
|---|---|---|
| Gmail `watch` | 7 days | Google recommends calling it **daily** |
| Google Calendar channel | per-channel TTL | no auto-renew — re-`watch` before expiry |
| Graph Outlook message/event | 10,080 min (~7d); **1,440 min if rich** | renew before expiry |
| Graph Teams chatMessage/chat/channel | 4,320 min (3 days) | renew before expiry |

Net new machinery across the WHOLE remaining list: **one table, one renewal job, one
delta-sync helper.** Everything else is the Slack/GitHub shape repeated.

---

## 3. WhatsApp and Telegram: a bridge each, one connector

A WhatsApp number and a Telegram account speak protocols of their own over a session that
must stay up. Two Go programs hold them, open-bsp-whatsmeow and open-bsp-gotd, and serve
one HTTP contract, whose `API.md` is the same in both repositories. So a bridged account is
ONE connector here, `src/connect/bridge/`, and a service's own folder holds what differs:
its catalog, its door, and `release.ts`, whose `KIND` (`bridge/kind.ts`) is the whole list of
what tells one bridge from the other. What an account does is written once, for both.

What each bridge hands over, item by item, and what liquen does with it is that bridge's
`CONTRACT.md`. A change to what the ingest reads changes its column there. liquen speaks
contract 2.1, and a bridge before it is refused in a sentence that says so.

**A bridge is asked only for what it serves.** Its `GET /capabilities` says what that is, and
liquen keeps the answer for a minute (`Bridge.can`). A call that not every bridge takes names
the capability it needs (`needs`, `call.ts`), and where the bridge does not declare it the
call is not made: it is `Unsupported`, for good. What can go on without it does. No history is
owed where the bridge neither brings it with the pairing nor pages it, nobody's about is read
where it tells of nobody, a file it does not hand over is a placeholder, and an account is
heard whole where it keeps no rule, the log's gate leaving out the rest. None of that is said
in the run log, since nothing failed. A bridge of either service may serve less than the
other, or than an earlier release of its own. One that gives no word of it now is away, and
what depends on it waits.

**A refusal says why** (`code`, on every one of a bridge's). One with none is no bridge's word,
a proxy's page for one, and is a failure to try again: an account is signed out, or a person
is nobody, only when the bridge says so (`bridgeError`, `call.ts`). Of a refusal, a 401 or a
429 is about the session, whatever was asked, and any other is about what was asked for.

| File | What it is |
|---|---|
| `kind.ts` | what tells one bridge from another |
| `child.ts`, `release.ts` | the bridge liquen runs, or the one `bridgeUrl` names; the release and its checksums |
| `call.ts` | one call, what the bridge has to serve for it, and what its refusal means |
| `pairing.ts`, `signin.ts` | a sign-in: the pairing, followed until the account is in, and the map it writes |
| `session.ts` | a session's standing, its rule, its end |
| `ingest.ts`, `files.ts`, `entities.ts`, `bio.ts` | what the bridge says, read into the log: the lines, their files, a text's formatting, a stranger's about |
| `pull.ts`, `readers.ts`, `again.ts` | the read liquen makes: a stream that is asked for |
| `dispatch.ts` | the agents' sends, each said once |
| `contact.ts`, `rooms.ts` | the address book and the rooms, for main |
| `probe.ts` | whether the bridge is there, asked about each account |
| `run.ts` | the connection's process, all of it together |

**The bridge liquen runs.** With `connections.<service>.bridgeUrl` null, the connection's
process takes the release this package pins, a static binary for Linux or macOS checked
against its SHA-256 and kept in the user's cache, and starts it as its child. Its store is
a SQLite file in `data/<service>/`, its door a socket at `data/run/<service>.bridge.sock`
that only the org's user may open, and its bearer a vault row minted before it first
starts. The bridge, the ingest and the dispatch are one restart unit, and the bridge holds a
pipe from the process, so it ends when the process does, however that happens. Nobody
installs Go, runs Docker or sets a token. A URL in `bridgeUrl` names a bridge someone else
runs instead; the connection's process reads which it is at its start.

**On that one, an account is spoken about on its agent's own key** (`bridgeReach`,
`child.ts`): the vault's `<service>:bridge:<agent>`, else the secret the org shares with the
bridge, `WA_BRIDGE_TOKEN` or `TG_BRIDGE_TOKEN`. It holds both ways. A pairing, a pull, a send, a
rule and an end go on the bearer of whoever owns the account, and a posted page is taken on
the bearer of the accounts it names and on no other. So agents with an account each on one
gateway never go on each other's keys, and an org whose agents all have theirs shares no
secret with it. No shell is handed one of these keys, and an agent's leaves the vault with the
agent.

A key that is not there may still come, so nothing is refused for want of one. A call about an
account with neither fails as it does on a bridge that is away, naming what is missing, and a
send is tried again; a post about it is not taken yet, and comes again. The same holds of a post
about an account whose sign-in has not written its row, which is what says whose it is. A bearer
that is not the account's is refused for good.

**An account connected by a program.** A gateway may hold accounts their owners signed in
elsewhere, and answer a pairing `paired` at once. Nobody has to be there for it, so a
connector that provisions the org's agents connects them itself (`connect/account.ts`, off
the seam):

```ts
const key = bridgeKey({ service: "whatsapp" }, "ana");
await creds.put({ key, value: { token }, agentId: "ana" });
const address = await connectAccount(
  { root, log, creds },
  { service: "whatsapp", agent: "ana", phone: "+5491100000000", mode: "self" },
);
await disconnectAccount({ root, log, creds }, { service: "whatsapp", address });
```

The agent's own key is a vault row the connector files, and files again when the key changes:
the vault is read at each call, so the new one counts from the next. The account lands as
every sign-in does (below). The service is declared when it is new, and enabled when its last
account had left it disabled. Both ends may be said again: an account that stands as it is
asked for is left alone, another `mode` pairs it again, and one that is gone is ended already.
So the connector says what should be, at each start and at each change, and reads what stands
off the rows (`extra.phone` is the number an account was paired by). A bridge that asks for a
scan or a code does not hold the account, and `connectAccount` throws that sentence. One that
may hold it later is asked again by the connector, when it sees fit.

**A session is a stream, and there is one way in.** The bridge owes an account's traffic in
the order it happened: batches of messages, edits, deletes, receipts, room lines and
typing, and the session's own words (`connected`, `logged_out`, `gap`) among them. It hands
it over a page at a time, posted to the ingest (`delivery: push`), or answered when asked
(`delivery: pull`, for an org no bridge can post to). A page is the same either way and so
is its taking (`take`, `ingest.ts`): the items in order, each batch one transaction with its
files fetched first. A page is taken once all of it is in, which a post's 2xx says, or the
next question. A log that is away, a row the sign-in has yet to write or a file still to
come takes nothing: the bridge keeps the page and hands it over again, with what is behind
it. So liquen holds no queue and tries nothing twice, a restart of either loses nothing, and
no line comes before the one it follows. What waits longer than the session's window (12
hours, unless its operator says otherwise) the bridge drops, and says so with a `gap`, which
the run log names. What is not as the contract says (`shape.ts`), or is of a kind liquen does
not know, is said there too, by its ids and never its words, and taken: only the entry or the
item it is, whose batch and page go on. That is looked at before anything else, so a failure
past it is liquen's, and takes nothing.

**What acts on a message that is not in the log** follows the log's own law, for every kind
and both services: a line (an edit, a reaction, a delete) lands naming the message's id, and
reads as one with it whenever a history brings it; a stamp on the message's row (a receipt,
the deleted mark) is let go without the row.

**A receipt** is stamped on the row of the message it names. WhatsApp says each message
read, and Telegram how far a chat was read (`up_to`): the same stamp goes on every line
before that one, the account's own when the other side read, the other side's when the
account did on another device, back to where an earlier receipt reached.

**Files** are fetched from the bridge by the name it gives them (`media/<id>`) and kept
before their line lands, a message's or the one an edit put in its place, whose line then
carries the file the message has now. The bridge downloads one from the platform as it is
asked for, so a file can be still to come, and comes only while its session is connected. One
the bridge refuses, or answers with in a header nobody can read (the type is its sender's
word), becomes a `media_placeholder` that says what it was, and so does one that has failed
for twenty minutes on end with the session connected at each try. A session that is refused or
not connected, a rate limit, a bridge that is away and a store of liquen's own that fails say
nothing of the file: the page waits for as long as they last. A history's files are named and
left on the platform. So a line's file is one the store keeps or a link (`http(s)`), and any
other address a bridge writes is read as no file at all.

**A row is one message**, so what comes back of it, an echo, a receipt or a reply, finds its
line. A send of several is a row for each, written one after another: each file, the first
with the words for its caption, then a pin, then the contact cards, together where the
platform takes them so (`messagesOf`). A row that holds several is refused. They go out in
their order: one whose elder has failed and is to be offered again waits for it, until it is
out or given up.

**A send is said once.** Each row is one `POST /sessions/{session}/dispatch` under an
`Idempotency-Key`, the row's id, and the bridge derives the platform's own message id from it.
A row offered again is answered as it was. So everything but a refusal is offered again, on
the sweeper's steps and under the same key: what the bridge says it did not send, and what
nobody can say went out, a 504 or an answer that never came, which asking again settles. A
bridge keeps a key for 24 hours, and the last step comes at seventeen. Until a try lands,
the row of such a send says it may have gone out (`status.unconfirmed_at`), and its agent is
told `not confirmed`, never `not delivered`.

**The sign-in** (`pairing.ts`). `POST /sessions` opens a pairing with the tenant, where the
traffic goes, the history it asks for and, when the sign-in says how the account is connected,
the session's rule, so an account kept to its chat with itself is heard there alone from its
first line. The platform says what the person does next:
scan a QR that rotates, type a code on the phone (WhatsApp by number), or give back the code
and the two-step password (Telegram by number). A bridge that fails to say how the pairing
stands is asked again for a minute; what it refuses ends the sign-in. Once the account is in,
main judges it against its ticket, by its address and its phone, writes the session's rule
(every chat, or `self` alone for an account connected in that mode, §1), then the row, the
membership, the account's name and the note. A session just paired may still be connecting and
unable to say the name, so an account without one is asked again when its session says
`connected`. The session of an account that is in and is not connected, refused or failed on
the way, is ended; one that a connection stands on goes on, under the rule its row says.
Signing in again replaces the session, keeps its stream and logs the old device out. `liquen
connect --remove` logs the account out through the bridge, so its devices no longer list
liquen. The row names its session as the pairing answered it, and a row that names none is
`signed_out`: its owner is told, and signs it in again.

**Names, marks and rooms.** Each line names its people and its room, and carries the chat's
marks (`muted`, `archived`), how many are in the room, whether the account is an admin there
and the community it belongs to. The crowd rule (`connect/marks.ts`) reads the counts and
drops them; the community stays as `extra.community`. A room's change is the room's own line
(§1) from whoever made it, and its identity is the change itself, so a batch handed over
again merges. An echo of our send merges by its id, and a line typed on the phone is the
account speaking. It all merges into the account's own lines: what one account says of a line
of another's is let go.

**Mind surfaces.** On an account an agent owns, its chat with itself is `mirrors.self`, and a
member's direct chat is recorded as `mirrors.dms` the first time they write there, before
that line lands: a principal's DM with the agent's own account steers it (DESIGN §4). A
member is known by their own connected account, or by the phone the platform shows against
the one the roster declares: the address itself on WhatsApp, the phone beside it on Telegram,
whose addresses are its own ids and no phones. A member hiding their number with no account
connected is nobody the classifier knows, and their DM stays the account's like any other. On
a shared account at `full` or `self` a member's DM is recorded the same way, for the member's
own agent; at `others`, which is how a new one is connected, its DMs are the shared inbox. No
group steers on either service. The mirror writes what the mind says on the shared account, so
whoever else holds its phone reads it: the number should be liquen's alone. A member whose own
number is connected has the same chat on their account too, where it is hidden and steers
nothing.

**A stranger's about text.** For a sender the book does not hold, in a direct chat or a
private group, the ingest reads what they wrote about themselves and stamps it on the first
line they write in each conversation (`sender_about`, the line's `about`). The read is
rationed on the account's own session: one at a time, three seconds apart, a week
remembered, a rate limit obeyed. A direct chat's first line waits up to four seconds for it;
no other line waits, nor any in a group, and the text rides the first one that comes once it
is known. `connections.<service>.bios: false` reads none.

**The address book** (`XiPorts.contact`) is the account's: `lookup` finds its entries by
name or number, `write` saves a person or takes them out, `profile` asks who an address
reaches and answers the name they go by and their about text. Where the bridge tells of
nobody, `write` and `rooms.open` take the address as written, and `profile` fails, which says
nothing of whether anybody is there.

**The rooms** (`XiPorts.rooms`) go through the bridge's `/chats` routes. One person unnamed
is their own chat, resolved to the address their lines arrive under (`direct` answers it
alone); one person or
a list named by `subject` is a group made with those people; a bare list of two or more is refused with the
way to name it, and so is `#name`, since a bridge makes groups alone. `members`, `add`,
`remove`, `rename` and `leave` are the platform's own, its refusals passed through, and a
seat it would not fill fails `add` naming the person. `join` enters a Telegram room by its
public handle or its invite link; WhatsApp has none to give.

**Key custody.** The session's keys move with its messages, so no fixed credential can be
lifted out of a bridge: it keeps them on the data volume, and the vault holds its bearer.
The agent touches neither. One bridge holds a session, and a second on the same socket
refuses to start: not horizontally scalable, a constraint to remember on edge.

### WhatsApp's own

Unofficial protocol: ban risk, no templates, no business features. Status and stories are
dropped, being no conversation, and so is a channel the account only follows. An
`external_id` is `whatsapp:wmw.<account>.<chat>.<sender>.<id>`, a whole WhatsApp MessageKey,
so a reaction or a quote needs no lookup.

`conversation.kind` from the jid shape (§4): individual → `direct`, group jid → `group`,
a broadcast list (`…@broadcast`) and a channel (`…@newsletter`) → `broadcast`.

**A broadcast list lands where the phone shows it.** whatsmeow reads a list's message as
the list's chat (`<id>@broadcast`, flagged a group on the live wire) with its author as
the participant; a received one is `IsIncomingBroadcast`, which whatsmeow documents as
showing in the direct chat with the sender. The bridge posts it at the list's address,
the author as `sender_address`, and the ingest places it: a message somebody sent through
their list is a `direct` line at their address, named as they are; the account's own
message to a list stays one `broadcast` conversation at the list's address. Its edits and
deletes land where it did. The row keeps the bridge's id, so a receipt for it still merges.

**A channel is a broadcast when the account runs it.** A channel (a newsletter) the
account owns or administers, by the viewer role whatsmeow reads off the channel's
metadata, is a `broadcast` conversation at its jid, its posts the account's own. One it
only follows is dropped by the bridge, in live traffic, history and the rooms feed, as
Telegram drops a channel it follows. Followers are anonymous and reactions are counts, so
no line in a channel names a reactor.

**A group's lines** carry the subject on every one, and each change WhatsApp announces is a
`room` line: a message pinned for everyone, the line's `ref` naming it and `until` when the
pin lapses; an invite link reset, with the link; a rename (`renamed` on the feed, so the
subject a group is first seen with makes none); who joined and who left, from whoever made
it, or the first who moved when someone came in by the group's link (`reason: "invite"`),
since a line with no sender is the account speaking. The account's own arrival is one too:
added, it alone joined; a group made with it in arrives with its founding roster. A removal
is resolved against the roster on the bridge, so a LID-addressed group takes it under the
JID it holds the person by. A mention of the account and the connection are the same
address, the account's own digits, so a line for the account needs no `self`.

Telegram's own is §10.

## 4. Slack — landed; two threads dangling

Live smoke passed 2026-08-12 (paste door, alter-ego dispatch, echo merge).

**The gap is read back.** Slack holds nothing for an app that is not connected — an event
with no socket to take it is gone, an HTTP delivery is retried for a few minutes — so the
ingest asks the history APIs for what it missed (`src/connect/slack/catchup.ts`): at boot
on either carrier, and when a socket comes back after more than a blip (a `disconnect`
refresh hands over to a new socket before the old closes, so it leaves no gap and asks for
nothing). The log is the cursor: the newest row at the workspace's anchors is where the
listening stopped, the newest row in a room is where that room stopped, and
`conversations.history` from there (plus `conversations.replies` for any thread whose last
reply is newer) is the gap. The rooms come from `users.conversations` on every token the
workspace has — the bot's, then each bound user's — which are also the delivery's
`authorizations`, so a room the bot is in anchors to the bot as its events do, and a DM to
the workspace stub whoever is in it; a user
token's room list is that member's membership as the wire holds it now, and the joins and
leaves the gap swallowed are mirrored from it. A room is read with the first of its tokens
that can (a channel shared from another workspace may refuse the bot and not a member); a
room none can read is skipped and said, and the rest of the gap is still published. One
live batch per workspace, each row at its message's own time (every Slack row is, live
too): a message already in the log merges and wakes nobody, the rest is owed under the
attention rules and the boot floor.
A workspace with no row was never heard and is left alone. Not read back: an edit or a
delete of a message the log already had, reactions, and replies to a thread whose root is
older than the gap. Internal (customer-built) apps keep the standard rate limits; a
commercially distributed non-Marketplace app created after 2025-05-29 reads
`conversations.history` at one call a minute, fifteen messages a call.

**The rooms are the workspace's** (`src/connect/slack/rooms.ts`, the rooms port of §1):
`open` is `conversations.open` for a direct room and `conversations.create` plus
`conversations.invite` for a named one, private when the send named a group and public
when it named a channel; `direct` is `conversations.open` asked with `prevent_creation`,
which answers the DM a user id has and opens none; `members` pages `conversations.members`,
and `join`, `leave`, `add`, `remove` and `rename` are the method of the same name, a kick one
person a call.
What the room shows of a change is Slack's own message about it, a subtype of its own —
`channel_join` (with its `inviter` when someone added them), `channel_leave`,
`channel_name` (with `old_name`), the topic, the purpose, archive and unarchive, the
posting rule, a conversion to private or public, a reminder, a locked thread, a huddle,
and each `group_` form of a private channel's — mapped to the `room` line of §1 rather
than to words the mover typed, keyed on its `ts` like any row, so the catch-up reads a
swallowed one back; a rename also teaches the name directory. A huddle is Slackbot's
message, started when posted and ended by the rewrite that gives it an end. Where Slack
has no message for a change, the event is the line: `channel_created`, `channel_deleted`
and `group_deleted`, `pin_added` and `pin_removed` (pointing at the message, `pins:read`),
`channel_shared` and `channel_unshared`, the `shared_channel_invite_*` five,
`channel_id_changed` (in the old room, naming the new), the `*_history_changed` three,
`im_created`, `call_rejected` — each keyed on its `event_ts`, or on what happens to a room
once (`created`, `deleted`), so a retry is the same line. An event that has a message twin
publishes nothing.
Every leg resolves its token as the dispatcher does (`slackTokenFor`): the agent's own
grant when the vault holds one, else the workspace bot, so the room is opened by the
grant that posts in it. A channel's name is given as Slack takes one — lowercase, `-` and
`_` kept, anything else folded to `-`, eighty at most — and the port answers the name
Slack kept. What a leg may do is the grant's consent: the bot's writes are
`channels:manage` and `channels:join` for a public channel, `groups:write` for a private
one, `im:write` and `mpim:write` for a direct room and the `:write.invites` of the room's
kind for an invite; a user's are the same acts under `channels:write` in place of the two
bot names. Both lists are the catalog's defaults (`botScopes`, `userScopes`), and a
token granted before they were asked answers `missing_scope` at the call, naming the
scope, which the leg's refusal carries; the account signs in again to grant it. The wire's
own rules pass through the same way — eight besides the opener in a direct room,
`#general` lets nobody go, a name already taken. The roster comes back as user ids, and
the harness names each the way the log knows them, from the lines they wrote on the
account. Main wires the port from boot, over the vault, so a workspace connected while it
runs has its port already there.

**The steering rooms.** On the shared bot (a bot is always shared), a channel named exactly
as a roster agent is that agent's steering room, whatever the agent owns elsewhere. The
ingest adopts it the first time the bot is met there — any line in a public or private
channel, Slack's own "joined" line the first of them (its `member_joined_channel` adopts
nothing: Slack says the arrival twice at once, and one fact gets one trigger, as Teams
adopts a chat from its lines) — writing `mirrors.rooms.<agent>` with the
channel's id before that line lands, so the line is already the room's; a rename leaves
the record where it is, and a second channel wearing the name is nobody's while the first
holds it. An agent at `reach: own` is steered from no channel: none is adopted for it, and
one recorded earlier stops steering it (§4). The bot leaving (`member_left_channel` for its
own user, `channel_left`, `group_left`, its `channel_leave` line) or the channel's archive
line patches the key away. `channel_left` is also the room's line of the account out of it,
unless the room's own leave line for the bot came within the minute before.

**The DMs with the bot.** Every `im` anchors to the workspace stub, which grants nothing of
itself, so no DM with the bot is the shared inbox. A member's is recorded there as
`mirrors.dms.<member>` the first line they write, when the bot is among the delivery's
installations (a member's DM with a colleague, seen by their own grant alone, never is):
their own agent's surface when it runs and answers to them alone, nobody's otherwise.

**Every installation a delivery reached.** Slack sends one event per app and names one
installation. When that one is a member's grant and the event carries an `event_context`,
the ingest asks `apps.event.authorizations.list` for the rest, every page, kept to the
delivery's workspace, on the delivering app's own app-level token (`api_app_id` →
`slack:socket:<app id>`), so a line the bot saw anchors to the bot and every member grant is
enrolled. The app-level token needs `authorizations:read` beside `connections:write`; the
door lists both. No token, a refusal or a failed call leaves the one Slack named, said once
per app and reason.

**A channel's size and who runs it.** Every line in a public or private channel (its
messages, reactions, deletes and room lines) carries how many members the channel has and
whether the account runs it (`conversation.members`, `conversation.admin`), the two facts
the crowd rule reads (`src/connect/marks.ts`). Both come from the `conversations.info` the
name directory already asks, with `include_num_members`: `num_members`, and `creator`. The
answer names a channel's creator and no managers, so the account runs a channel it
created: the creator is the bot or one of the workspace's user grants. The answer is held
fifteen minutes per channel, which keeps a workspace of hundreds of busy channels well
inside the method's Tier 3, some fifty calls a minute. A DM or an mpim carries neither
fact. The ingest and the catch-up publish through `marked`, which reads both against
`connections.slack.crowd`, `busy` and `follow` and drops them from the row. A line for
the account mentions, or replies to, one of the account's user ids, the bot's or a user
grant's, read off the connections map once a minute: a mention and a sender carry user
ids, never the connection's address.

Remaining:

- **The mind-alias at ingest** — aliasing the principal's Slack self-DM onto `mind:<agent>`
  requires knowing WHICH `im` is the self-DM. A management step, not derivable from message
  events.
- **Connect options** — `liquen connect slack bot` (xoxb → the workspace anchor) and
  `liquen connect slack socket` (xapp → `slack:socket:<app id>`) are separate doors: an
  identity is workspace-scoped, a carrier is app-scoped, and the ingest opens one socket
  per vaulted app token. Still open: per-agent apps for per-agent bots (one bot per app ×
  workspace), each bot shared; each app's delivery completes only its own installations.

## 5. Gmail — the mail connector, polled

Email is a **service, not a tool** (§4) and it is genuinely conversation-shaped, so it lands
in the log as one. The rows ride the GRANT — `service: google`, the account's connection —
the way calendar rows do, so one connection row and one process carry an account whole.
A **thread is the conversation**: `kind: group`, addressed by the id the mailbox files it
under (Gmail's `threadId`, Graph's `conversationId`), named by its subject with the reply
and forward prefixes off in the languages clients localize them into. Its members are
whoever the latest message went to, and each row keeps its addressing (`extra.mail`: To,
Cc, Reply-To, `References`), so a reply is a reply-all to the thread's latest message the
log knows the recipients of, Reply-To answering for the sender. A first send
(`send(to: <addresses>, subject:)`) opens a thread, and the row moves to the one the wire
filed it in. `external_id` is `mail:<account>:<Message-ID>`: each mailbox holding a
message keeps its own copy, in its own thread. An inbound `In-Reply-To` is the row's
`reply` reference. The body is the plain text with its quoted history cut (`stripQuotes`: the
`On … wrote:` attribution, Outlook's separator, a forwarded header block, a trailing `>`
block); an HTML-only body is read as words. Attachments are file parts kept in the object store;
inline images are not attachments. All of that is `src/connect/mail.ts`, shared with
Outlook: a mail connector is its wire, nothing more.

- **Ingest**: a poll on the mailbox's `historyId` (`history.list`, `messageAdded` records,
  a message in INBOX or SENT and not DRAFT), each listed message read in full; a first run
  takes the profile's id and publishes nothing; a `404` on the start id drops the cursor.
  Gmail's history is mailbox-wide, so a grant has one cursor. Pub/Sub **pull** is the edge
  tier's carrier for the same map/publish — a wake, not a payload (§2).
- **Dispatch**: `messages.send` with a MIME the harness authors (`raw`), its `Message-ID`
  minted in the account's domain, so the send stamps its own `external_id` and the SENT
  copy comes back through the poll as the echo that MERGES (§4). A reply carries
  `In-Reply-To`/`References` and the thread's `threadId`; the send answers with the
  `threadId` Gmail filed it in. A new thread is `send(subject:)`. Mail has no edit, delete
  or reaction: those sends fail with a 400 rather than vanish.
- **Scopes**: `gmail.readonly` + `gmail.send` in the defaults; the poll runs only on a grant
  whose recorded consent carries a read scope, so a grant from before mail keeps its
  calendar and takes mail on re-consent.
- **Shared inbox** (`hi@org`) = an ownerless grant every agent reads; personal = that
  principal's. Double-answer coordination is left to coexistence-yield (§4) until observed
  to fail.

**Cost/gating**: `gmail.readonly` is a **restricted** scope — a *public* app faces Google
verification plus an annual CASA security assessment. **The BYO-app-per-org pattern dodges
this**: an org-internal app in the org's own GCP project needs no verification — the same
shape as the Slack manifest prefill link (§4, "BYO-app per org"). Confirm the current
exemption wording before the org tier.

## 6. Google Calendar — a tool with an event STREAM, not a conversation

This is the one that does not fit the conversation mould, and it is not forced into it: a
calendar is fan-out, not a room anyone is in, and an event has no thread and no reply.

**Shape: tool + stream.**

- **Tool**: the agent's own `gws` in bash, on the grant the proxy fronts — list, create,
  update, delete, invite. The connector sends nothing to a calendar.
- **Stream** (`src/connect/google/calendar.ts`, over the shared grammar in
  `src/connect/calendar.ts` and the poller in `src/connect/poll.ts`): each change is a row
  in the calendar's own conversation — `kind: broadcast`, addressed at the calendar's true
  id (`primary` resolves to the grant's address) — voiced by the event's creator. A create
  is a message keyed `calendar:<cal>:<id>`; an edit is its own row, `action: "edit"` at the
  create; a cancellation is a delete row plus `deleted_at` on the create. The calendars are
  `connections.google.calendars`, `primary` by default.

**The carrier is a poll.** The cursor is Calendar's `syncToken` (a first run harvests one
from `events.list` at `timeMin = now` and publishes nothing; a `410` drops it), and the sync
does not label a change, so it is read off the resource: `cancelled` ⇒ delete, `updated`
past `created` ⇒ edit, else create. `events.watch` requires a publicly reachable HTTPS
endpoint with a valid CA cert — self-signed, untrusted, revoked, or hostname-mismatched
certs are explicitly rejected — so it is the edge tier's carrier for the same map/publish,
a wake that re-syncs with the token (§2).

**A calendar is an alarm clock.** This item and PROJECT #10 are the same feature seen from
two sides: "meeting in 10 min" is precisely the open question there — *"what event type
carries a wake that must INFORM, since an alarm only re-derives what's owed"*. Build them
together.

## 7. Microsoft — one Entra app, one Graph token, three surfaces

Google's shape at Microsoft's wire (`src/connect/microsoft/`): the `app` door pastes an
Entra app registration (client id, secret, the tenant it lives in) into the vault; the
`account` door serves one delegated sign-in at `login.microsoftonline.com/<tenant>` and
writes the grant — `microsoft:<upn>`, `refresh_token` + `access_token`, fronted to agent
bash as `MICROSOFT_GRAPH_TOKEN` toward `graph.microsoft.com` alone. The broker refreshes at
the tenant's token endpoint and keeps the rotated refresh token. The declared section
runs one process (`src/connect/microsoft/run.ts`): the mail and calendar polls, the mail
dispatch, and Teams in and out.

**The agent's tool is `fetch` and a skill** (`src/seed/system/skills/microsoft-graph.md`,
laid into `data/system/skills/` by `liquen connect microsoft app`, so an org carries it iff it
connected Microsoft).
Nothing from Microsoft plays `gws`'s part: the Graph CLI `mgc` is retired (2026-08-28);
the PnP `m365` CLI has no token-from-env mode — its only route through the proxy is a
seeded token cache, at ~360 MB of `node_modules` and a second of startup, and its escape
hatch `m365 request` is `fetch` again; Work IQ mints tokens for its own service, not Graph,
and is licensed apart. Graph is plain REST whose paging and delta hand back complete URLs,
so the discovery a CLI would add is a page of paths the skill carries. A `graph` shim
beside `fetch` is the upgrade if paging proves clumsy for the model.

**One token, one audience.** A Graph token is spendable at Graph only; SharePoint and
Exchange Web Services would each be another token from the same sign-in, and a grant row
fronts one. Everything below stays inside Graph.

**Consent.** Per-permission and cumulative: a later ask for `Mail.Send` adds to a grant
that began as calendar. `Chat.ReadWrite`, `ChatMessage.Send`, `ChannelMessage.Send`,
`Mail.*`, `Calendars.*` need no admin in Graph's own table, but Microsoft's managed
default consent policy withholds most of them from a member's own consent, so a BYO app
per org should expect its admin to grant them on the registration once.
`ChannelMessage.Read.All` is admin-only outright. Personal accounts (outlook.com) reach
mail and calendar, never Teams, and only through a registration whose audience includes
them.

### Outlook mail + Outlook Calendar — the cursor connector, Graph flavour

Delta queries and polling are within Outlook's terms. **Mail** is `/me/mailFolders/<folder>
/messages/delta` on Inbox and Sent Items — the two sides of every conversation — one
deltaLink per folder on the grant, asked for ids alone and each id read back in full with
`internetMessageHeaders` (the `In-Reply-To` and `References` come only on a single
message's read), its `conversationId` the thread it is filed in, and the body as text
(`Prefer: outlook.body-content-type`); a first run
asks `$filter=receivedDateTime ge now` and publishes nothing; an `@removed` is a message
leaving the folder, not one unsaid, and publishes nothing; attachments come with their
bytes in the folder's `attachments` listing, `isInline` ones left out. Sending is `POST
/me/messages` with the MIME itself as the base64 body, which makes a draft — Exchange files
it by the `References` header, and the answer carries its `conversationId`, the thread the
row stands in — then `POST /me/messages/<id>/send`; a draft the send refuses is deleted.
The draft needs `Mail.ReadWrite` beside `Mail.Send`, and a grant without it fails the send
naming the scope. The copy in Sent Items comes back through the poll under the Message-ID
the MIME already wore. The mapping is `src/connect/mail.ts`, shared with Gmail (§5).

For the **calendar** the feed is the events delta — `/beta/me/calendar/events/delta
?startDateTime=now`, the one Graph feed that runs from a point forward, unbounded, and
lists series masters and single events, which is Google's `syncToken` shape. Its rows carry
only `id`/`type`/`start`/`end`, so each change is one `GET /v1.0/me/events/<id>` for its
content, asked in UTC as text; a removal is `{id, "@removed"}` and needs none. The `/beta`
prefix is the feed's address; the resource read back is v1.0's. (v1.0's own
`/me/calendarView/delta` is bound to a fixed window for the life of its token, expands
series into instances, and reports an event created *outside* the window as `@removed` —
a create indistinguishable from a delete.) The cursor is the `@odata.deltaLink`, kept on
the grant; a `410` re-bootstraps. The mapping is shared with Google in
`src/connect/calendar.ts` — the row grammar — over the poller both kinds share
(`src/connect/poll.ts`: the cursor, the sweep, the resident loop), so a connector is its
wire and its pruning, nothing more. Push (subscriptions on `/me/messages`, `/me/events`,
~7-day lifetime, basic notifications) is the edge tier's carrier for the same map/publish.
Ceilings: 10,000 requests per 10 minutes and 4 concurrent per mailbox.

### Teams — delegated Graph, pushed

The member's own leg, on the same grant as mail and the calendar (`src/connect/microsoft/
teams.ts`): a delegated subscription reads what the member sees and the member's token
posts as them. The Teams APIs are unmetered (no Azure billing, no payment model, nothing to
register beyond the app), and their terms allow a poll **once a day**, so the ingest is a
Graph **change notification** or nothing.

**The subscriptions.** One per grant over every chat the member is in
(`/users/<oid>/chats/getAllMessages`, `Chat.ReadWrite`) and one per channel of every team
they are in (`/teams/<team>/channels/<channel>/messages`, `ChannelMessage.Read.All` — a
permission a tenant's admin grants on the registration). A channel subscription is one per
channel for the whole app: the first grant to reach it holds it, the others meet a 409 and
leave it. Each lives 4,320 minutes at most; the shared sweep (`connect/poll.ts`) creates
the missing ones, renews those inside their last day, lists teams and channels again once
an hour for new ones, and records each on the grant (`extra.teams_sub`, by resource path:
id, expiry, and the `clientState` secret its notices must echo). Lifecycle notices ride
the same endpoint: `reauthorizationRequired` renews, `subscriptionRemoved` drops the record
so the sweep recreates, `missed` is said on stderr.

**The carrier.** Graph pushes to a public HTTPS endpoint only — it validates it at
subscription time (`POST ?validationToken=…`, answered plain within ten seconds) and
expects a 2xx within three seconds on every notice. So it dials the org's public door,
`<edge.publicUrl>/microsoft/ingest`, and the ingest serves its socket behind it: a
webhook `(Request) => Response` that echoes the handshake, checks each notice's
`clientState` against the record, acks 202 and reads the message back behind the ack.
Each record carries the address it was made for, and the sweep deletes and remakes one
made for another. No `publicUrl` ⇒ nothing is subscribed, the dispatch still sends, and
the boot says so once. Event Grid is not this carrier: its delivery has no `created`
change type, and it needs an Azure subscription and a second token audience.

**A shared account.** At `full` it is subscribed as a member's is. A oneOnOne with it lands
only as a member's DM their own agent takes: any other, and one whose chat Graph could not
tell of, lands nowhere. A channel it is in, named exactly as an agent, is that agent's steering
room, recorded off the hourly listing by id and let go when the account is out of it. Its one
subscription may be another grant's, and then its lines anchor to that account: the room is
met there all the same, since a Microsoft account is matched on its domain.

**The rows.** A notice carries the resource path and nothing else (the rich form needs a
certificate and shortens the lifetime), so each is one `GET` of the message. A chat is a
conversation addressed by its id — `direct` when Teams calls it oneOnOne, `group` when it
is a group chat (a roster under a topic) or a meeting's — named for the other member, the
topic, or the other members; a channel is `<team id>/<channel id>` — `channel` when
standard or shared, `group` when private — named by its own name ("General"), its team's
name on every line of it as `extra.community`. The kind is asked of
Graph once per place per process and stamped onto the rows the place already has
(`stampKind`), so a room labelled before reads as Teams describes it now. A channel reply is
a `reply` to its root; a chat is flat, and a quoted reply there (`messageReference`) names
the message it answers. `external_id = teams:<address>:<id>`, so the same message reaching
two members' subscriptions merges, as does the member's own send with its echo. An edit is
its own event keyed by the edit's time, a delete marks the row and adds a delete event, a
reaction (an `updated` that edited nothing) is one `add` per reactor keyed by who and
what — a notice repeated lands once. The sender is the Teams user id; one that is a grant's
`oid` is that grant's owner (`agent.id`), and anyone else is the roster member declaring the
email the chat lists for them. The member whose subscription delivered a chat is a member
of it. The body is HTML: `<at>` becomes `@Name` and `payload.mentions`, `<emoji>`
its glyph, a hosted image (a pasted screenshot) its bytes in the object store, a `reference`
attachment its bytes through `/shares/<encoded url>/driveItem/content` (`Files.ReadWrite`),
or a link in the words when the grant cannot read it.

**A room's size and who runs it.** A group chat's and a channel's lines carry how many
members the roster lists and whether the account owns the place (`conversation.members`,
`conversation.admin`), the two facts the crowd rule reads (`src/connect/marks.ts`). Both
come off the members the directory already asks for with the name: a chat's
`$expand=members`, a channel's `/members`, where `owner` among a member's `roles` makes
them an owner. A group chat made through Graph lists its members as owners, so such a
chat reads as one the account runs. A oneOnOne carries neither fact. The
ingest and the catch-up publish through `marked`, which reads both against
`connections.microsoft.crowd`, `busy` and `follow` and drops them from the row. A line
for the account mentions, or replies to, the account's own user id: its grant's `oid`,
read off the vault once a minute.

**The dispatch.** Common markdown becomes Teams' HTML (`<b>`, `<i>`, `<s>`, `<code>`,
`<pre>`, `<a>`, `<br>`), a claimed `@Name` an `<at id>` with its `mentions` entry. A channel
reply posts under the referent's root; an edit is a `PATCH`, a delete a `softDelete`, a
reaction `setReaction`/`unsetReaction` with the glyph. A local file is uploaded first — to
the channel's own folder (`filesFolder`), or to the account's OneDrive under `liquen/` with
an organization view link — and rides as a `reference` attachment whose id is the item's
eTag GUID; an external link joins the words. The response's `id` and `from.user.id` stamp
the row.

**The gap is read back.** Graph retries a notice it could not deliver for a few hours and
a subscription lives three days; past either, the gap is only in the messages. So the
ingest reads it at boot (`createTeamsCatchUp`), with or without a public door — the one
poll the terms allow, once per process. Per grant, from the newest Teams row the log holds
for it (mail and calendar rows share the connection and do not count): `/me/chats` newest
first with `lastMessagePreview`, stopping at the first chat that last spoke before the
gap, and each chat's messages by `lastModifiedDateTime gt` its own newest row; then every
channel of every joined team, roots with `$expand=replies` in the listing's order (newest
chain first) until a chain that last moved before the gap. Through the same mapping, one
live batch per grant. A message the log already holds is told only what changed on it:
its edit when newer than the row, else its reactions, else its deletion; a deletion of a
message never heard is nothing. A grant with no Teams row was never heard and is left
alone.

**The rooms are the member's** (`src/connect/microsoft/rooms.ts`, the rooms port of §1):
every leg rides the account's own grant, the token the dispatcher posts with, so the room
is opened by the grant that speaks in it. `open` with one person and no name is the
oneOnOne chat of the two, found or made (`POST /chats`); a longer unnamed list is refused,
since a group chat is made anew on every call and is named by its topic — so a named
`group` is a group chat under that topic (no `:`, 250 at most), the member first among
its people. A `channel` lives in a team, so it is asked for as `#Team / Channel`: the team
found by name among `/me/joinedTeams`, the channel made standard in it (fifty characters,
the ones Teams keeps out folded away) and answered by its own name, as its lines are
named; its people are the team's, and the list reaches those of them in the team. `members` pages the chat's or the channel's roster and answers user
ids with the names Teams shows; `add` is one `POST …/members` a person (a chat member
sees the whole history), `remove` and `leave` find the membership id on the roster and
`DELETE` it; `rename` is the chat's topic or the channel's display name. What the room
shows of a change is Teams' own `systemEventMessage` about it — members added, joined,
deleted or left, the chat or the channel renamed — mapped to the `room` line of §1 from
Graph's `initiator` (or the one who moved, when there is none), keyed on the message id;
any such change makes the place asked of Graph again, its name and its members. Any other system event is no row. Nobody joins a
chat or a channel by their own hand on Teams, so the port has no `join`; a standard
channel's roster is its team's, and Graph refuses a membership leg there in its own
words. What a leg may do is the grant's consent — `Chat.Create`, `ChatMember.ReadWrite`,
`Channel.Create`, `ChannelMember.ReadWrite.All`, `ChannelSettings.ReadWrite.All`, all in
the catalog's default `scopes`, the last four the tenant admin's to consent to — and
Graph answers a call short of one with a 403 that does not always name it, so the leg's
refusal names the permission it needs and the remedy: the account signs in again. Main
wires the port from boot, over the vault and a grant broker of its own.

Ceilings: reading is 1 rps per chat or channel; 10,000 Teams subscriptions per tenant
across all apps.

## 8. Order of work

1. **WhatsApp via the bridge** — biggest reuse, **no new mechanism**, and it closes the
   steering-from-anywhere story (PROJECT v0.2 #10). Pure ports work.
2. **Scheduler / alarms** — PROJECT #10, promoted: a prerequisite for everything below,
   not a peer item. Its first job stays the liveness floor (§2).
3. **Gmail** — landed as a poll on `historyId` with the send as an authored MIME; the
   pull carrier remains the edge tier's.
4. **Google Calendar** — reuses (3)'s cursor; adds the tool-plus-stream shape and the
   poll-vs-watch tier asymmetry; converges with (2).
5. **Microsoft trio** — the door, the Graph skill, the Outlook calendar poll and Outlook
   mail landed on the grammars (3) and (4) share; Teams landed on delegated Graph, pushed
   to the org's public door and kept alive by the same sweep.

## 9. Sources (checked 2026-08-06)

- Google Calendar push notifications — https://developers.google.com/workspace/calendar/api/guides/push
- Gmail push notifications — https://developers.google.com/workspace/gmail/api/guides/push
- Microsoft Graph change notifications (supported resources, lifetimes, latency) —
  https://learn.microsoft.com/en-us/graph/change-notifications-overview
- Teams API payment models and licensing — https://learn.microsoft.com/en-us/graph/teams-licenses
- Graph permissions reference — https://learn.microsoft.com/en-us/graph/permissions-reference
- Graph CLI retirement — https://devblogs.microsoft.com/microsoft365dev/microsoft-graph-cli-retirement/
- CLI for Microsoft 365 — https://github.com/pnp/cli-microsoft365 (`src/Auth.ts`, `src/request.ts`)
- Graph notifications via Event Grid — https://learn.microsoft.com/en-us/azure/event-grid/subscribe-to-graph-api-events
- `open-bsp-whatsmeow` and `open-bsp-gotd`: README, `API.md`, `CONTRACT.md`

## 10. Telegram: what is its own

A Telegram account, a person's or the org's, is connected as the account itself, over
MTProto: what its phone sees, the connector sees, and the session is shown under Telegram →
Settings → Devices. The connector is the bridged one of §3; here is what only Telegram has.

**The application.** `liquen connect telegram app` asks for an application's api id and hash
(my.telegram.org → API development tools) and stores them as `telegram:app`. The bridge
liquen runs signs every session of the org in as that application; one someone else runs
has its own. `liquen connect telegram [agent]`, or `--shared`, signs an account in: a QR
code to scan (Settings → Devices → Link Desktop Device), or with `--phone` the code Telegram
sends, then the two-step password when the account has one.

**The history takes a bridge of v0.3.0 or later.** An earlier one, where `bridgeUrl` names it,
brings none with the pairing (`history.at_pairing`), and the account starts with its live lines.
The bridge keeps how far it has brought each chat, so an import goes on after a restart, and it
goes no faster than liquen takes it.

**Addresses.** The connection is the account's user id. A conversation is its marked id,
as Telegram's own clients spell it: a user's id, `-<id>` for a basic group, `-100<id>`
for a supergroup or a channel. `conversation.kind` comes from the chat's type: a user is
`direct`, a basic group or a supergroup a `group`, a supergroup with a public handle a
`channel`, and a channel the account posts in a `broadcast`. A channel the account only
follows is a newsletter, and nothing of it is published. A forum is one conversation: its
topics are not told apart.

**`external_id`** is `telegram:tgd.<account>.<chat>.<message id>`. An edit is its own event
under its own id. A delete in a direct chat or a basic group names the message alone; the
bridge finds its chat, and the ingest reads it off the row where it could not.

**Room lines** are Telegram's service messages: created, added, joined, left, the title,
the photo, a pin (pointing at its message), the disappearing timer, a call, a move to a
supergroup (`moved`). One with no word in the vocabulary rides `changed` under Telegram's
own name. A person joining Telegram is no room's change and makes no line.

**Telegram's own chats stay on the phone.** An account's login codes come to it as ordinary
messages, from `777000` and three accounts more (`333000`, `42777`, `489000`). Nothing of those
chats leaves the bridge, live or past, so no agent reads a code, and a `send` there fails as
one to a chat nobody knows.

**Reactions.** Telegram says the whole set a message wears, and the bridge says what changed
in it. A custom emoji is named `custom:<id>`, having no character. Telegram keeps one glyph
per person, so the agent's takes the place of the account's own.

**A forward is Telegram's own.** It marks as forwarded only what it forwards itself, so the
bridge forwards the message the send names, and the content goes aside. WhatsApp marks the
content it is given.

**First contact is by handle.** `@name` is a shape `send` takes, and Telegram is the wire
that takes it. The dispatcher sends to the handle, and the row moves to the chat the
message landed in.

**Text.** Telegram carries plain text beside its entities, counted in UTF-16 units; the
ingest writes them as markdown, and the bridge reads the markdown of a send back into them.
A message takes one contact card, so several go out as a message each.
