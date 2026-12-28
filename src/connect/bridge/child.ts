/**
 * connect/bridge/child.ts — a bridge as liquen's processes reach it, and the one liquen
 * runs itself.
 *
 * The connection's `bridgeUrl` says whose bridge it is. A URL names one someone else runs,
 * reached over HTTP on the secret both sides hold in env (`kind.tokenEnv`). Null is the
 * bridge liquen runs: the connection's process starts the release this package names
 * (`release.ts`) as its child, with its store in `data/<service>/`, and every process
 * reaches it on the socket `data/run/<service>.bridge.sock`, which only the org's own user
 * may open. The socket's location is the whole of its addressing, so two orgs on one
 * machine never meet. Its bearer is the vault's `<service>:bridge`, minted by the
 * connection's process before the bridge first starts, so a process that asks later finds
 * it there; nobody sets it, and it never changes.
 *
 * The child is one restart unit with the ingest and the dispatch beside it: a bridge that
 * ends takes the connection's process with it, and `liquen start` brings the three back
 * together. The bridge holds its end of a pipe from the process, so it ends with the
 * process however that ends, a kill included, and two never hold one session.
 */

import type { Credentials } from "../../store/credentials.ts";
import { findRoot, orgFlag } from "../../config.ts";
import { type Capabilities, capabilitiesOf } from "./call.ts";
import { bridgeBinary, buildOf } from "./release.ts";
import type { BridgeKind } from "./kind.ts";
import { runDir } from "../../run.ts";

type Kind = Pick<BridgeKind, "service">;

/** The socket the bridge liquen runs answers on, for the org's data folder. The dots keep
 *  it out of the edge's grammar: the edge forwards nothing here. */
export const bridgeSocket = (kind: Kind, dir: string): string =>
  `${dir}/run/${kind.service}.bridge.sock`;

/** How long a starting bridge may take to answer: it connects every session it holds
 *  before it listens. */
const READY_MS = 120_000;

/** The bearer of the bridge liquen runs, as the vault holds it: "" before the
 *  connection's process has minted it. With `mint`, that process mints it when there is
 *  none. */
export async function childToken(
  kind: Kind,
  creds: Pick<Credentials, "get" | "put">,
  mint = false,
): Promise<string> {
  const key = `${kind.service}:bridge`;
  const token = (await creds.get(key))?.value.token;
  if (token || !mint) return token ?? "";
  const minted = crypto.randomUUID();
  await creds.put({ key, value: { token: minted } });
  return minted;
}

/** The bridge as one process reaches it on one call. */
export interface Bridge {
  /** The base a request's path hangs off. */
  base: string;
  /** The bearer each request carries. */
  token: string;
  /** How the request travels; `ask` (call.ts) bounds how long it may take. */
  fetch: typeof fetch;
  /** Where a line says the request went: the URL, or the socket's path. */
  where: string;
  /** What it says it can do: what it is asked for, and nothing else (call.ts). */
  can: () => Promise<Capabilities>;
}

/** How long a bridge's word of what it can do stands before it is asked again: another
 *  release may answer at the same place. */
const CAN_MS = 60_000;

/** The org's bridge as this process reaches it, for `bridgeUrl` as the org states it at
 *  the call: a URL over HTTP on the shared secret, or null, the socket of the bridge
 *  liquen runs on the vault's bearer, read on each call. `dir` is the org's data folder. */
export function bridgeReach(
  kind: BridgeKind,
  dir: string,
  creds: Pick<Credentials, "get" | "put">,
  env: (name: string) => string | undefined = (n) => Deno.env.get(n),
): (url: string | null) => Promise<Bridge> {
  const path = bridgeSocket(kind, dir);
  let socket: typeof fetch | undefined;
  let word: { where: string; at: number; can: Promise<Capabilities> } | undefined;
  const at = (to: Omit<Bridge, "can">): Bridge => {
    const bridge: Bridge = {
      ...to,
      can: () => {
        if (word?.where !== to.where || Date.now() - word.at >= CAN_MS) {
          const asked = { where: to.where, at: Date.now(), can: capabilitiesOf(bridge) };
          word = asked;
          // one it did not give is asked for again
          asked.can.catch(() => word = word === asked ? undefined : word);
        }
        return word.can;
      },
    };
    return bridge;
  };
  return async (url) => {
    if (url !== null) {
      return at({ base: url, token: env(kind.tokenEnv) ?? "", fetch, where: url });
    }
    if (!socket) {
      const client = Deno.createHttpClient({ proxy: { transport: "unix", path } });
      socket = (input, init) => fetch(input, { ...init, client });
    }
    // the socket is the address: the host only names the bridge in a sentence about it
    return at({
      base: "http://bridge",
      token: await childToken(kind, creds),
      fetch: socket,
      where: path,
    });
  };
}

/** The bearer the served ingest requires, for `bridgeUrl` as the org states it: the
 *  vault's for the bridge liquen runs, the shared secret for one someone else runs. None
 *  is a refusal to bind: an open route would take any POST as the bridge's word. */
export async function ingestToken(
  kind: BridgeKind,
  url: string | null,
  creds: Pick<Credentials, "get" | "put">,
  env: (name: string) => string | undefined = (n) => Deno.env.get(n),
): Promise<string> {
  const token = url === null ? await childToken(kind, creds, true) : env(kind.tokenEnv);
  if (!token) {
    throw new Error(
      `${kind.tokenEnv} unset — the ingest serves only the bridge that holds it`,
    );
  }
  return token;
}

/** Whether the org's bridge can run at all: throws the sentence that says what the one
 *  liquen runs is missing, before a door waits for it. */
export async function runnable(
  kind: BridgeKind,
  bridgeUrl: string | null,
  creds: Pick<Credentials, "get">,
): Promise<void> {
  if (bridgeUrl !== null) return;
  buildOf(kind);
  await kind.env?.(creds);
}

/** What the bridge liquen runs is started with, over the process's own env: its store,
 *  its socket, its bearer, its end of the pipe, and the name the account lists it under
 *  among its devices. */
export function bridgeEnv(kind: Kind, dir: string, token: string): Record<string, string> {
  return {
    DATABASE_URL: `file:${dir}/${kind.service}/bridge.db`,
    LISTEN_ADDR: `unix:${bridgeSocket(kind, dir)}`,
    BRIDGE_TOKEN: token,
    EXIT_WITH_STDIN: "1",
    DEVICE_NAME: "liquen",
  };
}

/** Wait until the bridge answers on its socket. Throws when it ends first, or when it
 *  stays silent past `ms`. */
export async function answering(
  kind: Pick<BridgeKind, "label">,
  path: string,
  ended: Promise<Deno.CommandStatus>,
  ms = READY_MS,
): Promise<void> {
  let status: Deno.CommandStatus | undefined;
  void ended.then((s) => status = s);
  const deadline = Date.now() + ms;
  while (status === undefined) {
    try {
      (await Deno.connect({ transport: "unix", path })).close();
      return;
    } catch {
      if (Date.now() >= deadline) {
        throw new Error(`the ${kind.label} bridge did not answer on ${path} within ${ms / 1000}s`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(
    `the ${kind.label} bridge ended before it answered (${
      status.signal ?? `code ${status.code}`
    }); its lines above say why`,
  );
}

/** Start the bridge liquen runs, when `connections.<service>.bridgeUrl` names none, and
 *  answer its stop. Resolves once the bridge answers on its socket. A bridge that ends
 *  unasked ends the process, as a fault, for `liquen start` to bring the connection back
 *  whole. */
export async function runBridge(
  kind: BridgeKind,
  bridgeUrl: string | null,
): Promise<() => Promise<void>> {
  if (bridgeUrl !== null) return () => Promise.resolve();
  const root = findRoot(orgFlag());
  const binary = await bridgeBinary(kind);
  const { openStore } = await import("../../store/mod.ts");
  const creds = await (await openStore(root)).vault();
  let env: Record<string, string>;
  const dir = `${root}/data`;
  try {
    env = {
      ...bridgeEnv(kind, dir, await childToken(kind, creds, true)),
      ...await kind.env?.(creds),
    };
  } finally {
    await creds.close();
  }
  await Deno.mkdir(`${dir}/${kind.service}`, { recursive: true, mode: 0o700 });
  runDir(dir);

  const path = bridgeSocket(kind, dir);
  const child = new Deno.Command(binary, {
    cwd: root,
    env,
    stdin: "piped",
    stdout: "inherit",
    stderr: "inherit",
    // a session of its own: a terminal's ^C reaches the process, which stops the bridge
    detached: true,
  }).spawn();
  let stopping = false;
  try {
    await answering(kind, path, child.status);
  } catch (err) {
    stopping = true;
    try {
      child.kill("SIGTERM");
    } catch { /* already gone */ }
    throw err;
  }
  void child.status.then((s) => {
    if (stopping) return;
    console.error(
      `[bridge] ended (${s.signal ?? `code ${s.code}`}); the connection goes down with it`,
    );
    Deno.exit(1);
  });
  console.error(`[bridge] ${kind.repo} ${kind.release} answering on ${path}`);
  return async () => {
    stopping = true;
    try {
      child.kill("SIGTERM");
    } catch { /* already gone */ }
    await child.status;
  };
}
