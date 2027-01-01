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
  release: "v0.7.6",
  sums: {
    "linux-amd64": "2bd8370693e462bd4d4d4192033e761f26d344e808008e6c70e969fb94935b43",
    "linux-arm64": "c62a13c1b7c9ff660211a647b4704e0fa05066226519caf782382bb8f2c1b6d6",
    "darwin-amd64": "7216c7ee5ac430ef41eaee3bb4a8315a40c810f83fdd6d7f5b8aaadc8887ddf1",
    "darwin-arm64": "5a9eade7e10af93d7b4accce94f65a684fd49654720b618aed39391867df52c2",
  },
  tokenEnv: "WA_BRIDGE_TOKEN",
  written: toWhatsApp,
  cardsTogether: true,
};

/** The command. */
export const run = (): Promise<void> => fetchBridge(KIND);

if (import.meta.main) await run();
