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
import { doorOf, follow, land, openPairing, type Pairing, tenantOf } from "../bridge/pairing.ts";
import { declared, requireIngest } from "../declare.ts";
import { terminalUser } from "../door.ts";
import { helpFlag } from "../help.ts";
import { noSelfShared } from "../self.ts";
import { SPEC } from "./config.ts";
import { APP_KEY, KIND } from "./release.ts";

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
       liquen connect telegram [agent] [--self] [--phone <number>]
       liquen connect telegram --shared [--phone <number>]

  Sign a Telegram account in through the gotd bridge; knobs: connections.telegram.

  app               store the application's api id and api hash (my.telegram.org →
                    API development tools); once per org, before any account
  [agent]           the roster member whose account this is (default: your OS username)
  --self            keep the account to its Saved Messages, where you steer the agent:
                    nothing else crosses either way, and no history is imported; a sign-in
                    without it gives the agent the whole account
  --shared          a shared account: owned by nobody, read by every agent
  --phone <number>  the code flow for that number (international, with or without +);
                    without it, a QR code to scan from the phone
  --dir <org>       the org, when run from elsewhere`;

if (import.meta.main) {
  await entry(async () => {
    const { openStore } = await import("../../store/mod.ts");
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
    /** TTY: a prompt; piped stdin: consumed line by line. */
    const lines = Deno.stdin.isTerminal()
      ? null
      : (await new Response(Deno.stdin.readable).text()).split("\n").map((l) => l.trim());
    const ask = (label: string): string => (lines ? lines.shift() : prompt(label)?.trim()) ?? "";

    const store = await openStore(root);
    const creds = await store.vault();
    const log = await store.log();
    try {
      if (positional[0] === "app") {
        console.error(
          "The application is made once at https://my.telegram.org → API development tools.\n",
        );
        await connectTelegramApp({ apiId: ask("api_id:"), apiHash: ask("api_hash:") }, creds);
        console.error(`✓ application stored: ${APP_KEY}`);
        // the bridge reads the application at its start, and one that refused for want of it
        // gets another go
        await declared(root, SPEC, {}, [SPEC.name]);
        return;
      }

      if (shared && positional.length > 0) {
        throw new Error("--shared signs in an account nobody owns: no agent to name");
      }
      if (shared && self) throw noSelfShared();
      const agent = shared ? undefined : positional[0] ?? terminalUser();
      const config = await readConfig(root);
      if (agent && !config.agents[agent]) {
        throw new Error(`no agent "${agent}" in ${root}: \`liquen agent ${agent}\` makes one`);
      }
      const phone = flags.get("phone") || undefined;
      if (flags.has("phone") && !phone) throw new Error("--phone needs the number");

      const door = await doorOf(KIND, SPEC, { root, creds, log, edge: config.edge });
      await runnable(KIND, door.cfg.bridgeUrl, creds);
      // declared, and up: the process runs liquen's own bridge, and is where a bridge posts to
      await requireIngest(root, SPEC, { organizationId: tenantOf(root, door.cfg) });

      const qrcode = (await import("qrcode-terminal")).default;
      console.error(
        `Connecting Telegram as ${agent ? `agent "${agent}"` : "the org"}` +
          `${self ? ", its chat with itself alone" : ""}: ` +
          `${phone ? `a code sent to ${phone}` : "QR"}.\n`,
      );
      const asked = { ...(agent ? { agent } : {}), self, ...(phone ? { phone } : {}) };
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
          const given = ask(
            step === "code" ? "The code Telegram sent:" : "Two-step verification password:",
          );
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
