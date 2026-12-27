/**
 * attach.ts — the attach client's shared half (DESIGN §2, §9): resolve which agent, find
 * its door, raise a daemon when nothing answers, and speak the wire. The REPL and the CLI
 * are surfaces over this; neither holds a log handle — the attach path is the only path.
 *
 * Every failure here raises: no project, no such agent, no daemon on the socket. They are
 * errors, and an error is a throw — a surface that wants to dress one up catches it.
 */

import { TextLineStream } from "@std/streams";
import { userInfo } from "node:os";
import { EFFORTS, findRoot, PROVIDERS } from "./config.ts";
import { JOB_ENV } from "./exec/jobs.ts";
import { conflictLines, readConfig } from "./org.ts";
import { applied } from "./reload.ts";
import { principalDoor } from "./run.ts";
import { moduleArgs } from "./versions.ts";
import type { Status, Tune } from "./door.ts";
import type { Delta, Effort, Event, PermissionVerdict } from "./types.ts";
import type { UsageRow } from "./store/log.ts";

// A raised daemon owes the client a bound socket within this window — seeding, the exec
// planes and the proxy all sit between spawn and bind.
const ATTACH_TIMEOUT_MS = 20_000;
const ATTACH_RETRY_MS = 250;

export interface Attached {
  root: string;
  dir: string; // the org's data root: `${root}/data`
  target: string; // the agent this client fronts
  username: string; // the trusted-localhost principal (§9): the OS username
  model: string; // what will run: the flags' word where one was given, else the roster's
  effort: Effort | null; // how hard that model is asked to think; null ⇒ the model decides
  /** The flags' model settings, as the tail carries them (§9) — the session thinks with
   *  these while this client is attached. Empty when none was given. */
  tune: Tune;
  timezone: string; // the org's clock (§5) — the one a recalled stamp is read in
  paused: boolean; // no session runs (mind: false, §4): the door reads, it takes no orders
}

/** Where the agent works, as each surface's help says it (§9). */
export const WORKS =
  `The agent's shell starts in the agent's own folder, wherever you run this; --dir names the
  org. Any other folder you name by its path: with no sandbox the agent reaches what you do,
  in a bubble (deployment.sandbox "bwrap") what deployment.mounts names.`;

/** `--model <name>` · `--effort <level>` · `--provider <name>`: a session choice, like the
 *  session itself, so flags and never config. Spliced OUT of `args`, so a surface's own
 *  parsing sees only its own words; a level or a provider the harness has no word for
 *  fails here, before anything attaches — the daemon judges the model's name against the
 *  provider once the tail asks. */
export function tuneFlags(args: string[]): Tune {
  const tune: Tune = {};
  for (const key of ["model", "effort", "provider"] as const) {
    const i = args.indexOf(`--${key}`);
    if (i < 0) continue;
    const [, v] = args.splice(i, 2);
    if (v === undefined || v === "" || v.startsWith("-")) throw new Error(`--${key} needs a word`);
    if (key === "effort" && !(EFFORTS as readonly string[]).includes(v)) {
      throw new Error(`--effort ${v}: one of ${EFFORTS.join(", ")}`);
    }
    if (key === "provider" && !(PROVIDERS as readonly string[]).includes(v)) {
      throw new Error(`--provider ${v}: one of ${PROVIDERS.join(", ")}`);
    }
    tune[key] = v as Effort;
  }
  return tune;
}

/** The org lives where you run liquen: the nearest config.yaml up from cwd is the project
 *  marker, and the substrate sits beside it. The roster is the catalog's — an agent the
 *  config does not declare cannot run. When the agent folder shares the OS username, no
 *  identity map exists at all (principal name = agent name); an explicit argument talks
 *  to another agent — a session choice, so an argument, not config. */
export async function resolveAgent(
  explicit?: string,
  dir?: string,
  tune: Tune = {},
): Promise<Attached> {
  const root = findRoot({ dir });
  const catalog = await readConfig(root);
  const username = (() => {
    try {
      return userInfo().username;
    } catch {
      return "principal";
    }
  })();
  const target = explicit ?? username;
  if (!(target in catalog.agents)) {
    throw new Error(
      `no agent "${target}" in ${root} — \`liquen agent ${target}\` makes one ` +
        `(\`liquen repl --help\` for the usage)`,
    );
  }
  // a paused agent (mind: false, §4) is still attached to: what landed in its rooms reads,
  // and the door — not this client — refuses an order with the sentence that says why
  const paused = (catalog.agents[target].mind ?? catalog.shared.agents.mind) === false;
  const model = tune.model ?? catalog.agents[target].model ?? catalog.shared.agents.model;
  const effort = tune.effort ?? catalog.agents[target].effort ??
    catalog.shared.agents.effort;
  const timezone = catalog.shared.timezone;
  return { root, dir: `${root}/data`, target, username, model, effort, tune, timezone, paused };
}

/** Refuse an agent's shell: an attach client is a person's way in, and every process of a
 *  bash call carries the call's id (`JOB_ENV`). A sentence and no fence: what keeps an agent
 *  from the principal's socket is the exec plane (door.ts). `what` is the command and what it
 *  does for a person. */
export function forPerson(what: string): void {
  if (!Deno.env.get(JOB_ENV)) return;
  throw new Error(
    `${what} for a person, and this is an agent's shell: an agent's scripts call its own ` +
      "tools, through its own door",
  );
}

/** Attach to the agent's door, on the principal's socket (`principalDoor`). A refusal means
 *  no daemon — raise an ephemeral one and keep connecting until it binds; the daemon takes
 *  itself down (the linger) when the last attachment is gone. An observer (`raise: false`)
 *  raises nothing: a daemon's boot answers whatever the log owes, and watching must never
 *  be what made the agent work — so the refusal is its answer. `raised` hears when this
 *  client raised one. */
export async function attach(
  a: Attached,
  opts: { raise?: boolean; raised?: () => void } = {},
): Promise<Deno.UnixConn> {
  const path = principalDoor(a.dir, a.target);
  try {
    return await Deno.connect({ transport: "unix", path });
  } catch (err) {
    if (opts.raise === false) {
      throw new Error(
        `nothing is running for ${a.target} — no daemon on ${path} ` +
          `(${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }
  // whoever raises main applies the file first, and main reads the store (§9)
  for (const line of conflictLines(await applied(a.root))) console.error(line);
  const daemon = new Deno.Command(Deno.execPath(), {
    args: [...moduleArgs(new URL("./main.ts", import.meta.url).href, a.root), "--ephemeral"],
    cwd: a.root,
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  daemon.unref(); // its life is its attachments, never this process's exit
  opts.raised?.();
  const deadline = Date.now() + ATTACH_TIMEOUT_MS;
  for (;;) {
    try {
      return await Deno.connect({ transport: "unix", path });
    } catch {
      if (Date.now() > deadline) {
        throw new Error(
          `no daemon answered on ${path} — run \`liquen start\` to see it boot, or ` +
            "`liquen restart` if the org already runs, on 0.1.85 or older: its main has no " +
            "such socket",
        );
      }
      await new Promise((r) => setTimeout(r, ATTACH_RETRY_MS));
    }
  }
}

export interface Reply {
  ok?: boolean;
  error?: string;
  id?: string;
  status?: string;
  /** A tail that asked to `recall`: the session room's last messages, oldest first. */
  recalled?: Event[];
  /** `tail`: the asks still open in the session, by the id a verdict names (§9). */
  open?: string[];
  /** An observing `tail`: the spend of the steps its recall holds. */
  spend?: UsageRow[];
  /** `permission_response`: the uses the line settled, oldest first, and its verdict. */
  refs?: string[];
  verdict?: PermissionVerdict;
}

/** A line that answers a card rather than speaks: it opens with `/y` or `/n`. */
export function steering(line: string): boolean {
  return line.startsWith("/y") || line.startsWith("/n");
}

export interface Wire {
  /** One request → one reply, in order — the door's wire invariant. */
  request(req: Record<string, unknown>): Promise<Reply>;
  /** Resolves when the pump ends — a hang-up, clean or not; the caller decides which. */
  hangup: Promise<void>;
}

/** Speak the wire: newline-JSON requests answered in order; after a `tail` the same
 *  connection pushes {event}, {delta}, {status} and — to an observer — {usage} lines — demuxed by shape (a reply
 *  always carries `ok`; a push never does). Writes ride one chain so requests never
 *  interleave. */
export function wire(conn: Deno.UnixConn, on: {
  event(e: Event): void;
  delta(d: Delta): void;
  status?(s: Status): void;
  usage?(row: UsageRow): void;
}): Wire {
  const encoder = new TextEncoder();
  let wchain: Promise<void> = Promise.resolve();
  const awaiting: ((r: Reply) => void)[] = [];
  const request = (req: Record<string, unknown>): Promise<Reply> => {
    const reply = new Promise<Reply>((resolve) => awaiting.push(resolve));
    wchain = wchain.then(async () => {
      const bytes = encoder.encode(JSON.stringify(req) + "\n");
      for (let at = 0; at < bytes.length;) at += await conn.write(bytes.subarray(at));
    }).catch(() => {/* the daemon hung up — the pump is what reports it */});
    return reply;
  };
  const hangup = (async () => {
    const lines = conn.readable
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(new TextLineStream());
    for await (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as { event?: Event; delta?: Delta; usage?: UsageRow } & Reply;
      if (msg.event) on.event(msg.event);
      else if (msg.delta) on.delta(msg.delta);
      else if (msg.usage) on.usage?.(msg.usage);
      else if (msg.ok !== undefined) awaiting.shift()?.(msg);
      else if (msg.status !== undefined) on.status?.(msg as Status);
    }
  })().catch(() => {/* the socket died under the pump — the same hang-up */})
    .finally(() => {
      // whatever was still waiting for a reply gets the hang-up as its answer — a request
      // the daemon never answered must not wait forever for it
      for (const settle of awaiting.splice(0)) settle({ ok: false, error: "the daemon hung up" });
    });
  return { request, hangup };
}
