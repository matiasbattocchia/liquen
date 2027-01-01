/**
 * connect/paste.ts — a secret asked for at a terminal: `prompt`'s shape, and nothing of what is
 * typed or pasted is shown.
 *
 * The terminal is raw while it asks, so what its line editing did is done here: Backspace takes
 * the last character, Ctrl-C ends the process and Ctrl-D the line. It is read a byte at a time,
 * so what was pasted past the line's end stays for the next question.
 */

/** The terminal a secret is read from. */
export interface Terminal {
  setRaw(on: boolean): void;
  readSync(into: Uint8Array): number | null;
  say(words: string): void;
  /** Ends the process, as Ctrl-C does where the terminal is not raw. */
  quit(): never;
}

const own: Terminal = {
  setRaw: (on) => Deno.stdin.setRaw(on),
  readSync: (into) => Deno.stdin.readSync(into),
  say: (words) => void Deno.stderr.writeSync(new TextEncoder().encode(words)),
  quit: () => Deno.exit(130),
};

/** What was typed or pasted after `label`; null when the input ended with nothing given. */
export function promptSecret(label: string, terminal: Terminal = own): string | null {
  const decoder = new TextDecoder();
  const byte = new Uint8Array(1);
  let given = "";
  let quit = false;
  terminal.say(`${label} (not shown) `);
  terminal.setRaw(true);
  try {
    while (terminal.readSync(byte) !== null) {
      const c = decoder.decode(byte, { stream: true });
      if (c === "\r" || c === "\n") return given;
      quit = c === "\x03";
      if (quit || c === "\x04") break;
      if (c === "\x7f" || c === "\b") given = [...given].slice(0, -1).join("");
      else if (c >= " ") given += c;
    }
  } finally {
    terminal.setRaw(false);
    terminal.say("\n");
  }
  if (quit) terminal.quit();
  return given || null;
}
