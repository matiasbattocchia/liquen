/**
 * connect/bridge/probe.ts — whether a bridge is there at all, and its sessions as it sees
 * them.
 *
 * A bridge tells its sessions' lifecycle itself (`ingest.ts` writes each on the connections
 * map), and one that is not running tells nothing: its rows go on saying `connected` while
 * no message comes in and every send fails. The probe is the one word the bridge cannot
 * say: it asks after each session and, `MISSES` rounds in a row with no answer about one,
 * writes `bridge_down` on its row, which the anchor shows as down (§5). Each account is
 * judged by its own answers, since a bridge may refuse one agent's bearer and serve
 * another's. An answer sets the row to the bridge's word: `connected`, `unavailable`, or
 * `signed_out` for a session the bridge does not hold — a device unlinked while its notice
 * went nowhere, which the map would otherwise keep as `connected` forever. A `suspended` row
 * stays so until the bridge says it is connected: a banned account is not connected either,
 * and the ban is the truer word.
 */

import type { ConnectionRow, ConnectionState } from "../../store/connections.ts";
import { setState, type StateStore } from "../health.ts";
import type { SessionStatus } from "./session.ts";

/** How often the bridge is asked after its sessions. */
export const PROBE_MS = 30_000;
/** Rounds in a row without an answer before a session is marked down: a restart of the
 *  bridge passes without a word. */
export const MISSES = 3;

export interface ProbeDeps {
  service: string;
  /** One row's session as the bridge sees it; null when it holds none. Throws when the
   *  bridge does not answer. */
  status: (row: ConnectionRow) => Promise<SessionStatus | null>;
  store: StateStore;
  now?: () => string;
  /** A round the bridge did not answer about a row, and why. */
  onError?: (row: ConnectionRow, err: unknown) => void;
  /** A round it did. */
  onAnswered?: (row: ConnectionRow) => void;
}

/** A probe over the connections map's rows of one service. `tick()` asks once about all of
 *  them, together, so a bridge that is away costs a round one wait; callers drive the
 *  cadence. */
export function createProbe(deps: ProbeDeps): { tick(): Promise<void> } {
  const now = deps.now ?? (() => new Date().toISOString());
  const missed = new Map<string, number>(); // address → its rounds in a row with no answer
  const mark = (row: ConnectionRow, state: ConnectionState) =>
    setState(deps.store, row, state, { now: now() });
  const ask = async (row: ConnectionRow): Promise<void> => {
    let said: SessionStatus | null;
    try {
      said = await deps.status(row);
    } catch (err) {
      deps.onError?.(row, err);
      const misses = (missed.get(row.address) ?? 0) + 1;
      missed.set(row.address, misses);
      if (misses >= MISSES) await mark(row, "bridge_down");
      return;
    }
    missed.delete(row.address);
    deps.onAnswered?.(row);
    if (!said) await mark(row, "signed_out");
    else if (said.connected) await mark(row, "connected");
    else if (row.extra?.state !== "suspended") await mark(row, "unavailable");
  };
  return {
    async tick() {
      const rows = (await deps.store.connections()).filter((r) => r.service === deps.service);
      await Promise.all(rows.map(ask));
    },
  };
}
