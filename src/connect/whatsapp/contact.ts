/**
 * connect/whatsapp/contact.ts — the address book, whatsapp's port (§9): every leg.
 *
 * `write` is the `contact` tool's wire leg: one `POST /dispatch` of type `contact` at the
 * bridge, which writes the account's address book with the same app-state patch a linked
 * WhatsApp Web writes. The call answers once WhatsApp has the patch, with the name it
 * carried — the model's own, or the wire's word for the person when the model named
 * nobody.
 *
 * `lookup` is `search`'s: `GET /contacts/{address}?q=…`, which the bridge answers
 * out of whatsmeow's own contact store — the entries the ACCOUNT named, the same ones
 * `sender_saved` marks a message with. So a person the account saved is findable before
 * they have ever written, and the book stays where it is.
 *
 * `profile` is the send card's: `GET /profiles/{address}/{peer}`, which the bridge
 * answers by asking WhatsApp whether the number has an account, with a business's
 * verified name or the push name the session holds. It is what the principal judges a
 * first contact by: whose phone the number reaches.
 *
 * It is bounded (the bridge's own fetch, `bridge.ts`) and unqueued, so the tool result IS
 * the outcome and the model is its own retry. That is affordable where a message's is
 * not: the book is WhatsApp's, the patch is idempotent, and a save that never landed
 * costs a second call — so nothing outlives the call for the log to track. The book stays
 * WhatsApp's; what the log sees of it is `sender_saved` on the person's next line, which
 * renders `contact="…"` where it read `external="…"` before.
 *
 * The bridge's error contract is the dispatch's: 4xx permanent, 5xx transient. Either is
 * the tool's failure here — an errored `tool_result` the model reads and re-decides.
 */

import type { ContactPort } from "../../xi.ts";
import { httpError } from "../errors.ts";
import type { Bridge } from "./bridge.ts";

/** Bind the port to a bridge: `bridge` answers the org's as it stands, asked on each
 *  call. */
export function whatsappContact(bridge: () => Promise<Bridge>): ContactPort {
  const call = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const { base, token, fetch } = await bridge();
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    return await fetch(`${base}${path}`, { ...init, headers });
  };
  return {
    write: async ({ connection, address, name, remove }) => {
      const res = await call("/dispatch", {
        method: "POST",
        body: JSON.stringify({
          type: "contact",
          record: { organization_address: connection, conversation_address: address },
          contact: { name: name ?? "", remove: remove === true },
        }),
      });
      if (!res.ok) throw await httpError(res);
      const out = await res.json() as { name?: string };
      return out.name ? { name: out.name } : {};
    },
    lookup: async ({ connection, query }) => {
      const res = await call(
        `/contacts/${encodeURIComponent(connection)}?q=${encodeURIComponent(query)}`,
      );
      if (!res.ok) throw await httpError(res);
      const out = await res.json() as {
        contacts?: { address: string; extra?: { name?: string } }[];
      };
      // the wire's entry shape is the webhook's; an entry with no name is not a book entry
      return (out.contacts ?? []).flatMap((c) =>
        c.extra?.name ? [{ name: c.extra.name, address: c.address }] : []
      );
    },
    profile: async ({ connection, address }) => {
      const res = await call(
        `/profiles/${encodeURIComponent(connection)}/${encodeURIComponent(address)}`,
      );
      if (!res.ok) throw await httpError(res);
      const out = await res.json() as { on_whatsapp?: boolean; name?: string };
      return { exists: out.on_whatsapp === true, ...(out.name ? { name: out.name } : {}) };
    },
  };
}
