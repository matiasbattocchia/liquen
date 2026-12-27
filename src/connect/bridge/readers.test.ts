import { assertEquals } from "@std/assert";
import { createReaders, type Read } from "./readers.ts";

/** Readers that run until they are ended, each start and end written down. */
function world() {
  const log: string[] = [];
  const failed: string[] = [];
  const wanted = new Map<string, Read>();
  const want = (key: string) =>
    wanted.set(key, async (signal) => {
      log.push(`+${key}`);
      await new Promise<void>((end) => signal.addEventListener("abort", () => end()));
      log.push(`-${key}`);
    });
  const readers = createReaders(
    () => Promise.resolve(new Map(wanted)),
    (key, err) => void failed.push(`${key}: ${err}`),
  );
  return { log, failed, wanted, want, readers };
}

Deno.test("readers: a row starts its own once, a row that is gone ends it, and stop ends all", async () => {
  const { log, want, wanted, readers } = world();
  want("a");
  want("b");
  await readers.reconcile();
  await readers.reconcile();
  assertEquals(log, ["+a", "+b"]);
  wanted.delete("a");
  want("c");
  await readers.reconcile();
  assertEquals(log, ["+a", "+b", "-a", "+c"]);
  await readers.stop();
  assertEquals(log.slice(4).toSorted(), ["-b", "-c"]);
  want("d");
  await readers.reconcile();
  assertEquals(log.length, 6);
});

Deno.test("readers: one that ends by itself, done or refused, is started by the next round while its row asks", async () => {
  const { failed, wanted, readers } = world();
  let starts = 0;
  wanted.set("a", () => ++starts === 1 ? Promise.reject(new Error("refused")) : Promise.resolve());
  await readers.reconcile();
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(failed, ["a: Error: refused"]);
  await readers.reconcile();
  assertEquals(starts, 2);
  await readers.stop();
});
