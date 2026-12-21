/**
 * exec/bubble.ts — an agent's shells inside bubblewrap (DESIGN §9, `deployment.sandbox: "bwrap"`).
 *
 * A bubble is a set of namespaces with one VIEW of the filesystem, held open by its first
 * process, the holder, which only waits. A call enters it — `setsid nsenter … bash -c` — so
 * the call is a process group the harness spawned, probes and kills exactly as a bare one,
 * and a job it leaves running lives on in the bubble.
 *
 * The view is the data classification, enforced by the mounts instead of by owners:
 *   the system underneath   read-only: /usr, /etc, the runtime, its module cache, the package
 *   agents/<id>             the agent's own folder, writable — its HOME
 *   shared/                 the shared floor, writable
 *   system/                 read-only
 *   everything else         absent: log/ (the substrate: the vault, the egress proxy's CA
 *                           key and nonces), storage/, the peers' folders, the org's .env,
 *                           the user's home, and of a package checkout all but what its
 *                           tools run on (src/, deno.json, deno.lock)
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
 * The org may show more of the machine (`deployment.mounts`), read-only unless an entry says
 * `:rw`: the folders a tool installed in the user's home runs on beside its PATH folder, a
 * repository a coding agent works in.
 *
 * The network is the machine's: a bubble fences files, processes and the environment, and
 * its shells reach the world, this machine's loopback and the egress proxy as a bare shell
 * does.
 *
 * A bubble outlives the harness that opened it, as its jobs do: each is recorded under
 * `log/bubbles/<agent>/`, and the next harness adopts the one whose view it would open
 * itself. One opened for another view, by another version, stays while a job runs in it
 * and ends once none does. `close("end")` ends them all, and a stop ends what the records
 * still name once main is down (`endBubbles`), so a main killed before its close leaves none.
 */

import { denoDir } from "./bash.ts";

export interface Bubble {
  /** The argv a spawn runs under to be inside the bubble, standing at `cwd`: a bubble whose
   *  view holds `cwd`, opened on first need. */
  enter(cwd: string): Promise<string[]>;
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
}

/** The folders tools installed in the user's home run on, beside their PATH folders. */
const TOOL_HOMES = ["~/.local/share/mise", "~/.nvm", "~/.local/share/uv"];
/** What the shims run on in a package checkout: its code and the config and lock that
 *  resolve its imports. The rest of the checkout, its .env and .git among it, is out of
 *  view. */
const CHECKOUT = ["src", "deno.json", "deno.lock"];
/** The holder: it says `ready` once the namespaces exist, then holds them open. */
const HOLDER = ["/bin/sh", "-c", "echo ready && exec sleep infinity"];
/** How long a holder is given to say `ready`. */
const READY_MS = 10_000;
const SSH_DROP_INS = "/etc/ssh/ssh_config.d";
/** The system dirs a distribution keeps either as directories or as links into /usr. */
const ROOT_DIRS = ["/bin", "/sbin", "/lib", "/lib32", "/lib64"];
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
}

interface Holder extends Kept {
  path: string;
  /** Who it is for, as the run log names it: the agent, and where a stand put it. */
  what?: string;
}

const under = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

/** A path, `~/` read as the harness user's home. */
const expand = (path: string) =>
  path.startsWith("~/")
    ? `${(Deno.env.get("HOME") ?? "").replace(/\/+$/, "")}${path.slice(1)}`
    : path;

/** A `deployment.mounts` entry: its path, expanded, and whether the bubble may write there. */
export function mountOf(entry: string): { path: string; mode: "rw" | "ro" } {
  const rw = entry.endsWith(":rw");
  return { path: expand(rw ? entry.slice(0, -3) : entry), mode: rw ? "rw" : "ro" };
}

/** The tool folders in the user's home that hold a PATH folder and that no mount shows
 *  whole: a bubble shows them only by those PATH folders. As written in `TOOL_HOMES`. */
export function partialToolHomes(mounts: string[]): string[] {
  const shown = mounts.map((m) => mountOf(m).path);
  const path = (Deno.env.get("PATH") ?? "").split(":");
  return TOOL_HOMES.filter((t) => {
    const home = expand(t);
    return path.some((d) => under(d, home)) && !shown.some((m) => under(home, m));
  });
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

/** Which of a checkout's files a view binds, each by its inode: a file bind keeps the file
 *  it was laid on, so a checkout whose config or lock was replaced since (a pull, a
 *  `deno add`) is another view, and its bubble is not adopted. */
function checkoutFiles(): string[] {
  const pkg = checkout();
  return (pkg ? CHECKOUT : []).flatMap((p) => {
    try {
      const s = Deno.statSync(`${pkg}/${p}`);
      return s.isFile ? [`${p}:${s.ino}`] : [];
    } catch {
      return [];
    }
  });
}

/** What the shims and the agent's own tools run on, read-only: the runtime, the module
 *  cache the shims read, the package's code when it is a checkout, and every PATH
 *  directory the system dirs do not already hold. */
function toolPaths(cache: string): string[] {
  const dirs = new Set<string>([Deno.execPath().replace(/\/[^/]+$/, ""), cache]);
  const pkg = checkout();
  for (const p of pkg ? CHECKOUT : []) dirs.add(`${pkg}/${p}`);
  for (const d of (Deno.env.get("PATH") ?? "").split(":")) {
    if (!d.startsWith("/") || ["/usr", ...ROOT_DIRS].some((r) => under(d, r))) continue;
    dirs.add(d);
  }
  return [...dirs];
}

const toolBinds = (cache: string) => toolPaths(cache).flatMap((d) => ["--ro-bind-try", d, d]);

/** The paths a view's binds show. */
const shownBy = (view: string[]) => view.flatMap((a, i) => BINDS.has(a) ? [view[i + 2]] : []);

/** Of `files`, the ones a bind of `view` shows: the key files its covers are for. */
const masksIn = (view: string[], files: string[]) => {
  const shown = shownBy(view);
  return files.filter((f) => shown.some((s) => under(f, s)));
};

/** A cover over each of `masks` that is a file now. One not there is left alone: bwrap
 *  would make it where it lays the cover. */
function cover(masks: string[]): string[] {
  return masks.flatMap((f) => {
    try {
      if (!Deno.statSync(f).isFile) return [];
    } catch {
      return [];
    }
    return ["--ro-bind", "/dev/null", f];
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

/** End a bubble: its first process, and its pid namespace with it. */
async function end(h: Holder): Promise<void> {
  if (living(h)) {
    try {
      Deno.kill(h.init, "SIGKILL");
    } catch { /* already gone */ }
  }
  await Deno.remove(h.path).catch(() => {});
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
  }
  return ended;
}

export async function openBubble(
  { dir, agentId, mounts = [], hidden = [] }: BubbleOptions,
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

  /** The view a bubble opens with: its binds, the key files they show, and the binds with
   *  a cover over each of those that is there now. */
  const viewFor = (wide?: string) => {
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
    const masks = masksIn(args, [...hidden, ...(wide ? [`${root}/.env`] : [])]);
    return { binds: args, masks, view: [...args, ...cover(masks)] };
  };

  // the bubbles the last harness left: one is adopted when the view it holds is the one
  // this harness would open, the rest end once nothing runs in them
  const holders = new Map<string, Promise<Holder>>();
  const stale: Holder[] = [];
  for (const h of await keptIn(records)) {
    if (living(h)) stale.push(h);
    else await Deno.remove(h.path).catch(() => {});
  }
  // a bubble is the view it binds: its covers follow what is there, and are checked
  const viewHash = (binds: string[]) => sha256(JSON.stringify([binds, HOLDER, checkoutFiles()]));

  /** Whether `h` still covers every key file in its view; one that does not is ended. */
  const holds = async (h: Holder): Promise<boolean> => {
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
        if (living(h) && await holds(h)) return h;
        if (holders.get(key) === known) holders.delete(key);
        return hold(wide);
      });
    }
    const opened = (async () => {
      const { binds, masks, view } = viewFor(wide);
      const hash = await viewHash(binds);
      const path = `${records}/${(await sha256(key)).slice(0, 16)}.json`;
      const what = `${agentId}${wide ? ` at ${wide}` : ""}`;
      const left = stale.findIndex((h) => h.view === hash && h.path === path);
      if (left >= 0) {
        // the same binds show the same key files
        const h = { ...stale.splice(left, 1)[0], masks, what };
        if (await holds(h)) return h;
      }
      const record = await startHolder(view, `${path.slice(0, -5)}.log`, what);
      const kept: Kept = { ...record, view: hash, masks };
      await Deno.writeTextFile(path, JSON.stringify(kept));
      return { ...kept, path, what };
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
    throw err;
  }
  for (const h of [...stale]) {
    if (holdsJobs(h)) continue;
    stale.splice(stale.indexOf(h), 1);
    await end(h);
  }
  await check(); // the ones left running, which nothing checked while no harness ran
  return {
    async enter(cwd) {
      // the whole tree, bound, carries the machine's own /proc and every mount under it
      if (cwd === "/") throw new Error("a bubble cannot hold the root of the filesystem");
      const covered = ground.some(([path]) => under(cwd, path));
      const { target } = await hold(covered ? undefined : cwd);
      return [
        "nsenter",
        "-t",
        String(target),
        "-U",
        "-m",
        "-p",
        "-i",
        "-u",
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
    },
  };
}

/** Open one bubble: bubblewrap with the namespaces its own and the holder as its first
 *  process, in a session of its own so it outlives the harness, bubblewrap's errors into
 *  the bubble's log ($0). The holder's environment is a PATH alone — a shell in the
 *  bubble can read what the processes beside it were started with. */
async function startHolder(view: string[], log: string, what: string): Promise<Omit<Kept, "view">> {
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command("setsid", {
      args: [
        "sh",
        "-c",
        'exec "$@" 2>>"$0"',
        log,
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
  return { init, start, target };
}

function childrenOf(pid: number): number[] {
  try {
    return Deno.readTextFileSync(`/proc/${pid}/task/${pid}/children`).trim().split(/\s+/)
      .filter(Boolean).map(Number);
  } catch {
    return [];
  }
}
