import { assert, assertEquals, assertRejects } from "@std/assert";
import { init } from "./init.ts";
import { findRoot, readFile } from "./config.ts";

Deno.test("init scaffolds a project the reader accepts, roster empty, and refuses to do it twice", async () => {
  const tmp = await Deno.makeTempDir();
  const path = `${tmp}/acme`;
  try {
    await init(path);
    // the catalog is the project marker — findRoot lands on it from anywhere inside
    assertEquals(findRoot({ from: `${path}/data` }), await Deno.realPath(path));
    const declared = await readFile(path);
    assertEquals(declared.agents, {}); // `liquen agent` makes each one, in the store
    assertEquals(declared.leaves.some((l) => l.scope.startsWith("connections.")), false);
    // the machine's clock, interviewed for the human
    const zone = declared.leaves.find((l) => l.scope === "shared" && l.key === "timezone");
    assert(String(zone?.value).length > 0);
    for (
      const f of [
        "Dockerfile",
        "entrypoint.sh",
        ".dockerignore",
        "deno.jsonc",
        "deno.lock",
        ".env",
        ".gitignore",
        "connectors",
        "processors",
        "data",
      ]
    ) await Deno.stat(`${path}/${f}`);
    // the org's own words are on disk before anything runs — no roster, so no agent scope
    await Deno.stat(`${path}/data/system/instructions/10-core.md`);
    await Deno.stat(`${path}/data/shared/instructions.md`);
    assertEquals(await Deno.stat(`${path}/data/agents`).catch(() => null), null);
    const mode = (await Deno.stat(`${path}/entrypoint.sh`)).mode! & 0o777;
    assertEquals(mode, 0o755);
    await assertRejects(() => init(path), Error, "already a liquen org");
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});
