/**
 * run.ts — `data/run/`, the harness's own (§9): the roles' locks, the sockets its processes
 * speak on, the owed replays and the run log, which carries every agent's proxied request
 * paths and the dispatch lines.
 *
 * The folder is 0700 and the run log 0600, whoever makes them first and however an older
 * org left them: every process that makes `run/` or a file in it goes through `runDir`. No
 * agent reaches into it: an agent's door lives in its own folder, the egress proxy is a TCP
 * port, and each socket here is spoken to by the org's own processes alone. So whoever runs
 * a `liquen` command on the org is the user the org runs as, and what an agent's principal
 * says to it goes in here (`principalDoor`).
 */

/** The folder's name, under the data root. */
export const RUN = "run";

/** The folder's mode: the org's user alone. */
export const RUN_MODE = 0o700;

/** The run log's mode. */
export const RUN_LOG_MODE = 0o600;

/** `run/` under the data root `data`, made and kept the harness's alone. The data root is
 *  made as any folder is; `run/` itself never takes a mode from the umask, and one left
 *  wider is narrowed. */
export function runDir(data: string): string {
  const path = `${data}/${RUN}`;
  Deno.mkdirSync(data, { recursive: true });
  try {
    Deno.mkdirSync(path, { mode: RUN_MODE });
  } catch (err) {
    if (!(err instanceof Deno.errors.AlreadyExists)) throw err;
  }
  narrow(path, RUN_MODE);
  return path;
}

/** The folder of the principal's doors, in `run/`. */
const DOORS = "doors";

/** The principal's socket of an agent's door (door.ts), where messages, approvals, cuts and
 *  tails go: in `run/`, where no agent reaches, under the data root `data`. */
export function principalDoor(data: string, agentId: string): string {
  return `${data}/${RUN}/${DOORS}/${agentId}.sock`;
}

/** The folder `principalDoor` names a socket in, made as `run/` is. */
export function principalDoors(data: string): string {
  const path = `${runDir(data)}/${DOORS}`;
  try {
    Deno.mkdirSync(path, { mode: RUN_MODE });
  } catch (err) {
    if (!(err instanceof Deno.errors.AlreadyExists)) throw err;
  }
  narrow(path, RUN_MODE);
  return path;
}

/** `path` brought to `mode` when its own is any other, and left untouched when it is. */
export function narrow(path: string, mode: number): void {
  if (((Deno.statSync(path).mode ?? mode) & 0o7777) !== mode) Deno.chmodSync(path, mode);
}
