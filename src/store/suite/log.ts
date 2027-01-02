import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Log } from "../log.ts";
import type { Draft, Event, MessageEvent, Service } from "../../types.ts";
import { createIdGen, newId } from "../id.ts";
import { cast, type Substrate, withStore } from "./mod.ts";

export function logSuite(s: Substrate): void {
  function msg(id: string, conversation: string, text: string, sender?: string): MessageEvent {
    return {
      id,
      ts: `2026-07-16T00:00:${id.padStart(2, "0")}Z`,
      type: "message",
      envelope: {
        service: "local",
        connection_address: "org",
        conversation: { address: conversation },
        ...(sender ? { sender: { address: sender } } : {}),
      },
      parts: [{ type: "text", kind: "text", text }],
    };
  }

  const withLog = (fn: (log: Log) => Promise<void>) => withStore(s, fn);

  /** Resolve once `n` events are delivered to a subscription, else reject. */
  function take(log: Log, n: number, from?: string, ms = 2000): Promise<Event[]> {
    return new Promise((resolve, reject) => {
      const got: Event[] = [];
      const timer = setTimeout(() => {
        off();
        reject(new Error(`timeout: got ${got.length}/${n}`));
      }, ms);
      const off = log.subscribe((e) => {
        got.push(e);
        if (got.length >= n) {
          clearTimeout(timer);
          off();
          resolve(got);
        }
      }, from === undefined ? {} : { from });
    });
  }

  /* ── publish + read ─────────────────────────────────────────────────── */

  Deno.test("publish returns the event; read replays it in append order", async () => {
    await withLog(async (log) => {
      await log.publish(msg("01", "c1", "hello"));
      const returned = (await log.publish(msg("02", "c1", "world")))!;
      assertEquals(returned.id, "02");
      assertEquals((await log.read()).map((e) => e.id), ["01", "02"]);
    });
  });

  Deno.test("a NUL, and an emoji cut in two, land as U+FFFD, however deep in a draft, a delivery patch or an account's row", async () => {
    await withLog(async (log) => {
      const half = "🌱".slice(0, 1);
      const e = await log.publish({
        ...msg("01", "c1", `a\0b ${half}`),
        envelope: {
          service: "local",
          connection_address: "org",
          conversation: { address: "c1", name: `room\0one ${half}` },
        },
        extra: { entities: [{ words: `${half} there`, [`k${half}`]: "whole 🌱" }] },
      });
      await log.setDelivery(e!.id, { status: { state: "failed", error: `x\0y ${half}` } });
      const [found] = await log.read();
      assertEquals(found.parts, [{ type: "text", kind: "text", text: "a�b �" }]);
      assertEquals(e!.parts, found.parts); // what the publisher is answered is what is stored
      assertEquals(found.envelope.conversation.name, "room�one �");
      assertEquals(found.extra, { entities: [{ words: "� there", "k�": "whole 🌱" }] });
      assertEquals(found.status?.error, "x�y �");
      await log.upsertConnections([
        { service: "slack", address: "T1", extra: { name: `Ana\0 ${half}`, state: "connected" } },
      ]);
      const row = await log.connection("slack", "T1");
      assertEquals(row?.extra, { name: "Ana� �", state: "connected" });
    });
  });

  Deno.test("published events persist across reopen (recovery = replay)", async () => {
    const store = await s.fresh();
    try {
      const a = await store.open();
      await a.publish(msg("01", "c1", "a"));
      await a.publish(msg("02", "c2", "b"));
      await a.close();

      const b = await store.open();
      assertEquals((await b.read()).map((e) => e.id), ["01", "02"]);
      await b.close();
    } finally {
      await store.drop();
    }
  });

  Deno.test("read filters by conversation, sender, and case-insensitive text (§6)", async () => {
    await withLog(async (log) => {
      await log.publish(msg("01", "c1", "Refund please", "cust"));
      await log.publish(msg("02", "c2", "unrelated", "cust"));
      await log.publish(msg("03", "c1", "another REFUND", "other"));

      assertEquals((await log.read({ conversation: "c1" })).map((e) => e.id), ["01", "03"]);
      assertEquals((await log.read({ from: "cust" })).map((e) => e.id), ["01", "02"]);
      assertEquals((await log.read({ text: "refund" })).map((e) => e.id), ["01", "03"]);
    });
  });

  Deno.test("read by text: literal fragments, any one a hit, case and accents folded (§6)", async () => {
    await withLog(async (log) => {
      await log.publish(msg("01", "c1", "¿CUÁNTO salió la nafta?"));
      await log.publish(msg("02", "c1", "cuanto antes"));
      await log.publish(msg("03", "c1", "pagué el peaje"));
      await log.publish(msg("04", "c1", "subió 50% el hotel"));
      await log.publish(msg("05", "c1", "subió 500 el hotel"));
      await log.publish(msg("06", "c1", "foo_bar y fooXbar"));
      await log.publish(msg("07", "c1", "una línea\n  y otra"));

      const found = async (text: string | string[]) => (await log.read({ text })).map((e) => e.id);
      assertEquals(await found("cuánto"), ["01", "02"]); // the accent either side has or not
      assertEquals(await found("PAGUE"), ["03"]);
      assertEquals(await found(["nafta", "peaje"]), ["01", "03"]); // any one of them
      assertEquals(await found(["nafta", "", "zzz"]), ["01"]); // an empty phrase holds nothing
      assertEquals(await found("50%"), ["04"]); // `%` is a percent sign, not a pattern
      assertEquals(await found("o_b"), ["06"]); // `_` is an underscore
      assertEquals(await found("\\"), []);
      assertEquals(await found("línea y otra"), ["07"]); // whitespace runs fold to one space
    });
  });

  Deno.test("read by a name follows the name rule: case, accents and word order aside (§6)", async () => {
    await withLog(async (log) => {
      const named = (id: string, address: string, name: string): MessageEvent => ({
        ...msg(id, address, "hola", address),
        envelope: {
          service: "local",
          connection_address: "org",
          conversation: { address, kind: "direct", name },
          sender: { address, name },
        },
      });
      await log.publish(named("01", "5492615550105", "Verónica Prado"));
      await log.publish(named("02", "5491155550145", "Verónica Paz"));
      await log.publish(named("03", "5492615550100", "Álvaro Salas"));

      const rooms = async (conversationName: string) =>
        (await log.read({ conversationName })).map((e) => e.id);
      assertEquals(await rooms("PRADO VERONICA"), ["01"]); // the calendar's order, uppercase
      assertEquals(await rooms("verónica"), ["01", "02"]); // one word: every Verónica
      assertEquals(await rooms("ALVARO"), ["03"]); // the accent the query has not
      assertEquals(await rooms("Verónica Paz"), ["02"]);
      assertEquals(await rooms(" - "), []); // no word names nobody
      assertEquals((await log.read({ senderName: "salas alvaro" })).map((e) => e.id), ["03"]);
    });
  });

  Deno.test("names: each set of names the rows wear once, first worn first, under the query's filters and law (§8)", async () => {
    await withLog(async (log) => {
      const worn = (
        id: string,
        room: string,
        roomName: string,
        sender: string,
        name: string,
      ): MessageEvent => ({
        ...msg(id, room, "hola", sender),
        envelope: {
          service: "local",
          connection_address: "org",
          conversation: { address: room, kind: "direct" as const, name: roomName },
          sender: { address: sender, name },
        },
      });
      await log.publish(worn("01", "549261", "Lucas Taller", "549261", "Lucas Duarte La Fuente"));
      await log.publish(worn("02", "549261", "Lucas Taller", "549261", "Lucas Taller"));
      await log.publish(worn("03", "549261", "Lucas Taller", "549261", "Lucas Duarte La Fuente"));
      await log.publish(worn("04", "549262", "Cometa", "549262", "Osvaldo Peralta"));
      if (!log.names) throw new Error("the log reads no names");

      const lucas = await log.names({ conversations: ["549261"] });
      assertEquals(lucas.map((r) => [r.senderName, r.first, r.last]), [
        ["Lucas Duarte La Fuente", "01", "03"], // worn twice, one set, from its first row to its last
        ["Lucas Taller", "02", "02"],
      ]);
      assertEquals(lucas[0].conversationName, "Lucas Taller");
      assertEquals(lucas[0].conversation, "549261");
      assertEquals(lucas[0].service, "local");
      assertEquals((await log.names({ senders: ["549262"] })).map((r) => r.senderName), [
        "Osvaldo Peralta",
      ]);
      assertEquals((await log.names({ afterId: "03" })).map((r) => r.senderName), [
        "Osvaldo Peralta",
      ]);
      // what the law hides, its names hide
      const only = { sql: "events.conversation_address = $c", params: { c: "549262" } };
      assertEquals((await log.names({ law: only })).map((r) => r.conversationName), ["Cometa"]);
      await assertRejects(() => log.names!({ filter: () => true }), Error, "cannot narrow names");
    });
  });

  Deno.test("the search column is every part's words: text, a file's name+caption, a data part's leaves+text (§6)", async () => {
    await withLog(async (log) => {
      const parted = (id: string, parts: MessageEvent["parts"]): MessageEvent => ({
        ...msg(id, "c1", ""),
        parts,
      });
      await log.publish(parted("01", [{
        type: "file",
        kind: "document",
        file: { mime_type: "application/pdf", uri: "file:///m/x.pdf", name: "contrato.pdf" },
        text: "acá está",
      }]));
      await log.publish(parted("02", [{
        type: "data",
        kind: "calendar",
        // keys are dropped, VALUES indexed — and the prose rides `text`, not a data field
        data: { gid: "ev1", title: "Natación", loc: "Club Náutico" },
        text: "traer antiparras",
      }]));
      // machinery is not search text: a thinking block's signature never enters the column
      await log.publish({
        ts: "2026-07-16T00:00:03Z",
        type: "thinking",
        envelope: { service: "local", connection_address: "org", conversation: { address: "c1" } },
        parts: [{ type: "data", kind: "thinking", data: { thinking: "hmm", signature: "AbCd" } }],
      } as unknown as Draft<Event>);

      const found = async (text: string) => (await log.read({ text })).map((e) => e.id);
      assertEquals(await found("contrato"), ["01"]); // the filename
      assertEquals(await found("acá está"), ["01"]); // the caption
      assertEquals(await found("Natación"), ["02"]); // a data VALUE
      assertEquals(await found("Náutico"), ["02"]);
      assertEquals(await found("antiparras"), ["02"]); // the data part's own text
      assertEquals(await found("gid"), []); // never a KEY
      assertEquals(await found("AbCd"), []); // never machinery
    });
  });

  Deno.test("read `conversations` scopes to a set — the readable filter at source (§6)", async () => {
    await withLog(async (log) => {
      await log.publish(msg("01", "c1", "a"));
      await log.publish(msg("02", "c2", "b"));
      await log.publish(msg("03", "c3", "c"));
      // a principal permitted only c1+c3 never loads c2 out of the store (WHERE IN, not post-filter)
      assertEquals((await log.read({ conversations: ["c1", "c3"] })).map((e) => e.id), [
        "01",
        "03",
      ]);
    });
  });

  Deno.test("after/before bound the id range; limit keeps the most recent N", async () => {
    await withLog(async (log) => {
      for (const id of ["01", "02", "03", "04", "05"]) await log.publish(msg(id, "c1", id));
      // after/before are EVENT-TIME bounds (§6) — ISO timestamps against the timestamp column,
      // never ids (an ISO string vs a uuid compares lexically into nonsense)
      assertEquals(
        (await log.read({ after: "2026-07-16T00:00:02Z", before: "2026-07-16T00:00:05Z" }))
          .map((e) => e.id),
        ["03", "04"],
      );
      assertEquals((await log.read({ limit: 2 })).map((e) => e.id), ["04", "05"]);
    });
  });

  Deno.test("first keeps the earliest N past a bound; copies:false drops mirror rows (§6)", async () => {
    await withLog(async (log) => {
      for (const id of ["01", "02", "03", "04", "05"]) await log.publish(msg(id, "c1", id));
      // `limit` after a bound is the room's TAIL; `first` is what came right after it —
      // the lines around a hit, not the newest lines of its conversation
      const after = { after: "2026-07-16T00:00:02Z" };
      assertEquals((await log.read({ ...after, limit: 2 })).map((e) => e.id), ["04", "05"]);
      assertEquals((await log.read({ ...after, first: 2 })).map((e) => e.id), ["03", "04"]);
      // under a filter too: the cursor walks forward and stops when N VISIBLE rows are in
      assertEquals(
        (await log.read({ ...after, first: 2, filter: (e) => e.id !== "03" })).map((e) => e.id),
        ["04", "05"],
      );
      await assertRejects(() => log.read({ limit: 1, first: 1 }), Error, "exclusive");
      // id bounds: the log's own order, strict on a unique key — a row shares no bound
      assertEquals((await log.read({ beforeId: "03", limit: 5 })).map((e) => e.id), ["01", "02"]);
      assertEquals((await log.read({ afterId: "03", first: 1 })).map((e) => e.id), ["04"]);
      // a copy (`extra.via`) is the mirror's, not a line of its own
      await log.publish({ ...msg("06", "c1", "06"), extra: { via: { event: "05" } } });
      assertEquals((await log.read({ copies: false })).map((e) => e.id), [
        "01",
        "02",
        "03",
        "04",
        "05",
      ]);
      assertEquals((await log.read({})).length, 6);
    });
  });

  Deno.test("two processes publishing at once: every row commits, none is lost to contention", async () => {
    const store = await s.fresh();
    try {
      // two independent Log handles = two connections contending for the same store
      const w1 = await store.open();
      const w2 = await store.open();
      const writes: Promise<unknown>[] = [];
      for (let i = 0; i < 20; i++) {
        const id = String(i).padStart(2, "0");
        writes.push((i % 2 === 0 ? w1 : w2).publish(msg(id, "c1", id)));
      }
      await Promise.all(writes);

      const reader = await store.open();
      const all = await reader.read();
      assertEquals(all.length, 20); // every row committed, none lost to contention
      assertEquals(new Set(all.map((e) => e.id)).size, 20);
      await Promise.all([w1.close(), w2.close(), reader.close()]);
    } finally {
      await store.drop();
    }
  });

  const keyed = (id: string, key: string, text = id): MessageEvent => {
    const e = msg(id, "c1", text);
    return { ...e, envelope: { ...e.envelope, external_id: key } };
  };

  Deno.test("subscribe's cursor is seeded synchronously: no publish falls in the arming gap", async () => {
    await withLog(async (log) => {
      const got: Event[] = [];
      const off = log.subscribe((e) => got.push(e));
      // no await between subscribe and publish — the guarantee is that `subscribe()` RETURNING
      // is the cut, not whenever the first poll happens to run (a lazy seed loses this one)
      await log.publish(msg("01", "c1", "immediately after"));
      try {
        const t0 = Date.now();
        while (got.length === 0 && Date.now() - t0 < 2000) {
          await new Promise((r) => setTimeout(r, 25));
        }
        assertEquals(got.map((e) => e.id), ["01"]);
      } finally {
        off();
      }
    });
  });

  Deno.test("publishAndRelease: the batch and the lease release commit together (§2)", async () => {
    await withLog(async (log) => {
      const lock = log.lock("turn-a1");
      assertEquals(await lock.acquire(), "acquired");
      const draft = (text: string) => {
        const { id: _, ...rest } = msg("00", "c1", text);
        return rest;
      };
      const stored = await log.publishAndRelease([draft("one"), draft("two")], lock.lease());
      assertEquals(stored.length, 2);
      assertEquals((await log.read()).map((e) => e.id), stored.map((e) => e.id)); // in order
      // the lease is gone in the SAME transaction: a wake fired by those inserts can never
      // find it still held — that was the stalled-cycle bug (§2)
      assertEquals(await lock.held(), false);
      await lock.release(); // the row is gone; this stops the holder's heartbeat
      const next = log.lock("turn-a1");
      assertEquals(await next.acquire(), "acquired"); // clean, not a steal
      await next.release();
    });
  });

  Deno.test("publishAndRelease is atomic: a bad draft leaves neither events nor a freed lease", async () => {
    await withLog(async (log) => {
      const lock = log.lock("turn-a1");
      await lock.acquire();
      const ok = { ...msg("01", "c1", "fine") } as Record<string, unknown>;
      delete ok.id;
      const bad = { ...ok, type: undefined }; // NOT NULL violation on `type`
      let threw = false;
      try {
        await log.publishAndRelease([ok, bad] as never, lock.lease());
      } catch {
        threw = true;
      }
      assertEquals(threw, true);
      assertEquals((await log.read()).length, 0); // the first insert rolled back with it
      assertEquals(await lock.held(), true); // and the lease is still ours to release
      await lock.release();
    });
  });

  Deno.test("the store owns the id: a draft gets a UUIDv7, minted in append order (§3)", async () => {
    await withLog(async (log) => {
      const draft = (text: string) => {
        const { id: _, ...rest } = msg("00", "c1", text);
        return rest;
      };
      const a = (await log.publish(draft("first")))!;
      const b = (await log.publish(draft("second")))!;
      // v7: version nibble 7, variant 8‥b — the same shape Postgres's `DEFAULT uuidv7()` mints
      for (const e of [a, b]) {
        assertEquals(
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(e.id),
          true,
        );
      }
      assertEquals(a.id < b.id, true); // lexical order = mint order = append order
      assertEquals((await log.read()).map((e) => e.id), [a.id, b.id]);
    });
  });

  Deno.test("a MERGE returns the surviving row's id, not the caller's", async () => {
    await withLog(async (log) => {
      const first = (await log.publish(keyed("01", "x1", "original")))!;
      const merged = (await log.publish(keyed("02", "x1", "edited")))!;
      assertEquals(merged.id, first.id); // "02" never became a row — the caller learns that
      assertEquals((await log.read()).length, 1);
    });
  });

  Deno.test("publish upserts on external_id: a known key MERGES (retry/edit), a new one inserts", async () => {
    await withLog(async (log) => {
      await log.publish(keyed("01", "x1", "original"));
      await log.publish(keyed("02", "x1", "edited")); // same key → merge into 01, no new row
      await log.publish(keyed("03", "x2")); // new key → kept
      await log.publish(msg("04", "c1", "no key")); // no key → always kept
      const all = await log.read();
      assertEquals(all.map((e) => e.id), ["01", "03", "04"]);
      // the merge applied: 01 now carries the edited parts (json_patch, open-bsp merge trigger)
      const first = all[0] as MessageEvent;
      assertEquals((first.parts[0] as { text: string }).text, "edited");
    });
  });

  Deno.test("echo-reconciliation: setDelivery backfills external_id; the loopback merges, no wake", async () => {
    await withLog(async (log) => {
      // 1. the agent's outbound send — no external_id yet
      await log.publish(msg("01", "gh:a/w#1", "on it"));
      // 2. dispatch posted it; backfill the platform id + dispatched_at
      await log.setDelivery("01", {
        external_id: "gh:555",
        status: { dispatched_at: "2026-07-24T00:00:00Z" },
      });
      // a subscriber armed BEFORE the echo — the loopback must not wake it
      const woken: Event[] = [];
      const off = log.subscribe((e) => woken.push(e));
      await new Promise((r) => setTimeout(r, 50));
      // 3. the webhook echoes our own comment back, carrying the same external_id
      await log.publish(keyed("02", "gh:555", "on it"));
      await new Promise((r) => setTimeout(r, 400));
      off();
      assertEquals(woken.length, 0); // merged into 01 — an UPDATE, not an insert
      const all = await log.read();
      assertEquals(all.map((e) => e.id), ["01"]); // still one row
      assertEquals(all[0].envelope.external_id, "gh:555");
    });
  });

  /** A message carrying a kept object. */
  const carrying = (id: string, conversation: string, uri: string, key?: string): MessageEvent => {
    const e = msg(id, conversation, "");
    return {
      ...e,
      envelope: { ...e.envelope, ...(key ? { external_id: key } : {}) },
      parts: [{ type: "file", kind: "image", file: { mime_type: "image/png", uri } }],
    };
  };

  Deno.test("refs follow the parts a row stores: a re-statement moves them, a dropped echo takes its own (§8)", async () => {
    await withLog(async (log) => {
      const ids = async (uri: string) => (await log.read({ uri })).map((e) => e.id);
      await log.publish(carrying("01", "c1", "storage://media/a.png", "x1"));
      await log.publish(carrying("02", "c2", "storage://media/a.png"));
      assertEquals(await ids("storage://media/a.png"), ["01", "02"]);
      // the same message said again with another file: its reference moves with its parts
      await log.publish(carrying("03", "c1", "storage://media/b.png", "x1"));
      assertEquals(await ids("storage://media/a.png"), ["02"]);
      assertEquals(await ids("storage://media/b.png"), ["01"]);
      // an echo that landed as a row of its own goes when the send's id is backfilled
      await log.publish(carrying("04", "c1", "storage://media/c.png", "gh:9"));
      await log.publish(msg("05", "c1", "the send"));
      await log.setDelivery("05", { external_id: "gh:9" });
      assertEquals(await ids("storage://media/c.png"), []);
    });
  });

  Deno.test("a reference grants nothing: a writer names only what it may read, or what nobody references yet (§8)", async () => {
    await withLog(async (log) => {
      const inC1 = { sql: "events.conversation_address = $c", params: { c: "c1" } };
      await log.publish(carrying("01", "c1", "storage://media/mine.png"));
      await log.publish(carrying("02", "c2", "storage://media/theirs.png"));
      const forward = (id: string, uri: string) =>
        log.publish(carrying(id, "c1", uri), { reads: inC1 });
      await forward("03", "storage://media/mine.png");
      await forward("04", "storage://media/fresh.png"); // an upload nobody references yet
      await assertRejects(
        () => forward("05", "storage://media/theirs.png"),
        Error,
        "storage://media/theirs.png is not yours to read",
      );
      assertEquals((await log.read()).map((e) => e.id), ["01", "02", "03", "04"]);
    });
  });

  Deno.test("setDelivery sender: fills when empty, never overwrites — the echo's fact wins first (§4)", async () => {
    await withLog(async (log) => {
      await log.publish(msg("01", "wa:x", "hola"));
      // the send response names our side — sender lands WITH dispatched_at
      await log.setDelivery("01", { sender: { address: "5491" } });
      assertEquals((await log.read())[0].envelope.sender, { address: "5491" });
      // a later stamp (the echo already merged a fuller fact) cannot overwrite the address —
      // but the name FILLS, first non-empty wins per field
      await log.setDelivery("01", { sender: { address: "other", name: "matias" } });
      assertEquals((await log.read())[0].envelope.sender, { address: "5491", name: "matias" });
    });
  });

  Deno.test("stampKind: every row of the conversation takes the wire's kind; other rooms keep theirs", async () => {
    await withLog(async (log) => {
      const kinded = (id: string, conversation: string): MessageEvent => {
        const m = msg(id, conversation, "hola");
        m.envelope.conversation.kind = "direct";
        return m;
      };
      await log.publish([kinded("01", "19:abc@thread.v2"), kinded("02", "19:abc@thread.v2")]);
      await log.publish(kinded("03", "19:x_y@unq.gbl.spaces"));
      await log.stampKind("local", "19:abc@thread.v2", "group");
      const kinds = (await log.read()).map((e) => `${e.id}:${e.envelope.conversation.kind}`);
      assertEquals(kinds, ["01:group", "02:group", "03:direct"]);
    });
  });

  Deno.test("setDelivery conversation: the wire's filing moves the row, kind and name as given", async () => {
    await withLog(async (log) => {
      await log.publish(msg("01", "ana@x.com,bob@y.com", "hola"));
      await log.setDelivery("01", { external_id: "mail:u1@org.com" });
      assertEquals((await log.read())[0].envelope.conversation.address, "ana@x.com,bob@y.com");
      await log.setDelivery("01", {
        conversation: { address: "u1@org.com", kind: "group", name: "Lunch" },
      });
      assertEquals((await log.read())[0].envelope.conversation, {
        address: "u1@org.com",
        kind: "group",
        name: "Lunch",
      });
      assertEquals((await log.read({ conversation: "u1@org.com" })).length, 1);
      assertEquals((await log.read({ conversation: "ana@x.com,bob@y.com" })).length, 0);
    });
  });

  Deno.test("echo race: the echo arrives BEFORE the backfill — setDelivery absorbs it into one row", async () => {
    await withLog(async (log) => {
      // 1. the agent's outbound send — dispatch is posting, no external_id yet
      await log.publish(msg("01", "gh:a/w#1", "on it"));
      // 2. the webhook wins the race: our own comment echoes in FIRST (a new row — it wakes)
      await log.publish(keyed("02", "gh:555", "on it"));
      assertEquals((await log.read()).length, 2); // the race really happened
      // 3. the late backfill reconciles: absorb the echo row into ours, converge to ONE row
      await log.setDelivery("01", {
        external_id: "gh:555",
        status: { dispatched_at: "2026-07-24T00:00:00Z" },
      });
      const all = await log.read();
      assertEquals(all.map((e) => e.id), ["01"]); // the echo row is gone
      assertEquals(all[0].envelope.external_id, "gh:555");
      // the already-fired wake now finds a quiescent window — nothing owed, no self-reply (§2)
    });
  });

  /* ── subscribe ──────────────────────────────────────────────────────── */

  Deno.test("subscribe delivers events published after subscribe (live)", async () => {
    await withLog(async (log) => {
      const pending = take(log, 2);
      await new Promise((r) => setTimeout(r, 50)); // let the subscription settle
      await log.publish(msg("01", "c1", "a"));
      await log.publish(msg("02", "c1", "b"));
      assertEquals((await pending).map((e) => e.id), ["01", "02"]);
    });
  });

  Deno.test("subscribe: a listener that throws on a row is heard, and gets every later row", async () => {
    await withLog(async (log) => {
      const said: string[] = [];
      const error = console.error;
      console.error = (...args: unknown[]) => void said.push(args.map(String).join(" "));
      const got: string[] = [];
      const off = log.subscribe((e) => {
        if (e.id === "01") throw new Error("cannot take this one");
        got.push(e.id);
      }, { from: "" });
      try {
        await log.publish([msg("01", "c1", "a"), msg("02", "c1", "b")]);
        await new Promise((r) => setTimeout(r, 400)); // past a poll
        await log.publish(msg("03", "c1", "c"));
        await new Promise((r) => setTimeout(r, 400));
      } finally {
        off();
        console.error = error;
      }
      assertEquals(got, ["02", "03"]);
      assertEquals(said, ["[log] a subscriber failed on event 01: Error: cannot take this one"]);
    });
  });

  Deno.test("subscribe reads the store, not writer memory (cross-process path)", async () => {
    const store = await s.fresh();
    try {
      const writer = await store.open();
      const consumer = await store.open(); // a *different* handle, as another process would
      const pending = take(consumer, 1);
      await new Promise((r) => setTimeout(r, 50));
      await writer.publish(msg("01", "c1", "x"));
      assertEquals((await pending).map((e) => e.id), ["01"]);
      await Promise.all([writer.close(), consumer.close()]);
    } finally {
      await store.drop();
    }
  });

  Deno.test("subscribe filter narrows the stream", async () => {
    await withLog(async (log) => {
      const got: Event[] = [];
      const off = log.subscribe((e) => got.push(e), {
        filter: (e) => e.envelope.conversation.address === "c2",
      });
      await new Promise((r) => setTimeout(r, 50));
      await log.publish(msg("01", "c1", "a"));
      await log.publish(msg("02", "c2", "b"));
      await new Promise((r) => setTimeout(r, 300));
      off();
      assertEquals(got.map((e) => e.id), ["02"]);
    });
  });

  Deno.test("subscribe: the cursor passes the rows the law hides, so one seen later is not replayed", async () => {
    await withLog(async (log) => {
      await cast(log);
      const got: Event[] = [];
      const off = log.subscribe((e) => got.push(e), {
        law: {
          sql: `EXISTS (SELECT 1 FROM memberships m
            WHERE m.conversation_address = events.conversation_address
              AND m.agent_id = $law_agent)`,
          params: { law_agent: "matias" },
        },
      });
      await new Promise((r) => setTimeout(r, 50));
      await log.publish(msg("01", "c1", "before the agent is in the room"));
      await new Promise((r) => setTimeout(r, 400)); // past a poll: the row was looked at
      await log.upsertMemberships([
        { service: "local", connection: "default", conversation: "c1", agentId: "matias" },
      ]);
      await log.publish(msg("02", "c1", "after"));
      await new Promise((r) => setTimeout(r, 400));
      off();
      assertEquals(got.map((e) => e.id), ["02"]);
    });
  });

  Deno.test("subscribe: a room that opens just after a line lands in it still delivers the line, once, while what landed since is hidden too", async () => {
    await withLog(async (log) => {
      await cast(log);
      const got: Event[] = [];
      const off = log.subscribe((e) => got.push(e), {
        law: {
          sql: `EXISTS (SELECT 1 FROM memberships m
            WHERE m.conversation_address = events.conversation_address
              AND m.agent_id = $law_agent)`,
          params: { law_agent: "matias" },
        },
      });
      await new Promise((r) => setTimeout(r, 50));
      // two processes minting in one millisecond may land out of id order
      const mint = createIdGen(() => at);
      const at = Date.now();
      const [under, over] = [mint(), mint()];
      const say = (id: string, conversation: string) =>
        log.publish({ ...msg("01", conversation, id), id });
      await say(over, "c1");
      await new Promise((r) => setTimeout(r, 400)); // past a poll: the row was looked at
      await say(under, "c1");
      const later = await say(newId(), "c2");
      await new Promise((r) => setTimeout(r, 400));
      await log.upsertMemberships([
        { service: "local", connection: "default", conversation: "c1", agentId: "matias" },
      ]);
      await new Promise((r) => setTimeout(r, 700)); // two polls
      off();
      assert(later!.id > over);
      assertEquals(got.map((e) => e.id), [under, over]);
    });
  });

  Deno.test("subscribe: a line whose room opens just after it is delivered once, though a later line was delivered first", async () => {
    await withLog(async (log) => {
      await cast(log);
      const enter = (conversation: string) =>
        log.upsertMemberships([
          { service: "local", connection: "default", conversation, agentId: "matias" },
        ]);
      await enter("c2");
      const got: Event[] = [];
      const off = log.subscribe((e) => got.push(e), {
        law: {
          sql: `EXISTS (SELECT 1 FROM memberships m
            WHERE m.conversation_address = events.conversation_address
              AND m.agent_id = $law_agent)`,
          params: { law_agent: "matias" },
        },
      });
      const say = (conversation: string) => {
        const id = newId();
        return log.publish({ ...msg("01", conversation, id), id });
      };
      const hidden = await say("c1");
      const seen = await say("c2");
      await new Promise((r) => setTimeout(r, 400)); // past a poll
      assertEquals(got.map((e) => e.id), [seen!.id]);
      await enter("c1");
      await new Promise((r) => setTimeout(r, 700)); // two polls
      off();
      assertEquals(got.map((e) => e.id), [seen!.id, hidden!.id]);
    });
  });

  Deno.test("subscribe: of two rows minted in one millisecond, the lower id that lands second is delivered, once", async () => {
    await withLog(async (log) => {
      const got: Event[] = [];
      const off = log.subscribe((e) => got.push(e));
      const at = Date.now();
      const mint = createIdGen(() => at);
      const [under, over] = [mint(), mint()];
      await log.publish({ ...msg("01", "c1", "second"), id: over });
      await new Promise((r) => setTimeout(r, 400)); // past a poll: it was delivered
      await log.publish({ ...msg("02", "c1", "first"), id: under });
      await new Promise((r) => setTimeout(r, 700)); // two polls
      off();
      assertEquals(got.map((e) => e.id), [over, under]);
    });
  });

  Deno.test("subscribe `from` replays the backlog after a known id (id is the cursor)", async () => {
    await withLog(async (log) => {
      await log.publish(msg("01", "c1", "a"));
      await log.publish(msg("02", "c1", "b"));
      await log.publish(msg("03", "c1", "c"));
      const got = await take(log, 2, "01"); // exclusive: expect 02, 03
      assertEquals(got.map((e) => e.id), ["02", "03"]);
    });
  });

  Deno.test("unsubscribe stops delivery and leaks no poll", async () => {
    await withLog(async (log) => {
      const got: Event[] = [];
      const off = log.subscribe((e) => got.push(e));
      await new Promise((r) => setTimeout(r, 50));
      off();
      await log.publish(msg("01", "c1", "a"));
      await new Promise((r) => setTimeout(r, 300));
      assertEquals(got.length, 0);
    });
  });

  Deno.test("conversation.kind round-trips (direct | group | channel — ingest-stamped, §3)", async () => {
    await withLog(async (log) => {
      const e = msg("01", "C123", "in a channel");
      e.envelope.conversation.kind = "channel";
      await log.publish(e);
      const [back] = await log.read();
      assertEquals(back.envelope.conversation.kind, "channel");
      const plain = (await log.publish(msg("02", "c2", "no kind")))!;
      assertEquals(plain.envelope.conversation.kind, undefined);
      const [, p] = await log.read();
      assertEquals(p.envelope.conversation.kind, undefined);
    });
  });

  Deno.test("the publish gate: only a registered, live connection may log (§4); local is exempt", async () => {
    await withLog(async (log) => {
      const slack = msg("01", "C1", "hola");
      slack.envelope.service = "slack";
      slack.envelope.connection_address = "T1:U7";

      // unregistered ⇒ refused before anything lands
      await assertRejects(() => log.publish(slack), Error, "connection not registered");
      assertEquals((await log.read()).length, 0);

      await cast(log);
      await log.upsertConnections([{ service: "slack", address: "T1:U7", agentId: "matias" }]);
      await log.publish(slack); // the grant opens the log

      // a soft-deleted grant closes it again — and a re-grant reopens
      await log.deleteConnections([{ service: "slack", address: "T1:U7" }]);
      const more = msg("02", "C1", "sigo acá");
      more.envelope.service = "slack";
      more.envelope.connection_address = "T1:U7";
      await assertRejects(() => log.publish(more), Error, "connection not registered");
      await log.upsertConnections([{ service: "slack", address: "T1:U7" }]);
      await log.publish(more);

      await log.publish(msg("03", "mind@m", "local needs no grant")); // the exempt service
      assertEquals((await log.read()).length, 3);
    });
  });

  Deno.test("the publish gate: a self-only account takes a line in its chat with itself alone (§4)", async () => {
    await withLog(async (log) => {
      await cast(log);
      await log.putAgents([{ agentId: "ventas", mind: "mind@ventas", principals: ["ana"] }]);
      await log.upsertConnections([
        {
          service: "telegram",
          address: "700",
          agentId: "matias",
          extra: { mirrors: { self: "700" }, self_only: true },
        },
        {
          service: "telegram",
          address: "710",
          agentId: "ventas",
          // ana's DM is a surface of ventas's mind, and still not the account's self chat
          extra: { mirrors: { self: "710", dms: { ana: "901" } }, self_only: true },
        },
        {
          service: "whatsapp",
          address: "549115550001",
          agentId: "matias",
          extra: { self_only: true },
        },
      ]);
      const on = (service: Service, account: string, id: string, chat: string) => {
        const d = msg(id, chat, "hola");
        d.envelope.service = service;
        d.envelope.connection_address = account;
        return d;
      };

      await log.publish(on("telegram", "700", "01", "700")); // Saved Messages
      await log.publish(on("telegram", "700", "02", "connect")); // the door's grant note
      await log.publish(on("whatsapp", "549115550001", "03", "549115550001")); // the self-chat
      await assertRejects(
        () => log.publish(on("telegram", "700", "04", "555")),
        Error,
        "telegram:700 is connected to steer from alone: nobody steers from 555",
      );
      await assertRejects(
        () => log.publish(on("telegram", "710", "08", "901")),
        Error,
        "nobody steers from 901",
      );
      // a batch with one line off the self chat lands none of it
      await assertRejects(
        () =>
          log.publish([
            on("whatsapp", "549115550001", "05", "549115550001"),
            on("whatsapp", "549115550001", "06", "120363@g.us"),
          ]),
        Error,
        "is connected to steer from alone",
      );
      assertEquals((await log.read()).map((e) => e.id), ["01", "02", "03"]);

      // a patch stamps a row already in, wherever it is addressed
      const read = {
        ts: "2026-07-16T00:01:00Z",
        type: "message",
        envelope: {
          service: "telegram",
          connection_address: "700",
          conversation: { address: "" },
          external_id: "telegram:700.9",
        },
        status: { state: "read" },
      } as unknown as Draft;
      assertEquals(await log.publish(read), null);

      // a sign-in without the mark gives the agent the whole account
      await log.upsertConnections([{
        service: "telegram",
        address: "700",
        extra: { self_only: null },
      }]);
      await log.publish(on("telegram", "700", "07", "555"));
      assertEquals((await log.read()).length, 4);
    });
  });

  Deno.test("the publish gate: a shared account in `self` takes its members' mirrored DMs and the grant note (§4)", async () => {
    await withLog(async (log) => {
      await cast(log);
      await log.upsertConnections([
        {
          service: "telegram",
          address: "800",
          credentialKey: "telegram:800",
          extra: { mirrors: { dms: { ana: "901" } }, self_only: true, unmirrored: false },
        },
        // ana's own account, where the same chat goes by the number's address
        { service: "telegram", address: "901", agentId: "ana", extra: { self_only: true } },
      ]);
      const on = (account: string, id: string, chat: string) => {
        const d = msg(id, chat, "hola");
        d.envelope.service = "telegram";
        d.envelope.connection_address = account;
        return d;
      };
      await log.publish([on("800", "01", "connect"), on("800", "02", "901")]);
      for (const d of [on("800", "03", "555"), on("800", "04", "-1"), on("901", "05", "800")]) {
        await assertRejects(() => log.publish(d), Error, "is connected to steer from alone");
      }
      assertEquals((await log.read()).map((e) => e.id), ["01", "02"]);
    });
  });

  Deno.test("the gate marks what lands on a mirror, whoever says it, and an edit keeps the mark (§4)", async () => {
    await withLog(async (log) => {
      await cast(log);
      await log.upsertConnections([
        {
          service: "slack",
          address: "T1",
          credentialKey: "slack:T1:org",
          extra: { mirrors: { dms: { ana: "D1" }, rooms: { ventas: "C9" } } },
        },
        { service: "slack", address: "T1:UBOT" },
        { service: "whatsapp", address: "549115550001", agentId: "matias" },
      ]);
      const on = (service: Service, account: string, id: string, chat: string) => {
        const d = msg(id, chat, "hola");
        d.envelope.service = service;
        d.envelope.connection_address = account;
        d.envelope.external_id = `x:${id}`;
        return d;
      };
      const marked = async () =>
        (await log.read()).filter((e) => e.extra?.surface !== undefined).map((e) => e.id);
      await log.publish([
        on("slack", "T1", "01", "D1"),
        on("slack", "T1:UBOT", "02", "C9"), // a sibling of the account the room is kept on
        on("slack", "T1", "03", "C1"),
        on("whatsapp", "549115550001", "04", "549115550001"),
        on("whatsapp", "549115550001", "05", "549115550002"),
        on("whatsapp", "549115550001", "06", "connect"),
      ]);
      assertEquals(await marked(), ["01", "02", "04"]);
      const copy = on("slack", "T1", "07", "D1"); // the mirror's own line, out through the queue
      copy.envelope.status = "queued";
      await log.publish(copy);
      assertEquals(await marked(), ["01", "02", "04", "07"]);

      // the mirror ends: what landed keeps its mark under an edit, and what lands takes none
      await log.upsertConnections([{
        service: "slack",
        address: "T1",
        extra: { mirrors: { dms: null } },
      }]);
      const edit = on("slack", "T1", "01b", "D1");
      edit.envelope.external_id = "x:01";
      edit.extra = { edited: true };
      await log.publish([edit, on("slack", "T1", "08", "D1")]);
      assertEquals((await log.read())[0].extra, { surface: true, edited: true });
      assertEquals(await marked(), ["01", "02", "04", "07"]);
    });
  });

  Deno.test("events.extra: wire sidecar round-trips and MERGES on the external-id upsert (§3)", async () => {
    await withLog(async (log) => {
      const e = msg("01", "C1", "hola");
      e.envelope.external_id = "x:1";
      e.extra = { slack: { subtype: "me_message" }, raw: "hola" };
      await log.publish(e);

      const edit = msg("01b", "C1", "hola (edited)");
      edit.envelope.external_id = "x:1";
      edit.extra = { slack: { authorizations: ["U7"] }, edited: true };
      await log.publish(edit); // same merge key ⇒ same row, extra json_patched

      const [back] = await log.read();
      assertEquals(back.extra, {
        slack: { subtype: "me_message", authorizations: ["U7"] },
        raw: "hola",
        edited: true,
      });
    });
  });

  Deno.test("read({silenced:false}) drops silenced rows — and spends the LIMIT on news", async () => {
    await withLog(async (log) => {
      // an import, a muted chat's message, an archived chat's — then the one live message
      for (let i = 0; i < 5; i++) {
        const e = msg(`h${i}`, "C1", `history ${i}`);
        e.extra = { backfill: true, whatsapp: { re: "x" } }; // beside the sidecar, not in it
        await log.publish(e);
      }
      const mutedRow = msg("m1", "C2", "muted noise");
      mutedRow.extra = { muted: true };
      await log.publish(mutedRow);
      const archivedRow = msg("a1", "C3", "archived noise");
      archivedRow.extra = { archived: true };
      await log.publish(archivedRow);
      await log.publish(msg("live", "C1", "the news"));

      const all = await log.read();
      assertEquals(all.length, 8); // search still sees everything — silenced rows are its point

      const news = await log.read({ silenced: false });
      assertEquals(news.map((e) => (e as MessageEvent).parts[0]), [{
        type: "text",
        kind: "text",
        text: "the news",
      }]);

      // the point of doing it in SQL: a window of 3 fills with 3 LIVE rows, not 3 dropped ones
      for (let i = 0; i < 3; i++) await log.publish(msg(`n${i}`, "C1", `news ${i}`));
      const window = await log.read({ silenced: false, limit: 3 });
      assertEquals(window.length, 3);
      assertEquals(
        window.every((e) => e.extra === undefined || e.extra.backfill === undefined),
        true,
      );
    });
  });

  Deno.test("read: a muted or crowded room's line for the account is news; hushed reads the rest", async () => {
    await withLog(async (log) => {
      const marked = async (ext: string, extra: Record<string, unknown>) => {
        const e = msg(ext, "C9", ext);
        e.extra = extra;
        await log.publish(e);
      };
      await marked("muted", { muted: true });
      await marked("crowded", { crowded: true });
      await marked("muted-for-us", { muted: true, addressed: true });
      await marked("crowded-for-us", { crowded: true, addressed: true });
      await marked("archived-for-us", { archived: true, addressed: true });
      await marked("history-for-us", { backfill: true, addressed: true });
      await marked("live", {});
      const text = (rows: Event[]) =>
        rows.map((e) => ((e as MessageEvent).parts[0] as { text: string }).text).sort();
      assertEquals(text(await log.read({ silenced: false })), [
        "crowded-for-us",
        "live",
        "muted-for-us",
      ]);
      assertEquals(text(await log.read({ hushed: true })), ["crowded", "muted"]);
    });
  });

  Deno.test("read({broadcasts}) splits a broadcast from a room sharing its address", async () => {
    await withLog(async (log) => {
      // a calendar wears its account's email, and a mail thread may be filed there too
      const event = msg("cal1", "ana@x.com", "standup");
      event.envelope.conversation.kind = "broadcast";
      await log.publish(event);
      await log.publish(msg("mail1", "ana@x.com", "hola"));
      await log.publish(msg("local1", "L1", "sin kind"));
      assertEquals((await log.read({ conversation: "ana@x.com" })).length, 2);
      const rooms = await log.read({ broadcasts: false });
      assertEquals(
        rooms.map((e) => (e as MessageEvent).parts[0]).map((p) => p.type === "text" && p.text)
          .sort(),
        ["hola", "sin kind"],
      );
      const casts = await log.read({ conversation: "ana@x.com", broadcasts: true });
      assertEquals(casts.map((e) => e.envelope.conversation.kind), ["broadcast"]);
    });
  });

  Deno.test("identity FILLS, never overwrites (§3): first non-empty writer wins", async () => {
    await withLog(async (log) => {
      // the agent's send: authored, senderless (the account speaks through us)
      const sent = keyed("01", "x1", "hola");
      sent.agent = { id: "a1", session_id: "s1" };
      await log.publish(sent);
      // the platform echo: peer-shaped (sender = the account), same external id
      const echo = keyed("02", "x1", "hola");
      echo.envelope.sender = { address: "5491", name: "matias" };
      await log.publish(echo);
      const [row] = await log.read();
      assertEquals(row.agent?.id, "a1"); // authorship survives the echo — the Instagram lesson
      assertEquals(row.envelope.sender?.address, "5491"); // …and the blank got filled
    });
  });

  Deno.test("a PARTLESS draft is merge-only: no referent ⇒ NOTHING stored (§3)", async () => {
    await withLog(async (log) => {
      const stamp = (key: string): Draft => ({
        ts: "2026-08-17T00:00:00Z",
        type: "message",
        envelope: {
          service: "local",
          connection_address: "org",
          conversation: { address: "" },
          external_id: key,
        },
        status: { deleted_at: "2026-08-17T00:00:00Z" },
      } as unknown as Draft);
      // the referent doesn't exist: nothing lands — no message-shaped ghost
      assertEquals(await log.publish(stamp("x9")), null);
      assertEquals((await log.read()).length, 0);
      // the referent exists: the stamp merges into it
      await log.publish(keyed("01", "x9", "original"));
      const merged = await log.publish(stamp("x9"));
      assertEquals(merged !== null, true);
      const [row] = await log.read();
      assertEquals((await log.read()).length, 1);
      assertEquals(row.status?.deleted_at, "2026-08-17T00:00:00Z");
      assertEquals((row as MessageEvent).parts.length, 1); // the content survived the stamp
    });
  });

  /* ── the read path's cost ───────────────────────────────────────────────── */

  Deno.test("read: a filter with a limit stops at the limit — the table is not walked", async () => {
    await withLog(async (log) => {
      for (let i = 1; i <= 40; i++) {
        await log.publish(msg(String(i).padStart(2, "0"), "c1", `m${i}`));
      }
      let seen = 0;
      const out = await log.read({
        limit: 5,
        filter: () => {
          seen++;
          return true;
        },
      });
      assertEquals(out.length, 5);
      assertEquals(seen, 5);
      // and the window is the most recent five, in append order
      assertEquals(out.map((e) => e.parts[0].type === "text" && e.parts[0].text), [
        "m36",
        "m37",
        "m38",
        "m39",
        "m40",
      ]);
    });
  });

  Deno.test("read: externalId is an exact match on the wire id", async () => {
    const store = await s.fresh();
    const log = await store.open();
    try {
      await log.upsertConnections([{ service: "slack", address: "T1" }]);
      const draft = (ext: string) => ({
        ts: new Date().toISOString(),
        type: "message" as const,
        envelope: {
          service: "slack" as const,
          connection_address: "T1",
          conversation: { address: "C1" },
          external_id: ext,
        },
        parts: [{ type: "text" as const, kind: "text" as const, text: ext }],
      });
      await log.publish(draft("slack:T1:C1:1.0"));
      await log.publish(draft("slack:T1:C1:1.01"));
      const rows = await log.read({ externalId: "slack:T1:C1:1.0" });
      assertEquals(rows.map((r) => r.envelope.external_id), ["slack:T1:C1:1.0"]);
    } finally {
      await log.close();
      await store.drop();
    }
  });

  Deno.test("read({handle}) finds a row by its id's tail, and a handle is no pattern", async () => {
    await withLog(async (log) => {
      const a = (await log.publish(msg("01", "C1", "uno")))!;
      await log.publish(msg("02", "C1", "dos"));
      const handle = a.id.replaceAll("-", "").slice(-6);
      assertEquals((await log.read({ handle })).map((r) => r.id), [a.id]);
      assertEquals(await log.read({ handle: "%" }), []);
      assertEquals(await log.read({ handle: "_" }), []);
    });
  });

  /* ── the update stream ──────────────────────────────────────────────── */

  Deno.test("subscribe({updates}) delivers a row as its lifecycle moves; the plain stream never sees a move", async () => {
    await withLog(async (log) => {
      await log.publish(msg("01", "mind@m", "on it"));
      const moves: Event[] = [];
      const appends: Event[] = [];
      const offMoves = log.subscribe((e) => moves.push(e), { updates: true });
      const offAppends = log.subscribe((e) => appends.push(e));
      await new Promise((r) => setTimeout(r, 50));
      await log.setDelivery("01", {
        status: { state: "dispatched", dispatched_at: "2026-07-24T00:00:00Z" },
      });
      await new Promise((r) => setTimeout(r, 400));
      offMoves();
      offAppends();
      assertEquals(moves.map((e) => [e.id, e.envelope.status]), [["01", "dispatched"]]);
      assertEquals(moves[0].status?.dispatched_at, "2026-07-24T00:00:00Z");
      assertEquals(appends.length, 0);
    });
  });

  Deno.test("an append reaches an updates subscriber ONCE — a fresh row is the append stream's alone", async () => {
    await withLog(async (log) => {
      const got: Event[] = [];
      const off = log.subscribe((e) => got.push(e), { updates: true });
      await log.publish(msg("01", "mind@m", "hola"));
      await new Promise((r) => setTimeout(r, 400));
      off();
      assertEquals(got.map((e) => e.id), ["01"]);
    });
  });

  Deno.test("the update stream starts live whatever `from` says: a move before subscribing is not replayed", async () => {
    await withLog(async (log) => {
      await log.publish(msg("01", "mind@m", "hola"));
      await log.setDelivery("01", { status: { state: "dispatched", dispatched_at: "x" } });
      const got: Event[] = [];
      const off = log.subscribe((e) => got.push(e), { updates: true, from: "" });
      await new Promise((r) => setTimeout(r, 400));
      off();
      assertEquals(got.map((e) => e.id), ["01"]); // the backlog replay — the move itself, not again
    });
  });

  Deno.test("the filter sees the row as it stands after the move", async () => {
    await withLog(async (log) => {
      await log.publish(msg("01", "mind@m", "hola"));
      const got: Event[] = [];
      const off = log.subscribe((e) => got.push(e), {
        updates: true,
        filter: (e) => e.envelope.status === "queued",
      });
      await new Promise((r) => setTimeout(r, 50));
      await log.setDelivery("01", { status: { state: "dispatched", dispatched_at: "x" } });
      await new Promise((r) => setTimeout(r, 10)); // two moves, two moments
      await log.setDelivery("01", { status: { state: "queued", queued_at: "y" } });
      await new Promise((r) => setTimeout(r, 400));
      off();
      assertEquals(got.map((e) => e.envelope.status), ["queued"]);
    });
  });

  Deno.test("an agent's message bound for a wire is born queued; the mind's local traffic and the world's rows are not", async () => {
    await withLog(async (log) => {
      await cast(log);
      await log.upsertConnections([{ service: "slack", address: "T1", agentId: "ana" }]);
      const wire = (over: Partial<MessageEvent>): Draft<MessageEvent> => ({
        ts: "2026-07-16T00:00:00Z",
        type: "message",
        envelope: { service: "slack", connection_address: "T1", conversation: { address: "C1" } },
        parts: [{ type: "text", kind: "text", text: "hola" }],
        ...over,
      });
      const ours = (await log.publish(wire({ agent: { id: "ana", session_id: "mind" } })))!;
      assertEquals(ours.envelope.status, "queued"); // the caller's copy says so too
      assertEquals(typeof ours.status?.queued_at, "string");
      const theirs = (await log.publish(
        wire({ envelope: { ...wire({}).envelope, external_id: "slack:T1:C1:1.0" } }),
      ))!;
      const local = (await log.publish({
        ...msg("07", "conv", "thinking aloud"),
        agent: { id: "ana", session_id: "mind" },
      }))!;
      const rows = await log.read();
      const state = (id: string) => rows.find((e) => e.id === id)!.envelope.status;
      assertEquals(state(ours.id), "queued");
      assertEquals(state(theirs.id), undefined);
      assertEquals(state(local.id), undefined);
      // the opening read a dispatcher makes: its service's standing offers, nothing else
      const standing = await log.read({ service: "slack", types: ["message"], state: "queued" });
      assertEquals(standing.map((e) => e.id), [ours.id]);
    });
  });

  Deno.test("a backfill fills a row it meets, never overwrites it: the live row is the richer one", async () => {
    await withLog(async (log) => {
      // received live: the bridge landed the bytes first, so the part names them
      const live = keyed("01", "whatsapp:wmw.1.2.3.ABC", "");
      live.parts = [{
        type: "file",
        kind: "image",
        file: { mime_type: "image/jpeg", uri: "internal://media/x" },
      }];
      live.extra = { muted: true };
      await log.publish(live);
      // a re-pair's history sync re-sends it: no uri (old bytes are gone from the CDN), and the
      // import mark that would silence it retroactively
      const sync = keyed("02", "whatsapp:wmw.1.2.3.ABC", "");
      // (the ingest passes the wire's `uri` through as it comes, and history's is absent)
      sync.parts = [{
        type: "file",
        kind: "image",
        file: { mime_type: "image/jpeg" },
      }] as unknown as MessageEvent["parts"];
      sync.extra = { backfill: true };
      await log.publish(sync);
      const [row] = (await log.read()) as MessageEvent[];
      assertEquals((row.parts[0] as { file: { uri?: string } }).file.uri, "internal://media/x");
      assertEquals(row.extra, { muted: true }); // a row received live was never history: no mark
      // and on a row nobody had: the backfill IS the row, mark included
      const fresh = keyed("03", "whatsapp:wmw.1.2.3.OLD", "from before the pairing");
      fresh.extra = { backfill: true };
      await log.publish(fresh);
      const old = (await log.read()).find((e) => e.id === "03")!;
      assertEquals(old.extra, { backfill: true });
    });
  });

  /* ── spend ──────────────────────────────────────────────────────────── */

  Deno.test("spend reads back what meter wrote: by agent, by the turns named, the most recent N", async () => {
    await withLog(async (log) => {
      const row = (n: number, agent: string, turn: string) => ({
        created_at: `2026-07-16T00:00:0${n}Z`,
        agent_id: agent,
        turn_id: turn,
        kind: "think" as const,
        model: "m",
        input_tokens: 100 * n,
        output_tokens: n,
        ...(n % 2 ? { cache_read_tokens: 10 * n } : {}),
      });
      await log.meter(row(1, "ana", "t1"));
      await log.meter(row(2, "bo", "t2"));
      await log.meter(row(3, "ana", "t3"));
      await log.meter({ ...row(4, "ana", "t4"), kind: "checkpoint" });
      assertEquals((await log.spend()).length, 4);
      assertEquals((await log.spend({ agentId: "ana" })).map((r) => r.turn_id), ["t1", "t3", "t4"]);
      // a turn's cost is the rows its steps name
      const named = await log.spend({ agentId: "ana", turns: ["t1", "t4", "t2"] });
      assertEquals(named.map((r) => r.turn_id), ["t1", "t4"]);
      assertEquals(named[0], row(1, "ana", "t1")); // an absent field reads back absent
      assertEquals(named[1].kind, "checkpoint");
      assertEquals((await log.spend({ agentId: "ana", limit: 2 })).map((r) => r.turn_id), [
        "t3",
        "t4",
      ]);
      assertEquals(await log.spend({ turns: [] }), []);
      // a window is strict on both ends, on the time the call was metered
      const inside = await log.spend({
        after: "2026-07-16T00:00:01Z",
        before: "2026-07-16T00:00:04Z",
      });
      assertEquals(inside.map((r) => r.turn_id), ["t2", "t3"]);
    });
  });

  /* ── egress ─────────────────────────────────────────────────────────── */

  Deno.test("requests reads back what egress wrote: by agent, in a window, the most recent N", async () => {
    await withLog(async (log) => {
      const row = (n: number, agent?: string) => ({
        created_at: `2026-07-16T00:00:0${n}Z`,
        ...(agent ? { agent_id: agent } : {}),
        method: n % 2 ? "GET" : "PUT",
        host: "api.example.com",
        path: `/things/${n}`,
        status: n === 3 ? 404 : 200,
        swapped: agent !== undefined,
      });
      for (const r of [row(1, "ana"), row(2, "bo"), row(3, "ana"), row(4)]) await log.egress(r);
      assertEquals((await log.requests()).length, 4);
      assertEquals(await log.requests({ agentId: "ana" }), [row(1, "ana"), row(3, "ana")]);
      assertEquals((await log.requests({ limit: 2 })).map((r) => r.path), [
        "/things/3",
        "/things/4",
      ]);
      const inside = await log.requests({
        after: "2026-07-16T00:00:01Z",
        before: "2026-07-16T00:00:04Z",
      });
      assertEquals(inside.map((r) => r.path), ["/things/2", "/things/3"]);
      assertEquals(inside[1].status, 404);
      assertEquals((await log.requests())[3], row(4)); // no agent reads back absent
    });
  });

  Deno.test("a request or a call the store cannot write down fails its promise and is never thrown at the caller", async () => {
    const store = await s.fresh();
    try {
      const log = await store.open();
      await log.close();
      const created_at = "2026-07-16T00:00:01Z";
      const request = { method: "GET", host: "api.example.com", path: "/", status: 200 };
      const writes = [
        () => log.egress({ created_at, ...request, swapped: false }),
        () => log.meter({ created_at, model: "m", input_tokens: 1, output_tokens: 1 }),
      ];
      for (const write of writes) {
        const said = write(); // as the proxy and the meter do: nobody awaits it
        await assertRejects(() => said);
      }
    } finally {
      await store.drop();
    }
  });
}
