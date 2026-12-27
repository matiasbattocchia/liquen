/**
 * connect/bridge/readers.ts — what a connection's process reads by asking, one reader per
 * account and kind, following the map as the process runs.
 *
 * `wanted` says what the rows ask for now, each reader under a key. `reconcile` starts the
 * ones that are missing and ends the ones nobody asks for any more: a sign-in's row starts
 * one, a removed row ends its own. A reader that ends by itself is started again by the next
 * round while its row still asks for it, which is the wait after a refusal.
 */

/** One reader: it reads until it is done or `signal` ends it. */
export type Read = (signal: AbortSignal) => Promise<void>;

/** How often the readers are brought in line with the map. */
export const RECONCILE_MS = 60_000;

export interface Readers {
  reconcile: () => Promise<void>;
  /** End every reader, each once what it holds is settled. */
  stop: () => Promise<void>;
}

export function createReaders(
  wanted: () => Promise<Map<string, Read>>,
  onError: (key: string, err: unknown) => void,
): Readers {
  const running = new Map<string, { abort: AbortController; done: Promise<void> }>();
  let stopped = false;
  const start = (key: string, read: Read) => {
    const abort = new AbortController();
    const done = read(abort.signal).catch((err) => onError(key, err)).then(() => {
      running.delete(key);
    });
    running.set(key, { abort, done });
  };
  const end = async (key: string) => {
    const reader = running.get(key);
    reader?.abort.abort();
    await reader?.done;
  };
  return {
    async reconcile() {
      const now = await wanted();
      if (stopped) return;
      for (const key of [...running.keys()]) if (!now.has(key)) await end(key);
      for (const [key, read] of now) if (!running.has(key)) start(key, read);
    },
    async stop() {
      stopped = true;
      await Promise.all([...running.keys()].map(end));
    },
  };
}
