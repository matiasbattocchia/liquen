import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  describeArtifactCard,
  describeCall,
  describeSendCard,
  landings,
  nameResolver,
} from "./describe.ts";
import { words } from "./i18n.ts";
import type { Event, SendPreview } from "./types.ts";

Deno.test("describeCall: one string argument prints bare — the argument IS the call", () => {
  assertEquals(
    describeCall({ name: "bash", input: { command: "git status" } }),
    "bash(git status)",
  );
  assertEquals(describeCall({ name: "aread", input: { path: "/etc/hosts" } }), "aread(/etc/hosts)");
  // …and no tool name appears in that rule: it is the shape of the call that decides
  assertEquals(
    describeCall({ name: "search", input: { in: "wa:x", text: "factura" } }),
    "search(in: wa:x, text: factura)",
  );
});

Deno.test("describeCall: empty arguments are not shown — a call reads as what it does", () => {
  assertEquals(
    describeCall({ name: "search", input: { in: "wa:x", text: "", files: [] } }),
    "search(wa:x)",
  );
});

Deno.test("describeCall: a pin reads by its label, or by its degrees when it has none", () => {
  assertEquals(
    describeCall({
      name: "send",
      input: { to: "wa:x", location: { latitude: -32.9, longitude: -68.8, name: "Consultorio" } },
    }),
    "send(to: wa:x, location: Consultorio)",
  );
  assertEquals(
    describeCall({
      name: "send",
      input: { to: "wa:x", location: { latitude: -32.9, longitude: -68.8 } },
    }),
    "send(to: wa:x, location: -32.9, -68.8)",
  );
});

Deno.test("describeCall: contact cards read by the names they show", () => {
  assertEquals(
    describeCall({
      name: "send",
      input: {
        to: "wa:x",
        contacts: [
          { name: "Carlos", phones: ["+54 9 261 555-0101"] },
          { name: "Ana", phones: ["+54 9 261 555-0102"] },
        ],
      },
    }),
    "send(to: wa:x, contacts: Carlos, Ana)",
  );
});

Deno.test("describeCall: send names the account it rides when the call does", () => {
  assertEquals(
    describeCall({ name: "send", input: { to: "wa:x", connection: "whatsapp", text: "hola" } }),
    "send(to: wa:x, connection: whatsapp, text: hola)",
  );
});

Deno.test("describeCall: send says WHO — the name, with the address as the fallback", () => {
  const call = { name: "send", input: { to: "5492605550107", text: "ya salgo" } };
  const vivian = (a: string) => a === "5492605550107" ? { name: "Vivian", address: a } : undefined;
  assertEquals(
    describeCall(call, { resolve: (a) => vivian(a) }),
    "send(to: Vivian, text: ya salgo)",
  );
  // the CARD names the address too: approving is choosing a person, and a name alone
  // cannot tell two of them apart
  assertEquals(
    describeCall(call, { resolve: (a) => vivian(a), full: true }),
    "send(to: Vivian (5492605550107), text: ya salgo)",
  );
  assertEquals(describeCall(call), "send(to: 5492605550107, text: ya salgo)");
});

Deno.test("describeCall: contact says WHO is being saved — `who` is an address too", () => {
  const call = { name: "contact", input: { who: "5492605550107", name: "Vivian Costa" } };
  const vivian = (a: string) => a === "5492605550107" ? { name: "vivi 🌸", address: a } : undefined;
  assertEquals(
    describeCall(call, { resolve: (a) => vivian(a) }),
    "contact(who: vivi 🌸, name: Vivian Costa)",
  );
  assertEquals(
    describeCall(call, { resolve: (a) => vivian(a), full: true }),
    "contact(who: vivi 🌸 (5492605550107), name: Vivian Costa)",
  );
});

Deno.test("describeCall: search says WHERE and WHO — `in`/`from` are addresses too", () => {
  const names: Record<string, string> = {
    "120363000000000481@g.us": "Sprinters Friends",
    "5492605550107": "Vivian Torres",
  };
  const resolve = (a: string) => names[a] ? { name: names[a], address: a } : undefined;
  assertEquals(
    describeCall({ name: "search", input: { in: "120363000000000481@g.us", text: "Catamarca" } }, {
      resolve,
    }),
    "search(in: Sprinters Friends, text: Catamarca)",
  );
  // the bare form resolves too — one addressed argument still IS the call
  assertEquals(
    describeCall({ name: "search", input: { in: "5492605550107" } }, { resolve }),
    "search(Vivian Torres)",
  );
  // these keys take a name as readily as an address, and a name resolves to nothing
  assertEquals(
    describeCall({ name: "search", input: { from: "matias", text: "hotel" } }, { resolve }),
    "search(from: matias, text: hotel)",
  );
  // an unaddressed argument is prose, never a lookup
  assertEquals(
    describeCall({ name: "search", input: { text: "5492605550107" } }, { resolve }),
    "search(5492605550107)",
  );
});

Deno.test("describeCall: the line form bounds an argument, the card form keeps all of it", () => {
  const text = "x".repeat(200);
  const call = { name: "send", input: { to: "wa:x", text } };
  const line = describeCall(call);
  assertEquals(line.length <= 120, true);
  assertEquals(line.includes("…"), true);
  // approving is judging what will actually be said, so the card is not allowed to elide it
  assertEquals(describeCall(call, { full: true }), `send(to: wa:x, text: ${text})`);
});

Deno.test("describeCall: a tool may bring its own rendering (ExecTool.describe, §9)", () => {
  const tools = { deploy: (input: unknown) => `→ ${(input as { env: string }).env}` };
  assertEquals(
    describeCall({ name: "deploy", input: { env: "prod", sha: "abc" } }, { tools }),
    "deploy(→ prod)",
  );
});

Deno.test("describeCall: the line cut never splits a character", () => {
  const line = describeCall({
    name: "bash",
    input: { command: "é".repeat(10) + "😀".repeat(80) },
  });
  assertEquals(line.endsWith("…)"), true);
  assertEquals(line.isWellFormed(), true);
});

Deno.test("nameResolver: an address gains the name it goes by, and a name stands as written", async () => {
  const chat = (address: string, name: string, kind = "direct"): Event => ({
    id: `01-${address}`,
    ts: "2026-09-15T15:20:12.000Z",
    type: "message",
    envelope: {
      service: "whatsapp",
      connection_address: "5492615550118",
      conversation: { address, kind, name },
      sender: { address, name },
    },
    parts: [{ type: "text", kind: "text", text: "hola" }],
  } as unknown as Event);

  const rows = [chat("5492615550105", "Verónica Prado"), chat("5492615550112", "Verónica Luna")];
  const read = (q: { conversation?: string }) =>
    Promise.resolve(rows.filter((r) => r.envelope.conversation.address === q.conversation));

  const byAddress = await nameResolver(read as never, [
    { name: "send", input: { to: "5492615550105" } },
  ]);
  assertEquals(byAddress("5492615550105"), {
    name: "Verónica Prado",
    address: "5492615550105",
    kind: "direct",
  });

  // who a NAME means is the call's to settle: nothing here answers for it
  const byName = await nameResolver(read as never, [
    { name: "send", input: { to: "Verónica Prado" } },
  ]);
  assertEquals(byName("Verónica Prado"), undefined);

  // an address nobody knows stands as written
  const stranger = await nameResolver(read as never, [
    { name: "send", input: { to: "5491155550122" } },
  ]);
  assertEquals(stranger("5491155550122"), undefined);
});

Deno.test("nameResolver: the newest name speaks, not the first one the log kept", async () => {
  const at = (id: string, name: string): Event => ({
    id,
    ts: "2026-11-16T21:37:13.000Z",
    type: "message",
    envelope: {
      service: "whatsapp",
      connection_address: "5491155550135",
      conversation: { address: "5492615550159", kind: "direct", name },
      sender: { address: "5492615550159", name },
    },
    parts: [{ type: "text", kind: "text", text: "hola" }],
  } as unknown as Event);
  // read() hands rows oldest first; the push name was "." before it was a name
  const rows = [at("01-a", "."), at("01-b", "Gasti Ramos")];
  const resolve = await nameResolver(() => Promise.resolve(rows) as never, [
    { name: "send", input: { to: "5492615550159" } },
  ]);
  assertEquals(resolve("5492615550159")?.name, "Gasti Ramos");
});

Deno.test("describeSendCard: rows a person judges — where, what it answers, what it says", () => {
  const labels = {
    conversation: "Conversación",
    account: "Cuenta",
    agent: "agente",
    last: "Último mensaje",
    message: "Mensaje",
    toEdit: "Mensaje a editar",
    toDelete: "Mensaje a borrar",
    subject: "Asunto",
    react: "Reacción",
    unreact: "Quitar reacción",
    reply: "Respuesta",
    newText: "Texto nuevo",
    files: "Adjuntos",
    location: "Ubicación",
    contacts: "Contactos",
    forward: "Reenviar",
    carried: {
      image: "imagen",
      audio: "audio",
      video: "video",
      document: "documento",
      sticker: "sticker",
      story: "historia",
      file: "archivo",
      location: "ubicación",
      contact: "contacto",
    },
  };
  assertEquals(
    describeSendCard({
      conversation: { name: "Carlos Mendieta", address: "5492615550101" },
      last: { from: "Carlos", text: "Hola, ¿tienen turno esta semana?", at: "23 Sep 16:42" },
      text: "Hola Carlos!\n\nLa doctora atiende **lunes y miércoles**.",
      // each file by what it is and its name; a photo kept under its hash has none
      files: [
        { kind: "image" },
        { kind: "image", name: "consultorio.jpg" },
        { kind: "document", name: "horarios.pdf" },
      ],
      location: "Dra. Soledad Acosta",
    }, labels),
    "**Conversación**: Carlos Mendieta (5492615550101)\n\n" +
      "**Último mensaje** (Carlos, 23 Sep 16:42):\nHola, ¿tienen turno esta semana?\n\n" +
      "**Adjuntos**:\n[imagen]\n[imagen] consultorio.jpg\n[documento] horarios.pdf\n\n" +
      // the reply keeps its rows: the judgment is over them as they will arrive
      "**Respuesta**:\nHola Carlos!\n\nLa doctora atiende **lunes y miércoles**.\n\n" +
      "**Ubicación**: Dra. Soledad Acosta",
  );
  // nothing known but the address, and nothing but text: the card says only that
  assertEquals(
    describeSendCard(
      { conversation: { address: "5491100000000" }, text: "hola" },
      labels,
    ),
    "**Conversación**: 5491100000000\n\n**Respuesta**:\nhola",
  );
  // the account it goes through, where the ask names one: the agent has more than one
  assertEquals(
    describeSendCard(
      { conversation: { address: "5491100000000" }, text: "hola" },
      labels,
      "Sole (5491100000001) · whatsapp",
    ),
    "**Conversación**: 5491100000000\n\n**Cuenta**: Sole (5491100000001) · whatsapp\n\n" +
      "**Respuesta**:\nhola",
  );
  // a first contact: the name its wire shows heads the row like any other; with none
  // shown, the number stands alone
  const first = (profile: { exists: boolean; name?: string; about?: string }) =>
    describeSendCard(
      {
        conversation: { address: "5492615550103" },
        text: "hola",
        profile: { service: "whatsapp", ...profile },
      },
      labels,
    );
  assertEquals(
    first({ exists: true, name: "Clinica Andina" }),
    "**Conversación**: Clinica Andina (5492615550103)\n\n**Respuesta**:\nhola",
  );
  assertEquals(first({ exists: true }), "**Conversación**: 5492615550103\n\n**Respuesta**:\nhola");
  // what they wrote about themselves there stands under their name
  assertEquals(
    first({ exists: true, name: "Sol Ruiz", about: "Arquitecta. Obras en Mendoza." }),
    "**Conversación**: Sol Ruiz (5492615550103)\n_Arquitecta. Obras en Mendoza._\n\n" +
      "**Respuesta**:\nhola",
  );
  // contact cards: whose numbers go out, and which, counted beside the rest
  assertEquals(
    describeSendCard(
      {
        conversation: { address: "5491100000000" },
        contacts: ["Carlos (+54 9 261 555-0101)", "Ana (+54 9 261 555-0102, 5550120)"],
      },
      labels,
    ),
    "**Conversación**: 5491100000000\n\n" +
      "**Contactos**: Carlos (+54 9 261 555-0101), Ana (+54 9 261 555-0102, 5550120)",
  );
  // a room of agents: each reads as one, whoever else wears its name
  assertEquals(
    describeSendCard(
      { conversation: { address: "mind@ana,mind@bo", agents: ["Bo Ruiz"] }, text: "hola" },
      labels,
    ),
    "**Conversación**: Bo Ruiz (agente)\n\n**Respuesta**:\nhola",
  );
  // a room the send opens has no address: it is who is in it
  assertEquals(
    describeSendCard(
      {
        conversation: { name: "Bo Ruiz (5491100000001), Ana", address: "", kind: "direct" },
        text: "hola",
      },
      labels,
    ),
    "**Conversación**: Bo Ruiz (5491100000001), Ana\n\n**Respuesta**:\nhola",
  );
  // a mail opening a thread: the subject is a row of its own, above the words
  assertEquals(
    describeSendCard(
      {
        conversation: { address: "ana@x.com" },
        subject: "Factura 42",
        text: "Hola Ana",
        files: [{ kind: "document", name: "factura-42.pdf" }],
      },
      labels,
    ),
    "**Conversación**: ana@x.com\n\n**Asunto**: Factura 42\n\n" +
      "**Adjuntos**:\n[documento] factura-42.pdf\n\n**Respuesta**:\nHola Ana",
  );
  // a reaction in a group: the glyph is a row under the line it lands on, and the group
  // goes by its name — its address is the platform's key and tells the approver nothing
  assertEquals(
    describeSendCard(
      {
        conversation: {
          name: "✨Somos una gran familia✨",
          address: "5492615550119-1476670948@g.us",
          kind: "group",
        },
        last: { text: "Eeee yo quiero el de los mosquitos 🤪🤭", at: "30 Sep 16:46" },
        react: "🤣",
      },
      labels,
    ),
    "**Conversación**: ✨Somos una gran familia✨\n\n" +
      "**Último mensaje** (30 Sep 16:46):\nEeee yo quiero el de los mosquitos 🤪🤭\n\n" +
      "**Reacción**: 🤣",
  );
  // a send that names its line says what it does to that line: a reply answers the line
  // named, an unreact takes the glyph off it, an edit rewrites it, a delete takes it back
  const ana = { name: "Ana", address: "5492615550102", kind: "direct" as const };
  const named = { text: "Muchas gracias", at: "21 Oct 9:00" };
  assertEquals(
    describeSendCard(
      { conversation: ana, last: named, re: true, text: "de nada!" },
      labels,
    ),
    "**Conversación**: Ana (5492615550102)\n\n**Mensaje** (21 Oct 9:00):\nMuchas gracias\n\n" +
      "**Respuesta**:\nde nada!",
  );
  assertEquals(
    describeSendCard(
      { conversation: ana, last: named, re: true, action: "remove", react: "👍" },
      labels,
    ),
    "**Conversación**: Ana (5492615550102)\n\n**Mensaje** (21 Oct 9:00):\nMuchas gracias\n\n" +
      "**Quitar reacción**: 👍",
  );
  assertEquals(
    describeSendCard(
      { conversation: ana, last: named, re: true, action: "edit", text: "Mil gracias" },
      labels,
    ),
    "**Conversación**: Ana (5492615550102)\n\n**Mensaje a editar** (21 Oct 9:00):\nMuchas gracias\n\n" +
      "**Texto nuevo**:\nMil gracias",
  );
  assertEquals(
    describeSendCard(
      { conversation: ana, last: named, re: true, action: "delete" },
      labels,
    ),
    "**Conversación**: Ana (5492615550102)\n\n**Mensaje a borrar** (21 Oct 9:00):\nMuchas gracias",
  );
  // a forward: each message it copies as its line reads, who wrote it and when, above the
  // words that ride after them
  assertEquals(
    describeSendCard(
      {
        conversation: { name: "José Quinteros", address: "5492615550169", kind: "direct" },
        last: { text: "Gracias Matias.", at: "19 Nov 12:14" },
        forward: [
          { from: "Carlos Varela", text: "", carries: ["image"], at: "12 Nov 9:17" },
          { from: "Carlos Varela", text: "el de ATM", carries: ["image"], at: "12 Nov 9:22" },
          { text: "San Lorenzo 440", at: "12 Nov 9:30" },
        ],
        text: "Ahí van los padrones",
      },
      labels,
    ),
    "**Conversación**: José Quinteros (5492615550169)\n\n" +
      "**Último mensaje** (19 Nov 12:14):\nGracias Matias.\n\n" +
      "**Reenviar**:\n[imagen] (Carlos Varela, 12 Nov 9:17)\n" +
      "[imagen] el de ATM (Carlos Varela, 12 Nov 9:22)\nSan Lorenzo 440 (12 Nov 9:30)\n\n" +
      "**Respuesta**:\nAhí van los padrones",
  );
  // a line that is not words says what it carried, ahead of whatever words it has
  const answering = (last: SendPreview["last"]) =>
    describeSendCard(
      { conversation: { address: "5491100000000" }, last, text: "qué lindo!" },
      labels,
    );
  assertEquals(
    answering({ text: "", carries: ["image"], at: "1 Oct 10:02" }),
    "**Conversación**: 5491100000000\n\n**Último mensaje** (1 Oct 10:02):\n[imagen]\n\n" +
      "**Respuesta**:\nqué lindo!",
  );
  assertStringIncludes(
    answering({ text: "¿el lunes?", carries: ["audio"], at: "1 Oct 10:02" }),
    "\n[audio] ¿el lunes?\n",
  );
  assertStringIncludes(
    answering({ text: "", carries: ["story_reply", "location"], at: "1 Oct 10:02" }),
    "\n[historia] [ubicación]\n",
  );
  assertStringIncludes(
    answering({ text: "Carlos", carries: ["contacts"], at: "1 Oct 10:02" }),
    "\n[contacto] Carlos\n",
  );
});

Deno.test("describe: a publish's list of conversations reads by name, and the card's by name and number", async () => {
  const rows = [
    {
      envelope: {
        conversation: { address: "5491100000001", kind: "direct" },
        sender: { address: "5491100000001", name: "Ana" },
      },
    },
    { envelope: { conversation: { address: "1203@g.us", kind: "group", name: "Ops" } } },
  ] as unknown as Event[];
  const read = (q: { conversation?: string }) =>
    Promise.resolve(rows.filter((r) => r.envelope.conversation.address === q.conversation));
  const call = { name: "publish", input: { path: "app", with: ["5491100000001", "1203@g.us"] } };
  const resolve = await nameResolver(read as never, [call]);
  assertEquals(describeCall(call, { resolve }), "publish(path: app, with: Ana, Ops)");
  assertEquals(
    describeCall(call, { resolve, full: true }),
    "publish(path: app, with: Ana (5491100000001), Ops)",
  );
  assertEquals(landings(call, resolve), ["Ana (5491100000001)", "Ops"]);
});

Deno.test("describeArtifactCard: who it is for, what it shows and what its server reaches, in the surface's tongue", () => {
  const card = describeArtifactCard({
    title: "Buscador",
    kind: "app",
    link: "https://acme.example.com/artifacts/buscador",
    folder: "lucas/buscador",
    again: true,
    files: 9,
    bytes: 312 * 1024,
    server: { hosts: ["api.voyageai.com"], native: true, bubbled: false },
    with: [
      { name: "Lucas", address: "5492615550100", kind: "direct" },
      { name: "Ops", address: "1203@g.us", kind: "group" },
      { name: "Matías", address: "5491155550130", kind: "principal" },
    ],
    until: "2026-12-20",
  }, words("es").artifact);
  assertEquals(
    card,
    '**Artefacto**: "Buscador" · app (publicado de nuevo)\n' +
      "**Enlace**: https://acme.example.com/artifacts/buscador\n" +
      "**Carpeta**: lucas/buscador\n" +
      "**Para**: Lucas (5492615550100), Ops, Matías (5491155550130, principal)\n" +
      "**Muestra**: 9 archivos, 312 KB\n" +
      "**Servidor**: server.ts · llega a api.voyageai.com · código nativo, con el alcance de la " +
      "organización: ningún sandbox lo contiene\n" +
      "**Hasta**: 2026-12-20",
  );
  const page = describeArtifactCard({
    title: "Plan",
    kind: "page",
    link: "https://acme.example.com/artifacts/plan",
    folder: "plan",
    again: false,
    files: 1,
    bytes: 900,
    with: [{ name: "Ana", address: "5491100000001", kind: "direct" }],
    until: "2026-12-20",
  }, words("en").artifact);
  assertStringIncludes(page, '**Artifact**: "Plan" · page\n');
  assertStringIncludes(page, "**Shows**: 1 file, 900 B\n");
  assertEquals(page.includes("Server"), false);
});
