/**
 * rebuilt.ts — a past step's request drawn again by the render that runs now (§5).
 *
 * The step keeps what it was asked under: the system and the tools are the kept request's
 * own, and the instructions that changed since its checkpoint are told from the `prefix` it
 * was read under. Its messages are drawn anew, from the rows its window held: the log read
 * through the session's policy and no further than the last event the step read, and beside
 * it what the log does not hold, as the request kept it (nu.ts `Drawn`). So with the code
 * that drew it and rows nothing touched since, what comes out is the request itself, and what
 * differs is what render, or a row, says differently now.
 */

import type { Drawn } from "./nu.ts";
import { pinnedCut } from "./compact.ts";
import { prefixesOf, render } from "./render.ts";
import { sessionAddress } from "./session.ts";
import type { Log, ReadQuery } from "./store/log.ts";
import type { MediaLoader } from "./store/media.ts";
import type { KeptRequest, Params } from "./store/requests.ts";
import type { PrefixEvent, Session } from "./types.ts";
import { beforePool, mediaFor, windowOf } from "./xi.ts";

/** `kept` drawn again. `log` is the session's own view of it (policy.ts `scoped`), `load`
 *  answers a file's bytes by uri. */
export async function rebuilt(
  log: Pick<Log, "read">,
  kept: KeptRequest,
  load?: MediaLoader,
): Promise<Params> {
  const from = kept.drawn as unknown as Drawn | undefined;
  if (kept.kind !== "think" || !from || !kept.agent_id) {
    throw new Error(`request ${kept.id} is no think: it is replayed as it was sent`);
  }
  const session: Session = {
    id: from.session,
    agentId: kept.agent_id,
    conversation: sessionAddress(kept.agent_id, from.session),
  };
  // ids are fixed-width, so nothing sorts between `through` and `through` + "0"
  const end = `${from.through ?? ""}0`;
  const then = {
    read: (q: ReadQuery = {}) =>
      log.read({ ...q, beforeId: q.beforeId !== undefined && q.beforeId < end ? q.beforeId : end }),
  };
  const events = (await windowOf(then, from.floor)).filter((e) => e.type !== "light");
  // the step wrote its prefix after what it read, when it had moved; else the last one stands
  const [next] = await log.read({
    types: ["prefix"],
    conversation: session.conversation,
    afterId: end,
    first: 1,
  }) as PrefixEvent[];
  const prefix = next?.payload?.turn_id === kept.turn_id ? next : prefixesOf(events).at(-1);
  if (!prefix) {
    throw new Error(`request ${kept.id}: the instructions it was read under were not logged`);
  }
  const { messages } = render({
    events,
    docs: [],
    prefix: prefix.parts[0].data.sections,
    session,
    now: from.now,
    zone: from.zone,
    ambient: from.ambient,
    media: await mediaFor(events, session, load, from.compactAt),
    unreadable: new Set(from.unreadable),
    before: await beforePool(then, events, session),
    roster: from.roster,
    connections: from.connections,
    offered: new Set(kept.params.tools?.flatMap((t) => "name" in t ? [t.name] : [])),
    compactAt: from.compactAt,
    cut: pinnedCut(events, session, from.compactAt, from.keepRecent),
  });
  return { ...kept.params, messages };
}
