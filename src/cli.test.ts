import { assertEquals, assertStringIncludes } from "@std/assert";
import { start } from "./raise.ts";
import { canned, scripted } from "./testing.ts";
import type { ToolResultEvent } from "./types.ts";

Deno.test({
  name:
    "liquen cli --fail-on-tool-error: a failed call in the turn its line started exits 3; without the flag, idle is 0",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const root = await Deno.makeTempDir();
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      "shared:\n  agents:\n    model: claude-x\n    maxTokens: 1024\nagents:\n  ana: {}\n",
    );
    // each instruction: a call to a tool nobody has (an error result), then the closing
    const turn = () => [
      canned([{ kind: "tool_use", name: "nope", input: {} }], "tool_use"),
      canned([{ kind: "assistant", text: "no pude" }], "end_turn"),
    ];
    const fine = canned([{ kind: "assistant", text: "listo" }], "end_turn");
    const { transport } = scripted([...turn(), fine, ...turn()]);
    const main = await start(
      { dir: `${root}/data`, root, debounceMs: 0 },
      { transport },
    );
    const cli = async (...args: string[]) => {
      const out = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "-A",
          new URL("./cli.ts", import.meta.url).pathname,
          "--agent",
          "ana",
          "--timeout",
          "20",
          ...args,
        ],
        cwd: root,
        stdout: "piped",
        stderr: "piped",
      }).output();
      return { code: out.code, err: new TextDecoder().decode(out.stderr) };
    };
    try {
      const failing = await cli("--fail-on-tool-error", "hacé algo");
      assertEquals(failing.code, 3, failing.err);
      assertStringIncludes(failing.err, "1 call(s) failed");
      // the flag reads the turn its own line started: the failure before it is not its own
      assertEquals((await cli("--fail-on-tool-error", "ahora sí")).code, 0);
      // and without the flag, idle over the line is the whole answer
      assertEquals((await cli("y otra")).code, 0);
    } finally {
      await main.stop();
      await Deno.remove(root, { recursive: true });
    }
  },
});

const hasBwrap = (() => {
  try {
    return new Deno.Command("bwrap", { args: ["--version"], stdout: "null", stderr: "null" })
      .outputSync().success;
  } catch {
    return false;
  }
})();

/** Where the agent's shell stands for `liquen cli` run from a folder outside the org and
 *  outside every folder the agent has: there, or in the agent's own when it is in a bubble. */
const standing = (sandbox: null | "bwrap") => async () => {
  const root = await Deno.realPath(await Deno.makeTempDir());
  const here = await Deno.realPath(await Deno.makeTempDir({ prefix: "mu-here-" }));
  await Deno.writeTextFile(
    `${root}/config.yaml`,
    `deployment:\n  sandbox: ${sandbox}\n` +
      "shared:\n  agents:\n    model: claude-x\n    maxTokens: 1024\nagents:\n  ana: {}\n",
  );
  const { transport } = scripted([
    canned([{ kind: "tool_use", name: "bash", input: { command: "pwd" } }], "tool_use"),
    canned([{ kind: "assistant", text: "acá" }], "end_turn"),
  ]);
  const main = await start({ dir: `${root}/data`, root, debounceMs: 0 }, { transport });
  try {
    const out = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        new URL("./cli.ts", import.meta.url).pathname,
        "--dir",
        root,
        "--agent",
        "ana",
        "--timeout",
        "20",
        "¿dónde estás?",
      ],
      cwd: here,
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
    const [result] = await main.log.read({ types: ["tool_result"] }) as ToolResultEvent[];
    assertEquals(
      String(result.parts[0].data.output).trim(),
      sandbox ? `${root}/data/agents/ana` : here,
    );
  } finally {
    await main.stop();
    await Deno.remove(root, { recursive: true });
    await Deno.remove(here, { recursive: true });
  }
};

Deno.test({
  name: "liquen cli: the agent's shell stands in the folder its principal attached from",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: standing(null),
});

Deno.test({
  name: "liquen cli: …and in its own folder when it is in a bubble that does not show that one",
  ignore: !hasBwrap,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: standing("bwrap"),
});
