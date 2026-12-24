/**
 * accept.ts — the accept loop of a listener this process reads itself: the egress proxy's
 * port and the agents' doors. `Deno.serve` has one of its own, which answers for the edge,
 * the ingests and the artifacts.
 */

/** What the runtime says of a client that was gone by the time it was accepted. */
const GONE = [
  Deno.errors.NotConnected,
  Deno.errors.ConnectionAborted,
  Deno.errors.ConnectionReset,
  Deno.errors.BrokenPipe,
];
/** What it says once the listener is closed. */
const CLOSED = [Deno.errors.BadResource, Deno.errors.Interrupted];

/** How long the loop waits when this machine cannot take a connection. */
const RETRY_MS = 250;

/** Hand each connection to `take` until the listener is closed. A client gone before it was
 *  accepted is passed over. Any other failure is this machine's, as when no file descriptor
 *  is left: it is said once, under `who`, and the loop tries again. */
export async function accepting(
  listener: Pick<Deno.Listener, "accept">,
  take: (conn: Deno.Conn) => void,
  who: string,
): Promise<void> {
  let said = false;
  for (;;) {
    let conn: Deno.Conn;
    try {
      conn = await listener.accept();
    } catch (err) {
      if (CLOSED.some((c) => err instanceof c)) return;
      if (GONE.some((c) => err instanceof c)) continue;
      if (!said) console.error(`[${who}] cannot take a connection, and tries again: ${err}`);
      said = true;
      await new Promise((r) => setTimeout(r, RETRY_MS));
      continue;
    }
    said = false;
    take(conn);
  }
}
