/**
 * connect/whatsapp/signin.ts — a WhatsApp pairing as main holds it (connect/signin.ts): a
 * code.
 *
 * The person answers on the phone alone, so main says what the pairing shows (a code for a
 * number, else a QR that rotates) and follows it (`bridge/pairing.ts`). The pairing is noted
 * on the ticket, and a restart goes on from there.
 */

import type { Mode } from "../../store/connections.ts";
import type { SignInFlow, Word } from "../signin.ts";
import { follow, openPairing, type Pairing, PAIRING_TTL_MS, settle } from "../bridge/pairing.ts";
import { type DoorOptions, doorway } from "../bridge/signin.ts";
import { SPEC } from "./config.ts";
import { KIND } from "./release.ts";

/** How long a pairing code is good: WhatsApp ends its stream about 3 minutes after minting. */
export const PAIRING_CODE_MS = 3 * 60_000;

/** Where the person types a pairing code. */
export const PAIRING_WHERE = "On the phone: WhatsApp → Settings → Linked devices → Link a " +
  "device → Link with phone number instead, and type the code.";

/** What the person does with a pairing, if anything. */
export function pairingWord(p: Pairing, until: number): Word | undefined {
  if (p.pairing_code) return { code: p.pairing_code, where: PAIRING_WHERE, until };
  if (p.qr_code) return { qr: p.qr_code, until };
  return undefined;
}

export function createWhatsappSignIn(opts: DoorOptions = {}): SignInFlow {
  const { ready, door } = doorway(KIND, SPEC, opts);
  return {
    life: (ask) => ask.pair ? PAIRING_CODE_MS : PAIRING_TTL_MS,

    async prepare(_ask, ctx) {
      await ready(ctx);
      return {};
    },

    async run(t, ctx, gate, signal) {
      const at = await door(ctx, t.agentId);
      const { mode, pair, pending, opened = new Date().toISOString() } = t.extra as {
        mode?: Mode;
        pair?: string;
        pending?: string;
        opened?: string;
      };
      let pairing: Pairing;
      // how a noted one stands is what `follow` asks next
      if (pending) pairing = { pairing: pending, status: "pending" };
      else {
        pairing = await openPairing(at, {
          ...(t.agentId ? { agent: t.agentId } : {}),
          ...(mode ? { mode } : {}),
          ...(pair ? { phone: pair } : {}),
        });
        await gate.note(t.ticket, { pending: pairing.pairing, opened });
      }
      let shown = "";
      const show = async (p: Pairing) => {
        const word = pairingWord(p, t.deadline);
        if (!word || JSON.stringify(word) === shown) return;
        shown = JSON.stringify(word);
        await gate.say(t.ticket, word);
      };
      const paired = await follow(at, pairing, { show }, { signal, pollMs: opts.pollMs });
      await settle(at, paired, t, gate, opened);
    },
  };
}
