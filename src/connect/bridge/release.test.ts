import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { encodeHex } from "@std/encoding/hex";
import { BRIDGES } from "../bridges.ts";
import { bridgeBinary, buildOf, cacheHome, platformOf } from "./release.ts";

const [WHATSAPP, TELEGRAM] = BRIDGES;
const bytes = new TextEncoder().encode("#!/bin/sh\necho bridge\n");
const sum = encodeHex(await crypto.subtle.digest("SHA-256", bytes));
const RELEASE = { platform: "linux-amd64", release: "v9.9.9", sums: { "linux-amd64": sum } };

/** A release server: the bytes it hands out, and every URL it was asked for. */
function server(body: Uint8Array = bytes, status = 200) {
  const asked: string[] = [];
  const fetchApi = ((url: string) => {
    asked.push(url);
    return Promise.resolve(new Response(status === 200 ? body.slice() : "no", { status }));
  }) as typeof fetch;
  return { asked, fetchApi };
}

Deno.test("platformOf: Linux and macOS on amd64 and arm64, nothing else", () => {
  assertEquals(platformOf("linux", "x86_64"), "linux-amd64");
  assertEquals(platformOf("darwin", "aarch64"), "darwin-arm64");
  assertEquals(platformOf("windows", "x86_64"), null);
  assertEquals(platformOf("linux", "riscv64"), null);
});

Deno.test("every platform a release builds has its sum pinned, and a bridge with no release pins none", () => {
  for (const { release, sums } of BRIDGES) {
    assertEquals(
      Object.keys(sums).sort(),
      release === null ? [] : ["darwin-amd64", "darwin-arm64", "linux-amd64", "linux-arm64"],
    );
    for (const s of Object.values(sums)) assertEquals(/^[0-9a-f]{64}$/.test(s), true);
  }
});

Deno.test("cacheHome: XDG first, then the platform's own cache under HOME", () => {
  const env = (vars: Record<string, string>) => (n: string) => vars[n];
  assertEquals(cacheHome(env({ XDG_CACHE_HOME: "/x", HOME: "/h" }), "linux"), "/x/liquen");
  assertEquals(cacheHome(env({ HOME: "/h" }), "linux"), "/h/.cache/liquen");
  assertEquals(cacheHome(env({ HOME: "/h" }), "darwin"), "/h/Library/Caches/liquen");
});

Deno.test("bridgeBinary: fetched once, kept runnable, and the kept file serves after", async () => {
  const places = [];
  for (const kind of BRIDGES) {
    const cache = await Deno.makeTempDir();
    const { asked, fetchApi } = server();
    const path = await bridgeBinary(kind, { ...RELEASE, cache, fetchApi });
    assertEquals(await Deno.readFile(path), bytes);
    assertEquals((await Deno.stat(path)).mode! & 0o111, 0o111);
    assertEquals(await bridgeBinary(kind, { ...RELEASE, cache, fetchApi }), path);
    assertEquals(asked.length, 1);
    places.push([path.slice(cache.length), asked[0]]);
  }
  const url = (repo: string) =>
    `https://github.com/matiasbattocchia/${repo}/releases/download/v9.9.9/bridge-linux-amd64`;
  assertEquals(places, [
    ["/whatsmeow/v9.9.9/bridge-linux-amd64", url("open-bsp-whatsmeow")],
    ["/gotd/v9.9.9/bridge-linux-amd64", url("open-bsp-gotd")],
  ]);
});

Deno.test("bridgeBinary: a kept file that fails its sum is fetched again", async () => {
  const cache = await Deno.makeTempDir();
  const path = `${cache}/whatsmeow/v9.9.9/bridge-linux-amd64`;
  await Deno.mkdir(`${cache}/whatsmeow/v9.9.9`, { recursive: true });
  await Deno.writeTextFile(path, "half a file");
  const { asked, fetchApi } = server();

  await bridgeBinary(WHATSAPP, { ...RELEASE, cache, fetchApi });
  assertEquals(asked.length, 1);
  assertEquals(await Deno.readFile(path), bytes);
});

Deno.test("bridgeBinary: a download that is not the pinned bridge is refused and not kept", async () => {
  const cache = await Deno.makeTempDir();
  const { fetchApi } = server(new TextEncoder().encode("something else"));
  await assertRejects(
    () => bridgeBinary(TELEGRAM, { ...RELEASE, cache, fetchApi }),
    Error,
    "does not match",
  );
  assertEquals([...Deno.readDirSync(cache)], []);
});

Deno.test("bridgeBinary: a refusal from the release names the URL and its status", async () => {
  const cache = await Deno.makeTempDir();
  const { fetchApi } = server(bytes, 404);
  await assertRejects(
    () => bridgeBinary(WHATSAPP, { ...RELEASE, cache, fetchApi }),
    Error,
    "answered 404",
  );
});

Deno.test("buildOf: a machine with no build, and a bridge with no release, are told to name one", () => {
  assertThrows(
    () => buildOf(WHATSAPP, { ...RELEASE, platform: null }),
    Error,
    "connections.whatsapp.bridgeUrl, its token in WA_BRIDGE_TOKEN",
  );
  assertThrows(
    () => buildOf({ ...TELEGRAM, release: null }, { platform: "linux-amd64" }),
    Error,
    "names no release of open-bsp-gotd, so it has no Telegram bridge of its own to run",
  );
});
