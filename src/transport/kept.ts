/**
 * transport/kept.ts — a transport that keeps what it sends (§2): each request as it was drawn,
 * before the call, and what came back after it, so a call that failed or never ended keeps its
 * request too (store/requests.ts).
 *
 * It keeps the calls that say what they were drawn from (`CallMeta.source`): a think and a
 * checkpoint. What it is handed is the request in the harness's own shape, whichever provider
 * answers, so one kept from any of them can be sent to any other.
 */

import type { ProviderName } from "../config.ts";
import type { ModelTransport } from "../mu.ts";
import type { Answer, Requests } from "../store/requests.ts";

/** Wrap a transport so `store` keeps its requests: `agentId`'s, sent to `provider`, drawn by
 *  liquen `version`. A request that could not be kept is said to `say` and never fails or
 *  delays its call. */
export function kept(
  transport: ModelTransport,
  store: Pick<Requests, "keepRequest" | "answerRequest">,
  { agentId, provider, version, say = console.error }: {
    agentId?: string;
    provider?: ProviderName;
    version?: string;
    say?: (line: string, err: unknown) => void;
  } = {},
): ModelTransport {
  return async (params, emit, meta, signal) => {
    const source = meta?.source;
    if (!source) return await transport(params, emit, meta, signal);
    const lost = (err: unknown): undefined => void say("[requests] one was not kept:", err);
    const row = store.keepRequest({
      created_at: new Date().toISOString(),
      ...(agentId ? { agent_id: agentId } : {}),
      ...(meta.turn_id ? { turn_id: meta.turn_id } : {}),
      ...(meta.kind ? { kind: meta.kind } : {}),
      ...(provider ? { provider } : {}),
      ...(version ? { version } : {}),
      params,
      ...source,
      // the params say no tool, and not which way (`CallMeta.abstain`)
      ...(meta.abstain ? { drawn: { ...source.drawn, abstain: true } } : {}),
    }).catch(lost);
    const answered = (answer: Answer) =>
      void row.then((id) => id ? store.answerRequest(id, answer) : undefined).catch(lost);
    try {
      const message = await transport(params, emit, meta, signal);
      answered({ message });
      return message;
    } catch (err) {
      const status = (err as { status?: unknown } | null)?.status;
      answered({
        error: err instanceof Error ? err.message : String(err),
        ...(typeof status === "number" ? { status } : {}),
      });
      throw err;
    }
  };
}
