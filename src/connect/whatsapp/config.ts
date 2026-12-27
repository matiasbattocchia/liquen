/**
 * connect/whatsapp/config.ts — the whatsapp connector's catalog (the config rules, §4):
 * every bridge's (`bridge/config.ts`), under `connections.whatsapp`.
 */

import { bridgeSpec } from "../bridge/config.ts";
import { KIND } from "./release.ts";

export const SPEC = bridgeSpec(KIND);
