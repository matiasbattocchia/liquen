/**
 * connector.ts — the connector seam (DESIGN §4, §9): everything a connector may
 * import from liquen, shipped or custom, through ONE module.
 *
 * A connector is a standalone process over the org's store (`openStore`, wherever the
 * catalog puts it): ingest
 * publishes world events into the log, dispatch tails the log and delivers, connect
 * is the setup door writing the connection map and the vault. The shipped ones under
 * `src/connect/<service>/` import this module by path; the org's own under
 * `<org>/connectors/<name>/` (the org's code, shipped with its image) import it as
 * `@liquen/liquen/connector` — a deep import from a custom connector is a contract
 * violation, not a convenience. The contract itself: CONNECTORS.md.
 */

export { openStore } from "./store/mod.ts";
export type { Store } from "./store/mod.ts";
export type { Appender, DeliveryPatch, Reader, ReadQuery, Subscriber } from "./store/log.ts";
export type { CredentialRow, Credentials } from "./store/credentials.ts";
export { appJwt, createGrantBroker, tokenOf } from "./proxy/grants.ts";
export type { GrantBroker } from "./proxy/grants.ts";
export type { Connections } from "./store/connections.ts";
export { newId } from "./store/id.ts";
export { checkStrings, findRoot, orgFlag } from "./config.ts";
export { connectorConfig, liveConfig, liveKnobs, readConfig } from "./org.ts";
export { ensureRoute, poke, removeAgent, upsertAgent } from "./roster.ts";
export { checkTokenArgs, connectToken, tokenKey } from "./connect/token/grant.ts";
export type { TokenArgs, TokenDeps } from "./connect/token/grant.ts";
export { connectAccount, disconnectAccount } from "./connect/account.ts";
export type { Account, AccountDeps } from "./connect/account.ts";
export { bridgeKey } from "./connect/bridge/child.ts";
export type { Mode } from "./store/connections.ts";
export type { AgentChange } from "./roster.ts";
export { callbackAddress, ingestAddress, localBase, reachLine } from "./edge.ts";
export { entry, report } from "./entry.ts";
export type { ConnectorSpec } from "./config.ts";
export { declared, printNext, requireEdge, requireIngest } from "./connect/declare.ts";
export { DispatchError, failedStatus, SignedOut } from "./connect/errors.ts";
export { createDispatcher, isOutbound } from "./connect/dispatcher.ts";
export type { DispatcherDeps, Posted } from "./connect/dispatcher.ts";
export { heartbeat, linked, setState } from "./connect/health.ts";
export type { ConnectionState } from "./store/connections.ts";
export { serveIngest } from "./connect/serve.ts";
export { doorAddress, oneShot, openBrowser, serveDoor } from "./connect/door.ts";
export type { DoorAddress } from "./connect/door.ts";
export { exitOnStop } from "./connect/stop.ts";
export { describeAsk } from "./describe.ts";
export type {
  Conversation,
  DataPart,
  Draft,
  Event,
  EventId,
  FilePart,
  Json,
  MessageEvent,
  Part,
  PermissionAsk,
} from "./types.ts";
