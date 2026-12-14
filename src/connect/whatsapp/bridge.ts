/**
 * connect/whatsapp/bridge.ts — the whatsmeow bridge as liquen's processes reach it, and
 * the one liquen runs itself.
 *
 * `connections.whatsapp.bridgeUrl` says whose bridge it is. A URL names one someone else
 * runs, reached over HTTP on the secret both sides hold in env, WA_BRIDGE_TOKEN. Null is
 * the bridge liquen runs: the connection's process starts the release this package names
 * (`release.ts`) as its child, with its store in `data/whatsapp/`, and every process
 * reaches it on the socket `data/run/whatsapp.bridge.sock`, which only the org's own user
 * may open. The socket's location is the whole of its addressing, so two orgs on one
 * machine never meet. Its bearer is the vault's `whatsapp:bridge`, minted by the
 * connection's process before the bridge first starts, so a process that asks later finds
 * it there; nobody sets it, and it never changes.
 *
 * The child is one restart unit with the ingest and the dispatch beside it (`run.ts`): a
 * bridge that ends takes the connection's process with it, and `liquen start` brings the
 * three back together. The bridge holds its end of a pipe from the process, so it ends
 * with the process however that ends, a kill included, and two never hold one session.
 */

import type { Credentials } from "../../store/credentials.ts";
import { findRoot, orgFlag } from "../../config.ts";
import { API_TIMEOUT_MS, said, timedFetch, withTimeout } from "../http.ts";
import { whatsappConfig } from "./config.ts";
import { BRIDGE_RELEASE, bridgeBinary } from "./release.ts";

/** The socket the bridge liquen runs answers on, under the org's `data/run/`. The dots
 *  keep it out of the edge's grammar: the edge forwards nothing here. */
export const BRIDGE_SOCKET = "whatsapp.bridge.sock";

/** The socket of the bridge liquen runs, for the org's data folder. */
export const bridgeSocket = (dir: string): string => `${dir}/run/${BRIDGE_SOCKET}`;

/** The vault row holding the bearer of the bridge liquen runs. */
const TOKEN_KEY = "whatsapp:bridge";

/** How long a starting bridge may take to answer: it connects every session it holds
 *  before it listens. */
const READY_MS = 120_000;

/** The bearer of the bridge liquen runs, as the vault holds it: "" before the
 *  connection's process has minted it. With `mint`, that process mints it when there is
 *  none. */
export async function childToken(
  creds: Pick<Credentials, "get" | "put">,
  mint = false,
): Promise<string> {
  const token = (await creds.get(TOKEN_KEY))?.value.token;
  if (token || !mint) return token ?? "";
  const minted = crypto.randomUUID();
  await creds.put({ key: TOKEN_KEY, value: { token: minted } });
  return minted;
}

/** The bridge as one process reaches it on one call. */
export interface Bridge {
  /** The base a request's path hangs off. */
  base: string;
  /** The bearer each request carries. */
  token: string;
  /** How the request travels. */
  fetch: typeof fetch;
  /** Where a line says the request went: the URL, or the socket's path. */
  where: string;
}

/** The org's bridge as this process reaches it, for `bridgeUrl` as the org states it at
 *  the call: a URL over HTTP on WA_BRIDGE_TOKEN, or null, the socket of the bridge liquen
 *  runs on the vault's bearer, read on each call. `dir` is the org's data folder. */
export function bridgeReach(
  dir: string,
  creds: Pick<Credentials, "get" | "put">,
  env: (name: string) => string | undefined = (n) => Deno.env.get(n),
): (url: string | null) => Promise<Bridge> {
  const path = bridgeSocket(dir);
  let socket: typeof fetch | undefined;
  return async (url) => {
    if (url !== null) {
      return { base: url, token: env("WA_BRIDGE_TOKEN") ?? "", fetch: timedFetch, where: url };
    }
    if (!socket) {
      const client = Deno.createHttpClient({ proxy: { transport: "unix", path } });
      socket = said(
        withTimeout((input, init) => fetch(input, { ...init, client }), API_TIMEOUT_MS),
        API_TIMEOUT_MS,
      );
    }
    // the socket is the address: the host only names the bridge in a sentence about it
    return { base: "http://bridge", token: await childToken(creds), fetch: socket, where: path };
  };
}

/** What the bridge liquen runs is started with, over the process's own env: its store,
 *  its socket, its bearer, its end of the pipe, and the name the phone lists it under in
 *  Linked devices. */
export function bridgeEnv(dir: string, token: string): Record<string, string> {
  return {
    DATABASE_URL: `file:${dir}/whatsapp/bridge.db`,
    LISTEN_ADDR: `unix:${bridgeSocket(dir)}`,
    BRIDGE_TOKEN: token,
    EXIT_WITH_STDIN: "1",
    DEVICE_NAME: "liquen",
  };
}

/** Wait until the bridge answers on its socket. Throws when it ends first, or when it
 *  stays silent past `ms`. */
export async function answering(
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
        throw new Error(`the WhatsApp bridge did not answer on ${path} within ${ms / 1000}s`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(
    `the WhatsApp bridge ended before it answered (${status.signal ?? `code ${status.code}`}); ` +
      "its lines above say why",
  );
}

/** Start the bridge liquen runs, when the org names none, and answer its stop. Resolves
 *  once the bridge answers on its socket. A bridge that ends unasked ends the process,
 *  as a fault, for `liquen start` to bring the connection back whole. */
export async function runBridge(): Promise<() => Promise<void>> {
  const root = findRoot(orgFlag());
  if ((await whatsappConfig(root)).bridgeUrl !== null) return () => Promise.resolve();
  const { openStore } = await import("../../store/mod.ts");
  const creds = await (await openStore(root)).vault();
  let token: string;
  try {
    token = await childToken(creds, true);
  } finally {
    await creds.close();
  }
  const binary = await bridgeBinary();
  const dir = `${root}/data`;
  await Deno.mkdir(`${dir}/whatsapp`, { recursive: true });
  await Deno.mkdir(`${dir}/run`, { recursive: true });

  const path = bridgeSocket(dir);
  const child = new Deno.Command(binary, {
    cwd: root,
    env: bridgeEnv(dir, token),
    stdin: "piped",
    stdout: "inherit",
    stderr: "inherit",
    // a session of its own: a terminal's ^C reaches the process, which stops the bridge
    detached: true,
  }).spawn();
  let stopping = false;
  try {
    await answering(path, child.status);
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
  console.error(`[bridge] ${BRIDGE_RELEASE} answering on ${path}`);
  return async () => {
    stopping = true;
    try {
      child.kill("SIGTERM");
    } catch { /* already gone */ }
    await child.status;
  };
}
