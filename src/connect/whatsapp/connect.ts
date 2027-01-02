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
import { modeFlag, modeRefused, modeWords } from "../mode.ts";
import type { SignInAsk } from "../signin.ts";
import { SPEC } from "./config.ts";

const USAGE = `usage: liquen connect whatsapp [agent] [--self | --others | --full]
                               [--phone <digits>]
       liquen connect whatsapp --shared [--self | --others | --full] [--phone <digits>]

  Pair a WhatsApp number through the whatsmeow bridge; knobs: connections.whatsapp.

  [agent]           the roster member whose phone this is (default: your OS username)
  --full            every chat is the agent's to read and to send in, and your chat with
                    yourself mirrors its mind and steers it: how a new number is connected
  --self            that chat alone: nothing else crosses either way, and no history is
                    asked for
  --others          as --full, with the mirror off: nothing of the agent's mind is written
                    on the number, and nothing you write there steers it. Nothing else
                    differs. With none of the three, a number paired again stays as it was
  --shared          a shared number: owned by nobody, read by every agent
  --phone <digits>  the pairing-code flow for that number (international digits, no +);
                    without it, a QR code to scan from the phone
  --dir <org>       the org, when run from elsewhere

  A shared number takes the three as well. A member is known there by the phone on their
  roster entry, or by the number they connected:

  --others          every chat is every agent's to read and to send in, a member's among
                    them: how a new shared number is connected
  --full            a member's chat with the number mirrors their own agent's mind and steers
                    it, and the rest is every agent's
  --self            the members' chats alone: nobody else's lands, and no history is asked for

  With --full and --self the number should be liquen's alone: whoever else holds the phone
  reads every chat the members steer from. No group steers an agent.`;

if (import.meta.main) {
  await entry(async () => {
    const qrcode = (await import("qrcode-terminal")).default;

    const org = orgFlag();
    helpFlag(org.args, USAGE);
    const root = findRoot(org);
    const flags = new Map<string, string>();
    const positional: string[] = [];
    let shared = false;
    const { mode, args } = modeFlag(org.args);
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--shared") shared = true;
      else if (args[i].startsWith("--")) flags.set(args[i].slice(2), args[++i] ?? "");
      else positional.push(args[i]);
    }
    if (shared && positional.length > 0) {
      console.error("--shared pairs a number nobody owns: no agent to name");
      Deno.exit(2);
    }
    const principal = shared ? undefined : positional[0] ?? terminalUser();
    const ask: SignInAsk = {
      service: "whatsapp",
      ...(principal ? { agent: principal } : {}),
      ...(mode ? { mode } : {}),
    };
    const refused = modeRefused(ask);
    if (refused) throw refused;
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
        `${modeWords(mode, principal)} — ` +
        `${phone ? `pairing code for ${phone}` : "QR"}.\n`,
    );
    Deno.exit(
      await signInHere(
        root,
        { ...ask, ...(phone ? { pair: phone } : {}) },
        {
          where: "Scan with the phone: WhatsApp → Settings → Linked devices → Link a device\n",
          qr: (code) => qrcode.generate(code, { small: true }, (q: string) => console.error(q)),
        },
      ),
    );
  });
}
