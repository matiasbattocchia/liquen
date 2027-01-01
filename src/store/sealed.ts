/**
 * store/sealed.ts — the vault as every process opens it (§9): sealed at rest when
 * `deployment.vaultKey` names a key (seal.ts), and exactly the plaintext vault when it is
 * null and the store holds no seal.
 *
 * Opening a sealed vault unwraps the org's data key once and seals, in one transaction,
 * every field the store still holds in plaintext: from then on every write is sealed, and
 * a plaintext field read back is refused, since nothing liquen writes is plaintext any
 * more. The key is made the first time a key is named, wrapped, and kept as the store's
 * one seal; two processes making it at once keep the first one landed.
 *
 * A vault that cannot open — the key file gone, unreadable by others than its owner or
 * holding another key; KMS down or refusing; a seal under another key than the knob
 * names; a seal with no key named — stays CLOSED and says why, once: its credentials are
 * refused with that reason (`VaultClosed`), while everything else the vault holds (sign-ins
 * in flight, OAuth states) answers as before, and so does the rest of the org. A closed
 * vault tries again at the first call past `REOPEN_MS`, so one KMS outage at boot does not
 * last the process's life. It never answers with plaintext in a sealed value's place.
 */

import type { CredentialRow, Credentials } from "./credentials.ts";
import {
  dataKey,
  freshKey,
  isSealed,
  type Kms,
  openField,
  sealField,
  type Wrapper,
  wrapperOf,
} from "./seal.ts";

/** The vault's seal, as the store keeps it: what wraps its key, and the key wrapped. */
export interface SealRow {
  /** What wraps the data key: the knob's value that named it (`Wrapper.by`). */
  wrapper: string;
  wrapped: string;
}

/** What sealing asks of an engine beside the vault's own port. */
export interface VaultRows {
  /** The seal; null when the vault's values are plaintext. */
  seal(): Promise<SealRow | null>;
  /** Keep `row` as the seal unless there is one already: the seal held after. */
  offerSeal(row: SealRow): Promise<SealRow>;
  /** Each credential's value through `fn`, and the seal set to `seal` (null: none;
   *  absent: as it is), in one transaction no other writer of the vault interleaves.
   *  Answers how many values changed. Run on a vault nothing else holds yet. */
  reseal(
    fn: (key: string, value: Record<string, unknown>) => Promise<Record<string, unknown>>,
    seal?: SealRow | null,
  ): Promise<number>;
}

/** A credential refused because the vault is sealed and its key could not be opened. */
export class VaultClosed extends Error {
  constructor(reason: string) {
    super(`the vault is closed: ${reason}`);
    this.name = "VaultClosed";
  }
}

/** How long a closed vault waits before it tries to open again. */
export const REOPEN_MS = 60_000;

/** A value with each field sealed for its row; a sealed one stays as it is, and a null
 *  (a field to remove) passes. */
async function sealValue(
  key: CryptoKey,
  row: string,
  value: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [field, v] of Object.entries(value)) {
    out[field] = v === null || isSealed(v) ? v : await sealField(key, row, field, v);
  }
  return out;
}

/** A value with each field opened; a plaintext field is refused. */
async function openValue(
  key: CryptoKey,
  row: string,
  value: Record<string, unknown>,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [field, v] of Object.entries(value)) {
    if (!isSealed(v)) {
      throw new Error(`${row}: its ${field} is plaintext in a sealed vault, and is refused`);
    }
    out[field] = await openField(key, row, field, v) as string;
  }
  return out;
}

/** The data key the seal holds, unwrapped by `wrapper`. */
async function unwrapped(seal: SealRow, wrapper: Wrapper): Promise<CryptoKey> {
  const raw = await wrapper.unwrap(seal.wrapped);
  try {
    return await dataKey(raw);
  } finally {
    raw.fill(0);
  }
}

/** The vault's data key, made and kept when there is none, and every plaintext field
 *  sealed under it. */
async function openSeal(raw: Credentials & VaultRows, wrapper: Wrapper): Promise<CryptoKey> {
  let seal = await raw.seal();
  let key: CryptoKey;
  if (seal === null) {
    const fresh = freshKey();
    const offered = { wrapper: wrapper.by, wrapped: await wrapper.wrap(fresh) };
    seal = await raw.offerSeal(offered);
    key = seal.wrapped === offered.wrapped ? await dataKey(fresh) : await unwrapped(seal, wrapper);
    fresh.fill(0);
  } else if (seal.wrapper !== wrapper.by) {
    throw new Error(
      `its key is wrapped by ${seal.wrapper}, and deployment.vaultKey names ${wrapper.by}: ` +
        "`liquen vault rewrap` moves it",
    );
  } else key = await unwrapped(seal, wrapper);
  const plain = (await raw.list("")).some((r) =>
    Object.values(r.value).some((v) => v !== null && !isSealed(v))
  );
  if (plain) await raw.reseal((row, value) => sealValue(key, row, value));
  return key;
}

/** The vault on `raw`, sealed when `vaultKey` names a key. `say` hears a vault that stays
 *  closed, once per try. */
export async function sealedVault(
  raw: Credentials & VaultRows,
  vaultKey: string | null,
  kms?: Kms,
  say: (line: string) => void = (line) => console.error(line),
): Promise<Credentials> {
  type State = { plain: true } | { key: CryptoKey } | { closed: string; at: number };
  const attempt = async (): Promise<State> => {
    try {
      if (vaultKey === null) {
        const seal = await raw.seal();
        if (seal === null) return { plain: true };
        throw new Error(
          `it is sealed, its key wrapped by ${seal.wrapper}, and deployment.vaultKey is null: ` +
            "name that key again, or `liquen vault unseal` with the org stopped",
        );
      }
      return { key: await openSeal(raw, wrapperOf(vaultKey, kms)) };
    } catch (err) {
      const closed = err instanceof Error ? err.message : String(err);
      say(`[vault] closed: ${closed}; the credentials are refused until it opens`);
      return { closed, at: Date.now() };
    }
  };
  let state = await attempt();
  // a plaintext vault the knob leaves plaintext is the store's own, as it always was
  if ("plain" in state) return raw;
  let trying: Promise<State> | undefined;
  const key = async (): Promise<CryptoKey | null> => {
    if ("closed" in state && Date.now() - state.at >= REOPEN_MS) {
      state = await (trying ??= attempt().finally(() => trying = undefined));
    }
    if ("closed" in state) throw new VaultClosed(state.closed);
    return "key" in state ? state.key : null;
  };
  const opened = async (row: CredentialRow): Promise<CredentialRow> => {
    const k = await key();
    return k === null ? row : { ...row, value: await openValue(k, row.key, row.value) };
  };
  return {
    async put(row) {
      const k = await key();
      await raw.put(
        k === null
          ? row
          : { ...row, value: await sealValue(k, row.key, row.value) as Record<string, string> },
      );
    },
    async get(key) {
      const row = await raw.get(key);
      return row === null ? null : await opened(row);
    },
    async list(prefix) {
      return await Promise.all((await raw.list(prefix)).map(opened));
    },
    delete: (key) => raw.delete(key),
    mintState: (service, extra) => raw.mintState(service, extra),
    consumeState: (service, state) => raw.consumeState(service, state),
    openTicket: (row) => raw.openTicket(row),
    ticket: (id) => raw.ticket(id),
    tickets: () => raw.tickets(),
    noteTicket: (id, extra) => raw.noteTicket(id, extra),
    settleTicket: (id) => raw.settleTicket(id),
    claimReissue: (key, holder, at, lapses) => raw.claimReissue(key, holder, at, lapses),
    releaseReissue: (key, holder) => raw.releaseReissue(key, holder),
    close: () => raw.close(),
  };
}

/** Every sealed field opened and kept in plaintext, and the seal dropped: the vault as
 *  it is with no key. `from` unwraps the data key. Answers how many values changed. */
export async function unseal(raw: VaultRows, from: Wrapper): Promise<number> {
  const seal = await raw.seal();
  if (seal === null) return 0;
  const key = await unwrapped(seal, from);
  return await raw.reseal(async (row, value) => {
    const out: Record<string, unknown> = {};
    for (const [field, v] of Object.entries(value)) {
      out[field] = isSealed(v) ? await openField(key, row, field, v) : v;
    }
    return out;
  }, null);
}

/** The data key unwrapped by `from` and kept wrapped by `to`: no value changes. */
export async function rewrap(raw: VaultRows, from: Wrapper, to: Wrapper): Promise<void> {
  const seal = await raw.seal();
  if (seal === null) throw new Error("the vault is not sealed: there is no key to move");
  const bytes = await from.unwrap(seal.wrapped);
  try {
    await raw.reseal((_, value) => Promise.resolve(value), {
      wrapper: to.by,
      wrapped: await to.wrap(bytes),
    });
  } finally {
    bytes.fill(0);
  }
}
