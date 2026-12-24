import { assert, assertEquals, assertNotEquals, assertThrows } from "@std/assert";
import manifest from "../deno.json" with { type: "json" };
import {
  bring,
  dropRecords,
  layRecord,
  type Lock,
  moduleArgs,
  readLock,
  RECORD,
  starterLock,
  writeLock,
} from "./versions.ts";
import { VERSION } from "./package.ts";

/** The record as an org's lock would hold it, to be changed by a test. */
const copy = (): Lock => structuredClone(RECORD);

/** An entry of the record another one depends on, with the version it names: a transitive
 *  npm dependency, so no manifest pins it. */
const WS = Object.keys(RECORD.npm!).find((id) => id.startsWith("ws@"))!;

/** One of ours that only a dependency asks for, as a range, off jsr. */
const BYTES = Object.keys(RECORD.specifiers!).find((s) => s.startsWith("jsr:@std/bytes@"))!;

Deno.test("the package pins every dependency at the version the record names", () => {
  for (const request of Object.values(manifest.imports)) {
    const version = request.slice(request.lastIndexOf("@") + 1);
    assert(/^\d+\.\d+\.\d+/.test(version), `${request} is a range`);
    assertEquals(RECORD.specifiers![request], version);
  }
});

Deno.test("the record is written as deno writes it, byte for byte", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const ours = await Deno.readTextFile(new URL("../lock.json", import.meta.url));
    writeLock(`${dir}/deno.lock`, bring(JSON.parse(ours)).lock);
    assertEquals(await Deno.readTextFile(`${dir}/deno.lock`), ours);
    assertEquals([...Deno.readDirSync(dir)].map((f) => f.name), ["deno.lock"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("bring: a lock with the record in it is whole, whatever else it holds", () => {
  const org = copy();
  org.specifiers!["npm:left-pad@1"] = "1.3.0";
  org.npm!["left-pad@1.3.0"] = { integrity: "sha512-x" };
  // a second version of one of ours: every name the lock gave short is spelled out by deno
  org.npm!["ws@7.0.0"] = { integrity: "sha512-y" };
  org.specifiers!["npm:ws@7"] = "7.0.0";
  for (const { dependencies = [] } of Object.values(org.npm!)) {
    if (dependencies.includes("ws")) dependencies[dependencies.indexOf("ws")] = WS;
  }
  const { moved, whole, spare } = bring(org);
  assertEquals([moved, spare], [[], []]);
  assert(whole);
});

Deno.test("bring: newer versions are brought back, direct, transitive, npm and jsr", () => {
  const org = copy();
  // what deno resolves on a day a newer ws and a newer @std/bytes are out
  org.npm!["ws@99.0.0"] = { integrity: "sha512-new" };
  delete org.npm![WS];
  org.jsr!["@std/bytes@99.0.0"] = { integrity: "new" };
  org.specifiers![BYTES] = "99.0.0";
  // …and what is the org's own
  org.specifiers!["npm:left-pad@1"] = "1.3.0";
  org.npm!["left-pad@1.3.0"] = { integrity: "sha512-x" };
  org.workspace = { dependencies: ["jsr:@liquen/liquen@0.1"] };

  const { lock, moved, whole, spare } = bring(org);
  assert(!whole);
  assertEquals(spare, ["@std/bytes@99.0.0", "ws@99.0.0"]);
  const at = (id: string) => id.slice(id.lastIndexOf("@") + 1);
  assertEquals(moved, [
    `@std/bytes 99.0.0 → ${RECORD.specifiers![BYTES]}`,
    `ws 99.0.0 → ${at(WS)}`,
  ]);
  assertEquals(lock.specifiers!["npm:left-pad@1"], "1.3.0");
  assertEquals(lock.npm!["left-pad@1.3.0"], { integrity: "sha512-x" });
  assertEquals(lock.workspace, org.workspace);
  assertEquals(bring(lock), { lock, moved: [], whole: true, spare: [] });
});

Deno.test("bring: what another release brought goes with it, and what the org's code leads to stays", () => {
  const org = bring(copy()).lock; // every dependency with its version, as deno has to write them
  // a newer @mtcute/core as an older release's range resolved it: named by a sibling of its own
  // day, with a specifier, a jsr and an npm dependency of its own
  org.jsr!["@mtcute/markdown-parser@99.0.0"] = {
    integrity: "a",
    dependencies: ["jsr:@mtcute/core@~99.0.0"],
  };
  org.jsr!["@mtcute/core@99.0.0"] = {
    integrity: "b",
    dependencies: ["jsr:@mtcute/tl-runtime@~99.0.0", "npm:@fuman/io@99.0.0"],
  };
  org.jsr!["@mtcute/tl-runtime@99.0.0"] = { integrity: "c" };
  org.npm!["@fuman/io@99.0.0"] = { integrity: "sha512-d", dependencies: ["ws@99.0.0"] };
  org.npm!["ws@99.0.0"] = { integrity: "sha512-e" };
  org.specifiers!["jsr:@mtcute/core@~99.0.0"] = "99.0.0";
  org.specifiers!["jsr:@mtcute/tl-runtime@~99.0.0"] = "99.0.0";
  org.specifiers!["npm:@fuman/io@99.0.0"] = "99.0.0";
  // the org's connector imports one package off each registry, its manifest names a third, and
  // each brings others: a newer one of ours, an optional one, an alias, one with a peer
  const own: Lock = {
    version: RECORD.version,
    specifiers: {
      "jsr:@org/a@1": "1.0.0",
      "npm:b@1": "1.0.0_c@2.0.0",
      "jsr:@std/bytes@^98": "98.0.0",
    },
    jsr: {
      "@org/a@1.0.0": { integrity: "f", dependencies: ["jsr:@std/bytes@^98"] },
      "@std/bytes@98.0.0": { integrity: "g" },
    },
    npm: {
      "b@1.0.0_c@2.0.0": {
        integrity: "sha512-h",
        dependencies: ["c@2.0.0", "other@npm:real@3.0.0"],
        optionalDependencies: ["ws@98.0.0"],
      },
      "c@2.0.0": { integrity: "sha512-i" },
      "real@3.0.0": { integrity: "sha512-j" },
      "ws@98.0.0": { integrity: "sha512-k" },
      "d@4.0.0": { integrity: "sha512-l" },
    },
  };
  Object.assign(own.specifiers!, { "npm:d@4": "4.0.0" });
  for (const kind of ["specifiers", "jsr", "npm"] as const) Object.assign(org[kind]!, own[kind]);
  org.workspace = { dependencies: ["npm:d@4"] };

  const { lock, moved, spare } = bring(org);
  assertEquals(moved, []);
  assertEquals(spare.sort(), [
    "@fuman/io@99.0.0",
    "@mtcute/core@99.0.0",
    "@mtcute/markdown-parser@99.0.0",
    "@mtcute/tl-runtime@99.0.0",
    "ws@99.0.0",
  ]);
  for (const kind of ["specifiers", "jsr", "npm"] as const) {
    assertEquals(
      Object.keys(lock[kind]!).sort(),
      [...new Set([...Object.keys(RECORD[kind]!), ...Object.keys(own[kind]!)])].sort(),
    );
  }
  assertEquals(bring(lock), { lock, moved: [], whole: true, spare: [] });
});

Deno.test("bring: a lock that lacks some of the record takes it, and nothing moved", () => {
  const org: Lock = { version: RECORD.version, specifiers: {}, workspace: {} };
  const { lock, moved, whole } = bring(org);
  assertEquals([moved, whole], [[], false]);
  assertEquals(lock.specifiers, RECORD.specifiers);
});

Deno.test("bring: the recorded version with another content is refused, npm and jsr", () => {
  const npm = copy();
  npm.npm![WS].integrity = "sha512-altered";
  const err = assertThrows(() => bring(npm), Error, `${WS} is not what liquen ${VERSION}`);
  assert(err.message.includes(`--reload=npm:ws npm:${WS}`), err.message);
  const jsr = copy();
  const [id] = Object.keys(jsr.jsr!);
  jsr.jsr![id].integrity = "altered";
  assertThrows(() => bring(jsr), Error, `${id} is not what liquen ${VERSION} was released with`);
});

Deno.test("a new org's lock is the record, under the org's one import", () => {
  const lock = JSON.parse(starterLock("jsr:@liquen/liquen@^0.1.0")) as Lock;
  assert(bring(lock).whole);
  assertEquals(lock.workspace, { dependencies: ["jsr:@liquen/liquen@^0.1.0"] });
});

Deno.test("the record is laid once, laid again when it is not itself, and older ones go", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = layRecord(dir);
    assertEquals(path, `${dir}/liquen-${VERSION}.lock`);
    // the release's own hash, as deno adds it
    const held = readLock(path)!;
    held.jsr![`@liquen/liquen@${VERSION}`] = { integrity: "own" };
    writeLock(path, held);
    layRecord(dir);
    assertEquals(readLock(path)!.jsr![`@liquen/liquen@${VERSION}`], { integrity: "own" });
    held.npm![WS].integrity = "sha512-altered";
    writeLock(path, held);
    layRecord(dir);
    assertNotEquals(readLock(path)!.npm![WS].integrity, "sha512-altered");
    await Deno.writeTextFile(path, "{");
    layRecord(dir);
    assertEquals(readLock(path)!.specifiers, RECORD.specifiers);
    for (const f of ["liquen-0.0.1.lock", "liquen.log", "main.pid"]) {
      await Deno.writeTextFile(`${dir}/${f}`, "");
    }
    dropRecords(dir);
    const left = [...Deno.readDirSync(dir)].map((f) => f.name).sort();
    assertEquals(left, [`liquen-${VERSION}.lock`, "liquen.log", "main.pid"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a module off the registry runs on the record, one on disk by its own manifest", async () => {
  const root = await Deno.makeTempDir();
  try {
    const url = `https://jsr.io/@liquen/liquen/${VERSION}/src/main.ts`;
    const lock = `${root}/data/run/liquen-${VERSION}.lock`;
    assertEquals(moduleArgs(url, root), ["run", "-A", "--no-config", `--lock=${lock}`, url]);
    assert(bring(readLock(lock)!).whole);
    assertEquals(moduleArgs("file:///liquen/src/main.ts", root), [
      "run",
      "-A",
      "file:///liquen/src/main.ts",
    ]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
