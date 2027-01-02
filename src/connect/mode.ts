/**
 * connect/mode.ts — how an account is connected (§4).
 *
 * An agent's own account:
 *
 *   full     every conversation is the agent's, to read and to send in, and the account's
 *            chat with itself is its owner's surface: the mind is mirrored there, and what
 *            the owner writes there steers
 *   self     that chat and nothing else (connect/self.ts)
 *   others   a full connection with the mirror off: nothing of the mind is written on the
 *            account, and nothing written on it steers. The chat with itself is a
 *            conversation like any other
 *
 * A shared one, where the platform says who writes (`MODED_SHARED`):
 *
 *   full     a member's DM steers their own agent, and the rest is the shared inbox
 *   self     the members' DMs and nothing else
 *   others   all of it is the shared inbox, a member's DM among the rest
 *
 * A sign-in names one or none (`--self`, `--others`, `--full`; the `connect` tool's `mode`).
 * With none an account stays as it was connected, and a new one is `full` when it is an
 * agent's and `others` when it is shared, one connected again after its removal among them.
 * Every landing asks `modeFor` and writes the row with `connectAs`, which is what says it from
 * then on. A shared account that mirrors shows each member's mind to whoever holds the
 * account, so the doors say that the number should be liquen's alone.
 */

import {
  type ConnectionRow,
  type Connections,
  type Mode,
  MODED_SHARED,
  modeMarks,
  modeOf,
  MODES,
} from "../store/connections.ts";
import type { Sweeper } from "../store/sweep.ts";

/** The modes a service's accounts take. A service the mind is never mirrored on takes none,
 *  and an account is kept to its mind surfaces where its lines come one chat at a time. */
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
  if (!agent && !MODED_SHARED.includes(service)) {
    return new Error(
      `a shared ${service} account takes no mode: one of ${MODED_SHARED.join(", ")} does`,
    );
  }
  return undefined;
}

/** How a sign-in leaves an account: as it asks, else as the account's row says. One that was
 *  removed says nothing, and nor does a shared one that becomes an agent's: the account comes
 *  in as a new one. */
export async function modeFor(
  store: Pick<Connections, "connection">,
  { service, agent, address }: { service: string; agent?: string; address?: string },
  asked?: Mode,
): Promise<Mode> {
  if (asked) return asked;
  const row = address ? await store.connection(service, address) : null;
  const stands = row && !row.deletedAt && (row.agentId || !agent);
  return modeOf(stands ? row : { service, ...(agent ? { agentId: agent } : {}) });
}

/** Write an account's row as its sign-in leaves it, and give up what waits on the account that
 *  it no longer takes that way (`Sweeper.abandon`): the mirror's copies once the mind is not
 *  mirrored there, and what goes anywhere else once it is kept to its mind surfaces. */
export async function connectAs(
  store: Pick<Connections, "upsertConnections"> & Pick<Sweeper, "abandon">,
  row: ConnectionRow,
  mode: Mode,
): Promise<void> {
  await store.upsertConnections([{ ...row, extra: { ...row.extra, ...modeMarks(mode) } }]);
  await store.abandon(row.service, row.address, new Date().toISOString());
}

/** A mode as a grant's note and a door's line say it, after the account: an `agent`'s, or a
 *  shared one. What an account is when nobody names a mode says nothing. */
export function modeWords(mode: Mode | undefined, agent: string | undefined): string {
  if (agent) {
    return mode === "self"
      ? ", its chat with itself alone"
      : mode === "others"
      ? ", the mind not mirrored on it"
      : "";
  }
  return mode === "self"
    ? ", its members' chats with it alone, each steering their own agent"
    : mode === "full"
    ? ", a member's chat with it steering their own agent"
    : "";
}
