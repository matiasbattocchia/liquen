import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import { attach, type Attached, type Reply, steering, tuneFlags, wire } from "./attach.ts";
import { JOB_ENV } from "./exec/jobs.ts";
import { principalDoors } from "./run.ts";

Deno.test("attach: on the principal's socket alone, never on the agent's own", async () => {
  const dir = await Deno.makeTempDir();
  await Deno.mkdir(`${dir}/agents/ana`, { recursive: true });
  principalDoors(dir);
  const own = Deno.listen({ transport: "unix", path: `${dir}/agents/ana/door.sock` });
  try {
    await assertRejects(
      () => attach({ dir, target: "ana" } as Attached, { raise: false }),
      Error,
      "nothing is running for ana",
    );
  } finally {
    own.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("cli, repl and log tail are for a person: from an agent's shell each says so", async () => {
  const dir = await Deno.makeTempDir(); // no org in reach, as in a bubble
  const run = async (command: string, args: string[], job: string) => {
    const out = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", new URL(`./commands/${command}.ts`, import.meta.url).pathname, ...args],
      cwd: dir,
      env: { [JOB_ENV]: job },
      stdin: "null",
    }).output();
    return { code: out.code, err: new TextDecoder().decode(out.stderr).trim() };
  };
  try {
    for (
      const [command, args, does] of [
        ["cli", ["/y"], "`liquen cli` speaks"],
        ["repl", [], "`liquen repl` speaks"],
        ["log", ["tail"], "`liquen log tail` watches"],
      ] as const
    ) {
      assertEquals(await run(command, [...args], "01a0fd7f-cde6-7000-8000-412733bbb998"), {
        code: 2,
        err: `${does} for a person, and this is an agent's shell: an agent's scripts call its ` +
          "own tools, through its own door",
      });
      // from a person's, the first thing missing is the org
      assertStringIncludes((await run(command, [...args], "")).err, "not inside a liquen org");
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("tuneFlags: the model flags are spliced out, and a word the harness lacks fails here", () => {
  // the flags leave the argv, so a surface's own parsing sees only its own words
  const args = ["laura", "--effort", "high", "--session", "build", "--model", "claude-y"];
  assertEquals(tuneFlags(args), { model: "claude-y", effort: "high" });
  assertEquals(args, ["laura", "--session", "build"]);
  assertEquals(tuneFlags(["laura"]), {}); // none given: the roster's values stand
  // a level or a provider the harness has no word for is refused before anything attaches;
  // a model's NAME is the daemon's to judge, against the provider
  assertThrows(() => tuneFlags(["--effort", "extreme"]), Error, "one of low, medium");
  assertThrows(() => tuneFlags(["--provider", "acme"]), Error, "one of anthropic, google");
  assertThrows(() => tuneFlags(["--model"]), Error, "--model needs a word");
  assertThrows(() => tuneFlags(["--model", "--session", "x"]), Error, "--model needs a word");
});

Deno.test("wire: a request in flight when the daemon hangs up is answered, not left hanging", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/door.sock`;
  const listener = Deno.listen({ transport: "unix", path });
  const server = (async () => {
    const conn = await listener.accept();
    conn.close(); // hangs up without a word
    listener.close();
  })();
  const conn = await Deno.connect({ transport: "unix", path });
  try {
    const w = wire(conn, { event: () => {}, delta: () => {} });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reply = await Promise.race([
      w.request({ op: "tail" }),
      new Promise<string>((r) => (timer = setTimeout(() => r("hung"), 1_000))),
    ]);
    clearTimeout(timer);
    assertEquals(typeof reply, "object");
    assertEquals((reply as Reply).ok, false);
    await w.hangup;
  } finally {
    await server;
    try {
      conn.close();
    } catch { /* already closed under the pump */ }
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("steering: a line that opens with /y or /n answers a card rather than speaks", () => {
  assertEquals([steering("/y"), steering("/n x"), steering("hello /y")], [true, true, false]);
});
