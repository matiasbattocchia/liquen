import { assertEquals } from "@std/assert";
import { withMarkers } from "./entities.ts";

Deno.test("entities: a text's spans read as common markdown, blanks outside the markers", () => {
  assertEquals(
    withMarkers("hola mundo cruel", [
      { type: "bold", offset: 5, length: 6 }, // "mundo " with its trailing blank
      { type: "italic", offset: 11, length: 5 },
    ]),
    "hola **mundo** *cruel*",
  );
  assertEquals(
    withMarkers("ver la doc", [{ type: "link", offset: 7, length: 3, url: "https://x.test/d" }]),
    "ver la [doc](https://x.test/d)",
  );
  // offsets count UTF-16 units
  assertEquals(withMarkers("😀 ya", [{ type: "bold", offset: 3, length: 2 }]), "😀 **ya**");
});

Deno.test("entities: nested spans close inside out, and code keeps its markers as content", () => {
  assertEquals(
    withMarkers("muy importante", [
      { type: "bold", offset: 0, length: 14 },
      { type: "italic", offset: 4, length: 10 },
    ]),
    "**muy *importante***",
  );
  assertEquals(
    withMarkers("corré git status ya", [
      { type: "code", offset: 6, length: 10 },
      { type: "bold", offset: 6, length: 3 },
    ]),
    "corré `git status` ya",
  );
  assertEquals(
    withMarkers("x = 1", [{ type: "pre", offset: 0, length: 5, language: "py" }]),
    "```py\nx = 1\n```",
  );
});

Deno.test("entities: a span with no marker of its own leaves its words as they are", () => {
  assertEquals(
    withMarkers("hola @solruiz", [
      { type: "mention", offset: 5, length: 8 },
      { type: "underline", offset: 0, length: 4 },
    ]),
    "hola @solruiz",
  );
});
