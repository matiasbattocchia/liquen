/**
 * A stand-in for Cloud KMS and the metadata server, on a local port: the vault's tests
 * reach it through the REST client exactly as a pod reaches Google, and never call the
 * real KMS. Each key name holds an AES-GCM key of the stub's own; a request carries the
 * metadata server's token, or is refused.
 */

import { decodeBase64, encodeBase64 } from "@std/encoding/base64";
import { type Kms, restKms } from "../seal.ts";

export interface FakeKms {
  /** The client, aimed at the stub. */
  kms: Kms;
  /** The calls KMS took, by verb. */
  calls: { encrypt: number; decrypt: number };
  /** Every call refused from now on, as a KMS that is down or denies the key. */
  refuse(on: boolean): void;
  close(): Promise<void>;
}

const TOKEN = "stub-token";
const REFRESH = "stub-refresh";

/** The stub, its client taking the token from the metadata server, or — `adc` — from an
 *  application default credentials file with no metadata server answering. */
export function fakeKms(opts: { adc?: boolean } = {}): FakeKms {
  const keys = new Map<string, CryptoKey>();
  const calls = { encrypt: 0, decrypt: 0 };
  let refusing = false;
  const keyOf = async (name: string) => {
    let k = keys.get(name);
    if (!k) {
      k = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
        "encrypt",
        "decrypt",
      ]);
      keys.set(name, k);
    }
    return k;
  };
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/token") {
      const form = new URLSearchParams(await req.text());
      return form.get("grant_type") === "refresh_token" && form.get("refresh_token") === REFRESH
        ? Response.json({ access_token: TOKEN, expires_in: 3600, token_type: "Bearer" })
        : Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    if (url.pathname === "/computeMetadata/v1/instance/service-accounts/default/token") {
      return req.headers.get("metadata-flavor") === "Google"
        ? Response.json({ access_token: TOKEN, expires_in: 3600, token_type: "Bearer" })
        : new Response("no flavor", { status: 403 });
    }
    const m = /^\/v1\/(.+):(encrypt|decrypt)$/.exec(url.pathname);
    if (!m || req.method !== "POST") return new Response("not found", { status: 404 });
    if (req.headers.get("authorization") !== `Bearer ${TOKEN}` || refusing) {
      return Response.json(
        { error: { code: 403, status: "PERMISSION_DENIED", message: "denied" } },
        { status: 403 },
      );
    }
    const [, name, verb] = m;
    const body = await req.json() as Record<string, string>;
    const aad = decodeBase64(body.additionalAuthenticatedData ?? "");
    const key = await keyOf(name);
    if (verb === "encrypt") {
      calls.encrypt++;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: aad },
          key,
          decodeBase64(body.plaintext),
        ),
      );
      return Response.json({ name, ciphertext: encodeBase64(new Uint8Array([...iv, ...ct])) });
    }
    calls.decrypt++;
    const bytes = decodeBase64(body.ciphertext);
    try {
      const pt = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: aad },
        key,
        bytes.subarray(12),
      );
      return Response.json({ plaintext: encodeBase64(new Uint8Array(pt)) });
    } catch {
      return Response.json(
        { error: { code: 400, status: "INVALID_ARGUMENT", message: "Decryption failed" } },
        { status: 400 },
      );
    }
  });
  const base = `http://127.0.0.1:${server.addr.port}`;
  const adc = opts.adc ? Deno.makeTempFileSync({ suffix: ".json" }) : undefined;
  if (adc) {
    Deno.writeTextFileSync(
      adc,
      JSON.stringify({
        type: "authorized_user",
        client_id: "c",
        client_secret: "s",
        refresh_token: REFRESH,
      }),
    );
  }
  return {
    kms: adc
      // nothing listens on port 1: the metadata server is not there
      ? restKms({
        endpoint: `${base}/v1/`,
        metadata: "http://127.0.0.1:1",
        adc,
        tokenUrl: `${base}/token`,
      })
      : restKms({ endpoint: `${base}/v1/`, metadata: base }),
    calls,
    refuse: (on) => void (refusing = on),
    async close() {
      await server.shutdown();
      if (adc) await Deno.remove(adc);
    },
  };
}
