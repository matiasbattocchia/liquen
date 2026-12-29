/**
 * connect/bridge/config.ts — the knobs of a bridged connection (the config rules, §4), the
 * same for every bridge: their defaults live here and nowhere else, each connector's
 * catalog names them for its service (`bridgeSpec`), and the values heal under
 * `connections.<service>` (`config.yaml`, or the store) and are validated at boot.
 *
 * `bridgeUrl` says whose bridge it is (`child.ts`): null is the one liquen runs beside the
 * connection, a URL one someone else runs. The connection's process reads it at its start,
 * since it decides whether that process starts a bridge at all.
 *
 * A bridge is multi-tenant, so two orgs on one bridge each name the tenant their sessions
 * are filed under, and each names where ITS traffic lands. The pairing hands the bridge
 * that address (`webhook_url`, kept with the session). `ingestUrl` is that address as the
 * bridge reaches it, and the base of the url each outbound file is fetched by; null derives
 * it from this machine's edge, which is right whenever the bridge shares the host. An org no
 * bridge can post to asks for its accounts' traffic instead (`delivery: pull`, `pull.ts`):
 * its files still leave by being fetched. `historyDays` caps the history a sign-in asks for
 * (`connect/history.ts`), and `bios` reads who a stranger is (`bio.ts`).
 */

import type { ConnectorSpec, RoomKnobs } from "../../config.ts";
import { connectorConfig } from "../../org.ts";
import { ingestAddress, localBase } from "../../edge.ts";
import type { BridgeKind } from "./kind.ts";

export const DEFAULT_HISTORY_DAYS = 60;
export const DEFAULT_BIOS = true;

export interface BridgeConfig {
  /** null ⇒ the bridge liquen runs (`child.ts`) */
  bridgeUrl: string | null;
  /** null until the sign-in door declares it (the folder's name) */
  organizationId: string | null;
  /** null ⇒ `http://localhost:<edge.port>/<service>/ingest` — see `ingestUrlOf` */
  ingestUrl: string | null;
  delivery: "push" | "pull";
  historyDays: number;
  bios: boolean;
}

/** This org's ingest as the bridge reaches it: the declared value verbatim, else this
 *  machine's edge. A bridge in a container, or on another host, is the case that declares
 *  one. */
export function ingestUrlOf(
  service: string,
  cfg: Pick<BridgeConfig, "ingestUrl">,
  edgePort: number,
): string {
  return cfg.ingestUrl ?? ingestAddress(localBase(edgePort), service);
}

const aStringOrNull = (v: unknown): string | null =>
  v === null || (typeof v === "string" && v) ? null : "must be a non-empty string";

/** The catalog of `kind`'s connection. */
export function bridgeSpec({ service, label, repo, tokenEnv }: BridgeKind): ConnectorSpec {
  return {
    name: service,
    doc: `${service} — the ${repo} bridge's liquen side (ingest, dispatch, pairing)`,
    start: [`connections.${service}.bridgeUrl`],
    entries: [
      {
        key: "bridgeUrl",
        value: null,
        doc:
          `the base URL of an ${repo} bridge someone else runs, on each agent's own key in the vault, else ${tokenEnv}; null ⇒ liquen runs its own beside the connection, its store in data/${service}/`,
        check: aStringOrNull,
      },
      {
        key: "organizationId",
        value: null,
        doc:
          `the tenant the bridge files this org's sessions under — orgs sharing one bridge each name their own; null ⇒ \`liquen connect ${service}\` declares the folder's name`,
        check: aStringOrNull,
      },
      {
        key: "ingestUrl",
        value: null,
        doc:
          `this org's ingest as the bridge reaches it, where it posts and fetches the files sent; null ⇒ http://localhost:<edge.port>/${service}/ingest, right when the bridge shares the host`,
        check: aStringOrNull,
      },
      {
        key: "delivery",
        value: "push",
        doc:
          "how an account's traffic comes: push, the bridge posts it to the ingest as it happens; pull, liquen asks the bridge for it, for an org the bridge cannot post to. Read at each sign-in and kept by the account until the next",
        check: (v) => v === "push" || v === "pull" ? null : `must be "push" or "pull"`,
      },
      {
        key: "historyDays",
        value: DEFAULT_HISTORY_DAYS,
        doc:
          `the most days of history a sign-in imports, from where the listening stopped: kept and searchable, never news; its files are named and left on ${label}. 0 imports none, nor does an account kept to its chat with itself`,
        check: (v) =>
          Number.isInteger(v) && (v as number) >= 0 ? null : "must be a whole number, 0 or more",
      },
      {
        key: "bios",
        value: DEFAULT_BIOS,
        doc:
          "read what a stranger wrote about themselves (their profile's about text) onto the first line they write in a direct chat or a private group",
        check: (v) => typeof v === "boolean" ? null : "must be true or false",
      },
    ],
  };
}

/** Read a bridged connection's knobs as the org's store holds them, the room knobs every
 *  connection resolves beside its own. */
export const bridgeConfig = (
  root: string,
  spec: ConnectorSpec,
): Promise<BridgeConfig & RoomKnobs> => connectorConfig<BridgeConfig>(root, spec);
