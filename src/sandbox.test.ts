/**
 * sandbox: the local provider — one ground per agent, one shell per session, the file
 * scope beside it, and a close that leaves nothing running.
 */

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { openLocalSandbox, withGitConfig } from "./sandbox.ts";
import { storeAt } from "./store/mod.ts";
import { membersAt } from "./testing.ts";
import { GRANT_HOSTS } from "./connect/github/connect.ts";
import { openCA } from "./proxy/ca.ts";
import { signerAt } from "./exec/bash.ts";
import { findPasta } from "./exec/bubble.ts";

Deno.test("a session's shell is its own and kept, and starts in the agent's folder", async () => {
  const dir = await Deno.makeTempDir();
  const sandbox = await openLocalSandbox(dir, {
    store: storeAt({ engine: "sqlite", dir, docs: "filesystem" }),
    agents: ["a1"],
  });
  try {
    const mind = sandbox.forAgent("a1").session("mind");
    const build = sandbox.forAgent("a1").session("build");
    const live = new AbortController().signal;
    await build.exec.bash.execute({ command: "sleep 30 &" }, live);
    const jobs = async (s: typeof mind) =>
      (await s.ambient()).filter((l) => l.startsWith("background — 1 job")).length;
    // the same session again is the same shell, its job with it; the sibling has none
    assertEquals(await jobs(sandbox.forAgent("a1").session("build")), 1);
    assertEquals(await jobs(mind), 0);
    for (const s of [mind, build]) {
      assertEquals((await s.ambient())[0], `cwd: ${dir}/agents/a1`);
      assertEquals(s.home, `${dir}/agents/a1`);
    }
    // the files port is the ground's: the agent's folder rides, the substrate is refused;
    // a relative reference is from the agent's folder
    await Deno.writeTextFile(`${dir}/agents/a1/note.md`, "mine");
    assertEquals((await mind.files.resolve("note.md")).named, "note.md");
    await Deno.writeTextFile(`${dir}/log/log.db`, "x");
    await assertRejects(() => build.files.resolve(`${dir}/log/log.db`), Error, "outside");
    assertThrows(() => sandbox.forAgent("nobody"), Error, "no ground prepared");
  } finally {
    await sandbox.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the shell speaks through the proxy's pocket, in the org's locale and on its clock", async () => {
  const dir = await Deno.makeTempDir();
  const sandbox = await openLocalSandbox(dir, {
    store: storeAt({ engine: "sqlite", dir, docs: "filesystem" }),
    agents: ["a1"],
    locale: () => "es_AR.UTF-8",
    timezone: () => "Asia/Tokyo",
  });
  try {
    const { exec } = sandbox.forAgent("a1").session("mind");
    const out = await exec.bash.execute(
      {
        command: "echo $LANG; echo $HTTPS_PROXY; test -r $SSL_CERT_FILE && echo trusted; " +
          'test "$HTTP_PROXY" = "$HTTPS_PROXY" && test "$http_proxy" = "$HTTPS_PROXY" && ' +
          'test -z "${NO_PROXY+set}" && echo plain-too; ' +
          "echo $TZ; deno eval 'console.log(Intl.DateTimeFormat().resolvedOptions().timeZone)'",
      },
      new AbortController().signal,
    );
    const text = typeof out === "string" ? out : (out as { output: string }).output;
    // the proxy URL names the agent by a nonce of its own
    assert(/^es_AR\.UTF-8\nhttp:\/\/a1:[0-9a-f]{32}@127\.0\.0\.1:\d+\n/.test(text), text);
    assert(text.includes("\ntrusted"), text);
    // plain HTTP goes through it as well, and nothing is left out of it
    assert(text.includes("\nplain-too"), text);
    // a program the agent runs reads the zone by itself: no flag, no variable of its own
    assert(text.includes("\nAsia/Tokyo\nAsia/Tokyo"), text);
  } finally {
    await sandbox.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a shell spends its own grant by the variable's name, and keeps reaching the proxy past a restart", async () => {
  const dir = await Deno.makeTempDir();
  // a local service the grant is declared for, port and all, so its token rides plain HTTP
  const origin = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    (req) => new Response(req.headers.get("authorization") ?? "-"),
  );
  const authority = `127.0.0.1:${origin.addr.port}`;
  const store = storeAt({ engine: "sqlite", dir, docs: "filesystem" });
  await membersAt(dir, "a1", "a2");
  const vault = await store.vault();
  await vault.put({
    key: "token:crm:a1",
    agentId: "a1",
    value: { token: "REAL" },
    extra: { env: "CRM_TOKEN", hosts: [authority] },
  });
  await vault.close();
  const curl = (sandbox: Awaited<ReturnType<typeof openLocalSandbox>>, agent: string) =>
    sandbox.forAgent(agent).session("mind").exec.bash.execute(
      {
        command: 'echo "$CRM_TOKEN|$NODE_USE_ENV_PROXY|$HTTPS_PROXY"; ' +
          `curl -s -H "Authorization: Bearer sentinel-CRM_TOKEN" http://${authority}/x`,
      },
      new AbortController().signal,
    ).then((out) => typeof out === "string" ? out : (out as { output: string }).output);
  try {
    let sandbox = await openLocalSandbox(dir, { store, agents: ["a1", "a2"] });
    const [said, spent] = (await curl(sandbox, "a1")).split("\n");
    const [placeholder, node, url] = said.split("|");
    assertEquals([placeholder, node, spent], ["sentinel-CRM_TOKEN", "1", "Bearer REAL"]);
    // a peer reaching for a1's variable is refused, and never reaches the service
    assertEquals(
      (await curl(sandbox, "a2")).split("\n")[1],
      "liquen proxy: CRM_TOKEN is no grant of a2's",
    );
    await sandbox.close();
    // the next harness answers at the same address, to the same nonce, from a state and a
    // key it finds under system/, where every shell reads, and moves out of it
    for (const f of ["proxy.json", "ca.key"]) {
      await Deno.rename(`${dir}/log/${f}`, `${dir}/system/${f}`);
    }
    sandbox = await openLocalSandbox(dir, { store, agents: ["a1", "a2"] });
    const [again, spentAgain] = (await curl(sandbox, "a1")).split("\n");
    assertEquals(again.split("|")[2], url);
    assertEquals(spentAgain, "Bearer REAL");
    assertEquals((await Deno.stat(`${dir}/log/proxy.json`)).mode! & 0o777, 0o600);
    for (const f of ["proxy.json", "ca.key"]) {
      assertEquals(await Deno.stat(`${dir}/system/${f}`).catch(() => null), null);
    }
    await sandbox.close();
  } finally {
    await origin.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an agent's shell inherits the variables it exports, as the harness holds them at the call", async () => {
  const dir = await Deno.makeTempDir();
  const sandbox = await openLocalSandbox(dir, {
    store: storeAt({ engine: "sqlite", dir, docs: "filesystem" }),
    agents: ["a1", "a2"],
    exports: (agentId) => agentId === "a1" ? ["LIQUEN_TEST_DISPLAY", "LIQUEN_TEST_UNSET"] : [],
  });
  const say = async (agent: string) => {
    const out = await sandbox.forAgent(agent).session("mind").exec.bash.execute(
      { command: 'echo "[$LIQUEN_TEST_DISPLAY] [${LIQUEN_TEST_UNSET-unset}]"' },
      new AbortController().signal,
    );
    return (typeof out === "string" ? out : (out as { output: string }).output).trim();
  };
  try {
    Deno.env.set("LIQUEN_TEST_DISPLAY", ":0");
    assertEquals(await say("a1"), "[:0] [unset]");
    assertEquals(await say("a2"), "[] [unset]"); // another agent's export is not its own
    Deno.env.set("LIQUEN_TEST_DISPLAY", ":1");
    assertEquals(await say("a1"), "[:1] [unset]");
  } finally {
    Deno.env.delete("LIQUEN_TEST_DISPLAY");
    await sandbox.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a ground is added and removed while the sandbox stands: one agent's shells end, no one else's", async () => {
  const dir = await Deno.makeTempDir();
  const sandbox = await openLocalSandbox(dir, {
    store: storeAt({ engine: "sqlite", dir, docs: "filesystem" }),
    agents: ["a1"],
  });
  try {
    assertThrows(() => sandbox.forAgent("a2"), Error, "no ground prepared");
    await sandbox.add("a2");
    await sandbox.add("a2"); // a ground already there stands
    const peer = sandbox.forAgent("a1").session("mind");
    const mine = sandbox.forAgent("a2").session("mind");
    assertEquals((await mine.ambient())[0], `cwd: ${dir}/agents/a2`);
    const state = () => Deno.readTextFile(`${dir}/log/proxy.json`).then(JSON.parse);
    await mine.exec.bash.execute({ command: "true" }, new AbortController().signal);
    assertEquals(Object.keys((await state()).nonces), ["a2"]);
    await sandbox.remove("a2");
    assertThrows(() => sandbox.forAgent("a2"), Error, "no ground prepared");
    assertEquals(Object.keys((await state()).nonces), []); // its way out is gone with it
    assertEquals((await peer.ambient())[0], `cwd: ${dir}/agents/a1`);
  } finally {
    await sandbox.close();
    await Deno.remove(dir, { recursive: true });
  }
});

/** The loopback a shell on a network of its own reaches without the proxy. */
const LOCAL = "localhost,127.0.0.1,::1";

const hasBwrap = (() => {
  try {
    return new Deno.Command("bwrap", { args: ["--version"], stdout: "null", stderr: "null" })
      .outputSync().success;
  } catch {
    return false;
  }
})();

Deno.test({
  name:
    "in a bubble, a shell spends its own grant over TLS through the proxy, and reads neither a peer's nonce nor the CA's key",
  ignore: !hasBwrap,
  async fn() {
    const org = await Deno.realPath(await Deno.makeTempDir());
    const dir = `${org}/data`;
    await Deno.mkdir(`${dir}/log`, { recursive: true });
    // the host a1's grant names, reached by rerouting the runtime fetch the proxy
    // re-originates with; everything before that last hop is the shipped path
    const origin = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen: () => {} },
      (req) => new Response(req.headers.get("authorization") ?? "-"),
    );
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.host === "crm.example.test"
        ? realFetch(`http://127.0.0.1:${origin.addr.port}${url.pathname}`, init)
        : realFetch(input, init);
    }) as typeof fetch;
    const store = storeAt({ engine: "sqlite", dir, docs: "filesystem" });
    await membersAt(dir, "a1", "a2");
    const vault = await store.vault();
    await vault.put({
      key: "token:crm:a1",
      agentId: "a1",
      value: { token: "REAL" },
      extra: { env: "CRM_TOKEN", hosts: ["crm.example.test"] },
    });
    await vault.close();
    const sandbox = await openLocalSandbox(dir, { store, agents: ["a1", "a2"], bubble: true });
    const run = (agent: string, command: string) =>
      sandbox.forAgent(agent).session("mind").exec.bash.execute(
        { command },
        new AbortController().signal,
      ).then((out) => (typeof out === "string" ? out : (out as { output: string }).output).trim());
    try {
      // a2's nonce, as its own shell is handed it, and kept by the harness on disk
      const theirs = (await run("a2", 'echo "$HTTPS_PROXY"')).match(/^http:\/\/a2:(\w{32})@/)![1];
      assert((await Deno.readTextFile(`${dir}/log/proxy.json`)).includes(theirs));
      // on a network of its own, the shell reaches a server of its own on its loopback
      // without the proxy, which dials this machine's. The server it kills is waited for: a
      // call that ends before its job has gone says it left it running
      if (findPasta()) {
        assertEquals(await run("a1", 'echo "$NO_PROXY $no_proxy"'), `${LOCAL} ${LOCAL}`);
        assertEquals(
          await run(
            "a1",
            'deno eval \'Deno.serve({ hostname: "127.0.0.1", port: 8765, onListen() {} }, ' +
              '() => new Response("mine"))\' >/dev/null 2>&1 & ' +
              "for i in $(seq 50); do curl -s -o /dev/null http://127.0.0.1:8765/ && break; " +
              "sleep 0.1; done; curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8765/; " +
              "kill %1; wait %1 2>/dev/null || true",
          ),
          "200",
        );
      }
      // the leaf is the liquen CA's, trusted through the bundle; the nonce names a1
      assertEquals(
        await run(
          "a1",
          "curl -sS -H 'Authorization: Bearer sentinel-CRM_TOKEN' https://crm.example.test/x",
        ),
        "Bearer REAL",
      );
      // nothing in a1's view holds a2's nonce or a private key: each is said in two
      // halves, so the call itself, kept in a1's folder, holds neither
      const [head, tail] = [theirs.slice(0, 16), theirs.slice(16)];
      assertEquals(
        await run(
          "a1",
          `grep -rlsF -e "${head}""${tail}" -e "PRIVATE"" KEY" ${dir}; ` +
            `test -r ${dir}/system/ca.pem && echo certificate; ` +
            `test -e ${dir}/system/proxy.json || echo no-state; ` +
            `test -e ${dir}/system/ca.key || echo no-key; test -e ${dir}/log || echo no-log`,
        ),
        "certificate\nno-state\nno-key\nno-log",
      );
    } finally {
      await sandbox.close();
      globalThis.fetch = realFetch;
      await origin.shutdown();
      await Deno.remove(org, { recursive: true });
    }
  },
});

Deno.test("git's config list in the environment is extended, never replaced", () => {
  const exported = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "Ana",
  };
  assertEquals(withGitConfig(exported, [["credential.https://x.helper", "!h"]]), {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "Ana",
    GIT_CONFIG_KEY_1: "credential.https://x.helper",
    GIT_CONFIG_VALUE_1: "!h",
  });
  assertEquals(withGitConfig({ PATH: "/bin" }, []), { PATH: "/bin" });
  // a count git would refuse stays as it is, for git to say
  assertEquals(withGitConfig({ GIT_CONFIG_COUNT: "x" }, [["a.b", "c"]]), { GIT_CONFIG_COUNT: "x" });
});

Deno.test("an agent that signs is issued git's signing list after its own; one whose key cannot be read, none", async () => {
  const dir = await Deno.makeTempDir();
  const keys: Record<string, () => Promise<string | null>> = {
    a1: () => Promise.resolve("ssh-ed25519 AAAAKEY a1@liquen"),
    a2: () => Promise.resolve(null), // signing off
    a3: () => Promise.reject(new Error("the vault is closed")),
  };
  Deno.env.set("GIT_CONFIG_COUNT", "1");
  Deno.env.set("GIT_CONFIG_KEY_0", "user.name");
  Deno.env.set("GIT_CONFIG_VALUE_0", "A One");
  const sandbox = await openLocalSandbox(dir, {
    store: storeAt({ engine: "sqlite", dir, docs: "filesystem" }),
    agents: ["a1", "a2", "a3"],
    exports: () => ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"],
    signingKey: (agentId) => keys[agentId](),
  });
  try {
    const list = async (agentId: string) => {
      const out = await sandbox.forAgent(agentId).session("mind").exec.bash.execute(
        {
          command:
            'for i in $(seq 0 $((GIT_CONFIG_COUNT - 1))); do eval "echo \\$GIT_CONFIG_KEY_$i=\\$GIT_CONFIG_VALUE_$i"; done',
        },
        new AbortController().signal,
      );
      return (typeof out === "string" ? out : (out as { output: string }).output).trim();
    };
    assertEquals(
      await list("a1"),
      [
        "user.name=A One",
        "gpg.format=ssh",
        "user.signingkey=key::ssh-ed25519 AAAAKEY a1@liquen",
        `gpg.ssh.program=${signerAt(dir)}`,
        "commit.gpgsign=true",
      ].join("\n"),
    );
    assertEquals(await list("a2"), "user.name=A One");
    assertEquals(await list("a3"), "user.name=A One");
    // the signer is laid where git is pointed, and off the shells' PATH
    assert((await Deno.stat(signerAt(dir))).mode! & 0o111);
    assertEquals(await Deno.stat(`${dir}/system/bin/liquen-sign`).catch(() => null), null);
  } finally {
    for (const k of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) {
      Deno.env.delete(k);
    }
    await sandbox.close();
    await Deno.remove(dir, { recursive: true });
  }
});

/* ── git over HTTPS through the proxy, end to end ───────────────────────────────────────
 *
 * The real sandbox (its proxy, its trust bundle, the env its shells are issued) and the real
 * git and gh in an agent's shell, against a stand-in for github.com: `git http-backend` over
 * a few bare repos, reached by rerouting the runtime fetch the proxy re-originates with.
 * Everything up to that last hop is the shipped path: the CONNECT, the leaf, the helper, the
 * Basic decode and the swap. The token is a fake one. */

/** Whether this machine has git and its smart-HTTP backend. */
const hasGit = (() => {
  try {
    const o = new Deno.Command("git", { args: ["--exec-path"], stdout: "piped", stderr: "null" })
      .outputSync();
    Deno.statSync(`${new TextDecoder().decode(o.stdout).trim()}/git-http-backend`);
    return o.success;
  } catch {
    return false;
  }
})();

/** The token the stand-in takes, and the only one there is. */
const FAKE = "fake-gh-token-0123456789";

/** A request an origin answered, with the credential it arrived with (Basic decoded). */
interface Hit {
  method: string;
  path: string;
  auth: string | null;
  status: number;
}

/** A git host: `git http-backend` over the bare repos under `root`, and a GraphQL stub enough
 *  for `gh repo clone`. A read of a repo `open` names needs no credential; every other request
 *  is held to FAKE, as Basic's password, Bearer or `token`, and challenged for Basic. */
function gitHost(root: string, open: (path: string) => boolean, hits: Hit[]) {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const header = req.headers.get("authorization");
    const basic = header?.match(/^Basic (\S+)$/)?.[1];
    const auth = basic !== undefined ? atob(basic) : header;
    const token = auth?.match(/^(?:Bearer |token |[^:]*:)(.*)$/)?.[1];
    const pushing = `${url.pathname}${url.search}`.includes("receive-pack");
    const hit = (status: number) => {
      hits.push({ method: req.method, path: url.pathname, auth, status });
      return status;
    };
    if (token !== FAKE && !(open(url.pathname) && !pushing)) {
      await req.body?.cancel();
      return new Response("bad credentials\n", {
        status: hit(401),
        headers: { "www-authenticate": 'Basic realm="GitHub"' },
      });
    }
    if (url.pathname === "/graphql") {
      const body = await req.text();
      const owner = body.match(/"owner":"([^"]+)"/)?.[1] ?? "o";
      const name = body.match(/"name":"([^"]+)"/)?.[1] ?? "private";
      hit(200);
      return Response.json({
        data: {
          repository: {
            id: "R_1",
            name,
            owner: { login: owner },
            hasIssuesEnabled: true,
            hasWikiEnabled: false,
            description: "",
            viewerPermission: "WRITE",
            defaultBranchRef: { name: "main" },
            parent: null,
            isPrivate: true,
            url: `https://github.com/${owner}/${name}`,
            sshUrl: `git@github.com:${owner}/${name}.git`,
          },
        },
      });
    }
    const body = new Uint8Array(await req.arrayBuffer());
    const child = new Deno.Command("git", {
      args: ["http-backend"],
      clearEnv: true,
      env: {
        PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        REQUEST_METHOD: req.method,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers.get("content-type") ?? "",
        CONTENT_LENGTH: String(body.length),
        REMOTE_USER: "x-access-token",
        REMOTE_ADDR: "127.0.0.1",
        ...(req.headers.get("content-encoding")
          ? { HTTP_CONTENT_ENCODING: req.headers.get("content-encoding")! }
          : {}),
        ...(req.headers.get("git-protocol")
          ? { GIT_PROTOCOL: req.headers.get("git-protocol")! }
          : {}),
      },
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const writer = child.stdin.getWriter();
    const [, out] = await Promise.all([
      writer.write(body).then(() => writer.close()),
      child.output(),
    ]);
    // CGI: its headers, a blank line, the body
    const raw = out.stdout;
    let end = raw.findIndex((_, i) => raw[i] === 13 && raw[i + 1] === 10 && raw[i + 2] === 13);
    let skip = 4;
    if (end < 0) [end, skip] = [raw.findIndex((_, i) => raw[i] === 10 && raw[i + 1] === 10), 2];
    const headers = new Headers();
    let status = 200;
    for (const line of new TextDecoder().decode(raw.subarray(0, end)).split(/\r?\n/)) {
      const at = line.indexOf(":");
      if (at < 0) continue;
      const [k, v] = [line.slice(0, at).trim(), line.slice(at + 1).trim()];
      if (k.toLowerCase() === "status") status = Number(v.split(" ")[0]);
      else headers.append(k, v);
    }
    return new Response(raw.subarray(end + skip), { status: hit(status), headers });
  };
}

/** Bare repos under `root/o/`: `sub` and `public`, each a README, and `private`, a README and
 *  `sub` as a submodule at https://github.com/o/sub.git. Made by a git that reads no config
 *  of this machine's. */
async function gitRepos(root: string): Promise<void> {
  const work = await Deno.makeTempDir();
  const o = await new Deno.Command("bash", {
    args: [
      "-c",
      `set -e; R="$1"; T="$2"; mkdir -p "$R/o"
       for name in sub public private; do
         git init -q -b main "$T/$name"; echo "$name" > "$T/$name/README"; git -C "$T/$name" add README
       done
       printf '[submodule "sub"]\\n\\tpath = sub\\n\\turl = https://github.com/o/sub.git\\n' \\
         > "$T/private/.gitmodules"
       git -C "$T/private" add .gitmodules
       for name in sub public private; do
         if [ "$name" = private ]; then
           git -C "$T/private" update-index --add --cacheinfo "160000,$(git -C "$T/sub" rev-parse HEAD),sub"
         fi
         git -C "$T/$name" commit -qm init
         git clone -q --bare "$T/$name" "$R/o/$name.git"
       done`,
      "repos",
      root,
      work,
    ],
    clearEnv: true,
    env: {
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      HOME: work,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "o",
      GIT_AUTHOR_EMAIL: "o@example.invalid",
      GIT_COMMITTER_NAME: "o",
      GIT_COMMITTER_EMAIL: "o@example.invalid",
    },
    stderr: "piped",
  }).output();
  await Deno.remove(work, { recursive: true });
  if (!o.success) throw new Error(new TextDecoder().decode(o.stderr));
}

Deno.test({
  name:
    "git over HTTPS through the proxy: a private clone and push, submodules, gh, a chunked push, and a host no grant fronts",
  ignore: !hasGit,
  async fn() {
    const dir = await Deno.makeTempDir();
    const repos = `${dir}/repos`;
    await gitRepos(repos);
    const hits: Hit[] = [];
    const github = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen: () => {} },
      gitHost(repos, (path) => path.startsWith("/o/public.git/"), hits),
    );
    // the proxy re-originates through the runtime fetch: github.com and its API reach the
    // stand-in, plainly, and every other host is fetched as it would be
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return ["github.com", "api.github.com"].includes(url.host)
        ? realFetch(`http://127.0.0.1:${github.addr.port}${url.pathname}${url.search}`, init)
        : realFetch(input, init);
    }) as typeof fetch;
    const store = storeAt({ engine: "sqlite", dir, docs: "filesystem" });
    await membersAt(dir, "a1", "a2");
    const vault = await store.vault();
    await vault.put({
      key: "github:a1",
      agentId: "a1",
      value: { token: FAKE },
      extra: { login: "a1", env: "GH_TOKEN", hosts: GRANT_HOSTS },
    });
    await vault.close();
    // a1 exports a git config list of its own from the harness's environment
    const own = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "user.name",
      GIT_CONFIG_VALUE_0: "A One",
    };
    for (const [k, v] of Object.entries(own)) Deno.env.set(k, v);
    const sandbox = await openLocalSandbox(dir, {
      store,
      agents: ["a1", "a2"],
      exports: (agentId) => agentId === "a1" ? Object.keys(own) : [],
    });
    // a host no grant names, its own certificate one the trust bundle holds a root for
    const elsewhereHits: Hit[] = [];
    const leaf = await (await openCA(dir)).leafFor("localhost");
    const elsewhere = Deno.serve(
      { hostname: "127.0.0.1", port: 0, cert: leaf.cert, key: leaf.key, onListen: () => {} },
      gitHost(repos, () => true, elsewhereHits),
    );
    const work = `${dir}/work`;
    await Deno.mkdir(`${work}/home`, { recursive: true });
    // what the shell is issued stands; only this machine's own git and gh config is kept out
    const prelude = `cd ${work}; export HOME=${work}/home XDG_CONFIG_HOME=${work}/home/.config ` +
      `GIT_CONFIG_NOSYSTEM=1 GH_CONFIG_DIR=${work}/gh GH_PROMPT_DISABLED=1 ` +
      `GH_NO_UPDATE_NOTIFIER=1 GIT_TERMINAL_PROMPT=0 LC_ALL=C EMAIL=a@example.invalid; `;
    const sh = async (agent: string, command: string) => {
      const out = await sandbox.forAgent(agent).session("mind").exec.bash.execute(
        { command: prelude + command, wait: 300 },
        new AbortController().signal,
      );
      return (typeof out === "string" ? out : (out as { output: string }).output).trim();
    };
    try {
      // what a1's shell holds: a placeholder, the bundle for git, and the helper after its own
      assertEquals(
        await sh(
          "a1",
          'echo "$GH_TOKEN|$GIT_SSL_CAINFO|$GIT_CONFIG_COUNT"; git config --get user.name; ' +
            "git config --get-all credential.https://github.com.helper",
        ),
        `sentinel-GH_TOKEN|${dir}/system/ca-bundle.pem|2\nA One\n` +
          `!f() { if [ "$1" = get ]; then printf 'username=x-access-token\\npassword=%s\\n' ` +
          `"$GH_TOKEN"; fi; }; f`,
      );
      const cloned = await sh(
        "a1",
        "git clone -q https://github.com/o/private.git priv; echo clone=$?; " +
          "echo change > priv/a.txt; git -C priv add a.txt; git -C priv commit -qm change; " +
          "git -C priv push -q origin HEAD:main; echo push=$?",
      );
      assertEquals(cloned, "clone=0\npush=0", cloned);
      const nested = await sh(
        "a1",
        "git clone -q --recurse-submodules https://github.com/o/private.git rec; " +
          'echo "clone=$? $(cat rec/sub/README)"',
      );
      assertEquals(nested, "clone=0 sub", nested);
      // an empty helper in a config file clears the helpers read before it: not this one
      const cleared = await sh(
        "a1",
        "printf '[credential]\\n\\thelper =\\n' > $HOME/.gitconfig; " +
          "git clone -q https://github.com/o/private.git cleared; echo clone=$?; rm $HOME/.gitconfig",
      );
      assertEquals(cleared, "clone=0", cleared);
      // gh hands git its own helper, which answers the same placeholder
      const gh = await sh(
        "a1",
        "if command -v gh >/dev/null; then gh repo clone o/private ghc -- -q; echo clone=$?; " +
          "else echo no-gh; fi",
      );
      assert(gh === "clone=0" || gh === "no-gh", gh);
      // a pack past git's post buffer goes chunked, after a probe that carries the credential
      const big = await sh(
        "a1",
        "head -c 6000000 /dev/urandom > priv/blob.bin; git -C priv add blob.bin; " +
          "git -C priv commit -qm big; GIT_TRACE_CURL=$PWD/trace GIT_TRACE_CURL_NO_DATA=1 " +
          "git -C priv push -q origin HEAD:main; echo push=$?; " +
          "grep -c 'Send header: Transfer-Encoding: chunked' trace",
      );
      assertEquals(big, "push=0\n1", big);
      const size = await new Deno.Command("git", {
        args: ["--git-dir", `${repos}/o/private.git`, "cat-file", "-s", "main:blob.bin"],
        clearEnv: true,
        env: { PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin" },
        stdout: "piped",
      }).output();
      assertEquals(new TextDecoder().decode(size.stdout).trim(), "6000000");
      // an agent fronted no grant: github.com still terminates (a1's grant names it), and a
      // public repo clones on the bundle alone; a private one finds nobody to ask
      const bare = await sh(
        "a2",
        'echo "${GH_TOKEN-unset} ${GIT_CONFIG_COUNT-unset}"; ' +
          "git clone -q https://github.com/o/public.git a2-public; echo public=$?; " +
          "git clone -q https://github.com/o/private.git a2-private 2>&1 | tail -1; " +
          "echo private=${PIPESTATUS[0]}",
      );
      assertEquals(
        bare,
        "unset unset\npublic=0\n" +
          "fatal: could not read Username for 'https://github.com': terminal prompts disabled\n" +
          "private=128",
        bare,
      );
      // a host no grant names is bridged blind, and git trusts its own certificate
      const port = elsewhere.addr.port;
      const blind = await sh(
        "a1",
        `git clone -q https://localhost:${port}/o/public.git blind; echo "clone=$? $(cat blind/README)"`,
      );
      assertEquals(blind, "clone=0 public", blind);

      // the stand-in only ever met the real token, as git's Basic or gh's `token`, and
      // never a placeholder
      assert(!hits.some((h) => h.auth?.includes("sentinel")), JSON.stringify(hits));
      const spent = new Set(hits.filter((h) => h.auth !== null).map((h) => h.auth));
      assertEquals(
        [...spent].sort(),
        gh === "no-gh" ? [`x-access-token:${FAKE}`] : [`token ${FAKE}`, `x-access-token:${FAKE}`],
      );
      const pushes = hits.filter((h) =>
        h.method === "POST" && h.path.endsWith("/git-receive-pack")
      );
      assert(pushes.length >= 2 && pushes.every((h) => h.status === 200), JSON.stringify(pushes));
      assert(elsewhereHits.length > 0 && elsewhereHits.every((h) => h.auth === null));
      const log = await store.log();
      const egress = await log.requests();
      await log.close();
      assertEquals(
        egress.filter((r) => r.host === `localhost:${port}`).map((r) => [r.method, r.status]),
        [["CONNECT", 200]],
      );
      assert(egress.some((r) => r.host === "github.com" && r.agent_id === "a1" && r.swapped));
      // a2's private clone reached the stand-in, and was refused there, credential-less
      assertEquals(
        egress.filter((r) => r.agent_id === "a2").map((r) => [r.path, r.status, r.swapped]),
        [
          ["/o/public.git/info/refs", 200, false],
          ["/o/public.git/git-upload-pack", 200, false],
          ["/o/public.git/git-upload-pack", 200, false],
          ["/o/private.git/info/refs", 401, false],
        ],
      );
    } finally {
      for (const k of Object.keys(own)) Deno.env.delete(k);
      globalThis.fetch = realFetch;
      await sandbox.close();
      await github.shutdown();
      await elsewhere.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});
