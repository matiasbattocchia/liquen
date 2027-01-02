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

  Deno.test("law: what was said in a member's DM with a shared number is hidden for good, on both its sides, however the mirror ends", async () => {
    const shared = { service: "whatsapp", address: "800", credentialKey: "whatsapp:800" } as const;
    const ends: Record<string, (log: Log) => Promise<unknown>> = {
      "a pause": (log) => log.setConfig([{ scope: "agents.ana", key: "mind", value: false }]),
      "a mode": (log) => log.upsertConnections([{ ...shared, extra: { unmirrored: true } }]),
      "a phone": (log) => log.putAgents([{ agentId: "ana", mind: "mind@ana", phone: "902" }]),
      "a second principal": (log) =>
        log.putAgents([{
          agentId: "ana",
          mind: "mind@ana",
          phone: "901",
          principals: ["ana", "bo"],
        }]),
      "the member leaves": (log) => log.dropAgent("ana"),
      "the account leaves": (log) => log.deleteConnections([shared]),
    };
    for (const [how, end] of Object.entries(ends)) {
      await withStore(s, async (log) => {
        await log.putAgents([{ agentId: "ana", mind: "mind@ana", phone: "901" }]);
        await cast(log);
        await log.upsertConnections([
          { ...shared, extra: { mirrors: { dms: { ana: "901" } }, unmirrored: false } },
          { service: "whatsapp", address: "901", agentId: "ana" },
        ]);
        await log.publish([
          line(["whatsapp", "800", "901"]), // ana to the number
          line(["whatsapp", "901", "800"]), // the same chat, on the account ana connected
          line(["whatsapp", "800", "555"]), // a customer
          line(["whatsapp", "901", "555"]), // ana's own
        ]);
        const before = { ana: ["555"], bo: ["555"] };
        const seen = async () => ({
          ana: (await reads(log, "ana")).history,
          bo: (await reads(log, "bo")).history,
        });
        assertEquals(await seen(), before, how);
        await end(log);
        assertEquals(await seen(), before, how);
      });
    }
  });

  Deno.test("law: an agent at `reach: own` reads and writes what is its principal's alone; one at `org` what the org holds too", async () => {
    await withStore(s, async (log) => {
      await cast(log);
      const enrolled = (service: Service, connection: string, conversation: string, at: string) => {
        const [sessionId, agentId] = at.split("@");
        return { service, connection, conversation, agentId, sessionId };
      };
      await log.upsertConnections([
        { service: "slack", address: "T1" }, // the stub a DM anchors to
        { service: "slack", address: "T1:BOT", credentialKey: "slack:T1:org" },
        { service: "whatsapp", address: "549110", agentId: "ana" },
        { service: "telegram", address: "700", agentId: "bo" },
      ]);
      await log.createConversation({
        service: "local",
        connection: "default",
        address: "R-all",
        name: "all",
        kind: "channel",
      });
      const rooms: [Place, string[]][] = [
        [["local", "default", "mind@ana"], ["mind@ana"]],
        [["local", "default", "job@ana,mind@ana"], ["job@ana", "mind@ana"]],
        [["local", "default", "mind@ana,mind@sonar"], ["mind@ana", "mind@sonar"]],
        [["local", "default", "R-all"], ["mind@ana", "mind@sonar"]],
        [["slack", "T1", "C-ana"], ["mind@ana"]], // a room the wire says ana is in
        [["slack", "T1:BOT", "C-all"], []],
        [["whatsapp", "549110", "W-ana"], []],
        [["telegram", "700", "G-bo"], []],
      ];
      for (const [[service, connection, conversation], who] of rooms) {
        await log.upsertMemberships(
          who.map((at) => enrolled(service, connection, conversation, at)),
        );
      }
      await log.publish(rooms.map(([place]) => line(place)));
      const writes = async (agentId: string) => {
        const law = policyFor({ agentId, id: "mind" }).using!;
        const open: string[] = [];
        for (const e of await log.read()) {
          if (await log.admits(law, e)) open.push(e.envelope.conversation.address);
        }
        return open.sort();
      };

      // nobody has said it: a colleague
      const mine = ["C-ana", "W-ana", "job@ana,mind@ana", "mind@ana"];
      const wide = [...mine, "C-all", "R-all", "mind@ana,mind@sonar"].sort();
      assertEquals(await reads(log, "ana"), { window: wide, history: wide });

      // the org's word, and an agent's own over it, from the next look on
      await log.setConfig([
        { scope: "shared.agents", key: "reach", value: "own" },
        { scope: "agents.sonar", key: "reach", value: "org" },
      ]);
      assertEquals(await reads(log, "ana"), { window: mine, history: mine });
      assertEquals(await writes("ana"), mine);
      assertEquals(await reads(log, "bo"), { window: ["G-bo"], history: ["G-bo"] });
      const org = ["C-all", "R-all", "mind@ana,mind@sonar"];
      assertEquals(await reads(log, "sonar"), { window: org, history: org });

      // a room between agents stays closed with the other one gone from the roster
      await log.dropAgent("sonar");
      assertEquals(await reads(log, "ana"), { window: mine, history: mine });

      await log.setConfig([{ scope: "agents.ana", key: "reach", value: "org" }]);
      assertEquals(await reads(log, "ana"), { window: wide, history: wide });
    });
  });
}
