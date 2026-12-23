/**
 * secrets.test.ts — the secrets service: the key an agent signs with, and the guardrails
 * the root side holds a signature to.
 */

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { createSecrets, gitObject, SIGN_MOST_BYTES, signingKeyOf, summary } from "./secrets.ts";
import { storeAt } from "./store/mod.ts";
import { SEALED } from "./store/seal.ts";
import { membersAt, sshsigFault } from "./testing.ts";
import { newKey } from "./sshsig.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const b64 = (s: string) => encodeBase64(enc(s));

const TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const P1 = "1111111111111111111111111111111111111111";
const P2 = "2222222222222222222222222222222222222222";
const MERGE = `tree ${TREE}\nparent ${P1}\nparent ${P2}\n` +
  "author Ana <ana@example.invalid> 1797767951 -0300\n" +
  "committer Bo <bo@example.invalid> 1797767999 -0300\n" +
  "gpgsig -----BEGIN SSH SIGNATURE-----\n AAAA\n -----END SSH SIGNATURE-----\n" +
  "\nmerge the fix\n\nthe body, which no line carries\n";
const TAG = `object ${P1}\ntype commit\ntag v1.0\n` +
  "tagger Ana <ana@example.invalid> 1797767951 -0300\n\nthe first release\n";
const PUSH = "certificate version 0.1\npusher Ana <ana@example.invalid> 1797767951 -0300\n" +
  "pushee https://github.com/o/r.git\nnonce 1797767951-abc\n\n" +
  `${P1} ${P2} refs/heads/main\n`;

/** A vault on a fresh org's store, `vaultKey` sealing it, with agents a1 and a2. */
async function vaultAt(vaultKey?: string) {
  const dir = await Deno.makeTempDir();
  await membersAt(dir, "a1", "a2");
  const store = storeAt({ engine: "sqlite", dir, docs: "filesystem", vaultKey: vaultKey ?? null });
  return { dir, store, creds: await store.vault() };
}

Deno.test("a git object is told by its kind, the headers that say what it is, and its subject", () => {
  assertEquals(gitObject(enc(MERGE)), {
    kind: "commit",
    headers: [
      ["tree", TREE],
      ["parent", P1],
      ["parent", P2],
      ["author", "Ana <ana@example.invalid> 1797767951 -0300"],
      ["committer", "Bo <bo@example.invalid> 1797767999 -0300"],
    ],
    subject: "merge the fix",
  });
  assertEquals(
    summary(gitObject(enc(TAG))!),
    `tag · object ${P1} · type commit · tag v1.0 · ` +
      'tagger Ana <ana@example.invalid> 1797767951 -0300 · "the first release"',
  );
  assertEquals(
    summary(gitObject(enc(PUSH))!),
    "push certificate · pusher Ana <ana@example.invalid> 1797767951 -0300 · " +
      `pushee https://github.com/o/r.git · "${P1} ${P2} refs/heads/main"`,
  );
  // a commit with no message, and one whose tree is sha-256's
  assertEquals(gitObject(enc(`tree ${TREE}\nauthor A <a> 1 +0000\n\n`))?.subject, "");
  assertEquals(gitObject(enc(`tree ${"a".repeat(64)}\n\nx`))?.kind, "commit");
  for (
    const none of ["hello", `tree ${TREE.slice(1)}\n\nx`, "", `parent ${P1}\ntree ${TREE}\n\nx`]
  ) {
    assertEquals(gitObject(enc(none)), null, none);
  }
  // what a shell wrote reaches the log on one line, cut
  const loud = summary(gitObject(enc(`tree ${TREE}\nauthor \x1b[31mA\r\n\n${"s".repeat(300)}`))!);
  assert(![...loud].some((c) => c.charCodeAt(0) < 0x20), loud);
  assertStringIncludes(loud, "author ?[31mA?");
  assertStringIncludes(loud, `"${"s".repeat(200)}…"`);
});

Deno.test("an agent signs only with signing on, with one key of its own the vault keeps, and every signature is said", async () => {
  const { dir, store, creds } = await vaultAt();
  const lines: string[] = [];
  let on = false;
  const secrets = createSecrets({
    creds,
    signs: (a) => a === "a1" && on,
    say: (l) => lines.push(l),
  });
  const ask = { namespace: "git", payload: b64(MERGE) };
  try {
    assertEquals(await secrets.signingKey("a1"), null);
    await assertRejects(
      () => secrets.operate("a1", "sign", ask),
      Error,
      "signing is off for a1: agents.a1.sign (or shared.agents.sign) turns it on",
    );
    assertEquals(lines, [
      "[sign] a1 refused: signing is off for a1: agents.a1.sign (or shared.agents.sign) turns it on",
    ]);
    assertEquals(await creds.get(signingKeyOf("a1")), null); // off makes no key
    on = true;
    const publicKey = (await secrets.signingKey("a1"))!;
    assert(publicKey.startsWith("ssh-ed25519 ") && publicKey.endsWith(" a1@liquen"));
    // two asks at once find one key, and the vault keeps it
    const [x, y] = await Promise.all([secrets.signingKey("a1"), secrets.signingKey("a1")]);
    assertEquals([x, y], [publicKey, publicKey]);
    const row = await creds.get(signingKeyOf("a1"));
    assertEquals(row?.agentId, "a1");
    assertEquals(Object.keys(row!.value), ["private_key"]);
    assertEquals(row?.extra, { public_key: publicKey });
    assertEquals(lines.filter((l) => l.includes("a signing key made")).length, 1);
    // the key git names is the agent's, or absent: the signature verifies
    for (const key of [publicKey, publicKey.split(" ").slice(0, 2).join(" "), undefined]) {
      const out = await secrets.operate("a1", "sign", { ...ask, ...(key ? { key } : {}) }) as {
        signature: string;
      };
      assertEquals(await sshsigFault(out.signature, publicKey, "git", enc(MERGE)), null);
    }
    assertEquals(
      lines.at(-1),
      `[sign] a1 signed a commit · tree ${TREE} · parent ${P1} · parent ${P2} · ` +
        "author Ana <ana@example.invalid> 1797767951 -0300 · " +
        'committer Bo <bo@example.invalid> 1797767999 -0300 · "merge the fix"',
    );
    // a second service on the same vault, a restart, signs with the same key
    const again = createSecrets({ creds, signs: () => true, say: () => {} });
    assertEquals(await again.signingKey("a1"), publicKey);
    // turning it off keeps the key; the agent's removal takes it
    on = false;
    assertEquals(await secrets.signingKey("a1"), null);
    assert(await creds.get(signingKeyOf("a1")));
    const log = await store.log();
    await log.dropAgent("a1");
    await log.close();
    assertEquals(await creds.get(signingKeyOf("a1")), null);
  } finally {
    await creds.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the root side signs a git object in namespace git, under the cap, by the agent's key, and says each refusal", async () => {
  const { dir, creds } = await vaultAt();
  const lines: string[] = [];
  const secrets = createSecrets({ creds, signs: () => true, say: (l) => lines.push(l) });
  const refused = async (name: string, input: unknown, why: string) => {
    await assertRejects(() => secrets.operate("a1", name, input), Error, why);
    assertStringIncludes(lines.at(-1)!, why);
    assert(lines.at(-1)!.includes(" a1 refused: "), lines.at(-1));
  };
  try {
    const own = (await secrets.signingKey("a1"))!;
    const ask = { namespace: "git", payload: b64(MERGE) };
    await refused(
      "sign",
      { ...ask, namespace: "file" },
      'signs in namespace git alone, not "file"',
    );
    await refused("sign", { namespace: "git" }, "sign needs the payload, base64");
    await refused("sign", { ...ask, payload: "%%%" }, "the payload is not base64");
    await refused("sign", { ...ask, payload: b64("a file, not a commit") }, "and this is none");
    const big = `tree ${TREE}\n\n${"x".repeat(SIGN_MOST_BYTES)}`;
    await refused("sign", { ...ask, payload: b64(big) }, `past ${SIGN_MOST_BYTES} bytes`);
    // the cap holds on the decoded bytes too, a payload just under it signs
    const fits = `tree ${TREE}\n\n${"x".repeat(SIGN_MOST_BYTES - TREE.length - 7)}`;
    assertEquals(enc(fits).length, SIGN_MOST_BYTES);
    assert(await secrets.operate("a1", "sign", { ...ask, payload: b64(fits) }));
    // a key other than the agent's, its peer's included, is refused
    const peer = (await secrets.signingKey("a2"))!;
    for (const key of [peer, (await newKey("x")).publicKey, "not a key"]) {
      await refused("sign", { ...ask, key }, `and a1 signs with ${own}`);
    }
    await refused("verify", ask, 'no secret operation "verify": the service offers sign');
    await refused("sign", "payload", "sign takes a JSON object");
    assertEquals(lines.at(-1), "[sign] a1 refused: sign takes a JSON object");
  } finally {
    await creds.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a sealed vault keeps the private key sealed and the public half readable", async () => {
  const keys = await Deno.makeTempDir();
  const keyFile = `${keys}/vault.key`;
  await Deno.writeTextFile(keyFile, encodeBase64(crypto.getRandomValues(new Uint8Array(32))));
  await Deno.chmod(keyFile, 0o600);
  const { dir, store, creds } = await vaultAt(keyFile);
  try {
    const secrets = createSecrets({ creds, signs: () => true, say: () => {} });
    const publicKey = (await secrets.signingKey("a1"))!;
    const rows = await store.vaultRows();
    const row = await rows.get(signingKeyOf("a1"));
    await rows.close();
    assert(row!.value.private_key.startsWith(SEALED), row!.value.private_key);
    assertEquals(row!.extra?.public_key, publicKey);
    const out = await secrets.operate("a1", "sign", { namespace: "git", payload: b64(TAG) });
    assertEquals(
      await sshsigFault((out as { signature: string }).signature, publicKey, "git", enc(TAG)),
      null,
    );
  } finally {
    await creds.close();
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(keys, { recursive: true });
  }
});
