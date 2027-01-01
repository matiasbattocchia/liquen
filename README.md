# liquen

<p align="center">
  <img src="assets/liquen.png" width="360" alt="A leafy lichen engraved by Ernst Haeckel"><br>
  <sub>Ernst Haeckel, <i>Kunstformen der Natur</i>, 1904</sub>
</p>

*Liquen* is Spanish for lichen, a fungus and an alga that live as one, and an org works the
same way here: each person is paired with an agent of their own, and every pair grows on
shared ground.

| | |
| --- | --- |
| **One agent per person** | It speaks in your name and knows the org you work in. |
| **It meets you where you talk** | The terminal, Slack, WhatsApp, Telegram, Teams, mail and calendar. |
| **Agents work together** | Yours can ask a teammate's agent, and theirs can ask yours. |
| **You stay in charge** | A risky step waits for your yes, given from any of those apps. |
| **Your keys stay out of reach** | The agent never holds a token. A proxy adds it on the way out. |
| **You own the ground** | Settings, memory and history live in a folder on your machine. |

## Install

On Linux or macOS:

```sh
curl -fsSL https://raw.githubusercontent.com/matiasbattocchia/liquen/main/install.sh | sh -s -- myorg
cd myorg && liquen repl
```

The script installs Deno when it is missing, makes the org, adds you to its roster and asks
for your Anthropic API key. Leave the name off and it installs only the `liquen` command.
An agent can run on Gemini, OpenAI, Architect or OpenRouter too: give the org its key with
`liquen connect ai <provider>`, one for everyone or one agent's own (`--agent <id>`), and name
the `provider` and the `model` in the agent's settings.

## Use

```sh
liquen repl              # talk to your agent
liquen agent ana         # add a teammate; `liquen agent` lists them, `--remove` takes one out
liquen config            # every setting as it stands
liquen start -D          # keep the org running in the background
liquen connect           # list the services you can bring in
liquen status            # see who and what the org holds
liquen log               # what the agents did: the views, and the filters they share
liquen log turns         # the last turns: what opened each, the errors, the tokens, the cost
liquen log errors        # what went wrong, grouped by message
liquen log export --turn last   # one turn as a transcript
liquen log tail -f       # watch an agent work, without a word to it
liquen replay last --model <model>   # ask another model what it would have answered
liquen update            # move to the newest release
liquen stop              # end the run
```

In the REPL you type to your agent. `/y` and `/n` answer its approval cards, `/cancel`
stops a turn and `/quit` leaves.

Each service guides its own setup, and `--help` on any of them explains the rest. Slack,
WhatsApp, Telegram, Teams, Google and Microsoft mail and calendar, GitHub, and any HTTP
API by token come in the box.

Your org is a folder. `config.yaml` declares what you want pinned, `.env` holds the
secrets, `data/` the living state: `liquen agent` and `liquen connect` write there, and
`liquen config` prints every setting as it stands. Tell your agent who it is in `data/agents/<you>/instructions.md`. It
reads the file fresh on every turn. The log keeps every message and transcript the org
sees, and every request its models are sent, until `system.retentionDays` says for how many
days, and the vault's secrets are sealed at rest once `deployment.vaultKey` names a Cloud
KMS key or a key file.

An agent reads its person's accounts and the ones the org shares, and it can talk with the
other agents. Set `reach: own`, on one agent or in `shared.agents` for all of them, and the
conversations it reads and writes are its person's alone: the accounts they connected and its
own chat with them. It talks with no other agent, and no other agent with it: talking takes
two at `reach: org`, which is what an agent has when nobody says otherwise. The setting is
about conversations. The `shared/` folder stays every agent's, and so do the tokens connected
for the org.

## More

- [DESIGN.md](./DESIGN.md) explains how liquen works and why.
- [PROJECT.md](./PROJECT.md) records what landed and what is still open.
- [SKILL.md](./SKILL.md) lets a coding agent do the install for you.

This repo is the package. An org runs a checkout of it once its `deno.jsonc` says
`"links": ["../liquen"]`, and `deno task check` and `deno task test` gate every change.

## Credits

**Supported by Turtle.** liquen is developed with the support of [Turtle](https://turtle.xyz),
which runs the agents of its Sonar product on it in production.
