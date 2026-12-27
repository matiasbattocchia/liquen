/**
 * connect/telegram/config.ts — the telegram connector's catalog (the config rules, §4):
 * every bridge's (`bridge/config.ts`), under `connections.telegram`.
 */

import { bridgeSpec } from "../bridge/config.ts";
import { KIND } from "./release.ts";

export const SPEC = bridgeSpec(KIND);
