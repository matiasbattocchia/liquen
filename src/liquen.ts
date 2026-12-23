/**
 * liquen.ts — the `liquen` command: the org's `deno task`, said from anywhere inside it.
 *
 *   deno install -g -A -n liquen jsr:@liquen/liquen/liquen
 *   deno install -g -A -n lq jsr:@liquen/liquen/liquen      the same command, short
 *
 *   liquen                      lists the org's tasks
 *   liquen <task> [args…]       runs one — `liquen start`, `liquen agent ana`
 *   liquen --dir <org> <task>   from outside the org
 *
 * The command holds no behaviour of its own: it finds the org (config.yaml, upward from
 * the cwd) and runs `deno task` there, so the package that runs is the one the org's
 * deno.jsonc pins — whatever version this command was installed at, whenever. The org
 * itself is made without it: `deno run -A jsr:@liquen/liquen/init <path>`.
 *
 * The task owns the terminal, and its exit code is this command's (child.ts).
 */

import { handOver } from "./child.ts";
import { entry, report } from "./entry.ts";
import { findRoot, orgFlag } from "./root.ts";

if (import.meta.main) {
  await entry(async () => {
    const org = orgFlag();
    let root: string;
    try {
      root = findRoot(org);
    } catch (err) {
      report(err);
      Deno.exit(2); // 2 says "not here": no org to delegate to, and nothing was run
    }
    await handOver(["task", "--cwd", root, ...org.args]);
  });
}
