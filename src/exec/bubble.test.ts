import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { denoDir, type ExecGround, installExecGround } from "./bash.ts";
import {
  type BubbleOptions,
  degradedNetwork,
  endBubbles,
  findPasta,
  mountOf,
  openBubble,
  outsideOrg,
  pathNotice,
  shownFolder,
} from "./bubble.ts";
import { installDoors } from "../door.ts";
import { wire } from "../attach.ts";
import { principalDoor } from "../run.ts";
import { openLog } from "../store/log.ts";
import { fileStorage } from "../store/storage.ts";
import { saveMedia } from "../store/media.ts";
import type { Draft, MessageEvent } from "../types.ts";

const live = () => new AbortController().signal;

const hasPasta = findPasta() !== null;

const hasBwrap = (() => {
  try {
    return new Deno.Command("bwrap", { args: ["--version"], stdout: "null", stderr: "null" })
      .outputSync().success;
  } catch {
    return false;
  }
})();

/** What a test may open its bubbles with. */
type Opened = "mounts" | "network" | "proxyPort" | "pasta";

interface Org {
  org: string;
  dir: string;
  ground: () => Promise<ExecGround>;
}

/** An org's folder, and a1's ground on it, in bubbles. */
async function withOrg(
  fn: (o: Org) => Promise<void>,
  opts: Partial<Pick<BubbleOptions, Opened>> = {},
): Promise<void> {
  const org = await Deno.realPath(await Deno.makeTempDir());
  const dir = `${org}/data`;
  await Deno.writeTextFile(`${org}/config.yaml`, "{}\n");
  await Deno.writeTextFile(`${org}/.env`, "ANTHROPIC_API_KEY=sk-secret");
  await Deno.mkdir(`${dir}/log`, { recursive: true });
  const ground = () =>
    installExecGround(
      dir,
      "a1",
      undefined,
      undefined,
      () => openBubble({ dir, agentId: "a1", ...opts }),
    );
  try {
    await fn({ org, dir, ground });
  } finally {
    await Deno.remove(org, { recursive: true });
  }
}

type Shell = ReturnType<ExecGround["shell"]>;

const runOn = (shell: Shell) => async (command: string) => {
  const answer = await shell.exec.bash.execute({ command }, live());
  return typeof answer === "object" && answer !== null && "output" in answer
    ? String(answer.output)
    : String(answer);
};

/** One ground and a shell on it, ended with its bubbles. */
async function withBubble(
  fn: (t: Org & { run: (command: string) => Promise<string>; shell: Shell }) => Promise<void>,
  opts: Partial<Pick<BubbleOptions, Opened>> = {},
): Promise<void> {
  await withOrg(async (o) => {
    const ground = await o.ground();
    const shell = ground.shell();
    try {
      await fn({ ...o, run: runOn(shell), shell });
    } finally {
      await shell.reap();
      await ground.close("end");
    }
  }, opts);
}

const groupAlive = (pgid: number) => {
  try {
    Deno.kill(-pgid, "SIGWINCH");
    return true;
  } catch {
    return false;
  }
};

Deno.test({
  name: "bubble: the shell sees its folder, the shared floor and the system — and no more",
  ignore: !hasBwrap,
  fn: () =>
    withBubble(async ({ run, dir }) => {
      const home = `${dir}/agents/a1`;
      await Deno.mkdir(`${dir}/agents/a2`, { recursive: true });
      await Deno.writeTextFile(`${dir}/agents/a2/note.md`, "a peer's");
      await Deno.writeTextFile(`${dir}/log/log.db`, "the substrate");
      await Deno.mkdir(`${dir}/storage/media`, { recursive: true });
      await Deno.writeTextFile(`${dir}/storage/media/x.txt`, "anyone's file");
      assertEquals(await run("pwd"), home);
      assertEquals(await run("echo $HOME"), home);
      assertEquals(await run("echo mine > note.md && cat note.md"), "mine");
      assertEquals(await run(`echo ours > ${dir}/shared/x && cat ${dir}/shared/x`), "ours");
      assertEquals(await run(`touch ${dir}/system/x 2>/dev/null || echo refused`), "refused");
      assertEquals(await run(`test -e ${dir}/agents/a2 || echo absent`), "absent");
      assertEquals(await run(`test -e ${dir}/log || echo absent`), "absent");
      // the kept files are read through the door, never mounted
      assertEquals(await run(`test -e ${dir}/storage || echo absent`), "absent");
      // the harness and its peers are not in the shell's process table
      assertEquals(await run(`test -e /proc/${Deno.pid} || echo absent`), "absent");
    }),
});

Deno.test({
  name:
    "bubble: a kept file is read through the agent's door from inside, and landed for a program",
  ignore: !hasBwrap,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: () =>
    withBubble(async ({ run, dir }) => {
      const log = await openLog(`${dir}/log`);
      const storage = fileStorage(dir);
      const doors = await installDoors(dir, [{
        agentId: "a1",
        sessionId: "mind",
        port: () => Promise.resolve(log),
        storage,
      }]);
      try {
        const file = await saveMedia(storage, new TextEncoder().encode("hola\n"), {
          mime_type: "text/plain",
        });
        await log.publish({
          ts: new Date().toISOString(),
          type: "message",
          envelope: {
            service: "local",
            connection_address: "default",
            conversation: { address: "wa:x" },
          },
          parts: [{ type: "file", kind: "document", file }],
        } as Draft<MessageEvent>);
        assertEquals(await run(`aread ${file.uri}`), "hola");
        assertEquals(
          await run(`aread ${file.uri} --to in/x.txt && cat in/x.txt`),
          `${file.uri} → in/x.txt (5 bytes)\nhola`,
        );
      } finally {
        await doors.close();
        await log.close();
      }
    }),
});

/** A server on this machine's loopback, or at `hostname`, that says `word` to each
 *  connection. */
function says(word: string, hostname = "127.0.0.1") {
  const listener = Deno.listen({ hostname, port: 0 });
  const serving = (async () => {
    for await (const c of listener) {
      await c.write(new TextEncoder().encode(word)).catch(() => {});
      c.close();
    }
  })();
  return {
    port: (listener.addr as Deno.NetAddr).port,
    close: async () => {
      listener.close();
      await serving.catch(() => {});
    },
  };
}

/** What a connection to this machine's loopback at `port` reads, from a shell. */
const dial = (port: number, address = "127.0.0.1") =>
  `timeout 5 bash -c 'exec 3<>/dev/tcp/${address}/${port} && head -c 64 <&3' 2>/dev/null ` +
  "|| echo refused";

Deno.test({
  name:
    "bubble: on this machine's network its loopback answers, and the bubble's own server answers it",
  ignore: !hasBwrap,
  fn: () =>
    withBubble(async ({ run, dir }) => {
      // a server on this machine's loopback, reached from inside
      const outside = Deno.listen({ hostname: "127.0.0.1", port: 0 });
      const port = (outside.addr as Deno.NetAddr).port;
      const answering = (async () => {
        const c = await outside.accept();
        await c.write(new TextEncoder().encode("hi"));
        c.close();
      })();
      try {
        assertEquals(await run(`exec 3<>/dev/tcp/127.0.0.1/${port}; head -c 2 <&3`), "hi");
      } finally {
        outside.close();
        await answering.catch(() => {});
      }
      // a server the agent runs, reached from outside
      await run(
        `deno eval 'const l = Deno.listen({ hostname: "127.0.0.1", port: 0 }); ` +
          `console.log((l.addr as Deno.NetAddr).port); ` +
          `const c = await l.accept(); await c.write(new TextEncoder().encode("mine"))' ` +
          "> port.txt &",
      );
      let theirs = 0;
      for (let i = 0; i < 100 && !theirs; i++) {
        await new Promise((r) => setTimeout(r, 100));
        theirs = Number(await Deno.readTextFile(`${dir}/agents/a1/port.txt`).catch(() => ""));
      }
      assert(theirs, "the agent's server never said its port");
      const c = await Deno.connect({ hostname: "127.0.0.1", port: theirs });
      const buf = new Uint8Array(4);
      await c.read(buf);
      c.close();
      assertEquals(new TextDecoder().decode(buf), "mine");
    }, { network: "host" }),
});

Deno.test({
  name:
    "bubble: a network of its own reaches nothing of this machine but the proxy's port, and the world and its names through pasta",
  ignore: !hasBwrap || !hasPasta,
  fn: async () => {
    const proxy = says("the proxy"), service = says("a local service");
    try {
      await withBubble(async ({ run }) => {
        assertEquals(await run(dial(proxy.port)), "the proxy");
        assertEquals(await run(dial(service.port)), "refused");
        // nor at this machine's other addresses, where a service on every address answers
        const everywhere = says("every address", "0.0.0.0");
        try {
          for (const i of Deno.networkInterfaces()) {
            if (i.family !== "IPv4" || i.address.startsWith("127.")) continue;
            const reached = await run(dial(everywhere.port, i.address));
            assertEquals(reached, "refused", `${i.name} ${i.address}`);
          }
        } finally {
          await everywhere.close();
        }
        assertEquals(await run("grep nameserver /etc/resolv.conf"), "nameserver 169.254.1.1");
        // names resolve inside wherever this machine resolves them
        const outside = await new Deno.Command("getent", { args: ["hosts", "example.com"] })
          .output();
        if (outside.success) {
          assertStringIncludes(await run("getent hosts example.com"), "example.com");
        }
      }, { network: "own", proxyPort: proxy.port });
    } finally {
      await proxy.close();
      await service.close();
    }
  },
});

Deno.test({
  name: "bubble: without pasta, or with one that refuses, the bubble is on this machine's network",
  ignore: !hasBwrap,
  fn: async () => {
    const service = says("a local service");
    try {
      for (const pasta of [null, "/bin/false"]) {
        await withBubble(async ({ run }) => {
          assertEquals(await run(dial(service.port)), "a local service");
        }, { network: "own", pasta });
      }
    } finally {
      await service.close();
    }
    // the boot's and status's word on it
    assertStringIncludes(degradedNetwork("own", null)!, "install the passt package");
    assertStringIncludes(degradedNetwork("own", "/usr/bin/pasta", null)!, "install iproute2");
    assertEquals(degradedNetwork("own", "/usr/bin/pasta", "/usr/bin/ip"), null);
    assertEquals(degradedNetwork("host", null), null);
  },
});

Deno.test({
  name:
    "bubble: pasta lives as its bubble does — adopted with it, ended with it, gone when it is killed",
  ignore: !hasBwrap || !hasPasta,
  fn: async () => {
    const proxy = says("the proxy");
    const alive = (p: { pid: number; start: string }) => {
      try {
        const stat = Deno.readTextFileSync(`/proc/${p.pid}/stat`);
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        return fields[19] === p.start && fields[0] !== "Z";
      } catch {
        return false;
      }
    };
    const gone = async (p: { pid: number; start: string }) => {
      for (let i = 0; i < 40 && alive(p); i++) await new Promise((r) => setTimeout(r, 100));
      return !alive(p);
    };
    try {
      await withOrg(async ({ ground, dir }) => {
        const records = `${dir}/log/bubbles/a1`;
        const kept = () =>
          [...Deno.readDirSync(records)].filter((e) => e.name.endsWith(".json"))
            .map((e) => JSON.parse(Deno.readTextFileSync(`${records}/${e.name}`)));
        const first = await ground();
        const [opened] = kept();
        assert(opened.pasta && alive(opened.pasta));
        await first.close("leave");
        // the next harness adopts the bubble, its network and all
        const next = await ground();
        assertEquals(kept().map((k) => k.pasta), [opened.pasta]);
        assertEquals(await runOn(next.shell())(dial(proxy.port)), "the proxy");
        await next.close("leave");
        // one whose proxy is at another port is another bubble: the left one, idle, ends
        const moved = await openBubble({
          dir,
          agentId: "a1",
          network: "own",
          proxyPort: proxy.port + 1,
        });
        assert(await gone(opened.pasta), "pasta outlived its bubble's end");
        const [other] = kept();
        await moved.close("end");
        assert(await gone(other.pasta), "pasta outlived its bubble's end");
        // killed by anyone else, the bubble takes its pasta with it
        const third = await ground();
        const [last] = kept();
        await third.close("leave");
        Deno.kill(last.init, "SIGKILL");
        assert(await gone(last.pasta), "pasta outlived its bubble");
        await endBubbles(dir);
      }, { network: "own", proxyPort: proxy.port });
    } finally {
      await proxy.close();
    }
  },
});

Deno.test({
  name: "bubble: the org's mounts show read-only, and none may touch the org's folder",
  ignore: !hasBwrap,
  fn: async () => {
    const tools = await Deno.realPath(await Deno.makeTempDir());
    const repo = await Deno.realPath(await Deno.makeTempDir());
    await Deno.writeTextFile(`${tools}/lib.txt`, "beside the bin");
    try {
      await withBubble(async ({ run }) => {
        assertEquals(await run(`cat ${tools}/lib.txt`), "beside the bin");
        assertEquals(await run(`touch ${tools}/x 2>/dev/null || echo refused`), "refused");
        assertEquals(await run(`echo ok > ${repo}/x && cat ${repo}/x`), "ok");
      }, { mounts: [tools, `${repo}:rw`] });
      await withOrg(async ({ org, dir }) => {
        const open = (mounts: string[]) => openBubble({ dir, agentId: "a1", mounts });
        for (const m of [org, `${org}/`, "/"]) {
          await assertRejects(() => open([m]), Error, "holds the org's folder");
        }
        await assertRejects(() => open([`${org}/connectors`]), Error, "lies in the org's folder");
        await assertRejects(() => open([`${org}:rw`]), Error, "holds the org's folder");
        // by where a link leads, as by the path written
        await Deno.symlink(org, `${repo}/org`);
        await assertRejects(() => open([`${repo}/org`]), Error, "holds the org's folder");
        await assertRejects(() => open([`${repo}/org/data`]), Error, "lies in the org's folder");
      });
    } finally {
      await Deno.remove(tools, { recursive: true });
      await Deno.remove(repo, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "bubble: a mount inside another shows as its own entry says, in any order, and one a link leads to is told what to name",
  ignore: !hasBwrap,
  fn: async () => {
    const at = await Deno.realPath(await Deno.makeTempDir({ prefix: "mu-nested-" }));
    const outer = `${at}/repo`;
    for (const d of ["repo/releases/3", "apart/sub"]) {
      await Deno.mkdir(`${at}/${d}`, { recursive: true });
    }
    await Deno.symlink("releases/3", `${outer}/current`);
    await Deno.symlink(`${at}/apart`, `${outer}/out`);
    /** Which of the folders a bubble with these mounts may write in. */
    const writable = async (mounts: string[], ...folders: string[]) => {
      const out: string[] = [];
      await withBubble(async ({ run }) => {
        for (const f of folders) {
          if (await run(`touch ${f}/x 2>/dev/null && echo ok || echo refused`) === "ok") {
            out.push(f);
          }
        }
      }, { mounts });
      return out;
    };
    try {
      const inner = `${outer}/releases/3`;
      for (const mounts of [[inner, `${outer}:rw`], [`${outer}:rw`, inner]]) {
        assertEquals(await writable(mounts, outer, inner), [outer]);
      }
      for (const mounts of [[`${inner}:rw`, outer], [outer, `${inner}:rw`]]) {
        assertEquals(await writable(mounts, outer, inner), [inner]);
      }
      // the outer one a link itself: the inner is still at the path it was named by
      const [link, within] = [`${at}/link`, `${at}/link/releases`];
      await Deno.symlink(outer, link);
      assertEquals(await writable([`${within}:rw`, link], link, within), [within]);
      // an entry that is a link in the other, or lies past one, is told what to name
      for (
        const [entry, leads] of [
          [`${outer}/current`, inner],
          [`${outer}/current/sub`, `${inner}/sub`],
          [`${outer}/out/sub`, `${at}/apart/sub`],
        ]
      ) {
        await Deno.mkdir(leads, { recursive: true });
        const err = await assertRejects(() => writable([outer, `${entry}:rw`]), Error);
        assertEquals(
          err.message,
          `deployment.mounts names ${entry}, and a link in ${outer}, which a bubble shows too, ` +
            `leads there: name what it leads to, ${leads}`,
        );
        assertEquals(await writable([outer, `${leads}:rw`], outer, leads), [leads]);
      }
      // one that is not on this machine is let be, wherever it lies
      assertEquals(await writable([link, `${link}/gone`, `${outer}/gone`], link), []);
    } finally {
      await Deno.remove(at, { recursive: true });
    }
  },
});

Deno.test({
  name: "bubble: a mount that is another folder since is shown as it is now by the next harness",
  ignore: !hasBwrap,
  fn: () =>
    withOrg(async ({ org, dir }) => {
      const at = await Deno.realPath(await Deno.makeTempDir({ prefix: "mu-since-" }));
      const folder = async (name: string, word: string) => {
        await Deno.mkdir(`${at}/${name}`);
        await Deno.writeTextFile(`${at}/${name}/word`, word);
      };
      const lead = async (to: string) => {
        await Deno.remove(`${at}/link`).catch(() => {});
        await Deno.symlink(to, `${at}/link`);
      };
      const mounts = ["link", "clone", "later"].map((n) => `${at}/${n}`);
      const ground = () =>
        installExecGround(
          dir,
          "a1",
          undefined,
          undefined,
          () => openBubble({ dir, agentId: "a1", mounts }),
        );
      const words = `cat ${mounts.map((m) => `${m}/word`).join(" ")} 2>/dev/null; echo`;
      try {
        await folder("one", "one ");
        await folder("two", "two ");
        await folder("clone", "old ");
        await lead(`${at}/one`);
        const first = await ground();
        assertEquals(await runOn(first.shell())(words), "one old");
        await first.close("leave");
        await lead(`${at}/two`);
        await Deno.rename(`${at}/clone`, `${at}/clone.old`);
        await folder("clone", "new ");
        await folder("later", "later");
        const next = await ground();
        try {
          const run = runOn(next.shell());
          assertEquals(await run(words), "two new later");
          // and one that leads to the org since is refused when a bubble opens again
          await lead(org);
          await endBubbles(dir);
          assertStringIncludes(
            await run("echo ran").catch((err: Error) => err.message),
            `a bubble shows ${at}/link, which holds the org's folder`,
          );
        } finally {
          await next.close("end");
        }
      } finally {
        await Deno.remove(at, { recursive: true });
      }
    }),
});

Deno.test("outsideOrg: nothing a bubble shows holds the org's folder or lies in it, whatever shows it", async () => {
  const refused = (org: string, how: string) =>
    assertRejects(() => outsideOrg({ dir: `${org}/data` }), Error, `${how} the org's folder`);
  // the system's folders, there or not yet
  for (const folder of ["/usr/local", "/etc", "/opt"]) await refused(`${folder}/acme`, "holds");
  // what the tools run on: an org inside it, and one with it inside
  const cache = await denoDir();
  const src = new URL("../", import.meta.url).pathname;
  await refused(`${cache}/acme`, "holds");
  await refused(`${src}acme`, "holds");
  if (!SYSTEM_DENO) await refused(RUNTIME, "lies in");
  await refused(cache.replace(/\/[^/]+$/, ""), "lies in");
  // by where a link leads: the org's own path is one
  const tmp = await Deno.realPath(await Deno.makeTempDir());
  try {
    await Deno.symlink("/usr", `${tmp}/acme`);
    await refused(`${tmp}/acme`, "holds");
    // an org beside them all is told nothing
    const root = `${tmp}/org`;
    await Deno.mkdir(`${root}/data`, { recursive: true });
    await outsideOrg({ dir: `${root}/data`, mounts: [`${tmp}/tools`] });
    // its data on another disk: neither folder may be shown, and what is beside that one may
    await Deno.mkdir(`${tmp}/disk/linked`, { recursive: true });
    await Deno.mkdir(`${tmp}/moved`);
    await Deno.symlink(`${tmp}/disk/linked`, `${tmp}/moved/data`);
    for (const dir of [`${tmp}/moved/data`, `${tmp}/disk/linked`]) {
      const shows = (...mounts: string[]) => outsideOrg({ dir, root: `${tmp}/moved`, mounts });
      await assertRejects(() => shows(`${tmp}/moved`), Error, "holds the org's folder");
      await assertRejects(() => shows(`${tmp}/disk/linked`), Error, "holds the org's folder");
      await assertRejects(() => shows(`${tmp}/disk/linked/x`), Error, "lies in the org's folder");
      await shows(`${tmp}/disk/tools`);
    }
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("mountOf: a path, read-only unless it ends in :rw", () => {
  const was = Deno.env.get("HOME");
  try {
    Deno.env.set("HOME", "/home/u");
    assertEquals(mountOf("~/.nvm"), { path: "/home/u/.nvm", mode: "ro" });
    assertEquals(mountOf("/srv/repo:rw"), { path: "/srv/repo", mode: "rw" });
    assertEquals(mountOf("~/"), { path: "/home/u", mode: "ro" });
    assertEquals(mountOf("/srv//repo/:rw"), { path: "/srv/repo", mode: "rw" });
  } finally {
    was === undefined ? Deno.env.delete("HOME") : Deno.env.set("HOME", was);
  }
});

/** Under a home of its own, with PATH built from it: the module cache stays this one's. */
async function withHome(
  path: (home: string) => string[],
  fn: (home: string) => void | Promise<void>,
): Promise<void> {
  const home = await Deno.realPath(await Deno.makeTempDir({ prefix: "mu-home-" }));
  const issued = { HOME: home, PATH: path(home).join(":"), DENO_DIR: await denoDir() };
  const was = Object.keys(issued).map((k) => [k, Deno.env.get(k)] as const);
  try {
    for (const [k, v] of Object.entries(issued)) Deno.env.set(k, v);
    await fn(home);
  } finally {
    for (const [k, v] of was) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
    await Deno.remove(home, { recursive: true });
  }
}

/** A program at `path` that says `word`. */
async function program(path: string, body: string): Promise<void> {
  await Deno.mkdir(path.replace(/\/[^/]+$/, ""), { recursive: true });
  await Deno.writeTextFile(path, `#!/bin/sh\n${body}\n`);
  await Deno.chmod(path, 0o755);
}

const RUNTIME = Deno.execPath().replace(/\/[^/]+$/, "");
const SYSTEM_PATH = ["/usr/bin", "/bin"];
/** Whether this machine keeps the deno of the tests in the system's folders. */
const SYSTEM_DENO = /^\/(usr|opt)\//.test(RUNTIME);

Deno.test({
  name:
    "bubble: a PATH folder of the user's home is neither in view nor on the shell's PATH until a mount names it",
  ignore: !hasBwrap,
  fn: () =>
    withHome((h) => [`${h}/.local/bin`, `${h}/sdk/bin`, RUNTIME, ...SYSTEM_PATH], async (home) => {
      await program(`${home}/.local/bin/hi`, "echo hola");
      // one that runs on a file beside its folder
      await program(`${home}/sdk/bin/tool`, `cat "$(dirname "$0")/../lib/word"`);
      await Deno.mkdir(`${home}/sdk/lib`);
      await Deno.writeTextFile(`${home}/sdk/lib/word`, "from the lib\n");
      await withBubble(async ({ run, dir }) => {
        assertEquals(await run(`test -e ${home}/.local || echo absent`), "absent");
        assertEquals(await run("command -v hi tool || echo none"), "none");
        const bins = [`${dir}/system/bin`, `${dir}/shared/bin`, `${dir}/agents/a1/bin`];
        assertEquals((await run("echo $PATH")).split(":"), [
          ...bins,
          RUNTIME,
          ...(SYSTEM_DENO ? [RUNTIME] : []),
          ...SYSTEM_PATH,
        ]);
        // no folder of it is missing in the bubble
        assertEquals(
          await run('IFS=:; for d in $PATH; do test -d "$d" || echo "$d"; done; echo end'),
          "end",
        );
      });
      await withBubble(async ({ run }) => {
        assertEquals(await run("hi && tool"), "hola\nfrom the lib");
        assertEquals(
          await run(`touch ${home}/.local/bin/x 2>/dev/null || echo refused`),
          "refused",
        );
        assertStringIncludes(await run("echo $PATH"), `:${home}/.local/bin:${home}/sdk/bin:`);
        // the agent's own ~/.local/bin stays its own to install in
        assertEquals(await run("mkdir -p ~/.local/bin && touch ~/.local/bin/x && echo ok"), "ok");
      }, { mounts: ["~/.local/bin", `${home}/sdk/`] });
    }),
});

Deno.test({
  name:
    "bubble: the harness's own programs run where its deno is one of the user's own programs, the one of them in view",
  ignore: !hasBwrap,
  fn: () =>
    withHome((h) => [`${h}/.local/bin`, ...SYSTEM_PATH], async (home) => {
      const bin = `${home}/.local/bin`;
      await program(`${bin}/hi`, "echo hola");
      // with no node on PATH, deno lays one of its own in the module cache
      await program(`${bin}/node`, "true");
      await Deno.copyFile(Deno.execPath(), `${bin}/deno`);
      await Deno.chmod(`${bin}/deno`, 0o755);
      await withOrg(async ({ dir }) => {
        // a harness that deno runs, opening a1's ground and running one command on it
        const at = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
        const script = `
          import { installExecGround } from ${at("./bash.ts")};
          import { openBubble, pathNotice } from ${at("./bubble.ts")};
          const dir = ${JSON.stringify(dir)};
          const ground = await installExecGround(dir, "a1", undefined, undefined, () =>
            openBubble({ dir, agentId: "a1" }));
          const shell = ground.shell();
          const command = "echo x > x.txt && aread x.txt && ls -A ${bin} && command -v deno";
          const signal = new AbortController().signal;
          const said = await shell.exec.bash.execute({ command }, signal);
          console.log(JSON.stringify([said.output ?? said, ...await pathNotice({ dir })]));
          await shell.reap();
          await ground.close("end");`;
        const config = new URL("../../deno.json", import.meta.url).pathname;
        // its module cache on PATH, and named to it with a slash too many
        const cache = await denoDir();
        const o = await new Deno.Command(`${bin}/deno`, {
          args: ["eval", `--config=${config}`, script],
          env: {
            DENO_DIR: cache.replace(/\/([^/]+)$/, "//$1"),
            PATH: [bin, cache, ...SYSTEM_PATH].join(":"),
          },
          stdout: "piped",
          stderr: "piped",
        }).output();
        assert(o.success, new TextDecoder().decode(o.stderr));
        assertEquals(JSON.parse(new TextDecoder().decode(o.stdout)), [
          `x\ndeno\n${bin}/deno`,
          `PATH in a bubble: ${[cache, ...SYSTEM_PATH].join(", ")}, and deno alone of ~/.local/bin`,
          'left out of it, each written as the deployment.mounts entry that shows it: "~/.local/bin"',
        ]);
      });
    }),
});

Deno.test({
  name: "bubble: one left with a wider view is not adopted by a harness that shows less",
  ignore: !hasBwrap,
  fn: () =>
    withHome((h) => [`${h}/.local/bin`, RUNTIME, ...SYSTEM_PATH], async (home) => {
      await program(`${home}/.local/bin/hi`, "echo hola");
      await withOrg(async ({ ground, dir }) => {
        const wide = await openBubble({ dir, agentId: "a1", mounts: ["~/.local/bin"] });
        await wide.close("leave");
        const records = () =>
          [...Deno.readDirSync(`${dir}/log/bubbles/a1`)].map((e) => e.name)
            .filter((n) => n.endsWith(".json"));
        const [left] = records();
        const next = await ground();
        try {
          assertEquals(
            await runOn(next.shell())(`test -e ${home}/.local || echo absent`),
            "absent",
          );
          assert(!records().includes(left), "the wider bubble is still there");
          assertEquals(records().length, 1);
        } finally {
          await next.close("end");
        }
      });
    }),
});

/** A home with a CLI that reads the login it keeps under HOME and notes each use beside it. */
const withLogin = (fn: (home: string) => Promise<void>) =>
  withHome(() => [RUNTIME, ...SYSTEM_PATH], async (home) => {
    await program(
      `${home}/tools/fakecli`,
      'cat "$HOME/.config/fakecli/token" || exit 1\n' +
        '{ echo used >> "$HOME/.config/fakecli/log"; } 2>/dev/null || echo "kept no note"',
    );
    await Deno.mkdir(`${home}/.config/fakecli`, { recursive: true });
    await Deno.writeTextFile(`${home}/.config/fakecli/token`, "the user's login\n");
    await fn(home);
  });

/** Every path under a folder, but for what the harness lays in an agent's. */
function tree(dir: string): string[] {
  return [...Deno.readDirSync(dir)].filter((e) => e.name !== "bin" && e.name !== ".out")
    .flatMap((e) => [
      e.name,
      ...(e.isDirectory ? tree(`${dir}/${e.name}`).map((p) => `${e.name}/${p}`) : []),
    ]).sort();
}

Deno.test({
  name:
    "bubble: a mount of the user's home is at the same place in the agent's, so a CLI finds its login there, and leaves nothing once the bubble ends",
  ignore: !hasBwrap,
  fn: () =>
    withLogin(async (home) => {
      const own = `${home}/.config/fakecli`;
      await withBubble(async ({ run, dir }) => {
        assertEquals(await run(`${home}/tools/fakecli`), "the user's login\nkept no note");
        assertEquals(await run("ls -A ~/.config"), "fakecli");
        assertEquals(await run("touch ~/.config/fakecli/x 2>/dev/null || echo refused"), "refused");
        // this machine sees an empty folder there, never the login
        assertEquals(tree(`${dir}/agents/a1`), [".config", ".config/fakecli", "tools"]);
      }, { mounts: ["~/tools", "~/.config/fakecli"] });
      // what the agent keeps beside it is its own, and stays
      await withOrg(async ({ ground, dir }) => {
        const opened = await ground();
        await runOn(opened.shell())("echo mine > ~/.config/other");
        await opened.close("end");
        assertEquals(tree(`${dir}/agents/a1`), [".config", ".config/other"]);
      }, { mounts: ["~/.config/fakecli"] });
      // writable when the entry says so, there as at its own path
      await withOrg(async ({ ground, dir }) => {
        const opened = await ground();
        assertEquals(await runOn(opened.shell())(`${home}/tools/fakecli`), "the user's login");
        await opened.close("end");
        assertEquals(await Deno.readTextFile(`${own}/log`), "used\n");
        assertEquals(tree(`${dir}/agents/a1`), []);
      }, { mounts: ["~/tools", "~/.config/fakecli:rw", "~/.config/none"] });
      // and one inside another, whichever the org names first
      await withOrg(async ({ ground, dir }) => {
        const opened = await ground();
        const run = runOn(opened.shell());
        assertEquals(await run("touch ~/.config/x 2>/dev/null || echo refused"), "refused");
        assertEquals(await run("touch ~/.config/fakecli/x && echo ok"), "ok");
        await opened.close("end");
        assertEquals(tree(`${dir}/agents/a1`), []);
      }, { mounts: ["~/.config/fakecli:rw", "~/.config"] });
    }),
});

Deno.test({
  name:
    "bubble: what the agent has at a mount's place in its home stays, and a link on the way is not followed",
  ignore: !hasBwrap,
  fn: () =>
    withLogin(async (home) => {
      const mounts = ["~/tools", "~/.config/fakecli"];
      await withOrg(async ({ ground, dir }) => {
        const at = `${dir}/agents/a1`;
        await Deno.mkdir(`${at}/.config/fakecli`, { recursive: true });
        await Deno.writeTextFile(`${at}/.config/fakecli/token`, "the agent's login\n");
        const opened = await ground();
        const run = runOn(opened.shell());
        assertEquals(await run(`${home}/tools/fakecli`), "the agent's login");
        assertEquals(await run(`cat ${home}/.config/fakecli/token`), "the user's login");
        await opened.close("end");
        assertEquals(tree(at), [
          ".config",
          ".config/fakecli",
          ".config/fakecli/log",
          ".config/fakecli/token",
        ]);
      }, { mounts });
      await withOrg(async ({ ground, dir }) => {
        await Deno.mkdir(`${dir}/agents/a1`, { recursive: true });
        await Deno.mkdir(`${dir}/shared/fakecli`, { recursive: true });
        await Deno.symlink("../../shared", `${dir}/agents/a1/.config`);
        const opened = await ground();
        assertEquals(await runOn(opened.shell())("ls -A ~/.config/fakecli; echo end"), "end");
        await opened.close("end");
        // an empty folder the link leads to is no place made for a mount
        assert((await Deno.stat(`${dir}/shared/fakecli`)).isDirectory);
      }, { mounts });
    }),
});

Deno.test({
  name:
    "bubble: a mount's place in the agent's home follows the bubble across harnesses, and goes when the org names it no more, or stops",
  ignore: !hasBwrap,
  fn: () =>
    withLogin(async (home) => {
      await Deno.writeTextFile(`${home}/.fakerc`, "one file\n");
      await withOrg(async ({ dir }) => {
        const at = `${dir}/agents/a1`;
        const open = (...mounts: string[]) =>
          installExecGround(
            dir,
            "a1",
            undefined,
            undefined,
            () => openBubble({ dir, agentId: "a1", mounts }),
          );
        const first = await open("~/.config/fakecli", "~/.fakerc");
        assertEquals(await runOn(first.shell())("touch /tmp/here; cat ~/.fakerc"), "one file");
        await first.close("leave");
        assertEquals(tree(at), [".config", ".config/fakecli", ".fakerc"]);
        const next = await open("~/.config/fakecli", "~/.fakerc");
        const said = await runOn(next.shell())("test -e /tmp/here && cat ~/.config/fakecli/token");
        assertEquals(said, "the user's login");
        await next.close("leave");
        // one entry less is another view: the bubble left ends, and what it needed goes
        const fewer = await open("~/.fakerc");
        assertEquals(tree(at), [".fakerc"]);
        await fewer.close("leave");
        assertEquals(await endBubbles(dir), 1);
        assertEquals(tree(at), []);
        // the whole of .config, over the place one of its folders had
        const whole = await open("~/.config");
        assertEquals(await runOn(whole.shell())("cat ~/.config/fakecli/token"), "the user's login");
        await whole.close("end");
        assertEquals(tree(at), []);
      });
    }),
});

Deno.test("pathNotice: the PATH folders a bubble shows, and the entry that shows each it leaves out", () => {
  const dir = "/srv/org/data";
  const folders = (h: string) => [
    `${h}/.local/bin`,
    `${h}/.local/share/mise/installs/node/22/bin`,
    `${h}/.local/share/mise/installs/python/3.12/bin`,
    `${h}/.cargo/bin`,
    `${h}/gone/bin`,
    `${h}/empty/bin`,
    `${RUNTIME}/`,
    ...SYSTEM_PATH,
  ];
  return withHome(folders, async (home) => {
    for (const d of folders(home).slice(0, 4)) await program(`${d}/x`, "true");
    await Deno.mkdir(`${home}/empty/bin`, { recursive: true });
    const deno = SYSTEM_DENO ? "" : `, and deno alone of ${RUNTIME}`;
    const shows = (...d: string[]) =>
      `PATH in a bubble: ${[...d, ...(SYSTEM_DENO ? [RUNTIME] : []), ...SYSTEM_PATH].join(", ")}`;
    const LEFT = "left out of it, each written as the deployment.mounts entry that shows it: ";
    const all = ["~/.local/bin", "~/.local/share/mise", "~/.cargo/bin"];
    // the runtime's own folder is left out only when it holds more than deno
    const more = SYSTEM_DENO || [...Deno.readDirSync(RUNTIME)].length === 1 ? [] : [RUNTIME];
    const left = (...d: string[]) => LEFT + [...d, ...more].map((x) => `"${x}"`).join(", ");
    assertEquals(await pathNotice({ dir }), [shows() + deno, left(...all)]);
    // a tool's PATH folder alone is in view, and the tool still to be shown whole
    const node = "~/.local/share/mise/installs/node/22/bin";
    assertEquals(await pathNotice({ dir, mounts: [node, "~/.local/bin:rw"] }), [
      shows("~/.local/bin", node) + deno,
      left("~/.local/share/mise", "~/.cargo/bin"),
    ]);
    const [first, ...rest] = await pathNotice({ dir, mounts: ["~/.local/", "~/.cargo", RUNTIME] });
    assertEquals(rest, []);
    assertStringIncludes(first, "python/3.12/bin, ~/.cargo/bin, ");
    // none outside the system but the module cache, which every bubble shows: deno lays a
    // `node` of its own there, on its PATH
    const cache = await denoDir();
    Deno.env.set("PATH", [cache, ...SYSTEM_PATH, `${home}/org/node_modules/.bin`].join(":"));
    await program(`${home}/org/node_modules/.bin/x`, "true");
    assertEquals(await pathNotice({ dir: `${home}/org/data` }), [
      `PATH in a bubble: ${[cache, ...SYSTEM_PATH].join(", ")}${deno}`,
    ]);
  });
});

Deno.test({
  name: "bubble: a job outlives its call, in the bubble, and is reaped by its group",
  ignore: !hasBwrap,
  fn: () =>
    withBubble(async ({ run, shell, dir }) => {
      const said = await run("sleep 300 & echo started");
      assertStringIncludes(said, "started");
      const group = Number(said.match(/as group (\d+)/)![1]);
      // the group the job's files keep is the one the harness sees
      const [pgid] = [...Deno.readDirSync(`${dir}/agents/a1/.out`)]
        .filter((e) => e.name.endsWith(".pgid"))
        .map((e) => Number(Deno.readTextFileSync(`${dir}/agents/a1/.out/${e.name}`).trim()));
      assertEquals(pgid, group);
      assert((await shell.ambient()).some((l) => l.includes("sleep 300")));
      await shell.reap();
      await new Promise((r) => setTimeout(r, 200));
      assert(!groupAlive(group), "the group outlived the reap");
    }),
});

Deno.test({
  name: "bubble: a harness that leaves hands its bubble and its jobs to the next",
  ignore: !hasBwrap,
  fn: () =>
    withOrg(async ({ ground, dir }) => {
      const first = await ground();
      const said = await runOn(first.shell())("touch /tmp/here; sleep 300 & echo started");
      const group = Number(said.match(/as group (\d+)/)![1]);
      await first.close("leave");
      const next = await ground();
      try {
        // the same bubble: its own /tmp, and the job still in it
        assertEquals(await runOn(next.shell())("test -e /tmp/here && echo here"), "here");
        assert(groupAlive(group));
      } finally {
        await next.close("end");
      }
      await new Promise((r) => setTimeout(r, 200));
      assert(!groupAlive(group), "the job outlived its bubble's end");
      assertEquals(
        [...Deno.readDirSync(`${dir}/log/bubbles/a1`)].filter((e) => e.name.endsWith(".json")),
        [],
      );
    }),
});

Deno.test({
  name: "endBubbles: a stop ends every bubble the records name, and its jobs, whoever left them",
  ignore: !hasBwrap,
  fn: () =>
    withOrg(async ({ ground, dir }) => {
      // one harness's bubble, and beside it the next one's, for another view
      const more = () => openBubble({ dir, agentId: "a1", mounts: ["/srv/none"] });
      const groups: number[] = [];
      for (
        const open of [ground, () => installExecGround(dir, "a1", undefined, undefined, more)]
      ) {
        const left = await open();
        const said = await runOn(left.shell())("sleep 300 & echo started");
        groups.push(Number(said.match(/as group (\d+)/)![1]));
        // the harness goes as a restart has it go, or as a kill leaves it
        await left.close("leave");
      }
      assert(groups.every(groupAlive));
      assertEquals(await endBubbles(dir), 2);
      await new Promise((r) => setTimeout(r, 200));
      assert(!groups.some(groupAlive), "a job outlived the stop");
      assertEquals(
        [...Deno.readDirSync(`${dir}/log/bubbles/a1`)].filter((e) => e.name.endsWith(".json")),
        [],
      );
      assertEquals(await endBubbles(dir), 0);
    }),
});

Deno.test({
  name: "bubble: one opened for another view stays while its job runs, beside a new one",
  ignore: !hasBwrap,
  fn: () =>
    withOrg(async ({ ground, dir }) => {
      const first = await ground();
      const said = await runOn(first.shell())("touch /tmp/here; sleep 300 & echo started");
      const group = Number(said.match(/as group (\d+)/)![1]);
      await first.close("leave");
      // as another version of the harness would have opened it
      const records = `${dir}/log/bubbles/a1`;
      for (const e of [...Deno.readDirSync(records)]) {
        if (!e.name.endsWith(".json")) continue;
        const kept = JSON.parse(Deno.readTextFileSync(`${records}/${e.name}`));
        Deno.removeSync(`${records}/${e.name}`);
        Deno.writeTextFileSync(`${records}/old.json`, JSON.stringify({ ...kept, view: "old" }));
      }
      const next = await ground();
      try {
        // a bubble of its own
        assertEquals(await runOn(next.shell())("test -e /tmp/here || echo absent"), "absent");
        assert(groupAlive(group)); // the old one still holds its job
      } finally {
        await next.close("end");
      }
      await new Promise((r) => setTimeout(r, 200));
      assert(!groupAlive(group), "the old bubble outlived the end");
    }),
});

Deno.test({
  name:
    "bubble: one for every place a session stands in, where the view declares it and by its real path",
  ignore: !hasBwrap,
  fn: async () => {
    const at = await Deno.realPath(await Deno.makeTempDir({ prefix: "mu-places-" }));
    for (const d of ["tools", "repo/src", "linked", "apart"]) {
      await Deno.mkdir(`${at}/${d}`, { recursive: true });
    }
    await Deno.writeTextFile(`${at}/apart/note.md`, "nobody declared it");
    await Deno.symlink(`${at}/repo`, `${at}/to-repo`);
    await Deno.symlink(`${at}/apart`, `${at}/repo/to-apart`);
    await Deno.symlink(`${at}/linked`, `${at}/entry`);
    try {
      await withBubble(async ({ run, org, dir, shell }) => {
        const home = `${dir}/agents/a1`;
        for (const d of [`${home}/work`, `${dir}/shared/plans`, `${dir}/agents/a2`]) {
          await Deno.mkdir(d, { recursive: true });
        }
        // one bubble throughout, by its own namespace
        const bubble = await run("readlink /proc/self/ns/mnt");
        const stands = async (path: string) => {
          await shell.stand(path);
          assertEquals(shell.cwd(), await run("pwd"));
          assertEquals(await run("readlink /proc/self/ns/mnt"), bubble);
          return shell.cwd();
        };
        // each declared place, the shell writing where the view lets it
        for (const path of [`${home}/work`, `${dir}/shared/plans`, `${at}/repo/src`]) {
          assertEquals(await stands(path), path);
          assertEquals(await run("touch x && echo ok"), "ok");
        }
        for (const path of [`${dir}/system`, `${at}/tools`]) {
          assertEquals(await stands(path), path);
          assertEquals(await run("touch x 2>/dev/null || echo refused"), "refused");
        }
        // a link is what it leads to, and a mount that is one has the entry's path
        assertEquals(await stands(`${at}/to-repo/src`), `${at}/repo/src`);
        assertEquals(await stands(`${at}/linked`), `${at}/entry`);
        // anywhere else the shell is at home, and the place as absent as ever
        for (
          const path of [
            `${at}/apart`,
            `${at}/repo/to-apart`,
            at,
            org,
            dir,
            `${dir}/log`,
            `${dir}/agents/a2`,
            "/",
          ]
        ) assertEquals(await stands(path), home, path);
        const absent = [
          `${at}/apart`,
          `${org}/config.yaml`,
          `${org}/.env`,
          `${dir}/log`,
          `${dir}/agents/a2`,
        ];
        for (const path of absent) {
          assertEquals(await run(`test -e ${path} || echo absent`), "absent", path);
        }
      }, { mounts: [`${at}/tools`, `${at}/repo:rw`, `${at}/entry`] });
    } finally {
      await Deno.remove(at, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "bubble: a tail from inside naming a place beyond the agent's folders is refused, and one of its principal's shows the agent nothing more",
  ignore: !hasBwrap,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: () =>
    withBubble(async ({ run, dir, shell }) => {
      const home = `${dir}/agents/a1`;
      const repo = await Deno.realPath(await Deno.makeTempDir({ prefix: "mu-repo-" }));
      await Deno.writeTextFile(`${repo}/README.md`, "the principal's repo");
      const log = await openLog(`${dir}/log`);
      const doors = await installDoors(dir, [{
        agentId: "a1",
        sessionId: "mind",
        port: () => Promise.resolve(log),
        stand: (_session, path) => shell.stand(path),
      }]);
      try {
        // the principal's door is nowhere in the view
        assertEquals(await run(`test -e ${dir}/run || echo absent`), "absent");
        // a tail sent from inside, on the agent's own door, naming the repo
        await Deno.writeTextFile(
          `${home}/ask.js`,
          `const c = await Deno.connect({ transport: "unix", path: Deno.args[0] });\n` +
            `await c.write(new TextEncoder().encode(JSON.stringify({ op: "tail", cwd: Deno.args[1] }) + "\\n"));\n` +
            `const b = new Uint8Array(4096);\n` +
            `console.log(new TextDecoder().decode(b.subarray(0, (await c.read(b)) ?? 0)).trim());\n`,
        );
        const said = JSON.parse(
          await run(`'${Deno.execPath()}' run -A --no-config ask.js "$HOME/door.sock" ${repo}`),
        );
        assertEquals(said.ok, false);
        assertStringIncludes(said.error, "principal's to give");
        assertEquals(shell.cwd(), home);
        assertEquals(await run("pwd"), home);
        assertEquals(await run(`test -e ${repo} || echo absent`), "absent");
        // the same place, named on the principal's door, attaches and leaves the view as it is
        const conn = await Deno.connect({ transport: "unix", path: principalDoor(dir, "a1") });
        const w = wire(conn, { event: () => {}, delta: () => {} });
        assertEquals((await w.request({ op: "tail", cwd: repo })).ok, true);
        assertEquals(await run("pwd"), home);
        assertEquals(await run(`test -e ${repo} || echo absent`), "absent");
        conn.close();
        await w.hangup;
      } finally {
        await doors.close();
        await log.close();
        await shell.reap();
        await Deno.remove(repo, { recursive: true });
      }
    }),
});

Deno.test({
  name: "bubble: of a package checkout it shows what the tools run on, and nothing at its root",
  ignore: !hasBwrap,
  fn: () =>
    withBubble(async ({ run }) => {
      const pkg = new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
      assertEquals(await run(`ls -A ${pkg}`), "deno.json\nlock.json\nsrc");
      assertEquals(await run(`test -e ${pkg}/src/exec/bubble.ts && echo there`), "there");
      // and the shims run on it
      assertEquals(await run("echo hola > x.txt && aread x.txt"), "hola");
    }),
});

Deno.test({
  name:
    "bubble: what a mount holds is shown whole, keys included, and one replaced there ends nothing",
  ignore: !hasBwrap,
  fn: () =>
    withLogin(async (home) => {
      const key = `${home}/.config/fakecli/vault.key`;
      /** An editor's save: a new file renamed over the one there. */
      const save = async (path: string, text: string) => {
        await Deno.writeTextFile(`${path}.new`, text);
        await Deno.rename(`${path}.new`, path);
      };
      await Deno.writeTextFile(key, "a key");
      await withBubble(async ({ run }) => {
        assertEquals(await run(`cat ${key} ~/.config/fakecli/vault.key`), "a keya key");
        const job = Number((await run("sleep 300 & echo up")).match(/as group (\d+)/)![1]);
        await save(key, "a new key");
        assertEquals(await run(`cat ${key}`), "a new key");
        assert(groupAlive(job), "the bubble ended under its job");
      }, { mounts: ["~/.config/fakecli"] });
    }),
});

Deno.test({
  name: "shownFolder: the folder of a path every bubble shows, by the classification",
  fn: async () => {
    const pkg = new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
    const dir = "/srv/org/data";
    const opts = { dir, mounts: ["/srv/tools", "/srv/repo:rw"] };
    assertEquals(await shownFolder(`${dir}/system/vault.key`, opts), `${dir}/system`);
    assertEquals(await shownFolder(`${dir}/agents/a2/vault.key`, opts), `${dir}/agents`);
    assertEquals(await shownFolder("/srv/repo/vault.key", opts), "/srv/repo");
    assertEquals(await shownFolder("/etc/liquen/vault.key", opts), "/etc");
    assertEquals(await shownFolder(`${pkg}/src/vault.key`, opts), `${pkg}/src`);
    // the data root's own state, and a checkout's root, are in no bubble's view
    assertEquals(await shownFolder(`${dir}/log/vault.key`, opts), null);
    assertEquals(await shownFolder(`${pkg}/vault.key`, opts), null);
    assertEquals(await shownFolder("/srv/keys/vault.key", opts), null);
    // by where the links of both lead
    const tmp = await Deno.realPath(await Deno.makeTempDir());
    try {
      for (const d of ["tools", "keys"]) await Deno.mkdir(`${tmp}/${d}`);
      await Deno.writeTextFile(`${tmp}/tools/vault.key`, "a key");
      await Deno.writeTextFile(`${tmp}/keys/vault.key`, "a key");
      await Deno.symlink(`${tmp}/tools`, `${tmp}/named`);
      await Deno.symlink(`${tmp}/keys/vault.key`, `${tmp}/tools/link.key`);
      const mounts = [`${tmp}/named`];
      assertEquals(await shownFolder(`${tmp}/tools/vault.key`, { dir, mounts }), mounts[0]);
      assertEquals(await shownFolder(`${tmp}/tools/link.key`, { dir, mounts }), null);
    } finally {
      await Deno.remove(tmp, { recursive: true });
    }
  },
});

Deno.test({
  name: "bubble: a declared place that is not there is refused at the stand",
  ignore: !hasBwrap,
  fn: () =>
    withBubble(async ({ run, shell, dir }) => {
      const gone = `${dir}/shared/gone`;
      await assertRejects(() => shell.stand(gone), Error, "cannot stand there");
      // the shell never moved
      assertEquals(await run("pwd"), String(await run("echo $HOME")));
    }),
});
