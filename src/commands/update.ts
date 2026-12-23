/** `liquen update`, behind its front (front.ts). */
import { front } from "../front.ts";

await front(() => import("../update.ts"));
