/**
 * connect/whatsapp/release.ts — WhatsApp's bridge, open-bsp-whatsmeow: what tells it from
 * another (`bridge/kind.ts`), and the release of it this package runs. Run as a module
 * (`@liquen/liquen/whatsapp-bridge`), it fetches the binary and prints where it is kept.
 *
 * WhatsApp marks what it is given as forwarded, takes several contact cards in one message,
 * and shows a markdown link as it is typed.
 */

import type { BridgeKind } from "../bridge/kind.ts";
import { fetchBridge } from "../bridge/release.ts";
import { toWhatsApp } from "../flavor.ts";

export const KIND: BridgeKind = {
  service: "whatsapp",
  label: "WhatsApp",
  repo: "open-bsp-whatsmeow",
  folder: "whatsmeow",
  release: "v0.5.0",
  sums: {
    "linux-amd64": "86698868ad332ec71ce945d51e5f32bf42830591027fbb4c027cf5407b81f27f",
    "linux-arm64": "c04023a1f6c6c1b4c30378008135f858fe8077b823f989aaa55ae24989841c26",
    "darwin-amd64": "c447f95ac1889386788e6c075c9bf8c64a6cd6cd65f4120bb93484db5e6f75f9",
    "darwin-arm64": "a286f6d301d4dcbf7e83be13a80b28eaeaa3a6faec056f6bdc93e0769ff08fc3",
  },
  tokenEnv: "WA_BRIDGE_TOKEN",
  written: toWhatsApp,
  cardsTogether: true,
};

/** The command. */
export const run = (): Promise<void> => fetchBridge(KIND);

if (import.meta.main) await run();
