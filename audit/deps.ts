/**
 * The dependencies brought up to date: every pin in `deno.json`, and `lock.json`, the record
 * of what a release runs on (src/versions.ts).
 *
 *   deno task deps            the newest of each that its pin is compatible with, and of all
 *                             they bring
 *   deno task deps --latest   the newest there is, across majors
 *
 * Deno's own age rule holds: a version published in the last day waits. Nothing else moves
 * the record: it is frozen, so whatever runs in the checkout, `deno check` in CI included,
 * fails when the code or a pin asks for what it does not have.
 */

const MANIFEST = new URL("../deno.json", import.meta.url);
const LOCK = new URL("../lock.json", import.meta.url);
/** An import's exact pin: its kind and name, and the version. */
const PIN = /"((?:npm|jsr):@?[^@"]+)@(\d[^"]*)"/g;

async function deno(...args: string[]): Promise<void> {
  const { success } = await new Deno.Command(Deno.execPath(), {
    args,
    cwd: new URL("..", import.meta.url),
  }).spawn().status;
  if (!success) Deno.exit(1);
}

/** The manifest as `text`, and the record made anew for it. */
async function resolve(text: string): Promise<void> {
  await Deno.writeTextFile(MANIFEST, text);
  await Deno.writeTextFile(LOCK, '{ "version": "5" }\n');
  await deno("install", "--frozen=false");
}

if (Deno.args.includes("--latest")) {
  await deno("outdated", "--update", "--latest", "--frozen=false");
}
const pinned = await Deno.readTextFile(MANIFEST);
await resolve(pinned.replace(PIN, '"$1@^$2"'));

// what each range resolved to is its pin
const { specifiers, workspace } = JSON.parse(await Deno.readTextFile(LOCK)) as {
  specifiers: Record<string, string>;
  workspace: { dependencies: string[] };
};
const nameOf = (specifier: string) => specifier.slice(0, specifier.lastIndexOf("@"));
const now = new Map(workspace.dependencies.map((s) => [nameOf(s), specifiers[s]]));
await resolve(pinned.replace(PIN, (_, name) => `"${name}@${now.get(name)}"`));
await deno("check", "--frozen=false", "src");
for (const [, name, was] of pinned.matchAll(PIN)) {
  if (now.get(name) !== was) console.log(`${name} ${was} → ${now.get(name)}`);
}
