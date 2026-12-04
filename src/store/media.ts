/**
 * store/media.ts — media (§8): the files received and sent, kept in the object store
 * (`storage.ts`) and CONTENT-NAMED.
 *
 * `storage://media/<content-hash>.<ext>` — the hash names the bytes, so a re-download, a
 * retry, the dispatch echo and a file forwarded to three chats all converge on one object
 * (the same idempotence the log gets from `external_id`).
 *
 * A part's uri has two schemes: `storage://` for what the harness keeps, received or sent
 * (a file of the agent's workspace is kept the moment it is named, `Files`), and
 * `https://` for an outside link. The uri IS the durable handle: a `FilePart.uri` holds it, render shows it in a kind marker
 * (`<image/>`, `<audio/>`…) the agent can re-read any time (`aread`), and `mediaLoader`
 * turns it into a real Messages-API base64 block beside it, until the checkpoint covers it
 * or the window's media budget is spent (§5).
 */

import { encodeBase64 } from "@std/encoding/base64";
import { decodeBase64Url, encodeBase64Url } from "@std/encoding/base64url";
import { basename, posix } from "node:path";
import { fileURLToPath } from "node:url";
import type { FilePart, MediaKind } from "../types.ts";
import type { Credentials } from "./credentials.ts";
import { isStored, keyOf, plainKey, type Storage, uriOf } from "./storage.ts";

/** The scheme IS the distinction: `http(s)` = an external link (no local bytes, never
 *  fetched broker-side); `storage://` an object the harness keeps; everything else is a
 *  file on this machine — canonically `file://`, bare paths tolerated on input. */
export function isExternal(uri: string): boolean {
  return /^https?:\/\//.test(uri);
}

/** A file uri → its filesystem path (`file://` unwrapped, bare passed through). */
export function pathOf(uri: string): string {
  return uri.startsWith("file://") ? fileURLToPath(uri) : uri;
}

/** The bytes a kept or local uri holds: an object through the store, a file off the disk;
 *  null for a link, or when they are gone. */
export async function bytesOf(
  storage: Storage,
  uri: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (isExternal(uri)) return null;
  if (isStored(uri)) return await storage.get(keyOf(uri));
  try {
    return await Deno.readFile(pathOf(uri));
  } catch {
    return null;
  }
}

/** The name a uri's last segment gives a file that carries none. */
export function tailOf(uri: string): string {
  return isStored(uri) ? keyOf(uri).split("/").at(-1)! : basename(pathOf(uri));
}

/** ext ↔ mime, the small closed set the harness cares to name; everything else is a
 *  generic document (`.bin` / octet-stream) — the bytes still land and the path still works. */
const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  wav: "audio/wav",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
};
const EXT = Object.fromEntries(Object.entries(MIME).map(([e, m]) => [m, e]));

/** The mime a path's extension declares (null when unknown). */
export function mimeOf(path: string): string | null {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return MIME[ext] ?? null;
}

/** mime → the coarse `MediaKind` render and connectors speak (§3). */
export function kindOf(mime: string): MediaKind {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  return "document";
}

/** Mimes whose BYTES are the content — no useful text form: what `aread` hands back as
 *  an attachment (a media mark) instead of dumping mojibake. */
export function isBytes(mime: string): boolean {
  return (mime.startsWith("image/") && mime !== "image/svg+xml") ||
    mime.startsWith("audio/") || mime.startsWith("video/") || mime === "application/pdf";
}

/** The afs→bash wire protocol for attachments (the CWD_MARK pattern): `aread` on a bytes
 *  file prints `MEDIA_MARK<abs path>` as a line; bash peels those lines off the text and
 *  returns the paths as the tool outcome's `files` — which ride the tool_result event as
 *  FileParts (§5). */
export const MEDIA_MARK = "__MU_MEDIA__:";

/** Magic-byte signatures — the FALLBACK when the extension says nothing (extension
 *  first: it's free and rarely lies), and the only word on what inlines to the model
 *  (`loadMediaBlock`). 16 bytes decide every format the mime map names. */
export function sniffMime(bytes: Uint8Array): string | null {
  const at = (i: number, ...sig: number[]) => sig.every((b, j) => bytes[i + j] === b);
  const ascii = (i: number, s: string) => at(i, ...[...s].map((c) => c.charCodeAt(0)));
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (ascii(0, "GIF8")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  if (ascii(0, "RIFF") && ascii(8, "WAVE")) return "audio/wav";
  if (ascii(0, "%PDF")) return "application/pdf";
  if (ascii(0, "ID3") || at(0, 0xff, 0xfb) || at(0, 0xff, 0xf3)) return "audio/mpeg";
  if (ascii(0, "OggS")) return "audio/ogg";
  if (ascii(4, "ftyp")) return "video/mp4"; // the isobmff family (mp4/mov/m4a)
  return null;
}

/** How much of a file `imageSizeOf` reads: a JPEG's frame header can sit behind an EXIF
 *  block of up to 64KB. */
const SIZE_HEAD = 64 * 1024 + 1024;

/** An image's pixels from its header — PNG, JPEG, GIF and WebP — or null for anything
 *  else or a header cut short. */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const has = (n: number) => bytes.length >= n;
  const size = (width: number, height: number) =>
    width > 0 && height > 0 ? { width, height } : null;
  switch (sniffMime(bytes)) {
    case "image/png":
      return has(24) ? size(v.getUint32(16), v.getUint32(20)) : null;
    case "image/gif":
      return has(10) ? size(v.getUint16(6, true), v.getUint16(8, true)) : null;
    case "image/webp": {
      const chunk = String.fromCharCode(...bytes.subarray(12, 16));
      if (chunk === "VP8L") {
        if (!has(25)) return null;
        const b = v.getUint32(21, true);
        return size((b & 0x3fff) + 1, ((b >> 14) & 0x3fff) + 1);
      }
      if (!has(30)) return null;
      if (chunk === "VP8 ") {
        return size(v.getUint16(26, true) & 0x3fff, v.getUint16(28, true) & 0x3fff);
      }
      if (chunk === "VP8X") {
        const w = bytes[24] | bytes[25] << 8 | bytes[26] << 16;
        const h = bytes[27] | bytes[28] << 8 | bytes[29] << 16;
        return size(w + 1, h + 1);
      }
      return null;
    }
    case "image/jpeg": {
      // walk the markers to the first start-of-frame (C0–CF, less DHT C4, JPG C8, DAC CC)
      let at = 2;
      while (has(at + 9)) {
        if (bytes[at] !== 0xff) return null;
        const marker = bytes[at + 1];
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return size(v.getUint16(at + 7), v.getUint16(at + 5));
        }
        at += 2 + v.getUint16(at + 2);
      }
      return null;
    }
    default:
      return null;
  }
}

/** A kept or local image's pixels, from the head of its bytes; null when it is none or is
 *  gone. */
export async function imageSizeOf(
  storage: Storage,
  uri: string,
): Promise<{ width: number; height: number } | null> {
  if (isExternal(uri)) return null;
  try {
    if (isStored(uri)) {
      const bytes = await storage.get(keyOf(uri));
      return bytes ? imageSize(bytes.subarray(0, SIZE_HEAD)) : null;
    }
    return imageSize(await head(pathOf(uri), SIZE_HEAD));
  } catch {
    return null;
  }
}

/** The git/grep heuristic: a NUL in the head ⇒ not text. The last-resort classifier —
 *  an unknown binary reads as `[binary …]`, never as mojibake. */
export function looksBinary(bytes: Uint8Array): boolean {
  return bytes.includes(0);
}

/** The hex digits a media key's hash keeps of the SHA-256: 128 bits. */
const HASH_HEX = 32;

/** What bytes are, as a mime: the wire's word when it names a type, the bytes' own
 *  signature when it names none (`application/octet-stream`, the label a form upload
 *  wears by default), then the name's extension. */
export function mimeFor(bytes: Uint8Array, meta: { mime_type?: string; name?: string }): string {
  // params stripped: the wire says `audio/ogg; codecs=opus`, the maps key on the bare type
  const said = meta.mime_type?.split(";")[0].trim().toLowerCase();
  if (said && said !== "application/octet-stream") return said;
  return sniffMime(bytes) ?? (meta.name ? mimeOf(meta.name) : null) ?? "application/octet-stream";
}

/** Keep bytes as media; returns the `FilePart.file` shape naming the object. Content-hash
 *  named ⇒ idempotent: the same bytes saved twice (re-download, echo, a forward) are one
 *  object, never rewritten. The extension is the bytes': the mime's, else the name's when
 *  it is one, else `bin`. */
export async function saveMedia(
  storage: Storage,
  bytes: Uint8Array,
  meta: { mime_type?: string; name?: string } = {},
): Promise<FilePart["file"]> {
  const mime = mimeFor(bytes, meta);
  // the name's extension only when it IS one — a wire name is free text (a path, a title)
  const base = meta.name?.split("/").at(-1) ?? "";
  const fromName = /^[^.]+\.([A-Za-z0-9]{1,8})$/.exec(base)?.[1] ?? "";
  const ext = (EXT[mime] || fromName || "bin").toLowerCase();
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
    .slice(0, HASH_HEX);
  const key = `media/${hash}.${ext}`;
  await storage.put(key, bytes, mime);
  return {
    mime_type: mime,
    uri: uriOf(key),
    ...(meta.name ? { name: meta.name } : {}),
    size: bytes.length,
    ...imageSize(bytes),
  };
}

/* ── the pull leg: signed media paths ─────────────────────────────────────── */

/** How long a minted path stays fetchable: long enough for a connector to retry, short
 *  enough that a leaked one is worthless. Nothing else is timed against it. */
const MEDIA_TTL_MS = 10 * 60 * 1000;

/** The vault row holding the signing key (minted on first use, never rotated so far). */
const MEDIA_SECRET_KEY = "media:sign";

/** The signing key, from the vault — the signer (a dispatch) and the verifier (an ingest)
 *  are DIFFERENT PROCESSES over one data root, so the key cannot live in either's memory.
 *  Both read it per use: neither can hold a stale copy of a key the other minted. */
export async function mediaSecret(creds: Credentials): Promise<string> {
  const row = await creds.get(MEDIA_SECRET_KEY);
  if (row?.value.secret) return row.value.secret;
  const secret = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  await creds.put({ key: MEDIA_SECRET_KEY, value: { secret } });
  // re-read: a process racing us on first boot may have written its own, and the DB's
  // answer is the one both of us must sign with
  return (await creds.get(MEDIA_SECRET_KEY))!.value.secret;
}

/** The route an ingest serves signed media on, as its own server sees the path: the edge
 *  hands an ingest the path under `/<service>/ingest`. */
export const MEDIA_ROUTE = "/media/";

/** Mint the path a service fetches outbound bytes from, for a kept object. The capability
 *  IS the url — `<expiry>:<key>`, HMAC'd — so verification holds no state and survives a
 *  restart (an in-memory token map does not, and a bridge retry after one would 404).
 *
 *  RELATIVE on purpose. The service already knows where liquen is: liquen's address is the one
 *  IT delivers to, the ingest's, `<base>/<service>/ingest`. The path is relative to that
 *  address, so liquen never has to be told its own host — the inbound leg's address, reused.
 *  A relative reference replaces the address's last segment, so the path names `ingest`
 *  again: `ingest/media/<signed>` resolves to `<base>/<service>/ingest/media/<signed>`
 *  whatever prefix the base carries, and the edge hands the ingest `/media/<signed>`. */
export async function signMediaPath(
  uri: string,
  secret: string,
  expiresAt = Date.now() + MEDIA_TTL_MS, // the clock seam; tests mint expired paths
): Promise<string> {
  if (!isStored(uri)) throw new Error(`only a kept object is signed: ${uri}`);
  const payload = `${expiresAt}:${keyOf(uri)}`;
  const mac = encodeBase64Url(await sign(secret, payload));
  return `ingest${MEDIA_ROUTE}${encodeBase64Url(new TextEncoder().encode(payload))}.${mac}`;
}

/** Serve a signed path, or null when the request is not one — the caller's own routes
 *  take it from there. A bad mac, a stale expiry, and a key outside the media all answer
 *  the same 404: the signature proves who minted it, never that the key is innocent, so
 *  the boundary is checked on its own. */
export async function serveMedia(
  req: Request,
  storage: Storage,
  secret: () => string | Promise<string>, // lazy: the key is only read for OUR route
): Promise<Response | null> {
  const path = new URL(req.url).pathname;
  if (!path.startsWith(MEDIA_ROUTE)) return null;
  const gone = new Response("gone", { status: 404 });
  const [body, mac] = path.slice(MEDIA_ROUTE.length).split(".");
  if (!body || !mac) return gone;
  let payload: string;
  try {
    payload = new TextDecoder().decode(decodeBase64Url(body));
  } catch {
    return gone;
  }
  if (!await verify(await secret(), payload, mac)) return gone;
  const cut = payload.indexOf(":");
  const expiresAt = Number(payload.slice(0, cut));
  const key = payload.slice(cut + 1);
  if (!(expiresAt > Date.now())) return gone;
  if (!key.startsWith("media/") || !plainKey(key)) return gone;
  const bytes = await storage.get(key).catch(() => null);
  if (!bytes) return gone;
  return new Response(bytes as BodyInit, {
    headers: { "content-type": mimeOf(key) ?? "application/octet-stream" },
  });
}

const hmacKey = (secret: string, use: "sign" | "verify") =>
  crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [use],
  );

const sign = async (secret: string, payload: string): Promise<Uint8Array> =>
  new Uint8Array(
    await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), encode(payload)),
  );

/** `crypto.subtle.verify`, not a string compare — the comparison is constant-time there. */
async function verify(secret: string, payload: string, mac: string): Promise<boolean> {
  try {
    return await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret, "verify"),
      decodeBase64Url(mac) as BufferSource,
      encode(payload),
    );
  } catch {
    return false;
  }
}

const encode = (s: string): BufferSource => new TextEncoder().encode(s) as BufferSource;

/** Where an agent's file references may point (§9 data classification): a file's relative
 *  path is from `cwd` — where the session's shell stands, the anchor's `cwd:` line — else
 *  from `home`, the agent's own folder, and a folder's from `home` (`Files.folder`);
 *  `roots` are the directories a reference may resolve
 *  INTO, judged by where the path really leads. The same ground the agent's uid can read;
 *  the harness reads no further. */
export interface FileScope {
  home: string;
  cwd?: () => string;
  roots: string[];
  /** The org's shared folder, where this ground has one: a folder below it is published
   *  as every agent's. */
  shared?: string;
}

/** The ground a files adapter reads: where a path really leads (links followed, where the
 *  ground has them; throws `NotFound` when nothing is there), the bytes it holds, null
 *  when none, and the files below a folder, by their paths from it, dot-named entries and
 *  what lies in them left out, `most + 1` of them at most. */
export interface FileGround {
  real(path: string): Promise<string>;
  read(path: string): Promise<Uint8Array | null>;
  list(dir: string, most: number): Promise<string[]>;
}

/** A folder read whole (`Files.folder`): where it lies, as the agent's own (`home`) or the
 *  org's shared one, its path from there, and its files' bytes by their paths from it. */
export interface Folder {
  root: "home" | "shared";
  path: string;
  files: Map<string, Uint8Array>;
}

/** A reference resolved (§9): the part it sends as, and, for a file of the agent's ground,
 *  the path the agent named, relative to its folder, or headed by the folder it lies in
 *  (`shared/plan.pdf`). No host path: the log keeps this and the object. */
export interface Attached {
  part: FilePart;
  named?: string;
}

/** The files port (§9): a file reference → what it sends as. `send({files})` and a tool's
 *  attachments both go through it. A file of the agent's ground is kept the moment it is
 *  named, so the part names an object (`storage://`): a connector on any host sends what
 *  was sent, and a later write to the path changes nothing the history shows. */
export interface Files {
  /** Throws when the reference does not exist (`NotFound`) or points outside what the
   *  agent may attach: the tool_result carries that back as the error it is. */
  resolve(ref: string): Promise<Attached>;
  /** A folder below the agent's own or the shared one, never either root itself, read
   *  whole within the caps. Named from the agent's folder, `shared/…` from the shared one,
   *  or absolute: never from where the shell stands, which moves while a card waits, so
   *  the folder a card shows is the one its call reads. Throws when it is elsewhere,
   *  missing, or past a cap. */
  folder(ref: string, most: { files: number; bytes: number }): Promise<Folder>;
  /** The same folder found and not read: where it lies, and which of `names` stand
   *  directly in it. Throws where `folder` would for where it is. */
  locate(ref: string, names: string[]): Promise<Located>;
}

/** A folder found (`Files.locate`): where it lies, as `Folder` says it, and the names asked
 *  for that it holds. */
export interface Located {
  root: "home" | "shared";
  path: string;
  has: Set<string>;
}

/** The files port over a ground, under a scope: a kept object and a link pass through
 *  (`filePartOf`); a file's path is resolved from where the shell stands, a folder's from
 *  the agent's own (`Files.folder`), judged by where it really leads, read, and kept,
 *  content-named. The local adapter (`localFiles`) and a remote sandbox's (`gatewayFiles`)
 *  differ only in the ground and the roots. */
export function groundFiles(ground: FileGround, scope: FileScope, storage: Storage): Files {
  const within = (root: string, path: string) => path === root || path.startsWith(`${root}/`);
  /** A folder below the agent's own or the shared one: where it really is, and its root. */
  const found = async (ref: string): Promise<{ abs: string; root: string }> => {
    const path = pathOf(ref);
    const shared = scope.shared && /^shared(\/|$)/.test(path);
    const asked = shared
      ? posix.resolve(scope.shared!, path.slice("shared".length + 1))
      : posix.resolve(scope.home, path);
    const abs = await ground.real(asked).catch((err) => {
      throw err instanceof Deno.errors.NotFound
        ? new Deno.errors.NotFound(`${ref}: no such folder`)
        : err;
    });
    const below = (root: string) => abs.startsWith(`${root}/`);
    const root = below(scope.home)
      ? scope.home
      : scope.shared && below(scope.shared)
      ? scope.shared
      : null;
    if (!root) {
      throw new Error(
        `${ref}: a folder below your own or below shared/, not either one itself`,
      );
    }
    return { abs, root };
  };
  return {
    async resolve(ref) {
      if (isStored(ref) || isExternal(ref)) return { part: await filePartOf(ref, storage) };
      const asked = posix.resolve(scope.cwd?.() ?? scope.home, pathOf(ref));
      const abs = await ground.real(asked).catch((err) => {
        throw err instanceof Deno.errors.NotFound
          ? new Deno.errors.NotFound(`${ref}: no such file`)
          : err;
      });
      if (!scope.roots.some((root) => within(root, abs))) {
        throw new Error(
          `${ref}: outside your files — attach from your folder or the org's, or a storage:// file`,
        );
      }
      const bytes = await ground.read(abs);
      if (!bytes) throw new Deno.errors.NotFound(`${ref}: no such file`);
      const declared = mimeOf(abs);
      const file = await saveMedia(storage, bytes, {
        name: posix.basename(abs),
        ...(declared ? { mime_type: declared } : {}),
      });
      // the path as the agent knows it: from its folder, else from the folder it lies in
      const shown = scope.roots.some((root) => within(root, asked)) ? asked : abs;
      const root = within(scope.home, shown)
        ? scope.home
        : scope.roots.find((r) => within(r, shown))!;
      const rel = posix.relative(root, shown);
      return {
        part: { type: "file", kind: kindOf(file.mime_type), file },
        named: root === scope.home ? rel : posix.join(posix.basename(root), rel),
      };
    },
    async folder(ref, most) {
      const { abs, root } = await found(ref);
      const paths = await ground.list(abs, most.files);
      if (paths.length > most.files) {
        throw new Error(`${ref} holds more than ${most.files} files`);
      }
      const files = new Map<string, Uint8Array>();
      let total = 0;
      for (const path of paths.sort()) {
        // a link inside may lead anywhere: each file is judged by where it really is
        const real = await ground.real(posix.join(abs, path));
        if (!within(root, real)) throw new Error(`${ref}/${path}: leads outside ${ref}'s root`);
        const bytes = await ground.read(real);
        if (!bytes) continue;
        total += bytes.length;
        if (total > most.bytes) {
          throw new Error(`${ref} holds more than ${most.bytes / 1024 / 1024} MB`);
        }
        files.set(path, bytes);
      }
      return {
        root: root === scope.home ? "home" : "shared",
        path: posix.relative(root, abs),
        files,
      };
    },
    async locate(ref, names) {
      const { abs, root } = await found(ref);
      const has = new Set<string>();
      for (const name of names) {
        // what stands there is judged by where it really leads, as a folder's files are
        const real = await ground.real(posix.join(abs, name)).catch(() => null);
        if (real && within(root, real)) has.add(name);
      }
      return {
        root: root === scope.home ? "home" : "shared",
        path: posix.relative(root, abs),
        has,
      };
    },
  };
}

/** The files below a local folder, walked without following links into folders. */
async function walk(dir: string, most: number): Promise<string[]> {
  const out: string[] = [];
  const go = async (rel: string): Promise<void> => {
    for await (const e of Deno.readDir(rel ? `${dir}/${rel}` : dir)) {
      if (out.length > most) return;
      if (e.name.startsWith(".")) continue;
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory) await go(path);
      else if (e.isFile || (await Deno.stat(`${dir}/${path}`).catch(() => null))?.isFile) {
        out.push(path);
      }
    }
  };
  await go("");
  return out;
}

/** The local ground: this filesystem, symlinks followed. */
const localGround: FileGround = {
  real: (path) => Deno.realPath(path),
  read: (path) =>
    Deno.readFile(path).catch((err) => {
      if (err instanceof Deno.errors.NotFound) return null;
      throw err;
    }),
  list: walk,
};

/** The local adapter: this filesystem, under a scope. */
export const localFiles = (scope: FileScope, storage: Storage): Files =>
  groundFiles(localGround, scope, storage);

/** A kept object or an outside link → its `FilePart`. A `storage://` uri names an object
 *  already kept, read for its size and kind; an `http(s)` link passes through UNTOUCHED
 *  (no fetch, no size; mime guessed from the URL's extension): the platforms that take
 *  links send it as-is. */
export async function filePartOf(ref: string, storage: Storage): Promise<FilePart> {
  if (isStored(ref)) {
    const bytes = await storage.get(keyOf(ref));
    if (!bytes) throw new Error(`${ref}: no such file in storage`);
    const mime = mimeOf(ref) ?? sniffMime(bytes) ?? "application/octet-stream";
    return {
      type: "file",
      kind: kindOf(mime),
      file: {
        mime_type: mime,
        uri: ref,
        name: tailOf(ref),
        size: bytes.length,
        ...(mime.startsWith("image/") ? imageSize(bytes.subarray(0, SIZE_HEAD)) : {}),
      },
    };
  }
  if (!isExternal(ref)) throw new Error(`${ref}: neither a kept file nor a link`);
  const path = new URL(ref).pathname;
  const mime = mimeOf(path) ?? "application/octet-stream";
  const name = posix.basename(path);
  return {
    type: "file",
    kind: kindOf(mime),
    file: { mime_type: mime, uri: ref, ...(name && name !== "/" ? { name } : {}) },
  };
}

/** The first bytes of a file (sniffing window) — never the whole thing. */
async function head(path: string, n = 16): Promise<Uint8Array> {
  const f = await Deno.open(path, { read: true });
  try {
    const buf = new Uint8Array(n);
    let at = 0;
    for (;;) {
      const r = await f.read(buf.subarray(at));
      if (r === null || (at += r) >= n) break;
    }
    return buf.subarray(0, at);
  } finally {
    f.close();
  }
}

/** Raw-byte cap for inlining into a request (base64 ≈ ×4/3; the API caps ~5MB/image).
 *  Render budgets on it too: a file above it never loads, so it never spends. */
export const INLINE_CAP = 3 * 1024 * 1024;

/** What the model can SEE inline: images (not svg) and PDFs (§5 — the trailing-region
 *  blocks). One rule, applied by the loader to the bytes and by render to the known mime. */
export const inlineable = (mime: string): boolean =>
  mime.startsWith("image/") && mime !== "image/svg+xml" || mime === "application/pdf";

/** A stored file as the Messages-API block it inlines as (§5): the mime, and the bytes in
 *  base64. */
export interface MediaBlock {
  media_type: string;
  data: string;
}

/** The media port (§5): the bytes behind a uri, as a block — or null when there is nothing
 *  to inline (not inlineable, over the cap, gone). The file adapter is `loadMediaBlock`;
 *  an adapter over a blob store answers the same question under its own uri scheme. */
export type MediaLoader = (uri: string) => Promise<MediaBlock | null>;

/** A loader remembered across calls: a kept file is content-named, so what its uri holds
 *  never changes, and a tool loop renders the same trailing attachments on every step.
 *  Bounded by the raw bytes held — the oldest entry goes first. A miss is not remembered:
 *  the file may still be on its way. */
export function memoizedLoader(load: MediaLoader, capBytes = MEDIA_MEMO_BYTES): MediaLoader {
  const held = new Map<string, MediaBlock>();
  let size = 0;
  return async (uri) => {
    const hit = held.get(uri);
    if (hit) return hit;
    const b = await load(uri);
    if (!b) return null;
    held.set(uri, b);
    size += b.data.length;
    for (const [k, v] of held) {
      if (size <= capBytes) break;
      held.delete(k);
      size -= v.data.length;
    }
    return b;
  };
}

/** Base64 held by `memoizedLoader` at most, across every agent this process renders. */
const MEDIA_MEMO_BYTES = 64 * 1024 * 1024;

/** The media port's adapter: a kept object or a local file → the base64 payload for a
 *  Messages-API image/document block, or null (not inlineable, over the cap, missing, an
 *  object with no store to ask). Only TRAILING-region files are ever asked for, so the
 *  reads are few and recent. */
export async function loadMediaBlock(uri: string, storage?: Storage): Promise<MediaBlock | null> {
  if (isExternal(uri)) return null; // external links inline as url-source blocks, not bytes
  if (isStored(uri) && !storage) return null;
  // the name only spares a read: the provider refuses a block whose bytes are not what its
  // media_type says, and it refuses the whole request with it, every step the file stays
  // in the trailing region. So the bytes name the mime, and a file they do not show to be
  // an image or a PDF stays a marker, whatever its name or its sender's mime claim
  const named = mimeOf(isStored(uri) ? keyOf(uri) : pathOf(uri));
  if (named && !inlineable(named)) return null;
  try {
    const bytes = isStored(uri) ? await storage!.get(keyOf(uri)) : await Deno.readFile(pathOf(uri));
    if (!bytes || bytes.length > INLINE_CAP) return null;
    const mime = sniffMime(bytes);
    if (!mime || !inlineable(mime)) return null;
    return { media_type: mime, data: encodeBase64(bytes) };
  } catch {
    return null;
  }
}
