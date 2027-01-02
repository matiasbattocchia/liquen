/**
 * store/roster.ts — who steers whom, derived (§4).
 *
 * The registry says who is in the org; the connections map says whose each account is and
 * where its mind surfaces are (`extra.mirrors`). Between them, nothing else is written
 * down: an agent speaks through the connections it owns and, unless its `reach` is `own`,
 * through every shared account, and its one principal is itself, a person's agent being that
 * person's, unless the entry declares who steers.
 *
 * The derivation is two VIEWS over `agents` and `connections` — `principals`, `aliases` —
 * so the visibility law (`policy.ts`) reads them as relations, the way the RLS `USING`
 * expression joins them on Postgres. The handle rule the views need (`digits`) is the
 * function below, bound into the engine.
 */

import type { DatabaseSync } from "node:sqlite";
import { type AgentRow, reachesOrg, runsSql } from "./agents.ts";
import {
  type ConnectionRow,
  MODED_SHARED,
  OPEN_NETWORKS,
  selfOnly,
  UNMIRRORED,
} from "./connections.ts";

/** A phone as the wire spells it: digits only. A declared handle may carry `+`, spaces or
 *  dashes; a WhatsApp address never does. */
export function digits(phone: string): string {
  return phone.replace(/\D/g, "");
}

/** Do two handles name one account? Phones agree on their digits, everything else on the
 *  string (case-folded: an email's mailbox is what people type, and they type it loosely). */
export function sameHandle(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const phoneish = (s: string) => /^[\d\s+().-]+$/.test(s.trim());
  if (phoneish(a) && phoneish(b)) return digits(a).length > 0 && digits(a) === digits(b);
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** The phone an address of a service is: WhatsApp names a person by theirs. Anywhere else an
 *  address is the platform's own number for them, whatever its digits happen to be. */
export function phoneOf(service: string, address: string): string | undefined {
  return service === "whatsapp" ? address : undefined;
}

/** The connections an agent holds (§4, §6): the ones it owns and, unless its reach is `own`,
 *  every shared account that holds a credential. An ownerless row without a credential is a
 *  registration stub and nobody's. The law's connection grants, said over rows
 *  (`policy.ts`). */
export function holds(
  agent: Pick<AgentRow, "agentId" | "reach">,
  connections: ConnectionRow[],
): ConnectionRow[] {
  return connections.filter((c) =>
    c.agentId === agent.agentId ||
    (agent.reach !== "own" && c.agentId === undefined && !!c.credentialKey)
  );
}

/** The connections an agent speaks through (§4, §6), among those it holds: as their owner on
 *  the ones it owns and as the org on the shared ones, save a self-only account, which is its
 *  mind surfaces alone. */
export function speaksThrough(agent: AgentRow, connections: ConnectionRow[]): ConnectionRow[] {
  return holds(agent, connections).filter((c) => !selfOnly(c));
}

/** Bind the handle rule into the engine, under the name the views use. */
export function bindRoster(db: DatabaseSync): void {
  db.function("digits", { deterministic: true }, (s) => (s == null ? null : digits(String(s))));
}

/** Does a steering room (`r`, on the connection `c`) steer the agent it is recorded for (§4)?
 *  The account stands, the agent is on the roster, and the room is one that was routed to it:
 *  Slack's are recorded by the channel's name, which anyone in the workspace can give, so none
 *  steers an agent at `reach: own`, which is its person's. One text for every engine's
 *  `aliases`. */
export const ROOM_STEERS = `(c.deleted_at IS NULL
           AND EXISTS (SELECT 1 FROM agents a WHERE a.agent_id = r.key)
           AND (c.service <> 'slack' OR ${reachesOrg("r.key")}))`;

/** Has the agent an expression names exactly one principal (§4)? Steering by several takes a
 *  group, so only then is a chat of two, or with oneself, a face of its mind. */
export const ONE_STEERS = (id: string): string =>
  `(SELECT count(*) FROM principals o WHERE o.agent_id = ${id}) = 1`;

/** A mirrored DM as the connected account of whoever writes there sees it (§4): where a chat is
 *  addressed by its other end, one conversation is two, a line each on two accounts. It is the
 *  same mirror, so it is hidden there too, and steers from its own side alone. One text for
 *  every engine's `aliases`, over its `faces`. */
export const FAR_SIDE = `SELECT f.service, o.address, f.connection, f.agent_id, NULL, 0, f.raw, 0, 1
  FROM faces f JOIN connections o ON o.service = f.service AND o.address = f.conversation
  WHERE f.dm = 1`;

/** Service names as an SQL list. */
export const listed = (services: readonly string[]): string =>
  services.map((s) => `'${s}'`).join(", ");

/** The derivation, as views of this connection (`TEMP`: defined by the code that opened
 *  the store, never a schema another process could be running an older version of).
 *
 *   principals  (agent_id, principal, rank)
 *               who steers each agent: the declared list in its order, or the agent itself
 *               where its entry declares none, which is to say its person. `"*"` gives no
 *               rows: it names nobody, and who steers by it is whoever writes in the agent's
 *               steering room (the mirror's to read)
 *   aliases     (service, connection, conversation, agent_id, principal, live, raw, steers, dm)
 *               the mind surfaces, each read off `extra.mirrors` or derived beside it, none
 *               of them on an account the mind is kept off (`modeOf`, said over the row).
 *               The chats of two and with oneself take an agent with one principal alone
 *               (`ONE_STEERS`), a room takes any:
 *               self   on a connection the agent owns, its self-conversation
 *                      (`mirrors.self`, or the number itself on WhatsApp) — a revoked
 *                      one still listed, `live` 0
 *               dms    on a live connection the agent owns, its principal's DM with it:
 *                      on WhatsApp their own number, elsewhere the id the ingest recorded
 *                      (`mirrors.dms`, principal → conversation); on a live shared one, a
 *                      member's DM recorded there, their own agent's when they are its
 *                      principal — still listed while it is paused, `steers` and `live` 0.
 *                      `dm` is 1 on these, and on the same chat as the writer's own
 *                      connected account sees it (`FAR_SIDE`)
 *               rooms on a shared account of a workspace, each agent's steering room
 *                      (`mirrors.rooms`, agent → conversation), `principal` null because
 *                      whoever writes there steers — one that steers its agent no more
 *                      (`ROOM_STEERS`) still listed, `steers` and `live` 0: what was said
 *                      there was said to that agent alone. None on an open network
 *                      (`OPEN_NETWORKS`), whoever recorded it
 *               `live` decides what is sent there, `steers` what is heard from there. On a
 *               signed-out account `live` alone is 0: nothing sent reaches anyone until it
 *               signs in again, and a line that came in before is heard
 *               `raw` is the connection's `extra.raw`: its dispatcher renders a crossing
 *               itself */
export const ROSTER_VIEWS = `
CREATE TEMP VIEW IF NOT EXISTS principals AS
  SELECT a.agent_id, p.value AS principal, p.key AS rank
  FROM agents a,
       json_each(CASE WHEN json_type(a.principals) = 'array' THEN a.principals ELSE '[]' END) p
  UNION ALL
  SELECT agent_id, agent_id, 0 FROM agents WHERE principals IS NULL;
CREATE TEMP VIEW IF NOT EXISTS aliases AS
  WITH mirrored AS NOT MATERIALIZED (
    SELECT service, address, agent_id, extra, deleted_at FROM connections
    WHERE coalesce(json_extract(extra, '$.${UNMIRRORED}'),
                   agent_id IS NULL AND service IN (${listed(MODED_SHARED)})) = 0
  ), faces AS (
  SELECT service, address AS connection,
         coalesce(json_extract(extra, '$.mirrors.self'),
                  CASE service WHEN 'whatsapp' THEN address END) AS conversation,
         agent_id, agent_id AS principal,
         deleted_at IS NULL AND json_extract(extra, '$.state') IS NOT 'signed_out' AS live,
         json_extract(extra, '$.raw') IS 1 AS raw, 1 AS steers, 0 AS dm
  FROM mirrored
  WHERE agent_id IS NOT NULL AND ${ONE_STEERS("mirrored.agent_id")}
    AND (json_extract(extra, '$.mirrors.self') IS NOT NULL OR service = 'whatsapp')
  UNION ALL
  SELECT c.service, c.address, digits(w.phone), c.agent_id, p.principal,
         json_extract(c.extra, '$.state') IS NOT 'signed_out',
         json_extract(c.extra, '$.raw') IS 1, 1, 1
  FROM mirrored c
    JOIN principals p ON p.agent_id = c.agent_id
    JOIN agents w ON w.agent_id = p.principal
  WHERE c.deleted_at IS NULL AND c.service = 'whatsapp' AND ${ONE_STEERS("c.agent_id")}
    AND w.phone IS NOT NULL AND w.phone <> '' AND digits(c.address) <> digits(w.phone)
  UNION ALL
  SELECT c.service, c.address, d.value, c.agent_id, d.key,
         json_extract(c.extra, '$.state') IS NOT 'signed_out',
         json_extract(c.extra, '$.raw') IS 1, 1, 1
  FROM mirrored c, json_each(json_extract(c.extra, '$.mirrors.dms')) d
    JOIN principals p ON p.agent_id = c.agent_id AND p.principal = d.key
  WHERE c.deleted_at IS NULL AND d.type = 'text' AND ${ONE_STEERS("c.agent_id")}
  UNION ALL
  SELECT c.service, c.address, d.value, d.key, d.key,
         ${runsSql("d.key")} AND json_extract(c.extra, '$.state') IS NOT 'signed_out',
         json_extract(c.extra, '$.raw') IS 1, ${runsSql("d.key")}, 1
  FROM mirrored c, json_each(json_extract(c.extra, '$.mirrors.dms')) d
    JOIN principals p ON p.agent_id = d.key AND p.principal = d.key
  WHERE c.deleted_at IS NULL AND c.agent_id IS NULL AND d.type = 'text'
    AND ${ONE_STEERS("d.key")}
  UNION ALL
  SELECT c.service, c.address, r.value, r.key, NULL,
         ${ROOM_STEERS} AND json_extract(c.extra, '$.state') IS NOT 'signed_out',
         json_extract(c.extra, '$.raw') IS 1, ${ROOM_STEERS}, 0
  FROM mirrored c, json_each(json_extract(c.extra, '$.mirrors.rooms')) r
  WHERE c.agent_id IS NULL AND r.type = 'text'
    AND c.service NOT IN (${listed(OPEN_NETWORKS)})
  )
  SELECT service, connection, conversation, agent_id, principal, live, raw, steers, dm FROM faces
  UNION ALL
  ${FAR_SIDE};`;
