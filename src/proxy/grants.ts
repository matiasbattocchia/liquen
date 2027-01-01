/**
 * proxy/grants.ts — the credential broker (DESIGN §9): the ONLY code in the proxy that ever
 * touches a secret.
 *
 * User space never holds a real credential — it holds a PLACEHOLDER naming its variable
 * (`sentinel-GH_TOKEN`), which the proxy reads on the wire, with the agent its connection
 * names, as the grant that agent is fronted under that variable (`frontedFor`). It then
 * asks the broker for the real access token to swap in. Inside the harness a grant is
 * named by a handle the broker mints, which never leaves the process:
 *
 *   issue(credentialKey)   mint (or return) the handle standing for a vault grant.
 *   accessTokenFor(handle, host?, path?)
 *                          a LIVE credential: a static `token` as-is (a pasted PAT, a
 *                          slack xoxb — nothing expires), the stored `access_token` while
 *                          it's fresh, else a re-issue against the grant's issuer, with
 *                          the rotated token written back to the vault. `host` and `path`
 *                          enforce the grant's binding: the row's `extra.hosts` names the
 *                          only origins the token may be spent toward (hostAllowed), its
 *                          `extra.paths` the only paths there (pathAllowed).
 *
 * The re-issue needs the app that minted the grant, and the grant's `extra` says which
 * issuer that is: `installation_id` names a GitHub App installation — the broker signs the
 * app's RS256 JWT with the private key in `github:app:<app_id>` and mints an hourly
 * installation token; a bare `app_id` names the same app's USER leg (the device flow's
 * grant) — refresh_token + that app's client secret, rotated on every use; `client_id`
 * names an OAuth app — refresh_token + the secret in `<service>:app:<client_id>`, where
 * the service is the grant key's own namespace: `google:…` refreshes at Google's token
 * endpoint, `microsoft:…` at the tenant's (the app row says which). Microsoft rotates the
 * refresh token on every use, so the answer's is stored back. The refresh_token and the
 * private key never leave this module.
 *
 * A rotating refresh token spends ONCE: spent again, the issuer refuses it as it refuses a
 * revoked grant. So a grant is re-issued by one caller at a time across every broker on the
 * store, in whatever process — main's proxy, a connector's dispatch, a poll. Calls in one
 * broker share its in-flight re-issue; across brokers the re-issue is CLAIMED in the vault
 * (`claimReissue`), a row held for the issuer's round trip, never an open transaction.
 * Under the claim the row is read again, and a token written since the caller looked is
 * spent as it is. A caller that finds the claim held reads the row until the holder's token
 * lands, or takes the claim when it is let go or has lapsed. A refusal is believed only of
 * the refresh token the row still holds: one that moved meanwhile was rotated by another
 * writer, and the row's new pair is used. A claim outlives the issuer's timeout and the
 * write after it, so only a holder that died loses it. A stopping process settles its
 * brokers before their vault handles close (`settle`): the issuer may already have rotated
 * a pair whose write has not landed, and that pair is the grant.
 */

import { createPrivateKey, createSign } from "node:crypto";
import { encodeBase64Url } from "@std/encoding";
import type { CredentialRow, Credentials } from "../store/credentials.ts";
import { SignedOut } from "../connect/errors.ts";

export interface Grant {
  credentialKey: string;
  agentId?: string;
}

export interface GrantBroker {
  /** Mint (idempotent per key) the handle that stands for a vault grant. */
  issue(credentialKey: string, agentId?: string): string;
  /** A live access token for the handle, refreshing when the stored one has expired.
   *  `host` is the dialed authority the token is about to be spent toward: a grant whose
   *  row declares `extra.hosts` is spendable ONLY toward them (exact or `*.` wildcard;
   *  the port doesn't bind) — the swap's policy, declared where the grant lives. `path` is
   *  the request's, held to the row's `extra.paths` the same way (pathAllowed). A row
   *  declaring neither is unbound. Omit both for broker-side callers that hold the token
   *  anyway (a dispatcher's spawn env). null ⇒ unknown handle, a host or path outside the
   *  declaration, or a failed refresh (the proxy answers 401). */
  accessTokenFor(handle: string, host?: string, path?: string): Promise<string | null>;
  /** Why the last `accessTokenFor` on this handle answered null, when the grant was the
   *  reason: `signedOut` when the issuer ended the access for good (a refresh refused as
   *  `invalid_grant` while the row still holds the token refused, an app uninstalled, the
   *  vault row gone) — the principal links the account again — else a refusal of ours to
   *  fix (an app row missing, another process holding the re-issue past its wait). Cleared
   *  by the next token it hands out. */
  refusal?(handle: string): Refusal | undefined;
}

export interface Refusal {
  reason: string;
  signedOut: boolean;
}

/** The OAuth refusals that end a grant: the refresh token is dead (revoked, expired, the
 *  password changed), or the issuer wants the person back at the consent screen. */
const DEAD_GRANT = new Set(["invalid_grant", "bad_refresh_token", "interaction_required"]);

/** A live token for the vault grant `key`, or the refusal thrown: `SignedOut` when the
 *  issuer ended the access (the caller marks the account down for it, §5), else a sentence
 *  naming the cause. What every broker-side caller spends instead of a bare null. */
export async function tokenOf(
  broker: Pick<GrantBroker, "issue" | "accessTokenFor" | "refusal">,
  key: string,
  agentId?: string,
): Promise<string> {
  const handle = broker.issue(key, agentId);
  const token = await broker.accessTokenFor(handle);
  if (token) return token;
  const why = broker.refusal?.(handle);
  const said = `no access token for ${key}${why ? `: ${why.reason}` : ""}`;
  throw why?.signedOut ? new SignedOut(said, key) : new Error(said);
}

export interface BrokerDeps {
  creds: Pick<Credentials, "get" | "put" | "claimReissue" | "releaseReissue">;
  /** An OAuth token endpoint spent with a refresh grant — injectable for tests; default
   *  POSTs `url` form-encoded. */
  refresh?: (url: string, body: URLSearchParams) => Promise<TokenResponse>;
  /** GitHub's installation-token endpoint — injectable for tests; default POSTs
   *  api.github.com with the app's JWT. */
  installationToken?: (jwt: string, installationId: string) => Promise<InstallationToken>;
  /** GitHub's user-token endpoint (the device flow's, spent again to refresh) — injectable
   *  for tests; default POSTs github.com/login/oauth/access_token. */
  userToken?: (body: URLSearchParams) => Promise<TokenResponse>;
  now?: () => number; // epoch ms
}

export interface TokenResponse {
  access_token?: string;
  expires_in?: number; // seconds
  /** GitHub and Microsoft rotate it on every use; Google's never changes and never rides
   *  the answer. */
  refresh_token?: string;
  error?: string;
  error_description?: string;
}

export interface InstallationToken {
  token?: string;
  expires_at?: string; // ISO — GitHub mints for an hour
  message?: string; // GitHub's error prose
}

// refresh a shade early: a token that expires mid-flight would 401 the tool
const SKEW_MS = 60_000;
const HANDLE_PREFIX = "mu-grant-";
/** How long an issuer has to answer a re-issue before it is abandoned. */
const ISSUER_TIMEOUT_MS = 10_000;
/** How long a claim on a re-issue holds: the issuer's timeout, the write after it (which
 *  may wait out SQLite's busy timeout), and a margin. Past it, the holder is presumed dead. */
const CLAIM_MS = 30_000;
/** How often a caller that finds the claim held reads the row again. */
const CLAIM_POLL_MS = 200;
/** How long that caller waits before it gives up: past a whole claim, so the claim of a
 *  holder that died lapses within the wait; only claims others hold back to back outlast
 *  it. */
const CLAIM_WAIT_MS = 2 * CLAIM_MS;

/** A broker as its process holds it: the port, and the re-issues it has on the wire. */
export interface BrokerHandle extends GrantBroker {
  /** Every re-issue this broker holds the claim for, landed or failed. A process awaits it
   *  before closing the vault handle the broker writes through. */
  settle(): Promise<void>;
}

export function createGrantBroker(deps: BrokerDeps): BrokerHandle {
  const refresh = deps.refresh ?? defaultRefresh;
  const installationToken = deps.installationToken ?? defaultInstallationToken;
  const userToken = deps.userToken ?? defaultUserToken;
  const now = deps.now ?? (() => Date.now());
  const byHandle = new Map<string, Grant>();
  const byKey = new Map<string, string>(); // credentialKey → handle (idempotence)
  const inflight = new Map<string, Promise<string | null>>(); // credentialKey → refresh
  const held = new Set<Promise<string | null>>(); // the re-issues under this broker's claim
  const refusals = new Map<string, Refusal>(); // credentialKey → why the last re-issue failed
  const refuse = (key: string, reason: string, signedOut = false): null => {
    refusals.set(key, { reason, signedOut });
    return null;
  };
  // an issuer's own refusal, as the token endpoint words it
  const refused = (key: string, tok: TokenResponse): null =>
    refuse(
      key,
      [tok.error ?? "no token in the answer", tok.error_description].filter(Boolean).join(": "),
      DEAD_GRANT.has(tok.error ?? ""),
    );

  // github: the grant names an App installation — sign the app's JWT, mint an hourly token
  const refreshGithub = async (key: string, row: CredentialRow): Promise<string | null> => {
    const appId = String(row.extra?.app_id ?? "");
    const app = appId ? await deps.creds.get(`github:app:${appId}`) : null;
    const pem = app?.value.private_key;
    if (!pem) return refuse(key, `no private key for the GitHub app ${appId} in the vault`);
    const tok = await installationToken(
      appJwt(appId, pem, now()),
      String(row.extra!.installation_id),
    );
    // an installation GitHub no longer knows is an app uninstalled
    if (!tok.token) {
      return refuse(key, tok.message ?? "no token in the answer", tok.message === "Not Found");
    }
    await deps.creds.put({
      key,
      value: { access_token: tok.token },
      ...(tok.expires_at ? { extra: { expiry: tok.expires_at } } : {}),
    });
    return tok.token;
  };

  // github, the user leg: a user-to-server grant from the device flow — spend its
  // refresh_token against the same app's client. GitHub ROTATES the refresh token on
  // every use, so the answer's is stored back or the next re-issue has nothing to spend.
  // The client secret rides only when the vault holds one: a grant the device flow minted
  // is refreshed by client id alone, and an app registered without a secret would
  // otherwise reach its first re-issue and die there.
  const refreshGithubUser = async (key: string, row: CredentialRow): Promise<string | null> => {
    const refreshToken = row.value.refresh_token;
    const appId = String(row.extra?.app_id ?? "");
    const app = appId ? await deps.creds.get(`github:app:${appId}`) : null;
    const clientId = app?.value.client_id;
    const clientSecret = app?.value.client_secret;
    if (!refreshToken) return refuse(key, "the grant holds no refresh token", true);
    if (!clientId) return refuse(key, `no client id for the GitHub app ${appId} in the vault`);

    const tok = await userToken(
      new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
      }),
    );
    if (!tok.access_token) return refused(key, tok);

    await deps.creds.put({
      key,
      value: {
        access_token: tok.access_token,
        ...(tok.refresh_token ? { refresh_token: tok.refresh_token } : {}),
      },
      ...(tok.expires_in
        ? { extra: { expiry: new Date(now() + tok.expires_in * 1000).toISOString() } }
        : {}),
    });
    return tok.access_token;
  };

  // google: spend the refresh_token with the app's own secret
  const refreshGoogle = async (key: string, row: CredentialRow): Promise<string | null> => {
    const refreshToken = row.value.refresh_token;
    const clientId = typeof row.extra?.client_id === "string" ? row.extra.client_id : undefined;
    if (!refreshToken) return refuse(key, "the grant holds no refresh token", true);
    if (!clientId) return refuse(key, "the grant names no OAuth app");
    const app = await deps.creds.get(`google:app:${clientId}`);
    const clientSecret = app?.value.client_secret;
    if (!clientSecret) return refuse(key, `no secret for the app ${clientId} in the vault`);

    const tok = await refresh(
      GOOGLE_TOKEN_URL,
      new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    );
    if (!tok.access_token) return refused(key, tok);

    await deps.creds.put({
      key,
      value: { access_token: tok.access_token },
      ...(tok.expires_in
        ? { extra: { expiry: new Date(now() + tok.expires_in * 1000).toISOString() } }
        : {}),
    });
    return tok.access_token;
  };

  // microsoft: the same spend at the app's tenant, and the rotated refresh_token kept
  const refreshMicrosoft = async (key: string, row: CredentialRow): Promise<string | null> => {
    const refreshToken = row.value.refresh_token;
    const clientId = typeof row.extra?.client_id === "string" ? row.extra.client_id : undefined;
    if (!refreshToken) return refuse(key, "the grant holds no refresh token", true);
    if (!clientId) return refuse(key, "the grant names no OAuth app");
    const app = await deps.creds.get(`microsoft:app:${clientId}`);
    const clientSecret = app?.value.client_secret;
    const tenant = app?.extra?.tenant;
    if (!clientSecret || typeof tenant !== "string") {
      return refuse(key, `no secret or tenant for the app ${clientId} in the vault`);
    }

    const tok = await refresh(
      `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
      new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    );
    if (!tok.access_token) return refused(key, tok);

    await deps.creds.put({
      key,
      value: {
        access_token: tok.access_token,
        ...(tok.refresh_token ? { refresh_token: tok.refresh_token } : {}),
      },
      ...(tok.expires_in
        ? { extra: { expiry: new Date(now() + tok.expires_in * 1000).toISOString() } }
        : {}),
    });
    return tok.access_token;
  };

  // the row itself says which issuer re-issues it (see header)
  const spend = (key: string, row: CredentialRow): Promise<string | null> => {
    if (row.extra?.installation_id !== undefined) return refreshGithub(key, row);
    if (row.extra?.app_id !== undefined) return refreshGithubUser(key, row);
    if (key.startsWith("microsoft:")) return refreshMicrosoft(key, row);
    return refreshGoogle(key, row);
  };

  const fresh = (row: CredentialRow): boolean => {
    const expiry = typeof row.extra?.expiry === "string" ? Date.parse(row.extra.expiry) : NaN;
    return !!row.value.access_token && Number.isFinite(expiry) && expiry - now() > SKEW_MS;
  };

  // the token a row holds that needs no re-issue: a static one, one still fresh, or one
  // written since `seen` was read — another process re-issued the grant meanwhile
  const current = (row: CredentialRow, seen: CredentialRow): string | undefined => {
    if (row.value.token) return row.value.token;
    if (fresh(row)) return row.value.access_token;
    const access = row.value.access_token;
    return access && access !== seen.value.access_token ? access : undefined;
  };

  // under the claim: the row as it is now, and a refusal checked against it
  const reissueHeld = async (key: string, seen: CredentialRow): Promise<string | null> => {
    let row = await deps.creds.get(key);
    for (let again = false;; again = true) {
      if (!row) return refuse(key, "the vault holds no such grant", true);
      const ready = current(row, seen);
      if (ready) return ready;
      const token = await spend(key, row);
      if (token !== null || again || !refusals.get(key)?.signedOut) return token;
      // refused as dead: a refresh token another writer rotated meanwhile is not the
      // grant's end, and the row says whether it moved
      const after = await deps.creds.get(key);
      if (after?.value.refresh_token === row.value.refresh_token) return null;
      refusals.delete(key);
      [seen, row] = [row, after];
    }
  };

  // one re-issue at a time across every broker on the store (see header)
  const reissue = async (key: string, seen: CredentialRow): Promise<string | null> => {
    const holder = crypto.randomUUID();
    for (let waited = 0;; waited += CLAIM_POLL_MS) {
      const at = now();
      if (await deps.creds.claimReissue(key, holder, at, at + CLAIM_MS)) {
        const flight = reissueHeld(key, seen).finally(() =>
          // a release that fails leaves the claim to lapse
          deps.creds.releaseReissue(key, holder).catch(() => {})
        );
        held.add(flight);
        try {
          return await flight;
        } finally {
          held.delete(flight);
        }
      }
      if (waited >= CLAIM_WAIT_MS) return refuse(key, "another process holds its re-issue");
      await new Promise((r) => setTimeout(r, CLAIM_POLL_MS));
      const row = await deps.creds.get(key);
      if (!row) return refuse(key, "the vault holds no such grant", true);
      const ready = current(row, seen);
      if (ready) return ready;
    }
  };

  return {
    issue(credentialKey: string, agentId?: string): string {
      const existing = byKey.get(credentialKey);
      if (existing) return existing;
      const handle = HANDLE_PREFIX + crypto.randomUUID().replaceAll("-", "");
      byHandle.set(handle, { credentialKey, ...(agentId ? { agentId } : {}) });
      byKey.set(credentialKey, handle);
      return handle;
    },

    async accessTokenFor(handle: string, host?: string, path?: string): Promise<string | null> {
      const grant = byHandle.get(handle);
      if (!grant) return null;
      const key = grant.credentialKey;

      const row = await deps.creds.get(key);
      if (!row) return refuse(key, "the vault holds no such grant", true);
      if (host !== undefined && !hostAllowed(row.extra?.hosts, host)) return null;
      if (path !== undefined && !pathAllowed(row.extra?.paths, path)) return null;
      refusals.delete(key);
      if (row.value.token) return row.value.token; // static — nothing expires, nothing refreshes
      if (fresh(row)) return row.value.access_token;

      // expired (or unknown expiry): re-issue — once per grant, however many ask
      let flight = inflight.get(key);
      if (!flight) {
        flight = reissue(key, row).finally(() => inflight.delete(key));
        inflight.set(key, flight);
      }
      return await flight;
    },

    async settle(): Promise<void> {
      await Promise.allSettled([...held]);
    },

    refusal(handle: string): Refusal | undefined {
      const grant = byHandle.get(handle);
      return grant ? refusals.get(grant.credentialKey) : undefined;
    },
  };
}

/** The vault rows an agent's user space is fronted with — one placeholder per row, under
 *  the var the row declares (`extra.env`). Per var: the agent's own row when it holds
 *  exactly one, the org's (no owner) when the agent holds none and the org exactly one,
 *  the order its model keys take (`vaultKeys`). A row a peer holds never fronts this
 *  agent's var, and a var several rows contend for at the level that wins stays unset:
 *  the plane is the agent's, and which token it spends is that agent's grant to make. */
export function frontedFor<R extends { agentId?: string; extra?: Record<string, unknown> }>(
  rows: R[],
  agentId: string,
): R[] {
  const byVar = new Map<string, R[]>();
  for (const r of rows) {
    const name = r.extra?.env;
    if (typeof name !== "string") continue;
    if (r.agentId && r.agentId !== agentId) continue;
    byVar.set(name, [...(byVar.get(name) ?? []), r]);
  }
  const picked: R[] = [];
  for (const candidates of byVar.values()) {
    const org = candidates.filter((r) => !r.agentId);
    const own = candidates.filter((r) => r.agentId === agentId);
    const level = own.length > 0 ? own : org;
    const pick = level.length === 1 ? level[0] : null;
    if (pick) picked.push(pick);
  }
  return picked;
}

/** The grant's host binding: a row declaring `extra.hosts` spends only toward them.
 *  Entries are exact hostnames or `*.suffix` wildcards, either perhaps with a port: an
 *  entry with one binds that port alone (`localhost:8080`), one without binds every port
 *  of its host. A port is written off the scheme's own, as the dialed authority carries
 *  it. A row declaring none (or a malformed sidecar) is unbound. */
export function hostAllowed(hosts: unknown, authority: string): boolean {
  if (!Array.isArray(hosts)) return true;
  const got = splitAuthority(authority);
  return hosts.some((h) => {
    if (typeof h !== "string") return false;
    const want = splitAuthority(h);
    if (want.port !== undefined && want.port !== got.port) return false;
    return want.host.startsWith("*.")
      ? got.host.endsWith(want.host.slice(1))
      : got.host === want.host;
  });
}

/** An authority's host, lowercased, and its port when it names one. */
function splitAuthority(authority: string): { host: string; port?: string } {
  const m = authority.toLowerCase().match(/^(.*?)(?::(\d+))?$/)!;
  return { host: m[1], ...(m[2] !== undefined ? { port: m[2] } : {}) };
}

/** The grant's path binding: a row declaring `extra.paths` spends only on a request whose
 *  path lies under one of them. A prefix ends at a segment — `/org/1/` holds `/org/1` and
 *  `/org/1/x`, never `/org/10` — written with its trailing slash or without. A path the
 *  origin could read as another one is refused, not read: the proxy and the origin must
 *  agree on what it names, and an origin that decodes `%2F` before it routes would walk
 *  `/org/1/..%2F2/x` into `/org/2/x`. A row declaring none is unbound. */
export function pathAllowed(paths: unknown, path: string): boolean {
  if (!Array.isArray(paths)) return true;
  if (!plainPath(path)) return false;
  return paths.some((p) => {
    if (typeof p !== "string") return false;
    const base = p.replace(/\/$/, "");
    return path === base || path.startsWith(`${base}/`);
  });
}

/** A path that names one thing to anyone who reads it: absolute, no backslash, no dot or
 *  empty segment (a trailing slash aside), and no escape that decodes into a separator or
 *  a dot. */
export function plainPath(path: string): boolean {
  if (!path.startsWith("/") || path.includes("\\")) return false;
  const segments = path.slice(1).split("/");
  return segments.every((s, i) =>
    s === "" ? i === segments.length - 1 : s !== "." && s !== ".." && !/%(2f|5c|2e)/i.test(s)
  );
}

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

async function defaultRefresh(url: string, body: URLSearchParams): Promise<TokenResponse> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(ISSUER_TIMEOUT_MS),
  });
  return await res.json() as TokenResponse;
}

/** The user-token endpoint lives on github.com, not the API host, and answers form-encoded
 *  unless the `accept` header asks otherwise. */
async function defaultUserToken(body: URLSearchParams): Promise<TokenResponse> {
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body,
    signal: AbortSignal.timeout(ISSUER_TIMEOUT_MS),
  });
  return await res.json() as TokenResponse;
}

async function defaultInstallationToken(
  jwt: string,
  installationId: string,
): Promise<InstallationToken> {
  const res = await fetch(
    `https://api.github.com/app/installations/${installationId}/access_tokens`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(ISSUER_TIMEOUT_MS),
    },
  );
  return await res.json() as InstallationToken;
}

/** The GitHub App's self-signed RS256 JWT: what `POST /app/installations/…/access_tokens`
 *  (and every other JWT-authenticated app endpoint) accepts as `Bearer`. Ten minutes is
 *  GitHub's ceiling; `iat` is backdated a minute because GitHub rejects any clock ahead of
 *  its own. Takes the PEM as GitHub downloads it (PKCS#1) — node:crypto reads both. */
export function appJwt(appId: string, privateKeyPem: string, nowMs: number): string {
  const b64 = (b: string | Uint8Array): string =>
    encodeBase64Url(typeof b === "string" ? new TextEncoder().encode(b) : b);
  const iat = Math.floor(nowMs / 1000) - 60;
  const signing = `${b64(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${
    b64(JSON.stringify({ iat, exp: iat + 600, iss: appId }))
  }`;
  const signer = createSign("RSA-SHA256");
  signer.update(signing);
  return `${signing}.${b64(new Uint8Array(signer.sign(createPrivateKey(privateKeyPem))))}`;
}
