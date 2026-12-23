// Scripted end-to-end run: real server process, temporary data directory, local SMTP sink, no outside network needed.
// Needs both plugins bundled in the Mailflare tree and `next build` + `node scripts/build-server.mjs` done. Run: node packages/plugin-app-imap/e2e/uso-real.mjs [server.log]
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, createWriteStream, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os"; import { join } from "node:path"; import { pathToFileURL } from "node:url";
const root = join(import.meta.dirname, "../../..").replaceAll("\\", "/"), req = createRequire(root + "/package.json");
const Database = req("better-sqlite3"), { SMTPServer } = req("smtp-server"), nodemailer = req("nodemailer"), { ImapFlow } = req("imapflow"), esbuild = req("esbuild");
const dir = mkdtempSync(join(tmpdir(), "mf-e2e-"));
let bad = 0; const ok = (n, v, x = "") => { if (!v) bad++; console.log(v ? "ok  " : "FAIL", n, x); };
const P = { http: 38100, smtp: 38125, imap: 38143, imaps: 38193, sub: 38187, subs: 38165, sink: 38126 };
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem")], { stdio: "ignore", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
const got = [];
const sink = new SMTPServer({ authOptional: true, disabledCommands: ["STARTTLS"], onData(s, ses, cb) { let b = ""; s.on("data", (d) => (b += d)); s.on("end", () => { got.push({ to: ses.envelope.rcptTo.map((r) => r.address), body: b }); cb(); }); } });
await new Promise((r) => sink.listen(P.sink, "127.0.0.1", r));
const keep = Object.fromEntries(["PATH", "Path", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "COMSPEC", "PATHEXT"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
const log = createWriteStream(process.argv[2] ?? join(tmpdir(), "mf-e2e-server.log"));
const srv = spawn(process.execPath, ["dist/server.mjs"], { cwd: root, env: { ...keep, NODE_ENV: "production", MAILFLARE_RUNTIME: "node", HOST: "127.0.0.1", PORT: String(P.http), DATA_DIR: join(dir, "data"), APP_URL: `http://127.0.0.1:${P.http}`,
	SMTP_INBOUND_PORT: String(P.smtp), SMTP_INBOUND_HOST: "127.0.0.1", MAIL_HOSTNAME: "localhost", SMTP_URL: `smtp://127.0.0.1:${P.sink}`, SMTP_TLS_KEY: join(dir, "k.pem"), SMTP_TLS_CERT: join(dir, "c.pem"),
	IMAP_ENABLED: "1", IMAP_HOST: "127.0.0.1", IMAP_PORT: String(P.imaps), IMAP_STARTTLS_PORT: String(P.imap), SUBMISSION_ENABLED: "1", SUBMISSION_HOST: "127.0.0.1", SUBMISSION_PORT: String(P.sub), SUBMISSIONS_PORT: String(P.subs), MAILFLARE_IMPORT_API: "1", MAILFLARE_LICENSE_PLAN: "team" } });
srv.stdout.pipe(log); srv.stderr.pipe(log);
const until = async (f, ms = 40000) => { const t = Date.now(); while (Date.now() - t < ms) { try { const v = await f(); if (v) return v; } catch {} await new Promise((r) => setTimeout(r, 300)); } return null; };
const base = `http://127.0.0.1:${P.http}`;
try {
	ok("server up", await until(async () => (await fetch(base + "/api/setup/status")).ok));
	await until(() => readdirSync(join(dir, "data")).some((f) => /\.(db|sqlite)$/.test(f)));
	const file = readdirSync(join(dir, "data"), { recursive: true }).find((f) => /\.(db|sqlite3?)$/.test(f));
	const db = new Database(join(dir, "data", file)); db.pragma("busy_timeout=5000");
	await esbuild.build({ stdin: { contents: 'export * from "./src/lib/api-keys.ts"', resolveDir: root }, bundle: true, platform: "node", format: "esm", packages: "external", tsconfig: root + "/tsconfig.json", outfile: join(dir, "keys.mjs"), logLevel: "silent" });
	const src = readFileSync(join(dir, "keys.mjs"), "utf8"); void src;
	const ext = join(root, "node_modules", ".mf-e2e-keys.mjs"); (await import("node:fs")).copyFileSync(join(dir, "keys.mjs"), ext);
	const keys = await import(pathToFileURL(ext).href); rmSync(ext);
	db.exec(`INSERT INTO users (id,email,password_hash,name,role,created_at) VALUES ('adm','admin@example.test','x','Admin','admin',1);
	INSERT INTO domains (id,user_id,hostname,zone_id,status,receiving_provider,sending_provider,sending_enabled,created_at) VALUES ('d1','adm','example.test','manual','active','none','cloudflare',1,1);
	INSERT INTO mailboxes (id,user_id,domain_id,local_part,type,created_at) VALUES ('ma','adm','d1','admin','personal',1);`);
	ok("plugin tables", db.prepare("select count(*) n from sqlite_master where name in ('import_credentials','import_items','import_audit','imap_message_flags')").get().n === 4);
	const secret = "mfi_" + "a1".repeat(32);
	const prefix = (readFileSync(root + "/packages/plugin-app-import-api/src/import-api/scopes.ts", "utf8").match(/IMPORT_CREDENTIAL_PREFIX = "([^"]+)"/) ?? [])[1]; const key = prefix + secret.slice(4), now = Math.floor(Date.now() / 1000);
	db.prepare("insert into import_credentials (id,name,prefix,key_sha256,scopes,created_by_user_id,created_at,expires_at,rate_per_minute) values ('c1','t',?,?,?,'adm',?,?,1200)").run(key.slice(0, prefix.length + 6), await keys.hashApiKey(key), JSON.stringify(["accounts", "mail", "calendar", "contacts", "reconcile", "sharing", "settings", "drive"]), now, now + 3600);
	const api = async (m, p, q, body, type) => { const u = new URL(base + "/api/migration/v1/" + p); for (const k in q ?? {}) u.searchParams.set(k, q[k]); const r = await fetch(u, { method: m, headers: { Authorization: "Bearer " + key, ...(body ? { "Content-Type": type ?? "application/json" } : {}) }, body: body && (type ? body : JSON.stringify(body)) }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t.slice(0, 200); } return { s: r.status, j }; };
	ok("whoami", (await api("GET", "whoami")).s === 200);
	const acc = await api("POST", "accounts", null, { email: "ana@example.test", name: "Ana", sourceKey: "g:u:9" }); ok("account created by the import", acc.s < 300, acc.s + " " + JSON.stringify(acc.j).slice(0, 160));
	const userId = acc.j.userId ?? acc.j.user?.id, mailboxId = acc.j.mailboxId ?? acc.j.mailbox?.id ?? acc.j.mailboxes?.[0]?.id; ok("account ids", !!userId && !!mailboxId);
	const folder = await api("POST", "folders", null, { mailboxId, name: "Clientes" }); ok("folder", folder.s < 300, folder.s);
	const raw = (n) => `From: Bia <bia@fora.test>\r\nTo: ana@example.test\r\nSubject: Mensagem ${n} ção\r\nMessage-ID: <m${n}@fora.test>\r\nDate: Tue, 06 Oct 2026 10:0${n}:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nCorpo ${n}\r\n`;
	for (const n of [1, 2, 3]) { const r = await api("POST", "messages", { mailboxId, sourceKey: "g:m" + n, status: "received", ...(n === 3 ? { folderId: folder.j.folderId ?? folder.j.id } : {}) }, raw(n), "message/rfc822"); ok("import message " + n, r.s === 201, r.s + (r.s > 299 ? JSON.stringify(r.j) : "")); }
	ok("reimport does not duplicate", (await api("POST", "messages", { mailboxId, sourceKey: "g:m1", status: "received" }, raw(1), "message/rfc822")).s === 200);
	const cal = await api("PUT", "calendar", { userId, name: "e1.ics", sourceKey: "g:e1" }, "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:x\r\nBEGIN:VEVENT\r\nUID:e1\r\nDTSTAMP:20261001T000000Z\r\nDTSTART:20261010T120000Z\r\nDTEND:20261010T130000Z\r\nSUMMARY:Reuniao\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n", "text/calendar"); ok("calendar", cal.s < 300, cal.s + " " + JSON.stringify(cal.j).slice(0, 120));
	const con = await api("PUT", "contacts", { userId, name: "p1.vcf", sourceKey: "g:p1" }, "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:p1\r\nFN:Bia\r\nEMAIL:bia@fora.test\r\nEND:VCARD\r\n", "text/vcard"); ok("contact", con.s < 300, con.s + " " + JSON.stringify(con.j).slice(0, 120));
	const pw = await keys.generateAppPassword();
	db.prepare("INSERT INTO api_keys (id,user_id,name,prefix,key_hash,key_sha256,kind,scopes,mailbox_scope_enabled,created_at) VALUES ('k1',?,'k',?,?,?,'app',?,1,1)").run(userId, pw.prefix, pw.hash, pw.sha256, JSON.stringify(["imap", "submission"]));
	db.prepare("INSERT INTO mcp_key_mailboxes (key_id,mailbox_id) VALUES ('k1',?)").run(mailboxId);
	const auth = { user: "ana@example.test", pass: pw.fullKey };
	const c = new ImapFlow({ host: "127.0.0.1", port: P.imaps, secure: true, auth, logger: false, tls: { rejectUnauthorized: false } });
	await c.connect(); ok("imap login (TLS)", true);
	const boxes = (await c.list()).map((b) => b.path); ok("folders listed", boxes.some((b) => /Clientes/.test(b)), boxes.join(", "));
	let box = await c.mailboxOpen("INBOX"); ok("inbox has 2 imported", box.exists === 2, box.exists);
	const m = await c.fetchOne("1", { source: true, envelope: true, flags: true }); ok("message read", /Corpo/.test(m.source.toString()) && /ção/.test(m.envelope.subject), m.envelope.subject);
	await c.messageFlagsAdd("1", ["\\Seen", "\\Flagged"]); const f = await c.fetchOne("1", { flags: true }); ok("flags stored", f.flags.has("\\Seen") && f.flags.has("\\Flagged"));
	const t0 = Date.now(); let exists = 0; c.on("exists", (e) => (exists = e.count));
	const inbound = nodemailer.createTransport({ host: "127.0.0.1", port: P.smtp, secure: false, ignoreTLS: true });
	await inbound.sendMail({ from: "bia@fora.test", to: "ana@example.test", subject: "Nova", text: "chegou agora" });
	c.idle().catch(() => {}); await until(() => exists === 3, 20000); ok("new mail pushed while idle", exists === 3, `${Date.now() - t0} ms`);
	for (const [name, port, secure] of [["submission STARTTLS", P.sub, false], ["submissions TLS", P.subs, true]]) {
		const tr = nodemailer.createTransport({ host: "127.0.0.1", port, secure, requireTLS: !secure, auth, tls: { rejectUnauthorized: false } });
		const r = await tr.sendMail({ from: "ana@example.test", to: "bia@fora.test", subject: name, text: "oi" }).catch((e) => e); ok(name + " accepted", !(r instanceof Error), r.response ?? r.message);
		ok(name + " delivered to sink", await until(() => got.some((g) => g.body.includes("Subject: " + name)), 15000));
	}
	const sp = await nodemailer.createTransport({ host: "127.0.0.1", port: P.sub, requireTLS: true, auth, tls: { rejectUnauthorized: false } }).sendMail({ from: "admin@example.test", to: "bia@fora.test", subject: "spoof", text: "x" }).catch((e) => e); ok("foreign From refused", sp instanceof Error, sp.message ?? "");
	const w = await new ImapFlow({ host: "127.0.0.1", port: P.imaps, secure: true, auth: { user: auth.user, pass: "wrongwrongwrong1" }, logger: false, tls: { rejectUnauthorized: false } }).connect().catch((e) => e); ok("wrong password refused", w instanceof Error);
	const sent = (await c.status("Sent", { messages: true }).catch(() => null))?.messages; ok("copies in Sent", sent === 2, sent);
	const rec = await api("GET", "reconcile", { userId }); ok("reconcile", rec.s === 200, JSON.stringify(rec.j).slice(0, 260));
	await c.logout().catch(() => {}); db.close();
} catch (e) { ok("run", false, e.stack); }
srv.kill(); sink.close(() => {}); await new Promise((r) => srv.once("exit", r)); try { rmSync(dir, { recursive: true, force: true }); } catch {}
console.log(bad ? `${bad} FAILED` : "ALL OK"); process.exit(bad ? 1 : 0);
