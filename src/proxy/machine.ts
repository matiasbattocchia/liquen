/**
 * proxy/machine.ts — this machine, kept out of reach of shells on a network of their own (§9).
 *
 * A bubble on a network of its own reaches this machine at one port, the egress proxy's, and
 * the proxy dials on the shell's behalf; so for such an org the proxy keeps the rest of the
 * machine out of reach as the network does. A name is resolved once, by the system's
 * resolver (/etc/hosts included), and refused when any address it resolves to is this
 * machine's: a loopback address, the unspecified one, or an address of one of its
 * interfaces. The address checked is the one dialed wherever the proxy dials itself (a
 * tunnel it bridges, an upgrade); a request it serves through `fetch` is checked by name.
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** A dial the proxy refuses: its message is the answer's phrase. */
export class Refused extends Error {}

/** An address as compared: no brackets, no zone, an IPv4 one inside IPv6 as itself. */
function plain(address: string): string {
  const a = address.replace(/^\[(.*)\]$/, "$1").replace(/%.*$/, "").toLowerCase();
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  return mapped ? mapped[1] : a;
}

/** Whether `address` is this machine's, `own` being its interfaces' addresses. */
export function ofThisMachine(address: string, own: Iterable<string>): boolean {
  const a = plain(address);
  if (isIP(a) === 4 && (a.startsWith("127.") || a.startsWith("0."))) return true;
  if (a === "::1" || a === "::") return true;
  for (const o of own) if (plain(o) === a) return true;
  return false;
}

/** Where a dial to `hostname` goes for a shell on a network of its own: the address it
 *  resolves to, or a `Refused` saying it is this machine. A name that resolves to nothing
 *  is dialed as named, and fails there as it would. */
export async function offThisMachine(hostname: string): Promise<string> {
  const name = hostname.replace(/^\[(.*)\]$/, "$1");
  let addresses: string[];
  try {
    addresses = isIP(name)
      ? [name]
      : (await lookup(name, { all: true, verbatim: true })).map((a) => a.address);
  } catch {
    return name;
  }
  const own = Deno.networkInterfaces().map((i) => i.address);
  const mine = addresses.find((a) => ofThisMachine(a, own));
  if (mine !== undefined) {
    throw new Refused(
      `${hostname} is this machine (${mine}), out of reach of a bubble on its own network; ` +
        'deployment.network "host" puts the agents on this machine\'s',
    );
  }
  return addresses[0] ?? name;
}
