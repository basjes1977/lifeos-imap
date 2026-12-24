#!/usr/bin/env bun
/**
 * @version 1.1.0
 */
// imap.ts — a generic IMAP/SMTP mailbox client for LifeOS: the counterpart of TOOLS/gmail.ts for any standards mail
// server (poste.io, Dovecot, Fastmail, Mailcow, ...). Same verbs where IMAP has the concept, JSON/JSONL output modelled
// on it, and the same send contract: every send and draft send passes TOOLS/lib/SendGate.ts on the exact bytes,
// carries the standing principal copy, and refuses under LIFEOS_NO_OUTBOUND=1.
//
// Doc: README.md and docs/REFERENCE.md in this directory (https://github.com/basjes1977/lifeos-imap)
//
// Global flag (anywhere on the line): --account <name>
//   picks {lifeosUserDir}/CONFIG/CREDENTIALS/imap/<name>.json — one file per mailbox.
//   Default: $LIFEOS_IMAP_ACCOUNT, else the only *.json in that directory.
//
// Message ids are "<uid>@<folder>" (e.g. 4521@INBOX, 17@Archive/2026). A uid is only stable while the folder's
// UIDVALIDITY holds; every read prints `uidValidity` so a caller that stores ids can notice a reset.
//
// Read (every read opens the folder READ-ONLY, so nothing is marked as read):
//   imap.ts profile                          # server, login, capabilities, special folders, quota
//   imap.ts folders                          # every folder: path, specialUse, messages, unseen
//   imap.ts count "<q>"                      # matching messages
//   imap.ts ids   "<q>" [max]                # message ids, newest first (default max 500)
//   imap.ts list  "<q>" [max] [--snippet]    # JSONL: id, folder, uid, flags, from, to, subject, date, size, authResults
//   imap.ts fetch <id>                       # minimal From/Subject/Date/List-Id JSON
//   imap.ts fetchfull <id>                   # + plain-text body
//   imap.ts fetchall "<q>" [max]             # fetch for every match, JSONL
//   imap.ts body <id>                        # full body + attachment list (to/cc/messageId/references, authResults)
//   imap.ts attach <id> [outdir]             # list, or download every attachment
//   imap.ts thread <id>                      # every message in the conversation (every folder but Trash and Junk)
//   imap.ts sent-meta [max]                  # JSONL: Sent-folder id, ts, to, cc, bcc, subject
//   imap.ts drafts [list|get <id>]
// Write (ids comma-separated; ids from several folders are grouped per folder):
//   imap.ts read|unread|star|unstar|answered <ids>      (ids: 2744@INBOX,43@Junk or 2744@INBOX 43@Junk)
//   imap.ts archive|inbox|spam|unspam|trash|untrash <ids>
//   imap.ts move <ids> --to <folder>
//   imap.ts folders create <path>
//   imap.ts drafts create --to ADDR --subject SUBJ (--body-file PATH | --body-stdin) [--html] [--cc] [--bcc] [--reply-to-id ID] [--attach PATH ...] [--no-copy]
//   imap.ts drafts delete <id> | drafts send <id>
//   imap.ts send --to ADDR --subject SUBJ (--body-file PATH | --body-stdin) [--html] [--attach PATH ...] [--no-copy]
//                [--cc ADDR] [--bcc ADDR] [--from ADDR] [--reply-to ADDR] [--reply-to-id ID] [--dry-run] [--no-save-sent]
//
// Query language (a small Gmail-like subset, ANDed; prefix a term with - to negate it):
//   in:<folder|all|inbox|sent|drafts|trash|spam|junk|archive>   default in:all (every folder but Trash and Junk);
//                                                           a query with no terms at all lists the inbox
//   A OR B [OR C]   one group of alternatives, binding tighter than AND: is:unread from:a OR from:b
//   from: to: cc: bcc: subject: body: text:  "quoted values" allowed
//   since:/after:YYYY-MM-DD  before:YYYY-MM-DD  on:YYYY-MM-DD  newer_than:<N>d  older_than:<N>d
//   is:unread is:read is:starred is:flagged is:answered is:draft   larger:<N>[k|m] smaller:<N>[k|m]
//   msgid:<message-id>   header:<Name>=<value>   bare words → full-text search (as one phrase)
//
// Credential file (0600, refused when group/world readable):
//   { "user": "me@example.org",
//     "imap": { "host": "mail.example.org", "port": 993, "secure": true },
//     "smtp": { "host": "mail.example.org", "port": 465, "secure": true },
//     "from": "Me <me@example.org>", "copyTo": "me@example.org",
//     "password": { "warden": { "item": "webmail.example.org", "username": "me@example.org" } } }
//   password may also be { "env": "VAR_NAME" } or { "file": "/abs/path" } (file 0600). A literal string is refused.

import { readFileSync, existsSync, statSync, readdirSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, chmodSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ImapFlow } from "imapflow";
import { simpleParser, type ParsedMail, type AddressObject } from "mailparser";
import nodemailer from "nodemailer";
// @ts-ignore — nodemailer ships no types for its internal composer path
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { lifeosUserDir } from "../LifeosConfig";
import { formatBlocked, gatedTransmit, type GateDeps } from "../lib/SendGate.ts";
import {
  parseAddressList, allRecipientsArePrincipal, withPrincipalCopy, canonicalSendText, assertSafeAttachmentName,
  rawSnapshotMetadata, canonicalDraftText, draftToPrincipal, recordSentMail,
} from "../gmail.ts";

// ── arguments ────────────────────────────────────────────────────────────────────────────────────────────────────
const ARGV: string[] = [];
let ACCOUNT: string | null = null;
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--account") { ACCOUNT = process.argv[++i] ?? null; continue; }
  ARGV.push(process.argv[i]!);
}

// ── account + credentials ──────────────────────────────────────────────────────────────────────────────────────────
export type PasswordSource = { warden: { item: string; username?: string } } | { env: string } | { file: string };
export type Endpoint = { host: string; port: number; secure: boolean };
export type ImapAccount = { name: string; user: string; imap: Endpoint; smtp?: Endpoint; from?: string; copyTo?: string; password: PasswordSource };

/** ImapFlow options that keep the login off cleartext: implicit TLS as is, otherwise STARTTLS is mandatory
 *  (ImapFlow's default is opportunistic and would continue in cleartext when the server does not offer it). */
export function imapTlsOptions(e: Pick<Endpoint, "secure">): { doSTARTTLS?: true } { return e.secure ? {} : { doSTARTTLS: true }; }

export function credentialDir(): string { return join(lifeosUserDir(), "CONFIG", "CREDENTIALS", "imap"); }

/** Refuse a secret-bearing file anyone but the owner can read. */
function assertPrivate(path: string): void {
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) throw new Error(`${path} is mode ${mode.toString(8)}; chmod 600 it first`);
}

export function resolveAccountFile(account: string | null = ACCOUNT, dir = credentialDir()): string {
  const name = account ?? process.env.LIFEOS_IMAP_ACCOUNT?.trim() ?? null;
  if (name) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`bad account name "${name}"`);
    const p = join(dir, name.endsWith(".json") ? name : `${name}.json`);
    if (!existsSync(p)) throw new Error(`no IMAP account file ${p}`);
    return p;
  }
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
  if (files.length === 1) return join(dir, files[0]!);
  throw new Error(files.length ? `several IMAP accounts in ${dir} (${files.join(", ")}); pass --account <name>` : `no IMAP account in ${dir}; see INSTALL.md in the tool's directory`);
}

export function parseAccount(json: unknown, name: string): ImapAccount {
  const o = json as any;
  const ep = (e: any, what: string): Endpoint => {
    if (!e || typeof e.host !== "string" || !Number.isInteger(e.port)) throw new Error(`account ${name}: ${what} needs host and port`);
    return { host: e.host, port: e.port, secure: e.secure !== false };
  };
  if (!o || typeof o.user !== "string" || !o.user.includes("@")) throw new Error(`account ${name}: "user" must be the login address`);
  if (typeof o.password === "string") throw new Error(`account ${name}: a literal password is refused; use {"warden":…}, {"env":…} or {"file":…}`);
  const pw = o.password;
  if (!pw || !(pw.warden?.item || typeof pw.env === "string" || typeof pw.file === "string")) throw new Error(`account ${name}: "password" source missing`);
  return { name, user: o.user, imap: ep(o.imap, "imap"), smtp: o.smtp ? ep(o.smtp, "smtp") : undefined, from: o.from, copyTo: o.copyTo, password: pw };
}

let accountCache: ImapAccount | null = null;
export function loadAccount(): ImapAccount {
  if (accountCache) return accountCache;
  const file = resolveAccountFile();
  assertPrivate(file);
  return (accountCache = parseAccount(JSON.parse(readFileSync(file, "utf8")), basename(file, ".json")));
}

// ── Warden (a warden-mcp server, directly or behind an authenticating proxy) ────────────────────────────────────────
// One MCP session per credential directory, reused across runs. warden-mcp caps open sessions
// (KEYCHAIN_SESSION_MAX_COUNT, default 32), refuses DELETE on purpose, and frees a session only after its TTL, so a
// session per call fills the cap within a few runs. As observed with warden-mcp (not stated in its README), it
// accepts a client-chosen session id: a request with an unknown id opens a session under that id, already initialized. So the id is kept in a 0600 file and sent as is; a run
// reuses the live session or re-creates it under the same id.
let wardenSession: { url: string; headers: Record<string, string>; nextId: number } | null = null;

export function wardenSessionId(file = join(credentialDir(), ".warden-session")): string {
  try {
    if (existsSync(file)) {
      assertPrivate(file);
      const id = readFileSync(file, "utf8").trim();
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return id;
    }
  } catch { /* fall through: a fresh id */ }
  const id = [4, 2, 2, 2, 6].map((n) => randomBytes(n).toString("hex")).join("-");
  try { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(file, id + "\n", { mode: 0o600 }); chmodSync(file, 0o600); } catch { /* the id still works for this run */ }
  return id;
}

async function wardenPost(body: any): Promise<any> {
  const s = wardenSession!;
  const r = await fetch(s.url, { method: "POST", headers: s.headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000), redirect: "error" });
  const sid = r.headers.get("mcp-session-id");
  if (sid) s.headers["mcp-session-id"] = sid;
  const text = await r.text();
  if (r.status === 429) throw new Error("warden 429: all warden-mcp sessions are in use (they expire after their TTL); try again later");
  if (r.status >= 400) throw new Error(`warden ${r.status}`);
  if (!text) return null;
  const json = text.trimStart().startsWith("{") ? text : text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("");
  return JSON.parse(json);
}

/** The password travels over this URL: https anywhere, plain http only to this machine. */
export function assertWardenUrl(url: string): void {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error("WARDEN_MCP_URL is not a URL"); }
  if (u.protocol === "https:") return;
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]" || u.hostname === "::1";
  if (u.protocol === "http:" && local) return;
  throw new Error("WARDEN_MCP_URL must be https, or http to localhost: the password would cross the network in cleartext");
}

async function wardenCall(tool: string, args: Record<string, unknown>): Promise<any> {
  if (!wardenSession) {
    // warden-mcp itself has no authentication; a token is sent only when a proxy in front of it wants one.
    const token = process.env.WARDEN_BROKER_TOKEN;
    assertWardenUrl(process.env.WARDEN_MCP_URL ?? "http://127.0.0.1:3018/sse");
    wardenSession = { url: process.env.WARDEN_MCP_URL ?? "http://127.0.0.1:3018/sse", nextId: 2,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", Accept: "application/json, text/event-stream", "mcp-session-id": wardenSessionId() } };
  }
  const res = await wardenPost({ jsonrpc: "2.0", id: wardenSession.nextId++, method: "tools/call", params: { name: tool, arguments: args } });
  if (res?.error) throw new Error(`warden ${tool}: ${String(res.error.message ?? "error").slice(0, 160)}`);
  const r = res?.result;
  const text = (r?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
  if (r?.isError) throw new Error(`warden ${tool}: ${text.slice(0, 160)}`);
  if (r?.structuredContent) return r.structuredContent;
  try { return JSON.parse(text); } catch { return text; }
}

/** The item id found by name (or URI). warden-mcp search rows may carry only id + name, without a login block: the
 *  username filter then cannot run here, so the pick comes back unverified and the caller confirms the username with a
 *  second lookup. No name match never falls back to another item. Several matches refuse. */
export function pickWardenItem(rows: any[], item: string, username?: string): { id: string; verified: boolean } {
  const list = (Array.isArray(rows) ? rows : (rows as any)?.items ?? (rows as any)?.results ?? []) as any[];
  // warden-mcp puts username/uris at the top of a row; a raw bw item has them under `login`. Accept both.
  const userOf = (r: any) => r?.username ?? r?.login?.username;
  const urisOf = (r: any) => (r?.uris ?? r?.login?.uris ?? []) as any[];
  const named = list.filter((r) => String(r?.name ?? "").toLowerCase() === item.toLowerCase() || urisOf(r).some((u: any) => String(u?.uri ?? u ?? "").includes(item)));
  const withUser = named.filter((r) => typeof userOf(r) === "string");
  const hits = username && withUser.length ? withUser.filter((r) => userOf(r).toLowerCase() === username.toLowerCase()) : named;
  if (hits.length === 1 && hits[0]?.id) return { id: String(hits[0].id), verified: !username || withUser.length > 0 };
  throw new Error(hits.length ? `Warden has ${hits.length} items for "${item}"${username ? ` / ${username}` : ""}; make the name unique` : `no Warden item "${item}"${username ? ` for ${username}` : ""} (is it in a collection the agent can see?)`);
}

function secretFromResult(r: any): string {
  if (typeof r === "string") return r;
  // warden-mcp: { result: { kind: "password", value, revealed } }
  if (r?.result?.revealed === false) throw new Error("Warden returned a masked password (NOREVEAL is on)");
  const v = r?.result?.value ?? r?.password ?? r?.value ?? r?.secret ?? r?.login?.password;
  if (typeof v !== "string" || !v) throw new Error("Warden returned no password (NOREVEAL on, or the item has none)");
  if (/^\*+$|^\[(redacted|hidden)[^\]]*\]$|^(redacted|hidden)$/i.test(v.trim())) throw new Error("Warden returned a masked password (NOREVEAL is on)");
  return v;
}

/** One KEY=value from dotenv text (the LifeOS secrets file), quotes stripped; null when absent or empty. */
export function dotenvValue(text: string, key: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m && m[1] === key) { const v = m[2]!.trim().replace(/^(["'])(.*)\1$/, "$2"); return v || null; }
  }
  return null;
}

async function resolvePassword(src: PasswordSource): Promise<string> {
  if ("env" in src) {
    // The process env first; else the LifeOS secrets file (~/.claude/.env, mode 0600), which shells do not export.
    let v = process.env[src.env];
    if (!v) {
      const f = process.env.LIFEOS_ENV_FILE ?? join(homedir(), ".claude", ".env");
      if (existsSync(f)) { assertPrivate(f); v = dotenvValue(readFileSync(f, "utf8"), src.env) ?? undefined; }
    }
    if (!v) throw new Error(`password env ${src.env} is not set (process env or ~/.claude/.env)`);
    return v;
  }
  if ("file" in src) { assertPrivate(src.file); return readFileSync(src.file, "utf8").trim(); }
  const rows = await wardenCall("keychain_search_items", { text: src.warden.item, type: "login", limit: 20 });
  const { id, verified } = pickWardenItem(rows, src.warden.item, src.warden.username);
  if (!verified) {
    const u = await wardenCall("keychain_get_username", { term: id });
    const name = typeof u === "string" ? u : u?.result?.value ?? u?.username ?? u?.value ?? u?.login?.username;
    if (String(name ?? "").toLowerCase() !== src.warden.username!.toLowerCase()) throw new Error(`Warden item "${src.warden.item}" has another username than ${src.warden.username}`);
  }
  return secretFromResult(await wardenCall("keychain_get_password", { term: id, reveal: true }));
}

let passwordCache: string | null = null;
const password = async (): Promise<string> => (passwordCache ??= await resolvePassword(loadAccount().password));

// ── IMAP session ───────────────────────────────────────────────────────────────────────────────────────────────────
let clientCache: ImapFlow | null = null;
async function imap(): Promise<ImapFlow> {
  if (clientCache) return clientCache;
  const a = loadAccount();
  const c = new ImapFlow({
    host: a.imap.host, port: a.imap.port, secure: a.imap.secure,
    // Without implicit TLS the upgrade is required, never opportunistic: no STARTTLS means no login.
    ...(imapTlsOptions(a.imap)),
    auth: { user: a.user, pass: await password() },
    logger: false, tls: { rejectUnauthorized: true, servername: a.imap.host },
    clientInfo: { name: "lifeos-imap", version: "1.1.0" },
  });
  c.on("error", () => { /* surfaced through the failing command */ });
  await c.connect();
  return (clientCache = c);
}
async function closeImap(): Promise<void> { if (clientCache) { try { await clientCache.logout(); } catch { /* already gone */ } clientCache = null; } }

export type Folder = { path: string; specialUse?: string; delimiter?: string; flags: string[]; messages?: number; unseen?: number };
let folderCache: Folder[] | null = null;
async function folders(withStatus = false): Promise<Folder[]> {
  if (folderCache && !withStatus) return folderCache;
  const c = await imap();
  const rows = await c.list(withStatus ? { statusQuery: { messages: true, unseen: true } } : {});
  const out = rows.map((m: any) => ({ path: m.path, specialUse: m.specialUse || undefined, delimiter: m.delimiter, flags: [...(m.flags ?? [])], ...(withStatus ? { messages: m.status?.messages, unseen: m.status?.unseen } : {}) }));
  if (!withStatus) folderCache = out;
  return out;
}

const SPECIAL: Record<string, { use: string; names: string[] }> = {
  sent: { use: "\\Sent", names: ["Sent", "Sent Items", "Sent Messages", "INBOX.Sent"] },
  drafts: { use: "\\Drafts", names: ["Drafts", "INBOX.Drafts"] },
  trash: { use: "\\Trash", names: ["Trash", "Deleted Items", "INBOX.Trash"] },
  spam: { use: "\\Junk", names: ["Junk", "Spam", "INBOX.Junk", "INBOX.Spam"] },
  junk: { use: "\\Junk", names: ["Junk", "Spam", "INBOX.Junk", "INBOX.Spam"] },
  archive: { use: "\\Archive", names: ["Archive", "Archives", "INBOX.Archive"] },
};

/** The folder behind a special-use alias: the server's own flag first, then a usual name. */
function specialFolder(all: readonly Folder[], alias: string): Folder | undefined {
  const sp = SPECIAL[alias]!;
  return all.find((f) => f.specialUse === sp.use) ?? all.find((f) => sp.names.some((n) => n.toLowerCase() === f.path.toLowerCase()));
}

/** What in:all covers: every folder that can be opened, except Trash and Junk and whatever sits under them. A server
 *  with an \\All folder (Gmail) already keeps that set in one place, and searching it alone avoids counting twice. */
export function allMailFolders(all: readonly Folder[]): string[] {
  const whole = all.find((f) => f.specialUse === "\\All");
  if (whole) return [whole.path];
  const out = ["trash", "junk"].map((a) => specialFolder(all, a)).filter((f): f is Folder => !!f);
  const excluded = (p: string) => out.some((x) => p === x.path || (x.delimiter ? p.startsWith(x.path + x.delimiter) : false));
  const closed = (f: Folder) => f.flags.some((x) => /^\\(noselect|nonexistent)$/i.test(x));
  return all.filter((f) => !closed(f) && !excluded(f.path)).map((f) => f.path);
}

/** A query folder name to a real path: inbox, a special-use alias, or an existing folder (case-insensitive). */
async function folderPath(spec: string): Promise<string> {
  const s = spec.trim();
  if (s.toLowerCase() === "inbox") return "INBOX";
  const all = await folders();
  const sp = SPECIAL[s.toLowerCase()];
  if (sp) {
    const hit = specialFolder(all, s.toLowerCase());
    if (!hit) throw new Error(`this server has no ${s} folder; create one with: imap.ts folders create <name>`);
    return hit.path;
  }
  const exact = all.find((f) => f.path === s) ?? all.find((f) => f.path.toLowerCase() === s.toLowerCase());
  if (!exact) throw new Error(`no folder "${s}" — see: imap.ts folders`);
  return exact.path;
}

/** Run fn with the folder selected; read-only (EXAMINE) unless write is asked for. */
async function inFolder<T>(path: string, write: boolean, fn: (c: ImapFlow, uidValidity: string) => Promise<T>): Promise<T> {
  const c = await imap();
  const lock = await c.getMailboxLock(path, { readOnly: !write });
  try { return await fn(c, String((c.mailbox as any)?.uidValidity ?? "")); } finally { lock.release(); }
}

// ── ids ────────────────────────────────────────────────────────────────────────────────────────────────────────────
export function formatId(uid: number, folder: string): string { return `${uid}@${folder}`; }
export function parseId(id: string): { uid: number; folder: string } {
  const m = /^(\d+)@(.+)$/.exec(id.trim());
  if (!m) throw new Error(`bad message id "${id}" (expected <uid>@<folder>)`);
  return { uid: Number(m[1]), folder: m[2]! };
}
/** The id list of a flag/move command: every positional argument (spaces and commas both separate ids), with the
 *  `--to <folder>` pair removed. An unknown flag refuses, so no argument is ever dropped silently. */
export function idSpec(args: string[], valueFlags: string[] = []): string {
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (valueFlags.includes(a)) { i++; continue; }
    if (a.startsWith("--")) throw new Error(`unknown option ${a}`);
    pos.push(a);
  }
  return pos.join(",");
}

export function groupIds(spec: string | undefined): Map<string, number[]> {
  const ids = (spec ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!ids.length) throw new Error("no ids");
  const out = new Map<string, number[]>();
  for (const id of ids) { const { uid, folder } = parseId(id); (out.get(folder) ?? out.set(folder, []).get(folder)!).push(uid); }
  return out;
}

// ── query language ─────────────────────────────────────────────────────────────────────────────────────────────────
export type ParsedQuery = { folder: string; search: Record<string, any> };

/** `literal`: a quoted value with no operator in front, so its content is text whatever it looks like ("OR", "a:b"). */
type Token = { text: string; literal: boolean; neg: boolean };
function lex(q: string): Token[] {
  const out: Token[] = [];
  const re = /(-?)([A-Za-z_]+:)?"((?:[^"\\]|\\.)*)"|\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(q))) {
    if (m[3] !== undefined) { out.push({ text: `${m[2] ?? ""}${m[3].replace(/\\(.)/g, "$1")}`, literal: m[2] === undefined, neg: m[1] === "-" }); continue; }
    const neg = m[0].startsWith("-") && m[0].length > 1;
    out.push({ text: neg ? m[0].slice(1) : m[0], literal: false, neg });
  }
  return out;
}
export function tokenize(q: string): string[] { return lex(q).map((t) => (t.neg ? "-" : "") + t.text); }

function day(v: string, what: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error(`${what} needs YYYY-MM-DD, got "${v}"`);
  return new Date(`${v}T00:00:00Z`);
}
function bytes(v: string): number {
  const m = /^(\d+)([kKmM]?)$/.exec(v);
  if (!m) throw new Error(`bad size "${v}"`);
  return Number(m[1]) * (m[2]!.toLowerCase() === "k" ? 1024 : m[2]!.toLowerCase() === "m" ? 1024 * 1024 : 1);
}

/** The query text to a folder plus an imapflow search object. What the language does not have (an unknown operator,
 *  AND, NOT, parentheses, an empty value) is refused, never searched as text or dropped. */
export function parseQuery(q: string, now = new Date()): ParsedQuery {
  let folder: string | null = null;
  const and: Record<string, any>[] = [];
  const text: string[] = [];
  // A OR B OR C collects into one group; `orNext` is set right after an OR, while its right-hand term is awaited.
  const toks = lex(q ?? "");
  const isOr = (t: Token | undefined) => !!t && !t.literal && !t.neg && t.text === "OR";
  let group: Record<string, any>[] | null = null;
  let orNext = false;
  const add = (c: Record<string, any>, before: boolean) => {
    if (before && !orNext) {
      if (group) throw new Error("only one OR group per query (a OR b OR c)");
      group = [];
    }
    if (before || orNext) { group!.push(c); orNext = false; } else and.push(c);
  };
  for (const [i, tok] of toks.entries()) {
    const { neg, text: t } = tok;
    if (isOr(tok)) {
      if (i === 0 || i === toks.length - 1 || isOr(toks[i - 1])) throw new Error('OR needs a term on both sides; to search for the word itself, quote it: "OR"');
      orNext = true; continue;
    }
    const inOr = isOr(toks[i + 1]);
    if (!tok.literal && (t === "AND" || t === "NOT")) throw new Error(`${t} is not an operator here (terms are already ANDed, - negates one); to search for the word itself, quote it: "${t}"`);
    if (!tok.literal && /^[({]/.test(t)) throw new Error(`grouping with ${t[0]} is not supported; OR binds the terms next to it. To search for that text, quote it`);
    const m = tok.literal ? null : /^([A-Za-z_]+):(.*)$/s.exec(t);
    let c: Record<string, any> | null = null;
    if (!m) {
      if (!t) throw new Error("empty search term");
      if (neg) add({ not: { body: t } }, inOr); else if (inOr || orNext) add({ text: t }, inOr); else text.push(t);
      continue;
    }
    const [, op, v] = [m[0], m[1]!.toLowerCase(), m[2]!];
    // imapflow drops a term with an empty value, which would widen the search to everything the other terms match.
    if (!v) throw new Error(`${op}: needs a value`);
    switch (op) {
      case "in": 
        if (neg) throw new Error("-in: is not supported");
        if (inOr || orNext) throw new Error("in: cannot be part of an OR; use in:all, or one search per folder");
        if (folder !== null) throw new Error("the query repeats in:; use one folder, or in:all");
        folder = v; continue;
      case "from": case "to": case "cc": case "bcc": case "subject": case "body": c = { [op]: v }; break;
      case "text": c = { text: v }; break;
      case "since": case "after": c = { since: day(v, op) }; break;
      case "before": c = { before: day(v, op) }; break;
      case "on": c = { on: day(v, op) }; break;
      case "newer_than": case "older_than": {
        const n = /^(\d+)d$/.exec(v); if (!n) throw new Error(`${op} needs <N>d`);
        const d = new Date(now.getTime() - Number(n[1]) * 86_400_000);
        c = op === "newer_than" ? { since: d } : { before: d }; break;
      }
      case "is": {
        const map: Record<string, Record<string, boolean>> = { unread: { seen: false }, read: { seen: true }, starred: { flagged: true }, flagged: { flagged: true }, answered: { answered: true }, draft: { draft: true } };
        if (!map[v.toLowerCase()]) throw new Error(`unknown is:${v}`);
        c = map[v.toLowerCase()]!; break;
      }
      case "larger": c = { larger: bytes(v) }; break;
      case "smaller": c = { smaller: bytes(v) }; break;
      case "msgid": c = { header: { "message-id": v } }; break;
      case "header": {
        const h = /^([!-9;-~]+)=(.*)$/.exec(v); if (!h) throw new Error("header: needs Name=value");
        c = { header: { [h[1]!.toLowerCase()]: h[2]! } }; break;
      }
      default: throw new Error(`unknown search operator "${op}:" (see imap.ts header)`);
    }
    add(neg ? { not: c } : c, inOr);
  }
  if (group) and.push({ or: group });
  if (text.length) and.push({ text: text.join(" ") });
  // imapflow ANDs every key of one search object, so each key can appear once. header: terms merge (each header name
  // is its own key inside); any other repeated term, or a second negation, is refused rather than silently dropped.
  const search: Record<string, any> = {};
  for (const c of and) {
    const k = Object.keys(c)[0]!;
    if (k === "header") {
      for (const h of Object.keys(c.header)) if (search.header && h in search.header) throw new Error(`the query repeats header "${h}"`);
      search.header = { ...(search.header ?? {}), ...c.header };
      continue;
    }
    if (k in search) throw new Error(k === "not" ? "only one negated term per query" : `the query repeats "${k}"; use one ${k} term`);
    Object.assign(search, c);
  }
  const any = Object.keys(search).length > 0;
  if (!any) search.all = true;
  // Server-side filters file mail into folders, so a search that names no folder looks everywhere. No terms: the inbox.
  return { folder: folder ?? (any ? "all" : "inbox"), search };
}

// ── message projections ────────────────────────────────────────────────────────────────────────────────────────────
const addr = (a: any): string => (a?.name ? `${a.name} <${a.address ?? ""}>` : a?.address ?? "");
const addrs = (l: any[] | undefined): string => (l ?? []).map(addr).filter(Boolean).join(", ");
const iso = (d: unknown): string => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : "");
const parsedAddrs = (a: AddressObject | AddressObject[] | undefined): string => (a ? (Array.isArray(a) ? a.map((x) => x.text).join(", ") : a.text) : "");

/** Header values by lower-case name from a raw header block (unfolded). */
export function headerMap(raw: Buffer | string | undefined): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!raw) return out;
  const lines = String(raw).split(/\r?\n/);
  let cur: [string, string] | null = null;
  const push = () => { if (cur) (out.get(cur[0]) ?? out.set(cur[0], []).get(cur[0])!).push(cur[1].trim()); };
  for (const l of lines) {
    if (/^[ \t]/.test(l) && cur) { cur[1] += ` ${l.trim()}`; continue; }
    push(); cur = null;
    const m = /^([!-9;-~]+):(.*)$/.exec(l);
    if (m) cur = [m[1]!.toLowerCase(), m[2]!];
  }
  push();
  return out;
}

function htmlToText(html: string): string {
  return html.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'").replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, "\n\n").trim();
}

async function rawMessage(id: string): Promise<{ raw: Buffer; uidValidity: string; folder: string; uid: number; flags: string[] }> {
  const { uid, folder } = parseId(id);
  return inFolder(folder, false, async (c, uidValidity) => {
    const m: any = await c.fetchOne(String(uid), { source: true, flags: true }, { uid: true });
    if (!m?.source) throw new Error(`message ${id} not found`);
    return { raw: m.source as Buffer, uidValidity, folder, uid, flags: [...(m.flags ?? [])] };
  });
}

/** The full projection of one message, the IMAP counterpart of gmail.ts fetchWithParts. */
export async function projectParsed(id: string, p: ParsedMail, raw: Buffer, extra: Record<string, unknown> = {}) {
  const hm = headerMap(raw.subarray(0, Math.max(0, raw.indexOf("\r\n\r\n") >= 0 ? raw.indexOf("\r\n\r\n") : raw.indexOf("\n\n"))));
  const text = p.text ?? "";
  const html = typeof p.html === "string" ? p.html : "";
  return {
    id, ...extra,
    messageId: p.messageId ?? "", from: parsedAddrs(p.from), to: parsedAddrs(p.to), cc: parsedAddrs(p.cc), bcc: parsedAddrs(p.bcc),
    subject: p.subject ?? "", date: iso(p.date), replyTo: parsedAddrs(p.replyTo), inReplyTo: p.inReplyTo ?? "",
    references: Array.isArray(p.references) ? p.references.join(" ") : p.references ?? "",
    textRaw: text, htmlRaw: html, body: (text || htmlToText(html)).trim(),
    attachments: (p.attachments ?? []).map((a, i) => ({ index: i, filename: a.filename ?? "", mimeType: a.contentType, size: a.size, contentId: a.cid ?? null, inline: a.contentDisposition === "inline" })),
    listId: hm.get("list-id")?.[0] ?? "", listUnsubscribe: hm.get("list-unsubscribe")?.[0] ?? "",
    authResults: hm.get("authentication-results") ?? [],
  };
}

async function body(id: string) {
  const r = await rawMessage(id);
  const p = await simpleParser(r.raw);
  return { parsed: p, raw: r.raw, view: await projectParsed(id, p, r.raw, { folder: r.folder, uid: r.uid, uidValidity: r.uidValidity, flags: r.flags }) };
}

/** UID SEARCH in the selected folder. imapflow answers `false` when the server refuses a search; that is an error
 *  here, because an empty result would read as "no such mail". */
async function uidSearch(c: ImapFlow, folder: string, search: Record<string, any>): Promise<number[]> {
  const found = await c.search(search, { uid: true });
  if (!Array.isArray(found)) throw new Error(`the server refused this search in ${folder}`);
  return found as number[];
}

type Hit = { folder: string; uid: number };
const chunks = <T>(l: T[], n: number): T[][] => Array.from({ length: Math.ceil(l.length / n) }, (_, i) => l.slice(i * n, (i + 1) * n));

async function searchFolders(q: string): Promise<{ folder: string; uids: number[] }[]> {
  const pq = parseQuery(q);
  const places = pq.folder.toLowerCase() === "all" ? allMailFolders(await folders()) : [await folderPath(pq.folder)];
  const out: { folder: string; uids: number[] }[] = [];
  for (const folder of places) {
    const uids = await inFolder(folder, false, (c) => uidSearch(c, folder, pq.search));
    if (uids.length) out.push({ folder, uids });
  }
  return out;
}

/** The newest `max` matches. Within one folder that is UID order; UIDs of different folders say nothing about each
 *  other, so matches from several folders are ordered by the date the server received them. */
async function searchHits(q: string, max: number): Promise<Hit[]> {
  const found = await searchFolders(q);
  if (found.length <= 1) return (found[0]?.uids ?? []).sort((a, b) => b - a).slice(0, max).map((uid) => ({ folder: found[0]!.folder, uid }));
  const dated: (Hit & { ts: number })[] = [];
  for (const { folder, uids } of found) await inFolder(folder, false, async (c) => {
    for (const part of chunks(uids, 1000)) for await (const m of c.fetch(part.join(","), { uid: true, internalDate: true }, { uid: true })) {
      dated.push({ folder, uid: m.uid, ts: new Date((m as any).internalDate ?? 0).getTime() || 0 });
    }
  });
  return newestFirst(dated).slice(0, max).map(({ folder, uid }) => ({ folder, uid }));
}
export function newestFirst<T extends Hit & { ts: number }>(l: readonly T[]): T[] {
  return [...l].sort((a, b) => b.ts - a.ts || a.folder.localeCompare(b.folder) || b.uid - a.uid);
}

const LIST_HEADERS = ["authentication-results", "list-id", "list-unsubscribe"];

async function listRows(q: string, max: number, snippet: boolean): Promise<any[]> {
  const hits = await searchHits(q, max);
  const perFolder = new Map<string, number[]>();
  for (const h of hits) (perFolder.get(h.folder) ?? perFolder.set(h.folder, []).get(h.folder)!).push(h.uid);
  const rows = new Map<string, any>();
  for (const [folder, uids] of perFolder) await inFolder(folder, false, async (c, uidValidity) => {
    for await (const m of c.fetch(uids.join(","), { uid: true, envelope: true, flags: true, internalDate: true, size: true, headers: LIST_HEADERS, ...(snippet ? { source: { start: 0, maxLength: 16384 } } : {}) } as any, { uid: true })) {
      const e: any = (m as any).envelope ?? {};
      const hm = headerMap((m as any).headers);
      let snip = "";
      if (snippet && (m as any).source) {
        try { const p = await simpleParser((m as any).source); snip = (p.text || htmlToText(typeof p.html === "string" ? p.html : "")).replace(/\s+/g, " ").trim().slice(0, 160); } catch { snip = ""; }
      }
      const id = formatId(m.uid, folder);
      rows.set(id, {
        id, folder, uid: m.uid, uidValidity, flags: [...((m as any).flags ?? [])],
        messageId: e.messageId ?? "", from: addrs(e.from), to: addrs(e.to), subject: e.subject ?? "",
        date: iso(e.date) || iso((m as any).internalDate), size: (m as any).size ?? 0,
        ...(snippet ? { snippet: snip } : {}), authResults: hm.get("authentication-results") ?? [],
      });
    }
  });
  return hits.map((h) => rows.get(formatId(h.uid, h.folder))).filter(Boolean);
}

async function fetchMin(id: string) {
  const { uid, folder } = parseId(id);
  return inFolder(folder, false, async (c) => {
    const m: any = await c.fetchOne(String(uid), { envelope: true, headers: LIST_HEADERS }, { uid: true });
    if (!m) throw new Error(`message ${id} not found`);
    const hm = headerMap(m.headers);
    return { id, from: addrs(m.envelope?.from), subject: m.envelope?.subject ?? "", date: iso(m.envelope?.date), list_id: hm.get("list-id")?.[0] ?? "", list_unsubscribe: hm.get("list-unsubscribe")?.[0] ?? "" };
  });
}

/** The conversation around one message: every message sharing its thread root, in every folder but Trash and Junk, plus its own. */
async function thread(id: string) {
  const { view } = await body(id);
  const refs = String(view.references).split(/\s+/).filter(Boolean);
  const root = refs[0] || view.inReplyTo || view.messageId;
  if (!root) return { id, messages: [view] };
  const places = new Set<string>([parseId(id).folder, ...allMailFolders(await folders())]);
  const seen = new Set<string>();
  const out: any[] = [];
  for (const folder of places) {
    await inFolder(folder, false, async (c) => {
      const uids = await uidSearch(c, folder, { or: [{ header: { "message-id": root } }, { header: { references: root } }, { header: { "in-reply-to": root } }] });
      if (!uids.length) return;
      for await (const m of c.fetch(uids.join(","), { uid: true, envelope: true, flags: true }, { uid: true })) {
        const e: any = (m as any).envelope ?? {};
        const key = e.messageId || `${folder}:${m.uid}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ id: formatId(m.uid, folder), folder, messageId: e.messageId ?? "", from: addrs(e.from), to: addrs(e.to), subject: e.subject ?? "", date: iso(e.date), flags: [...((m as any).flags ?? [])] });
      }
    });
  }
  out.sort((a, b) => a.date.localeCompare(b.date));
  return { id, root, messages: out };
}

// ── write operations ───────────────────────────────────────────────────────────────────────────────────────────────
const FLAG_VERBS: Record<string, [string, "add" | "remove"]> = {
  read: ["\\Seen", "add"], unread: ["\\Seen", "remove"], star: ["\\Flagged", "add"], unstar: ["\\Flagged", "remove"], answered: ["\\Answered", "add"],
};
const MOVE_VERBS: Record<string, { to: string; onlyFrom?: string }> = {
  archive: { to: "archive" }, inbox: { to: "inbox" }, spam: { to: "spam" }, unspam: { to: "inbox", onlyFrom: "spam" },
  trash: { to: "trash" }, untrash: { to: "inbox", onlyFrom: "trash" },
};

/** Refuse before changing anything when an id no longer exists (moved, deleted, or UIDVALIDITY changed). IMAP STORE
 *  and MOVE on an absent UID succeed silently, so without this a stale id looks done. */
async function assertIdsExist(groups: Map<string, number[]>): Promise<void> {
  const missing: string[] = [];
  for (const [folder, uids] of groups) {
    await inFolder(folder, false, async (c) => {
      const found = new Set(((await c.search({ uid: uids.join(",") }, { uid: true })) || []) as number[]);
      for (const u of uids) if (!found.has(u)) missing.push(formatId(u, folder));
    });
  }
  if (missing.length) throw new Error(`no such message: ${missing.join(",")} (moved or deleted? list again); nothing changed`);
}

async function flagIds(spec: string, flag: string, op: "add" | "remove"): Promise<number> {
  let n = 0;
  await assertIdsExist(groupIds(spec));
  for (const [folder, uids] of groupIds(spec)) {
    await inFolder(folder, true, async (c) => { op === "add" ? await c.messageFlagsAdd(uids.join(","), [flag], { uid: true }) : await c.messageFlagsRemove(uids.join(","), [flag], { uid: true }); });
    n += uids.length;
  }
  return n;
}

async function moveIds(spec: string, toSpec: string, onlyFrom?: string): Promise<{ moved: number; to: string; map: Record<string, string> }> {
  const to = await folderPath(toSpec);
  const from = onlyFrom ? await folderPath(onlyFrom) : null;
  const map: Record<string, string> = {};
  let moved = 0;
  await assertIdsExist(groupIds(spec));
  // Judge the whole list first: one id in the wrong folder refuses the command before anything has moved.
  for (const [folder, uids] of groupIds(spec)) {
    if (from && folder !== from) throw new Error(`${uids.map((u) => formatId(u, folder)).join(",")} is not in ${from}; nothing moved`);
  }
  for (const [folder, uids] of groupIds(spec)) {
    if (folder === to) continue;
    await inFolder(folder, true, async (c) => {
      const r: any = await c.messageMove(uids.join(","), to, { uid: true });
      for (const [a, b] of r?.uidMap ?? []) map[formatId(a, folder)] = formatId(b, to);
    });
    moved += uids.length;
  }
  return { moved, to, map };
}

// ── composing + sending ────────────────────────────────────────────────────────────────────────────────────────────
type SendOpts = { to: string; subject: string; body: string; html?: boolean; cc?: string; bcc?: string; from?: string; replyTo?: string; inReplyTo?: string; references?: string; attachments?: string[]; noCopy?: boolean };

/** Remove one draft and only that draft. With UIDPLUS the server expunges exactly this UID. Without it a plain
 *  EXPUNGE would also remove every other message flagged \\Deleted in the folder, so the draft is only flagged. */
async function removeDraft(c: ImapFlow, uid: number): Promise<"expunged" | "flagged"> {
  if ((c as any).capabilities?.has?.("UIDPLUS")) { await c.messageDelete(String(uid), { uid: true }); return "expunged"; }
  await c.messageFlagsAdd(String(uid), ["\\Deleted"], { uid: true });
  return "flagged";
}

/** The standing copy address: the account's copyTo, else LIFEOS_EMAIL_COPY_TO, else the login itself. */
export function copyAddress(a: Pick<ImapAccount, "copyTo" | "user">): string { return (a.copyTo || process.env.LIFEOS_EMAIL_COPY_TO || a.user).trim(); }

/** The two switches gmail.ts honours: LIFEOS_NO_OUTBOUND (a run that reads strangers' mail) and LIFEOS_MAIL_READONLY
 *  (set by the LifeOS job runner for models under an allow contract). Either one makes the run read-only. */
function readOnlySwitch(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.LIFEOS_NO_OUTBOUND === "1" ? "LIFEOS_NO_OUTBOUND" : env.LIFEOS_MAIL_READONLY === "1" ? "LIFEOS_MAIL_READONLY" : null;
}
function refuseWhenNoOutbound(): void {
  const sw = readOnlySwitch();
  if (sw) throw new Error(`refused: this run has no outbound (${sw}=1); nothing sent`);
}

/** The verbs that only read a mailbox. Everything else writes it or sends from it. */
const READ_VERBS: ReadonlySet<string> = new Set(["profile", "count", "ids", "list", "threads", "fetch", "fetchfull", "fetchall", "body", "attach", "thread", "sent-meta"]);
/** Why a verb may not run in a read-only run, or null when it may. Mirrors gmail.ts `noOutboundVerbRefusal`: such a
 *  run reads the mailbox and nothing else, so no send, no draft, no flag change, no move, no trash, no new folder.
 *  The list names what may run, so a verb added later is refused until someone decides it is a read. Pure. */
export function readOnlyVerbRefusal(cmd: string | undefined, args: readonly string[], env: NodeJS.ProcessEnv = process.env): string | null {
  const sw = readOnlySwitch(env);
  if (!sw) return null;
  if (cmd !== undefined && READ_VERBS.has(cmd)) return null;
  if ((cmd === "folders" || cmd === "labels") && args[0] !== "create") return null;
  if (cmd === "drafts" && (args[0] === undefined || args[0] === "list" || args[0] === "get")) return null;
  const verb = [cmd, cmd === "drafts" || cmd === "folders" || cmd === "labels" ? args[0] : undefined].filter(Boolean).join(" ") || "(no command)";
  return `refused: this run has no outbound and no mailbox writes (${sw}=1); "${verb}" is not a read`;
}

/** The inverse of gmail.ts canonicalSendText, read into composer fields. Unknown headers refuse. */
export function parseCanonical(text: string): SendOpts & { attachmentNames: string[] } {
  const cut = text.indexOf("\n\n");
  if (cut < 0) throw new Error("proofed text has no header block; nothing sent");
  const o: SendOpts & { attachmentNames: string[] } = { to: "", subject: "", body: text.slice(cut + 2), attachmentNames: [] };
  for (const line of text.slice(0, cut).split("\n")) {
    const m = line.match(/^([A-Za-z-]+): ?(.*)$/);
    if (!m) throw new Error("proofed text has a malformed header; nothing sent");
    const v = m[2]!;
    switch (m[1]) {
      case "From": o.from = v; break; case "To": o.to = v; break; case "Cc": o.cc = v; break; case "Bcc": o.bcc = v; break;
      case "Reply-To": o.replyTo = v; break; case "In-Reply-To": o.inReplyTo = v; break; case "References": o.references = v; break;
      case "Subject": o.subject = v; break;
      case "Content-Type": if (v !== "text/html") throw new Error("proofed text has an unknown content type; nothing sent"); o.html = true; break;
      case "Attachment-Name": { const n = JSON.parse(v); if (typeof n !== "string") throw new Error("bad attachment name; nothing sent"); o.attachmentNames.push(assertSafeAttachmentName(n)); break; }
      default: throw new Error(`proofed text has an unknown header ${m[1]}; nothing sent`);
    }
  }
  return o;
}

function messageIdFor(from: string): string {
  const dom = (parseAddressList(from) ?? [])[0]?.split("@")[1] ?? "localhost";
  return `<${Date.now().toString(36)}.${randomBytes(8).toString("hex")}@${dom}>`;
}

/** RFC 5322 bytes for composer fields. keepBcc keeps the Bcc header (for the Sent and Drafts copies only). */
export async function compose(o: SendOpts & { attachmentNames?: string[]; messageId?: string; date?: Date }, keepBcc: boolean): Promise<Buffer> {
  const files = o.attachments ?? [];
  const names = o.attachmentNames?.length ? o.attachmentNames : files.map((f) => basename(f));
  if (names.length !== files.length) throw new Error("attachment names do not match the attachments; nothing sent");
  const mail = new MailComposer({
    from: o.from, to: o.to, cc: o.cc || undefined, bcc: o.bcc || undefined, replyTo: o.replyTo || undefined,
    inReplyTo: o.inReplyTo || undefined, references: o.references || undefined, subject: o.subject,
    ...(o.html ? { html: o.body } : { text: o.body }),
    attachments: files.map((f, i) => ({ filename: names[i], content: readFileSync(f) })),
    messageId: o.messageId, date: o.date ?? new Date(),
  }).compile();
  mail.keepBcc = keepBcc;
  const built = await new Promise<Buffer>((res, rej) => mail.build((e: Error | null, b: Buffer) => (e ? rej(e) : res(b))));
  // MailComposer leaves the text body's bare LFs in place. RFC 5322 wants CRLF only; the SMTP stream fixes this on the
  // wire, but the Sent APPEND does not, and a strict server rejects bare LF. Every part is 7-bit encoded, so latin1 is lossless.
  return Buffer.from(built.toString("latin1").replace(/\r?\n/g, "\r\n"), "latin1");
}

/** Every envelope recipient of a send: To, Cc and Bcc, bare and lower-case. */
function envelopeOf(o: Pick<SendOpts, "to" | "cc" | "bcc">): string[] {
  const out: string[] = [];
  for (const [k, v] of [["To", o.to], ["Cc", o.cc], ["Bcc", o.bcc]] as const) {
    const l = parseAddressList(v);
    if (l === null) throw new Error(`${k} header is malformed or ambiguous; nothing sent`);
    out.push(...l);
  }
  if (!out.length) throw new Error("no recipients; nothing sent");
  return [...new Set(out)];
}

/** Remove every top-level Bcc header (with continuation lines) from raw message bytes; the body is untouched. */
export function stripBcc(raw: Buffer): Buffer {
  const s = raw.toString("latin1");
  const m = /\r?\n\r?\n/.exec(s);
  const head = m ? s.slice(0, m.index) : s;
  const rest = m ? s.slice(m.index) : "";
  const nl = head.includes("\r\n") ? "\r\n" : "\n";
  const kept: string[] = [];
  let skipping = false;
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line)) { if (!skipping) kept.push(line); continue; }
    skipping = /^bcc:/i.test(line);
    if (!skipping) kept.push(line);
  }
  return Buffer.from(kept.join(nl) + rest, "latin1");
}

export type ImapSendDeps = {
  gate?: GateDeps;
  /** Test seam: replaces the SMTP submission. */
  smtpSend?: (envelope: { from: string; to: string[] }, raw: Buffer) => Promise<{ messageId?: string; accepted?: string[]; rejected?: string[] }>;
  /** Test seam: replaces the APPEND of the Sent copy. */
  saveSent?: (raw: Buffer) => Promise<string | null>;
  account?: ImapAccount;
};

async function smtpSubmit(a: ImapAccount, envelope: { from: string; to: string[] }, raw: Buffer) {
  if (!a.smtp) throw new Error(`account ${a.name} has no "smtp" endpoint; nothing sent`);
  const t = nodemailer.createTransport({ host: a.smtp.host, port: a.smtp.port, secure: a.smtp.secure, requireTLS: !a.smtp.secure, auth: { user: a.user, pass: await password() }, tls: { rejectUnauthorized: true, servername: a.smtp.host } });
  try {
    const info: any = await t.sendMail({ envelope, raw });
    if (info.rejected?.length) throw new Error(`server rejected ${info.rejected.length} recipient(s)`);
    return { messageId: info.messageId, accepted: info.accepted, rejected: info.rejected };
  } finally { t.close(); }
}

async function appendTo(special: "sent" | "drafts", raw: Buffer, flags: string[]): Promise<string | null> {
  const path = await folderPath(special);
  const r: any = await (await imap()).append(path, raw, flags);
  return r?.uid ? formatId(r.uid, path) : null;
}

/** Send one message: proofed by SendGate on the canonical text, composed from the proofed copy, submitted over SMTP. */
export async function sendMessage(opts: SendOpts & { dryRun?: boolean; saveSent?: boolean }, deps: ImapSendDeps = {}): Promise<any> {
  refuseWhenNoOutbound();
  const a = deps.account ?? loadAccount();
  opts = { ...opts, from: opts.from || a.from || a.user };
  envelopeOf(opts);
  const own = [copyAddress(a), a.user];
  const toPrincipal = allRecipientsArePrincipal(opts, own);
  opts = withPrincipalCopy(opts, copyAddress(a));
  const attachPaths = (opts.attachments ?? []).map((f) => resolve(f));
  for (const f of attachPaths) if (!existsSync(f)) throw new Error(`attachment not found: ${f}`);
  const canonical = canonicalSendText({ ...opts, attachments: attachPaths });
  if (opts.dryRun) {
    const preview = await compose({ ...parseCanonical(canonical), attachments: attachPaths }, false);
    return { dryRun: true, envelope: { from: (parseAddressList(opts.from!) ?? [a.user])[0], to: envelopeOf(opts) }, rfc822_preview: preview.toString("utf8").slice(0, 600) };
  }
  const messageId = messageIdFor(opts.from!);
  const sent = await gatedTransmit(
    { channel: "imap", destination: "send", body: canonical, recipientClass: "email", attachments: attachPaths, toPrincipal, voiceText: opts.html ? htmlToText(opts.body) : opts.body } as any,
    async (g) => {
      const bodyItem = g.items.find((i) => i.role === "body");
      if (!bodyItem) throw new Error("gate returned no body item; nothing sent");
      const bodyBytes = readFileSync(bodyItem.file);
      if (createHash("sha256").update(bodyBytes).digest("hex") !== bodyItem.sha256) throw new Error("proofed body copy changed; nothing sent");
      const atts = g.items.filter((i) => i.role === "attachment");
      for (const x of atts) if (createHash("sha256").update(readFileSync(x.file)).digest("hex") !== x.sha256) throw new Error("proofed attachment copy changed; nothing sent");
      // Built from the proofed copies only: the canonical text read back, the proofed attachment files.
      const fields = parseCanonical(bodyBytes.toString("utf8"));
      if (fields.attachmentNames.length !== atts.length) throw new Error("proofed attachment names do not match the attachments; nothing sent");
      const date = new Date();
      const base = { ...fields, attachments: atts.map((x) => x.file), messageId, date };
      const wire = await compose(base, false);
      const env = { from: (parseAddressList(fields.from) ?? [])[0] ?? a.user, to: envelopeOf(fields) };
      const res = await (deps.smtpSend ?? ((e, r) => smtpSubmit(a, e, r)))(env, wire);
      let sentCopy: string | null = null;
      if (opts.saveSent !== false) {
        try { sentCopy = await (deps.saveSent ?? ((r) => appendTo("sent", r, ["\\Seen"])))(await compose(base, true)); }
        catch (e) { console.error(`sent, but the Sent copy was not stored: ${e instanceof Error ? e.message.slice(0, 120) : "error"}`); }
      }
      return { ...res, messageId, sentCopy };
    },
    deps.gate,
  );
  if (!sent.ok) throw new Error(formatBlocked(sent, "imap"));
  for (const fl of sent.gate.flags) console.error(`unearned flag, not blocking: ${fl.check}: ${String(fl.message).replace(/\s+/g, " ").slice(0, 160)}`);
  await recordSentMail({ to: opts.to, cc: opts.cc, bcc: opts.bcc, subject: opts.subject, messageId: sent.result?.messageId }, { mailbox: `imap-${a.name}` });
  return sent.result;
}

/** A stored draft read whole, in the shape gmail.ts canonicalDraftText proofs. */
async function readDraft(id: string) {
  const r = await rawMessage(id);
  const draftsPath = await folderPath("drafts");
  if (r.folder !== draftsPath) throw new Error(`${id} is not in ${draftsPath}; nothing sent`);
  return { parts: await draftParts(r.raw, `${id}#${r.uidValidity}`), raw: r.raw, flags: r.flags };
}

/** A draft flagged \\Deleted was already sent or deleted (on a server without UIDPLUS a sent draft is flagged, not
 *  expunged, and stays in the folder). Sending it would send the same message twice. */
export function assertDraftSendable(id: string, flags: readonly string[]): void {
  if (flags.some((f) => f.toLowerCase() === "\\deleted")) throw new Error(`draft ${id} is flagged deleted (already sent or deleted); nothing sent`);
}

/** What the proof judges for a stored draft. Every MIME leaf lands in exactly one of text, html or atts: mailparser
 *  hands any part that is not the plain or HTML body (a calendar part, an AMP part, an embedded message, a file) to
 *  `attachments`, so nothing in the snapshot goes out unproofed. The tests pin that behaviour. */
export async function draftParts(raw: Buffer, messageId: string) {
  const p = await simpleParser(raw);
  const { wire, envelope } = rawSnapshotMetadata(raw);
  const hm = headerMap(raw.subarray(0, raw.indexOf("\r\n\r\n") >= 0 ? raw.indexOf("\r\n\r\n") : raw.indexOf("\n\n")));
  const h = (n: string) => (hm.get(n) ?? []).join(", ");
  return {
    headers: { from: h("from"), to: h("to"), cc: h("cc"), bcc: h("bcc"), replyTo: h("reply-to"), inReplyTo: h("in-reply-to"), references: h("references"), subject: p.subject ?? "" },
    text: p.text ?? "", html: typeof p.html === "string" ? p.html : "",
    atts: (p.attachments ?? []).map((x) => ({ name: x.filename ?? "attachment", bytes: x.content as Buffer })),
    messageId, raw, wire, envelope,
  };
}

/** Send a stored draft: the proof covers every header, part and attachment of the snapshot that is transmitted. */
export async function sendDraft(id: string, deps: ImapSendDeps = {}): Promise<any> {
  refuseWhenNoOutbound();
  const a = deps.account ?? loadAccount();
  const first = await readDraft(id);
  assertDraftSendable(id, first.flags);
  if (!first.parts.envelope.length) throw new Error("draft has no recipients; nothing sent");
  const dir = mkdtempSync(join(tmpdir(), "imap-draft-"));
  chmodSync(dir, 0o700);
  try {
    const files = first.parts.atts.map((x, i) => { const f = join(dir, `${i}-${x.name.replace(/[^A-Za-z0-9._-]/g, "_")}`); writeFileSync(f, x.bytes, { mode: 0o600 }); return f; });
    const text = canonicalDraftText(first.parts as any);
    const sent = await gatedTransmit(
      { channel: "imap", destination: "send", body: text, recipientClass: "email", attachments: files, toPrincipal: draftToPrincipal(first.parts, [copyAddress(a), a.user]), voiceText: first.parts.text || htmlToText(first.parts.html) } as any,
      async () => {
        const again = await readDraft(id);
        assertDraftSendable(id, again.flags);
        if (canonicalDraftText(again.parts as any) !== text) throw new Error("the draft changed after it was proofed; nothing sent");
        // The proofed snapshot itself goes out, minus its Bcc header (a Bcc header on the wire would show every
        // blind recipient to everyone). The envelope is the snapshot's own To/Cc/Bcc, as the proof judged it.
        const fromAddr = (parseAddressList(first.parts.headers.from) ?? [])[0] ?? a.user;
        const res = await (deps.smtpSend ?? ((e, r) => smtpSubmit(a, e, r)))({ from: fromAddr, to: [...new Set(first.parts.envelope)] }, stripBcc(first.raw));
        let sentCopy: string | null = null;
        try { sentCopy = await (deps.saveSent ?? ((r) => appendTo("sent", r, ["\\Seen"])))(first.raw); } catch (e) { console.error(`sent, but the Sent copy was not stored: ${e instanceof Error ? e.message.slice(0, 120) : "error"}`); }
        let draft: "expunged" | "flagged" | "kept" = "kept";
        try { const { uid, folder } = parseId(id); draft = await inFolder(folder, true, (c) => removeDraft(c, uid)); }
        catch (e) { console.error(`sent, but draft ${id} could not be deleted: ${e instanceof Error ? e.message.slice(0, 120) : "error"}`); }
        return { ...res, sentCopy, draft };
      },
      deps.gate,
    );
    if (!sent.ok) throw new Error(formatBlocked(sent, "imap"));
    const h = first.parts.headers;
    await recordSentMail({ to: h.to, cc: h.cc, bcc: h.bcc, subject: h.subject, messageId: sent.result?.messageId }, { mailbox: `imap-${a.name}` });
    return sent.result;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ── CLI plumbing ───────────────────────────────────────────────────────────────────────────────────────────────────
function parseSendArgs(argv: string[]): SendOpts & { bodyFile?: string; bodyStdin?: boolean; replyToId?: string; dryRun?: boolean; saveSent?: boolean } {
  const out: any = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const nxt = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    switch (a) {
      case "--to": out.to = nxt(); break; case "--subject": out.subject = nxt(); break;
      case "--body-file": out.bodyFile = nxt(); break; case "--body-stdin": out.bodyStdin = true; break;
      case "--html": out.html = true; break; case "--cc": out.cc = nxt(); break; case "--bcc": out.bcc = nxt(); break;
      case "--from": out.from = nxt(); break; case "--reply-to": out.replyTo = nxt(); break;
      case "--reply-to-id": out.replyToId = nxt(); break; case "--in-reply-to": out.inReplyTo = nxt(); break;
      case "--references": out.references = nxt(); break; case "--dry-run": out.dryRun = true; break;
      case "--attach": (out.attachments ??= []).push(nxt()); break; case "--no-copy": out.noCopy = true; break;
      case "--no-save-sent": out.saveSent = false; break;
      default: throw new Error(`unknown arg: ${a}`);
    }
  }
  return out;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function sendInputs(argv: string[]) {
  const o = parseSendArgs(argv);
  if (!o.to) throw new Error("--to required");
  if (!o.bodyFile && !o.bodyStdin) throw new Error("--body-file or --body-stdin required");
  const text = o.bodyStdin ? await readStdin() : readFileSync(o.bodyFile!, "utf8");
  if (o.replyToId) {
    const { view } = await body(o.replyToId);
    if (!view.messageId) throw new Error(`could not find Message-ID on ${o.replyToId}`);
    o.inReplyTo ??= view.messageId;
    o.references ??= [view.references, view.messageId].filter(Boolean).join(" ");
    if (!o.subject) o.subject = /^re:/i.test(view.subject) ? view.subject : `Re: ${view.subject}`;
  }
  if (!o.subject) throw new Error("--subject required (or --reply-to-id to inherit)");
  return { ...o, body: text };
}

const flagArg = (argv: string[], name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const maxArg = (v: string | undefined, d: number) => { if (v === undefined || v.startsWith("--")) return d; const n = parseInt(v, 10); if (!Number.isInteger(n) || n < 1) throw new Error(`bad max "${v}"`); return n; };
/** The query and max of a search command. A query typed without quotes arrives as several arguments; running only its
 *  first word would look like an answer, so that refuses. */
export function queryArgs(args: readonly string[], maxDefault: number | null): { q: string; max: number } {
  const pos = args.filter((a) => a !== "--snippet");
  if (pos.length > (maxDefault === null ? 1 : 2)) throw new Error(`too many arguments; put the whole query in quotes: "${pos.join(" ")}"`);
  return { q: pos[0] ?? "in:inbox", max: maxDefault === null ? Number.MAX_SAFE_INTEGER : maxArg(pos[1], maxDefault) };
}
/** The usage text is the comment block at the top of this file, so there is one copy of it. */
export function usageText(source = readFileSync(import.meta.path, "utf8")): string {
  const lines = source.split("\n");
  const from = lines.findIndex((l) => l.startsWith("// imap.ts"));
  const to = lines.findIndex((l, i) => i > from && !l.startsWith("//"));
  return lines.slice(from, to).map((l) => l.replace(/^\/\/ ?/, "")).join("\n");
}
const jsonl = (rows: any[]) => { for (const r of rows) console.log(JSON.stringify(r)); };

const [cmd, ...args] = ARGV;
if (import.meta.main) (async () => {
  try {
    if (cmd === "help" || cmd === "--help" || cmd === "-h") { console.log(usageText()); return; }
    const refusal = readOnlyVerbRefusal(cmd, args);
    if (refusal) throw new Error(refusal);
    if (cmd === "profile") {
      const a = loadAccount();
      const c = await imap();
      const fs = await folders();
      let quota: unknown = null;
      try { quota = await (c as any).getQuota("INBOX"); } catch { quota = null; }
      console.log(JSON.stringify({ account: a.name, user: a.user, imap: a.imap, smtp: a.smtp ?? null, from: a.from ?? a.user, copyTo: copyAddress(a), server: (c as any).serverInfo ?? null, capabilities: [...((c as any).capabilities?.keys?.() ?? [])], special: Object.fromEntries(fs.filter((f) => f.specialUse).map((f) => [f.specialUse, f.path])), folders: fs.length, quota }, null, 2));
    } else if (cmd === "folders" || cmd === "labels") {
      if (args[0] === "create") {
        if (!args[1]) throw new Error("usage: imap.ts folders create <path>");
        const r: any = await (await imap()).mailboxCreate(args[1]);
        console.log(JSON.stringify({ created: r?.path ?? args[1] }));
      } else jsonl(await folders(true));
    } else if (cmd === "count") {
      console.log((await searchFolders(queryArgs(args, null).q)).reduce((n, f) => n + f.uids.length, 0));
    } else if (cmd === "ids") {
      const { q, max } = queryArgs(args, 500);
      console.log((await searchHits(q, max)).map((h) => formatId(h.uid, h.folder)).join("\n"));
    } else if (cmd === "list" || cmd === "threads") {
      const { q, max } = queryArgs(args, 50);
      jsonl(await listRows(q, max, args.includes("--snippet")));
    } else if (cmd === "fetch") {
      if (!args[0]) throw new Error("usage: imap.ts fetch <id>");
      console.log(JSON.stringify(await fetchMin(args[0]), null, 2));
    } else if (cmd === "fetchfull") {
      if (!args[0]) throw new Error("usage: imap.ts fetchfull <id>");
      const { view } = await body(args[0]);
      console.log(JSON.stringify({ id: view.id, from: view.from, subject: view.subject, date: view.date, body: view.body }, null, 2));
    } else if (cmd === "fetchall") {
      const { q, max } = queryArgs(args, 500);
      for (const { uid: u, folder } of await searchHits(q, max)) { try { console.log(JSON.stringify(await fetchMin(formatId(u, folder)))); } catch (e: any) { console.log(JSON.stringify({ id: formatId(u, folder), error: String(e.message).slice(0, 160) })); } }
    } else if (cmd === "body") {
      if (!args[0]) throw new Error("usage: imap.ts body <id>");
      console.log(JSON.stringify((await body(args[0])).view, null, 2));
    } else if (cmd === "attach") {
      if (!args[0]) throw new Error("usage: imap.ts attach <id> [outdir]");
      const { parsed, view } = await body(args[0]);
      if (!args[1]) { console.log(JSON.stringify(view.attachments, null, 2)); }
      else {
        mkdirSync(args[1], { recursive: true, mode: 0o700 });
        const tag = args[0].replace(/[^A-Za-z0-9._-]/g, "_");
        for (const [i, x] of (parsed.attachments ?? []).entries()) {
          const safe = (x.filename ?? `part-${i}`).replace(/[^A-Za-z0-9._-]/g, "_");
          const dest = join(args[1], `${tag}__${i}__${safe}`);
          // "wx": an existing file (or a link planted at that name) refuses instead of being written through.
          writeFileSync(dest, x.content as Buffer, { mode: 0o600, flag: "wx" });
          console.log(`${(x.content as Buffer).length}\t${dest}`);
        }
      }
    } else if (cmd === "thread") {
      if (!args[0]) throw new Error("usage: imap.ts thread <id>");
      console.log(JSON.stringify(await thread(args[0]), null, 2));
    } else if (cmd === "sent-meta") {
      const max = maxArg(args[0], 500);
      const sent = await folderPath("sent");
      const uids = (await searchHits(`in:"${sent}"`, max)).map((h) => h.uid);
      if (uids.length) await inFolder(sent, false, async (c) => {
        for await (const m of c.fetch(uids.join(","), { uid: true, envelope: true, internalDate: true }, { uid: true })) {
          const e: any = (m as any).envelope ?? {};
          console.log(JSON.stringify({ id: formatId(m.uid, sent), ts: iso(e.date) || iso((m as any).internalDate) || null, to: addrs(e.to), cc: addrs(e.cc), bcc: addrs(e.bcc), subject: e.subject ?? "", messageId: e.messageId ?? "" }));
        }
      });
    } else if (cmd && FLAG_VERBS[cmd]) {
      const [f, op] = FLAG_VERBS[cmd]!;
      console.log(`${cmd} ${await flagIds(idSpec(args), f, op)}`);
    } else if (cmd && MOVE_VERBS[cmd]) {
      const v = MOVE_VERBS[cmd]!;
      console.log(JSON.stringify({ [cmd]: (await moveIds(idSpec(args), v.to, v.onlyFrom)) }));
    } else if (cmd === "move") {
      const to = flagArg(args, "--to");
      const spec = idSpec(args, ["--to"]);
      if (!spec || !to) throw new Error("usage: imap.ts move <ids> --to <folder>");
      console.log(JSON.stringify(await moveIds(spec, to)));
    } else if (cmd === "drafts") {
      const sub = args[0] ?? "list";
      if (sub === "list") jsonl(await listRows("in:drafts", maxArg(args[1], 50), false));
      else if (sub === "get") { if (!args[1]) throw new Error("usage: imap.ts drafts get <id>"); console.log(JSON.stringify((await body(args[1])).view, null, 2)); }
      else if (sub === "create") {
        const a = loadAccount();
        const o = await sendInputs(args.slice(1));
        const withCopy = withPrincipalCopy({ ...o, from: o.from || a.from || a.user }, copyAddress(a));
        const raw = await compose({ ...withCopy, attachments: (o.attachments ?? []).map((f) => resolve(f)), messageId: messageIdFor(withCopy.from!) }, true);
        console.log(JSON.stringify({ draftId: await appendTo("drafts", raw, ["\\Draft", "\\Seen"]) }));
      } else if (sub === "delete") {
        if (!args[1]) throw new Error("usage: imap.ts drafts delete <id>");
        const { uid, folder } = parseId(args[1]);
        if (folder !== (await folderPath("drafts"))) throw new Error(`${args[1]} is not a draft`);
        await assertIdsExist(groupIds(args[1]));
        const how = await inFolder(folder, true, (c) => removeDraft(c, uid));
        console.log(how === "expunged" ? `deleted draft ${args[1]}` : `marked draft ${args[1]} as deleted (the server has no UIDPLUS, so it stays until the folder is expunged)`);
      } else if (sub === "send") {
        if (!args[1]) throw new Error("usage: imap.ts drafts send <id>");
        console.log(JSON.stringify(await sendDraft(args[1])));
      } else throw new Error(`unknown drafts subcommand ${sub}`);
    } else if (cmd === "send") {
      console.log(JSON.stringify(await sendMessage(await sendInputs(args)), null, 2));
    } else {
      throw new Error(`${cmd ? `unknown command "${cmd}"` : "no command"}; see: imap.ts --help`);
    }
  } catch (e: any) {
    console.error(`ERR: ${e.message}`);
    process.exitCode = 1;
  } finally {
    await closeImap();
  }
})();
