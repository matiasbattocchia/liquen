/**
 * versions.ts — the dependency versions a release runs on (DESIGN §9).
 *
 * `lock.json` is the record: deno's own lock of this package, every npm and jsr dependency
 * with its version and the hash of its content, the ones its dependencies bring included. It
 * is a module of the package, as `deno.json` is, so a release carries it wherever it runs.
 *
 * Deno reads one lock per process, and which one depends on what it runs:
 *
 *   a module by its URL     no config is found for it, so no lock: main, the edge, the
 *                     shipped connectors and doors are given the record, laid in the org's
 *                     folder (`moduleArgs`), and the shims a copy of their own (exec/bash.ts).
 *   the org's own       a command, by the org's import map, and a connector of its own, by
 *                     path, are under the org's `deno.lock`, which holds the org's
 *                     dependencies too. The record is brought into it (`bring`), and with it
 *                     the lock has the record, what the org's own code leads to, and
 *                     nothing else: laid by `liquen init`, and kept there by every command
 *                     (front.ts).
 *   a linked checkout    a module on disk finds its own `deno.json`, and the record with it.
 */

import record from "../lock.json" with { type: "json" };
import { VERSION } from "./package.ts";
import { runDir } from "./run.ts";

interface JsrPackage {
  integrity?: string;
  dependencies?: string[];
}

interface NpmPackage {
  integrity?: string;
  dependencies?: string[];
  optionalDependencies?: string[];
  optionalPeers?: string[];
}

/** A `deno.lock`: what each specifier resolved to, and every package by `name@version`. */
export interface Lock {
  version: string;
  specifiers?: Record<string, string>;
  jsr?: Record<string, JsrPackage>;
  npm?: Record<string, NpmPackage>;
  [section: string]: unknown;
}

/** The record. Its `workspace` section is the package's own manifest, and stays out. */
export const RECORD: Lock = (({ workspace: _, ...lock }: Lock) => lock)(record as unknown as Lock);

/** A package's name, off `name@version`: the first `@` past a scope's. */
function nameOf(id: string): string {
  const at = id.indexOf("@", 1);
  return at < 0 ? id : id.slice(0, at);
}

/** A specifier without its range: `jsr:@std/bytes@^1.0.6` is `jsr:@std/bytes`. */
function bare(specifier: string): string {
  const name = specifier.indexOf(":") + 1;
  return specifier.slice(0, name) + nameOf(specifier.slice(name));
}

/** `lock` with the dependencies of every package named another way. */
function named(lock: Lock, npm: (dep: string) => string, jsr: (dep: string) => string): Lock {
  const each = <P extends object>(packages: Record<string, P> = {}, name: typeof npm) =>
    Object.fromEntries(
      Object.entries(packages).map(([id, p]) => [
        id,
        Object.fromEntries(
          Object.entries(p).map(([k, v]) => [
            k,
            k === "dependencies" || k.startsWith("optional") ? (v as string[]).map(name) : v,
          ]),
        ) as P,
      ]),
    );
  return { ...lock, jsr: each(lock.jsr, jsr), npm: each(lock.npm, npm) };
}

/** Every dependency spelled out. Deno writes one by its bare name while the lock has one
 *  version of it, so a name says which version only in the lock it was written in. */
function spelled(lock: Lock): Lock {
  const ids = new Map(Object.keys(lock.npm ?? {}).map((id) => [nameOf(id), id]));
  const specifiers = new Map(Object.keys(lock.specifiers ?? {}).map((s) => [bare(s), s]));
  return named(lock, (dep) => ids.get(dep) ?? dep, (dep) => specifiers.get(dep) ?? dep);
}

/** The lock as deno writes it: its packages in order, a dependency by its bare name while
 *  there is one version of it. */
function written(lock: Lock): string {
  const count = (names: string[]) => {
    const by = new Map<string, number>();
    for (const name of names) by.set(name, (by.get(name) ?? 0) + 1);
    return by;
  };
  const ids = count(Object.keys(lock.npm ?? {}).map(nameOf));
  const packageOf = (specifier: string) => bare(specifier).replace(/^\w+:/, "");
  const specifiers = count(Object.keys(lock.specifiers ?? {}).map(packageOf));
  const short = named(
    lock,
    (dep) => dep.includes("@npm:") || ids.get(nameOf(dep)) !== 1 ? dep : nameOf(dep),
    (dep) => specifiers.get(packageOf(dep)) === 1 ? bare(dep) : dep,
  );
  const sorted = <T>(section: Record<string, T> = {}) =>
    Object.fromEntries(Object.entries(section).sort(([a], [b]) => a < b ? -1 : 1));
  const { version, specifiers: s, jsr, npm, ...rest } = short;
  return JSON.stringify(
    { version, specifiers: sorted(s), jsr: sorted(jsr), npm: sorted(npm), ...rest },
    null,
    2,
  ) + "\n";
}

/** The specifiers and the packages of `lock` that `from`, specifiers, lead to: each
 *  specifier as it is, each package as `<jsr|npm>=<name>@<version>`. */
function reached(lock: Lock, from: Iterable<string>): Set<string> {
  const seen = new Set(from);
  for (const at of seen) { // a set is walked through what is added on the way
    const [kind, id] = [at.slice(0, 3) as "jsr" | "npm", at.slice(4)];
    if (at[3] === ":") {
      const version = lock.specifiers?.[at];
      if (version !== undefined) seen.add(`${kind}=${nameOf(id)}@${version}`);
    } else if (kind === "jsr") {
      for (const dep of lock.jsr?.[id]?.dependencies ?? []) seen.add(dep);
    } else {
      const { dependencies = [], optionalDependencies = [], optionalPeers = [] } = lock.npm?.[id] ??
        {};
      for (const dep of [...dependencies, ...optionalDependencies, ...optionalPeers]) {
        seen.add(`npm=${dep.replace(/^.*@npm:/, "")}`);
      }
    }
  }
  return seen;
}

/** The specifiers an org's own code and manifest name: what its manifest's section lists, and
 *  what no package in the lock asks for, which a connector's import wrote there. One that a
 *  package asks for in the same words cannot be told from the package's: if that package goes,
 *  so does it, and deno resolves it again when the connector next runs. */
function orgsOwn(org: Lock): string[] {
  const asked = new Set(Object.values(org.jsr ?? {}).flatMap((p) => p.dependencies ?? []));
  const listed = JSON.stringify(org.workspace ?? {}).match(/(?:jsr|npm):[^"]+/g) ?? [];
  return [...listed, ...Object.keys(org.specifiers ?? {}).filter((s) => !asked.has(s))];
}

/** The record brought into the lock `held`: the lock with every version the record names, and
 *  the packages the org's own code leads to as they were; `moved`, each dependency that stood
 *  at another version; `whole`, whether `held` had all of the record already; and `spare`,
 *  the packages left out, which nothing leads to once the record is in: what another
 *  release, or the newest of the day, had brought. A package whose content is not the
 *  recorded one throws: a version is published once, so one of the two is not what its
 *  author published. */
export function bring(
  held: Lock,
): { lock: Lock; moved: string[]; whole: boolean; spare: string[] } {
  const org = spelled(held);
  const ours = spelled(RECORD);
  const moved = new Set<string>();
  let whole = true;
  for (const kind of ["jsr", "npm"] as const) {
    for (const [id, { integrity }] of Object.entries(ours[kind] ?? {})) {
      const theirs = org[kind]?.[id];
      if (theirs === undefined) whole = false;
      else if (theirs.integrity !== undefined && theirs.integrity !== integrity) {
        throw new Error(altered(kind, id));
      }
    }
  }
  const compare = (name: string, has: string | undefined, wants: string) => {
    if (has !== undefined && has !== wants) moved.add(`${name} ${has} → ${wants}`);
  };
  for (const [specifier, version] of Object.entries(ours.specifiers ?? {})) {
    const has = org.specifiers?.[specifier];
    if (has === undefined) whole = false;
    compare(bare(specifier).replace(/^\w+:/, ""), has, version);
  }
  for (const [id, { dependencies = [] }] of Object.entries(ours.npm ?? {})) {
    const theirs = new Map(org.npm?.[id]?.dependencies?.map((d) => [nameOf(d), d]));
    for (const dep of dependencies) {
      const name = nameOf(dep);
      compare(name, theirs.get(name)?.slice(name.length + 1), dep.slice(name.length + 1));
    }
  }
  const both = {
    ...org,
    specifiers: { ...org.specifiers, ...ours.specifiers },
    jsr: { ...org.jsr, ...ours.jsr },
    npm: { ...org.npm, ...ours.npm },
  };
  const wanted = reached(both, orgsOwn(org));
  const spare: string[] = [];
  const kept = <T>(kind: "jsr" | "npm") =>
    Object.fromEntries(
      Object.entries(both[kind] as Record<string, T>).filter(([id]) => {
        const stays = ours[kind]?.[id] !== undefined || wanted.has(`${kind}=${id}`);
        if (!stays) spare.push(id);
        return stays;
      }),
    );
  return {
    lock: {
      ...both,
      specifiers: Object.fromEntries(
        Object.entries(both.specifiers).filter(([s]) =>
          ours.specifiers?.[s] !== undefined || wanted.has(s)
        ),
      ),
      jsr: kept<JsrPackage>("jsr"),
      npm: kept<NpmPackage>("npm"),
    },
    moved: [...moved].sort(),
    whole: whole && moved.size === 0,
    spare,
  };
}

/** What is said of a dependency that is not the recorded one. The copy deno downloaded
 *  stays in its cache, which it never checks again, so the way out names it too. */
function altered(kind: "jsr" | "npm", id: string): string {
  return `${id} is not what liquen ${VERSION} was released with: deno.lock has another hash ` +
    `for it than the release recorded, so the registry served an altered copy, or the lock ` +
    `was edited. Nothing ran. Once the registry serves the original, ` +
    `\`deno cache --no-lock --reload=${kind}:${nameOf(id)} ${kind}:${id}\` takes it again; ` +
    `then restore deno.lock, or delete it`;
}

/** The lock at `path`, or null when there is none. */
export function readLock(path: string): Lock | null {
  try {
    return JSON.parse(Deno.readTextFileSync(path)) as Lock;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return null;
    throw err;
  }
}

/** `lock` written at `path`, whole or not at all: another process may be reading it. */
export function writeLock(path: string, lock: Lock): void {
  const beside = `${path}.${Deno.pid}`;
  try {
    Deno.writeTextFileSync(beside, written(lock));
    Deno.renameSync(beside, path);
  } catch (err) {
    try {
      Deno.removeSync(beside);
    } catch { /* never made */ }
    throw err;
  }
}

/** The lock a new org starts from: the record, under the org's one import, `request`, as
 *  its `deno.jsonc` has it. That import is this very release when it runs off the registry;
 *  a checkout's version may not be published, and is left for deno to resolve. */
export function starterLock(request: string): string {
  const own = import.meta.url.startsWith("file:") ? {} : { [request]: VERSION };
  return written({
    ...spelled(RECORD),
    specifiers: { ...RECORD.specifiers, ...own },
    workspace: { dependencies: [request] },
  });
}

/** The name of the record laid on disk. A release has its own, since what an older one
 *  started may run on beside it. */
const LAID = `liquen-${VERSION}.lock`;

/** The record laid in `folder`, for a process given a lock by path; its path. One there is
 *  kept while it holds the record: deno adds to it the release's own hash, which no release
 *  can name in itself. */
export function layRecord(folder: string): string {
  const path = `${folder}/${LAID}`;
  try {
    const held = readLock(path);
    if (held !== null && bring(held).whole) return path;
  } catch { /* unreadable, or not the record: laid again */ }
  writeLock(path, spelled(RECORD));
  return path;
}

/** The record laid in `folder` for `urls`, modules of this release that run with it closed
 *  (`--frozen`) and as a user who may not write it: deno adds the release's own hash as it
 *  caches them, and the file is in its place only then. */
export async function sealRecord(folder: string, urls: string[]): Promise<string> {
  const path = `${folder}/${LAID}`;
  const beside = `${path}.new`;
  writeLock(beside, spelled(RECORD));
  await cached(urls, ["--no-config", `--lock=${beside}`]);
  await Deno.chmod(beside, 0o644);
  await Deno.rename(beside, path);
  return path;
}

/** `urls` in deno's cache, under the lock `flags` name, or the one deno finds. */
export async function cached(urls: string[], flags: string[] = []): Promise<void> {
  const out = await new Deno.Command("deno", {
    args: ["cache", ...flags, ...urls],
    stdout: "null",
    stderr: "piped",
  }).output();
  if (out.success) return;
  const why = new TextDecoder().decode(out.stderr).trim();
  throw new Error(`cannot cache ${urls.join(" ")}: ${why}`);
}

/** The records older releases laid in `folder`, removed. */
export function dropRecords(folder: string): void {
  for (const { name } of Deno.readDirSync(folder)) {
    if (/^liquen-.*\.lock$/.test(name) && name !== LAID) Deno.removeSync(`${folder}/${name}`);
  }
}

/** Deno's arguments that run a liquen module, by its URL, for the org at `root`. */
export function moduleArgs(url: string, root: string): string[] {
  if (url.startsWith("file:")) return ["run", "-A", url];
  const lock = layRecord(runDir(`${root}/data`));
  return ["run", "-A", "--no-config", `--lock=${lock}`, url];
}
