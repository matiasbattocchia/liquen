import { assertEquals, assertRejects } from "@std/assert";
import type { CredentialRow } from "../../store/credentials.ts";
import { connectTelegramApp } from "./connect.ts";

Deno.test("telegram connect: the application is its id and hash, both or nothing", async () => {
  const vault: CredentialRow[] = [];
  const creds = {
    put: (row: CredentialRow) => {
      vault.push(row);
      return Promise.resolve();
    },
  };
  await connectTelegramApp({ apiId: "12345", apiHash: "0123abcd" }, creds);
  assertEquals(vault, [{ key: "telegram:app", value: { api_id: "12345", api_hash: "0123abcd" } }]);
  await assertRejects(() => connectTelegramApp({ apiId: "abc", apiHash: "x" }, creds));
  await assertRejects(() => connectTelegramApp({ apiId: "12345", apiHash: "" }, creds));
  assertEquals(vault.length, 1);
});
