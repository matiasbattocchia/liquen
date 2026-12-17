import { assertEquals } from "@std/assert";
import { runDir } from "./run.ts";
import { claim } from "./stop.ts";
import { openRunLog, RUN_LOG } from "./runlog.ts";
import { keepLegs } from "./edge.ts";
import { serveLeg } from "./connect/serve.ts";

const modeOf = (path: string) => (Deno.statSync(path).mode ?? 0) & 0o777;

async function withRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await Deno.makeTempDir();
  try {
    await fn(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("data/run is the org's user's alone whichever process makes it first — a lock, the run log, the edge, a connector's socket", async () => {
  const first: [string, (root: string) => Promise<() => Promise<void> | void>][] = [
    ["claim", (root) => {
      const got = claim(`${root}/data`, "main");
      return Promise.resolve(() => "held" in got ? got.held.close() : undefined);
    }],
    ["the run log", (root) => {
      openRunLog(`${root}/data`, false).say("t", "up");
      return Promise.resolve(() => {});
    }],
    ["the edge", async (root) => await keepLegs(root, () => {})],
    ["a connector", async (root) => {
      const server = await serveLeg(root, "acme", "ingest", () => new Response("ok"));
      return () => server.shutdown();
    }],
  ];
  for (const [who, make] of first) {
    await withRoot(async (root) => {
      const done = await make(root);
      assertEquals(modeOf(`${root}/data/run`), 0o700, who);
      await done();
    });
  }
});

Deno.test("an org's older run/ and run log are narrowed at the next open: the pods' 755 and 644 leave agents nothing to read", async () => {
  await withRoot((root) => {
    const data = `${root}/data`;
    Deno.mkdirSync(`${data}/run`, { recursive: true });
    Deno.chmodSync(`${data}/run`, 0o755);
    Deno.writeTextFileSync(`${data}/${RUN_LOG}`, "an older line\n");
    Deno.chmodSync(`${data}/${RUN_LOG}`, 0o644);
    openRunLog(data, false).say("t", "up");
    assertEquals(modeOf(`${data}/run`), 0o700);
    assertEquals(modeOf(`${data}/${RUN_LOG}`), 0o600);
    assertEquals(Deno.readTextFileSync(`${data}/${RUN_LOG}`).startsWith("an older line\n"), true);
    return Promise.resolve();
  });
});

Deno.test("runDir narrows run/ and nothing above it: the data root an agent walks to its folder keeps its mode", async () => {
  await withRoot((root) => {
    runDir(`${root}/data`);
    assertEquals(modeOf(`${root}/data`) & 0o005, 0o005);
    assertEquals(modeOf(`${root}/data/run`), 0o700);
    return Promise.resolve();
  });
});
