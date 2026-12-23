/** `liquen stop`, behind its front (front.ts). */
import { front } from "../front.ts";

await front(() => import("../stop.ts"));
