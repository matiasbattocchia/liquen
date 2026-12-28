import net from "node:net";
import tls from "node:tls";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { callerOf, type EgressAudit, type ProxyDeps, proxyRequest, startProxy } from "./proxy.ts";
import { openCA } from "./ca.ts";
import { Refused } from "./machine.ts";
import type { GrantBroker } from "./grants.ts";

/** The agent every test's shell speaks as, by its nonce. */
const AGENT = "ana";
const NONCE = "n0nce";
const AUTH = `Basic ${btoa(`${AGENT}:${NONCE}`)}`;
const caller = (agentId: string, nonce: string) => agentId === AGENT && nonce === NONCE;

/** The proxy as a shell is handed it: the agent and its nonce in the URL. */
const proxied = (port: number) => ({
  url: `http://127.0.0.1:${port}`,
  basicAuth: { username: AGENT, password: NONCE },
});

/** The grants the agent is fronted: one, under X. */
const grantFor = (agentId: string, name: string) =>
  Promise.resolve(
    agentId === AGENT && name === "X" ? { credentialKey: "google:ana", agentId: AGENT } : null,
  );

/** A broker stub: one grant's handle → one canned token. */
function fakeBroker(over: Partial<GrantBroker> = {}): GrantBroker {
  return {
    issue: () => "h-ana",
    accessTokenFor: (h) => Promise.resolve(h === "h-ana" ? "ya29.REAL" : null),
    ...over,
  };
}

/** One request through the proxy's core, made by the test's agent. */
const ask = (host: string, req: Request, deps: ProxyDeps) => proxyRequest(host, req, deps, AGENT);

/** Read the headers off an origin call the way proxyRequest makes it (string url + init). */
function headersOf(input: string | URL | Request, init?: RequestInit): Headers {
  return new Request(String(input), init).headers;
}

Deno.test("proxyRequest: swaps the placeholder for the real token, drops hop-by-hop + host", async () => {
  const seen: { url: string; auth: string | null; host: string | null } = {
    url: "",
    auth: null,
    host: null,
  };
  const audits: EgressAudit[] = [];
  const res = await ask(
    "www.googleapis.com",
    new Request("https://www.googleapis.com/calendar/v3/x?a=1", {
      headers: {
        authorization: "Bearer sentinel-X",
        host: "stale",
        connection: "keep-alive",
        "x-keep": "yes",
      },
    }),
    {
      ca: {} as never,
      caller,
      grantFor,
      broker: fakeBroker(),
      audit: (a) => audits.push(a),
      originFetch: (input, init) => {
        const h = headersOf(input, init);
        seen.url = String(input);
        seen.auth = h.get("authorization");
        seen.host = h.get("host");
        assertEquals(h.get("connection"), null); // hop-by-hop gone
        assertEquals(h.get("x-keep"), "yes"); // ordinary header kept
        return Promise.resolve(new Response("ok", { status: 200 }));
      },
    },
  );
  assertEquals(res.status, 200);
  assertEquals(seen.url, "https://www.googleapis.com/calendar/v3/x?a=1"); // rebuilt from host+path
  assertEquals(seen.auth, "Bearer ya29.REAL"); // the swap
  assertEquals(seen.host, null); // the stale tunnel host is dropped; fetch sets its own
  assertEquals(audits[0], {
    method: "GET",
    host: "www.googleapis.com",
    path: "/calendar/v3/x",
    status: 200,
    agentId: "ana",
    swapped: true,
  });
});

Deno.test("proxyRequest: an unhonorable placeholder 401s here — it never leaves the box", async () => {
  let originCalled = false;
  const res = await ask(
    "www.googleapis.com",
    new Request("https://www.googleapis.com/x", {
      headers: { authorization: "Bearer sentinel-X" },
    }),
    {
      ca: {} as never,
      caller,
      grantFor,
      broker: fakeBroker({ accessTokenFor: () => Promise.resolve(null) }),
      originFetch: () => {
        originCalled = true;
        return Promise.resolve(new Response("", { status: 200 }));
      },
    },
  );
  assertEquals(res.status, 401);
  assert(!originCalled, "the request must not be re-originated with a dead placeholder");
});

Deno.test("proxyRequest: gh's `token` scheme swaps too — and keeps its scheme", async () => {
  let sentAuth: string | null = null;
  const audits: EgressAudit[] = [];
  await ask(
    "api.github.com",
    new Request("https://api.github.com/repos/a/b/issues", {
      headers: { authorization: "token sentinel-X" },
    }),
    {
      ca: {} as never,
      caller,
      grantFor,
      broker: fakeBroker(),
      audit: (a) => audits.push(a),
      originFetch: (input, init) => {
        sentAuth = headersOf(input, init).get("authorization");
        return Promise.resolve(new Response("", { status: 200 }));
      },
    },
  );
  assertEquals(sentAuth, "token ya29.REAL"); // gh insists on `token`; the swap respects it
  assertEquals(audits[0].swapped, true);
});

Deno.test("proxyRequest: the handle is the marker, not the header — any value substitutes in place", async () => {
  const sent: Record<string, string | null> = {};
  await ask(
    "api.example.com",
    new Request("https://api.example.com/v1", {
      headers: { "x-api-key": "sentinel-X", "x-auth": "key=sentinel-X;v=1" },
    }),
    {
      ca: {} as never,
      caller,
      grantFor,
      broker: fakeBroker(),
      audit: () => {},
      originFetch: (input, init) => {
        const h = headersOf(input, init);
        sent.key = h.get("x-api-key");
        sent.combo = h.get("x-auth");
        return Promise.resolve(new Response("", { status: 200 }));
      },
    },
  );
  assertEquals(sent.key, "ya29.REAL"); // a custom tool's own header, no proxy change needed
  assertEquals(sent.combo, "key=ya29.REAL;v=1"); // the surroundings survive the substitution
});

Deno.test("proxyRequest: the grant's host binding refuses the swap — the origin is never dialed", async () => {
  const asked: (string | undefined)[] = [];
  let originCalled = false;
  const res = await ask(
    "httpbin.org",
    new Request("https://httpbin.org/headers", {
      headers: { authorization: "Bearer sentinel-X" },
    }),
    {
      ca: {} as never,
      caller,
      grantFor,
      broker: fakeBroker({
        // the real broker's hostAllowed, in miniature: this grant spends only toward github
        accessTokenFor: (_h, host) => {
          asked.push(host);
          return Promise.resolve(host === "api.github.com" ? "ya29.REAL" : null);
        },
      }),
      audit: () => {},
      originFetch: () => {
        originCalled = true;
        return Promise.resolve(new Response("", { status: 200 }));
      },
    },
  );
  assertEquals(res.status, 401);
  assertEquals(asked, ["httpbin.org"]); // the dialed authority reaches the broker's check
  assert(!originCalled, "a refused handle must not leave the box toward the echo endpoint");
});

Deno.test("proxyRequest: the broker judges the path the origin is sent — dot segments resolved", async () => {
  const asked: (string | undefined)[] = [];
  const sent: string[] = [];
  await ask(
    "api.example.com",
    new Request("https://api.example.com/organization/42/sonar/../../7/sonar/events?limit=1", {
      headers: { authorization: "Bearer sentinel-X" },
    }),
    {
      ca: {} as never,
      caller,
      grantFor,
      broker: fakeBroker({
        accessTokenFor: (_h, _host, path) => {
          asked.push(path);
          return Promise.resolve("ya29.REAL");
        },
      }),
      audit: () => {},
      originFetch: (url) => {
        sent.push(String(url));
        return Promise.resolve(new Response("", { status: 200 }));
      },
    },
  );
  // the binding sees /organization/7/…, as the origin will: a prefix check on the raw
  // target would have passed it as the 42's
  assertEquals(asked, ["/organization/7/sonar/events"]);
  assertEquals(sent, ["https://api.example.com/organization/7/sonar/events?limit=1"]);
});

Deno.test("proxyRequest: a request with no placeholder passes through untouched", async () => {
  let sentAuth: string | null = "unset";
  await ask(
    "www.googleapis.com",
    new Request("https://www.googleapis.com/x", {
      headers: { authorization: "Bearer real-oauth" },
    }),
    {
      ca: {} as never,
      caller,
      grantFor,
      broker: fakeBroker(),
      originFetch: (input, init) => {
        sentAuth = headersOf(input, init).get("authorization");
        return Promise.resolve(new Response("", { status: 200 }));
      },
    },
  );
  assertEquals(sentAuth, "Bearer real-oauth"); // not our handle → not our business
});

Deno.test("startProxy: a real TLS tunnel terminates and the swap reaches the origin", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const ca = await openCA(dir);
    let originAuth: string | null = null;
    const originUrls: string[] = [];
    const proxy = startProxy({
      ca,
      caller,
      grantFor,
      broker: fakeBroker(),
      audit: () => {},
      // stand in for Google: capture what actually arrived after TLS termination
      originFetch: (input, init) => {
        originAuth = headersOf(input, init).get("authorization");
        originUrls.push(String(input));
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      },
    });
    try {
      // a client that trusts ONLY the liquen CA (what SSL_CERT_FILE does for the child), dialing
      // through the CONNECT proxy — i.e. the whole chain, minus the tool binary
      const caCert = await Deno.readTextFile(ca.caPath);
      const client = Deno.createHttpClient({
        caCerts: [caCert],
        proxy: proxied(proxy.port),
      });
      const res = await fetch("https://www.googleapis.com/calendar/v3/x", {
        headers: { authorization: "Bearer sentinel-X" },
        client,
      });
      assertEquals(res.status, 200);
      assertEquals((await res.json()).ok, true);
      assertEquals(originAuth, "Bearer ya29.REAL"); // the credential was injected at the last hop
      assertEquals(originUrls[0], "https://www.googleapis.com/calendar/v3/x");

      // a non-443 dial keeps its port all the way to the origin
      const odd = await fetch("https://www.googleapis.com:8443/calendar/v3/x", { client });
      assertEquals(odd.status, 200);
      await odd.body?.cancel();
      assertEquals(originUrls[1], "https://www.googleapis.com:8443/calendar/v3/x");
      client.close();
    } finally {
      await proxy.shutdown();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("startProxy: a tunnel that can't be stood up answers 502 — it never hangs", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const ca = await openCA(dir);
    const proxy = startProxy({ ca, caller, grantFor, broker: fakeBroker(), audit: () => {} });
    try {
      // `bad_host` fails the CA's host check, so no leaf can be minted for the tunnel
      const conn = await Deno.connect({ hostname: "127.0.0.1", port: proxy.port });
      await conn.write(
        new TextEncoder().encode(
          `CONNECT bad_host:443 HTTP/1.1\r\nproxy-authorization: ${AUTH}\r\n\r\n`,
        ),
      );
      const buf = new Uint8Array(64);
      const n = await conn.read(buf);
      assert(
        new TextDecoder().decode(buf.subarray(0, n ?? 0)).startsWith("HTTP/1.1 502"),
        "the client must get an answer, not a hang",
      );
      conn.close();
    } finally {
      await proxy.shutdown();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("startProxy: an authority no grant fronts is tunneled blind — the origin's own bytes", async () => {
  const dir = await Deno.makeTempDir();
  const ca = await openCA(dir);
  // the origin: a plain listener that echoes — blind means it never sees a liquen leaf
  const origin = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const echoing = (async () => {
    for await (const c of origin) {
      c.readable.pipeTo(c.writable).catch(() => {});
    }
  })();
  const originPort = (origin.addr as Deno.NetAddr).port;
  const seen: EgressAudit[] = [];
  const proxy = startProxy({
    ca,
    caller,
    grantFor,
    broker: fakeBroker(),
    audit: (a) => seen.push(a),
    terminates: (authority) => authority === "www.googleapis.com",
  });
  try {
    const conn = await Deno.connect({ hostname: "127.0.0.1", port: proxy.port });
    await conn.write(
      new TextEncoder().encode(
        `CONNECT 127.0.0.1:${originPort} HTTP/1.1\r\nproxy-authorization: ${AUTH}\r\n\r\n`,
      ),
    );
    const buf = new Uint8Array(256);
    let n = await conn.read(buf);
    assert(new TextDecoder().decode(buf.subarray(0, n ?? 0)).startsWith("HTTP/1.1 200"));
    await conn.write(new TextEncoder().encode("hello origin"));
    n = await conn.read(buf);
    assertEquals(new TextDecoder().decode(buf.subarray(0, n ?? 0)), "hello origin");
    conn.close();
    assertEquals(seen.map((a) => [a.method, a.host, a.swapped]), [
      ["CONNECT", `127.0.0.1:${originPort}`, false],
    ]);
  } finally {
    await proxy.shutdown();
    origin.close();
    await echoing.catch(() => {});
    await Deno.remove(dir, { recursive: true });
  }
});

// The bug this rule exists for: `fetch` hands back a DECODED body but headers that
// describe the ENCODED entity. Copying them through truncates every reader at the
// compressed length — which is how a 170 KB Google discovery document reached an agent
// as 23 KB of valid-prefix JSON and broke `gws` with a parse error.
Deno.test("proxyRequest: the answer is identity — no encoding headers survive a decoded body", async () => {
  const body = JSON.stringify({ padding: "x".repeat(50_000) }); // what fetch DECODED
  let sentAcceptEncoding: string | null = "unset";
  const res = await ask(
    "www.googleapis.com",
    new Request("https://www.googleapis.com/discovery/v1/apis/calendar/v3/rest", {
      // a client that negotiates for itself: fetch would decode for ITS terms, not these
      headers: { "accept-encoding": "gzip, deflate, br" },
    }),
    {
      ca: null as never,
      caller,
      grantFor,
      broker: fakeBroker(),
      audit: () => {},
      originFetch: (input, init) => {
        sentAcceptEncoding = headersOf(input, init).get("accept-encoding");
        return Promise.resolve(
          new Response(body, {
            headers: {
              "content-type": "application/json",
              "content-encoding": "gzip", // true of the wire, false of `body`
              "content-length": "22828", // the compressed count — a reader would stop here
            },
          }),
        );
      },
    },
  );

  // the client's own negotiation never reaches the origin: fetch asks for what it decodes
  assertEquals(sentAcceptEncoding, null);
  assertEquals(res.headers.get("content-encoding"), null);
  assertEquals(res.headers.get("content-length"), null);
  assertEquals(res.headers.get("content-type"), "application/json"); // the rest rides through
  // and the whole body arrives, not the first 22828 bytes of it
  const got = await res.text();
  assertEquals(got.length, body.length);
  assertEquals(JSON.parse(got).padding.length, 50_000);
});

/** Send a CONNECT down `conn`, with the agent's credentials unless `auth` is null, and read
 *  the answer's head and body. */
async function connect(
  conn: Deno.Conn,
  authority: string,
  auth: string | null = AUTH,
): Promise<string> {
  const said = auth === null ? "" : `proxy-authorization: ${auth}\r\n`;
  await conn.write(new TextEncoder().encode(`CONNECT ${authority} HTTP/1.1\r\n${said}\r\n`));
  const buf = new Uint8Array(1024);
  const n = await conn.read(buf);
  return new TextDecoder().decode(buf.subarray(0, n ?? 0));
}

Deno.test("startProxy: a dial that fails is answered 502, and the answer says why", async () => {
  const dir = await Deno.makeTempDir();
  const ca = await openCA(dir);
  const seen: EgressAudit[] = [];
  const closed = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (closed.addr as Deno.NetAddr).port;
  closed.close();
  const proxy = startProxy({
    ca,
    caller,
    grantFor,
    broker: fakeBroker(),
    audit: (a) => seen.push(a),
    terminates: () => false,
  });
  try {
    const conn = await Deno.connect({ hostname: "127.0.0.1", port: proxy.port });
    const answer = await connect(conn, `127.0.0.1:${port}`);
    assert(answer.startsWith(`HTTP/1.1 502 127.0.0.1:${port} did not answer\r\n`), answer);
    conn.close();
    assertEquals(seen.map((a) => [a.host, a.status]), [[`127.0.0.1:${port}`, 502]]);
  } finally {
    await proxy.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

/** A plain-HTTP origin on loopback that answers each request with `name`, the path it was
 *  asked and the Authorization it was sent. */
function plainOrigin(name: string) {
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    (req) =>
      new Response(
        `${name} ${new URL(req.url).pathname} ${req.headers.get("authorization") ?? "-"}`,
      ),
  );
  return { server, authority: `127.0.0.1:${server.addr.port}` };
}

/** Read off `conn` until what arrived holds `want`. */
async function readUntil(conn: Deno.Conn, want: string): Promise<string> {
  const buf = new Uint8Array(4096);
  let got = "";
  while (!got.includes(want)) {
    const n = await conn.read(buf);
    if (n === null) break;
    got += new TextDecoder().decode(buf.subarray(0, n));
  }
  return got;
}

Deno.test("startProxy: a plain-HTTP request to a fronted local service is swapped", async () => {
  const dir = await Deno.makeTempDir();
  const ca = await openCA(dir);
  const seen: EgressAudit[] = [];
  const origin = plainOrigin("api");
  const proxy = startProxy({
    ca,
    caller,
    grantFor,
    broker: fakeBroker(),
    audit: (a) => seen.push(a),
    plain: (authority) => authority === origin.authority,
  });
  const client = Deno.createHttpClient({ proxy: proxied(proxy.port) });
  try {
    const res = await fetch(`http://${origin.authority}/organization/1/deals`, {
      client,
      headers: { authorization: "Bearer sentinel-X" },
    });
    assertEquals(await res.text(), "api /organization/1/deals Bearer ya29.REAL");
    assertEquals(seen.map((a) => [a.method, a.host, a.path, a.status, a.swapped]), [
      ["GET", origin.authority, "/organization/1/deals", 200, true],
    ]);
  } finally {
    client.close();
    await proxy.shutdown();
    await origin.server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("proxyRequest: a credential never rides plain HTTP to a host named without its port", async () => {
  let dialed = 0;
  const seen: EgressAudit[] = [];
  const deps = {
    ca: null as never,
    caller,
    grantFor,
    broker: fakeBroker(),
    audit: (a: EgressAudit) => seen.push(a),
    plain: (authority: string) => authority === "localhost:8080",
    originFetch: () => {
      dialed++;
      return Promise.resolve(new Response("ok"));
    },
  };
  const req = (url: string) =>
    new Request(url, { headers: { authorization: "Bearer sentinel-X" } });
  const clear = await ask("www.googleapis.com", req("http://www.googleapis.com/x"), deps);
  assertEquals(clear.status, 403);
  assertEquals(dialed, 0);
  // the same request over TLS, and one to the host named with its port, are spent
  const tls = await ask("www.googleapis.com", req("https://www.googleapis.com/x"), deps);
  const local = await ask("localhost:8080", req("http://localhost:8080/x"), deps);
  assertEquals([tls.status, local.status, dialed], [200, 200, 2]);
  // a plain request carrying no credential goes anywhere
  const none = await ask("example.com", new Request("http://example.com/"), deps);
  assertEquals([none.status, dialed], [200, 3]);
  assertEquals(seen.map((a) => [a.host, a.status, a.swapped]), [
    ["www.googleapis.com", 403, false],
    ["www.googleapis.com", 200, true],
    ["localhost:8080", 200, true],
    ["example.com", 200, false],
  ]);
});

Deno.test("startProxy: one plain-HTTP connection carries requests to two origins", async () => {
  const dir = await Deno.makeTempDir();
  const ca = await openCA(dir);
  const one = plainOrigin("one");
  const two = plainOrigin("two");
  const proxy = startProxy({ ca, caller, grantFor, broker: fakeBroker(), audit: () => {} });
  try {
    const conn = await Deno.connect({ hostname: "127.0.0.1", port: proxy.port });
    const ask = (authority: string) =>
      conn.write(
        new TextEncoder().encode(
          `GET http://${authority}/x HTTP/1.1\r\nhost: ${authority}\r\n` +
            `proxy-authorization: ${AUTH}\r\nproxy-connection: keep-alive\r\n\r\n`,
        ),
      );
    await ask(one.authority);
    assert((await readUntil(conn, "one /x -")).includes("HTTP/1.1 200"));
    await ask(two.authority);
    assert((await readUntil(conn, "two /x -")).includes("HTTP/1.1 200"));
    conn.close();
  } finally {
    await proxy.shutdown();
    await one.server.shutdown();
    await two.server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("startProxy: a plain-HTTP upgrade is bridged to its origin, in origin form", async () => {
  const dir = await Deno.makeTempDir();
  const ca = await openCA(dir);
  // the origin: reads the upgrade's head, switches, then echoes
  const origin = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const authority = `127.0.0.1:${(origin.addr as Deno.NetAddr).port}`;
  let head = "";
  const switching = (async () => {
    const c = await origin.accept();
    head = await readUntil(c, "\r\n\r\n");
    await c.write(
      new TextEncoder().encode(
        "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n",
      ),
    );
    await c.readable.pipeTo(c.writable).catch(() => {});
  })();
  const seen: EgressAudit[] = [];
  const proxy = startProxy({
    ca,
    caller,
    grantFor,
    broker: fakeBroker(),
    audit: (a) => seen.push(a),
  });
  try {
    const conn = await Deno.connect({ hostname: "127.0.0.1", port: proxy.port });
    await conn.write(
      new TextEncoder().encode(
        `GET http://${authority}/hmr?t=1 HTTP/1.1\r\nhost: ${authority}\r\n` +
          `proxy-authorization: ${AUTH}\r\n` +
          "connection: Upgrade\r\nupgrade: websocket\r\nproxy-connection: keep-alive\r\n\r\n",
      ),
    );
    assert((await readUntil(conn, "\r\n\r\n")).startsWith("HTTP/1.1 101"));
    await conn.write(new TextEncoder().encode("ping"));
    assertEquals(await readUntil(conn, "ping"), "ping");
    assert(head.startsWith("GET /hmr?t=1 HTTP/1.1\r\n"), head);
    assert(!/proxy-connection/i.test(head), head);
    assertEquals(seen.map((a) => [a.method, a.host, a.path, a.status]), [
      ["GET", authority, "/hmr", 101],
    ]);
    conn.close();
  } finally {
    await proxy.shutdown();
    origin.close();
    await switching.catch(() => {});
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("startProxy: a plain-HTTP request that names no origin is answered 400", async () => {
  const dir = await Deno.makeTempDir();
  const ca = await openCA(dir);
  const proxy = startProxy({ ca, caller, grantFor, broker: fakeBroker(), audit: () => {} });
  try {
    const conn = await Deno.connect({ hostname: "127.0.0.1", port: proxy.port });
    await conn.write(new TextEncoder().encode("GET /x HTTP/1.1\r\nhost: a\r\n\r\n"));
    const answer = await readUntil(conn, "CONNECT host:port");
    assert(answer.startsWith("HTTP/1.1 400"), answer);
    conn.close();
  } finally {
    await proxy.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("startProxy: a decrypted tunnel carries a body up and every cookie down", async () => {
  const dir = await Deno.makeTempDir();
  const ca = await openCA(dir);
  const proxy = startProxy({
    ca,
    caller,
    grantFor,
    broker: fakeBroker(),
    audit: () => {},
    originFetch: async (input, init) => {
      const got = await new Request(String(input), init).text();
      const headers = new Headers();
      headers.append("set-cookie", "a=1");
      headers.append("set-cookie", "b=2");
      return new Response(`got ${got.length}`, { headers });
    },
  });
  try {
    const client = Deno.createHttpClient({
      caCerts: [await Deno.readTextFile(ca.caPath)],
      proxy: proxied(proxy.port),
    });
    for (const size of [300_000, 0]) {
      const res = await fetch("https://api.example.com/upload", {
        method: "POST",
        body: "x".repeat(size),
        client,
      });
      assertEquals(res.headers.getSetCookie(), ["a=1", "b=2"]);
      assertEquals(await res.text(), `got ${size}`);
    }
    client.close();
  } finally {
    await proxy.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("startProxy: a decrypted tunnel stays open for the client's next request", async () => {
  const dir = await Deno.makeTempDir();
  const ca = await openCA(dir);
  const proxy = startProxy({
    ca,
    caller,
    grantFor,
    broker: fakeBroker(),
    audit: () => {},
    originFetch: () => Promise.resolve(new Response("ok")),
  });
  try {
    const raw = await Deno.connect({ hostname: "127.0.0.1", port: proxy.port });
    assert((await connect(raw, "api.example.com:443")).startsWith("HTTP/1.1 200"));
    const conn = await Deno.startTls(raw, {
      hostname: "api.example.com",
      caCerts: [await Deno.readTextFile(ca.caPath)],
    });
    // one answer, read to its last chunk; null once the proxy has closed the tunnel
    const answer = async (): Promise<string | null> => {
      const req = "GET /x HTTP/1.1\r\nhost: api.example.com\r\n\r\n";
      await conn.write(new TextEncoder().encode(req));
      const buf = new Uint8Array(4096);
      let text = "";
      while (!text.endsWith("\r\n0\r\n\r\n")) {
        const n = await conn.read(buf).catch(() => null);
        if (n === null) return null;
        text += new TextDecoder().decode(buf.subarray(0, n));
      }
      return text;
    };
    assert((await answer())?.startsWith("HTTP/1.1 200"));
    // the client's next request comes once the first is answered, on the same tunnel
    await new Promise((r) => setTimeout(r, 50));
    const second = await answer();
    assert(second?.startsWith("HTTP/1.1 200"), "the tunnel closed after its first answer");
    conn.close();
  } finally {
    await proxy.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

/** A proxy whose origin answers `/cut` by hanging up half way and anything else with "ok". */
async function rudely(
  fn: (t: {
    port: number;
    /** A client's socket on the proxy. */
    dial: () => Promise<net.Socket>;
    /** One in a decrypted tunnel, and the socket under it. */
    tunnel: () => Promise<{ inner: tls.TLSSocket; under: net.Socket }>;
  }) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  const origin = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const cutting = (async () => {
    for await (const c of origin) {
      await c.read(new Uint8Array(4096));
      await c.write(
        new TextEncoder().encode("HTTP/1.1 200 OK\r\ncontent-length: 9000\r\n\r\nhalf"),
      );
      await new Promise((r) => setTimeout(r, 30));
      c.close();
    }
  })();
  const proxy = startProxy({
    ca: await openCA(dir),
    caller,
    grantFor,
    broker: fakeBroker(),
    audit: () => {},
    originFetch: async (input, init) => {
      const { port } = origin.addr as Deno.NetAddr;
      if (new URL(String(input)).pathname === "/cut") {
        return await fetch(`http://127.0.0.1:${port}/`);
      }
      await new Request(String(input), init).text();
      return new Response("ok");
    },
  });
  const sockets: net.Socket[] = [];
  const dial = () =>
    new Promise<net.Socket>((ready, refused) => {
      const s = net.connect(proxy.port, "127.0.0.1", () => ready(s));
      s.on("error", refused);
      sockets.push(s);
    });
  const tunnel = async () => {
    const under = await dial();
    under.write(`CONNECT x.test:443 HTTP/1.1\r\nproxy-authorization: ${AUTH}\r\n\r\n`);
    await new Promise((r) => under.once("data", r));
    const inner = tls.connect({ socket: under, rejectUnauthorized: false });
    inner.on("error", () => {});
    await new Promise((r) => inner.once("secureConnect", r));
    return { inner, under };
  };
  try {
    await fn({ port: proxy.port, dial, tunnel });
  } finally {
    for (const s of sockets) s.destroy();
    await proxy.shutdown();
    origin.close();
    await cutting;
    await Deno.remove(dir, { recursive: true });
  }
}

/** All a socket is sent until its other side closes it, or `ms`. */
const heard = (s: net.Socket, ms = 1000) =>
  new Promise<string>((done) => {
    let text = "";
    s.on("data", (d: Uint8Array) => text += new TextDecoder().decode(d));
    s.once("close", () => done(text));
    setTimeout(() => done(text), ms);
  });

/** Leave without a goodbye: the other side's next read or write is refused. */
const reset = (s: net.Socket) => void s.resetAndDestroy();
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HEAD = `host: x.test\r\nproxy-authorization: ${AUTH}\r\n`;

// whatever a client does, the harness it would take down is this test's process
const RUDE: [string, (t: Parameters<Parameters<typeof rudely>[0]>[0]) => Promise<void>][] = [
  ["a client's reset before it is accepted", ({ port }) => {
    // this thread waits for the clients to be gone, so none is accepted before
    const { success } = new Deno.Command(Deno.execPath(), {
      args: [
        "eval",
        "--no-config",
        `import net from "node:net";
         for (let i = 0; i < 3; i++) {
           const s = net.connect(${port}, "127.0.0.1");
           await new Promise((r) => s.once("connect", r));
           s.resetAndDestroy();
         }`,
      ],
    }).outputSync();
    assert(success);
    return Promise.resolve();
  }],
  ["a client's reset in the CONNECT head", async ({ dial }) => {
    const s = await dial();
    s.write("CONNECT x.te");
    await pause(20);
    reset(s);
  }],
  ["no TLS in the tunnel, or half of it", async ({ dial }) => {
    for (const bytes of ["no hello at all\r\n\r\n", "\x16\x03\x01\x00\xc8\x01"]) {
      const s = await dial();
      s.write(`CONNECT x.test:443 HTTP/1.1\r\nproxy-authorization: ${AUTH}\r\n\r\n`);
      await new Promise((r) => s.once("data", r));
      s.write(bytes, "latin1");
      await pause(20);
      reset(s);
    }
  }],
  ["a client's reset half way through a body", async ({ tunnel }) => {
    const { inner, under } = await tunnel();
    inner.write("POST /a HTTP/1.1\r\nhost: x.test\r\ncontent-length: 900\r\n\r\nhalf");
    await pause(30);
    reset(under);
  }],
  ["a GET with a body, and a TRACE", async ({ dial, tunnel }) => {
    const ask = async (s: net.Socket, request: string) => {
      const answer = heard(s);
      s.write(request);
      const said = await answer;
      assert(said.startsWith("HTTP/1.1 501"), said || "no answer");
      assert(said.includes("this request cannot be passed on"), said);
    };
    const get = "HTTP/1.1\r\nhost: x.test\r\ncontent-length: 3\r\n\r\nabc";
    await ask((await tunnel()).inner, `GET /a ${get}`);
    await ask((await tunnel()).inner, "TRACE /a HTTP/1.1\r\nhost: x.test\r\n\r\n");
    await ask(await dial(), `TRACE http://x.test/a HTTP/1.1\r\n${HEAD}\r\n`);
  }],
  ["a user name that does not decode", async ({ dial }) => {
    const named = `proxy-authorization: Basic ${btoa("%:x")}\r\n`;
    const plain = `GET http://x.test/a HTTP/1.1\r\nhost: x.test\r\n${named}`;
    for (
      const request of [
        plain,
        `${plain}connection: upgrade\r\nupgrade: websocket\r\n`,
        `CONNECT x.test:443 HTTP/1.1\r\n${named}`,
      ]
    ) {
      const s = await dial();
      const answer = heard(s);
      s.write(`${request}\r\n`);
      const said = await answer;
      assert(said.startsWith("HTTP/1.1 407"), said || "no answer");
    }
  }],
  ["an answer its origin leaves half way", async ({ dial, tunnel }) => {
    for (const [s, target] of [[(await tunnel()).inner, ""], [await dial(), "http://x.test"]]) {
      const answer = heard(s as net.Socket);
      (s as net.Socket).write(`GET ${target}/cut HTTP/1.1\r\n${HEAD}\r\n`);
      const said = await answer;
      assert(said.includes("half"), said || "no answer");
      // the client is not told the answer was whole
      assert(!said.endsWith("0\r\n\r\n"), said);
    }
  }],
];
for (const [what, act] of RUDE) {
  Deno.test(`startProxy: it outlives ${what}, and serves the next`, () =>
    rudely(async (t) => {
      await act(t);
      await pause(50);
      const { inner } = await t.tunnel();
      const answer = heard(inner, 300);
      inner.write("GET /a HTTP/1.1\r\nhost: x.test\r\n\r\n");
      assert((await answer).startsWith("HTTP/1.1 200"));
    }));
}

Deno.test({
  name: "startProxy: a client that resets leaves no connection open behind it",
  ignore: Deno.build.os !== "linux",
  fn: () =>
    rudely(async ({ dial }) => {
      const open = () => [...Deno.readDirSync("/proc/self/fd")].length;
      const before = open();
      for (let i = 0; i < 30; i++) {
        const s = await dial();
        s.write("CONNECT x.te");
        await pause(2);
        reset(s);
      }
      await pause(200);
      assert(open() < before + 10, `${before} descriptors, then ${open()}`);
    }),
});

for (const way of ["a decrypted tunnel", "plain HTTP"]) {
  Deno.test(`startProxy: a client that leaves over ${way} before its origin answers takes the request with it`, async () => {
    const dir = await Deno.makeTempDir();
    // an origin that takes the request and answers nothing
    const { promise: asked, resolve: arrived } = Promise.withResolvers<void>();
    const { promise: ended, resolve: closed } = Promise.withResolvers<string>();
    const origin = net.createServer((s) => {
      s.on("error", () => {});
      s.on("data", () => arrived());
      s.on("close", () => closed("closed"));
    });
    await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
    const { port } = origin.address() as net.AddressInfo;
    const audits: EgressAudit[] = [];
    const proxy = startProxy({
      ca: await openCA(dir),
      caller,
      grantFor,
      broker: fakeBroker(),
      audit: (a) => audits.push(a),
      plain: () => true,
      originFetch: (input, init) =>
        fetch(`http://127.0.0.1:${port}${new URL(String(input)).pathname}`, init),
    });
    const client = net.connect(proxy.port, "127.0.0.1");
    client.on("error", () => {});
    try {
      await new Promise((r) => client.once("connect", r));
      if (way === "plain HTTP") {
        client.write(
          `GET http://x.test/a HTTP/1.1\r\n${HEAD}authorization: Bearer sentinel-X\r\n\r\n`,
        );
      } else {
        client.write(`CONNECT x.test:443 HTTP/1.1\r\n${HEAD}\r\n`);
        await new Promise((r) => client.once("data", r));
        const inner = tls.connect({ socket: client, rejectUnauthorized: false });
        inner.on("error", () => {});
        await new Promise((r) => inner.once("secureConnect", r));
        inner.write(
          "GET /a HTTP/1.1\r\nhost: x.test\r\nauthorization: Bearer sentinel-X\r\n\r\n",
        );
      }
      await asked;
      client.destroy();
      assertEquals(await Promise.race([ended, pause(2000)]), "closed");
      // the origin had the request, token and all: the audit says so
      assertEquals(audits.map((a) => [a.method, a.path, a.status, a.swapped]), [
        ["GET", "/a", 499, true],
      ]);
    } finally {
      client.destroy();
      await proxy.shutdown();
      origin.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test("startProxy: a client that sends no request, or half a CONNECT, is answered 408 and closed", async () => {
  const dir = await Deno.makeTempDir();
  const proxy = startProxy(
    {
      ca: await openCA(dir),
      caller,
      grantFor,
      broker: fakeBroker(),
      audit: () => {},
      originFetch: () => Promise.resolve(new Response("ok")),
    },
    { idleMs: 100 },
  );
  try {
    for (const said of ["", "CONNECT x.te"]) {
      const s = net.connect(proxy.port, "127.0.0.1");
      const answer = heard(s, 2000);
      if (said) s.write(said);
      assertStringIncludes(await answer, "HTTP/1.1 408 no request came in 0.1 s");
      assert(s.destroyed || s.readableEnded, "the connection is still open");
      s.destroy();
    }
  } finally {
    await proxy.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("startProxy: a connection with no request under way is closed, wherever its client stopped, and one with a request, a blind tunnel or an upgrade stands", async () => {
  const dir = await Deno.makeTempDir();
  const blind = net.createServer((s) => {
    s.on("error", () => {});
    s.once("data", () => s.write("HTTP/1.1 101 Switching Protocols\r\n\r\n"));
  });
  await new Promise<void>((r) => blind.listen(0, "127.0.0.1", r));
  const origin = `127.0.0.1:${(blind.address() as net.AddressInfo).port}`;
  const proxy = startProxy({
    ca: await openCA(dir),
    caller,
    grantFor,
    broker: fakeBroker(),
    audit: () => {},
    terminates: (authority) => authority === "x.test",
    originFetch: async (input) => {
      if (String(input).endsWith("/slow")) await pause(900);
      // it answers before it reads what it is sent
      if (String(input).endsWith("/full")) return new Response("full", { status: 413 });
      return new Response("ok");
    },
  }, { idleMs: 300 });
  const sockets: net.Socket[] = [];
  const dial = async (said: string) => {
    const s = net.connect(proxy.port, "127.0.0.1");
    s.on("error", () => {});
    sockets.push(s);
    await new Promise((r) => s.once("connect", r));
    s.write(said);
    return s;
  };
  const tunnel = async (to: string) => {
    const s = await dial(`CONNECT ${to} HTTP/1.1\r\n${HEAD}\r\n`);
    await new Promise((r) => s.once("data", r));
    return s;
  };
  const secured = async () => {
    const under = await tunnel("x.test:443");
    const inner = tls.connect({ socket: under, rejectUnauthorized: false });
    inner.on("error", () => {});
    await new Promise((r) => inner.once("secureConnect", r));
    return { under, inner };
  };
  const GET = (target: string, more = "") => `GET ${target} HTTP/1.1\r\n${HEAD}${more}\r\n`;
  /** How long the proxy keeps `s`, up to a second. */
  const kept = async (s: net.Socket) => {
    const from = performance.now();
    s.resume();
    if (!s.destroyed) await Promise.race([new Promise((r) => s.once("close", r)), pause(1000)]);
    return performance.now() - from;
  };
  try {
    const answered = async () => {
      const { under, inner } = await secured();
      const first = new Promise((r) => inner.once("data", r));
      inner.write(GET("/a"));
      await first;
      return under;
    };
    const stopped: Record<string, () => Promise<net.Socket>> = {
      "after the CONNECT": () => tunnel("x.test:443"),
      "half way through the handshake": async () => {
        const s = await tunnel("x.test:443");
        s.write(new Uint8Array([22, 3, 1, 2, 0, 1, 0]));
        return s;
      },
      "after the handshake": async () => (await secured()).under,
      "after an answer": answered,
      "half way through a plain head": () => dial("GET http://x.test/a HTTP/1.1\r\nhost:"),
      "after a plain answer": async () => {
        const s = await dial(GET("http://x.test/a"));
        await new Promise((r) => s.once("data", r));
        return s;
      },
    };
    await Promise.all(
      Object.entries(stopped).map(async ([where, stop]) => {
        const ms = await kept(await stop());
        assert(ms < 900, `stopped ${where}: still open`);
      }),
    );
    const { under, inner } = await secured();
    inner.write(GET("/slow"));
    const upgrade = "connection: upgrade\r\nupgrade: websocket\r\n";
    const standing: Record<string, net.Socket> = {
      "a request its origin is slow to answer": under,
      "a blind tunnel": await tunnel(origin),
      "an upgrade": await dial(GET(`http://${origin}/ws`, upgrade)),
    };
    await Promise.all(
      Object.entries(standing).map(async ([what, s]) => {
        await Promise.race([kept(s), pause(700)]);
        assert(!s.destroyed && !s.readableEnded, `${what} was closed on its client`);
      }),
    );
    // an upload that is refused at once and goes on past the clock: its client reads the
    // answer when it has sent all of it, and the clock starts then
    const { under: up, inner: upload } = await secured();
    upload.write(`POST /full HTTP/1.1\r\n${HEAD}content-length: 9\r\n\r\n`);
    const said = new Promise<string>((r) => upload.once("data", (b) => r(String(b))));
    for (let i = 0; i < 9; i++) {
      await pause(100);
      assert(!up.destroyed && !up.readableEnded, `closed ${i} bytes into its upload`);
      upload.write("x");
    }
    assertStringIncludes(await said, "413");
    assert(await kept(up) < 900, "still open after an upload that is over");
  } finally {
    for (const s of sockets) s.destroy();
    await proxy.shutdown();
    blind.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("proxyRequest: a request its origin never answered is audited too", async () => {
  const audits: EgressAudit[] = [];
  const said = await ask(
    "api.example.com",
    new Request("https://api.example.com/x", { headers: { authorization: "Bearer sentinel-X" } }),
    {
      ca: {} as ProxyDeps["ca"],
      caller,
      grantFor,
      broker: fakeBroker(),
      audit: (a) => audits.push(a),
      originFetch: () => Promise.reject(new TypeError("connection reset")),
    },
  ).then(() => "answered", (e: Error) => e.message);
  assertEquals(said, "connection reset");
  assertEquals(audits.map((a) => [a.path, a.status, a.swapped]), [["/x", 502, true]]);
});

Deno.test("callerOf: the agent its own nonce names, and nobody for anything else", () => {
  const basic = (s: string) => `Basic ${btoa(s)}`;
  assertEquals(callerOf(AUTH, caller), AGENT);
  assertEquals(callerOf(basic(`${AGENT}:wrong`), caller), null);
  assertEquals(callerOf(basic(`bo:${NONCE}`), caller), null);
  assertEquals(callerOf(basic(AGENT), caller), null); // no nonce at all
  assertEquals(callerOf(basic("%:x"), caller), null); // no name to decode
  assertEquals(callerOf("Bearer x", caller), null);
  assertEquals(callerOf(undefined, caller), null);
});

Deno.test("startProxy: no nonce, no service — a tunnel and a plain request are challenged", async () => {
  const dir = await Deno.makeTempDir();
  const ca = await openCA(dir);
  let dialed = 0;
  const seen: EgressAudit[] = [];
  const proxy = startProxy({
    ca,
    caller,
    grantFor,
    broker: fakeBroker(),
    audit: (a) => seen.push(a),
    originFetch: () => {
      dialed++;
      return Promise.resolve(new Response("ok"));
    },
  });
  try {
    for (const auth of [null, `Basic ${btoa(`${AGENT}:wrong`)}`]) {
      const conn = await Deno.connect({ hostname: "127.0.0.1", port: proxy.port });
      const answer = await connect(conn, "api.example.com:443", auth);
      assert(answer.startsWith("HTTP/1.1 407"), answer);
      assert(answer.includes('proxy-authenticate: Basic realm="liquen"'), answer);
      conn.close();
    }
    const conn = await Deno.connect({ hostname: "127.0.0.1", port: proxy.port });
    await conn.write(
      new TextEncoder().encode("GET http://example.com/x HTTP/1.1\r\nhost: example.com\r\n\r\n"),
    );
    const plain = await readUntil(conn, "proxy URL");
    assert(plain.startsWith("HTTP/1.1 407"), plain);
    assert(/proxy-authenticate: Basic realm="liquen"/i.test(plain), plain);
    conn.close();
    assertEquals([dialed, seen.length], [0, 0]);
  } finally {
    await proxy.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("proxyRequest: a placeholder for a variable the agent is not fronted answers 401", async () => {
  let dialed = 0;
  const seen: EgressAudit[] = [];
  const res = await ask(
    "api.github.com",
    new Request("https://api.github.com/user", {
      headers: { authorization: "Bearer sentinel-GH_TOKEN" },
    }),
    {
      ca: null as never,
      caller,
      grantFor,
      broker: fakeBroker(),
      audit: (a) => seen.push(a),
      originFetch: () => {
        dialed++;
        return Promise.resolve(new Response("ok"));
      },
    },
  );
  assertEquals(res.status, 401);
  assertEquals(await res.text(), "liquen proxy: GH_TOKEN is no grant of ana's\n");
  assertEquals(dialed, 0);
  assertEquals(seen.map((a) => [a.agentId, a.status]), [[AGENT, 401]]);
});

Deno.test("proxyRequest: two grants on one host stay apart by the variable the agent reached for", async () => {
  // the org's mailbox and Ana's own, both spent on users/me/messages/send
  const tokens: Record<string, string> = { "google:org": "ya29.ORG", "google:ana": "ya29.ANA" };
  const sent: (string | null)[] = [];
  const deps: ProxyDeps = {
    ca: null as never,
    caller,
    grantFor: (_agentId, name) =>
      Promise.resolve(
        name === "ORG_MAIL"
          ? { credentialKey: "google:org" }
          : name === "MY_MAIL"
          ? { credentialKey: "google:ana", agentId: AGENT }
          : null,
      ),
    broker: {
      issue: (key) => `h:${key}`,
      accessTokenFor: (h) => Promise.resolve(tokens[h.slice(2)] ?? null),
    },
    audit: () => {},
    originFetch: (input, init) => {
      sent.push(headersOf(input, init).get("authorization"));
      return Promise.resolve(new Response("ok"));
    },
  };
  const send = (name: string) =>
    ask(
      "gmail.googleapis.com",
      new Request("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
        method: "POST",
        headers: { authorization: `Bearer sentinel-${name}` },
      }),
      deps,
    );
  await send("MY_MAIL");
  await send("ORG_MAIL");
  assertEquals(sent, ["Bearer ya29.ANA", "Bearer ya29.ORG"]);
});

/** A git request toward `host` carrying `user:password` as Basic, through the proxy's core;
 *  what the origin received, decoded, and what the client was answered. */
async function basic(
  host: string,
  userPass: string,
  over: Partial<ProxyDeps> = {},
): Promise<{ status: number; body: string; sent: string | null; dialed: number }> {
  let sent: string | null = null;
  let dialed = 0;
  const res = await ask(
    host,
    new Request(`https://${host}/o/private.git/info/refs?service=git-upload-pack`, {
      headers: { authorization: `Basic ${btoa(userPass)}`, "proxy-authorization": AUTH },
    }),
    {
      ca: null as never,
      caller,
      grantFor,
      broker: fakeBroker(),
      audit: () => {},
      originFetch: (input, init) => {
        dialed++;
        const h = headersOf(input, init);
        assertEquals(h.get("proxy-authorization"), null); // the nonce is the proxy's alone
        sent = h.get("authorization");
        return Promise.resolve(new Response("refs"));
      },
      ...over,
    },
  );
  return { status: res.status, body: await res.text(), sent, dialed };
}

Deno.test("proxyRequest: a Basic credential is read decoded — git's placeholder swaps and is encoded again", async () => {
  const seen: EgressAudit[] = [];
  const got = await basic("github.com", "x-access-token:sentinel-X", {
    audit: (a) => seen.push(a),
  });
  assertEquals(got.status, 200);
  assertEquals(got.sent, `Basic ${btoa("x-access-token:ya29.REAL")}`);
  assertEquals(seen.map((a) => [a.host, a.swapped]), [["github.com", true]]);
});

Deno.test("proxyRequest: a placeholder in either half of a Basic credential swaps, each its own grant's", async () => {
  const tokens: Record<string, string> = { "k:user": "USER-TOKEN", "k:pass": "PASS-TOKEN" };
  const got = await basic("github.com", "sentinel-U:sentinel-X", {
    grantFor: (_agentId, name) =>
      Promise.resolve(
        name === "U"
          ? { credentialKey: "k:user" }
          : name === "X"
          ? { credentialKey: "k:pass" }
          : null,
      ),
    broker: {
      issue: (key) => `h:${key}`,
      accessTokenFor: (h) => Promise.resolve(tokens[h.slice(2)] ?? null),
    },
  });
  assertEquals(got.sent, `Basic ${btoa("USER-TOKEN:PASS-TOKEN")}`);
});

Deno.test("proxyRequest: a Basic placeholder the agent is not fronted answers 401 and never leaves", async () => {
  const got = await basic("github.com", "x-access-token:sentinel-GH_TOKEN");
  assertEquals([got.status, got.body], [401, "liquen proxy: GH_TOKEN is no grant of ana's\n"]);
  assertEquals(got.dialed, 0);
});

Deno.test("proxyRequest: a Basic placeholder aimed outside its grant's hosts answers 401 and never leaves", async () => {
  const asked: (string | undefined)[] = [];
  const got = await basic("echo.example", "x-access-token:sentinel-X", {
    broker: fakeBroker({
      accessTokenFor: (_h, host) => {
        asked.push(host);
        return Promise.resolve(host === "github.com" ? "ya29.REAL" : null);
      },
    }),
  });
  assertEquals(got.status, 401);
  assertEquals(asked, ["echo.example"]);
  assertEquals(got.dialed, 0);
});

Deno.test("proxyRequest: a Basic value that does not decode, or holds no placeholder, rides as it came", async () => {
  for (const value of ["Basic a", "Basic %%%", "Basic   ", `Basic ${btoa("ana:secret")}`]) {
    let sent: string | null = null;
    let swapped: boolean | undefined;
    const res = await ask(
      "github.com",
      new Request("https://github.com/o/r.git/info/refs", { headers: { authorization: value } }),
      {
        ca: null as never,
        caller,
        grantFor,
        broker: fakeBroker(),
        audit: (a) => swapped = a.swapped,
        originFetch: (input, init) => {
          sent = headersOf(input, init).get("authorization");
          return Promise.resolve(new Response("ok"));
        },
      },
    );
    assertEquals([res.status, sent, swapped], [200, value.trim(), false], value);
  }
});

Deno.test("proxyRequest: a Basic placeholder is held to the plain-HTTP rule like any other", async () => {
  let dialed = 0;
  const res = await ask(
    "github.com",
    new Request("http://github.com/o/r.git/info/refs", {
      headers: { authorization: `Basic ${btoa("x-access-token:sentinel-X")}` },
    }),
    {
      ca: null as never,
      caller,
      grantFor,
      broker: fakeBroker(),
      audit: () => {},
      originFetch: () => {
        dialed++;
        return Promise.resolve(new Response("ok"));
      },
    },
  );
  assertEquals([res.status, dialed], [403, 0]);
});

Deno.test("startProxy: this machine out of reach — a tunnel, a plain request and an upgrade to it are refused, and a name is dialed where it resolved", async () => {
  const dir = await Deno.makeTempDir();
  const ca = await openCA(dir);
  const seen: EgressAudit[] = [];
  // "elsewhere.test" stands for a host of the world, at an origin this test runs
  const origin = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (origin.addr as Deno.NetAddr).port;
  const answering = (async () => {
    for await (const c of origin) {
      await c.write(new TextEncoder().encode("from elsewhere")).catch(() => {});
      c.close();
    }
  })();
  const proxy = startProxy({
    ca,
    caller,
    grantFor,
    broker: fakeBroker(),
    audit: (a) => seen.push(a),
    terminates: () => false,
    route: (host) =>
      host === "elsewhere.test"
        ? Promise.resolve("127.0.0.1")
        : Promise.reject(new Refused(`${host} is this machine`)),
  });
  const open = () => Deno.connect({ hostname: "127.0.0.1", port: proxy.port });
  try {
    let conn = await open();
    assert((await connect(conn, `127.0.0.1:${port}`)).startsWith("HTTP/1.1 403 127.0.0.1 is"));
    conn.close();
    conn = await open();
    await conn.write(
      new TextEncoder().encode(
        `GET http://127.0.0.1:${port}/x HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\n` +
          `proxy-authorization: ${AUTH}\r\n\r\n`,
      ),
    );
    assert((await readUntil(conn, "this machine")).startsWith("HTTP/1.1 403"));
    conn.close();
    conn = await open();
    await conn.write(
      new TextEncoder().encode(
        `GET http://localhost:${port}/hmr HTTP/1.1\r\nhost: localhost:${port}\r\n` +
          `proxy-authorization: ${AUTH}\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n`,
      ),
    );
    assert((await readUntil(conn, "\r\n\r\n")).startsWith("HTTP/1.1 403 localhost is"));
    conn.close();
    // a name routed elsewhere is dialed at the address it resolved to
    conn = await open();
    assert((await connect(conn, `elsewhere.test:${port}`)).startsWith("HTTP/1.1 200"));
    assertEquals(await readUntil(conn, "elsewhere"), "from elsewhere");
    conn.close();
    assertEquals(seen.map((a) => [a.method, a.status]), [
      ["CONNECT", 403],
      ["GET", 403],
      ["GET", 403],
      ["CONNECT", 200],
    ]);
  } finally {
    await proxy.shutdown();
    origin.close();
    await answering.catch(() => {});
    await Deno.remove(dir, { recursive: true });
  }
});
