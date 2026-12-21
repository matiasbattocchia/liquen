import { assert, assertEquals, assertRejects } from "@std/assert";
import { openCA } from "./ca.ts";

async function verify(caPath: string, certPem: string): Promise<{ ok: boolean; text: string }> {
  const tmp = await Deno.makeTempDir();
  const leaf = `${tmp}/leaf.crt`;
  await Deno.writeTextFile(leaf, certPem);
  const out = await new Deno.Command("openssl", {
    args: ["verify", "-CAfile", caPath, leaf],
    stdout: "piped",
    stderr: "piped",
  }).output();
  const text = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
  await Deno.remove(tmp, { recursive: true });
  return { ok: out.success, text };
}

/** The cert's human-readable dump (for SAN inspection). */
async function certText(certPem: string): Promise<string> {
  const tmp = await Deno.makeTempDir();
  const leaf = `${tmp}/leaf.crt`;
  await Deno.writeTextFile(leaf, certPem);
  const out = await new Deno.Command("openssl", {
    args: ["x509", "-in", leaf, "-noout", "-text"],
    stdout: "piped",
    stderr: "null",
  }).output();
  await Deno.remove(tmp, { recursive: true });
  return new TextDecoder().decode(out.stdout);
}

Deno.test("openCA: mints a leaf that verifies against the CA and names the host", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const ca = await openCA(dir);
    const leaf = await ca.leafFor("www.googleapis.com");
    assert(leaf.cert.includes("BEGIN CERTIFICATE"));
    assert(leaf.key.includes("PRIVATE KEY"));
    const v = await verify(ca.caPath, leaf.cert);
    assert(v.ok, `chain should verify: ${v.text}`);
    // the SAN carries the host — the client checks it against the tunnel target
    const text = await certText(leaf.cert);
    assert(text.includes("DNS:www.googleapis.com"), "SAN must name the host");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("openCA: the CA persists — reopening reuses the same root", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const first = await openCA(dir);
    const caPem = await Deno.readTextFile(first.caPath);
    const second = await openCA(dir);
    assertEquals(await Deno.readTextFile(second.caPath), caPem); // not regenerated
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("openCA: each install mints a root of its own, its key readable by the owner alone", async () => {
  const [one, two] = [await Deno.makeTempDir(), await Deno.makeTempDir()];
  try {
    const [a, b] = [await openCA(one), await openCA(two)];
    assert(await Deno.readTextFile(a.caPath) !== await Deno.readTextFile(b.caPath));
    assertEquals((await Deno.stat(`${one}/log/ca.key`)).mode! & 0o777, 0o600);
    const text = await certText(await Deno.readTextFile(a.caPath));
    assert(text.includes("CA:TRUE"), "the root must be a CA");
    // a leaf from one install does not verify against the other's root
    assert(!(await verify(b.caPath, (await a.leafFor("api.github.com")).cert)).ok);
  } finally {
    await Deno.remove(one, { recursive: true });
    await Deno.remove(two, { recursive: true });
  }
});

Deno.test("openCA: a pair missing its key is minted anew", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const first = await openCA(dir);
    const caPem = await Deno.readTextFile(first.caPath);
    await Deno.remove(`${dir}/log/ca.key`);
    const second = await openCA(dir);
    assert(await Deno.readTextFile(second.caPath) !== caPem);
    assert((await verify(second.caPath, (await second.leafFor("x.io")).cert)).ok);
    // the certificate where the shells read it, the key apart, no scratch left in either
    assertEquals([...Deno.readDirSync(`${dir}/system`)].map((e) => e.name), ["ca.pem"]);
    assertEquals([...Deno.readDirSync(`${dir}/log`)].map((e) => e.name), ["ca.key"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("openCA: a key under system/, where every shell reads, moves out to log/ and the root stays", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const first = await openCA(dir);
    const caPem = await Deno.readTextFile(first.caPath);
    // the key where every shell reads it, and another one already in log/
    await Deno.rename(`${dir}/log/ca.key`, `${dir}/system/ca.key`);
    const other = await Deno.makeTempDir();
    await openCA(other);
    await Deno.copyFile(`${other}/log/ca.key`, `${dir}/log/ca.key`);
    await Deno.remove(other, { recursive: true });
    const second = await openCA(dir);
    assertEquals(await Deno.readTextFile(second.caPath), caPem); // not minted anew
    assertEquals(await Deno.stat(`${dir}/system/ca.key`).catch(() => null), null);
    assertEquals((await Deno.stat(`${dir}/log/ca.key`)).mode! & 0o777, 0o600);
    // the key that signs is the certificate's own
    assert((await verify(second.caPath, (await second.leafFor("x.io")).cert)).ok);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("openCA: the same host is minted once (cached)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const ca = await openCA(dir);
    const [a, b] = await Promise.all([
      ca.leafFor("x.googleapis.com"),
      ca.leafFor("x.googleapis.com"),
    ]);
    assertEquals(a.cert, b.cert); // one mint, shared
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("openCA: a bogus host is refused, not shelled out", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const ca = await openCA(dir);
    await assertRejects(() => ca.leafFor("evil/../$(whoami)"), Error, "refusing");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
