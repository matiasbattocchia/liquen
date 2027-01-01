import { assert, assertEquals, assertRejects } from "@std/assert";
import { type createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import {
  appJwt,
  createGrantBroker,
  frontedFor,
  hostAllowed,
  pathAllowed,
  tokenOf,
  type TokenResponse,
} from "./grants.ts";
import { SignedOut } from "../connect/errors.ts";
import { openCredentials } from "../store/credentials.ts";
import { membersAt } from "../testing.ts";

async function withVault(
  fn: (creds: Awaited<ReturnType<typeof openCredentials>>) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  await membersAt(dir, "ana", "bo");
  const creds = await openCredentials(dir);
  try {
    await fn(creds);
  } finally {
    await creds.close();
    await Deno.remove(dir, { recursive: true });
  }
}

const KEY = "google:ana@example.com";

async function seed(
  creds: Awaited<ReturnType<typeof openCredentials>>,
  grant: Record<string, string>,
  extra: Record<string, unknown>,
): Promise<void> {
  await creds.put({ key: "google:app:cid", value: { client_id: "cid", client_secret: "sec" } });
  await creds.put({
    key: KEY,
    value: grant,
    agentId: "ana",
    extra: { client_id: "cid", ...extra },
  });
}

Deno.test("issue: a handle is opaque, idempotent per key, and reveals no secret", async () => {
  await withVault(async (creds) => {
    const broker = createGrantBroker({ creds });
    const h = broker.issue(KEY, "ana");
    assert(h.startsWith("mu-grant-"));
    assertEquals(broker.issue(KEY, "ana"), h); // idempotent
    assertEquals(await broker.accessTokenFor("mu-grant-nope"), null); // opaque, unresolvable
  });
});

Deno.test("accessTokenFor: a fresh stored token is returned without a refresh", async () => {
  await withVault(async (creds) => {
    const future = new Date(Date.now() + 3600_000).toISOString();
    await seed(creds, { access_token: "ya29.fresh", refresh_token: "1//r" }, { expiry: future });
    let refreshed = false;
    const broker = createGrantBroker({
      creds,
      refresh: () => {
        refreshed = true;
        return Promise.resolve({ access_token: "ya29.new" });
      },
    });
    const h = broker.issue(KEY);
    assertEquals(await broker.accessTokenFor(h), "ya29.fresh");
    assert(!refreshed, "a fresh token must not trigger a refresh");
  });
});

Deno.test("accessTokenFor: an expired token refreshes, and the new one is written back", async () => {
  await withVault(async (creds) => {
    const past = new Date(Date.now() - 1000).toISOString();
    await seed(creds, { access_token: "ya29.old", refresh_token: "1//r" }, { expiry: past });
    const bodies: URLSearchParams[] = [];
    const broker = createGrantBroker({
      creds,
      refresh: (_url, body) => {
        bodies.push(body);
        return Promise.resolve({ access_token: "ya29.new", expires_in: 3599 });
      },
    });
    const h = broker.issue(KEY);
    assertEquals(await broker.accessTokenFor(h), "ya29.new");
    // the refresh spent the refresh_token with the app's own secret
    assertEquals(bodies[0].get("grant_type"), "refresh_token");
    assertEquals(bodies[0].get("refresh_token"), "1//r");
    assertEquals(bodies[0].get("client_secret"), "sec");
    // written back, so the NEXT call is a cache hit
    const row = (await creds.get(KEY))!;
    assertEquals(row.value.access_token, "ya29.new");
    assertEquals(await broker.accessTokenFor(h), "ya29.new");
  });
});

Deno.test("accessTokenFor: concurrent calls on an expired grant refresh exactly once", async () => {
  await withVault(async (creds) => {
    await seed(creds, { access_token: "ya29.old", refresh_token: "1//r" }, {});
    let calls = 0;
    const broker = createGrantBroker({
      creds,
      refresh: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 20));
        return { access_token: "ya29.new", expires_in: 3599 };
      },
    });
    const h = broker.issue(KEY);
    const all = await Promise.all([1, 2, 3, 4].map(() => broker.accessTokenFor(h)));
    assertEquals(all, ["ya29.new", "ya29.new", "ya29.new", "ya29.new"]);
    assertEquals(calls, 1, "one in-flight refresh, shared");
  });
});

Deno.test("accessTokenFor: a failed refresh yields null — the proxy will 401", async () => {
  await withVault(async (creds) => {
    await seed(creds, { access_token: "ya29.old", refresh_token: "1//r" }, {});
    const broker = createGrantBroker({
      creds,
      refresh: () => Promise.resolve({ error: "invalid_grant" } as TokenResponse),
    });
    assertEquals(await broker.accessTokenFor(broker.issue(KEY)), null);
  });
});

Deno.test("refusal: why a grant gave no token — signed out when the issuer ended it, ours to fix otherwise", async () => {
  await withVault(async (creds) => {
    await seed(creds, { access_token: "ya29.old", refresh_token: "1//r" }, {});
    let answer: TokenResponse = { error: "invalid_grant", error_description: "revoked" };
    const broker = createGrantBroker({ creds, refresh: () => Promise.resolve(answer) });
    const h = broker.issue(KEY);
    assertEquals(await broker.accessTokenFor(h), null);
    assertEquals(broker.refusal!(h), { reason: "invalid_grant: revoked", signedOut: true });
    await assertRejects(() => tokenOf(broker, KEY), SignedOut, "invalid_grant: revoked");

    // an issuer that refuses the CLIENT is our app to fix, not the person's grant
    answer = { error: "invalid_client" };
    assertEquals(await broker.accessTokenFor(h), null);
    assertEquals(broker.refusal!(h)?.signedOut, false);
    const err = await assertRejects(() => tokenOf(broker, KEY), Error, "invalid_client");
    assert(!(err instanceof SignedOut));

    // a token handed out clears the refusal
    answer = { access_token: "ya29.new", expires_in: 3600 };
    assertEquals(await tokenOf(broker, KEY), "ya29.new");
    assertEquals(broker.refusal!(h), undefined);
  });
});

Deno.test("refusal: a grant gone from the vault is signed out; an app row missing is ours", async () => {
  await withVault(async (creds) => {
    const broker = createGrantBroker({ creds });
    await assertRejects(() => tokenOf(broker, "google:nobody@x.io"), SignedOut, "no such grant");
    await creds.put({
      key: "google:bo@x.io",
      value: { access_token: "", refresh_token: "1//r" },
      extra: { client_id: "gone" },
    });
    const err = await assertRejects(
      () => tokenOf(broker, "google:bo@x.io"),
      Error,
      "no secret for the app gone",
    );
    assert(!(err instanceof SignedOut));
  });
});

Deno.test("refusal: an installation GitHub no longer knows is an app uninstalled — signed out", async () => {
  await withVault(async (creds) => {
    const { pem } = rsaPair();
    await creds.put({ key: "github:app:7", value: { private_key: pem } });
    await creds.put({
      key: "github:org",
      value: {},
      extra: { app_id: "7", installation_id: "42" },
    });
    const broker = createGrantBroker({
      creds,
      installationToken: () => Promise.resolve({ message: "Not Found" }),
    });
    await assertRejects(() => tokenOf(broker, "github:org"), SignedOut, "Not Found");
  });
});

Deno.test("accessTokenFor: an unknown handle is null, never a throw", async () => {
  await withVault(async (creds) => {
    const broker = createGrantBroker({ creds });
    assertEquals(await broker.accessTokenFor("mu-grant-ghost"), null);
  });
});

Deno.test("accessTokenFor: a static `token` rides as-is — nothing expires, nothing refreshes", async () => {
  await withVault(async (creds) => {
    await creds.put({ key: "github:ana", value: { token: "ghp_static" }, agentId: "ana" });
    let refreshed = false;
    const broker = createGrantBroker({
      creds,
      refresh: () => {
        refreshed = true;
        return Promise.resolve({ access_token: "never" });
      },
      installationToken: () => {
        refreshed = true;
        return Promise.resolve({ token: "never" });
      },
    });
    assertEquals(await broker.accessTokenFor(broker.issue("github:ana", "ana")), "ghp_static");
    assert(!refreshed, "a static token must not touch any issuer");
  });
});

Deno.test("accessTokenFor: the host binding — declared hosts spend, anything else is null", async () => {
  await withVault(async (creds) => {
    await creds.put({
      key: "github:ana",
      value: { token: "ghp_static" },
      agentId: "ana",
      extra: { hosts: ["api.github.com", "uploads.github.com"] },
    });
    const broker = createGrantBroker({ creds });
    const h = broker.issue("github:ana", "ana");
    assertEquals(await broker.accessTokenFor(h, "api.github.com"), "ghp_static");
    assertEquals(await broker.accessTokenFor(h, "api.github.com:8443"), "ghp_static"); // the port doesn't bind
    assertEquals(await broker.accessTokenFor(h, "httpbin.org"), null); // an echo endpoint gets nothing
    assertEquals(await broker.accessTokenFor(h), "ghp_static"); // no host: a broker-side caller
  });
});

Deno.test("accessTokenFor: a `*.` wildcard binds the suffix — never the apex or a look-alike", async () => {
  await withVault(async (creds) => {
    await seed(creds, { access_token: "ya29.t" }, {
      expiry: new Date(Date.now() + 3600_000).toISOString(),
      hosts: ["*.googleapis.com"],
    });
    const broker = createGrantBroker({ creds });
    const h = broker.issue(KEY);
    assertEquals(await broker.accessTokenFor(h, "www.googleapis.com"), "ya29.t");
    assertEquals(await broker.accessTokenFor(h, "admin.googleapis.com"), "ya29.t");
    assertEquals(await broker.accessTokenFor(h, "googleapis.com"), null);
    assertEquals(await broker.accessTokenFor(h, "evil-googleapis.com"), null);
  });
});

Deno.test("accessTokenFor: the path binding — under a declared path spends, beside it is null", async () => {
  await withVault(async (creds) => {
    await creds.put({
      key: "token:sonar",
      value: { token: "svc" },
      extra: { hosts: ["api.example.com"], paths: ["/organization/42/"] },
    });
    const broker = createGrantBroker({ creds });
    const h = broker.issue("token:sonar");
    assertEquals(
      await broker.accessTokenFor(h, "api.example.com", "/organization/42/sonar/events"),
      "svc",
    );
    assertEquals(
      await broker.accessTokenFor(h, "api.example.com", "/organization/7/sonar/events"),
      null,
    );
    assertEquals(await broker.accessTokenFor(h, "elsewhere.io", "/organization/42/sonar"), null); // both bind
    assertEquals(await broker.accessTokenFor(h), "svc"); // a broker-side caller
  });
});

Deno.test("hostAllowed: a host binds its every port, a host:port that port alone", () => {
  const hosts = ["api.crm.io", "*.crm.io", "localhost:8080"];
  assert(hostAllowed(hosts, "api.crm.io"));
  assert(hostAllowed(hosts, "API.crm.io:8443"));
  assert(hostAllowed(hosts, "eu.crm.io"));
  assert(!hostAllowed(hosts, "crm.io.evil.io"));
  assert(hostAllowed(hosts, "localhost:8080"));
  assert(!hostAllowed(hosts, "localhost:9090"));
  assert(!hostAllowed(hosts, "localhost"));
  assert(hostAllowed(undefined, "anywhere.io"));
});

Deno.test("pathAllowed: whole segments, and a path the origin could read otherwise is refused", () => {
  const paths = ["/organization/42/"];
  assert(pathAllowed(paths, "/organization/42"));
  assert(pathAllowed(paths, "/organization/42/"));
  assert(pathAllowed(paths, "/organization/42/sonar/events"));
  assert(pathAllowed(["/organization/42"], "/organization/42/sonar")); // the slash is optional
  assert(!pathAllowed(paths, "/organization/420/sonar"));
  assert(!pathAllowed(paths, "/organization/4"));
  assert(!pathAllowed(paths, "/"));
  // under the prefix as text, elsewhere to an origin that resolves or decodes first
  assert(!pathAllowed(paths, "/organization/42/../7/sonar"));
  assert(!pathAllowed(paths, "/organization/42/./sonar"));
  assert(!pathAllowed(paths, "/organization/42/sonar/..%2F..%2F7/sonar"));
  assert(!pathAllowed(paths, "/organization/42/%2e%2e/7"));
  assert(!pathAllowed(paths, "/organization/42/sonar%5C..%5C7"));
  assert(!pathAllowed(paths, "/organization/42\\..\\7"));
  assert(!pathAllowed(paths, "/organization/42//7"));
  assert(pathAllowed(paths, "/organization/42/sonar/a%20b")); // an escape that is no separator
  assert(pathAllowed(undefined, "/anything/../at/all")); // a row declaring none is unbound
  assert(!pathAllowed([7], "/organization/42")); // a malformed entry binds nothing
});

Deno.test("accessTokenFor: a row declaring no hosts is unbound — the door's call", async () => {
  await withVault(async (creds) => {
    await creds.put({ key: "github:ana", value: { token: "ghp_static" } });
    const broker = createGrantBroker({ creds });
    assertEquals(
      await broker.accessTokenFor(broker.issue("github:ana"), "anywhere.example"),
      "ghp_static",
    );
  });
});

/** A throwaway RSA pair, the private half as GitHub downloads it (PKCS#1 PEM). */
function rsaPair(): { pem: string; pub: ReturnType<typeof createPublicKey> } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { pem: privateKey.export({ type: "pkcs1", format: "pem" }) as string, pub: publicKey };
}

Deno.test("appJwt: RS256 over the app id, ten minutes, iat backdated for skew", () => {
  const { pem, pub } = rsaPair();
  const jwt = appJwt("7", pem, 1_000_000_000_000);
  const [h, p, s] = jwt.split(".");
  const dec = (b: string) => JSON.parse(new TextDecoder().decode(decodeB64u(b)));
  assertEquals(dec(h), { alg: "RS256", typ: "JWT" });
  const claims = dec(p);
  assertEquals(claims.iss, "7");
  assertEquals(claims.iat, 1_000_000_000 - 60);
  assertEquals(claims.exp, claims.iat + 600);
  const v = createVerify("RSA-SHA256");
  v.update(`${h}.${p}`);
  assert(v.verify(pub, decodeB64u(s)), "the signature must verify against the app's key");
});

function decodeB64u(b: string): Uint8Array {
  const std = b.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(
    atob(std.padEnd(Math.ceil(std.length / 4) * 4, "=")),
    (c) => c.charCodeAt(0),
  );
}

Deno.test("accessTokenFor: a github installation grant mints through the app's key, cached", async () => {
  await withVault(async (creds) => {
    const { pem, pub } = rsaPair();
    await creds.put({ key: "github:app:7", value: { private_key: pem } });
    await creds.put({
      key: "github:org",
      value: {},
      extra: { app_id: "7", installation_id: "42" },
    });
    const mints: { jwt: string; installation: string }[] = [];
    const future = new Date(Date.now() + 3600_000).toISOString();
    const broker = createGrantBroker({
      creds,
      installationToken: (jwt, installation) => {
        mints.push({ jwt, installation });
        return Promise.resolve({ token: "ghs_minted", expires_at: future });
      },
    });
    const h = broker.issue("github:org");
    assertEquals(await broker.accessTokenFor(h), "ghs_minted");
    assertEquals(mints[0].installation, "42");
    // the JWT handed to GitHub really is the app's: signed by the vaulted key, iss = app id
    const [jh, jp, js] = mints[0].jwt.split(".");
    const v = createVerify("RSA-SHA256");
    v.update(`${jh}.${jp}`);
    assert(v.verify(pub, decodeB64u(js)));
    assertEquals(JSON.parse(new TextDecoder().decode(decodeB64u(jp))).iss, "7");
    // written back: the next call is a cache hit until GitHub's expiry
    const row = (await creds.get("github:org"))!;
    assertEquals(row.value.access_token, "ghs_minted");
    assertEquals(row.extra!.expiry, future);
    assertEquals(await broker.accessTokenFor(h), "ghs_minted");
    assertEquals(mints.length, 1, "the fresh cached token must not re-mint");
  });
});

Deno.test("accessTokenFor: a github user grant refreshes, and the rotated token is kept", async () => {
  await withVault(async (creds) => {
    await creds.put({
      key: "github:app:7",
      value: { private_key: "unused here", client_id: "Iv1.abc", client_secret: "sec" },
    });
    await creds.put({
      key: "github:ana",
      value: { token: "", access_token: "ghu_old", refresh_token: "ghr_one" },
      agentId: "ana",
      // an app_id with no installation_id is the app's USER leg (the device flow's grant)
      extra: { app_id: "7", login: "ana-dev", expiry: "2020-01-01T00:00:00Z" },
    });
    const asked: URLSearchParams[] = [];
    const broker = createGrantBroker({
      creds,
      userToken: (body) => {
        asked.push(body);
        return Promise.resolve({
          access_token: "ghu_new",
          refresh_token: "ghr_two",
          expires_in: 28800,
        });
      },
    });
    const h = broker.issue("github:ana", "ana");
    assertEquals(await broker.accessTokenFor(h), "ghu_new");
    assertEquals(asked[0].get("grant_type"), "refresh_token");
    assertEquals(asked[0].get("refresh_token"), "ghr_one");
    // the app's own pair spends it — the client secret never leaves the broker
    assertEquals(asked[0].get("client_id"), "Iv1.abc");
    assertEquals(asked[0].get("client_secret"), "sec");
    // GitHub rotates: store the new refresh token or the next re-issue has nothing to spend
    const row = (await creds.get("github:ana"))!;
    assertEquals(row.value.access_token, "ghu_new");
    assertEquals(row.value.refresh_token, "ghr_two");
    assert(Date.parse(row.extra!.expiry as string) > Date.now());
    assertEquals(await broker.accessTokenFor(h), "ghu_new");
    assertEquals(asked.length, 1, "the fresh token must not re-spend the refresh token");
  });
});

Deno.test("accessTokenFor: a github user grant with no app to refresh by is null", async () => {
  await withVault(async (creds) => {
    await creds.put({
      key: "github:ana",
      value: { token: "", access_token: "ghu_old", refresh_token: "ghr_one" },
      extra: { app_id: "7" }, // the app row is gone — nothing can re-issue this
    });
    const broker = createGrantBroker({
      creds,
      userToken: () => Promise.reject(new Error("must not be called")),
    });
    assertEquals(await broker.accessTokenFor(broker.issue("github:ana")), null);
  });
});

Deno.test("frontedFor: an agent's own row wins over the org's for the same var", () => {
  const rows = [
    { key: "github:org", extra: { env: "GH_TOKEN" } },
    { key: "github:ana", agentId: "ana", extra: { env: "GH_TOKEN" } },
    { key: "crm:bo:1", agentId: "bo", extra: { env: "CRM_TOKEN" } },
    { key: "crm:bo:2", agentId: "bo", extra: { env: "CRM_TOKEN" } },
    { key: "crm:org", extra: { env: "CRM_TOKEN" } },
  ];
  const keys = (agentId: string) => frontedFor(rows, agentId).map((r) => r.key);
  assertEquals(keys("ana"), ["github:ana", "crm:org"]);
  // two of its own contend: the var stays unset, the org's row does not step in
  assertEquals(keys("bo"), ["github:org"]);
});

Deno.test("frontedFor: an agent is fronted with the org's rows and its OWN — never a peer's", () => {
  const rows = [
    { key: "github:org", extra: { env: "GH_TOKEN" } },
    { key: "google:ana@x", agentId: "ana", extra: { env: "GOOGLE_WORKSPACE_CLI_TOKEN" } },
    { key: "google:bo@x", agentId: "bo", extra: { env: "GOOGLE_WORKSPACE_CLI_TOKEN" } },
    { key: "acme:one", extra: { env: "ACME_TOKEN" } },
    { key: "acme:two", extra: { env: "ACME_TOKEN" } },
    { key: "slack:T1:org", extra: {} }, // declares no var: nothing to front
  ];
  const keys = (agentId: string) => frontedFor(rows, agentId).map((r) => r.key);
  assertEquals(keys("ana"), ["github:org", "google:ana@x"]);
  assertEquals(keys("bo"), ["github:org", "google:bo@x"]);
  // a var only peers hold stays unset for the third agent; two org rows contending stay out
  assertEquals(keys("cy"), ["github:org"]);
});

Deno.test("accessTokenFor: a device-flow grant refreshes with no client secret to spend", async () => {
  await withVault(async (creds) => {
    // an app registered with Enable Device Flow and no secret: GitHub asks for none when
    // the token being refreshed is the device flow's own
    await creds.put({
      key: "github:app:7",
      value: { private_key: "unused here", client_id: "Iv1.abc" },
    });
    await creds.put({
      key: "github:ana",
      value: { token: "", access_token: "ghu_old", refresh_token: "ghr_one" },
      agentId: "ana",
      extra: { app_id: "7", login: "ana-dev", expiry: "2020-01-01T00:00:00Z" },
    });
    const asked: URLSearchParams[] = [];
    const broker = createGrantBroker({
      creds,
      userToken: (body) => {
        asked.push(body);
        return Promise.resolve({ access_token: "ghu_new", expires_in: 28800 });
      },
    });
    const h = broker.issue("github:ana", "ana");
    assertEquals(await broker.accessTokenFor(h), "ghu_new");
    assertEquals(asked[0].get("client_id"), "Iv1.abc");
    assertEquals(asked[0].get("client_secret"), null); // absent, not empty
  });
});

Deno.test("accessTokenFor: the org's pasted token is static — nothing is minted for it", async () => {
  await withVault(async (creds) => {
    await creds.put({
      key: "github:org",
      value: { token: "ghp_machine", access_token: "" },
      extra: { login: "acme-bot", env: "GH_TOKEN", hosts: ["api.github.com"] },
    });
    let minted = 0;
    const broker = createGrantBroker({
      creds,
      installationToken: () => {
        minted++;
        return Promise.resolve({ token: "never" });
      },
    });
    const h = broker.issue("github:org");
    assertEquals(await broker.accessTokenFor(h, "api.github.com"), "ghp_machine");
    assertEquals(await broker.accessTokenFor(h, "evil.example"), null); // the hosts still bind
    assertEquals(minted, 0);
  });
});

Deno.test("accessTokenFor: a microsoft grant refreshes at its app's tenant, and the rotated refresh_token is kept", async () => {
  await withVault(async (creds) => {
    await creds.put({
      key: "microsoft:app:mcid",
      value: { client_id: "mcid", client_secret: "msec" },
      extra: { tenant: "contoso.onmicrosoft.com" },
    });
    await creds.put({
      key: "microsoft:ana@contoso.com",
      value: { access_token: "eyJ.old", refresh_token: "0.AAA.old" },
      extra: { client_id: "mcid" },
    });
    const calls: [string, URLSearchParams][] = [];
    const broker = createGrantBroker({
      creds,
      refresh: (url, body) => {
        calls.push([url, body]);
        return Promise.resolve({
          access_token: "eyJ.new",
          refresh_token: "0.AAA.new",
          expires_in: 3599,
        });
      },
    });
    const h = broker.issue("microsoft:ana@contoso.com");
    assertEquals(await broker.accessTokenFor(h), "eyJ.new");
    assertEquals(
      calls[0][0],
      "https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token",
    );
    assertEquals(calls[0][1].get("refresh_token"), "0.AAA.old");
    assertEquals(calls[0][1].get("client_secret"), "msec");
    const row = (await creds.get("microsoft:ana@contoso.com"))!;
    assertEquals(row.value.refresh_token, "0.AAA.new");
    assertEquals(row.extra?.client_id, "mcid"); // the merge keeps the sidecar
    assertEquals(await broker.accessTokenFor(h), "eyJ.new"); // fresh now: no second spend
    assertEquals(calls.length, 1);
  });
});

type Vault = Awaited<ReturnType<typeof openCredentials>>;

/** Two handles on one vault: two processes' views of it, a broker over each. */
async function withTwoHandles(fn: (a: Vault, b: Vault) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir();
  await membersAt(dir, "ana", "bo");
  const [a, b] = [await openCredentials(dir), await openCredentials(dir)];
  try {
    await fn(a, b);
  } finally {
    await a.close();
    await b.close();
    await Deno.remove(dir, { recursive: true });
  }
}

/** A member's grant on the GitHub app's user leg, its access token expired. */
async function seedUserGrant(creds: Vault): Promise<void> {
  await creds.put({ key: "github:app:7", value: { client_id: "Iv1.abc" } });
  await creds.put({
    key: "github:ana",
    value: { access_token: "ghu_0", refresh_token: "ghr_1" },
    agentId: "ana",
    extra: { app_id: "7", login: "ana-dev", expiry: "2020-01-01T00:00:00Z" },
  });
}

/** GitHub's user-token endpoint as it rotates: a refresh token is spent the moment it
 *  arrives, for a new pair answered `ms` later, and one spent before is refused as dead. */
function rotatingIssuer(ms = 30) {
  let live = "ghr_1";
  let n = 0;
  const spent: string[] = [];
  const userToken = async (body: URLSearchParams): Promise<TokenResponse> => {
    const token = body.get("refresh_token")!;
    spent.push(token);
    let answer: TokenResponse = { error: "invalid_grant", error_description: "already used" };
    if (token === live) {
      live = `ghr_${++n + 1}`;
      answer = { access_token: `ghu_${n}`, refresh_token: live, expires_in: 28800 };
    }
    await new Promise((r) => setTimeout(r, ms));
    return answer;
  };
  return { spent, userToken };
}

Deno.test("two brokers on one vault re-issue a rotating grant once, and neither signs it out", async () => {
  await withTwoHandles(async (a, b) => {
    await seedUserGrant(a);
    const issuer = rotatingIssuer();
    // main's proxy and the github connector's dispatch, each a process with its own broker
    const proxy = createGrantBroker({ creds: a, userToken: issuer.userToken });
    const dispatch = createGrantBroker({ creds: b, userToken: issuer.userToken });
    const race = () =>
      Promise.all(
        [proxy, dispatch, proxy, dispatch].map((broker) => tokenOf(broker, "github:ana", "ana")),
      );

    assertEquals(await race(), ["ghu_1", "ghu_1", "ghu_1", "ghu_1"]);
    assertEquals(issuer.spent, ["ghr_1"], "the refresh token is spent once");
    assertEquals((await b.get("github:ana"))!.value.refresh_token, "ghr_2");

    // the next expiry spends the rotated token, once again, whoever asks
    await a.put({ key: "github:ana", value: {}, extra: { expiry: "2020-01-01T00:00:00Z" } });
    assertEquals(await race(), ["ghu_2", "ghu_2", "ghu_2", "ghu_2"]);
    assertEquals(issuer.spent, ["ghr_1", "ghr_2"]);
    assertEquals(proxy.refusal!(proxy.issue("github:ana")), undefined);
    assertEquals(dispatch.refusal!(dispatch.issue("github:ana")), undefined);
  });
});

Deno.test("a broker that read the row before another re-issued it spends the token written, not the refresh token", async () => {
  await withTwoHandles(async (a, b) => {
    await seedUserGrant(a);
    const issuer = rotatingIssuer(0);
    // this process reads the expired row, and is held there while the other re-issues it
    let resume!: () => void;
    const held = new Promise<void>((r) => resume = r);
    let reads = 0;
    const slow = {
      ...a,
      get: async (key: string) => {
        const row = await a.get(key);
        if (reads++ === 0) await held;
        return row;
      },
    };
    const stale = createGrantBroker({ creds: slow, userToken: issuer.userToken });
    const other = createGrantBroker({ creds: b, userToken: issuer.userToken });
    const late = tokenOf(stale, "github:ana", "ana");
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(await tokenOf(other, "github:ana", "ana"), "ghu_1");
    resume();
    assertEquals(await late, "ghu_1");
    assertEquals(issuer.spent, ["ghr_1"]);
  });
});

Deno.test("a refusal of a refresh token another writer rotated meanwhile uses the row it wrote", async () => {
  await withTwoHandles(async (a, b) => {
    await seedUserGrant(a);
    // a writer that takes no claim (a process of an older release) spends the token first:
    // the issuer refuses this broker's spend as it would a revoked grant
    const broker = createGrantBroker({
      creds: a,
      userToken: async () => {
        await b.put({
          key: "github:ana",
          value: { access_token: "ghu_theirs", refresh_token: "ghr_theirs" },
          extra: { expiry: new Date(Date.now() + 28800_000).toISOString() },
        });
        return { error: "invalid_grant" };
      },
    });
    const h = broker.issue("github:ana", "ana");
    assertEquals(await broker.accessTokenFor(h), "ghu_theirs");
    assertEquals(broker.refusal!(h), undefined);

    // a refusal of the token the row still holds is the grant's end
    await a.put({ key: "github:ana", value: {}, extra: { expiry: "2020-01-01T00:00:00Z" } });
    const dead = createGrantBroker({
      creds: a,
      userToken: () => Promise.resolve({ error: "invalid_grant" }),
    });
    await assertRejects(() => tokenOf(dead, "github:ana"), SignedOut, "invalid_grant");
  });
});

Deno.test("a re-issue another broker holds is waited out, and the claim of one that died is taken once it lapses", async () => {
  await withTwoHandles(async (a, b) => {
    await seedUserGrant(a);
    const issuer = rotatingIssuer(0);
    const t0 = Date.now();
    assert(await b.claimReissue("github:ana", "elsewhere", t0, t0 + 60_000));
    const broker = createGrantBroker({ creds: a, userToken: issuer.userToken });
    const waiting = tokenOf(broker, "github:ana", "ana");
    await new Promise((r) => setTimeout(r, 300));
    assertEquals(issuer.spent, [], "nothing is spent while the claim is held");
    // let go with no token written: the waiter takes the claim and re-issues
    await b.releaseReissue("github:ana", "elsewhere");
    assertEquals(await waiting, "ghu_1");

    // a holder that died never lets go, and its claim lapses at the time it named
    await a.put({ key: "github:ana", value: {}, extra: { expiry: "2020-01-01T00:00:00Z" } });
    assert(await b.claimReissue("github:ana", "dead", t0, t0 + 1_000));
    const later = createGrantBroker({
      creds: a,
      userToken: issuer.userToken,
      now: () => t0 + 1_000,
    });
    assertEquals(await tokenOf(later, "github:ana", "ana"), "ghu_2");
    assertEquals(issuer.spent, ["ghr_1", "ghr_2"]);
  });
});

Deno.test("settle: the re-issue on the wire has landed in the vault when settle answers", async () => {
  await withVault(async (creds) => {
    await seedUserGrant(creds);
    const issuer = rotatingIssuer(50);
    const broker = createGrantBroker({ creds, userToken: issuer.userToken });
    const pending = broker.accessTokenFor(broker.issue("github:ana"));
    while (issuer.spent.length === 0) await new Promise((r) => setTimeout(r, 5));
    await broker.settle();
    assertEquals((await creds.get("github:ana"))!.value.refresh_token, "ghr_2");
    assert(await creds.claimReissue("github:ana", "next", Date.now(), Date.now() + 1)); // let go
    assertEquals(await pending, "ghu_1");
  });
});

/** A broker in a worker of its own — its own isolate and its own handle on the vault, a
 *  process's view — that asks for the grant's token on `go`, against the issuer at `url`.
 *  `ready` once it is open, so the asks of several start together. */
function brokerWorker(
  dir: string,
  url: string,
): { ready: Promise<string>; go: () => Promise<string> } {
  const code = `
  import { openCredentials } from ${JSON.stringify(import.meta.resolve("../store/credentials.ts"))};
  import { createGrantBroker, tokenOf } from ${JSON.stringify(import.meta.resolve("./grants.ts"))};
  const creds = await openCredentials(${JSON.stringify(dir)});
  const broker = createGrantBroker({
    creds,
    userToken: async (body) => await (await fetch(${
    JSON.stringify(url)
  }, { method: "POST", body })).json(),
  });
  self.onmessage = async () => {
    let said;
    try { said = await tokenOf(broker, "github:ana", "ana"); } catch (err) { said = String(err); }
    await creds.close();
    self.postMessage(said);
  };
  self.postMessage("ready");
`;
  const w = new Worker(URL.createObjectURL(new Blob([code], { type: "application/javascript" })), {
    type: "module",
  });
  const next = () =>
    new Promise<string>((resolve, reject) => {
      w.onmessage = (e) => resolve(e.data);
      w.onerror = (e) => reject(e.error ?? new Error(e.message));
    });
  const ready = next();
  return {
    ready,
    go: async () => {
      await ready;
      const said = next();
      w.postMessage("go");
      try {
        return await said;
      } finally {
        w.terminate();
      }
    },
  };
}

Deno.test("brokers in four isolates, each on its own handle, spend a rotating refresh token once", async () => {
  const dir = await Deno.makeTempDir();
  await membersAt(dir, "ana", "bo");
  const seeding = await openCredentials(dir);
  await seedUserGrant(seeding);
  const issuer = rotatingIssuer(50);
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    async (req) => Response.json(await issuer.userToken(new URLSearchParams(await req.text()))),
  );
  try {
    const url = `http://127.0.0.1:${server.addr.port}/`;
    const workers = [1, 2, 3, 4].map(() => brokerWorker(dir, url));
    await Promise.all(workers.map((w) => w.ready));
    assertEquals(await Promise.all(workers.map((w) => w.go())), [
      "ghu_1",
      "ghu_1",
      "ghu_1",
      "ghu_1",
    ]);
    assertEquals(issuer.spent, ["ghr_1"]);
    assertEquals((await seeding.get("github:ana"))!.value.refresh_token, "ghr_2");
  } finally {
    await server.shutdown();
    await seeding.close();
    await Deno.remove(dir, { recursive: true });
  }
});
