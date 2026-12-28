import { assert, assertEquals } from "@std/assert";
import { foldName, namesMatch, nameWords, preferProper, properName } from "./names.ts";

Deno.test("foldName: case and accents go, whitespace collapses", () => {
  assertEquals(foldName("  Verónica   PRADO "), "veronica prado");
  assertEquals(foldName("Álvaro Muñoz"), "alvaro munoz");
  assertEquals(foldName("Ñandú"), "nandu");
});

Deno.test("nameWords: the folded words, punctuation aside; nothing from nothing", () => {
  assertEquals(nameWords("VIDAL, EDGARDO"), ["vidal", "edgardo"]);
  assertEquals(nameWords("  -- "), []);
});

Deno.test("namesMatch: every word of the query, any order, case and accents aside", () => {
  assert(namesMatch("VIDAL EDGARDO", "Edgardo Vidal"));
  assert(namesMatch("vidal", "Edgardo Vidal")); // one word is a substring, as a phone searches
  assert(namesMatch("alvaro", "Álvaro Salas"));
  assert(namesMatch("Vero", "Verónica Prado"));
  assert(!namesMatch("Verónica Paz", "Verónica Prado")); // one word missing is a miss
  assert(!namesMatch("", "anyone"));
  assert(!namesMatch("anyone", undefined));
});

Deno.test("properName: the parenthesis is somebody else; preferProper lets the name proper win", () => {
  assertEquals(properName("Isabel (Mamá De Ibañez Marcos)"), "Isabel");
  assertEquals(properName("Gabriela [familiar] (De Salas)"), "Gabriela");
  const isabel = { name: "Isabel (Mamá De Ibañez Marcos)", address: "1" };
  const marcos = { name: "Marcos Alberto Ibañez", address: "2" };
  assertEquals(preferProper("IBAÑEZ MARCOS", [isabel, marcos]), [marcos]);
  assertEquals(preferProper("Isabel", [isabel, marcos]), [isabel]);
  // nobody's proper name has it all: every hit stands, and the caller says it is ambiguous
  assertEquals(preferProper("mamá de ibañez", [isabel, marcos]), [isabel, marcos]);
  assertEquals(preferProper("Ibañez", [isabel]), [isabel]); // one hit is never narrowed
});
