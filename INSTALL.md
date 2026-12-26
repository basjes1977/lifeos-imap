# Install

`imap.ts` is not a standalone program. It lives inside a [LifeOS](https://github.com/danielmiessler/LifeOS) install and
imports that install's send gate and mail helpers. You need LifeOS and [Bun](https://bun.sh) first.

Tested against LifeOS **8.761.0**, **10.0.215.1** and **10.0.311.1**.

## 1. Put it in place

The directory must be `~/.claude/LIFEOS/TOOLS/Imap/`, because the tool imports `../gmail.ts`, `../lib/SendGate.ts` and
`../LifeosConfig` from its parent.

```bash
cd ~/.claude/LIFEOS/TOOLS
git clone https://github.com/basjes1977/lifeos-imap.git Imap
cd Imap
bun install --frozen-lockfile
bun test imap.test.ts          # 43 tests, no mail server needed
```

A LifeOS update only overwrites files the release ships, so this directory survives updates. Later:
`git -C ~/.claude/LIFEOS/TOOLS/Imap pull --ff-only && bun install --frozen-lockfile`.

## 2. Describe your mailbox

```bash
mkdir -p -m 700 ~/.claude/LIFEOS/USER/CONFIG/CREDENTIALS/imap
cp account.example.json ~/.claude/LIFEOS/USER/CONFIG/CREDENTIALS/imap/main.json
chmod 600 ~/.claude/LIFEOS/USER/CONFIG/CREDENTIALS/imap/main.json
```

Edit `main.json`: your address, your server's IMAP and SMTP host and port. Every field is explained in
[docs/REFERENCE.md](docs/REFERENCE.md#account-file).

## 3. Give it the password, without writing it down

The account file names a *source*; a literal password is refused. The simplest source is the LifeOS secrets file:

```bash
cd ~/.claude && bun LIFEOS/TOOLS/Secrets.ts set IMAP_PASSWORD     # paste the value at the prompt, or pipe it in
```

with `"password": { "env": "IMAP_PASSWORD" }` in the account file. Never put the value on a command line. Many
servers want an app password here, not your login password.

## 4. Check it, read-only

```bash
cd ~/.claude/LIFEOS/TOOLS/Imap
bun imap.ts profile                 # server, capabilities, special folders
bun imap.ts list "" 5               # the five newest messages in INBOX
printf 'test\n' > /tmp/body.txt
bun imap.ts send --to you@example.org --subject "Test" --body-file /tmp/body.txt --dry-run
```

None of these change the mailbox or send anything.

## 5. Know what guards it

The protection is inside the tool: every send passes LifeOS's SendGate, and the read-only switches are honoured.
What LifeOS does *not* do is recognise `imap.ts` by name the way it recognises `gmail.ts`, so nothing outside the
tool stops your assistant from running `imap.ts send` unasked. Decide how you want that handled:

- Add an **ask** rule for it in Claude Code's permission settings, so a send always waits for your yes.
- Copy LifeOS's attachment deny rules for this tool (listed on the integration page).
- Tell your assistant the rules in [docs/LIFEOS-INTEGRATION.md](docs/LIFEOS-INTEGRATION.md#rules-for-the-agent-that-reads-your-mail).
- If you drive LifeOS by text message, read the optional patch on that same page.

## Uninstall

```bash
rm -rf ~/.claude/LIFEOS/TOOLS/Imap ~/.claude/LIFEOS/USER/CONFIG/CREDENTIALS/imap
```

Then remove the password line from `~/.claude/.env`, and undo whatever you added in step 5: the permission rule, the
ledger row, and the optional pattern edits in LifeOS's guard files.
