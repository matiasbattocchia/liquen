/**
 * testing.ts — the scripted model edge. Test-only; nothing in the harness imports it.
 *
 * Since nu calls `mu` directly and mu calls a `ModelTransport`, the transport IS the seam a
 * test injects at (main takes one, and it travels down the chain untouched). That's one layer
 * lower than the old scripted `step`, and better for it: the canned response goes through mu's
 * real parsing, so a test exercises content-block handling instead of mocking past it.
 *
 * Beside it, the checks a test runs on an ssh signature (secrets.ts) from outside the code
 * that writes one: ssh-keygen's where the machine has it, and a reading of the format's own
 * where it does not, as in an image with git and no OpenSSH.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { Emit } from "./types.ts";
import { type Emission, type ModelTransport, mu, type StepCall } from "./mu.ts";
import { SILENCE } from "./render.ts";
import type { Registry } from "./store/agents.ts";
import { openLog } from "./store/log.ts";

/** These agents as rows of the roster, where they are not yet: a row that names an agent —
 *  a connection, a membership, a key, a verdict — needs the agent to exist. */
export async function members(
  log: Pick<Registry, "agents" | "putAgents">,
  ...ids: string[]
): Promise<void> {
  const have = new Set((await log.agents()).map((a) => a.agentId));
  await log.putAgents(
    ids.filter((id) => !have.has(id)).map((agentId) => ({ agentId, mind: `mind@${agentId}` })),
  );
}

/** The same, on the store under a data root, through a handle of this call's own: for a
 *  test that opens only the vault. */
export async function membersAt(dir: string, ...ids: string[]): Promise<void> {
  const log = await openLog(`${dir}/log`);
  try {
    await members(log, ...ids);
  } finally {
    await log.close();
  }
}

/** An `Emission[]` as the model would actually have sent it: real content blocks. */
export function canned(
  emissions: Emission[],
  stop: Anthropic.StopReason = "end_turn",
  usage: Partial<Anthropic.Usage> = {},
): Anthropic.Message {
  let n = 0;
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-test",
    stop_sequence: null,
    stop_reason: stop,
    usage: { input_tokens: 1, output_tokens: 1, ...usage } as Anthropic.Usage,
    content: emissions.map((em) =>
      em.kind === "thinking"
        ? { type: "thinking", thinking: em.thinking, signature: em.signature }
        : em.kind === "redacted_thinking"
        ? { type: "redacted_thinking", data: em.data }
        : em.kind === "assistant"
        ? { type: "text", text: em.text, citations: null }
        : { type: "tool_use", id: `toolu_${++n}`, name: em.name, input: em.input }
    ) as Anthropic.ContentBlock[],
  } as Anthropic.Message;
}

/** A transport that hands back the script in order, then keeps closing with the `SILENCE`
 *  sentinel — the compliant model's terse close (§5): every turn publishes, so its batch
 *  wakes whoever bounced off its lease. `calls` counts model calls. */
export function scripted(
  script: (Anthropic.Message | Error)[],
): { transport: ModelTransport; calls: () => number } {
  let n = 0;
  return {
    transport: (_params, emit) => {
      n++;
      const next = script.shift() ?? canned([{ kind: "assistant", text: SILENCE }]);
      if (next instanceof Error) return Promise.reject(next);
      for (const block of next.content) {
        if (block.type === "text") emit?.({ kind: "text", text: block.text });
      }
      return Promise.resolve(next);
    },
    calls: () => n,
  };
}

/** A `StepCall` over a transport — what nu hands down to whoever needs a model call, with
 *  no ladder around it: one attempt, so a test's script is exactly what the caller sees. */
export function stepping(transport: ModelTransport, emit?: Emit): StepCall {
  return async (step) => ({ ...await mu(step, transport, emit), tries: 1 });
}

/* ── ssh signatures, checked from outside sshsig.ts ─────────────────────────────────────── */

/** Whether this machine has ssh-keygen: where it does, a test checks a signature with it. */
export const hasSshKeygen = (() => {
  try {
    new Deno.Command("ssh-keygen", { args: ["-?"], stdout: "null", stderr: "null" }).outputSync();
    return true;
  } catch {
    return false;
  }
})();

/** Whether `ssh-keygen -Y verify` takes `armored` as `publicKey`'s signature of `message` in
 *  `namespace`, the key the one allowed signer. */
export async function sshKeygenVerifies(
  armored: string,
  publicKey: string,
  namespace: string,
  message: Uint8Array,
): Promise<boolean> {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${dir}/allowed`, `signer namespaces="${namespace}" ${publicKey}\n`);
    await Deno.writeTextFile(`${dir}/sig`, armored);
    const child = new Deno.Command("ssh-keygen", {
      args: [
        "-Y",
        "verify",
        "-f",
        `${dir}/allowed`,
        "-I",
        "signer",
        "-n",
        namespace,
        "-s",
        `${dir}/sig`,
      ],
      stdin: "piped",
      stdout: "null",
      stderr: "null",
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(message);
    await writer.close();
    return (await child.status).success;
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** An ssh signature checked the way `ssh-keygen -Y verify` checks one, read here from
 *  PROTOCOL.sshsig and nothing of sshsig.ts, for a machine with no ssh-keygen: the armor,
 *  the preamble and version, the signer's key, the namespace, sha512, and an Ed25519
 *  signature over the signed data that verifies. A reason it does not, or null. */
export async function sshsigFault(
  armored: string,
  publicKey: string,
  namespace: string,
  message: Uint8Array,
): Promise<string | null> {
  const m = armored.match(
    /^-----BEGIN SSH SIGNATURE-----\n([A-Za-z0-9+/=\n]+)\n-----END SSH SIGNATURE-----\n?$/,
  );
  if (!m) return "not armored as an ssh signature";
  const blob = Uint8Array.from(atob(m[1].replaceAll("\n", "")), (c) => c.charCodeAt(0));
  let at = 0;
  const bytes = (n: number) => {
    if (at + n > blob.length) throw new Error("short");
    return blob.slice(at, at += n);
  };
  const u32 = () => new DataView(bytes(4).buffer).getUint32(0);
  const field = () => bytes(u32());
  const text = (b: Uint8Array) => new TextDecoder().decode(b);
  const inner = (b: Uint8Array) => {
    const v = new DataView(b.buffer);
    const out: Uint8Array[] = [];
    for (let i = 0; i < b.length;) {
      const n = v.getUint32(i);
      out.push(b.slice(i + 4, i + 4 + n));
      i += 4 + n;
    }
    return out;
  };
  try {
    if (text(bytes(6)) !== "SSHSIG") return "no SSHSIG preamble";
    if (u32() !== 1) return "not version 1";
    const key = field();
    if (text(field()) !== namespace) return "another namespace";
    field(); // reserved
    if (text(field()) !== "sha512") return "not sha512";
    const sig = inner(field());
    if (at !== blob.length) return "bytes after the signature";
    const [type, raw] = inner(key);
    const b64 = publicKey.trim().split(/\s+/)[1];
    if (text(type) !== "ssh-ed25519" || btoa(String.fromCharCode(...key)) !== b64) {
      return "signed by another key";
    }
    if (text(sig[0]) !== "ssh-ed25519" || sig[1].length !== 64) return "not an Ed25519 signature";
    const str = (b: Uint8Array) => {
      const out = new Uint8Array(4 + b.length);
      new DataView(out.buffer).setUint32(0, b.length);
      out.set(b, 4);
      return out;
    };
    const enc = (s: string) => new TextEncoder().encode(s);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-512", message as BufferSource));
    const signed = [
      enc("SSHSIG"),
      str(enc(namespace)),
      str(new Uint8Array()),
      str(enc("sha512")),
      str(digest),
    ];
    const data = new Uint8Array(signed.reduce((n, p) => n + p.length, 0));
    signed.reduce((o, p) => (data.set(p, o), o + p.length), 0);
    const verifier = await crypto.subtle.importKey(
      "raw",
      raw as BufferSource,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify({ name: "Ed25519" }, verifier, sig[1] as BufferSource, data)
      ? null
      : "the signature does not verify";
  } catch {
    return "a field runs past the blob";
  }
}
