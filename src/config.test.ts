import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  checkAmong,
  type ConnectorSpec,
  findRoot,
  materialize,
  type OrgConfig,
  orgFlag,
  orgOf,
  readFile,
  settingsOf,
  starterConfig,
} from "./config.ts";
import { applyFile, connectorConfig as knobs } from "./org.ts";
import { openStore } from "./store/mod.ts";

/** The org a first boot runs on: the file applied to a store with nothing in it, read
 *  back. */
async function readConfig(root: string): Promise<OrgConfig> {
  // a database no test reaches: `deployment` is the file's own section, read without one
  const declared = await readFile(root);
  if (declared.deployment.database !== "sqlite") {
    return orgOf(declared.deployment, declared.leaves, []);
  }
  await Deno.remove(`${root}/data`, { recursive: true }).catch(() => {});
  const log = await (await openStore(root)).log();
  try {
    return (await applyFile(root, log)).org;
  } finally {
    await log.close();
  }
}

/** A connector's knobs on that org. */
async function connectorConfig<T extends object>(root: string, spec: ConnectorSpec): Promise<T> {
  await readConfig(root);
  return await knobs<T>(root, spec);
}

const SPEC: ConnectorSpec = {
  name: "acme",
  doc: "acme — a test connector",
  entries: [
    { key: "port", value: 9999, doc: "the port" },
    {
      key: "things",
      value: ["a"],
      doc: "the things",
      check: (v) => Array.isArray(v) && v.length > 0 ? null : "must be a non-empty array",
    },
  ],
};

async function withDir(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await Deno.makeTempDir();
  try {
    await fn(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("a connection's name is its route on the edge — one the edge cannot route is a boot error", async () => {
  await withDir(async (root) => {
    for (const bad of ["acme_crm", "Acme", "9acme"]) {
      await Deno.writeTextFile(
        `${root}/config.yaml`,
        JSON.stringify({ connections: { [bad]: {} } }),
      );
      await assertRejects(
        () => readConfig(root),
        Error,
        `connections.${bad} — a connection's name`,
      );
    }
    await Deno.writeTextFile(`${root}/config.yaml`, '{"connections":{"acme-crm":{}}}');
    assertEquals((await readConfig(root)).connections, { "acme-crm": {} });
  });
});

Deno.test("the reader only reads: an absent file is the defaults, and stays absent", async () => {
  await withDir(async (root) => {
    const cfg = await readConfig(root);
    assertEquals(cfg.shared.agents.tools, ["search", "cancel", "bash", "connect", "publish"]);
    assertEquals(cfg.agents, {});
    await assertRejects(() => Deno.stat(`${root}/config.yaml`), Deno.errors.NotFound);
  });
});

Deno.test("a sparse file: a set key wins, a left-out key defaults", async () => {
  await withDir(async (root) => {
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({
        shared: {
          timezone: "Europe/Madrid",
          locale: "es_ES.UTF-8",
          agents: { effort: "low" },
        },
        system: { debounceMs: 0 },
      }),
    );
    const cfg = await readConfig(root);
    assertEquals(cfg.shared.timezone, "Europe/Madrid");
    assertEquals(cfg.shared.locale, "es_ES.UTF-8");
    assertEquals(cfg.shared.agents.effort, "low");
    assertEquals(cfg.shared.agents.model, "claude-sonnet-5"); // the default filled in
    assertEquals(cfg.system.debounceMs, 0);
  });
});

Deno.test("an unknown section or key is a boot error — a typo must not run silently", async () => {
  await withDir(async (root) => {
    await Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify({ sytem: {} }));
    await assertRejects(() => readConfig(root), Error, 'unknown section "sytem"');
  });
  await withDir(async (root) => {
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ shared: { agents: { modle: "x" } } }),
    );
    await assertRejects(() => readConfig(root), Error, 'unknown key "shared.agents.modle"');
  });
  await withDir(async (root) => {
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ shared: { backlogHours: 24, model: "x" } }),
    );
    await assertRejects(() => readConfig(root), Error, 'unknown key "shared.model"');
  });
});

Deno.test("the roster: agents.<name> — sparse overrides, identity handles, checked names", async () => {
  await withDir(async (root) => {
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({
        agents: {
          ana: { effort: "low", identity: { name: "Ana", phone: "+549...", email: null } },
          bo: {},
        },
      }),
    );
    const cfg = await readConfig(root);
    assertEquals(Object.keys(cfg.agents), ["ana", "bo"]);
    assertEquals(cfg.agents.ana, {
      effort: "low",
      identity: { name: "Ana", phone: "+549...", email: null },
    });
  });
  await withDir(async (root) => {
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ agents: { ana: { timezone: "UTC" } } }),
    );
    // the clock is the org's — no per-agent seat
    await assertRejects(() => readConfig(root), Error, 'unknown key "agents.ana.timezone"');
  });
  await withDir(async (root) => {
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ agents: { ana: { identity: { fax: "1" } } } }),
    );
    await assertRejects(() => readConfig(root), Error, 'unknown key "agents.ana.identity.fax"');
  });
  await withDir(async (root) => {
    await Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify({ agents: { "Ana!": {} } }));
    await assertRejects(() => readConfig(root), Error, "a folder and a unix user");
  });
});

Deno.test("org-level validation: timezone, backlogHours, an agent override's effort", async () => {
  await withDir(async (root) => {
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ shared: { timezone: "Mars/Olympus" } }),
    );
    await assertRejects(() => readConfig(root), Error, 'unknown timezone "Mars/Olympus"');
  });
  await withDir(async (root) => {
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ agents: { ana: { effort: "supreme" } } }),
    );
    await assertRejects(() => readConfig(root), Error, 'unknown effort "supreme"');
  });
  await withDir(async (root) => {
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ shared: { agents: { tools: "send" } } }),
    );
    await assertRejects(() => readConfig(root), Error, "tools must be an array of tool names");
  });
});

Deno.test("artifacts.days: 30 unless said, and a positive whole number", async () => {
  await withDir(async (root) => {
    assertEquals((await readConfig(root)).artifacts.days, 30);
    await Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify({ artifacts: { days: 7 } }));
    assertEquals((await readConfig(root)).artifacts.days, 7);
    await Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify({ artifacts: { days: 0.5 } }));
    await assertRejects(
      () => readConfig(root),
      Error,
      "artifacts.days must be a positive whole number",
    );
  });
});

Deno.test("decision: off unless said, on Haiku at low effort, and checked", async () => {
  await withDir(async (root) => {
    assertEquals((await readConfig(root)).decision, {
      enabled: false,
      model: "claude-haiku-5-5",
      effort: "low",
    });
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ decision: { enabled: true, effort: null } }),
    );
    assertEquals((await readConfig(root)).decision, {
      enabled: true,
      model: "claude-haiku-5-5",
      effort: null,
    });
    const refused = async (decision: unknown, says: string) => {
      await Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify({ decision }));
      await assertRejects(() => readConfig(root), Error, says);
    };
    await refused({ enabled: "yes" }, "decision.enabled must be true or false");
    await refused({ effort: "huge" }, 'decision.effort: unknown effort "huge"');
    await refused({ shadow: true }, 'unknown key "decision.shadow"');
  });
});

Deno.test("a connector reads its subsection over its defaults; nothing is written", async () => {
  await withDir(async (root) => {
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ connections: { acme: { port: 1234 } } }),
    );
    const cfg = await connectorConfig<{ port: number; things: string[] }>(root, SPEC);
    assertEquals(cfg as Record<string, unknown>, {
      port: 1234,
      things: ["a"],
      enabled: true,
      crowd: 20,
      busy: 40,
      follow: [],
    });
    const raw = await Deno.readTextFile(`${root}/config.yaml`);
    assertEquals(raw, JSON.stringify({ connections: { acme: { port: 1234 } } }));
  });
});

Deno.test("a connection inherits shared.connections, key by key, and may follow rooms", async () => {
  await withDir(async (root) => {
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({
        shared: { connections: { crowd: 50 } },
        connections: { acme: { busy: 10, follow: ["-1009000"] } },
      }),
    );
    const cfg = await connectorConfig<Record<string, unknown>>(root, SPEC);
    assertEquals([cfg.crowd, cfg.busy, cfg.follow], [50, 10, ["-1009000"]]);
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ connections: { acme: { crowd: -1 } } }),
    );
    await assertRejects(() => connectorConfig(root, SPEC), Error, "connections.acme.crowd");
  });
});

Deno.test("checkAmong: distinct names from its choices, none at all included", () => {
  const check = checkAmong(["calendar", "mail"]);
  assertEquals(check(["calendar", "mail"]), null);
  assertEquals(check(["mail"]), null);
  assertEquals(check([]), null);
  const complaint = 'must be an array of distinct names among "calendar", "mail"';
  assertEquals(check(["mail", "mail"]), complaint);
  assertEquals(check(["teams"]), complaint);
  assertEquals(check("mail"), complaint);
});

Deno.test("a connector's unknown key and failed check are boot errors", async () => {
  await withDir(async (root) => {
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ connections: { acme: { prot: 1234 } } }),
    );
    await assertRejects(
      () => connectorConfig(root, SPEC),
      Error,
      'unknown key "connections.acme.prot"',
    );
  });
  await withDir(async (root) => {
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ connections: { acme: { things: [] } } }),
    );
    await assertRejects(
      () => connectorConfig(root, SPEC),
      Error,
      "connections.acme.things must be a non-empty array",
    );
  });
  await withDir(async (root) => {
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ connections: { acme: 5 } }),
    );
    await assertRejects(() => readConfig(root), Error, "connections.acme must be a mapping");
  });
});

Deno.test("a subsection no connector claims passes through opaque", async () => {
  await withDir(async (root) => {
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ connections: { custom: { anything: true } } }),
    );
    assertEquals((await readConfig(root)).connections.custom, { anything: true });
  });
});

Deno.test("starterConfig: the machine's locale, LC_ALL over LANG, and C is none", () => {
  const was = { LC_ALL: Deno.env.get("LC_ALL"), LANG: Deno.env.get("LANG") };
  const setEnv = (k: string, v: string | undefined) =>
    v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
  try {
    setEnv("LC_ALL", undefined);
    setEnv("LANG", "es_AR.UTF-8");
    assertEquals(starterConfig().shared.locale, "es_AR.UTF-8");
    setEnv("LC_ALL", "en_US.UTF-8");
    assertEquals(starterConfig().shared.locale, "en_US.UTF-8");
    setEnv("LC_ALL", undefined);
    setEnv("LANG", "C.UTF-8");
    assertEquals(starterConfig().shared.locale, null);
    setEnv("LANG", undefined);
    assertEquals(starterConfig().shared.locale, null);
  } finally {
    setEnv("LC_ALL", was.LC_ALL);
    setEnv("LANG", was.LANG);
  }
});

Deno.test("materialize: the whole catalog, commented, and it reads back verbatim", async () => {
  await withDir(async (root) => {
    const cfg = starterConfig();
    cfg.agents.ana = { identity: { name: "Ana", email: null, phone: null } };
    cfg.connections.acme = { port: 4321, things: ["x"] };
    const raw = materialize(cfg, { specs: [SPEC] });
    for (
      const comment of [
        "# the model an agent runs on",
        "# the org's clock (IANA)",
        "# acme — a test connector",
        "# the port",
      ]
    ) assert(raw.includes(comment), `${comment} present`);
    await Deno.writeTextFile(`${root}/config.yaml`, raw);
    const back = await readConfig(root);
    assertEquals(back, cfg);
  });
});

Deno.test("materialize: the store's state — a key held is a line, a key inherited a comment with its default", () => {
  const cfg = starterConfig();
  cfg.shared.agents.model = "claude-x";
  cfg.agents.ana = {
    identity: { name: "Ana", email: null, phone: "5491155550101" },
    principals: "*",
  };
  const raw = materialize(cfg, {
    docs: false,
    set: (scope, key) => scope === "shared.agents" && key === "model",
  });
  assert(raw.includes("\n    model: claude-x\n"), "the key the store holds is a line");
  assert(raw.includes("\n    # effort: null\n"), "the key it does not hold is a comment");
  assert(raw.includes("\n    #   - {tool: send, action: ask}\n"), "a list too, item by item");
  assert(raw.includes("\n    principals: '*'\n"));
  assert(!raw.includes("the model an agent runs on"), "no docs");
});

Deno.test("a phone is taken quoted or bare: YAML reads +549… as a number, and its digits are the handle", async () => {
  await withDir(async (root) => {
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      'agents:\n  ana:\n    identity:\n      phone: +5491155550109\n  bo:\n    identity:\n      phone: "+54 9 11 5555-0109"\n  cy:\n',
    );
    const { agents } = await readConfig(root);
    assertEquals(agents.ana.identity?.phone, "5491155550109");
    assertEquals(agents.bo.identity?.phone, "+54 9 11 5555-0109");
    assertEquals(agents.cy, { identity: { name: null, email: null, phone: null } });
  });
});

Deno.test("findRoot: the nearest config.yaml up from cwd names the org", async () => {
  await withDir(async (root) => {
    await Deno.writeTextFile(`${root}/config.yaml`, "{}");
    await Deno.mkdir(`${root}/data/agents/ana`, { recursive: true });
    assertEquals(findRoot({ from: `${root}/data/agents/ana` }), await Deno.realPath(root));
    assertThrows(() => findRoot({ from: "/usr/lib" }), Error, "not inside a liquen org");
  });
});

Deno.test("findRoot: --dir names the org wherever liquen runs, and must be one itself", async () => {
  await withDir(async (root) => {
    await Deno.writeTextFile(`${root}/config.yaml`, "{}");
    assertEquals(findRoot({ dir: root, from: "/usr/lib" }), await Deno.realPath(root));
    assertThrows(() => findRoot({ dir: `${root}/nowhere` }), Error, "is not a liquen project");
  });
});

Deno.test("orgFlag: strips --dir in both spellings and leaves the rest in order", () => {
  assertEquals(orgFlag(["a", "--dir", "/x", "b"]), { dir: "/x", args: ["a", "b"] });
  assertEquals(orgFlag(["--dir=/y", "--agent", "ana"]), { dir: "/y", args: ["--agent", "ana"] });
  assertEquals(orgFlag(["hello"]), { dir: undefined, args: ["hello"] });
});

Deno.test("the reader tells an absent file from an unreadable one — only absence is the defaults", async () => {
  await withDir(async (root) => {
    await Deno.mkdir(`${root}/config.yaml`); // a directory where the file should be
    await assertRejects(() => readConfig(root));
  });
});

Deno.test("an agent's model, maxTokens and provider are type-checked", async () => {
  for (
    const bad of [
      { model: 42 },
      { model: "" },
      { maxTokens: "lots" },
      { maxTokens: 0 },
      { maxTokens: 1.5 },
      { provider: 1 },
    ]
  ) {
    await withDir(async (root) => {
      await Deno.writeTextFile(
        `${root}/config.yaml`,
        JSON.stringify({ agents: { ana: bad } }),
      );
      await assertRejects(() => readConfig(root), Error, "ana", JSON.stringify(bad));
    });
  }
});

Deno.test("export: environment variable names, never a secret's or one the harness sets", async () => {
  await withDir(async (root) => {
    const write = (cfg: unknown) => Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify(cfg));
    await write({ agents: { ana: {} } });
    assertEquals((await readConfig(root)).shared.agents.export, []);
    await write({
      shared: { agents: { export: ["DISPLAY"] } },
      agents: { ana: { export: ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"] } },
    });
    const cfg = await readConfig(root);
    assertEquals(cfg.shared.agents.export, ["DISPLAY"]);
    assertEquals(cfg.agents.ana.export, ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"]);
    for (
      const [bad, says] of [
        ["DISPLAY", "must be an array"],
        [["MY VAR"], "is not an environment variable name"],
        [[7], "is not an environment variable name"],
        [["GEMINI_API_KEY"], "is a secret's name"],
        [["PGPASSWORD"], "is a secret's name"],
        [["WA_BRIDGE_TOKEN"], "is a secret's name"],
        [["PATH"], "the harness's to set"],
      ] as const
    ) {
      await write({ agents: { ana: { export: bad } } });
      await assertRejects(() => readConfig(root), Error, says, JSON.stringify(bad));
    }
  });
});

Deno.test("the roster's principals and mind: names must be in the roster, mind a boolean", async () => {
  await withDir(async (root) => {
    const write = (agents: unknown) =>
      Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify({ agents }));
    await write({ matias: {}, ventas: { principals: ["matias"] }, sol: { mind: false } });
    const cfg = await readConfig(root);
    assertEquals(cfg.agents.ventas.principals, ["matias"]);
    assertEquals(cfg.agents.sol.mind, false);
    await write({ ventas: { principals: ["nobody"] } });
    await assertRejects(() => readConfig(root), Error, 'names "nobody", not in the roster');
    await write({ ventas: { principals: "matias" } });
    await assertRejects(() => readConfig(root), Error, "must be a list of roster names");
    await write({ sol: { mind: "no" } });
    await assertRejects(() => readConfig(root), Error, "must be true or false");
  });
});

Deno.test("shared.agents.mind: the org's default, an entry's override, and a boolean or nothing", async () => {
  const root = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${root}/config.yaml`, materialize(starterConfig()));
    assertEquals((await readConfig(root)).shared.agents.mind, true); // materialized, on by default

    // the whole org paused, one agent kept awake by its own entry
    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({
        shared: { agents: { mind: false } },
        agents: { ana: {}, sol: { mind: true } },
      }),
    );
    const cfg = await readConfig(root);
    assertEquals(cfg.shared.agents.mind, false);
    assertEquals(cfg.agents.ana.mind, undefined); // sparse: inherits the org's
    assertEquals(cfg.agents.sol.mind, true);

    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ shared: { agents: { mind: "no" } } }),
    );
    await assertRejects(() => readConfig(root), Error, "mind must be true or false");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("shared.agents.presence: waiting by default, an entry's override, and one of three", async () => {
  await withDir(async (root) => {
    await Deno.writeTextFile(`${root}/config.yaml`, materialize(starterConfig()));
    assertEquals((await readConfig(root)).shared.agents.presence, "waiting");

    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({
        shared: { agents: { presence: "off" } },
        agents: { ana: { presence: "tools" } },
      }),
    );
    const cfg = await readConfig(root);
    assertEquals(cfg.shared.agents.presence, "off");
    assertEquals(cfg.agents.ana.presence, "tools");

    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ agents: { ana: { presence: "all" } } }),
    );
    await assertRejects(() => readConfig(root), Error, 'unknown presence "all"');
  });
});

Deno.test("shared.agents.reach: the org's by default, an entry's override, and one of two", async () => {
  await withDir(async (root) => {
    await Deno.writeTextFile(`${root}/config.yaml`, materialize(starterConfig()));
    assertEquals((await readConfig(root)).shared.agents.reach, "org");

    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({
        shared: { agents: { reach: "own" } },
        agents: { ana: {}, sol: { reach: "org" } },
      }),
    );
    const cfg = await readConfig(root);
    assertEquals(settingsOf(cfg, "ana").reach, "own");
    assertEquals(settingsOf(cfg, "sol").reach, "org");

    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ agents: { ana: { reach: "all" } } }),
    );
    await assertRejects(() => readConfig(root), Error, 'unknown reach "all"');
  });
});

Deno.test("shared.agents.sign: off by default, on for the agent whose entry says so, and a boolean", async () => {
  await withDir(async (root) => {
    await Deno.writeTextFile(`${root}/config.yaml`, materialize(starterConfig()));
    assertEquals((await readConfig(root)).shared.agents.sign, false);

    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ agents: { ana: { sign: true }, sol: {} } }),
    );
    const cfg = await readConfig(root);
    assertEquals(settingsOf(cfg, "ana").sign, true);
    assertEquals(settingsOf(cfg, "sol").sign, false);

    await Deno.writeTextFile(
      `${root}/config.yaml`,
      JSON.stringify({ agents: { ana: { sign: "yes" } } }),
    );
    await assertRejects(() => readConfig(root), Error, "sign must be true or false");
  });
});

Deno.test('deployment.database: "sqlite" or a Postgres URL without its password — the secret rides PGPASSWORD', async () => {
  await withDir(async (root) => {
    const write = (database: unknown) =>
      Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify({ deployment: { database } }));
    await write("postgres://liquen@db.internal:5432/liquen?schema=acme");
    assertEquals(
      (await readConfig(root)).deployment.database,
      "postgres://liquen@db.internal:5432/liquen?schema=acme",
    );
    await write("sqlite");
    assertEquals((await readConfig(root)).deployment.database, "sqlite");
    await write(null);
    await assertRejects(() => readConfig(root), Error, '"sqlite" or a postgres:// URL');
    await write("postgres://liquen:hunter2@db.internal:5432/liquen");
    await assertRejects(() => readConfig(root), Error, "PGPASSWORD");
    await write("mysql://liquen@db.internal/liquen");
    await assertRejects(() => readConfig(root), Error, "postgres:// URL");
    await write("postgres://liquen@db.internal:5432");
    await assertRejects(() => readConfig(root), Error, "name a database");
  });
});

Deno.test("deployment.docs: filesystem, or database — the docs table of the store, either engine", async () => {
  await withDir(async (root) => {
    const write = (deployment: unknown) =>
      Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify({ deployment }));
    await write({});
    assertEquals((await readConfig(root)).deployment.docs, "filesystem");
    await write({ docs: "database", database: "postgres://liquen@db.internal:5432/liquen" });
    assertEquals((await readConfig(root)).deployment.docs, "database");
    await write({ docs: "database" });
    assertEquals((await readConfig(root)).deployment.docs, "database");
    await write({ docs: "table" });
    await assertRejects(() => readConfig(root), Error, '"filesystem" or "database"');
  });
});

Deno.test("deployment.storage: filesystem, or a bucket's https URL with no credential in it", async () => {
  await withDir(async (root) => {
    const write = (storage: unknown) =>
      Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify({ deployment: { storage } }));
    await Deno.writeTextFile(`${root}/config.yaml`, "{}");
    assertEquals((await readConfig(root)).deployment.storage, "filesystem");
    await write("https://acct.r2.cloudflarestorage.com/org");
    assertEquals(
      (await readConfig(root)).deployment.storage,
      "https://acct.r2.cloudflarestorage.com/org",
    );
    await write("http://127.0.0.1:59000/org");
    assertEquals((await readConfig(root)).deployment.storage, "http://127.0.0.1:59000/org");
    for (const bad of ["s3", "http://acct.r2.cloudflarestorage.com/org", "https://x.io/", null]) {
      await write(bad);
      await assertRejects(() => readConfig(root), Error, "a bucket's https URL");
    }
    await write("https://key:secret@acct.r2.cloudflarestorage.com/org");
    await assertRejects(() => readConfig(root), Error, "STORAGE_ACCESS_KEY_ID");
  });
});

Deno.test("deployment.sandbox: null, or a gateway's https URL when the docs are in the database", async () => {
  await withDir(async (root) => {
    const write = (sandbox: unknown, docs = "database") =>
      Deno.writeTextFile(
        `${root}/config.yaml`,
        JSON.stringify({
          deployment: { sandbox, docs, database: "postgres://liquen@db.internal:5432/liquen" },
        }),
      );
    await Deno.writeTextFile(`${root}/config.yaml`, "{}");
    assertEquals((await readConfig(root)).deployment.sandbox, null);
    await write("https://liquen-sandbox.acme.workers.dev");
    assertEquals(
      (await readConfig(root)).deployment.sandbox,
      "https://liquen-sandbox.acme.workers.dev",
    );
    await write("http://localhost:8799");
    assertEquals((await readConfig(root)).deployment.sandbox, "http://localhost:8799");
    await write("http://liquen-sandbox.acme.workers.dev");
    await assertRejects(() => readConfig(root), Error, "https URL");
    await write("https://key@liquen-sandbox.acme.workers.dev");
    await assertRejects(() => readConfig(root), Error, "SANDBOX_API_KEY");
    await write("https://liquen-sandbox.acme.workers.dev", "filesystem");
    await assertRejects(() => readConfig(root), Error, 'needs deployment.docs: "database"');
  });
});

Deno.test("deployment.sandboxSleepMinutes: whole minutes, 10 unless said", async () => {
  await withDir(async (root) => {
    const write = (sandboxSleepMinutes: unknown) =>
      Deno.writeTextFile(
        `${root}/config.yaml`,
        JSON.stringify({ deployment: { sandboxSleepMinutes } }),
      );
    await Deno.writeTextFile(`${root}/config.yaml`, "{}");
    assertEquals((await readConfig(root)).deployment.sandboxSleepMinutes, 10);
    await write(60);
    assertEquals((await readConfig(root)).deployment.sandboxSleepMinutes, 60);
    for (const bad of [0, 1.5, "10m", null]) {
      await write(bad);
      await assertRejects(() => readConfig(root), Error, "sandboxSleepMinutes must be");
    }
  });
});

Deno.test("deployment.network: a bubble's own unless said, or this machine's", async () => {
  await withDir(async (root) => {
    const write = (network: unknown) =>
      Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify({ deployment: { network } }));
    await Deno.writeTextFile(`${root}/config.yaml`, "{}");
    assertEquals((await readConfig(root)).deployment.network, "own");
    await write("host");
    assertEquals((await readConfig(root)).deployment.network, "host");
    for (const bad of ["none", "bridge", null, true]) {
      await write(bad);
      await assertRejects(() => readConfig(root), Error, 'deployment.network must be "own"');
    }
  });
});

Deno.test("keepRecent: below compactAt, or a checkpoint has nothing to cover", async () => {
  await withDir(async (root) => {
    const write = (body: Record<string, unknown>) =>
      Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify(body));
    const org = (agents: Record<string, unknown>) => ({ shared: { agents } });
    await write(org({ compactAt: 150_000 }));
    assertEquals((await readConfig(root)).shared.agents.keepRecent, 20_000);
    for (const bad of [{ keepRecent: 50_000 }, { keepRecent: 60_000 }, { keepRecent: 0 }]) {
      await write(org(bad));
      await assertRejects(() => readConfig(root), Error, "keepRecent must be");
    }
    // an entry is held to the pair as it resolves: its own value against the org's other
    await write({ agents: { dev: { compactAt: 150_000, keepRecent: 60_000 } } });
    assertEquals((await readConfig(root)).agents.dev.keepRecent, 60_000);
    await write({ agents: { dev: { keepRecent: 60_000 } } });
    await assertRejects(() => readConfig(root), Error, "agents.dev: keepRecent must be");
    await write({ ...org({ compactAt: 150_000 }), agents: { dev: { compactAt: 10_000 } } });
    await assertRejects(() => readConfig(root), Error, "agents.dev: keepRecent must be");
    // the window is an agent's: the machinery section has no seat for it
    await write({ system: { compactAt: 150_000 } });
    await assertRejects(() => readConfig(root), Error, 'unknown key "system.compactAt"');
  });
});

Deno.test("deployment.mounts: the bubble's view of the machine, checked at boot", async () => {
  await withDir(async (root) => {
    const write = (section: string, body: unknown) =>
      Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify({ [section]: body }));
    await Deno.writeTextFile(`${root}/config.yaml`, "{}");
    assertEquals((await readConfig(root)).deployment.mounts, []);
    const mounts = ["~/.local/share/mise", "/opt/x", "~/code/repo:rw"];
    await write("deployment", { mounts });
    assertEquals((await readConfig(root)).deployment.mounts, mounts);
    for (const bad of [["relative"], ["~user/x"], ["/opt/../etc"], "/opt", ["/opt:ro"]]) {
      await write("deployment", { mounts: bad });
      await assertRejects(() => readConfig(root), Error, "deployment.mounts must be");
    }
    // the reach the proxy no longer judges is no knob
    for (const gone of [{ egressRefuses: [] }, { egressPorts: [443] }, { bubbleMounts: [] }]) {
      await write("system", gone);
      await assertRejects(() => readConfig(root), Error);
    }
  });
});

Deno.test("deployment: where the parts live is its own section, and the machinery's is not", async () => {
  await withDir(async (root) => {
    const write = (body: unknown) =>
      Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify(body));
    for (const key of ["database", "docs", "sandbox", "mounts", "network", "sandboxSleepMinutes"]) {
      await write({ system: { [key]: null } });
      await assertRejects(() => readConfig(root), Error, `unknown key "system.${key}"`);
    }
    await write({ deployment: { bashWaitMs: 1000 } });
    await assertRejects(() => readConfig(root), Error, 'unknown key "deployment.bashWaitMs"');
    // an ask lapses a day on, for every agent alike
    await write({ shared: { agents: { gateHours: 48 } } });
    await assertRejects(
      () => readConfig(root),
      Error,
      'unknown key "shared.agents.gateHours"',
    );
  });
});

Deno.test("system.prices: the org's own rows, none unless said, checked at boot", async () => {
  await withDir(async (root) => {
    const write = (prices: unknown) =>
      Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify({ system: { prices } }));
    await Deno.writeTextFile(`${root}/config.yaml`, "{}");
    assertEquals((await readConfig(root)).system.prices, []);
    const row = { model: "m", valid_since: "2026-01-01", input: 1, output: 2, cache_read: 0.1 };
    await write([row]);
    assertEquals((await readConfig(root)).system.prices, [row]);
    for (
      const [bad, says] of [
        [{}, "must be an array"],
        [[{ ...row, valid_since: "2026-01" }], "valid_since as YYYY-MM-DD"],
        [[{ ...row, input: -1 }], "input must be a rate"],
        [[{ ...row, output: undefined }], "output must be a rate"],
        [[{ ...row, source: "invoice" }], 'unknown key "source"'],
        [[{ ...row, tiers: [{ input: 1, output: 2 }] }], "needs above_context"],
      ] as const
    ) {
      await write(bad);
      await assertRejects(() => readConfig(root), Error, says);
    }
  });
});

Deno.test("deployment.vaultKey: null, a Cloud KMS key's name or a key file's path — a mistyped KMS name is a boot error, never a file path", async () => {
  await withDir(async (root) => {
    const write = (vaultKey: unknown) =>
      Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify({ deployment: { vaultKey } }));
    await Deno.writeTextFile(`${root}/config.yaml`, "{}");
    assertEquals((await readConfig(root)).deployment.vaultKey, null);
    for (
      const good of [
        "projects/acme/locations/global/keyRings/liquen/cryptoKeys/vault",
        "/etc/liquen/vault.key",
        "~/.config/liquen/vault.key",
      ]
    ) {
      await write(good);
      assertEquals((await readConfig(root)).deployment.vaultKey, good);
    }
    for (
      const bad of [
        "projects/acme/keyRings/liquen/cryptoKeys/vault",
        "vault.key",
        "/etc/../vault.key",
        32,
      ]
    ) {
      await write(bad);
      await assertRejects(() => readConfig(root), Error, "deployment.vaultKey must be");
    }
  });
});

Deno.test("system.retentionDays: whole days or null — 0, a negative or a fraction is a boot error, not a pass that clears the whole log", async () => {
  await withDir(async (root) => {
    const write = (retentionDays: unknown) =>
      Deno.writeTextFile(`${root}/config.yaml`, JSON.stringify({ system: { retentionDays } }));
    await Deno.writeTextFile(`${root}/config.yaml`, "{}");
    assertEquals((await readConfig(root)).system.retentionDays, null);
    await write(30);
    assertEquals((await readConfig(root)).system.retentionDays, 30);
    for (const bad of [0, -7, 1.5, "30"]) {
      await write(bad);
      await assertRejects(
        () => readConfig(root),
        Error,
        "system.retentionDays must be a whole number of days, 1 or more, or null",
      );
    }
  });
});
