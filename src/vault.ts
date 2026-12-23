/**
 * vault.ts — `liquen vault`: whether the org's vault is sealed, and the two moves on its key
 * (§9, `deployment.vaultKey`, store/sealed.ts).
 *
 * `unseal` opens every secret and keeps it in plaintext, and drops the seal: the vault as
 * an org with no key has it. It rewrites every value, so it waits for the org to stop: a
 * process still holding the key would seal what it writes next. `rewrap` keeps the org's
 * key wrapped by the key `deployment.vaultKey` names now, and changes no value, so the org
 * runs on through it. Either reaches the key through what the seal says wraps it, or
 * through `--from` when that no longer does (a key file moved).
 */

import { findRoot, orgFlag, readFile } from "./config.ts";
import { entry } from "./entry.ts";
import { helpFlag } from "./connect/help.ts";
import { openStore } from "./store/mod.ts";
import { rewrap, unseal } from "./store/sealed.ts";
import { wrapperOf } from "./store/seal.ts";
import { running } from "./stop.ts";

export const USAGE = `usage: liquen vault [unseal | rewrap] [--from <key>] [--dir <org>]

  Whether the vault is sealed, and by what.

  unseal    every secret opened and kept in plaintext, the seal dropped; with the org
            stopped. Set deployment.vaultKey to null, or the next start seals it again
  rewrap    the org's key wrapped by the key deployment.vaultKey names now; no secret
            changes, and the org runs on through it
  --from    what wraps the key now — a Cloud KMS key's name or a key file's path — when
            the seal's own word no longer reaches it`;

/** The command. */
export async function run(): Promise<void> {
  await entry(async () => {
    const org = orgFlag();
    helpFlag(org.args, USAGE);
    const args = [...org.args];
    const at = args.indexOf("--from");
    const from = at >= 0 ? args.splice(at, 2)[1] : undefined;
    if (at >= 0 && !from) throw new Error(`--from names a key\n${USAGE}`);
    const [move, ...rest] = args;
    if (rest.length > 0 || (move !== undefined && move !== "unseal" && move !== "rewrap")) {
      throw new Error(`unknown argument ${rest[0] ?? move}\n${USAGE}`);
    }
    const root = findRoot(org);
    const knob = (await readFile(root)).deployment.vaultKey;
    const rows = await (await openStore(root)).vaultRows();
    try {
      const seal = await rows.seal();
      if (move === undefined) {
        const held = (await rows.list("")).length;
        console.log(
          seal
            ? `sealed: ${held} secret(s), the org's key wrapped by ${seal.wrapper}` +
              (knob === seal.wrapper ? "" : `; deployment.vaultKey names ${knob ?? "none"}`)
            : `not sealed: ${held} secret(s) in plaintext` +
              (knob
                ? `; deployment.vaultKey names ${knob}, which seals them at the next start`
                : ""),
        );
        return;
      }
      if (seal === null) {
        console.log("the vault is not sealed: nothing to do");
        return;
      }
      const old = wrapperOf(from ?? seal.wrapper);
      if (move === "unseal") {
        const live = await running(`${root}/data`);
        if (live.size > 0) {
          throw new Error(
            `the org is running (${[...live.keys()].join(", ")}): \`liquen stop\` first — a ` +
              "process holding the key would seal what it writes next",
          );
        }
        const opened = await unseal(rows, old);
        console.log(
          `unsealed: ${opened} secret(s) kept in plaintext` +
            (knob
              ? `; deployment.vaultKey still names ${knob}, and the next start seals them again`
              : ""),
        );
        return;
      }
      if (knob === null) {
        throw new Error(
          "deployment.vaultKey names no key to move it to: `liquen vault unseal` turns " +
            "sealing off",
        );
      }
      if (knob === seal.wrapper && from === undefined) {
        console.log(`the org's key is wrapped by ${knob} already`);
        return;
      }
      await rewrap(rows, old, wrapperOf(knob));
      console.log(`rewrapped: the org's key is wrapped by ${knob}`);
    } finally {
      await rows.close();
    }
  });
}

if (import.meta.main) await run();
