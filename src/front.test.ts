import { assert, assertEquals, assertThrows } from "@std/assert";
import manifest from "../deno.json" with { type: "json" };
import { settle } from "./front.ts";
import { type Lock, readLock, RECORD, writeLock } from "./versions.ts";
import { VERSION } from "./package.ts";

/** An org's folder with `lock`, and what was said on stderr while `run` looked at it. */
async function org(lock: Lock | null, run: (root: string, said: string[]) => void) {
  const root = await Deno.makeTempDir();
  const said: string[] = [];
  const error = console.error;
  console.error = (line: string) => said.push(line);
  try {
    await Deno.writeTextFile(`${root}/deno.jsonc`, "{}");
    if (lock) writeLock(`${root}/deno.lock`, lock);
    run(root, said);
  } finally {
    console.error = error;
    await Deno.remove(root, { recursive: true });
  }
}

/** A dependency the record has as a range, so a lock may hold another version of it. */
const BYTES = Object.keys(RECORD.specifiers!).find((s) => s.startsWith("jsr:@std/bytes@"))!;

/** The record with one dependency at a newer version. */
function moved(): Lock {
  const lock = structuredClone(RECORD);
  lock.specifiers![BYTES] = "99.0.0";
  return lock;
}

Deno.test("settle: a lock with the release's versions lets the command run", async () => {
  await org(structuredClone(RECORD), (root, said) => {
    assertEquals([settle(root), said], [null, []]);
  });
});

Deno.test("settle: an org with no lock beside its manifest is left alone", async () => {
  await org(null, (root, said) => {
    assertEquals([settle(root), said], [null, []]);
    assertEquals(readLock(`${root}/deno.lock`), null);
  });
});

Deno.test("settle: a lock with other versions is brought, said, and the command runs again", async () => {
  await org(moved(), (root, said) => {
    assertEquals(settle(root), [
      "run",
      "-A",
      "--config",
      `${root}/deno.jsonc`,
      Deno.mainModule,
      ...Deno.args,
    ]);
    assertEquals(said, [
      `deno.lock brought to the versions liquen ${VERSION} was released with: ` +
      `@std/bytes 99.0.0 → ${RECORD.specifiers![BYTES]}`,
    ]);
    assertEquals(settle(root), null);
  });
});

Deno.test("settle: what this command did not load is brought without a second run", async () => {
  await org({ version: RECORD.version }, (root, said) => {
    assertEquals([settle(root), said], [null, []]);
    assertEquals(readLock(`${root}/deno.lock`)!.specifiers, RECORD.specifiers);
  });
});

Deno.test("settle: what another release left beside the versions goes, without a second run", async () => {
  const lock = structuredClone(RECORD);
  lock.jsr!["@std/bytes@99.0.0"] = { integrity: "x" };
  await org(lock, (root, said) => {
    assertEquals([settle(root), said], [null, []]);
    assertEquals(readLock(`${root}/deno.lock`)!.jsr, RECORD.jsr);
  });
});

Deno.test("settle: a lock that will not keep the versions is said, and never runs twice", async () => {
  await org(moved(), (root, said) => {
    assertEquals(settle(root, true), null);
    assert(said[0].includes("does not keep the versions"), said[0]);
  });
});

Deno.test("settle: an altered dependency refuses, and the lock is left as it was found", async () => {
  const lock = structuredClone(RECORD);
  const [id] = Object.keys(lock.npm!);
  lock.npm![id].integrity = "sha512-altered";
  await org(lock, (root) => {
    assertThrows(() => settle(root), Error, `${id} is not what liquen`);
    assertEquals(readLock(`${root}/deno.lock`)!.npm![id].integrity, "sha512-altered");
  });
});

Deno.test("settle: a lock of a format it does not know is said and left", async () => {
  await org({ version: "99" }, (root, said) => {
    assertEquals(settle(root), null);
    assert(said[0].includes("is of format 99"), said[0]);
  });
});

/** The dependencies, by `name@version`, that run before `entry` does; with `late`, those it
 *  imports as it runs too, which deno downloads and checks as it starts. */
async function loads(entry: string, late = false): Promise<string[]> {
  const out = await new Deno.Command(Deno.execPath(), {
    args: ["info", "--json", new URL(entry, import.meta.url).href],
    stdout: "piped",
    stderr: "null",
  }).output();
  interface Edge {
    code?: { specifier?: string };
    isDynamic?: boolean;
  }
  const graph = JSON.parse(new TextDecoder().decode(out.stdout)) as {
    roots: string[];
    redirects: Record<string, string>;
    modules: { specifier: string; dependencies?: Edge[] }[];
  };
  const seen = new Set<string>();
  const walk = (url: string) => {
    const at = graph.redirects[url] ?? url;
    if (seen.has(at)) return;
    seen.add(at);
    for (const d of graph.modules.find((m) => m.specifier === at)?.dependencies ?? []) {
      if ((late || !d.isDynamic) && d.code?.specifier) walk(d.code.specifier);
    }
  };
  graph.roots.forEach(walk);
  const id = (url: string) =>
    url.replace(/^https:\/\/jsr\.io\/(@[^/]+\/[^/]+)\/([^/]+)\/.*$/, "$1@$2").replace(
      /^npm:\/?/,
      "",
    );
  return [...new Set([...seen].filter((url) => !/^(file|node):/.test(url)).map(id))];
}

Deno.test("a command's front loads nothing from outside the package, and stands before each", async () => {
  // the two that run where no org's lock is: what they load is pinned, and brings nothing
  const bare = ["./init", "./liquen"];
  const libraries = [".", "./connector", "./script", "./artifact"];
  for (const [name, path] of Object.entries(manifest.exports)) {
    if (libraries.includes(name)) continue;
    if (bare.includes(name)) {
      for (const id of await loads(`.${path}`)) {
        assertEquals(RECORD.jsr![id].dependencies, undefined, id);
      }
      continue;
    }
    assertEquals(path, `./src/commands/${name.slice(2)}.ts`);
    assertEquals(await loads(`.${path}`), [], name);
  }
});

Deno.test("what an org's connector shares with the package, start and connect load before it", async () => {
  const shared = await loads("./connector.ts");
  assert(shared.length > 0);
  for (const command of ["./start.ts", "./connect/connect.ts"]) {
    const loaded = await loads(command, true);
    assertEquals(shared.filter((id) => !loaded.includes(id)), [], command);
  }
});
