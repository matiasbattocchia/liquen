import { assertEquals } from "@std/assert";
import { socketOf } from "../../edge.ts";
import { openCredentials } from "../../store/credentials.ts";
import { type Log, openLog } from "../../store/log.ts";
import { fileStorage } from "../../store/storage.ts";
import { BRIDGES } from "../bridges.ts";
import type { BridgeKind } from "./kind.ts";
import { seam } from "./run.ts";
import { type Call, CAN, fakeBridge, type Route } from "./testing.ts";
import type { BridgeBatch } from "./wire.ts";

const ACCOUNT = "700100";
const SESSION = `${ACCOUNT}@acme`;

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
  const history = { since: "2026-12-01T00:00:00Z", until: "2026-12-20T00:00:00Z" };
  for (const kind of BRIDGES) {
    const { calls, said } = await running(
      kind,
      {
        "GET /capabilities": {
          ...CAN,
          history: { at_pairing: false, read: null },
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
      { history: { since: "2026-12-01T00:00:00Z", until: "2026-12-20T00:00:00Z" } },
      async ({ post }) => void await post({ messages: [stranger(1)] }),
    );
    const asked = calls.map((c) => c.path.slice(`/sessions/${SESSION}`.length));
    assertEquals(new Set(asked), new Set(["", "/chats", "/people/777000111"]));
    const [line] = said.filter((l) => l.includes("who a stranger is"));
    assertEquals([!!line, said.some((l) => l.includes("777000111"))], [true, false]);
  }
});
