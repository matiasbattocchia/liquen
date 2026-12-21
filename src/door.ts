/**
 * door.ts — the syscall boundary AND the attach seam (DESIGN §9): how anything in user
 * space — a script, an interface — reaches the log.
 *
 * One door per agent, served by main on two unix sockets: `agents/<name>/door.sock`, the
 * agent's own, in its folder, and `run/doors/<name>.sock`, the principal's, in the
 * harness's own folder (run.ts), out of every bubble's view and every agent's user's
 * reach. A `call` is a
 * tool_use in the agent's name — the same event the model's own call is, ruled by the same
 * permission table and answered by the same branch `act` answers a fresh call with, on the
 * agent's scoped port (§2, §9) — and the door replies with its answer, the one the model
 * would have read: search's hits, a send's receipt, `pending_approval` for an ask. One
 * path, so a policy on ANY tool rules scripts and model alike. The use lands with its
 * answer in one write, so no turn finds it unanswered. What is said of the call after that
 * (a ruling, the run it allows, a send's fate) is the mind's, and wakes it. Over the log the
 * door's whole authority is the agent's scoped port, so it never acts as root there. The
 * one thing it asks of the root side is a `secret` operation (secrets.ts): work done with a
 * secret the vault holds for this agent, answered with what the work made and never with the
 * secret.
 *
 * IDENTITY IS THE SOCKET'S. The path fixes the agent — the door stamps `agent`, and the
 * protocol has no field that could claim another agent's session. The filesystem enforces
 * it where enforcement exists: under the container split each `agents/<name>/` is owned by
 * that agent's unix user, so connecting proves you may. Locally one user owns everything:
 * a bubble's view holds the agent's own folder and no peer's, so the one door a bubbled
 * shell reaches is its own; a bare shell reaches every door, and there the door is
 * convention, like the rest of the exec plane. The same proof is the whole of a `secret`
 * operation's: the agent it is done for is the socket's. One principal per agent
 * makes the same proof cover the principal verbs: whoever may open this socket may speak
 * as this agent's principal, and `sender` is how they sign that speech — a display name,
 * inside an envelope the door already pinned to this agent's mind.
 *
 * WHERE A SESSION STANDS IS THE PRINCIPAL'S. Both sockets speak every op for the same
 * agent, and differ in one: a `tail`'s `cwd`. On the principal's socket it is wherever the
 * principal stands; on the agent's own it must lie in the agent's folder, `shared/` or
 * `system/`, which every exec plane already shows the agent, and any other place refuses
 * the tail before the shell moves. A bubble shows a wider place only to a session whose
 * principal stood it there. A bare shell reaches `run/` as it reaches everything, and there
 * the rule is convention, like the rest of the exec plane.
 *
 * The wire, newline-JSON, requests answered in order per connection. Every verb takes an
 * optional `session` — the bare name of the session it speaks to (§4); absent, the mind.
 * Naming one is what births it:
 *   call                 {op, tool, input, session?,     → tool_use, gated as ever,
 *                         bash?}                           answered → {ok, id, output,
 *                                                          is_error?}. `bash` names the
 *                                                          bash call whose script is
 *                                                          calling (`Extra.bash`): its
 *                                                          answer wakes nobody, and the
 *                                                          window folds it into that call
 *   message              {op, text, sender?, session?}   → the principal's half of the
 *                                                          complex (no turn_id, §3) → {ok, id}
 *   permission_response  {op, text, sender?,  → the principal's `/y` · `/n` line, read
 *                         session?}             against the open cards (`verdict.ts`): a
 *                                               settlement per card it answers, the first
 *                                               carrying the line → {ok, id, refs, verdict}
 *   control              {op, kind, sender?, session?}   → the principal's hard stop,
 *                                                          typed: `cancel`
 *                                                          cuts the session's running turn
 *                                                          (§2) → {ok, id}
 *   object               {op, uri, session?}             → a kept object's bytes (§8), when
 *                                                          an event the session can read
 *                                                          references it → {ok, mime, data}
 *                                                          (base64): what `aread` reads a
 *                                                          `storage://` uri through
 *   secret               {op, name, input}               → an operation of the secrets
 *                                                          service (secrets.ts) for this
 *                                                          socket's agent → {ok, output}:
 *                                                          what `liquen-sign` asks a
 *                                                          signature of. No session: it
 *                                                          writes nothing to the log
 *   tail          {op, from?, session?, cwd?, recall?,
 *                  model?, effort?, provider?,
 *                  observe?}                     → {ok, recalled?, spend?} — then the
 *                                                  connection also PUSHES: {event} per row
 *                                                  of that session's scoped view (from the
 *                                                  cursor), {delta} per model delta,
 *                                                  {status} on the session's turn edges
 *                                                  (below). Full disclosure: what to do
 *                                                  with a gate or `<|SILENCE|>` is the
 *                                                  interface's decision, never the door's.
 *                                                  `recall` asks the reply to carry the
 *                                                  last N messages of this session's own
 *                                                  room, oldest first — the past a surface
 *                                                  opens on before the present arrives (§9).
 *                                                  `model` · `effort` · `provider` are the
 *                                                  session's for as long as the connection
 *                                                  lives — checked before the tail opens,
 *                                                  and the hang-up puts the roster's back.
 *                                                  `observe` is a watcher's tail: the recall
 *                                                  carries the thinking too, the reply the
 *                                                  recalled steps' spend (`spend`), and
 *                                                  each model call's spend is pushed as
 *                                                  {usage} right after the step it paid for.
 *
 * One synthetic turn key per connection (`job:<id>`): a `call` run is a turn no session
 * ever held. A call that names no bash call (a script someone ran by hand) welds to its
 * answer in the next window, and the model wakes to narrate it.
 *
 * The live connections are the daemon's ATTACHMENTS: an interface killed and one that
 * quit are the same event here — a hang-up — so a lifetime derived from `attachments()`
 * needs no bookkeeping a dead client could fail to update.
 */

import { posix } from "node:path";
import { agentUser, own } from "./exec/user.ts";
import { EFFORTS } from "./config.ts";
import { principalDoor, principalDoors } from "./run.ts";
import type {
  ControlEvent,
  ControlKind,
  Delta,
  Draft,
  Effort,
  Event,
  Json,
  MessageEvent,
  ToolResultEvent,
  ToolUseEvent,
} from "./types.ts";
import type { Log, UsageRow } from "./store/log.ts";
import { newId } from "./store/id.ts";
import { isStored, keyOf, type Storage } from "./store/storage.ts";
import { mimeOf, sniffMime } from "./store/media.ts";
import { encodeBase64 } from "@std/encoding/base64";
import { LOCAL_CONNECTION, sessionAddress } from "./session.ts";
import { silent } from "./render.ts";
import { answer, isRefusal, refusalText, settle } from "./verdict.ts";
import { lineOf } from "./describe.ts";

export interface DoorAgent {
  agentId: string;
  /** The default session a session-less request speaks to — the mind. */
  sessionId: string;
  /** A SESSION's scoped port (§6): the door reads and writes as the session the request
   *  named, never wider. Asking for a session is what births it (main's runner). */
  port(sessionId: string): Promise<Pick<Log, "publish" | "subscribe" | "read" | "gates">>;
  /** Answer a call in a SESSION the way `act` answers a fresh one (xi's `answerCall`): the
   *  use and what its answer wrote, for the door to publish in one write. Absent on a
   *  paused agent, which takes no call. */
  answer?(
    sessionId: string,
    use: ToolUseEvent,
    signal: AbortSignal,
  ): Promise<Draft<Event>[]>;
  /** No session runs for this agent (`mind: false`, §4). The door still opens — a tail
   *  reads the rooms, a search answers — and REFUSES an order: a message, a call, a
   *  verdict, a control. Nobody would take it, and a row nobody takes reads as ignored. */
  paused?: boolean;
  /** Where a SESSION's shell starts (§9): the tail's `cwd` while its connection lives,
   *  the workspace (`undefined`) once it hangs up. Rejects a place the agent cannot stand
   *  in, and the tail is refused with it. Only the principal's socket hands it a place
   *  outside the agent's folder, `shared/` and `system/`. */
  stand?(sessionId: string, path: string | undefined): Promise<void>;
  /** What a SESSION thinks with (§9): the tail's `model` · `effort` · `provider` while its
   *  connection lives, the roster's (`undefined`) once it hangs up. Rejects a provider
   *  that cannot run the model at that effort, and the tail is refused with it. */
  tune?(sessionId: string, settings: Tune | undefined): void | Promise<void>;
  /** The agent's spend on these steps (`turn_id`s) — what an observing tail's recall is
   *  paid with. Absent: an observer's recall carries none. */
  spend?(turns: string[]): Promise<UsageRow[]>;
  /** The object store (§8): what an `object` request reads, once the session's port says
   *  an event it can read references the object. Absent: the door keeps none. */
  storage?: Storage;
  /** The secrets service (secrets.ts): a `secret` request's operation, done for this
   *  agent. Absent: the door offers none. */
  secret?(name: string, input: unknown): Promise<Json>;
}

/** A session's model settings as an attachment names them — each one optional, the
 *  roster's value standing where none is given. */
export interface Tune {
  model?: string;
  effort?: Effort;
  provider?: string;
}

/** A turn's edges, volunteered on the tail (§2): the verdict `decide` reached under the
 *  lease, which is the one fact an attach client cannot compute for itself. `after` on
 *  idle is the last event the deciding read saw — a client that wrote id M knows its line
 *  was weighed once `after >= M` (UUIDv7 order), an address comparison, never a judgment.
 *  Ephemeral like a delta: pushed to tailers, never stored, correctness never rides it. */
export interface Status {
  status: "idle" | "busy";
  after?: string;
}

export interface Doors {
  /** Fan a model delta out to every connection tailing this SESSION on the agent's door. */
  emit(agentId: string, sessionId: string, delta: Delta): void;
  /** Fan a turn edge out the same way — the daemon discloses, the interface decides. */
  status(agentId: string, sessionId: string, line: Status): void;
  /** Fan one model call's spend to the agent's observing tails: each pushes it once the
   *  step it paid for has crossed that tail, so a tail never hears of another session's
   *  steps and the row lands under its step. */
  usage(agentId: string, row: UsageRow): void;
  /** Live connections across every door — what an attachment-derived lifetime reads. */
  attachments(): number;
  /** Open an agent's door, or hand a door already open to `agent`: the connections it
   *  takes from here on are served by it. */
  open(agent: DoorAgent): Promise<void>;
  /** Shut an agent's door: its connections hung up, its socket gone. */
  shut(agentId: string): Promise<void>;
  close(): Promise<void>;
}

/** Lines a connection may have waiting on its socket. A tailer that stops reading stops
 *  the writes behind it, and the queue is bounded by dropping the connection rather than
 *  by growing: the log keeps the history, and a client that comes back re-tails from its
 *  cursor. */
export const MAX_PENDING_LINES = 1_000;

type Push = (line: Record<string, unknown>) => void;
/** One tailing connection: where to push, and which session it tails. */
/** One tail. A status line that names an event (`after`) is pushed only once that event has
 *  been: the subscription delivers by watch and poll, the edge is volunteered the moment it
 *  is decided, and a client that exits on `idle` must have painted the row the idle covers.
 *  `seen` starts at an id minted when the tail opens — an event the tail will never deliver
 *  cannot hold a status back — and a busy edge drops a held idle: the state moved on. */
type Tailer = {
  push: Push;
  session: string;
  seen: string;
  held?: Status;
  /** An observing tail: spend rides it, keyed by the step it paid for — held until the
   *  step's first row has been pushed (`stepped`), then pushed behind that row's batch. */
  observe?: { owed: Map<string, UsageRow[]>; stepped: Set<string> };
};

/** How many steps an observing tail remembers, either side: spend waiting for a step that
 *  is another session's never arrives, and the oldest is dropped past this. */
const OBSERVED_STEPS = 64;

function bounded<K>(set: { keys(): IterableIterator<K>; delete(k: K): boolean; size: number }) {
  while (set.size > OBSERVED_STEPS) set.delete(set.keys().next().value as K);
}

function pushUsage(t: Tailer, row: UsageRow): void {
  const o = t.observe;
  if (!o || row.turn_id === undefined) return;
  if (o.stepped.has(row.turn_id)) {
    t.push({ usage: row });
    return;
  }
  o.owed.set(row.turn_id, [...o.owed.get(row.turn_id) ?? [], row]);
  bounded(o.owed);
}

/** A step's row has been pushed: what it cost follows it, once the batch it came in has. */
function stepped(t: Tailer, e: Event): void {
  const o = t.observe;
  const turn = e.payload?.turn_id;
  if (!o || typeof turn !== "string" || o.stepped.has(turn)) return;
  o.stepped.add(turn);
  bounded(o.stepped);
  const rows = o.owed.get(turn);
  if (!rows) return;
  o.owed.delete(turn);
  queueMicrotask(() => {
    for (const row of rows) t.push({ usage: row });
  });
}

function pushStatus(t: Tailer, line: Status): void {
  if (line.status === "busy") {
    t.held = undefined;
    t.push({ ...line });
  } else if (line.after !== undefined && line.after > t.seen) {
    t.held = line;
  } else {
    t.push({ ...line });
  }
}

/** Serve one door per agent under `dir` — a unix socket in each agent's own folder, and
 *  the principal's beside the harness's other sockets (`principalDoor`). */
export async function installDoors(dir: string, agents: DoorAgent[] = []): Promise<Doors> {
  /** One agent's door: who answers it now, its sockets, and the connections it holds. */
  interface Door {
    agent: DoorAgent;
    sockets: { listener: Deno.Listener; path: string }[];
    conns: Set<Deno.Conn>;
    serving: Promise<void>[];
  }
  const doors = new Map<string, Door>();
  const casts = new Map<string, Set<Tailer>>();
  // the sessions mid-turn, `agent/session`: a tail that opens during a turn starts on its
  // busy edge, since the edge itself was pushed before the tail existed
  const running = new Set<string>();

  const listen = async (path: string) => {
    try {
      await Deno.remove(path); // a stale socket from a crashed run refuses the bind
    } catch { /* none */ }
    const listener = Deno.listen({ transport: "unix", path });
    await Deno.chmod(path, 0o600);
    return { listener, path };
  };

  const open = async (agent: DoorAgent) => {
    const standing = doors.get(agent.agentId);
    if (standing) {
      standing.agent = agent;
      return;
    }
    const home = `${dir}/agents/${agent.agentId}`;
    await Deno.mkdir(home, { recursive: true });
    // the principal's first: a client that finds the agent's socket finds it too
    principalDoors(dir);
    const principal = await listen(principalDoor(dir, agent.agentId));
    const mine = await listen(`${home}/door.sock`);
    // the agent's alone: connecting takes write permission on the socket, so its owner
    // is the agent's uid and no peer holds a bit on it
    await own(mine.path, agentUser(agent.agentId));
    // what the agent's own socket may stand a shell in: what every exec plane shows it
    const view = [home, `${dir}/shared`, `${dir}/system`];
    const cast = new Set<Tailer>();
    casts.set(agent.agentId, cast);
    const door: Door = { agent, sockets: [mine, principal], conns: new Set(), serving: [] };
    door.serving = door.sockets.map(({ listener }) =>
      (async () => {
        for await (const conn of listener) {
          door.conns.add(conn);
          serve(
            conn,
            door.agent,
            cast,
            (session) => running.has(`${agent.agentId}/${session}`),
            listener === mine.listener ? view : undefined,
          )
            .catch((err) => console.error(`[door] ${agent.agentId}:`, err))
            .finally(() => {
              door.conns.delete(conn);
              try {
                conn.close();
              } catch { /* already closed */ }
            });
        }
      })().catch(() => {/* listener closed — teardown */})
    );
    doors.set(agent.agentId, door);
  };

  const shut = async (agentId: string) => {
    const door = doors.get(agentId);
    if (!door) return;
    doors.delete(agentId);
    casts.delete(agentId);
    for (const { listener } of door.sockets) listener.close();
    for (const conn of door.conns) {
      try {
        conn.close();
      } catch { /* already closed */ }
    }
    await Promise.all(door.serving);
    for (const { path } of door.sockets) {
      try {
        await Deno.remove(path);
      } catch { /* already gone */ }
    }
  };

  for (const agent of agents) await open(agent);

  return {
    open,
    shut,
    emit(agentId: string, sessionId: string, delta: Delta) {
      for (const t of casts.get(agentId) ?? []) {
        if (t.session === sessionId) t.push({ delta });
      }
    },
    status(agentId: string, sessionId: string, line: Status) {
      if (line.status === "busy") running.add(`${agentId}/${sessionId}`);
      else running.delete(`${agentId}/${sessionId}`);
      for (const t of casts.get(agentId) ?? []) {
        if (t.session === sessionId) pushStatus(t, line);
      }
    },
    usage(agentId: string, row: UsageRow) {
      for (const t of casts.get(agentId) ?? []) pushUsage(t, row);
    },
    attachments: () => [...doors.values()].reduce((n, d) => n + d.conns.size, 0),
    async close() {
      for (const agentId of [...doors.keys()]) await shut(agentId);
    },
  };
}

/** One connection: newline-JSON requests, answered in order; after a `tail`, pushed
 *  {event}/{delta} lines share the wire (every write rides one chain, so lines never
 *  interleave). A framing error is fatal to the connection; a request error is an
 *  `{ok: false}` reply and the loop continues. `view` is where a connection on the
 *  agent's own socket may stand a session's shell; the principal's has none and stands it
 *  anywhere. */
async function serve(
  conn: Deno.Conn,
  agent: DoorAgent,
  cast: Set<Tailer>,
  busy: (session: string) => boolean,
  view?: string[],
) {
  // one run, one synthetic turn (§2): a key no session ever held, so no step of the mind
  // claims the run's calls — and render welds use to answer under it, like any turn's
  const turnId = `job:${newId()}`;
  const decoder = new TextDecoder();
  let buffered = "";
  let chain: Promise<void> = Promise.resolve();
  let pending = 0; // lines queued behind a socket the peer is not draining
  const write = (res: Record<string, unknown>): Promise<void> => {
    if (++pending > MAX_PENDING_LINES) {
      try {
        conn.close(); // the read loop ends on it, and the queue drains into the closed socket
      } catch { /* already closed */ }
    }
    return chain = chain.then(async () => {
      const bytes = new TextEncoder().encode(JSON.stringify(res) + "\n");
      for (let at = 0; at < bytes.length;) at += await conn.write(bytes.subarray(at));
    }).catch(() => {/* the peer hung up — the read loop is what ends the connection */})
      .finally(() => pending--);
  };
  const push: Push = (line) => void write(line);

  let untail: (() => void) | undefined;
  let tailer: Tailer | undefined;
  const stood = new Set<string>(); // the sessions this client placed: the hang-up takes them home
  const stand = async (session: string, path: string) => {
    const place = view ? posix.normalize(path) : path;
    if (view && !view.some((root) => place === root || place.startsWith(`${root}/`))) {
      throw new Error(
        `${path}: the agent's own door stands a shell only in its folder, shared/ or ` +
          "system/ — a place beyond them is its principal's to give",
      );
    }
    await agent.stand?.(session, place);
    stood.add(session);
  };
  const tuned = new Set<string>(); // …and the ones it set a model on: the hang-up restores them
  const tune = async (session: string, settings: Tune) => {
    await agent.tune?.(session, settings);
    tuned.add(session);
  };
  const tail = async (session: string, from?: string, observe = false) => {
    if (untail) throw new Error("already tailing");
    const t: Tailer = {
      push,
      session,
      seen: newId(),
      ...(observe ? { observe: { owed: new Map(), stepped: new Set<string>() } } : {}),
    };
    untail = (await agent.port(session)).subscribe(
      (e: Event) => {
        push({ event: e });
        stepped(t, e);
        if (e.id > t.seen) t.seen = e.id;
        if (t.held && t.held.after! <= t.seen) {
          const line = t.held;
          t.held = undefined;
          push({ ...line });
        }
      },
      from !== undefined ? { from } : {},
    );
    tailer = t;
    cast.add(tailer);
    if (busy(session)) push({ status: "busy" });
  };

  try {
    for (;;) {
      const nl = buffered.indexOf("\n");
      if (nl === -1) {
        const chunk = new Uint8Array(4096);
        let n: number | null;
        try {
          n = await conn.read(chunk);
        } catch {
          return; // the socket closed under the read — a hang-up or the door's own teardown
        }
        if (n === null) return; // the client hung up
        buffered += decoder.decode(chunk.subarray(0, n), { stream: true });
        continue;
      }
      const line = buffered.slice(0, nl);
      buffered = buffered.slice(nl + 1);
      if (!line.trim()) continue;
      try {
        await write(await handle(JSON.parse(line), agent, turnId, tail, stand, tune));
      } catch (err) {
        await write({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
  } finally {
    untail?.();
    if (tailer) cast.delete(tailer);
    for (const session of stood) await agent.stand?.(session, undefined);
    for (const session of tuned) await agent.tune?.(session, undefined);
  }
}

/** The verbs that ASK something of the agent — refused on a paused one (`DoorAgent.paused`). */
const ORDERS = ["call", "message", "permission_response", "control"];

async function handle(
  req: Record<string, unknown>,
  agent: DoorAgent,
  turnId: string,
  tail: (session: string, from?: string, observe?: boolean) => Promise<void>,
  stand: (session: string, path: string) => Promise<void>,
  tune: (session: string, settings: Tune) => Promise<void>,
): Promise<Record<string, unknown>> {
  // an operation with a secret the agent never holds, for the agent the socket names: it
  // speaks to no session, and a paused agent's jobs may still ask it
  if (req.op === "secret") {
    if (typeof req.name !== "string" || req.name === "") {
      throw new Error("secret needs an operation's name");
    }
    if (!agent.secret) throw new Error(`${agent.agentId}'s door offers no secrets service`);
    return { ok: true, output: await agent.secret(req.name, req.input ?? {}) };
  }
  // every verb the door speaks lands in a session's own room (§4): the socket decided
  // WHOSE, the request's `session` decides which — absent, the mind. A malformed name
  // dies in sessionAddress before anything is written.
  const session = typeof req.session === "string" && req.session !== ""
    ? req.session
    : agent.sessionId;
  const address = sessionAddress(agent.agentId, session);
  const port = await agent.port(session);
  if (agent.paused && ORDERS.includes(req.op as string)) {
    throw new Error(
      `${agent.agentId} is paused — mind: false (agents.${agent.agentId}, ` +
        `or shared.agents for every agent); the door reads, it takes no orders`,
    );
  }
  const envelope = {
    service: "local" as const,
    connection_address: LOCAL_CONNECTION,
    conversation: { address },
  };
  if (req.op === "call") {
    const tool = req.tool;
    if (typeof tool !== "string" || tool === "") throw new Error("call needs a tool name");
    const input = req.input === undefined ? {} : req.input; // absent: a call with no arguments
    if (!isObject(input)) throw new Error("call input must be a JSON object");
    if (req.bash !== undefined && (typeof req.bash !== "string" || req.bash === "")) {
      throw new Error("bash names the bash call whose script is calling, by its id");
    }
    if (!agent.answer) throw new Error(`${agent.agentId} takes no calls here`);
    // the id is minted here, so the answer can name its use before either is stored
    const use: ToolUseEvent = {
      id: newId(),
      ts: new Date().toISOString(),
      type: "tool_use",
      payload: { turn_id: turnId },
      agent: { id: agent.agentId, session_id: session },
      envelope,
      parts: [{
        type: "data",
        kind: "tool_use",
        data: { name: tool, input: input as Json },
      }],
      ...(typeof req.bash === "string" ? { extra: { bash: req.bash } } : {}),
    };
    // a call already being answered finishes, whoever hangs up: its effects may be under way
    const written = await agent.answer(session, use, new AbortController().signal);
    await port.publish(written);
    const answer = written.find((e): e is Draft<ToolResultEvent> =>
      e.type === "tool_result" && e.payload?.ref_id === use.id
    );
    if (!answer) throw new Error(`${tool} was not answered`);
    const { output, is_error } = answer.parts[0].data;
    return { ok: true, id: use.id, output, ...(is_error ? { is_error: true } : {}) };
  }
  // the principal's line (§3): agent.id = whose mind, session_id = entered through the
  // harness, signed by whoever the request says. No turn_id, ever: that is the model's
  // mark, and its absence is what keeps this row input — one complex, two halves, told
  // apart by turn_id alone.
  const signed = () => {
    const sender = (req.sender ?? {}) as { address?: unknown; name?: unknown };
    const address = typeof sender.address === "string" && sender.address
      ? sender.address
      : agent.agentId;
    return {
      ...envelope,
      sender: { address, name: typeof sender.name === "string" ? sender.name : address },
    };
  };
  const line = (text: string): Draft<MessageEvent> => ({
    ts: new Date().toISOString(),
    type: "message",
    agent: { id: agent.agentId, session_id: session },
    envelope: signed(),
    parts: [{ type: "text", kind: "text", text }],
  });
  if (req.op === "message") {
    const text = req.text;
    if (typeof text !== "string" || text === "") throw new Error("message needs text");
    const msg = await port.publish(line(text));
    return { ok: true, id: msg!.id };
  }
  if (req.op === "permission_response") {
    const text = req.text;
    if (typeof text !== "string" || text.trim() === "") {
      throw new Error("permission_response needs text, the line that answers");
    }
    // the terminal's way of pointing is a handle in the line; `answer` reads it the way the
    // mirror reads a surface's reply, and refuses what settles nothing
    const open = await port.gates({ agentId: agent.agentId, sessionId: session });
    const a = answer({ line: text }, open);
    if (isRefusal(a)) throw new Error(refusalText(a));
    const said = await settle((rows) => port.publish(rows), a, text, {
      agent: { id: agent.agentId, session_id: session },
      envelope: signed(),
    });
    if (isRefusal(said)) throw new Error(refusalText(said));
    return {
      ok: true,
      id: said[0].id,
      refs: said.map((e) => e.payload.ref_id),
      verdict: a.verdict,
    };
  }
  if (req.op === "control") {
    if (!CONTROLS.includes(req.kind as ControlKind)) {
      throw new Error(`control kind must be one of ${CONTROLS.join(", ")}`);
    }
    // the principal's half, like a message (§3): stamped for the mind, no turn_id, signed.
    // The word rides as text so the row reads on any surface; the classification is
    // payload.
    const row = await port.publish(
      {
        ts: new Date().toISOString(),
        type: "control",
        payload: { control: req.kind as ControlKind },
        agent: { id: agent.agentId, session_id: session },
        envelope: signed(),
        parts: [{ type: "text", kind: "text", text: `/${req.kind}` }],
      } satisfies Draft<ControlEvent>,
    );
    return { ok: true, id: row!.id };
  }
  if (req.op === "object") {
    // a read, ruled by the law every read of the session's is: an event it can read
    // references the object, or the object is not its to read
    const uri = req.uri;
    if (typeof uri !== "string" || !isStored(uri)) throw new Error("object needs a storage:// uri");
    const bytes = agent.storage && (await port.read({ uri, limit: 1 })).length > 0
      ? await agent.storage.get(keyOf(uri))
      : null;
    if (!bytes) throw new Error(`${uri}: no such file in storage, or not yours to read`);
    const mime = mimeOf(keyOf(uri)) ?? sniffMime(bytes) ?? "application/octet-stream";
    return { ok: true, mime, data: encodeBase64(bytes) };
  }
  if (req.op === "tail") {
    // where the client stands is where the session's shell starts (§9) — tried before the
    // tail opens, so a refused place leaves nothing attached and the client can say so
    if (req.cwd !== undefined) {
      if (typeof req.cwd !== "string" || !req.cwd.startsWith("/")) {
        throw new Error("tail cwd must be an absolute path");
      }
      await stand(session, req.cwd);
    }
    // what the session thinks with, likewise tried before the tail opens: a provider that
    // cannot run the model at that effort refuses the attach, never a turn
    const settings = tuneOf(req);
    if (settings) await tune(session, settings);
    // read the past before opening on the present, so the two never name the same row
    const observe = req.observe === true;
    const recalled = req.recall === undefined
      ? undefined
      : await recap(port, address, req.recall, observe ? WATCHED : RECALLED);
    // an observer's recall is paid with the spend of the steps it holds
    const steps = [
      ...new Set((recalled ?? []).map((e) => e.payload?.turn_id).filter(isStep)),
    ];
    const spend = observe && steps.length && agent.spend ? await agent.spend(steps) : undefined;
    // the asks still open, by id (§9): standing state off the store, so a surface answers
    // a card asked before anything its recall reaches
    const open = (await port.gates({ agentId: agent.agentId, sessionId: session }))
      .map((c) => c.payload.ref_id);
    await tail(session, typeof req.from === "string" ? req.from : undefined, observe);
    return {
      ok: true,
      status: "tailing",
      ...(open.length ? { open } : {}),
      ...(recalled ? { recalled } : {}),
      ...(spend ? { spend } : {}),
    };
  }
  throw new Error(
    `unknown op "${String(req.op)}" — the door speaks call, message, control, ` +
      "permission_response, tail",
  );
}

const CONTROLS: readonly ControlKind[] = ["cancel"];

/** The tail's model settings, each a string when given; `undefined` when it names none. */
function tuneOf(req: Record<string, unknown>): Tune | undefined {
  const out: Tune = {};
  for (const key of ["model", "effort", "provider"] as const) {
    const v = req[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || v === "") throw new Error(`tail ${key} must be a word`);
    if (key === "effort" && !(EFFORTS as readonly string[]).includes(v)) {
      throw new Error(`tail effort must be one of ${EFFORTS.join(", ")}`);
    }
    out[key] = v as Effort;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The most a `recall` may ask for: a ring to reach back through, not a transcript. */
export const MAX_RECALL = 500;

/** What HAPPENED in this session's room, oldest first: BOTH halves of every complex (§3),
 *  so a surface that opens two days later reads the exchange and not just its own side —
 *  and not only what was said. The calls the agent made, how they went, the cards it
 *  raised and the verdicts on them are the transcript too: a recall of messages alone
 *  hands back a mind that only ever talked, and drops the approval still waiting at the
 *  very moment its principal reopened the surface to look for it. A row the harness
 *  silenced drew no block in any prompt and draws none here either, and `silenced: false`
 *  keeps imported and muted history out — the recall is what happened, at the width the
 *  surface asked for. */
async function recap(
  port: Pick<Log, "read">,
  conversation: string,
  limit: unknown,
  types: readonly Event["type"][],
): Promise<Event[]> {
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
    throw new Error("tail recall must be a positive integer");
  }
  return await port.read({
    conversation,
    types: [...types],
    silenced: false,
    limit: Math.min(limit, MAX_RECALL),
    // the emptiness test is a MESSAGE's, and it is the surface's own: a row recalled is a
    // row the live screen drew — an audio, a pin, a thumb on a card all draw one
    filter: (e) => e.type !== "message" || (!silent(e) && lineOf(e) !== ""),
  });
}

/** The classes a surface draws a line for (`paint.ts`) — what a recall carries back. */
const RECALLED = [
  "message",
  "tool_use",
  "tool_result",
  "permission_request",
  "permission_response",
  "summary",
  "control",
  "alarm",
  "error",
] as const;

/** What an observer's recall carries: the surface's classes, and the thinking the live
 *  screen streams as it happens. */
const WATCHED = [...RECALLED, "thinking"] as const;

/** A model step's key — never a door call's synthetic one (`job:`). */
const isStep = (t: unknown): t is string => typeof t === "string" && !t.startsWith("job:");

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
