/**
 * child.ts — a command handed over to another run of deno, which owns the terminal: stdin,
 * stdout and stderr are inherited, a Ctrl-C reaches it through the tty and this process only
 * waits, and a SIGTERM is passed along. Its exit code is this process's.
 */

/** Run deno with `args` in this process's place, `env` added to its environment. */
export async function handOver(args: string[], env: Record<string, string> = {}): Promise<never> {
  const child = new Deno.Command(Deno.execPath(), {
    args,
    env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).spawn();
  Deno.addSignalListener("SIGINT", () => {});
  Deno.addSignalListener("SIGTERM", () => child.kill("SIGTERM"));
  Deno.exit((await child.status).code);
}
