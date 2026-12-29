/**
 * connect/bridges.ts — the services that come through a bridge (`bridge/`), and how a
 * process outside their connections reaches each: main for its ports, and a removal.
 */

import type { Credentials } from "../store/credentials.ts";
import type { Connections } from "../store/connections.ts";
import { bridgeReach } from "./bridge/child.ts";
import type { BridgeKind } from "./bridge/kind.ts";
import { type Reach, reachOf } from "./bridge/session.ts";
import { KIND as TELEGRAM } from "./telegram/release.ts";
import { KIND as WHATSAPP } from "./whatsapp/release.ts";

export const BRIDGES: readonly BridgeKind[] = [WHATSAPP, TELEGRAM];

/** Each bridged service's accounts, through the org's bridge as `bridgeUrl` answers it at
 *  each call: the one liquen runs until a URL names another. `dir` is the org's data
 *  folder. */
export function reachBridges(
  dir: string,
  creds: Pick<Credentials, "get" | "put">,
  store: Pick<Connections, "connection">,
  bridgeUrl: (service: string) => unknown,
): Record<BridgeKind["service"], Reach> {
  const reach = (kind: BridgeKind): Reach => {
    const at = bridgeReach(kind, dir, creds);
    return reachOf(kind.service, (agentId) => {
      const url = bridgeUrl(kind.service);
      return at(typeof url === "string" ? url : null, agentId);
    }, store);
  };
  return { whatsapp: reach(WHATSAPP), telegram: reach(TELEGRAM) };
}
