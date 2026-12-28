/**
 * connect/bridge/rooms.ts — the rooms of a bridged account, as a port (§9): its chats,
 * opened and changed through the bridge's `/chats` routes, the same for every bridge.
 *
 * One person unnamed is their own chat, answered at the address their lines arrive under. A
 * list named by `subject` is a group made with those people in it. A list of two or more
 * with no name has no room of its own and is refused with the way to name one; `#name` is
 * refused too, since a bridge makes groups and no channel. `join` enters a room by its
 * public handle or its invite link, where the platform has them.
 *
 * Every leg is the bridge's own answer: 4xx is the platform's refusal for these bytes — the
 * account no admin of the group, a person not in it, a subject it will not take — 5xx the
 * bridge or the network. A seat the platform would not fill on `add` fails the call naming
 * each person; on `open` the group exists regardless and the roster says who is in it. The
 * port says nothing in the group: the subject, the joins and the leaves are lines the
 * platform writes itself, and the ingest brings them back.
 */

import type { RoomsPort } from "../../xi.ts";
import { DispatchError } from "../errors.ts";
import { answerOf, pagesOf, sessionPath } from "./call.ts";
import { personAt, reached } from "./contact.ts";
import type { BridgeKind } from "./kind.ts";
import type { Reach } from "./session.ts";

/** A seat on the roster as the bridge answers it. */
interface Seat {
  address: string;
  name?: string;
}

/** Bind the port to the org's bridge, asked for on each call. */
export function bridgeRooms(
  { label, handles }: Pick<BridgeKind, "label" | "handles">,
  reach: Reach,
): RoomsPort {
  const call = async <T>(
    connection: string,
    method: string,
    path: string,
    body?: unknown,
    needs?: string,
  ): Promise<T> => {
    const { bridge, session } = await reach(connection);
    return await answerOf<T>(bridge, method, `${sessionPath(session)}${path}`, body, { needs });
  };
  const chat = (conversation: string) => `/chats/${encodeURIComponent(conversation)}`;

  return {
    mentions: () => Promise.resolve(handles ? { native: handles } : {}),
    open: async ({ connection, members, name, kind }) => {
      const others = [...new Set(members)].filter((m) => m !== connection);
      if (kind === "direct") {
        if (others.length !== 1) {
          throw new DispatchError(
            `a ${label} chat with no name is one to one — name it with \`subject\` to open a ` +
              "group with everyone in it",
            400,
          );
        }
        const who = await reached(reach, connection, others[0]);
        if (!who) throw new DispatchError(`nobody on ${label} answers at ${others[0]}`, 404);
        return { address: who.address, kind, ...(who.name ? { name: who.name } : {}) };
      }
      if (kind === "channel") {
        throw new DispatchError(
          `only a group is opened on ${label} — name it without the \`#\``,
          400,
        );
      }
      const made = await call<{ address: string; name?: string }>(connection, "POST", "/chats", {
        name: name ?? "",
        members: others,
      });
      return { address: made.address, kind, ...(made.name ? { name: made.name } : {}) };
    },
    direct: async ({ connection, member }) => {
      try {
        return (await personAt(reach, connection, member))?.address;
      } catch (err) {
        // the platform's word that the address is no person's: a group's, say
        if (err instanceof DispatchError && err.code === 400) return undefined;
        throw err;
      }
    },
    members: async ({ connection, conversation }) => {
      const seats: Seat[] = [];
      const pages = pagesOf((cursor) =>
        call<{ members?: Seat[]; next_cursor?: string }>(
          connection,
          "GET",
          `${chat(conversation)}/members?cursor=${encodeURIComponent(cursor)}`,
          undefined,
          "members",
        )
      );
      for await (const page of pages) seats.push(...page.members ?? []);
      return seats.map(({ address, name }) => ({ address, ...(name ? { name } : {}) }));
    },
    join: async ({ connection, conversation }) => {
      const by = /^https?:\/\//.test(conversation) ? "link" : "handle";
      const { asked } = await call<{ asked?: boolean }>(
        connection,
        "POST",
        "/chats/join",
        { [by]: conversation },
        `chats.join.${by}`,
      );
      if (asked) {
        throw new Error(
          `${conversation} takes people in one by one: its admins were asked, and the ` +
            "account is in once they say so",
        );
      }
    },
    leave: async ({ connection, conversation }) => {
      await call(connection, "DELETE", chat(conversation));
    },
    add: async ({ connection, conversation, members }) => {
      await call(connection, "POST", `${chat(conversation)}/members`, { members });
    },
    remove: async ({ connection, conversation, members }) => {
      await call(connection, "DELETE", `${chat(conversation)}/members`, { members });
    },
    rename: async ({ connection, conversation, name }) => {
      await call(connection, "PATCH", chat(conversation), { name });
    },
  };
}
