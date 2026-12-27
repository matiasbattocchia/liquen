/**
 * connect/telegram/run.ts — the telegram connection as one process (`bridge/run.ts`).
 */

import { runConnection } from "../bridge/run.ts";
import { SPEC } from "./config.ts";
import { KIND } from "./release.ts";

await runConnection(KIND, SPEC);
