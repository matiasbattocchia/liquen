/** `liquen connect`, behind its front (front.ts). */
import { front } from "../front.ts";

await front(() => import("../connect/connect.ts"));
