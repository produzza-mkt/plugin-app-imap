import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import nodemailer from "nodemailer";
import { connectPlainClient } from "./helpers/imap-client.mjs";
import { connectSmtpPlain } from "./helpers/smtp-client.mjs";
import { makeHelpers, seedWorld } from "./helpers/imap-world.mjs";

// Multi-tenancy for the mail listeners: one IMAP and one submission listener for every tenant.
// A login is routed by its address's domain (an unknown domain or a suspended tenant fails like a wrong password).

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-tenancy-mail-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { ImapServer } from "./packages/plugin-app-imap/src/server/imap/server.ts";
			export { SubmissionServer } from "./packages/plugin-app-imap/src/server/submission.ts";
			export { withNotifiers } from "./packages/plugin-app-imap/src/listeners.ts";
			export { noTenantEnv } from "./server/tenancy/mail-scope.ts";
			export { installTenancy, uninstallTenancy, runWithTenant, currentScope } from "./server/tenancy/context.ts";
			export { generateAppPassword } from "./src/lib/api-keys.ts";
			export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./packages/plugin-app-imap/tests/helpers/migrate.ts";
			export { openRateLimiter } from "./server/runtime/misc.ts";
		`,
		resolveDir: root,
		sourcefile: "tenancy-mail-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
});
const m = await import(pathToFileURL(join(directory, "entry.mjs")).href);

const cleanups = new WeakMap();
/** Cleans up last-in first-out: sessions end before the listener stops, that before the databases close, tenancy last. */
function later(t, fn) {
	let stack = cleanups.get(t);
	if (!stack) {
		cleanups.set(t, stack = []);
		t.after(async () => { for (const clean of stack.reverse()) await clean(); });
	}
	stack.push(fn);
}

/** Tenant "a" keeps the seeded domains (example.test, other.test); tenant "b" gets b-example.test and b-other.test. */
async function tenantWorld(t, id) {
	const database = new m.SqliteDatabase(":memory:");
	later(t, () => { closeRuntime(); database.db.close(); });
	await m.applyMigrations(database, join(root, "drizzle/migrations"));
	seedWorld(database.db);
	if (id === "b") {
		database.db.exec(`
			UPDATE domains SET hostname = 'b-' || hostname;
			UPDATE users SET email = REPLACE(email, '@', '@b-');
		`);
	}
	const helpers = makeHelpers(database.db, m.generateAppPassword);
	const env = {
		DB: database,
		MAILFLARE_RUNTIME: "node",
		DEVICE_LOGIN_RATE_LIMIT: m.openRateLimiter(10, 60),
		BUCKET: { put: async () => {}, head: async () => null, get: async () => null },
	};
	const state = { active: true };
	const closers = new Set();
	const scope = {
		key: id,
		env,
		mailer: { sendRaw: async () => true },
		active: () => state.active,
		run: (fn) => m.runWithTenant({ id, env, signingSecret: `signing-secret-${id}` }, fn),
		onClose: (listener) => {
			closers.add(listener);
			return () => closers.delete(listener);
		},
	};
	/** What the manager does when the tenant's runtime closes: sessions are told first. */
	const closeRuntime = () => {
		state.active = false;
		for (const listener of [...closers]) listener();
	};
	return { id, database, env, scope, state, closeRuntime, ...helpers };
}

function setup(t) {
	m.installTenancy(() => {});
	later(t, () => m.uninstallTenancy());
}

function resolverFor(worlds) {
	return m.withNotifiers(async (address) => {
		const domain = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
		const world = worlds.find((w) => (w.id === "b" ? ["b-example.test", "b-other.test"] : ["example.test", "other.test"]).includes(domain));
		return world && world.state.active ? world.scope : null;
	}, 100);
}

test("IMAP: one listener, logins routed by the address's domain, each session confined to its tenant", async (t) => {
	setup(t);
	const a = await tenantWorld(t, "a");
	const b = await tenantWorld(t, "b");
	a.addMessage({ id: "a1" });
	a.addMessage({ id: "a2" });
	b.addMessage({ id: "b1" });
	const keyA = await a.addKey({ id: "ka" });
	const keyB = await b.addKey({ id: "kb" });
	const server = new m.ImapServer({ env: m.noTenantEnv(), hostname: "mail.test", tlsPort: null, starttlsPort: 0, host: "127.0.0.1", certificate: null, allowPlaintext: true, failureDelayMs: 0, pollMs: 100, tenantFor: resolverFor([a, b]), timeouts: { revalidateMs: 50 } });
	const ports = await server.start();
	later(t, () => server.stop());
	t.mock.method(console, "warn", () => {});
	const open = async () => {
		const client = await connectPlainClient(ports.starttlsPort);
		later(t, () => client.end());
		await client.greeting();
		return client;
	};

	const clientA = await open();
	assert.equal((await clientA.login("me@example.test", keyA.fullKey)).status, "OK");
	assert.match((await clientA.cmd("SELECT INBOX")).text, /\* 2 EXISTS/);
	const clientB = await open();
	assert.equal((await clientB.login("me@b-example.test", keyB.fullKey)).status, "OK");
	assert.match((await clientB.cmd("SELECT INBOX")).text, /\* 1 EXISTS/);

	// Another tenant's key, an unknown domain and a key used on the wrong tenant all get the same answer.
	const refusals = [];
	for (const [user, secret] of [["me@b-example.test", keyA.fullKey], ["me@example.test", keyB.fullKey], ["me@unknown.test", keyA.fullKey]]) {
		const client = await open();
		const result = await client.login(user, secret);
		refusals.push(`${result.status} ${result.detail}`);
	}
	assert.deepEqual(refusals, Array(3).fill("NO [AUTHENTICATIONFAILED] Authentication failed"));

	// Suspending a tenant refuses new logins and ends its open sessions at the next credential check.
	b.state.active = false;
	const late = await open();
	assert.equal((await late.login("me@b-example.test", keyB.fullKey)).detail, "[AUTHENTICATIONFAILED] Authentication failed");
	await clientB.expect("BYE");
	assert.equal((await clientA.cmd("NOOP")).status, "OK", "the other tenant is untouched");
});

test("IMAP: after login every command runs as the session's tenant, including the updates flushed before its response", async (t) => {
	// APPEND and UID MOVE after SELECT flush the folder's changes before the tagged OK; that flush ran outside the
	// tenant (TenantContextError) while the message had been stored, so clients retried and duplicated it.
	setup(t);
	const a = await tenantWorld(t, "a");
	const b = await tenantWorld(t, "b");
	a.addMessage({ id: "a1" });
	a.addMessage({ id: "a2" });
	const keyA = await a.addKey({ id: "ka" });
	const server = new m.ImapServer({ env: m.noTenantEnv(), hostname: "mail.test", tlsPort: null, starttlsPort: 0, host: "127.0.0.1", certificate: null, allowPlaintext: true, failureDelayMs: 0, pollMs: 50, tenantFor: resolverFor([a, b]), timeouts: { revalidateMs: 60_000 } });
	const ports = await server.start();
	later(t, () => server.stop());
	const errors = [];
	t.mock.method(console, "error", (...args) => errors.push(args.map(String).join(" ")));
	const client = await connectPlainClient(ports.starttlsPort);
	later(t, () => client.end());
	await client.greeting();
	assert.equal((await client.login("me@example.test", keyA.fullKey)).status, "OK");
	assert.equal((await client.cmd("SELECT INBOX")).status, "OK");
	const body = "From: me@example.test\r\nSubject: appended\r\n\r\nhello\r\n";
	client.write(`ap APPEND INBOX {${Buffer.byteLength(body)}+}\r\n${body}\r\n`);
	const appended = await client.finish("ap");
	assert.equal(appended.status, "OK", appended.text);
	assert.equal((await client.cmd('CREATE "Moved"')).status, "OK");
	const moved = await client.cmd('UID MOVE 1 "Moved"');
	assert.equal(moved.status, "OK", moved.text);
	assert.equal((await client.cmd("NOOP")).status, "OK");
	// IDLE: the tenant's notifier wakes the session, which reads the folder as its tenant.
	later(t, () => a.closeRuntime());
	assert.equal((await client.cmd("SELECT INBOX")).status, "OK");
	client.write("id IDLE\r\n");
	await client.expect("+ ");
	a.addMessage({ id: "a3" });
	await client.expect("EXISTS", 3000);
	client.write("DONE\r\n");
	assert.equal((await client.finish("id")).status, "OK");
	assert.deepEqual(errors.filter((line) => /TenantContextError|No tenant in context|SERVERBUG/.test(line)), []);
});

test("IMAP: when the tenant's runtime closes (suspension), its open sessions get a clean BYE at once; other tenants keep theirs", async (t) => {
	setup(t);
	const a = await tenantWorld(t, "a");
	const b = await tenantWorld(t, "b");
	const keyA = await a.addKey({ id: "ka" });
	const keyB = await b.addKey({ id: "kb" });
	// The periodic credential check is far away: only the close notice can end the session in time.
	const server = new m.ImapServer({ env: m.noTenantEnv(), hostname: "mail.test", tlsPort: null, starttlsPort: 0, host: "127.0.0.1", certificate: null, allowPlaintext: true, failureDelayMs: 0, pollMs: 100, tenantFor: resolverFor([a, b]), timeouts: { revalidateMs: 600_000 } });
	const ports = await server.start();
	later(t, () => server.stop());
	const open = async (user, key) => {
		const client = await connectPlainClient(ports.starttlsPort);
		later(t, () => client.end());
		await client.greeting();
		assert.equal((await client.login(user, key)).status, "OK");
		await client.cmd("SELECT INBOX");
		return client;
	};
	const clientA = await open("me@example.test", keyA.fullKey);
	const clientB = await open("me@b-example.test", keyB.fullKey);
	clientA.write("i1 IDLE\r\n");
	await clientA.expect("+ ");
	a.closeRuntime();
	await clientA.expect("* BYE Service unavailable", 2000);
	await clientA.closedPromise;
	assert.equal((await clientB.cmd("NOOP")).status, "OK");
	// A command that races the close is refused cleanly, never with an internal error.
	b.state.active = false;
	const refused = await clientB.cmd("NOOP");
	assert.match(refused.text, /\* BYE Service unavailable/);
	assert.equal(refused.status, "NO");
	assert.doesNotMatch(refused.text, /SERVERBUG/);
});

test("submission: AUTH is routed by the login's domain; unknown domains and other tenants' keys fail alike", async (t) => {
	setup(t);
	const a = await tenantWorld(t, "a");
	const b = await tenantWorld(t, "b");
	const keyA = await a.addKey({ id: "ka", scopes: ["submission"] });
	const keyB = await b.addKey({ id: "kb", scopes: ["submission"] });
	const server = new m.SubmissionServer({ env: m.noTenantEnv(), hostname: "mail.test", tlsPort: null, starttlsPort: 0, host: "127.0.0.1", certificate: null, allowPlaintext: true, failureDelayMs: 0, tenantFor: resolverFor([a, b]) });
	const ports = await server.start();
	later(t, () => server.stop());
	t.mock.method(console, "warn", () => {});
	const verify = (user, pass) => nodemailer.createTransport({ host: "127.0.0.1", port: ports.starttlsPort, secure: false, ignoreTLS: true, auth: { user, pass } }).verify();
	assert.equal(await verify("me@example.test", keyA.fullKey), true);
	assert.equal(await verify("me@b-example.test", keyB.fullKey), true);
	await assert.rejects(verify("me@b-example.test", keyA.fullKey), /535/);
	await assert.rejects(verify("me@unknown.test", keyA.fullKey), /535/);
	b.state.active = false;
	await assert.rejects(verify("me@b-example.test", keyB.fullKey), /535/, "a suspended tenant's logins are refused");
	b.state.active = true;
	// An open session of a tenant whose runtime closes is told 421 and closed, not left serving a closed database.
	const client = await connectSmtpPlain(ports.starttlsPort);
	later(t, () => client.end());
	await client.reply();
	await client.cmd("EHLO client.test");
	assert.equal((await client.authPlain("me@b-example.test", keyB.fullKey)).code, 235);
	b.closeRuntime();
	const notice = await client.reply(2000);
	assert.equal(notice.code, 421);
	assert.match(notice.text, /4\.3\.2/);
	await client.closedPromise;
});

test("IMAP: the Promotions folder follows each tenant's own setting, even when the mailbox ids are the same", async (t) => {
	setup(t);
	const a = await tenantWorld(t, "a");
	const b = await tenantWorld(t, "b");
	for (const [world, mode] of [[a, "separate"], [b, "show"]]) {
		world.addMessage({ id: "p", category: "promotions" });
		world.addMessage({ id: "n" });
		world.database.db.prepare("INSERT OR REPLACE INTO mailbox_promotion_settings (mailbox_id, mode, updated_at) VALUES ('m1', ?, 1)").run(mode);
	}
	const keyA = await a.addKey({ id: "ka" });
	const keyB = await b.addKey({ id: "kb" });
	const server = new m.ImapServer({ env: m.noTenantEnv(), hostname: "mail.test", tlsPort: null, starttlsPort: 0, host: "127.0.0.1", certificate: null, allowPlaintext: true, failureDelayMs: 0, pollMs: 50, tenantFor: resolverFor([a, b]) });
	const ports = await server.start();
	later(t, () => server.stop());
	const errors = [];
	t.mock.method(console, "error", (...args) => errors.push(args.map(String).join(" ")));
	const open = async (user, key) => {
		const client = await connectPlainClient(ports.starttlsPort);
		later(t, () => client.end());
		await client.greeting();
		assert.equal((await client.login(user, key.fullKey)).status, "OK");
		return client;
	};
	// Both sessions are open at once, and their first syncs run together.
	const [clientA, clientB] = await Promise.all([open("me@example.test", keyA), open("me@b-example.test", keyB)]);
	const [listA, listB] = await Promise.all([clientA.cmd('LIST "" "*"'), clientB.cmd('LIST "" "*"')]);
	assert.match(listA.text, /Promotions/);
	assert.doesNotMatch(listB.text, /Promotions/);
	const [inboxA, inboxB] = await Promise.all([clientA.cmd("SELECT INBOX"), clientB.cmd("SELECT INBOX")]);
	assert.match(inboxA.text, /\* 1 EXISTS/);
	assert.match(inboxB.text, /\* 2 EXISTS/);
	assert.match((await clientA.cmd("SELECT Promotions")).text, /\* 1 EXISTS/);
	assert.equal((await clientB.cmd("SELECT Promotions")).status, "NO");

	// Moving inside one tenant leaves the other, with the same message ids, untouched.
	assert.equal((await clientA.cmd("UID MOVE 1:* INBOX")).status, "OK");
	const category = (world) => world.database.db.prepare("SELECT category FROM messages WHERE id = 'p'").get().category;
	assert.equal(category(a), "primary");
	assert.equal(category(b), "promotions");
	assert.deepEqual(errors, []);
});
