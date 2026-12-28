/**
 * The first sign-in of an org, by each service's own command. The bearer its bridge takes is
 * made when the bridge first starts, and it is the sign-in that has it started. Here the
 * command is a process of its own, and the test is the rest of the org: main, which holds a
 * sign-in, and the connection's process, up only once the command waits for it.
 */

import { assertStringIncludes } from "@std/assert";
import { declareConnection, mainSocket } from "../../roster.ts";
import { openStore } from "../../store/mod.ts";
import { BRIDGES } from "../bridges.ts";
import { serveIngest, serveSocket } from "../serve.ts";
import { createSignIns } from "../signin.ts";
import { APP_KEY } from "../telegram/release.ts";
import { createTelegramSignIn } from "../telegram/signin.ts";
import { createWhatsappSignIn } from "../whatsapp/signin.ts";
import { bridgeSocket, childToken } from "./child.ts";
import { CAN, refusal } from "./testing.ts";

const REACHED = "a pairing was asked for on the bearer";

// a bridge with no release is one the org never starts
for (const kind of BRIDGES.filter((k) => k.release)) {
  Deno.test(`a first sign-in reaches ${kind.label}'s bridge on the bearer its first start made`, async () => {
    const root = await Deno.makeTempDir();
    await Deno.writeTextFile(`${root}/config.yaml`, "");
    const store = await openStore(root);
    const log = await store.log();
    const creds = await store.vault();
    await log.putAgents([{ agentId: "ana", mind: "mind@ana" }]);
    await creds.put({ key: APP_KEY, value: { api_id: "1", api_hash: "0" } });
    const signIns = createSignIns({
      root,
      creds,
      log,
      edge: { publicUrl: null, port: 8787 },
      declare: async (service, knobs) => void await declareConnection(log, service, knobs),
    }, { whatsapp: createWhatsappSignIn(), telegram: createTelegramSignIn() });
    const served = [
      await serveSocket(mainSocket(root), async (req) => {
        const refused = await signIns.open(await req.json()).then(() => "", (err) => err.message);
        return new Response(refused, { status: 409 });
      }),
    ];
    /** The connection's process, at its first start. */
    const start = async () => {
      const token = await childToken(kind, creds, true);
      served.push(
        await serveSocket(bridgeSocket(kind, `${root}/data`), (req) => {
          if (req.headers.get("authorization") !== `Bearer ${token}`) {
            return refusal(401, "unauthorized");
          }
          return new URL(req.url).pathname === "/capabilities"
            ? Response.json(CAN)
            : refusal(422, "phone_invalid", REACHED);
        }),
        await serveIngest(root, kind.service, () => new Response()),
      );
    };
    const command = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        new URL(`../${kind.service}/connect.ts`, import.meta.url).pathname,
        "ana",
        "--dir",
        root,
      ],
      stdin: "null",
      stdout: "null",
      stderr: "piped",
    }).spawn();
    try {
      let said = "";
      for await (const text of command.stderr.pipeThrough(new TextDecoderStream())) {
        said += text;
        if (served.length === 1 && said.includes("waiting up to")) await start();
      }
      await command.status;
      assertStringIncludes(said, REACHED);
    } finally {
      for (const server of served) await server.shutdown();
      await signIns.close();
      await creds.close();
      await log.close();
      await Deno.remove(root, { recursive: true });
    }
  });
}
