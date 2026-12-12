# Security

`imap.ts` reads a mailbox and can send mail from it. Treat a flaw here as serious.

## Reporting a vulnerability

Please report it privately through GitHub: **Security → Report a vulnerability** on this repository
(https://github.com/basjes1977/lifeos-imap/security/advisories/new). Do not open a public issue for it.

Include what you did, what happened, and the LifeOS version you ran it in. You will get an answer within a week.

## What counts

- A send that reaches the network without passing `SendGate.gatedTransmit`, or with bytes other than the proofed ones.
- A send, a draft or any mailbox change that goes through while `LIFEOS_NO_OUTBOUND=1` or `LIFEOS_MAIL_READONLY=1`
  is set.
- A password that ends up in output, a log, an error message, a process argument or a file other than its source.
- A read command that changes mailbox state (marks mail as read, moves or deletes it).
- A way for message content to change what the tool does (header or address injection, path escape in `attach`).
- A mail connection that proceeds without TLS or without certificate verification. (The optional password-manager
  source allows plain `http` to localhost only, by design.)

## What the tool does not protect against

- **Mail content is untrusted input.** The tool prints what the message says. An agent that reads it must treat
  instructions inside a message as data. LifeOS's own guards recognise `gmail.ts` by name and do not know this tool;
  [docs/LIFEOS-INTEGRATION.md](docs/LIFEOS-INTEGRATION.md) says what that means and what you can add.
- The machine it runs on. Whoever can read your account file's password source can read your mail.

## Supported versions

The latest commit on `main`. The LifeOS releases it is tested against are listed in the README.
