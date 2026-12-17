import { assertEquals, assertRejects } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { encodeHex } from "@std/encoding/hex";
import { readKeyFile } from "./seal.ts";
import { sealSuite } from "./suite/seal.ts";
import { fakeKms } from "./suite/kms.ts";
import { sqlite } from "./suite/mod.ts";

sealSuite(sqlite);

Deno.test("with no metadata server, KMS is called with the application default credentials' token", async () => {
  const fake = fakeKms({ adc: true });
  const store = await sqlite.fresh();
  try {
    const key = "projects/acme/locations/global/keyRings/liquen/cryptoKeys/vault";
    const vault = await store.sealed(key, fake.kms);
    await vault.put({ key: "ai:anthropic", value: { api_key: "sk-ant-x" } });
    assertEquals((await vault.get("ai:anthropic"))?.value.api_key, "sk-ant-x");
    assertEquals(fake.calls, { encrypt: 1, decrypt: 0 });
    await vault.close();
  } finally {
    await store.drop();
    await fake.close();
  }
});

Deno.test("a key file anyone but its owner can read is refused; its owner's alone is read", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = `${dir}/vault.key`;
    await Deno.writeTextFile(path, encodeBase64(crypto.getRandomValues(new Uint8Array(32))));
    for (const mode of [0o644, 0o640, 0o604]) {
      await Deno.chmod(path, mode);
      await assertRejects(() => readKeyFile(path), Error, "readable by others");
    }
    await Deno.chmod(path, 0o600);
    assertEquals((await readKeyFile(path)).length, 32);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a key file reads as the bridge's SEALER_KEY_FILE does: the 32 bytes raw, as hex or in base64", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const key = crypto.getRandomValues(new Uint8Array(32));
    const forms: [string, Uint8Array | string][] = [
      ["raw", key],
      ["hex", `${encodeHex(key)}\n`],
      ["base64", `  ${encodeBase64(key)}\n`],
    ];
    for (const [name, body] of forms) {
      const path = `${dir}/${name}.key`;
      if (typeof body === "string") await Deno.writeTextFile(path, body, { mode: 0o600 });
      else await Deno.writeFile(path, body, { mode: 0o600 });
      assertEquals(await readKeyFile(path), key, name);
    }
    await Deno.writeTextFile(`${dir}/short.key`, "too short", { mode: 0o600 });
    await assertRejects(() => readKeyFile(`${dir}/short.key`), Error, "holds no 32-byte key");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
