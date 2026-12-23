/**
 * bin/sign.test.ts — `liquen-sign`, run as git runs it: its command line, the verbs it
 * refuses, and a real git commit in an agent's shell signed through its door by a running
 * org, the signature checked from outside liquen.
 */

import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { TextLineStream } from "@std/streams";
import { parseSign } from "./sign.ts";
import { start } from "../raise.ts";
import { hasSshKeygen, scripted, sshKeygenVerifies, sshsigFault } from "../testing.ts";
import { asRoot } from "../users.ts";
import { storeAt } from "../store/mod.ts";
import { signingKeyOf } from "../secrets.ts";
import { denoDir } from "../exec/bash.ts";
import { poke, upsertAgent } from "../roster.ts";

const SIGN = new URL("./sign.ts", import.meta.url).pathname;

/** `liquen-sign` as git runs it, with this door (none: no door found). */
async function run(args: string[], door = ""): Promise<{ code: number; err: string }> {
  const o = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", SIGN, "--door", door, ...args],
    stdin: "null",
    stdout: "null",
    stderr: "piped",
  }).output();
  return { code: o.code, err: new TextDecoder().decode(o.stderr).trim() };
}

Deno.test("its command line is ssh-keygen's -Y sign, as git writes it", () => {
  assertEquals(parseSign(["-Y", "sign", "-n", "git", "-f", "/t/key", "-U", "/t/buf"]), {
    namespace: "git",
    keyFile: "/t/key",
    files: ["/t/buf"],
  });
  assertEquals(parseSign(["-Y", "sign", "-O", "hashalg=sha512", "-n", "git", "-f", "k"]).files, []);
  assertThrows(() => parseSign(["-n", "git"]), Error, "-Y sign is the one thing");
  assertThrows(() => parseSign(["-Y", "sign", "-f"]), Error, "-f takes a value");
  assertThrows(() => parseSign(["-Y", "sign", "-O", "hashalg=sha256"]), Error, "sha512");
  assertThrows(() => parseSign(["-Y", "sign", "-x"]), Error, "-x is not taken");
  assertThrows(() => parseSign(["-x", "-Y", "verify"]), Error, "-Y verify is not done here");
});

Deno.test("what checks a signature is refused at once, and a shell with no door signs nothing", async () => {
  for (
    const args of [
      ["-Y", "find-principals", "-f", "/allowed", "-s", "/sig"],
      ["-Y", "verify", "-f", "/allowed", "-I", "a", "-n", "git", "-s", "/sig"],
      ["-Y", "check-novalidate", "-n", "git", "-s", "/sig"],
    ]
  ) {
    const { code, err } = await run(args);
    assertEquals(code, 1);
    assertStringIncludes(err, `liquen-sign: -Y ${args[1]} is not done here`);
    assert(!err.includes("usage:"), err); // git reads that as an old ssh-keygen's
  }
  const none = await run(["-Y", "sign", "-n", "git", "-f", "/k", "/buf"]);
  assertEquals(none.code, 1);
  assertStringIncludes(none.err, "this shell reaches no agent's door");
});

/* ── end to end ─────────────────────────────────────────────────────────────────────────
 *
 * A running org, its config turning signing on for a1 and not a2; real git in their shells,
 * reached through the door as a script's bash call is. git runs `liquen-sign`, which asks
 * the door the shell's agent owns, and main signs with the key the vault holds. The
 * signature is checked by git and ssh-keygen where the machine has ssh-keygen, and read
 * from the format's own definition where it has not (an image with git and no OpenSSH). */

const hasGit = (() => {
  try {
    return new Deno.Command("git", { args: ["--version"], stdout: "null" }).outputSync().success;
  } catch {
    return false;
  }
})();

const hasBwrap = (() => {
  try {
    return new Deno.Command("bwrap", { args: ["--version"], stdout: "null" }).outputSync().success;
  } catch {
    return false;
  }
})();

/** An agent's door, by hand: one request, its answer. */
async function ask(dir: string, agent: string, req: Record<string, unknown>) {
  const conn = await Deno.connect({ transport: "unix", path: `${dir}/agents/${agent}/door.sock` });
  try {
    await conn.write(new TextEncoder().encode(JSON.stringify(req) + "\n"));
    const lines = conn.readable.pipeThrough(new TextDecoderStream())
      .pipeThrough(new TextLineStream());
    for await (const line of lines) {
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg.ok !== undefined) return msg;
    }
    throw new Error("the door hung up");
  } finally {
    try {
      conn.close();
    } catch { /* closed by the read's end */ }
  }
}

/** A command in an agent's shell, as a script's bash call: its output. */
async function sh(dir: string, agent: string, command: string): Promise<string> {
  // this machine's own git config, and its keys, are never read
  const prelude = "export HOME=$PWD/.home GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=Agent " +
    "GIT_AUTHOR_EMAIL=agent@example.invalid GIT_COMMITTER_NAME=Agent " +
    "GIT_COMMITTER_EMAIL=agent@example.invalid LC_ALL=C; mkdir -p .home; ";
  const r = await ask(dir, agent, {
    op: "call",
    tool: "bash",
    input: { command: prelude + command, wait: 120 },
  });
  assert(r.ok, JSON.stringify(r));
  const out = r.output;
  return (typeof out === "string" ? out : JSON.stringify(out)).trim();
}

/** A git object's own bytes and the ssh signature it carries: a commit's `gpgsig` header,
 *  out of the object; a tag's armor, after its message. */
function signedParts(kind: "commit" | "tag", raw: string): { payload: string; signature: string } {
  if (kind === "tag") {
    const at = raw.indexOf("-----BEGIN SSH SIGNATURE-----");
    return { payload: raw.slice(0, at), signature: raw.slice(at) };
  }
  const lines = raw.split("\n");
  const start = lines.findIndex((l) => l.startsWith("gpgsig "));
  let end = start + 1;
  while (lines[end]?.startsWith(" ")) end++;
  const signature = [lines[start].slice(7), ...lines.slice(start + 1, end).map((l) => l.slice(1))]
    .join("\n") + "\n";
  return { payload: [...lines.slice(0, start), ...lines.slice(end)].join("\n"), signature };
}

/** The object `rev` names in `repo`, read by this process's git. */
async function catFile(repo: string, kind: "commit" | "tag", rev: string): Promise<string> {
  const o = await new Deno.Command("git", {
    args: ["-c", `safe.directory=${repo}`, "-C", repo, "cat-file", kind, rev],
    env: { GIT_CONFIG_NOSYSTEM: "1", HOME: "/nonexistent" },
    stdout: "piped",
  }).output();
  assert(o.success);
  return new TextDecoder().decode(o.stdout);
}

/** Whether git itself, with ssh-keygen, takes `rev`'s signature as `publicKey`'s. */
async function gitVerifies(repo: string, kind: "commit" | "tag", rev: string, publicKey: string) {
  const allowed = await Deno.makeTempFile();
  try {
    await Deno.writeTextFile(allowed, `agent@example.invalid namespaces="git" ${publicKey}\n`);
    const o = await new Deno.Command("git", {
      args: [
        "-c",
        `safe.directory=${repo}`,
        "-c",
        `gpg.ssh.allowedSignersFile=${allowed}`,
        "-C",
        repo,
        `verify-${kind}`,
        rev,
      ],
      env: { GIT_CONFIG_NOSYSTEM: "1", HOME: "/nonexistent" },
      stdout: "null",
      stderr: "piped",
    }).output();
    return { ok: o.success, said: new TextDecoder().decode(o.stderr) };
  } finally {
    await Deno.remove(allowed);
  }
}

async function signsEndToEnd(sandbox: null | "bwrap") {
  const root = await Deno.makeTempDir();
  // as root the agents are users of their own, who walk to their folders through the org's
  // as through /app in the image
  if (asRoot()) await Deno.chmod(root, 0o755);
  await Deno.writeTextFile(
    `${root}/config.yaml`,
    JSON.stringify({
      ...(sandbox ? { deployment: { sandbox } } : {}),
      shared: { agents: { model: "claude-x", maxTokens: 1024 } },
      agents: { a1: { sign: true }, a2: {} },
    }),
  );
  const dir = `${root}/data`;
  const main = await start({ dir, root, debounceMs: 0 }, { transport: scripted([]).transport });
  try {
    // the key was made as the org came up, before a1's first commit
    const rows = await storeAt({ engine: "sqlite", dir, docs: "filesystem" }).vaultRows();
    const publicKey = (await rows.get(signingKeyOf("a1")))?.extra?.public_key as string;
    assertEquals(await rows.get(signingKeyOf("a2")), null);
    await rows.close();
    assert(publicKey?.startsWith("ssh-ed25519 "), publicKey);

    // what a1's shell is issued: its key named, the signer, every commit signed, and a tag
    // only when asked
    assertEquals(
      await sh(
        dir,
        "a1",
        "for k in gpg.format user.signingkey gpg.ssh.program commit.gpgsign; do " +
          "git config --get $k; done; git config --get tag.gpgsign || echo tag.gpgsign=unset",
      ),
      ["ssh", `key::${publicKey}`, `${dir}/system/libexec/liquen-sign`, "true", "tag.gpgsign=unset"]
        .join("\n"),
    );
    const made = await sh(
      dir,
      "a1",
      "git init -q -b main repo && cd repo && echo hi > a.txt && git add a.txt && " +
        "git commit -qm 'the first commit' && echo commit=$? && " +
        "git tag -s -m 'the first release' v1 && echo tag=$? && " +
        "git tag v0 && echo plain=$(git cat-file -t v0) && " +
        "git tag -m 'unsigned, annotated' v0.1 && " +
        "echo annotated=$(git cat-file tag v0.1 | grep -c 'BEGIN SSH SIGNATURE') && " +
        "git commit -q --amend -m 'the first commit, amended' && echo amend=$?",
    );
    // a plain tag stays lightweight and an annotated one unsigned: a tag is signed when asked
    assertEquals(made, "commit=0\ntag=0\nplain=commit\nannotated=0\namend=0", made);
    const repo = `${dir}/agents/a1/repo`;
    for (const [kind, rev] of [["commit", "HEAD"], ["tag", "v1"]] as const) {
      const { payload, signature } = signedParts(kind, await catFile(repo, kind, rev));
      const message = new TextEncoder().encode(payload);
      assertEquals(await sshsigFault(signature, publicKey, "git", message), null, kind);
      if (hasSshKeygen) {
        assert(await sshKeygenVerifies(signature, publicKey, "git", message), kind);
        const git = await gitVerifies(repo, kind, rev, publicKey);
        assert(git.ok, git.said);
        assertStringIncludes(git.said, 'Good "git" signature for agent@example.invalid');
      }
    }
    // a check git asks of the signer is refused at once, never waited on
    const shown = await sh(
      dir,
      "a1",
      "cd repo && printf 'x %s\\n' \"$(git config --get user.signingkey | cut -c6-)\" > ../allowed && " +
        "timeout 20 git -c gpg.ssh.allowedSignersFile=$PWD/../allowed log --show-signature -1 " +
        "2>&1; echo log=$?",
    );
    assertStringIncludes(shown, "checks no signature; ssh-keygen checks one");
    assertStringIncludes(shown, "the first commit, amended");
    assertStringIncludes(shown, "log=0");

    // a2 signs nothing: no signer is issued, its commit is plain, and its door refuses
    const plain = await sh(
      dir,
      "a2",
      'echo "${GIT_CONFIG_COUNT-unset}"; git init -q -b main repo && cd repo && ' +
        "git commit -q --allow-empty -m plain && git cat-file commit HEAD | grep -c gpgsig; " +
        `printf 'tree ${"0".repeat(40)}\\n\\nx\\n' > ../buf && ` +
        `echo '${publicKey}' > ../key && ` +
        `${dir}/system/libexec/liquen-sign -Y sign -n git -f ../key -U ../buf; echo sign=$?`,
    );
    assertEquals(
      plain,
      "unset\n0\nliquen-sign: signing is off for a2: agents.a2.sign (or shared.agents.sign) " +
        "turns it on\nsign=1",
    );
    if (asRoot() || sandbox === "bwrap") {
      // where the boundary is enforced, a2 cannot reach a1's door at all: as root its folder
      // is a1's alone, and a bubble's view holds no peer's folder
      const peer = await sh(
        dir,
        "a2",
        // the client itself, on the module cache the shims read, aimed at a1's door
        `cd repo && env DENO_DIR='${await denoDir()}' deno run --cached-only -A '${SIGN}' ` +
          `--door ${dir}/agents/a1/door.sock ` +
          "-Y sign -n git -f ../key ../buf; echo sign=$?",
      );
      assertStringIncludes(peer, `the door at ${dir}/agents/a1/door.sock cannot be reached`);
      assertStringIncludes(peer, "sign=1");
    }

    // turned on while the org runs: the key is made as main takes the change, and the
    // agent's next command signs with it
    await upsertAgent(root, main.log, "a2", { set: { sign: true } });
    assertEquals(await poke(root, { agent: "a2" }), "a2 changed");
    const vault = await storeAt({ engine: "sqlite", dir, docs: "filesystem" }).vaultRows();
    const a2Key = (await vault.get(signingKeyOf("a2")))?.extra?.public_key as string;
    await vault.close();
    assert(a2Key?.startsWith("ssh-ed25519 ") && a2Key !== publicKey, a2Key);
    assertEquals(
      await sh(
        dir,
        "a2",
        "cd repo && git commit -q --allow-empty -m 'now signed' && " +
          "git cat-file commit HEAD | grep -c '^gpgsig '",
      ),
      "1",
    );
    const { payload, signature } = signedParts(
      "commit",
      await catFile(`${dir}/agents/a2/repo`, "commit", "HEAD"),
    );
    assertEquals(
      await sshsigFault(signature, a2Key, "git", new TextEncoder().encode(payload)),
      null,
    );
  } finally {
    await main.stop();
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test({
  name:
    "a git commit and tag in an agent's shell are signed through its door, by the key the vault holds; a peer's are not",
  ignore: !hasGit,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: () => signsEndToEnd(null),
});

Deno.test({
  name: "…and the same from inside the agent's bubble, where a peer's door is out of view",
  ignore: !hasGit || !hasBwrap || asRoot(),
  sanitizeResources: false,
  sanitizeOps: false,
  fn: () => signsEndToEnd("bwrap"),
});
