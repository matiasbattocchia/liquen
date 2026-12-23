# Working in this repo

## What this repo is

The package `@liquen/liquen`: `src/`, the docs, the scaffold. An org is a folder somewhere
else — `config.yaml`, `data/`, `.env`, its own `connectors/` and `processors/` — whose
`deno.jsonc` names the package and whose tasks run it; a checkout stands in for the
registry through `"links": ["../liquen"]`. No org file lives here.

## Questions before work

When a request holds both work and questions, queue the work and answer the questions.
Start the work only once every question has been answered.

## Work in a worktree

More than one session works on this repo at a time. Do your work in a git worktree of your
own (`git worktree add`), never in the shared checkout, so your changes and commits never
mix with someone else's.

Local `main` is the trunk. Branch your worktree from it, and land your work by merging
your branch into local `main`, then pushing `main`. Never branch from `origin/main`,
never merge into it, never push a branch onto it: whatever reaches origin goes through
local `main` first, so the next session that branches from it starts from everything.

## Comments and docs state what IS

A comment earns its place by explaining something non-obvious about the code as it stands: a
wire fact, an invariant, a constraint the code cannot show for itself. Nothing else.

**No tombstones.** Never memorialize the old way, the incident that motivated a change, or
work in progress. No dates, no "used to", no "fixed", no "this replaces". The moment a change
lands, a note about what came before is talking to a reviewer who is gone; the next reader
needs the invariant, not the history. This holds in source, in tests, and in the design docs.

**The road not taken is also a tombstone.** Naming a rejected alternative is the same failure
pointed forwards — the reader has never heard of the thing being denied, so the sentence
teaches a nonexistent concept in order to negate it:

```
✗ …so there is no MU_DOOR variable and nothing to discover.
✓ The script's location is the whole of its addressing: it needs no configuration to find
  the socket, and it can only ever find its own.
```

Write the positive property. If the rejected design is genuinely worth recording, it is a
`PROJECT.md` entry, not a comment.

## Where things are written down

- `DESIGN.md` — architecture: what the system is and why it holds together. Its deferred and
  future sections (§10, §13) hold the directions not yet planned.
- `PROJECT.md` — dated entries: what landed, what an incident showed, what is still open.
  Connector minutiae and incident reports live here, never in `DESIGN.md`.
- `RENDER.md` — every tag and line the model reads, by skill, and whether the system
  instructions describe it. A change to what `render.ts` emits updates it.
- Agent-facing instructions are the templates in `src/seed/`. The package reads them from
  `src/seed/texts.ts`, a module `deno task seed` writes from the markdown: run it after an
  edit there, or `deno task check` fails. A running org holds its live
  copies under `data/system/` (`instructions/`, `tools/`, `skills/`), brought by boot and
  by `liquen update` against the manifest its store keeps: a copy the org left as a
  release had it follows the template, and one the org edited or deleted stays its own
  until `liquen update` is told otherwise. So a template edit reaches an org when it runs
  the code that holds it — a release, or a linked checkout at its next boot; `diff -q`
  shows the copies an org made its own.

## Configuration

Knobs live in the catalog (`src/config.ts`) or as named constants in source. An org's
values are rows of its store, the one source every process reads, on each use.
`config.yaml` is applied to the store at start and by `liquen reload`, three-way: an edit
to the file lands, a command's write survives, and a key both changed is a conflict the
store wins and the apply says. `liquen agent`, `liquen connect` and the connectors write
any key. No command writes the file. The environment carries only secrets. An unknown key
or section in an org's `config.yaml` is a boot error, so the catalog and every org's
`config.yaml` change together.

## One path, no side doors

Never add a gateless fast lane beside a unified gated path — reads included. If a capability
exists for the model, a script reaching the same capability goes through the same permission
table, the same gate, and the same execution branch.

## Dependencies

`lock.json` is the record of what a release runs on (DESIGN §9): `deno.json` pins each
dependency exactly, the record names all they bring, and every org runs those. It is frozen, so
a run in the checkout, `deno check src` and CI fail when an import or a pin asks for something
it lacks. `deno task deps` moves it: each pin to the newest version it is compatible with
(`--latest` crosses majors), and what they bring with them. Run it after adding or dropping an
import too, read the diff, and run the suite. The schema of Google's Interactions API is the
version of `@google/genai`, so a move of that one is read against its release notes.

An entry point an org runs as a command is a front in `src/commands/`, and `deno.json` exports
that; the module behind it exports `run`. A process liquen starts by URL gets its arguments
from `moduleArgs` (`src/versions.ts`).

## Releasing

A release is a version tag: bump `version` in `deno.json`, commit, tag `v<version>`, push
the tag. The publish workflow refuses a tag that does not match the file, so a stale version
fails before anything is uploaded. Pushes to `main` publish nothing.
