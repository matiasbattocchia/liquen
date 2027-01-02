import { assertEquals } from "@std/assert";
import type { AgentPut } from "../agents.ts";
import type { ConnectionRow } from "../connections.ts";
import { speaksThrough } from "../roster.ts";
import type { Log } from "../log.ts";
import { type Substrate, withStore } from "./mod.ts";

export const roster: AgentPut[] = [
  { agentId: "matias", mind: "mind@matias", name: "Matías", phone: "+54 9 11 555-0001" },
  {
    agentId: "sol",
    mind: "mind@sol",
    name: "Sol",
    phone: "549115550002",
    settings: { mind: false },
  },
  {
    agentId: "ventas",
    mind: "mind@ventas",
    name: "Ventas",
    phone: "549117770000",
    principals: ["sol"],
  },
  { agentId: "ops", mind: "mind@ops", principals: "*" },
  { agentId: "bot", mind: "mind@bot", principals: [] },
];
export const connections: ConnectionRow[] = [
  { service: "whatsapp", address: "549115550001", agentId: "matias" }, // a member's phone
  { service: "whatsapp", address: "549117770000", agentId: "ventas" }, // ventas's own number
  { service: "whatsapp", address: "549118880000", credentialKey: "whatsapp:549118880000" }, // the org's
  { service: "slack", address: "T1" }, // a registration stub: nobody's voice
];

export function rosterSuite(s: Substrate): void {
  /** The views, over a store holding these rows. */
  async function withRoster(
    agents: AgentPut[],
    rows: ConnectionRow[],
    fn: (log: Log) => Promise<void> | void,
  ): Promise<void> {
    await withStore(s, async (log) => {
      await log.putAgents(agents);
      await log.upsertConnections(rows);
      await fn(log);
    });
  }

  /** The surfaces, each as `<agent>: <connection> <conversation>`, with what is not so of it. */
  const surfaces = async (log: Log) =>
    (await log.aliases()).map((a) =>
      `${a.agentId}: ${a.connection} ${a.conversation}` +
      (a.principal === undefined && a.dm ? ", its far side" : "") +
      (a.steers === false ? "" : ", steers") + (a.live ? ", live" : "")
    ).sort();

  /** `agents` with `who`'s principals as said. */
  const steeredBy = (who: string, principals: AgentPut["principals"], agents = roster) =>
    agents.map((a) => a.agentId === who ? { ...a, principals } : a);

  Deno.test("principalsOf: the list when declared, else the agent itself; `*` names nobody, whatever accounts come and go", async () => {
    await withRoster(roster, connections, async (log) => {
      const all = async () =>
        Object.fromEntries(
          await Promise.all(
            [...roster.map((a) => a.agentId), "nobody"].map(async (id) =>
              [id, await log.principalsOf(id)] as const
            ),
          ),
        );
      const said = {
        matias: ["matias"],
        sol: ["sol"],
        ventas: ["sol"],
        ops: [],
        bot: [],
        nobody: [],
      };
      assertEquals(await all(), said);
      // an account removed or connected, an agent paused or not: nobody's principals change
      await log.deleteConnections([{ service: "whatsapp", address: "549115550001" }]);
      await log.upsertConnections([{ service: "telegram", address: "700", agentId: "ops" }]);
      await log.setConfig([{ scope: "agents.matias", key: "mind", value: false }]);
      assertEquals(await all(), said);
    });
    await withRoster(steeredBy("matias", ["sol", "matias"]), connections, async (log) => {
      assertEquals(await log.principalsOf("matias"), ["sol", "matias"]); // in the order declared
    });
  });

  Deno.test("aliases: the chats of two take an agent with one principal: with oneself, and the principal's with the agent's number", async () => {
    await withRoster(roster, connections, async (log) => {
      assertEquals(await log.aliases(), [
        {
          service: "whatsapp",
          connection: "549115550001",
          conversation: "549115550001",
          agentId: "matias",
          principal: "matias",
          live: true,
        },
        // ventas's own number, which sol steers it from
        {
          service: "whatsapp",
          connection: "549117770000",
          conversation: "549115550002",
          agentId: "ventas",
          principal: "sol",
          dm: true,
          live: true,
        },
        {
          service: "whatsapp",
          connection: "549117770000",
          conversation: "549117770000",
          agentId: "ventas",
          principal: "ventas",
          live: true,
        },
      ]);
    });
    // steering by several takes a group, and a shared agent is the org's: neither has a chat
    // of two, on an account of its own or off it
    for (const principals of [["sol", "ventas"], ["matias", "sol"], [], "*" as const]) {
      await withRoster(steeredBy("ventas", principals), connections, async (log) => {
        assertEquals(await surfaces(log), ["matias: 549115550001 549115550001, steers, live"]);
      });
    }
    // and a member who takes a second principal steers their own from a room from then on
    await withRoster(steeredBy("matias", ["matias", "sol"]), connections, async (log) => {
      assertEquals(
        (await log.aliases()).filter((a) => a.agentId === "matias"),
        [],
      );
    });
  });

  Deno.test("aliases: a DM is a surface on its far side too, which steers nothing: the same chat as the writer's own account sees it", async () => {
    await withRoster(steeredBy("ventas", ["matias"]), connections, async (log) => {
      assertEquals(await surfaces(log), [
        "matias: 549115550001 549115550001, steers, live",
        "ventas: 549115550001 549117770000, its far side",
        "ventas: 549117770000 549115550001, steers, live",
        "ventas: 549117770000 549117770000, steers, live",
      ]);
      const far = (await log.aliases()).find((a) => a.conversation === "549117770000" && a.dm);
      assertEquals(far, {
        service: "whatsapp",
        connection: "549115550001",
        conversation: "549117770000",
        agentId: "ventas",
        dm: true,
        live: false,
        steers: false,
      });
    });
  });

  Deno.test("aliases: on a shared account a member's recorded DM is their own agent's, in the modes that mirror", async () => {
    for (const service of ["whatsapp", "telegram"]) {
      const shared: ConnectionRow = {
        service,
        address: "800",
        credentialKey: `${service}:800`,
        extra: {
          // a group named after an agent, recorded by anybody: no room steers here
          mirrors: { dms: { matias: "901", ventas: "902", ops: "903" }, rooms: { ops: "-1" } },
        },
      };
      await withRoster(roster, [shared], async (log) => {
        assertEquals(await surfaces(log), []); // one that says nothing is `others`
        for (const mode of [{ unmirrored: false }, { self_only: true, unmirrored: false }]) {
          await log.upsertConnections([{ ...shared, extra: mode }]);
          // ventas answers to sol, and ops to the org: neither has a DM of its own
          assertEquals(await log.aliases(), [{
            service,
            connection: "800",
            conversation: "901",
            agentId: "matias",
            principal: "matias",
            dm: true,
            live: true,
          }]);
        }
        // a pause keeps it a surface, which nothing is heard from nor sent to
        await log.setConfig([{ scope: "agents.matias", key: "mind", value: false }]);
        assertEquals(await surfaces(log), ["matias: 800 901"]);
        await log.setConfig([{ scope: "agents.matias", key: "mind", value: true }]);
        await log.upsertConnections([{ ...shared, extra: { unmirrored: true } }]);
        assertEquals(await surfaces(log), []);
      });
    }
  });

  Deno.test("putAgents and dropAgent: a member's DMs on shared accounts go with the handle that vouched for them", async () => {
    const dms = { matias: "901", sol: "902" };
    const rows: ConnectionRow[] = [
      ...["whatsapp", "telegram", "microsoft", "slack"].map((service) => ({
        service,
        address: "800",
        extra: { mirrors: { dms, rooms: { ops: "-1" } } },
      })),
      // an account somebody owns keeps its own record
      { service: "telegram", address: "700", agentId: "ventas", extra: { mirrors: { dms } } },
    ];
    await withRoster(roster, rows, async (log) => {
      const [matias] = roster;
      const held = async () =>
        (await log.connections()).map((c) => {
          const { dms, rooms } = c.extra?.mirrors as {
            dms: Record<string, string>;
            rooms?: unknown;
          };
          return `${c.service} ${c.address}: ${Object.keys(dms).sort()}${rooms ? " +rooms" : ""}`;
        });
      const whole = [
        "microsoft 800: matias,sol +rooms",
        "slack 800: matias,sol +rooms",
        "telegram 700: matias,sol",
        "telegram 800: matias,sol +rooms",
        "whatsapp 800: matias,sol +rooms",
      ];
      await log.putAgents(roster.map((a) => ({ ...a, name: `${a.agentId}!` })));
      assertEquals(await held(), whole); // the same handles
      await log.putAgents([{ ...matias, phone: "549115559999" }]);
      assertEquals(await held(), [
        "microsoft 800: matias,sol +rooms",
        "slack 800: matias,sol +rooms",
        "telegram 700: matias,sol",
        "telegram 800: sol +rooms",
        "whatsapp 800: sol +rooms",
      ]);
      await log.putAgents([{ ...matias, phone: "549115559999", email: "matias@acme.co" }]);
      assertEquals((await held())[0], "microsoft 800: sol +rooms");
      await log.putAgents(steeredBy("ventas", "*").filter((a) => a.agentId === "ventas"));
      await log.dropAgent("sol");
      assertEquals(await held(), [
        "microsoft 800:  +rooms",
        "slack 800: matias,sol +rooms",
        "telegram 700: matias,sol",
        "telegram 800:  +rooms",
        "whatsapp 800:  +rooms",
      ]);
    });
  });

  Deno.test("a self-only account is its owner's chat with itself and no voice: still a person's agent, steered by itself", async () => {
    const agents: AgentPut[] = [{ agentId: "matias", mind: "mind@matias" }];
    const connections: ConnectionRow[] = [
      {
        service: "telegram",
        address: "700",
        agentId: "matias",
        extra: { mirrors: { self: "700" }, self_only: true },
      },
      { service: "whatsapp", address: "549115550001", credentialKey: "whatsapp:549115550001" },
    ];
    assertEquals(speaksThrough(agents[0], connections).map((c) => c.address), ["549115550001"]);
    await withRoster(agents, connections, async (log) => {
      assertEquals(await log.principalsOf("matias"), ["matias"]);
      assertEquals(
        (await log.aliases()).map((a) => [a.service, a.connection, a.conversation]),
        [["telegram", "700", "700"]],
      );
    });
  });

  Deno.test("an unmirrored account is its agent's voice and no surface of its mind, whoever writes there", async () => {
    const rows: ConnectionRow[] = [
      { service: "whatsapp", address: "549117770000", agentId: "ventas" },
      {
        service: "telegram",
        address: "700",
        agentId: "ventas",
        extra: { mirrors: { self: "700", dms: { sol: "901" } } },
      },
    ];
    await withRoster(roster, rows, async (log) => {
      const whole = await surfaces(log);
      assertEquals(whole, [
        "ventas: 549117770000 549115550002, steers, live",
        "ventas: 549117770000 549117770000, steers, live",
        "ventas: 700 700, steers, live",
        "ventas: 700 901, steers, live",
      ]);
      await log.upsertConnections(rows.map((r) => ({ ...r, extra: { unmirrored: true } })));
      const now = await log.connections();
      const ventas = roster.find((a) => a.agentId === "ventas")!;
      assertEquals(speaksThrough(ventas, now).map((c) => c.address).sort(), [
        "549117770000",
        "700",
      ]);
      assertEquals(await surfaces(log), []);
      assertEquals(await log.principalsOf("ventas"), ["sol"]);
      // what was bound on it stands, for the way back
      await log.upsertConnections(rows.map((r) => ({ ...r, extra: { unmirrored: false } })));
      assertEquals(await surfaces(log), whole);
    });
  });

  Deno.test("slack: a member's DM with the shared bot, recorded on the workspace stub, is their own agent's surface, heard while it runs", async () => {
    const agents: AgentPut[] = [
      { agentId: "matias", mind: "mind@matias", principals: ["matias"] },
      { agentId: "sol", mind: "mind@sol", email: "sol@acme.co", settings: { mind: false } },
      { agentId: "lucia", mind: "mind@lucia", principals: ["matias"] },
    ];
    const connections: ConnectionRow[] = [
      {
        service: "slack",
        address: "T1",
        // the ingest's record of who has DMed the bot, on the stub every DM anchors to
        extra: { mirrors: { dms: { matias: "D78", sol: "D77", lucia: "D80", stranger: "D79" } } },
      },
      { service: "slack", address: "T1:UBOT", credentialKey: "slack:T1:org" },
    ];
    assertEquals(speaksThrough(agents[0], connections).map((c) => c.address), ["T1:UBOT"]);
    assertEquals(speaksThrough({ ...agents[0], reach: "own" }, connections), []);
    await withRoster(agents, connections, async (log) => {
      // sol's agent is paused, lucia's is not steered by her, a stranger has none
      assertEquals(await surfaces(log), ["matias: T1 D78, steers, live", "sol: T1 D77"]);
    });
  });

  Deno.test("a revoked account speaks for nobody: its DMs are surfaces no longer", async () => {
    await withRoster(roster, connections, async (log) => {
      await log.deleteConnections([{ service: "whatsapp", address: "549117770000" }]);
      assertEquals((await log.aliases()).filter((a) => a.dm), []);
    });
  });
}
