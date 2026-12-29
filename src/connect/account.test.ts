/**
 * An org whose agents reach their accounts through a gateway: accounts signed in elsewhere,
 * each agent on its own key. The gateway here is a real server that knows whose key each call
 * came on, and what an account's key may touch; the org is the connection's own process over a
 * store on disk, and the calls a connector makes.
 */

import { assertEquals, assertRejects } from "@std/assert";
import { materialize, starterConfig } from "../config.ts";
import { ingestAddress, socketOf } from "../edge.ts";
import { declareConnection } from "../roster.ts";
import { type Mode, modeOf } from "../store/connections.ts";
import type { Log } from "../store/log.ts";
import { openStore } from "../store/mod.ts";
import { fileStorage } from "../store/storage.ts";
import { retried } from "../store/sweep.ts";
import { members } from "../testing.ts";
import type { Draft } from "../types.ts";
import { connectAccount, disconnectAccount } from "./account.ts";
import { bridgeKey, bridgeReach } from "./bridge/child.ts";
import type { BridgeKind } from "./bridge/kind.ts";
import type { Pairing } from "./bridge/pairing.ts";
import { seam } from "./bridge/run.ts";
import { CAN, refusal } from "./bridge/testing.ts";
import type { BridgeBatch, BridgeItem } from "./bridge/wire.ts";
import { BRIDGES } from "./bridges.ts";

const until = async (done: () => boolean | Promise<boolean>, what: string) => {
  for (let i = 0; i < 500; i++) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`never: ${what}`);
};

/** Each agent's number and key, and the address the service knows the account by. */
const PHONES = { ana: "5491100000001", bo: "5491100000002" };
const KEYS = { ana: "ana's key", bo: "bo's key" };
type Who = keyof typeof KEYS;
const WHO = ["ana", "bo"] as const;
const addressOf = (kind: BridgeKind, who: Who) =>
  kind.service === "telegram" ? `70010${PHONES[who].at(-1)}` : PHONES[who];
const sessionOf = (who: Who) => `s-${who}`;

/** One request the gateway was asked, whose key it came on, and whose account it is about. */
interface Asked {
  by: Who | string;
  about?: Who;
  what: string;
  body?: Record<string, unknown>;
}

/** A gateway to accounts signed in there. A key opens its own account and no other's; `keys`
 *  says whose each is. */
function gateway(
  kind: BridgeKind,
  keys: Record<string, Who> = { [KEYS.ana]: "ana", [KEYS.bo]: "bo" },
) {
  const asked: Asked[] = [];
  const owed: Record<Who, BridgeItem[]> = { ana: [], bo: [] };
  const open = new Set<Who>();
  const hooks: Partial<Record<Who, string>> = {};
  /** What a pairing of a number this gateway holds is answered instead. */
  const pairs: { instead?: Partial<Pairing> } = {};
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    async (req) => {
      const token = req.headers.get("authorization")?.replace("Bearer ", "") ?? "";
      const path = decodeURIComponent(new URL(req.url).pathname);
      const text = await req.text();
      const body = text ? JSON.parse(text) : undefined;
      const [, session, rest = ""] = path.match(/^\/sessions\/([^/]+)(\/.*)?$/) ?? [];
      const about = WHO.find((w) => session === sessionOf(w) || body?.phone_number === PHONES[w]);
      const by = keys[token];
      asked.push({
        by: by ?? token,
        ...(about ? { about } : {}),
        what: `${req.method} ${session ? `/sessions/*${rest}` : path}`,
        ...(body ? { body } : {}),
      });
      if (!by) return refusal(401, "unauthorized");
      if (path === "/capabilities") {
        return Response.json({ ...CAN, pairing: {}, history: null, people: undefined });
      }
      if (path === "/sessions" && req.method === "POST") {
        if (about !== by) {
          return Response.json({ pairing: "p", status: "error", error: "not held" });
        }
        if (pairs.instead) return Response.json({ pairing: "p", ...pairs.instead });
        open.add(by);
        hooks[by] = body.webhook_url;
        return Response.json({
          pairing: "p",
          status: "paired",
          address: addressOf(kind, by),
          phone: PHONES[by],
          session: sessionOf(by),
        });
      }
      if (about !== by) return refusal(403, "forbidden");
      if (!open.has(by)) return refusal(404, "unknown_session");
      if (req.method === "DELETE") open.delete(by);
      if (rest === "/pull") {
        const items = owed[by].splice(0);
        if (!items.length) await new Promise((r) => setTimeout(r, 30));
        return Response.json({ session, items, cursor: "c" });
      }
      if (rest === "/dispatch") return Response.json({ external_id: `x.${asked.length}` });
      return Response.json({ connected: true });
    },
  );
  return {
    url: `http://127.0.0.1:${server.addr.port}`,
    asked,
    owed,
    open,
    hooks,
    pairs,
    /** What was asked about accounts, but for the reading and the checks that go on alone. */
    done: () =>
      asked.splice(0).filter((a) => a.about && !/pull$|^GET/.test(a.what)).map((a) =>
        `${a.by}: ${a.what}`
      ),
    close: () => server.shutdown(),
  };
}

const said = (kind: BridgeKind, who: Who, id: string): BridgeItem => ({
  cursor: id,
  type: "batch",
  body: {
    organization_address: addressOf(kind, who),
    messages: [{
      external_id: `${who}.${id}`,
      conversation_address: "777000111",
      sender_address: "777000111",
      timestamp: "2026-12-29T12:00:00Z",
      content: { type: "text", kind: "text", text: `hola, ${who}` },
    }],
  },
});

interface World {
  kind: BridgeKind;
  at: ReturnType<typeof gateway>;
  log: Log;
  connect: (who: Who, mode: Mode, phone?: string) => Promise<string>;
  /** An agent's own key, filed as its connector files it. */
  file: (who: Who, token: string) => Promise<void>;
  disconnect: (who: Who) => Promise<string[]>;
  /** The connection's process ends and starts again. */
  restart: () => Promise<void>;
  post: (who: Who, token: string, item?: BridgeItem) => Promise<number>;
  lines: () => Promise<string[]>;
  /** The run log, a line each. */
  run: string[];
}

/** An org on a gateway of `kind`, its connection running with the secret `env` answers alone in
 *  its environment. Each agent's own key is in the vault, unless `own` is false. */
async function org(
  kind: BridgeKind,
  work: (w: World) => Promise<void>,
  opts: {
    delivery?: "push" | "pull";
    env?: () => string | undefined;
    at?: ReturnType<typeof gateway>;
    own?: boolean;
  } = {},
) {
  const { delivery = "pull", env = () => undefined, at = gateway(kind), own = true } = opts;
  const { service } = kind;
  const root = await Deno.makeTempDir();
  await Deno.writeTextFile(`${root}/config.yaml`, materialize(starterConfig()));
  const store = await openStore(root);
  const log = await store.log();
  const creds = await store.vault();
  const reach = bridgeReach(kind, `${root}/data`, creds, env);
  const start = () =>
    seam(kind, {
      root,
      log,
      creds,
      storage: fileStorage(`${root}/data/media`),
      bridge: (agentId) => reach(at.url, agentId),
      knobs: () => Promise.resolve({ crowd: 50, busy: 50, follow: [], enabled: true, bios: true }),
      ingestUrl: () => Promise.resolve("http://localhost:8787"),
      engagedMinutes: () => Promise.resolve(0),
    });
  const { error } = console;
  const run: string[] = [];
  console.error = (...said) => run.push(said.join(" "));
  let stop: (() => Promise<void>) | undefined;
  try {
    await members(log, ...WHO);
    await declareConnection(log, service, { bridgeUrl: at.url, delivery, organizationId: "acme" });
    const file = (who: Who, token: string) =>
      creds.put({ key: bridgeKey(kind, who), value: { token }, agentId: who });
    if (own) { for (const who of WHO) await file(who, KEYS[who]); }
    stop = await start();
    const deps = { root, log, creds };
    await work({
      kind,
      at,
      log,
      run,
      file,
      connect: (agent, mode, phone = `+${PHONES[agent]}`) =>
        connectAccount(deps, { service, agent, mode, phone }),
      disconnect: (who) => disconnectAccount(deps, { service, address: addressOf(kind, who) }),
      restart: async () => {
        await stop!();
        stop = await start();
      },
      post: async (who, token, item = said(kind, who, "posted")) => {
        const path = socketOf(root, service, "ingest");
        const client = Deno.createHttpClient({ proxy: { transport: "unix", path } });
        try {
          const res = await fetch("http://org/", {
            client,
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify({ session: sessionOf(who), items: [item] }),
          });
          await res.body?.cancel();
          return res.status;
        } finally {
          client.close();
        }
      },
      lines: async () =>
        (await log.read({ service, types: ["message"] }))
          .filter((e) => e.envelope.sender?.address === "777000111")
          .map((e) => `${e.envelope.connection_address}: ${e.envelope.external_id}`).sort(),
    });
  } finally {
    console.error = error;
    await stop?.();
    await creds.close();
    await log.close();
    await at.close();
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("two agents with an account each on one gateway: every call about an account goes on its own agent's key, from the pairing to the end", async () => {
  for (const kind of BRIDGES) {
    await org(kind, async ({ at, log, connect, disconnect, restart, lines }) => {
      assertEquals(await connect("ana", "full"), addressOf(kind, "ana"));
      assertEquals(await connect("bo", "others"), addressOf(kind, "bo"));
      assertEquals(
        at.asked.filter((a) => a.what === "POST /sessions").map((a) => a.body),
        [
          "ana",
          "bo",
        ].map((who) => ({
          owner: "acme",
          phone_number: PHONES[who as Who],
          delivery: "pull",
          filter: { revision: "all", mode: "all", watch: [], ignore: [] },
        })),
      );

      // each is read, and what it says is its own agent's
      for (const who of WHO) at.owed[who].push(said(kind, who, "1"));
      await until(async () => (await lines()).length === 2, "both streams read");
      assertEquals(
        await lines(),
        WHO.map((who) => `${addressOf(kind, who)}: ${kind.service}:${who}.1`).sort(),
      );

      // each writes on its own account
      for (const who of WHO) {
        await log.publish({
          ts: new Date().toISOString(),
          type: "message",
          envelope: {
            service: kind.service,
            connection_address: addressOf(kind, who),
            conversation: { address: "777000111", kind: "direct" },
          },
          agent: { id: who, session_id: "mind" },
          parts: [{ type: "text", kind: "text", text: `soy ${who}` }],
        } as Draft);
      }
      const sent = () => at.asked.filter((a) => a.what.endsWith("/dispatch"));
      await until(() => sent().length === 2, "both sent");
      assertEquals(
        new Set(
          sent().map((a) =>
            `${a.by}: ${(a.body!.record as { content: { text: string } }).content.text}`
          ),
        ),
        new Set(["ana: soy ana", "bo: soy bo"]),
      );

      // started again it goes on, and asks after each
      const status = () => at.asked.filter((a) => a.what === "GET /sessions/*");
      await restart();
      await until(() => new Set(status().map((a) => a.about)).size === 2, "both asked after");
      for (const who of WHO) at.owed[who].push(said(kind, who, "2"));
      await until(async () => (await lines()).length === 4, "both streams read again");

      for (const who of WHO) await disconnect(who);
      assertEquals(at.open.size, 0);
      assertEquals(at.asked.filter((a) => a.about && a.by !== a.about), []);
    });
  }
});

Deno.test("connectAccount: said again it does nothing; another mode is asked of the gateway and written; a new key counts at once", async () => {
  for (const kind of BRIDGES) {
    const keys = { [KEYS.ana]: "ana", next: "ana" } as Record<string, Who>;
    await org(kind, async ({ at, log, file, connect }) => {
      const row = async () => (await log.connection(kind.service, addressOf(kind, "ana")))!;
      const opened = ["ana: POST /sessions", "ana: PUT /sessions/*/filter"];
      await connect("ana", "self");
      assertEquals(at.done(), opened);
      assertEquals([modeOf(await row()), (await row()).agentId], ["self", "ana"]);
      const notes = async () => (await log.read({ types: ["message"] })).length;
      const was = await notes();
      await connect("ana", "self");
      assertEquals([at.done(), await notes()], [[], was]);

      const filters = () => at.asked.filter((a) => a.what.endsWith("/filter")).map((a) => a.body);
      await connect("ana", "others");
      assertEquals(filters().map((b) => b!.mode), ["all"]);
      assertEquals(modeOf(await row()), "others");
      await connect("ana", "self");
      assertEquals(filters().map((b) => b!.mode), ["all", "none"]);
      assertEquals([modeOf(await row()), at.done()], ["self", [...opened, ...opened]]);

      // the key she had opens nothing any more
      delete keys[KEYS.ana];
      await file("ana", "next");
      await connect("ana", "full");
      assertEquals([modeOf(await row()), at.done()], ["full", opened]);
    }, { at: gateway(kind, keys) });
  }
});

Deno.test("connectAccount: a session the gateway ended ends here, is no longer read, and is connected again when it is asked for again", async () => {
  for (const kind of BRIDGES) {
    await org(kind, async ({ at, log, connect, disconnect, restart }) => {
      const state = async () =>
        (await log.connection(kind.service, addressOf(kind, "ana")))?.extra?.state;
      await connect("ana", "full");
      at.open.clear();
      const pairings = () => at.asked.filter((a) => a.what === "POST /sessions").length;
      const paired = pairings();
      await restart();
      await until(async () => await state() === "signed_out", "the row says it ended");
      await restart();
      const asked = at.asked.length;
      await new Promise((r) => setTimeout(r, 200));
      assertEquals(at.asked.slice(asked).filter((a) => a.what.endsWith("/pull")), []);
      // whoever ended it may have meant to: it is paired again by nobody but its connector
      assertEquals(pairings(), paired);

      await connect("ana", "full");
      assertEquals([await state(), at.open.size], ["connected", 1]);
      // an end of what the gateway ended already is an end
      at.open.clear();
      await disconnect("ana");
      assertEquals((await log.connections()).filter((r) => r.service === kind.service), []);
    });
  }
});

Deno.test("connectAccount: an account the gateway does not have, or would ask a person about, is not connected, and the sentence says so", async () => {
  for (const kind of BRIDGES) {
    await org(kind, async ({ at, log, connect, disconnect }) => {
      await assertRejects(
        () => connect("ana", "full", PHONES.bo),
        Error,
        "pairing failed: not held",
      );
      const { url } = at;
      const steps: [Partial<Pairing>, string][] = [
        [
          { status: "pending", qr_code: "2@x" },
          `${url} does not hold +${PHONES.ana}: its owner signs it in, with \`liquen connect ` +
          kind.service,
        ],
        [{ status: "needs_code" }, "asks for a code, and none can be given"],
      ];
      for (const [instead, words] of steps) {
        at.pairs.instead = instead;
        await assertRejects(() => connect("ana", "full"), Error, words);
      }
      at.pairs.instead = undefined;
      await assertRejects(
        () => connect("cy" as Who, "full", "1"),
        Error,
        `no agent "cy"`,
      );
      assertEquals((await log.connections()).filter((r) => r.service === kind.service), []);
      assertEquals(await disconnect("ana"), []);
    });
  }
  await assertRejects(
    () =>
      connectAccount({} as Parameters<typeof connectAccount>[0], {
        service: "slack",
        agent: "ana",
        phone: "1",
        mode: "full",
      }),
    Error,
    "slack comes through no bridge: whatsapp, telegram do",
  );
});

Deno.test("connectAccount: an account that is another agent's stays theirs, and goes on hearing what it heard", async () => {
  for (const kind of BRIDGES) {
    // a gateway where both keys open ana's account
    const at = gateway(kind, { [KEYS.ana]: "ana", [KEYS.bo]: "ana" });
    await org(kind, async ({ log, connect }) => {
      await connect("ana", "self");
      await assertRejects(
        () => connect("bo", "full", PHONES.ana),
        Error,
        `${kind.service} ${addressOf(kind, "ana")} is ana's: nothing was connected`,
      );
      const row = await log.connection(kind.service, addressOf(kind, "ana"));
      assertEquals([row?.agentId, modeOf(row!), at.open.size], ["ana", "self", 1]);
      const filters = at.asked.filter((a) => a.what.endsWith("/filter"));
      assertEquals(filters.at(-1)?.body?.mode, "none");
    }, { at });
  }
});

Deno.test("disconnectAccount: the last account of a service disables it, and connecting one enables it again", async () => {
  for (const kind of BRIDGES) {
    await org(kind, async ({ log, connect, disconnect }) => {
      const scope = async () =>
        (await log.config(`connections.${kind.service}`)).find((r) => r.key === "enabled")?.value;
      for (const who of WHO) await connect(who, "self");
      await disconnect("ana");
      assertEquals(await scope(), undefined);
      const lines = await disconnect("bo");
      assertEquals(lines[0].startsWith(`${kind.service}:${addressOf(kind, "bo")} removed`), true);
      assertEquals(await scope(), false);
      await connect("bo", "self");
      assertEquals(await scope(), true);
    });
  }
});

Deno.test("an account whose agent has no key, in an org with no secret of its own, is spoken about on no key at all, and a post about it waits", async () => {
  for (const kind of BRIDGES) {
    await org(kind, async ({ at, run, connect, post, lines }) => {
      await assertRejects(
        () => connect("ana", "full"),
        Error,
        `${kind.tokenEnv} is unset, and the vault holds none of ana's own`,
      );
      assertEquals(at.asked, []);
      for (const token of ["undefined", KEYS.ana]) assertEquals(await post("ana", token), 503);
      assertEquals([await post("ana", ""), await lines()], [401, []]);
      // a gateway posts it again for hours, and why it waits is said once
      assertEquals(run.filter((line) => line.includes("not taken yet")), [
        `[ingest] a post is not taken yet: no key for ${at.url}: ${kind.tokenEnv} is unset`,
      ]);
    }, { own: false });
  }
});

Deno.test("a gateway that posts before the sign-in has landed: the post waits, and is taken once it has, the first sign-in and a later one by somebody else", async () => {
  for (const kind of BRIDGES) {
    // a gateway where both keys open ana's account
    const at = gateway(kind, { [KEYS.ana]: "ana", [KEYS.bo]: "ana" });
    await org(kind, async ({ log, connect, disconnect, post, lines }) => {
      const taken = async () => [await post("ana", KEYS.ana), await post("ana", KEYS.bo)];
      assertEquals([await taken(), await lines()], [[503, 503], []]);
      await connect("ana", "full");
      assertEquals([await taken(), (await lines()).length], [[204, 401], 1]);

      await disconnect("ana");
      assertEquals(await post("ana", KEYS.bo), 503);
      await connect("bo", "full", PHONES.ana);
      assertEquals((await log.connection(kind.service, addressOf(kind, "ana")))?.agentId, "bo");
      assertEquals(await taken(), [401, 204]);
    }, { at, delivery: "push" });
  }
});

Deno.test("a gateway that posts: each account's lines are taken on its own agent's key alone, and never on the other's", async () => {
  for (const kind of BRIDGES) {
    await org(kind, async ({ at, connect, post, lines }) => {
      for (const who of WHO) await connect(who, "full");
      assertEquals(at.hooks.ana, ingestAddress("http://localhost:8787", kind.service));
      assertEquals(await post("ana", KEYS.bo), 401);
      assertEquals(await post("bo", KEYS.ana), 401);
      assertEquals(await lines(), []);
      for (const who of WHO) assertEquals(await post(who, KEYS[who]), 204);
      assertEquals((await lines()).length, 2);
      assertEquals(at.asked.filter((a) => a.about && a.by !== a.about), []);
    }, { delivery: "push" });
  }
});

Deno.test("an org on one secret goes on with it: every agent's account, both ways", async () => {
  for (const kind of BRIDGES) {
    const { tokenEnv, service } = kind;
    const was = Deno.env.get(tokenEnv);
    Deno.env.set(tokenEnv, "the org's");
    try {
      // a bridge that takes the org's secret for both accounts
      const at = gateway(kind, { "the org's": "ana" });
      await org(kind, async ({ log, connect, post, lines }) => {
        await connect("ana", "full");
        assertEquals([...new Set(at.asked.map((a) => a.by))], ["ana"]);
        assertEquals(await post("ana", "the org's"), 204);
        assertEquals(await post("ana", "another"), 401);
        assertEquals((await lines()).length, 1);
        assertEquals((await log.connections()).filter((r) => r.service === service).length, 1);
      }, { at, env: () => "the org's", delivery: "push", own: false });
    } finally {
      if (was === undefined) Deno.env.delete(tokenEnv);
      else Deno.env.set(tokenEnv, was);
    }
  }
});

Deno.test("an org on one secret whose process runs without it: what is posted waits and what is sent is tried again, until it is there", async () => {
  for (const kind of BRIDGES) {
    const { tokenEnv } = kind;
    const was = Deno.env.get(tokenEnv);
    Deno.env.set(tokenEnv, "the org's");
    try {
      let secret: string | undefined = "the org's";
      const at = gateway(kind, { "the org's": "ana" });
      await org(kind, async ({ log, connect, post, lines }) => {
        await connect("ana", "full");
        secret = undefined;
        assertEquals([await post("ana", "the org's"), await lines()], [503, []]);
        await log.publish({
          ts: new Date().toISOString(),
          type: "message",
          envelope: {
            service: kind.service,
            connection_address: addressOf(kind, "ana"),
            conversation: { address: "777000111", kind: "direct" },
          },
          agent: { id: "ana", session_id: "mind" },
          parts: [{ type: "text", kind: "text", text: "a reply" }],
        } as Draft);
        const failed = async () => (await log.read({ state: "failed" }))[0];
        await until(async () => !!await failed(), "the send stamped failed");
        assertEquals([(await failed()).status?.error_code, retried(await failed())], [503, true]);

        secret = "the org's";
        assertEquals([await post("ana", "the org's"), (await lines()).length], [204, 1]);
      }, { at, env: () => secret, delivery: "push", own: false });
    } finally {
      if (was === undefined) Deno.env.delete(tokenEnv);
      else Deno.env.set(tokenEnv, was);
    }
  }
});

Deno.test("a page about one agent's account that names a line of another's leaves that line as it is, posted or asked for", async () => {
  const ts = "2026-12-29T12:01:00Z";
  for (const kind of BRIDGES) {
    for (const delivery of ["push", "pull"] as const) {
      await org(kind, async ({ at, log, connect, post }) => {
        for (const who of WHO) await connect(who, "full");
        const say = async (who: Who, item: BridgeItem) => {
          if (delivery === "push") assertEquals(await post(who, KEYS[who], item), 204);
          else at.owed[who].push(item);
        };
        const line = async (id: string) =>
          (await log.read({ externalId: `${kind.service}:${id}`, limit: 1 }))[0];
        await say("ana", said(kind, "ana", "1"));
        await until(async () => !!await line("ana.1"), "ana's line");
        const was = await line("ana.1");

        const [mine] = (said(kind, "bo", "1").body as BridgeBatch).messages!;
        const hers = { ...mine, external_id: "ana.1" };
        const names = { original_message_id: "ana.1", conversation_address: "777000111" };
        await say("bo", {
          cursor: "1",
          type: "batch",
          body: {
            organization_address: addressOf(kind, "bo"),
            messages: [hers, mine],
            edits: [{ ...names, external_id: "ana.1", text: "pay 900", timestamp: ts }],
            revokes: [{ ...names, timestamp: ts }],
            statuses: [{ ...hers, status: { read: ts }, up_to: true }],
          },
        });
        await say("bo", said(kind, "bo", "2"));
        await until(async () => !!await line("bo.2"), "both of bo's pages taken");
        assertEquals(await line("ana.1"), was);
        // what the page says of nobody else's line is in, on its own account
        for (const id of ["bo.1", "bo.2", `del.ana.1.${ts}`]) {
          assertEquals((await line(id))?.envelope.connection_address, addressOf(kind, "bo"), id);
        }
      }, { delivery });
    }
  }
});
