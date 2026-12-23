/**
 * The seed docs as a module: `src/seed/texts.ts`, written from the markdown beside it.
 *
 *   deno task seed            writes it, after an edit to a doc under src/seed/
 *   deno task seed --check    fails when it is not what the docs say (deno task check, CI)
 *
 * A doc is imported, never read by path: an installed package's files are https URLs, and
 * what caches an org's code — an image build, `deno cache` — caches its imports alone.
 */

const SEED = new URL("../src/seed/", import.meta.url);
const MODULE = new URL("texts.ts", SEED);

/** The docs under `dir`, by path relative to `src/seed/`, sorted. */
async function docs(dir = ""): Promise<string[]> {
  const out: string[] = [];
  for await (const entry of Deno.readDir(new URL(dir, SEED))) {
    if (entry.isDirectory) out.push(...await docs(`${dir}${entry.name}/`));
    else if (entry.name.endsWith(".md")) out.push(`${dir}${entry.name}`);
  }
  return out.sort();
}

/** `text` as a template literal whose lines are the doc's, the first on a line of its own
 *  (a backslash before a line break stands for nothing). A bare CR inside one reads back as
 *  LF, so it is written as an escape. */
const literal = (text: string) =>
  "`\\\n" + text.replace(/[\\`]|\$\{/g, "\\$&").replaceAll("\r", "\\r") + "`";

async function render(): Promise<string> {
  const entries: string[] = [];
  for (const path of await docs()) {
    const text = await Deno.readTextFile(new URL(path, SEED));
    entries.push(`  ${JSON.stringify(path)}: ${literal(text)},\n`);
  }
  return `/**
 * seed/texts.ts — every doc in this folder, by its path. GENERATED: edit the markdown, then
 * run \`deno task seed\` (audit/seed.ts).
 */
export const TEXTS: Record<string, string> = {
${entries.join("")}};
`;
}

const text = await render();
if (Deno.args.includes("--check")) {
  if (await Deno.readTextFile(MODULE).catch(() => "") !== text) {
    console.error("src/seed/texts.ts is not what the docs in src/seed/ say: run `deno task seed`");
    Deno.exit(1);
  }
} else await Deno.writeTextFile(MODULE, text);
