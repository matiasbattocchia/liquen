/**
 * connect/bridge/run.ts — a bridged connection as ONE process, the same for every bridge:
 * the whole bridge seam, one restart unit. `liquen start` spawns it for `connections.<service>`;
 * the bridge liquen runs (when the org names none, `child.ts`), the ingest and the dispatch
 * live and die together: any of them dying takes the whole connection down and all come back
 * together. Half-alive (inbound flowing, outbound silently dead) is not a representable state.
 * The bridge starts first, so a door that waits for the ingest finds the bridge answering too;
 * what it posts before the ingest opens, it keeps and posts again. SIGTERM stops every part
 * the way main stops: no new work, drain what is in flight, exit.
 *
 * Inbound is one way in (`ingest.ts`), for the pages a bridge posts to the served address and
 * for the ones asked of it (`readers.ts`): the stream of an account signed in to be asked
 * (`pull.ts`) and the history a sign-in left owed (`history.ts`). The readers follow the map:
 * at the start, when a sign-in's note lands, and every `RECONCILE_MS`. The files either
 * names are fetched from the bridge (`files.ts`). The address serves the outbound bytes too:
 * `/media/<signed>` is minted by the outbound half and verified here from the vault's key. The
 * signature IS the authorization, so the route sits BEFORE the bearer's check.
 *
 * Outbound is the posting loop (`dispatch.ts`) and the probe (`probe.ts`). Every call goes to
 * the bridge as the org states it then, on the bearer of whoever owns the account it is about
 * (`child.ts`), and a posted page has to come on that same one. Each line is published
 * through the room marks (`connect/marks.ts`), and on an account kept to its chat with itself
 * only there (`connect/self.ts`).
 *
 * The body runs under `entry` (§9): a boot that cannot go on is a REFUSAL — a port already
 * held, a config the file got wrong, a bridge too old — and the person reading the
 * supervisor's lines is owed the sentence, not the frames.
 */

import { type ConnectorSpec, findRoot, orgFlag, type RoomKnobs, settingsOf } from "../../config.ts";
import { entry } from "../../entry.ts";
import { type BridgeConfig, bridgeConfig, ingestUrlOf } from "./config.ts";
import type { Credentials } from "../../store/credentials.ts";
import type { Log } from "../../store/log.ts";
import { mediaSecret, serveMedia, signMediaPath } from "../../store/media.ts";
import { isStored, type Storage } from "../../store/storage.ts";
import { DispatchError } from "../errors.ts";
import { heartbeat } from "../health.ts";
import { createMarks, marked } from "../marks.ts";
import { keptToSelf } from "../self.ts";
import { serveIngest } from "../serve.ts";
import { exitOnStop } from "../stop.ts";
import { type Bios, createBios } from "./bio.ts";
import { type Capabilities, OldBridge, serves, speaking } from "./call.ts";
import { type Bridge, bridgeReach, runBridge } from "./child.ts";
import { personAt } from "./contact.ts";
import { createBridgeDispatch, sendThrough } from "./dispatch.ts";
import { createFiles } from "./files.ts";
import { dueOf, readHistory } from "./history.ts";
import { createBridgeIngest } from "./ingest.ts";
import type { BridgeKind } from "./kind.ts";
import { grantSender } from "./pairing.ts";
import { createProbe, PROBE_MS } from "./probe.ts";
import { pulled, pullSession } from "./pull.ts";
import { createReaders, type Read, RECONCILE_MS } from "./readers.ts";
import { reachOf, selfOf, sessionOf, statusOf } from "./session.ts";

const messageOf = (err: unknown): string => err instanceof Error ? err.message : String(err);

export interface SeamDeps {
  root: string;
  log: Log;
  creds: Credentials;
  storage: Storage;
  /** The org's bridge as the org states it then, on the bearer of an account's owner,
   *  undefined for one nobody owns. */
  bridge: (agentId: string | undefined) => Promise<Bridge>;
  knobs: () => Promise<Pick<BridgeConfig, "bios"> & RoomKnobs>;
  /** The org's ingest as the bridge reaches it, as the org states it then. */
  ingestUrl: () => Promise<string>;
  /** How long an agent's own word keeps a conversation engaged (§2). */
  engagedMinutes: (agentId: string) => Promise<number>;
}

/** Both halves over the org's log and its bridge: resident once it returns. Returns stop:
 *  refuse new deliveries, settle what is in flight. */
export async function seam(kind: BridgeKind, deps: SeamDeps): Promise<() => Promise<void>> {
  const { service } = kind;
  const { root, log, creds, storage, bridge, knobs } = deps;
  await bridge(undefined).then((it) => speaking(it, kind)).catch((err) => {
    // one that is away, or that only an agent's own bearer opens, is the probe's to say
    if (err instanceof OldBridge) throw err;
  });

  const reach = reachOf(service, bridge, log);
  /** The bridge, as calls about an account go to it. */
  const bridgeOf = async (account: string): Promise<Bridge> =>
    await bridge((await log.connection(service, account))?.agentId);

  /** What each account's strangers wrote about themselves. */
  const bios = new Map<string, Bios>();
  const about = async (person: string, waitMs: number, account: string) => {
    if (!(await knobs()).bios) return undefined;
    // a bridge that is away tells of nobody now, and the line does not wait for it
    const can = await bridgeOf(account).then((it) => it.can()).catch((): Capabilities => ({}));
    if (!serves(can, "people")) return undefined;
    let reads = bios.get(account);
    if (!reads) {
      reads = createBios({
        about: async (who) => (await personAt(reach, account, who))?.profile?.about ?? "",
        onError: (err) => console.error("[ingest] who a stranger is:", messageOf(err)),
      });
      bios.set(account, reads);
    }
    return await reads.of(person, waitMs);
  };

  // what keeps failing is said once, and again when it fails another way
  const said = new Map<string, string>();
  const failing = (what: string, err: unknown) => {
    const why = messageOf(err);
    if (said.get(what) === why) return;
    said.set(what, why);
    console.error(`[ingest] ${what}: ${why}`);
  };

  const read: Log["read"] = (q) => log.read(q);
  const ingest = createBridgeIngest(service, {
    publish: keptToSelf(marked(log.publish, createMarks({ read, knobs })), log),
    store: log,
    files: createFiles({
      bridge: bridgeOf,
      storage,
      onError: (err) => console.error("[ingest] a file is let go:", messageOf(err)),
    }),
    read,
    about,
    bearer: async (account) =>
      (await (account === undefined ? bridge(undefined) : bridgeOf(account))).token,
    held: async (session, account) => await statusOf(await bridgeOf(account), session) !== null,
    self: async (session, account) => await selfOf(await bridgeOf(account), session),
    onError: (err) => failing("a post is not taken yet", err),
  });
  const server = await serveIngest(
    root,
    service,
    async (req) =>
      await serveMedia(req, storage, () => mediaSecret(creds)) ?? await ingest.handler(req),
  );
  console.error(`[ingest] bridge → ${server.addr.path} → ${root}/data/log`);

  const readers = createReaders(async () => {
    const wanted = new Map<string, Read>();
    for (const row of (await log.connections()).filter((r) => r.service === service)) {
      const session = sessionOf(row);
      if (session === undefined) continue;
      const deps = (what: string) => ({
        bridge: () => bridgeOf(row.address),
        ingest,
        store: log,
        onError: (err: unknown) => failing(what, err),
      });
      if (pulled(row)) {
        const what = `the stream of ${session}`;
        wanted.set(what, (signal) => pullSession(session, deps(what), signal));
      }
      // the rows alone say who is read, so a bridge that is away ends no reader: each asks it
      // what it serves, and waits for its word
      const due = dueOf(row);
      if (due) {
        const what = `the history of ${session} from ${due.since} to ${due.until}`;
        wanted.set(what, (signal) => readHistory(row, session, due, deps(what), signal));
      }
    }
    return wanted;
  }, failing);

  const stopDispatch = createBridgeDispatch(kind, {
    subscribe: (l, o) => log.subscribe(l, o),
    read,
    send: async (call) => {
      const at = await reach(call.record.organization_address);
      return await sendThrough(at.bridge, at.session, call);
    },
    // The bytes leave by being FETCHED: the bridge GETs a signed, expiring url off the
    // INGEST (one door in, §4), out of the object store. The file never rides the log or
    // the agent's context (§9), and a retry fetches it again.
    mediaUrl: async ({ file }) => {
      if (!isStored(file.uri)) throw new DispatchError(`${file.uri}: not a kept file`, 400);
      const path = await signMediaPath(file.uri, await mediaSecret(creds));
      return new URL(path, await deps.ingestUrl()).href;
    },
    engagedMinutes: deps.engagedMinutes,
    setDelivery: (id, patch) => log.setDelivery(id, patch),
    store: log,
    onSent: (e, id) =>
      console.error(`[dispatch] sent → ${e.envelope.conversation.address} (${id})`),
    onError: (e, err) =>
      console.error(`[dispatch] FAILED → ${e.envelope.conversation.address}:`, err),
  });
  console.error(`[dispatch] watching ${root}/data/log`);

  // the accounts the bridge does not answer about: said once, and once when it does again
  const unanswered = new Set<string>();
  const probe = createProbe({
    service,
    status: async (row) => {
      const session = sessionOf(row);
      return session === undefined ? null : await statusOf(await bridge(row.agentId), session);
    },
    store: log,
    onError: ({ address }, err) => {
      if (unanswered.has(address)) return;
      unanswered.add(address);
      console.error(`[dispatch] the bridge does not answer about ${address}: ${messageOf(err)}`);
    },
    onAnswered: ({ address }) => {
      if (unanswered.delete(address)) {
        console.error(`[dispatch] the bridge answers about ${address} again`);
      }
    },
  });

  const reconcile = rounds(() => readers.reconcile(), "[ingest] the accounts to read:");
  const ask = rounds(() => probe.tick(), "[dispatch] bridge probe:");
  reconcile.go();
  ask.go();
  // a sign-in's note is the moment its account may owe something to be read
  const unsubscribe = log.subscribe(reconcile.go, {
    filter: (e) =>
      e.envelope.service === service && e.envelope.sender?.address === grantSender(service),
  });
  const ticks = [setInterval(reconcile.go, RECONCILE_MS), setInterval(ask.go, PROBE_MS)];

  return async () => {
    ticks.forEach(clearInterval);
    unsubscribe();
    for (const reads of bios.values()) reads.stop();
    await server.shutdown();
    await reconcile.settled();
    await readers.stop();
    await ask.settled();
    await stopDispatch();
  };
}

/** Rounds of one work, each behind the last, a failure said under `what`. */
function rounds(work: () => Promise<void>, what: string) {
  let last = Promise.resolve();
  return {
    go: () => {
      last = last.then(work).catch((err) => console.error(what, err));
    },
    settled: () => last,
  };
}

/** Run `kind`'s connection as this process, until it is told to stop. */
export async function runConnection(kind: BridgeKind, spec: ConnectorSpec): Promise<void> {
  await entry(async () => {
    const { openStore } = await import("../../store/mod.ts");
    const { liveConfig, liveKnobs } = await import("../../org.ts");
    const root = findRoot(orgFlag());
    const { bridgeUrl } = await bridgeConfig(root, spec);
    const stopBridge = await runBridge(kind, bridgeUrl);

    const store = await openStore(root);
    const log = await store.log();
    const creds = await store.vault();
    const knobs = await liveKnobs<BridgeConfig>(root, spec, log);
    const org = await liveConfig(root, log);
    const at = bridgeReach(kind, `${root}/data`, creds);
    const stop = await seam(kind, {
      root,
      log,
      creds,
      storage: store.storage(),
      bridge: async (agentId) => await at((await knobs()).bridgeUrl, agentId),
      knobs,
      ingestUrl: async () => ingestUrlOf(kind.service, await knobs(), (await org()).edge.port),
      engagedMinutes: async (agentId) => settingsOf(await org(), agentId).engagedMinutes,
    });
    exitOnStop([
      async () => {
        await stop();
        // the bridge last: a post in flight still has its answer to hear
        await stopBridge();
        await creds.close();
        await log.close();
      },
      await heartbeat(kind.service),
    ]);
  });
}
