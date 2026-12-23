/**
 * secrets.ts — the secrets service (DESIGN §9): what the root side does WITH a secret on an
 * agent's behalf, so the secret never reaches the agent's shell. The vault holds the secrets
 * (sealed at rest when `deployment.vaultKey` names a key); an operation is asked for by name,
 * for the agent the asking socket names, and answers with what the operation made, never
 * with the secret.
 *
 * The egress proxy is the same idea, kept where it is: it spends a token on a request the
 * agent makes, the token swapped in on the way out. This service is the shape a second use
 * takes when the secret is spent on bytes the agent hands over rather than on a request it
 * sends: the door's `secret` op (door.ts), `{op: "secret", name, input}`, answered here.
 *
 * Its operations:
 *
 *   sign   {namespace, payload, key?}  → {signature}: the armored ssh signature
 *          (PROTOCOL.sshsig) of `payload` (base64) in `namespace`, by the agent's own
 *          Ed25519 key — what `ssh-keygen -Y sign` writes, so git reads it as an ssh
 *          signature (`bin/sign.ts` is the program git runs). Only an agent whose `sign`
 *          setting is on signs; only in namespace `git`; only a git object, a commit, a tag
 *          or a push certificate, of at most `SIGN_MOST_BYTES`; and when `key` names one, only
 *          when it is the agent's. Every signature, and every refusal, is said in the run log
 *          with the agent and what was signed: the object's kind, the headers that say what it
 *          is (a commit's tree, parents, author and committer), and its subject line (a push
 *          certificate's first ref update). The run log is the record, and the only one: it
 *          is bounded (runlog.ts), so its oldest lines, signatures among them, are let go.
 *
 * The agent's key is a vault row of its own, `sign:<agent>`, owned by the agent so its
 * removal takes it: the private key (PKCS #8) a secret field, sealed like every other, and the
 * public key in `extra`, which is never sealed and which `liquen status` prints. It is made
 * the first time it is asked for with signing on, which main does when signing turns on for
 * the agent (boot, and the reconcile after a reload), so its public half can be registered
 * before the agent's first commit. Turning signing off keeps it.
 */

import { decodeBase64, encodeBase64 } from "@std/encoding/base64";
import type { Credentials } from "./store/credentials.ts";
import type { Json } from "./types.ts";
import { newKey, sameKey, sshsig } from "./sshsig.ts";

/** The vault row an agent's signing key is kept in. */
export const signingKeyOf = (agentId: string): string => `sign:${agentId}`;

/** The one namespace the service signs in: git's. */
export const SIGN_NAMESPACE = "git";

/** The most a payload to sign may weigh: a commit or a tag is its headers and its message,
 *  kilobytes, and this holds any real one while bounding what a shell can hand the root side
 *  to hash and read. */
export const SIGN_MOST_BYTES = 1024 * 1024;

/** How much of a header value, or of a subject, a log line carries. */
const SAID_CHARS = 200;

export interface SecretsDeps {
  /** The vault (sealed.ts): main's own handle. */
  creds: Pick<Credentials, "get" | "put">;
  /** Whether the agent's commits are signed (the `sign` setting), read at each use. */
  signs(agentId: string): boolean;
  /** Where each operation is said: main's stderr, which is the run log. */
  say?(line: string): void;
}

export interface Secrets {
  /** Operation `name` for `agentId`, the agent the socket that asked names. Throws a
   *  sentence the caller is answered with. */
  operate(agentId: string, name: string, input: unknown): Promise<Json>;
  /** The agent's public signing key when it signs, made the first time it is asked for;
   *  null when signing is off for it. */
  signingKey(agentId: string): Promise<string | null>;
}

/** A git object, as the log says it: its kind, the headers that say what it is, and its
 *  subject line. */
export interface GitObject {
  kind: "commit" | "tag" | "push certificate";
  headers: [string, string][];
  subject: string;
}

/** The headers each kind is told by, in the order the object holds them. */
const TOLD: Record<GitObject["kind"], string[]> = {
  commit: ["tree", "parent", "author", "committer"],
  tag: ["object", "type", "tag", "tagger"],
  "push certificate": ["pusher", "pushee"],
};

/** What a payload is as a git object, or null when it is none: a commit opens on its tree, a
 *  tag on the object it tags, a push certificate on its version. */
export function gitObject(payload: Uint8Array): GitObject | null {
  const text = new TextDecoder().decode(payload);
  const split = text.indexOf("\n\n");
  const head = (split < 0 ? text : text.slice(0, split)).split("\n");
  const body = split < 0 ? "" : text.slice(split + 2);
  const kind: GitObject["kind"] | null = /^tree [0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head[0])
    ? "commit"
    : /^object [0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head[0])
    ? "tag"
    : /^certificate version \S+$/.test(head[0])
    ? "push certificate"
    : null;
  if (kind === null) return null;
  const headers: [string, string][] = [];
  for (const line of head) {
    if (line.startsWith(" ")) continue; // a multi-line header's continuation
    const at = line.indexOf(" ");
    const name = at < 0 ? line : line.slice(0, at);
    if (TOLD[kind].includes(name)) headers.push([name, at < 0 ? "" : line.slice(at + 1)]);
  }
  return { kind, headers, subject: body.split("\n", 1)[0].trim() };
}

/** Text a shell wrote, made safe for one line of the log: no control character, and cut. */
function said(text: string): string {
  // deno-lint-ignore no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, "?");
  return clean.length > SAID_CHARS ? `${clean.slice(0, SAID_CHARS)}…` : clean;
}

/** One line for the log: the object's kind, its headers and its subject. */
export function summary(o: GitObject): string {
  const parts = o.headers.map(([name, value]) => `${name} ${said(value)}`);
  return [o.kind, ...parts, JSON.stringify(said(o.subject))].join(" · ");
}

export function createSecrets(deps: SecretsDeps): Secrets {
  const say = deps.say ?? ((line: string) => console.error(line));
  // one key made at a time per agent: two asks at once find the same key
  const making = new Map<string, Promise<{ publicKey: string; pkcs8: Uint8Array }>>();

  const keyOf = (agentId: string): Promise<{ publicKey: string; pkcs8: Uint8Array }> => {
    const known = making.get(agentId);
    if (known) return known;
    const made = (async () => {
      const key = signingKeyOf(agentId);
      const row = await deps.creds.get(key);
      const publicKey = row?.extra?.public_key;
      if (row && typeof publicKey === "string" && row.value.private_key) {
        return { publicKey, pkcs8: decodeBase64(row.value.private_key) };
      }
      const fresh = await newKey(`${agentId}@liquen`);
      await deps.creds.put({
        key,
        agentId,
        value: { private_key: encodeBase64(fresh.pkcs8) },
        extra: { public_key: fresh.publicKey },
      });
      say(`[sign] ${agentId}: a signing key made, ${fresh.publicKey}`);
      return fresh;
    })().finally(() => making.delete(agentId));
    making.set(agentId, made);
    return made;
  };

  const sign = async (agentId: string, input: Record<string, unknown>): Promise<Json> => {
    if (!deps.signs(agentId)) {
      throw new Error(
        `signing is off for ${agentId}: agents.${agentId}.sign (or shared.agents.sign) turns ` +
          "it on",
      );
    }
    if (input.namespace !== SIGN_NAMESPACE) {
      throw new Error(
        `signs in namespace ${SIGN_NAMESPACE} alone, not ${JSON.stringify(input.namespace)}`,
      );
    }
    const encoded = input.payload;
    if (typeof encoded !== "string" || encoded === "") {
      throw new Error("sign needs the payload, base64");
    }
    // past the cap before it is decoded: four characters carry three bytes
    if (encoded.length > Math.ceil(SIGN_MOST_BYTES / 3) * 4) {
      throw new Error(`a payload past ${SIGN_MOST_BYTES} bytes is not signed`);
    }
    let payload: Uint8Array;
    try {
      payload = decodeBase64(encoded);
    } catch {
      throw new Error("the payload is not base64");
    }
    if (payload.length > SIGN_MOST_BYTES) {
      throw new Error(`a payload past ${SIGN_MOST_BYTES} bytes is not signed`);
    }
    const object = gitObject(payload);
    if (object === null) {
      throw new Error("signs a git commit, tag or push certificate alone, and this is none");
    }
    const { publicKey, pkcs8 } = await keyOf(agentId);
    if (
      input.key !== undefined && !(typeof input.key === "string" && sameKey(input.key, publicKey))
    ) {
      throw new Error(
        `git names the key ${said(String(input.key))}, and ${agentId} signs with ${publicKey}: ` +
          "the user.signingkey its shell is issued is the one it signs with",
      );
    }
    const signature = await sshsig(pkcs8, publicKey, SIGN_NAMESPACE, payload);
    say(`[sign] ${agentId} signed a ${summary(object)}`);
    return { signature };
  };

  const operations: Record<
    string,
    (agentId: string, input: Record<string, unknown>) => Promise<Json>
  > = { sign };

  return {
    async operate(agentId, name, input) {
      const op = Object.hasOwn(operations, name) ? operations[name] : undefined;
      try {
        if (!op) {
          throw new Error(
            `no secret operation ${JSON.stringify(name)}: the service offers ` +
              Object.keys(operations).join(", "),
          );
        }
        if (typeof input !== "object" || input === null || Array.isArray(input)) {
          throw new Error(`${name} takes a JSON object`);
        }
        return await op(agentId, input as Record<string, unknown>);
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        say(`[${op ? name : "secret"}] ${agentId} refused: ${why}`);
        throw err;
      }
    },
    async signingKey(agentId) {
      if (!deps.signs(agentId)) return null;
      return (await keyOf(agentId)).publicKey;
    },
  };
}
