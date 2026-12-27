import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import {
  backoffMs,
  comesBack,
  failing,
  type Kept,
  pause,
  plan,
  raise,
  roster,
  specOf,
  startOnly,
} from "./start.ts";
import { REFUSAL } from "./entry.ts";
import { type ConnectorSpec, type OrgConfig, starterConfig } from "./config.ts";
import { VERSION } from "./package.ts";
import { bring, readLock } from "./versions.ts";

Deno.test("failing: a failure and the indented trace under it, and nothing else", () => {
  const lines: [string, boolean][] = [
    ["[ingest] google:battox@gmail.com mailbox: +1 mail", false],
    ["[dispatch] FAILED → 5491155550109: Error: cannot reach localhost:8081 — refused", true],
    ["    at file:///home/matias/liquen/src/connect/http.ts:62:33", true],
    ["    at async Object.send (file:///src/connect/whatsapp/dispatch.ts:267:17)", true],
    ["[dispatch] google mail: watching /home/matias/new/data/log for outbound sends", false],
    ["TypeError: Cannot read properties of undefined (reading 'id')", true],
    ["the tick's sweep pass failed: boom", true],
    ["2026-09-29T18:36:23Z INF Starting tunnel tunnelID=85a80195", false],
    ["  an indented line under nothing", false],
    ["2026-09-29T18:36:23Z ERR failed to serve tunnel connection", true],
    ["  the cause, indented under it", true],
  ];
  let under = false;
  for (const [line, want] of lines) {
    assertEquals(under = failing(line, under), want, line);
  }
});

Deno.test("roster: main first, bundled connections resolve, org-local ones probe connectors/", () => {
  const tmp = Deno.makeTempDirSync();
  try {
    Deno.mkdirSync(`${tmp}/connectors/acme`, { recursive: true });
    Deno.writeTextFileSync(`${tmp}/connectors/acme/run.ts`, "");
    // token is a shipped door with nothing to run: declared, it is no process and no error
    const closed = { publicUrl: null, port: 8787, tunnel: null };
    const procs = roster(tmp, { connections: { slack: {}, token: {}, acme: {} }, edge: closed });
    assertEquals(procs.map((p) => p.name), ["main", "slack", "acme", "edge"]);
    assertEquals(procs[1].argv().slice(0, 3), [Deno.execPath(), "run", "-A"]);
    assert(procs[1].argv()[3].endsWith("/connect/slack/run.ts"));
    assertEquals(procs[2].argv()[3], `${tmp}/connectors/acme/run.ts`);
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("roster: the edge always stands, and the tunnel is the argv the catalog says", () => {
  const tmp = Deno.makeTempDirSync();
  try {
    const closed = { publicUrl: null, port: 8787, tunnel: null };
    let procs = roster(tmp, { connections: {}, edge: closed });
    assertEquals(procs.map((p) => p.name), ["main", "edge"]);
    assert(procs[1].argv()[3].endsWith("/edge.ts"));
    const tunnel = ["cloudflared", "tunnel", "run", "acme"];
    procs = roster(tmp, {
      connections: {},
      edge: { publicUrl: "https://acme.example.com", port: 8787, tunnel },
    });
    assertEquals(procs.map((p) => p.name), ["main", "edge", "tunnel"]);
    assertEquals(procs[2].argv(), tunnel);
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("roster: a declared connection with no run.ts is a boot error", () => {
  const tmp = Deno.makeTempDirSync();
  try {
    const closed = { publicUrl: null, port: 8787, tunnel: null };
    assertThrows(
      () => roster(tmp, { connections: { ghost: {} }, edge: closed }),
      Error,
      'connection "ghost"',
    );
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("raise: the connections start once the edge is up, or is not coming, or is too late", async () => {
  const proc = (name: string) => ({ name, argv: () => [name] });
  const all = ["main", "slack", "acme", "edge", "tunnel"].map(proc);
  const launched: string[] = [];
  const launch = (p: { name: string }) => void launched.push(p.name);
  const start = async (
    procs: typeof all,
    edge: { up: () => Promise<boolean>; over: () => boolean },
    waitMs?: number,
  ) => {
    launched.length = 0;
    return await raise(procs, launch, edge, waitMs);
  };
  const never = () => Promise.resolve(false);

  // asked until it is up, with only the standing ones launched meanwhile
  let asks = 0;
  const seen: string[][] = [];
  const up = () => {
    seen.push([...launched]);
    return Promise.resolve(++asks === 3);
  };
  assertEquals(await start(all, { up, over: () => false }), false);
  assertEquals(seen, Array(3).fill(["main", "edge", "tunnel"]));
  assertEquals(launched, ["main", "edge", "tunnel", "slack", "acme"]);

  // an edge that refused is not waited for, and one that never comes keeps nothing down
  assertEquals(await start(all, { up: never, over: () => true }, 60_000), false);
  assertEquals(launched, ["main", "edge", "tunnel", "slack", "acme"]);
  assertEquals(await start(all, { up: never, over: () => false }, 100), true);
  assertEquals(launched, ["main", "edge", "tunnel", "slack", "acme"]);

  // with no edge among them it stands already, and nobody asks
  const unasked = () => Promise.reject(new Error("asked"));
  assertEquals(await start([proc("slack")], { up: unasked, over: () => false }), false);
  assertEquals(launched, ["slack"]);
});

Deno.test("off the registry, every process of liquen's own starts on the release's record, in the order they are raised, and again when it is started again", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${tmp}/connectors/acme`, { recursive: true });
    await Deno.writeTextFile(`${tmp}/connectors/acme/run.ts`, "");
    const src = `https://jsr.io/@liquen/liquen/${VERSION}/src`;
    const tunnel = ["cloudflared", "tunnel", "run", "acme"];
    const procs = roster(tmp, {
      connections: { slack: {}, acme: {} },
      edge: { publicUrl: "https://acme.example.com", port: 8787, tunnel },
    }, `${src}/start.ts`);
    const lock = `${tmp}/data/run/liquen-${VERSION}.lock`;
    const own = (path: string) => [
      Deno.execPath(),
      "run",
      "-A",
      "--no-config",
      `--lock=${lock}`,
      `${src}/${path}`,
    ];
    const edge = { up: () => Promise.resolve(true), over: () => false };
    for (const _ of ["the boot", "a start after it, the run's folder emptied"]) {
      const started: string[][] = [];
      await raise(procs, (p) => {
        started.push(p.argv());
        // it is there before the process that is given it
        if (p.name !== "tunnel") assert(bring(readLock(lock)!).whole, p.name);
      }, edge);
      assertEquals(started, [
        own("main.ts"),
        own("edge.ts"),
        tunnel,
        own("connect/slack/run.ts"),
        [Deno.execPath(), "run", "-A", `${tmp}/connectors/acme/run.ts`], // on the org's lock
      ]);
      await Deno.remove(`${tmp}/data/run`, { recursive: true });
    }
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("start: an org whose folder a bubble would show is refused before anything is raised, attached or not", async () => {
  const org = await Deno.realPath(await Deno.makeTempDir());
  try {
    const link = `${org}-link`;
    await Deno.symlink(org, link);
    await Deno.writeTextFile(
      `${org}/config.yaml`,
      `deployment:\n  sandbox: bwrap\n  mounts: ["${link}"]\n`,
    );
    const at = (path: string) => new URL(path, import.meta.url).pathname;
    try {
      for (const flags of [[], ["-D"]]) {
        const o = await new Deno.Command(Deno.execPath(), {
          args: ["run", "-A", `--config=${at("../deno.json")}`, at("./start.ts"), "--dir", org]
            .concat(flags),
          stdin: "null",
          stdout: "piped",
          stderr: "piped",
          signal: AbortSignal.timeout(60_000),
        }).output();
        const said = new TextDecoder().decode(o.stderr);
        assertEquals(o.code, REFUSAL, said);
        assertStringIncludes(said, `a bubble shows ${link}, which holds the org's folder, ${org}`);
        // no process of the run was there: each writes its pid as it starts
        const run = await Array.fromAsync(Deno.readDir(`${org}/data/run`), (e) => e.name);
        assertEquals(run.filter((name) => name.endsWith(".pid")), []);
      }
    } finally {
      await Deno.remove(link);
    }
  } finally {
    await Deno.remove(org, { recursive: true });
  }
});

/** An org's catalog: the starter's, with `connections` and `edge` as given. */
function catalog(over: Partial<OrgConfig> = {}): OrgConfig {
  return { ...starterConfig(), ...over };
}

Deno.test("roster: a disabled connection runs nothing", () => {
  const tmp = Deno.makeTempDirSync();
  try {
    const closed = { publicUrl: null, port: 8787, tunnel: null };
    const procs = roster(tmp, {
      connections: { slack: {}, whatsapp: { enabled: false } },
      edge: closed,
    });
    assertEquals(procs.map((p) => p.name), ["main", "slack", "edge"]);
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("startOnly: what a process reads only at its start, and nothing it reads on each use", async () => {
  const base = catalog({ connections: { google: {}, slack: {} } });
  const procs = roster(Deno.makeTempDirSync(), base);
  const google = await specOf(procs.find((p) => p.name === "google")!);
  const slack = await specOf(procs.find((p) => p.name === "slack")!);
  const specs: Record<string, ConnectorSpec | undefined> = { google, slack };
  const changed = (cfg: OrgConfig) =>
    ["main", "google", "slack", "edge", "tunnel"].filter((n) =>
      JSON.stringify(startOnly(n, base, specs[n])) !== JSON.stringify(startOnly(n, cfg, specs[n]))
    );
  // what every process reads on each use moves nobody: the clock, the machinery's knobs,
  // a connection's knobs, the agents
  const clock = { ...base.shared, timezone: "Asia/Tokyo" };
  assertEquals(changed(catalog({ connections: base.connections, shared: clock })), []);
  const system = { ...base.system, bashWaitMs: 1 };
  assertEquals(changed(catalog({ connections: base.connections, system })), []);
  assertEquals(changed(catalog({ connections: { google: {}, slack: { botScopes: [] } } })), []);
  // a key a connection's spec reads at its start is that connection's
  assertEquals(changed(catalog({ connections: { google: { listen: ["mail"] }, slack: {} } })), [
    "google",
  ]);
  // the edge's port is the edge's, and so are the public address and the tunnel, which say
  // where it listens
  assertEquals(
    changed(catalog({ connections: base.connections, edge: { ...base.edge, port: 1 } })),
    [
      "edge",
    ],
  );
  const published = { ...base.edge, publicUrl: "https://acme.example.com" };
  assertEquals(changed(catalog({ connections: base.connections, edge: published })), ["edge"]);
  const tunnel = { ...base.edge, tunnel: ["cloudflared"] };
  assertEquals(changed(catalog({ connections: base.connections, edge: tunnel })), [
    "edge",
    "tunnel",
  ]);
  // where the store is, every liquen process but the edge's
  const deployment = { ...base.deployment, database: "postgres://x" };
  assertEquals(changed(catalog({ connections: base.connections, deployment })), [
    "main",
    "google",
    "slack",
  ]);
});

Deno.test("plan: what the store declared or enabled starts, what it dropped stops, what a start reads is owed", () => {
  const tmp = Deno.makeTempDirSync();
  try {
    const reads = (procs: { name: string }[], over: Record<string, Record<string, string>> = {}) =>
      new Map(procs.map((p) => [p.name, over[p.name] ?? { deployment: "{}" }]));
    const before = catalog({ connections: { slack: {}, google: {} } });
    const procs = roster(tmp, before);
    const kept = new Map<string, Kept>(
      [...reads(procs)].map(([name, r]) => [name, { reads: r, refused: false }]),
    );
    // nothing changed: nothing moves
    assertEquals(plan(kept, procs, reads(procs)), { stop: [], restart: [], start: [], owed: [] });
    // google disabled, whatsapp declared, slack's knobs edited: nobody restarts
    const after = catalog({
      connections: { slack: { botScopes: [] }, google: { enabled: false }, whatsapp: {} },
    });
    const next = roster(tmp, after);
    const moves = plan(kept, next, reads(next));
    assertEquals(moves.stop, ["google"]);
    assertEquals(moves.restart, []);
    assertEquals(moves.start.map((p) => p.name), ["whatsapp"]);
    // a key read at the start moved: owed, never restarted
    const owed = plan(kept, procs, reads(procs, { google: { deployment: "{}", "x.y": "2" } }));
    assertEquals(owed.owed, []);
    kept.set("google", { reads: { deployment: "{}", "x.y": "1" }, refused: false });
    const moved = plan(kept, procs, reads(procs, { google: { deployment: "{}", "x.y": "2" } }));
    assertEquals(moved.owed, [{ path: "x.y", processes: ["google"] }]);
    assertEquals(moved.restart, []);
    // a process that refused gets another go, though the store says the same of it
    kept.set("google", { reads: { deployment: "{}" }, refused: true });
    assertEquals(plan(kept, procs, reads(procs)).restart.map((p) => p.name), ["google"]);
    // a process the poke names restarts, once
    kept.set("google", { reads: { deployment: "{}" }, refused: false });
    const named = plan(kept, procs, reads(procs), ["slack", "slack"]);
    assertEquals(named.restart.map((p) => p.name), ["slack"]);
    assertEquals(named.start, []);
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("backoffMs doubles from 1s and caps at 60s", () => {
  assertEquals(backoffMs(1), 1_000);
  assertEquals(backoffMs(2), 2_000);
  assertEquals(backoffMs(4), 8_000);
  assertEquals(backoffMs(20), 60_000);
});

Deno.test("pause: a stop cuts the restart backoff short", async () => {
  const halt = new AbortController();
  const t0 = Date.now();
  const p = pause(60_000, halt.signal);
  halt.abort();
  await p;
  assert(Date.now() - t0 < 1_000);
  // an already-stopped supervisor never waits at all
  const t1 = Date.now();
  await pause(60_000, halt.signal);
  assert(Date.now() - t1 < 1_000);
});

Deno.test("comesBack: a crash returns, a refusal stays down", () => {
  const exited = (code: number, signal: Deno.Signal | null = null): Deno.CommandStatus => ({
    success: code === 0,
    code,
    signal,
  });
  assert(comesBack(exited(1))); // a fault — the frames are on stderr, try again
  assert(comesBack(exited(0))); // a process that ended without being asked to
  assert(comesBack(exited(137))); // OOM-killed, reported as a code
  assert(!comesBack(exited(REFUSAL))); // the sentence is on stderr; rerunning reprints it
  // a signalled child reports the KILLER's code, so the signal decides, not the number
  assert(comesBack(exited(REFUSAL, "SIGTERM")));
});
