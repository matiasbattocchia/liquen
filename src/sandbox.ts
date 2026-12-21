/**
 * sandbox.ts — the exec plane as one provider (DESIGN §9).
 *
 * Everything an agent's shell needs to exist is exec: the egress proxy that fronts its
 * credentials, the trust bundle its tools verify against, the git config that signs its
 * commits through its door when it signs (secrets.ts), the ground it stands on (its folder,
 * the PATH cascade, its uid), and the shell each session opens there. One provider
 * owns all of it, and main holds only the provider: `sandbox.forAgent(id).session(sid)` is
 * where a session's `exec`, `ambient`, `stand`, `reap` and `files` come from, and `close`
 * ends or leaves every shell's jobs and stops the proxy. The proxy travels with bash because
 * it exists for bash — user space is what must hold a placeholder instead of a credential — so a host
 * with no exec plane has no proxy either, and a remote sandbox brings its own.
 */

import {
  type ExecGround,
  type ExecPlane,
  type GroundCommand,
  installExecGround,
  shippedAt,
  signerAt,
} from "./exec/bash.ts";
import type { ShellUpdate } from "./exec/jobs.ts";
import { type Files, localFiles } from "./store/media.ts";
import type { Store } from "./store/mod.ts";
import { VaultClosed } from "./store/sealed.ts";
import type { Storage } from "./store/storage.ts";
import { createGrantBroker, frontedFor, hostAllowed } from "./proxy/grants.ts";
import { keptOutOfView, openCA } from "./proxy/ca.ts";
import { defaultAudit, type Proxy, type ProxyDeps, sentinelOf, startProxy } from "./proxy/proxy.ts";
import { timingSafeEqual } from "node:crypto";
import { sessionAddress } from "./session.ts";
import {
  type Gateway,
  gatewayFiles,
  gatewayFor,
  lease,
  remoteShell,
  sandboxIdOf,
} from "./exec/gateway.ts";
import { DEFAULT_SANDBOX_SLEEP_MINUTES } from "./config.ts";
import { findPasta, openBubble } from "./exec/bubble.ts";
import { offThisMachine } from "./proxy/machine.ts";

/** One session's place in the sandbox: its shell (where it stands, what it left running),
 *  the agent's folder on this ground, and the files port its references resolve through. */
export interface SandboxSession extends ExecPlane {
  home: string;
  files: Files;
}

/** One agent's ground, prepared once; `session` opens (or returns) a session's shell on it. */
export interface SandboxAgent {
  session(sessionId: string): SandboxSession;
}

/** The exec plane's provider. `forAgent` answers for every agent whose ground was added
 *  and refuses any other: a ground is prepared, never improvised. */
export interface Sandbox {
  /** Prepare an agent's ground: its folder, `bin/`, its way out through the proxy on this
   *  machine; its sandbox on the gateway. A ground already there stands. */
  add(agentId: string): Promise<void>;
  /** Take an agent's ground away: its shells' jobs ended, and no one else's. */
  remove(agentId: string): Promise<void>;
  forAgent(agentId: string): SandboxAgent;
  /** How `argv` runs on an agent's ground, standing at `cwd`, its ground prepared first: a
   *  process of its own beside its shells, an artifact's server (artifact-servers.ts).
   *  Throws where the ground is not this machine. */
  command(agentId: string, argv: string[], cwd: string): Promise<GroundCommand>;
  /** Stop the proxy, and with `jobs: "end"` kill every shell's jobs (the org was stopped);
   *  else leave them running for the next harness to adopt (§9). */
  close(opts?: { jobs?: "end" | "leave" }): Promise<void>;
}

/** Each shell's jobs, as `close` was asked. */
async function closeShells(shells: Iterable<ExecPlane>, jobs: "end" | "leave"): Promise<void> {
  for (const shell of shells) {
    if (jobs === "end") await shell.reap();
    else shell.leave();
  }
}

/** What a shell told of a call after its answer, and the session whose shell it is. */
export interface SessionUpdate extends ShellUpdate {
  agentId: string;
  sessionId: string;
}

export interface LocalSandboxOptions {
  /** The org's store: the proxy fronts the vault's credential rows. */
  store: Store;
  /** Agents whose ground is prepared as the sandbox opens; any other is added as it
   *  comes up (`add`). */
  agents?: string[];
  /** The org's locale, issued into user space under the names every program reads (§9):
   *  the shell speaks the org's language, and a script the agent runs by hand does too.
   *  Null is the catalog's word for none. Asked as each command runs. */
  locale?: () => string | null | undefined;
  /** The org's clock, issued into user space as `TZ`: `date`, and every stamp a program
   *  the agent runs prints, reads the zone its system prompt names, not the machine's.
   *  Asked as each command runs. */
  timezone?: () => string | null | undefined;
  /** The `system.bashWaitMs` knob: how long a call is waited on by default. Asked as a
   *  session's shell opens. */
  bashWaitMs?: () => number | undefined;
  /** An agent's `export` knob, asked at each call: the variables of this process's
   *  environment its shells inherit. One the environment does not hold is not issued. */
  exports?: (agentId: string) => string[];
  /** Where every shell tells what its calls do after their answers (late.ts), with the
   *  session whose shell it is. */
  tell?: (u: SessionUpdate) => void;
  /** Each agent's shells run in its bubble (exec/bubble.ts): `deployment.sandbox: "bwrap"`. */
  bubble?: boolean;
  /** The `deployment.mounts` knob: more of the machine a bubble shows. */
  mounts?: string[];
  /** Key files no bubble shows, though a folder it shows may hold them: the vault's. */
  hidden?: string[];
  /** The `deployment.network` knob: each bubble on a network of its own, which reaches this
   *  machine at the proxy's port alone, or on this machine's. */
  network?: "own" | "host";
  /** An agent's public signing key when its commits are signed (the `sign` setting,
   *  secrets.ts), else null: asked at each call, so signing turned on reaches the next
   *  command. */
  signingKey?: (agentId: string) => Promise<string | null>;
}

/** The local provider: subprocesses on this machine, ONE GROUND PER AGENT, ONE SHELL PER
 *  SESSION (§9). The ground is the agent's folder — `agents/<id>`, where its docs and
 *  memories already are — with the org's binaries on PATH; the shell on it is the
 *  session's, so where one session stands and what it left running is never another's.
 *  Shells open on first contact and are reaped at close. What an agent may ATTACH (§9
 *  data classification) is the same ground its uid can read: its own folder, the shared
 *  floor, the system docs, and the media store — a `send` naming a path elsewhere is
 *  refused broker-side, before any byte is read. */
export async function openLocalSandbox(
  dir: string,
  {
    store,
    agents = [],
    locale,
    timezone,
    bashWaitMs,
    exports = () => [],
    tell,
    bubble,
    mounts = [],
    hidden = [],
    network = "own",
    signingKey,
  }: LocalSandboxOptions,
): Promise<Sandbox> {
  // bubbles on networks of their own, where pasta can give them one: the proxy is then
  // their one way to this machine, and keeps the rest of it out of their reach
  const pasta = findPasta();
  const own = !!bubble && network === "own" && pasta !== null;
  // the egress proxy (§9): front every credential row that declares an env var — user
  // space gets the placeholder + proxy env, never a real credential
  const proxy = await installProxy(dir, store, own ? offThisMachine : undefined);
  const storage = store.storage();
  const grounds = new Map<string, ExecGround>();
  const add = async (agentId: string) => {
    if (grounds.has(agentId)) return;
    const exported = () =>
      Object.fromEntries(
        exports(agentId).flatMap((name) => {
          const v = Deno.env.get(name);
          return v === undefined ? [] : [[name, v]];
        }),
      );
    // a closed vault signs nothing, as it fronts nothing: the shell commits unsigned
    const signing = async () => {
      const key = await signingKey?.(agentId).catch(() => null);
      return key ? signingConfig(key, signerAt(dir)) : [];
    };
    const userEnv = async () => {
      const { vars, git } = await proxy.env(agentId);
      return withGitConfig(
        { ...exported(), ...vars, ...orgEnv(locale?.(), timezone?.()) },
        [...git, ...await signing()],
      );
    };
    const bubbled = bubble
      ? () => openBubble({ dir, agentId, mounts, hidden, network, proxyPort: proxy.port, pasta })
      : undefined;
    grounds.set(agentId, await installExecGround(dir, agentId, userEnv, bashWaitMs, bubbled));
  };
  for (const agentId of agents) await add(agentId);
  const shells = new Map<string, ExecPlane>();
  /** The shells of one agent's sessions, by their key. */
  const shellsOf = (agentId: string) => [...shells].filter(([key]) => key.endsWith(`@${agentId}`));
  const homeOf = (agentId: string) => `${dir}/agents/${agentId}`;
  const filesOf = (agentId: string, shell: ExecPlane): Files => {
    const home = homeOf(agentId);
    return localFiles({
      home,
      cwd: shell.cwd,
      roots: [home, `${dir}/shared`, `${dir}/system`],
      shared: `${dir}/shared`,
    }, storage);
  };
  return {
    add,
    async remove(agentId) {
      const ground = grounds.get(agentId);
      if (!ground) return;
      const mine = shellsOf(agentId);
      await closeShells(mine.map(([, shell]) => shell), "end");
      for (const [key] of mine) shells.delete(key);
      await ground.close("end");
      grounds.delete(agentId);
      await proxy.forget(agentId);
    },
    forAgent(agentId) {
      const ground = grounds.get(agentId);
      if (!ground) throw new Error(`agent ${agentId}: no ground prepared in this sandbox`);
      return {
        session(sessionId) {
          const key = sessionAddress(agentId, sessionId);
          let shell = shells.get(key);
          if (!shell) {
            const told = tell && ((u: ShellUpdate) => tell({ ...u, agentId, sessionId }));
            shell = ground.shell(told);
            shells.set(key, shell);
          }
          return { ...shell, home: homeOf(agentId), files: filesOf(agentId, shell) };
        },
      };
    },
    async command(agentId, argv, cwd) {
      await add(agentId);
      return await grounds.get(agentId)!.command(argv, cwd);
    },
    async close({ jobs = "end" } = {}) {
      await closeShells(shells.values(), jobs); // each session's own jobs (§9)
      for (const ground of grounds.values()) await ground.close(jobs);
      await proxy.close(); // stop the egress proxy and close its vault handle
    },
  };
}

export interface CloudflareSandboxOptions {
  /** The gateway's URL (`deployment.sandbox`). */
  url: string;
  /** Its bearer token (`SANDBOX_API_KEY`). */
  token: string;
  /** Where a file the agent attaches is kept. */
  storage: Storage;
  locale?: () => string | null | undefined;
  timezone?: () => string | null | undefined;
  bashWaitMs?: () => number | undefined;
  /** The `deployment.sandboxSleepMinutes` knob: a sandbox's life after its last bash call. */
  sleepMinutes?: number;
  /** Where every shell tells what its calls do after their answers (late.ts). */
  tell?: (u: SessionUpdate) => void;
}

/** The org's language and clock under the names every program reads: `LANG` and `TZ`. */
function orgEnv(locale?: string | null, timezone?: string | null): Record<string, string> {
  return { ...(locale ? { LANG: locale } : {}), ...(timezone ? { TZ: timezone } : {}) };
}

/** Where an agent stands in its Cloudflare sandbox: the container's workspace, which is the
 *  agent's alone, since the sandbox is. */
export const REMOTE_HOME = "/workspace";

/** Where the sandbox image lays the harness's programs (`sandbox/cloudflare/Dockerfile`). */
const REMOTE_SHIPPED = "/usr/local/bin";

/** The environment a remote shell runs with, alone: the container's own tools, the agent's
 *  `bin/` first, as the local PATH cascade puts the narrowest scope first. */
const REMOTE_ENV: Record<string, string> = {
  PATH: `${REMOTE_HOME}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
  HOME: "/home/sandbox",
  USER: "sandbox",
  LOGNAME: "sandbox",
  SHELL: "/bin/bash",
  TERM: "dumb",
};

/** The Cloudflare provider: ONE SANDBOX PER AGENT behind the gateway at `url`
 *  (`sandbox/cloudflare/`), ONE SHELL PER SESSION on it (§9). The sandbox is named by the
 *  agent's id, started by its first bash call and kept by one lease its sessions share
 *  (`lease`); its workspace is the agent's folder, scratch that a stopped container does
 *  not keep — the docs are in the table. A file the agent attaches is copied into the
 *  object store. Closing ends or leaves every shell's jobs, and leaves the sandboxes to the
 *  gateway's sleep. */
export function openCloudflareSandbox(
  { url, token, storage, locale, timezone, bashWaitMs, sleepMinutes, tell }:
    CloudflareSandboxOptions,
): Sandbox {
  const env = () => ({ ...REMOTE_ENV, ...orgEnv(locale?.(), timezone?.()) });
  const minutes = sleepMinutes ?? DEFAULT_SANDBOX_SLEEP_MINUTES;
  const sandboxes = new Map<string, { gateway: Gateway; lease: ReturnType<typeof lease> }>();
  const shells = new Map<string, ExecPlane>();
  return {
    add(agentId) {
      if (!sandboxes.has(agentId)) {
        const gateway = gatewayFor(url, token, sandboxIdOf(agentId), minutes);
        sandboxes.set(agentId, { gateway, lease: lease(gateway, minutes) });
      }
      return Promise.resolve();
    },
    async remove(agentId) {
      const mine = [...shells].filter(([key]) => key.endsWith(`@${agentId}`));
      await closeShells(mine.map(([, shell]) => shell), "end");
      for (const [key] of mine) shells.delete(key);
      sandboxes.delete(agentId);
    },
    forAgent(agentId) {
      const sandbox = sandboxes.get(agentId);
      if (!sandbox) throw new Error(`agent ${agentId}: no sandbox opened for it`);
      const { gateway, lease } = sandbox;
      return {
        session(sessionId) {
          const key = sessionAddress(agentId, sessionId);
          let shell = shells.get(key);
          if (!shell) {
            const waitMs = bashWaitMs?.();
            shell = remoteShell(
              gateway,
              {
                workspace: REMOTE_HOME,
                env,
                ...(waitMs ? { defaultWaitMs: waitMs } : {}),
                lease,
              },
              tell && ((u: ShellUpdate) => tell({ ...u, agentId, sessionId })),
            );
            shells.set(key, shell);
          }
          // off, the container and what it held are gone: a read there would start a new one
          const reading: Gateway = {
            ...gateway,
            read: (path) => lease.on() ? gateway.read(path) : Promise.resolve(null),
            exec: (script, signal) =>
              lease.on()
                ? gateway.exec(script, signal)
                : Promise.resolve({ stdout: "", stderr: "", code: 1 }),
          };
          const files = gatewayFiles(reading, { home: REMOTE_HOME, cwd: shell.cwd, storage });
          return {
            ...shell,
            // the place an attach names is the principal's, on this machine: no address
            // in the sandbox, so the shell stands in the workspace whoever is connected
            stand: () => shell.stand(undefined),
            bins: () => Promise.resolve([shippedAt(REMOTE_SHIPPED)]),
            home: REMOTE_HOME,
            files,
          };
        },
      };
    },
    command(agentId) {
      return Promise.reject(
        new Error(
          `agent ${agentId}'s shells run in a Cloudflare sandbox: an artifact's server runs on ` +
            "this machine, beside main",
        ),
      );
    },
    async close({ jobs = "end" } = {}) {
      await closeShells(shells.values(), jobs);
    },
  };
}

/** The egress proxy — the org's single credential-bearing egress — as the env provider
 *  bash issues into every spawn (§9), PER AGENT. A shell, bare or in its bubble, is pointed
 *  at it by HTTPS_PROXY and by HTTP_PROXY in both cases (curl reads plain HTTP's only
 *  lowercase), with nothing left out: the proxy dials loopback as readily as the world, so
 *  a grant naming a local service is spent there too, and a client that reads no proxy
 *  setting goes straight out. Bubbles on networks of their own are the exception: the proxy
 *  is their one way to this machine, so it refuses this machine to them (`route`,
 *  proxy/machine.ts), as their network does, and their loopback is their own, so a request
 *  to it skips the proxy (`NO_PROXY`) and reaches the agent's own servers. The proxy terminates only the authorities a fronted
 *  grant binds (where a placeholder can ride and the swap has to see plaintext) and
 *  bridges every other tunnel blind, so the world answers with its own certificates.
 *  The trust file user space is handed is the system
 *  bundle plus the liquen CA, under every name the common clients read it by: a tool
 *  verifying against its own roots still reaches the world, and one honoring the file
 *  reaches the fronted hosts too. Which placeholders ride is the VAULT's say, not this
 *  file's: a credential row that declares `extra.env` (the connect doors write it) is
 *  fronted under that var as `sentinel-<VAR>`, and which row fronts which agent is
 *  `frontedFor` — the agent's own, else the org's, never a peer's. The proxy URL names the
 *  agent by a nonce of its own, so the agent and the variable pick exactly one grant, and
 *  every audit line's agent is the caller. Node's `fetch` reads the proxy settings only
 *  under `NODE_USE_ENV_PROXY`, so the shells carry it. git asks for a credential only once
 *  challenged, and asks a helper, never the environment: an agent fronted a grant for a
 *  git host (`GIT_HOSTS`) is issued a helper for that host in git's own config list, and
 *  the helper answers with the placeholder, which the proxy reads out of git's Basic
 *  header like any other. */
interface ProxyHandle {
  /** The port it listens on, on this machine's loopback. */
  port: number;
  /** What an agent's shells are issued: the variables, and the entries of git's config
   *  list (`withGitConfig`). */
  env: (agentId: string) => Promise<{ vars: Record<string, string>; git: [string, string][] }>;
  /** An agent's nonce, gone: nothing it left running reaches the proxy as it. */
  forget(agentId: string): Promise<void>;
  close(): Promise<void>;
}

/** The git hosts a grant can answer for, each by the variable a grant for it is fronted
 *  under and the user the host takes a token as. */
const GIT_HOSTS = [{ host: "github.com", env: "GH_TOKEN", username: "x-access-token" }];

/** A git credential helper: it answers `get` with `username` and whatever `$<name>` holds
 *  as git runs it (the placeholder), and stores and erases nothing. */
const gitHelper = (username: string, name: string): string =>
  `!f() { if [ "$1" = get ]; then printf 'username=${username}\\npassword=%s\\n' "$${name}"; fi; }; f`;

/** `env` with `entries` added to git's config list — `GIT_CONFIG_COUNT` pairs of
 *  `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`, which git reads after every config file
 *  — after the ones `env` already carries (an agent's `export` may hand it some), so a list
 *  of its own keeps its entries, and an empty `credential.helper` in any file, which clears
 *  the helpers read before it, comes before these. A count git would refuse is left as it
 *  is, for git to say. */
export function withGitConfig(
  env: Record<string, string>,
  entries: [string, string][],
): Record<string, string> {
  const n = Number(env.GIT_CONFIG_COUNT ?? 0);
  if (!entries.length || !Number.isInteger(n) || n < 0) return env;
  const out: Record<string, string> = { ...env, GIT_CONFIG_COUNT: String(n + entries.length) };
  entries.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${n + i}`] = key;
    out[`GIT_CONFIG_VALUE_${n + i}`] = value;
  });
  return out;
}

/** git's config list for an agent whose commits are signed: ssh signatures by the key
 *  `publicKey` names, a literal (`key::`), which git hands `program` as a file, and every
 *  commit signed. A tag is signed when the agent asks (`git tag -s`), so a plain
 *  `git tag <name>` stays a lightweight tag. `program` signs through the agent's door
 *  (bin/sign.ts), so the private key stays in the vault. */
export function signingConfig(publicKey: string, program: string): [string, string][] {
  return [
    ["gpg.format", "ssh"],
    ["user.signingkey", `key::${publicKey}`],
    ["gpg.ssh.program", program],
    ["commit.gpgsign", "true"],
  ];
}

// where a Linux system keeps its CA bundle, by distribution; the first that exists is it
const SYSTEM_CA_BUNDLES = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/etc/ssl/cert.pem",
];

/** The trust file user space is handed: the system's roots followed by the liquen CA, written
 *  under the org at boot. It replaces the roots of every tool that reads it, so a machine
 *  with no system bundle refuses to start: the liquen CA alone would leave curl, git and
 *  python trusting nothing but the fronted hosts. */
async function writeTrustBundle(dir: string, caPath: string): Promise<string> {
  let system = "";
  for (const path of SYSTEM_CA_BUNDLES) {
    try {
      system = await Deno.readTextFile(path);
      break;
    } catch { /* not this distribution */ }
  }
  if (!system) {
    throw new Error(
      `no system CA bundle at ${SYSTEM_CA_BUNDLES.join(", ")}: the agents' tools would trust ` +
        `nothing but the fronted hosts. Install ca-certificates.`,
    );
  }
  const out = `${dir}/system/ca-bundle.pem`;
  await Deno.mkdir(`${dir}/system`, { recursive: true });
  await Deno.writeTextFile(out, `${system.trimEnd()}\n${await Deno.readTextFile(caPath)}`);
  return out;
}

/** What the proxy keeps across restarts, beside the CA's key: the port it listens on and
 *  each agent's nonce, so a job that outlives the harness reaches the next one at the
 *  address it was handed. Out of every shell's view and readable by the harness alone
 *  (`keptOutOfView`): a nonce is what lets a connection in, as its agent. */
interface ProxyState {
  port?: number;
  nonces: Record<string, string>;
}

const PROXY_STATE = "proxy.json";

/** The loopback names a shell on a network of its own reaches without the proxy. */
const LOOPBACK = "localhost,127.0.0.1,::1";

async function readProxyState(path: string): Promise<ProxyState> {
  try {
    const s = JSON.parse(await Deno.readTextFile(path));
    return {
      ...(typeof s.port === "number" ? { port: s.port } : {}),
      nonces: s.nonces && typeof s.nonces === "object" ? s.nonces : {},
    };
  } catch {
    return { nonces: {} };
  }
}

async function writeProxyState(path: string, state: ProxyState): Promise<void> {
  const tmp = `${path}.tmp`;
  await Deno.writeTextFile(tmp, JSON.stringify(state), { mode: 0o600 });
  await Deno.rename(tmp, path);
}

/** Whether two nonces are the same, in time that tells nothing of where they differ. */
function sameNonce(a: string, b: string): boolean {
  const [x, y] = [new TextEncoder().encode(a), new TextEncoder().encode(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

async function installProxy(
  dir: string,
  store: Store,
  route?: ProxyDeps["route"],
): Promise<ProxyHandle> {
  const creds = await store.vault();
  const log = await store.log();
  const broker = createGrantBroker({ creds });
  const ca = await openCA(dir);
  // the vault as it reads now: a grant stored while the org runs is fronted from the next
  // command on, and one removed stops swapping at once. A closed vault fronts none, and
  // the proxy runs on (sealed.ts)
  const read = async () => {
    try {
      return (await creds.list("")).filter((r) => typeof r.extra?.env === "string");
    } catch (err) {
      if (err instanceof VaultClosed) return [];
      throw err;
    }
  };
  let fronted = await read();
  const kept = await keptOutOfView(dir, PROXY_STATE);
  const state = await readProxyState(kept);
  let saving = Promise.resolve();
  const save = () => saving = saving.then(() => writeProxyState(kept, state));
  const deps: ProxyDeps = {
    ca,
    broker,
    caller: (agentId, nonce) =>
      Object.hasOwn(state.nonces, agentId) && sameNonce(state.nonces[agentId], nonce),
    grantFor: async (agentId, name) => {
      fronted = await read();
      const row = frontedFor(fronted, agentId).find((r) => r.extra?.env === name);
      return row
        ? { credentialKey: row.key, ...(row.agentId ? { agentId: row.agentId } : {}) }
        : null;
    },
    // every request said on stderr and kept in the egress table (`liquen log requests`)
    audit: (a) => {
      defaultAudit(a);
      const { agentId, ...made } = a;
      void log.egress({ created_at: new Date().toISOString(), agent_id: agentId, ...made })
        .catch((err) => console.error("[proxy] its request could not be recorded:", err));
    },
    terminates: (authority) => fronted.some((r) => hostAllowed(r.extra?.hosts, authority)),
    plain: (authority) =>
      fronted.some((r) =>
        Array.isArray(r.extra?.hosts) &&
        r.extra.hosts.some((h: unknown) =>
          typeof h === "string" && /:\d+$/.test(h) && hostAllowed([h], authority)
        )
      ),
    ...(route ? { route } : {}),
  };
  // the port it held before, while nothing else does
  let proxy: Proxy;
  try {
    proxy = startProxy(deps, { port: state.port });
  } catch (err) {
    if (!(err instanceof Deno.errors.AddrInUse)) throw err;
    proxy = startProxy(deps);
  }
  if (state.port !== proxy.port) {
    state.port = proxy.port;
    await save();
  }
  const bundle = await writeTrustBundle(dir, proxy.caPath);
  const base: Record<string, string> = {
    NODE_USE_ENV_PROXY: "1", // node's own fetch and http read the proxy settings
    SSL_CERT_FILE: bundle, // OpenSSL-based tools: curl, wget, Go
    // git: its libcurl is built with a CA path of its own and never reads SSL_CERT_FILE
    GIT_SSL_CAINFO: bundle,
    REQUESTS_CA_BUNDLE: bundle, // python requests, and pip through it
    PIP_CERT: bundle,
    NODE_EXTRA_CA_CERTS: proxy.caPath, // node adds to its own roots — the CA alone suffices
    DENO_CERT: proxy.caPath, // so does deno
    // on a network of its own the loopback is the bubble's, where the agent's own servers
    // answer, and the proxy's is this machine's: a loopback request goes straight
    ...(route ? { NO_PROXY: LOOPBACK, no_proxy: LOOPBACK } : {}),
  };
  // what each agent was last fronted, so the line is said when it changes
  const said = new Map<string, string>();
  console.error(`egress proxy on :${proxy.port}`);
  return {
    port: proxy.port,
    env: async (agentId) => {
      fronted = await read();
      if (!Object.hasOwn(state.nonces, agentId)) {
        state.nonces[agentId] = crypto.randomUUID().replaceAll("-", "");
        await save();
      }
      const at = `http://${encodeURIComponent(agentId)}:${
        state.nonces[agentId]
      }@127.0.0.1:${proxy.port}`;
      const env: Record<string, string> = {
        ...base,
        HTTPS_PROXY: at,
        HTTP_PROXY: at,
        http_proxy: at,
      };
      const mine = frontedFor(fronted, agentId);
      for (const r of mine) env[r.extra!.env as string] = sentinelOf(r.extra!.env as string);
      // a helper only where the agent's grant can be spent: a placeholder under the host's
      // variable, its hosts admitting that host. Elsewhere git asks no helper of ours, and
      // a repo it may read unasked (a public one) is read the same either way
      const git = GIT_HOSTS.flatMap(({ host, env: name, username }): [string, string][] =>
        mine.some((r) => r.extra!.env === name && hostAllowed(r.extra!.hosts, host))
          ? [[`credential.https://${host}.helper`, gitHelper(username, name)]]
          : []
      );
      const keys = mine.map((r) => r.key).join(", ");
      if (keys !== (said.get(agentId) ?? "")) {
        console.error(`[proxy] ${agentId} fronted: ${keys || "nothing"}`);
      }
      said.set(agentId, keys);
      return { vars: env, git };
    },
    async forget(agentId) {
      said.delete(agentId);
      if (!Object.hasOwn(state.nonces, agentId)) return;
      delete state.nonces[agentId];
      await save();
    },
    async close() {
      await proxy.shutdown();
      await creds.close();
      await log.close();
    },
  };
}
