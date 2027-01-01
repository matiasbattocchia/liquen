import { assertEquals, assertThrows } from "@std/assert";
import { promptSecret, type Terminal } from "./paste.ts";

/** A terminal where `typed` is typed, and all it was told. */
function typing(typed: string) {
  const bytes = [...new TextEncoder().encode(typed)];
  const said: string[] = [];
  const raw: boolean[] = [];
  const terminal: Terminal = {
    setRaw: (on) => void raw.push(on),
    readSync: (into) => {
      const next = bytes.shift();
      if (next === undefined) return null;
      into[0] = next;
      return 1;
    },
    say: (words) => void said.push(words),
    quit: () => {
      throw new Error("quit");
    },
  };
  return { terminal, said, raw, left: () => new TextDecoder().decode(new Uint8Array(bytes)) };
}

Deno.test("promptSecret: what is typed is answered and never shown, and the terminal is given back", () => {
  const { terminal, said, raw } = typing("xoxb-123\r");
  assertEquals(promptSecret("Bot token:", terminal), "xoxb-123");
  assertEquals(said, ["Bot token: (not shown) ", "\n"]);
  assertEquals(raw, [true, false]);
});

Deno.test("promptSecret: Backspace takes a character, whatever its bytes, and no other key leaves one", () => {
  assertEquals(promptSecret("", typing("clavñ\x7fe\t\x7f\x7fve!\n").terminal), "clave!");
  assertEquals(promptSecret("", typing("\x7fa\n").terminal), "a");
});

Deno.test("promptSecret: an empty line is nothing given, and so is an input that ends", () => {
  assertEquals(promptSecret("", typing("\r").terminal), "");
  assertEquals(promptSecret("", typing("").terminal), null);
  assertEquals(promptSecret("", typing("\x04").terminal), null);
});

Deno.test("promptSecret: what was pasted past the line stays for the next question", () => {
  const { terminal, left } = typing("secret\nnext\n");
  assertEquals(promptSecret("", terminal), "secret");
  assertEquals(left(), "next\n");
});

Deno.test("promptSecret: Ctrl-C ends the process with the terminal given back", () => {
  const { terminal, raw } = typing("abc\x03def\n");
  assertThrows(() => promptSecret("", terminal), Error, "quit");
  assertEquals(raw, [true, false]);
});
