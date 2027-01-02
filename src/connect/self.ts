/**
 * connect/self.ts — an account connected to steer from alone (§4), the mode `self` of
 * `connect/mode.ts`.
 *
 * `liquen connect <service> --self` marks an account's row `extra.self_only`: on an owned one
 * its owner steers the agent from the account's chat with itself, on a shared one each member
 * steers their own from their DM with it, and nothing else on the account is anybody's. The
 * log's frontier gate refuses a line on such an account anywhere else. An ingest publishes
 * through `keptToSelf`, which leaves those lines out before the gate is asked, by the same
 * rows: the account's mark, and the `aliases` view's rows whose principal is the agent itself.
 * So what the wire says elsewhere on the account lands nowhere, and an ingest that tries a
 * refused publish again never meets a refusal it would try for ever. Such an account imports
 * no history.
 */

import { type AliasRow, type Connections, exempt, selfOnly } from "../store/connections.ts";
import type { Draft } from "../types.ts";

type Store = Pick<Connections, "connection" | "aliases">;

/** The drafts the gate takes, by the account each is on. */
export async function onSelf<D extends Draft>(drafts: D[], store: Store): Promise<D[]> {
  const only = new Map<string, boolean>();
  let surfaces: AliasRow[] | undefined;
  const kept: D[] = [];
  for (const d of drafts) {
    const { service, connection_address: address, conversation } = d.envelope;
    const key = `${service}\n${address}`;
    if (service !== "local" && !only.has(key)) {
      only.set(key, selfOnly(await store.connection(service, address)));
    }
    if (!only.get(key) || exempt(d)) {
      kept.push(d);
      continue;
    }
    surfaces ??= await store.aliases();
    const faced = surfaces.some((a) =>
      a.service === service && a.connection === address &&
      a.conversation === conversation.address && a.principal === a.agentId
    );
    if (faced) kept.push(d);
  }
  return kept;
}

/** `publish`, taking only the drafts the gate takes. A single draft left out answers null,
 *  a batch the drafts that landed. */
// deno-lint-ignore no-explicit-any
export function keptToSelf<P extends (one: any, ...rest: any[]) => Promise<unknown>>(
  publish: P,
  store: Store,
): P {
  return (async (one: Draft | Draft[], ...rest: unknown[]) => {
    const drafts = Array.isArray(one) ? one : [one];
    const kept = await onSelf(drafts, store);
    if (kept.length === drafts.length) return publish(one, ...rest);
    if (!Array.isArray(one)) return null;
    return kept.length ? publish(kept, ...rest) : [];
  }) as unknown as P;
}
