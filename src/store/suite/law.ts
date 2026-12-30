/**
 * law: what an agent may read and write, as the store enforces it (§6). The law is one SQL
 * text over the engine's own views and functions, so it is held here on every engine;
 * `policy.test.ts` has its rules one by one.
 */

import { assertEquals } from "@std/assert";
import { historyFor, policyFor, scoped } from "../../policy.ts";
import type { Draft, MessageEvent, Service } from "../../types.ts";
import type { Log } from "../log.ts";
import { cast, type Substrate, withStore } from "./mod.ts";

type Place = [service: Service, connection: string, conversation: string];

const line = ([service, connection, conversation]: Place): Draft<MessageEvent> => ({
  ts: new Date().toISOString(),
  type: "message",
  envelope: {
    service,
    connection_address: connection,
    conversation: { address: conversation },
  },
  parts: [{ type: "text", kind: "text", text: `said in ${conversation}` }],
});

/** The conversations an agent reads: in its mind's window, and in its history. */
async function reads(log: Log, agentId: string): Promise<{ window: string[]; history: string[] }> {
  const rooms = async (view: Log) =>
    [...new Set((await view.read()).map((e) => e.envelope.conversation.address))].sort();
  return {
    window: await rooms(scoped(log, policyFor({ agentId, id: "mind" }))),
    history: await rooms(scoped(log, historyFor(agentId))),
  };
}

export function lawSuite(s: Substrate): void {
  Deno.test("law: a room routed to an agent stays hidden from the others when the agent is gone, and when the account is", async () => {
    await withStore(s, async (log) => {
      await cast(log);
      await log.upsertConnections([{
        service: "slack",
        address: "T1:BOT",
        credentialKey: "slack:T1:org",
        extra: { mirrors: { rooms: { ana: "C-ana", bo: "C-bo" } } },
      }]);
      await log.publish([
        line(["slack", "T1:BOT", "C-ana"]),
        line(["slack", "T1:BOT", "C-bo"]),
        line(["slack", "T1:BOT", "C-all"]), // nobody's room: the org's
      ]);
      const all = { window: ["C-all"], history: ["C-all"] };
      assertEquals(await reads(log, "cy"), all);

      await log.dropAgent("ana");
      // what was said there, and what is said there after
      await log.publish(line(["slack", "T1:BOT", "C-ana"]));
      assertEquals(await reads(log, "bo"), all);
      assertEquals(await reads(log, "cy"), all);

      await log.deleteConnections([{ service: "slack", address: "T1:BOT" }]);
      assertEquals(await reads(log, "bo"), all);
      assertEquals(await reads(log, "cy"), all);
    });
  });
}
