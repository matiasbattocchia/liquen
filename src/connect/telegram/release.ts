/**
 * connect/telegram/release.ts — Telegram's bridge, open-bsp-gotd: what tells it from
 * another (`bridge/kind.ts`), and the release of it this package runs. Run as a module
 * (`@liquen/liquen/telegram-bridge`), it fetches the binary and prints where it is kept.
 *
 * The bridge signs in as an application Telegram issues, whose id and hash the org keeps in
 * the vault. Telegram takes one contact card a message, and mentions a public handle by
 * itself.
 */

import type { BridgeKind } from "../bridge/kind.ts";
import { fetchBridge } from "../bridge/release.ts";

/** The vault key of the application's credentials. */
export const APP_KEY = "telegram:app";

export const KIND: BridgeKind = {
  service: "telegram",
  label: "Telegram",
  repo: "open-bsp-gotd",
  folder: "gotd",
  release: "v0.2.1",
  sums: {
    "linux-amd64": "edbb39b80a0d2af38e9996590183b5b9a77c18a44f25ab748f68d283dc6ac8ef",
    "linux-arm64": "c4c681c43498ecaf19a6f1e96381c295985c0077a73c6d5876385e0288fed01a",
    "darwin-amd64": "074f4411013c85b2ac2758d7fb9aaabaca83c4d1c8f4b3a760e21526c75d1516",
    "darwin-arm64": "c2c3672104a7eeaee62704dc2f909cfea84e2bd3eaec40d8073ed9b5062f5e76",
  },
  tokenEnv: "TG_BRIDGE_TOKEN",
  env: async (creds) => {
    const app = (await creds.get(APP_KEY))?.value;
    if (!app?.api_id || !app.api_hash) {
      throw new Error(
        "no Telegram application in the vault yet: `liquen connect telegram app` at the " +
          "terminal adds it",
      );
    }
    return { TELEGRAM_APP_ID: app.api_id, TELEGRAM_APP_HASH: app.api_hash };
  },
  cardsTogether: false,
  handles: /^[A-Za-z][A-Za-z0-9_]{4,31}$/,
};

/** The command. */
export const run = (): Promise<void> => fetchBridge(KIND);

if (import.meta.main) await run();
