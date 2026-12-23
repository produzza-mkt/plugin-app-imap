// The durable queue and the automatic retry, against the real server process: a provider that refuses for now, and a server killed with mail waiting.
// Needs `next build` + `node scripts/build-server.mjs` done. Takes about two minutes, most of it the retry's own one-minute wait.
// Run: node packages/plugin-app-imap/e2e/fila.mjs [server.log]
import { spawn, execFileSync } from "node:child_process";
import { copyFileSync, createWriteStream, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const root = join(import.meta.dirname, "../../..").replaceAll("\\", "/"), req = createRequire(root + "/package.json");
const Database = req("better-sqlite3"), { SMTPServer } = req("smtp-server"), nodemailer = req("nodemailer"), esbuild = req("esbuild");
const dir = mkdtempSync(join(tmpdir(), "mf-e2e-fila-")), data = join(dir, "data");
let bad = 0; const ok = (n, v, x = "") => { if (!v) bad++; console.log(v ? "ok  " : "FAIL", n, x); };
const P = { http: 38200, smtp: 38225, imap: 38243, imaps: 38293, sub: 38287, subs: 38265, sink: 38226 };
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem")], { stdio: "ignore", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });

let refusing = true; const got = [], refused = [];
const subject = (body) => /^Subject: (.*)$/m.exec(body)?.[1].trim();
const sink = new SMTPServer({ authOptional: true, disabledCommands: ["STARTTLS"], onData(s, _session, cb) {
	let b = ""; s.on("data", (d) => (b += d)); s.on("end", () => {
		if (!refusing) { got.push(subject(b)); return cb(); }
		refused.push(subject(b)); cb(Object.assign(new Error("busy, try later"), { responseCode: 451 }));
	});
} });
await new Promise((r) => sink.listen(P.sink, "127.0.0.1", r));
const count = (list, name) => list.filter((x) => x === name).length;

const keep = Object.fromEntries(["PATH", "Path", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "COMSPEC", "PATHEXT"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
const log = createWriteStream(process.argv[2] ?? join(tmpdir(), "mf-e2e-fila-server.log"));
const base = `http://127.0.0.1:${P.http}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 40000) => { const t = Date.now(); while (Date.now() - t < ms) { try { const v = await f(); if (v) return v; } catch {} await sleep(300); } return null; };
let srv;
async function start() {
	srv = spawn(process.execPath, ["dist/server.mjs"], { cwd: root, env: { ...keep, NODE_ENV: "production", MAILFLARE_RUNTIME: "node", HOST: "127.0.0.1", PORT: String(P.http), DATA_DIR: data, APP_URL: base,
		SMTP_INBOUND_PORT: String(P.smtp), SMTP_INBOUND_HOST: "127.0.0.1", MAIL_HOSTNAME: "localhost", SMTP_URL: `smtp://127.0.0.1:${P.sink}`, SMTP_TLS_KEY: join(dir, "k.pem"), SMTP_TLS_CERT: join(dir, "c.pem"),
		IMAP_ENABLED: "1", IMAP_HOST: "127.0.0.1", IMAP_PORT: String(P.imaps), IMAP_STARTTLS_PORT: String(P.imap), SUBMISSION_ENABLED: "1", SUBMISSION_HOST: "127.0.0.1", SUBMISSION_PORT: String(P.sub), SUBMISSIONS_PORT: String(P.subs), MAILFLARE_LICENSE_PLAN: "team" } });
	srv.stdout.pipe(log, { end: false }); srv.stderr.pipe(log, { end: false });
	return until(async () => (await fetch(base + "/api/setup/status")).ok);
}
const kill = async () => { const gone = new Promise((r) => srv.once("exit", r)); srv.kill("SIGKILL"); await gone; };

try {
	ok("server up", await start());
	const file = await until(() => readdirSync(data, { recursive: true }).find((f) => /\.(db|sqlite3?)$/.test(f) && !/queue/.test(f)));
	const db = new Database(join(data, file)); db.pragma("busy_timeout=5000");
	await esbuild.build({ stdin: { contents: 'export * from "./src/lib/api-keys.ts"', resolveDir: root }, bundle: true, platform: "node", format: "esm", packages: "external", tsconfig: root + "/tsconfig.json", outfile: join(dir, "keys.mjs"), logLevel: "silent" });
	const ext = join(root, "node_modules", ".mf-e2e-fila-keys.mjs"); copyFileSync(join(dir, "keys.mjs"), ext);
	const keys = await import(pathToFileURL(ext).href); rmSync(ext);
	db.exec(`INSERT INTO users (id,email,password_hash,name,role,created_at) VALUES ('ana','ana@example.test','x','Ana','admin',1);
	INSERT INTO domains (id,user_id,hostname,zone_id,status,receiving_provider,sending_provider,sending_enabled,created_at) VALUES ('d1','ana','example.test','manual','active','none','cloudflare',1,1);
	INSERT INTO mailboxes (id,user_id,domain_id,local_part,type,created_at) VALUES ('ma','ana','d1','ana','personal',1);`);
	const addKey = (id, k, kind, scopes) => { db.prepare("INSERT INTO api_keys (id,user_id,name,prefix,key_hash,key_sha256,kind,scopes,mailbox_scope_enabled,created_at) VALUES (?,'ana','k',?,?,?,?,?,1,1)").run(id, k.prefix, k.hash, k.sha256, kind, JSON.stringify(scopes)); db.prepare("INSERT INTO mcp_key_mailboxes (key_id,mailbox_id) VALUES (?,'ma')").run(id); };
	const pw = await keys.generateAppPassword(), apiKey = await keys.generateApiKey();
	addKey("k1", pw, "app", ["submission"]); addKey("k2", apiKey, "api", ["send"]);
	const job = (name) => db.prepare("SELECT j.*, m.status AS message_status FROM outbound_jobs j JOIN messages m ON m.id = j.message_id WHERE m.subject = ?").get(name);
	const web = (name, scheduledAt) => fetch(base + "/api/v1/send", { method: "POST", headers: { Authorization: "Bearer " + apiKey.fullKey, "Content-Type": "application/json" }, body: JSON.stringify({ mailboxId: "ma", from: "ana@example.test", to: "bia@fora.test", subject: name, text: "oi", ...(scheduledAt && { scheduledAt: scheduledAt.toISOString() }) }) });
	const client = nodemailer.createTransport({ host: "127.0.0.1", port: P.sub, requireTLS: true, auth: { user: "ana@example.test", pass: pw.fullKey }, tls: { rejectUnauthorized: false } });

	// The provider refuses for now.
	const mail = { from: "ana@example.test", to: "bia@fora.test", subject: "cliente", text: "oi", messageId: "<cliente-1@example.test>" };
	const r = await client.sendMail(mail).catch((e) => e);
	ok("submission answered 250 although the provider is busy", !(r instanceof Error), r.response ?? r.message);
	ok("it waits as a scheduled send", job("cliente")?.status === "queued" && !!job("cliente").scheduled_at, job("cliente")?.status);
	const now = await web("imediato"); ok("an immediate send reports its error", now.status >= 400, now.status);
	const soon = await web("agendado", new Date(Date.now() + 4000)); ok("scheduled send accepted", soon.ok, soon.status);
	ok("scheduled send refused at its time", await until(() => job("agendado").status === "failed", 20000), job("agendado").error);
	const later = await web("na-fila", new Date(Date.now() + 8000)); ok("second scheduled send accepted", later.ok, later.status);

	// Killed with all of it waiting; the time passes while it is down.
	await kill();
	ok("nothing left the building", got.length === 0 && job("na-fila").status === "queued", job("na-fila").status);
	await sleep(9000);
	refusing = false;
	const t = Date.now(); ok("server up again", await start());
	ok("the scheduled send that was waiting goes out after the restart", await until(() => count(got, "na-fila") === 1, 30000), `${Date.now() - t} ms`);
	ok("the refused submission goes out by itself", await until(() => count(got, "cliente") === 1, 100000), `${Date.now() - t} ms`);
	ok("the refused scheduled send goes out by itself", await until(() => count(got, "agendado") === 1, 130000), `${Date.now() - t} ms`);
	await sleep(3000);
	ok("each one was delivered once, the immediate one never", ["cliente", "agendado", "na-fila"].every((n) => count(got, n) === 1) && count(got, "imediato") === 0 && got.length === 3, got.join(", "));
	ok("and is shown as sent", await until(() => ["cliente", "agendado", "na-fila"].every((n) => job(n).status === "sent" && job(n).message_status === "sent"), 5000));
	ok("the immediate one stays failed", job("imediato").status === "failed" && count(refused, "imediato") === 1);
	db.close();
} catch (e) { ok("run", false, e.stack); }
await kill(); sink.close(() => {}); await sleep(300); try { rmSync(dir, { recursive: true, force: true }); } catch {}
console.log(bad ? `${bad} FAILED` : "ALL OK"); process.exit(bad ? 1 : 0);
