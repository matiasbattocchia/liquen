/** `liquen cli`, behind its front (front.ts). */
import { front } from "../front.ts";

await front(() => import("../cli.ts"));
