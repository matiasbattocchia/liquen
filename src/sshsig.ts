/**
 * sshsig.ts — an Ed25519 key in OpenSSH's terms, and the signature `ssh-keygen -Y sign` makes
 * with one (OpenSSH's PROTOCOL.sshsig), which is what git reads as an ssh signature (§9, the
 * secrets service). Pure: WebCrypto and bytes, no store and no process.
 *
 * The signature is a blob, armored:
 *
 *   byte[6] "SSHSIG" · uint32 1 · string publickey · string namespace · string reserved ("")
 *   · string hash_algorithm ("sha512") · string signature
 *
 * where `signature` is the key's signature, in SSH's own encoding, over
 *
 *   byte[6] "SSHSIG" · string namespace · string reserved · string hash_algorithm
 *   · string H(message)
 *
 * A `string` is a uint32 length, big-endian, then its bytes. Ed25519 signs the same bytes to
 * the same signature, so a signature made here is byte for byte the one ssh-keygen makes with
 * the same key over the same message.
 */

import { decodeBase64, encodeBase64 } from "@std/encoding/base64";

/** The only key type there is here. */
export const KEY_TYPE = "ssh-ed25519";
/** What a message is hashed with before it is signed; ssh-keygen's default. */
export const HASH = "sha512";

const MAGIC = new TextEncoder().encode("SSHSIG");
const VERSION = 1;
const BEGIN = "-----BEGIN SSH SIGNATURE-----";
const END = "-----END SSH SIGNATURE-----";
/** ssh-keygen wraps the armor's base64 at this many columns. */
const WRAP = 70;
/** What a PKCS #8 Ed25519 private key holds before its 32-byte seed (RFC 8410). */
const PKCS8_SEED = Uint8Array.from(
  "302e020100300506032b657004220420".match(/../g)!,
  (h) => parseInt(h, 16),
);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function u32(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}

/** SSH's `string`: its length, then its bytes. */
function str(v: Uint8Array | string): Uint8Array {
  const bytes = typeof v === "string" ? new TextEncoder().encode(v) : v;
  return concat(u32(bytes.length), bytes);
}

/** A public key's wire blob: its type, then its 32 bytes. */
function publicBlob(raw: Uint8Array): Uint8Array {
  return concat(str(KEY_TYPE), str(raw));
}

/** A key pair made anew: the private key as PKCS #8, and the public key as an
 *  `authorized_keys` line ending in `comment`. */
export async function newKey(comment: string): Promise<{ pkcs8: Uint8Array; publicKey: string }> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ]) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  return { pkcs8, publicKey: publicLine(raw, comment) };
}

/** A PKCS #8 private key from an Ed25519 seed, as OpenSSH keeps a key: the first half of its
 *  64-byte private part. */
export function pkcs8OfSeed(seed: Uint8Array): Uint8Array {
  if (seed.length !== 32) throw new Error(`an Ed25519 seed is 32 bytes, not ${seed.length}`);
  return concat(PKCS8_SEED, seed);
}

/** An `authorized_keys` line: `ssh-ed25519 <base64 blob> <comment>`. */
export function publicLine(raw: Uint8Array, comment: string): string {
  return `${KEY_TYPE} ${encodeBase64(publicBlob(raw))}${comment ? ` ${comment}` : ""}`;
}

/** The 32 bytes of an Ed25519 public key's line, or null when the line is not one. Its
 *  comment is not part of the key. */
export function rawKey(line: string): Uint8Array | null {
  const [type, b64] = line.trim().split(/\s+/);
  if (type !== KEY_TYPE || !b64) return null;
  let blob: Uint8Array;
  try {
    blob = decodeBase64(b64);
  } catch {
    return null;
  }
  const expect = publicBlob(new Uint8Array(32));
  if (blob.length !== expect.length) return null;
  const head = str(KEY_TYPE);
  if (!head.every((b, i) => blob[i] === b)) return null;
  if (!u32(32).every((b, i) => blob[head.length + i] === b)) return null;
  return blob.slice(head.length + 4);
}

/** Whether two public key lines name the same key, whatever their comments say. */
export function sameKey(a: string, b: string): boolean {
  const [x, y] = [rawKey(a), rawKey(b)];
  return x !== null && y !== null && x.every((v, i) => v === y[i]);
}

/** What the key signs: the preamble, the namespace, the hash's name and the message's hash. */
export async function signedData(namespace: string, message: Uint8Array): Promise<Uint8Array> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-512", message as BufferSource));
  return concat(MAGIC, str(namespace), str(""), str(HASH), str(digest));
}

/** The armored signature of `message` in `namespace`, by the private key (PKCS #8) whose
 *  public key `publicKey` is, as `ssh-keygen -Y sign` writes it to `<file>.sig`. */
export async function sshsig(
  pkcs8: Uint8Array,
  publicKey: string,
  namespace: string,
  message: Uint8Array,
): Promise<string> {
  const raw = rawKey(publicKey);
  if (raw === null) throw new Error(`not an ${KEY_TYPE} public key: ${publicKey}`);
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8 as BufferSource,
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "Ed25519" },
      key,
      await signedData(namespace, message) as BufferSource,
    ),
  );
  const blob = concat(
    MAGIC,
    u32(VERSION),
    str(publicBlob(raw)),
    str(namespace),
    str(""),
    str(HASH),
    str(concat(str(KEY_TYPE), str(signature))),
  );
  const b64 = encodeBase64(blob);
  const lines: string[] = [];
  for (let at = 0; at < b64.length; at += WRAP) lines.push(b64.slice(at, at + WRAP));
  return `${BEGIN}\n${lines.join("\n")}\n${END}\n`;
}
