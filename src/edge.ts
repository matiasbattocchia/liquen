/**
 * edge.ts — the org's one door (DESIGN §9): the address grammar every service is handed,
 * and the process that stands behind it.
 *
 * A service needs the org's address for two things — where it pushes (a webhook, Graph's
 * notifications, an Events API request URL) and where a sign-in comes back (an OAuth
 * redirect URI) — and every one of those hangs off ONE base by path:
 *
 *   <base>/<service>/ingest             what the service pushes to
 *   <base>/<service>/oauth/callback     where its sign-in returns
 *
 * The base is `edge.publicUrl` for a dialer on the internet, and this machine's edge,
 * `http://localhost:<edge.port>`, for one on this host — a browser here, the whatsmeow
 * bridge, `gh webhook forward`. `publicUrl` is all the org asks of whatever puts it on
 * the internet: publish `edge.port` at that https address. A named tunnel, a host's own
 * reverse proxy, a cloud's function router — each does exactly that, so the harness knows
 * none of them by name.
 *
 * Behind the port the connectors listen on Unix sockets under the org's own folder, a
 * folder per leg: `data/run/ingest/<service>.sock` for an ingest and
 * `data/run/oauth/<service>.sock` for a sign-in door (`socketOf`). The location is the
 * whole address, so a connector declares nothing to be reachable, and two orgs on one
 * machine never meet. The edge forwards each path to the socket the grammar names — an
 * ingest is a server rooted at `/`, so it is handed the path UNDER `/<service>/ingest`; a
 * door matches by suffix, so it is handed the path as it came. Nothing at a door is a 410
 * that tells the person no sign-in is open, since a door stands only while one is; and a
 * path outside the grammar is a 404. Anybody can post to a leg, and the token is the leg's to
 * check, so what the edge reads for one is bounded: past `BODY_MAX` it stops reading and
 * answers a 413. One more head stands beside the grammar:
 * `/artifacts/…`, what agents publish, goes to `data/run/artifacts.sock`, which main
 * serves, with the path as it came (`artifactsSocket`).
 *
 * An ingest whose process is starting is about to listen, and what a service pushes
 * meanwhile may be sent only once. So the edge HOLDS a delivery for a connection the org
 * runs, until the socket answers or `HOLD_MS` passes; past it the answer is a 503 with a
 * `Retry-After`, which asks the service to send it again. The socket is dialed before the
 * delivery goes, so a held one is forwarded once. A service the org runs no process for
 * has nothing to wait for: a 502 that names the socket, at once.
 *
 * The edge forwards into the two leg folders and to the artifacts alone, so no path reaches
 * the org's own sockets beside them in `data/run` — main's, the run's, the principal's
 * doors, which answer whoever reaches them. And it forwards only for a connector the org has
 * (`connectorsOf`: the shipped ones and its own under `connectors/`): any other name is a
 * 404, and the edge's log says so the first time it is asked. The folders are kept to
 * that too (`keepLegs`): anything in one that is not a socket named for a connector — a
 * server some other process put there, a link to another socket — is removed as it
 * appears, and the log says what and why.
 *
 * The edge listens on this machine's loopback when everything that dials it is here — the
 * org's own tunnel (`edge.tunnel`), a browser, the bridge — and on every interface when
 * the `publicUrl` is published by something the org does not run, a host's proxy or a
 * platform's router, which may dial from off the machine (`listensOn`). `liquen start`
 * runs the edge as one more child, always, and `edge.tunnel` beside it when the org runs
 * its own tunnel.
 */

import { enabledIn, findRoot, type OrgConfig, orgFlag, SERVICE_NAME } from "./config.ts";
import { readConfig } from "./org.ts";
import { entry } from "./entry.ts";
import { connectorsOf, RUNNING, SHIPPED } from "./connect/shipped.ts";
import { socketUp } from "./connect/serve.ts";
import { runDir } from "./run.ts";

/** This machine's edge, as a dialer on this host reaches it. */
export function localBase(port: number): string {
  return `http://localhost:${port}`;
}

/** Where a service pushes: `<base>/<service>/ingest`. The base is the one the dialer can
 *  reach — `edge.publicUrl` from the internet, `localBase` from this host. */
export function ingestAddress(base: string, service: string): string {
  return `${base}/${service}/ingest`;
}

/** Where a service's sign-in returns, the `redirect_uri` registered and sent: under
 *  `publicUrl` when the org has one — a member signs in from anywhere — else on this
 *  machine's edge, whose browser Google and Entra permit in plain http. One grammar
 *  either way. */
export function callbackAddress(
  edge: Pick<OrgConfig["edge"], "publicUrl" | "port">,
  service: string,
): string {
  return `${edge.publicUrl ?? localBase(edge.port)}/${service}/oauth/callback`;
}

/** The two legs a service may serve. */
export type Leg = "ingest" | "oauth";
const LEGS: Leg[] = ["ingest", "oauth"];

/** The folder a leg's sockets are in, under the org's own: the edge forwards into these
 *  and nowhere else. */
export function legDir(root: string, leg: Leg): string {
  return `${root}/data/run/${leg}`;
}

/** The socket a service's leg is served on. */
export function socketOf(root: string, service: string, leg: Leg): string {
  return `${legDir(root, leg)}/${service}.sock`;
}

/** Where the edge listens (the header): loopback when everything that dials it is on this
 *  machine, both families, since `localhost` is ::1 as much as 127.0.0.1 and a dialer
 *  that resolves it to ::1 first (Go's pure resolver does, some of the time) would be
 *  refused by an IPv4-only listener and lose the batch; and every interface when a
 *  publicUrl is answered by something the org does not run, "::" being every interface
 *  of both families. */
export function listensOn(edge: Pick<OrgConfig["edge"], "publicUrl" | "tunnel">): string[] {
  return edge.publicUrl && !edge.tunnel ? ["::"] : ["127.0.0.1", "::1"];
}

/** The socket main serves the artifacts on (artifacts.ts): every path under
 *  `/artifacts/`, handed as it came. */
export function artifactsSocket(root: string): string {
  return `${root}/data/run/artifacts.sock`;
}

/** Whether a path is an artifact's: `/artifacts/<slug>` and everything under it. */
export function isArtifactPath(pathname: string): boolean {
  return pathname.startsWith("/artifacts/");
}

/** Where an artifact opens: under `publicUrl` when the org has one, else on this machine's
 *  edge. */
export function artifactAddress(
  edge: Pick<OrgConfig["edge"], "publicUrl" | "port">,
  slug: string,
): string {
  return `${edge.publicUrl ?? localBase(edge.port)}/artifacts/${slug}`;
}

/** A path under the grammar: the service, the leg, and the path the leg is handed. */
export function routeOf(pathname: string): { service: string; leg: Leg; rest: string } | null {
  const m = /^\/([^/]+)\/(ingest|oauth)(\/.*)?$/.exec(pathname);
  if (!m || !SERVICE_NAME.test(m[1])) return null;
  const [, service, leg, tail = ""] = m;
  return leg === "ingest"
    ? { service, leg: "ingest", rest: tail || "/" }
    : { service, leg: "oauth", rest: pathname };
}

/** What a person reads at a sign-in door no sign-in holds open. */
export const SIGN_IN_CLOSED = "No sign-in is open here. If you just signed in, it is done: " +
  "you can close this window. Otherwise, ask for a new link.";

/** What the edge says to its log: a line on stderr, which `liquen start` keeps. */
export type Say = (line: string) => void;
const toLog: Say = (line) => console.error(line);

/** Whether this machine's edge takes connections. */
export async function edgeUp(port: number): Promise<boolean> {
  try {
    (await Deno.connect({ hostname: "127.0.0.1", port })).close();
    return true;
  } catch {
    return false;
  }
}

/** How long a delivery is held for an ingest that is starting: past what a connection takes
 *  to boot, and under what a dialer waits for an answer (`REACH_TIMEOUT_MS` here). */
const HOLD_MS = 8_000;
const HOLD_POLL_MS = 100;
/** When a delivery the hold ran out on is worth sending again, in seconds. */
const RETRY_AFTER_S = 10;

/** Whether the org runs a process for the service, as its store says now: a connection
 *  declared and enabled, and not a shipped one that only grants a credential. */
export async function runs(root: string, service: string): Promise<boolean> {
  return enabledIn(await readConfig(root), service) &&
    (RUNNING.includes(service) || !SHIPPED.includes(service));
}

/** Wait for an ingest's socket to answer: `up` when it does, `late` when `ms` passes first,
 *  `none` as soon as `expected` says no process is coming. The store is asked beside the
 *  wait, so one that is slow or down neither stretches it nor ends it. */
async function awaitSocket(
  path: string,
  expected: () => Promise<boolean>,
  ms: number,
): Promise<"up" | "late" | "none"> {
  if (await socketUp(path)) return "up";
  const by = Date.now() + ms;
  let coming = true;
  expected().then((yes) => coming = yes, () => {});
  while (coming && Date.now() < by) {
    await new Promise((r) => setTimeout(r, HOLD_POLL_MS));
    if (await socketUp(path)) return "up";
  }
  return coming ? "late" : "none";
}

/** The forwarder over the org's sockets. `expected` says whether a service has a process
 *  to wait for, and `holdMs` how long. */
export function createEdge(
  root: string,
  say: Say = toLog,
  { expected = (service: string) => runs(root, service), holdMs = HOLD_MS } = {},
): (req: Request) => Promise<Response> {
  // the names refused so far, each said once: a path anyone may send is no reason to fill
  // the log, and the count of them is bounded the same way
  const refused = new Set<string>();
  // one read of the store at a time for each service, however many deliveries wait on it,
  // since anyone may send one
  const asking = new Map<string, Promise<boolean>>();
  const coming = (service: string): Promise<boolean> => {
    let ask = asking.get(service);
    if (!ask) {
      ask = expected(service).finally(() => asking.delete(service));
      asking.set(service, ask);
    }
    return ask;
  };
  const clients = new Map<string, Deno.HttpClient>();
  const clientFor = (path: string): Deno.HttpClient => {
    let c = clients.get(path);
    if (!c) {
      c = Deno.createHttpClient({ proxy: { transport: "unix", path } });
      clients.set(path, c);
    }
    return c;
  };
  return async (req) => {
    const url = new URL(req.url);
    const artifact = isArtifactPath(url.pathname);
    const at = artifact ? null : routeOf(url.pathname);
    if (!artifact && !at) return text(404, "no such door");
    if (at && !connectorsOf(root).has(at.service)) {
      if (!refused.has(at.service)) {
        if (refused.size >= REFUSED_KEPT) refused.clear();
        refused.add(at.service);
        say(`refused /${at.service}/${at.leg}: no connector is named ${at.service}`);
      }
      return text(404, "no such door");
    }
    const sock = at ? socketOf(root, at.service, at.leg) : artifactsSocket(root);
    const rest = at ? at.rest : url.pathname;
    const headers = new Headers(req.headers);
    headers.set("x-forwarded-host", url.host);
    headers.set("x-forwarded-proto", url.protocol.slice(0, -1));
    // the body is read whole: a delivery is a document, and a stream would tie the
    // answer's fate to a connection the service never sees
    const body = await wholeBody(req, artifact ? Infinity : BODY_MAX);
    if (body === undefined) return text(413, `the body is over ${BODY_MAX >> 20} MB`);
    // the path under the org, not the machine's: an answer reaches the internet
    const where = sock.slice(root.length + 1);
    if (at?.leg === "ingest") {
      const socket = await awaitSocket(sock, () => coming(at.service), holdMs);
      if (socket !== "up") {
        const res = text(
          socket === "late" ? 503 : 502,
          `${at.service}'s ingest is not listening (${where})`,
        );
        if (socket === "late") res.headers.set("retry-after", String(RETRY_AFTER_S));
        return res;
      }
    }
    let res: Response;
    try {
      res = await fetch(`http://localhost${rest}${url.search}`, {
        method: req.method,
        headers,
        body,
        redirect: "manual",
        client: clientFor(sock),
      });
    } catch {
      // a sign-in door stands only while one of its sign-ins is open: a reload of the page
      // that finished one, or a stale link, meets it closed, and the person reads why
      if (at?.leg === "oauth") return text(410, SIGN_IN_CLOSED);
      return text(
        502,
        at
          ? `${at.service}'s ingest took the request and did not answer (${where})`
          : `artifacts are not served (${where})`,
      );
    }
    // the leg's answer as it gave it, a sign-in's redirect included; the framing headers
    // are the connection's own and are rewritten by the one that serves this response
    const out = new Headers(res.headers);
    for (const h of ["content-length", "content-encoding", "transfer-encoding", "connection"]) {
      out.delete(h);
    }
    return new Response(res.body, { status: res.status, headers: out });
  };
}
const REFUSED_KEPT = 256;

/** The most a leg is handed at once. Every service posts under it: a bridge's page is 16 MB,
 *  and GitHub's largest delivery 25. */
export const BODY_MAX = 32 * 1024 * 1024;

/** A request's body, null where it has none, and undefined where it is over `max` bytes: it is
 *  read no further than that, whoever sends it. */
async function wholeBody(req: Request, max: number): Promise<ArrayBuffer | null | undefined> {
  if (req.method === "GET" || req.method === "HEAD" || !req.body) return null;
  if (Number(req.headers.get("content-length")) > max) return undefined;
  const read: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for await (const chunk of req.body) {
    size += chunk.length;
    if (size > max) return undefined;
    read.push(chunk);
  }
  return await new Blob(read).arrayBuffer();
}

/** Keep each leg's folder to the org's connectors (the header): what is in it now, and
 *  whatever appears in it after, is left only when it is a socket named for one. Returns
 *  stop. */
export async function keepLegs(root: string, say: Say = toLog): Promise<() => void> {
  // each folder by its real path, the one the watch's events are spelled in
  const dirs: string[] = [];
  runDir(`${root}/data`);
  for (const leg of LEGS) {
    await Deno.mkdir(legDir(root, leg), { recursive: true });
    dirs.push(await Deno.realPath(legDir(root, leg)));
  }
  const tend = async (path: string) => {
    const at = dirs.indexOf(path.slice(0, path.lastIndexOf("/")));
    if (at < 0) return; // a folder itself, not what is in it
    let info: Deno.FileInfo;
    try {
      info = await Deno.lstat(path);
    } catch {
      return; // gone already: a door that closed, or the removal below
    }
    const name = path.slice(path.lastIndexOf("/") + 1);
    const service = name.endsWith(".sock") ? name.slice(0, -".sock".length) : null;
    const fault = service === null
      ? "not a connector's socket"
      : !connectorsOf(root).has(service)
      ? `no connector is named ${service}`
      : info.isSymlink
      ? "a link, not a socket"
      : info.isSocket
      ? null
      : "not a socket";
    if (fault === null) return;
    const where = `data/run/${LEGS[at]}/${name}`;
    try {
      await Deno.remove(path, { recursive: true });
      say(`removed ${where}: ${fault}`);
    } catch (err) {
      say(`${where} is ${fault}, and stays: ${err instanceof Error ? err.message : err}`);
    }
  };
  // the watch first, so nothing that appears while the folders are read goes unseen
  const watcher = Deno.watchFs(dirs, { recursive: false });
  for (const dir of dirs) {
    for await (const e of Deno.readDir(dir)) await tend(`${dir}/${e.name}`);
  }
  (async () => {
    for await (const ev of watcher) for (const path of ev.paths) await tend(path);
  })().catch((err) => say(`the watch on data/run/{ingest,oauth} ended: ${err}`));
  return () => watcher.close();
}

/** Whether `address` answers as the service — the whole path checked from where the
 *  dialer stands, without knowing what carries it: an ingest names itself to a GET at its
 *  root (`serveIngest`), so a tunnel that is down, aimed at another port or in front of
 *  another org each answer with something else. Null when it does; else what it said. */
export async function reached(address: string, service: string): Promise<string | null> {
  // a client of its own, closed after: a pooled connection the network dropped under it,
  // as a suspend does, would otherwise carry every later check into the same timeout
  const client = Deno.createHttpClient({});
  try {
    const res = await fetch(address, { client, signal: AbortSignal.timeout(REACH_TIMEOUT_MS) });
    const said = (await res.text()).trim();
    if (res.ok && said === service) return null;
    return `HTTP ${res.status}${said ? ` "${said.slice(0, 80)}"` : ""}`;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  } finally {
    client.close();
  }
}
const REACH_TIMEOUT_MS = 10_000;

/** The line a door prints about the address it just handed a service. */
export async function reachLine(address: string, service: string): Promise<string> {
  const fault = await reached(address, service);
  return fault === null
    ? `✓ ${address} answers as ${service}`
    : `✗ ${address} does not answer as ${service} (${fault}) — is the tunnel up, and does ` +
      `it publish edge.port? The service cannot deliver until it does`;
}

function text(status: number, message: string): Response {
  return new Response(message, { status, headers: { "content-type": "text/plain" } });
}

if (import.meta.main) {
  await entry(async () => {
    const root = findRoot(orgFlag());
    const { edge } = await readConfig(root);
    await keepLegs(root);
    const forward = createEdge(root);
    const heard: string[] = [];
    for (const hostname of listensOn(edge)) {
      try {
        Deno.serve({ hostname, port: edge.port, onListen: () => {} }, forward);
        heard.push(`${hostname.includes(":") ? `[${hostname}]` : hostname}:${edge.port}`);
      } catch (err) {
        if (err instanceof Deno.errors.AddrInUse) {
          throw new Error(`port ${edge.port} in use — another org running? set edge.port`);
        }
        // a machine without IPv6 has no ::1, and its `localhost` is 127.0.0.1 alone
        if (hostname === "::1" && err instanceof Deno.errors.AddrNotAvailable) continue;
        throw err;
      }
    }
    console.error(
      `${edge.publicUrl ?? localBase(edge.port)} ← ${heard.join(" · ")} → ` +
        `${root}/data/run/{ingest,oauth}/*.sock`,
    );
  });
}
