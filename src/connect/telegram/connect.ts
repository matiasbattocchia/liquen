/**
 * connect/telegram/connect.ts — `liquen connect telegram`: the sign-in door (§4).
 *
 * Two doors. `app` stores the application Telegram issued at my.telegram.org, its api id
 * and hash, under `telegram:app`: the bridge liquen runs signs every account in as that
 * application, and reads it once, at its start.
 *
 * The other signs an account in at this terminal: a QR code to scan from the phone, or with
 * `--phone` the code Telegram sends that number, and the two-step password when the account
 * has one. It goes through the pairing itself (`bridge/pairing.ts`), since the person types
 * what Telegram asks for here, and writes the account by every bridge's landing.
 */

import { findRoot, orgFlag } from "../../config.ts";
import { entry } from "../../entry.ts";
import { readConfig } from "../../org.ts";
import type { Credentials } from "../../store/credentials.ts";
import { runnable } from "../bridge/child.ts";
import { bridgeConfig } from "../bridge/config.ts";
import { doorOf, follow, land, openPairing, type Pairing, tenantOf } from "../bridge/pairing.ts";
import { declared, requireIngest } from "../declare.ts";
import { terminalUser } from "../door.ts";
import { helpFlag } from "../help.ts";
import { modeFlag, modeRefused, modeWords } from "../mode.ts";
import { SPEC } from "./config.ts";
import { APP_KEY, KIND } from "./release.ts";
import { promptSecret } from "../paste.ts";

/** Store the application's credentials. */
export async function connectTelegramApp(
  app: { apiId: string; apiHash: string },
  creds: Pick<Credentials, "put">,
): Promise<void> {
  if (!/^\d+$/.test(app.apiId) || !app.apiHash) {
    throw new Error("an api id (digits) and its api hash, both from my.telegram.org");
  }
  await creds.put({ key: APP_KEY, value: { api_id: app.apiId, api_hash: app.apiHash } });
}

const USAGE = `usage: liquen connect telegram app
       liquen connect telegram [agent] [--self | --others | --full] [--phone <number>]
       liquen connect telegram --shared [--self | --others | --full] [--phone <number>]

  Sign a Telegram account in through the gotd bridge; knobs: connections.telegram.

  app               store the application's api id and api hash (my.telegram.org →
                    API development tools); once per org, before any account
  [agent]           the roster member whose account this is (default: your OS username)
  --full            every chat is the agent's to read and to send in, and your Saved
                    Messages mirror its mind and steer it: how a new account is connected
  --self            that chat alone: nothing else crosses either way, and no history is
                    imported
  --others          as --full, with the mirror off: nothing of the agent's mind is written
                    on the account, and nothing you write there steers it. Nothing else
                    differs. With none of the three, an account signed in again stays as
                    it was
  --shared          a shared account: owned by nobody, read by every agent
  --phone <number>  the code flow for that number (international, with or without +);
                    without it, a QR code to scan from the phone
  --dir <org>       the org, when run from elsewhere

  A shared account takes the three as well. A member is known there by the phone on their
  roster entry, where Telegram shows it, or by the account they connected:

  --others          every chat is every agent's to read and to send in, a member's among
                    them: how a new shared account is connected
  --full            a member's chat with the account mirrors their own agent's mind and
                    steers it, and the rest is every agent's
  --self            the members' chats alone: nobody else's lands, and no history is imported

  With --full and --self the account should be liquen's alone: whoever else signs in to it
  reads every chat the members steer from. No group steers an agent.`;

if (import.meta.main) {
  await entry(async () => {
    const { openStore } = await import("../../store/mod.ts");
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
    /** TTY: a prompt; piped stdin: consumed line by line. */
    const lines = Deno.stdin.isTerminal()
      ? null
      : (await new Response(Deno.stdin.readable).text()).split("\n").map((l) => l.trim());
    const ask = (label: string, by: (label: string) => string | null = prompt): string =>
      (lines ? lines.shift() : by(label)?.trim()) ?? "";

    const store = await openStore(root);
    const creds = await store.vault();
    const log = await store.log();
    try {
      if (positional[0] === "app") {
        console.error(
          "The application is made once at https://my.telegram.org → API development tools.\n",
        );
        await connectTelegramApp(
          { apiId: ask("api_id:"), apiHash: ask("api_hash:", promptSecret) },
          creds,
        );
        console.error(`✓ application stored: ${APP_KEY}`);
        // the bridge reads the application at its start, and one that refused for want of it
        // gets another go
        await declared(root, SPEC, {}, [SPEC.name]);
        return;
      }

      if (shared && positional.length > 0) {
        throw new Error("--shared signs in an account nobody owns: no agent to name");
      }
      const agent = shared ? undefined : positional[0] ?? terminalUser();
      const how = { ...(agent ? { agent } : {}), ...(mode ? { mode } : {}) };
      const refused = modeRefused({ service: "telegram", ...how });
      if (refused) throw refused;
      const config = await readConfig(root);
      if (agent && !config.agents[agent]) {
        throw new Error(`no agent "${agent}" in ${root}: \`liquen agent ${agent}\` makes one`);
      }
      const phone = flags.get("phone") || undefined;
      if (flags.has("phone") && !phone) throw new Error("--phone needs the number");

      const cfg = await bridgeConfig(root, SPEC);
      await runnable(KIND, cfg.bridgeUrl, creds);
      // declared, and up: the process runs liquen's own bridge, and is where a bridge posts to
      await requireIngest(root, SPEC, { organizationId: tenantOf(root, cfg) });
      // only then its door: the bearer liquen's own bridge takes is made at its first start
      const door = await doorOf(KIND, SPEC, { root, creds, log, edge: config.edge }, agent);

      const qrcode = (await import("qrcode-terminal")).default;
      console.error(
        `Connecting Telegram as ${agent ? `agent "${agent}"` : "the org"}` +
          `${modeWords(mode, agent)}: ` +
          `${phone ? `a code sent to ${phone}` : "QR"}.\n`,
      );
      const asked = { ...how, ...(phone ? { phone } : {}) };
      const opened = new Date().toISOString();
      let shown: string | undefined;
      const paired = await follow(door, await openPairing(door, asked), {
        show: ({ qr_code: qr }: Pairing) => {
          if (!qr || qr === shown) return;
          shown = qr;
          console.error(
            "Scan with the phone: Telegram → Settings → Devices → Link Desktop Device\n",
          );
          qrcode.generate(qr, { small: true }, (q: string) => console.error(q));
        },
        give: (step, wrong) => {
          if (wrong) console.error(`That ${step} was wrong: try again.`);
          const given = step === "code"
            ? ask("The code Telegram sent:")
            : ask("Two-step verification password:", promptSecret);
          if (!given) throw new Error(`no ${step} was given`);
          return Promise.resolve(given);
        },
      });
      const who = await land(door, paired, asked, opened);
      console.error(`\n✓ signed in: ${who} → ${agent ?? "the org"}`);
      console.error(
        "  (`liquen status` shows the map; the session shows under Telegram → Settings → " +
          "Devices, where it is ended)",
      );
    } finally {
      await log.close();
      await creds.close();
    }
  });
}
