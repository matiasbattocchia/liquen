import { assert, assertEquals, assertRejects } from "@std/assert";
import { offThisMachine, ofThisMachine, Refused } from "./machine.ts";

Deno.test("ofThisMachine: loopback, the unspecified address and the interfaces' own", () => {
  const own = ["192.168.1.40", "fe80::1%wlan0"];
  for (const a of ["127.0.0.1", "127.9.9.9", "0.0.0.0", "::1", "::", "[::1]", "::ffff:127.0.0.1"]) {
    assert(ofThisMachine(a, own), a);
  }
  assert(ofThisMachine("192.168.1.40", own));
  assert(ofThisMachine("fe80::1", own));
  for (const a of ["192.168.1.41", "93.184.215.14", "2606:4700::1", "128.0.0.1"]) {
    assert(!ofThisMachine(a, own), a);
  }
});

Deno.test("offThisMachine: a name or an address of this machine is refused, any other dialed", async () => {
  for (const host of ["localhost", "127.0.0.2", "[::1]", "::ffff:127.0.0.1"]) {
    await assertRejects(() => offThisMachine(host), Refused, "is this machine");
  }
  const [mine] = Deno.networkInterfaces().filter((i) => i.family === "IPv4");
  if (mine) await assertRejects(() => offThisMachine(mine.address), Refused);
  assertEquals(await offThisMachine("93.184.215.14"), "93.184.215.14");
  // a name that resolves to nothing is no refusal: it is dialed as named, and fails there
  assertEquals(await offThisMachine("nowhere.invalid"), "nowhere.invalid");
});
