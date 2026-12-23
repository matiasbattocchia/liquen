/** `liquen start`, behind its front (front.ts). */
import { front } from "../front.ts";

await front(() => import("../start.ts"));
