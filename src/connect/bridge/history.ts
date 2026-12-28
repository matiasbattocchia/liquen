/**
 * connect/bridge/history.ts — an account's history: what its row says is still owed, and the
 * reading of it, chat by chat, on a bridge whose pairing brings none by itself and that pages
 * it (`readable`). Where the bridge does neither, nothing is owed and nothing is asked.
 *
 * The sign-in writes what is owed on the account's row, `extra.history`: every chat's lines
 * from `since`, where the listening stopped (`connect/history.ts`), to the sign-in. It only
 * ever grows: a sign-in that finds some of it still owed keeps its start. The connection's
 * process reads it behind the live lines, a page at a time, and writes on the mark that it is
 * read once every chat is in. One cut short, by a restart or by a session that ends, begins
 * again, and what it had brought merges by its id. Where the pairing brings the history itself
 * nobody says when all of it is in, so there it stays owed, and each pairing asks for it from
 * the same start. The files are named and left on the platform either way.
 *
 * A chat's own refusal is said and the chat passed over. The session's ends the reading and
 * leaves it owed; any other failure is waited out (`again.ts`), a rate limit for as long as the
 * platform asks.
 */

import { type ConnectionRow, type Connections, selfOnly } from "../../store/connections.ts";
import { again } from "./again.ts";
import { answerOf, type Capabilities, ChatRefused, pagesOf, serves, sessionPath } from "./call.ts";
import type { Bridge } from "./child.ts";
import type { BridgeIngest } from "./ingest.ts";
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

/** What a row says is still owed of its account. A mark says by `read` which `until` was read
 *  up to, so a reading that ends behind a new sign-in leaves what that one wrote. */
export function owedOf(row: Pick<ConnectionRow, "extra"> | null | undefined): Owed | undefined {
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

/** Read what an account's row owes through its session, until `signal`. Throws what the
 *  bridge refuses of the session itself. */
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
      for await (const { batch } of pages<Lines>(path, `since=${encodeURIComponent(since)}`)) {
        const said = batch?.messages;
        // a line that says no time, like a page of no lines, is the ingest's to let go
        const messages = Array.isArray(said)
          ? said.filter((m) => !(Date.parse(m?.timestamp) >= Date.parse(until)))
          : said;
        const body = { ...batch, history: true, messages };
        const item = { cursor: "", type: "batch" as const, body };
        await again(() => ingest.take({ session, items: [item] }), tries);
      }
    } catch (err) {
      if (!(err instanceof ChatRefused)) throw err;
      onError(new Error(`a chat's history is passed over: ${err.message}`));
    }
  }
  if (signal.aborted) return;
  await deps.store.upsertConnections([{ service, address, extra: { history: { read: until } } }]);
}
