/** connect/bridge/testing.ts — a bridge in memory, for the tests of what speaks to one, and
 *  the door a sign-in goes through to it. */

import type { ConnectionRow, MembershipRow } from "../../store/connections.ts";
import { newId } from "../../store/id.ts";
import type { ReadQuery } from "../../store/log.ts";
import type { Draft, Event } from "../../types.ts";
import { type Capabilities, capabilitiesOf } from "./call.ts";
import type { Bridge } from "./child.ts";
import type { BridgeConfig } from "./config.ts";
import type { BridgeKind } from "./kind.ts";
import type { Door } from "./pairing.ts";
import type { Reach } from "./session.ts";

/** One request the bridge was asked. */
export interface Call {
  method: string;
  /** Decoded, its query off. */
  path: string;
  query: Record<string, string>;
  headers: Headers;
  body?: Record<string, unknown>;
}

/** What a route answers: a JSON body, a whole response, or either worked out of the call. */
export type Route = unknown | ((call: Call) => unknown);

/** What a bridge that serves everything says it can do, the account's history by reading it
 *  once the account is in. */
export const CAN: Capabilities = {
  contract: "2.1",
  delivery: ["push", "pull"],
  pairing: { steps: ["code", "password"] },
  filter: {},
  chats: { list: "all", join: ["link", "handle"] },
  history: { at_pairing: false, read: "page" },
  members: {},
  people: {},
  media: {},
  dispatch: { sends: true },
};
/** The history of a bridge whose pairing brings it, as WhatsApp's. */
export const AT_PAIRING: Capabilities["history"] = { at_pairing: true, read: null };
/** And of one that pages it too, as Telegram's. */
export const EITHER_WAY: Capabilities["history"] = { at_pairing: true, read: "page" };

/** A bridge answering by `METHOD /path`, each call recorded; no route is a 404 with no
 *  body, as something between would answer. It serves everything (`CAN`) unless its
 *  `GET /capabilities` says otherwise, which is asked without a record. `reach` finds an
 *  account's session on it, named `<account>@acme`. */
export function fakeBridge(
  over: Record<string, Route> = {},
): { bridge: Bridge; reach: Reach; calls: Call[] } {
  const routes: Record<string, Route> = { "GET /capabilities": CAN, ...over };
  const calls: Call[] = [];
  const answer = async (input: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? "GET",
      path: decodeURIComponent(url.pathname),
      query: Object.fromEntries(url.searchParams),
      headers: new Headers(init?.headers),
      ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) } : {}),
    };
    if (call.path !== "/capabilities") calls.push(call);
    const route = routes[`${call.method} ${call.path}`];
    if (route === undefined) return new Response(null, { status: 404 });
    // a call cut short hears no answer
    const cut = Promise.withResolvers<never>();
    init?.signal?.addEventListener("abort", () => cut.reject(init.signal!.reason), { once: true });
    const said = await Promise.race([
      cut.promise,
      typeof route === "function" ? route(call) : route,
    ]);
    return said instanceof Response ? said : Response.json(said);
  };
  const bridge: Bridge = {
    base: "http://bridge",
    token: "tok",
    fetch: answer as typeof fetch,
    where: "http://bridge",
    can: () => capabilitiesOf(bridge),
  };
  return {
    bridge,
    calls,
    reach: (account) => Promise.resolve({ bridge, session: `${account}@acme` }),
  };
}

/** A refusal as a bridge words it. */
export const refusal = (
  status: number,
  code: string,
  message = code,
  more: Record<string, unknown> = {},
): Response => Response.json({ code, message, ...more }, { status });

/** A route that answers the next of `answers` at each call, and the last from then on. */
export const each = (...answers: Route[]): Route => (call: Call) => {
  const next = answers.length > 1 ? answers.shift() : answers[0];
  return typeof next === "function" ? next(call) : next;
};

/** The door of a sign-in to `kind`'s bridge, over a map and a log kept in memory. The bridge
 *  speaks liquen's contract, takes any rule and ends any session; `routes` says the rest.
 *  `rows` are the connections that stand, `heard` the newest line the log holds of any. */
export function fakeDoor(
  kind: BridgeKind,
  routes: Record<string, Route>,
  opts: {
    account?: string;
    phone?: string;
    rows?: ConnectionRow[];
    heard?: string;
    cfg?: Partial<BridgeConfig>;
  } = {},
) {
  const account = opts.account ?? "5491100000000";
  const { bridge, calls } = fakeBridge({
    "GET /capabilities": { ...CAN, history: AT_PAIRING },
    [`PUT /sessions/${account}@acme/filter`]: {},
    [`DELETE /sessions/${account}@acme`]: {},
    ...routes,
  });
  const connections: ConnectionRow[] = [];
  const memberships: MembershipRow[] = [];
  const published: Event[] = [];
  const read: ReadQuery[] = [];
  const door = {
    kind,
    bridge,
    root: "/nowhere/acme",
    cfg: {
      bridgeUrl: "http://bridge",
      organizationId: null,
      ingestUrl: null,
      delivery: "push",
      historyDays: 60,
      bios: true,
      ...opts.cfg,
    },
    edgePort: 8787,
    log: {
      agents: () =>
        Promise.resolve([{
          agentId: "ana",
          mind: "mind@ana",
          ...(opts.phone ? { phone: opts.phone } : {}),
        }]),
      connection: (service: string, address: string) =>
        Promise.resolve(
          opts.rows?.find((r) => r.service === service && r.address === address) ?? null,
        ),
      connections: () => Promise.resolve(opts.rows ?? []),
      aliases: () => Promise.resolve([]),
      read: (q: ReadQuery) => {
        read.push(q);
        return Promise.resolve(opts.heard ? [{ ts: opts.heard } as Event] : []);
      },
      upsertConnections: (rows: ConnectionRow[]) => Promise.resolve(void connections.push(...rows)),
      upsertMemberships: (rows: MembershipRow[]) => Promise.resolve(void memberships.push(...rows)),
      abandon: () => Promise.resolve(0),
      publish: (e: Draft) => {
        const stored = { ...e, id: e.id ?? newId() } as Event;
        published.push(stored);
        return Promise.resolve(stored);
      },
    },
  } as unknown as Door;
  return { door, calls, connections, memberships, published, read };
}
