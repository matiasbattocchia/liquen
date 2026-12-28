/**
 * The Postgres adapter runs every store suite, against the database `LIQUEN_TEST_PG` names
 * (a connection URL: its password is a secret, so it rides the environment). Each store
 * is a schema of its own, dropped when its test ends. Without the variable the suites are
 * not registered, and one ignored test says so.
 *
 * Beside the suites, what is the engine's own: the functions the schema defines are the
 * code's rules restated in SQL, held here to the code's answers, and a store's schema is
 * set up once when two processes open it at the same moment.
 */

import { assertEquals, assertRejects } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { foldName } from "./names.ts";
import { digits } from "./roster.ts";
import { routedSession } from "../session.ts";
import { connect } from "./pg/sql.ts";
import { AGENT_ROLE, VERSION } from "./pg/schema.ts";
import { openPgDocs } from "./pg/docs.ts";
import { openPgLog } from "./pg/log.ts";
import type { Draft } from "../types.ts";

import { agentsSuite } from "./suite/agents.ts";
import { connectionsSuite } from "./suite/connections.ts";
import { credentialsSuite } from "./suite/credentials.ts";
import { docsSuite } from "./suite/docs.ts";
import { gatesSuite } from "./suite/gates.ts";
import { lockSuite } from "./suite/lock.ts";
import { logSuite } from "./suite/log.ts";
import { rosterSuite } from "./suite/roster.ts";
import { rulesSuite } from "./suite/rules.ts";
import { sweepSuite } from "./suite/sweep.ts";
import { retentionSuite } from "./suite/retention.ts";
import { sealSuite } from "./suite/seal.ts";
import { cast, postgres, postgresDocs } from "./suite/mod.ts";

const url = Deno.env.get("LIQUEN_TEST_PG");

if (url === undefined) {
  Deno.test({
    name: "postgres: the store suites run when LIQUEN_TEST_PG names a database",
    ignore: true,
    fn() {},
  });
} else {
  const pg = postgres(url);
  logSuite(pg);
  lockSuite(pg);
  agentsSuite(pg);
  connectionsSuite(pg);
  rulesSuite(pg);
  gatesSuite(pg);
  sweepSuite(pg);
  retentionSuite(pg);
  sealSuite(pg);
  rosterSuite(pg);
  credentialsSuite(pg);

  /** A store, opened, and a plain connection on its schema for `fn` to query. */
  const withSchema = async (fn: (sql: ReturnType<typeof connect>) => Promise<void>) => {
    const store = await pg.fresh();
    const log = await store.open();
    const sql = connect(url, store.schema);
    try {
      await fn(sql);
    } finally {
      await sql.end();
      await log.close();
      await store.drop();
    }
  };
  const one = async <T>(sql: ReturnType<typeof connect>, text: string, params: unknown[]) =>
    (await sql.unsafe(text, params as never[]))[0].v as T;

  Deno.test("fold is the name rule: case, accents and spacing folded as foldName folds them", async () => {
    await withSchema(async (sql) => {
      for (
        const s of [
          "Álvaro",
          "VERÓNICA  Prado",
          " Ibañez\tMarcos ",
          "Ünal Çelik",
          "Nguyễn Đức",
          "ÅSA",
          "مُحَمَّد", // Arabic harakat: marks outside the Latin combining blocks
          "हिन्दी", // Devanagari vowel signs, spacing marks
          "שָׁלוֹם", // Hebrew points
          "Ǆ ǅ ǆ", // no marks at all
        ]
      ) {
        assertEquals(await one(sql, "SELECT fold($1::text) AS v", [s]), foldName(s), s);
      }
    });
  });

  Deno.test("digits is the roster's handle rule", async () => {
    await withSchema(async (sql) => {
      for (const a of ["+54 9 11 555-0001", "549115550001", "ana@acme.co", "+", "", "(011) 4555"]) {
        assertEquals(await one(sql, "SELECT digits($1::text) AS v", [a]), digits(a), a);
      }
    });
  });

  Deno.test("routed is the routing function: the session a connection's traffic belongs to", async () => {
    await withSchema(async (sql) => {
      for (
        const [service, connection] of [["whatsapp", "549"], ["slack", "T1:U7"], [
          "local",
          "default",
        ]]
      ) {
        assertEquals(
          await one(sql, "SELECT routed($1::text, $2::text) AS v", [service, connection]),
          routedSession({ service, connection_address: connection }),
        );
      }
    });
  });

  Deno.test("json_patch merges as SQLite's does (RFC 7396)", async () => {
    const lite = new DatabaseSync(":memory:");
    try {
      await withSchema(async (sql) => {
        const cases: [string, string][] = [
          ['{"a":1}', '{"b":2}'],
          ['{"a":{"x":1,"y":2}}', '{"a":{"y":null,"z":3}}'],
          ['{"a":1}', '{"a":null}'],
          ['{"a":[1,2]}', '{"a":[3]}'],
          ['{"a":1}', '{"a":{"b":{"c":null,"d":1}}}'],
          ['{"state":"failed","attempts":1}', '{"state":"queued","queued_at":"t"}'],
          ["[1]", '{"a":1}'],
          ['{"a":1}', '"x"'],
        ];
        for (const [target, patch] of cases) {
          const want = (lite.prepare("SELECT json_patch(?, ?) AS v").get(target, patch) as {
            v: string;
          }).v;
          const got = await one<string>(sql, "SELECT json_patch($1::jsonb, $2::jsonb) AS v", [
            target,
            patch,
          ]);
          assertEquals(JSON.parse(got), JSON.parse(want), `${target} ⊕ ${patch}`);
        }
      });
    } finally {
      lite.close();
    }
  });

  Deno.test("two processes opening one store at once set it up once, and both run", async () => {
    const store = await pg.fresh();
    const [a, b] = await Promise.all([store.open(), store.open()]);
    try {
      await a.publish({
        ts: "2026-09-25T00:00:00Z",
        type: "message",
        envelope: { service: "local", connection_address: "org", conversation: { address: "c1" } },
        parts: [{ type: "text", kind: "text", text: "hola" }],
      });
      assertEquals((await b.read()).length, 1);
    } finally {
      await a.close();
      await b.close();
      await store.drop();
    }
  });

  Deno.test("the schema carries its version: a fresh store is stamped, a behind one raised, an ahead one refused", async () => {
    const store = await pg.fresh();
    const sql = connect(url, store.schema);
    const version = async () =>
      await one<number>(sql, "SELECT value::integer AS v FROM manifest WHERE key = 'schema'", []);
    try {
      const log = await store.open();
      // mail rows as a store before v4 filed them: by the other party, the subject in
      // `conversation_thread` (added below, once the rows are in)
      await log.upsertConnections([{ service: "google", address: "me@org.com" }]);
      await log.publish([
        {
          ts: "2026-09-25T00:00:00Z",
          type: "message",
          envelope: {
            service: "google",
            connection_address: "me@org.com",
            conversation: { address: "ana@x.com", kind: "direct" },
            external_id: "mail:m0@org.com",
          },
          parts: [{ type: "text", kind: "text", text: "please pay" }],
          extra: { google: { thread: "t1" } },
        },
        {
          ts: "2026-09-25T00:01:00Z",
          type: "message",
          payload: { action: "reply", ref_external_id: "mail:m0@org.com" },
          envelope: {
            service: "google",
            connection_address: "me@org.com",
            conversation: { address: "ana@x.com,bob@y.com", kind: "direct" },
            external_id: "mail:m1@x.com",
          },
          parts: [{ type: "text", kind: "text", text: "paid" }],
        },
      ]);
      await log.close();
      assertEquals(await version(), VERSION);
      await sql.unsafe("ALTER TABLE events ADD COLUMN conversation_thread text");
      await sql.unsafe("UPDATE events SET conversation_thread = 'Invoice 42'");
      // …and as a store before v9 kept its roster and its version: settings on the row, no
      // key from any table to it, the version in a table of its own
      await sql.unsafe(`
        ALTER TABLE agents ADD COLUMN provider text, ADD COLUMN model text,
          ADD COLUMN effort text, ADD COLUMN runs integer NOT NULL DEFAULT 1,
          ADD COLUMN settings jsonb;
        ALTER TABLE connections DROP CONSTRAINT connections_agent_id_fkey;
        ALTER TABLE memberships DROP CONSTRAINT memberships_agent_id_fkey;
        ALTER TABLE rules DROP CONSTRAINT rules_agent_id_fkey;
        ALTER TABLE credentials DROP CONSTRAINT credentials_agent_id_fkey;
        INSERT INTO agents (agent_id, mind, model, settings, created_at, updated_at)
          VALUES ('ana', 'mind@ana', 'claude-x', '{"since":"2026-11-01T00:00:00.000Z"}', 't', 't');
        INSERT INTO rules (agent_id, tool, action, updated_at)
          VALUES ('ana', 'send', 'allow', 't'), ('gone', 'send', 'allow', 't');
        INSERT INTO credentials (key, value, extra, created_at, updated_at) VALUES
          ('github:org', '{}', '{"env":"GH_TOKEN","hosts":["api.github.com","uploads.github.com"]}',
           't', 't'),
          ('token:gh', '{}', '{"env":"GH_TOKEN","hosts":["api.github.com","uploads.github.com"]}',
           't', 't');
        CREATE TABLE schema_version (version integer NOT NULL);
        INSERT INTO schema_version (version) VALUES (0);
        DELETE FROM manifest WHERE key = 'schema';`);
      await (await store.vault()).close(); // either opener raises the store
      assertEquals(await version(), VERSION);
      assertEquals(
        await one<number>(
          sql,
          "SELECT count(*)::integer AS v FROM pg_tables WHERE schemaname = $1::text AND tablename = 'schema_version'",
          [store.schema],
        ),
        0,
      );
      // the raise to v4 filed the thread at its root, the raise to v5 at the Gmail thread its
      // rows kept — a row that kept none follows its thread — keyed per mailbox, the raise
      // to v6 made the thread a `group`, and the raise to v7 took the subject's old column off
      assertEquals(
        await one<number>(
          sql,
          "SELECT count(*)::integer AS v FROM information_schema.columns " +
            "WHERE table_schema = $1::text AND table_name = 'events' " +
            "AND column_name = 'conversation_thread'",
          [store.schema],
        ),
        0,
      );
      const raised = await store.open();
      const rows = await raised.read({ types: ["message"] });
      assertEquals(rows.map((e) => e.envelope.conversation), [
        { address: "t1", kind: "group", name: "Invoice 42" },
        { address: "t1", kind: "group", name: "Invoice 42" },
      ]);
      assertEquals(rows.map((e) => e.envelope.external_id), [
        "mail:me@org.com:m0@org.com",
        "mail:me@org.com:m1@x.com",
      ]);
      assertEquals(rows[1].payload?.ref_external_id, "mail:me@org.com:m0@org.com");
      // the raise to v9: the roster keeps who and the floor its settings held, and what
      // named a gone agent went before the keys were laid
      assertEquals(await raised.agents(), [
        { agentId: "ana", mind: "mind@ana", since: "2026-11-01T00:00:00.000Z" },
      ]);
      assertEquals((await raised.remembered("ana")).length, 1);
      assertEquals((await raised.remembered("gone")).length, 0);
      await assertRejects(async () => {
        await raised.remember({ agentId: "ghost", tool: "send", action: "allow" });
      });
      await raised.close();
      // the raise to v10: a grant the GitHub connector wrote spends on github.com too, and a
      // row written any other way stays as it was
      assertEquals(
        (await sql.unsafe(
          "SELECT key, extra ->> 'hosts' AS hosts FROM credentials ORDER BY key",
        )).map((r) => ({ key: r.key, hosts: JSON.parse(r.hosts) })),
        [
          { key: "github:org", hosts: ["github.com", "api.github.com", "uploads.github.com"] },
          { key: "token:gh", hosts: ["api.github.com", "uploads.github.com"] },
        ],
      );
      await sql.unsafe("UPDATE manifest SET value = $1::text WHERE key = 'schema'", [
        String(VERSION + 1),
      ]);
      await assertRejects(() => store.open(), Error, `schema version ${VERSION + 1}`);
    } finally {
      await sql.end();
      await store.drop();
    }
  });

  Deno.test("a NUL in a draft lands as U+FFFD, in the text and in the parts alike", async () => {
    const store = await pg.fresh();
    const log = await store.open();
    try {
      const e = await log.publish({
        ts: "2026-09-25T00:00:00Z",
        type: "message",
        envelope: {
          service: "local",
          connection_address: "org",
          conversation: { address: "c1", name: "room\0one" },
        },
        parts: [{ type: "text", kind: "text", text: "a\0b" }],
      });
      await log.setDelivery(e!.id, { status: { state: "failed", error: "x\0y" } });
      const [found] = await log.read();
      assertEquals(found.parts, [{ type: "text", kind: "text", text: "a�b" }]);
      assertEquals(found.envelope.conversation.name, "room�one");
      assertEquals(found.status?.error, "x�y");
    } finally {
      await log.close();
      await store.drop();
    }
  });

  /* ── the docs table ─────────────────────────────────────────────────── */

  docsSuite(postgresDocs(url));

  /** The policy under the functions: the agent role, writing past `docs_write`'s own
   *  refusal, still lands nowhere it may not. */
  Deno.test("docs: the row-level policy holds a statement the functions never make", async () => {
    const store = await pg.fresh();
    const docs = await openPgDocs(url, { schema: store.schema });
    const sql = connect(url, store.schema);
    try {
      const as = (statement: string) =>
        sql.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL ROLE ${AGENT_ROLE}`);
          await tx.unsafe("SELECT set_config('liquen.agent', 'a1', true)");
          await tx.unsafe(statement);
        });
      await assertRejects(
        () =>
          as(`INSERT INTO docs (scope, owner, name, text, updated_at)
              VALUES ('system', '', 'x', 'x', 't')`),
        Error,
        "row-level security",
      );
      await assertRejects(
        () =>
          as(`INSERT INTO docs (scope, owner, name, text, updated_at)
              VALUES ('agent', 'a2', 'x', 'x', 't')`),
        Error,
        "row-level security",
      );
    } finally {
      await sql.end();
      await docs.close();
      await store.drop();
    }
  });

  /* ── the bucket's index ─────────────────────────────────────────────── */

  /** Supabase's `storage.objects`, its two columns the policy reads, stood in where the
   *  database has none and taken away after. */
  Deno.test("storage.objects: the agent reads an object of the org's bucket when an event it can read references it", async () => {
    const store = await pg.fresh();
    const sql = connect(url, store.schema);
    const [{ had }] = await sql.unsafe(
      "SELECT to_regclass('storage.objects') IS NOT NULL AS had",
    ) as unknown as { had: boolean }[];
    if (!had) {
      await sql.unsafe(`CREATE SCHEMA storage;
        CREATE TABLE storage.objects (bucket_id text, name text);
        ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY`);
    }
    const log = await openPgLog(url, { schema: store.schema, bucket: "org" });
    try {
      await sql.unsafe(
        `INSERT INTO storage.objects (bucket_id, name) VALUES
           ('org', 'media/a.png'), ('org', 'media/b.png'), ('org', 'media/loose.png'),
           ('elsewhere', 'media/a.png')`,
      );
      await cast(log);
      await log.upsertMemberships([
        { service: "local", connection: "default", conversation: "c1", agentId: "ana" },
        { service: "local", connection: "default", conversation: "c2", agentId: "bo" },
      ]);
      const carrying = (conversation: string, uri: string): Draft => ({
        ts: "2026-11-06T00:00:00Z",
        type: "message",
        envelope: {
          service: "local",
          connection_address: "default",
          conversation: { address: conversation },
        },
        parts: [{ type: "file", kind: "image", file: { mime_type: "image/png", uri } }],
      });
      await log.publish([
        carrying("c1", "storage://media/a.png"),
        carrying("c2", "storage://media/b.png"),
      ]);
      const reads = (
        agent: string,
        statement = "SELECT bucket_id || ':' || name AS v FROM storage.objects ORDER BY 1",
      ) =>
        sql.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL ROLE ${AGENT_ROLE}`);
          await tx.unsafe("SELECT set_config('liquen.agent', $1::text, true)", [agent]);
          return (await tx.unsafe(statement) as unknown as { v: string }[]).map((r) => r.v);
        });
      assertEquals(await reads("ana"), ["org:media/a.png"]);
      assertEquals(await reads("bo"), ["org:media/b.png"]);
      assertEquals(await reads(""), []);
      // the answer, never the rows
      await assertRejects(
        () => reads("ana", "SELECT id AS v FROM events"),
        Error,
        "permission denied",
      );
    } finally {
      await log.close();
      await sql.unsafe("DELETE FROM storage.objects WHERE bucket_id IN ('org', 'elsewhere')");
      if (!had) await sql.unsafe("DROP SCHEMA storage CASCADE");
      await sql.end();
      await store.drop();
    }
  });

  Deno.test("two processes merging different fields of one credential both survive", async () => {
    const store = await pg.fresh();
    const [a, b] = await Promise.all([store.vault(), store.vault()]);
    try {
      const n = 100;
      const writes = (vault: typeof a, field: string) =>
        (async () => {
          for (let i = 0; i < n; i++) {
            await vault.put({ key: "svc:org", value: { [field]: String(i) } });
          }
        })();
      await Promise.all([writes(a, "token"), writes(b, "app_token")]);
      assertEquals((await a.get("svc:org"))?.value, {
        token: String(n - 1),
        app_token: String(n - 1),
      });
    } finally {
      await a.close();
      await b.close();
      await store.drop();
    }
  });
}
