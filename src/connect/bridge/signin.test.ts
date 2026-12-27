import { assertEquals, assertRejects } from "@std/assert";
import { basename } from "node:path";
import { materialize, starterConfig } from "../../config.ts";
import { readConfig } from "../../org.ts";
import { declareConnection } from "../../roster.ts";
import { openStore } from "../../store/mod.ts";
import type { Json } from "../../types.ts";
import { serveIngest } from "../serve.ts";
import type { FlowCtx } from "../signin.ts";
import { SPEC as TELEGRAM } from "../telegram/config.ts";
import { KIND as TELEGRAM_KIND } from "../telegram/release.ts";
import { SPEC as WHATSAPP } from "../whatsapp/config.ts";
import { KIND as WHATSAPP_KIND } from "../whatsapp/release.ts";
import { doorway } from "./signin.ts";

const SERVICES = [[WHATSAPP_KIND, WHATSAPP], [TELEGRAM_KIND, TELEGRAM]] as const;

/** An org on disk, and main's hook: the declaration in the store, as main writes it. */
async function org() {
  const root = await Deno.makeTempDir();
  await Deno.writeTextFile(`${root}/config.yaml`, materialize(starterConfig()));
  const declared: [string, Record<string, Json> | undefined][] = [];
  const ctx = {
    root,
    creds: { get: () => Promise.resolve(null) },
    declare: async (service: string, knobs?: Record<string, Json>) => {
      declared.push([service, knobs]);
      const log = await (await openStore(root)).log();
      try {
        await declareConnection(log, service, { bridgeUrl: "http://bridge.example", ...knobs });
      } finally {
        await log.close();
      }
    },
  } as unknown as FlowCtx;
  return { root, ctx, declared };
}

Deno.test("an org's first sign-in declares its service, the tenant named after the folder; a later one declares nothing", async () => {
  for (const [kind, spec] of SERVICES) {
    const { root, ctx, declared } = await org();
    const ingest = await serveIngest(root, kind.service, () => new Response("ok"));
    // a bridge of liquen's own that can run: a release to run, and nothing it is missing
    const sums = Object.fromEntries(
      ["linux-amd64", "linux-arm64", "darwin-amd64", "darwin-arm64"].map((p) => [p, "0"]),
    );
    const { ready } = doorway({ ...kind, release: "v1", sums, env: undefined }, spec, {});
    try {
      const organizationId = basename(root);
      await ready(ctx);
      assertEquals(declared, [[kind.service, { organizationId }]]);
      assertEquals(
        (await readConfig(root)).connections[kind.service]?.organizationId,
        organizationId,
      );
      await ready(ctx);
      assertEquals(declared.length, 1);
    } finally {
      await ingest.shutdown();
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("a bridge of liquen's own that cannot run says so before anything is declared", async () => {
  const { root, ctx, declared } = await org();
  try {
    const { ready } = doorway({ ...TELEGRAM_KIND, release: null }, TELEGRAM, {});
    await assertRejects(() => ready(ctx), Error, "names no release of open-bsp-gotd");
    assertEquals(declared, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
