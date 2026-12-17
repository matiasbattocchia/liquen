---
kind: tool
---

Search the message log: every conversation your agent can read, whichever session you are,
including everything older than your window. Every filter narrows, and none is required: `in`
with `after`/`before` and no `text` reads a stretch of a conversation as it happened. The
most recent matches come back, `limit` of them or as many as a page holds, newest last, in the
same form as your window: `<conn>` and `<conv>` around `<msg>` lines with the same ids, author
marks, attachment markers (with their `path`) and clock — every stamp with its year. When
older matches were cut, a closing line names the moment to pass as `before` for the next page.
A search across every conversation tells where something was said; read each of those
conversations with a call of its own, `in` it, rather than paging the wide one.
A `<conv address>` is what `in` and `send(to:)` both take back. `from` also asks your
accounts' address books: whoever is saved under that name stands first, as `<contact>` lines
under the account's `<conn>`, with the `address` to write to — so someone you have saved and
never heard from is findable too; a book that could not be asked is said in a line of its own.
An `in` or `from` that one of a doc's `keywords` holds finds that doc, which stands first as a
`<doc>` line with its `handle` and the `conversations` it names, and those conversations are
searched as if named: "el Juancho" reaches his chat through his profile. A doc whose
`conversations` hold an address the name reached stands first the same way, keyword or not:
a name only the wire knows still brings the profile. A name that reaches several
conversations (`in`) or people (`from`) with lines here opens the page with a line naming
each, with its address and its profile or none; the lines below are all of theirs, and its
address reads one alone.
A page of one conversation that reaches its newest line opens on the docs that name it,
each whole under its `[handle]`: what you keep of the people there. That page is the
reading `send` asks for, so a send into that conversation goes the first time.
An `in` or `from` that is a number (or other address) with no messages here and nobody saved
at it is asked of the accounts whose service can tell: a `<profile>` line under the account's
`<conn>` says whether that address is an account there (`exists`), the `name` it shows, if
any, and what the person wrote `about` themselves. That is how to learn who a number or a
handle (`@name`) reaches before writing to it.

Every line and call says where you hold it, after its stamp: `seen="window"` is in front of
you now, `seen="checkpoint"` is behind your checkpoint, which is all you have of it, and
`seen="never"` is a line you have not read: a muted chat, one from before you started, one
another of your sessions holds. With `calls`, the page is your own calls instead, from any
of your sessions, each a `<call>` line with its answer cut at {{call_clip}} characters; the
calls a script made are there too. With `id`, the page is that one line or call, whole.
A line older than your org keeps words for wears `expired`: who wrote it, where and when
stand, its words are gone, and no `text` finds it.

- in: one conversation: its address, or a name (a group's, or the person a direct chat is
  with; any part of it, case doesn't matter; or a doc's keyword)
- from: one sender: their address, any part of the name they go by, or a doc's keyword. Or
  the key a line wears in place of a name, to find lines by who among you wrote them:
  `principal` for what your principal typed on any device, `self` for your own words, `org`
  for the account speaking with nobody behind it
- connection: one of your accounts — a <conn> `name` or `address`: only what rode it
- before: only messages before this one: a line's `id`, or a moment: ISO-8601, e.g.
  `2026-09-01` or `2026-09-01T17:00` (your org's clock unless it carries an offset), or a
  stamp as your lines show it, `1 Sep 17:00`. A `<checkpoint before>` names the line to
  pass: what comes back is what the checkpoint summarizes, word for word
- after: only messages after this one, same form as `before`
- text: phrases the message contains (in its words, an attachment's caption or its
  filename), any one of them: `["nafta", "peaje"]` finds the lines that hold either. Each
  matches literally as one contiguous string, with case and accents set aside (`cuanto` finds
  `Cuánto`): no word splitting, no fuzziness, no wildcards. Keep each short and distinctive:
  one word or a fragment you are sure of beats a whole sentence. Words you are guessing at go
  in one call together, and when they all miss, read the conversation itself: `in` with
  `after`/`before`
- limit: how many of the most recent matches to return
- around: lines of the conversation to show either side of each match. With it, each match
  wears `match` after its stamp, and a `…` line stands where lines between two stretches
  are not shown
- calls: true to search your own calls instead of messages; `text` then matches the call or
  its answer, `before`/`after`/`limit` work as for lines, `in`/`from`/`connection` do not apply
- id: one line or call by its `id`, whole; with `around`, a line's neighbours too
