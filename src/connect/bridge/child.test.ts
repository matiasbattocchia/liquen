import { assertEquals, assertRejects } from "@std/assert";
import type { CredentialRow } from "../../store/credentials.ts";
import { BRIDGES } from "../bridges.ts";
import { APP_KEY } from "../telegram/release.ts";
import {
  answering,
  bridgeEnv,
  bridgeReach,
  bridgeSocket,
  childToken,
  ingestToken,
  runnable,
} from "./child.ts";

const [WHATSAPP, TELEGRAM] = BRIDGES;

/** The vault, as the bridge's bearer reads and writes it. */
function vault() {
  const rows = new Map<string, CredentialRow>();
  return {
    rows,
    get: (key: string) => Promise.resolve(rows.get(key) ?? null),
    put: (row: CredentialRow) => {
      rows.set(row.key, { ...row, value: { ...rows.get(row.key)?.value, ...row.value } });
      return Promise.resolve();
    },
  };
}

Deno.test("childToken: none until minted, minted once, the same from then on, each bridge its own", async () => {
  const creds = vault();
  assertEquals(await childToken(WHATSAPP, creds), "");
  const minted = await childToken(WHATSAPP, creds, true);
  assertEquals(minted.length > 0, true);
  assertEquals(await childToken(WHATSAPP, creds, true), minted);
  assertEquals(await childToken(WHATSAPP, creds), minted);
  assertEquals(await childToken(TELEGRAM, creds), "");
});

Deno.test("bridgeReach: a URL is someone else's bridge, on the secret its service shares", async () => {
  const env = (n: string) => ({ WA_BRIDGE_TOKEN: "wa", TG_BRIDGE_TOKEN: "tg" })[n];
  const tokens: string[] = [];
  for (const kind of BRIDGES) {
    const bridge = await bridgeReach(kind, "/org/data", vault(), env)("http://bridge.example:8081");
    assertEquals(bridge.base, "http://bridge.example:8081");
    assertEquals(bridge.where, "http://bridge.example:8081");
    tokens.push(bridge.token);
  }
  assertEquals(tokens, ["wa", "tg"]);
});

Deno.test("bridgeReach: null is the bridge liquen runs, on its socket and the vault's bearer", async () => {
  const dir = await Deno.makeTempDir();
  await Deno.mkdir(`${dir}/run`);
  const creds = vault();
  const token = await childToken(TELEGRAM, creds, true);
  const seen: string[] = [];
  const server = Deno.serve(
    { path: bridgeSocket(TELEGRAM, dir), transport: "unix", onListen: () => {} },
    (req) => {
      seen.push(`${req.method} ${new URL(req.url).pathname} ${req.headers.get("authorization")}`);
      return new Response(null, { status: 404 });
    },
  );
  try {
    const bridge = await bridgeReach(TELEGRAM, dir, creds, () => "never read")(null);
    assertEquals(bridge.where, `${dir}/run/telegram.bridge.sock`);
    assertEquals(bridge.token, token);
    const res = await bridge.fetch(`${bridge.base}/sessions/549`, {
      headers: { authorization: `Bearer ${bridge.token}` },
    });
    await res.body?.cancel();
    assertEquals(res.status, 404);
    assertEquals(seen, [`GET /sessions/549 Bearer ${token}`]);
  } finally {
    await server.shutdown();
  }
});

Deno.test("bridgeReach: what a bridge can do is asked once for a while, and again when it did not say", async () => {
  let asked = 0;
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, () => {
    asked++;
    // ill, and then a proxy that has no route to it for a moment
    if (asked === 1) return Response.json({ code: "unavailable" }, { status: 503 });
    if (asked === 2) return new Response("no such page", { status: 404 });
    return Response.json({ contract: "2.1", people: {} });
  });
  try {
    const reach = bridgeReach(TELEGRAM, "/org/data", vault(), () => "t");
    const url = `http://127.0.0.1:${server.addr.port}`;
    for (let i = 0; i < 2; i++) {
      await assertRejects(async () => await (await reach(url)).can());
    }
    for (let i = 0; i < 3; i++) {
      assertEquals(await (await reach(url)).can(), { contract: "2.1", people: {} });
    }
    assertEquals(asked, 3);
  } finally {
    await server.shutdown();
  }
});

Deno.test("ingestToken: the vault's for the bridge liquen runs, the shared secret for another; none refuses to bind", async () => {
  const creds = vault();
  const own = await ingestToken(WHATSAPP, null, creds, () => "never read");
  assertEquals(own, await childToken(WHATSAPP, creds));
  assertEquals(await ingestToken(WHATSAPP, "http://b", creds, () => "shared"), "shared");
  await assertRejects(
    () => ingestToken(WHATSAPP, "http://b", creds, () => undefined),
    Error,
    "WA_BRIDGE_TOKEN unset",
  );
  await assertRejects(
    () => ingestToken(TELEGRAM, "http://b", creds, () => ""),
    Error,
    "TG_BRIDGE_TOKEN unset",
  );
});

Deno.test("runnable: a bridge of liquen's own needs a release and what it is started with; one someone else runs, neither", async () => {
  const creds = vault();
  const released = {
    ...TELEGRAM,
    release: "v1",
    sums: Object.fromEntries(
      ["linux-amd64", "linux-arm64", "darwin-amd64", "darwin-arm64"].map((p) => [p, "0"]),
    ),
  };
  await assertRejects(
    () => runnable({ ...released, release: null }, null, creds),
    Error,
    "connections.telegram.bridgeUrl, its token in TG_BRIDGE_TOKEN",
  );
  await assertRejects(
    () => runnable(released, null, creds),
    Error,
    "`liquen connect telegram app`",
  );
  await runnable({ ...released, release: null }, "http://bridge.example", creds);
  await creds.put({ key: APP_KEY, value: { api_id: "1", api_hash: "h" } });
  await runnable(released, null, creds);
});

Deno.test("bridgeEnv: the store and the socket under the org's data, the pipe, and liquen's name", async () => {
  assertEquals(bridgeEnv(WHATSAPP, "/org/data", "t"), {
    DATABASE_URL: "file:/org/data/whatsapp/bridge.db",
    LISTEN_ADDR: "unix:/org/data/run/whatsapp.bridge.sock",
    BRIDGE_TOKEN: "t",
    EXIT_WITH_STDIN: "1",
    DEVICE_NAME: "liquen",
  });
  // Telegram's signs in as the application the org keeps
  const creds = vault();
  await creds.put({ key: APP_KEY, value: { api_id: "1", api_hash: "h" } });
  assertEquals(await TELEGRAM.env!(creds), { TELEGRAM_APP_ID: "1", TELEGRAM_APP_HASH: "h" });
});

Deno.test("answering: waits for the socket to answer", async () => {
  const path = `${await Deno.makeTempDir()}/b.sock`;
  const never = new Promise<Deno.CommandStatus>(() => {});
  const late = setTimeout(() => listener = Deno.listen({ transport: "unix", path }), 150);
  let listener: Deno.Listener | undefined;
  try {
    await answering(WHATSAPP, path, never, 5_000);
  } finally {
    clearTimeout(late);
    listener?.close();
  }
});

Deno.test("answering: a bridge that ends first is said, and so is one that stays silent", async () => {
  const path = `${await Deno.makeTempDir()}/b.sock`;
  const ended = Promise.resolve({ success: false, code: 1, signal: null } as Deno.CommandStatus);
  await assertRejects(
    () => answering(TELEGRAM, path, ended, 5_000),
    Error,
    "the Telegram bridge ended before it answered (code 1)",
  );
  const never = new Promise<Deno.CommandStatus>(() => {});
  await assertRejects(() => answering(WHATSAPP, path, never, 200), Error, "did not answer");
});
