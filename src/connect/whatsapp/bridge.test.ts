import { assertEquals, assertRejects } from "@std/assert";
import type { CredentialRow } from "../../store/credentials.ts";
import { answering, bridgeEnv, bridgeReach, bridgeSocket, childToken } from "./bridge.ts";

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

Deno.test("childToken: none until minted, minted once, the same from then on", async () => {
  const creds = vault();
  assertEquals(await childToken(creds), "");
  const minted = await childToken(creds, true);
  assertEquals(minted.length > 0, true);
  assertEquals(await childToken(creds, true), minted);
  assertEquals(await childToken(creds), minted);
});

Deno.test("bridgeReach: a URL is someone else's bridge, on WA_BRIDGE_TOKEN", async () => {
  const reach = bridgeReach(
    "/org/data",
    vault(),
    (n) => n === "WA_BRIDGE_TOKEN" ? "shared" : undefined,
  );
  const bridge = await reach("http://bridge.example:8081");
  assertEquals(bridge.base, "http://bridge.example:8081");
  assertEquals(bridge.token, "shared");
  assertEquals(bridge.where, "http://bridge.example:8081");
});

Deno.test("bridgeReach: null is the bridge liquen runs, on its socket and the vault's bearer", async () => {
  const dir = await Deno.makeTempDir();
  await Deno.mkdir(`${dir}/run`);
  const creds = vault();
  const token = await childToken(creds, true);
  const seen: string[] = [];
  const server = Deno.serve(
    { path: bridgeSocket(dir), transport: "unix", onListen: () => {} },
    (req) => {
      seen.push(`${req.method} ${new URL(req.url).pathname} ${req.headers.get("authorization")}`);
      return new Response(null, { status: 404 });
    },
  );
  try {
    const bridge = await bridgeReach(dir, creds, () => "never read")(null);
    assertEquals(bridge.where, `${dir}/run/whatsapp.bridge.sock`);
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

Deno.test("bridgeReach: the bridge's absence is said, naming it", async () => {
  const dir = await Deno.makeTempDir();
  const bridge = await bridgeReach(dir, vault())(null);
  await assertRejects(
    () => bridge.fetch(`${bridge.base}/sessions/549`),
    Error,
    "cannot reach bridge",
  );
});

Deno.test("bridgeEnv: the store and the socket under the org's data, the pipe, and liquen's name", () => {
  assertEquals(bridgeEnv("/org/data", "t"), {
    DATABASE_URL: "file:/org/data/whatsapp/bridge.db",
    LISTEN_ADDR: "unix:/org/data/run/whatsapp.bridge.sock",
    BRIDGE_TOKEN: "t",
    EXIT_WITH_STDIN: "1",
    DEVICE_NAME: "liquen",
  });
});

Deno.test("answering: waits for the socket to answer", async () => {
  const path = `${await Deno.makeTempDir()}/b.sock`;
  const never = new Promise<Deno.CommandStatus>(() => {});
  const late = setTimeout(() => listener = Deno.listen({ transport: "unix", path }), 150);
  let listener: Deno.Listener | undefined;
  try {
    await answering(path, never, 5_000);
  } finally {
    clearTimeout(late);
    listener?.close();
  }
});

Deno.test("answering: a bridge that ends first is said, and so is one that stays silent", async () => {
  const path = `${await Deno.makeTempDir()}/b.sock`;
  const ended = Promise.resolve({ success: false, code: 1, signal: null } as Deno.CommandStatus);
  await assertRejects(
    () => answering(path, ended, 5_000),
    Error,
    "ended before it answered (code 1)",
  );
  const never = new Promise<Deno.CommandStatus>(() => {});
  await assertRejects(() => answering(path, never, 200), Error, "did not answer");
});
