/**
 * slack connect: the paste door (§4). The paste is the grant, and the grant writes the
 * map — but only after Slack vouches for it: auth.test resolves the workspace (a token
 * string never identifies one) and a rejected token writes NOTHING.
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { missingScopes } from "./config.ts";
import {
  APP_PREFIX,
  appIdOf,
  connectSlackApp,
  connectSlackBot,
  connectSlackSocket,
  connectSlackUser,
  manifestUrl,
  slackDoor,
  slackHave,
  slackNext,
  withScopes,
} from "./connect.ts";
import { DEFAULT_BOT_SCOPES, DEFAULT_USER_SCOPES } from "./config.ts";
import { type ConnectionRow, type MembershipRow, modeOf } from "../../store/connections.ts";
import type { CredentialRow } from "../../store/credentials.ts";
import type { Appender } from "../../store/log.ts";
import type { Draft, Event, MessageEvent } from "../../types.ts";
import { newId } from "../../store/id.ts";
import { appOf } from "../signin.ts";

const LINKED_AT = "2026-10-20T00:00:00.000Z";
/** What a door writes on the row it links: up, no reason left standing. */
const UP = { state: "connected", connected_at: LINKED_AT, error: null };
/** And on a member's: neither mark of a mode (connect/mode.ts). */
const FULL = { self_only: null, unmirrored: false };

function harness() {
  const connections: ConnectionRow[] = [];
  const memberships: MembershipRow[] = [];
  const credentials: CredentialRow[] = [];
  const published: Event[] = [];
  return {
    connections,
    memberships,
    credentials,
    published,
    deps: {
      principal: "matias",
      now: () => LINKED_AT,
      openSelfIm: () => Promise.resolve<string | undefined>("D0SELF"),
      creds: {
        put: (row: CredentialRow) => {
          credentials.push(row);
          return Promise.resolve();
        },
      },
      store: {
        connection: (_service: string, address: string) =>
          Promise.resolve(connections.findLast((c) => c.address === address) ?? null),
        upsertConnections: (rows: ConnectionRow[]) => {
          connections.push(...rows);
          return Promise.resolve();
        },
        upsertMemberships: (rows: MembershipRow[]) => {
          memberships.push(...rows);
          return Promise.resolve();
        },
        abandon: () => Promise.resolve(0),
      },
      publish: ((e: Draft) => {
        const stored = { ...e, id: e.id ?? newId() } as Event;
        published.push(stored);
        return Promise.resolve(stored);
      }) as Appender["publish"],
    },
  };
}

Deno.test("connect: a verified paste registers the workspace + the owned grant + note", async () => {
  const h = harness();
  const { team, user } = await connectSlackUser("xoxp-secret", {
    ...h.deps,
    authTest: () => Promise.resolve({ ok: true, team_id: "T1", user_id: "U7" }),
  });

  assertEquals({ team, user }, { team: "T1", user: "U7" });
  // the workspace (the anchor events carry — registering it opens the gate) and the
  // grant `<team>:<user>` (identity + credential edge, §4)
  assertEquals(h.connections, [
    { service: "slack", address: "T1" },
    {
      service: "slack",
      address: "T1:U7",
      agentId: "matias",
      credentialKey: "slack:T1:matias",
      // linked, so up; and the mind-alias binding (§4): the self-DM, resolved with the
      // grant in hand
      extra: { ...UP, ...FULL, mirrors: { self: "D0SELF" } },
    },
  ]);
  assertEquals(h.credentials, [
    { key: "slack:T1:matias", value: { token: "xoxp-secret" }, agentId: "matias" },
  ]);
  // the note is the principal's to see — membership carries it on a stub workspace (§6)
  assertEquals(h.memberships, [
    { service: "slack", connection: "T1", conversation: "connect", agentId: "matias" },
  ]);
  assertEquals(h.published.length, 1); // the grant crossed the frontier as an event
});

Deno.test("connect: an unresolvable self-DM still grants — just without the alias binding", async () => {
  const h = harness();
  await connectSlackUser("xoxp-secret", {
    ...h.deps,
    authTest: () => Promise.resolve({ ok: true, team_id: "T1", user_id: "U7" }),
    openSelfIm: () => Promise.reject(new Error("missing_scope")),
  });
  assertEquals(h.connections[1], {
    service: "slack",
    address: "T1:U7",
    agentId: "matias",
    credentialKey: "slack:T1:matias",
    extra: { ...UP, ...FULL },
  });
  assertEquals(h.published.length, 1); // the note still crosses (and says the alias is unbound)
});

Deno.test("connect: --others marks the grant and says so, and a paste after it that names no mode keeps it", async () => {
  const h = harness();
  const deps = {
    ...h.deps,
    authTest: () => Promise.resolve({ ok: true, team_id: "T1", user_id: "U7" }),
  };
  await connectSlackUser("xoxp-secret", { ...deps, mode: "others" });
  await connectSlackUser("xoxp-secret", deps);
  await connectSlackUser("xoxp-secret", { ...deps, mode: "full" });
  assertEquals(h.connections.filter((c) => c.agentId).map((c) => modeOf(c)), [
    "others",
    "others",
    "full",
  ]);
  const notes = h.published.map((e) => (e as MessageEvent).parts[0]);
  assertStringIncludes(JSON.stringify(notes[0]), "(slack user U7), the mind not mirrored on it");
  assertStringIncludes(JSON.stringify(notes[2]), "mind-alias bound to self-DM D0SELF");
});

Deno.test("connect: a BOT token paste is refused by shape — auth.test would vouch for it", async () => {
  const h = harness();
  await assertRejects(
    () =>
      connectSlackUser("xoxb-bot-token", {
        ...h.deps,
        // auth.test WOULD say ok (with the bot's own user id) — the guard must fire first
        authTest: () => Promise.resolve({ ok: true, team_id: "T1", user_id: "UBOT" }),
      }),
    Error,
    "BOT token",
  );
  assertEquals(h.connections.length, 0); // the bot's handle never binds to a human
  assertEquals(h.credentials.length, 0);
});

Deno.test("connect: a rejected token writes NOTHING — verify before the map", async () => {
  const h = harness();
  await assertRejects(
    () =>
      connectSlackUser("xoxp-forged", {
        ...h.deps,
        authTest: () => Promise.resolve({ ok: false, error: "invalid_auth" }),
      }),
    Error,
    "invalid_auth",
  );
  assertEquals(h.connections.length, 0);
  assertEquals(h.credentials.length, 0);
  assertEquals(h.published.length, 0);
});

Deno.test("connect: the manifest's consent comes from the catalog, not the seed", async () => {
  const seed = JSON.parse(
    await Deno.readTextFile(new URL("../../seed/slack-manifest.json", import.meta.url)),
  ) as { oauth_config?: Record<string, unknown>; settings: Record<string, unknown> };
  // the seed is the app's SHAPE — name, bot user, events, the carrier — and consent is
  // the catalog's alone. A manifest Slack BUILDS from must also carry nothing it would
  // refuse: a redirect url is knowable only once the org has a public door, and a
  // placeholder fails validation, so it rides only when there is one.
  assertEquals(seed.oauth_config, undefined);
  assertEquals(seed.settings.socket_mode_enabled, true);

  const filled = withScopes(seed, { bot: DEFAULT_BOT_SCOPES, user: DEFAULT_USER_SCOPES }) as {
    oauth_config: { scopes: Record<string, string[]>; redirect_urls?: string[] };
  };
  assertEquals(filled.oauth_config.scopes.bot, DEFAULT_BOT_SCOPES);
  assertEquals(filled.oauth_config.scopes.user, DEFAULT_USER_SCOPES);
  assertEquals(filled.oauth_config.redirect_urls, undefined);
  const open = withScopes(
    seed,
    { bot: DEFAULT_BOT_SCOPES, user: DEFAULT_USER_SCOPES },
    "https://acme.example.com/slack/oauth/callback",
  ) as { oauth_config: { redirect_urls?: string[] } };
  assertEquals(open.oauth_config.redirect_urls, ["https://acme.example.com/slack/oauth/callback"]);
});

Deno.test("slackDoor: the org's https callback is the door; loopback and http are refused", () => {
  const d = slackDoor("https://liquen.example/slack/oauth/callback");
  assertEquals(d.loopback, false);
  assertEquals(d.start, "https://liquen.example/slack/oauth/start");
  assertThrows(() => slackDoor("http://liquen.example/slack/oauth/callback"), Error, "https");
  assertThrows(() => slackDoor("https://localhost:8787/slack/oauth/callback"), Error, "loopback");
  assertThrows(() => slackDoor("https://liquen.example/slack/oauth"), Error, "/callback");
});

Deno.test("connect: the prefill link embeds the manifest for api.slack.com to build from", () => {
  const url = manifestUrl({ display_information: { name: "mu" } });
  assertEquals(url.startsWith("https://api.slack.com/apps?new_app=1&manifest_json="), true);
  assertEquals(
    decodeURIComponent(url.split("manifest_json=")[1]),
    '{"display_information":{"name":"mu"}}',
  );
});

Deno.test("bot door: xoxb → the org-credentialed anchor + the vault blob", async () => {
  const h = harness();
  const { team, botUser } = await connectSlackBot("xoxb-bot", {
    ...h.deps,
    authTest: () =>
      Promise.resolve({ ok: true, team_id: "T1", user_id: "UBOT", url: "https://x.slack.com" }),
  });

  assertEquals({ team, botUser }, { team: "T1", botUser: "UBOT" });
  // TWO rows, the same pair the hosted door writes: the bare workspace stub (the anchor
  // of personal-witnessed deliveries, membership-only) and the bot's own grant row
  // `<team>:<bot user>`, org-credentialed — where bot-witnessed deliveries anchor (§4);
  // neither has an owner or a membership (§6)
  assertEquals(h.connections, [
    { service: "slack", address: "T1" },
    { service: "slack", address: "T1:UBOT", credentialKey: "slack:T1:org", extra: UP },
  ]);
  assertEquals(h.memberships.length, 0);
  assertEquals(h.credentials[0].key, "slack:T1:org");
  // the identity ALONE — the carrier is app-scoped and lives at its own door
  assertEquals(h.credentials[0].value, { token: "xoxb-bot" });
  assertEquals(h.credentials[0].extra?.bot_user, "UBOT");
  assertEquals(h.published.length, 1); // the note crossed the frontier as an event
});

Deno.test("bot door: a USER token is refused by shape and points at the user paste", async () => {
  const h = harness();
  await assertRejects(
    () =>
      connectSlackBot("xoxp-user", {
        ...h.deps,
        authTest: () => Promise.resolve({ ok: true, team_id: "T1", user_id: "U7" }),
      }),
    Error,
    "--user",
  );
  assertEquals(h.connections.length, 0);
  assertEquals(h.credentials.length, 0);
});

Deno.test("app door: the client lands under its own id; pick = only one, or by id", async () => {
  const rows = new Map<string, CredentialRow>();
  const creds = {
    put: (r: CredentialRow) => {
      rows.set(r.key, r);
      return Promise.resolve();
    },
    get: (k: string) => Promise.resolve(rows.get(k) ?? null),
    list: (p: string) => Promise.resolve([...rows.values()].filter((r) => r.key.startsWith(p))),
  };
  const pick = (named?: string) => appOf(creds, APP_PREFIX, "liquen connect slack user", named);
  await assertRejects(() => pick(), Error, "liquen connect slack app");
  const key = await connectSlackApp({ clientId: "123.456", clientSecret: "sec" }, creds);
  assertEquals(key, "slack:app:123.456");
  assertEquals((await pick()).value.client_id, "123.456");
  assertEquals((await pick("123.456")).value.client_secret, "sec");
  await connectSlackApp({ clientId: "789.000", clientSecret: "sec2" }, creds);
  await assertRejects(() => pick(), Error, "--app"); // several ⇒ pick explicitly
});

Deno.test("connect: a paste short of the ask is stored, and says what it cannot do", async () => {
  const h = harness();
  const { missing } = await connectSlackUser("xoxp-secret", {
    ...h.deps,
    asked: ["chat:write", "channels:history", "files:read"],
    // the header Slack answers with — the only account a PASTED token gives of its reach
    authTest: () =>
      Promise.resolve({
        ok: true,
        team_id: "T1",
        user_id: "U7",
        scopes: ["identify", "chat:write", "channels:history"],
      }),
  });

  assertEquals(missing, ["files:read"]);
  // the grant still LANDS — it is real, it just cannot do everything asked of it
  assertEquals(h.connections.length, 2);
  const note = h.published[0];
  assert(note.type === "message" && note.parts[0].type === "text");
  assertStringIncludes(note.parts[0].text, "NOT granted: files:read");
});

Deno.test("connect: a token carrying the whole ask claims no shortfall", async () => {
  const h = harness();
  const { missing } = await connectSlackUser("xoxp-secret", {
    ...h.deps,
    asked: ["chat:write"],
    authTest: () =>
      Promise.resolve({ ok: true, team_id: "T1", user_id: "U7", scopes: ["chat:write"] }),
  });
  assertEquals(missing, []);
  const note = h.published[0];
  assert(note.type === "message" && note.parts[0].type === "text");
  assert(!note.parts[0].text.includes("NOT granted"));
});

Deno.test("connect: the bot door weighs the paste against the org's bot scopes", async () => {
  const h = harness();
  const { missing } = await connectSlackBot("xoxb-secret", {
    creds: h.deps.creds,
    store: h.deps.store,
    publish: h.deps.publish,
    asked: ["chat:write", "users:read"],
    authTest: () =>
      Promise.resolve({ ok: true, team_id: "T1", user_id: "UBOT", scopes: ["chat:write"] }),
  });
  assertEquals(missing, ["users:read"]);
});

Deno.test("missingScopes: a token with no scopes on the wire owes the whole ask", () => {
  assertEquals(missingScopes(["a", "b"], undefined), ["a", "b"]);
  assertEquals(missingScopes(["a", "b"], "b,a"), []); // comma-separated, any order
  assertEquals(missingScopes(["a"], ["a", "extra"]), []); // extra reach is not a shortfall
});

const none = { app: false, bot: false, appToken: false, signingSecret: false, user: false };

Deno.test("slackHave: the vault's slack rows sort into app, bot, carriers, user", () => {
  assertEquals(
    slackHave([
      { key: "slack:app:cid", value: { client_id: "cid" } },
      { key: "slack:socket:A1", value: { app_token: "xapp-x" } },
      { key: "slack:T1:org", value: { token: "xoxb-x" } },
      { key: "slack:T1:matias", value: { token: "xoxp-x" } },
    ]),
    { ...none, app: true, bot: true, appToken: true, user: true },
  );
  // an identity is not a carrier: the two are stored, and asked for, apart
  assertEquals(
    slackHave([{ key: "slack:T1:org", value: { token: "xoxb-x" } }]),
    { ...none, bot: true },
  );
  assertEquals(
    slackHave([{ key: "slack:socket:A1", value: { app_token: "xapp-x" } }]),
    { ...none, appToken: true },
  );
  assertEquals(
    slackHave([{ key: "slack:app:cid", value: { client_id: "cid", signing_secret: "s" } }]),
    { ...none, app: true, signingSecret: true },
  );
});

Deno.test("slackNext: a user leg alone is told what inbound still needs", () => {
  const next = slackNext({ ...none, user: true });
  assertEquals(next.length, 3); // the bot, the carrier, the oauth client
  assertStringIncludes(next[0], "liquen connect slack app --bot");
  assertStringIncludes(next[1], "refuses to start");
  assertStringIncludes(next[1], "App-Level Tokens");
  assertStringIncludes(next[1], "PUBLIC request URL"); // the alternative, named
  assertStringIncludes(next[2], "liquen connect slack app");
  assertStringIncludes(next[2], "liquen connect slack user"); // the one door that needs it
});

Deno.test("slackNext: a bot without a carrier is told where to generate one", () => {
  const next = slackNext({ ...none, app: true, bot: true });
  assertEquals(next.length, 1);
  assertStringIncludes(next[0], "App-Level Tokens");
  assertStringIncludes(next[0], "connections:write");
  assertStringIncludes(next[0], "authorizations:read");
});

Deno.test("slackNext: a signing secret is a carrier — events over HTTP owe no socket", () => {
  assertEquals(slackNext({ ...none, app: true, bot: true, signingSecret: true }), []);
});

Deno.test("slackNext: an app and nothing else is told an app is not a grant", () => {
  const next = slackNext({ ...none, app: true });
  assertStringIncludes(next[0], "no identity yet");
});

Deno.test("slackNext: carrier + both legs owes nothing", () => {
  assertEquals(slackNext({ ...none, app: true, bot: true, appToken: true, user: true }), []);
});

Deno.test("socket door: the app id comes from the token, so one app is one socket", () => {
  assertEquals(appIdOf("xapp-1-A0BP6GSJ1S4-1175398670000-abc123"), "A0BP6GSJ1S4");
  assertEquals(appIdOf("xoxb-not-an-app-token"), null);
  assertEquals(appIdOf("xapp-1"), null); // truncated
});

Deno.test("socket door: a live token lands under its app id, as a carrier and nothing else", async () => {
  const h = harness();
  const { appId } = await connectSlackSocket("xapp-1-A99-123-secret", {
    creds: h.deps.creds,
    probe: () => Promise.resolve({ ok: true }),
  });
  assertEquals(appId, "A99");
  assertEquals(h.credentials[0].key, "slack:socket:A99");
  assertEquals(h.credentials[0].value, { app_token: "xapp-1-A99-123-secret" });
  // a carrier is not a grant: no anchor, no membership, no event crossed the frontier
  assertEquals(h.connections, []);
  assertEquals(h.memberships, []);
  assertEquals(h.published, []);
});

Deno.test("socket door: a refused token writes nothing", async () => {
  const h = harness();
  await assertRejects(
    () =>
      connectSlackSocket("xapp-1-A99-123-secret", {
        creds: h.deps.creds,
        probe: () => Promise.resolve({ ok: false, error: "invalid_auth" }),
      }),
    Error,
    "invalid_auth",
  );
  assertEquals(h.credentials.length, 0);
});

Deno.test("socket door: an identity token is refused by shape, and pointed home", async () => {
  const h = harness();
  await assertRejects(
    () => connectSlackSocket("xoxb-bot", { creds: h.deps.creds, probe: () => never() }),
    Error,
    "--bot",
  );
  assertEquals(h.credentials.length, 0);
});

const never = (): Promise<{ ok: boolean }> => {
  throw new Error("the shape guard must refuse before any call to Slack");
};

Deno.test("socket door: the default probe's apps.connections.open call carries a timeout signal", async () => {
  const seen: RequestInit[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = ((_i: RequestInfo | URL, init?: RequestInit) => {
    seen.push(init ?? {});
    return Promise.resolve(Response.json({ ok: true, url: "wss://x" }));
  }) as typeof fetch;
  const { deps } = harness();
  try {
    const { appId } = await connectSlackSocket("xapp-1-A0APP-1-abc", { creds: deps.creds });
    assertEquals(appId, "A0APP");
  } finally {
    globalThis.fetch = real;
  }
  assertEquals(seen.length, 1);
  assert(seen[0].signal instanceof AbortSignal, "the probe is bounded");
});

Deno.test("config: the bot leg reads files — `url_private` answers a sign-in page otherwise", () => {
  assert(DEFAULT_BOT_SCOPES.includes("files:read"));
  assert(DEFAULT_USER_SCOPES.includes("files:read")); // both legs read the same
  assertEquals(new Set(DEFAULT_USER_SCOPES).size, DEFAULT_USER_SCOPES.length); // no duplicates
  assertEquals(new Set(DEFAULT_BOT_SCOPES).size, DEFAULT_BOT_SCOPES.length);
  // the rooms port's writes, each under the leg's own name for the act
  assert(
    DEFAULT_BOT_SCOPES.includes("channels:manage") &&
      !DEFAULT_USER_SCOPES.includes("channels:manage"),
  );
  assert(
    DEFAULT_USER_SCOPES.includes("channels:write") &&
      !DEFAULT_BOT_SCOPES.includes("channels:write"),
  );
  for (const s of ["groups:write", "mpim:write", "im:write", "channels:write.invites"]) {
    assert(DEFAULT_BOT_SCOPES.includes(s) && DEFAULT_USER_SCOPES.includes(s), s);
  }
});

Deno.test("bot door: a bot lands shared, owned by no agent (§4)", async () => {
  const h = harness();
  await connectSlackBot("xoxb-bot", {
    ...h.deps,
    authTest: () => Promise.resolve({ ok: true, team_id: "T1", user_id: "UBOT" }),
  });
  assertEquals(h.connections[1], {
    service: "slack",
    address: "T1:UBOT",
    credentialKey: "slack:T1:org",
    extra: UP,
  });
});
