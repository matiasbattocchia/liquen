/**
 * store/pg/tables.ts — the store's ports beside the log, on Postgres (§4, §9, §10).
 *
 * Each is the SQLite adapter's statements in Postgres's words — `jsonb` operators for
 * `json_extract`, `ON CONFLICT` targets for `INSERT OR REPLACE` — answering through the
 * same row mappers. The claims (a lease's steal, a report's claim) stay one conditional
 * UPDATE each: under READ COMMITTED the second writer waits on the row, re-reads its
 * predicate against the first writer's commit, and touches nothing.
 */

import type { LeaseRows } from "../lock.ts";
import {
  agentOf,
  agentScope,
  type ConfigRow,
  type Handles,
  reachesOrg,
  type Registry,
  steeredBy,
  steeringRefusal,
  unvouched,
} from "../agents.ts";
import type { Json, PermissionBehavior } from "../../types.ts";
import type { RememberedRule, Standing } from "../rules.ts";
import {
  type AliasColumns,
  aliasRowOf,
  connectionOf,
  type Connections,
  CONVERSATION_ORDER,
  type ConversationColumns,
  conversationOf,
  ENROLLMENT_ORDER,
  type EnrollmentColumns,
  enrollmentOf,
  type MembershipRow,
  MODED_SHARED,
  nameTaken,
  SELF_ONLY,
} from "../connections.ts";
import { routedSession } from "../../session.ts";
import { scrub } from "../events.ts";
import { type Gates, owedOf, type RulingRow } from "../gates.ts";
import { ABANDONED, RETRY_BACKOFF_MS, STALLED_AFTER_MS, type Sweeper } from "../sweep.ts";
import {
  CONTENT_EXTRA,
  edgeOf,
  type Expired,
  pause,
  type Retention,
  RETENTION_BATCH,
} from "../retention.ts";
import type { Event, PermissionRequestEvent, ToolUseEvent } from "../../types.ts";
import { count, type Db, rows, type Sql } from "./sql.ts";

export function pgLeases(db: Db): LeaseRows {
  return {
    take: async (name, born, t) =>
      await count(
        db,
        `INSERT INTO locks (name, born, seen) VALUES ($1::text, $2::bigint, $3::bigint)
         ON CONFLICT (name) DO NOTHING`,
        [name, born, t],
      ) > 0,
    steal: async (name, born, t, cutoff) =>
      await count(
        db,
        `UPDATE locks SET born = $2::bigint, seen = $3::bigint, cancel = 0
         WHERE name = $1::text AND seen <= $4::bigint`,
        [name, born, t, cutoff],
      ) > 0,
    beat: async (name, born, t) => {
      const [row] = await rows<{ cancel: number }>(
        db,
        `UPDATE locks SET seen = $3::bigint WHERE name = $1::text AND born = $2::bigint
         RETURNING cancel`,
        [name, born, t],
      );
      return row === undefined ? undefined : { cancel: row.cancel === 1 };
    },
    free: async (name, born) => {
      await count(db, RELEASE, [name, born]);
    },
    live: async (name, cutoff) =>
      (await rows(db, "SELECT 1 FROM locks WHERE name = $1::text AND seen > $2::bigint", [
        name,
        cutoff,
      ])).length > 0,
    marked: async (name, born) =>
      (await rows<{ cancel: number }>(
        db,
        "SELECT cancel FROM locks WHERE name = $1::text AND born = $2::bigint",
        [name, born],
      ))[0]?.cancel === 1,
  };
}

/** The release a turn's last publish runs in its own transaction (§2). */
export const RELEASE = "DELETE FROM locks WHERE name = $1::text AND born = $2::bigint";

export function pgRegistry(sql: Sql): Registry {
  const all = `SELECT a.agent_id, a.mind, a.name, a.email, a.phone, a.principals, a.since,
                 agent_runs(a.agent_id) AS runs, ${reachesOrg("a.agent_id")} AS reaches_org
               FROM agents a ORDER BY a.agent_id`;
  const set = `INSERT INTO config (scope, key, value, updated_at)
               VALUES ($1::text, $2::text, $3::jsonb, $4::text)
               ON CONFLICT (scope, key) DO UPDATE SET
                 value = excluded.value, updated_at = excluded.updated_at`;
  const write = async (tx: Db, list: ConfigRow[], now: string) => {
    for (const r of list) await count(tx, set, [r.scope, r.key, JSON.stringify(r.value), now]);
  };
  const read = async (db: Db) =>
    (await rows<Record<string, string | boolean | null>>(db, all)).map(agentOf);
  /** Take a member's DMs off the shared accounts of `services`. */
  const forget = async (tx: Db, agentId: string, services: readonly string[]) => {
    for (const service of services) {
      await count(
        tx,
        `UPDATE connections
         SET extra = json_patch(extra, jsonb_build_object('mirrors',
           jsonb_build_object('dms', jsonb_build_object($1::text, NULL))))
         WHERE service = $2::text AND agent_id IS NULL
           AND extra #> ARRAY['mirrors', 'dms', $1::text] IS NOT NULL`,
        [agentId, service],
      );
    }
  };
  return {
    async putAgents(list): Promise<void> {
      const now = new Date().toISOString();
      await sql.begin(async (tx) => {
        for (const r of list) {
          const [had] = await rows<NonNullable<Handles>>(
            tx,
            "SELECT phone, email FROM agents WHERE agent_id = $1::text",
            [r.agentId],
          );
          await forget(tx, r.agentId, unvouched(had, r));
          await count(
            tx,
            `INSERT INTO agents (agent_id, mind, name, email, phone, principals, since,
               created_at, updated_at)
             VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::jsonb, $7::text,
               $8::text, $8::text)
             ON CONFLICT (agent_id) DO UPDATE SET
               mind = excluded.mind, name = excluded.name, email = excluded.email,
               phone = excluded.phone, principals = excluded.principals,
               since = coalesce(excluded.since, agents.since), updated_at = excluded.updated_at`,
            [
              r.agentId,
              r.mind,
              r.name ?? null,
              r.email ?? null,
              r.phone ?? null,
              r.principals !== undefined ? JSON.stringify(r.principals) : null,
              r.since ?? null,
              now,
            ],
          );
          await write(
            tx,
            Object.entries(r.settings ?? {}).map(([key, value]) => ({
              scope: agentScope(r.agentId),
              key,
              value,
            })),
            now,
          );
          for (const key of r.unset ?? []) {
            await count(tx, "DELETE FROM config WHERE scope = $1::text AND key = $2::text", [
              agentScope(r.agentId),
              key,
            ]);
          }
        }
      });
    },
    async dropAgent(agentId: string): Promise<void> {
      await sql.begin(async (tx) => {
        const steered = steeredBy(await read(tx), agentId);
        if (steered.length > 0) throw steeringRefusal(agentId, steered);
        await forget(tx, agentId, MODED_SHARED);
        await count(tx, "DELETE FROM agents WHERE agent_id = $1::text", [agentId]);
        await count(tx, "DELETE FROM config WHERE scope = $1::text", [agentScope(agentId)]);
        // its sessions' rooms end in `@<agent>`, and a turn's lease is named for its room
        await count(tx, "DELETE FROM locks WHERE name LIKE 'turn-%@' || $1::text", [agentId]);
        await count(tx, "DELETE FROM docs WHERE scope = 'agent' AND owner = $1::text", [agentId]);
      });
    },
    agents: () => read(sql),
    async config(scope?: string): Promise<ConfigRow[]> {
      const found = scope === undefined
        ? await rows<{ scope: string; key: string; value: string }>(
          sql,
          "SELECT scope, key, value FROM config ORDER BY scope, key",
        )
        : await rows<{ scope: string; key: string; value: string }>(
          sql,
          "SELECT scope, key, value FROM config WHERE scope = $1::text ORDER BY key",
          [scope],
        );
      return found.map((r) => ({ ...r, value: JSON.parse(r.value) as Json }));
    },
    async setConfig(list: ConfigRow[]): Promise<void> {
      const now = new Date().toISOString();
      await sql.begin((tx) => write(tx, list, now));
    },
    async unsetConfig(scope: string, keys?: string[]): Promise<void> {
      await sql.begin(async (tx) => {
        if (keys === undefined) {
          await count(tx, "DELETE FROM config WHERE scope = $1::text", [scope]);
        } else {
          for (const key of keys) {
            await count(tx, "DELETE FROM config WHERE scope = $1::text AND key = $2::text", [
              scope,
              key,
            ]);
          }
        }
      });
    },
    async base(): Promise<ConfigRow[]> {
      const found = await rows<{ scope: string; key: string; value: string }>(
        sql,
        "SELECT scope, key, value FROM config_base ORDER BY scope, key",
      );
      return found.map((r) => ({ ...r, value: JSON.parse(r.value) as Json }));
    },
    async setBase(list: ConfigRow[]): Promise<void> {
      await sql.begin(async (tx) => {
        await count(tx, "DELETE FROM config_base");
        for (const r of list) {
          await count(
            tx,
            "INSERT INTO config_base (scope, key, value) VALUES ($1::text, $2::text, $3::jsonb)",
            [r.scope, r.key, JSON.stringify(r.value)],
          );
        }
      });
    },
    async configVersion(): Promise<number> {
      const [row] = await rows<{ n: string | number }>(sql, "SELECT n FROM config_version");
      return Number(row.n);
    },
    async lastTurns(): Promise<Record<string, string>> {
      const found = await rows<{ agent_id: string; last: string }>(
        sql,
        `SELECT agent_id, max(created_at) AS last FROM usage
         WHERE agent_id IS NOT NULL GROUP BY agent_id`,
      );
      return Object.fromEntries(found.map((r) => [r.agent_id, r.last]));
    },
    async manifest(): Promise<Record<string, string>> {
      const found = await rows<{ key: string; value: string }>(
        sql,
        "SELECT key, value FROM manifest",
      );
      return Object.fromEntries(found.map((r) => [r.key, r.value]));
    },
    async setManifest(entries): Promise<void> {
      await sql.begin(async (tx) => {
        for (const [key, value] of Object.entries(entries)) {
          if (value === null) {
            await count(tx, "DELETE FROM manifest WHERE key = $1::text", [key]);
          } else {
            await count(
              tx,
              `INSERT INTO manifest (key, value) VALUES ($1::text, $2::text)
               ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
              [key, value],
            );
          }
        }
      });
    },
  };
}

export function pgStanding(db: Db): Standing {
  return {
    async remember(rule: RememberedRule): Promise<void> {
      await count(
        db,
        `INSERT INTO rules (agent_id, tool, connection, conversation, action, updated_at)
         VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::text)
         ON CONFLICT (agent_id, tool, connection, conversation) DO UPDATE SET
           action = excluded.action, updated_at = excluded.updated_at`,
        [
          rule.agentId,
          rule.tool,
          rule.connection ?? "",
          rule.conversation ?? "",
          rule.action,
          new Date().toISOString(),
        ],
      );
    },
    async remembered(agentId: string): Promise<RememberedRule[]> {
      return (await rows<{
        tool: string;
        connection: string;
        conversation: string;
        action: PermissionBehavior;
      }>(
        db,
        `SELECT tool, connection, conversation, action FROM rules WHERE agent_id = $1::text
         ORDER BY (conversation <> '') DESC, (connection <> '') DESC, updated_at DESC, seq DESC`,
        [agentId],
      )).map((r) => ({
        agentId,
        tool: r.tool,
        action: r.action,
        ...(r.connection !== "" ? { connection: r.connection } : {}),
        ...(r.conversation !== "" ? { conversation: r.conversation } : {}),
      }));
    },
  };
}

export function pgConnections(db: Db): Connections {
  // a row that names no session enrolls the ROUTED one — the wire writers never decide
  const sessionOf = (r: MembershipRow) =>
    r.sessionId ?? routedSession({ service: r.service, connection_address: r.connection });
  const member = (agentScoped: boolean) =>
    `SELECT 1 FROM memberships
     WHERE service = $1::text AND connection_address = $2::text
       AND conversation_address = $3::text AND agent_id = $4::text
       ${agentScoped ? "" : "AND session_id = $6::text"}
       AND (deleted_at IS NULL OR $5::text <= deleted_at)`;
  return {
    async upsertConnections(list) {
      const now = new Date().toISOString();
      for (const r of list) {
        await count(
          db,
          `INSERT INTO connections
             (service, address, agent_id, credential_key, extra, created_at, updated_at)
           VALUES ($1::text, $2::text, $3::text, $4::text, $5::jsonb, $6::text, $6::text)
           ON CONFLICT (service, address) DO UPDATE SET
             agent_id = coalesce(excluded.agent_id, connections.agent_id),
             credential_key = coalesce(excluded.credential_key, connections.credential_key),
             extra = CASE WHEN excluded.extra IS NULL THEN connections.extra
                          ELSE json_patch(coalesce(connections.extra, '{}'), excluded.extra) END,
             updated_at = excluded.updated_at,
             deleted_at = NULL`,
          [
            r.service,
            r.address,
            r.agentId ?? null,
            r.credentialKey ?? null,
            r.extra ? JSON.stringify(scrub(r.extra)) : null,
            now,
          ],
        );
      }
    },
    async deleteConnections(keys) {
      const now = new Date().toISOString();
      for (const k of keys) {
        await count(
          db,
          `UPDATE connections SET deleted_at = $1::text, updated_at = $1::text
           WHERE service = $2::text AND address = $3::text`,
          [now, k.service, k.address],
        );
      }
    },
    async connection(service, address) {
      const [r] = await rows<Parameters<typeof connectionOf>[0]>(
        db,
        `SELECT service, address, agent_id, credential_key, extra, deleted_at FROM connections
         WHERE service = $1::text AND address = $2::text`,
        [service, address],
      );
      return r ? connectionOf(r) : null;
    },
    async connections() {
      return (await rows<Parameters<typeof connectionOf>[0]>(
        db,
        `SELECT service, address, agent_id, credential_key, extra FROM connections
         WHERE deleted_at IS NULL ORDER BY service, address`,
      )).map(connectionOf);
    },
    async aliases() {
      return (await rows<AliasColumns>(
        db,
        `SELECT service, connection, conversation, agent_id, principal, live, raw, steers, dm
           FROM aliases
         ORDER BY service, connection, conversation, agent_id, principal`,
      )).map(aliasRowOf);
    },
    async upsertMemberships(list) {
      const now = new Date().toISOString();
      for (const r of list) {
        await count(
          db,
          `INSERT INTO memberships (service, connection_address, conversation_address,
             agent_id, session_id, created_at)
           VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::text)
           ON CONFLICT (service, connection_address, conversation_address, agent_id, session_id)
           DO UPDATE SET deleted_at = NULL`,
          [r.service, r.connection, r.conversation, r.agentId, sessionOf(r), now],
        );
      }
    },
    async deleteMemberships(list) {
      const now = new Date().toISOString();
      for (const r of list) {
        await count(
          db,
          `UPDATE memberships SET deleted_at = $1::text
           WHERE service = $2::text AND connection_address = $3::text
             AND conversation_address = $4::text AND agent_id = $5::text
             AND session_id = $6::text AND deleted_at IS NULL`,
          [now, r.service, r.connection, r.conversation, r.agentId, sessionOf(r)],
        );
      }
    },
    async isMember(service, connection, conversation, agentId, sessionId, ts) {
      return (await rows(db, member(false), [
        service,
        connection,
        conversation,
        agentId,
        ts ?? null,
        sessionId,
      ])).length > 0;
    },
    async isAgentMember(service, connection, conversation, agentId, ts) {
      return (await rows(db, member(true), [
        service,
        connection,
        conversation,
        agentId,
        ts ?? null,
      ])).length > 0;
    },
    async enrolled() {
      return (await rows<{ agent_id: string; session_id: string }>(
        db,
        `SELECT DISTINCT agent_id, session_id FROM memberships WHERE deleted_at IS NULL
         ORDER BY agent_id, session_id`,
      )).map((r) => ({ agentId: r.agent_id, sessionId: r.session_id }));
    },
    async memberships() {
      return (await rows<EnrollmentColumns>(db, `SELECT * FROM memberships ${ENROLLMENT_ORDER}`))
        .map(enrollmentOf);
    },
    async membersOf(service, connection, conversation) {
      return (await rows<{ agent_id: string; session_id: string }>(
        db,
        `SELECT agent_id, session_id FROM memberships
         WHERE service = $1::text AND connection_address = $2::text
           AND conversation_address = $3::text AND deleted_at IS NULL
         ORDER BY agent_id, session_id`,
        [service, connection, conversation],
      )).map((r) => ({ agentId: r.agent_id, sessionId: r.session_id }));
    },
    async createConversation(r) {
      const now = new Date().toISOString();
      try {
        await count(
          db,
          `INSERT INTO conversations
             (service, connection_address, address, name, kind, created_at, updated_at)
           VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $6::text)`,
          [r.service, r.connection, r.address, r.name, r.kind, now],
        );
      } catch (err) {
        throw nameTaken(err, r);
      }
    },
    async conversation(service, connection, address) {
      const [r] = await rows<ConversationColumns>(
        db,
        `SELECT service, connection_address, address, name, kind FROM conversations
         WHERE service = $1::text AND connection_address = $2::text AND address = $3::text`,
        [service, connection, address],
      );
      return r ? conversationOf(r) : null;
    },
    async conversations() {
      return (await rows<ConversationColumns>(
        db,
        `SELECT service, connection_address, address, name, kind FROM conversations
         WHERE deleted_at IS NULL ${CONVERSATION_ORDER}`,
      )).map(conversationOf);
    },
    async renameConversation(service, connection, address, name) {
      try {
        await count(
          db,
          `UPDATE conversations SET name = $1::text, updated_at = $2::text
           WHERE service = $3::text AND connection_address = $4::text AND address = $5::text
             AND deleted_at IS NULL`,
          [name, new Date().toISOString(), service, connection, address],
        );
      } catch (err) {
        throw nameTaken(err, { service, connection, address, name, kind: "group" });
      }
    },
    async closeConversation(service, connection, address) {
      const now = new Date().toISOString();
      await count(
        db,
        `UPDATE conversations SET deleted_at = $1::text, updated_at = $1::text
         WHERE service = $2::text AND connection_address = $3::text AND address = $4::text
           AND deleted_at IS NULL`,
        [now, service, connection, address],
      );
    },
  };
}

export function pgGates(db: Db, eventOf: (row: unknown) => Event): Gates {
  const open = (scoped: boolean) =>
    `SELECT r.* FROM events r
     WHERE r.type = 'permission_request'
       ${scoped ? "AND r.agent_id = $1::text AND r.session_id = $2::text" : ""}
       AND NOT EXISTS (
         SELECT 1 FROM events a
         WHERE a.type = 'permission_response'
           AND a.payload ->> 'ref_id' = r.payload ->> 'ref_id')
     ORDER BY r.id`;
  return {
    async gates(scope) {
      const found = scope
        ? await rows(db, open(true), [scope.agentId, scope.sessionId])
        : await rows(db, open(false));
      return found.map((r) => eventOf(r) as PermissionRequestEvent);
    },
    async owed(agentId, sessionId) {
      return owedOf(
        await rows<RulingRow>(
          db,
          `SELECT u.*, a.parts AS ruling,
             (SELECT r.parts FROM events r WHERE r.type = 'permission_request'
                AND r.payload ->> 'ref_id' = u.id ORDER BY r.id LIMIT 1) AS ask
           FROM events a
           JOIN events u ON u.id = a.payload ->> 'ref_id'
           WHERE a.type = 'permission_response'
             AND a.payload ->> 'turn_id' IS NULL
             AND a.parts -> 0 -> 'data' ->> 'behavior' = 'allow'
             AND u.type = 'tool_use' AND u.agent_id = $1::text AND u.session_id = $2::text
             AND EXISTS (
               SELECT 1 FROM events t WHERE t.type = 'tool_result'
                 AND t.payload ->> 'ref_id' = u.id AND NOT flag(t.payload, 'gated'))
             AND NOT EXISTS (
               SELECT 1 FROM events t WHERE t.type = 'tool_result'
                 AND t.payload ->> 'ref_id' = u.id AND flag(t.payload, 'gated'))
           ORDER BY a.id`,
          [agentId, sessionId],
        ),
        eventOf,
      );
    },
    async unended(name) {
      return (await rows(
        db,
        `SELECT DISTINCT u.* FROM events t
         JOIN events u ON u.id = t.payload ->> 'ref_id'
         WHERE t.type = 'tool_result' AND flag(t.payload, 'async')
           AND u.type = 'tool_use' AND u.parts -> 0 -> 'data' ->> 'name' = $1::text
           AND NOT EXISTS (
             SELECT 1 FROM events f WHERE f.type = 'tool_result'
               AND f.payload ->> 'ref_id' = u.id AND flag(f.payload, 'final'))
         ORDER BY u.id`,
        [name],
      )).map((r) => eventOf(r) as ToolUseEvent);
    },
  };
}

/** The dispatcher's own rows (sweep.ts `OURS`). */
const OURS = `type = 'message' AND agent_id IS NOT NULL AND external_id IS NULL
  AND NOT flag(extra, 'delta')`;

/** The class the ladder offers again (sweep.ts `TRANSIENT`). */
const TRANSIENT = `CASE jsonb_typeof(status -> 'error_code')
  WHEN 'number' THEN (status ->> 'error_code')::numeric = 429
                  OR (status ->> 'error_code')::numeric >= 500
  ELSE coalesce(jsonb_typeof(status -> 'error_code'), 'null') = 'null' END`;

/** A move's stamp, which orders the update stream (sweep.ts `MOVED`): asked for inside the
 *  writer's serial section. */
const moved = () => new Date().toISOString();

/** The sweep (§5), inside the writer's serial section: its stamp is the update stream's
 *  cursor, so it takes its place in line like any other move. */
export function pgSweeper(
  serial: <T>(fn: (tx: Db) => Promise<T>) => Promise<T>,
): Sweeper {
  const rung = RETRY_BACKOFF_MS.map((_, i) => `WHEN ${i} THEN $${i + 2}::text`).join(" ");
  return {
    sweep(now) {
      const at = new Date(now).getTime();
      const cutoffs = RETRY_BACKOFF_MS.map((ms) => new Date(at - ms).toISOString());
      return serial((tx) =>
        count(
          tx,
          `UPDATE events SET
             status = json_patch(status, jsonb_build_object(
               'state', 'queued',
               'queued_at', $1::text,
               'attempts', coalesce((status ->> 'attempts')::integer, 0) + 1)),
             updated_at = $${RETRY_BACKOFF_MS.length + 2}::text
           WHERE ${OURS}
             AND status ->> 'state' = 'failed'
             AND status ->> 'withdrawn_at' IS NULL
             AND ${TRANSIENT}
             AND status ->> 'failed_at' <=
                 CASE coalesce((status ->> 'attempts')::integer, 0) ${rung} END`,
          [now, ...cutoffs, moved()],
        )
      );
    },
    undelivered(now) {
      // no `updated_at`: the claim is the harness's bookkeeping, not a lifecycle move
      return serial(async (tx) =>
        (await rows<{ id: string }>(
          tx,
          `UPDATE events SET status = json_patch(status, jsonb_build_object('reported_at', $1::text))
           WHERE type = 'message' AND agent_id IS NOT NULL
             AND payload ->> 'turn_id' IS NOT NULL
             AND NOT flag(extra, 'delta')
             AND status ->> 'reported_at' IS NULL
             AND (status ->> 'withdrawn_at' IS NOT NULL
                    AND status ->> 'state' NOT IN ('dispatched', 'delivered', 'read', 'played')
                  OR status ->> 'state' = 'failed'
                    AND status ->> 'withdrawn_at' IS NULL
                    AND (external_id IS NOT NULL
                         OR NOT CASE jsonb_typeof(status -> 'error_code')
                                  WHEN 'number' THEN (status ->> 'error_code')::numeric = 429
                                                  OR (status ->> 'error_code')::numeric >= 500
                                  ELSE coalesce(jsonb_typeof(status -> 'error_code'), 'null') = 'null' END
                         OR coalesce((status ->> 'attempts')::integer, 0) >= ${RETRY_BACKOFF_MS.length}))
           RETURNING id`,
          [now],
        )).map((r) => r.id).sort()
      );
    },
    stalled(now) {
      const before = new Date(new Date(now).getTime() - STALLED_AFTER_MS).toISOString();
      return serial(async (tx) =>
        (await rows<{ id: string }>(
          tx,
          `UPDATE events SET status = json_patch(status, jsonb_build_object('stalled_at', $1::text))
           WHERE type = 'message' AND agent_id IS NOT NULL AND external_id IS NULL
             AND payload ->> 'turn_id' IS NOT NULL
             AND NOT flag(extra, 'delta')
             AND status ->> 'state' IN ('queued', 'failed')
             AND status ->> 'stalled_at' IS NULL
             AND status ->> 'reported_at' IS NULL
             AND status ->> 'withdrawn_at' IS NULL
             AND created_at <= $2::text
           RETURNING id`,
          [now, before],
        )).map((r) => r.id).sort()
      );
    },
    corrected(now) {
      return serial(async (tx) =>
        (await rows<{ id: string }>(
          tx,
          `UPDATE events SET status = json_patch(status, jsonb_build_object('corrected_at', $1::text))
           WHERE type = 'message' AND agent_id IS NOT NULL
             AND payload ->> 'turn_id' IS NOT NULL
             AND NOT flag(extra, 'delta')
             AND status ->> 'state' IN ('dispatched', 'delivered', 'read', 'played')
             AND status ->> 'corrected_at' IS NULL
             AND (status ->> 'stalled_at' IS NOT NULL
                  OR status ->> 'reported_at' IS NOT NULL
                  OR status ->> 'withdrawn_at' IS NOT NULL)
           RETURNING id`,
          [now],
        )).map((r) => r.id).sort()
      );
    },
    withdraw(id, now, by) {
      // a lifecycle move: `updated_at` rides along, so the window and the dispatcher see it
      return serial(async (tx) =>
        (await count(
          tx,
          `UPDATE events SET
             status = json_patch(status, jsonb_build_object(
               'state', 'withdrawn', 'withdrawn_at', $2::text,
               'withdrawn_by', jsonb_build_object('id', $3::text, 'session_id', $4::text))),
             updated_at = $5::text
           WHERE id = $1::text
             AND type = 'message' AND agent_id IS NOT NULL AND external_id IS NULL
             AND NOT flag(extra, 'delta')
             AND status ->> 'state' IN ('queued', 'failed')`,
          [id, now, by.id, by.session_id, moved()],
        )) > 0
      );
    },
    abandon(service, connection, now) {
      return serial((tx) =>
        count(
          tx,
          `UPDATE events SET
             status = json_patch(status, jsonb_build_object(
               'state', 'failed', 'failed_at', $1::text, 'error', $4::text, 'error_code', 404)),
             updated_at = $5::text
           WHERE type = 'message' AND agent_id IS NOT NULL AND external_id IS NULL
             AND NOT flag(extra, 'delta')
             AND service = $2::text AND connection_address = $3::text
             AND status ->> 'state' IN ('queued', 'failed')
             AND status ->> 'withdrawn_at' IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM connections c
                WHERE c.service = $2::text AND c.address = $3::text AND c.deleted_at IS NULL
                  AND (events.extra -> 'via' IS NULL AND NOT flag(c.extra, '${SELF_ONLY}')
                       OR EXISTS (SELECT 1 FROM aliases a
                                   WHERE a.service = $2::text AND a.connection = $3::text
                                     AND a.conversation = events.conversation_address)))`,
          [now, service, connection, ABANDONED, moved()],
        )
      );
    },
  };
}

/** The rows still in play past the edge (`$1`), in Postgres's words (store/retention.ts). */
const IN_PLAY = `
WITH
  sending AS (
    SELECT id, payload ->> 'ref_id' AS ref FROM events
     WHERE status ->> 'state' IN ('queued', 'failed')
       AND (status ->> 'state' = 'queued'
            OR (${OURS} AND status ->> 'withdrawn_at' IS NULL AND ${TRANSIENT}
                AND coalesce((status ->> 'attempts')::integer, 0) < ${RETRY_BACKOFF_MS.length}))),
  asking AS (
    SELECT r.id, r.payload ->> 'ref_id' AS ref FROM events r
     WHERE r.type = 'permission_request'
       AND NOT EXISTS (SELECT 1 FROM events a WHERE a.type = 'permission_response'
             AND a.payload ->> 'ref_id' = r.payload ->> 'ref_id')),
  owing AS (
    SELECT a.id, a.payload ->> 'ref_id' AS ref FROM events a
     WHERE a.type = 'permission_response' AND a.payload ->> 'turn_id' IS NULL
       AND a.parts -> 0 -> 'data' ->> 'behavior' = 'allow'
       AND NOT EXISTS (SELECT 1 FROM events t WHERE t.type = 'tool_result'
             AND t.payload ->> 'ref_id' = a.payload ->> 'ref_id' AND flag(t.payload, 'gated'))),
  running AS (
    SELECT t.payload ->> 'ref_id' AS ref FROM events t
     WHERE t.type = 'tool_result' AND flag(t.payload, 'async')
       AND NOT EXISTS (SELECT 1 FROM events f WHERE f.type = 'tool_result'
             AND f.payload ->> 'ref_id' = t.payload ->> 'ref_id' AND flag(f.payload, 'final'))),
  rooms AS (
    SELECT DISTINCT m.conversation_address AS room,
           (SELECT s.payload -> 'covers' ->> 1 FROM events s
             WHERE s.type = 'summary' AND s.conversation_address = m.conversation_address
             ORDER BY s.id DESC LIMIT 1) AS floor
      FROM memberships m
     WHERE m.service = 'local' AND m.conversation_address = m.session_id || '@' || m.agent_id)
SELECT id FROM sending UNION SELECT ref FROM sending
UNION SELECT id FROM asking UNION SELECT ref FROM asking
UNION SELECT id FROM owing UNION SELECT ref FROM owing
UNION SELECT ref FROM running
UNION SELECT max(id) FROM events WHERE type = 'summary' GROUP BY conversation_address
UNION SELECT e.id FROM events e JOIN rooms ON e.conversation_address = rooms.room
       WHERE e.service = 'local' AND e.timestamp < $1::text
         AND (rooms.floor IS NULL OR e.id > rooms.floor)
UNION SELECT id FROM events
       WHERE type = 'message' AND conversation_kind = 'broadcast' AND timestamp < $1::text
         AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(events.parts)
               = 'array' THEN events.parts ELSE '[]'::jsonb END) p
               WHERE p ->> 'kind' = 'calendar'
                 AND (p -> 'data' ->> 'rrule' IS NOT NULL
                      OR p -> 'data' ->> 'start' >= $1::text
                      OR p -> 'data' ->> 'end' >= $1::text
                      OR p -> 'data' ->> 'was' >= $1::text))`;

/** The retention pass (store/retention.ts): each batch inside the writer's serial section,
 *  so it waits its turn like any other write and holds the line one batch long. */
export function pgRetention(
  db: Db,
  serial: <T>(fn: (tx: Db) => Promise<T>) => Promise<T>,
): Retention {
  return {
    async expire(at, days, held, signal) {
      const edge = edgeOf(at, days);
      const keep = new Set(held);
      for (const { id } of await rows<{ id: string | null }>(db, IN_PLAY, [edge])) {
        if (id) keep.add(id);
      }
      const done: Expired = { cleared: 0, kept: 0, egress: 0, requests: 0 };
      let cursor = "";
      while (!signal?.aborted) {
        const ids = (await rows<{ id: string }>(
          db,
          `SELECT id FROM events
            WHERE id > $1::text AND timestamp < $2::text AND created_at < $2::text
              AND status ->> 'expired_at' IS NULL
            ORDER BY id LIMIT $3::integer`,
          [cursor, edge, RETENTION_BATCH],
        )).map((r) => r.id);
        if (ids.length === 0) break;
        cursor = ids.at(-1)!;
        const gone = ids.filter((id) => !keep.has(id));
        const cleared = gone.length === 0 ? 0 : await serial(async (tx) => {
          // no `updated_at`: forgetting is no lifecycle move, and the update stream carries none
          const out = (await rows<{ id: string }>(
            tx,
            `UPDATE events SET
               text   = NULL,
               parts  = CASE WHEN type <> 'message' AND parts -> 0 ->> 'type' = 'data'
                             THEN jsonb_build_array(jsonb_build_object('type', 'data',
                                    'kind', parts -> 0 -> 'kind', 'data', '{}'::jsonb))
                             ELSE '[]'::jsonb END,
               extra  = nullif(extra - $3::text[], '{}'::jsonb),
               status = json_patch(coalesce(status, '{}'::jsonb),
                                   jsonb_build_object('expired_at', $1::text))
             WHERE id IN (SELECT jsonb_array_elements_text($2::jsonb))
               AND status ->> 'expired_at' IS NULL
               AND (status ->> 'state') IS DISTINCT FROM 'queued'
             RETURNING id`,
            [at, JSON.stringify(gone), [...CONTENT_EXTRA]],
          )).map((r) => r.id);
          if (out.length > 0) {
            await count(
              tx,
              "DELETE FROM refs WHERE event_id IN (SELECT jsonb_array_elements_text($1::jsonb))",
              [JSON.stringify(out)],
            );
          }
          return out.length;
        });
        done.cleared += cleared;
        done.kept += ids.length - cleared;
        if (ids.length < RETENTION_BATCH) break;
        await pause();
      }
      /** `drop` a batch at a time, until one comes back short. */
      const each = async (drop: string, add: (n: number) => void) => {
        while (!signal?.aborted) {
          const n = await count(db, drop, [edge, RETENTION_BATCH]);
          add(n);
          if (n < RETENTION_BATCH) break;
          await pause();
        }
      };
      await each(
        `DELETE FROM egress WHERE ctid IN
           (SELECT ctid FROM egress WHERE created_at < $1::text LIMIT $2::integer)`,
        (n) => done.egress += n,
      );
      await each(
        `DELETE FROM requests WHERE ctid IN
           (SELECT ctid FROM requests WHERE since < $1::text LIMIT $2::integer)`,
        (n) => done.requests += n,
      );
      // `since` again on the row itself: a request landing now may have raised it
      await each(
        `DELETE FROM blocks WHERE since < $1::text AND n IN
           (SELECT n FROM blocks WHERE since < $1::text LIMIT $2::integer)
           AND NOT EXISTS (SELECT 1 FROM requests WHERE since < $1::text)`,
        () => {},
      );
      return done;
    },
  };
}
