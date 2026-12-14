/** connect/whatsapp/testing.ts — test helpers for the bridge's clients. */

import type { Bridge } from "./bridge.ts";

/** A bridge at `base` on `token`, reached through `fetchApi`. */
export function bridgeAt(
  fetchApi: typeof fetch,
  base = "http://bridge.local",
  token = "tok",
): Bridge {
  return { base, token, fetch: fetchApi, where: base };
}
