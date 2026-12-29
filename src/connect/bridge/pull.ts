/**
 * connect/bridge/pull.ts — a session read by asking: the stream of an account signed in with
 * `delivery: pull`, for an org no bridge can post to.
 *
 * The bridge holds each question until the session owes something, and answers the page it
 * would have posted, which `take` (`ingest.ts`) takes the same. The next question acknowledges
 * what was taken, and nothing else does: a page the log could not take is taken again after a
 * wait (`again.ts`), so order is kept and a crash loses nothing.
 */

import type { ConnectionRow } from "../../store/connections.ts";
import { again } from "./again.ts";
import { answerOf, sessionPath } from "./call.ts";
import type { Bridge } from "./child.ts";
import type { BridgeIngest } from "./ingest.ts";
import type { BridgePage } from "./wire.ts";

/** How long a question waits for something to be said, seconds: under the bound on every
 *  call (`API_TIMEOUT_MS`). */
const WAIT_S = 25;

export interface PullDeps {
  bridge: () => Promise<Bridge>;
  ingest: Pick<BridgeIngest, "take">;
  onError: (err: unknown) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** Whether an account is read by asking: one signed in for it, whose session has not ended. */
export const pulled = (row: Pick<ConnectionRow, "extra">): boolean =>
  row.extra?.delivery === "pull" && row.extra.state !== "signed_out";

/** Read one session's stream until `signal`. Throws what the bridge refuses for good. */
export async function pullSession(
  session: string,
  { bridge, ingest, onError, sleep }: PullDeps,
  signal: AbortSignal,
): Promise<void> {
  const tries = { signal, failed: onError, ...(sleep ? { sleep } : {}) };
  let after = "";
  while (!signal.aborted) {
    const page = await again(
      async () =>
        await answerOf<BridgePage>(
          await bridge(),
          "POST",
          `${sessionPath(session)}/pull`,
          { after, wait: WAIT_S },
          { signal, needs: "delivery.pull" },
        ),
      tries,
    );
    if (!page) return;
    await again(() => ingest.take(page), tries);
    if (signal.aborted) return;
    after = page.cursor || after;
  }
}
