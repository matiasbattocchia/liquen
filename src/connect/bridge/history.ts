/**
 * connect/bridge/history.ts — an account's history, read chat by chat, on a bridge whose
 * pairing brings none by itself and that pages it (`readable`). Where the bridge does
 * neither, nothing is owed and nothing is asked.
 *
 * The sign-in writes what is owed on the account's row, `extra.history`: every chat's lines
 * from `since`, where the listening stopped (`connect/history.ts`), until the sign-in, after
 * which the lines come by themselves. The connection's process reads them behind the live
 * ones, a page at a time, and takes the mark off the row once every chat is in. One cut short
 * by a restart begins again, and what it had brought merges by its id. The files are named
 * and left on the platform, as a pairing's are.
 *
 * A chat the bridge refuses is said and passed over; any other failure is waited out
 * (`again.ts`), a rate limit for as long as the platform asks.
 */

import type { ConnectionRow, Connections } from "../../store/connections.ts";
import { again } from "./again.ts";
import { answerOf, type Capabilities, pagesOf, serves, sessionPath } from "./call.ts";
import type { Bridge } from "./child.ts";
import type { BridgeIngest } from "./ingest.ts";
import type { BridgeBatch } from "./wire.ts";

/** Whether a bridge's accounts have their history read so: it brings none with the pairing,
 *  and lists the chats and pages each one's lines. */
export const readable = (can: Capabilities): boolean =>
  !can.history?.at_pairing && serves(can, "history.read") && serves(can, "chats.list");

/** The lines a sign-in left to be read. */
export interface Owed {
  since: string;
  until: string;
}

/** What a row says is still to be read of its account. */
export const owedOf = (row: Pick<ConnectionRow, "extra">): Owed | undefined =>
  (row.extra?.history ?? undefined) as Owed | undefined;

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

/** Read what an account's row owes through its session, until `signal`. */
export async function readHistory(
  { service, address }: Pick<ConnectionRow, "service" | "address">,
  session: string,
  { since, until }: Owed,
  deps: HistoryDeps,
  signal: AbortSignal,
): Promise<void> {
  const { ingest, onError, sleep } = deps;
  const tries = { signal, failed: onError, ...(sleep ? { sleep } : {}) };
  const pages = <T extends { next_cursor?: string | null }>(path: string, query: string) =>
    pagesOf<T>((cursor) =>
      again(async () => {
        const at = `${sessionPath(session)}${path}?${query}&cursor=${encodeURIComponent(cursor)}`;
        return await answerOf<T>(await deps.bridge(), "GET", at);
      }, tries)
    );

  const chats: NonNullable<Chats["chats"]> = [];
  for await (const page of pages<Chats>("/chats", "limit=200")) chats.push(...page.chats ?? []);
  for (const chat of chats) {
    // a channel the account only follows is a newsletter, and no conversation of its own
    if (chat.kind === "channel" && !chat.admin) continue;
    const path = `/chats/${encodeURIComponent(chat.address)}/messages`;
    try {
      for await (const page of pages<Lines>(path, `since=${encodeURIComponent(since)}`)) {
        const messages = page.batch.messages?.filter((m) =>
          Date.parse(m.timestamp) < Date.parse(until)
        );
        const body = { ...page.batch, history: true, messages };
        const item = { cursor: "", type: "batch" as const, body };
        await again(() => ingest.take({ session, items: [item] }), tries);
      }
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      onError(new Error(`a chat's history is passed over: ${why}`));
    }
  }
  if (signal.aborted) return;
  await deps.store.upsertConnections([{ service, address, extra: { history: null } }]);
}
