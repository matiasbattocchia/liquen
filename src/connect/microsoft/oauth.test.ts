import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { createMicrosoftOAuth, type MicrosoftTokens, missingScopes } from "./oauth.ts";
import { openCredentials } from "../../store/credentials.ts";
import { membersAt } from "../../testing.ts";
import type { Draft, Event } from "../../types.ts";
import { newId } from "../../store/id.ts";
import type { Appender } from "../../store/log.ts";
import { type ConnectionRow, type MembershipRow, modeOf } from "../../store/connections.ts";
import { DEFAULT_SCOPES } from "./config.ts";
import { fakeGate, ticket } from "../testing.ts";

const LINKED_AT = "2026-10-20T00:00:00.000Z";

/** The open sign-ins the tests start: ana's, the org's, a narrow ask, and a reconnect. */
const TICKETS = [
  ticket("t-ana", { service: "microsoft", agentId: "ana", extra: { scopes: DEFAULT_SCOPES } }),
  ticket("t-org", { service: "microsoft", extra: { scopes: DEFAULT_SCOPES } }),
  ticket("t-narrow", {
    service: "microsoft",
    agentId: "ana",
    extra: { scopes: ["openid", "offline_access", "User.Read", "Sites.ReadWrite.All"] },
  }),
  ticket("t-again", {
    service: "microsoft",
    agentId: "ana",
    extra: { scopes: DEFAULT_SCOPES, account: "ana@contoso.com" },
  }),
  ticket("t-others", {
    service: "microsoft",
    agentId: "ana",
    extra: { scopes: DEFAULT_SCOPES, mode: "others" },
  }),
];

const CONFIG = {
  clientId: "cid",
  clientSecret: "sec",
  tenant: "contoso.onmicrosoft.com",
  redirectUri: "https://x.example/oauth/microsoft/callback",
};

/** A JWT the way the test needs one: only the payload is ever read. */
function jwt(claims: Record<string, string>): string {
  const b64 = btoa(JSON.stringify(claims)).replace(/\+/g, "-").replace(/\//g, "_");
  return `h.${b64}.s`;
}

const TOKENS: MicrosoftTokens = {
  access_token: "eyJ.short",
  refresh_token: "0.AAA.long",
  expires_in: 3599,
  scope: "User.Read Calendars.ReadWrite Mail.ReadWrite Mail.Send Chat.ReadWrite Chat.Create " +
    "ChatMember.ReadWrite ChatMessage.Send ChannelMessage.Read.All ChannelMessage.Send " +
    "ChannelMessage.ReadWrite Team.ReadBasic.All Channel.ReadBasic.All Channel.Create " +
    "ChannelMember.ReadWrite.All ChannelSettings.ReadWrite.All Files.ReadWrite",
  id_token: jwt({ preferred_username: "ana@contoso.com", oid: "o-1", tid: "t-1" }),
};

async function withOAuth(
  fn: (t: {
    published: Event[];
    connections: ConnectionRow[];
    memberships: MembershipRow[];
    creds: Awaited<ReturnType<typeof openCredentials>>;
    gate: ReturnType<typeof fakeGate>;
    start: (query?: string) => Promise<Response>;
    callback: (query: string) => Promise<Response>;
  }) => Promise<void>,
  tokens: MicrosoftTokens = TOKENS,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  await membersAt(dir, "ana", "bo");
  const creds = await openCredentials(dir);
  const published: Event[] = [];
  const connections: ConnectionRow[] = [];
  const memberships: MembershipRow[] = [];
  const gate = fakeGate(TICKETS);
  const handler = createMicrosoftOAuth({
    config: () => Promise.resolve(CONFIG),
    gate,
    creds,
    now: () => LINKED_AT,
    store: {
      connection: () => Promise.resolve(null),
      upsertConnections: (rows) => {
        connections.push(...rows);
        return Promise.resolve();
      },
      upsertMemberships: (rows) => {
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
    exchange: () => Promise.resolve(tokens),
  });
  try {
    await fn({
      published,
      connections,
      memberships,
      creds,
      gate,
      start: (query = "") =>
        handler(new Request(`https://x.example/oauth/microsoft/start${query}`)),
      callback: (query) =>
        handler(new Request(`https://x.example/oauth/microsoft/callback${query}`)),
    });
  } finally {
    await creds.close();
    await Deno.remove(dir, { recursive: true });
  }
}

function stateOf(res: Response): string {
  return new URL(res.headers.get("location")!).searchParams.get("state")!;
}

Deno.test("start: 302 to the app's tenant, the ticket's scopes, the member picks the account", async () => {
  await withOAuth(async (t) => {
    const res = await t.start("?ticket=t-ana");
    assertEquals(res.status, 302);
    const loc = new URL(res.headers.get("location")!);
    assertEquals(
      loc.origin + loc.pathname,
      "https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/authorize",
    );
    assertEquals(loc.searchParams.get("client_id"), "cid");
    assertEquals(loc.searchParams.get("redirect_uri"), CONFIG.redirectUri);
    assertEquals(loc.searchParams.get("prompt"), "select_account");
    assertStringIncludes(loc.searchParams.get("scope")!, "offline_access"); // ⇒ a refresh token
    assertStringIncludes(loc.searchParams.get("scope")!, "Calendars.ReadWrite");
    assert(stateOf(res).length > 0);
  });
});

Deno.test("start: a reconnect preselects its account; a link with no ticket is refused", async () => {
  await withOAuth(async (t) => {
    const loc = new URL((await t.start("?ticket=t-again")).headers.get("location")!);
    assertEquals(loc.searchParams.get("login_hint"), "ana@contoso.com");
    assertEquals(loc.searchParams.get("prompt"), null);
    assertEquals((await t.start("?agent=ana")).status, 410);
  });
});

Deno.test("callback: the grant writes the map — vault, connection, membership, event", async () => {
  await withOAuth(async (t) => {
    const state = stateOf(await t.start("?ticket=t-ana"));
    const res = await t.callback(`?code=c0de&state=${state}`);
    assertEquals(res.status, 200);
    assertStringIncludes(await res.text(), "close this window");
    const row = (await t.creds.get("microsoft:ana@contoso.com"))!;
    assertEquals(row.value.refresh_token, "0.AAA.long");
    assertEquals(row.value.access_token, "eyJ.short");
    assertEquals(row.agentId, "ana");
    assertEquals(row.extra!.client_id, "cid"); // what the broker refreshes with
    assertEquals(row.extra!.oid, "o-1");
    assertEquals(row.extra!.tid, "t-1");
    // the proxy declaration rides every grant: main fronts it, the swap binds it (§9)
    assertEquals(row.extra!.env, "MICROSOFT_GRAPH_TOKEN");
    assertEquals(row.extra!.hosts, ["graph.microsoft.com"]);
    assertEquals(t.connections, [{
      service: "microsoft",
      address: "ana@contoso.com",
      agentId: "ana",
      credentialKey: "microsoft:ana@contoso.com",
      extra: {
        state: "connected",
        connected_at: LINKED_AT,
        error: null,
        self_only: null,
        unmirrored: false,
      },
    }]);
    assertEquals(t.memberships.length, 1);
    assertEquals(t.published.length, 1);
    assertEquals(t.published[0].envelope.service, "microsoft");
    assertEquals(t.gate.seen.judged, [{
      ticket: "t-ana",
      who: { address: "ana@contoso.com", email: "ana@contoso.com" },
    }]);
    assertEquals(t.gate.seen.landed, [{ ticket: "t-ana", account: "ana@contoso.com" }]);
  });
});

Deno.test("callback: the account lands in the mode the ticket asked for, and the note says it", async () => {
  await withOAuth(async (t) => {
    const state = stateOf(await t.start("?ticket=t-others"));
    assertEquals((await t.callback(`?code=c&state=${state}`)).status, 200);
    assertEquals(modeOf(t.connections[0]), "others");
    assertStringIncludes(
      JSON.stringify(t.published[0]),
      "ana@contoso.com for ana, the mind not mirrored on it",
    );
  });
});

Deno.test("callback: an ownerless ticket mints an ownerless grant — no membership, no owner", async () => {
  await withOAuth(async (t) => {
    const state = stateOf(await t.start("?ticket=t-org"));
    assertEquals((await t.callback(`?code=c&state=${state}`)).status, 200);
    assertEquals((await t.creds.get("microsoft:ana@contoso.com"))!.agentId, undefined);
    assertEquals(t.connections[0].agentId, undefined);
    assertEquals(t.memberships, []);
  });
});

Deno.test("callback: a state is spent once; a refusal on the wire is reported as such", async () => {
  await withOAuth(async (t) => {
    const state = stateOf(await t.start("?ticket=t-org"));
    assertEquals((await t.callback(`?code=c&state=${state}`)).status, 200);
    assertEquals((await t.callback(`?code=c&state=${state}`)).status, 400);
    const refused = await t.callback(
      "?error=access_denied&error_description=AADSTS65004%3A+User+declined+to+consent",
    );
    assertEquals(refused.status, 400);
    assertStringIncludes(await refused.text(), "declined to consent");
    // with the state on it, the refusal ends the sign-in the state names
    const named = stateOf(await t.start("?ticket=t-ana"));
    await t.callback(`?error=access_denied&error_description=declined&state=${named}`);
    assertEquals(t.gate.seen.failed, [{ ticket: "t-ana", why: "declined" }]);
  });
});

Deno.test("callback: a shortfall is reported in the ask's spelling, OpenID scopes aside", async () => {
  await withOAuth(async (t) => {
    const state = stateOf(await t.start("?ticket=t-narrow"));
    const res = await t.callback(`?code=c&state=${state}`);
    assertStringIncludes(await res.text(), "Sites.ReadWrite.All");
    assertEquals(t.gate.seen.landed[0].missing, ["Sites.ReadWrite.All"]);
  });
});

Deno.test("missingScopes: both spellings of a Graph permission are one", () => {
  assertEquals(
    missingScopes(
      ["openid", "https://graph.microsoft.com/Mail.Read", "Calendars.Read"],
      "Mail.Read https://graph.microsoft.com/Calendars.Read",
    ),
    [],
  );
  assertEquals(missingScopes(["Mail.Send"], "User.Read"), ["Mail.Send"]);
  assertEquals(missingScopes(["email", "offline_access"], undefined), []);
});
