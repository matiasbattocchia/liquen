/**
 * run.ts — the whatsapp connection as ONE process: the whole bridge seam, one restart
 * unit. `liquen start` spawns this for `connections.whatsapp`; the bridge liquen runs
 * (when the org names none, `bridge.ts`), the ingest and the dispatch live and die
 * together — any of them dying takes the whole connection down and all come back
 * together. Half-alive (inbound flowing, outbound silently dead) is not a representable
 * state. The bridge starts first, so a door that waits for the ingest finds the bridge
 * answering too; what it posts before the ingest opens, the edge holds until it does
 * (edge.ts). SIGTERM stops every part the way main stops: no new work, drain what is in
 * flight, exit.
 *
 * The body runs under `entry` (§9): a boot that cannot go on is a REFUSAL — a port already
 * held, a config the file got wrong — and the person reading the supervisor's lines is owed
 * the sentence, not the frames. The listeners `entry` leaves behind outlive the boot, so a
 * rejection from the running halves reads the same way.
 */

import { runBridge } from "./bridge.ts";
import { runIngest } from "./ingest.ts";
import { runDispatch } from "./dispatch.ts";
import { exitOnStop } from "../stop.ts";
import { heartbeat } from "../health.ts";
import { entry } from "../../entry.ts";

await entry(async () =>
  exitOnStop([
    await runBridge(),
    await runIngest(),
    await runDispatch(),
    await heartbeat("whatsapp"),
  ])
);
