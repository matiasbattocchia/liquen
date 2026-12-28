import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import type { Storage } from "../../store/storage.ts";
import { fileStorage } from "../../store/storage.ts";
import { createFiles, FILE_WAIT_MS } from "./files.ts";
import { CAN, each, fakeBridge, refusal, type Route } from "./testing.ts";
import type { BridgeBatch, BridgeFile } from "./wire.ts";

const SESSION = "700100@acme";
const AT = `GET /sessions/${SESSION}/media/m1`;
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 1]);
const bytes = () => new Response(JPEG);

const photo = (over: Partial<BridgeBatch> = {}): BridgeBatch => ({
  organization_address: "700100",
  messages: [{
    external_id: "1",
    conversation_address: "700200",
    timestamp: "2026-12-27T12:00:00Z",
    content: {
      type: "file",
      kind: "image",
      text: "la foto",
      file: { mime_type: "image/jpeg", uri: "media/m1", name: "a.jpg", size: 4 },
    },
  }],
  ...over,
});

/** The files of a bridge that answers `route` for the one there is. */
async function withFiles(
  route: Route,
  body: (at: {
    land: (batch: BridgeBatch) => Promise<BridgeBatch>;
    asked: () => number;
    storage: Storage;
    dropped: unknown[];
    later: (ms: number) => void;
  }) => Promise<void>,
  can = CAN,
) {
  const dir = await Deno.makeTempDir();
  try {
    const { bridge, calls } = fakeBridge({ [AT]: route, "GET /capabilities": can });
    const storage = fileStorage(dir);
    const dropped: unknown[] = [];
    let at = 0;
    const files = createFiles({
      bridge: () => Promise.resolve(bridge),
      storage,
      onError: (err) => void dropped.push(err),
      now: () => at,
    });
    await body({
      land: (batch) => files(SESSION, batch),
      asked: () => calls.length,
      storage,
      dropped,
      later: (ms) => void (at += ms),
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const contentOf = (b: BridgeBatch) => b.messages![0].content;

Deno.test("files: a live batch's are kept in the store and named there; the item handed over again asks for nothing", async () => {
  await withFiles(bytes, async ({ land, asked, storage }) => {
    const { file, ...rest } = contentOf(await land(photo()));
    assertEquals(rest, { type: "file", kind: "image", text: "la foto" });
    const { uri, ...said } = file as BridgeFile;
    assertEquals(said, { mime_type: "image/jpeg", name: "a.jpg", size: 4 });
    assertEquals([...(await storage.get(uri!.slice("storage://".length)))!], [...JPEG]);
    assertEquals(contentOf(await land(photo())).file?.uri, uri);
    assertEquals(asked(), 1);
  });
});

Deno.test("files: one the bridge refuses is a placeholder that says what it was, at once", async () => {
  await withFiles(refusal(413, "too_large", "over the limit"), async ({ land, dropped }) => {
    assertEquals<unknown>(contentOf(await land(photo())), {
      type: "data",
      kind: "media_placeholder",
      text: "la foto",
      file: { mime_type: "image/jpeg", name: "a.jpg", size: 4 },
    });
    assertStringIncludes(String(dropped[0]), "a.jpg is not to be had: over the limit");
  });
});

Deno.test("files: one that does not come yet holds its batch, each try asking again, until it has failed for too long", async () => {
  const away = refusal(503, "not_connected", "the line is down");
  await withFiles(() => away.clone(), async ({ land, asked, dropped, later }) => {
    await assertRejects(() => land(photo()), Error, "the line is down");
    later(FILE_WAIT_MS - 1);
    await assertRejects(() => land(photo()), Error, "the line is down");
    assertEquals([asked(), dropped.length], [2, 0]);
    later(1);
    assertEquals(contentOf(await land(photo())).kind, "media_placeholder");
    assertStringIncludes(String(dropped[0]), "a.jpg never came");
  });
  // a rate limit is no refusal
  const flood = refusal(429, "rate_limited", "wait", { retry_after: 30 });
  await withFiles(each(flood, bytes), async ({ land }) => {
    await assertRejects(() => land(photo()), Error, "wait");
    assertEquals(contentOf(await land(photo())).type, "file");
  });
});

Deno.test("files: the one an edit put in the message's place is brought as a message's is, or says what it was", async () => {
  const edited = (over: Partial<BridgeBatch> = {}): BridgeBatch => ({
    organization_address: "700100",
    edits: [{
      original_message_id: "1",
      conversation_address: "700200",
      timestamp: "2026-12-27T12:01:00Z",
      text: "la otra foto",
      file: contentOf(photo()).file,
    }],
    ...over,
  });
  const fileOf = (b: BridgeBatch) => b.edits![0].file!;
  await withFiles(bytes, async ({ land, storage }) => {
    const { uri, ...said } = fileOf(await land(edited()));
    assertEquals(said, { mime_type: "image/jpeg", name: "a.jpg", size: 4 });
    assertEquals([...(await storage.get(uri!.slice("storage://".length)))!], [...JPEG]);
    // the batch's messages come beside it as they do alone
    const both = await land(photo({ edits: edited().edits }));
    assertEquals([contentOf(both).file?.uri, fileOf(both).uri], [uri, uri]);
    const words = edited();
    delete words.edits![0].file;
    assertEquals(await land(words), words);
  });
  await withFiles(refusal(404, "gone"), async ({ land, dropped }) => {
    assertEquals(fileOf(await land(edited())), {
      mime_type: "image/jpeg",
      name: "a.jpg",
      size: 4,
    });
    assertStringIncludes(String(dropped[0]), "a.jpg is not to be had: gone");
  });
});

Deno.test("files: a bridge that hands over none is asked for none, and nothing is said of it", async () => {
  await withFiles(bytes, async ({ land, asked, dropped }) => {
    assertEquals(contentOf(await land(photo())).kind, "media_placeholder");
    assertEquals([asked(), dropped], [0, []]);
  }, { ...CAN, media: undefined });
});

Deno.test("files: a link stays as it came, and an address that is neither one nor the bridge's own names nothing", async () => {
  const at = (uri: string | undefined): BridgeBatch => {
    const said = photo();
    const { file } = contentOf(said);
    said.edits = [{
      original_message_id: "0",
      conversation_address: "700200",
      timestamp: "2026-12-27T12:01:00Z",
      text: "la otra",
      file: { ...file!, uri },
    }];
    file!.uri = uri;
    return said;
  };
  await withFiles(bytes, async ({ land, asked }) => {
    const link = at("https://example.org/a.jpg");
    assertEquals(await land(link), link);
    const was = { mime_type: "image/jpeg", name: "a.jpg", size: 4 };
    for (
      const uri of [
        "/etc/hostname",
        "file:///etc/hostname",
        "storage://of-another-line",
        "../media/m1",
        "",
        undefined,
      ]
    ) {
      const { messages, edits } = await land(at(uri));
      assertEquals([messages![0].content.kind, messages![0].content.file], [
        "media_placeholder",
        was,
      ]);
      assertEquals(edits![0].file, was);
    }
    assertEquals(asked(), 0);
  });
});

Deno.test("files: a history's are named and left on the platform; a batch with none asks for nothing", async () => {
  await withFiles(bytes, async ({ land, asked }) => {
    assertEquals(contentOf(await land(photo({ history: true }))).kind, "media_placeholder");
    const text = photo();
    text.messages![0].content = { type: "text", kind: "text", text: "hola" };
    assertEquals(await land(text), text);
    assertEquals((await land({ organization_address: "700100" })).messages, undefined);
    assertEquals(asked(), 0);
  });
});
