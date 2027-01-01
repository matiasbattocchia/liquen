/**
 * main.ts — the process (DESIGN §2). The only long-running piece.
 *
 * main holds the subscriptions, and does NOTHING else:
 *
 *   for (const agent of agents) agent.log.subscribe((event) => xi(agent, ports, event))
 *
 * EACH agent tails the log through its own scoped port (§6) — so delivery itself is policy-
 * filtered, the way a Supabase Realtime socket only carries rows RLS lets you see. main is a
 * MESSENGER between the log and the agents: it does not inspect events and takes no decision
 * — the visibility filter belongs to the store boundary (`scoped`), and the class gate
 * (`relevant`, free: no read, no lease) belongs to xi. No queue and no coalescing either: the
 * turn lease is the concurrency control, redundant invocations bounce off it, and the
 * survivor's window read sees everything. At boot main invokes with no trigger; from then on
 * **the loop is the log** — a turn's own writes are the next wake, and they land atomically
 * with its lease release (§2), so the cycle never depends on anything main remembers.
 *
 * That's one delivery per readable event per agent, and only what passes `relevant` costs
 * anything — both filters are pure predicates over one row, exactly what the DB tier splits
 * into RLS + a trigger's `WHEN` clause to skip the invocation itself (§9). Where the WORK is
 * decided never moves: it is always a log query, in xi.
 *
 * The one thing main keeps is `outstanding`: the in-flight invocations, so `stop()` can await
 * them. Lifecycle, not scheduling — teardown closes the sandbox and the log, and neither
 * may happen under a live turn.
 *
 * One subscription is not an agent's: the mind-alias mirror (§4), which rides the RAW log
 * because it joins across a boundary the scoped ports hide from each other. It lives here
 * for the same reason the agents do — it needs a log and nothing else, no socket and no
 * credential, so a process of its own would only be a lifetime nobody watches. The
 * connectors are the opposite case and stay outside: an ingest holds a port, a dispatcher
 * holds a token.
 */

import {
  type AgentConfig,
  answerCall,
  builtFrom,
  type Decision,
  OWN_TOOLS,
  relevant,
  xi,
  type XiPorts,
} from "./xi.ts";
import { hhmm, ownComplex, ownVoice, silenced } from "./render.ts";
import { LOCAL_CONNECTION, MIND, sessionAddress } from "./session.ts";
import { historyFor, type Policy, policyFor, scoped } from "./policy.ts";
import {
  configOf,
  type Host,
  type Runner,
  runnerFor,
  type Seams,
  thinkingThrough,
} from "./runner.ts";
import type { Log, UsageRow } from "./store/log.ts";
import { databaseOf, storeAt } from "./store/mod.ts";
import { isKmsKey, keyPath } from "./store/seal.ts";
import { type Clock, tick } from "./tick.ts";
import { retain, retainedLine, RETENTION_EVERY_MS } from "./retention.ts";
import { reportSends, resumeUnended, shellUpdate, updateDraft } from "./late.ts";
import { enroll, route } from "./route.ts";
import type { ConnectionRow } from "./store/connections.ts";
import type { AgentRow } from "./store/agents.ts";
import { bringSystemDocs, type Brought, seedAgent, seedOrg } from "./store/seed.ts";
import { release, VERSION } from "./package.ts";
import { kept } from "./transport/kept.ts";
import {
  checkProvider,
  leaveOwed,
  metered,
  type ModelTransport,
  providerOf,
  takeOwed,
  transports,
  vaultKeys,
  WARM_MS,
  type Warmth,
  warmth,
} from "./transport/mod.ts";
import { openCloudflareSandbox, openLocalSandbox, type SessionUpdate } from "./sandbox.ts";
import { BRIDGES, reachBridges } from "./connect/bridges.ts";
import { bridgeContact } from "./connect/bridge/contact.ts";
import { bridgeRooms } from "./connect/bridge/rooms.ts";
import { messagesOf, sendThrough } from "./connect/bridge/dispatch.ts";
import type { BridgeKind } from "./connect/bridge/kind.ts";
import type { Reach } from "./connect/bridge/session.ts";
import { machine } from "./awake.ts";
import { slackRooms } from "./connect/slack/rooms.ts";
import { slackTokenFor } from "./connect/slack/dispatch.ts";
import { teamsRooms } from "./connect/microsoft/rooms.ts";
import { createGrantBroker } from "./proxy/grants.ts";
import { entry } from "./entry.ts";
import { claim, MAIN } from "./stop.ts";
import { openRunLog, sayConsole } from "./runlog.ts";
import { runDir } from "./run.ts";
import { createMirror } from "./connect/mirror.ts";
import { createPresence } from "./connect/presence.ts";
import { createTranscriber } from "./processors.ts";
import { type DoorAgent, installDoors, type Status, type Tune } from "./door.ts";
import { readTurns, turnLine } from "./turns.ts";
import { loadMediaBlock, memoizedLoader } from "./store/media.ts";
import { collect } from "./store/storage.ts";
import type { Cause, Delta, Event, EventId, PresenceLevel } from "./types.ts";
import { checkToolDocs } from "./tooldoc.ts";
import { type BashInput, bashShape } from "./exec/bash.ts";
import { degradedNetwork, pathNotice, shownFolder } from "./exec/bubble.ts";
import { DOC_TOOLS } from "./exec/docs.ts";
import {
  DEFAULT_BACKLOG_HOURS,
  DEFAULT_BASH_WAIT_MS,
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_PRESENCE,
  DEFAULT_WARM_HOURS,
  disabled,
  findRoot,
  isDisabled,
  orgFlag,
  orgOf,
  parseDeclared,
  readFile,
  settingsOf,
  STOP_TIMEOUT_MS,
  TICK_MS,
} from "./config.ts";
import { declareConnection, IDLE_DAYS, idleAgents } from "./roster.ts";
import { reconciled } from "./reload.ts";
import {
  createSignIns,
  ends,
  type SignInAsk,
  type SignInFlow,
  type SignIns,
  type Word,
} from "./connect/signin.ts";
import { googleSignIn } from "./connect/google/signin.ts";
import { microsoftSignIn } from "./connect/microsoft/signin.ts";
import { slackSignIn } from "./connect/slack/signin.ts";
import { createWhatsappSignIn } from "./connect/whatsapp/signin.ts";
import { createGithubSignIn } from "./connect/github/signin.ts";
import { createTelegramSignIn } from "./connect/telegram/signin.ts";
import { createMercadopagoSignIn } from "./connect/mercadopago/signin.ts";
import { createTokenSignIn } from "./connect/token/signin.ts";
import { connectSpec, connectTool } from "./exec/connect.ts";
import { AGENT_SPEC, agentTool } from "./exec/agent.ts";
import { artifactsPort, PUBLISH_SPEC, publishTool } from "./exec/publish.ts";
import { ARTIFACT_SWEEP_MS, createArtifacts, listArtifacts, sweepArtifacts } from "./artifacts.ts";
import { createServers, socketOf } from "./artifact-servers.ts";
import { artifactsSocket } from "./edge.ts";
import { serveSocket } from "./connect/serve.ts";
import { classifyFloors, ensureUser, requireTools, sealSystem } from "./users.ts";
import { createSecrets } from "./secrets.ts";

/** How many rows of a session's room the turn's line reads back at a time: a turn is a
 *  few rows per step, and the walk pages further when one runs longer. */
const TURN_PAGE = 500;

/** How often the store is swept of what no event references (`collect`). */
const COLLECT_MS = 3_600_000;

export interface MainConfig {
  dir: string; // the org's data root (§9): log/ · system/ · shared/ · agents/
  /** The org's root. Its `config.yaml` was applied to the store by whoever raised main,
   *  and the org is what the store holds: the roster's rows, each agent's settings
   *  resolved over the org's — agentId = the row's name, the session's conversation =
   *  `mind@<name>`. */
  root?: string;
  /** One agent per principal, given in code and run as given (tests). The `Policy` half
   *  (using/check, §6) never reaches xi: main lifts it into the agent's scoped log —
   *  locally a wrapper, on Postgres a credential. */
  principals?: (AgentConfig & Policy)[];
  /** How far back the clock's passes look for what is owed, in hours (§5); the org's
   *  `backlogHours` when omitted. */
  backlogHours?: number;
  /** Dev/test seam: connection rows UPSERTED at boot (never deleted — connections are
   *  runtime data, §4: an OAuth callback or pairing flow binds them while the org runs;
   *  `liquen connect` is the real writer). */
  connections?: ConnectionRow[];
  apiKey?: string; // Anthropic; default: env ANTHROPIC_API_KEY (Google reads GEMINI_API_KEY)
  /** Dev/test seam: the shutdown grace (`STOP_TIMEOUT_MS`) — so a test can watch a wedged
   *  turn be abandoned without sitting out the real one. */
  stopTimeoutMs?: number;
  /** How long a world trigger waits for the rest of its burst before the turn runs, in ms
   *  (§2); 0 disables. Default 5s — see the debounce in the fan-out. */
  debounceMs?: number;
}

export interface Main {
  log: Log; // producers (connections, the CLI) publish here
  /** Live door connections — what an attachment-derived lifetime reads (the ephemeral
   *  entry below; `liquen start`'s daemon never reads it). */
  attachments(): number;
  /** Stop the org's main. `jobs: "end"` (the default) kills what the agents' commands left
   *  running: the org itself was stopped. `"leave"` leaves it running for the next main to
   *  adopt: main restarts (§9). */
  stop(opts?: { jobs?: "end" | "leave" }): Promise<void>;
}

/** Boot the org: open the substrate, poke every agent, tail the log, fan out. */
export async function start(
  config: MainConfig,
  overrides: { transport?: ModelTransport } = {}, // tests inject a scripted model edge
): Promise<Main> {
  // resolve the data root to ABSOLUTE once: every path that reaches the model (the bash
  // workspace, doc pull paths) must survive a cwd change — the data root is a relative path
  await Deno.mkdir(config.dir, { recursive: true });
  const dir = await Deno.realPath(config.dir);
  runDir(dir); // its sockets, its owed replays: the harness's alone (run.ts)
  // the store is where the file's `deployment` says (§9); a process with no root (tests)
  // runs on the local engine under its data root
  const declared = config.root ? await readFile(config.root) : parseDeclared("", dir);
  const { deployment } = declared;
  const store = storeAt(
    databaseOf(
      dir,
      deployment.database,
      deployment.docs,
      deployment.storage,
      deployment.vaultKey,
    ),
  );
  // a harness running as root gives Linux to its agents (users.ts): the floors get their
  // owners before anything is laid on them
  await requireTools();
  await classifyFloors(dir);
  const log = await store.log();
  const docs = await store.docs(); // the doc cascade, files or the table (§8, §9)
  // the media port (§5): the object store's bytes, and a local file's, remembered across
  // every agent this process renders
  const storage = store.storage();
  const media = memoizedLoader((uri) => loadMediaBlock(uri, storage));
  // the store IS the org (§9): no explicit principals ⇒ the roster's rows are the agents
  const derived = config.principals === undefined; // …and gets the connections-map policy (§6)
  // the org is what the store holds: whoever raised main applied the file first (§9).
  // Explicit principals (tests) are rows too: policy derives from rows (§6), the ingest
  // classifier scans the handles (email/phone → member), and render names members by
  // them (§5).
  if (!derived) await log.putAgents(config.principals!.map(rowOf));
  const readOrg = async () => orgOf(deployment, await log.config(), await log.agents());
  // the org as it stands, read on each use: a turn, a tick and a sign-in each start by
  // asking the store's config version (`refresh`), and read the org again when it moved.
  // An agent's settings resolve its own scope over the org's when they are read
  let version = await log.configVersion();
  let org = await readOrg();
  // the org's sections as main reads them; explicit principals (tests) carry their own
  // settings and read none. `deployment` is the file's, taken at start
  const catalog = () => derived ? org : null;
  // what a caller passes in code rides beside the row — a policy, a compiled gate, a
  // retry pace: seams, and no row carries a function.
  const inCode = new Map((config.principals ?? []).map((p) => [p.agentId, p]));
  // the config a session of the agent runs with, and the provider it thinks through: a
  // principal given in code runs as given, a row runs on what the store resolves
  const configFor = (row: AgentRow, sessionId: string): AgentConfig => {
    const given = inCode.get(row.agentId);
    if (!given) return configOf(row, org, sessionId);
    const { using: _using, check: _check, ...own } = given;
    return { ...own, sessionId, cache: providerOf(undefined).cache };
  };
  const providerFor = (agentId: string) =>
    inCode.has(agentId) ? undefined : settingsOf(org, agentId).provider;
  // every row main has met, running or paused, and each running agent's part, held by
  // agent so one comes up, goes down or changes while the others run on
  const rows = new Map<string, AgentRow>();
  const minds = new Map<string, Runner>();
  const subs = new Map<string, () => void>();
  const seamsOf = (agentId: string): Seams => {
    const p = inCode.get(agentId);
    return {
      ...(p?.gate ? { gate: p.gate } : {}),
      ...(p?.retryDelaysMs ? { retryDelaysMs: p.retryDelaysMs } : {}),
    };
  };
  // the session's VIEW of the log (§6): reads, writes, and the tail all go through it.
  // A folder-declared org's policy is the connections map (live read-through lookups),
  // and a named session's always is; an explicit principal's mind carries its own (tests)
  const policyOf = (agentId: string, sessionId: string): Policy => {
    if (derived || sessionId !== MIND) return policyFor({ agentId, id: sessionId });
    const p = inCode.get(agentId);
    return { using: p?.using, check: p?.check };
  };
  // the mind is a ONE-MEMBER conversation (§6): seeding it as membership is what makes
  // "own mind readable, others' invisible" plain branch-3 policy, no special case. EVERY
  // row has the room — a paused agent's is what its door still reads (§4)
  const enlist = (agentId: string) =>
    log.upsertMemberships([{
      service: "local",
      connection: LOCAL_CONNECTION,
      conversation: sessionAddress(agentId, MIND),
      agentId,
      sessionId: MIND,
    }]);
  for (const row of await log.agents()) {
    rows.set(row.agentId, row);
    await enlist(row.agentId);
  }
  const running = () => [...rows.values()].filter((row) => row.runs !== false);
  // where the last run left off: the newest row in a room of the org's own, read before this
  // run writes one. A line a surface took in after it was never mirrored (§4). An org that
  // never ran has none, and starts mid-stream, at the newest row of any
  const left = ((await log.read({ service: "local", limit: 1 })).at(-1) ??
    (await log.read({ limit: 1 })).at(-1))?.id ?? "";
  if (config.connections) await log.upsertConnections(config.connections);
  // the org's docs: its scaffolds laid where missing, the release's words brought (§9).
  // What only a person can settle is left as the org has it, and named at every boot
  await seedOrg(docs.bed);
  const brought = await bringSystemDocs(docs.bed, log);
  sayBrought(brought);
  await log.setManifest({ release: VERSION });
  // the sign-ins main can hold, one flow per service: what the `connect` tool offers
  const flows: Record<string, SignInFlow> = {
    google: googleSignIn,
    microsoft: microsoftSignIn,
    slack: slackSignIn,
    whatsapp: createWhatsappSignIn(),
    github: createGithubSignIn(),
    telegram: createTelegramSignIn(),
    mercadopago: createMercadopagoSignIn(),
    token: createTokenSignIn(),
  };
  // every builtin tool's words are a doc the org may edit (tooldoc.ts): one that disagrees
  // with its schema stops the start here, named, before any turn reads it
  if (running().length > 0) {
    const ctx = { agent: running()[0].agentId };
    await checkToolDocs(
      [
        ...OWN_TOOLS,
        bashShape(catalog()?.system.bashWaitMs ?? DEFAULT_BASH_WAIT_MS),
        ...Object.values(DOC_TOOLS),
        { spec: connectSpec(Object.keys(flows)) },
        { spec: AGENT_SPEC },
        { spec: PUBLISH_SPEC },
      ],
      (name) => docs.read(ctx, { scope: "system", kind: "tool", name }),
    );
  }
  // the vault: the model keys below, and the rooms' grants further down
  const creds = await store.vault();
  // the start of each unit of work: the org read again when the store's config version
  // moved, and every agent brought in line with its row and what it now resolves. The
  // agents are reconciled beside the work, never under it: the work runs on as it began
  let reconcileAll: () => Promise<void> = () => Promise.resolve();
  const refresh = async (): Promise<void> => {
    const now = await log.configVersion();
    if (now === version) return;
    version = now;
    org = await readOrg();
    void reconcileAll().catch((err) => console.error("[main] reconcile:", err));
  };
  // every sign-in in flight (connect/signin.ts): the tool's and the CLI doors', one table
  // in the vault, each link service's door served here while one of its tickets is open.
  // Each one opens on the org as it stands: its edge, and whether its service is on
  const root = config.root;
  const table = root && derived
    ? createSignIns({
      root,
      creds,
      log,
      get edge() {
        return org.edge;
      },
      enabled: (service) => !isDisabled(org, service),
      declare: async (service, knobs) => {
        if (await declareConnection(log, service, knobs)) {
          console.error(`[sign-in] declared connections.${service}: ${await reconciled(root)}`);
        }
      },
    }, flows)
    : null;
  const signIns: SignIns | null = table && {
    ...table,
    open: async (ask, listen) => {
      await refresh();
      return await table.open(ask, listen);
    },
  };
  // one client per provider and key, the key read off the vault at every call (an agent's
  // own before the org's, the environment's when it holds none); a test's scripted edge
  // stands in for all of them
  const transportOf = transports({ anthropic: config.apiKey, keyOf: vaultKeys(creds) });
  const transportFor = (agentId: string): ModelTransport =>
    overrides.transport ?? transportOf(providerOf(providerFor(agentId)), agentId);
  // the secrets service (§9, secrets.ts): what the root side does with a secret the vault
  // holds for an agent, asked for by name through the agent's door. It signs, for an agent
  // whose `sign` is on, with a key of its own, made when signing turns on so its public half
  // can be registered before the agent's first commit. A key that cannot be made now (a
  // closed vault) is said, and made at the next ask
  const secrets = createSecrets({
    creds,
    signs: (agentId) => !inCode.has(agentId) && settingsOf(org, agentId).sign,
  });
  const signingKey = (agentId: string) =>
    secrets.signingKey(agentId).catch((err) => {
      console.error(
        `[sign] ${agentId}: no signing key yet: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    });
  // the exec plane (§9): one provider owns the proxy, the grounds and the shells; main
  // holds only the provider, and every session's exec, ambient and files come from it —
  // this machine's, bare or in bubbles, or the sandbox gateway's the catalog names
  const bubble = catalog()?.deployment.sandbox === "bwrap";
  const remote = bubble ? null : catalog()?.deployment.sandbox ?? null;
  const updating = new Set<Promise<void>>();
  const planeOptions = {
    // asked as a shell opens, and the locale and clock as each command runs
    locale: () => catalog()?.shared.locale,
    timezone: () => catalog()?.shared.timezone,
    bashWaitMs: () => catalog()?.system.bashWaitMs,
    tell: (u: SessionUpdate) => {
      // a shell's word on a call (late.ts): published as the update it is. Held until
      // stored, so the shutdown that kills every job tells each one before the log closes
      const told: Promise<void> = log
        .publish(updateDraft(shellUpdate(u), new Date().toISOString()))
        .then(() => {}, (err) => console.error("[main] update:", err))
        .then(() => void updating.delete(told));
      updating.add(told);
    },
  };
  const sandbox = remote
    ? openCloudflareSandbox({
      url: remote,
      token: sandboxToken(),
      storage,
      sleepMinutes: catalog()?.deployment.sandboxSleepMinutes,
      ...planeOptions,
    })
    : await openLocalSandbox(dir, {
      store,
      bubble,
      root,
      mounts: catalog()?.deployment.mounts,
      network: catalog()?.deployment.network,
      // read at each call, so a change of `export` reaches the next command
      exports: (agentId) => inCode.has(agentId) ? [] : settingsOf(org, agentId).export,
      // …and so does `sign`: the key git is issued, when the agent signs
      signingKey: (agentId) => secrets.signingKey(agentId),
      ...planeOptions,
    });
  // an agent's ground: the writes that converge, each safe to make again. The provider
  // can run the model at the effort it is set (§9), refused here, not mid-turn; its docs
  // are laid where missing; root gives it its Linux user and its folder; the sandbox
  // prepares where its shells run
  const ground = async (row: AgentRow) => {
    const { agentId } = row;
    const config = configFor(row, MIND);
    checkProvider({ ...config, provider: providerFor(agentId) });
    // the judge rides the agent's provider, so its model and effort must be that provider's
    if (config.decision?.enabled) {
      const { model, effort } = config.decision;
      checkProvider({ agentId, provider: providerFor(agentId), model, effort });
    }
    await enlist(agentId);
    await seedAgent(docs.bed, agentId);
    await ensureUser(dir, agentId);
    await sandbox.add(agentId);
    await signingKey(agentId);
  };
  for (const row of running()) await ground(row);
  // everything boot lays in `system/` is laid: the harness's docs are read-only to all
  await sealSystem(dir);
  if (!remote && !bubble && Deno.build.os === "linux" && running().length) {
    console.error(
      '[exec] the agents\' shells run bare, as you: deployment.sandbox "bwrap" gives each a ' +
        "bubble of its own that sees its folder, the shared floor and the system",
    );
  }
  // a bubble that asked for a network of its own and cannot have one is on this machine's,
  // which the boot says loudly
  const shared = bubble ? degradedNetwork(catalog()?.deployment.network) : null;
  if (shared) console.error(`[exec] DEGRADED: ${shared}`);
  // the programs the agents have of this machine's, and what to name for the rest
  const onPath = bubble
    ? await pathNotice({ dir, root, mounts: catalog()?.deployment.mounts })
    : [];
  for (const said of onPath) console.error(`[exec] ${said}`);
  // a bubble shows a folder whole, so the vault's key belongs where none looks
  const vaultKey = bubble && deployment.vaultKey && !isKmsKey(deployment.vaultKey)
    ? keyPath(deployment.vaultKey)
    : null;
  const keyIn = vaultKey
    ? await shownFolder(vaultKey, { dir, mounts: catalog()?.deployment.mounts })
    : null;
  if (keyIn) {
    console.error(
      `[vault] deployment.vaultKey ${vaultKey} lies in ${keyIn}, which every bubble shows: ` +
        "every agent can read it there; move it to a folder no bubble shows to keep it private",
    );
  }
  // a command the last run answered async and never told the end of is followed on where
  // its shell runs (late.ts), before any turn of this run looks at the log
  const unended = await resumeUnended(log, (use) => {
    const agentId = use.agent!.id;
    if (rows.get(agentId)?.runs === false || !rows.has(agentId)) return Promise.resolve(false);
    return sandbox.forAgent(agentId).session(use.agent!.session_id ?? MIND).resume(
      { id: use.id, turn_id: use.payload.turn_id },
      use.parts[0].data.input as unknown as BashInput,
    );
  });
  if (unended.followed || unended.lost) {
    console.log(
      `[main] commands the last run left: ${unended.followed} followed on, ${unended.lost} lost`,
    );
  }
  // the ports stand whether or not a service is connected yet: a leg is only ever reached
  // through one of the agent's accounts, and a service connected while main runs has its
  // ports already there
  //
  // a service's port answers while the service is on, and refuses in a sentence while it
  // is disabled
  const on = <T extends object>(service: string, port: T): T =>
    guarded(port, () => {
      if (isDisabled(org, service)) throw disabled(service);
    });
  // a bridged service's ports ride the bridge its dispatcher talks to, on the same bearer
  const reach = reachBridges(
    dir,
    creds,
    log,
    (service) => catalog()?.connections?.[service]?.bridgeUrl,
  );
  const bridged = <T extends object>(port: (kind: BridgeKind, reach: Reach) => T) =>
    Object.fromEntries(
      BRIDGES.map((k) => [k.service, on(k.service, port(k, reach[k.service]))]),
    );
  // the address book (§9): one port per service that keeps one, for both its legs:
  // `contact` writes through it, `search` reads through it
  const contact: XiPorts["contact"] = bridged((_, reach) => bridgeContact(reach));
  // the rooms (§9): one port per service whose API opens and changes conversations, over
  // the vault the dispatcher posts with — so a room is opened by the grant that speaks in
  // it; a bridge's session is the grant
  const broker = createGrantBroker({ creds });
  const rooms: XiPorts["rooms"] = {
    slack: on("slack", slackRooms({ tokenFor: slackTokenFor(creds) })),
    microsoft: on("microsoft", teamsRooms({ broker, creds })),
    ...bridged(bridgeRooms),
  };
  // the messages a send makes on a bridged service (§3): the agent's `send` and the mirror's
  // copies write a row for each
  const messages: XiPorts["messages"] = Object.fromEntries(
    BRIDGES.map((k) => [k.service, (parts) => messagesOf(k, parts)]),
  );

  let stopped = false;
  // the fan-outs' late half: ports close over `cast`/`castStatus` before the doors exist,
  // and the doors — which know who is tailing — take them over once they are up
  let cast: (agentId: string, sessionId: string, delta: Delta) => void = () => {};
  let castStatus: (
    agentId: string,
    sessionId: string,
    line: Status,
  ) => void = () => {};
  // every decision with its cause, not only the edges: presence keeps who asked for a stretch
  let castDecision: (
    agentId: string,
    sessionId: string,
    verdict: Decision,
    cause?: Cause,
  ) => void = () => {};
  // the status push is EDGE-triggered (§2): one line per change of what the daemon would
  // say — per SESSION, so siblings' edges never collide — and a quiet org tails quietly:
  // the ticker's steady `ignore`s all collapse here
  const reported = new Map<string, string>();
  const disclose = (
    agentId: string,
    sessionId: string,
    verdict: Decision,
    cursor: string | undefined,
  ) => {
    const line: Status = verdict === "ignore"
      ? { status: "idle", ...(cursor !== undefined ? { after: cursor } : {}) }
      : { status: "busy" };
    const who = sessionAddress(agentId, sessionId);
    const key = line.status + (line.after ?? "");
    const was = reported.get(who);
    if (was === key) return;
    reported.set(who, key);
    castStatus(agentId, sessionId, line);
    if (line.status === "idle" && was === "busy") sayTurn(agentId, sessionId);
  };
  // the turn's line: when a session falls from busy to idle, the turn that just ended is
  // read back off its log — what opened it, its steps, what they cost, how it ended,
  // whether a checkpoint followed — and said once, the reading `liquen log turns` prints
  const told = new Map<string, string>();
  const sayTurn = (agentId: string, sessionId: string) => {
    const who = sessionAddress(agentId, sessionId);
    const port = sessionId === MIND ? minds.get(agentId)?.log : named.get(who)?.log;
    if (!port) return;
    readTurns(port, { agentId, id: sessionId }, 1, TURN_PAGE, {
      prices: catalog()?.system.prices ?? [],
    })
      .then(([t]) => {
        if (!t || t.end === "open" || told.get(who) === t.id) return;
        told.set(who, t.id);
        console.error(`turn ${turnLine(t)}`);
      })
      .catch((err) => console.error(`turn ${who}: its line could not be read:`, err));
  };
  // metered per agent: every model call this agent makes lands in the usage table
  // attributed to it (§2 telemetry) — also the seam where per-agent providers plug in.
  // The roster's transport is the STOCK one: what every session of the agent thinks
  // through unless an attachment asks for another (`tune`, below)
  // …and each row crosses the agent's observing tails (§9), under the step it paid for
  let castUsage: (agentId: string, row: UsageRow) => void = () => {};
  // …and what it was sent is kept, block by block (`transport/kept.ts`)
  const drawnBy = await release();
  const meter = (
    agentId: string,
    t: ModelTransport,
    provider: string | null | undefined = providerFor(agentId),
  ) =>
    kept(
      metered(
        t,
        (row) => {
          void log.meter(row).catch((err) => console.error("metering failed:", err));
          castUsage(agentId, row);
        },
        agentId,
      ),
      log,
      { agentId, provider: providerOf(provider).name, version: drawnBy },
    );
  const stock = new Map<string, ModelTransport>();
  // each mind's keeper (§5), every one of them stopped with the org. The ping a keeper
  // still owes waits in a file of its agent's for the next boot's keeper to take up
  const keepers = new Map<string, Warmth>();
  const owedAt = (agentId: string) => `${dir}/run/${agentId}.keep.json`;
  // what a mind's cache went through, in the run log: lapses, misses and handovers
  const cacheSays = (agentId: string) => (line: string) =>
    console.error(`[cache] ${agentId}: ${line}`);
  const handOver = (agentId: string, w: Warmth) => {
    const owed = w.stop();
    leaveOwed(owedAt(agentId), owed);
    if (owed) {
      const due = Math.max(0, Math.round((owed.started + WARM_MS - Date.now()) / 60_000));
      cacheSays(agentId)(`left a keep-alive for the next run, due in ${due} min`);
    }
  };
  // the runner (§4): one builder for the mind and every named session, over the store,
  // the row and these ports — the process's own part is the fan-outs and the transports
  // an artifact's last day as its agent reads a date, in the org's zone
  const artifactDay = (ms: number) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: catalog()?.shared.timezone ?? undefined })
      .format(ms);
  // the artifacts' servers, each on the ground of the agent that published it
  const servers = createServers({
    dir,
    ground: (agentId, argv, cwd) => sandbox.command(agentId, argv, cwd),
  });
  // who an agent answers to, by the phone the roster holds for each: on every artifact
  const principalsOf = async (agentId: string) => {
    const names = await log.principalsOf(agentId);
    const rows = await log.agents();
    return names.map((n) => {
      const row = rows.find((r) => r.agentId === n);
      return { name: row?.name ?? n, ...(row?.phone ? { phone: row.phone } : {}) };
    });
  };
  const host: Host = {
    log,
    docs,
    // where the docs are the table's, the session's read · write · edit tools (§9)
    ...(docs.as ? { reach: docs.as } : {}),
    // the tools main serves itself: a sign-in from its table, an agent made on its roster
    tools: (agentId, sessionId) => ({
      ...(signIns
        ? {
          connect: connectTool({
            agentId,
            sessionId,
            signIns,
            log,
            clock: (ms) => hhmm(new Date(ms).toISOString(), catalog()?.shared.timezone),
          }),
        }
        : {}),
      ...(root
        ? { agent: agentTool({ root, log, docs: docs.bed, up: (id) => reconcile(id) }) }
        : {}),
      // a folder is found from where the session's shell stands, for rooms it can read
      ...(root
        ? {
          publish: publishTool({
            agentId,
            log: scoped(log, policyOf(agentId, sessionId)),
            files: () => sandbox.forAgent(agentId).session(sessionId).files,
            creds,
            storage,
            edge: () => org.edge,
            days: () => org.artifacts.days,
            day: artifactDay,
            principals: () => principalsOf(agentId),
            servers,
            bubbled: () => bubble,
          }),
        }
        : {}),
    }),
    ...(root
      ? {
        artifacts: (agentId) =>
          artifactsPort({
            agentId,
            creds,
            storage,
            edge: () => org.edge,
            day: artifactDay,
            servers,
          }),
      }
      : {}),
    media,
    policy: policyOf,
    // the agent's history (§6): what `search` reads, from any of its sessions — the
    // same map, keyed on the agent. Explicit principals search their own view
    ...(derived ? { history: historyFor } : {}),
    transport: (agentId) => stock.get(agentId)!,
    warmth: (agentId) => {
      const w = warmth({
        owed: takeOwed(owedAt(agentId)),
        say: cacheSays(agentId),
        horizonMs: () =>
          (inCode.has(agentId) ? DEFAULT_WARM_HOURS : settingsOf(org, agentId).warmHours) *
          3_600_000,
      });
      keepers.set(agentId, w);
      return w;
    },
    sandbox,
    ...(contact ? { contact } : {}),
    ...(rooms ? { rooms } : {}),
    messages,
    onDelta: (agentId, sessionId, d) => cast(agentId, sessionId, d),
    onDecision: (agentId, sessionId, v, cursor, cause) => {
      disclose(agentId, sessionId, v, cursor);
      castDecision(agentId, sessionId, v, cause);
    },
  };
  const build = (row: AgentRow, sessionId: string): Runner =>
    runnerFor(host, configFor(row, sessionId), providerFor(row.agentId), seamsOf(row.agentId));

  // The whole fan-out: each agent tails ITS OWN view of the log — the scoped subscription
  // only delivers what the agent may see (Realtime-on-RLS, §6), and xi's `relevant` keeps
  // the class gate. No poke payload (the invocation IS the poke), no queue (the turn lock
  // is the concurrency control). `outstanding` is lifecycle, not scheduling: teardown must
  // not close the log or reap the exec plane under a live turn.
  const outstanding = new Set<Promise<unknown>>();
  // A wake that finds the session's lease held exits on the word that the holder's end will
  // poke — a word only a publishing end keeps: an `ignore` verdict releases without
  // publishing, and the row that landed between the holder's read and its release would
  // wake nothing until the clock. So a held wake whose holder is one of OUR invocations is
  // owed one more, trigger-less, once that invocation settles: the window is read whole
  // then, so one re-poke answers for every wake held during the turn. A holder in another
  // process is not waited on (its end pokes, or the tick does).
  const inflight = new Map<string, Set<Promise<unknown>>>();
  const owed = new Set<string>();
  const invoke = (a: { config: AgentConfig; ports: XiPorts }) => {
    const key = sessionAddress(a.config.agentId, a.config.sessionId);
    const fire = (trigger?: Event) => {
      // teardown, the org's or the agent's own, not routing — main takes no other decision
      if (stopped || !minds.has(a.config.agentId)) return;
      const mine = inflight.get(key) ?? new Set<Promise<unknown>>();
      inflight.set(key, mine);
      // the turn runs on the org as it stands when the turn starts
      const run = refresh()
        .catch((err) => console.error("[main] the org could not be read again:", err))
        .then(() => xi(a.config, a.ports, trigger))
        .then((r) => {
          if (r === "held" && mine.size > 1) owed.add(key);
        })
        // a failed invocation never affects the next one — but it is SAID: a swallowed throw
        // reads as a healthy agent that chose silence
        .catch((err) => console.error(`${a.config.agentId} invocation failed:`, err))
        .finally(() => {
          outstanding.delete(run);
          mine.delete(run);
          if (mine.size > 0) return;
          inflight.delete(key);
          if (owed.delete(key)) fire();
        });
      outstanding.add(run);
      mine.add(run);
    };
    return fire;
  };

  // The debounce (§2): people type the way they talk — three lines two seconds apart are one
  // thing said, and a turn per line reads the first two without their point and pays a full
  // window each time. So a world trigger arms a timer instead of a turn, and the rest of the
  // burst joins it; the turn that finally runs sees the whole thought. The trigger itself is
  // dropped, not queued (the invocation IS the poke): what the turn reads is the window, and
  // by then it holds every message that landed while the timer ran.
  //
  // ONE timer per agent, not one per conversation, because a timer wakes the AGENT, not the
  // conversation that armed it: it fires trigger-less and the invoke reads the whole window.
  // So the earliest pending timer already sweeps every room, and a second timer could only
  // add wakes — never give a burst a longer window than the first one leaves it. Which is
  // the honest limit here: this bounds how long a burst may WAIT, not how little.
  //
  // Only world triggers wait. A trigger-less poke (boot, the clock) has no burst to wait for,
  // and the agent's own writes are how a turn CHAINS to the next one — delaying those would
  // put the debounce between every step of a single piece of work.
  const debounce = () => config.debounceMs ?? catalog()?.system.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const settling = new Map<string, ReturnType<typeof setTimeout>>();
  const wake = (a: Runner) => {
    const fire = invoke(a);
    return (trigger?: Event) => {
      const debounceMs = debounce();
      const own = trigger !== undefined &&
        ownComplex(trigger, { agentId: a.config.agentId, id: a.config.sessionId });
      // the class gate, run here too: an irrelevant event must not even arm a timer, or
      // main would turn xi's free exit into a window read on a metronome
      if (!trigger || own || debounceMs <= 0 || !relevant(a.config, trigger)) return fire(trigger);
      if (settling.has(a.config.agentId)) return; // its burst already has a timer
      settling.set(
        a.config.agentId,
        setTimeout(() => {
          settling.delete(a.config.agentId);
          fire();
        }, debounceMs),
      );
    };
  };

  // NAMED sessions (§4): reactive — no standing subscription and no registry. The
  // trigger's own address names the session to invoke (its room, a direct room it is in,
  // a group it is enrolled in), so main builds a runner on first contact and a quiet
  // session costs nothing.
  // Bursts bounce off the session's own turn lease; the mind's ladder never applies.
  const named = new Map<string, Runner>();
  const runnerOf = async (agentId: string, sessionId: string) => {
    const key = sessionAddress(agentId, sessionId);
    const hit = named.get(key);
    if (hit) return hit;
    const p = rows.get(agentId);
    // an address wearing a name the roster doesn't, or an agent that is not up
    if (!p || !minds.has(agentId)) return undefined;
    await enroll(log, { agentId, sessionId });
    const r = build(p, sessionId);
    named.set(key, r);
    return r;
  };

  // what a session thinks with, as an attachment asked (§9): the tail's `model` · `effort`
  // · `provider` hold while the connection lives, and the hang-up (`undefined`) puts the
  // roster's back. Checked the way boot checks the roster, so a provider that cannot run
  // the model at that effort refuses the attach, never a turn. The runner's config and
  // transport are read at every invocation, so the next turn thinks with the new ones; a
  // turn already running finishes as it began. A tune is the attachment's alone: held here,
  // never in the store, and laid back over the row each time the agent is retuned.
  const tunes = new Map<string, Tune>();
  const tune = async (agentId: string, sessionId: string, t: Tune | undefined) => {
    const key = sessionAddress(agentId, sessionId);
    if (!t) tunes.delete(key);
    const p = rows.get(agentId);
    const r = sessionId === MIND ? minds.get(agentId) : await runnerOf(agentId, sessionId);
    if (!p || !r) return;
    tuneOver(agentId, r, p, t);
    if (t) tunes.set(key, t);
  };
  const tuneOver = (agentId: string, r: Runner, p: AgentRow, t: Tune | undefined) => {
    const stated = configFor(p, MIND); // the roster's word, what the hang-up puts back
    const own = providerFor(agentId);
    const provider = t?.provider ?? own;
    const model = t?.model ?? stated.model;
    const effort = t?.effort ?? stated.effort;
    checkProvider({ agentId, provider, model, effort });
    r.config.model = model;
    r.config.effort = effort;
    r.ports.transport = thinkingThrough(
      r,
      provider,
      provider === own ? stock.get(agentId)! : meter(
        agentId,
        overrides.transport ?? transportOf(providerOf(provider), agentId),
        provider,
      ),
    );
  };

  // the door (§9): a script's syscalls, as gated tool_use events in the caller's name. The
  // one boundary piece that HOLDS something in main — the sockets ARE the boundary; each
  // serves its agent's scoped ports, so even the door writes under §6 visibility. A
  // request that names a session speaks through THAT session's port, and a call is answered
  // with that session's runner — asking for one is what births it.
  const doors = await installDoors(dir);
  const doorOf = (agentId: string): DoorAgent => {
    const a = minds.get(agentId);
    if (a) {
      return {
        agentId,
        sessionId: a.config.sessionId,
        port: async (sessionId: string) =>
          sessionId === a.config.sessionId ? a.log : (await runnerOf(agentId, sessionId))!.log,
        answer: async (sessionId, use, signal) => {
          const r = sessionId === a.config.sessionId ? a : (await runnerOf(agentId, sessionId))!;
          return answerCall(use, r.config, r.ports, signal);
        },
        tune: (session, settings) => tune(agentId, session, settings),
        spend: (turns) => log.spend({ agentId, turns }),
        storage,
        secret: (name, input) => secrets.operate(agentId, name, input),
      };
    }
    // a PAUSED agent (`mind: false`, §4): the door still opens on its rooms — a tail reads
    // what landed, an order is refused — and no runner, no shell, stands behind it
    return {
      agentId,
      sessionId: MIND,
      paused: true,
      port: (sessionId: string) => Promise.resolve(scoped(log, policyOf(agentId, sessionId))),
      spend: (turns) => log.spend({ agentId, turns }),
      storage,
      secret: (name, input) => secrets.operate(agentId, name, input),
    };
  };
  // presence (§9): the same two facts the doors serve, written as a `delta` event in the
  // mind's room — the mirror is what carries it to every surface, tagged. Inert until a
  // surface is bound. Each agent's level is its entry's, else the org's
  const presenceOf = (agentId: string): PresenceLevel =>
    derived ? settingsOf(org, agentId).presence : DEFAULT_PRESENCE;
  const presence = createPresence({
    aliases: () => log.aliases(),
    publish: (draft) => log.publish(draft),
    level: presenceOf,
    onError: (err) => console.error("presence FAILED:", err),
  });
  cast = (agentId, sessionId, delta) => {
    doors.emit(agentId, sessionId, delta);
    presence.delta(agentId, sessionId, delta);
  };
  castUsage = (agentId, row) => doors.usage(agentId, row);
  castStatus = (agentId, sessionId, line) => doors.status(agentId, sessionId, line);
  castDecision = (agentId, sessionId, v, cause) =>
    presence.status(agentId, sessionId, v === "ignore" ? "idle" : "busy", cause);

  // UP (§9): an agent's entries and its subscription, over the ground laid for it. Its
  // metered transport, its mind's runner, its door; then its own view of the log tailed,
  // and the trigger-less look at whatever the log owes it
  const run = async (row: AgentRow, look = true) => {
    const { agentId } = row;
    stock.set(agentId, meter(agentId, transportFor(agentId)));
    const a = build(row, MIND);
    minds.set(agentId, a);
    await doors.open(doorOf(agentId));
    subs.set(agentId, a.log.subscribe(wake(a)));
    if (look) invoke(a)();
  };
  // DOWN: the same, undone. The agent leaves the maps first, so nothing new starts for it;
  // its subscription and its burst's timer go, its turns in flight are waited out, its
  // keeper stops, and the sandbox ends its shells and no one else's
  const down = async (agentId: string) => {
    if (!minds.delete(agentId)) return;
    subs.get(agentId)?.();
    subs.delete(agentId);
    clearTimeout(settling.get(agentId));
    settling.delete(agentId);
    const mine = (key: string) => key.endsWith(`@${agentId}`);
    await withTimeout(
      Promise.all([...inflight].filter(([key]) => mine(key)).flatMap(([, runs]) => [...runs])),
      config.stopTimeoutMs ?? STOP_TIMEOUT_MS,
    );
    const keeper = keepers.get(agentId);
    if (keeper) handOver(agentId, keeper);
    keepers.delete(agentId);
    stock.delete(agentId);
    for (const key of [...named.keys()].filter(mine)) named.delete(key);
    for (const key of [...tunes.keys()].filter(mine)) tunes.delete(key);
    for (const key of [...reported.keys(), ...told.keys()].filter(mine)) {
      reported.delete(key);
      told.delete(key);
    }
    await sandbox.remove(agentId);
  };
  // a change of settings is neither: the runner's config and transport are read at every
  // invocation, so each of the agent's runners takes the new ones and its next turn runs
  // on them, while one already running finishes as it began
  const retune = (row: AgentRow) => {
    const { agentId } = row;
    checkProvider({ ...configFor(row, MIND), provider: providerFor(agentId) });
    stock.set(agentId, meter(agentId, transportFor(agentId)));
    const mine = [
      minds.get(agentId)!,
      ...[...named].filter(([key]) => key.endsWith(`@${agentId}`)).map(([, r]) => r),
    ];
    for (const r of mine) {
      const { home, gate, retryDelaysMs } = r.config;
      r.config = {
        ...configFor(row, r.config.sessionId),
        ...(home !== undefined ? { home } : {}),
        ...(gate ? { gate } : {}),
        ...(retryDelaysMs ? { retryDelaysMs } : {}),
      };
      r.ports.transport = thinkingThrough(r, providerFor(agentId), stock.get(agentId)!);
      if (r.ports.decision) r.ports.decision = stock.get(agentId)!;
      const key = sessionAddress(agentId, r.config.sessionId);
      const t = tunes.get(key);
      if (!t) continue;
      try {
        tuneOver(agentId, r, row, t);
      } catch (err) {
        // the row moved under the tune to where it cannot run: the session takes the row's
        tunes.delete(key);
        console.error(`${key}: its attachment's tune no longer runs, the roster's does:`, err);
      }
    }
  };
  // one agent brought in line with its row, the others running on: up when it should run
  // and does not, down when it runs and should not (paused, or its row gone), retuned
  // when it runs and stays. One at a time: a second change waits for the first
  let reconciling: Promise<unknown> = Promise.resolve();
  const reconcile = (agentId: string, force?: "down"): Promise<string> => {
    const turn = reconciling.then(async () => {
      org = await readOrg();
      const row = (await log.agents()).find((a) => a.agentId === agentId);
      const was = minds.has(agentId);
      if (!row || force === "down") {
        await down(agentId);
        await doors.shut(agentId);
        rows.delete(agentId);
        return was ? `${agentId} down` : `${agentId} is not running`;
      }
      rows.set(agentId, row);
      await enlist(agentId);
      if (row.runs === false) {
        await down(agentId);
        await doors.open(doorOf(agentId));
        return was ? `${agentId} paused` : `${agentId} stays paused`;
      }
      if (!was) {
        await ground(row);
        await run(row);
        return `${agentId} up`;
      }
      retune(row);
      await signingKey(agentId);
      return `${agentId} changed`;
    });
    reconciling = turn.catch(() => {});
    return turn;
  };
  // a CLI door's sign-in (door.ts `askMain`): opened on the one table, every word streamed
  // back a line each until the outcome. A door that hangs up leaves the sign-in open
  const signInOver = async (req: Request): Promise<Response> => {
    if (!signIns) return new Response("this main holds no sign-ins", { status: 409 });
    const { caller: _caller, ...ask } = await req.json() as SignInAsk;
    const encoder = new TextEncoder();
    let open = true;
    let out!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start: (c) => void (out = c),
      cancel: () => void (open = false),
    });
    const hear = (w: Word) => {
      if (!open) throw new Error("the door hung up");
      out.enqueue(encoder.encode(`${JSON.stringify(w)}\n`));
      if (ends(w)) {
        open = false;
        out.close();
      }
    };
    try {
      await signIns.open(ask, hear);
    } catch (err) {
      return new Response(err instanceof Error ? err.message : String(err), { status: 409 });
    }
    return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
  };
  // main's socket (roster.ts): a caller that wrote the roster pokes here, and is answered
  // with what main did; a CLI door asks for a sign-in at `/sign-in`. The harness's own
  // user's alone: an agent's user cannot connect
  const everyAgent = async () => [
    ...new Set([...rows.keys(), ...(await log.agents()).map((a) => a.agentId)]),
  ];
  reconcileAll = async () => {
    for (const name of await everyAgent()) await reconcile(name);
  };
  const asked = await serveSocket(`${dir}/run/main.sock`, async (req) => {
    if (new URL(req.url).pathname === "/sign-in") return await signInOver(req);
    try {
      const body = req.method === "POST" ? await req.json() : {};
      const names = typeof body.agent === "string" ? [body.agent] : await everyAgent();
      const said: string[] = [];
      for (const name of names) said.push(await reconcile(name, body.down ? "down" : undefined));
      return new Response(said.join(" · ") || "no agents");
    } catch (err) {
      return new Response(err instanceof Error ? err.message : String(err), { status: 409 });
    }
  });
  await Deno.chmod(`${dir}/run/main.sock`, 0o600);
  // what agents publish (artifacts.ts), behind the edge: a group's roster read through
  // the rooms port, a code sent through the bridge with no line in the log, so no agent
  // ever holds one, and a server spoken to on the socket in its folder
  const artifacts = root
    ? await serveSocket(
      artifactsSocket(root),
      createArtifacts({
        creds,
        storage,
        secure: () => org.edge.publicUrl?.startsWith("https://") ?? false,
        socket: (a) => socketOf(dir, a),
        roster: async (a, group) => {
          const members = rooms.whatsapp?.members;
          if (!members) throw new Error("whatsapp reads no roster");
          return (await members({
            connection: group.connection,
            agent: a.agentId,
            conversation: group.address,
          })).map((s) => s.address);
        },
        send: async (from, phone, text) => {
          if (isDisabled(org, "whatsapp")) throw disabled("whatsapp");
          const { bridge, session } = await reach.whatsapp(from.connection);
          const id = crypto.randomUUID();
          await sendThrough(bridge, session, {
            record: {
              id,
              organization_address: from.connection,
              conversation_address: phone,
              content: { type: "text", kind: "text", text },
            },
            key: id,
          });
        },
      }),
    )
    : null;
  // the artifacts past their days let go, and exactly the live ones' servers running
  const sweepingArtifacts = () =>
    sweepArtifacts(creds, storage).then(
      async (n) => {
        if (n) console.error(`[artifacts] ${n} artifact(s) past their days, let go`);
        await servers.reconcile(await listArtifacts(creds));
      },
      (err) => console.error("[artifacts] the sweep failed:", err),
    );
  if (root) await sweepingArtifacts();
  const artifactSweeper = root
    ? setInterval(() => void sweepingArtifacts(), ARTIFACT_SWEEP_MS)
    : undefined;
  // the sign-ins the last run left open: lapsed, served again, or their polls taken up
  await signIns?.resume().catch((err) => console.error("[sign-in] resume:", err));

  // boot is up for each row, its first look held until every tail below is listening; a
  // paused agent's door opens on its rooms alone
  for (const row of rows.values()) {
    if (row.runs === false) await doors.open(doorOf(row.agentId));
    else await run(row, false);
  }
  const unsubs: (() => void)[] = [];
  // the principal's word in the mind's room, the moment it lands: a stretch they did not
  // ask for becomes theirs, and presence says what is running (§9)
  unsubs.push(log.subscribe((e) => {
    if (e.type !== "message" || silenced(e)) return;
    for (const a of minds.values()) {
      const home = sessionAddress(a.config.agentId, MIND);
      const session = { agentId: a.config.agentId, id: MIND, conversation: home };
      if (e.envelope.conversation.address === home && !ownVoice(e, session)) {
        presence.heard(a.config.agentId);
      }
    }
  }));
  // the named sessions ride the RAW log (§4): reactive, no subscription of their own —
  // the trigger's address names the session to invoke, and main builds its runner on
  // first contact, so a quiet session costs nothing
  unsubs.push(log.subscribe((e) => {
    route(e, log).then((named) => {
      for (const p of named) {
        runnerOf(p.agentId, p.sessionId)
          .then((r) => r && invoke(r)(e))
          .catch((err) => console.error(`[main] ${p.sessionId}@${p.agentId}:`, err));
      }
    }).catch((err) => console.error("[main] route:", err));
  }));
  // a send that fails for good, is withdrawn, or goes out after it was told stalled, is told
  // to its call at once (late.ts): the update stream says a row of the model's own moved, and the
  // clock's report pass runs now instead of at the next beat, which stays the guarantee for
  // a move stamped while nobody listened. A move landing mid-pass runs the pass once more.
  let telling: Promise<void> | undefined;
  let again = false;
  const tell = () => {
    if (telling) {
      again = true;
      return;
    }
    telling = reportSends(log)
      .then(() => undefined, (err) => console.error("[main] report:", err))
      .finally(() => {
        telling = undefined;
        if (again) {
          again = false;
          tell();
        }
      });
  };
  unsubs.push(log.subscribe(tell, {
    updates: true,
    filter: (e) =>
      e.type === "message" && e.agent !== undefined && e.payload?.turn_id !== undefined &&
      e.status !== undefined && (
        (e.status.state === "failed" || e.status.withdrawn_at !== undefined) &&
          e.status.reported_at === undefined ||
        (e.status.stalled_at ?? e.status.reported_at ?? e.status.withdrawn_at) !== undefined &&
          e.status.corrected_at === undefined &&
          ["dispatched", "delivered", "read", "played"].includes(e.status.state ?? "")
      ),
  }));
  // the mirror rides the RAW log (§4): it copies between a mind and its alias surfaces, and
  // an agent's own alias conversation is invisible to that agent's scoped port (§6) — the
  // join has to happen where visibility isn't filtered. Inert until a surface is bound, so
  // it costs nothing in an org that has none. It takes up where the last run left off, as a
  // mind's first look does.
  const endMirror = createMirror({
    from: left,
    subscribe: (l, o) => log.subscribe(l, o),
    publish: log.publish,
    read: (q) => log.read(q),
    gates: (scope) => log.gates(scope),
    aliases: () => log.aliases(),
    messages,
    nameOf: async (id) => (await log.agents()).find((a) => a.agentId === id)?.name ?? id,
    // `"*"` is the row's own word: the view derives no principal from it
    principalsOf: async (id) =>
      (await log.agents()).find((a) => a.agentId === id)?.principals === "*"
        ? "*"
        : await log.principalsOf(id),
    locale: () => catalog()?.shared.locale,
    presence: presenceOf,
    asked: (id) => presence.asked(id),
    setDelivery: (id, patch) => log.setDelivery(id, patch),
    onError: (e, err) => console.error(`mirror FAILED on ${e.envelope.conversation.address}:`, err),
  });
  // the transcriber rides the RAW log too (§5): connector-neutral — an audio message is an
  // audio message whatever surface it landed on, including alias conversations the scoped
  // ports hide. Inert while the org configures no audio processor.
  if (derived) {
    unsubs.push(createTranscriber({
      subscribe: (l, o) => log.subscribe(l, o),
      publish: log.publish,
      read: (q) => log.read(q),
      storage,
      command: () => org.processors.audio,
      locale: () => org.shared.locale,
      onError: (e, err) =>
        console.error(`transcriber FAILED on ${e.envelope.conversation.address}:`, err),
    }));
  }
  for (const a of minds.values()) invoke(a)(); // boot: no trigger ⇒ look at whatever the log owes
  // …and every enrolled named session gets the same look (§4): the backlog rule applies
  // to it as to the mind, and its enrollments are the only record it leaves
  for (const p of await log.enrolled()) {
    if (p.sessionId === MIND) continue; // the roster's own runners just looked
    const r = await runnerOf(p.agentId, p.sessionId);
    if (r) invoke(r)();
  }

  // the clock poke (§2 attention): deferred ambient news needs someone to re-ask once the
  // digest comes due, and the log cannot wake on time passing — so the clock is a poke
  // source like the log, a trigger-less invoke on a metronome. Cheap: decide() re-reads
  // one window and mostly answers `ignore`. A constant, not a knob: it is the resolution
  // of the attention intervals, not one of them. The same metronome is the store's clock
  // (`tick`, §10): due reminders become alarms, unanswered asks lapse, failed sends are
  // re-offered — nothing here posts, and where the log is a database with its own clock,
  // that pass is the clock's statement. One beat at a time: a tick that lands while a
  // beat is still publishing joins it instead of opening a second.
  const clock: Clock = {
    agents: () =>
      [...minds.values()].map((a) => ({ agentId: a.config.agentId, timezone: a.config.timezone })),
    docs,
    get backlogHours() {
      return config.backlogHours ?? catalog()?.shared.backlogHours ?? DEFAULT_BACKLOG_HOURS;
    },
  };
  let beating: Promise<unknown> | undefined;
  // the log's retention (retention.ts): at the first beat and daily after, on the org as it
  // stands then, holding every row a running session's prompt is built from. A stop ends a
  // pass between two of its batches
  const held = async (): Promise<EventId[]> => {
    const ids: EventId[] = [];
    for (const r of [...minds.values(), ...named.values()]) {
      const { agentId, sessionId, since } = r.config;
      const session = { id: sessionId, agentId, conversation: sessionAddress(agentId, sessionId) };
      ids.push(...await builtFrom(r.log, session, since));
    }
    return ids;
  };
  const forgetting = new AbortController();
  let retainAt = 0;
  let retaining: Promise<unknown> | undefined;
  const ticker = setInterval(() => {
    machine.look(); // a wake is stamped within a tick even when no turn reads it (awake.ts)
    beating ??= refresh()
      .then(() => tick(log, clock))
      .then(
        (beat) => {
          for (const f of beat.failed) console.error(`the tick's ${f.pass} pass failed:`, f.error);
        },
        (err) => console.error("the tick failed:", err),
      )
      .finally(() => beating = undefined);
    if (!retaining && Date.now() >= retainAt) {
      retainAt = Date.now() + RETENTION_EVERY_MS;
      retaining = refresh()
        .then(async () => {
          const days = catalog()?.system.retentionDays ?? null;
          const done = await retain(log, days, held, { signal: forgetting.signal });
          if (days !== null && done) console.error(retainedLine(days, done));
        })
        .catch((err) => console.error("[retention] the pass failed:", err))
        .finally(() => retaining = undefined);
    }
    for (const a of minds.values()) invoke(a)();
  }, TICK_MS);
  // references keep an object (§8): the store is swept of what no event references, at a
  // pace of its own, since a sweep lists the whole store
  let collecting: Promise<unknown> | undefined;
  const collector = setInterval(() => {
    collecting ??= collect(storage, async (uri) => (await log.read({ uri, limit: 1 })).length > 0)
      .then(
        (n) => n && console.error(`[storage] ${n} object(s) no event references, let go`),
        (err) => console.error("[storage] the sweep failed:", err),
      )
      .finally(() => collecting = undefined);
  }, COLLECT_MS);

  return {
    log,
    attachments: () => doors.attachments(),
    async stop({ jobs = "end" } = {}) {
      stopped = true;
      clearInterval(ticker);
      forgetting.abort();
      clearInterval(collector);
      clearInterval(artifactSweeper);
      for (const t of settling.values()) clearTimeout(t); // a burst still settling: drop it
      settling.clear();
      for (const [agentId, w] of keepers) handOver(agentId, w);
      for (const unsub of [...unsubs, ...subs.values()]) unsub();
      await asked.shutdown(); // no change to the roster is taken from here on
      await Deno.remove(`${dir}/run/main.sock`).catch(() => {});
      await artifacts?.shutdown();
      await servers.close();
      await signIns?.close(); // the doors shut; the tickets stay for the next main
      await doors.close(); // stop taking syscalls before the log goes away
      // Bound the settle. A turn wedged on a hung model connection (e.g. a network
      // outage during shutdown) must not block teardown forever — the sandbox's close
      // and log.close have to run so no background job or file handle is left behind.
      // The orphaned in-flight turn is swallowed by drive's catch (and, in task
      // mode, killed outright by the process exit that follows).
      await withTimeout(
        Promise.all([...outstanding]),
        config.stopTimeoutMs ?? STOP_TIMEOUT_MS,
      );
      await sandbox.close({ jobs }); // every shell's jobs ended or left, the proxy stopped
      await Promise.all([...updating]); // …and each one ended told so, before the log goes
      // the mirror ends after all that writes in the org's own rooms: what the turns said last
      // crosses, and what a surface took in meanwhile is in the mind for the next start (§4)
      await withTimeout(endMirror(), config.stopTimeoutMs ?? STOP_TIMEOUT_MS);
      // a retention pass ends at its next batch, and its lease is let go before the log goes
      if (retaining) await withTimeout(retaining, config.stopTimeoutMs ?? STOP_TIMEOUT_MS);
      await docs.close();
      await broker.settle(); // a turn cut off mid-refresh still writes the pair rotated
      await creds.close();
      await log.close();
    },
  };
}

/** What bringing the release's docs did, said once at boot. */
function sayBrought(b: Brought): void {
  const said = [
    ...(b.laid.length ? [`laid ${b.laid.join(" · ")}`] : []),
    ...(b.replaced.length ? [`brought to this release ${b.replaced.join(" · ")}`] : []),
    ...(b.deleted.length ? [`removed with this release ${b.deleted.join(" · ")}`] : []),
  ];
  if (said.length > 0) console.error(`[docs] system: ${said.join("; ")}`);
  if (b.pending.length > 0) {
    console.error(
      `[docs] this release words ${b.pending.map((p) => `${p.doc} (${p.state})`).join(" · ")} ` +
        "otherwise than the org has it — `liquen update` settles each",
    );
  }
}

/** A principal given in code (tests) as its row: who it is, and its backlog floor. What
 *  it runs with stays in code, as it was given. */
function rowOf(p: AgentConfig & Policy): AgentRow {
  return {
    agentId: p.agentId,
    mind: sessionAddress(p.agentId, MIND),
    ...(p.name ? { name: p.name } : {}),
    ...(p.email ? { email: p.email } : {}),
    ...(p.phone ? { phone: p.phone } : {}),
    ...(p.since ? { since: p.since } : {}),
  };
}

/** A port whose every leg runs `check` first: the same legs, each refused by what `check`
 *  throws. */
function guarded<T extends object>(port: T, check: () => void): T {
  return Object.fromEntries(
    Object.entries(port).map(([leg, call]) => [
      leg,
      typeof call === "function"
        ? async (...args: unknown[]) => {
          check();
          return await call.apply(port, args);
        }
        : call,
    ]),
  ) as T;
}

/** The sandbox gateway's bearer token: a secret, so the environment's, and a boot refusal
 *  when the catalog names a gateway and the environment holds none. */
function sandboxToken(): string {
  const token = Deno.env.get("SANDBOX_API_KEY");
  if (!token) {
    throw new Error("deployment.sandbox names a gateway: SANDBOX_API_KEY in .env holds its token");
  }
  return token;
}

/** Resolve when `p` settles or `ms` elapses, whichever comes first — and never leave the
 *  timer dangling (an uncleared setTimeout would keep the event loop alive on a clean stop). */
function withTimeout(p: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    const settled = () => {
      clearTimeout(t);
      resolve();
    };
    p.then(settled, settled); // a rejected `finally` would be a second, unhandled rejection
  });
}

/** An interface-raised daemon reaps itself after this long with nothing attached — long
 *  enough that consecutive `liquen cli` runs reuse one org instead of re-paying seeding,
 *  the sandbox each time. */
const LINGER_MS = 30_000;
const REAP_POLL_MS = 1_000;

// Headless entry: the deployment's main. `liquen start` spawns it bare; an attach client
// (the REPL) that found no daemon spawns it with `--ephemeral`, and that daemon's life
// is its ATTACHMENTS: the count is the door's live connections, so a killed interface
// and a clean quit are the same hang-up, and zero held for the linger means nobody is
// coming back — stop and exit. A bare daemon never reads the count.
if (import.meta.main) {
  await entry(async () => {
    const org = orgFlag();
    const root = findRoot(org);
    const dir = `${root}/data`;
    // raised alone, main has no supervisor pumping its lines: it writes the run log itself
    const alone = org.args.includes("--ephemeral");
    if (alone) sayConsole(openRunLog(dir, false), MAIN);
    // ONE MIND PER ORG (stop.ts): a second main over one log is two tails, two fan-outs and
    // two mirrors of every line the agent speaks
    const lock = claim(dir, MAIN);
    if ("taken" in lock) {
      const who = lock.taken === null ? "" : ` (pid ${lock.taken})`;
      throw new Error(`a main already runs ${root}${who} — \`liquen stop\` first`);
    }
    const main = await start({ dir, root });
    const roster = await main.log.agents();
    console.error(`agents: ${roster.map((a) => a.agentId).join(", ")} · log: ${dir}/log`);
    // an agent the file does not declare and no turn has run for in a while is named: it
    // stays until `liquen agent --remove` takes it out
    const idle = await idleAgents(root, main.log);
    if (idle.length > 0) {
      console.error(
        `idle for ${IDLE_DAYS} days and declared nowhere: ${idle.join(", ")} — ` +
          "`liquen agent --remove <name>` removes one",
      );
    }
    // the signal says whether the org stops or main restarts (§9): SIGINT is a stop — a
    // ctrl-c, `liquen stop`, the supervisor's own stop — and kills what the agents' commands
    // left running; SIGTERM is a restart — a reload, a deploy — and leaves it for the next
    // main to adopt
    const stops = { SIGINT: "end", SIGTERM: "leave" } as const;
    for (const sig of ["SIGTERM", "SIGINT"] as const) {
      Deno.addSignalListener(sig, () => {
        void main.stop({ jobs: stops[sig] }).finally(() => Deno.exit(0));
      });
    }
    if (alone) {
      let occupied = Date.now(); // boot counts as occupied: the raiser gets the linger to arrive
      const reaper = setInterval(() => {
        if (main.attachments() > 0) occupied = Date.now();
        else if (Date.now() - occupied >= LINGER_MS) {
          clearInterval(reaper);
          // nobody is attached, which is not a stop: the next main adopts what runs
          void main.stop({ jobs: "leave" }).finally(() => Deno.exit(0));
        }
      }, REAP_POLL_MS);
    }
  });
}
