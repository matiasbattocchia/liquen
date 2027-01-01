import { assert, assertEquals, assertNotEquals, assertRejects } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { openLog } from "./log.ts";
import { filled, joined, type Params, split } from "./requests.ts";
import { uriOf } from "./storage.ts";
import { DAY, iso, request, requestsSuite, sent } from "./suite/requests.ts";
import { sqlite } from "./suite/mod.ts";

requestsSuite(sqlite);

/** `whole` taken apart and put back, and the blocks it came to. */
function through(whole: object, media?: Parameters<typeof split>[1]) {
  const s = split(whole, media);
  const hashes = [...s.blocks.keys()];
  const back = joined(
    s.body((h) => hashes.indexOf(h)),
    (n) => s.blocks.get(hashes[n])!,
  );
  return { back, blocks: [...s.blocks.values()], hash: s.hash };
}

const content = (...blocks: object[]) => ({ messages: [{ role: "user", content: blocks }] });
const text = (t: string) => ({ type: "text", text: t });
const mark = { cache_control: { type: "ephemeral", ttl: "1h" } };

Deno.test("split: a cache mark is the place's and not the block's, so a mark that moves adds no block", () => {
  const here = content({ ...text("a"), ...mark }, text("b"));
  const there = content(text("a"), { ...text("b"), ...mark });
  assertEquals(through(here).blocks, through(there).blocks);
  assertNotEquals(through(here).hash, through(there).hash);
  for (const whole of [here, there]) {
    assertEquals(JSON.stringify(through(whole).back), JSON.stringify(whole));
  }
});

Deno.test("split: a mark inside a mid-conversation block goes back inside it, and one that is not its block's last key stays where it is", () => {
  const notice = (last: object) => ({ type: "mid_conv_system", content: [text("x"), last] });
  const inner = content(text("a"), notice({ ...text("now"), ...mark }));
  assertEquals(JSON.stringify(through(inner).back), JSON.stringify(inner));
  assertEquals(through(inner).blocks, through(content(text("a"), notice(text("now")))).blocks);
  const first = content({ ...mark, ...text("a") });
  assertEquals(JSON.stringify(through(first).back), JSON.stringify(first));
});

Deno.test("split: content that is one string, and a body with none, go through as they are", () => {
  for (const whole of [{ messages: [{ role: "user", content: "hola" }] }, { model: "m" }]) {
    assertEquals(through(whole), { back: whole, blocks: [], hash: through(whole).hash });
  }
});

Deno.test("split: a stored picture is kept by its uri and filled from the store, one in a tool's result too; a local file's bytes stay", async () => {
  const uri = uriOf("media/plan.png");
  const media = new Map([
    [uri, { media_type: "image/png", data: "U1RPUkVE" }],
    ["file:///tmp/shot.png", { media_type: "image/png", data: "TE9DQUw=" }],
  ]);
  const image = (data: string) => ({
    type: "image",
    source: { type: "base64", media_type: "image/png", data },
  });
  const whole = content(
    { ...image("U1RPUkVE"), ...mark },
    { type: "tool_result", tool_use_id: "u1", content: [text("seen"), image("U1RPUkVE")] },
    image("TE9DQUw="),
  );
  const { back, blocks } = through(whole, media);
  assert(!blocks.join().includes("U1RPUkVE"));
  assert(blocks.join().includes("TE9DQUw="));
  const load = (u: string) => Promise.resolve(media.get(u) ?? null);
  assertEquals(
    JSON.stringify(await filled(back as unknown as Params, load)),
    JSON.stringify(whole),
  );
  await assertRejects(
    () => filled(back as unknown as Params, () => Promise.resolve(null)),
    Error,
    uri,
  );
});

Deno.test("requests: a turn of many steps costs the lines it added, not its window once per step; the retention leaves no block behind", async () => {
  const dir = await Deno.makeTempDir();
  const log = await openLog(dir);
  const db = new DatabaseSync(`${dir}/log.db`);
  const count = (table: string) =>
    (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  try {
    const STEPS = 60;
    const lines = ["the first line"];
    for (let i = 0; i < STEPS; i++) {
      await log.keepRequest(sent(request(lines), { turn_id: `t${i}` }));
      lines.push(`what step ${i} said`);
    }
    assertEquals(count("requests"), STEPS);
    assertEquals(count("blocks"), STEPS + 4); // a line a step, two of system, a tool, the anchor
    await log.expire(iso(Date.now() + 400 * DAY), 30, []);
    assertEquals([count("requests"), count("blocks")], [0, 0]);
  } finally {
    db.close();
    await log.close();
    await Deno.remove(dir, { recursive: true });
  }
});
