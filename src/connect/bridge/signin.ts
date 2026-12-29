/**
 * connect/bridge/signin.ts — what every bridge's sign-in has in common as main holds it
 * (connect/signin.ts), whichever way its person answers: a code said to them (WhatsApp) or a
 * page they type into (Telegram).
 *
 * The service is declared, with its process up, before a pairing starts: the process runs
 * liquen's own bridge, and is where a bridge posts to. An org's first sign-in declares it,
 * naming the bridge's tenant after the org's folder.
 */

import type { ConnectorSpec } from "../../config.ts";
import { readConfig } from "../../org.ts";
import { waitIngest } from "../declare.ts";
import type { FlowCtx } from "../signin.ts";
import { runnable } from "./child.ts";
import { bridgeConfig } from "./config.ts";
import type { BridgeKind } from "./kind.ts";
import { type Door, doorOf, tenantOf } from "./pairing.ts";

/** How a flow reaches its org's bridge; a test hands its own. */
export interface DoorOptions {
  ready?: (ctx: FlowCtx) => Promise<void>;
  door?: (ctx: FlowCtx, agentId: string | undefined) => Promise<Door>;
  pollMs?: number;
}

/** A flow's first step and the door it goes through, for one bridge. */
export function doorway(
  kind: BridgeKind,
  spec: ConnectorSpec,
  opts: DoorOptions,
): Required<Pick<DoorOptions, "ready" | "door">> {
  return {
    ready: opts.ready ?? (async (ctx) => {
      const cfg = await bridgeConfig(ctx.root, spec);
      await runnable(kind, cfg.bridgeUrl, ctx.creds);
      if (!(kind.service in (await readConfig(ctx.root)).connections)) {
        await ctx.declare(kind.service, { organizationId: tenantOf(ctx.root, cfg) });
      }
      await waitIngest(ctx.root, kind.service);
    }),
    door: opts.door ?? ((ctx, agentId) => doorOf(kind, spec, ctx, agentId)),
  };
}
