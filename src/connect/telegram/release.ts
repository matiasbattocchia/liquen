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
  release: "v0.5.0",
  sums: {
    "linux-amd64": "55a54adb1e7f4d7010dab584a36e8ff054aa6825e2c0e4dddbe6c25b06eda999",
    "linux-arm64": "b3f3dbc4822ebfe99e29b20b37b2821796950ae7d86840372296306dce5e71a4",
    "darwin-amd64": "006235e13f46e8b38e1f054e2bbb9607e9758fe097c118c0646168bf4705d0e4",
    "darwin-arm64": "86a910792ad122c8a3dcab1a3e880f960ac31bdffa93f97bf468d9f299345dac",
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
