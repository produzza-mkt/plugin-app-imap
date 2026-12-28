import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { connectTlsClient } from "./helpers/imap-client.mjs";
import { makeHelpers, seedWorld } from "./helpers/imap-world.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const directory = mkdtempSync(join(process.env.TMPDIR ?? root, "mailflare-imap-promotions-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { ImapServer } from "./packages/plugin-app-imap/src/server/imap/server.ts";
			export { generateAppPassword } from "./src/lib/api-keys.ts";
			export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
			export { clearLoginAuditMemory } from "./packages/plugin-app-imap/src/lib/imap/auth.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./packages/plugin-app-imap/tests/helpers/migrate.ts";
			export { openFileBucket } from "./server/runtime/file-bucket.ts";
			export { openRateLimiter } from "./server/runtime/misc.ts";
			export { syncMailbox, syncMailboxUnserialized } from "./packages/plugin-app-imap/src/lib/imap/sync.ts";
		`,
		resolveDir: root,
		sourcefile: "imap-promotions-test-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const { ImapServer, generateAppPassword, clearApiKeyVerificationCache, clearLoginAuditMemory, SqliteDatabase, applyMigrations, openFileBucket, openRateLimiter, syncMailbox, syncMailboxUnserialized } = await import(pathToFileURL(join(directory, "entry.mjs")).href);

// A throwaway certificate for 127.0.0.1 / localhost, made once for the file.
const keyPath = join(directory, "key.pem");
const certPath = join(directory, "cert.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
const certificate = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
const ca = certificate.cert;

async function world(t, options = {}) {
	clearApiKeyVerificationCache();
	clearLoginAuditMemory();
	const database = new SqliteDatabase(":memory:");
	const bucketDir = mkdtempSync(join(directory, "blobs-"));
	const bucket = openFileBucket(bucketDir);
	await applyMigrations(database, join(root, "drizzle/migrations"));
	seedWorld(database.db);
	const helpers = makeHelpers(database.db, generateAppPassword);
	const env = { DB: database, BUCKET: bucket, MAILFLARE_RUNTIME: "node", DEVICE_LOGIN_RATE_LIMIT: openRateLimiter(10, 60) };
	const server = new ImapServer({ env, hostname: "mail.example.test", tlsPort: 0, starttlsPort: null, host: "127.0.0.1", certificate, failureDelayMs: 0, pollMs: 100, ...options });
	const ports = await server.start();
	t.after(async () => {
		await server.stop();
		database.db.close();
		clearApiKeyVerificationCache();
	});
	const sqlite = database.db;
	const addRaw = async (id, raw, overrides = {}) => {
		await bucket.put(`raw/${id}.eml`, raw);
		return helpers.addMessage({ id, raw_r2_key: `raw/${id}.eml`, ...overrides });
	};
	return { ...helpers, sqlite, env, server, ports, bucket, addRaw, open: () => connectTlsClient(ports.tlsPort, ca) };
}

async function loggedIn(w, key, user = "me@example.test") {
	const client = await w.open();
	await client.greeting();
	const result = await client.login(user, key.fullKey);
	assert.equal(result.status, "OK", result.text);
	return client;
}

const RAW = "From: Shop <shop@x.test>\r\nTo: me@example.test\r\nSubject: Sale\r\nDate: Mon, 1 Jan 2024 10:00:00 +0000\r\nMessage-ID: <sale@x.test>\r\n\r\nbody\r\n";
const promo = { category: "promotions" };

function setMode(w, mode, mailbox = "m1") {
	w.sqlite.prepare("DELETE FROM mailbox_promotion_settings WHERE mailbox_id = ?").run(mailbox);
	if (mode) w.sqlite.prepare("INSERT INTO mailbox_promotion_settings (mailbox_id, mode, updated_at) VALUES (?, ?, 1)").run(mailbox, mode);
}
const uids = (w, folder, mailbox = "m1") => w.sqlite.prepare("SELECT uid, message_id FROM imap_uids WHERE mailbox_id = ? AND folder_key = ? ORDER BY uid").all(mailbox, folder).map((row) => [row.uid, row.message_id]);
const validity = (w, folder, mailbox = "m1") => w.sqlite.prepare("SELECT uidvalidity FROM imap_folder_state WHERE id = ?").get(`${mailbox}:${folder}`)?.uidvalidity;
const messageRow = (w, id) => ({ ...w.sqlite.prepare("SELECT status, folder_id, category FROM messages WHERE id = ?").get(id) });
const names = (answer) => [...answer.text.matchAll(/^\* LIST \([^)]*\) "\/" "?([^"\r\n]+)"?\r$/gm)].map((match) => match[1]);

async function session(t, mode = "separate", before = () => {}) {
	const w = await world(t);
	setMode(w, mode);
	await before(w);
	const client = await loggedIn(w, await w.addKey({ id: "k1" }));
	t.after(() => client.end());
	return { w, client };
}

test("LIST has Promotions only in a mailbox that keeps promotions apart, shared mailboxes included", async (t) => {
	for (const mode of [null, "off", "show"]) {
		const { client } = await session(t, mode);
		assert.ok(!names(await client.cmd('LIST "" "*"')).some((name) => name.includes("Promotions")), `mode ${mode}`);
		assert.equal((await client.cmd("SELECT Promotions")).status, "NO");
	}
	const { w, client } = await session(t);
	const listed = await client.cmd('LIST "" "*"');
	assert.deepEqual(names(listed).filter((name) => name.includes("Promotions")), ["Promotions"]);
	assert.match(listed.text, /\* LIST \(\\HasNoChildren\) "\/" "?Promotions"?\r\n/, "no special-use attribute");
	setMode(w, "separate", "ms");
	assert.deepEqual(names(await client.cmd('LIST "" "*"')).filter((name) => name.includes("Promotions")), ["Promotions", "Shared/team@other.test/Promotions"]);
});

test("a folder of the user's own called Promotions stays reachable, and the name cannot be taken, renamed or deleted", async (t) => {
	const { w, client } = await session(t, "separate", (world) => {
		world.sqlite.exec("INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('f1', 'u1', 'm1', 'Promotions', 1), ('f2', 'u1', 'm1', 'Other', 1)");
		world.addMessage({ id: "own", folder_id: "f1" });
		world.addMessage({ id: "p1", ...promo });
	});
	assert.deepEqual(names(await client.cmd('LIST "" "Promo*"')), ["Promotions", "Promotions (folder)"]);
	assert.match((await client.cmd("SELECT Promotions")).text, /\* 1 EXISTS/);
	assert.match((await client.cmd("FETCH 1 (ENVELOPE)")).text, /subject p1/);
	await client.cmd('SELECT "Promotions (folder)"');
	assert.match((await client.cmd("FETCH 1 (ENVELOPE)")).text, /subject own/);
	assert.match((await client.cmd("CREATE Promotions")).detail, /ALREADYEXISTS/);
	assert.match((await client.cmd("RENAME Other Promotions")).detail, /ALREADYEXISTS/);
	assert.equal((await client.cmd("DELETE Promotions")).status, "NO");
	assert.equal((await client.cmd("RENAME Promotions Elsewhere")).status, "NO");
	setMode(w, "show");
	assert.deepEqual(names(await client.cmd('LIST "" "Promo*"')), ["Promotions"], "an ordinary name again");
	await client.cmd("SELECT Promotions");
	assert.match((await client.cmd("FETCH 1 (ENVELOPE)")).text, /subject own/);
});

test("promotions are only in Promotions; the other modes leave them in INBOX", async (t) => {
	const seed = (world) => { world.addMessage({ id: "a" }); world.addMessage({ id: "p", ...promo }); world.addMessage({ id: "b", category: "primary" }); world.addMessage({ id: "arch", status: "archived", ...promo }); };
	const { w, client } = await session(t, "separate", seed);
	assert.match((await client.cmd("SELECT INBOX")).text, /\* 2 EXISTS/);
	assert.match((await client.cmd("SELECT Promotions")).text, /\* 1 EXISTS/);
	assert.match((await client.cmd("STATUS Promotions (MESSAGES UNSEEN)")).text, /MESSAGES 1 UNSEEN 1/);
	assert.deepEqual([uids(w, "inbox"), uids(w, "promotions"), uids(w, "archive")], [[[1, "a"], [2, "b"]], [[1, "p"]], [[1, "arch"]]]);
	for (const mode of [null, "show"]) {
		const other = await session(t, mode, seed);
		assert.match((await other.client.cmd("SELECT INBOX")).text, /\* 3 EXISTS/);
		assert.equal(validity(other.w, "promotions"), undefined);
	}
});

test("a change of category alone, made on the web, moves the message between the two folders", async (t) => {
	const { w, client } = await session(t, "separate", (world) => { world.addMessage({ id: "a" }); world.addMessage({ id: "b" }); });
	await client.cmd("SELECT INBOX");
	w.sqlite.prepare("UPDATE messages SET category = 'promotions' WHERE id = 'a'").run();
	assert.match((await client.cmd("NOOP")).text, /\* 1 EXPUNGE/);
	assert.deepEqual([uids(w, "inbox"), uids(w, "promotions")], [[[2, "b"]], [[1, "a"]]]);
	w.sqlite.prepare("UPDATE messages SET category = 'primary' WHERE id = 'a'").run();
	assert.match((await client.cmd("NOOP")).text, /\* 2 EXISTS/);
	assert.deepEqual([uids(w, "inbox"), uids(w, "promotions")], [[[2, "b"], [3, "a"]], []]);
});

test("turning the mode on and off moves only the promotions: other UIDs and UIDVALIDITY stay", async (t) => {
	const w = await world(t);
	w.addMessage({ id: "a" }); w.addMessage({ id: "p", ...promo }); w.addMessage({ id: "b" });
	await syncMailbox(w.env, "m1");
	const inbox = validity(w, "inbox");
	assert.deepEqual(uids(w, "inbox"), [[1, "a"], [2, "p"], [3, "b"]]);
	setMode(w, "separate");
	await syncMailbox(w.env, "m1");
	assert.deepEqual([uids(w, "inbox"), uids(w, "promotions")], [[[1, "a"], [3, "b"]], [[1, "p"]]]);
	assert.deepEqual(w.sqlite.prepare("SELECT uid FROM imap_expunged WHERE mailbox_id = 'm1' AND folder_key = 'inbox'").all().map((row) => row.uid), [2]);
	const promotions = validity(w, "promotions");
	// A sync with nothing to do, and a full rebuild because the change log was trimmed, keep both folders as they are.
	await syncMailbox(w.env, "m1");
	w.sqlite.prepare("UPDATE imap_mailbox_state SET jmap_seq = -1 WHERE mailbox_id = 'm1'").run();
	await syncMailbox(w.env, "m1");
	assert.deepEqual([uids(w, "inbox"), uids(w, "promotions"), validity(w, "promotions")], [[[1, "a"], [3, "b"]], [[1, "p"]], promotions]);
	setMode(w, "off");
	await syncMailbox(w.env, "m1");
	assert.deepEqual([uids(w, "inbox"), uids(w, "promotions"), validity(w, "promotions")], [[[1, "a"], [3, "b"], [4, "p"]], [], undefined]);
	assert.equal(validity(w, "inbox"), inbox);
});

test("a mode change interrupted halfway is finished by the next sync", async (t) => {
	for (const point of ["imap_uids", "imap_folder_state"]) {
		const w = await world(t);
		w.addMessage({ id: "a" }); w.addMessage({ id: "p", ...promo });
		await syncMailbox(w.env, "m1");
		setMode(w, "separate");
		w.sqlite.exec(`CREATE TRIGGER boom BEFORE INSERT ON ${point} WHEN NEW.folder_key = 'promotions' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
		await assert.rejects(syncMailbox(w.env, "m1"));
		w.sqlite.exec("DROP TRIGGER boom");
		w.addMessage({ id: "late", ...promo });
		await syncMailbox(w.env, "m1");
		assert.deepEqual([uids(w, "inbox"), uids(w, "promotions").map((row) => row[1])], [[[1, "a"]], ["p", "late"]], point);
	}
});

test("syncs that see the mode change at the same time give one result", async (t) => {
	const w = await world(t);
	for (let i = 0; i < 30; i++) w.addMessage({ id: `x${i}`, category: i % 2 ? "promotions" : null });
	await syncMailbox(w.env, "m1");
	// Batches one at a time, as transactions on the same row lock are; reads of the syncs interleave.
	let queue = Promise.resolve();
	const env = { ...w.env, DB: { prepare: (sql) => w.env.DB.prepare(sql), batch: (statements) => { const turn = queue.then(() => w.env.DB.batch(statements)); queue = turn.then(() => {}, () => {}); return turn; } } };
	for (const mode of ["separate", "off", "separate"]) {
		setMode(w, mode);
		await Promise.all([1, 2, 3].map(() => syncMailboxUnserialized(env, "m1")));
		const held = [...uids(w, "inbox"), ...uids(w, "promotions")].map((row) => row[1]);
		assert.equal(held.length, 30, mode);
		assert.equal(new Set(held).size, 30, mode);
		assert.equal(uids(w, "promotions").length, mode === "separate" ? 15 : 0);
	}
});

test("MOVE between INBOX and Promotions is the web app's correction, with COPYUID", async (t) => {
	const { w, client } = await session(t, "separate", (world) => { world.addMessage({ id: "a" }); world.addMessage({ id: "p", ...promo }); });
	await client.cmd("SELECT INBOX");
	const out = await client.cmd("UID MOVE 1 Promotions");
	assert.equal(out.status, "OK", out.text);
	assert.match(out.text, new RegExp(`COPYUID ${validity(w, "promotions")} 1 2\\]`));
	assert.match(out.text, /\* 1 EXPUNGE/);
	assert.equal(messageRow(w, "a").category, "promotions");
	await client.cmd("SELECT Promotions");
	const back = await client.cmd("UID MOVE 1:2 INBOX");
	assert.equal(back.status, "OK", back.text);
	assert.match(back.text, new RegExp(`COPYUID ${validity(w, "inbox")} 1:2 `));
	assert.deepEqual([messageRow(w, "a").category, messageRow(w, "p").category], ["primary", "primary"], "explicit, so automatic sorting leaves them");
	assert.deepEqual(uids(w, "promotions"), []);
});

test("MOVE from Promotions to Archive or Trash and back to INBOX works; the message lands in INBOX", async (t) => {
	const { w, client } = await session(t, "separate", (world) => world.addMessage({ id: "p", ...promo }));
	await client.cmd("SELECT Promotions");
	assert.equal((await client.cmd("MOVE 1 Trash")).status, "OK");
	assert.deepEqual(messageRow(w, "p"), { status: "trash", folder_id: null, category: "promotions" });
	await client.cmd("SELECT Trash");
	assert.equal((await client.cmd("MOVE 1 INBOX")).status, "OK");
	assert.deepEqual(messageRow(w, "p"), { status: "received", folder_id: null, category: "primary" });
	assert.deepEqual(uids(w, "inbox").map((row) => row[1]), ["p"]);
});

test("a MOVE to INBOX in the other modes does not touch the category", async (t) => {
	const { w, client } = await session(t, "show", (world) => world.addMessage({ id: "p", status: "archived", ...promo }));
	await client.cmd("SELECT Archive");
	assert.equal((await client.cmd("MOVE 1 INBOX")).status, "OK");
	assert.deepEqual(messageRow(w, "p"), { status: "received", folder_id: null, category: "promotions" });
});

test("Junk to Promotions puts the message back as a promotion", async (t) => {
	const { w, client } = await session(t, "separate", (world) => world.addRaw("j", RAW, { status: "spam" }));
	await client.cmd("SELECT Junk");
	const moved = await client.cmd("MOVE 1 Promotions");
	assert.equal(moved.status, "OK", moved.text);
	assert.deepEqual(messageRow(w, "j"), { status: "received", folder_id: null, category: "promotions" });
});

test("COPY and APPEND file by destination; sent mail is refused in Promotions", async (t) => {
	const { w, client } = await session(t, "separate", async (world) => {
		await world.addRaw("a", RAW);
		await world.addRaw("p", RAW, promo);
		await world.addRaw("s", RAW, { direction: "outbound", status: "sent" });
	});
	await client.cmd("SELECT INBOX");
	const copied = await client.cmd("COPY 1 Promotions");
	assert.match(copied.detail, /COPYUID \d+ 1 2\]/, copied.text);
	assert.equal(messageRow(w, "a").category, null, "the original stays");
	await client.cmd("SELECT Promotions");
	assert.equal((await client.cmd("COPY 1 INBOX")).status, "OK");
	assert.equal(uids(w, "inbox").length, 2);
	const bytes = Buffer.from(RAW.replace("sale@", "other@"), "latin1");
	client.write(`ap APPEND Promotions {${bytes.length}}\r\n`);
	await client.expect("+ Ready\r\n", 4000);
	client.write(`${bytes.toString("latin1")}\r\n`);
	const appended = await client.finish("ap", 8000);
	assert.match(appended.detail, /APPENDUID \d+ 3\]/, appended.text);
	assert.equal(uids(w, "promotions").length, 3);
	await client.cmd("SELECT Sent");
	for (const verb of ["MOVE", "COPY"]) assert.equal((await client.cmd(`${verb} 1 Promotions`)).status, "NO", verb);
	assert.equal(messageRow(w, "s").status, "sent");
});

test("flags, FETCH and EXPUNGE work inside Promotions and leave INBOX alone", async (t) => {
	const { w, client } = await session(t, "separate", (world) => { world.addMessage({ id: "a" }); world.addMessage({ id: "p1", ...promo }); world.addMessage({ id: "p2", ...promo }); });
	await client.cmd("SELECT Promotions");
	assert.match((await client.cmd("STORE 1 +FLAGS (\\Seen \\Deleted)")).text, /\* 1 FETCH \(FLAGS \(\\Seen \\Deleted\) UID 1\)/);
	assert.equal(w.sqlite.prepare("SELECT read FROM messages WHERE id = 'p1'").get().read, 1);
	assert.match((await client.cmd("EXPUNGE")).text, /\* 1 EXPUNGE/);
	assert.deepEqual([uids(w, "promotions"), uids(w, "inbox")], [[[2, "p2"]], [[1, "a"]]]);
	assert.match((await client.cmd("UID FETCH 2 (FLAGS)")).text, /UID 2/);
});

test("a session in Promotions is closed when the mailbox stops keeping promotions apart", async (t) => {
	const { w, client } = await session(t, "separate", (world) => world.addMessage({ id: "p", ...promo }));
	await client.cmd("SELECT Promotions");
	setMode(w, "off");
	client.write("n1 NOOP\r\n");
	await client.expect("* BYE", 5000);
	const again = await loggedIn(w, await w.addKey({ id: "k2" }));
	t.after(() => again.end());
	assert.match((await again.cmd("SELECT INBOX")).text, /\* 1 EXISTS/);
});

test("a session in INBOX sees promotions leave when the mode is turned on", async (t) => {
	const { w, client } = await session(t, null, (world) => { world.addMessage({ id: "a" }); world.addMessage({ id: "p", ...promo }); });
	await client.cmd("SELECT INBOX");
	setMode(w, "separate");
	const noop = await client.cmd("NOOP");
	assert.match(noop.text, /\* 2 EXPUNGE/);
	assert.doesNotMatch(noop.text, /BYE/);
	assert.match((await client.cmd("SELECT Promotions")).text, /\* 1 EXISTS/);
});

test("Promotions works as the first thing a client touches, before any folder was opened", async (t) => {
	const seed = (world) => { world.addMessage({ id: "p", ...promo }); };
	const status = await session(t, "separate", seed);
	assert.match((await status.client.cmd("STATUS Promotions (MESSAGES)")).text, /MESSAGES 1\)/);
	const literal = Buffer.from(RAW, "latin1");
	for (const synced of [false, true]) {
		const { w, client } = await session(t, null, seed);
		if (synced) await syncMailbox(w.env, "m1");
		setMode(w, "separate");
		client.write(`ap APPEND Promotions {${literal.length}}\r\n`);
		await client.expect("+ Ready\r\n", 4000);
		client.write(`${RAW}\r\n`);
		const appended = await client.finish("ap", 8000);
		assert.match(appended.detail, /APPENDUID \d+ 2\]/, `synced before: ${synced} ${appended.text}`);
	}
});

test("the Promotions folder of a shared mailbox nobody has synced can be opened, and filled with full access", async (t) => {
	const seed = async (world) => {
		setMode(world, "separate", "ms");
		await world.addRaw("a", RAW);
		world.addMessage({ id: "sp", mailbox_id: "ms", ...promo });
	};
	const reader = await session(t, null, seed);
	const selected = await reader.client.cmd("SELECT Shared/team@other.test/Promotions");
	assert.match(selected.text, /\* 1 EXISTS/);
	assert.match(selected.detail, /READ-ONLY/);
	const { w, client } = await session(t, null, async (world) => {
		await seed(world);
		world.sqlite.exec("UPDATE mailbox_access SET permission = 'full_access' WHERE id = 'ma1'");
	});
	await client.cmd("SELECT INBOX");
	const copied = await client.cmd("COPY 1 Shared/team@other.test/Promotions");
	const answered = copied.detail.match(/COPYUID (\d+) 1 (\d+)\]/);
	assert.ok(answered, copied.text);
	const held = uids(w, "promotions", "ms");
	assert.equal(held.length, 2);
	assert.equal(Number(answered[1]), validity(w, "promotions", "ms"));
	assert.equal(held.find((row) => row[1] !== "sp")[0], Number(answered[2]), "the UID answered is the copy's");
});
