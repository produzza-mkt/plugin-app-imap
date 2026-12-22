import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { connectTlsClient } from "./helpers/imap-client.mjs";
import { connectSmtpPlain, connectSmtpTls, upgradeSmtp } from "./helpers/smtp-client.mjs";
import { makeHelpers, seedWorld } from "./helpers/imap-world.mjs";

// rc2 P4, finding M8: an APPEND literal or a DATA dribbled one byte at a time held its share of the memory budget for
// as long as the idle timer allowed (30 minutes per byte), a few of them pinned the whole budget, and one IPv6 /48
// (many /64s) could take every connection before login. Here: a minimum rate after a grace period, a per-user share
// of the budgets, buckets per /48 and /24, and a pre-login cap that keeps part of the connections for logged-in sessions.

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const directory = mkdtempSync(join(process.env.TMPDIR ?? root, "mailflare-rc2-imap-limits-"));
after(() => rmSync(directory, { recursive: true, force: true }));

async function load(name, contents) {
	const outfile = join(directory, `${name}.mjs`);
	try {
		await build({
			stdin: { contents, resolveDir: root, sourcefile: `${name}-entry.ts` },
			outfile, bundle: true, platform: "node", format: "esm", target: "node22",
			tsconfig: join(root, "tsconfig.json"), packages: "external",
			alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" }, logLevel: "silent",
		});
		return await import(pathToFileURL(outfile).href);
	} catch {
		return {};
	}
}

const m = await load("servers", `
	export { ImapServer } from "./packages/plugin-app-imap/src/server/imap/server.ts";
	export { SubmissionServer } from "./packages/plugin-app-imap/src/server/submission.ts";
	export { generateAppPassword } from "./src/lib/api-keys.ts";
	export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
	export { clearLoginAuditMemory } from "./packages/plugin-app-imap/src/lib/imap/auth.ts";
	export { clearSubmissionMemory } from "./packages/plugin-app-imap/src/lib/imap/sent-dedupe.ts";
	export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
	export { applyMigrations } from "./packages/plugin-app-imap/tests/helpers/migrate.ts";
	export { openFileBucket } from "./server/runtime/file-bucket.ts";
	export { openRateLimiter } from "./server/runtime/misc.ts";
`);
const admission = await load("admission", `export * from "./packages/plugin-app-imap/src/lib/imap/admission.ts";`);

const keyPath = join(directory, "key.pem");
const certPath = join(directory, "cert.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
const certificate = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
const ca = certificate.cert;

async function database(t) {
	m.clearApiKeyVerificationCache();
	m.clearLoginAuditMemory();
	m.clearSubmissionMemory();
	const db = new m.SqliteDatabase(":memory:");
	await m.applyMigrations(db, join(root, "drizzle/migrations"));
	seedWorld(db.db);
	db.db.prepare("UPDATE domains SET sending_provider = 'cloudflare'").run();
	t.after(() => db.db.close());
	return { db, helpers: makeHelpers(db.db, m.generateAppPassword) };
}

async function imapWorld(t, options = {}) {
	const { db, helpers } = await database(t);
	const env = { DB: db, BUCKET: m.openFileBucket(mkdtempSync(join(directory, "blobs-"))), MAILFLARE_RUNTIME: "node", DEVICE_LOGIN_RATE_LIMIT: m.openRateLimiter(10, 60) };
	const server = new m.ImapServer({ env, hostname: "mail.example.test", tlsPort: 0, starttlsPort: null, host: "127.0.0.1", certificate, failureDelayMs: 0, pollMs: 100, ...options });
	const ports = await server.start();
	t.after(() => server.stop());
	const open = async (user, key) => {
		const client = await connectTlsClient(ports.tlsPort, ca);
		t.after(() => client.end());
		await client.greeting();
		const result = await client.login(user, key.fullKey);
		assert.equal(result.status, "OK", result.text);
		return client;
	};
	return { ...helpers, server, ports, open };
}

async function submissionWorld(t, options = {}) {
	const { db, helpers } = await database(t);
	const env = {
		DB: db, BUCKET: m.openFileBucket(mkdtempSync(join(directory, "blobs-"))), MAILFLARE_RUNTIME: "node", APP_URL: "https://mail.example.test",
		DEVICE_LOGIN_RATE_LIMIT: m.openRateLimiter(10, 60), EMAIL: { send: async () => ({ messageId: "<cf@example.test>" }) },
	};
	const server = new m.SubmissionServer({ env, hostname: "mail.example.test", tlsPort: 0, starttlsPort: null, host: "127.0.0.1", certificate, failureDelayMs: 0, ...options });
	const ports = await server.start();
	t.after(() => server.stop());
	const session = async (user, key) => {
		const client = await connectSmtpTls(ports.tlsPort, ca);
		t.after(() => client.end());
		assert.equal((await client.reply()).code, 220);
		assert.equal((await client.cmd("EHLO client.test")).code, 250);
		assert.equal((await client.authPlain(user, key.fullKey)).code, 235);
		return client;
	};
	const inData = async (user, key) => {
		const client = await session(user, key);
		assert.equal((await client.cmd(`MAIL FROM:<${user}>`)).code, 250);
		assert.equal((await client.cmd("RCPT TO:<a@x.test>")).code, 250);
		assert.equal((await client.cmd("DATA")).code, 354);
		return client;
	};
	return { ...helpers, server, ports, session, inData };
}

/** Resolves true once `client` is closed, false after `ms`. */
const closedWithin = (client, ms) => Promise.race([client.closedPromise.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), ms))]);
async function until(check, ms = 3000) {
	const end = Date.now() + ms;
	while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
	return check();
}

// ---- Connections: /48 and /24 buckets, pre-login cap ----

test("network buckets: an IPv6 address by its /48, an IPv4 address (mapped or not) by its /24", () => {
	assert.equal(typeof admission.networkBucket, "function", "src/lib/imap/admission.ts exports networkBucket");
	assert.equal(admission.networkBucket("2001:db8:1:2:3:4:5:6"), "2001:db8:1::/48");
	assert.equal(admission.networkBucket("2001:db8:1::1"), "2001:db8:1::/48");
	assert.equal(admission.networkBucket("2001:DB8:0001:ffff::"), "2001:db8:1::/48");
	assert.equal(admission.networkBucket("203.0.113.77"), "203.0.113.0/24");
	assert.equal(admission.networkBucket("::ffff:203.0.113.5"), "203.0.113.0/24");
	assert.equal(admission.networkBucket("::1"), "0:0:0::/48");
});

test("um /48 não ocupa todas as conexões: many /64s of one /48 stop at the network cap, another network still gets in", () => {
	assert.equal(typeof admission.Admission, "function", "src/lib/imap/admission.ts exports Admission");
	const gate = new admission.Admission({ maxConnections: 100, maxPerIp: 5, maxPerNetwork: 20, reservedForAuth: 10 });
	let admitted = 0;
	for (let index = 0; index < 100; index += 1) if (gate.admit(`2001:db8:1:${index.toString(16)}::1`)) admitted += 1;
	assert.equal(admitted, 20, "the /48 holds at most its network share");
	assert.ok(gate.admit("2001:db8:2::1"), "a client in another /48 is still served");
	let fromV4 = 0;
	for (let index = 1; index < 60; index += 1) if (gate.admit(`198.51.100.${index}`)) fromV4 += 1;
	assert.equal(fromV4, 20, "an IPv4 /24 has the same cap");
	assert.equal(gate.admit("::ffff:198.51.100.200"), null, "a mapped address is counted in its /24");
	const one = new admission.Admission({ maxConnections: 100, maxPerIp: 2, maxPerNetwork: 20, reservedForAuth: 0 });
	assert.ok(one.admit("2001:db8:9:1::1") && one.admit("2001:db8:9:1::2"));
	assert.equal(one.admit("2001:db8:9:1::3"), null, "the per-address (/64) cap still applies");
});

test("connections before login have a cap of their own; the reserved part is for sessions that logged in", () => {
	assert.equal(typeof admission.Admission, "function");
	const gate = new admission.Admission({ maxConnections: 10, maxPerIp: 10, maxPerNetwork: 10, reservedForAuth: 3 });
	const tickets = [];
	for (let index = 0; index < 7; index += 1) tickets.push(gate.admit(`10.${index}.0.1`));
	assert.ok(tickets.every(Boolean));
	assert.equal(gate.admit("10.200.0.1"), null, "seven waiting for login is the pre-login cap");
	tickets[0].authenticated();
	tickets[1].authenticated();
	tickets[2].authenticated();
	const more = [gate.admit("10.201.0.1"), gate.admit("10.202.0.1"), gate.admit("10.203.0.1")];
	assert.ok(more.every(Boolean), "a login frees a pre-login place");
	assert.equal(gate.admit("10.204.0.1"), null, "the process cap still holds");
	tickets[3].release();
	tickets[3].release();
	assert.equal(gate.count, 9, "a release counts once");
	assert.equal(gate.preAuth, 6);
	tickets[0].release();
	assert.equal(gate.preAuth, 6, "releasing a logged-in connection does not touch the pre-login count");
	const defaults = admission.admissionLimits(500, 30);
	assert.ok(defaults.maxPerNetwork >= 30 && defaults.maxPerNetwork < 500, JSON.stringify(defaults));
	assert.ok(defaults.reservedForAuth > 0 && defaults.reservedForAuth < 500);
	const tiny = admission.admissionLimits(2, 30);
	assert.ok(tiny.maxConnections - tiny.reservedForAuth >= 1, "a tiny server still lets one client log in");
});

test("a real login takes the connection out of the pre-login count: IMAP over TLS, submission over TLS and STARTTLS", async (t) => {
	assert.ok(m.ImapServer && m.SubmissionServer, "the servers build");
	const imap = await imapWorld(t);
	const key = await imap.addKey({ id: "k1" });
	const raw = await connectTlsClient(imap.ports.tlsPort, ca);
	t.after(() => raw.end());
	await raw.greeting();
	assert.equal(await until(() => imap.server.preAuthCount === 1), true, "counted before login");
	assert.equal((await raw.login("me@example.test", key.fullKey)).status, "OK");
	assert.equal(imap.server.preAuthCount, 0, "a logged-in IMAP session is not pre-login any more");
	assert.equal(imap.server.connectionCount, 1);

	const smtp = await submissionWorld(t, { starttlsPort: 0 });
	const skey = await smtp.addKey({ id: "ks", scopes: ["submission"] });
	await smtp.session("me@example.test", skey);
	assert.equal(smtp.server.preAuthCount, 0, "implicit TLS: logged in");
	const plain = await connectSmtpPlain(smtp.ports.starttlsPort);
	t.after(() => plain.end());
	assert.equal((await plain.reply()).code, 220);
	assert.equal((await plain.cmd("EHLO client.test")).code, 250);
	assert.equal((await plain.cmd("STARTTLS")).code, 220);
	const secure = await upgradeSmtp(plain, ca);
	t.after(() => secure.end());
	assert.equal((await secure.cmd("EHLO client.test")).code, 250);
	assert.equal(smtp.server.preAuthCount, 1, "STARTTLS: still before login");
	assert.equal((await secure.authPlain("me@example.test", skey.fullKey)).code, 235);
	assert.equal(smtp.server.preAuthCount, 0, "STARTTLS: logged in");
});

// ---- IMAP APPEND ----

test("literal gotejado é cortado e devolve o orçamento: an APPEND literal below the minimum rate ends the connection", async (t) => {
	assert.ok(m.ImapServer, "the IMAP server builds");
	const w = await imapWorld(t, { maxMessageSize: 1000, appendBudget: 60_000, timeouts: { literalGraceMs: 300, literalCheckMs: 50 } });
	const key = await w.addKey({ id: "k1" });
	const client = await w.open("me@example.test", key);
	client.write("a1 APPEND INBOX {1000}\r\n");
	await client.expect("+ Ready\r\n");
	assert.ok(w.server.appendBytesInFlight > 0, "the literal holds its share");
	client.write("Subject: x");
	assert.equal(await closedWithin(client, 3000), true, "the dribbling client is cut off");
	assert.equal(await until(() => w.server.appendBytesInFlight === 0), true, "its share of the budget is given back");
	const other = await w.open("me@example.test", key);
	assert.equal((await other.cmd("NOOP")).status, "OK", "other sessions go on");
});

test("a literal sent in full whose line end is held back is cut off too, and its share is given back", async (t) => {
	assert.ok(m.ImapServer, "the IMAP server builds");
	const w = await imapWorld(t, { maxMessageSize: 1000, appendBudget: 60_000, timeouts: { literalGraceMs: 300, literalCheckMs: 50 } });
	const key = await w.addKey({ id: "k1" });
	const client = await w.open("me@example.test", key);
	client.write("a1 APPEND INBOX {1000}\r\n");
	await client.expect("+ Ready\r\n");
	client.write("x".repeat(1000));
	assert.equal(await closedWithin(client, 3000), true, "the client that never ends the command line is cut off");
	assert.equal(await until(() => w.server.appendBytesInFlight === 0), true, "its share of the budget is given back");
});

test("one user cannot hold the whole APPEND budget: past the user's share the next literal is busy, another user still fits", async (t) => {
	assert.ok(m.ImapServer, "the IMAP server builds");
	const w = await imapWorld(t, { maxMessageSize: 1000, appendBudget: 24_000 });
	const k1 = await w.addKey({ id: "k1" });
	const k2 = await w.addKey({ id: "k2", userId: "u2" });
	const first = await w.open("me@example.test", k1);
	const second = await w.open("me@example.test", k1);
	const other = await w.open("two@other.test", k2);
	first.write("a1 APPEND INBOX {1000}\r\n");
	await first.expect("+ Ready\r\n");
	second.write("b1 APPEND INBOX {1000}\r\n");
	const busy = await second.finish("b1");
	assert.deepEqual([busy.status, busy.detail], ["NO", "[LIMIT] Server busy, try again"], "the user's share is spent");
	other.write("c1 APPEND INBOX {1000}\r\n");
	await other.expect("+ Ready\r\n", 2000);
});

// ---- SMTP submission DATA ----

test("DATA gotejado é cortado e devolve o orçamento: message data below the minimum rate ends the connection", async (t) => {
	assert.ok(m.SubmissionServer, "the submission server builds");
	const w = await submissionWorld(t, { dataBudget: 100_000, maxSize: 50_000, dataGraceMs: 300, dataCheckMs: 50 });
	const key = await w.addKey({ id: "ks", scopes: ["submission"] });
	const client = await w.inData("me@example.test", key);
	client.write("Subject: slow\r\n\r\n");
	assert.equal(await until(() => w.server.dataBytesInFlight > 0), true);
	assert.equal(await closedWithin(client, 3000), true, "the dribbling client is cut off");
	assert.equal(await until(() => w.server.dataBytesInFlight === 0), true, "its share of the data budget is given back");
});

test("one user cannot hold the whole DATA budget: past the user's share the message is refused as busy, another user's is not", async (t) => {
	assert.ok(m.SubmissionServer, "the submission server builds");
	const w = await submissionWorld(t, { dataBudget: 40_000, maxSize: 10_000 });
	const k1 = await w.addKey({ id: "ks1", scopes: ["submission"] });
	const k2 = await w.addKey({ id: "ks2", userId: "u2", scopes: ["submission"] });
	const first = await w.inData("me@example.test", k1);
	const second = await w.inData("me@example.test", k1);
	const other = await w.inData("two@other.test", k2);
	first.write(`From: me@example.test\r\nTo: a@x.test\r\nSubject: one\r\n\r\n${"a".repeat(8000)}\r\n`);
	assert.equal(await until(() => w.server.dataBytesInFlight >= 8000), true);
	second.write(`From: me@example.test\r\nTo: a@x.test\r\nSubject: two\r\n\r\n${"b".repeat(4000)}\r\n.\r\n`);
	assert.equal((await second.reply()).code, 452, "the user's share is spent");
	other.write(`From: two@other.test\r\nTo: a@x.test\r\nSubject: three\r\n\r\n${"c".repeat(4000)}\r\n.\r\n`);
	assert.equal((await other.reply()).code, 250, "another user's message still fits");
});
