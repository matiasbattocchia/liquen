/**
 * front.ts — what stands before a command: the org's `deno.lock` held to the versions the
 * release was made with, before any code of a dependency runs.
 *
 * A command runs under the org's lock, and what that lock lacks deno resolves to the newest
 * of the day, and writes there, before a line of the command runs. So a front (commands/)
 * imports nothing from outside the package, compares the lock with the release's record
 * (versions.ts), and then loads the command:
 *
 *   it has the record's versions   the command runs, in this process.
 *   it has others     an org moved to another release, a linked checkout that moved, a lock
 *                     deleted or edited: the record is brought into it, said in a line, and the
 *                     command runs in a second deno, since this one has read the lock already.
 *   it has them, and others beside them     what another release brought and nothing leads to
 *                     goes from the lock, and the command runs, in this process.
 *   it has the version, and another content for it   the command does not run (`bring`).
 *                     Deno refuses one it downloads against the lock by itself; what it takes
 *                     for good is a package it has just written to the lock, new to it or
 *                     read anew beside one that is.
 *
 * An org's own connector has no front. It runs after `start` or `connect`, which load all
 * it shares with the package, so none of that is new to the lock when it does.
 *
 * The lock compared is the one deno found: `deno.lock` beside the org's manifest. An org
 * that names another, or none, resolves its commands' dependencies as it chose to; the
 * processes of its run have the record either way.
 */

import { handOver } from "./child.ts";
import { report } from "./entry.ts";
import { VERSION } from "./package.ts";
import { findRoot, manifestPath, orgFlag } from "./root.ts";
import { bring, readLock, RECORD, writeLock } from "./versions.ts";

/** Set for the second deno, whose lock was brought already. */
const BROUGHT = "LIQUEN_LOCK_BROUGHT";
/** How many moved versions the line names. */
const NAMED = 5;

/** Bring the org's lock to the record; the arguments that run this command again when this
 *  process has read other versions off it, null when it is good to go on. */
export function settle(root: string, again = false): string[] | null {
  const manifest = manifestPath(root);
  const path = `${root}/deno.lock`;
  const held = manifest === null ? null : readLock(path);
  if (manifest === null || held === null) return null;
  if (held.version !== RECORD.version) {
    console.error(
      `${path} is of format ${held.version}, and liquen ${VERSION} knows ${RECORD.version}: ` +
        `the versions in it are not checked`,
    );
    return null;
  }
  const { lock, moved, whole, spare } = bring(held);
  if (whole && spare.length === 0) return null;
  const others = moved.length > NAMED ? ` and ${moved.length - NAMED} more` : "";
  const said = moved.slice(0, NAMED).join(", ") + others;
  if (again && moved.length > 0) {
    // something of the org's holds them there: an override, or another tool on the lock
    console.error(
      `${path} does not keep the versions liquen ${VERSION} was released with: ${said}`,
    );
    return null;
  }
  try {
    writeLock(path, lock);
  } catch (err) {
    // what this command does not load can wait for one that may write
    if (moved.length === 0) return null;
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${path} has other versions than liquen ${VERSION} was released with (${said}), ` +
        `and could not be written: ${why}`,
    );
  }
  if (moved.length === 0) return null;
  console.error(`deno.lock brought to the versions liquen ${VERSION} was released with: ${said}`);
  return ["run", "-A", "--config", manifest, Deno.mainModule, ...Deno.args];
}

/** Run a command, by the module that holds it, behind its front. */
export async function front(load: () => Promise<{ run(): Promise<void> }>): Promise<void> {
  const again = Deno.env.get(BROUGHT) !== undefined;
  Deno.env.delete(BROUGHT);
  let command: { run(): Promise<void> };
  try {
    let root: string | undefined;
    try {
      root = findRoot(orgFlag());
    } catch { /* no org here: the command says so, or needs none */ }
    const args = root === undefined ? null : settle(root, again);
    if (args !== null) return await handOver(args, { [BROUGHT]: "1" });
    command = await load();
  } catch (err) {
    Deno.exit(report(err));
  }
  await command.run();
}
