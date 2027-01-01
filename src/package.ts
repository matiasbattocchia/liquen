/**
 * package.ts — this release's own manifest: its version and the commands it exports.
 *
 * `deno.json` is a module of the package, in a checkout and on the registry alike, so what
 * runs knows its version from its own code and asks the registry for nothing.
 */

import manifest from "../deno.json" with { type: "json" };

/** This release's version. */
export const VERSION: string = manifest.version;

/** The manifest's exports, by subpath (`./log`) to module. */
export const EXPORTS: Record<string, string> = manifest.exports;

/** What runs, in a word: the release's version, and for a checkout the commit it stands on
 *  (`liquen 0.1.4 at 0a86d4e`), since a linked org runs whatever the checkout holds. */
export async function running(): Promise<string> {
  return `liquen ${await release()}`;
}

/** The same without the name: `0.1.4 at 0a86d4e`. */
export async function release(): Promise<string> {
  const commit = await checkoutCommit(import.meta.url);
  return `${VERSION}${commit ? ` at ${commit}` : ""}`;
}

/** The short commit of the git checkout a module at `url` lives in; nothing when it was
 *  loaded from the registry, or git cannot say. */
export async function checkoutCommit(url: string): Promise<string | undefined> {
  if (!url.startsWith("file:")) return undefined;
  try {
    const out = await new Deno.Command("git", {
      args: ["-C", new URL(".", url).pathname, "rev-parse", "--short", "HEAD"],
      stdout: "piped",
      stderr: "null",
    }).output();
    const commit = new TextDecoder().decode(out.stdout).trim();
    return out.success && commit ? commit : undefined;
  } catch {
    return undefined;
  }
}
