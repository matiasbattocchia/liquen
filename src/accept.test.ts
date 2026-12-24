import { assertEquals } from "@std/assert";
import { accepting } from "./accept.ts";

/** A listener that answers each accept with the next of `answers`, then as a closed one. */
const answering = (answers: (Error | Deno.Conn)[]) => ({
  accept: () => {
    const next = answers.shift() ?? new Deno.errors.BadResource("Listener has been closed");
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  },
});

Deno.test("accepting: a client gone before it was accepted, or a machine out of descriptors, ends no loop; a closed listener does", async () => {
  const conns = [{}, {}, {}] as Deno.Conn[];
  const taken: Deno.Conn[] = [];
  const said: string[] = [];
  const error = console.error;
  console.error = (line: string) => void said.push(line);
  try {
    const full = () => new Error("Too many open files (os error 24)");
    await accepting(
      answering([
        new Deno.errors.NotConnected("Transport endpoint is not connected (os error 107)"),
        conns[0],
        new Deno.errors.ConnectionAborted("Software caused connection abort"),
        full(),
        full(),
        conns[1],
        full(),
        conns[2],
      ]),
      (conn) => void taken.push(conn),
      "proxy",
    );
  } finally {
    console.error = error;
  }
  assertEquals(taken.length, 3);
  assertEquals(taken.map((c, i) => c === conns[i]), [true, true, true]);
  // once for each stretch it lasted
  assertEquals(said.length, 2);
  assertEquals(said[0].startsWith("[proxy] cannot take a connection"), true);
});

Deno.test("accepting: closing the listener ends the loop", async () => {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const loop = accepting(listener, (conn) => conn.close(), "proxy");
  (await Deno.connect({ port: (listener.addr as Deno.NetAddr).port })).close();
  listener.close();
  await loop;
});
