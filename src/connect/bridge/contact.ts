/**
 * connect/bridge/contact.ts — the address book of a bridged account, as a port (§9): every
 * leg, the same for every bridge.
 *
 * `write` is the `contact` tool's wire leg: a dispatch of type `contact`, which saves the
 * person in the account's own book or takes them out, and answers the name it carried — the
 * model's own, or the platform's word for the person when the model named nobody. `lookup`
 * is `search`'s: the entries the ACCOUNT named, the same ones `sender_saved` marks a message
 * with, so a person the account saved is findable before they have ever written. `profile`
 * is the send card's: who an address reaches, by the name they go by and what they wrote
 * about themselves, which is what the principal judges a first contact by.
 *
 * A call is bounded (`API_TIMEOUT_MS`) and unqueued, so the tool result IS the outcome and
 * the model is its own retry. That is affordable where a message's is not: the book is the
 * platform's, a save is idempotent, and one that never landed costs a second call. What the
 * log sees of the book is `sender_saved` on the person's next line.
 */

import type { ContactPort } from "../../xi.ts";
import { DispatchError, SignedOut } from "../errors.ts";
import { answerOf, sessionPath, Unsupported } from "./call.ts";
import type { Reach } from "./session.ts";

/** A person as the bridge answers them. */
export interface Person {
  address: string;
  on_platform: boolean;
  name?: string | null;
  username?: string | null;
  profile?: { about?: string } | null;
}

/** Who an address reaches on the platform; null for nobody. A run of digits the bridge
 *  knows nobody by is asked again as the phone number it may be. Throws `Unsupported` where
 *  the bridge tells of nobody. */
export async function personAt(
  reach: Reach,
  connection: string,
  address: string,
): Promise<Person | null> {
  const { bridge, session } = await reach(connection);
  try {
    const path = `${sessionPath(session)}/people/${encodeURIComponent(address)}`;
    const found = await answerOf<Person>(bridge, "GET", path, undefined, { needs: "people" });
    return found.on_platform ? found : null;
  } catch (err) {
    if (!(err instanceof DispatchError && err.code === 404) || err instanceof SignedOut) throw err;
    return /^\d{8,}$/.test(address) ? await personAt(reach, connection, `+${address}`) : null;
  }
}

/** The same, for a call that goes to them next: where the bridge tells of nobody, the address
 *  is them as written, and the call itself says whether it reaches anybody. */
export const reached: typeof personAt = (reach, connection, address) =>
  personAt(reach, connection, address).catch((err) => {
    if (err instanceof Unsupported) return { address, on_platform: true };
    throw err;
  });

/** Bind the port to the org's bridge, asked for on each call. */
export function bridgeContact(reach: Reach): ContactPort {
  return {
    write: async ({ connection, address, name, remove }) => {
      const { bridge, session } = await reach(connection);
      const who = await reached(reach, connection, address);
      const out = await answerOf<{ name?: string }>(
        bridge,
        "POST",
        `${sessionPath(session)}/dispatch`,
        {
          type: "contact",
          record: {
            organization_address: connection,
            conversation_address: who?.address ?? address,
          },
          contact: { name: name ?? "", remove: remove === true },
        },
      );
      return out.name ? { name: out.name } : {};
    },
    lookup: async ({ connection, query }) => {
      const { bridge, session } = await reach(connection);
      const { contacts } = await answerOf<{ contacts?: { address: string; name?: string }[] }>(
        bridge,
        "GET",
        `${sessionPath(session)}/contacts?q=${encodeURIComponent(query)}`,
      );
      // an entry with no name is not a book entry
      return (contacts ?? []).flatMap((c) => c.name ? [{ name: c.name, address: c.address }] : []);
    },
    profile: async ({ connection, address }) => {
      const who = await personAt(reach, connection, address);
      if (!who) return { exists: false };
      const about = who.profile?.about;
      return {
        exists: true,
        ...(who.name ? { name: who.name } : {}),
        ...(about ? { about } : {}),
      };
    },
  };
}
