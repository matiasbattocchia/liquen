/**
 * sshsig.test.ts — the signature ssh-keygen makes, made without it.
 */

import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { decodeBase64 } from "@std/encoding/base64";
import { newKey, pkcs8OfSeed, rawKey, sameKey, sshsig } from "./sshsig.ts";
import { hasSshKeygen, sshKeygenVerifies, sshsigFault } from "./testing.ts";

const COMMIT = new TextEncoder().encode(
  "tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n" +
    "author A <a@example.invalid> 1797767951 +0000\n" +
    "committer A <a@example.invalid> 1797767951 +0000\n\nfirst\n",
);

/** The seed of an unencrypted OpenSSH Ed25519 private key file (PROTOCOL.key): the first
 *  half of the private part of its one key. */
function seedOf(file: string): Uint8Array {
  const b = decodeBase64(file.split("\n").filter((l) => l && !l.startsWith("-----")).join(""));
  let at = "openssh-key-v1\0".length;
  const take = (buf: Uint8Array) => {
    const n = new DataView(buf.buffer).getUint32(at);
    const v = buf.slice(at + 4, at + 4 + n);
    at += 4 + n;
    return v;
  };
  take(b), take(b), take(b); // cipher, kdf, kdf options: none, none, empty
  at += 4; // one key
  take(b); // its public half
  const priv = take(b);
  at = 8; // the two check words
  take(priv), take(priv); // the type and the public key
  return take(priv).slice(0, 32);
}

Deno.test({
  name: "a signature is ssh-keygen's own, byte for byte, for the same key and message",
  ignore: !hasSshKeygen,
  async fn() {
    const dir = await Deno.makeTempDir();
    try {
      const made = await new Deno.Command("ssh-keygen", {
        args: ["-q", "-t", "ed25519", "-N", "", "-C", "a@example.invalid", "-f", `${dir}/k`],
        stdin: "null",
      }).output();
      assert(made.success);
      await Deno.writeFile(`${dir}/msg`, COMMIT);
      const signed = await new Deno.Command("ssh-keygen", {
        args: ["-q", "-Y", "sign", "-n", "git", "-f", `${dir}/k`, `${dir}/msg`],
        stdin: "null",
      }).output();
      assert(signed.success);
      const publicKey = (await Deno.readTextFile(`${dir}/k.pub`)).trim();
      const ours = await sshsig(
        pkcs8OfSeed(seedOf(await Deno.readTextFile(`${dir}/k`))),
        publicKey,
        "git",
        COMMIT,
      );
      assertEquals(ours, await Deno.readTextFile(`${dir}/msg.sig`));
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test("a fresh key's signature verifies, and not over another message, namespace or key", async () => {
  const { pkcs8, publicKey } = await newKey("a1@liquen");
  assert(publicKey.startsWith("ssh-ed25519 ") && publicKey.endsWith(" a1@liquen"));
  const armored = await sshsig(pkcs8, publicKey, "git", COMMIT);
  assertEquals(await sshsigFault(armored, publicKey, "git", COMMIT), null);
  assertEquals(
    await sshsigFault(armored, publicKey, "git", new TextEncoder().encode("tree x\n")),
    "the signature does not verify",
  );
  assertEquals(await sshsigFault(armored, publicKey, "file", COMMIT), "another namespace");
  const other = await newKey("a2@liquen");
  assertEquals(await sshsigFault(armored, other.publicKey, "git", COMMIT), "signed by another key");
  if (hasSshKeygen) {
    assert(await sshKeygenVerifies(armored, publicKey, "git", COMMIT));
    assert(!await sshKeygenVerifies(armored, other.publicKey, "git", COMMIT));
  }
});

Deno.test("a public key is its type and its bytes: the comment is not part of it", async () => {
  const { publicKey } = await newKey("a1@liquen");
  const [type, blob] = publicKey.split(" ");
  assertEquals(rawKey(publicKey)?.length, 32);
  assert(sameKey(publicKey, `${type} ${blob}`));
  assert(sameKey(publicKey, `${type} ${blob} someone else`));
  assert(!sameKey(publicKey, (await newKey("a1@liquen")).publicKey));
  for (const bad of ["", "ssh-rsa AAAA", `ssh-ed25519 ${blob.slice(0, -4)}`, "ssh-ed25519 !!"]) {
    assertEquals(rawKey(bad), null, bad);
    assert(!sameKey(bad, publicKey));
  }
  assertNotEquals(rawKey(publicKey), null);
});
