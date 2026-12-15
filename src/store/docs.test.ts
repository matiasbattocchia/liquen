import { assertEquals } from "@std/assert";
import { columnsOf, type DocEntry, frontmatterOf, openFileDocs, readHeader } from "./docs.ts";

/** Write `<root>/<rel>.md` with `content` (parent dirs created). */
async function put(root: string, rel: string, content: string) {
  const path = `${root}/${rel}.md`;
  await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  await Deno.writeTextFile(path, content);
}

/** A doc file: frontmatter (with `kind`) + body. */
const doc = (kind: string, body: string, extra = "") => `---\nkind: ${kind}\n${extra}---\n${body}`;

async function withRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await Deno.makeTempDir();
  try {
    await fn(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

const ref = (docs: DocEntry[]) =>
  docs.map((d) => `${d.header.scope}/${d.header.kind}/${d.header.name}`);

Deno.test("list returns every doc's header across the cascade (§8 layout)", async () => {
  await withRoot(async (root) => {
    await put(root, "agents/a1/instructions/persona", doc("instruction", "be helpful"));
    await put(root, "shared/instructions/policy", doc("instruction", "org policy"));
    await put(root, "system/instructions/base", doc("instruction", "world model"));
    await put(root, "shared/skills/refunds", doc("skill", "how to refund"));

    const docs = await openFileDocs(root).list({ agent: "a1" });
    assertEquals(ref(docs).sort(), [
      "agent/instruction/instructions/persona",
      "shared/instruction/instructions/policy",
      "shared/skill/skills/refunds",
      "system/instruction/instructions/base",
    ]);
  });
});

Deno.test("a doc declares itself: no frontmatter ⇒ not a doc (workspace files stay files)", async () => {
  await withRoot(async (root) => {
    await put(root, "agents/a1/memories/real", doc("memory", "a fact"));
    await put(root, "agents/a1/README", "# just a readme, no frontmatter");
    await put(root, "agents/a1/repo/docs/guide", "plain markdown from a cloned repo");

    const docs = await openFileDocs(root).list({ agent: "a1" });
    assertEquals(ref(docs), ["agent/memory/memories/real"]);
  });
});

Deno.test("kind rides in frontmatter — folders are convention; unknown/absent ⇒ memory", async () => {
  await withRoot(async (root) => {
    await put(root, "agents/a1/anywhere/deep/note", doc("skill", "s"));
    await put(root, "agents/a1/loose", "---\ndescription: d\n---\nno kind ⇒ memory");
    await put(root, "agents/a1/weird", doc("quantum", "unknown kind ⇒ memory"));

    const kinds = new Map(
      (await openFileDocs(root).list({ agent: "a1" })).map((d) => [d.header.name, d.header.kind]),
    );
    assertEquals(kinds.get("anywhere/deep/note"), "skill");
    assertEquals(kinds.get("loose"), "memory");
    assertEquals(kinds.get("weird"), "memory");
  });
});

Deno.test("workspace noise dirs are never scanned (.git · node_modules · .out)", async () => {
  await withRoot(async (root) => {
    await put(root, "agents/a1/.git/fake", doc("memory", "x"));
    await put(root, "agents/a1/node_modules/pkg/README", doc("memory", "x"));
    await put(root, "agents/a1/.out/dump", doc("memory", "x"));
    await put(root, "agents/a1/ok", doc("memory", "x"));

    const docs = await openFileDocs(root).list({ agent: "a1" });
    assertEquals(ref(docs), ["agent/memory/ok"]);
  });
});

Deno.test("load: always ⇒ body is inlined; otherwise header-only pointer", async () => {
  await withRoot(async (root) => {
    await put(
      root,
      "shared/instructions/policy",
      doc("instruction", "follow the rules", "load: always\n"),
    );
    await put(root, "shared/skills/refunds", doc("skill", "Step 1. ...", "load: lazy\n"));

    const byName = new Map(
      (await openFileDocs(root).list({ agent: "a1" })).map((d) => [d.header.name, d]),
    );
    assertEquals(byName.get("instructions/policy")!.body, "follow the rules"); // always → inlined
    assertEquals(byName.get("skills/refunds")!.body, undefined); // lazy → pointer
  });
});

Deno.test("the description is the header's, quoted or bare, colons and all", async () => {
  await withRoot(async (root) => {
    await put(
      root,
      "shared/skills/x",
      '---\nkind: skill\ndescription: "ratio a:b, quoted"\n---\nbody',
    );
    await put(root, "shared/skills/y", "---\nkind: skill\ndescription: ratio: a to b\n---\nbody");
    const [x, y] = await openFileDocs(root).list({ agent: "a1" });
    assertEquals(x.header.description, "ratio a:b, quoted");
    assertEquals(x.header.load, "lazy");
    assertEquals(y.header.description, "ratio: a to b");
    assertEquals(y.header.problems, undefined);
  });
});

Deno.test("read pulls a pointer's body on demand and strips frontmatter", async () => {
  await withRoot(async (root) => {
    await put(root, "shared/skills/refunds", doc("skill", "Step 1. ...", "load: lazy\n"));
    const body = await openFileDocs(root).read({ agent: "a1" }, {
      scope: "shared",
      kind: "skill",
      name: "skills/refunds", // name IS the scope-relative path — kind is metadata (§8)
    });
    assertEquals(body, "Step 1. ...");
  });
});

Deno.test("a conditional doc is whole while any of its conversations is in view, a pointer otherwise", async () => {
  await withRoot(async (root) => {
    await put(root, "agents/a1/persona", doc("instruction", "p"));
    await put(
      root,
      "shared/mars",
      doc(
        "memory",
        "write in English",
        "load: conditional\nkeywords: [Mars, teacher]\n" +
          "conversations: [whatsapp:5491165, instagram:mars.en]\n",
      ),
    );
    // a conditional doc that names no conversation is a pointer, as any lazy doc
    await put(
      root,
      "agents/a1/stray",
      doc("memory", "s", "load: conditional\nconversations: [whatsapp]\n"),
    );
    // the files under conversations/ are no scope
    await put(root, "conversations/c9/state", doc("memory", "working state"));
    const docs = openFileDocs(root);

    const out = await docs.list({ agent: "a1" });
    assertEquals(ref(out), [
      "shared/memory/mars",
      "agent/instruction/persona",
      "agent/memory/stray",
    ]);
    assertEquals(out[0].header.load, "conditional");
    assertEquals(out[0].body, undefined);
    assertEquals(out[0].header.keywords, ["Mars", "teacher"]);
    assertEquals(out[0].header.conversations, [
      { service: "whatsapp", address: "5491165" },
      { service: "instagram", address: "mars.en" },
    ]);
    const listed = await docs.list({
      agent: "a1",
      inView: [{ service: "local", address: "x" }, { service: "instagram", address: "mars.en" }],
    });
    assertEquals(ref(listed), ref(out));
    assertEquals(listed[0].body, "write in English");
    assertEquals(listed[2].header.load, "lazy");
    assertEquals(listed[2].body, undefined);
    // a memory is sized whether its body rides along or not
    assertEquals(out[0].header.chars, 16);
    assertEquals(listed[2].header.chars, 1);
    assertEquals(listed[1].header.chars, undefined);
  });
});

Deno.test("a doc whose agents leave an agent out is nothing to it; to one it names, it loads", async () => {
  await withRoot(async (root) => {
    const names = (docs: DocEntry[]) => docs.map((d) => [d.header.name, d.body]);
    await put(
      root,
      "system/rules",
      doc("instruction", "rules", "load: conditional\nagents: [sonar]\n"),
    );
    await put(
      root,
      "system/rooms",
      doc(
        "instruction",
        "in that room",
        "load: conditional\nagents: [sonar, kb]\n" +
          "conversations: [whatsapp:5491165]\n",
      ),
    );
    await put(root, "shared/typo", doc("skill", "s", "load: conditional\nagents: [Sonar]\n"));
    await put(root, "shared/open", doc("skill", "o", "load: always\nagents: [sonar]\n"));
    const docs = openFileDocs(root);
    const inView = [{ service: "whatsapp", address: "5491165" }];
    // agents alone: whole for the agent it names; with conversations, both must hold
    assertEquals(names(await docs.list({ agent: "sonar" })), [
      ["rooms", undefined],
      ["rules", "rules"],
      ["open", "o"],
    ]);
    assertEquals(names(await docs.list({ agent: "kb", inView })), [
      ["rooms", "in that room"],
      ["open", "o"],
    ]);
    // any other agent is listed nothing of them, its conversation in view or not; a list
    // with no agent's name in it is a doc for none; `always` takes no agents
    assertEquals(names(await docs.list({ agent: "a1", inView })), [["open", "o"]]);
  });
});

/** The columns a header block declares, read as a doc's would be. */
const columns = (block: string) => columnsOf(readHeader(block));

Deno.test("header lists take `- ` items, a bracketed line or a bare comma line", () => {
  const said: ReturnType<typeof columns> = {
    kind: "memory",
    load: "lazy",
    keywords: ["el Gonza", "Gonzalo"],
    conversations: [{ service: "whatsapp", address: "5491165" }],
  };
  assertEquals(columns("keywords: el Gonza, Gonzalo ,\nconversations: [whatsapp:5491165]"), said);
  assertEquals(
    columns("keywords: [el Gonza, 'Gonzalo']\nconversations:\n  - whatsapp:5491165"),
    said,
  );
  assertEquals(
    columns('keywords:\n- "el Gonza"\n- Gonzalo\nconversations: whatsapp:5491165'),
    said,
  );
  // a quoted item keeps its commas
  assertEquals(columns(`keywords: ["Pérez, Juan", Juancho]`).keywords, ["Pérez, Juan", "Juancho"]);
  // an apostrophe inside an item is a letter
  assertEquals(columns("keywords: [O'Brien, Ana]").keywords, ["O'Brien", "Ana"]);
  // split at the first colon: the address keeps its own
  assertEquals(columns("conversations: email:a:b@x.io").conversations, [
    { service: "email", address: "a:b@x.io" },
  ]);
});

Deno.test("a header value is its line as written: colons, hashes and quotes are text", () => {
  const read = (line: string) => columns(`kind: memory\n${line}\nload: lazy`).description;
  assertEquals(
    read("description: Cuotas (club, fútbol): montos vigentes y qué está pago"),
    "Cuotas (club, fútbol): montos vigentes y qué está pago",
  );
  assertEquals(read("description: Cumples de Abedules #loris"), "Cumples de Abedules #loris");
  assertEquals(read("description: @rubi y su grupo"), "@rubi y su grupo");
  assertEquals(read('description: Francisco "Fran" Tarantuviez'), 'Francisco "Fran" Tarantuviez');
  // one pair of quotes around the whole value is quoting
  assertEquals(read('description: "a: b \\"c\\""'), 'a: b "c"');
  assertEquals(read("description: 'it''s here'"), "it's here");
  assertEquals(columns("kind: \"skill\"\nload: 'always'").kind, "skill");
});

Deno.test("an indented line continues the field above it; comments and blank lines say nothing", () => {
  assertEquals(
    columns(
      "# who reads this\nkind: skill\n\ndescription: Write a script that sends; one\n" +
        "  loop instead of one turn per item. Includes the two lines\n  that connect it.\n",
    ),
    {
      kind: "skill",
      load: "lazy",
      description:
        "Write a script that sends; one loop instead of one turn per item. Includes the two lines that connect it.",
    },
  );
  // a list item's wrapped line joins the item
  assertEquals(columns("keywords:\n  - Ana\n  - Alberto\n    Gómez").keywords, [
    "Ana",
    "Alberto Gómez",
  ]);
});

Deno.test("a header line it cannot read is a problem named by its line, and the rest stands", () => {
  const text =
    "---\nkind: memory\ndescription: pagos\nesto no es un campo\nload: always\n---\nbody";
  const header = frontmatterOf(text)!;
  assertEquals(header.problems, ['line 4 is not "key: value"']);
  assertEquals(columnsOf(header), {
    kind: "memory",
    load: "always",
    description: "pagos",
    problems: ['line 4 is not "key: value"'],
  });
  // a line on the margin that opens with `- ` under a field with a value is not its item
  assertEquals(columns("description: x\n- y").problems, ['line 3 is not "key: value"']);
  assertEquals(columns("load: lazy\nload: always").problems, [
    '"load" is set twice; line 3 counts',
  ]);
  assertEquals(columns("load: lazy\nload: always").load, "always");
});

Deno.test("a value the columns do not know is a problem that says what the doc does meanwhile", () => {
  assertEquals(columns("kind: memroy").problems, [
    'kind "memroy" is not instruction, skill, memory or tool; counts as a memory',
  ]);
  assertEquals(columns("kind: memroy").kind, "memory");
  assertEquals(columns("load: alwyas").problems, [
    'load "alwyas" is not always, lazy or conditional; loads lazily',
  ]);
  assertEquals(columns("load: conditional").problems, [
    'load "conditional" names no conversations or agents; loads lazily',
  ]);
  assertEquals(columns("load: conditional\nconversations: [5491165, whatsapp:5491165]"), {
    kind: "memory",
    load: "conditional",
    conversations: [{ service: "whatsapp", address: "5491165" }],
    problems: ['conversation "5491165" is not service:address; left out'],
  });
  // an empty value is an absent one
  assertEquals(columns("kind:\nload:\ndescription:"), { kind: "memory", load: "lazy" });
});

Deno.test("agents: a conditional doc's agents, each a name an agent can have, the rest problems", () => {
  // agents alone is a condition: the doc is conditional, and each list form reads the same
  for (const list of ["[sonar, kb]", "sonar, kb", "\n  - sonar\n  - kb"]) {
    assertEquals(columns(`load: conditional\nagents: ${list}`), {
      kind: "memory",
      load: "conditional",
      agents: ["sonar", "kb"],
    });
  }
  // a name no agent can have is left out, and said
  assertEquals(columns("load: conditional\nagents: [Sonar, kb, kb, 'mind@a1']"), {
    kind: "memory",
    load: "conditional",
    agents: ["kb"],
    problems: [
      'agent "Sonar" is not an agent\'s name (lowercase letters, digits and dashes, ' +
      "starting with a letter); left out",
      'agent "mind@a1" is not an agent\'s name (lowercase letters, digits and dashes, ' +
      "starting with a letter); left out",
    ],
  });
  // written, it restricts whatever it holds: no name left is a doc for none, never for all
  for (const list of ["[Sonar]", "[]", ""]) {
    const said = columns(`load: conditional\nconversations: [whatsapp:1]\nagents: ${list}`);
    assertEquals(said.load, "conditional");
    assertEquals(said.agents, []);
    assertEquals(said.problems?.at(-1), "agents names no agent; no agent sees the doc");
  }
  // it means something under conditional alone: elsewhere it is no column, and said
  for (const load of ["always", "lazy", "alwyas"]) {
    const said = columns(`load: ${load}\nagents: [sonar]`);
    assertEquals(said.agents, undefined);
    assertEquals(said.problems?.at(-1), 'agents counts only with load "conditional"; ignored');
  }
  assertEquals(columns("load: always\nagents: [sonar]").load, "always");
  assertEquals(columns("agents: [sonar]").load, "lazy");
});

Deno.test("a header problem rides the doc's listing", async () => {
  await withRoot(async (root) => {
    await put(root, "agents/a1/notes", "---\nkind: memory\nload: alwyas\n---\nnote");
    const [listed] = await openFileDocs(root).list({ agent: "a1" });
    assertEquals(listed.header.problems, [
      'load "alwyas" is not always, lazy or conditional; loads lazily',
    ]);
  });
});

Deno.test("non-.md files are ignored; a missing scope lists empty; missing read ⇒ null", async () => {
  await withRoot(async (root) => {
    await put(root, "shared/instructions/x", doc("instruction", "body"));
    await Deno.writeTextFile(
      `${root}/shared/instructions/notes.txt`,
      "---\nkind: skill\n---\nignore",
    );

    const docs = openFileDocs(root);
    assertEquals(ref(await docs.list({ agent: "a1" })), [
      "shared/instruction/instructions/x",
    ]);
    // an agent with no folder still sees the cascade above it — just nothing of its own
    assertEquals(ref(await docs.list({ agent: "nobody" })), [
      "shared/instruction/instructions/x",
    ]);
    assertEquals(
      await docs.read({ agent: "a1" }, { scope: "shared", kind: "skill", name: "ghost" }),
      null,
    );
    // the handle is the file's absolute path: the read takes it as printed, from anywhere
    assertEquals(
      (await docs.list({ agent: "a1" }))[0].header.handle,
      `${root}/shared/instructions/x.md`,
    );
  });
});

// a doc kept under version control and linked into the cascade is the doc that stands
// there: the seed's system.md, edited in the repo, read by the org
Deno.test("a linked doc is a doc, a linked folder is a folder, a dangling link is nothing", async () => {
  await withRoot(async (root) => {
    const outside = await Deno.makeTempDir();
    try {
      await put(outside, "system", doc("instruction", "the legend", "load: always\n"));
      await put(outside, "shared/playbook", doc("skill", "how we work"));
      await Deno.mkdir(`${root}/system/instructions`, { recursive: true });
      await Deno.mkdir(`${root}/shared`, { recursive: true });
      await Deno.symlink(`${outside}/system.md`, `${root}/system/instructions/system.md`);
      await Deno.symlink(`${outside}/shared`, `${root}/shared/skills`);
      await Deno.symlink(`${outside}/gone.md`, `${root}/system/instructions/gone.md`);

      const docs = await openFileDocs(root).list({ agent: "a1" });
      assertEquals(ref(docs).sort(), [
        "shared/skill/skills/playbook",
        "system/instruction/instructions/system",
      ]);
      // and it is read through the link, body and all
      assertEquals(docs.find((d) => d.header.name === "instructions/system")?.body, "the legend");
    } finally {
      await Deno.remove(outside, { recursive: true });
    }
  });
});
