/**
 * connect/whatsapp/config.ts — the whatsapp connector's catalog (the config rules, §4):
 * its DEFAULT_s live here and nowhere else, used as argument defaults; the values heal
 * under `connections.whatsapp` (`config.yaml`, or the store) and are validated at boot.
 *
 * `bridgeUrl` says whose bridge it is (`bridge.ts`): null is the one liquen runs beside
 * the connection, a URL one someone else runs, on the secret they share in env,
 * WA_BRIDGE_TOKEN. The connection's process reads it at its start, since it decides
 * whether that process starts a bridge at all.
 *
 * Only what is whatsapp's lives here: the addresses of the bridge seam and the tenant the
 * bridge files this org's sessions under — the bridge is multi-tenant, so two orgs on one
 * bridge each name their own, and each names where ITS traffic lands. The pairing door
 * hands the bridge that address once (`webhook_url` on `POST /sessions`, kept with the
 * session), and everything the bridge dials for this org — batches, media, session events,
 * the RELATIVE signed media path (`store/media.ts`) — resolves against it. `ingestUrl` is
 * that address as the bridge reaches it; null derives it from this machine's edge, which
 * is right whenever the bridge shares the host. `historyDays` caps the history a pairing
 * asks the phone for (`connect/history.ts`).
 */

import type { ConnectorSpec, RoomKnobs } from "../../config.ts";
import { connectorConfig } from "../../org.ts";
import { ingestAddress, localBase } from "../../edge.ts";

export const DEFAULT_HISTORY_DAYS = 60;

export interface WhatsappConfig {
  /** null ⇒ the bridge liquen runs (`bridge.ts`) */
  bridgeUrl: string | null;
  /** null until `liquen connect whatsapp` declares it (the folder's name) */
  organizationId: string | null;
  /** null ⇒ `http://localhost:<edge.port>/whatsapp/ingest` — see `ingestUrlOf` */
  ingestUrl: string | null;
  historyDays: number;
}

/** Where the bridge reaches this org's ingest — what the pairing door registers with the
 *  session. The declared value verbatim, else this machine's edge: a bridge in a
 *  container, or on another host, is the case that declares one. */
export function ingestUrlOf(cfg: Pick<WhatsappConfig, "ingestUrl">, edgePort: number): string {
  return cfg.ingestUrl ?? ingestAddress(localBase(edgePort), "whatsapp");
}

const aString = (v: unknown): string | null =>
  typeof v === "string" && v ? null : "must be a non-empty string";
const aStringOrNull = (v: unknown): string | null => v === null ? null : aString(v);

export const SPEC: ConnectorSpec = {
  name: "whatsapp",
  doc: "whatsapp — the whatsmeow bridge's liquen side (ingest, dispatch, pairing)",
  start: ["connections.whatsapp.bridgeUrl"],
  entries: [
    {
      key: "bridgeUrl",
      value: null,
      doc:
        "the base URL of a whatsmeow bridge someone else runs, on WA_BRIDGE_TOKEN; null ⇒ liquen runs its own beside the connection, its store in data/whatsapp/",
      check: aStringOrNull,
    },
    {
      key: "organizationId",
      value: null,
      doc:
        "the tenant the bridge files this org's sessions under — orgs sharing one bridge each name their own; null ⇒ `liquen connect whatsapp` declares the folder's name",
      check: aStringOrNull,
    },
    {
      key: "ingestUrl",
      value: null,
      doc:
        "this org's ingest as the bridge reaches it — registered with the session at pairing; null ⇒ http://localhost:<edge.port>/whatsapp/ingest, right when the bridge shares the host",
      check: aStringOrNull,
    },
    {
      key: "historyDays",
      value: DEFAULT_HISTORY_DAYS,
      doc:
        "the most days of history a pairing asks the phone for, from where the listening stopped: kept and searchable, never news; its files are named and left on WhatsApp. 0 asks for none, nor does a number kept to its chat with itself",
      check: (v) =>
        Number.isInteger(v) && (v as number) >= 0 ? null : "must be a whole number, 0 or more",
    },
  ],
};

/** Read `connections.whatsapp` as the org's store holds it, the room knobs every connection
 *  resolves beside its own. */
export function whatsappConfig(root: string): Promise<WhatsappConfig & RoomKnobs> {
  return connectorConfig<WhatsappConfig>(root, SPEC);
}
