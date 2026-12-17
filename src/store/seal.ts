/**
 * store/seal.ts — what seals the vault at rest (§9, `deployment.vaultKey`): the org's own
 * data key, a wrapper around it, and the envelope each secret is stored in.
 *
 * The org has ONE data key, 32 random bytes of AES-256-GCM, kept in the store wrapped
 * (`vault_seal`). What wraps it is the knob: a Cloud KMS key, called over its REST API at
 * the key's creation and once more by each process that opens the vault; or a key file,
 * the same file the WhatsApp bridge's sealer reads (`SEALER_KEY_FILE`): 32 bytes, raw,
 * as 64 hex digits or in base64, readable by its owner alone. A process holds the
 * unwrapped key as a WebCrypto key nothing can export.
 *
 * Each field of a credential's value is sealed on its own, bound to its row and field
 * (the associated data, `<key>\0<field>`), so a sealed field moved to another row or
 * another field does not open. A sealed field is a string marked `sealed:v1:`, then the
 * nonce and the ciphertext in base64: a plaintext field is told from one at a glance. The
 * field names stay as they are, so the store merges a write field by field as it does a
 * plaintext one.
 *
 * KMS is reached with a token from the metadata server when one answers (GCE, GKE's
 * workload identity), and otherwise from the application default credentials file
 * (`gcloud auth application-default login`, or `GOOGLE_APPLICATION_CREDENTIALS`).
 */

import { decodeBase64, encodeBase64 } from "@std/encoding/base64";
import { decodeHex } from "@std/encoding/hex";

/** What a sealed field starts with. */
export const SEALED = "sealed:v1:";

/** What the data key is bound to when it is wrapped. */
const WRAP_AAD = new TextEncoder().encode("liquen vault key");

/** How many bytes a key holds: AES-256. */
const KEY_BYTES = 32;

/** A Cloud KMS key's resource name. */
const KMS_KEY = /^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+$/;

/** Whether `deployment.vaultKey` names a Cloud KMS key (else it is a key file). */
export const isKmsKey = (v: string): boolean => KMS_KEY.test(v);

/** What wraps the data key, and unwraps it: named by the knob's value. */
export interface Wrapper {
  /** The knob's value this wrapper answers to: a KMS key's name, or a key file's path. */
  by: string;
  wrap(key: Uint8Array): Promise<string>;
  unwrap(wrapped: string): Promise<Uint8Array>;
}

/** Cloud KMS, as the vault calls it: encrypt and decrypt with a key, by its name. */
export interface Kms {
  encrypt(name: string, plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
  decrypt(name: string, ciphertext: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
}

/** The wrapper `vaultKey` names: a KMS key through `kms`, or the key in a file. */
export function wrapperOf(vaultKey: string, kms: Kms = restKms()): Wrapper {
  return isKmsKey(vaultKey) ? kmsWrapper(vaultKey, kms) : fileWrapper(vaultKey);
}

/** A key file's path as the knob gives it: absolute, or under `~/`. */
export function keyPath(path: string): string {
  return path.startsWith("~/") ? `${Deno.env.get("HOME") ?? ""}${path.slice(1)}` : path;
}

/** The 32-byte key in a file that nobody but its owner can read: the bytes themselves, 64
 *  hex digits or base64, whitespace around them aside. */
export async function readKeyFile(path: string): Promise<Uint8Array> {
  const at = keyPath(path);
  const info = await Deno.stat(at).catch((err) => {
    throw new Error(`the vault's key file ${path} cannot be read: ${err.message}`);
  });
  if (info.mode !== null && (info.mode & 0o077) !== 0) {
    throw new Error(
      `the vault's key file ${path} is readable by others (mode ` +
        `${(info.mode & 0o777).toString(8)}): \`chmod 600 ${path}\``,
    );
  }
  const raw = await Deno.readFile(at);
  if (raw.length === KEY_BYTES) return raw;
  const text = new TextDecoder().decode(raw).trim();
  for (const decode of [decodeHex, decodeBase64]) {
    try {
      const key = decode(text);
      if (key.length === KEY_BYTES) return key;
    } catch { /* not this encoding */ }
  }
  throw new Error(`the vault's key file ${path} holds no 32-byte key (raw, hex or base64)`);
}

/** AES-GCM under `raw`, the nonce before the ciphertext, in base64. */
async function gcm(raw: Uint8Array): Promise<CryptoKey> {
  return await crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

async function encrypt(key: CryptoKey, plain: Uint8Array, aad: Uint8Array): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad as BufferSource },
    key,
    plain as BufferSource,
  );
  const out = new Uint8Array(12 + sealed.byteLength);
  out.set(iv);
  out.set(new Uint8Array(sealed), 12);
  return encodeBase64(out);
}

async function decrypt(key: CryptoKey, sealed: string, aad: Uint8Array): Promise<Uint8Array> {
  const bytes = decodeBase64(sealed);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: aad as BufferSource },
      key,
      bytes.subarray(12),
    ),
  );
}

/** The data key wrapped by the key in a file, read at each wrap and unwrap. */
export function fileWrapper(path: string): Wrapper {
  return {
    by: path,
    wrap: async (key) => await encrypt(await gcm(await readKeyFile(path)), key, WRAP_AAD),
    async unwrap(wrapped) {
      const file = await gcm(await readKeyFile(path));
      try {
        return await decrypt(file, wrapped, WRAP_AAD);
      } catch {
        throw new Error(`the key in ${path} does not open the vault's key`);
      }
    },
  };
}

/** The data key wrapped by a Cloud KMS key. */
export function kmsWrapper(name: string, kms: Kms): Wrapper {
  return {
    by: name,
    wrap: async (key) => encodeBase64(await kms.encrypt(name, key, WRAP_AAD)),
    unwrap: async (wrapped) => await kms.decrypt(name, decodeBase64(wrapped), WRAP_AAD),
  };
}

/** A fresh data key's bytes. */
export const freshKey = (): Uint8Array => crypto.getRandomValues(new Uint8Array(KEY_BYTES));

/** The data key as a process holds it: usable, never exportable. */
export const dataKey = (raw: Uint8Array): Promise<CryptoKey> => gcm(raw);

/** What a field is bound to: its row and its name. */
const bound = (row: string, field: string) => new TextEncoder().encode(`${row}\0${field}`);

/** Whether a stored field is sealed. */
export const isSealed = (v: unknown): v is string => typeof v === "string" && v.startsWith(SEALED);

/** A field's value sealed for its row and its name; any JSON value. */
export async function sealField(
  key: CryptoKey,
  row: string,
  field: string,
  value: unknown,
): Promise<string> {
  const plain = new TextEncoder().encode(JSON.stringify(value));
  return SEALED + await encrypt(key, plain, bound(row, field));
}

/** A sealed field opened: what it held, refused when it was sealed for another row or
 *  field, or under another key. */
export async function openField(
  key: CryptoKey,
  row: string,
  field: string,
  sealed: string,
): Promise<unknown> {
  try {
    const plain = await decrypt(key, sealed.slice(SEALED.length), bound(row, field));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw new Error(`${row}: its ${field} was not sealed for it, or under this vault's key`);
  }
}

/* ── Cloud KMS over REST ──────────────────────────────────────────────────────────── */

/** How long one call to KMS, the metadata server or the token endpoint may take. */
const KMS_TIMEOUT_MS = 30_000;
/** How long the metadata server gets to answer before the machine counts as off GCP. */
const METADATA_PROBE_MS = 2_000;

/** Where the client reaches Google: overridden by tests, which never call the real KMS. */
export interface KmsAt {
  endpoint?: string; // https://cloudkms.googleapis.com/v1/
  /** The metadata server's base, `http://<host>`; `GCE_METADATA_HOST` otherwise. */
  metadata?: string;
  /** The application default credentials file. */
  adc?: string;
  /** Where an ADC file's refresh token or assertion is exchanged, when it names none. */
  tokenUrl?: string;
}

/** Cloud KMS's REST API, with the process's own credentials. */
export function restKms(at: KmsAt = {}): Kms {
  const endpoint = at.endpoint ?? "https://cloudkms.googleapis.com/v1/";
  const call = async (name: string, verb: "encrypt" | "decrypt", body: object) => {
    const res = await fetch(`${endpoint}${name}:${verb}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await accessToken(at)}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(KMS_TIMEOUT_MS),
    });
    const got = await res.json().catch(() => ({})) as Record<string, unknown>;
    if (!res.ok) {
      const error = got.error as { message?: string; status?: string } | undefined;
      throw new Error(
        `cloud kms refused to ${verb} with ${name}: ${res.status} ` +
          `${error?.status ?? ""} ${error?.message ?? ""}`.trimEnd(),
      );
    }
    return got;
  };
  return {
    async encrypt(name, plaintext, aad) {
      const got = await call(name, "encrypt", {
        plaintext: encodeBase64(plaintext),
        additionalAuthenticatedData: encodeBase64(aad),
      });
      return decodeBase64(String(got.ciphertext));
    },
    async decrypt(name, ciphertext, aad) {
      const got = await call(name, "decrypt", {
        ciphertext: encodeBase64(ciphertext),
        additionalAuthenticatedData: encodeBase64(aad),
      });
      return decodeBase64(String(got.plaintext));
    },
  };
}

/** A token for KMS: the metadata server's when one answers, else the ADC file's. */
async function accessToken(at: KmsAt): Promise<string> {
  const host = at.metadata ??
    `http://${Deno.env.get("GCE_METADATA_HOST") ?? "metadata.google.internal"}`;
  let res: Response | undefined;
  try {
    res = await fetch(
      `${host}/computeMetadata/v1/instance/service-accounts/default/token`,
      { headers: { "metadata-flavor": "Google" }, signal: AbortSignal.timeout(METADATA_PROBE_MS) },
    );
  } catch {
    // nothing answers: this machine is not on GCP, and the ADC file speaks for it
  }
  if (res) {
    const got = await res.json().catch(() => ({})) as { access_token?: string };
    if (!res.ok || !got.access_token) {
      throw new Error(`the metadata server gave no token: ${res.status}`);
    }
    return got.access_token;
  }
  return await adcToken(at);
}

/** The cloud-platform scope a service account's assertion asks for. */
const SCOPE = "https://www.googleapis.com/auth/cloud-platform";

/** A token from the application default credentials file: a user's refresh token
 *  (`gcloud auth application-default login`), or a service account's key. */
async function adcToken(at: KmsAt): Promise<string> {
  const path = at.adc ?? Deno.env.get("GOOGLE_APPLICATION_CREDENTIALS") ??
    `${Deno.env.get("HOME") ?? ""}/.config/gcloud/application_default_credentials.json`;
  let file: Record<string, string>;
  try {
    file = JSON.parse(await Deno.readTextFile(path));
  } catch (err) {
    throw new Error(
      `no metadata server answers and no application default credentials are at ${path}: ` +
        `${err instanceof Error ? err.message : err}`,
    );
  }
  const tokenUrl = at.tokenUrl ?? file.token_uri ?? "https://oauth2.googleapis.com/token";
  let form: Record<string, string>;
  if (file.type === "authorized_user") {
    form = {
      grant_type: "refresh_token",
      refresh_token: file.refresh_token,
      client_id: file.client_id,
      client_secret: file.client_secret,
    };
  } else if (file.type === "service_account") {
    form = {
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: await assertion(file, tokenUrl),
    };
  } else {
    throw new Error(
      `${path} holds credentials of type ${JSON.stringify(file.type)}: a user's ` +
        `(authorized_user) or a service account's key is what the vault reads`,
    );
  }
  const res = await fetch(tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
    signal: AbortSignal.timeout(KMS_TIMEOUT_MS),
  });
  const got = await res.json().catch(() => ({})) as { access_token?: string; error?: string };
  if (!res.ok || !got.access_token) {
    throw new Error(`${tokenUrl} gave no token for ${path}: ${res.status} ${got.error ?? ""}`);
  }
  return got.access_token;
}

/** A service account's signed assertion for the token endpoint (RS256). */
async function assertion(file: Record<string, string>, aud: string): Promise<string> {
  const der = decodeBase64(
    file.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""),
  );
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der as BufferSource,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const now = Math.floor(Date.now() / 1000);
  const part = (v: object) =>
    encodeBase64(new TextEncoder().encode(JSON.stringify(v)))
      .replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  const head = `${part({ alg: "RS256", typ: "JWT" })}.${
    part({ iss: file.client_email, scope: SCOPE, aud, iat: now, exp: now + 3600 })
  }`;
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      new TextEncoder().encode(head) as BufferSource,
    ),
  );
  return `${head}.${encodeBase64(sig).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}`;
}
