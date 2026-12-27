/**
 * connect/bridge/probe.ts — whether a bridge is there at all, and its sessions as it sees
 * them.
 *
 * A bridge tells its sessions' lifecycle itself (`ingest.ts` writes each on the connections
 * map), and one that is not running tells nothing: its rows go on saying `connected` while
 * no message comes in and every send fails. The probe is the one word the bridge cannot
 * say: it asks after each session and, `MISSES` rounds in a row with no answer, writes
 * `bridge_down` on the rows, which the anchor shows as down (§5). A round it answers sets
 * each row to the bridge's word: `connected`, `unavailable`, or `signed_out` for a session
 * the bridge does not hold — a device unlinked while its notice went nowhere, which the map
 * would otherwise keep as `connected` forever. A `suspended` row stays so until the bridge
 * says it is connected: a banned account is not connected either, and the ban is the truer
 * word.
 */

import type { ConnectionRow, ConnectionState } from "../../store/connections.ts";
import { setState, type StateStore } from "../health.ts";
import type { SessionStatus } from "./session.ts";

/** How often the bridge is asked after its sessions. */
export const PROBE_MS = 30_000;
/** Rounds in a row without an answer before the sessions are marked down: a restart of the
 *  bridge passes without a word. */
export const MISSES = 3;

export interface ProbeDeps {
  service: string;
  /** One row's session as the bridge sees it; null when it holds none. Throws when the
   *  bridge does not answer. */
  status: (row: ConnectionRow) => Promise<SessionStatus | null>;
  store: StateStore;
  now?: () => string;
  /** A round the bridge did not answer, and why. */
  onError?: (err: unknown) => void;
  /** A round it answered. */
  onAnswered?: () => void;
}

/** A probe over the connections map's rows of one service. `tick()` asks once; callers
 *  drive the cadence. */
export function createProbe(deps: ProbeDeps): { tick(): Promise<void> } {
  const now = deps.now ?? (() => new Date().toISOString());
  let missed = 0;
  const mark = (row: ConnectionRow, state: ConnectionState) =>
    setState(deps.store, row, state, { now: now() });
  return {
    async tick() {
      const rows = (await deps.store.connections()).filter((r) => r.service === deps.service);
      const heard = new Map<string, SessionStatus | null>();
      let silent = false;
      for (const row of rows) {
        try {
          heard.set(row.address, await deps.status(row));
        } catch (err) {
          silent = true;
          deps.onError?.(err);
          break; // one silence is the bridge's: the others would say the same
        }
      }
      if (silent) {
        if (++missed < MISSES) return;
        for (const row of rows) await mark(row, "bridge_down");
        return;
      }
      missed = 0;
      deps.onAnswered?.();
      for (const row of rows) {
        const said = heard.get(row.address);
        if (!said) await mark(row, "signed_out");
        else if (said.connected) await mark(row, "connected");
        else if (row.extra?.state !== "suspended") await mark(row, "unavailable");
      }
    },
  };
}
