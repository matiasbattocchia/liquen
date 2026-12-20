/**
 * bin/sign.ts — `liquen-sign`, the program git signs with in an agent's shell
 * (`gpg.ssh.program`, DESIGN §9): `ssh-keygen -Y sign` for an agent that never holds its key.
 *
 * git hands it what it hands ssh-keygen — `-Y sign -n git -f <key file> -U <buffer file>`,
 * the key file holding the public key `user.signingkey` names — and reads the armored
 * signature from `<buffer file>.sig`. This program sends the buffer itself, the namespace
 * and the public key to the agent's door (`{op: "secret", name: "sign"}`, door.ts), where the
 * root side signs with the agent's key out of the vault (secrets.ts), and writes back what
 * it answers. With no file it signs what stdin holds and writes the signature to stdout.
 *
 * It signs and does nothing else: the other verbs git may ask for, to check a signature
 * (`verify`, `find-principals`, `check-novalidate`, `match-principals`), are refused at once,
 * naming ssh-keygen as what checks one. The door is the one the shim found for the agent
 * whose shell this is (`--door`, exec/bash.ts), and an answer slower than `ANSWER_MS` is
 * given up on, so git is never left waiting.
 */

import { encodeBase64 } from "@std/encoding/base64";

/** How long the door is waited on for a signature. */
export const ANSWER_MS = 30_000;

/** What `-Y sign` is asked for: the namespace, the public key's file, and the files. */
export interface SignAsk {
  namespace?: string;
  keyFile?: string;
  files: string[];
}

/** ssh-keygen's command line, as far as `-Y sign` reads it. Throws a sentence for any other
 *  verb, before anything else on the line is read, and for an option `-Y sign` here does not
 *  take. */
export function parseSign(args: string[]): SignAsk {
  const at = args.indexOf("-Y");
  const verb = at < 0 ? undefined : args[at + 1];
  if (verb === undefined) throw new Error("-Y sign is the one thing this program does");
  if (verb !== "sign") {
    throw new Error(
      `-Y ${verb} is not done here: this program signs as the agent, through liquen, and ` +
        "checks no signature; ssh-keygen checks one",
    );
  }
  let namespace: string | undefined;
  let keyFile: string | undefined;
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${a} takes a value`);
      return v;
    };
    if (a === "-Y") value();
    else if (a === "-n") namespace = value();
    else if (a === "-f") keyFile = value();
    else if (a === "-O") {
      const option = value();
      if (option !== "hashalg=sha512") {
        throw new Error(`-O ${option}: the signature's hash is sha512, and nothing else is taken`);
      }
    } else if (a === "-U" || a === "-q") continue; // the key is elsewhere; quiet already
    else if (a.startsWith("-") && a !== "-") throw new Error(`${a} is not taken`);
    else files.push(a);
  }
  return { namespace, keyFile, files };
}

/** One request to the door at `path`, and its answer, or the sentence it refused with. */
async function ask(path: string, req: Record<string, unknown>): Promise<Record<string, unknown>> {
  let conn: Deno.UnixConn;
  try {
    conn = await Deno.connect({ transport: "unix", path });
  } catch (err) {
    throw new Error(`the door at ${path} cannot be reached: ${(err as Error).message}`);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const line = new TextEncoder().encode(JSON.stringify(req) + "\n");
    for (let at = 0; at < line.length;) at += await conn.write(line.subarray(at));
    const read = (async () => {
      const decoder = new TextDecoder();
      const buf = new Uint8Array(64 * 1024);
      let text = "";
      while (!text.includes("\n")) {
        const n = await conn.read(buf);
        if (n === null) throw new Error("the door hung up without an answer");
        text += decoder.decode(buf.subarray(0, n), { stream: true });
      }
      return JSON.parse(text.slice(0, text.indexOf("\n"))) as Record<string, unknown>;
    })();
    read.catch(() => {}); // a door given up on closes under the read
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`the door gave no answer in ${ANSWER_MS / 1000}s`)),
        ANSWER_MS,
      );
    });
    const res = await Promise.race([read, late]);
    if (!res.ok) throw new Error(String(res.error ?? "the door refused"));
    return res;
  } finally {
    clearTimeout(timer);
    conn.close();
  }
}

/** Sign what `ask` names through the door at `door`: each file to `<file>.sig`, or stdin to
 *  stdout. */
export async function sign(door: string | undefined, a: SignAsk): Promise<void> {
  if (a.namespace === undefined) throw new Error("-Y sign needs -n, the namespace");
  if (a.keyFile === undefined) throw new Error("-Y sign needs -f, the public key's file");
  if (!door) {
    throw new Error(
      "this shell reaches no agent's door: it signs only in an agent's shell while its " +
        "org runs",
    );
  }
  const key = (await Deno.readTextFile(a.keyFile)).trim();
  const signOne = async (payload: Uint8Array): Promise<string> => {
    const res = await ask(door, {
      op: "secret",
      name: "sign",
      input: { namespace: a.namespace, key, payload: encodeBase64(payload) },
    });
    const output = res.output as { signature?: unknown } | undefined;
    if (typeof output?.signature !== "string") throw new Error("the door answered no signature");
    return output.signature;
  };
  if (a.files.length === 0 || (a.files.length === 1 && a.files[0] === "-")) {
    const payload = new Uint8Array(await new Response(Deno.stdin.readable).arrayBuffer());
    await Deno.stdout.write(new TextEncoder().encode(await signOne(payload)));
    return;
  }
  for (const file of a.files) {
    await Deno.writeTextFile(`${file}.sig`, await signOne(await Deno.readFile(file)));
  }
}

if (import.meta.main) {
  const args = [...Deno.args];
  let door: string | undefined;
  if (args[0] === "--door") {
    door = args[1] || undefined;
    args.splice(0, 2);
  }
  try {
    await sign(door, parseSign(args));
  } catch (err) {
    // git prints what the program said; a line holding "usage:" it would read as an old
    // ssh-keygen's, so none does
    console.error(`liquen-sign: ${err instanceof Error ? err.message : String(err)}`);
    Deno.exit(1);
  }
}
