import { assert, assertEquals } from "@std/assert";
import type { Log } from "../log.ts";
import { collect, fileStorage, uriOf } from "../storage.ts";
import { retain } from "../../retention.ts";
import { builtFrom } from "../../xi.ts";
import type { Draft, Event, EventId, Json, MessageEvent, Part } from "../../types.ts";
import { cast, type Substrate, withStore } from "./mod.ts";

export function retentionSuite(s: Substrate): void {
  const DAY = 86_400_000;
  const NOW = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  /** When the rows are stamped: long before any edge a pass below draws. */
  const OLD = NOW - 60 * DAY;
  /** A pass whose 30-day edge lies past every row this test writes. */
  const FAR = NOW + 400 * DAY;

  const withLog = (fn: (log: Log) => Promise<void>) =>
    withStore(s, async (log) => {
      await cast(log);
      await log.upsertConnections([{ service: "slack", address: "T1", agentId: "ana" }]);
      await fn(log);
    });

  const said = (
    text: string,
    over: { ts?: number; conversation?: string; external?: string; parts?: Part[] } = {},
  ): Draft<MessageEvent> => ({
    ts: iso(over.ts ?? OLD),
    type: "message",
    envelope: {
      service: "slack",
      connection_address: "T1",
      conversation: { address: over.conversation ?? "C1", kind: "channel", name: "general" },
      sender: { address: "U9", name: "Sol" },
      external_id: over.external ?? `slack:T1:C1:${crypto.randomUUID()}`,
    },
    parts: over.parts ?? [{ type: "text", kind: "text", text }],
  });

  /** A row of the session's own room, `type` and its first part. */
  const own = (
    type: Event["type"],
    data: Record<string, Json>,
    payload: Record<string, Json> = {},
    room = "mind@ana",
  ): Draft =>
    ({
      ts: iso(OLD),
      type,
      agent: { id: room.split("@")[1], session_id: "mind" },
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: room },
      },
      payload: { turn_id: "t1", ...payload },
      parts: [{ type: "data", kind: type, data }],
    }) as unknown as Draft;

  const line = (text: string, room = "mind@ana"): Draft =>
    ({
      ts: iso(OLD),
      type: "message",
      agent: { id: room.split("@")[1], session_id: "mind" },
      envelope: {
        service: "local",
        connection_address: "default",
        conversation: { address: room },
      },
      payload: { turn_id: "t1" },
      parts: [{ type: "text", kind: "text", text }],
    }) as unknown as Draft;

  const put = async (log: Log, d: Draft): Promise<EventId> => (await log.publish(d))!.id;
  const row = async (log: Log, id: EventId): Promise<Event> =>
    (await log.read()).find((e) => e.id === id)!;
  const expired = async (log: Log, id: EventId) => (await row(log, id)).status?.expired_at;

  Deno.test("retention: past it a row loses its words, files and content keys and keeps who, where and when; an import just landed waits; spend stays and old egress goes", async () => {
    await withLog(async (log) => {
      const file: Part = {
        type: "file",
        kind: "image",
        file: { mime_type: "image/png", uri: uriOf("media/plan.png"), name: "plan.png" },
      };
      const m = await put(log, {
        ...said("the secret plan", {
          external: "slack:T1:C1:1",
          parts: [{ type: "text", kind: "text", text: "the secret plan" }, file],
        }),
        payload: { action: "reply", ref_external_id: "slack:T1:C1:0" },
        extra: {
          sender_about: "I build bridges",
          sender_email: "sol@example.com",
          muted: true,
          slack: { subtype: "thread_broadcast" },
        },
      });
      const use = await put(log, own("tool_use", { name: "bash", input: { command: "cat plan" } }));
      await log.meter({ created_at: iso(OLD), model: "m", input_tokens: 1, output_tokens: 1 });
      const request = { method: "GET", host: "api.x", path: "/", status: 200, swapped: false };
      await log.egress({ created_at: iso(OLD), ...request });
      await log.egress({ created_at: iso(FAR), ...request });

      // stamped two months back, landed just now: a history import keeps its words
      const first = await log.expire(iso(NOW + 10 * DAY), 30, []);
      assertEquals(first.cleared, 0);
      assertEquals((await log.read({ text: "secret" })).map((e) => e.id), [m]);

      const done = await log.expire(iso(FAR), 30, []);
      assertEquals(done.cleared, 2);
      const e = await row(log, m) as MessageEvent;
      assertEquals(e.parts, []);
      assertEquals(e.status?.expired_at, iso(FAR));
      assertEquals(await log.read({ text: "secret" }), []);
      assertEquals(await log.read({ uri: uriOf("media/plan.png") }), []);
      assertEquals(e.extra, {
        sender_email: "sol@example.com",
        muted: true,
        slack: { subtype: "thread_broadcast" },
      });
      assertEquals(e.ts, iso(OLD));
      assertEquals(e.envelope, {
        service: "slack",
        connection_address: "T1",
        conversation: { address: "C1", kind: "channel", name: "general" },
        sender: { address: "U9", name: "Sol" },
        external_id: "slack:T1:C1:1",
      });
      assertEquals(e.payload, { action: "reply", ref_external_id: "slack:T1:C1:0" });
      // a call keeps the frame its readers index, and nothing in it
      assertEquals((await row(log, use)).parts, [{ type: "data", kind: "tool_use", data: {} }]);
      assertEquals((await log.spend()).length, 1);
      assertEquals((await log.requests()).map((r) => r.created_at), [iso(FAR)]);
      // a second pass finds nothing left to clear
      assertEquals((await log.expire(iso(FAR), 30, [])).cleared, 0);
    });
  });

  Deno.test("retention: a redelivery of an expired message merges into its row, brings back none of its words and wakes nobody", async () => {
    await withLog(async (log) => {
      const draft = said("the secret plan", { external: "slack:T1:C1:7" });
      const id = await put(log, draft);
      await log.expire(iso(FAR), 30, []);
      const woke: Event[] = [];
      const off = log.subscribe((e) => woke.push(e));
      await new Promise((r) => setTimeout(r, 50));
      assertEquals(await put(log, draft), id);
      await new Promise((r) => setTimeout(r, 400));
      off();
      assertEquals(woke, []);
      const rows = await log.read({ externalId: "slack:T1:C1:7" });
      assertEquals(rows.map((e) => [e.id, (e as MessageEvent).parts]), [[id, []]]);
      assertEquals(await log.read({ text: "secret" }), []);
    });
  });

  Deno.test("retention: a session's newest checkpoint and every row its window and <before> read survive, however old; what the checkpoint covers does not", async () => {
    await withLog(async (log) => {
      await log.upsertMemberships(["ana", "bo"].map((agentId) => ({
        service: "local",
        connection: "default",
        conversation: `mind@${agentId}`,
        agentId,
        sessionId: "mind",
      })));
      // bo is paused: no window of its is read, and its own room keeps what follows its
      // checkpoint all the same
      const b0 = await put(log, line("bo, covered", "mind@bo"));
      const sb = await put(log, own("summary", {}, { covers: [b0, b0] }, "mind@bo"));
      const b1 = await put(log, line("bo, after", "mind@bo"));
      const m0 = await put(log, line("covered twice"));
      const s0 = await put(log, {
        ...line("an older record"),
        type: "summary",
        payload: { covers: [m0, m0] },
      } as Draft);
      const w0 = await put(log, said("a room the window never shows", { conversation: "C2" }));
      const m1 = await put(log, line("covered"));
      const w1 = await put(log, said("drawn into <before>"));
      const m2 = await put(log, line("covered too"));
      const s1 = await put(log, {
        ...line("the record"),
        type: "summary",
        payload: { covers: [m0, m2] },
      } as Draft);
      const m3 = await put(log, line("after the record"));
      const w2 = await put(log, said("in the window"));

      const session = { id: "mind", agentId: "ana", conversation: "mind@ana" };
      await retain(log, 30, () => builtFrom(log, session), { now: FAR });
      for (const id of [s1, m3, w2, w1, sb, b1]) assertEquals(await expired(log, id), undefined);
      for (const id of [s0, m0, m1, m2, w0, b0]) assertEquals(await expired(log, id), iso(FAR));
    });
  });

  Deno.test("retention: null touches nothing — no row, no egress request, no window read", async () => {
    await withLog(async (log) => {
      const m = await put(log, said("kept forever"));
      await log.egress({
        created_at: iso(OLD),
        method: "GET",
        host: "api.x",
        path: "/",
        status: 200,
        swapped: false,
      });
      const done = await retain(log, null, () => {
        throw new Error("a pass that does nothing reads no window");
      }, { now: FAR });
      assertEquals(done, undefined);
      assertEquals(await expired(log, m), undefined);
      assertEquals((await log.read({ text: "kept forever" })).length, 1);
      assertEquals((await log.requests()).length, 1);
    });
  });

  Deno.test("retention: a kept object only expired rows name is let go by the store's sweep; one a live row names stays", async () => {
    const dir = await Deno.makeTempDir();
    try {
      await withLog(async (log) => {
        const storage = fileStorage(dir);
        const bytes = new Uint8Array([1, 2, 3]);
        await storage.put("media/gone.png", bytes, "image/png");
        await storage.put("media/kept.png", bytes, "image/png");
        const image = (key: string): Part => ({
          type: "file",
          kind: "image",
          file: { mime_type: "image/png", uri: uriOf(key) },
        });
        await put(log, said("", { parts: [image("media/gone.png")] }));
        await put(log, said("", { parts: [image("media/kept.png")] }));
        // stamped past the edge: within the retention whatever the clock says
        await put(log, said("", { ts: FAR, parts: [image("media/kept.png")] }));
        await log.expire(iso(FAR), 30, []);
        const referenced = async (uri: string) => (await log.read({ uri, limit: 1 })).length > 0;
        assertEquals(await collect(storage, referenced, "media/", Date.now() + 2 * DAY), 1);
        assertEquals(await storage.get("media/gone.png"), null);
        assert(await storage.get("media/kept.png"));
      });
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  Deno.test("retention: a send still going out keeps its words and its call; one failed for good does not", async () => {
    await withLog(async (log) => {
      const send = async (text: string) => {
        const use = await put(log, own("tool_use", { name: "send", input: { text } }));
        const id = await put(log, {
          ...said(text),
          agent: { id: "ana", session_id: "mind" },
          envelope: { service: "slack", connection_address: "T1", conversation: { address: "C1" } },
          payload: { turn_id: "t1", ref_id: use },
        } as Draft);
        return [id, use];
      };
      const queued = await send("still queued");
      const retried = await send("the ladder offers it again");
      await log.setDelivery(retried[0], {
        status: { state: "failed", failed_at: iso(OLD), error_code: 503 },
      });
      const refused = await send("refused for good");
      await log.setDelivery(refused[0], {
        status: { state: "failed", failed_at: iso(OLD), error_code: 422 },
      });
      await log.expire(iso(FAR), 30, []);
      for (const id of [...queued, ...retried]) assertEquals(await expired(log, id), undefined);
      for (const id of refused) assertEquals(await expired(log, id), iso(FAR));
      assertEquals(
        ((await row(log, queued[0])) as MessageEvent).parts,
        [{ type: "text", kind: "text", text: "still queued" }],
      );
    });
  });

  Deno.test("retention: an open ask, a ruling still owed and a call still running keep their rows; settled ones do not", async () => {
    await withLog(async (log) => {
      const call = () => put(log, own("tool_use", { name: "bash", input: { command: "ls" } }));
      const ask = (use: EventId) =>
        put(log, own("permission_request", { tool: "bash", call: "bash(ls)" }, { ref_id: use }));
      const rule = (use: EventId, behavior: string) =>
        put(log, {
          ...own("permission_response", { behavior, scope: "once" }, { ref_id: use }),
          payload: { ref_id: use },
        } as Draft);
      const answer = (use: EventId, flags: Record<string, Json>) =>
        put(log, own("tool_result", { output: "…" }, { ref_id: use, ...flags }));

      const asked = await call();
      const open = await ask(asked);
      const denied = await call();
      const closed = [denied, await ask(denied), await rule(denied, "deny")];
      const allowed = await call();
      const owed = await rule(allowed, "allow");
      const ran = await call();
      await rule(ran, "allow");
      await answer(ran, { gated: true });
      const running = await call();
      await answer(running, { async: true });
      const ended = await call();
      await answer(ended, { async: true });
      await answer(ended, { update: true, final: true });

      await log.expire(iso(FAR), 30, []);
      for (const id of [asked, open, allowed, owed, running]) {
        assertEquals(await expired(log, id), undefined);
      }
      for (const id of [...closed, ran, ended]) assertEquals(await expired(log, id), iso(FAR));
      // the calls the boot resumes are still found by the store that answers for them
      assertEquals((await log.unended("bash")).map((u) => u.id), [running]);
      assertEquals((await log.gates()).map((g) => g.id), [open]);
    });
  });

  Deno.test("retention: a calendar event still to come keeps its row — the agenda folds today from it; one long over does not", async () => {
    await withLog(async (log) => {
      const event = (data: Record<string, Json>) =>
        put(log, {
          ...said(""),
          envelope: {
            service: "slack",
            connection_address: "T1",
            conversation: { address: "ana@example.com", kind: "broadcast" },
            external_id: `cal:${crypto.randomUUID()}`,
          },
          parts: [{
            type: "data",
            kind: "calendar",
            data: { gid: "g", title: "standup", ...data },
          }],
        } as Draft);
      const weekly = await event({ start: iso(OLD), rrule: "FREQ=WEEKLY" });
      const coming = await event({ start: iso(FAR + 10 * DAY), end: iso(FAR + 11 * DAY) });
      const over = await event({ start: iso(OLD), end: iso(OLD + 3_600_000) });
      await log.expire(iso(FAR), 30, []);
      assertEquals(await expired(log, weekly), undefined);
      assertEquals(await expired(log, coming), undefined);
      assertEquals(await expired(log, over), iso(FAR));
    });
  });
}
