/**
 * connect/bridge/history.ts — an account's history: what its row says is still owed, and the
 * reading of it, chat by chat, on a bridge whose pairing brings none by itself and that pages
 * it (`readable`). Where the bridge does neither, nothing is owed and nothing is asked.
 *
 * The sign-in writes what is owed on the account's row, `extra.history`: every chat's lines
 * from `since`, where the listening stopped (`connect/history.ts`), to the sign-in. A sign-in
 * that finds some of it still owed keeps its start, no further back than any sign-in asks
 * (`historyDays`). The connection's process reads it behind the live lines, a page at a time,
 * and writes on the mark that it is read once every chat is in. One cut short, by a restart or
 * by a session that ends, begins again, and what it had brought merges by its id. Where the
 * pairing brings the history itself nobody says when all of it is in, so there it stays owed,
 * and each pairing asks for it again. The files are named and left on the platform either way.
 *
 * What is refused of the session ends the reading and leaves it owed, and a rate limit is
 * waited for as long as the platform asks. All else that a chat's page meets is the chat's
 * (`again.ts`): refused, it is said and passed over at once, and one that goes on failing
 * while the session stands connected, once it has for `ONE_MS`. A bridge that is away, or
 * its session not connected, fails every chat alike and is waited for.
 */

import { type ConnectionRow, type Connections, selfOnly } from "../../store/connections.ts";
import { again, ofSession, ONE_MS, refused } from "./again.ts";
import { answerOf, type Capabilities, pagesOf, serves, sessionPath } from "./call.ts";
import type { Bridge } from "./child.ts";
import type { BridgeIngest } from "./ingest.ts";
import { statusOf } from "./session.ts";
import type { BridgeBatch } from "./wire.ts";

/** Whether a bridge's accounts have their history read so: it brings none with the pairing,
 *  and lists the chats and pages each one's lines. */
export const readable = (can: Capabilities): boolean =>
  !can.history?.at_pairing && serves(can, "history.read") && serves(can, "chats.list");

/** Whether a bridge hands over an account's history at all, with the pairing or after it. */
export const imports = (can: Capabilities): boolean => !!can.history?.at_pairing || readable(can);

/** The lines a sign-in left to be brought: from `since` until it landed, those from when it
 *  was `opened` on being news rather than history (`ingest.ts`). */
export interface Owed {
  since: string;
  opened: string;
  until: string;
}

/** What a row says is still owed of its account; a removed one is owed nothing. A mark says by
 *  `read` which `until` was read up to, so a reading that ends behind a new sign-in leaves what
 *  that one wrote. */
export function owedOf(
  row: Pick<ConnectionRow, "extra" | "deletedAt"> | null | undefined,
): Owed | undefined {
  if (row?.deletedAt) return undefined;
  const mark = row?.extra?.history as (Owed & { read?: string }) | null | undefined;
  return mark && mark.read !== mark.until ? mark : undefined;
}

/** What is to be read of an account now: nothing through a session that ended, nor of one
 *  kept to its chat with itself, whose rest is not heard. */
export const dueOf = (row: ConnectionRow): Owed | undefined =>
  row.extra?.state === "signed_out" || selfOnly(row) ? undefined : owedOf(row);

/** A page of the account's list of chats, and one of a chat's lines. */
interface Chats {
  chats?: { address: string; kind: string; admin?: boolean }[];
  next_cursor?: string | null;
}
interface Lines {
  batch: BridgeBatch;
  next_cursor?: string | null;
}

export interface HistoryDeps {
  bridge: () => Promise<Bridge>;
  ingest: Pick<BridgeIngest, "take">;
  store: Pick<Connections, "upsertConnections">;
  onError: (err: unknown) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** Read what an account's row owes through its session, until `signal`; nothing on a bridge
 *  that pages none. Throws what the bridge refuses of the session itself. */
export async function readHistory(
  { service, address }: Pick<ConnectionRow, "service" | "address">,
  session: string,
  { since, until }: Owed,
  deps: HistoryDeps,
  signal: AbortSignal,
): Promise<void> {
  const { ingest, onError, sleep } = deps;
  const tries = { signal, failed: onError, ...(sleep ? { sleep } : {}) };
  // a bridge that did not say what it serves is asked again: only its word leaves this undone
  const can = await again(async () => await (await deps.bridge()).can(), tries);
  if (!can || !readable(can)) return;

  const page = async <T>(path: string, query: string, cursor: string): Promise<T> => {
    const at = `${sessionPath(session)}${path}?${query}&cursor=${encodeURIComponent(cursor)}`;
    return await answerOf<T>(await deps.bridge(), "GET", at);
  };
  const connected = async (): Promise<boolean> => {
    try {
      return !!(await statusOf(await deps.bridge(), session))?.connected;
    } catch {
      return false;
    }
  };
  /** A page of one chat's lines; undefined once the chat is let go. */
  const linesOf = async (address: string, cursor: string): Promise<Lines | undefined> => {
    const path = `/chats/${encodeURIComponent(address)}/messages`;
    const ask = () => page<Lines>(path, `since=${encodeURIComponent(since)}`, cursor);
    while (true) {
      try {
        return await again(ask, { ...tries, mostMs: ONE_MS });
      } catch (err) {
        if (ofSession(err)) throw err;
        if (!refused(err) && !await connected()) continue;
        const why = err instanceof Error ? err.message : err;
        onError(new Error(`a chat's history is passed over: ${why}`));
        return undefined;
      }
    }
  };

  const chats: NonNullable<Chats["chats"]> = [];
  const list = (cursor: string) => again(() => page<Chats>("/chats", "limit=200", cursor), tries);
  for await (const { chats: some } of pagesOf(list)) chats.push(...some ?? []);
  for (const chat of chats) {
    // a channel the account only follows is a newsletter, and no conversation of its own
    if (chat.kind === "channel" && !chat.admin) continue;
    for await (const { batch } of pagesOf((cursor) => linesOf(chat.address, cursor))) {
      const said = batch?.messages;
      // a line that says no time, like a page of no lines, is the ingest's to let go
      const messages = Array.isArray(said)
        ? said.filter((m) => !(Date.parse(m?.timestamp) >= Date.parse(until)))
        : said;
      const body = { ...batch, history: true, messages };
      const item = { cursor: "", type: "batch" as const, body };
      await again(() => ingest.take({ session, items: [item] }), tries);
    }
  }
  if (signal.aborted) return;
  await deps.store.upsertConnections([{ service, address, extra: { history: { read: until } } }]);
}
