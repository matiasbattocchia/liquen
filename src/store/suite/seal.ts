import { assert, assertEquals, assertRejects } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { fileWrapper, SEALED } from "../seal.ts";
import { rewrap, unseal, VaultClosed } from "../sealed.ts";
import type { CredentialRow } from "../credentials.ts";
import { fakeKms } from "./kms.ts";
import { cast, type Store, type Substrate } from "./mod.ts";

export function sealSuite(s: Substrate): void {
  const KMS_KEY = "projects/acme/locations/global/keyRings/liquen/cryptoKeys/vault";

  /** A store, its roster cast, and a folder for key files, for the length of `fn`. */
  const withStore = async (fn: (store: Store, keys: string) => Promise<void>) => {
    const store = await s.fresh();
    const keys = await Deno.makeTempDir();
    const log = await store.open();
    try {
      await cast(log);
      await fn(store, keys);
    } finally {
      await log.close();
      await store.drop();
      await Deno.remove(keys, { recursive: true });
    }
  };

  /** A fresh key file, as `openssl rand -base64 32` writes one, readable by its owner. */
  const keyFile = async (dir: string, name: string) => {
    const path = `${dir}/${name}.key`;
    await Deno.writeTextFile(path, encodeBase64(crypto.getRandomValues(new Uint8Array(32))));
    await Deno.chmod(path, 0o600);
    return path;
  };

  const SLACK: CredentialRow = { key: "slack:T1:org", value: { token: "xoxb-the-secret" } };

  /** The fields a row keeps in the store: each sealed, or not. */
  const sealedFields = async (store: Store, key: string) => {
    const rows = await store.rows();
    try {
      const row = await rows.get(key);
      return Object.values(row!.value).map((v) => typeof v === "string" && v.startsWith(SEALED));
    } finally {
      await rows.close();
    }
  };

  Deno.test("seal: every secret is sealed at rest and reads back whole, field writes still merge, and KMS is called to wrap the key once and unwrap it at each open", async () => {
    const fake = fakeKms();
    try {
      await withStore(async (store) => {
        const vault = await store.sealed(KMS_KEY, fake.kms);
        await vault.put(SLACK);
        await vault.put({ key: SLACK.key, value: { app_token: "xapp-the-other" } });
        assertEquals((await vault.get(SLACK.key))?.value, {
          token: "xoxb-the-secret",
          app_token: "xapp-the-other",
        });
        assertEquals(await sealedFields(store, SLACK.key), [true, true]);
        const rows = await store.rows();
        assert(!JSON.stringify(await rows.list("")).includes("the-secret"));
        await rows.close();
        assertEquals(fake.calls, { encrypt: 1, decrypt: 0 });
        await vault.close();
        const again = await store.sealed(KMS_KEY, fake.kms);
        assertEquals((await again.list("slack:")).map((r) => r.value.token), ["xoxb-the-secret"]);
        assertEquals(fake.calls, { encrypt: 1, decrypt: 1 });
        await again.close();
      });
    } finally {
      await fake.close();
    }
  });

  Deno.test("seal: a sealed value moved to another row, or a plaintext one written into a sealed vault, is refused", async () => {
    await withStore(async (store, keys) => {
      const vault = await store.sealed(await keyFile(keys, "org"), undefined);
      await vault.put(SLACK);
      await vault.put({ key: "slack:T2:org", value: { token: "xoxb-another" } });
      const rows = await store.rows();
      const moved = (await rows.get(SLACK.key))!.value.token;
      await rows.put({ key: "slack:T2:org", value: { token: moved } });
      await rows.put({ key: "slack:T3:org", value: { token: "xoxb-planted" } });
      await rows.close();
      await assertRejects(() => vault.get("slack:T2:org"), Error, "was not sealed for it");
      await assertRejects(() => vault.get("slack:T3:org"), Error, "plaintext in a sealed vault");
      await vault.close();
    });
  });

  Deno.test("seal: a key that does not open the seal leaves the vault closed, saying why, while its sign-ins answer", async () => {
    const fake = fakeKms();
    try {
      await withStore(async (store, keys) => {
        const right = await keyFile(keys, "right");
        const sealed = await store.sealed(right, undefined);
        await sealed.put(SLACK);
        await sealed.close();
        const kept = await Deno.readFile(right);
        // each case leaves the key file as it found it
        const cases: [string | null, string, () => Promise<void>, () => Promise<void>][] = [
          [right, "does not open the vault's key", async () => {
            await Deno.writeTextFile(
              right,
              encodeBase64(crypto.getRandomValues(new Uint8Array(32))),
            );
          }, () => Deno.writeFile(right, kept)],
          [
            right,
            "cannot be read",
            () => Deno.rename(right, `${right}.away`),
            () => Deno.rename(`${right}.away`, right),
          ],
          [
            right,
            "readable by others",
            () => Deno.chmod(right, 0o644),
            () => Deno.chmod(right, 0o600),
          ],
          [KMS_KEY, `deployment.vaultKey names ${KMS_KEY}`, async () => {}, async () => {}],
          [null, "deployment.vaultKey is null", async () => {}, async () => {}],
        ];
        for (const [key, says, spoil, mend] of cases) {
          await spoil();
          const vault = await store.sealed(key, fake.kms);
          await mend();
          await assertRejects(() => vault.get(SLACK.key), VaultClosed, says);
          await assertRejects(() => vault.put(SLACK), VaultClosed, says);
          const { opened } = await vault.openTicket({
            service: "slack",
            key: says,
            extra: {},
            deadline: Date.now() + 60_000,
          });
          assert(opened);
          await vault.close();
        }
        // a KMS that refuses is a vault that stays closed, never one read in plaintext
        const other = await s.fresh();
        try {
          const first = await other.sealed(KMS_KEY, fake.kms);
          await first.put(SLACK);
          await first.close();
          fake.refuse(true);
          const vault = await other.sealed(KMS_KEY, fake.kms);
          await assertRejects(() => vault.get(SLACK.key), VaultClosed, "denied");
          await vault.close();
        } finally {
          await other.drop();
        }
      });
    } finally {
      await fake.close();
    }
  });

  Deno.test("seal: naming a key seals every value the vault held in plaintext, each field, at that open", async () => {
    await withStore(async (store, keys) => {
      const plain = await store.vault();
      const held: CredentialRow[] = [
        SLACK,
        { key: "google:ana@example.com", value: { refresh_token: "1//r", client_secret: "c" } },
        { key: "ai:anthropic", value: { api_key: "sk-ant-x" }, extra: { scopes: ["a"] } },
      ];
      for (const row of held) await plain.put(row);
      await plain.close();
      const vault = await store.sealed(await keyFile(keys, "org"), undefined);
      for (const row of held) {
        assertEquals(await sealedFields(store, row.key), Object.keys(row.value).map(() => true));
        assertEquals(await vault.get(row.key), row);
      }
      await vault.close();
    });
  });

  Deno.test("seal: unseal opens every value and drops the seal — the vault reads as one never sealed; rewrap moves the key and no value", async () => {
    await withStore(async (store, keys) => {
      const first = await keyFile(keys, "first");
      const second = await keyFile(keys, "second");
      const vault = await store.sealed(first, undefined);
      await vault.put(SLACK);
      await vault.close();
      const rows = await store.rows();
      await rewrap(rows, fileWrapper(first), fileWrapper(second));
      await assertRejects(
        async () => await (await store.sealed(first, undefined)).get(SLACK.key),
        VaultClosed,
      );
      const moved = await store.sealed(second, undefined);
      assertEquals(await moved.get(SLACK.key), SLACK);
      await moved.close();
      assertEquals(await unseal(rows, fileWrapper(second)), 1);
      assertEquals(await rows.seal(), null);
      assertEquals(await rows.get(SLACK.key), SLACK);
      await rows.close();
      const plain = await store.sealed(null, undefined);
      assertEquals(await plain.get(SLACK.key), SLACK);
      await plain.close();
    });
  });

  Deno.test("seal: a null vaultKey changes nothing — values kept as written, and no seal", async () => {
    await withStore(async (store) => {
      const vault = await store.sealed(null, undefined);
      await vault.put(SLACK);
      await vault.close();
      const rows = await store.rows();
      assertEquals(await rows.get(SLACK.key), SLACK);
      assertEquals(await rows.seal(), null);
      await rows.close();
    });
  });
}
