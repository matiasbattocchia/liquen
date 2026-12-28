import { assertEquals } from "@std/assert";
import { socketOf } from "../../edge.ts";
import { GRANT_NOTES } from "../../store/connections.ts";
import { openCredentials } from "../../store/credentials.ts";
import { type Log, openLog } from "../../store/log.ts";
import { fileStorage } from "../../store/storage.ts";
import type { Draft, MessageEvent } from "../../types.ts";
import { BRIDGES } from "../bridges.ts";
import type { BridgeKind } from "./kind.ts";
import { grantSender } from "./pairing.ts";
import { seam } from "./run.ts";
import { type Call, CAN, fakeBridge, refusal, type Route } from "./testing.ts";
import type { BridgeBatch } from "./wire.ts";

const ACCOUNT = "700100";
const SESSION = `${ACCOUNT}@acme`;
const history = {
  since: "2026-12-01T00:00:00Z",
  opened: "2026-12-19T23:58:00Z",
  until: "2026-12-20T00:00:00Z",
};

/** A connection of `kind` running over its own log, with ana's account signed in to a bridge
 *  with these routes; `post` hands it a batch, as the bridge would. Answers what the bridge
 *  was asked and what the run log said, once it has stopped. */
async function running(
  kind: BridgeKind,
  routes: Record<string, Route>,
  extra: Record<string, unknown>,
  work: (at: { log: Log; post: (batch: Partial<BridgeBatch>) => Promise<number> }) => Promise<void>,
): Promise<{ calls: Call[]; said: string[] }> {
  const root = await Deno.makeTempDir();
  const log = await openLog(`${root}/data/log`);
  const creds = await openCredentials(`${root}/data`);
  const { bridge, calls } = fakeBridge({
    [`GET /sessions/${SESSION}`]: { connected: true },
    ...routes,
  });
  const said: string[] = [];
  const { error } = console;
  console.error = (...words: unknown[]) => void said.push(words.map(String).join(" "));
  try {
    await log.putAgents([{ agentId: "ana", mind: "mind@ana" }]);
    await log.upsertConnections([{
      service: kind.service,
      address: ACCOUNT,
      agentId: "ana",
      extra: { state: "connected", name: "Ana", session: SESSION, ...extra },
    }]);
    const stop = await seam(kind, {
      root,
      log,
      creds,
      storage: fileStorage(`${root}/data/media`),
      bridge: () => Promise.resolve(bridge),
      token: "tok",
      knobs: () => Promise.resolve({ crowd: 50, busy: 50, follow: [], enabled: true, bios: true }),
      ingestUrl: () => Promise.resolve("http://localhost:8787"),
      engagedMinutes: () => Promise.resolve(0),
    });
    const path = socketOf(root, kind.service, "ingest");
    const client = Deno.createHttpClient({ proxy: { transport: "unix", path } });
    try {
      await work({
        log,
        post: async (batch) => {
          const body = { organization_address: ACCOUNT, ...batch };
          const res = await fetch("http://bridge/", {
            client,
            method: "POST",
            headers: { authorization: "Bearer tok" },
            body: JSON.stringify({
              session: SESSION,
              items: [{ cursor: "1", type: "batch", body }],
            }),
          });
          await res.body?.cancel();
          return res.status;
        },
      });
    } finally {
      client.close();
      await stop();
    }
    return { calls, said };
  } finally {
    console.error = error;
    await creds.close();
    await log.close();
    await Deno.remove(root, { recursive: true });
  }
}

const stranger = (i: number) => ({
  external_id: `x.${i}`,
  conversation_address: `77700011${i}`,
  sender_address: `77700011${i}`,
  timestamp: "2026-12-27T12:00:00Z",
  content: { type: "text" as const, kind: "text", text: "hola" },
});

Deno.test("a bridge that reads no history and tells of nobody is asked for neither, and nothing is said of it", async () => {
  for (const kind of BRIDGES) {
    const { calls, said } = await running(
      kind,
      {
        "GET /capabilities": {
          ...CAN,
          history: { read: null },
          people: undefined,
        },
      },
      { history }, // owed by a sign-in to a bridge that did
      async ({ log, post }) => {
        const messages = [1, 2, 3].map(stranger);
        assertEquals(await post({ messages }), 204);
        const lines = await log.read({ service: kind.service, types: ["message"] });
        assertEquals(lines.map((e) => e.envelope.conversation.address), [
          "777000111",
          "777000112",
          "777000113",
        ]);
        assertEquals(lines.map((e) => e.extra), [undefined, undefined, undefined]);
      },
    );
    // the probe alone
    assertEquals(
      new Set(calls.map((c) => `${c.method} ${c.path}`)),
      new Set([`GET /sessions/${SESSION}`]),
    );
    assertEquals(said.filter((line) => /7770001|history|who|FAILED/.test(line)), []);
  }
});

Deno.test("a bridge that does both is asked for the history owed and for who a stranger is, whose address no line of the run log names", async () => {
  for (const kind of BRIDGES) {
    const { calls, said } = await running(
      kind,
      {
        [`GET /sessions/${SESSION}/chats`]: { chats: [] },
        [`GET /sessions/${SESSION}/people/777000111`]: () =>
          Response.json({ code: "internal", message: "no" }, { status: 500 }),
      },
      { history },
      async ({ post }) => void await post({ messages: [stranger(1)] }),
    );
    const asked = calls.map((c) => c.path.slice(`/sessions/${SESSION}`.length));
    assertEquals(new Set(asked), new Set(["", "/chats", "/people/777000111"]));
    const [line] = said.filter((l) => l.includes("who a stranger is"));
    assertEquals([!!line, said.some((l) => l.includes("777000111"))], [true, false]);
  }
});

Deno.test("a file whose type its sender wrote in characters no header takes is a line that says what it was, and the lines behind it land, posted or asked for", async () => {
  // a server that answers as a bridge does, the type as it was written, read by the real fetch
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const file = `http://127.0.0.1:${listener.addr.port}/`;
  const mime_type = "application/pdf\x01";
  const serving = (async () => {
    for await (const conn of listener) {
      await conn.read(new Uint8Array(4096));
      const head = `HTTP/1.1 200 OK\r\nContent-Type: ${mime_type}\r\nContent-Length: 4\r\n\r\n`;
      await conn.write(new TextEncoder().encode(`${head}%PDF`));
      conn.close();
    }
  })();
  const document = {
    ...stranger(1),
    content: {
      type: "file" as const,
      kind: "document",
      text: "firmado",
      file: { mime_type, uri: "media/m1", name: "contrato.pdf", size: 4 },
    },
  };
  const messages = [document, { ...document, ...stranger(1), external_id: "x.2" }];
  const items = [{ cursor: "1", type: "batch", body: { organization_address: ACCOUNT, messages } }];
  try {
    for (const kind of BRIDGES) {
      for (const delivery of ["push", "pull"]) {
        const media = `GET /sessions/${SESSION}/media/m1`;
        const { calls, said } = await running(
          kind,
          {
            [media]: async () => await fetch(file),
            [`POST /sessions/${SESSION}/pull`]: async (call: Call) => {
              const first = (call.body as { after: string }).after === "";
              if (!first) await new Promise((r) => setTimeout(r, 50));
              return { session: SESSION, items: first ? items : [], cursor: "1" };
            },
          },
          { delivery },
          async ({ log, post }) => {
            if (delivery === "push") assertEquals(await post({ messages }), 204);
            const lines = async () =>
              await log.read({ service: kind.service, types: ["message"] }) as MessageEvent[];
            for (let i = 0; i < 100 && (await lines()).length < 2; i++) {
              await new Promise((r) => setTimeout(r, 20));
            }
            assertEquals((await lines()).map((e) => e.parts), [
              [{
                type: "data",
                kind: "media_placeholder",
                data: { mime_type, name: "contrato.pdf", size: 4 },
                text: "firmado",
              }],
              [{ type: "text", kind: "text", text: "hola" }],
            ]);
          },
        );
        assertEquals(calls.filter((c) => c.path.endsWith("/media/m1")).length, 1);
        assertEquals(said.filter((l) => l.includes("contrato.pdf is not to be had")).length, 1);
      }
    }
  } finally {
    listener.close();
    await serving;
  }
});

Deno.test("a bridge that for a moment does not say what it serves ends no history being read", async () => {
  for (const kind of BRIDGES) {
    let says = true;
    const reading = Promise.withResolvers<void>();
    const page = Promise.withResolvers<void>();
    const { calls } = await running(
      kind,
      {
        "GET /capabilities": () => says ? CAN : refusal(503, "not_connected"),
        [`GET /sessions/${SESSION}/chats`]: {
          chats: [{ address: "777000111", kind: "direct" }],
        },
        [`GET /sessions/${SESSION}/chats/777000111/messages`]: async () => {
          reading.resolve();
          await page.promise;
          return { batch: { organization_address: ACCOUNT, messages: [] } };
        },
      },
      { history },
      async ({ log }) => {
        await reading.promise;
        says = false;
        // a sign-in's note, on which the readers are brought in line with the rows
        await log.publish({
          ts: new Date().toISOString(),
          type: "message",
          envelope: {
            service: kind.service,
            connection_address: ACCOUNT,
            conversation: { address: GRANT_NOTES },
            sender: { address: grantSender(kind.service) },
          },
          parts: [{ type: "text", kind: "text", text: "connected" }],
        } as Draft);
        await new Promise((r) => setTimeout(r, 100));
        page.resolve();
        const read = async () => {
          const row = await log.connection(kind.service, ACCOUNT);
          return (row?.extra?.history as { read?: string }).read;
        };
        for (let i = 0; i < 100 && await read() === undefined; i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assertEquals(await read(), history.until);
      },
    );
    assertEquals(calls.filter((c) => c.path.endsWith("/chats")).length, 1);
  }
});
