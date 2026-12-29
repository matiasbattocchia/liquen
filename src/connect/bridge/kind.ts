/**
 * connect/bridge/kind.ts — what tells one bridge from another.
 *
 * A bridge is a separate program that owns a service's wire: its sessions, its pairing and
 * its media. liquen talks to it over HTTP, by one contract whatever the service, so a
 * bridged connection is one connector (`run.ts`), and what is said here is all that differs:
 * whose bridge it is, which release of it this package runs, the name of the secret shared
 * with one that someone else runs, and what its platform does with a send. WhatsApp's is
 * open-bsp-whatsmeow, Telegram's open-bsp-gotd.
 */

import type { Credentials } from "../../store/credentials.ts";

export interface BridgeKind {
  /** The service its sessions are accounts of: the connection's name. */
  service: "whatsapp" | "telegram";
  /** The service as a sentence names it. */
  label: string;
  /** Its repository, which publishes its releases. */
  repo: string;
  /** The folder its binaries are kept in, under this package's cache. */
  folder: string;
  /** The release this package runs; null while there is none to run. */
  release: string | null;
  /** Each binary of the release, by platform, and the SHA-256 it must match: the release's
   *  own SHA256SUMS. */
  sums: Readonly<Record<string, string>>;
  /** The variable holding the secret an org shares with a bridge someone else runs, for the
   *  accounts whose agent has no key of its own there (`child.ts`). */
  tokenEnv: string;
  /** What the bridge liquen runs is started with beside its own env, read off the vault.
   *  Throws the sentence that says what is missing. */
  env?: (creds: Pick<Credentials, "get">) => Promise<Record<string, string>>;
  /** Common markdown as the platform shows it, where the bridge's own reading of it leaves
   *  something raw. */
  written?: (markdown: string) => string;
  /** Whether one message takes several contact cards. */
  cardsTogether: boolean;
  /** The handles the platform mentions by itself in a text, sigil dropped. */
  handles?: RegExp;
}
