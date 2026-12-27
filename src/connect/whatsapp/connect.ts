/**
 * connect/whatsapp/connect.ts — `liquen connect whatsapp`: the pairing door (§4).
 *
 * The sign-in is main's (`signin.ts`), asked for over its socket: what the pairing shows is
 * said here, the QR drawn, and the account that comes in is written by every bridge's
 * landing (`bridge/pairing.ts`). The code flow needs a number, which WhatsApp mints the code
 * for; the QR flow needs nothing, so the number's presence chooses.
 *
 * A code is short-lived: WhatsApp ends the pairing about 3 minutes after minting it, and the
 * same command asks for a fresh one.
 */

import { findRoot, orgFlag } from "../../config.ts";
import { entry } from "../../entry.ts";
import { bridgeConfig } from "../bridge/config.ts";
import { tenantOf } from "../bridge/pairing.ts";
import { requireIngest } from "../declare.ts";
import { signInHere, terminalUser } from "../door.ts";
import { helpFlag } from "../help.ts";
import { noSelfShared } from "../self.ts";
import { SPEC } from "./config.ts";

const USAGE = `usage: liquen connect whatsapp [agent] [--self] [--phone <digits>]
       liquen connect whatsapp --shared [--phone <digits>]

  Pair a WhatsApp number through the whatsmeow bridge; knobs: connections.whatsapp.

  [agent]           the roster member whose phone this is (default: your OS username)
  --self            keep the number to its chat with itself, where you steer the agent:
                    nothing else crosses either way, and no history is asked for; a
                    pairing without it gives the agent the whole number
  --shared          a shared number: owned by nobody, read by every agent
  --phone <digits>  the pairing-code flow for that number (international digits, no +);
                    without it, a QR code to scan from the phone
  --dir <org>       the org, when run from elsewhere`;

if (import.meta.main) {
  await entry(async () => {
    const qrcode = (await import("qrcode-terminal")).default;

    const org = orgFlag();
    helpFlag(org.args, USAGE);
    const root = findRoot(org);
    const flags = new Map<string, string>();
    const positional: string[] = [];
    let shared = false;
    let self = false;
    for (let i = 0; i < org.args.length; i++) {
      if (org.args[i] === "--shared") shared = true;
      else if (org.args[i] === "--self") self = true;
      else if (org.args[i].startsWith("--")) flags.set(org.args[i].slice(2), org.args[++i] ?? "");
      else positional.push(org.args[i]);
    }
    if (shared && positional.length > 0) {
      console.error("--shared pairs a number nobody owns: no agent to name");
      Deno.exit(2);
    }
    if (shared && self) {
      console.error(noSelfShared().message);
      Deno.exit(2);
    }
    const principal = shared ? undefined : positional[0] ?? terminalUser();
    const phone = flags.get("phone") || undefined;
    if (flags.has("phone") && !phone) {
      console.error("--phone needs the number (international digits, no `+`)");
      Deno.exit(2);
    }
    // the first door names the tenant after the folder and declares it; from then on the
    // file says, and a rename of the folder moves nothing on the bridge
    const organizationId = tenantOf(root, await bridgeConfig(root, SPEC));
    // declared, and up: the process runs liquen's own bridge, and is where a bridge posts to
    await requireIngest(root, SPEC, { organizationId });

    console.error(
      `Connecting WhatsApp as ${principal ? `agent "${principal}"` : "the org"}` +
        `${self ? ", its chat with itself alone" : ""} — ` +
        `${phone ? `pairing code for ${phone}` : "QR"}.\n`,
    );
    Deno.exit(
      await signInHere(
        root,
        {
          service: "whatsapp",
          ...(principal ? { agent: principal } : {}),
          ...(phone ? { pair: phone } : {}),
          ...(self ? { self } : {}),
        },
        {
          where: "Scan with the phone: WhatsApp → Settings → Linked devices → Link a device\n",
          qr: (code) => qrcode.generate(code, { small: true }, (q: string) => console.error(q)),
        },
      ),
    );
  });
}
