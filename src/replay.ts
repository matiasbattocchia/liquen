/**
 * replay.ts — `liquen replay <step>`: a request a model was sent, sent again (§2).
 *
 * The request is the kept one (store/requests.ts), or with `--rebuild` the same step drawn by
 * the render that runs now, under the instructions and the tools it had (rebuilt.ts). It goes
 * to the model that answered it or to another, whoever provides it, through the transports
 * the org's agents think through. What comes back is printed: no tool runs, no row lands in
 * the log, and the agent never hears of it. Its spend is metered, as `replay`.
 */

import type Anthropic from "@anthropic-ai/sdk";
import { EFFORTS, findRoot, orgFlag, settingsOf } from "./config.ts";
import { describeCall } from "./describe.ts";
import { entry } from "./entry.ts";
import { seekRequest } from "./export.ts";
import type { ModelTransport } from "./mu.ts";
import { readConfig } from "./org.ts";
import { policyFor, scoped } from "./policy.ts";
import { dollars } from "./prices.ts";
import { rebuilt } from "./rebuilt.ts";
import { shortId } from "./render.ts";
import { MIND } from "./session.ts";
import type { Log, UsageRow } from "./store/log.ts";
import { loadMediaBlock, type MediaLoader } from "./store/media.ts";
import { openStore } from "./store/mod.ts";
import { filled, type KeptRequest } from "./store/requests.ts";
import {
  checkProvider,
  metered,
  type Provider,
  providerOf,
  transports,
  vaultKeys,
} from "./transport/mod.ts";
import { handed } from "./transport/signed.ts";
import { count, defaultAgent } from "./turns.ts";
import type { Effort, Json } from "./types.ts";
import { totals } from "./views.ts";

export const USAGE = `usage: liquen replay <step> [--model <model>] [--provider <name>]
                     [--effort <level>] [--rebuild] [--json]

  Send the request a model was sent for one step again, to the same model or to another, and
  print what it answers beside what was answered then. No tool runs, and nothing reaches the
  log or the agent; the call is paid, and \`liquen log spend\` counts it.

  <step>             a step's id or the handle a view prints; the id of a call it made (the
                     LIQUEN_JOB its command ran with); a turn, for its first step; or last
  --model <model>    the model that answers; default: the one that did
  --provider <name>  whose model it is; default: the provider the request went to
  --effort <level>   its reasoning effort; default: the request's
  --rebuild          draw the step again with this liquen, under the instructions and the
                     tools it had, and send that
  --agent, --session  where a handle is looked for; default: the mind
  --json             one JSON object on one line: what was asked of whom, and the message`;

export interface ReplayArgs {
  key: string;
  model?: string;
  provider?: string;
  effort?: Effort;
  rebuild: boolean;
  agent?: string;
  session?: string;
  json: boolean;
}

export function parseReplayArgs(args: string[]): ReplayArgs {
  const out: Omit<ReplayArgs, "key"> & { key?: string } = { rebuild: false, json: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value\n${USAGE}`);
      return v;
    };
    if (a === "--model") out.model = value();
    else if (a === "--provider") out.provider = value();
    else if (a === "--effort") {
      const level = value();
      if (!EFFORTS.includes(level as Effort)) {
        throw new Error(`--effort is one of ${EFFORTS.join(", ")}`);
      }
      out.effort = level as Effort;
    } else if (a === "--agent") out.agent = value();
    else if (a === "--session") out.session = value();
    else if (a === "--rebuild") out.rebuild = true;
    else if (a === "--json") out.json = true;
    else if (out.key === undefined && !a.startsWith("-")) out.key = a;
    else throw new Error(`unknown argument ${a}\n${USAGE}`);
  }
  if (out.key === undefined) throw new Error(`which step?\n${USAGE}`);
  return { ...out, key: out.key };
}

/** `kept` answered again by `to`'s model. */
export async function replayed(
  kept: KeptRequest,
  to: { provider: Provider; model?: string; effort?: Effort; rebuild?: boolean },
  { log, load, transport }: { log: Log; load: MediaLoader; transport: ModelTransport },
): Promise<Anthropic.Message> {
  const agentId = kept.agent_id ?? "";
  const was = to.rebuild
    ? await rebuilt(
      scoped(log, policyFor({ agentId, id: String(kept.drawn?.session ?? MIND) })),
      kept,
      load,
    )
    : await filled(kept.params, load);
  const params = {
    ...was,
    model: to.model ?? was.model,
    messages: handed(kept.provider, to.provider.name, was.messages),
    ...(to.effort ? { output_config: { ...was.output_config, effort: to.effort } } : {}),
  };
  checkProvider({
    agentId,
    provider: to.provider.name,
    model: params.model,
    effort: params.output_config?.effort,
  });
  return await transport(params, undefined, {
    kind: "replay",
    ...(kept.drawn?.abstain ? { abstain: true } : {}),
  });
}

/** What a model said, as a person reads it: its words, and each call on a line. */
function told(message: Anthropic.Message): string {
  const lines = message.content.flatMap((b) =>
    b.type === "text" && b.text.trim()
      ? [b.text.trim()]
      : b.type === "tool_use"
      ? [`→ ${describeCall({ name: b.name, input: b.input as Json })}`]
      : []
  );
  return lines.join("\n") || "(nothing)";
}

/** The command. */
export async function run(): Promise<void> {
  await entry(async () => {
    const org = orgFlag();
    if (org.args.length === 0 || org.args.some((a) => a === "--help" || a === "-h")) {
      console.log(USAGE);
      return;
    }
    const args = parseReplayArgs(org.args);
    const root = findRoot(org);
    const catalog = await readConfig(root);
    const store = await openStore(root);
    const log = await store.log();
    const creds = await store.vault();
    try {
      const agentId = args.agent ?? defaultAgent(Object.keys(catalog.agents));
      const kept = await seekRequest(log, { agentId, id: args.session ?? MIND }, args.key);
      const provider = providerOf(
        args.provider ?? kept.provider ?? settingsOf(catalog, kept.agent_id ?? agentId).provider,
      );
      const storage = store.storage();
      const spent: UsageRow[] = [];
      const message = await replayed(kept, { ...args, provider }, {
        log,
        load: (uri) => loadMediaBlock(uri, storage),
        transport: metered(
          transports({ keyOf: vaultKeys(creds) })(provider, kept.agent_id),
          (row) => spent.push(row),
          kept.agent_id,
        ),
      });
      for (const row of spent) await log.meter(row);
      const model = args.model ?? kept.params.model;
      if (args.json) {
        console.log(JSON.stringify({
          request: kept.id,
          step: kept.turn_id,
          provider: provider.name,
          model,
          rebuilt: args.rebuild,
          message,
        }));
        return;
      }
      const t = totals(spent, catalog.system.prices);
      const then = kept.answer === undefined
        ? "(no answer was kept)"
        : "message" in kept.answer
        ? told(kept.answer.message)
        : `(the call failed: ${kept.answer.error})`;
      console.log(
        `── ${kept.turn_id ? shortId(kept.turn_id) : kept.id} · ${kept.params.model}, then\n` +
          `${then}\n\n── ${model}${args.rebuild ? ", rebuilt" : ""}\n${told(message)}\n\n` +
          `${count(t.input)} in · ${count(t.output)} out · ${count(t.cache_read)} cache-read · ` +
          dollars(t.cost),
      );
    } finally {
      await creds.close();
      await log.close();
    }
  });
}

if (import.meta.main) await run();
