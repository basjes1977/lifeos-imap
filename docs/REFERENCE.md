# Reference

Everything `imap.ts` accepts and prints. For the pitch and the quick start, see the [README](../README.md).

```
bun LIFEOS/TOOLS/Imap/imap.ts [--account <name>] <command> ...
```

- [Account file](#account-file)
- [Message ids and folders](#message-ids-and-folders)
- [Commands](#commands)
- [Query language](#query-language)
- [Sending](#sending)
- [Environment variables](#environment-variables)

## Account file

One mailbox per file: `~/.claude/LIFEOS/USER/CONFIG/CREDENTIALS/imap/<name>.json`, mode `0600`, in a directory of mode
`0700`. A file that group or world can read is refused.

```json
{
  "user": "me@example.org",
  "imap": { "host": "mail.example.org", "port": 993, "secure": true },
  "smtp": { "host": "mail.example.org", "port": 465, "secure": true },
  "from": "Me <me@example.org>",
  "copyTo": "me@example.org",
  "password": { "env": "IMAP_PASSWORD" }
}
```

| Field | Meaning |
|---|---|
| `user` | Login name, usually the address. |
| `imap` | Host, port and `secure`. Port 993 with `"secure": true` is implicit TLS. Port 143 with `"secure": false` uses STARTTLS and requires it: a server that does not offer the upgrade is refused, so the login never crosses the wire in cleartext. |
| `smtp` | Optional. Without it every send refuses. Port 465 is implicit TLS; 587 with `"secure": false` uses STARTTLS and requires it. |
| `from` | Defaults to `user`. |
| `copyTo` | Where the standing copy of every send goes. Defaults to `LIFEOS_EMAIL_COPY_TO`, then `user`. |
| `password` | A *source*, never a value. A literal string is refused. |

TLS is always required and certificates are always verified. There is no switch to turn either off.

**Which account:** `--account <name>`, else `$LIFEOS_IMAP_ACCOUNT`, else the only `*.json` in the directory. With
several files and no choice, the tool refuses and lists them.

### Password sources

| Source | How it is read |
|---|---|
| `{"env": "VAR"}` | The environment variable `VAR`. When the process does not have it, the line `VAR=` in the LifeOS secrets file `~/.claude/.env` (or `$LIFEOS_ENV_FILE`), which must be mode `0600`. Set it with `bun LIFEOS/TOOLS/Secrets.ts set VAR` and pipe the value in. |
| `{"file": "/abs/path"}` | A file that must be mode `0600`. |
| `{"warden": {"item": "...", "username": "..."}}` | A password manager reached through a [warden-mcp](https://github.com/icoretech/warden-mcp) server (Bitwarden or Vaultwarden behind MCP). Optional; see below. |

The password is held in memory for one run and never printed. A failed lookup is reported without the value.

<details>
<summary>The <code>warden</code> source in detail</summary>

- Endpoint `WARDEN_MCP_URL`. Set it to your server's MCP endpoint; the built-in default is
  `http://127.0.0.1:3018/sse`, which is not warden-mcp's own default port. The URL must be `https`, or `http` to
  localhost, because the password travels over it.
- warden-mcp has no authentication of its own. If you run it behind a proxy that wants a bearer token, put the token
  in `WARDEN_BROKER_TOKEN`; without that variable no `Authorization` header is sent.
- The item is matched by name or URI, then by login username. More than one match refuses. No name match never falls
  back to another item.
- Search rows may carry `username` and `uris` at the top level or under `login`; both are read. A row without a
  username is confirmed with `keychain_get_username` before the password is fetched.
- The server must be allowed to reveal values (`NOREVEAL=false`). A masked reply is reported as such.
- warden-mcp caps open sessions and keeps each one until its TTL. The tool keeps one session id in
  `CREDENTIALS/imap/.warden-session` (`0600`), shared by every account in that directory, and sends it on every run,
  so it holds at most one session.

</details>

## Message ids and folders

An id is `<uid>@<folder>`: `4521@INBOX`, `17@Archive/2026`.

A UID is stable only while the folder's UIDVALIDITY holds, so `list` and `body` print `uidValidity`. Anything that
stores ids should store that too.

Folder aliases `inbox`, `sent`, `drafts`, `trash`, `spam`/`junk` and `archive` resolve through the server's
SPECIAL-USE flags first, then common names. A missing alias refuses; create the folder with `folders create`.

## Commands

Reads open the folder read-only (IMAP `EXAMINE` plus `BODY.PEEK`), so reading never marks mail as read.

| Command | `gmail.ts` equivalent | Output |
|---|---|---|
| `profile` | `profile` | account, server ID, capabilities, special folders, quota |
| `folders` · `folders create <path>` | `labels` | JSONL: path, specialUse, messages, unseen |
| `count "<q>"` | `count` | exact count, not an estimate |
| `ids "<q>" [max]` | `ids` | ids, newest first; with several folders, sorted by the date the server received the message |
| `list "<q>" [max] [--snippet]` | `list` | JSONL: id, folder, uid, uidValidity, flags, messageId, from, to, subject, date, size, authResults |
| `fetch <id>` · `fetchfull <id>` · `fetchall "<q>" [max]` | same | `fetch`: id, from, subject, date, list_id, list_unsubscribe. `fetchfull`: id, from, subject, date, body. `fetchall`: `fetch` for every match, JSONL |
| `body <id>` | `body` | headers, textRaw, htmlRaw, body, attachments, listId, listUnsubscribe, authResults |
| `attach <id> [outdir]` | `attach` | list, or save every attachment (`0600`) |
| `thread <id>` | `thread` | messages sharing the thread root (References/In-Reply-To), in all folders except Trash and Junk, and in the message's own folder |
| `sent-meta [max]` | `sent-meta` | JSONL of the Sent folder for the People backfill |
| `read` `unread` `star` `unstar` `answered <ids>` | label shortcuts | flag changes |
| `archive` `inbox` `spam` `unspam` `trash` `untrash <ids>` · `move <ids> --to <folder>` | label moves | moves, with the old→new id map |
| `drafts list` · `drafts get <id>` · `drafts create ...` · `drafts delete <id>` · `drafts send <id>` | `drafts` | the draft, its id, or the send result |
| `send ...` | `send` | see [Sending](#sending) |

`labels` is accepted as another name for `folders`, and `threads` as another name for `list`. Note that `threads` here
prints message rows, not Gmail's thread objects.

`<ids>` is one or more ids separated by commas or spaces (`2744@INBOX,43@Junk` or `2744@INBOX 43@Junk`), across
folders. Every id is acted on. A malformed id, an id that no longer exists, or an unknown option refuses the whole
command, so nothing is ever skipped silently.

There is no permanent delete of mail. `trash` moves to the Trash folder; emptying it is left to your mail client.
The one exception is your own drafts: `drafts delete` removes the draft, and `drafts send` removes it once it has
been sent. On a server with UIDPLUS exactly that draft is expunged. On a server without it the draft is only flagged
`\Deleted`, because a plain EXPUNGE would also remove every other message flagged for deletion in the folder. A
flagged draft is refused by `drafts send`, so it cannot go out twice, and the send result says which happened
(`"draft": "expunged"` or `"flagged"`). If removing the draft fails after the send, the result says `"kept"` and a
warning goes to stderr; that draft is still in the folder unflagged, so delete it yourself before sending again.

### Where the output differs from `gmail.ts`

The everyday verbs line up; the fields follow IMAP. `gmail.ts` also has `fetchmany`, `threadmany` and `modify`, which
this tool does not.

| | `gmail.ts` | `imap.ts` |
|---|---|---|
| `list` row | `id`, `threadId`, `labels`, `date` as the raw header, `snippet` | `id`, `folder`, `uid`, `uidValidity`, `flags`, `messageId`, `date` as ISO 8601, `size`; `snippet` only with `--snippet` |
| `fetch` | includes `snippet` | no `snippet` |
| flag and move commands | a text line such as `archived N` | JSON, with the old→new id map for moves |
| message id | an opaque Gmail id | `<uid>@<folder>` |

A caller that reads `from`, `to`, `subject` and `authResults` works with both. One that needs `threadId` or `labels`
needs an IMAP branch.

`list` without `--snippet` reads only the envelope, which is fast. `--snippet` reads the first 16 KB of each message.

## Query language

A Gmail-like subset. Terms are ANDed. Prefix one term with `-` to negate it.

```
in:<folder|alias>            in:all = all folders except Trash and Junk (the default)
from:a OR from:b             one group of alternatives
from: to: cc: bcc: subject: body: text:      values may be "quoted"
since:YYYY-MM-DD  after:  before:  on:  newer_than:7d  older_than:30d
is:unread is:read is:starred is:flagged is:answered is:draft
larger:2m smaller:100k   msgid:<id@host>   header:List-Id=<x.y>   bare words = full text
```

### Which folders are searched

If you do not name a folder, the search covers all of them except Trash and Junk and the folders under those. This way
you also find mail that a filter on the server has moved out of the inbox. Sent and Drafts are included. Use
`in:inbox` to search only the inbox. Without any search terms, as in `list "" 5`, you get the inbox.

A message that has a copy in two folders is counted twice. If the server has an `\All` folder, such as All Mail in
Gmail, `in:all` searches only that folder.

### OR

`OR`, in capitals, applies to the terms directly before and after it. `is:unread from:a OR from:b` finds unread mail
from a or from b. You can use more than two alternatives (`a OR b OR c`), but only one such group per query, and `in:`
cannot be one of them.

### What is refused

Bare words next to each other are searched as one phrase, so `annual report` finds that exact text.

You get an error instead of a wrong answer for:

- an unknown operator, including Gmail's `label:` and `category:`
- a repeated term (`from:a from:b`) or a second negation
- a term without a value (`from:`)
- `AND`, `NOT`, parentheses and braces
- a query that is not in quotes and so arrives as several arguments
- a search that the server rejects

To search for such a word as text, put it in quotes: `"OR"`.

Searching by date works per day, and the server decides which day a message belongs to.

## Sending

```
imap.ts send --to ADDR --subject SUBJ (--body-file PATH | --body-stdin) [--html] [--attach PATH ...]
             [--cc ADDR] [--bcc ADDR] [--from ADDR] [--reply-to ADDR] [--reply-to-id ID]
             [--in-reply-to MSGID] [--references "MSGID ..."]
             [--no-copy] [--no-save-sent] [--dry-run]
```

`--reply-to-id <id>` reads that message and fills in the subject, `In-Reply-To` and `References` for you.
`--in-reply-to` and `--references` set those two headers by hand.

`send` and `drafts send` follow the `gmail.ts` contract step for step:

1. `LIFEOS_NO_OUTBOUND=1` or `LIFEOS_MAIL_READONLY=1` refuses before anything else. Under either one, every verb
   that is not a read is refused at the command line too: drafts, flag changes, moves, trash, `folders create`.
2. To, Cc and Bcc must parse with certainty (`parseAddressList` from `gmail.ts`), or the send refuses.
3. The standing principal copy is added as Bcc unless `--no-copy` (`withPrincipalCopy`).
4. The canonical text, meaning every header that reaches the wire plus the body and the attachment names, goes
   through `SendGate.gatedTransmit` with `channel: "imap"`. The Proof code tier runs on those exact bytes. A finding
   such as a private key or a secret blocks, and nothing is sent.
5. Inside the gate the message is built **from the proofed copies only**: the canonical text is read back from the
   proof directory, and its attachments are the proofed files. The wire copy has no Bcc header; the SMTP envelope
   carries every recipient. A Date and a Message-ID header are added; they are not part of the proofed content.
6. The message is submitted over SMTP. Then a copy, with Bcc, is appended to the Sent folder (`--no-save-sent` skips).
7. If the account is the DA's own mailbox (`LIFEOS_DA_MAIL_ACCOUNT=imap-<name>`), one `mail` row goes to STATVS
   through `gmail.ts` `recordSentMail`. That row carries the writer `tool:gmail`.

`drafts send` proofs the stored draft the way `gmail.ts` does (`rawSnapshotMetadata`, `canonicalDraftText`), re-reads
it inside the gate and refuses if it changed, transmits the snapshot minus its Bcc header, appends it to Sent and
deletes the draft.

`--dry-run` builds the message and prints the envelope and a preview. Nothing passes the gate and nothing is
submitted. With `--reply-to-id` it does read that one message from the server, read-only.

## Environment variables

| Variable | Effect |
|---|---|
| `LIFEOS_IMAP_ACCOUNT` | Default account name when `--account` is absent. |
| `LIFEOS_NO_OUTBOUND=1` | Read-only run: every send, draft and mailbox change refuses. |
| `LIFEOS_MAIL_READONLY=1` | The same, as set by the LifeOS 10 job runner. |
| `LIFEOS_EMAIL_COPY_TO` | Default address for the standing copy. |
| `LIFEOS_DA_MAIL_ACCOUNT=imap-<name>` | Marks that account as the DA's own mailbox (STATVS row per send). |
| `LIFEOS_ENV_FILE` | Secrets file for the `env` password source. Default `~/.claude/.env`. |
| `WARDEN_MCP_URL`, `WARDEN_BROKER_TOKEN` | Endpoint and optional bearer token for the `warden` password source. |
