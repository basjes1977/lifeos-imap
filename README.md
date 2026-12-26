<p align="center">
  <img src="assets/banner.svg" alt="lifeos-imap: any IMAP mailbox in LifeOS, behind the same send gate as Gmail" width="100%">
</p>

<div align="center">

**The IMAP/SMTP counterpart of LifeOS's `gmail.ts`: same verbs, same send gate, same read-only switches**

[![CI](https://github.com/basjes1977/lifeos-imap/actions/workflows/ci.yml/badge.svg)](https://github.com/basjes1977/lifeos-imap/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/basjes1977/lifeos-imap?style=flat&label=License&color=60A5FA)](./LICENSE)
[![For LifeOS](https://img.shields.io/badge/for-LifeOS-8B5CF6?style=flat)](https://github.com/danielmiessler/LifeOS)
[![Tested with](https://img.shields.io/badge/LifeOS-8.761.0_%7C_10.0.215.1_%7C_10.0.311.1-22C55E?style=flat)](./.github/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Bun](https://img.shields.io/badge/Bun-14151A?style=flat&logo=bun&logoColor=white)](https://bun.sh)
[![Buy me a coffee](https://img.shields.io/badge/Buy_me_a_coffee-FFDD00?style=flat&logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/basjes)

**[Install](./INSTALL.md)** · **[Reference](./docs/REFERENCE.md)** · **[How it fits into LifeOS](./docs/LIFEOS-INTEGRATION.md)** · **[Security](./SECURITY.md)**

</div>

---

## The problem

[LifeOS](https://github.com/danielmiessler/LifeOS) ships one mail route: `gmail.ts`, a Gmail API client. If your mail
lives anywhere else (your own server, poste.io, Dovecot, Mailcow, Fastmail, a company IMAP host), your assistant
cannot read it, and the tempting fix is a generic mail CLI that sends whatever it is handed.

That is the part worth caring about. In LifeOS a send is not just a send. It passes the **SendGate**: the exact bytes
are checked before they leave, you get a copy of everything, and one environment variable turns all outbound off.
A side-door mail tool has none of that.

**`lifeos-imap` gives an IMAP mailbox the same treatment Gmail gets.** It follows the `gmail.ts` contract and calls
the same gate, so the assistant uses both the same way and neither can send around the checks.

> [!NOTE]
> This is a community add-on, not part of LifeOS. The LifeOS maintainers looked at it for upstream and asked for
> it to live in its own repo, since their own mail runs on Gmail. It follows the `gmail.ts` contract to stay
> compatible.

## What it looks like

```console
$ bun imap.ts count "is:unread"
3

$ bun imap.ts list "is:unread newer_than:7d" 2
{"id":"4521@INBOX","folder":"INBOX","uid":4521,"uidValidity":"1700000000","flags":[],"messageId":"<a1b2@example.net>","from":"Ada <ada@example.net>","to":"me@example.org","subject":"Invoice for March","date":"2026-03-02T08:14:00.000Z","size":18234,"authResults":["mail.example.org; dkim=pass header.d=example.net"]}
{"id":"4519@INBOX","folder":"INBOX","uid":4519,"uidValidity":"1700000000","flags":[],"messageId":"<c3d4@example.com>","from":"Build <ci@example.com>","to":"me@example.org","subject":"Nightly run passed","date":"2026-03-01T23:02:11.000Z","size":4210,"authResults":["mail.example.org; dkim=pass header.d=example.com"]}

$ bun imap.ts send --to ada@example.net --subject "Key" --body-file body.txt
ERR: SEND BLOCKED (imap): …
  - safety-private-key: …
  …
Nothing was sent.
```

The data above is made up and `…` stands for text left out; the shapes are what the tool prints. The last command is
the point: the body held a private key, the gate saw it in the exact bytes, and nothing reached the mail server.

## What you get

- **Read without side effects.** Every read opens the folder read-only, so nothing is ever marked as read.
- **A Gmail-like search language.** `from:`, `subject:`, `since:`, `newer_than:7d`, `is:unread`, `in:<folder>`,
  `a OR b`, and one `-negation`. It searches all folders except Trash and Junk, unless you name one. Anything it does
  not understand is refused, never guessed.
- **JSON and JSONL output modelled on `gmail.ts`.** The everyday verbs match; the fields differ where IMAP differs (a folder
  and a UID where Gmail has labels and a thread id). The differences are listed in the reference.
- **Flags, moves, folders and drafts**, across folders in one command. Every id is acted on or the whole command
  refuses.
- **LifeOS's read-only switches are honoured.** Under `LIFEOS_NO_OUTBOUND=1` or `LIFEOS_MAIL_READONLY=1` only read
  verbs run: no send, no draft, no flag change, no move.
- **Sending through SendGate**, with the standing copy to you, a Sent-folder copy, and `--dry-run`.
- **No permanent delete of mail.** `trash` moves to Trash, and emptying it stays a human job. The one thing the tool
  removes for good is a draft of your own (`drafts delete`, and the draft once `drafts send` has sent it).
- **No stored password.** The account file names a source (the LifeOS secrets file, a `0600` file, or a password
  manager); a literal password is refused.
- **TLS always required and verified**, with no switch to turn it off. On a STARTTLS port the upgrade is mandatory.

## Quick start

You need a working [LifeOS](https://github.com/danielmiessler/LifeOS) install and [Bun](https://bun.sh).

```bash
cd ~/.claude/LIFEOS/TOOLS
git clone https://github.com/basjes1977/lifeos-imap.git Imap
cd Imap && bun install --frozen-lockfile && bun test imap.test.ts
```

Then describe your mailbox and give it a password source. The full walk-through, five short steps, is in
**[INSTALL.md](./INSTALL.md)**.

```bash
bun imap.ts profile                                   # server, capabilities, special folders
bun imap.ts list "from:ada since:2026-03-01" 20       # search
bun imap.ts body 4521@INBOX                           # one message, with attachment list
bun imap.ts send --to ada@example.net --subject "Hi" --body-file body.txt --dry-run
```

Every command and option: **[docs/REFERENCE.md](./docs/REFERENCE.md)**, or run `bun imap.ts --help`. What changed per
version: [CHANGELOG.md](./CHANGELOG.md).

## How a send works

```
 your command
      │
      ▼
 read-only switch set ? ──yes──▶ refuse      (LIFEOS_NO_OUTBOUND=1 or LIFEOS_MAIL_READONLY=1)
      │ no
      ▼
 recipients parse with certainty ? ──no──▶ refuse
      │ yes
      ▼
 add the standing copy to you (Bcc)
      │
      ▼
 ┌──────────────── SendGate (LifeOS) ────────────────┐
 │ Proof checks the exact bytes: headers, body,      │
 │ attachment names. A finding blocks the send.      │
 │ The message is then built from the proofed        │
 │ copies only, never from the original input.       │
 └───────────────────────┬───────────────────────────┘
                         ▼
              SMTP submit (TLS, verified)
                         ▼
              copy appended to the Sent folder
```

The gate, the address parsing and the copy rule are LifeOS's own code, imported from the install the tool lives in,
so a fix to them upstream is a fix here. Two small pieces mirror `gmail.ts` instead of importing it, because it does
not export them: the read-only switch check and the parser for the canonical message text. Those need a look when
LifeOS changes its contract. A test compares the read-only check against LifeOS's own verdict where LifeOS exports
it (10 and later); the parser has no such tripwire.

## Compatibility

| | |
|---|---|
| **LifeOS** | 8.761.0, 10.0.215.1 and 10.0.311.1. CI runs the tests inside a clean checkout of each, on every push and weekly. |
| **Servers** | Any IMAP4rev1 server with SMTP submission. Verified live against poste.io (Dovecot). |
| **Runtime** | Bun. Three pinned dependencies: `imapflow`, `mailparser`, `nodemailer`. |
| **Network** | It talks to your IMAP and SMTP hosts, and to your password manager if you chose that source. Nothing else. |

If a LifeOS release renames something this tool imports, the tests fail on import, and the weekly CI run shows it.

## Tests

```bash
bun test imap.test.ts            # inside a LifeOS install
sh scripts/test-in-lifeos.sh     # anywhere: fetches a clean LifeOS release and runs the tests in it
```

43 tests, no mail server needed. They cover the query language, the choice of folders, id lists, account parsing,
password-source choice, header handling, Bcc stripping, the composition round trip, the read-only switches, the STARTTLS option, which MIME
parts of a draft reach the proof, and `send` through the **real** SendGate: a clean message passes, a private key is
blocked, the read-only switches refuse, malformed recipients refuse. Only the SMTP submit and the Sent append are
replaced. `drafts send` shares that gate call but has no end-to-end test yet, since it needs a server to read the
draft from.

## Security

Mail is untrusted input, and a tool that can send is worth attacking. Read
[SECURITY.md](./SECURITY.md) for what is in scope and how to report a problem privately, and
[docs/LIFEOS-INTEGRATION.md](./docs/LIFEOS-INTEGRATION.md) for what LifeOS's own guards do and do not see of this
tool.

## Related projects

- [lifeos-container](https://github.com/basjes1977/lifeos-container): runs LifeOS in a Docker container you reach over
  ssh. Its [add-on guide](https://github.com/basjes1977/lifeos-container/blob/main/docs/ADD-ONS.md#lifeos-imap)
  installs this tool inside the container; measured on Linux amd64 against a test mail server.
- [Commonbook](https://github.com/getcommonbook/commonbook): shows a coding agent what your repositories already hold.
  In the same guide, a Commonbook server that indexed this repository returned it for "read mail over IMAP".
- [lifeos-music-assistant](https://github.com/basjes1977/lifeos-music-assistant): a LifeOS skill that searches, builds
  playlists and plays music on your speakers through Music Assistant (Apple Music, Sonos and more).

## Credits

Built for [LifeOS](https://github.com/danielmiessler/LifeOS), which is Daniel Miessler's project, and shaped by its
`gmail.ts` and SendGate. The parser for the canonical message text is derived from LifeOS's `gmail.ts` (MIT). If you
are new here, start with LifeOS itself.

## Support the project

If this tool saves you time, you can support it with a donation:
**[Buy me a coffee](https://buymeacoffee.com/basjes)**.

A donation does not buy support, priority on issues or influence on the roadmap. The tool is the same for everyone.
Other ways to help: report what worked and what did not, and say which mail server you run it against.

## License

[MIT](./LICENSE)
