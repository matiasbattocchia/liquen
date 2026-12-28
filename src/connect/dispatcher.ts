/**
 * connect/dispatcher.ts — the DISPATCH loop every connector runs: log → world.
 *
 * A dispatcher subscribes to the log, picks the agent's OUTBOUND rows on its service,
 * posts each one in publish order — the row stamped `posting_at` as it goes — and stamps
 * the row with what the wire answered —
 * `external_id` (the echo-reconciliation key, §4), the wire's own name for our side, and
 * `state: dispatched` with its `dispatched_at`. A post that throws stamps `failed`
 * (`failedStatus`, §5): the row IS the agent's only sign that a queued send never left, so
 * no failure is allowed to vanish. The retry is not this loop's: the sweeper
 * (`store/sweep.ts`) moves a transiently failed row back to `queued`, and it arrives here
 * through the update stream as one more offer — the same offer, in another process, when
 * the connector lives there.
 *
 * An offer is a `queued` row: born so by the store when an agent's message is bound for a
 * wire, made so again by the sweeper. The dispatcher opens by reading its service's
 * `queued` rows — every offer made while no process was there to take it — and then rides
 * the stream for the rest; a row can arrive by both roads, so an offer (the row plus its
 * `queued_at`) is posted once per process however often it is seen. Its turn come, the row
 * is read once more: one the agent took back meanwhile (`withdrawn`) is not posted. A send of
 * several messages is a row for each, and they keep their order when one is tried again: those
 * after it fail with it, for the same ladder, until it goes out or is given up.
 *
 * A post refused because the service ended the account's access (`SignedOut`) says so of
 * the account too: its row reads `signed_out` (§5) — the grant the refusal names, else the
 * row the send rode — and the next post through it that lands reads it `connected` again.
 *
 * What differs per wire is injected: `select` maps a row to the service's send shape (or
 * null — nothing to send), `post` puts it on the wire and answers with what to stamp.
 */

import { DispatchError, failedStatus, SignedOut } from "./errors.ts";
import { rowsOf, setState, type StateStore } from "./health.ts";
import { retried } from "../store/sweep.ts";
import type { DeliveryPatch, Reader, Subscriber } from "../store/log.ts";
import type { Event, EventId, MessageEvent, Service } from "../types.ts";

/** What a post answers with: the wire's id for the artifact (`id`, what `onSent` reports),
 *  the log's key for it (`external_id`, service-prefixed the way the ingest stamps it),
 *  and the wire naming its own side in the send response (`sender`, §4). A post that
 *  creates no artifact of its own (a reaction, an edit) answers `{}`. */
export interface Posted {
  id?: string;
  external_id?: string;
  sender?: DeliveryPatch["sender"];
  /** Where the wire filed it, when the post is what settles that: a mail opening a
   *  thread is addressed at the id the post minted. */
  conversation?: DeliveryPatch["conversation"];
}

export interface DispatcherDeps<W> {
  subscribe: Subscriber["subscribe"];
  /** The opening read: the service's `queued` rows, offers made before this process was
   *  there to take them. */
  read: Reader["read"];
  /** Routing reads `envelope.service` (§3). */
  service: Service;
  /** The service's send shape for an outbound row; null = nothing to send (unaddressable,
   *  empty). Runs synchronously as the row arrives, before the post is queued. */
  select: (event: MessageEvent) => W | null;
  /** Put one send on the wire. Throws to fail the send — `DispatchError` carries the class. */
  post: (work: W, event: MessageEvent) => Promise<Posted>;
  setDelivery?: (id: EventId, patch: DeliveryPatch) => Promise<void>;
  /** The connections map, where a signed-out account is said down (§5), and the log its
   *  owner is told on. */
  store?: StateStore;
  onError?: (event: MessageEvent, err: unknown) => void;
  onSent?: (event: MessageEvent, id: string | undefined) => void;
}

/** OURS and offered (§3, §4): `agent` present AND no `external_id` at insert — the
 *  classifier stamps `agent.id` on the principal's inbound rows too, and those always
 *  arrive carrying a platform id, so they never re-dispatch — AND standing `queued`: a
 *  `dispatched` row is on the wire even when the post minted no artifact (a reaction), and
 *  a `failed` one waits for the sweeper's re-offer. */
export function isOutbound(e: Event, service: Service): boolean {
  return e.type === "message" &&
    e.agent !== undefined &&
    e.envelope.external_id === undefined &&
    e.envelope.service === service &&
    e.envelope.status === "queued";
}

/** Wire dispatch to the log. Posts serialized to preserve order. Returns stop: take no
 *  more work, settle the posts already in flight. */
export function createDispatcher<W>(deps: DispatcherDeps<W>): () => Promise<void> {
  let chain: Promise<void> = Promise.resolve();
  const taken = new Map<EventId, string>(); // row → the offer (`queued_at`) this process posted
  const offered = (e: Event) => {
    const event = e as MessageEvent;
    const offer = event.status?.queued_at ?? "";
    if (taken.get(event.id) === offer) return;
    taken.set(event.id, offer);
    const work = deps.select(event);
    if (work === null) return;
    chain = chain.then(async () => {
      // the row as it stands when its turn comes: one taken back (withdrawn) while it
      // waited behind others is not posted
      const [now] = await deps.read({ beforeId: `${event.id}0`, limit: 1 }).catch(() => []);
      if (now?.id === event.id && now.envelope.status !== "queued") return;
      try {
        await inTurn(event);
        // in flight from here: what tells an echo that beats the id home from a person's line
        // (the mirror reads it). A stamp the store refuses costs that only, never the post
        await deps.setDelivery?.(event.id, {
          status: { posting_at: new Date().toISOString() },
        }).catch(() => {});
        const posted = await deps.post(work, event);
        await deps.setDelivery?.(event.id, {
          ...(posted.external_id !== undefined ? { external_id: posted.external_id } : {}),
          ...(posted.sender ? { sender: posted.sender } : {}),
          ...(posted.conversation ? { conversation: posted.conversation } : {}),
          status: { state: "dispatched", dispatched_at: new Date().toISOString() },
        });
        deps.onSent?.(event, posted.id);
        await account(event, "connected").catch((err) => deps.onError?.(event, err));
      } catch (err) {
        try {
          await deps.setDelivery?.(event.id, { status: failedStatus(err) });
        } catch { /* the stamp failed too — onError still reports */ }
        deps.onError?.(event, err);
        if (err instanceof SignedOut) {
          await account(event, "signed_out", err).catch((e) => deps.onError?.(event, e));
        }
      }
    });
  };
  // the messages of one send (`ref_id`) go out in their order: one whose elder is still to be
  // offered again waits its rung out with it
  const inTurn = async (event: MessageEvent) => {
    const send = event.payload?.ref_id;
    if (send === undefined) return;
    const elders = await deps.read({
      service: deps.service,
      conversation: event.envelope.conversation.address,
      types: ["message"],
      state: "failed",
      beforeId: event.id,
      filter: (x) => x.payload?.ref_id === send && retried(x),
      limit: 1,
    });
    if (elders.length) {
      throw new DispatchError("it waits for the message before it, which has yet to go out", 503);
    }
  };
  // the account a post spoke for: signed out by a refusal, back up by the next post that
  // lands — and only from signed_out, the one word a post is the judge of
  const account = async (
    event: MessageEvent,
    state: "connected" | "signed_out",
    err?: SignedOut,
  ) => {
    if (!deps.store) return;
    const rows = await rowsOf(deps.store, deps.service, {
      ...(err?.key ? { key: err.key } : {}),
      address: event.envelope.connection_address,
    });
    for (const row of rows) {
      if (state === "connected" && row.extra?.state !== "signed_out") continue;
      await setState(deps.store, row, state, err ? { error: err.message } : {});
    }
  };
  const ours = (e: Event) => isOutbound(e, deps.service);
  // listen first, then read: an offer that lands in between is seen twice and posted once
  const unsub = deps.subscribe(offered, { updates: true, filter: ours });
  const opening = deps.read({ service: deps.service, types: ["message"], state: "queued" })
    .then((rows) => rows.filter(ours).forEach(offered));
  return async () => {
    unsub();
    await opening;
    await chain;
  };
}
