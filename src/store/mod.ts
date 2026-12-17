/**
 * store/mod.ts — the org's store, opened where the catalog says it is (DESIGN §9).
 *
 * Every process of an org — main, the scheduler, each connector, the setup doors — reaches
 * the log, the vault and the docs through `openStore(root)`: the file's `deployment.database`
 * names the engine, `deployment.docs` where the docs live, and the rest of the process never
 * learns which it got. `deployment` is the one section read off `config.yaml` itself: the
 * rest of the org's configuration is rows of this store. `sqlite` is SQLite in `data/log`, the embedded engine every
 * deployment starts on; a Postgres URL is a schema of that database, the same ports over a
 * server (`src/store/pg/`). The docs are files under the data root unless the catalog puts
 * them in the database's docs table, on either engine — a switch of its own, so an org whose log
 * moved keeps its docs where they are. The files the org keeps are under `data/storage`
 * unless `deployment.storage` names a bucket, reached over the S3 API (`s3.ts`).
 *
 * The URL carries no password: the driver reads `PGPASSWORD`, libpq's own name, and the
 * catalog stays a declaration git can hold. A `schema` query parameter names the schema,
 * `public` otherwise, so one database serves several orgs.
 */

import { type Log, openLog } from "./log.ts";
import { type Credentials, openCredentials } from "./credentials.ts";
import { type DocCalls, type DocContext, type Docs, type DocTable, openFileDocs } from "./docs.ts";
import { openSqliteDocs } from "./doctable.ts";
import { openPgLog } from "./pg/log.ts";
import { openPgCredentials } from "./pg/credentials.ts";
import { openPgDocs } from "./pg/docs.ts";
import { onFiles, type Relaybed } from "./seed.ts";
import { fileStorage, type Storage } from "./storage.ts";
import { bucketOf, s3AddressOf, s3Storage } from "./s3.ts";
import { readFile } from "../config.ts";
import { sealedVault, type VaultRows } from "./sealed.ts";
import type { Kms } from "./seal.ts";

/** The docs as a process opens them: the read port, the bed the seeds go in, and — where
 *  the docs live in the table — the agent's own reach, the substrate tool (§9). */
export interface DocStore extends Docs {
  bed: Relaybed;
  as?: (ctx: DocContext) => DocCalls;
  close(): Promise<void>;
}

/** An org's store: the log, the vault and the docs, each a handle of its own on the same
 *  rows. `now` is the clock a lease and an OAuth state age against (§9). */
export interface Store {
  log(opts?: { now?: () => number }): Promise<Log>;
  /** The vault, sealed as `deployment.vaultKey` says (sealed.ts): never refused for its
   *  key, closed instead. */
  vault(opts?: { now?: () => number }): Promise<Credentials>;
  /** The vault's rows as the engine keeps them, sealed values unopened: what
   *  `liquen vault` rewrites. */
  vaultRows(): Promise<Credentials & VaultRows>;
  docs(): Promise<DocStore>;
  /** The object store: the media the org keeps (`storage.ts`). */
  storage(): Storage;
}

/** The catalog's `deployment.database` and `deployment.docs` as an address: an engine, where its
 *  rows live, and where the docs are. `dir` is the org's data root: the SQLite files are
 *  under it, and so are the docs when they are files. */
export type Database =
  & ({ engine: "sqlite" } | { engine: "postgres"; url: string; schema: string })
  & {
    dir: string;
    docs: "filesystem" | "database";
    /** `deployment.storage`: `filesystem`, or a bucket's URL over the S3 API. */
    storage?: string;
    /** `deployment.vaultKey`: what seals the vault, null or absent for nothing. */
    vaultKey?: string | null;
    /** How Cloud KMS is reached: the REST API with the process's credentials, unless a
     *  test stands one in. */
    kms?: Kms;
  };

/** The address `database` names, with the files under `dir`. */
export function databaseOf(
  dir: string,
  database: string,
  docs: "filesystem" | "database" = "filesystem",
  storage = "filesystem",
  vaultKey: string | null = null,
): Database {
  if (database === "sqlite") return { engine: "sqlite", dir, docs, storage, vaultKey };
  const url = new URL(database);
  const schema = url.searchParams.get("schema") ?? "public";
  url.searchParams.delete("schema");
  return { engine: "postgres", url: url.toString(), schema, dir, docs, storage, vaultKey };
}

/** The store at an address. */
export function storeAt(at: Database): Store {
  const files = (): DocStore => ({
    ...openFileDocs(at.dir),
    bed: onFiles(at.dir),
    close: () => Promise.resolve(),
  });
  const table = (docs: DocTable): DocStore => ({
    ...docs,
    bed: { lay: docs.lay, text: docs.text, swap: docs.swap, drop: docs.drop },
  });
  // the object store, opened once and on first need: a bucket's keys are read then, so a
  // process that keeps no file never asks for them
  let kept: Storage | undefined;
  const inBucket = at.storage !== undefined && at.storage !== "filesystem";
  const storage = () =>
    kept ??= inBucket ? s3Storage(s3AddressOf(at.storage!)) : fileStorage(at.dir);
  const rows = (opts?: { now?: () => number }) =>
    at.engine === "sqlite"
      ? openCredentials(at.dir, opts)
      : openPgCredentials(at.url, { schema: at.schema, ...opts });
  const vault = async (opts?: { now?: () => number }) =>
    await sealedVault(await rows(opts), at.vaultKey ?? null, at.kms);
  if (at.engine === "sqlite") {
    return {
      log: (opts) => openLog(`${at.dir}/log`, opts),
      vault,
      vaultRows: () => rows(),
      docs: async () => at.docs === "filesystem" ? files() : table(await openSqliteDocs(at.dir)),
      storage,
    };
  }
  return {
    // the bucket's name goes with the log, whose schema lays the policy on the bucket's index
    log: (opts) =>
      openPgLog(at.url, {
        schema: at.schema,
        ...(inBucket ? { bucket: bucketOf(at.storage!) } : {}),
        ...opts,
      }),
    vault,
    vaultRows: () => rows(),
    docs: async () =>
      at.docs === "filesystem" ? files() : table(await openPgDocs(at.url, { schema: at.schema })),
    storage,
  };
}

/** The store of the org at `root`: its file's `deployment` read, the address resolved. */
export async function openStore(root: string): Promise<Store> {
  const { deployment } = await readFile(root);
  return storeAt(
    databaseOf(
      `${root}/data`,
      deployment.database,
      deployment.docs,
      deployment.storage,
      deployment.vaultKey,
    ),
  );
}
