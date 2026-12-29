/**
 * connect/remove.ts — `liquen connect --remove <service>:<address>`: a grant taken back (§4).
 *
 * The target is what `liquen status` prints: a connection as `<service>:<address>`, or a
 * service's vault key no live connection authenticates with (a token grant, which has no
 * row; an app registration a door keeps for the next grant). Four
 * records answer for a connection, and each is undone in its own terms:
 *
 *   the row      soft-deleted: the publish gate closes, and the history it already ingested
 *                keeps its identity and its readers.
 *   its sends    what waits to go out through it fails for good (`abandon`), so nothing is
 *                there for the day the same account signs in again.
 *   the secret   deleted from the vault — unless another live connection authenticates
 *                with the same one, which keeps it.
 *   the scope    `connections.<service>` is disabled once the service has no live
 *                connection left, so the run stops its process; its knobs stay for the
 *                day it is enabled again.
 *
 * The platform's side is ended where the connector can end it (`end`, before the secret
 * goes: a bridge's session, WhatsApp's or Telegram's). Elsewhere it stays as it is: the app
 * install and the OAuth grant are the platform's to revoke, and the last line says where.
 */

import { readConfig } from "../org.ts";
import { disableConnection } from "../roster.ts";
import type { ConnectionRow, Connections } from "../store/connections.ts";
import type { Credentials } from "../store/credentials.ts";
import type { Log } from "../store/log.ts";
import type { Sweeper } from "../store/sweep.ts";
import { endSession } from "./bridge/session.ts";

/** Where each service's side of a grant is revoked, as its owner finds it. */
const REVOKE_AT: Record<string, string> = {
  slack: "in the workspace's installed apps (Settings → Manage apps)",
  google: "in the account's third-party access (myaccount.google.com/connections)",
  microsoft: "in the account's app permissions (myapps.microsoft.com for a work account, " +
    "account.microsoft.com/privacy/app-access for a personal one)",
  whatsapp: "in the phone's linked devices (WhatsApp → Linked devices)",
  telegram: "in the account's devices (Telegram → Settings → Devices)",
  github: "in the installed GitHub Apps of the org or account, and a member's leg in " +
    "github.com/settings/apps/authorizations",
  mercadopago: "by renewing the application's Access Token on its Credentials page " +
    "(mercadopago.com.ar/developers/panel/app)",
};

export interface RemoveDeps {
  store: Pick<Connections, "connections" | "deleteConnections"> & Pick<Sweeper, "abandon">;
  creds: Pick<Credentials, "list" | "delete">;
  /** Disable `connections.<service>`, its knobs kept; whether it was enabled. */
  disable: (service: string) => Promise<boolean>;
  /** The services a door grants under (`available`). A vault key outside them is the
   *  harness's own — the media signing key — and no target. */
  services: string[];
  /** End the platform's side of a grant, where its connector can, while the secret still
   *  stands: answers what was done in a sentence, nothing where the connector cannot, and
   *  throws when it tried and failed. */
  end?: (row: ConnectionRow) => Promise<string | undefined>;
}

/** `removeConnection` in an org: its store, and its bridges, where an account's session is
 *  ended. The caller pokes the running org (`reload.ts`): its processes read the vault on
 *  every use, and a connection disabled is one it stops. */
export async function takeBack(
  { root, log, creds }: { root: string; log: Log; creds: Credentials },
  target: string,
  services: string[] = [],
): Promise<string[]> {
  return await removeConnection(target, {
    store: log,
    creds,
    disable: (service) => disableConnection(log, service),
    services,
    end: async (row) => {
      const { BRIDGES, reachBridges } = await import("./bridges.ts");
      const kind = BRIDGES.find((k) => k.service === row.service);
      if (!kind) return undefined;
      const { connections } = await readConfig(root);
      const reach = reachBridges(`${root}/data`, creds, log, (s) => connections[s]?.bridgeUrl);
      const { bridge, session } = await reach[kind.service](row.address);
      await endSession(bridge, session);
      return `its session on ${kind.label} is ended: the account's devices no longer list it`;
    },
  });
}

/** Undo one grant and say what was undone, a line per record. Throws, touching nothing,
 *  when the target names neither a live connection nor a free-standing vault key. */
export async function removeConnection(target: string, deps: RemoveDeps): Promise<string[]> {
  const live = await deps.store.connections();
  const said: string[] = [];
  const row = live.find((r) => `${r.service}:${r.address}` === target);
  if (row) {
    const key = row.credentialKey;
    const sharer = key && live.find((r) => r !== row && r.credentialKey === key);
    const where = REVOKE_AT[row.service] ?? "there";
    // a secret another connection uses is a grant still held: its platform side stays
    let platform: string | undefined;
    if (!sharer && deps.end) {
      try {
        platform = await deps.end(row);
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        platform = `${row.service} could not be reached to end it (${why}) — revoke it ${where}`;
      }
    }
    await deps.store.deleteConnections([{ service: row.service, address: row.address }]);
    said.push(`${target} removed — nothing new enters through it; what it brought in stays`);
    const dropped = await deps.store.abandon(row.service, row.address, new Date().toISOString());
    if (dropped > 0) {
      said.push(`${dropped} sends still waiting on it will not go out, now or at a sign-in`);
    }
    if (sharer) {
      said.push(`its secret ${key} stays — ${sharer.service}:${sharer.address} uses it too`);
    } else if (key && await deps.creds.delete(key)) {
      said.push(`its secret ${key} is out of the vault`);
    }
    if (!live.some((r) => r !== row && r.service === row.service)) {
      if (await deps.disable(row.service)) {
        said.push(
          `no ${row.service} connection is left: connections.${row.service} is disabled, ` +
            "its knobs kept",
        );
      }
    }
    said.push(
      platform ?? `${row.service} itself still holds the grant — revoke it ${where} to end it`,
    );
    return said;
  }
  const owner = live.find((r) => r.credentialKey === target);
  if (owner) {
    throw new Error(
      `${target} is the secret of ${owner.service}:${owner.address} — remove the connection`,
    );
  }
  const grant = (key: string) =>
    deps.services.some((s) => key.startsWith(`${s}:`)) &&
    !live.some((r) => r.credentialKey === key);
  if (grant(target) && await deps.creds.delete(target)) return [`${target} is out of the vault`];
  const vault = (await deps.creds.list("")).map((r) => r.key).filter(grant);
  const removable = [...live.map((r) => `${r.service}:${r.address}`), ...vault];
  throw new Error(
    `no connection or grant "${target}" — removable: ${removable.join(" · ") || "(none)"}`,
  );
}
