// Tests for imap.ts that need no mail server: the query language, ids, credentials, header handling, and the full send
// path through the REAL SendGate and Proof code tier (temp state dirs), with only the SMTP submission and the Sent
// APPEND replaced. Run: bun test LIFEOS/TOOLS/Imap/imap.test.ts
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, chmodSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simpleParser } from "mailparser";
import {
  parseQuery, tokenize, allMailFolders, newestFirst, queryArgs, usageText, type Folder, parseId, formatId, groupIds, idSpec, parseAccount, resolveAccountFile, pickWardenItem, headerMap,
  stripBcc, compose, parseCanonical, copyAddress, sendMessage, dotenvValue, wardenSessionId, readOnlyVerbRefusal, imapTlsOptions, assertWardenUrl, draftParts, assertDraftSendable, type ImapAccount,
} from "./imap.ts";
import { canonicalSendText } from "../gmail.ts";
import * as gmail from "../gmail.ts";

const NOW = new Date("2026-11-23T12:00:00Z");

describe("query language", () => {
  test("defaults to the inbox, all messages", () => {
    expect(parseQuery("")).toEqual({ folder: "inbox", search: { all: true } });
  });
  test("folder, fields, flags, dates and sizes", () => {
    const q = parseQuery('in:Archive from:alice@example.org subject:"the invoice" is:unread since:2026-11-01 larger:2m', NOW);
    expect(q.folder).toBe("Archive");
    expect(q.search).toEqual({ from: "alice@example.org", subject: "the invoice", seen: false, since: new Date("2026-11-01T00:00:00Z"), larger: 2 * 1024 * 1024 });
  });
  test("relative days, negation, headers and free text", () => {
    const q = parseQuery("newer_than:7d -from:noreply@x.test header:List-Id=<a.b> msgid:<m@x> hello world", NOW);
    expect(q.search.since).toEqual(new Date(NOW.getTime() - 7 * 86_400_000));
    expect(q.search.not).toEqual({ from: "noreply@x.test" });
    expect(q.search.header).toEqual({ "list-id": "<a.b>", "message-id": "<m@x>" });
    expect(q.search.text).toBe("hello world");
  });
  test("unknown operators and repeats are refused, never searched as text", () => {
    expect(() => parseQuery("label:foo")).toThrow(/unknown search operator/);
    expect(() => parseQuery("from:a from:b")).toThrow(/repeats/);
    expect(() => parseQuery("-from:a -to:b")).toThrow(/one negated/);
    expect(() => parseQuery("since:23-11-2026")).toThrow(/YYYY-MM-DD/);
    expect(() => parseQuery("is:important")).toThrow(/unknown is:/);
  });
  test("a search that names no folder looks in all of them; no terms at all is the inbox", () => {
    expect(parseQuery("invoice").folder).toBe("all");
    expect(parseQuery("is:unread newer_than:7d").folder).toBe("all");
    expect(parseQuery("in:inbox invoice").folder).toBe("inbox");
    expect(parseQuery("  ").folder).toBe("inbox");
    expect(() => parseQuery("in:Sent in:Archive x")).toThrow(/repeats in:/);
  });
  test("OR joins the terms next to it; the rest stays ANDed", () => {
    expect(parseQuery("invoice OR receipt").search).toEqual({ or: [{ text: "invoice" }, { text: "receipt" }] });
    expect(parseQuery("is:unread from:a OR from:b OR -subject:c big news").search)
      .toEqual({ seen: false, or: [{ from: "a" }, { from: "b" }, { not: { subject: "c" } }], text: "big news" });
    expect(parseQuery('"annual report" OR in-depth').search).toEqual({ or: [{ text: "annual report" }, { text: "in-depth" }] });
    expect(parseQuery("this or that").search).toEqual({ text: "this or that" });
  });
  test("an OR that cannot be read one way is refused", () => {
    for (const q of ["OR a", "a OR", "OR", "a OR OR b"]) expect(() => parseQuery(q)).toThrow(/term on both sides/);
    expect(() => parseQuery("a OR b c OR d")).toThrow(/only one OR group/);
    expect(() => parseQuery("in:Sent OR a")).toThrow(/part of an OR/);
    expect(() => parseQuery("a OR in:Sent")).toThrow(/part of an OR/);
  });
  test("operators from other languages and empty values are refused, unless quoted as text", () => {
    expect(() => parseQuery("a AND b")).toThrow(/AND is not an operator/);
    expect(() => parseQuery("NOT a")).toThrow(/NOT is not an operator/);
    expect(() => parseQuery("(from:a OR from:b) is:unread")).toThrow(/grouping/);
    expect(() => parseQuery("is:unread {a b}")).toThrow(/grouping/);
    expect(() => parseQuery("from: is:unread")).toThrow(/from: needs a value/);
    expect(parseQuery('"OR"').search).toEqual({ text: "OR" });
    expect(parseQuery('"terms AND conditions"').search).toEqual({ text: "terms AND conditions" });
    expect(parseQuery('"re: hello"').search).toEqual({ text: "re: hello" });
    expect(parseQuery('-"two words"').search).toEqual({ not: { body: "two words" } });
  });
  test("a query typed without quotes is refused instead of cut short", () => {
    expect(queryArgs(["a OR b", "20", "--snippet"], 50)).toEqual({ q: "a OR b", max: 20 });
    expect(queryArgs(["a", "--snippet"], 50)).toEqual({ q: "a", max: 50 });
    expect(queryArgs([], 50)).toEqual({ q: "in:inbox", max: 50 });
    expect(() => queryArgs(["a", "OR", "b"], null)).toThrow(/quotes: "a OR b"/);
    expect(() => queryArgs(["a", "OR", "b"], 50)).toThrow(/quotes/);
  });
  test("tokenizer keeps quoted values whole", () => {
    expect(tokenize('subject:"a b" "c d" e')).toEqual(["subject:a b", "c d", "e"]);
    expect(tokenize('in:"Sent Items"')).toEqual(["in:Sent Items"]);
  });
});

describe("in:all", () => {
  const f = (path: string, specialUse?: string, flags: string[] = [], delimiter = "."): Folder => ({ path, specialUse, flags, delimiter });
  test("every folder except Trash, Junk and what is under them", () => {
    expect(allMailFolders([f("INBOX", "\\Inbox"), f("Sent", "\\Sent"), f("Junk", "\\Junk"), f("Trash", "\\Trash"), f("Trash.old"), f("Trashy"), f("INBOX.Finance")]))
      .toEqual(["INBOX", "Sent", "Trashy", "INBOX.Finance"]);
  });
  test("Trash and Junk are known by name when the server flags nothing; folders that cannot be opened are skipped", () => {
    expect(allMailFolders([f("INBOX"), f("INBOX.Trash"), f("INBOX.Spam"), f("Shared", undefined, ["\\Noselect"]), f("Shared.team")])).toEqual(["INBOX", "Shared.team"]);
  });
  test("a server with an All folder is searched there only", () => {
    expect(allMailFolders([f("INBOX"), f("[Gmail]/All Mail", "\\All", [], "/"), f("[Gmail]/Trash", "\\Trash", [], "/")])).toEqual(["[Gmail]/All Mail"]);
  });
  test("matches from several folders are ordered by date, not by uid", () => {
    expect(newestFirst([{ folder: "INBOX", uid: 900, ts: 1 }, { folder: "Sent", uid: 5, ts: 3 }, { folder: "Sent", uid: 4, ts: 2 }]).map((h) => h.uid)).toEqual([5, 4, 900]);
  });
});

test("--help prints the whole usage block and none of the code", () => {
  const u = usageText();
  for (const s of ["imap.ts send --to", "Query language", "A OR B", "Credential file"]) expect(u).toContain(s);
  expect(u).not.toContain("import ");
});

describe("message ids", () => {
  test("round trip, folders with slashes and @", () => {
    expect(parseId(formatId(42, "Archive/2026"))).toEqual({ uid: 42, folder: "Archive/2026" });
    expect(parseId("7@Odd@Folder")).toEqual({ uid: 7, folder: "Odd@Folder" });
    expect(() => parseId("INBOX:7")).toThrow(/bad message id/);
  });
  test("flag/move id lists: spaces and commas, no silent drop", () => {
    expect([...groupIds(idSpec(["1@INBOX", "43@Junk"]))]).toEqual([["INBOX", [1]], ["Junk", [43]]]);
    expect(idSpec(["1@INBOX,2@INBOX", "3@Sent"])).toBe("1@INBOX,2@INBOX,3@Sent");
    expect(idSpec(["1@INBOX", "--to", "Archive", "2@INBOX"], ["--to"])).toBe("1@INBOX,2@INBOX");
    expect(() => idSpec(["1@INBOX", "--force"])).toThrow(/unknown option/);
    expect(() => groupIds(idSpec(["1@INBOX", "oops"]))).toThrow(/bad message id/);
  });
  test("grouped per folder", () => {
    expect([...groupIds("1@INBOX,2@Sent,3@INBOX")]).toEqual([["INBOX", [1, 3]], ["Sent", [2]]]);
    expect(() => groupIds("")).toThrow(/no ids/);
  });
});

describe("accounts and credentials", () => {
  const base = { user: "me@example.org", imap: { host: "mail.example.org", port: 993 }, password: { warden: { item: "webmail.example.org", username: "me@example.org" } } };
  test("a valid account parses, secure defaults on", () => {
    const a = parseAccount(base, "me");
    expect(a.imap).toEqual({ host: "mail.example.org", port: 993, secure: true });
    expect(a.smtp).toBeUndefined();
  });
  test("a literal password is refused", () => {
    expect(() => parseAccount({ ...base, password: "hunter2" }, "me")).toThrow(/literal password/);
    expect(() => parseAccount({ ...base, password: {} }, "me")).toThrow(/source missing/);
  });
  test("account file resolution", () => {
    const dir = mkdtempSync(join(tmpdir(), "imap-acct-"));
    try {
      expect(() => resolveAccountFile(null, dir)).toThrow(/no IMAP account/);
      writeFileSync(join(dir, "a.json"), "{}");
      expect(resolveAccountFile(null, dir)).toBe(join(dir, "a.json"));
      writeFileSync(join(dir, "b.json"), "{}");
      expect(() => resolveAccountFile(null, dir)).toThrow(/several IMAP accounts/);
      expect(resolveAccountFile("b", dir)).toBe(join(dir, "b.json"));
      expect(() => resolveAccountFile("../x", dir)).toThrow(/bad account name/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("warden item picked by name and username", () => {
    const rows = [
      { id: "1", name: "webmail.example.org", login: { username: "other@example.org" } },
      { id: "2", name: "webmail.example.org", login: { username: "me@example.org" } },
      { id: "3", name: "unrelated", login: { username: "me@example.org" } },
    ];
    expect(pickWardenItem(rows, "webmail.example.org", "me@example.org")).toEqual({ id: "2", verified: true });
    expect(() => pickWardenItem(rows, "webmail.example.org")).toThrow(/2 items/);
    expect(() => pickWardenItem([], "x", "y")).toThrow(/no Warden item/);
    // warden-mcp search rows without a login block: name match only, the username still to be confirmed
    expect(pickWardenItem([{ id: "9", name: "webmail.example.org" }, { id: "8", name: "other" }], "webmail.example.org", "me@example.org")).toEqual({ id: "9", verified: false });
    // the real warden-mcp row shape: username and uris at the top level
    expect(pickWardenItem([{ id: "7", name: "webmail.example.org", username: "me@example.org", uris: [{ uri: "https://webmail.example.org" }] }, { id: "6", name: "webmail.example.org", username: "x@example.org" }], "webmail.example.org", "me@example.org")).toEqual({ id: "7", verified: true });
    // no name match never falls back to an unrelated item
    expect(() => pickWardenItem([{ id: "3", name: "unrelated", login: { username: "me@example.org" } }], "webmail.example.org", "me@example.org")).toThrow(/no Warden item/);
  });
  test("Warden session id: one stable id per user, file 0600", () => {
    const d = mkdtempSync(join(tmpdir(), "imap-ws-")); const f = join(d, "sub", ".warden-session");
    try {
      const a = wardenSessionId(f);
      expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(wardenSessionId(f)).toBe(a);
      expect(statSync(f).mode & 0o777).toBe(0o600);
      writeFileSync(f, "garbage\n", { mode: 0o600 });
      expect(wardenSessionId(f)).not.toBe("garbage");
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
  test("dotenv value lookup for the env source", () => {
    const t = '# c\nOTHER=x\nBAS_IMAP_PASSWORD="p=a ss"\nexport Q=\'y\'\nEMPTY=\n';
    expect(dotenvValue(t, "BAS_IMAP_PASSWORD")).toBe("p=a ss");
    expect(dotenvValue(t, "Q")).toBe("y");
    expect(dotenvValue(t, "EMPTY")).toBeNull();
    expect(dotenvValue(t, "MISSING")).toBeNull();
    expect(dotenvValue("XBAS_IMAP_PASSWORD=z", "BAS_IMAP_PASSWORD")).toBeNull();
  });
  test("copy address falls back to the login", () => {
    const prev = process.env.LIFEOS_EMAIL_COPY_TO; delete process.env.LIFEOS_EMAIL_COPY_TO;
    try {
      expect(copyAddress({ user: "me@example.org" })).toBe("me@example.org");
      expect(copyAddress({ user: "me@example.org", copyTo: "archive@example.org" })).toBe("archive@example.org");
    } finally { if (prev !== undefined) process.env.LIFEOS_EMAIL_COPY_TO = prev; }
  });
});

describe("headers", () => {
  test("headerMap unfolds and keeps repeats", () => {
    const m = headerMap("Authentication-Results: a;\r\n spf=pass\r\nAuthentication-Results: b\r\nSubject: x\r\n");
    expect(m.get("authentication-results")).toEqual(["a; spf=pass", "b"]);
  });
  test("stripBcc removes every Bcc header with its continuation, nothing else", () => {
    const raw = Buffer.from("From: a@x\r\nBcc: s1@x,\r\n s2@x\r\nTo: b@x\r\nbcc: s3@x\r\n\r\nBcc: in the body stays\r\n");
    const out = stripBcc(raw).toString();
    expect(out).toBe("From: a@x\r\nTo: b@x\r\n\r\nBcc: in the body stays\r\n");
  });
});

describe("composition", () => {
  test("canonical text round-trips into the composer, Bcc kept only when asked", async () => {
    const opts = { from: "Me <me@example.org>", to: "Them <them@example.net>", bcc: "me@example.org", subject: "Meeting — Tuesday ✓", body: "Hi,\n\nSee you Tuesday.\n" };
    const fields = parseCanonical(canonicalSendText(opts));
    expect(fields.subject).toBe(opts.subject);
    const wire = await compose({ ...fields, messageId: "<t1@example.org>" }, false);
    const kept = await compose({ ...fields, messageId: "<t1@example.org>" }, true);
    expect(wire.toString()).not.toMatch(/^Bcc:/im);
    expect(wire.toString("latin1")).not.toMatch(/[^\r]\n/); // CRLF only, no bare LF
    expect(kept.toString()).toMatch(/^Bcc: me@example.org/im);
    const p = await simpleParser(wire);
    expect(p.subject).toBe(opts.subject);
    expect(p.text?.trim()).toBe("Hi,\n\nSee you Tuesday.");
    expect(p.messageId).toBe("<t1@example.org>");
  });
  test("an unknown header in proofed text refuses", () => {
    expect(() => parseCanonical("To: a@x\nX-Evil: 1\nSubject: s\n\nbody")).toThrow(/unknown header/);
  });
});

describe("send through the real SendGate", () => {
  let dir = "";
  const account: ImapAccount = { name: "test", user: "me@example.org", imap: { host: "imap.invalid", port: 993, secure: true }, smtp: { host: "smtp.invalid", port: 465, secure: true }, from: "Me <me@example.org>", password: { env: "UNUSED" } };
  let gate: any;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "imap-gate-"));
    for (const d of ["state", "proof", "ledger", "hooks"]) mkdirSync(join(dir, d), { recursive: true, mode: 0o700 });
    gate = { stateDir: join(dir, "state"), proofDir: join(dir, "proof"), ledgerDir: join(dir, "ledger"), hooksDir: join(dir, "hooks"), emit: () => {}, headless: true, mintKey: "test-key" };
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("a clean message passes, goes out without Bcc, Sent copy keeps it, envelope has everyone", async () => {
    let wire: Buffer | null = null, env: any = null, saved: Buffer | null = null;
    const r = await sendMessage({ to: "them@example.net", subject: "Test", body: "Just a test message.\n" }, {
      account, gate,
      smtpSend: async (e, raw) => { env = e; wire = raw; return { messageId: "<x>", accepted: e.to, rejected: [] }; },
      saveSent: async (raw) => { saved = raw; return "1@Sent"; },
    });
    expect(r.sentCopy).toBe("1@Sent");
    expect(env.from).toBe("me@example.org");
    expect(env.to.sort()).toEqual(["me@example.org", "them@example.net"]);
    expect(wire!.toString()).not.toMatch(/^Bcc:/im);
    expect(saved!.toString()).toMatch(/^Bcc: me@example.org/im);
    expect(saved!.toString()).toMatch(/^Message-ID: <.+@example\.org>/im);
  });

  test("a body carrying a private key is blocked and nothing is submitted", async () => {
    let submitted = false;
    // Marker lines are assembled at run time so secret scanners do not flag this file; the gate sees the full text.
    const key = [`-----BEGIN ${"OPENSSH"} PRIVATE KEY-----`, "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZWQy", `-----END ${"OPENSSH"} PRIVATE KEY-----`].join("\n");
    await expect(sendMessage({ to: "them@example.net", subject: "Key", body: `Here it is:\n${key}\n` }, {
      account, gate, smtpSend: async () => { submitted = true; return {}; }, saveSent: async () => null,
    })).rejects.toThrow(/SEND BLOCKED \(imap\)[\s\S]*safety-private-key/);
    expect(submitted).toBe(false);
  });

  test("LIFEOS_NO_OUTBOUND=1 refuses before anything else", async () => {
    process.env.LIFEOS_NO_OUTBOUND = "1";
    try { await expect(sendMessage({ to: "a@b.test", subject: "s", body: "b" }, { account, gate })).rejects.toThrow(/no outbound/); }
    finally { delete process.env.LIFEOS_NO_OUTBOUND; }
  });

  test("a malformed recipient list refuses", async () => {
    await expect(sendMessage({ to: '"unterminated <a@b.test>', subject: "s", body: "b" }, { account, gate })).rejects.toThrow(/malformed/);
  });
});

describe("read-only runs", () => {
  const ro = [{ LIFEOS_NO_OUTBOUND: "1" }, { LIFEOS_MAIL_READONLY: "1" }] as NodeJS.ProcessEnv[];
  test("without a switch every verb may run", () => {
    for (const v of ["send", "trash", "move", "drafts", "list"]) expect(readOnlyVerbRefusal(v, ["create"], {})).toBeNull();
  });
  test("either switch lets reads through", () => {
    for (const env of ro) {
      for (const v of ["profile", "count", "ids", "list", "threads", "fetch", "fetchfull", "fetchall", "body", "attach", "thread", "sent-meta"]) expect(readOnlyVerbRefusal(v, [], env)).toBeNull();
      expect(readOnlyVerbRefusal("folders", [], env)).toBeNull();
      expect(readOnlyVerbRefusal("drafts", [], env)).toBeNull();
      expect(readOnlyVerbRefusal("drafts", ["list"], env)).toBeNull();
      expect(readOnlyVerbRefusal("drafts", ["get", "4@Drafts"], env)).toBeNull();
    }
  });
  test("either switch refuses every write, send and unknown verb", () => {
    for (const env of ro) {
      for (const v of ["send", "read", "unread", "star", "unstar", "answered", "archive", "inbox", "spam", "unspam", "trash", "untrash", "move", "someday-new-verb"]) expect(readOnlyVerbRefusal(v, [], env)).toMatch(/not a read/);
      expect(readOnlyVerbRefusal("folders", ["create", "X"], env)).toMatch(/folders create/);
      for (const sub of ["create", "delete", "send"]) expect(readOnlyVerbRefusal("drafts", [sub], env)).toMatch(new RegExp(`drafts ${sub}`));
      expect(readOnlyVerbRefusal(undefined, [], env)).toMatch(/refused/);
    }
  });
  test("the refusal names the switch that is set", () => {
    expect(readOnlyVerbRefusal("send", [], { LIFEOS_MAIL_READONLY: "1" })).toContain("LIFEOS_MAIL_READONLY=1");
    expect(readOnlyVerbRefusal("send", [], { LIFEOS_NO_OUTBOUND: "1" })).toContain("LIFEOS_NO_OUTBOUND=1");
  });
  test("LIFEOS_MAIL_READONLY=1 refuses a send before anything else", async () => {
    process.env.LIFEOS_MAIL_READONLY = "1";
    try { await expect(sendMessage({ to: "them@example.net", subject: "x", body: "y\n" }, {})).rejects.toThrow(/LIFEOS_MAIL_READONLY=1/); }
    finally { delete process.env.LIFEOS_MAIL_READONLY; }
  });
});

describe("transport security", () => {
  test("implicit TLS needs no upgrade; anything else must upgrade with STARTTLS", () => {
    expect(imapTlsOptions({ secure: true })).toEqual({});
    expect(imapTlsOptions({ secure: false })).toEqual({ doSTARTTLS: true });
  });
});

describe("password manager endpoint", () => {
  test("https anywhere, plain http only to this machine", () => {
    for (const ok of ["https://vault.example.org/sse", "http://127.0.0.1:3018/sse", "http://localhost:3005/sse?v=2", "http://[::1]:3005/sse"]) expect(() => assertWardenUrl(ok)).not.toThrow();
    for (const bad of ["http://vault.example.org/sse", "http://192.0.2.10:3005/sse", "ftp://localhost/x", "not a url"]) expect(() => assertWardenUrl(bad)).toThrow();
  });
});

describe("draft proof coverage", () => {
  test("every unusual MIME part of a draft is handed to the proof as an attachment", async () => {
    const raw = Buffer.from([
      "From: me@example.org", "To: them@example.net", "Subject: t", "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="m"', "",
      "--m", 'Content-Type: multipart/alternative; boundary="a"', "",
      "--a", "Content-Type: text/plain", "", "plain body",
      "--a", "Content-Type: text/html", "", "<p>html body</p>",
      "--a", "Content-Type: text/calendar", "", "BEGIN:VCALENDAR", "MARK-CAL", "END:VCALENDAR",
      "--a", "Content-Type: text/x-amp-html", "", "<html amp4email>MARK-AMP</html>",
      "--a--",
      "--m", "Content-Type: message/rfc822", "", "Subject: inner", "Content-Type: text/plain", "", "MARK-INNER",
      "--m", "Content-Type: application/octet-stream", "Content-Disposition: attachment; filename=x.bin", "", "MARK-BIN",
      "--m--", "",
    ].join("\r\n"));
    const parts = await draftParts(raw, "1@Drafts#1");
    expect(parts.text.trim()).toBe("plain body");
    expect(parts.html).toContain("html body");
    const judged = parts.text + parts.html + parts.atts.map((x) => x.bytes.toString("utf8")).join("\n");
    for (const mark of ["MARK-CAL", "MARK-AMP", "MARK-INNER", "MARK-BIN"]) expect(judged).toContain(mark);
    expect(parts.atts.length).toBe(4);
    expect(parts.envelope).toEqual(["them@example.net"]);
  });
});

describe("drift against gmail.ts", () => {
  // LifeOS 10 exports its own read-only verdict. Where it exists, ours must agree on every verb both tools have, so a
  // LifeOS release that changes the rule fails this test instead of passing silently.
  const theirs = (gmail as any).noOutboundVerbRefusal as undefined | ((cmd: string | undefined, args: readonly string[], env: NodeJS.ProcessEnv) => string | null);
  test.skipIf(!theirs)("the read-only verdict matches gmail.ts for every shared verb, under both switches", () => {
    const cases: [string, string[]][] = [
      ...["profile", "count", "ids", "list", "threads", "fetch", "fetchfull", "fetchall", "body", "attach", "thread", "sent-meta", "send", "archive", "trash", "untrash", "unspam"].map((v) => [v, []] as [string, string[]]),
      ["labels", []], ["labels", ["create", "X"]], ["drafts", []], ["drafts", ["list"]], ["drafts", ["get", "1"]], ["drafts", ["create"]], ["drafts", ["delete", "1"]], ["drafts", ["send", "1"]],
    ];
    for (const env of [{ LIFEOS_NO_OUTBOUND: "1" }, { LIFEOS_MAIL_READONLY: "1" }, {}] as NodeJS.ProcessEnv[]) {
      for (const [cmd, args] of cases) expect([cmd, args, readOnlyVerbRefusal(cmd, args, env) === null]).toEqual([cmd, args, theirs!(cmd, args, env) === null]);
    }
  });
});

describe("a sent draft is not sent twice", () => {
  test("a draft flagged deleted refuses", () => {
    expect(() => assertDraftSendable("4@Drafts", ["\\Draft", "\\Seen"])).not.toThrow();
    expect(() => assertDraftSendable("4@Drafts", ["\\Draft", "\\Deleted"])).toThrow(/already sent or deleted\); nothing sent/);
    expect(() => assertDraftSendable("4@Drafts", ["\\DELETED"])).toThrow();
  });
});
