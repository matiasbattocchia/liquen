---
name: install-liquen
description: Install and configure liquen — an org-level agent harness where each person (principal) gets an agent acting for them over a shared event log. Follow this when a developer asks to install, set up, or customize mu.
---

# Install liquen

You are a coding agent installing liquen for a developer. Every step is idempotent and
non-destructive — re-running this skill is safe. Mechanical steps are exact commands;
judgment steps are marked **interview** — ask the developer, don't guess.

## 1. Create the org

Requires Deno ≥ 2 (`deno --version`; install via https://deno.com if missing).

```sh
deno run -A jsr:@liquen/liquen/init <org> && cd <org>   # the folder's name is the org's
deno task agent <username>                              # the developer's agent, on the roster
```

The org is a folder: `config.yaml` declares it, `data/` fills at first boot, `.env`
carries secrets, and `deno.jsonc` names the package every task runs. `deno install -g -A
-n liquen jsr:@liquen/liquen/liquen` puts `liquen` on the PATH: `liquen <task>` is
`deno task <task>` from anywhere inside the org, and every message below names it that way.

## 2. Credentials

One of, in the developer's preference order:

- `.env` with `ANTHROPIC_API_KEY=sk-ant-…` (a Console API key), or
- `ant auth login` (Anthropic platform OAuth) — then make sure NO `ANTHROPIC_API_KEY`
  line exists in `.env`, not even empty (blank ≠ absent; it shadows the OAuth chain).

Claude-Code/claude.ai subscription logins do NOT work for the API — only the two above.

An agent's `provider` says who answers it, and `model` is that provider's own name for one:

| `provider` | `model` | key in `.env` |
| --- | --- | --- |
| `anthropic` (the default) | `claude-*` | `ANTHROPIC_API_KEY` |
| `google` | `gemini-*` | `GEMINI_API_KEY` |
| `openai` | `gpt-*`, `o*` | `OPENAI_API_KEY` |
| `architect` | the exchange's own names | `ARCHITECT_API_KEY` |
| `openrouter` | `<maker>/<model>` | `OPENROUTER_API_KEY` |

With the decision model on, `decision.model` must be one of that provider's too: it judges on
the agent's own.

Or keep the key in the vault, where it wins over the environment and is read at every call
(no restart): `liquen connect ai <provider> [--agent <id>]`, pasted or piped. With
`--agent` it is that agent's own, spent before the org's.

## 3. First run

```sh
deno task repl      # talk to the agent; /quit to exit
```

The first run seeds `./data/` from the package's templates: the log, the agent's home
and its docs.

## 4. Customization — **interview**

The templates ship with the package; the live copies under `./data/` are this
deployment's. Edit the live copies; boot never overwrites. Ask the developer, then edit:

- **`org/instruction/org.md`** — org name, what it does, tone on its behalf, boundaries.
- **`agent/<id>/instruction/identity.md`** — who the principal is, how they write, what
  the agent may do autonomously vs. must ask about first.
- Optionally `harness/instruction/principal.md` — the machine contract; edit only if the
  org wants different channel/memory/conduct rules.

Every knob is in the catalog `config.yaml` at the project root lays out: the model,
effort, per-agent `compactAt`/`keepRecent`, and the gate policy (default: only `send` is
gated). A key set there is applied at boot and by `liquen reload`; one agent's setting is
`liquen agent <name> --<setting> <value>`, and `liquen config` prints what the org runs on. The org is
where you run liquen; `--dir <path>` names it from anywhere else.

## 5. Hand off

Show the developer: how to talk to their agent (`deno task repl`), where its memories
land (`./data/docs/agent/<id>/memory/`), and that the package's `DESIGN.md` +
`PROJECT.md` are the architecture and roadmap if they want to go deeper.
