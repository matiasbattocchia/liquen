import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import {
  type Authorization,
  createSlackWebhook,
  httpSigningSecrets,
  looksLikeSignIn,
  ROOM_FACTS_MS,
  type RoomFacts,
  slackAccounts,
  slackInstallations,
  slackNames,
  slackSocket,
  type SlackWebhookDeps,
  socketHealth,
  type WebhookHandler,
} from "./ingest.ts";
import { SignedOut } from "../errors.ts";
import { createMarks, type MarkDeps, marked } from "../marks.ts";
import type { Draft, Event, MessageEvent } from "../../types.ts";
import { newId } from "../../store/id.ts";
import { type Appender, type Log, openLog } from "../../store/log.ts";
import { members } from "../../testing.ts";
import type { ConnectionRow, MembershipRow } from "../../store/connections.ts";

const SECRET = "sl-s3cret";
const enc = new TextEncoder();

/** The classifier + mirror seam in miniature: an owned connection in, membership traffic out. */
function fakeStore(conn: ConnectionRow) {
  const upserts: MembershipRow[] = [];
  const deletes: MembershipRow[] = [];
  const store: NonNullable<SlackWebhookDeps["store"]> = {
    connection: (service, address) =>
      Promise.resolve(conn.service === service && conn.address === address ? conn : null),
    upsertMemberships: (rows) => {
      upserts.push(...rows);
      return Promise.resolve();
    },
    upsertConnections: () => Promise.resolve(),
    deleteMemberships: (rows) => {
      deletes.push(...rows);
      return Promise.resolve();
    },
  };
  return { store, upserts, deletes };
}

/** Sign a body the way Slack does: v0=<hmac(v0:ts:body)>. */
async function sign(ts: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`v0:${ts}:${body}`));
  return `v0=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** The name directory in miniature: seeded maps (users and rooms share the `${team}:${id}`
 *  key space — Slack ids never collide across the two), learns recorded, and each
 *  channel's facts as `facts` seeds them, the ones asked for recorded. */
function fakeNames(
  seed: Record<string, string> = {},
  emails: Record<string, string> = {},
  facts: Record<string, RoomFacts> = {},
) {
  const known = new Map(Object.entries(seed));
  const learned: string[] = [];
  const asked: string[] = [];
  const names: NonNullable<SlackWebhookDeps["names"]> = {
    nameOf: (team, user) => Promise.resolve(known.get(`${team}:${user}`) ?? null),
    emailOf: (team, user) => Promise.resolve(emails[`${team}:${user}`] ?? null),
    learn: (team, user, name) => {
      known.set(`${team}:${user}`, name);
      learned.push(`${team}:${user}=${name}`);
    },
    roomOf: (team, channel) => Promise.resolve(known.get(`${team}:${channel}`) ?? null),
    learnRoom: (team, channel, name) => {
      known.set(`${team}:${channel}`, name);
      learned.push(`${team}:${channel}=${name}`);
    },
    factsOf: (team, channel) => {
      asked.push(`${team}:${channel}`);
      return Promise.resolve(facts[`${team}:${channel}`] ?? null);
    },
  };
  return { names, learned, asked };
}

function harness(
  secret?: string,
  store?: SlackWebhookDeps["store"],
  media?: SlackWebhookDeps["media"],
  names?: SlackWebhookDeps["names"],
  publish?: Appender["publish"],
  more: Partial<SlackWebhookDeps> = {},
) {
  const published: Event[] = [];
  const work: Promise<void>[] = [];
  const raw: WebhookHandler = createSlackWebhook({
    ...more,
    // the store's `publish` in miniature: it mints ids (§3), both overloads
    publish: publish ?? (((one: Draft | Draft[]) => {
      const drafts = Array.isArray(one) ? one : [one];
      const stored = drafts.map((e) => ({ ...e, id: e.id ?? newId() } as Event));
      published.push(...stored);
      return Promise.resolve(Array.isArray(one) ? stored : stored[0]);
    }) as Appender["publish"]),
    store,
    media,
    names,
    ...(secret ? { signingSecrets: [secret] } : {}),
    track: (w) => work.push(w),
  });
  // the acked delivery keeps processing behind the response — `handler` settles it too,
  // so a test reads the log after the whole delivery; `raw` is the wire's view
  const handler: WebhookHandler = async (req) => {
    const res = await raw(req);
    await Promise.all(work);
    return res;
  };
  return { handler, raw, published };
}

async function signedReq(payload: unknown): Promise<Request> {
  const body = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  return new Request("http://localhost/", {
    method: "POST",
    body,
    headers: {
      "x-slack-request-timestamp": ts,
      "x-slack-signature": await sign(ts, body),
    },
  });
}

const messageEvent = (over: Record<string, unknown> = {}) => ({
  type: "event_callback",
  team_id: "T1",
  authorizations: [{ user_id: "U1" }, { user_id: "U2" }],
  event: {
    type: "message",
    channel: "C1",
    channel_type: "channel",
    user: "U7",
    text: "hola equipo",
    ts: "111.222",
  },
  ...over,
});

Deno.test("slack: url_verification echoes the challenge, never touches the log", async () => {
  const { handler, published } = harness(SECRET);
  const res = await handler(await signedReq({ type: "url_verification", challenge: "chz" }));
  assertEquals(res.status, 200);
  assertStringIncludes(await res.text(), "chz");
  assertEquals(published.length, 0);
});

Deno.test("slack: a signed message maps to a bare channel address with the ts merge key", async () => {
  const { handler, published } = harness(SECRET);
  const res = await handler(await signedReq(messageEvent()));
  assertEquals(res.status, 200);
  assertEquals(published.length, 1);
  const m = published[0] as MessageEvent;
  assertEquals(m.envelope.service, "slack");
  assertEquals(m.envelope.conversation.address, "C1");
  assertEquals(m.envelope.conversation.kind, "channel"); // stamped from channel_type (§4)
  assertEquals(m.envelope.external_id, "slack:T1:C1:111.222");
  assertEquals(m.envelope.sender?.address, "U7");
  assertEquals((m.parts[0] as { text: string }).text, "hola equipo");
  assertEquals((m.extra?.slack as { authorizations: unknown }).authorizations, [
    { user_id: "U1" },
    { user_id: "U2" },
  ]);
});

Deno.test("slack: message_changed is its OWN event — action edit + ref to the original", async () => {
  const { handler, published } = harness(SECRET);
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C1",
        event_ts: "111.900",
        message: {
          ts: "111.222",
          user: "U7",
          text: "hola equipo (edited)",
          edited: { user: "U7", ts: "111.900" },
        },
        previous_message: { ts: "111.222", user: "U7", text: "hola equipo" },
      },
    })),
  );
  assertEquals(published.length, 1);
  const m = published[0] as MessageEvent;
  assertEquals(m.envelope.external_id, "slack:T1:C1:111.900"); // its OWN identity
  assertEquals(m.payload?.action, "edit");
  assertEquals(m.payload?.ref_external_id, "slack:T1:C1:111.222"); // the original, untouched
  assertEquals((m.parts[0] as { text: string }).text, "hola equipo (edited)");
});

Deno.test("slack: a message_changed with the same text and no `edited` is not an edit — nothing publishes", async () => {
  const { handler, published } = harness(SECRET);
  // a link unfurl: Slack re-delivers the message with attachments, the text untouched
  const res = await handler(
    await signedReq(messageEvent({
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C1",
        event_ts: "111.900",
        message: { ts: "111.222", user: "U7", text: "mira https://a.io" },
        previous_message: { ts: "111.222", user: "U7", text: "mira https://a.io" },
      },
    })),
  );
  assertEquals(res.status, 200);
  assertEquals(published.length, 0);
});

Deno.test("slack: a message_changed whose text differs is an edit even without `edited`", async () => {
  const { handler, published } = harness(SECRET);
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C1",
        event_ts: "111.900",
        message: { ts: "111.222", user: "U7", text: "b" },
        previous_message: { ts: "111.222", user: "U7", text: "a" },
      },
    })),
  );
  assertEquals(published.length, 1);
  assertEquals((published[0] as MessageEvent).payload?.action, "edit");
});

Deno.test("slack: a bad signature is rejected before the log", async () => {
  const { handler, published } = harness(SECRET);
  const body = JSON.stringify(messageEvent());
  const res = await handler(
    new Request("http://localhost/", {
      method: "POST",
      body,
      headers: {
        "x-slack-request-timestamp": String(Math.floor(Date.now() / 1000)),
        "x-slack-signature": "v0=deadbeef",
      },
    }),
  );
  assertEquals(res.status, 401);
  assertEquals(published.length, 0);
});

Deno.test("slack: a stale timestamp is rejected (replay guard)", async () => {
  const { handler, published } = harness(SECRET);
  const body = JSON.stringify(messageEvent());
  const old = String(Math.floor(Date.now() / 1000) - 3600);
  const res = await handler(
    new Request("http://localhost/", {
      method: "POST",
      body,
      headers: { "x-slack-request-timestamp": old, "x-slack-signature": await sign(old, body) },
    }),
  );
  assertEquals(res.status, 401);
  assertEquals(published.length, 0);
});

Deno.test("slack: membership events move the map store-side, never the log", async () => {
  const { handler, published } = harness(SECRET); // no store: acked, nothing else
  const res = await handler(
    await signedReq(messageEvent({
      event: { type: "member_joined_channel", channel: "C1", user: "U9", team: "T1" },
    })),
  );
  assertEquals(res.status, 200);
  assertEquals(published.length, 0);
});

Deno.test("slack: channel_type stamps conversation.kind — im/mpim are direct (§4)", async () => {
  for (
    const [channel_type, kind] of [
      ["im", "direct"],
      ["mpim", "direct"],
      ["group", "group"],
      ["channel", "channel"],
    ]
  ) {
    const { handler, published } = harness(SECRET);
    await handler(
      await signedReq(messageEvent({
        event: { type: "message", channel: "C1", channel_type, user: "U7", text: "x", ts: "1.2" },
      })),
    );
    assertEquals((published[0] as MessageEvent).envelope.conversation.kind, kind);
  }
});

Deno.test("slack: a bound sender enrolls; sender stays the bare wire id — no name of ours", async () => {
  const { store, upserts } = fakeStore({
    // the paste door's write: the user GRANT `<team>:<user>` — the identity map
    service: "slack",
    address: "T1:U7",
    agentId: "matias",
  });
  const { handler, published } = harness(SECRET, store);
  await handler(await signedReq(messageEvent({ authorizations: [{ user_id: "U7" }] })));

  const m = published[0] as MessageEvent;
  assertEquals(m.envelope.connection_address, "T1"); // events anchor to the workspace (§4)
  assertEquals(m.envelope.sender, { address: "U7" }); // the wire id, nothing of ours
  // the classifier's authorship stamp (§3): the grant names the mind — id alone (no
  // session: a Slack client is not the harness; no turn_id: input, not voice)
  assertEquals(m.agent, { id: "matias" });
  assertEquals((m.extra?.slack as { authorizations: unknown }).authorizations, [
    { user_id: "U7" },
  ]);
  assertEquals(m.envelope.external_id, "slack:T1:C1:111.222");
  // the passive mirror: the delivery proves its authorized user is in the conversation
  assertEquals(upserts, [
    { service: "slack", connection: "T1", conversation: "C1", agentId: "matias" },
  ]);
});

Deno.test("slack: an unbound sender stays unclassified; the authorized grant still enrolls", async () => {
  const { store, upserts } = fakeStore({
    service: "slack",
    address: "T1:U7",
    agentId: "matias",
  });
  const { handler, published } = harness(SECRET, store);
  await handler(
    await signedReq(messageEvent({
      authorizations: [{ user_id: "U7" }],
      event: {
        type: "message",
        channel: "C1",
        channel_type: "channel",
        user: "U2",
        text: "hola",
        ts: "3.4",
      },
    })),
  );
  const m = published[0] as MessageEvent;
  assertEquals(m.envelope.sender, { address: "U2" }); // no name — the sender isn't ours
  assertEquals(m.agent, undefined); // and no grant ⇒ no authorship stamp (§3)
  // the delivery itself proves the authorized user sees this conversation
  assertEquals(upserts, [
    { service: "slack", connection: "T1", conversation: "C1", agentId: "matias" },
  ]);
});

Deno.test("slack: a fully unbound delivery maps purely — no verdict, no membership", async () => {
  const { store, upserts } = fakeStore({
    service: "slack",
    address: "T1:U7",
    agentId: "matias",
  });
  const { handler, published } = harness(SECRET, store);
  // someone else's app delivered this copy: U2 has no grant row, sender unbound
  await handler(
    await signedReq(messageEvent({
      authorizations: [{ user_id: "U2" }],
      event: {
        type: "message",
        channel: "C1",
        channel_type: "channel",
        user: "U2",
        text: "x",
        ts: "9.9",
      },
    })),
  );
  const m = published[0] as MessageEvent;
  assertEquals(m.envelope.connection_address, "T1"); // the workspace, whoever delivered
  assertEquals(m.envelope.sender, { address: "U2" });
  assertEquals(upserts, []);
});

Deno.test("slack: a bot-witnessed delivery anchors to the BOT's grant — the shared inbox (§4)", async () => {
  const { store, upserts } = fakeStore({
    service: "slack",
    address: "T1:U7",
    agentId: "matias",
  });
  const { handler, published } = harness(SECRET, store);
  await handler(
    await signedReq(messageEvent({
      authorizations: [{ user_id: "UBOT", is_bot: true }, { user_id: "U7" }],
    })),
  );
  const m = published[0] as MessageEvent;
  assertEquals(m.envelope.connection_address, "T1:UBOT"); // the workspace reads as the org here
  assertEquals(m.envelope.sender, { address: "U7" });
  // the bound human still enrolls (under the workspace); the bot never does — not an agent
  assertEquals(upserts, [
    { service: "slack", connection: "T1", conversation: "C1", agentId: "matias" },
  ]);
});

Deno.test("slack: one shared-app delivery enrolls EVERY bound grant (§4 passive mirror)", async () => {
  const rows = [
    { service: "slack", address: "T1:U7", agentId: "matias" },
    { service: "slack", address: "T1:U9", agentId: "ana" },
  ];
  const upserts: MembershipRow[] = [];
  const store: NonNullable<SlackWebhookDeps["store"]> = {
    connection: (service, address) =>
      Promise.resolve(rows.find((r) => r.service === service && r.address === address) ?? null),
    upsertMemberships: (r) => {
      upserts.push(...r);
      return Promise.resolve();
    },
    upsertConnections: () => Promise.resolve(),
    deleteMemberships: () => Promise.resolve(),
  };
  const { handler } = harness(SECRET, store);
  // ONE copy (one app, two grants): both principals are authorized, U2 is nobody's
  await handler(
    await signedReq(messageEvent({
      authorizations: [{ user_id: "U7" }, { user_id: "U9" }, { user_id: "U2" }],
    })),
  );
  assertEquals(upserts, [
    { service: "slack", connection: "T1", conversation: "C1", agentId: "matias" },
    { service: "slack", connection: "T1", conversation: "C1", agentId: "ana" },
  ]);
});

Deno.test("slack: member_joined/left mirror bound users; a leave revokes (§6 live policy)", async () => {
  const { store, upserts, deletes } = fakeStore({
    service: "slack",
    address: "T1:U9",
    agentId: "ana",
  });
  const { handler, published } = harness(SECRET, store);
  const row = { service: "slack", connection: "T1", conversation: "C1", agentId: "ana" };
  const auths = [{ user_id: "U9" }];

  await handler(
    await signedReq(messageEvent({
      authorizations: auths,
      event: { type: "member_joined_channel", channel: "C1", user: "U9", team: "T1" },
    })),
  );
  assertEquals(upserts, [row]);

  await handler(
    await signedReq(messageEvent({
      authorizations: auths,
      event: { type: "member_left_channel", channel: "C1", user: "U9", team: "T1" },
    })),
  );
  assertEquals(deletes, [row]);

  // someone ELSE joining is that leg's fact, not this one's — nothing moves here
  await handler(
    await signedReq(messageEvent({
      authorizations: auths,
      event: { type: "member_joined_channel", channel: "C1", user: "U404", team: "T1" },
    })),
  );
  assertEquals(upserts.length, 1);
  assertEquals(published.length, 0); // membership traffic never touches the log
});

Deno.test("slack: unsigned accepted when no secret (the Socket Mode carrier path)", async () => {
  const { handler, published } = harness(); // no secret — carrier already authed by xapp
  const res = await handler(
    new Request("http://localhost/", { method: "POST", body: JSON.stringify(messageEvent()) }),
  );
  assertEquals(res.status, 200);
  assertEquals(published.length, 1);
});

Deno.test("slack: file attachments land through the media seam — file-only messages publish", async () => {
  const fetched: { file: unknown; ctx: unknown }[] = [];
  const media: SlackWebhookDeps["media"] = (file, ctx) => {
    fetched.push({ file, ctx });
    return Promise.resolve({
      type: "file",
      kind: "image",
      file: { mime_type: "image/png", uri: "/data/conversations/C1/media/ab12.png", size: 3 },
    });
  };
  const { handler, published } = harness(SECRET, undefined, media);
  const res = await handler(
    await signedReq(messageEvent({
      event: {
        type: "message",
        subtype: "file_share",
        channel: "C1",
        channel_type: "channel",
        user: "U7",
        text: "", // caption-less share: the file alone is the message
        ts: "333.444",
        files: [{ id: "F1", name: "shot.png", mimetype: "image/png", url_private: "https://x/y" }],
      },
    })),
  );
  assertEquals(res.status, 200);
  const m = published[0] as MessageEvent;
  assertEquals(m.parts.length, 1); // no empty text part
  assertEquals(m.parts[0].type, "file");
  assertEquals((m.parts[0] as { file: { uri: string } }).file.uri.endsWith("ab12.png"), true);
  assertEquals(m.envelope.external_id, "slack:T1:C1:333.444"); // same merge key as any message
  // the seam got the delivery's authorized users — the token-resolution candidates
  assertEquals((fetched[0].ctx as { users: string[] }).users, ["U1", "U2"]);
});

Deno.test("slack: a failed download drops the file, keeps the text; no media seam ⇒ text only", async () => {
  const media: SlackWebhookDeps["media"] = () => Promise.resolve(null);
  const { handler, published } = harness(SECRET, undefined, media);
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "message",
        subtype: "file_share",
        channel: "C1",
        channel_type: "channel",
        user: "U7",
        text: "mira esto",
        ts: "555.666",
        files: [{ id: "F1", name: "shot.png", mimetype: "image/png", url_private: "https://x/y" }],
      },
    })),
  );
  const m = published[0] as MessageEvent;
  assertEquals(m.parts.length, 1);
  assertEquals((m.parts[0] as { text: string }).text, "mira esto");
});

Deno.test("slack: reaction_added/_removed are action events carrying a ReactionPart", async () => {
  const { handler, published } = harness(SECRET);
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "reaction_added",
        user: "U7",
        reaction: "thumbsup",
        item: { type: "message", channel: "C1", ts: "111.222" },
        event_ts: "111.500",
      },
    })),
  );
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "reaction_removed",
        user: "U7",
        reaction: "thumbsup",
        item: { type: "message", channel: "C1", ts: "111.222" },
        event_ts: "111.600",
      },
    })),
  );
  assertEquals(published.length, 2);
  const [added, removed] = published as MessageEvent[];
  assertEquals(added.payload?.action, "add");
  assertEquals(added.payload?.ref_external_id, "slack:T1:C1:111.222");
  assertEquals(added.envelope.external_id, "slack:T1:C1:111.500"); // the delivery dedupes
  assertEquals(added.parts, [{ type: "data", kind: "reaction", data: { name: "thumbsup" } }]);
  assertEquals(removed.payload?.action, "remove");
});

Deno.test("slack: message_deleted is TWO drafts — the delete event + the deleted_at stamp", async () => {
  const { handler, published } = harness(SECRET);
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "message",
        subtype: "message_deleted",
        channel: "C1",
        deleted_ts: "111.222",
        event_ts: "111.999",
      },
    })),
  );
  assertEquals(published.length, 2);
  const [del, stamp] = published as MessageEvent[];
  assertEquals(del.envelope.external_id, "slack:T1:C1:111.999"); // the delivery's own ts
  assertEquals(del.payload?.action, "delete");
  assertEquals(del.payload?.ref_external_id, "slack:T1:C1:111.222");
  assertEquals(del.parts, []);
  assertEquals(stamp.envelope.external_id, "slack:T1:C1:111.222"); // the deleted row's key
  assertEquals("parts" in stamp, false); // the json_patch no-op — stored parts survive (§3)
  assertEquals(stamp.status?.deleted_at, "111.999");
});

Deno.test("slack: the name directory stamps sender.name and decodes inline mentions", async () => {
  const { names } = fakeNames({ "T1:U7": "Rocío", "T1:U9": "Marco" });
  const { handler, published } = harness(SECRET, undefined, undefined, names);
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "message",
        channel: "C1",
        channel_type: "channel",
        user: "U7",
        text: "hola <@U9> y <@UX|viejo alias>, miren <@U9>",
        ts: "111.222",
      },
    })),
  );
  assertEquals(published.length, 1);
  const m = published[0] as MessageEvent;
  // sender.name is the service's fact, pulled through the directory
  assertEquals(m.envelope.sender, { address: "U7", name: "Rocío" });
  // <@U9> decodes to the resolved name; <@UX|label> falls back to the wire's label;
  // the ADDRESSES ride payload.mentions (deduped) — the decode spends no wire fact
  assertEquals((m.parts[0] as { text: string }).text, "hola @Marco y @viejo alias, miren @Marco");
  assertEquals(m.payload?.mentions, [
    { address: "U9", name: "Marco" },
    { address: "UX", name: "viejo alias" },
  ]);
});

Deno.test("slack: user_change is the directory's push leg — learned, nothing published", async () => {
  const { names, learned } = fakeNames();
  const { handler, published } = harness(SECRET, undefined, undefined, names);
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "user_change",
        user: { id: "U7", name: "rocio", profile: { display_name: "Rocío" } },
      },
    })),
  );
  assertEquals(published.length, 0);
  assertEquals(learned, ["T1:U7=Rocío"]); // display_name wins over the handle
  // the next delivery reads the learned fact
  await handler(await signedReq(messageEvent()));
  assertEquals((published[0] as MessageEvent).envelope.sender?.name, "Rocío");
});

Deno.test("slack: the room's name rides every message's conversation, from the directory", async () => {
  const { names } = fakeNames({ "T1:C1": "general" });
  const { handler, published } = harness(SECRET, undefined, undefined, names);
  await handler(await signedReq(messageEvent()));
  assertEquals((published[0] as MessageEvent).envelope.conversation, {
    address: "C1",
    kind: "channel",
    name: "general",
  });
});

/** The account on workspace T1: its bot U0BOT and a user grant U1. */
const ACCOUNT = () =>
  slackAccounts(() =>
    Promise.resolve([
      { service: "slack", address: "T1" },
      { service: "slack", address: "T1:U0BOT" },
      { service: "slack", address: "T1:U1" },
    ])
  );

Deno.test("slack: a channel line says how many members the room has and whether the account made it; a DM and an mpim say neither", async () => {
  const { names, asked } = fakeNames({}, {}, {
    "T1:C1": { members: 120, creator: "U0BOT" }, // the bot made it
    "T1:C2": { members: 300, creator: "U7" }, // someone else did
    "T1:C3": { members: 40, creator: "U1" }, // a user grant did
    "T1:C4": { members: 8 }, // no creator said: no word on who runs it
  });
  const { handler, published } = harness(SECRET, undefined, undefined, names, undefined, {
    accounts: ACCOUNT(),
  });
  const say = (channel: string, channel_type: string, ts: string) =>
    signedReq(messageEvent({
      event: { type: "message", channel, channel_type, user: "U7", text: "hola", ts },
    }));
  await handler(await say("C1", "channel", "1.1"));
  await handler(await say("C2", "group", "1.2"));
  await handler(await say("C3", "channel", "1.3"));
  await handler(await say("C4", "channel", "1.4"));
  await handler(await say("D1", "im", "1.5"));
  await handler(await say("G1", "mpim", "1.6"));
  assertEquals((published as MessageEvent[]).map((m) => m.envelope.conversation), [
    { address: "C1", kind: "channel", members: 120, admin: true },
    { address: "C2", kind: "group", members: 300, admin: false },
    { address: "C3", kind: "channel", members: 40, admin: true },
    { address: "C4", kind: "channel", members: 8 },
    { address: "D1", kind: "direct" },
    { address: "G1", kind: "direct" },
  ]);
  // a direct room is never asked
  assertEquals(asked, ["T1:C1", "T1:C2", "T1:C3", "T1:C4"]);
});

Deno.test("slack: a channel's room lines, reactions and deletes say the room's facts too; the delete's stamp does not", async () => {
  const { names, asked } = fakeNames({}, {}, { "T1:C2": { members: 300, creator: "U7" } });
  const { handler, published } = harness(SECRET, undefined, undefined, names, undefined, {
    accounts: ACCOUNT(),
  });
  const facts = { members: 300, admin: false };
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "message",
        channel: "C2",
        channel_type: "channel",
        subtype: "channel_join",
        user: "U8",
        ts: "2.1",
      },
    })),
  );
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "reaction_added",
        user: "U8",
        reaction: "eyes",
        item: { type: "message", channel: "C2", ts: "2.1" },
        event_ts: "2.2",
      },
    })),
  );
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "message",
        subtype: "message_deleted",
        channel: "C2",
        channel_type: "channel",
        deleted_ts: "1.0",
        event_ts: "2.3",
      },
    })),
  );
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "reaction_added",
        user: "U8",
        reaction: "eyes",
        item: { type: "message", channel: "D1", ts: "2.1" },
        event_ts: "2.4",
      },
    })),
  );
  const [joined, reacted, deleted, stamp, dm] = published as MessageEvent[];
  assertEquals(joined.envelope.conversation, { address: "C2", kind: "channel", ...facts });
  assertEquals(reacted.envelope.conversation, { address: "C2", ...facts });
  assertEquals(deleted.envelope.conversation, { address: "C2", ...facts });
  assertEquals(stamp.envelope.conversation, { address: "C2" });
  assertEquals(dm.envelope.conversation, { address: "D1" });
  assertEquals(asked.includes("T1:D1"), false);
});

Deno.test("slack: published through the marks, a crowded channel's line is silenced and one naming the bot or a user grant is news", async () => {
  const { names } = fakeNames({}, {}, { "T1:C2": { members: 300, creator: "U7" } });
  const accounts = ACCOUNT();
  // the day's count: well past `busy` in every room
  const read = (() => Promise.resolve(Array.from({ length: 41 }, () => ({})))) as MarkDeps["read"];
  const marks = createMarks({
    read,
    knobs: () => Promise.resolve({ crowd: 20, busy: 40, follow: [], enabled: true }),
    self: accounts.of,
  });
  const stored: Draft<MessageEvent>[] = [];
  const capture = ((one: Draft | Draft[]) => {
    const list = (Array.isArray(one) ? one : [one]) as Draft<MessageEvent>[];
    stored.push(...list);
    return Promise.resolve(Array.isArray(one) ? list : list[0]);
  }) as Appender["publish"];
  const publish = marked(capture, async (drafts) => {
    await accounts.read();
    return await marks(drafts);
  });
  const { handler } = harness(SECRET, undefined, undefined, names, publish, { accounts });
  const say = (text: string, ts: string) =>
    signedReq(messageEvent({
      authorizations: [{ user_id: "U0BOT", is_bot: true }],
      event: { type: "message", channel: "C2", channel_type: "channel", user: "U7", text, ts },
    }));
  await handler(await say("hola a todos", "3.1"));
  await handler(await say("<@U0BOT> mirá esto", "3.2"));
  await handler(await say("<@U1> mirá esto", "3.3"));
  await handler(await say("<@U8> mirá esto", "3.4"));
  assertEquals(stored.map((d) => d.envelope.connection_address), Array(4).fill("T1:U0BOT"));
  assertEquals(stored.map((d) => d.extra?.crowded), [true, true, true, true]);
  assertEquals(stored.map((d) => d.extra?.addressed), [undefined, true, true, undefined]);
  // the facts are read and dropped: no part of the row
  assertEquals(stored[0].envelope.conversation, { address: "C2", kind: "channel" });
});

Deno.test("slack: a join, a leave and a rename are the room's own lines — from whoever made them", async () => {
  const { names, learned } = fakeNames({ "T1:U7": "Ana", "T1:U8": "Bea", "T1:C1": "general" });
  const { handler, published } = harness(SECRET, undefined, undefined, names);
  const line = (event: Record<string, unknown>) =>
    signedReq(messageEvent({
      event: { type: "message", channel: "C1", channel_type: "channel", ...event },
    }));
  await handler(await line({ subtype: "channel_join", user: "U8", inviter: "U7", ts: "1.1" }));
  await handler(await line({ subtype: "channel_join", user: "U8", ts: "1.2" }));
  await handler(await line({ subtype: "channel_leave", user: "U8", ts: "1.3" }));
  await handler(
    await line({
      subtype: "channel_name",
      user: "U7",
      old_name: "general",
      name: "ops",
      ts: "1.4",
    }),
  );
  const [added, joined, left, renamed] = published as MessageEvent[];
  assertEquals(added.envelope.sender, { address: "U7", name: "Ana" });
  assertEquals(added.envelope.external_id, "slack:T1:C1:1.1");
  assertEquals(added.parts, [{
    type: "data",
    kind: "room",
    data: { joined: [{ address: "U8", name: "Bea" }], reason: "added" },
  }]);
  assertEquals(joined.parts[0], {
    type: "data",
    kind: "room",
    data: { joined: [{ address: "U8", name: "Bea" }] },
  });
  assertEquals(joined.envelope.sender, { address: "U8", name: "Bea" });
  assertEquals(left.parts[0], {
    type: "data",
    kind: "room",
    data: { left: [{ address: "U8", name: "Bea" }] },
  });
  assertEquals(renamed.envelope.sender, { address: "U7", name: "Ana" });
  assertEquals(renamed.envelope.conversation.name, "ops");
  assertEquals(renamed.parts[0], {
    type: "data",
    kind: "room",
    data: { name: "ops", was: "general" },
  });
  assertEquals(learned, ["T1:C1=ops"]);
});

Deno.test("slack: every room subtype is the room's line — a private channel's as a public one's, keyed on its ts", async () => {
  const cases: {
    event: Record<string, unknown>;
    data: Record<string, unknown>;
    sender?: string;
    ref?: string;
  }[] = [
    {
      event: { subtype: "group_join", user: "U8", inviter: "U7" },
      data: { joined: [{ address: "U8", name: "Bea" }], reason: "added" },
      sender: "U7",
    },
    {
      event: { subtype: "group_leave", user: "U8" },
      data: { left: [{ address: "U8", name: "Bea" }] },
      sender: "U8",
    },
    {
      event: { subtype: "group_name", user: "U7", name: "ops", old_name: "ops-old" },
      data: { name: "ops", was: "ops-old" },
      sender: "U7",
    },
    {
      event: { subtype: "channel_topic", user: "U7", topic: "Q4 launch" },
      data: { topic: "Q4 launch" },
      sender: "U7",
    },
    { event: { subtype: "group_topic", user: "U7", topic: "" }, data: { topic: "" }, sender: "U7" },
    {
      event: { subtype: "channel_purpose", user: "U7", purpose: "Where launches are planned" },
      data: { description: "Where launches are planned" },
      sender: "U7",
    },
    {
      event: { subtype: "group_purpose", user: "U7", purpose: "x" },
      data: { description: "x" },
      sender: "U7",
    },
    {
      event: { subtype: "channel_archive", user: "U7" },
      data: { state: "archived" },
      sender: "U7",
    },
    { event: { subtype: "group_archive", user: "U7" }, data: { state: "archived" }, sender: "U7" },
    {
      event: { subtype: "channel_unarchive", user: "U7" },
      data: { state: "unarchived" },
      sender: "U7",
    },
    {
      event: { subtype: "group_unarchive", user: "U7" },
      data: { state: "unarchived" },
      sender: "U7",
    },
    {
      event: { subtype: "channel_posting_permissions", user: "U7" },
      data: { settings: { send: "changed" } },
      sender: "U7",
    },
    {
      event: { subtype: "channel_convert_to_private", user: "U7" },
      data: { settings: { private: true } },
      sender: "U7",
    },
    {
      event: { subtype: "channel_convert_to_public", user: "U7" },
      data: { settings: { private: false } },
      sender: "U7",
    },
    {
      event: {
        subtype: "reminder_add",
        user: "U7",
        text: "set up a reminder “standup at 10” in this channel at 9AM every weekday.",
      },
      data: { reminder: "standup at 10" },
      sender: "U7",
    },
    {
      event: { subtype: "message_locked", user: "U7", thread_ts: "0.5" },
      data: { state: "locked" },
      sender: "U7",
      ref: "slack:T1:C1:0.5",
    },
    {
      event: { subtype: "huddle_thread", user: "U7", room: { date_start: 100, date_end: 0 } },
      data: { call: { state: "started", kind: "huddle" } },
    },
    {
      event: {
        subtype: "huddle_thread",
        user: "U7",
        room: { date_start: 100, date_end: 940, participant_history: ["U7", "U8", 3] },
      },
      data: {
        call: {
          state: "ended",
          kind: "huddle",
          seconds: 840,
          with: [{ address: "U7", name: "Ana" }, { address: "U8", name: "Bea" }],
        },
      },
    },
  ];
  for (const [i, c] of cases.entries()) {
    const { names } = fakeNames({ "T1:U7": "Ana", "T1:U8": "Bea" });
    const { handler, published } = harness(SECRET, undefined, undefined, names);
    const ts = `2.${i}`;
    await handler(
      await signedReq(messageEvent({
        event: { type: "message", channel: "C1", channel_type: "group", ts, ...c.event },
      })),
    );
    const subtype = c.event.subtype;
    assertEquals(published.length, 1, `${subtype}`);
    const line = published[0] as MessageEvent;
    assertEquals(line.parts, [{ type: "data", kind: "room", data: c.data }], `${subtype}`);
    assertEquals(line.envelope.sender?.address, c.sender, `${subtype}`);
    assertEquals(line.envelope.external_id, `slack:T1:C1:${ts}`, `${subtype}`);
    assertEquals(line.envelope.conversation.kind, "group", `${subtype}`);
    assertEquals(line.payload?.ref_external_id, c.ref, `${subtype}`);
    assertEquals((line.extra?.slack as { subtype: string }).subtype, subtype);
  }
});

Deno.test("slack: a pin's own message says nothing — the pin event is its line", async () => {
  const { handler, published } = harness(SECRET);
  for (const subtype of ["pinned_item", "unpinned_item"]) {
    await handler(
      await signedReq(messageEvent({
        event: {
          type: "message",
          subtype,
          channel: "C1",
          channel_type: "channel",
          user: "U7",
          text: "pinned",
          ts: "3.1",
        },
      })),
    );
  }
  assertEquals(published, []);
});

Deno.test("slack: a huddle's message rewritten as it ends is the room's line of the call ended; a rewrite while it runs says nothing", async () => {
  const { handler, published } = harness(SECRET);
  const changed = (room: unknown, previous: unknown, event_ts: string) =>
    signedReq(messageEvent({
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C1",
        channel_type: "channel",
        ts: event_ts,
        event_ts,
        message: { type: "message", subtype: "huddle_thread", user: "U7", ts: "4.0", room },
        previous_message: { type: "message", subtype: "huddle_thread", ts: "4.0", room: previous },
      },
    }));
  const running = { date_start: 100, date_end: 0, participant_history: ["U7"] };
  const ended = {
    date_start: 100,
    date_end: 160,
    has_ended: true,
    participant_history: ["U7", "U8"],
  };
  await handler(await changed(running, { date_start: 100, date_end: 0 }, "4.1"));
  await handler(await changed(ended, running, "4.2"));
  await handler(await changed(ended, ended, "4.3"));
  assertEquals(published.length, 1);
  const line = published[0] as MessageEvent;
  assertEquals(line.envelope.external_id, "slack:T1:C1:4.2");
  assertEquals(line.envelope.sender, undefined);
  assertEquals(line.parts[0], {
    type: "data",
    kind: "room",
    data: {
      call: {
        state: "ended",
        kind: "huddle",
        seconds: 60,
        with: [{ address: "U7" }, { address: "U8" }],
      },
    },
  });
});

Deno.test("slack: a room's change said only as an event is the room's line — in the room it names, keyed so a retry is the same line", async () => {
  const cases: {
    event: Record<string, unknown>;
    conversation: string;
    id: string;
    data: Record<string, unknown>;
    sender?: string;
    ref?: string;
    kind?: string;
  }[] = [
    {
      event: {
        type: "channel_created",
        event_ts: "5.0",
        channel: {
          id: "C5",
          name: "launch",
          created: 1700000000,
          creator: "U7",
          is_private: false,
        },
      },
      conversation: "C5",
      id: "created",
      data: { state: "created", name: "launch" },
      sender: "U7",
      kind: "channel",
    },
    {
      event: { type: "channel_deleted", channel: "C5" },
      conversation: "C5",
      id: "deleted",
      data: { state: "deleted" },
    },
    {
      event: { type: "group_deleted", channel: "G5", event_ts: "5.1" },
      conversation: "G5",
      id: "deleted",
      data: { state: "deleted" },
    },
    {
      event: {
        type: "pin_added",
        user: "U7",
        channel_id: "C1",
        item: { type: "message", channel: "C1", message: { ts: "1.5" } },
        event_ts: "5.2",
      },
      conversation: "C1",
      id: "5.2",
      data: { pinned: true },
      sender: "U7",
      ref: "slack:T1:C1:1.5",
    },
    {
      event: {
        type: "pin_removed",
        user: "U7",
        channel_id: "C1",
        item: { type: "message", channel: "C1", message: { ts: "1.5" } },
        event_ts: "5.3",
      },
      conversation: "C1",
      id: "5.3",
      data: { pinned: false },
      sender: "U7",
      ref: "slack:T1:C1:1.5",
    },
    {
      event: { type: "channel_shared", connected_team_id: "TACME", channel: "C1", event_ts: "5.4" },
      conversation: "C1",
      id: "5.4",
      data: { shared: { added: "TACME" } },
    },
    {
      event: {
        type: "channel_unshared",
        previously_connected_team_id: "TACME",
        channel: "C1",
        event_ts: "5.5",
      },
      conversation: "C1",
      id: "5.5",
      data: { shared: { removed: "TACME" } },
    },
    {
      event: {
        type: "shared_channel_invite_accepted",
        invite: { id: "I1", inviting_team: { id: "TACME", name: "Acme" } },
        channel: { id: "C1", name: "general" },
        event_ts: "5.6",
      },
      conversation: "C1",
      id: "5.6",
      data: { invite: { state: "accepted", from: "Acme" } },
    },
    {
      event: {
        type: "shared_channel_invite_requested",
        channel_id: "C1",
        actor: { id: "U7" },
        event_ts: "5.7",
      },
      conversation: "C1",
      id: "5.7",
      data: { invite: { state: "requested" } },
    },
    {
      event: {
        type: "channel_id_changed",
        old_channel_id: "G1",
        new_channel_id: "C1",
        event_ts: "5.8",
      },
      conversation: "G1",
      id: "5.8",
      data: { moved: { to: "C1" } },
    },
    {
      event: {
        type: "group_history_changed",
        channel: "G1",
        latest: "1",
        ts: "1",
        event_ts: "5.9",
      },
      conversation: "G1",
      id: "5.9",
      data: { history: "changed" },
    },
    {
      event: {
        type: "im_created",
        user: "U8",
        channel: { id: "D1", is_im: true, user: "U8", created: 1700000000 },
      },
      conversation: "D1",
      id: "created",
      data: { state: "created", joined: [{ address: "U8", name: "Bea" }] },
      sender: "U8",
      kind: "direct",
    },
    {
      event: {
        type: "call_rejected",
        call_id: "R1",
        user_id: "U8",
        channel_id: "D1",
        external_unique_id: "x",
      },
      conversation: "D1",
      id: "call.R1",
      data: { call: { state: "rejected" } },
      sender: "U8",
    },
  ];
  for (const c of cases) {
    const { names } = fakeNames({ "T1:U7": "Ana", "T1:U8": "Bea" });
    const { handler, published } = harness(SECRET, undefined, undefined, names);
    const type = c.event.type;
    await handler(await signedReq(messageEvent({ event: c.event })));
    await handler(await signedReq(messageEvent({ event: c.event }))); // the retry
    assertEquals(published.length, 2, `${type}`);
    const [line, retry] = published as MessageEvent[];
    assertEquals(retry.envelope.external_id, line.envelope.external_id, `${type}`);
    assertEquals(line.parts, [{ type: "data", kind: "room", data: c.data }], `${type}`);
    assertEquals(line.envelope.conversation.address, c.conversation, `${type}`);
    assertEquals(line.envelope.conversation.kind, c.kind, `${type}`);
    assertEquals(line.envelope.external_id, `slack:T1:${c.conversation}:${c.id}`, `${type}`);
    assertEquals(line.envelope.sender?.address, c.sender, `${type}`);
    assertEquals(line.payload?.ref_external_id, c.ref, `${type}`);
    assertEquals((line.extra?.slack as { event: string }).event, type);
  }
});

Deno.test("slack: what names no room or no message says nothing — a history change with no room, a pinned file", async () => {
  const { handler, published } = harness(SECRET);
  for (
    const event of [
      { type: "channel_history_changed", latest: "1", ts: "1", event_ts: "6.0" },
      {
        type: "pin_added",
        user: "U7",
        channel_id: "C1",
        item: { type: "file", channel: "C1", file: { id: "F1" } },
        event_ts: "6.1",
      },
    ]
  ) {
    await handler(await signedReq(messageEvent({ event })));
  }
  assertEquals(published, []);
});

Deno.test("slack: a new channel's event teaches the directory its name", async () => {
  const { names, learned } = fakeNames();
  const { handler, published } = harness(SECRET, undefined, undefined, names);
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "channel_created",
        channel: { id: "C5", name: "launch", created: 1700000000, creator: "U7" },
      },
    })),
  );
  assertEquals(learned, ["T1:C5=launch"]);
  assertEquals((published[0] as MessageEvent).envelope.conversation.name, "launch");
});

Deno.test("slack: no directory ⇒ bare ids — sender unnamed, mentions decode to @<id>", async () => {
  const { handler, published } = harness(SECRET);
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "message",
        channel: "C1",
        channel_type: "channel",
        user: "U7",
        text: "ping <@U9>",
        ts: "111.222",
      },
    })),
  );
  const m = published[0] as MessageEvent;
  assertEquals(m.envelope.sender, { address: "U7" });
  assertEquals((m.parts[0] as { text: string }).text, "ping @U9");
  assertEquals(m.payload?.mentions, [{ address: "U9" }]);
});

/** The global fetch swapped for one that records each call's init and answers `body`. */
function stubFetch(body: () => unknown) {
  const seen: RequestInit[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = ((_i: RequestInfo | URL, init?: RequestInit) => {
    seen.push(init ?? {});
    return Promise.resolve(Response.json(body()));
  }) as typeof fetch;
  return { seen, restore: () => (globalThis.fetch = real) };
}

Deno.test("slack: the name directory's users.info call carries a timeout signal", async () => {
  const stub = stubFetch(() => ({ ok: true, user: { profile: { display_name: "Ana" } } }));
  try {
    const names = slackNames(() => Promise.resolve("xoxb-t"));
    assertEquals(await names.nameOf("T1", "U1"), "Ana");
  } finally {
    stub.restore();
  }
  assertEquals(stub.seen.length, 1);
  assert(stub.seen[0].signal instanceof AbortSignal, "the call is bounded");
});

/** The global fetch swapped for one that answers the Web API by `method?query`, each call
 *  recorded the same way. */
function stubApi(answers: Record<string, unknown> | ((q: string) => unknown)) {
  const calls: string[] = [];
  const real = globalThis.fetch;
  const answer = typeof answers === "function" ? answers : (q: string) => answers[q];
  globalThis.fetch = ((i: RequestInfo | URL) => {
    const q = String(i).replace("https://slack.com/api/", "");
    calls.push(q);
    return Promise.resolve(Response.json(answer(q) ?? { ok: false }));
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = real) };
}

const INFO = (channel: string) => `conversations.info?channel=${channel}&include_num_members=true`;

Deno.test("slack: the directory names a room by conversations.info, a DM by its counterpart", async () => {
  const api = stubApi({
    [INFO("C1")]: { ok: true, channel: { id: "C1", name: "general" } },
    [INFO("D1")]: { ok: true, channel: { id: "D1", is_im: true, user: "U1" } },
    "users.info?user=U1": {
      ok: true,
      user: { profile: { display_name: "Ana", email: "ana@acme.co" } },
    },
  });
  try {
    const names = slackNames(() => Promise.resolve("xoxb-t"));
    assertEquals(await names.roomOf("T1", "C1"), "general");
    assertEquals(await names.roomOf("T1", "C1"), "general"); // cached: one call
    assertEquals(await names.roomOf("T1", "D1"), "Ana"); // the DM wears the other end's name
    assertEquals(await names.nameOf("T1", "U1"), "Ana"); // and that profile is already known
    assertEquals(await names.roomOf("T1", "C9"), null); // unresolvable stays uncached
    assertEquals(await names.roomOf("T1", "C9"), null);
  } finally {
    api.restore();
  }
  assertEquals(api.calls, [
    INFO("C1"),
    INFO("D1"),
    "users.info?user=U1",
    INFO("C9"),
    INFO("C9"),
  ]);
});

Deno.test("slack: a channel's size and creator ride the name's own conversations.info, held a spell; a DM and an mpim have none", async () => {
  let members = 120;
  const api = stubApi((q) =>
    ({
      [INFO("C1")]: {
        ok: true,
        channel: { id: "C1", name: "general", num_members: members, creator: "U0BOT" },
      },
      [INFO("D1")]: { ok: true, channel: { id: "D1", is_im: true, user: "U1" } },
      [INFO("G1")]: { ok: true, channel: { id: "G1", name: "mpdm-ana--bo-1", is_mpim: true } },
      "users.info?user=U1": { ok: true, user: { profile: { display_name: "Ana" } } },
    })[q]
  );
  let at = 0;
  try {
    const names = slackNames(() => Promise.resolve("xoxb-t"), () => at);
    // the name's call answers the facts too: one call for both
    assertEquals(await names.roomOf("T1", "C1"), "general");
    assertEquals(await names.factsOf("T1", "C1"), { members: 120, creator: "U0BOT" });
    assertEquals(api.calls, [INFO("C1")]);
    // held until the spell is out, then asked again
    members = 121;
    at += ROOM_FACTS_MS - 1;
    assertEquals((await names.factsOf("T1", "C1"))?.members, 120);
    at += 1;
    assertEquals((await names.factsOf("T1", "C1"))?.members, 121);
    assertEquals(api.calls.filter((c) => c === INFO("C1")).length, 2);
    // a DM and an mpim: no facts, and never asked again for them
    assertEquals(await names.factsOf("T1", "D1"), null);
    assertEquals(await names.factsOf("T1", "G1"), null);
    at += ROOM_FACTS_MS;
    assertEquals(await names.factsOf("T1", "D1"), null);
    assertEquals(api.calls.filter((c) => c === INFO("D1")).length, 1);
    // a room unresolvable now has none
    assertEquals(await names.factsOf("T1", "C9"), null);
  } finally {
    api.restore();
  }
});

Deno.test("slack: the account's user ids are its bot's and its user grants' on the workspace, read off the map once a minute", async () => {
  let rows = [
    { service: "slack", address: "T1" },
    { service: "slack", address: "T1:U0BOT" },
    { service: "slack", address: "T1:U1" },
    { service: "slack", address: "T2:U9" },
    { service: "telegram", address: "T1:U5" },
  ];
  let reads = 0;
  let at = 0;
  const accounts = slackAccounts(() => {
    reads++;
    return Promise.resolve(rows);
  }, () => at);
  assertEquals(accounts.of("T1"), []); // nothing read yet
  await accounts.read();
  // by the workspace, or by any of its connection addresses
  assertEquals(accounts.of("T1"), ["U0BOT", "U1"]);
  assertEquals(accounts.of("T1:U0BOT"), ["U0BOT", "U1"]);
  assertEquals(accounts.of("T2"), ["U9"]);
  rows = [...rows, { service: "slack", address: "T1:U2" }];
  at += 59_999;
  await accounts.read();
  assertEquals(reads, 1);
  at += 1;
  await accounts.read();
  assertEquals(reads, 2);
  assertEquals(accounts.of("T1"), ["U0BOT", "U1", "U2"]);
});

Deno.test("slack: an event POST is acked 200 before its processing settles", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const stored: Event[] = [];
  const publish = ((one: Draft | Draft[]) => {
    const drafts = Array.isArray(one) ? one : [one];
    const rows = drafts.map((e) => ({ ...e, id: e.id ?? newId() } as Event));
    // the store is slow: nothing lands until the gate opens
    return gate.then(() => {
      stored.push(...rows);
      return Array.isArray(one) ? rows : rows[0];
    });
  }) as Appender["publish"];
  const { raw, handler } = harness(SECRET, undefined, undefined, undefined, publish);
  const res = raw(await signedReq(messageEvent()));
  let timer!: ReturnType<typeof setTimeout>;
  const waited = new Promise<string>((r) => (timer = setTimeout(() => r("waited"), 300)));
  const first = await Promise.race([res.then(() => "acked"), waited]);
  clearTimeout(timer);
  assertEquals(first, "acked");
  assertEquals((await res).status, 200);
  assertEquals(stored.length, 0); // the ack came first
  release();
  await handler(await signedReq(messageEvent({ event: { ...messageEvent().event, ts: "2.2" } })));
  assertEquals(stored.length, 2); // the processing behind the ack still landed
});

Deno.test("slack: a delivery whose processing fails is still acked 200, and the failure is logged", async () => {
  const publish = (() => Promise.reject(new Error("disk full"))) as unknown as Appender["publish"];
  const { handler } = harness(SECRET, undefined, undefined, undefined, publish);
  const logged: string[] = [];
  const real = console.error;
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  try {
    const res = await handler(await signedReq(messageEvent()));
    assertEquals(res.status, 200);
  } finally {
    console.error = real;
  }
  assertEquals(logged.length, 1);
  assertStringIncludes(logged[0], "disk full");
});

Deno.test("looksLikeSignIn: an HTML answer to a non-HTML file is Slack's sign-in page", () => {
  assertEquals(looksLikeSignIn("image/png", "text/html; charset=utf-8"), true);
  assertEquals(looksLikeSignIn(undefined, "text/html"), true);
  assertEquals(looksLikeSignIn("text/html", "text/html; charset=utf-8"), false); // an HTML share IS html
  assertEquals(looksLikeSignIn("image/png", "image/png"), false);
  assertEquals(looksLikeSignIn("image/png", null), false); // no header, no verdict
});

Deno.test("slack: a threaded reply carries action reply + ref to the thread root", async () => {
  const { handler, published } = harness(SECRET);
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "message",
        channel: "C1",
        channel_type: "channel",
        user: "U7",
        text: "en el hilo",
        ts: "222.333",
        thread_ts: "111.222", // the root's ts — Slack threads are one level deep
      },
    })),
  );
  assertEquals(published.length, 1);
  const m = published[0] as MessageEvent;
  assertEquals(m.envelope.external_id, "slack:T1:C1:222.333");
  assertEquals(m.payload?.action, "reply");
  assertEquals(m.payload?.ref_external_id, "slack:T1:C1:111.222");
});

Deno.test("slack: a thread root (thread_ts = its own ts) is a plain message, not a reply", async () => {
  const { handler, published } = harness(SECRET);
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "message",
        channel: "C1",
        channel_type: "channel",
        user: "U7",
        text: "abro hilo",
        ts: "111.222",
        thread_ts: "111.222",
        reply_count: 3,
      },
    })),
  );
  assertEquals(published.length, 1);
  assertEquals((published[0] as MessageEvent).payload, undefined);
});

Deno.test("slack: an edit inside a thread stays an edit — the reply relation is the original's", async () => {
  const { handler, published } = harness(SECRET);
  await handler(
    await signedReq(messageEvent({
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C1",
        event_ts: "222.900",
        message: {
          ts: "222.333",
          thread_ts: "111.222",
          user: "U7",
          text: "en el hilo (edited)",
          edited: { user: "U7", ts: "222.900" },
        },
        previous_message: { ts: "222.333", thread_ts: "111.222", user: "U7", text: "en el hilo" },
      },
    })),
  );
  const m = published[0] as MessageEvent;
  assertEquals(m.payload?.action, "edit");
  assertEquals(m.payload?.ref_external_id, "slack:T1:C1:222.333");
});

Deno.test("slack: without `track` the handler answers only once the publish landed — 500 on failure", async () => {
  const stored: Event[] = [];
  let fail = true;
  const publish = ((one: Draft | Draft[]) => {
    if (fail) return Promise.reject(new Error("disk full"));
    const drafts = Array.isArray(one) ? one : [one];
    const rows = drafts.map((e) => ({ ...e, id: e.id ?? newId() } as Event));
    stored.push(...rows);
    return Promise.resolve(Array.isArray(one) ? rows : rows[0]);
  }) as Appender["publish"];
  const handler = createSlackWebhook({ publish });
  const logged: string[] = [];
  const real = console.error;
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  try {
    const refused = await handler(
      new Request("http://localhost/", { method: "POST", body: JSON.stringify(messageEvent()) }),
    );
    assertEquals(refused.status, 500);
    assertStringIncludes(await refused.text(), "disk full");
    assertEquals(stored.length, 0);
    fail = false;
    const accepted = await handler(
      new Request("http://localhost/", { method: "POST", body: JSON.stringify(messageEvent()) }),
    );
    assertEquals(accepted.status, 200);
    assertEquals(stored.length, 1); // the answer came AFTER the row landed
  } finally {
    console.error = real;
  }
});

/** A Slack Socket Mode endpoint in miniature: on open it delivers one events_api envelope
 *  and redelivers it every `RESEND_MS` until an ack names it. Records every ack. */
function fakeSocketMode(envelope: { envelope_id: string; payload: unknown }, RESEND_MS: number) {
  const acks: string[] = [];
  const order: string[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    const { socket, response } = Deno.upgradeWebSocket(req);
    const deliver = () => {
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ type: "events_api", ...envelope }));
      const t = setTimeout(() => {
        timers.delete(t);
        if (!acks.includes(envelope.envelope_id)) deliver();
      }, RESEND_MS);
      timers.add(t);
    };
    socket.onopen = () => {
      socket.send(JSON.stringify({ type: "hello" })); // no envelope_id — nothing to ack
      deliver();
    };
    socket.onmessage = (e) => {
      const ack = JSON.parse(String(e.data)) as { envelope_id?: string };
      if (ack.envelope_id) {
        acks.push(ack.envelope_id);
        order.push(`ack:${ack.envelope_id}`);
      }
    };
    return response;
  });
  const url = `ws://127.0.0.1:${server.addr.port}/`;
  const close = async () => {
    for (const t of timers) clearTimeout(t);
    await server.shutdown();
  };
  return { url, acks, order, close };
}

Deno.test("slack socket: an envelope is acked only after its delivery landed — a refused one is redelivered", async () => {
  const wire = fakeSocketMode({ envelope_id: "env-1", payload: messageEvent() }, 200);
  let calls = 0;
  const handler: WebhookHandler = async (req) => {
    const body = await req.json() as { event: { text: string } };
    assertEquals(body.event.text, "hola equipo"); // the payload rides as the synthetic POST
    calls += 1;
    const status = calls === 1 ? 500 : 200;
    await new Promise((r) => setTimeout(r, 10));
    wire.order.push(`handled:${calls}:${status}`);
    return new Response(status === 200 ? "accepted" : "disk full", { status });
  };
  const logged: string[] = [];
  const real = console.error;
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  const stop = slackSocket("xapp-1-A1-2-3", handler, { open: () => Promise.resolve(wire.url) });
  try {
    const t0 = Date.now();
    while (wire.acks.length === 0 && Date.now() - t0 < 5_000) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 250)); // long enough for a stray second ack
  } finally {
    console.error = real;
    await stop();
    await wire.close();
  }
  assertEquals(wire.acks, ["env-1"]); // exactly one ack, naming the envelope
  assertEquals(calls, 2); // the refusal was redelivered
  assertEquals(wire.order, ["handled:1:500", "handled:2:200", "ack:env-1"]); // ack AFTER the landing
  assertEquals(logged.length, 1); // the refusal is on stderr
  assertStringIncludes(logged[0], "env-1");
});

Deno.test("slack socket: a `disconnect` hands over to a new socket before the old closes (no gap); a fallen socket comes back and says how long it was down", async () => {
  const order: string[] = [];
  const sockets: WebSocket[] = [];
  const server = Deno.serve({ port: 0, onListen: () => {} }, (req) => {
    const { socket, response } = Deno.upgradeWebSocket(req);
    const n = sockets.push(socket);
    socket.onopen = () => {
      order.push(`open:${n}`);
      // the first socket is asked to refresh; the second is dropped by the far side
      if (n === 1) socket.send(JSON.stringify({ type: "disconnect", reason: "refresh_requested" }));
      if (n === 2) setTimeout(() => socket.close(), 50);
    };
    socket.onclose = () => order.push(`closed:${n}`);
    return response;
  });
  const opens: (number | null)[] = [];
  const stop = slackSocket("xapp-1-A1-2-3", () => Promise.resolve(new Response("ok")), {
    open: () => Promise.resolve(`ws://127.0.0.1:${server.addr.port}/`),
    onOpen: (down) => opens.push(down),
  });
  try {
    const t0 = Date.now();
    while (opens.length < 3 && Date.now() - t0 < 5_000) {
      await new Promise((r) => setTimeout(r, 20));
    }
  } finally {
    await stop();
    await server.shutdown();
  }
  // the refresh: the second socket opened BEFORE the first closed, and no time was lost;
  // the drop: the third came back after the reconnect pause, and the pause is what it says
  assertEquals(order.slice(0, 3), ["open:1", "open:2", "closed:1"]);
  assertEquals(opens.length, 3);
  assertEquals(opens[0], null);
  assertEquals(opens[1], 0);
  assert(opens[2]! >= 900, `down ${opens[2]}ms`);
});

Deno.test("HTTP mode: every app's signing secret verifies, and no app means no server", async () => {
  const many = createSlackWebhook({
    publish: (() => Promise.resolve(undefined)) as unknown as Appender["publish"],
    signingSecrets: ["another-app", SECRET],
  });
  const challenge = { type: "url_verification", challenge: "c1" };
  assertEquals((await many(await signedReq(challenge))).status, 200);
  const other = createSlackWebhook({
    publish: (() => Promise.resolve(undefined)) as unknown as Appender["publish"],
    signingSecrets: ["another-app"],
  });
  assertEquals((await other(await signedReq(challenge))).status, 401);
  // the vault's app rows → the secrets the server verifies with; an empty set is a refusal
  // to bind, never an open door
  const row = (s: string) => ({ key: `slack:app:${s}`, value: { signing_secret: s } });
  assertEquals(httpSigningSecrets([row("a"), row(""), row("b")]), ["a", "b"]);
  assertThrows(() => httpSigningSecrets([]), Error, "signing secret");
  assertThrows(() => httpSigningSecrets([row("")]), Error, "signing secret");
});

Deno.test("the classifier reads the roster by email (§4): a profile email that a member declared is that member", async () => {
  const { names } = fakeNames({ "T1:U7": "Sol R." }, { "T1:U7": "Sol@Acme.co" });
  const { store } = fakeStore({
    service: "slack",
    address: "T1:UBOT",
    credentialKey: "slack:T1:org",
  });
  const { handler, published } = harness(
    SECRET,
    {
      ...store,
      agents: () =>
        Promise.resolve([{ agentId: "sol", mind: "mind@sol", email: "sol@acme.co", runs: false }]),
    },
    undefined,
    names,
  );
  await handler(await signedReq(messageEvent()));
  const m = published[0] as MessageEvent;
  assertEquals(m.agent, { id: "sol" }); // no grant row — the email named her
  assertEquals(m.envelope.sender, { address: "U7", name: "Sol R." }); // the wire's word stays
  // and the profile's email rides `extra`: the handle a person is known by elsewhere
  assertEquals(m.extra?.sender_email, "Sol@Acme.co");
});

Deno.test("a member's DM with themselves lands as any DM does, named by who is in it", async () => {
  const { names } = fakeNames({ "T1:U7": "Sol R.", "T1:D7": "Sol R.", "T1:D8": "Ana" });
  const { store, upserts } = fakeStore({ service: "slack", address: "T1:U7", agentId: "sol" });
  const { handler, published } = harness(SECRET, store, undefined, names);
  for (const channel of ["D7", "D8"]) {
    await handler(
      await signedReq(messageEvent({
        authorizations: [{ user_id: "U7" }],
        event: {
          type: "message",
          channel,
          channel_type: "im",
          user: "U7",
          text: "comprar pan",
          ts: "1.2",
        },
      })),
    );
  }
  const [note, line] = published as MessageEvent[];
  assertEquals(note.envelope.conversation, { address: "D7", kind: "direct", name: "Sol R." });
  assertEquals(note.agent, { id: "sol" });
  const { conversation, external_id } = line.envelope;
  const { id, extra } = line; // `extra` keeps the delivery, which names the channel
  assertEquals(
    { ...note, id, extra, envelope: { ...note.envelope, conversation, external_id } },
    line,
  );
  assertEquals(upserts.map((m) => [m.conversation, m.agentId]), [["D7", "sol"], ["D8", "sol"]]);
});

Deno.test("a member's DM with the shared bot is recorded on the workspace stub (§4), where every DM anchors: mirrors.dms, member → channel", async () => {
  const { names } = fakeNames({}, { "T1:U7": "sol@acme.co" });
  const stub: ConnectionRow = { service: "slack", address: "T1" };
  const written: ConnectionRow[] = [];
  const store: NonNullable<SlackWebhookDeps["store"]> = {
    connection: (service, address) =>
      Promise.resolve(service === "slack" && address === stub.address ? stub : null),
    upsertMemberships: () => Promise.resolve(),
    upsertConnections: (rows) => {
      written.push(...rows);
      return Promise.resolve();
    },
    deleteMemberships: () => Promise.resolve(),
    agents: () => Promise.resolve([{ agentId: "sol", mind: "mind@sol", email: "sol@acme.co" }]),
  };
  const { handler, published } = harness(SECRET, store, undefined, names);
  const im = (channel: string, text: string, ts = "1.2") =>
    signedReq(messageEvent({
      authorizations: [{ user_id: "UBOT", is_bot: true }],
      event: { type: "message", channel, channel_type: "im", user: "U7", text, ts },
    }));
  await handler(await im("D77", "hola"));
  assertEquals(written, [{
    service: "slack",
    address: "T1",
    extra: { mirrors: { dms: { sol: "D77" } } },
  }]);
  // the bot saw it, and the row is the stub's all the same: never the shared inbox
  assertEquals(published[0].envelope.connection_address, "T1");
  // a channel the row already names writes nothing; a room is never a DM
  stub.extra = { mirrors: { dms: { sol: "D77" } } };
  await handler(await im("D77", "otra vez"));
  await handler(
    await signedReq(messageEvent({
      authorizations: [{ user_id: "UBOT", is_bot: true }],
      event: {
        type: "message",
        channel: "C1",
        channel_type: "channel",
        user: "U7",
        text: "x",
        ts: "1.3",
      },
    })),
  );
  assertEquals(written.length, 1);
  // a stranger's DM is nobody's: nothing recorded, and the row on the stub
  await handler(
    await signedReq(messageEvent({
      authorizations: [{ user_id: "UBOT", is_bot: true }],
      event: {
        type: "message",
        channel: "D79",
        channel_type: "im",
        user: "U9",
        text: "hi",
        ts: "1.4",
      },
    })),
  );
  assertEquals(written.length, 1);
  assertEquals(published.at(-1)?.envelope.connection_address, "T1");
  // sol's DM with a colleague, seen by her own grant alone, is no DM with the bot
  stub.extra = {};
  await handler(
    await signedReq(messageEvent({
      authorizations: [{ user_id: "U7" }],
      event: {
        type: "message",
        channel: "D80",
        channel_type: "im",
        user: "U7",
        text: "x",
        ts: "1.5",
      },
    })),
  );
  assertEquals(written.length, 1);
  // a reaction in a DM rides the stub too, whoever Slack named
  await handler(
    await signedReq({
      type: "event_callback",
      team_id: "T1",
      authorizations: [{ user_id: "UBOT", is_bot: true }],
      event: {
        type: "reaction_added",
        user: "U7",
        reaction: "thumbsup",
        item: { type: "message", channel: "D77", ts: "1.2" },
        event_ts: "1.6",
      },
    }),
  );
  assertEquals(published.at(-1)?.envelope.connection_address, "T1");
});

Deno.test("every installation a delivery reached (§4): a member-named one is asked for whole, and the bot in it anchors the row and every member grant is enrolled", async () => {
  const { store, upserts } = fakeStore({ service: "slack", address: "T1:UBOT" });
  const asked: string[] = [];
  let answer: Authorization[] | null = [
    { user_id: "U1" },
    { user_id: "UBOT", is_bot: true },
    { user_id: "U2" },
  ];
  const owners: Record<string, string> = { "T1:U1": "ana", "T1:U2": "bo" };
  store.connection = (service, address) =>
    Promise.resolve(
      owners[address]
        ? { service, address, agentId: owners[address] }
        : address === "T1:UBOT"
        ? { service, address, credentialKey: "slack:T1:org" }
        : null,
    );
  const { handler, published } = harness(SECRET, store, undefined, undefined, undefined, {
    installations: (app, context, team) => {
      asked.push(`${app} ${context} ${team}`);
      return Promise.resolve(answer);
    },
  });
  const delivery = (auths: Authorization[], ts: string) =>
    signedReq(messageEvent({
      api_app_id: "A1",
      event_context: `ctx-${ts}`,
      authorizations: auths,
      event: { type: "message", channel: "C9", channel_type: "channel", user: "U7", text: "x", ts },
    }));

  await handler(await delivery([{ user_id: "U1" }], "1.0"));
  assertEquals(asked, ["A1 ctx-1.0 T1"]);
  assertEquals(published[0].envelope.connection_address, "T1:UBOT");
  assertEquals(upserts.map((m) => m.agentId).sort(), ["ana", "bo"]);

  // a refusal leaves the one Slack named: the room only a member is in, as before
  answer = null;
  await handler(await delivery([{ user_id: "U1" }], "1.1"));
  assertEquals(published[1].envelope.connection_address, "T1");

  // a delivery that names the bot already anchors right, and asks nothing
  await handler(await delivery([{ user_id: "UBOT", is_bot: true }], "1.2"));
  assertEquals(asked.length, 2);
  assertEquals(published[2].envelope.connection_address, "T1:UBOT");
});

Deno.test("slackInstallations: every page, kept to the workspace; no token or a refusal answers null, the refusal said once", async () => {
  const pages: Record<string, unknown> = {
    "": {
      ok: true,
      authorizations: [
        { team_id: "T1", user_id: "U1", is_bot: false },
        { team_id: "T9", user_id: "UX", is_bot: true }, // a shared channel's other workspace
      ],
      response_metadata: { next_cursor: "p2" },
    },
    p2: { ok: true, authorizations: [{ team_id: "T1", user_id: "UBOT", is_bot: true }] },
  };
  let refuse = false;
  const bodies: string[] = [];
  const said: string[] = [];
  const list = slackInstallations(
    (app) => Promise.resolve(app === "A1" ? "xapp-1" : undefined),
    (_url, init) => {
      const form = new URLSearchParams(String(init?.body));
      bodies.push(`${form.get("event_context")} ${form.get("cursor") ?? ""}`);
      const answer = refuse
        ? { ok: false, error: "missing_scope" }
        : pages[form.get("cursor") ?? ""];
      return Promise.resolve(Response.json(answer));
    },
    (line) => said.push(line),
  );
  assertEquals(await list("A1", "ctx", "T1"), [
    { user_id: "U1" },
    { user_id: "UBOT", is_bot: true },
  ]);
  assertEquals(bodies, ["ctx ", "ctx p2"]);
  assertEquals(await list("A2", "ctx", "T1"), null);
  refuse = true;
  assertEquals(await list("A1", "ctx", "T1"), null);
  assertEquals(await list("A1", "ctx", "T1"), null);
  assertEquals(said.length, 1);
  assertStringIncludes(said[0], "missing_scope");
});

Deno.test("a channel named as an agent is its steering room on the shared bot (§4), whatever the agent owns: recorded once by id, released when the bot is out, said nowhere", async () => {
  const { names } = fakeNames({
    "T1:C9": "ventas",
    "T1:C10": "ventas",
    "T1:C1": "general",
    "T1:C11": "matias",
    "T1:C12": "ana",
  });
  const bot: ConnectionRow = {
    service: "slack",
    address: "T1:UBOT",
    credentialKey: "slack:T1:org",
  };
  const written: ConnectionRow[] = [];
  const store: NonNullable<SlackWebhookDeps["store"]> = {
    connection: (service, address) =>
      Promise.resolve(service === "slack" && address === bot.address ? bot : null),
    upsertMemberships: () => Promise.resolve(),
    upsertConnections: (rows) => {
      written.push(...rows);
      return Promise.resolve();
    },
    deleteMemberships: () => Promise.resolve(),
    agents: () =>
      Promise.resolve([
        { agentId: "ventas", mind: "mind@ventas" },
        { agentId: "matias", mind: "mind@matias" },
        { agentId: "ana", mind: "mind@ana", reach: "own" },
      ]),
  };
  const { handler, published } = harness(SECRET, store, undefined, names);
  const asBot = (event: Record<string, unknown>) =>
    signedReq(messageEvent({ authorizations: [{ user_id: "UBOT", is_bot: true }], event }));
  const line = (channel: string, ts: string) =>
    asBot({ type: "message", channel, channel_type: "channel", user: "U7", text: "x", ts });

  // the bot joins #ventas: its arrival records nothing — the room's lines adopt it, and the
  // first is Slack's own "joined" line, recorded before that line lands and said nowhere
  await handler(await asBot({ type: "member_joined_channel", user: "UBOT", channel: "C9" }));
  assertEquals(written, []);
  await handler(await line("C9", "1.0"));
  assertEquals(written, [{
    service: "slack",
    address: "T1:UBOT",
    extra: { mirrors: { rooms: { ventas: "C9" } } },
  }]);
  assertEquals(published.map((e) => e.envelope.conversation.address), ["C9"]);
  bot.extra = { mirrors: { rooms: { ventas: "C9" } } };

  // a second channel wearing the name and a room named for nobody are left alone, and so is
  // one named as an agent that is its person's alone (`reach: own`)
  await handler(await line("C10", "1.1"));
  await handler(await line("C1", "1.2"));
  await handler(await line("C12", "1.21"));
  assertEquals(written.length, 1);

  // one named for an agent with an account of its own is that agent's room all the same
  await handler(await line("C11", "1.25"));
  assertEquals(written[1].extra, { mirrors: { rooms: { matias: "C11" } } });
  bot.extra = { mirrors: { rooms: { ventas: "C9", matias: "C11" } } };

  // the bot is removed from #ventas: the record is released, and nothing is said
  const before = published.length;
  await handler(await asBot({ type: "member_left_channel", user: "UBOT", channel: "C9" }));
  assertEquals(written[2], {
    service: "slack",
    address: "T1:UBOT",
    extra: { mirrors: { rooms: { ventas: null } } },
  });
  assertEquals(published.length, before);

  // with the record gone, the next channel the bot is met in under the name is adopted
  bot.extra = { mirrors: { rooms: { matias: "C11" } } };
  await handler(await line("C10", "1.3"));
  assertEquals(written[3].extra, { mirrors: { rooms: { ventas: "C10" } } });
});

/** The org's connections map on a log of its own: two workspace rows of the app. */
async function withRows(fn: (log: Log) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir();
  const log = await openLog(dir);
  try {
    await members(log, "ana");
    await log.upsertConnections([
      { service: "slack", address: "T1:UBOT", credentialKey: "slack:T1:org" },
      { service: "slack", address: "T1:U7", agentId: "ana", credentialKey: "slack:T1:ana" },
    ]);
    await fn(log);
  } finally {
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
}

/** The bot's row, then the user's. */
const statesOf = async (log: Log) => {
  const rows = await log.connections();
  return ["T1:UBOT", "T1:U7"].map((a) => rows.find((r) => r.address === a)?.extra?.state);
};

Deno.test("socket health: every socket gone past the wait is unavailable; one back brings the rows back", async () => {
  await withRows(async (log) => {
    const health = socketHealth({ carriers: 2, store: log, after: 10 });
    health.down(0);
    await new Promise((r) => setTimeout(r, 30));
    assertEquals(await statesOf(log), [undefined, undefined]); // the other socket still carries
    health.down(1);
    await new Promise((r) => setTimeout(r, 30));
    await health.stop();
    assertEquals(await statesOf(log), ["unavailable", "unavailable"]);
    health.up(1);
    await health.stop();
    assertEquals(await statesOf(log), ["connected", "connected"]);
  });
});

Deno.test("socket health: a blip that comes back inside the wait says nothing", async () => {
  await withRows(async (log) => {
    const health = socketHealth({ carriers: 1, store: log, after: 50 });
    health.down(0);
    health.up(0);
    await new Promise((r) => setTimeout(r, 80));
    await health.stop();
    assertEquals(await statesOf(log), [undefined, undefined]);
  });
});

Deno.test("socket health: an app token Slack ended signs the rows out at once; its socket back clears only that", async () => {
  await withRows(async (log) => {
    const health = socketHealth({ carriers: 1, store: log, after: 60_000 });
    health.down(0, new SignedOut("connections.open: token_revoked"));
    await health.stop();
    assertEquals(await statesOf(log), ["signed_out", "signed_out"]);
    // a send found the user's own token revoked meanwhile: that one is its door's
    await log.upsertConnections([{
      service: "slack",
      address: "T1:U7",
      extra: { error: "chat.postMessage: token_revoked" },
    }]);
    health.up(0);
    await health.stop();
    assertEquals(await statesOf(log), ["connected", "signed_out"]);
  });
});

Deno.test("the bot's arrival, said twice at once by Slack (§4): only the room's line adopts, once", async () => {
  let writes = 0;
  const { names } = fakeNames({ "T1:C9": "ventas", "T1:UBOT": "liquen", "T1:U7": "Sol" });
  const bot: ConnectionRow = {
    service: "slack",
    address: "T1:UBOT",
    credentialKey: "slack:T1:org",
  };
  const store: NonNullable<SlackWebhookDeps["store"]> = {
    connection: (service, address) =>
      Promise.resolve(service === "slack" && address === bot.address ? bot : null),
    upsertMemberships: () => Promise.resolve(),
    upsertConnections: async (rows) => {
      // the store is slow, as a disk is: the second delivery is in flight while it writes
      await new Promise((r) => setTimeout(r, 5));
      writes++;
      bot.extra = { ...bot.extra, ...rows[0].extra };
    },
    deleteMemberships: () => Promise.resolve(),
    agents: () => Promise.resolve([{ agentId: "ventas", mind: "mind@ventas" }]),
    connections: () => Promise.resolve([]),
  };
  const { handler, published } = harness(SECRET, store, undefined, names);
  const asBot = (event: Record<string, unknown>) =>
    signedReq(messageEvent({ authorizations: [{ user_id: "UBOT", is_bot: true }], event }));
  // both deliveries signed first, so they land together, as Slack sends them
  const both = [
    await asBot({ type: "member_joined_channel", user: "UBOT", channel: "C9" }),
    await asBot({
      type: "message",
      subtype: "channel_join",
      channel: "C9",
      channel_type: "channel",
      user: "UBOT",
      inviter: "U7",
      text: "<@UBOT> has joined the channel",
      ts: "1.1",
    }),
  ];
  await Promise.all(both.map((req) => handler(req)));
  // one adoption, recorded once; the room's own line of the join is an event like any other
  assertEquals(writes, 1);
  assertEquals(published.map((e) => e.envelope.conversation.address), ["C9"]);
});

Deno.test("the account out of a room (§4): the steering is released and the room's line says it once; an archive line releases too", async () => {
  const { names } = fakeNames({ "T1:UBOT": "liquen", "T1:U7": "Ana" });
  const bot: ConnectionRow = {
    service: "slack",
    address: "T1:UBOT",
    credentialKey: "slack:T1:org",
    extra: { mirrors: { rooms: { ventas: "C9", compras: "C8", soporte: "C7" } } },
  };
  const written: ConnectionRow[] = [];
  const store: NonNullable<SlackWebhookDeps["store"]> = {
    connection: (service, address) =>
      Promise.resolve(service === "slack" && address === bot.address ? bot : null),
    upsertMemberships: () => Promise.resolve(),
    upsertConnections: (rows) => {
      written.push(...rows);
      return Promise.resolve();
    },
    deleteMemberships: () => Promise.resolve(),
  };
  const { handler, published } = harness(SECRET, store, undefined, names);
  const asBot = (event: Record<string, unknown>) =>
    signedReq(messageEvent({ authorizations: [{ user_id: "UBOT", is_bot: true }], event }));

  // taken out of #ventas, said only as the account's own event: the line is the event's,
  // from the one who took it out
  await handler(
    await asBot({ type: "channel_left", channel: "C9", actor_id: "U7", event_ts: "7.0" }),
  );
  assertEquals(written.at(-1)?.extra, { mirrors: { rooms: { ventas: null } } });
  assertEquals(published.length, 1);
  const out = published[0] as MessageEvent;
  assertEquals(out.envelope.external_id, "slack:T1:C9:7.0");
  assertEquals(out.envelope.sender, { address: "U7", name: "Ana" });
  assertEquals(out.parts[0], {
    type: "data",
    kind: "room",
    data: { left: [{ address: "UBOT", name: "liquen" }], reason: "removed" },
  });

  // leaving #compras is said by the room's own line first: the event that follows is the
  // same leave, and releases without a second line
  await handler(
    await asBot({
      type: "message",
      subtype: "channel_leave",
      channel: "C8",
      channel_type: "channel",
      user: "UBOT",
      ts: "7.1",
    }),
  );
  assertEquals(written.at(-1)?.extra, { mirrors: { rooms: { compras: null } } });
  await handler(
    await asBot({ type: "channel_left", channel: "C8", actor_id: "UBOT", event_ts: "7.2" }),
  );
  assertEquals(published.length, 2);
  assertEquals((published[1] as MessageEvent).envelope.sender?.address, "UBOT");

  // #soporte archived: its line releases the room
  await handler(
    await asBot({
      type: "message",
      subtype: "channel_archive",
      channel: "C7",
      channel_type: "channel",
      user: "U7",
      ts: "7.3",
    }),
  );
  assertEquals(written.at(-1)?.extra, { mirrors: { rooms: { soporte: null } } });
  assertEquals(published.length, 3);
});
