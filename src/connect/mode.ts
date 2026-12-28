/**
 * connect/mode.ts — how an owned account is connected (§4).
 *
 *   full     every conversation is the agent's, to read and to send in, and the account's
 *            chat with itself is its owner's surface: the mind is mirrored there, and what
 *            the owner writes there steers
 *   self     that chat and nothing else (connect/self.ts)
 *   others   a full connection with the mirror off: nothing of the mind is written on the
 *            account, and nothing written on it steers. The chat with itself is a
 *            conversation like any other
 *
 * A sign-in names one or none (`--self`, `--others`, `--full`; the `connect` tool's `mode`).
 * With none an account stays as it was connected, and a new one is `full`, one connected again
 * after its removal among them. Every landing asks `modeFor` and writes the row with
 * `connectAs`, which is what says it from then on.
 */

import {
  type ConnectionRow,
  type Connections,
  type Mode,
  modeMarks,
  modeOf,
  MODES,
} from "../store/connections.ts";
import type { Sweeper } from "../store/sweep.ts";

/** The modes a service's accounts take. A service the mind is never mirrored on takes none,
 *  and an account is kept to its chat with itself where its bridge can hear that one alone. */
const TAKES: Record<string, readonly Mode[]> = {
  telegram: MODES,
  whatsapp: MODES,
  slack: ["full", "others"],
  microsoft: ["full", "others"],
};

/** The mode a door's flags ask for, and the arguments they leave. */
export function modeFlag(args: string[]): { mode?: Mode; args: string[] } {
  const asked = MODES.filter((m) => args.includes(`--${m}`));
  if (asked.length > 1) {
    throw new Error(`an account is connected one way: --${asked.join(" or --")}`);
  }
  return {
    ...(asked[0] ? { mode: asked[0] } : {}),
    args: args.filter((a) => !MODES.some((m) => a === `--${m}`)),
  };
}

/** Why a sign-in may not connect its account the way it asks, or undefined when it may. */
export function modeRefused(
  { service, agent, mode }: { service: string; agent?: string; mode?: Mode },
): Error | undefined {
  if (!mode) return undefined;
  if (!TAKES[service]?.includes(mode)) {
    const takers = Object.keys(TAKES).filter((s) => TAKES[s].includes(mode));
    return new Error(`${service} takes no \`${mode}\`: ${takers.join(", ")} do`);
  }
  if (!agent) {
    return new Error(
      `\`${mode}\` is how an owner's account is connected, and a shared one has none`,
    );
  }
  return undefined;
}

/** How a sign-in leaves its account: as it asks, else as the account's row says. One that was
 *  removed says nothing: the account comes in as a new one. */
export async function modeFor(
  store: Pick<Connections, "connection">,
  service: string,
  address: string | undefined,
  asked?: Mode,
): Promise<Mode> {
  if (asked) return asked;
  const row = address ? await store.connection(service, address) : null;
  return modeOf(row?.deletedAt ? null : row);
}

/** Write an account's row as its sign-in leaves it, and give up what waits on the account that
 *  it no longer takes that way (`Sweeper.abandon`): the mirror's copies once the mind is not
 *  mirrored there, and what goes anywhere else once it is kept to its chat with itself. */
export async function connectAs(
  store: Pick<Connections, "upsertConnections"> & Pick<Sweeper, "abandon">,
  row: ConnectionRow,
  mode: Mode,
): Promise<void> {
  await store.upsertConnections([{ ...row, extra: { ...row.extra, ...modeMarks(mode) } }]);
  await store.abandon(row.service, row.address, new Date().toISOString());
}

/** A mode as a grant's note and a door's line say it, after the account. */
export const modeWords = (mode?: Mode): string =>
  mode === "self"
    ? ", its chat with itself alone"
    : mode === "others"
    ? ", the mind not mirrored on it"
    : "";
