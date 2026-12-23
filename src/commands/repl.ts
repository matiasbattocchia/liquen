/** `liquen repl`, behind its front (front.ts). */
import { front } from "../front.ts";

await front(() => import("../repl.ts"));
