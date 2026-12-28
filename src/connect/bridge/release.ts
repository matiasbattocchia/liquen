/**
 * connect/bridge/release.ts — the bridge this package runs, as published.
 *
 * A version of the package names one release of each bridge and the SHA-256 of each of its
 * binaries (`kind.ts`), so the bridge a checkout runs is the one its code was written
 * against, and a file that is not that bridge is never run. The binary for this machine is
 * fetched the first time it is needed and kept outside any org, under the user's cache
 * (`$XDG_CACHE_HOME`, else `~/.cache`, or `~/Library/Caches` on macOS), in a folder named
 * for the release: every org on the machine runs the one copy, and a release the package
 * moves to is fetched beside the last. A kept file is checked against its sum at every
 * start, and one that fails is fetched again.
 *
 * A release builds for Linux and macOS, on amd64 and arm64. Elsewhere, and for a bridge
 * with no release to run, the bridge is one someone else runs, named in the connection's
 * `bridgeUrl`.
 *
 * Run as a module (`@liquen/liquen/whatsapp-bridge`, `…/telegram-bridge`), it fetches the
 * binary and prints where it is kept: what an image does at build, so a container starts
 * with it.
 */

import { encodeHex } from "@std/encoding/hex";
import { said } from "../http.ts";
import { helpFlag } from "../help.ts";
import { entry } from "../../entry.ts";
import type { BridgeKind } from "./kind.ts";

const RELEASES = "https://github.com/matiasbattocchia";

/** How long the download may go without a byte, connecting included. How long it takes in all
 *  is up to the line: a slow one gets the bridge too. */
const SILENT_MS = 60_000;

/** The platform a release names its binaries by, for this machine: null where it builds
 *  none. */
export function platformOf(
  os: string = Deno.build.os,
  arch: string = Deno.build.arch,
): string | null {
  const cpu = ({ x86_64: "amd64", aarch64: "arm64" } as Record<string, string>)[arch];
  if (!cpu || (os !== "linux" && os !== "darwin")) return null;
  return `${os}-${cpu}`;
}

/** The folder this package keeps its downloads in, outside every org. */
export function cacheHome(
  env: (name: string) => string | undefined = (n) => Deno.env.get(n),
  os: string = Deno.build.os,
): string {
  const xdg = env("XDG_CACHE_HOME");
  if (xdg) return `${xdg}/liquen`;
  const home = env("HOME");
  if (!home) {
    throw new Error("nowhere to keep a bridge: neither XDG_CACHE_HOME nor HOME is set");
  }
  return `${home}/${os === "darwin" ? "Library/Caches" : ".cache"}/liquen`;
}

export interface BinaryOptions {
  /** `cacheHome()` unless given. */
  cache?: string;
  /** `platformOf()` unless given. */
  platform?: string | null;
  release?: string;
  sums?: Readonly<Record<string, string>>;
  fetchApi?: typeof fetch;
  /** `SILENT_MS` unless given. */
  silentMs?: number;
}

/** The build this machine runs, and its sum. Throws where there is none, naming the way
 *  without it. */
export function buildOf(
  kind: BridgeKind,
  opts: Pick<BinaryOptions, "platform" | "release" | "sums"> = {},
): { release: string; platform: string; sum: string } {
  const elsewhere = `name one someone else runs in connections.${kind.service}.bridgeUrl, ` +
    `its token in ${kind.tokenEnv}`;
  const release = opts.release ?? kind.release;
  if (release === null) {
    throw new Error(
      `this version of liquen names no release of ${kind.repo}, so it has no ${kind.label} ` +
        `bridge of its own to run: ${elsewhere}`,
    );
  }
  const platform = opts.platform === undefined ? platformOf() : opts.platform;
  const sum = platform === null ? undefined : (opts.sums ?? kind.sums)[platform];
  if (platform === null || !sum) {
    throw new Error(
      `the ${kind.label} bridge has no build for ${Deno.build.os} on ${Deno.build.arch}: ` +
        elsewhere,
    );
  }
  return { release, platform, sum };
}

/** The bridge binary for this machine, ready to run: the kept file when it matches its
 *  sum, else the release's, fetched, checked and kept. Answers its path. */
export async function bridgeBinary(kind: BridgeKind, opts: BinaryOptions = {}): Promise<string> {
  const { release, platform, sum } = buildOf(kind, opts);
  const dir = `${opts.cache ?? cacheHome()}/${kind.folder}/${release}`;
  const path = `${dir}/bridge-${platform}`;
  if (await sha256(path) === sum) return path;

  const url = `${RELEASES}/${kind.repo}/releases/download/${release}/bridge-${platform}`;
  const silentMs = opts.silentMs ?? SILENT_MS;
  const fetchApi = opts.fetchApi ?? said(fetch, silentMs);
  const silent = new AbortController();
  const wait = () =>
    setTimeout(
      () => silent.abort(new DOMException(`${url} went silent`, "TimeoutError")),
      silentMs,
    );
  console.error(`[bridge] downloading ${kind.repo} ${release}, kept for later starts`);
  let waiting = wait();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  try {
    const res = await fetchApi(url, { signal: silent.signal });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(
        `the ${kind.label} bridge could not be fetched: ${url} answered ${res.status}`,
      );
    }
    for await (const chunk of res.body ?? []) {
      clearTimeout(waiting);
      waiting = wait();
      chunks.push(chunk);
    }
  } finally {
    clearTimeout(waiting);
  }
  const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
  if (encodeHex(await crypto.subtle.digest("SHA-256", bytes)) !== sum) {
    throw new Error(
      `the ${kind.label} bridge fetched from ${url} is not the one this package names: ` +
        "its SHA-256 does not match, and it is not run",
    );
  }
  await Deno.mkdir(dir, { recursive: true });
  // written beside its place and moved there whole, so a start never meets half a file
  const part = `${path}.${crypto.randomUUID()}.part`;
  await Deno.writeFile(part, bytes, { mode: 0o755 });
  await Deno.rename(part, path);
  return path;
}

/** A file's SHA-256 in hex; null when there is no file. */
async function sha256(path: string): Promise<string | null> {
  try {
    return encodeHex(await crypto.subtle.digest("SHA-256", await Deno.readFile(path)));
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return null;
    throw err;
  }
}

/** The module's command: fetch `kind`'s binary, and print its path. */
export async function fetchBridge(kind: BridgeKind): Promise<void> {
  await entry(async () => {
    helpFlag(
      Deno.args,
      `usage: deno run -A @liquen/liquen/${kind.service}-bridge

  Fetch the ${kind.label} bridge this package runs into the user's cache, and print its path.
  A start does the same when the file is not there; an image does it at build.`,
    );
    console.log(await bridgeBinary(kind));
  });
}
