/** `liquen status`, behind its front (front.ts). */
import { front } from "../front.ts";

await front(() => import("../connect/status.ts"));
