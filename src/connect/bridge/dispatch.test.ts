import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import type { DeliveryPatch, Subscriber } from "../../store/log.ts";
import { newId } from "../../store/id.ts";
import type {
  ContactsPart,
  Draft,
  Event,
  EventId,
  FilePart,
  LocationPart,
  MessageEvent,
  TextPart,
} from "../../types.ts";
import { shortId } from "../../render.ts";
import { BRIDGES } from "../bridges.ts";
import { DispatchError, SignedOut, Unconfirmed } from "../errors.ts";
import { Unreached } from "../http.ts";
import { FloodWait, NotServing, Unsupported } from "./call.ts";
import { RETRY_BACKOFF_MS } from "../../store/sweep.ts";
import {
  type BridgeDispatchDeps,
  createBridgeDispatch,
  FILE_SEND_MS,
  messagesOf,
  type SendCall,
  sendThrough,
} from "./dispatch.ts";
import { CAN, fakeBridge, refusal } from "./testing.ts";

const [WHATSAPP, TELEGRAM] = BRIDGES;
const ID = "018f0000-0000-7000-8000-000000000001" as EventId;

/** A hand-cranked subscription: capture the listener, push events by hand. */
function fakeLog() {
  let deliver: ((e: Event) => void) | undefined;
  const subscribe: Subscriber["subscribe"] = (listener, opts) => {
    deliver = (e) => {
      if (!opts?.filter || opts.filter(e)) listener(e);
    };
    return () => {};
  };
  const patches: { id: EventId; patch: DeliveryPatch }[] = [];
  return {
    subscribe,
    read: () => Promise.resolve([] as Event[]),
    push: (e: Draft) => deliver?.({ ...e, id: e.id ?? newId() } as Event),
    patches,
    setDelivery: (id: EventId, patch: DeliveryPatch) => {
      // what the wire answered; the in-flight stamp before each post is the dispatcher's own
      if (patch.status?.posting_at === undefined) patches.push({ id, patch });
      return Promise.resolve();
    },
  };
}

/** An agent's message as the store hands it to the stream: born `queued` (§3). */
const outbound = (over: Partial<MessageEvent> = {}): Draft<MessageEvent> => ({
  ts: "2026-08-11T12:00:00Z",
  type: "message",
  envelope: {
    service: "whatsapp",
    connection_address: "5491100000000",
    conversation: { address: "5491155550199", kind: "direct" },
    status: "queued",
  },
  status: { state: "queued", queued_at: "2026-08-11T12:00:00Z" },
  agent: { id: "matias", session_id: "s1" },
  parts: [{ type: "text", kind: "text", text: "dale, nos vemos" }],
  ...over,
});

const settled = () => new Promise((r) => setTimeout(r, 0));

/** What `kind`'s dispatch makes of these rows: each call to the bridge, what became of each
 *  row. The bridge answers `wmw.out.1`, `wmw.out.2`, … unless `send` says otherwise. */
async function dispatched(
  rows: Draft<MessageEvent>[],
  { kind = WHATSAPP, send, ...over }: Partial<BridgeDispatchDeps> & { kind?: typeof WHATSAPP } = {},
) {
  const log = fakeLog();
  const calls: SendCall[] = [];
  const failed: unknown[] = [];
  createBridgeDispatch(kind, {
    subscribe: log.subscribe,
    read: log.read,
    setDelivery: log.setDelivery,
    onError: (_event, err) => failed.push(err),
    send: (call) => {
      calls.push(call);
      return send?.(call) ?? Promise.resolve({ external_id: `wmw.out.${calls.length}` });
    },
    ...over,
  });
  for (const row of rows) log.push(row);
  await settled();
  const contents = calls.map((c) => c.record.content);
  return { calls, contents, failed, patches: log.patches.map((p) => p.patch) };
}

Deno.test("a text is one call, known by the row's id; the bridge's id is the row's own", async () => {
  const { calls, patches } = await dispatched([outbound({ id: ID })]);
  assertEquals(calls, [{
    record: {
      id: ID,
      organization_address: "5491100000000",
      conversation_address: "5491155550199",
      content: { type: "text", kind: "text", text: "dale, nos vemos" },
    },
    key: ID,
  }]);
  assertEquals(patches.length, 1);
  assertEquals(patches[0].external_id, "whatsapp:wmw.out.1");
  assertEquals(typeof patches[0].status?.dispatched_at, "string");
});

Deno.test("another service's rows, the world's and an echo never go out", async () => {
  const { envelope } = outbound();
  const { calls } = await dispatched([
    outbound({ agent: undefined }), // the world wrote it
    outbound({ envelope: { ...envelope, service: "slack" } }),
    // the principal's echo: the classifier's agent, and already on the wire (§3)
    outbound({
      agent: { id: "matias" },
      envelope: { ...envelope, external_id: "whatsapp:wmw.5491100000000.549.X" },
    }),
  ]);
  assertEquals(calls, []);
});

Deno.test("the answered id names our side: the sender rides the backfill (§4)", async () => {
  const { patches } = await dispatched([outbound()], {
    send: () => Promise.resolve({ external_id: "wmw.5491100000000.5491155550199.OUT" }),
  });
  assertEquals(patches[0].sender, { address: "5491100000000" });
});

const image = (name: string): FilePart => ({
  type: "file",
  kind: "image",
  file: { mime_type: "image/jpeg", uri: `file:///${name}.jpg` },
});
const saying = (text: string): TextPart => ({ type: "text", kind: "text", text });
const PIN = { latitude: -32.946186, longitude: -68.823082, name: "Consultorio" };
const pin: LocationPart = { type: "data", kind: "location", data: PIN };

Deno.test("a first contact's row moves to the chat the platform files it under, and each row of a send by itself", async () => {
  const envelope: MessageEvent["envelope"] = {
    ...outbound().envelope,
    service: "telegram",
    connection_address: "700100",
    conversation: { address: "@nora_diaz", kind: "direct" },
  };
  let n = 8;
  const { calls, patches } = await dispatched([
    outbound({ envelope, parts: [saying("acá estamos")] }),
    outbound({ envelope, parts: [pin] }),
  ], {
    kind: TELEGRAM,
    send: () =>
      Promise.resolve({ external_id: `tgd.700100.700200.${++n}`, conversation_address: "700200" }),
  });
  assertEquals(calls.map((c) => c.record.conversation_address), ["@nora_diaz", "@nora_diaz"]);
  const conversation = { address: "700200", kind: "direct" as const };
  assertEquals(patches.map((p) => [p.external_id, p.conversation]), [
    ["telegram:tgd.700100.700200.9", conversation],
    ["telegram:tgd.700100.700200.10", conversation],
  ]);
});

Deno.test("a send's parts are a message each: the words with the first file, then the pin, then the cards as the platform takes them", () => {
  const cards = ["Carlos", "Ana"].map((formatted_name) => ({ name: { formatted_name } }));
  const contacts = (data: typeof cards) =>
    ({ type: "data", kind: "contacts", data }) as ContactsPart;
  const parts = [saying("las fotos"), contacts(cards), pin, image("a"), image("b")];
  assertEquals(messagesOf(WHATSAPP, parts), [
    [saying("las fotos"), image("a")],
    [image("b")],
    [pin],
    [contacts(cards)],
  ]);
  assertEquals(messagesOf(TELEGRAM, parts).slice(3), cards.map((card) => [contacts([card])]));
  // with no file the words are a message, and a message alone stays as it is
  assertEquals(messagesOf(TELEGRAM, [saying("acá"), pin]), [[saying("acá")], [pin]]);
  assertEquals(messagesOf(TELEGRAM, [image("a")]), [[image("a")]]);
});

Deno.test("a row offered again goes under the same key with the same body", async () => {
  const row = outbound({ id: ID, parts: [saying("la foto"), image("a")] });
  const away = await dispatched([row], {
    send: () => Promise.reject(new DispatchError("away", 503)),
  });
  assertEquals(away.patches[0].status?.state, "failed");
  const back = await dispatched([row]);
  assertEquals(back.patches[0].external_id, "whatsapp:wmw.out.1");
  assertEquals(back.calls, away.calls);
  assertEquals([back.calls[0].key, back.contents[0].text], [ID, "la foto"]);
});

Deno.test("a row that holds several messages is refused whole, and what the run log says names it", async () => {
  for (const kind of BRIDGES) {
    const { calls, failed, patches } = await dispatched([outbound({
      id: ID,
      envelope: { ...outbound().envelope, service: kind.service },
      parts: [saying("las fotos"), image("a"), image("b"), image("c")],
    })], { kind });
    assertEquals(calls, []);
    assertEquals([patches[0].status?.state, patches[0].status?.error_code], ["failed", 422]);
    const said = `line ${shortId(ID)} holds 3 messages, and a line goes out as one: send it again`;
    assertStringIncludes(String(patches[0].status?.error), said);
    assertEquals(failed.map((err) => (err as Error).message), [said]);
  }
});

Deno.test("a kept file rides the url minted for it; an external link passes through", async () => {
  const { calls } = await dispatched([
    outbound({ parts: [image("a")] }),
    outbound({
      parts: [{
        type: "file",
        kind: "document",
        file: { mime_type: "application/pdf", uri: "https://x.com/doc.pdf" },
      }],
    }),
  ], { mediaUrl: (f) => Promise.resolve(`http://localhost:8792/m/${f.file.uri.slice(-5)}`) });
  assertEquals(calls.map((c) => c.mediaUrl), [
    "http://localhost:8792/m/a.jpg",
    "https://x.com/doc.pdf",
  ]);
});

const REFERENT = { ref_external_id: "whatsapp:wmw.orig.7" };

Deno.test("a reaction is its own content on the message it lands on; one lifted carries no glyph to show", async () => {
  const glyph = (
    name: string,
  ) => [{ type: "data" as const, kind: "reaction" as const, data: { name, unicode: name } }];
  const { contents } = await dispatched([
    outbound({ parts: glyph("👍"), payload: { action: "add", ...REFERENT } }),
    outbound({ parts: glyph("👍"), payload: { action: "remove", ...REFERENT } }),
    // a custom emoji goes by its id, and has no character
    outbound({ parts: glyph("custom:5368"), payload: { action: "add", ...REFERENT } }),
  ]);
  const reaction = (data: unknown) => ({
    type: "data",
    kind: "reaction",
    data,
    re_message_id: "wmw.orig.7", // the service prefix off
  });
  assertEquals<unknown>(contents, [
    reaction({ action: "added", name: "👍", unicode: "👍" }),
    reaction({ action: "removed", name: "👍", unicode: "👍" }),
    reaction({ action: "added", name: "custom:5368" }),
  ]);
});

Deno.test("a forward is its original's content marked forwarded, naming the message it copies", async () => {
  const forward = { action: "forward" as const, ref_external_id: "whatsapp:wmw.in.9" };
  const { contents } = await dispatched([
    // a photo as it came in: the caption rides the file part
    outbound({
      payload: forward,
      parts: [{
        type: "file",
        kind: "image",
        file: { mime_type: "image/jpeg", uri: "file:///a.jpg" },
        text: "el de ATM",
      }],
    }),
    outbound({
      payload: forward,
      parts: [{ type: "text", kind: "text", text: "San Lorenzo 440" }],
    }),
    outbound(), // a message of our own after it stays ours
  ]);
  assertEquals(contents[0].text, "el de ATM");
  assertEquals([contents[0].forwarded, contents[0].re_message_id], [true, "wmw.in.9"]);
  assertEquals(contents[1], {
    type: "text",
    kind: "text",
    text: "San Lorenzo 440",
    forwarded: true,
    re_message_id: "wmw.in.9",
  });
  assertEquals(contents[2].forwarded, undefined);
});

Deno.test("a pin and a contact card go as they are, and answer the message their row points at", async () => {
  const cards = [{
    name: { formatted_name: "Carlos" },
    phones: [{ phone: "+54 9 261 555-0101", wa_id: "5492615550101" }],
  }];
  const contacts: ContactsPart = { type: "data", kind: "contacts", data: cards };
  const { contents, patches } = await dispatched([
    outbound({ parts: [pin] }),
    outbound({ parts: [pin], payload: { action: "reply", ...REFERENT } }),
    outbound({ parts: [contacts], payload: { action: "reply", ...REFERENT } }),
  ]);
  const re_message_id = "wmw.orig.7";
  assertEquals<unknown>(contents, [pin, { ...pin, re_message_id }, { ...contacts, re_message_id }]);
  assertEquals(patches[0].external_id, "whatsapp:wmw.out.1");
});

Deno.test("an edit and a delete act on their referent, and carry nothing else", async () => {
  const { contents } = await dispatched([
    outbound({
      parts: [{ type: "text", kind: "text", text: "mejor a las 10" }],
      payload: { action: "edit", ...REFERENT },
    }),
    outbound({ parts: [], payload: { action: "delete", ...REFERENT } }),
  ]);
  assertEquals<unknown>(contents, [
    { type: "data", kind: "edit", text: "mejor a las 10", re_message_id: "wmw.orig.7" },
    { type: "data", kind: "revoke", re_message_id: "wmw.orig.7" },
  ]);
});

Deno.test("the people a line mentions ride beside its text, a caption's too; a line without them names none", async () => {
  const mentions = [{ address: "5492605550108", name: "Euge" }];
  const { contents } = await dispatched([
    outbound({
      payload: { mentions },
      parts: [{ type: "text", kind: "text", text: "@Euge te paso la dirección" }],
    }),
    outbound({
      payload: { mentions },
      parts: [
        { type: "text", kind: "text", text: "@Euge mirá la foto" },
        { type: "file", kind: "image", file: { mime_type: "image/jpeg", uri: "https://x/y.jpg" } },
      ],
    }),
    outbound({ parts: [{ type: "text", kind: "text", text: "@Euge te paso la dirección" }] }),
  ]);
  // the text goes as the agent wrote it: the bridge writes the platform's own mention
  assertEquals(contents.map((c) => [c.text, c.mentions]), [
    ["@Euge te paso la dirección", mentions],
    ["@Euge mirá la foto", mentions],
    ["@Euge te paso la dirección", undefined],
  ]);
});

Deno.test("markdown goes in the platform's own form where the bridge does not write it", async () => {
  const text = "**hola**, está en [la nota](https://acme.example/n)";
  const parts = [{ type: "text" as const, kind: "text" as const, text }];
  const { envelope } = outbound();
  // WhatsApp shows a link's syntax raw
  assertEquals(
    (await dispatched([outbound({ parts })])).contents[0].text,
    "**hola**, está en la nota (https://acme.example/n)",
  );
  const telegram = outbound({ parts, envelope: { ...envelope, service: "telegram" } });
  assertEquals((await dispatched([telegram], { kind: TELEGRAM })).contents[0].text, text);
});

Deno.test("a refusal stamps the row failed with its class; one that never got there has none", async () => {
  const refused = await dispatched([outbound()], {
    send: () => Promise.reject(new DispatchError("file part without media_url", 422)),
  });
  assertEquals(refused.failed.length, 1);
  assertEquals(refused.patches[0].status?.state, "failed");
  assertStringIncludes(String(refused.patches[0].status?.error), "file part without media_url");
  assertEquals(refused.patches[0].status?.error_code, 422);
  const away = await dispatched([outbound()], {
    send: () => Promise.reject(new TypeError("connection refused")),
  });
  assertEquals(away.patches[0].status?.error_code, null); // no class, and none kept
});

Deno.test("an agent's send says until when its conversation is engaged", async () => {
  const { calls } = await dispatched([outbound()], {
    engagedMinutes: (id) => Promise.resolve(id === "matias" ? 10 : 0),
    now: () => Date.parse("2026-11-17T10:00:00Z"),
  });
  assertEquals(calls[0].engagedUntil, "2026-11-17T10:10:00.000Z");
});

const CALL: SendCall = {
  record: {
    id: ID,
    organization_address: "549",
    conversation_address: "5491155550199",
    content: { type: "text", kind: "text", text: "hola" },
  },
  key: ID,
};
const AT = "POST /sessions/549@acme/dispatch";

Deno.test("sendThrough: one post on the account's session, under its key, with what travels beside it", async () => {
  const { bridge, calls } = fakeBridge({ [AT]: { external_id: "wmw.549.X" } });
  assertEquals(await sendThrough(bridge, "549@acme", CALL), { external_id: "wmw.549.X" });
  await sendThrough(bridge, "549@acme", { ...CALL, mediaUrl: "http://m/a", engagedUntil: "T" });
  assertEquals(calls[0].headers.get("idempotency-key"), ID);
  assertEquals(calls.map((c) => c.body), [
    { type: "message", record: CALL.record },
    { type: "message", record: CALL.record, media_url: "http://m/a", engaged_until: "T" },
  ]);
});

Deno.test("a send whose answer was lost says so on its row from then on, and goes again under the same key", async () => {
  const row = outbound({ id: ID });
  const lost = await dispatched([row], { send: () => Promise.reject(new Unconfirmed("HTTP 504")) });
  const { state, failed_at, unconfirmed_at, error_code } = lost.patches[0].status!;
  assertEquals([state, error_code, unconfirmed_at], ["failed", 504, failed_at]);
  // a later try that never got there takes nothing back: the stamp is not in its patch
  const away = await dispatched([row], { send: () => Promise.reject(new Error("refused")) });
  assert(!("unconfirmed_at" in away.patches[0].status!));
  assertEquals([lost.calls[0].key, away.calls[0].key], [ID, ID]);
});

Deno.test("the last offer of a send comes inside the life of its key", () => {
  const KEY_LIFE_MS = 24 * 60 * 60_000; // a bridge's, by its contract
  const waited = RETRY_BACKOFF_MS.reduce((a, b) => a + b, 0);
  const trying = (RETRY_BACKOFF_MS.length + 1) * FILE_SEND_MS;
  assert(waited + trying < KEY_LIFE_MS);
});

Deno.test("sendThrough: what may have gone out is unconfirmed; what did not keeps its class", async () => {
  const failing = async (route: unknown) =>
    await assertRejects(() => sendThrough(fakeBridge({ [AT]: route }).bridge, "549@acme", CALL));
  const class_ = (err: unknown) =>
    err instanceof DispatchError ? [err.constructor, err.code] : [err, undefined];

  // the bridge does not know, or its answer broke off: the sweep offers the row again
  assertEquals(class_(await failing(refusal(504, "unconfirmed"))), [Unconfirmed, 504]);
  const broke = await failing(() => new Response("{", { status: 200 }));
  assertEquals(class_(broke), [Unconfirmed, 504]);
  // it sent nothing: so it does this one
  assertEquals(class_(await failing(refusal(503, "not_connected"))), [NotServing, 503]);
  assertEquals(class_(await failing(refusal(409, "in_flight"))), [DispatchError, 503]);
  const flood = await failing(refusal(429, "rate_limited", "wait", { retry_after: 30 }));
  assert(flood instanceof FloodWait && flood.seconds === 30);
  // it will not: a refusal, what it cannot do, an account signed out
  assertEquals(class_(await failing(refusal(422, "refused"))), [DispatchError, 422]);
  assertEquals(class_(await failing(refusal(501, "unsupported"))), [Unsupported, 422]);
  assertEquals(class_(await failing(refusal(404, "unknown_session")))[0], SignedOut);
  // a bridge that sends nothing is not asked to
  const mute = fakeBridge({ "GET /capabilities": { ...CAN, dispatch: { sends: false } } });
  await assertRejects(() => sendThrough(mute.bridge, "549@acme", CALL), Unsupported);
  assertEquals(mute.calls, []);
});

Deno.test("sendThrough: a bridge nobody reached sent nothing; one that took the call and hung up may have", async () => {
  const over = (asked: boolean) => {
    const { bridge } = fakeBridge();
    const fetch = () => Promise.reject(new Unreached("no answer", asked));
    return assertRejects(() =>
      sendThrough({ ...bridge, fetch: fetch as unknown as typeof globalThis.fetch }, "s", CALL)
    );
  };
  assert(!(await over(false) instanceof Unconfirmed));
  assert(await over(true) instanceof Unconfirmed);
});
