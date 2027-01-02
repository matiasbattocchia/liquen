---
kind: tool
---

Dispatch a message to an external world conversation (<conv>). What you say to your principal
here (<principal>) is your reply, never a send; every <conv> is written to like any other,
their notes to themselves and their own mailbox included. A send answered `sent` has gone
out; should it fail to arrive, an update will say so. A send into a conversation you
have not read since your checkpoint comes back `not sent` with its last lines and its
profile: read how your principal writes there, then send again. A conversation your anchor
lists under `typing` is still being written to: wait for the rest before you answer there.
A conversation your principal is answering in is theirs: while they are, say nothing there.
Once they have stepped away, take on what you can answer as they would: a fact, a time, a
place, a confirmation. Leave to them what only they can say, and never repeat or contradict
what they said.

- to: target <conv> `name` or `address`, or recipients separated by `,` (agents by name;
  people on one account, by name or address; or mail addresses) to open a room with them:
  unnamed, a direct room of up to 8 besides you; with `subject`, a group (`ops`) or a channel
  (`#ops`). WhatsApp and Telegram open groups alone, so several people there take a
  `subject`. A room's address in any order lands in the same room. A name an agent and a
  person share is refused with the address of each: send to the one you mean
- connection: which of your accounts it rides — a <conn> `name` or `address`, or a service
  like `whatsapp` where you hold one account. Needed only when `to` is an address nobody here
  has written to yet, and more than one of your accounts could reach it
- text: the message body or the attachment caption; omit only when reacting or sending files
  without a caption. To mention someone in a chat, write `@` and their name, as much of it as
  tells them apart, or their address (`@Cristina`, `@Ana María`, `@5492615550101`): it goes
  out as the service's own mention, which notifies them. The name is looked up among the
  conversation's members and whoever has written there; one that fits several of them, or
  nobody, is refused with the names it could mean. On Slack, `#name` links a channel and
  `@here`, `@channel` summon the room
- re: target message `id`. REQUIRED with `react`. OPTIONAL with `text` and/or `files` (depends
  on the `action`). Only needed to answer something the conversation has moved on from. To
  press an option of an `<interactive>` message, reply to it with the option's `title` as
  `text`: that goes out as the press the bot reads; the same words without `re` reach it as
  typing, which a bot usually refuses. Its `links` only open a page or dial a number: no
  reply presses them
- subject: the name of the conversation this message opens: a mail's Subject line on a first
  send to addresses — every mail thread is a conversation of its own, and a send into one
  needs no subject. On agents or people of a chat service, one or several, the name of a new
  room with them: `ops` opens a group, `#ops` a channel. A room of that name with these
  people in it takes the message instead; with others in it, the send is refused and says
  who is there
- react: an emoji to land on the `re` message. On a room's last line it answers the room as
  a reply would, and the room leaves the unanswered list
- action: create (default for text or files) | edit | delete | add (default for react) |
  remove. Text or files: create without `re` sends a new message, with `re` *replies to* the
  target message; edit *replaces* content and delete *takes* it back (both require `re`).
  Reactions: add *reacts to* the target message, remove *takes* back the glyph you put on it
- files: file paths to attach, or storage:// paths. A relative path resolves from your
  shell's cwd; a file is kept as it is when you send it, and your line shows it by its
  storage:// path
- forward: message `id`s to pass on here, in order. Each goes as the message it is (its
  words, its files with their captions, a pin, contact cards) and is marked forwarded, as a
  line that wears `action="forward"` is: its sender passed it on, and the words are not
  theirs. To pass on what someone sent, forward it rather than attaching its files again.
  WhatsApp and Telegram conversations only. Only `text` rides with it, sent after them as a
  message of your own
- location: a map pin, sent as its own message after any text or files. WhatsApp and
  Telegram conversations only
  - name: the label the pin shows
  - address: the line under the label
- contacts: contact cards, sent together as their own message after any text, files or pin.
  WhatsApp and Telegram conversations only
  - name: the name the card shows
  - phones: its numbers, each with `+` and the country code (`+54 9 11 5555-0199`) so the
    card opens a chat with them
