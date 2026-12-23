/** The WhatsApp bridge fetched, for an image: behind its front (front.ts). */
import { front } from "../front.ts";

await front(() => import("../connect/whatsapp/release.ts"));
