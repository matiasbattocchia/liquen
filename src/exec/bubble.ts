/**
 * exec/bubble.ts — an agent's shells inside bubblewrap (DESIGN §9, `deployment.sandbox: "bwrap"`).
 *
 * A bubble is a set of namespaces with one VIEW of the filesystem, held open by its first
 * process, the holder, which only waits. A call enters it — `setsid nsenter … bash -c` — so
 * the call is a process group the harness spawned, probes and kills exactly as a bare one,
 * and a job it leaves running lives on in the bubble.
 *
 * The view is the data classification, enforced by the mounts instead of by owners:
 *   the system underneath   read-only: /usr, /etc, /opt, the deno that runs the harness, its
 *                           module cache, the package
 *   agents/<id>             the agent's own folder, writable — its HOME
 *   shared/                 the shared floor, writable
 *   system/                 read-only
 *   everything else         absent: log/ (the substrate: the vault, the egress proxy's CA
 *                           key and nonces), storage/, the peers' folders, the org's .env,
 *                           the user's home and every PATH folder outside the system, and
 *                           of a package checkout all but what its tools run on (src/,
 *                           deno.json, lock.json)
 * A key file that a folder the view shows holds — the vault's (`deployment.vaultKey`), the
 * org's .env under a stand that holds the org's folder — is laid over with an unreadable
 * file when it is there, and only then: a cover is made, never a file. A cover holds while
 * the file under it is the one there, so a rename that replaces the file (an editor's save,
 * `sed -i`) uncovers it, and one made later was never covered. Every call checks each
 * cover, and a watch on their folders checks at once: a bubble whose cover is gone ends,
 * its jobs with it, and the next call opens one that covers what is there.
 * The org's kept files are read through the agent's door (`aread storage://…`), which
 * answers only for an object an event the agent can read references: no bubble mounts them.
 * A session that stands outside the agent's ground (the directory `liquen cli` attached
 * from) gets a bubble whose view adds that directory, writable, with the classification laid
 * over it again — the data root emptied and refilled, the org's .env unreadable — so standing
 * in the org's own folder shows its code and none of its state. Only the principal's door
 * names such a place (door.ts): the agent's own takes none outside the ground.
 *
 * The org shows more of the machine by naming it (`deployment.mounts`), read-only unless an
 * entry says `:rw`: a tool installed in the user's home, a repository a coding agent works
 * in. The PATH its shells are issued names what the view shows and nothing else (`path`),
 * and the boot says which PATH folders a bubble shows and which it leaves out, each as the
 * entry that shows it (`pathNotice`).
 * A mount that lies in the user's home, unless it is a PATH folder, is laid a second time at
 * the same place in the agent's folder, the HOME of its shells, where a CLI looks for the
 * login it keeps (`~/.config/gh`).
 * What the agent has of its own at that place stays, and the mount is then at its own path
 * alone. A mount needs something to lie on, so bubblewrap makes an empty folder or file there,
 * which is all this machine sees of it: each is recorded before it is made (`places`), and
 * goes, still empty, once no bubble of the agent's needs it.
 *
 * The network is the bubble's own (`deployment.network: "own"`, the default): a network
 * namespace whose way to the internet is pasta, attached to it from outside as it opens, with
 * nothing of this machine in reach but the egress proxy's port, forwarded to the proxy on
 * this machine's loopback, so the address the shells' HTTPS_PROXY names answers inside; the
 * proxy in turn dials nothing of this machine's for them (proxy/machine.ts). pasta dials from
 * this machine whatever the namespace sends, so each of this machine's own addresses (a
 * container bridge's, a VPN's) is made unreachable inside it, again at a call that finds a
 * new one. Its DNS is pasta's too: the bubble's resolver file names one address, which pasta
 * answers from this machine's resolver, a loopback one included. The namespace is made by
 * `unshare` around bubblewrap, whose own nested user namespace has no hold on it, and pasta
 * attaches to bubblewrap's first process, so it ends within a second of the bubble whoever
 * ends it, and a bubble's end kills it too. Where pasta is missing, or cannot attach, the
 * bubble is on this machine's network, as with `"host"`, and the boot and `liquen status`
 * say so. On this machine's network a bubble fences files, processes and the environment,
 * and its shells reach the world, this machine's loopback and the egress proxy as a bare
 * shell does.
 *
 * A bubble outlives the harness that opened it, as its jobs do: each is recorded under
 * `log/bubbles/<agent>/`, and the next harness adopts the one whose view it would open
 * itself. One opened for another view, by another version, stays while a job runs in it
 * and ends once none does. `close("end")` ends them all, and a stop ends what the records
 * still name once main is down (`endBubbles`), so a main killed before its close leaves none.
 */

import { posix } from "node:path";
import { denoDir } from "./bash.ts";

export interface Bubble {
  /** The argv a spawn runs under to be inside the bubble, standing at `cwd`: a bubble whose
   *  view holds `cwd`, opened on first need. */
  enter(cwd: string): Promise<string[]>;
  /** The PATH this process inherited, without the folders the view a spawn at `cwd` enters
   *  leaves out. */
  path(cwd: string): string;
  /** Let go of every bubble: with `"end"` they end, and what runs in them; with
   *  `"leave"` they stay for the next harness. */
  close(jobs: "end" | "leave"): Promise<void>;
}

export interface BubbleOptions {
  /** The org's data root. */
  dir: string;
  agentId: string;
  /** The `deployment.mounts` knob: more of the machine the bubble shows, each read-only unless
   *  it ends in `:rw`. */
  mounts?: string[];
  /** Key files no view shows, though a folder it shows may hold them: the vault's. Each is
   *  laid over when it is there as the bubble opens. */
  hidden?: string[];
  /** The `deployment.network` knob: a network of the bubble's own, or this machine's. */
  network?: "own" | "host";
  /** The egress proxy's port: the one port of this machine a network of its own reaches. */
  proxyPort?: number;
  /** The pasta program, found on PATH unless given; null when there is none. */
  pasta?: string | null;
}

/** The package pasta comes in. */
export const PASTA_PACKAGE = "passt";
/** The address a bubble of its own network asks names of: pasta answers there from this
 *  machine's resolver. */
const DNS_FORWARD = "169.254.1.1";

/** The folders of tools whose programs run on files beside their PATH folder: a mount of the
 *  PATH folder alone shows a program that does not run. */
const TOOL_HOMES = [
  "~/.local/share/mise",
  "~/.nvm",
  "~/.local/share/uv",
  "~/google-cloud-sdk",
  "/home/linuxbrew/.linuxbrew",
];
/** What the shims run on in a package checkout: its code and the config and lock that
 *  resolve its imports. The rest of the checkout, its .env and .git among it, is out of
 *  view. */
const CHECKOUT = ["src", "deno.json", "lock.json"];
/** The holder: it says `ready` once the namespaces exist, then holds them open. */
const HOLDER = ["/bin/sh", "-c", "echo ready && exec sleep infinity"];
/** How long a holder is given to say `ready`. */
const READY_MS = 10_000;
const SSH_DROP_INS = "/etc/ssh/ssh_config.d";
/** The system dirs a distribution keeps either as directories or as links into /usr. */
const ROOT_DIRS = ["/bin", "/sbin", "/lib", "/lib32", "/lib64"];
/** The folders every view shows whole, so what lies in one is in every bubble. */
const SYSTEM = ["/usr", "/etc", "/opt", ...ROOT_DIRS];
/** The flags that show a source at a place in the view, each followed by the two. */
const BINDS = new Set(["--bind", "--bind-try", "--ro-bind", "--ro-bind-try"]);

/** One bubble, as its record keeps it. */
interface Kept {
  /** The bubble's first process: its pid namespace ends with it. */
  init: number;
  /** When `init` started (/proc stat), so a pid taken again is told apart. */
  start: string;
  /** The holder, which `nsenter` enters. */
  target: number;
  /** The view and the holder it was opened with. */
  view: string;
  /** The key files the view covers wherever they are there, each checked at every call. */
  masks?: string[];
  /** The network it is on: its own, or this machine's. */
  network?: "own" | "host";
  /** pasta, giving a network of its own its way out. */
  pasta?: { pid: number; start: string };
  /** bubblewrap's first process, in the user namespace `unshare` made for a network of its
   *  own: the way into that network from outside. */
  outer?: { pid: number; start: string };
}

interface Holder extends Kept {
  path: string;
  /** Who it is for, as the run log names it: the agent, and where a stand put it. */
  what?: string;
  /** This machine's addresses made unreachable in its network so far. */
  fenced?: string[];
  /** This harness ended it: no call enters it, though its processes take a moment to go. */
  ended?: boolean;
}

const under = (path: string, root: string) =>
  path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);

/** A path with its `.`, `..` and doubled or trailing slashes resolved, so that `under`
 *  compares folders. */
const clean = (path: string) => posix.normalize(path).replace(/(.)\/+$/, "$1");

/** The harness user's home, or "" when the environment names none. */
const userHome = () => (Deno.env.get("HOME") ?? "").replace(/\/+$/, "");

/** A path, `~/` read as the harness user's home. */
const expand = (path: string) =>
  clean(path.startsWith("~/") ? `${userHome()}${path.slice(1)}` : path);

/** Where in the harness user's home a path lies, or null when it lies elsewhere. */
const inHome = (path: string): string | null => {
  const home = userHome();
  return home && path !== home && under(path, home) ? path.slice(home.length + 1) : null;
};

/** A path as a person writes it: one in the harness user's home from `~/`. */
const tilde = (path: string) => {
  const place = inHome(path);
  return place === null ? path : `~/${place}`;
};

/** A `deployment.mounts` entry: its path, expanded, and whether the bubble may write there. */
export function mountOf(entry: string): { path: string; mode: "rw" | "ro" } {
  const rw = entry.endsWith(":rw");
  return { path: expand(rw ? entry.slice(0, -3) : entry), mode: rw ? "rw" : "ro" };
}

/** The PATH this process inherited, entry by entry. */
const pathEntries = () => (Deno.env.get("PATH") ?? "").split(":");

/** The names in a folder, none when it cannot be read. */
function namesIn(dir: string): string[] {
  try {
    return [...Deno.readDirSync(dir)].map((e) => e.name);
  } catch {
    return [];
  }
}

/** What every bubble makes of the PATH this process inherited, as the boot says it: the
 *  folders it shows, then, when there are any, the ones it leaves out, each as the
 *  `deployment.mounts` entry that shows it: the folder, or the whole of the tool's
 *  (`TOOL_HOMES`), also where a mount shows its PATH folder alone. A folder that is not
 *  there or holds nothing is in neither, nor is one of the org's own, which no mount may
 *  name; one that holds the deno every bubble shows and nothing else is not left out. */
export async function pathNotice(
  { dir, mounts = [] }: { dir: string; mounts?: string[] },
): Promise<string[]> {
  const root = posix.dirname(dir);
  const runtime = Deno.execPath();
  const always = [...SYSTEM, ...toolPaths(await denoDir())];
  const named = mounts.map((m) => mountOf(m).path);
  const shown: string[] = [];
  const left = new Set<string>();
  for (const d of new Set(pathEntries().filter((d) => d.startsWith("/")).map(clean))) {
    const names = namesIn(d);
    if (!names.length || under(d, root) || under(root, d)) continue;
    const given = always.some((r) => under(d, r));
    const holding = named.filter((m) => under(d, m));
    if (given || holding.length) shown.push(tilde(d));
    const tool = TOOL_HOMES.map(expand).find((t) => under(d, t));
    const whole = given || holding.some((m) => !tool || m !== d);
    if (!whole && names.some((n) => `${d}/${n}` !== runtime)) left.add(tilde(tool ?? d));
  }
  const deno = [...SYSTEM, ...named].some((r) => under(runtime, r))
    ? ""
    : `, and deno alone of ${tilde(posix.dirname(runtime))}`;
  return [
    `PATH in a bubble: ${shown.join(", ") || "no folder"}${deno}`,
    ...(left.size
      ? [
        "left out of it, each written as the deployment.mounts entry that shows it: " +
        [...left].map((d) => JSON.stringify(d)).join(", "),
      ]
      : []),
  ];
}

/** The read-only system underneath every view, then the bubble's own /proc, /dev and /tmp. */
function systemBinds(): string[] {
  const args = ["--ro-bind", "/usr", "/usr", "--ro-bind", "/etc", "/etc"];
  args.push("--ro-bind-try", "/opt", "/opt");
  for (const d of ROOT_DIRS) {
    let st: Deno.FileInfo;
    try {
      st = Deno.lstatSync(d);
    } catch {
      continue;
    }
    if (st.isSymlink) args.push("--symlink", Deno.readLinkSync(d), d);
    else if (st.isDirectory) args.push("--ro-bind", d, d);
  }
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
  // the system's ssh drop-ins show owned by nobody here, and ssh refuses a config so owned
  // whole: the system's own file stands, without them
  try {
    if (Deno.statSync(SSH_DROP_INS).isDirectory) {
      args.push("--tmpfs", SSH_DROP_INS, "--remount-ro", SSH_DROP_INS);
    }
  } catch { /* no ssh, or none of its drop-ins */ }
  return args;
}

/** The package's folder when it runs from a checkout, else null. */
function checkout(): string | null {
  const pkg = new URL("../../", import.meta.url);
  return pkg.protocol === "file:" ? pkg.pathname.replace(/\/$/, "") : null;
}

/** The files among a view's binds, each with its inode: a file bind keeps the file it was
 *  laid on, so a view one of whose files was replaced since (a pull's lock, a
 *  `deno upgrade`) is another view, and its bubble is not adopted. */
const filesOf = (view: string[]) =>
  view.flatMap((a, i) => {
    if (!BINDS.has(a)) return [];
    try {
      const s = Deno.statSync(view[i + 1]);
      return s.isFile ? [`${view[i + 1]}:${s.ino}`] : [];
    } catch {
      return [];
    }
  });

/** What the shims run on, read-only, where the system does not already hold it: the deno
 *  that runs the harness, the program and not its folder, which may be one the user keeps
 *  others in; the module cache the shims read; and the package's code when it is a
 *  checkout. */
function toolPaths(cache: string): string[] {
  const pkg = checkout();
  return [Deno.execPath(), cache, ...(pkg ? CHECKOUT : []).map((p) => `${pkg}/${p}`)]
    .map(clean)
    .filter((p) => !SYSTEM.some((r) => under(p, r)));
}

const toolBinds = (cache: string) => toolPaths(cache).flatMap((d) => ["--ro-bind-try", d, d]);

/** The paths a view's binds show. */
const shownBy = (view: string[]) => view.flatMap((a, i) => BINDS.has(a) ? [view[i + 2]] : []);

/** Every place a bind of `view` shows one of `files` at, with the file: the key files its
 *  covers are for. */
function masksIn(view: string[], files: string[]): Map<string, string> {
  const out = new Map<string, string>();
  view.forEach((a, i) => {
    if (!BINDS.has(a)) return;
    const [from, at] = [view[i + 1], view[i + 2]];
    for (const f of files) if (under(f, from)) out.set(`${at}${f.slice(from.length)}`, f);
  });
  return out;
}

/** A cover at each of `masks` whose file is there now. One not there is left alone: bwrap
 *  would make it where it lays the cover. */
function cover(masks: Map<string, string>): string[] {
  return [...masks].flatMap(([at, file]) => {
    try {
      if (!Deno.statSync(file).isFile) return [];
    } catch {
      return [];
    }
    return ["--ro-bind", "/dev/null", at];
  });
}

/** The file a cover is, as the bubble sees it: this machine's /dev/null. */
let nullId: string | undefined;
const idOf = (s: Deno.FileInfo) => `${s.dev}:${s.ino}`;

/** The first of a bubble's key files that is in its view uncovered — replaced by a rename
 *  since its cover was laid, or made after the bubble opened — or null. Read in the
 *  bubble's own view of the files, through its holder's root. */
function uncovered(h: Kept): string | null {
  nullId ??= idOf(Deno.statSync("/dev/null"));
  for (const m of h.masks ?? []) {
    let seen: Deno.FileInfo;
    try {
      seen = Deno.lstatSync(`/proc/${h.target}/root${m}`);
    } catch {
      continue; // not there, or the bubble is gone
    }
    // a link is covered where it leads, as the bubble opened
    if (!seen.isSymlink && idOf(seen) !== nullId) return m;
  }
  return null;
}

/** The pasta program on PATH, or null. */
export const findPasta = (): string | null => onPath("pasta");

/** A program on PATH, or in the system's own folders for one, or null. */
function onPath(name: string): string | null {
  const dirs = [...(Deno.env.get("PATH") ?? "").split(":"), "/usr/sbin", "/sbin"];
  for (const d of dirs) {
    if (!d.startsWith("/")) continue;
    try {
      const s = Deno.statSync(`${d}/${name}`);
      if (s.isFile && ((s.mode ?? 0) & 0o111) !== 0) return `${d}/${name}`;
    } catch { /* not here */ }
  }
  return null;
}

/** What bubbles that asked for a network of their own lack of it, or null when they get it
 *  whole: the sentence the boot and `liquen status` say. Without pasta they are on this
 *  machine's network; without `ip` (iproute2), this machine's addresses other than its
 *  loopback and its main one stay in their reach. */
export function degradedNetwork(
  network: "own" | "host" | undefined,
  pasta: string | null = findPasta(),
  ip: string | null = onPath("ip"),
): string | null {
  if (network === "host") return null;
  if (!pasta) {
    return 'deployment.network is "own" and pasta is not on this machine, so every bubble ' +
      "is on this machine's network, every service on its loopback (a database, a dev " +
      `server, another org) in reach of the agents' shells: install the ${PASTA_PACKAGE} ` +
      "package and restart the org";
  }
  if (!ip) {
    return 'deployment.network is "own" and ip (iproute2) is not on this machine, so a ' +
      "bubble reaches a service listening on every address of this machine at its other " +
      "addresses (a container bridge's, a VPN's): install iproute2 and restart the org";
  }
  return null;
}

/** This machine's addresses a namespace of its own could dial through pasta: every one but
 *  loopback and link-local, each with its prefix length. */
function machineAddresses(): string[] {
  const out = new Set<string>();
  for (const i of Deno.networkInterfaces()) {
    const a = i.address.replace(/%.*$/, "").toLowerCase();
    if (a.startsWith("127.") || a === "::1" || a.startsWith("169.254.") || /^fe[89ab]/.test(a)) {
      continue;
    }
    out.add(`${a}/${i.family === "IPv4" ? 32 : 128}`);
  }
  return [...out];
}

/** Make each of `addresses` unreachable in the network namespace of `outer`, entered through
 *  its user namespace (`unshare`'s, whose capabilities this user has): pasta dials from this
 *  machine whatever the namespace sends, so a service of this machine's listening on every
 *  address would answer at each. False when `ip` could not do it. */
async function fence(outer: number, addresses: string[]): Promise<boolean> {
  if (!addresses.length) return true;
  const ip = onPath("ip");
  if (!ip) return false;
  try {
    const child = new Deno.Command("nsenter", {
      args: [
        "-t",
        String(outer),
        "-U",
        "-n",
        "--preserve-credentials",
        "--keep-caps",
        "--",
        ip,
        "-batch",
        "-",
      ],
      clearEnv: true,
      env: { PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin" },
      stdin: "piped",
      stdout: "null",
      stderr: "piped",
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(
      new TextEncoder().encode(addresses.map((a) => `route replace unreachable ${a}\n`).join("")),
    );
    await writer.close();
    return (await child.output()).success;
  } catch {
    return false;
  }
}

/** The org's bubbles as `liquen status` says them: the network they ask for, why they are
 *  all on this machine's when pasta is missing, and the agents with a living bubble on this
 *  machine's network though their own was asked (pasta refused it, as the run log says). */
export async function bubblesNetwork(
  dir: string,
  network: "own" | "host",
): Promise<{ network: "own" | "host"; degraded: string | null; onHost: string[] }> {
  const onHost: string[] = [];
  let agents: string[] = [];
  try {
    agents = [...Deno.readDirSync(`${dir}/log/bubbles`)].filter((e) => e.isDirectory)
      .map((e) => e.name).sort();
  } catch { /* no bubble yet */ }
  for (const agent of network === "own" ? agents : []) {
    const kept = await keptIn(`${dir}/log/bubbles/${agent}`);
    if (kept.some((h) => living(h) && h.network === "host")) onHost.push(agent);
  }
  return { network, degraded: degradedNetwork(network), onHost };
}

/** Where /etc/resolv.conf leads, its links followed: the file a resolver reads, there or
 *  not; null when there is none. */
function resolverAt(): string | null {
  let path = "/etc/resolv.conf";
  for (let hops = 0; hops < 8; hops++) {
    let st: Deno.FileInfo;
    try {
      st = Deno.lstatSync(path);
    } catch {
      return hops ? path : null;
    }
    if (!st.isSymlink) return path;
    const to = Deno.readLinkSync(path);
    path = posix.normalize(to.startsWith("/") ? to : `${posix.dirname(path)}/${to}`);
  }
  return null;
}

/** A bubble's resolver file: this machine's, and for a network of its own the one
 *  nameserver pasta answers on, with this machine's search and options lines. */
function resolverFile(network: "own" | "host"): string {
  let host = "";
  try {
    host = Deno.readTextFileSync("/etc/resolv.conf");
  } catch { /* none here */ }
  if (network === "host") return host;
  const kept = host.split("\n").filter((l) => /^\s*(search|domain|options)\b/.test(l));
  return [`nameserver ${DNS_FORWARD}`, ...kept].join("\n") + "\n";
}

/** The folder of `path` a bubble shows by the classification, whatever it stands in, or
 *  null: the system underneath, what the tools run on, the org's mounts, any agent's
 *  folder, the shared floor and the system docs. */
export async function shownFolder(
  path: string,
  { dir, mounts = [] }: { dir: string; mounts?: string[] },
): Promise<string | null> {
  const folders = [
    ...shownBy(systemBinds()),
    ...toolPaths(await denoDir()),
    ...mounts.map((m) => mountOf(m).path),
    `${dir}/agents`,
    `${dir}/shared`,
    `${dir}/system`,
  ];
  return folders.find((f) => f.startsWith("/") && under(path, f)) ?? null;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** When `pid` started, or null when there is no such process. */
function startOf(pid: number): string | null {
  try {
    const stat = Deno.readTextFileSync(`/proc/${pid}/stat`);
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

const living = (r: Kept) => startOf(r.init) === r.start && startOf(r.target) !== null;

/** Does anything but the bubble's own two processes run in it? */
function holdsJobs(r: Kept): boolean {
  let ns: string;
  try {
    ns = Deno.readLinkSync(`/proc/${r.target}/ns/pid`);
  } catch {
    return false;
  }
  for (const e of Deno.readDirSync("/proc")) {
    const pid = Number(e.name);
    if (!Number.isInteger(pid) || pid === r.init || pid === r.target) continue;
    try {
      if (Deno.readLinkSync(`/proc/${pid}/ns/pid`) === ns) return true;
    } catch { /* gone, or not ours to read */ }
  }
  return false;
}

/** End a bubble: its first process, and its pid namespace with it, and the pasta that
 *  gave it its network, which would follow within a second. */
async function end(h: Holder): Promise<void> {
  if (h.ended) return;
  h.ended = true;
  for (const [pid, start] of [[h.init, h.start], [h.pasta?.pid, h.pasta?.start]] as const) {
    if (pid === undefined || startOf(pid) !== start) continue;
    try {
      Deno.kill(pid, "SIGKILL");
    } catch { /* already gone */ }
  }
  await Deno.remove(h.path).catch(() => {});
}

/** The places made in an agent's folder for mounts to lie on, each as a path from it. */
async function placesIn(records: string): Promise<Set<string>> {
  try {
    return new Set(JSON.parse(await Deno.readTextFile(`${records}/places`)));
  } catch {
    return new Set();
  }
}

/** Whether `place` in the agent's folder is as it was made: an empty file, or a folder that
 *  holds nothing but other such places. */
function untouched(home: string, place: string, made: Set<string>): boolean {
  if (!made.has(place)) return false;
  try {
    const s = Deno.lstatSync(`${home}/${place}`);
    if (!s.isDirectory) return s.isFile && s.size === 0;
    return [...Deno.readDirSync(`${home}/${place}`)]
      .every((e) => untouched(home, `${place}/${e.name}`, made));
  } catch {
    return false;
  }
}

/** What a mount at `place` in the agent's folder needs made there, its parents first; null
 *  when the agent has something of its own at it, or a file or a link on the way to it. */
function needs(home: string, place: string, folder: boolean, made: Set<string>): string[] | null {
  const parts = place.split("/");
  const out: string[] = [];
  for (let i = 1; i <= parts.length; i++) {
    const at = parts.slice(0, i).join("/");
    let s: Deno.FileInfo;
    try {
      s = Deno.lstatSync(`${home}/${at}`);
    } catch {
      out.push(at);
      continue;
    }
    if (at !== place && !s.isDirectory) return null;
    if (at === place && !(s.isDirectory === folder && untouched(home, at, made))) return null;
  }
  return out;
}

/** Take away the places made in an agent's folder that no mount in `laid` lies on: each only
 *  while it is as it was made, and none a link of the agent's leads to. */
async function tidy(dir: string, agentId: string, laid: Set<string> = new Set()): Promise<void> {
  const home = `${dir}/agents/${agentId}`;
  const records = `${dir}/log/bubbles/${agentId}`;
  const made = await placesIn(records);
  if (!made.size) return;
  const kept: string[] = [];
  // the longest first, so a folder is empty of its places when its turn comes
  for (const place of [...made].sort((a, b) => b.length - a.length)) {
    if ([...laid].some((l) => under(l, place))) kept.push(place);
    else if (needs(home, place, true, made) || needs(home, place, false, made)) {
      await Deno.remove(`${home}/${place}`).catch(() => {});
    }
  }
  if (kept.length) await Deno.writeTextFile(`${records}/places`, JSON.stringify(kept));
  else await Deno.remove(`${records}/places`).catch(() => {});
}

/** The bubbles an agent's records name, each with its record's path. A record that does
 *  not parse is let go. */
async function keptIn(records: string): Promise<Holder[]> {
  const out: Holder[] = [];
  let entries: Deno.DirEntry[];
  try {
    entries = [...Deno.readDirSync(records)];
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!e.name.endsWith(".json")) continue;
    const path = `${records}/${e.name}`;
    try {
      out.push({ ...JSON.parse(await Deno.readTextFile(path)), path });
    } catch {
      await Deno.remove(path).catch(() => {});
    }
  }
  return out;
}

/** End every bubble the org's records name, and what runs in them, whichever harness
 *  opened them: a stop's word on the bubbles, which holds when main was killed before its
 *  own close ended them. Answers how many were still living. */
export async function endBubbles(dir: string): Promise<number> {
  const all = `${dir}/log/bubbles`;
  let agents: string[];
  try {
    agents = [...Deno.readDirSync(all)].filter((e) => e.isDirectory).map((e) => e.name);
  } catch {
    return 0;
  }
  let ended = 0;
  for (const agent of agents) {
    for (const h of await keptIn(`${all}/${agent}`)) {
      if (living(h)) ended++;
      await end(h);
    }
    await tidy(dir, agent);
  }
  return ended;
}

export async function openBubble(
  { dir, agentId, mounts = [], hidden = [], network = "own", proxyPort, pasta = findPasta() }:
    BubbleOptions,
): Promise<Bubble> {
  const root = dir.replace(/\/[^/]+$/, "");
  const shown = mounts.map(mountOf);
  for (const { path: m } of shown) {
    if (under(root, m) || under(m, root)) {
      throw new Error(
        `deployment.mounts: ${m} ${under(root, m) ? "holds" : "lies in"} the org's ` +
          "folder, which a bubble shows by the data classification alone",
      );
    }
  }
  const home = `${dir}/agents/${agentId}`;
  const records = `${dir}/log/bubbles/${agentId}`;
  // the folders the classification shows: a cwd under one of them needs no wider view
  const ground: [string, "rw" | "ro"][] = [
    [home, "rw"],
    [`${dir}/shared`, "rw"],
    [`${dir}/system`, "ro"],
  ];
  const cache = await denoDir();
  await Deno.mkdir(records, { recursive: true });
  // a network of its own where pasta can give it one, else this machine's
  const asked: "own" | "host" = network === "own" && pasta ? "own" : "host";
  // the resolver files, written in place: a bubble that binds one reads what is there now
  const resolver = resolverAt();
  const resolvers = { own: `${records}/resolv.own.conf`, host: `${records}/resolv.host.conf` };
  for (const net of ["own", "host"] as const) {
    await Deno.writeTextFile(resolvers[net], resolverFile(net));
  }

  /** The places made in the agent's folder so far, the ones a view of this harness's lays a
   *  mount at, and the ones said to be the agent's own. */
  let made = new Set<string>();
  const laid = new Set<string>();
  const said = new Set<string>();
  /** The mounts that lie in the user's home, bound at the same place in the agent's folder,
   *  and what they need made there. */
  const atHome = () => {
    const binds: string[] = [];
    const making: string[] = [];
    const paths = new Set(pathEntries().map(clean));
    for (const { path, mode } of shown) {
      const place = inHome(path);
      // a PATH folder is found on PATH, and laid in the agent's home it would take the place
      // of the one its own installs go to (`~/.local/bin`)
      if (!place || paths.has(path)) continue;
      let source: Deno.FileInfo;
      try {
        source = Deno.statSync(path);
      } catch {
        continue; // not on this machine: nothing to lay
      }
      const need = needs(home, place, source.isDirectory, made);
      if (need) {
        binds.push(mode === "rw" ? "--bind-try" : "--ro-bind-try", path, `${home}/${place}`);
        making.push(...need);
        laid.add(place);
      } else if (!said.has(place)) {
        said.add(place);
        console.error(
          `[exec] ${agentId} has a ${place} of its own in its folder, which stays: the one ` +
            `deployment.mounts names is at ${path} alone. Move ${home}/${place} away and ` +
            "restart the org to have it in the agent's HOME too",
        );
      }
    }
    return { binds, making };
  };

  /** The view a bubble opens with: its binds, the key files they show, the binds with a
   *  cover over each of those that is there now, and what they need made in the agent's
   *  folder. */
  const viewFor = (wide: string | undefined, net: "own" | "host") => {
    const args = [...systemBinds(), ...toolBinds(cache)];
    for (const { path, mode } of shown) {
      args.push(mode === "rw" ? "--bind-try" : "--ro-bind-try", path, path);
    }
    // the stood-in directory over the system, and the classification over it
    if (wide) args.push("--bind", wide, wide);
    if (wide && under(dir, wide)) args.push("--tmpfs", dir);
    for (const [path, mode] of ground) {
      args.push(mode === "rw" ? "--bind-try" : "--ro-bind-try", path, path);
    }
    const { binds, making } = atHome();
    args.push(...binds);
    const masks = masksIn(args, [...hidden, ...(wide ? [`${root}/.env`] : [])]);
    // the resolver file: a network of its own asks pasta's address, laid over this machine's
    // file or where its link leads out of the view; on this machine's network the view
    // reads this machine's file, and where its link leads out of the view (a resolver's
    // folder under /run) a copy is laid there
    if (resolver) {
      const shown = shownBy(args).some((s) => under(resolver, s));
      const there = (() => {
        try {
          return Deno.statSync(resolver).isFile;
        } catch {
          return false;
        }
      })();
      if (!shown || (net === "own" && there)) {
        args.push("--ro-bind", resolvers[net], resolver);
      }
    }
    return { binds: args, masks: [...masks.keys()], view: [...args, ...cover(masks)], making };
  };

  // the bubbles the last harness left: one is adopted when the view it holds is the one
  // this harness would open, the rest end once nothing runs in them
  const holders = new Map<string, Promise<Holder>>();
  const stale: Holder[] = [];
  for (const h of await keptIn(records)) {
    if (living(h)) stale.push(h);
    else await Deno.remove(h.path).catch(() => {});
  }
  if (!stale.length) await tidy(dir, agentId);
  made = await placesIn(records);
  // a bubble is the view it binds, and the network it is on: its covers follow what is
  // there, and are checked, and a network of its own reaches the proxy at one port
  const viewHash = (binds: string[], net: "own" | "host") =>
    sha256(
      JSON.stringify([
        binds,
        HOLDER,
        filesOf(binds),
        net === "own" ? { network: net, proxy: proxyPort ?? null } : { network: net },
      ]),
    );

  /** This machine's addresses that came since `h` was last fenced, made unreachable in its
   *  network of its own: a container network or a VPN brought up while it stands. */
  let unfenced = false;
  const fences = async (h: Holder): Promise<Holder> => {
    if (h.network !== "own" || !h.outer || startOf(h.outer.pid) !== h.outer.start) return h;
    const fresh = machineAddresses().filter((a) => !h.fenced?.includes(a));
    if (!fresh.length) return h;
    if (!await fence(h.outer.pid, fresh) && !unfenced) {
      unfenced = true;
      console.error(
        `[exec] DEGRADED: the bubble for ${h.what ?? agentId} reaches this machine at its ` +
          "addresses other than loopback (ip could not fence them): install iproute2",
      );
    }
    h.fenced = [...h.fenced ?? [], ...fresh];
    return h;
  };

  /** Whether `h` still covers every key file in its view; one that does not is ended. One
   *  ended already covers none: its view goes before its processes do, and what is in it can
   *  no longer be read. */
  const holds = async (h: Holder): Promise<boolean> => {
    if (h.ended) return false;
    const bare = uncovered(h);
    if (bare === null) return true;
    console.error(
      `[exec] the bubble for ${h.what ?? agentId} ends, its jobs with it: ${bare} came into ` +
        "its view uncovered, replaced or made after it opened; the next call opens one that " +
        "covers it",
    );
    await end(h);
    return false;
  };

  const hold = (wide?: string): Promise<Holder> => {
    const key = wide ?? "";
    const known = holders.get(key);
    if (known) {
      return known.then(async (h) => {
        if (living(h) && await holds(h)) return await fences(h);
        if (holders.get(key) === known) holders.delete(key);
        return hold(wide);
      });
    }
    const opened = (async () => {
      const place = (await sha256(key)).slice(0, 16);
      const what = `${agentId}${wide ? ` at ${wide}` : ""}`;
      const open = async (net: "own" | "host"): Promise<Holder> => {
        const { binds, masks, view, making } = viewFor(wide, net);
        const hash = await viewHash(binds, net);
        // a record per place and view: one left for another view at the same place keeps
        // its own, and its end takes nothing of this one's
        const path = `${records}/${place}-${hash.slice(0, 16)}.json`;
        const left = stale.findIndex((h) => h.view === hash && h.path === path);
        if (left >= 0) {
          // the same binds show the same key files
          const h = { ...stale.splice(left, 1)[0], masks, network: net, what };
          if (await holds(h)) return await fences(h);
        }
        if (making.length) {
          for (const place of making) made.add(place);
          await Deno.writeTextFile(`${records}/places`, JSON.stringify([...made]));
        }
        const own = net === "own" ? { pasta: pasta!, proxyPort } : {};
        const record = await startHolder(view, `${path.slice(0, -5)}.log`, what, own);
        const kept: Kept = { ...record, view: hash, masks, network: net };
        await Deno.writeTextFile(path, JSON.stringify(kept));
        return await fences({ ...kept, path, what });
      };
      if (asked === "host") return await open("host");
      try {
        return await open("own");
      } catch (err) {
        if (!(err instanceof NoNetwork)) throw err;
        console.error(
          `[exec] the bubble for ${what} is on this machine's network, every service on its ` +
            `loopback in reach: ${err.message}`,
        );
        return await open("host");
      }
    })();
    holders.set(key, opened);
    opened.catch(() => {
      if (holders.get(key) === opened) holders.delete(key);
    });
    return opened;
  };

  /** Every bubble checked for its covers at once, one pass at a time: what a watch on the
   *  key files' folders runs. */
  let checking = Promise.resolve();
  const check = () =>
    checking = checking.then(async () => {
      for (const h of [...stale]) {
        if (living(h) && await holds(h)) continue;
        stale.splice(stale.indexOf(h), 1);
        await end(h);
      }
      for (const [key, p] of [...holders]) {
        const h = await p.catch(() => undefined);
        if (h && living(h) && !(await holds(h)) && holders.get(key) === p) holders.delete(key);
      }
    }).catch(() => {});
  const folders = [...hidden, `${root}/.env`].map((f) => f.replace(/\/[^/]+$/, ""));
  const watched = [...new Set(folders)].filter((d) => {
    try {
      return Deno.statSync(d).isDirectory;
    } catch {
      return false;
    }
  });
  const watch = watched.length ? Deno.watchFs(watched, { recursive: false }) : undefined;
  if (watch) {
    void (async () => {
      for await (const _ of watch) void check();
    })().catch(() => {});
  }

  try {
    await hold();
  } catch (err) {
    watch?.close();
    if (!stale.length) await tidy(dir, agentId);
    throw err;
  }
  for (const h of [...stale]) {
    if (holdsJobs(h)) continue;
    stale.splice(stale.indexOf(h), 1);
    await end(h);
  }
  if (!stale.length) await tidy(dir, agentId, laid);
  await check(); // the ones left running, which nothing checked while no harness ran
  // found on this machine's PATH, which may name a newer one ahead of the system's: the PATH
  // a spawn is issued is the view's
  const nsenter = onPath("nsenter") ?? "nsenter";
  return {
    path(cwd) {
      const seen = (d: string) =>
        under(d, dir)
          ? ground.some(([path]) => under(d, path))
          : [...SYSTEM, ...toolPaths(cache), ...shown.map((m) => m.path), cwd]
            .some((path) => under(d, path));
      // an entry that is no absolute path names a place from where the shell stands
      return pathEntries().filter((d) => !d.startsWith("/") || seen(clean(d))).join(":");
    },
    async enter(cwd) {
      // the whole tree, bound, carries the machine's own /proc and every mount under it
      if (cwd === "/") throw new Error("a bubble cannot hold the root of the filesystem");
      const covered = ground.some(([path]) => under(cwd, path));
      const { target, network } = await hold(covered ? undefined : cwd);
      return [
        nsenter,
        "-t",
        String(target),
        "-U",
        "-m",
        "-p",
        "-i",
        "-u",
        ...(network === "own" ? ["-n"] : []),
        "--preserve-credentials",
        `--wdns=${cwd}`,
        "--",
      ];
    },
    async close(jobs) {
      try {
        watch?.close();
      } catch { /* already closed */ }
      await checking;
      if (jobs === "leave") return;
      const all = [...holders.values()];
      holders.clear();
      for (const h of all) {
        const held = await h.catch(() => undefined);
        if (held) await end(held);
      }
      for (const h of stale.splice(0)) await end(h);
      await tidy(dir, agentId);
    },
  };
}

/** Open one bubble: bubblewrap with the namespaces its own and the holder as its first
 *  process, in a session of its own so it outlives the harness, bubblewrap's errors into
 *  the bubble's log ($0). The holder's environment is a PATH alone — a shell in the
 *  bubble can read what the processes beside it were started with. */
async function startHolder(
  view: string[],
  log: string,
  what: string,
  own: { pasta?: string; proxyPort?: number },
): Promise<Omit<Kept, "view">> {
  // a network of its own is made around bubblewrap, in a user namespace of this user's that
  // pasta can enter: bubblewrap's own, nested, holds no capability over it
  const net = own.pasta ? ["unshare", "--user", "--map-current-user", "--net", "--"] : [];
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command("setsid", {
      args: [
        "sh",
        "-c",
        'exec "$@" 2>>"$0"',
        log,
        ...net,
        "bwrap",
        ...view,
        "--unshare-user",
        "--unshare-pid",
        "--unshare-ipc",
        "--unshare-uts",
        "--unshare-cgroup-try",
        "--uid",
        String(Deno.uid()),
        "--gid",
        String(Deno.gid()),
        "--clearenv",
        "--setenv",
        "PATH",
        "/usr/bin:/bin",
        "--",
        ...HOLDER,
      ],
      clearEnv: true,
      env: { PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin" },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch (err) {
    throw new Error(
      `bubble for ${what}: cannot run setsid (${
        err instanceof Error ? err.message : String(err)
      }) — deployment.sandbox "bwrap" needs util-linux`,
    );
  }
  child.unref();
  // what goes wrong before bubblewrap runs is said on stderr, which closes once it does
  const before = new Response(child.stderr).text().catch(() => "");
  const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ready = await Promise.race([
    lines.read().then((r) => r.value?.startsWith("ready") ?? false, () => false),
    child.status.then(() => false),
    new Promise<false>((resolve) => timer = setTimeout(() => resolve(false), READY_MS)),
  ]);
  clearTimeout(timer);
  lines.cancel().catch(() => {});
  if (!ready) {
    try {
      child.kill("SIGKILL");
    } catch { /* already gone */ }
    const said = [await before, await Deno.readTextFile(log).catch(() => "")]
      .join("\n").trim().split("\n").slice(-5).join("\n");
    // a namespace `unshare` could not make is the network's to lose, not the bubble's
    if (net.length && /^unshare:/m.test(said)) {
      throw new NoNetwork(said.split("\n").filter((l) => l.startsWith("unshare:")).at(-1)!);
    }
    throw new Error(
      `bubble for ${what} did not open: ${said || "no word from it"} — ` +
        `deployment.sandbox "bwrap" needs bubblewrap and util-linux`,
    );
  }
  // bwrap → the bubble's init → the holder: the holder stands in every namespace the
  // bubble has, its mounts already in place
  const init = childrenOf(child.pid)[0];
  const target = init === undefined ? undefined : childrenOf(init)[0];
  const start = init === undefined ? null : startOf(init);
  if (target === undefined || start === null) {
    try {
      if (init !== undefined) Deno.kill(init, "SIGKILL");
    } catch { /* already gone */ }
    throw new Error(`bubble for ${what}: its holder could not be found`);
  }
  if (!own.pasta) return { init, start, target };
  try {
    const outer = { pid: child.pid, start: startOf(child.pid) ?? "" };
    return {
      init,
      start,
      target,
      outer,
      pasta: await attachPasta(own.pasta, child.pid, own.proxyPort),
    };
  } catch (err) {
    try {
      Deno.kill(init, "SIGKILL");
    } catch { /* already gone */ }
    throw err;
  }
}

/** A network of its own could not be had: the bubble is opened on this machine's. */
class NoNetwork extends Error {}

/** pasta, attached to the network namespace `pid` stands in (bubblewrap's first process,
 *  in the user namespace `unshare` made): the namespace configured from this machine's
 *  interface, its loopback up, no port forwarded either way but the proxy's, out to this
 *  machine's loopback, no address of the namespace mapped to this machine, and DNS answered
 *  at `DNS_FORWARD`. It forks into the background once the namespace is ready, in a session
 *  of its own, and ends once `pid` does. */
async function attachPasta(
  pasta: string,
  pid: number,
  proxyPort: number | undefined,
): Promise<{ pid: number; start: string }> {
  const file = await Deno.makeTempFile({ prefix: "liquen-pasta-" });
  try {
    let out: Deno.CommandOutput | null;
    try {
      const child = new Deno.Command(pasta, {
        args: [
          "--config-net",
          "--quiet",
          "--no-map-gw",
          "-t",
          "none",
          "-u",
          "none",
          "-T",
          proxyPort ? String(proxyPort) : "none",
          "-U",
          "none",
          "--dns-forward",
          DNS_FORWARD,
          "--pid",
          file,
          String(pid),
        ],
        clearEnv: true,
        env: { PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin" },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).spawn();
      let timer: ReturnType<typeof setTimeout> | undefined;
      out = await Promise.race([
        child.output(),
        new Promise<null>((resolve) => timer = setTimeout(() => resolve(null), READY_MS)),
      ]);
      clearTimeout(timer);
      if (out === null) {
        try {
          child.kill("SIGKILL");
        } catch { /* already gone */ }
        throw new NoNetwork(`pasta gave no word in ${READY_MS / 1000}s`);
      }
    } catch (err) {
      if (err instanceof NoNetwork) throw err;
      throw new NoNetwork(`pasta could not run (${err instanceof Error ? err.message : err})`);
    }
    const said = new TextDecoder().decode(out.stderr).trim().split("\n").slice(-3).join("; ");
    if (!out.success) throw new NoNetwork(`pasta refused: ${said || `exit ${out.code}`}`);
    const daemon = Number((await Deno.readTextFile(file)).trim());
    const start = Number.isInteger(daemon) && daemon > 0 ? startOf(daemon) : null;
    if (start === null) throw new NoNetwork("pasta said it was ready, and is gone");
    return { pid: daemon, start };
  } finally {
    await Deno.remove(file).catch(() => {});
  }
}

function childrenOf(pid: number): number[] {
  try {
    return Deno.readTextFileSync(`/proc/${pid}/task/${pid}/children`).trim().split(/\s+/)
      .filter(Boolean).map(Number);
  } catch {
    return [];
  }
}
