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
  release: "v0.2.1",
  sums: {
    "linux-amd64": "6e65191c70eee82f180c14109eb5a989ce0acd0a3e0da484c061974a3edfeafe",
    "linux-arm64": "49fafb27dd4805a9d582f1cb4f372cb468ba91242182458684ed687800f403f1",
    "darwin-amd64": "67af08c48c38c1e267e1c412c3d8a31900c80f4526baed993c4f73ce9f7ab62c",
    "darwin-arm64": "73760f47ec2c7caa022172aa327b1d20f4d187d16f9470c45fe41f34e510ad89",
  },
  tokenEnv: "WA_BRIDGE_TOKEN",
  written: toWhatsApp,
  cardsTogether: true,
};

/** The command. */
export const run = (): Promise<void> => fetchBridge(KIND);

if (import.meta.main) await run();
