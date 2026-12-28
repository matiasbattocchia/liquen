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
  release: "v0.1.0",
  sums: {
    "linux-amd64": "4e881f8f58c778fe67e2be4d2c20ec046ee38ba4916640ee52b029800828f4e2",
    "linux-arm64": "d780aafd903a7b021cefe78dbcb706d07fe047b6a26c5d852087fe5a25a6c6c5",
    "darwin-amd64": "d0f29e4f9b6cc2f1ce8ce9ac2382a3fa90c20ec71198c9cf15a270e8d1d8aa29",
    "darwin-arm64": "38668dbfbec6f1348bb1ebb5dfc0bef4baf67a1cdd02aa8f1208a6360a64630f",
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
