/**
 * store/credentials.ts — the vault (DESIGN §4, §9): a key:value store for everything
 * secret, in log.db (one substrate, its own accessor — the vault never rides the `Log`
 * object, so a policy-scoped log carries no credential capability into the agent plane).
 *
 *   • credentials — `(key, value, agent_id?, extra)`: `key` is the connector's own
 *     convention (slack: `slack:<team>:<owner>` for a user grant, `slack:<team>:org` for
 *     the bot; a tool: whatever its config's `credential_key` names); `value` is the
 *     service-shaped secret blob (`{token, app_token}`, `{client_id, client_secret}`,
 *     `{api_key}`); `agent_id` is the owner, absent = the org's — the same convention as
 *     connections, whose `credential_key` column points here; an owner is a row of the
 *     roster, and its keys go with it. `put` MERGES `value`/
 *     `extra` fields: each door writes the field it holds (a pasted xoxp, a socket xapp)
 *     and never clobbers a sibling's; removal is a deliberate SQL act. The merge is
 *     FIELD-WISE and the database's own (under the write lock), so a nested map lands
 *     whole and two processes writing different fields of one row at once — the broker
 *     refreshing a token beside a connector's door — both land.
 *   • oauth_states — one-time CSRF nonces for authorize flows: minted at `/start`,
 *     consumed exactly once at the callback, expired after a TTL (`born`, epoch ms —
 *     the lease-arithmetic exception, like `locks.born`). Rows past the TTL are swept
 *     at open and at every mint: the table holds only states a door could still answer.
 *   • sign_ins — the sign-ins in flight (connect/signin.ts): the ticket a link carries,
 *     whom it binds, what its poll needs, its own deadline (epoch ms, as `born`). At most
 *     one is open per service and key, which the partial unique index holds across
 *     processes. A ticket settles once, in one UPDATE; settled rows past their deadline
 *     are swept at every open. The link carries the id alone, so nobody holding it can
 *     change whom it binds.
 *   • reissues — who is re-issuing a grant right now (proxy/grants.ts), so a refresh
 *     token that rotates on every use is spent by one process at a time: the grant's key,
 *     the holder (minted per claim) and when the claim lapses (epoch ms). A claim is one
 *     statement, taken only where none is held or the last has lapsed, and it is held
 *     across the issuer's round trip as a row, never as an open transaction. A holder
 *     drops its row when it is done; one that died leaves it to lapse.
 *
 * Broker-side by construction: connectors read rows; agents never can (the exec plane
 * has no port here). On Postgres the same table wears RLS deny-all (§9).
 *
 * Sealed at rest when `deployment.vaultKey` names a key (sealed.ts): each field of a
 * `value` is kept sealed, and `vault_seal` holds the org's data key wrapped. This module
 * keeps the rows as given; `extra` is never secret and never sealed.
 */

import { DatabaseSync } from "node:sqlite";
import { AGENTS_DDL } from "./agents.ts";
import type { SealRow, VaultRows } from "./sealed.ts";

export interface CredentialRow {
  key: string;
  value: Record<string, string>; // the secret blob
  agentId?: string; // the owner; absent = the org's (§4)
  extra?: Record<string, unknown>; // non-secret sidecar (scopes, urls…)
}

export interface Credentials {
  /** Merge the row's `value`/`extra` fields into the stored blob (see header). */
  put(row: CredentialRow): Promise<void>;
  get(key: string): Promise<CredentialRow | null>;
  /** Rows whose key starts with `prefix` (a literal, not a pattern) — key order. */
  list(prefix: string): Promise<CredentialRow[]>;
  /** Drop one row — the secret is gone, not stamped. Whether there was one: a key already
   *  absent is no error. */
  delete(key: string): Promise<boolean>;
  /** Mint a one-time state for an OAuth flow; `extra` rides along (org, hints). */
  mintState(service: string, extra?: Record<string, unknown>): Promise<string>;
  /** Consume a state exactly once: returns its extra, or null (unknown/used/expired). */
  consumeState(service: string, state: string): Promise<Record<string, unknown> | null>;
  /** Open a sign-in, or find the one already open under the same service and key:
   *  `opened` says which. */
  openTicket(row: Omit<TicketRow, "ticket">): Promise<{ row: TicketRow; opened: boolean }>;
  /** The open sign-in a ticket names; null once it settled. */
  ticket(id: string): Promise<TicketRow | null>;
  /** Every open sign-in, soonest deadline first. */
  tickets(): Promise<TicketRow[]>;
  /** Merge fields into an open ticket's `extra`: what its poll learned. */
  noteTicket(id: string, extra: Record<string, unknown>): Promise<void>;
  /** Settle a ticket: true for the one call that settled it. */
  settleTicket(id: string): Promise<boolean>;
  /** Claim the re-issue of the grant `key` for `holder` until `lapses` (epoch ms): true
   *  when this call holds it, across every process on the store. A claim nobody holds,
   *  or one lapsed by `at`, is taken; a live one stays its holder's. */
  claimReissue(key: string, holder: string, at: number, lapses: number): Promise<boolean>;
  /** Let the claim go, if `holder` still holds it. */
  releaseReissue(key: string, holder: string): Promise<void>;
  close(): Promise<void>;
}

/** One sign-in in flight (connect/signin.ts). */
export interface TicketRow {
  ticket: string; // the opaque id a link carries
  service: string;
  /** Who signs in: the account when it is known before the sign-in, else whom the grant
   *  is for. One open per service and key. */
  key: string;
  /** The agent the grant is for: its removal takes the ticket with it. */
  agentId?: string;
  /** What it binds and what its poll needs (signin.ts reads it). */
  extra: Record<string, unknown>;
  deadline: number; // epoch ms
}

const STATE_TTL_MS = 10 * 60 * 1000; // OAuth codes live ~10min; states match

export const SIGN_INS_DDL = `CREATE TABLE IF NOT EXISTS sign_ins (
  ticket   TEXT PRIMARY KEY,
  service  TEXT NOT NULL,
  key      TEXT NOT NULL,
  agent_id TEXT REFERENCES agents(agent_id) ON DELETE CASCADE,
  extra    TEXT NOT NULL,
  deadline INTEGER NOT NULL,
  settled  INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS sign_ins_open ON sign_ins (service, key) WHERE settled = 0;`;

export const CREDENTIALS_DDL = `CREATE TABLE IF NOT EXISTS credentials (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  agent_id   TEXT REFERENCES agents(agent_id) ON DELETE CASCADE,
  extra      TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`;

const REISSUES_DDL = `CREATE TABLE IF NOT EXISTS reissues (
  key    TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  lapses INTEGER NOT NULL
);`;

/** A GitHub grant's hosts (connect/github/connect.ts `GRANT_HOSTS`) as the raise to SQLite's
 *  v19 and Postgres's v10 finds and leaves them: a row the GitHub connector wrote (`github:`
 *  less its apps, fronted as `GH_TOKEN`) naming the API hosts alone names git's host as
 *  well. Literal, since a raise moves a store to what one version declared. A row whose
 *  hosts were written any other way is left as it was. */
export const GITHUB_RAISE = {
  from: ["api.github.com", "uploads.github.com"],
  to: ["github.com", "api.github.com", "uploads.github.com"],
};

/** The vault's seal (sealed.ts): one row, when its values are sealed — what wraps the
 *  org's data key (a Cloud KMS key's name, a key file's path), and the key wrapped. */
export const VAULT_SEAL_DDL = `CREATE TABLE IF NOT EXISTS vault_seal (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  wrapper    TEXT NOT NULL,
  wrapped    TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`;

/** Open the vault on the org's log.db (its own connection — WAL serves both). */
/** `now` is the clock the OAuth-state TTL is measured against (§9): a test ages a state
 *  by moving it rather than waiting ten minutes. */
export async function openCredentials(
  dir: string,
  opts: { now?: () => number } = {},
): Promise<Credentials & VaultRows> {
  const now = opts.now ?? Date.now;
  await Deno.mkdir(`${dir}/log`, { recursive: true });
  const db = new DatabaseSync(`${dir}/log/log.db`);
  db.exec(
    `PRAGMA busy_timeout=5000;
     PRAGMA journal_mode=WAL;
     PRAGMA foreign_keys=ON;
     ${AGENTS_DDL}
     ${CREDENTIALS_DDL}
     CREATE TABLE IF NOT EXISTS oauth_states (
       state   TEXT PRIMARY KEY,
       service TEXT NOT NULL,
       extra   TEXT,
       born    INTEGER NOT NULL,
       used    INTEGER NOT NULL DEFAULT 0
     );
     ${SIGN_INS_DDL}
     ${REISSUES_DDL}
     ${VAULT_SEAL_DDL}`,
  );
  // field-wise merge, in SQL: every top-level field of `b` lands WHOLE over `a`'s. The
  // inner patch first removes each field `b` names (json_patch alone would merge nested
  // objects), so a map a door rewrites is replaced, not merged; a field set to null is
  // removed (RFC 7396).
  const merge = (a: string, b: string) =>
    `json_patch(json_patch(${a}, (SELECT json_group_object(key, NULL) FROM json_each(${b}))), ${b})`;
  const putC = db.prepare(
    `INSERT INTO credentials (key, value, agent_id, extra, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = ${merge("value", "excluded.value")},
       agent_id = COALESCE(excluded.agent_id, agent_id),
       extra = CASE WHEN excluded.extra IS NULL THEN extra
                    ELSE ${merge("coalesce(extra, '{}')", "excluded.extra")} END,
       updated_at = excluded.updated_at`,
  );
  const getC = db.prepare("SELECT * FROM credentials WHERE key = ?");
  const listC = db.prepare(
    "SELECT * FROM credentials WHERE key LIKE ? ESCAPE '\\' ORDER BY key",
  );
  const dropC = db.prepare("DELETE FROM credentials WHERE key = ?");
  const putS = db.prepare(
    "INSERT INTO oauth_states (state, service, extra, born) VALUES (?, ?, ?, ?)",
  );
  const takeS = db.prepare(
    `UPDATE oauth_states SET used = 1
     WHERE state = ? AND service = ? AND used = 0 AND born > ?
     RETURNING extra`,
  );
  const sweepS = db.prepare("DELETE FROM oauth_states WHERE born <= ?");
  const prune = () => sweepS.run(now() - STATE_TTL_MS);
  prune();
  const putT = db.prepare(
    `INSERT OR IGNORE INTO sign_ins (ticket, service, key, agent_id, extra, deadline)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const openT = db.prepare("SELECT * FROM sign_ins WHERE service = ? AND key = ? AND settled = 0");
  const getT = db.prepare("SELECT * FROM sign_ins WHERE ticket = ? AND settled = 0");
  const allT = db.prepare("SELECT * FROM sign_ins WHERE settled = 0 ORDER BY deadline, ticket");
  const noteT = db.prepare(
    `UPDATE sign_ins SET extra = json_patch(extra, ?) WHERE ticket = ? AND settled = 0`,
  );
  const settleT = db.prepare("UPDATE sign_ins SET settled = 1 WHERE ticket = ? AND settled = 0");
  const sweepT = db.prepare("DELETE FROM sign_ins WHERE settled = 1 AND deadline <= ?");
  const claimR = db.prepare(
    `INSERT INTO reissues (key, holder, lapses) VALUES (?1, ?2, ?4)
     ON CONFLICT(key) DO UPDATE SET holder = excluded.holder, lapses = excluded.lapses
       WHERE reissues.lapses <= ?3`,
  );
  const releaseR = db.prepare("DELETE FROM reissues WHERE key = ? AND holder = ?");
  type RawTicket = {
    ticket: string;
    service: string;
    key: string;
    agent_id: string | null;
    extra: string;
    deadline: number;
  };
  const ticketOf = (r: RawTicket): TicketRow => ({
    ticket: r.ticket,
    service: r.service,
    key: r.key,
    ...(r.agent_id ? { agentId: r.agent_id } : {}),
    extra: JSON.parse(r.extra) as Record<string, unknown>,
    deadline: Number(r.deadline),
  });

  type RawRow = { key: string; value: string; agent_id: string | null; extra: string | null };
  const rowOf = (r: RawRow): CredentialRow => ({
    key: r.key,
    value: JSON.parse(r.value) as Record<string, string>,
    ...(r.agent_id ? { agentId: r.agent_id } : {}),
    ...(r.extra ? { extra: JSON.parse(r.extra) as Record<string, unknown> } : {}),
  });
  const read = (key: string): CredentialRow | null => {
    const r = getC.get(key) as RawRow | undefined;
    return r ? rowOf(r) : null;
  };
  const getS = db.prepare("SELECT wrapper, wrapped FROM vault_seal WHERE id = 1");
  const sealOf = () => (getS.get() as SealRow | undefined) ?? null;
  const offerS = db.prepare(
    `INSERT INTO vault_seal (id, wrapper, wrapped, updated_at) VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  );
  const setS = db.prepare(
    `INSERT INTO vault_seal (id, wrapper, wrapped, updated_at) VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET wrapper = excluded.wrapper, wrapped = excluded.wrapped,
       updated_at = excluded.updated_at`,
  );
  const dropS = db.prepare("DELETE FROM vault_seal");
  const allV = db.prepare("SELECT key, value FROM credentials ORDER BY key");
  const swapV = db.prepare(
    "UPDATE credentials SET value = ?, updated_at = ? WHERE key = ? AND value = ?",
  );

  return {
    put(row: CredentialRow): Promise<void> {
      const at = new Date().toISOString();
      putC.run(
        row.key,
        JSON.stringify(row.value),
        row.agentId ?? null,
        row.extra ? JSON.stringify(row.extra) : null,
        at,
        at,
      );
      return Promise.resolve();
    },

    get(key: string): Promise<CredentialRow | null> {
      return Promise.resolve(read(key));
    },

    list(prefix: string): Promise<CredentialRow[]> {
      const pattern = prefix.replace(/[\\%_]/g, (c) => `\\${c}`) + "%";
      return Promise.resolve((listC.all(pattern) as RawRow[]).map(rowOf));
    },

    delete(key: string): Promise<boolean> {
      return Promise.resolve(Number(dropC.run(key).changes) > 0);
    },

    mintState(service, extra): Promise<string> {
      prune();
      const state = crypto.randomUUID();
      putS.run(state, service, extra ? JSON.stringify(extra) : null, now());
      return Promise.resolve(state);
    },

    consumeState(service, state): Promise<Record<string, unknown> | null> {
      const r = takeS.get(state, service, now() - STATE_TTL_MS) as
        | { extra: string | null }
        | undefined;
      if (r === undefined) return Promise.resolve(null);
      return Promise.resolve(r.extra ? JSON.parse(r.extra) as Record<string, unknown> : {});
    },

    openTicket(row): Promise<{ row: TicketRow; opened: boolean }> {
      sweepT.run(now());
      const ticket = crypto.randomUUID();
      putT.run(
        ticket,
        row.service,
        row.key,
        row.agentId ?? null,
        JSON.stringify(row.extra),
        row.deadline,
      );
      const open = ticketOf(openT.get(row.service, row.key) as RawTicket);
      return Promise.resolve({ row: open, opened: open.ticket === ticket });
    },

    ticket(id): Promise<TicketRow | null> {
      const r = getT.get(id) as RawTicket | undefined;
      return Promise.resolve(r ? ticketOf(r) : null);
    },

    tickets(): Promise<TicketRow[]> {
      return Promise.resolve((allT.all() as RawTicket[]).map(ticketOf));
    },

    noteTicket(id, extra): Promise<void> {
      noteT.run(JSON.stringify(extra), id);
      return Promise.resolve();
    },

    settleTicket(id): Promise<boolean> {
      return Promise.resolve(Number(settleT.run(id).changes) > 0);
    },

    claimReissue(key, holder, at, lapses): Promise<boolean> {
      return Promise.resolve(Number(claimR.run(key, holder, at, lapses).changes) > 0);
    },

    releaseReissue(key, holder): Promise<void> {
      releaseR.run(key, holder);
      return Promise.resolve();
    },

    seal(): Promise<SealRow | null> {
      return Promise.resolve(sealOf());
    },

    offerSeal(row): Promise<SealRow> {
      offerS.run(row.wrapper, row.wrapped, new Date().toISOString());
      return Promise.resolve(sealOf()!);
    },

    async reseal(fn, seal): Promise<number> {
      // the new values are made before the write lock is taken, and land only over the
      // values they were made from: a value another process wrote meanwhile fails the
      // whole transaction, and the next open makes them again
      const next: [string, string, string][] = [];
      for (const r of allV.all() as { key: string; value: string }[]) {
        const after = JSON.stringify(await fn(r.key, JSON.parse(r.value)));
        if (after !== r.value) next.push([r.key, r.value, after]);
      }
      const at = new Date().toISOString();
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const [key, was, value] of next) {
          if (Number(swapV.run(value, at, key, was).changes) === 0) {
            throw new Error(`the vault's ${key} changed while it was being sealed`);
          }
        }
        if (seal === null) dropS.run();
        else if (seal !== undefined) setS.run(seal.wrapper, seal.wrapped, at);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      return next.length;
    },

    close(): Promise<void> {
      db.close();
      return Promise.resolve();
    },
  };
}
