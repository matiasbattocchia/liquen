/**
 * root.ts — where the org is: the folder every process of it addresses itself from.
 *
 * Apart from the catalog (config.ts, which exports these too) so that what runs before a
 * command, under whatever dependencies it finds (front.ts), imports none.
 */

/** The file the org declares itself in, and the marker of its root. */
export const CONFIG_FILE = "config.yaml";

/** `--dir <path>` (or `--dir=<path>`): the one flag every entry point accepts — the org,
 *  wherever the process runs, for an agent that stands in a directory its org does not
 *  contain (a repo, a task's workdir). Returns the argv WITHOUT it, so an entry point's
 *  own parsing sees only its own words. */
export function orgFlag(argv: string[] = Deno.args): { dir?: string; args: string[] } {
  let dir: string | undefined;
  const args: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dir") dir = argv[++i];
    else if (arg.startsWith("--dir=")) dir = arg.slice("--dir=".length);
    else args.push(arg);
  }
  return { dir, args };
}

/** The org is WHERE YOU RUN liquen: walk up from `from` (default cwd) to the nearest
 *  `config.yaml` — the project marker, the way git finds `.git`. Everything is addressed
 *  from the root it names: the catalog at `<root>/config.yaml`, the substrate at
 *  `<root>/data`. An explicit `dir` (the `--dir` flag) IS the org: it must hold the
 *  marker itself, and nothing is walked. */
export function findRoot({ dir, from = Deno.cwd() }: { dir?: string; from?: string } = {}): string {
  if (dir) {
    try {
      Deno.statSync(`${dir}/${CONFIG_FILE}`);
    } catch {
      throw new Error(`--dir ${dir} is not a liquen project: no ${CONFIG_FILE} there`);
    }
    return Deno.realPathSync(dir);
  }
  let here = Deno.realPathSync(from);
  for (;;) {
    try {
      Deno.statSync(`${here}/${CONFIG_FILE}`);
      return here;
    } catch { /* keep climbing */ }
    const parent = here.replace(/\/[^/]+$/, "") || "/";
    if (parent === here) {
      throw new Error(
        `not inside a liquen org: no ${CONFIG_FILE} from ${from} up — ` +
          "`deno run -A jsr:@liquen/liquen/init <path>` makes one",
      );
    }
    here = parent;
  }
}

/** The path of the deno manifest in `dir`, under either spelling, or null. */
export function manifestPath(dir: string): string | null {
  for (const name of ["deno.json", "deno.jsonc"]) {
    try {
      Deno.statSync(`${dir}/${name}`);
      return `${dir}/${name}`;
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }
  }
  return null;
}
