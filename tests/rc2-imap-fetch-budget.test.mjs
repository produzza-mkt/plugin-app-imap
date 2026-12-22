import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// rc2 P4, finding A4 (D-OOM): building the FETCH index of a message holds the whole message (and copies of it) in
// memory, and a BODY[] section was read into one buffer. A process-wide byte budget, charged before the bytes are
// read, makes a FETCH over the budget wait instead of allocating; sections are read and sent in ranges.

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const directory = mkdtempSync(join(process.env.TMPDIR ?? root, "mailflare-rc2-fetch-budget-"));
after(() => rmSync(directory, { recursive: true, force: true }));

/** Each module is built on its own, so one that does not exist yet fails its tests by assertion, not the whole file. */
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

const base = await load("base", `
	export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
	export { applyMigrations } from "./packages/plugin-app-imap/tests/helpers/migrate.ts";
	export { openFileBucket } from "./server/runtime/file-bucket.ts";
	export * as fetch from "./packages/plugin-app-imap/src/lib/imap/fetch.ts";
`);
const memory = await load("memory", `export * from "./packages/plugin-app-imap/src/lib/imap/memory.ts";`);
const budget = await load("budget", `export * from "./packages/plugin-app-imap/src/lib/imap/budget.ts";`);
const f = base.fetch;

function raw(subject, size) {
	const head = `From: a@b.test\r\nTo: me@example.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@b.test>\r\n\r\n`;
	const line = `${"x".repeat(76)}\r\n`;
	return head + line.repeat(Math.ceil((size - head.length) / line.length));
}

async function store(t) {
	const database = new base.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await base.applyMigrations(database, join(root, "drizzle/migrations"));
	const sqlite = database.db;
	sqlite.exec(`
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('u1', 'u1@example.test', 'x', 'U', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, created_at) VALUES ('d1', 'u1', 'example.test', 'z', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('m1', 'u1', 'd1', 'me', 1);
	`);
	const bucket = base.openFileBucket(mkdtempSync(join(directory, "bucket-")));
	const reads = [];
	const holds = new Map();
	const spy = {
		get: async (key, options) => {
			reads.push({ key, range: options?.range });
			const hold = holds.get(key);
			if (hold && !options?.range) await hold;
			return bucket.get(key, options);
		},
		put: (...args) => bucket.put(...args),
		delete: (...args) => bucket.delete(...args),
		list: (...args) => bucket.list(...args),
		head: (...args) => bucket.head(...args),
	};
	const env = { DB: database, BUCKET: spy, MAIL_HOSTNAME: "mail.example.test" };
	let counter = 0;
	const add = async (source) => {
		const id = `g${++counter}`;
		await bucket.put(`inbound/${id}.eml`, source);
		sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, subject, text_body, raw_r2_key, created_at) VALUES (?, 'u1', 'm1', 'inbound', 'a@b.test', 'me@example.test', 'received', 's', 't', ?, ?)").run(id, `inbound/${id}.eml`, 1000 + counter);
		return id;
	};
	/** Blocks whole-object reads of `id` until the returned function is called. */
	const hold = (id) => {
		let release;
		holds.set(`inbound/${id}.eml`, new Promise((resolve) => (release = resolve)));
		return () => release();
	};
	const wholeReads = (id) => reads.filter((read) => read.key === `inbound/${id}.eml` && !read.range).length;
	return { env, add, hold, reads, wholeReads };
}

const turns = (count = 20) => new Promise((resolve) => setTimeout(resolve, count));

test("FETCH acima do orçamento espera, não aloca: the index of a second large message is not read while the budget is held", async (t) => {
	assert.ok(f?.indexMemory, "src/lib/imap/fetch.ts exports the process-wide index budget (indexMemory)");
	assert.equal(typeof f.INDEX_MEMORY_FACTOR, "number");
	const { env, add, hold, wholeReads } = await store(t);
	const size = 200_000;
	const first = await add(raw("first", size));
	const second = await add(raw("second", size));
	const saved = f.indexMemory.total;
	t.after(() => (f.indexMemory.total = saved));
	// Room for one message at its full cost, not for two.
	f.indexMemory.total = Math.ceil(size * f.INDEX_MEMORY_FACTOR * 1.5);

	const releaseFirst = hold(first);
	const one = f.getMessageIndex(env, first);
	while (wholeReads(first) === 0) await turns(5);
	const two = f.getMessageIndex(env, second);
	await turns(60);
	assert.equal(wholeReads(second), 0, "the second message waits for the budget: its bytes are not read");
	assert.ok(f.indexMemory.queued >= 1, "and it is queued");
	releaseFirst();
	const [a, b] = await Promise.all([one, two]);
	assert.ok(a.size >= size && b.size >= size);
	assert.equal(wholeReads(second), 1, "once the first is done the second is read");
	assert.equal(f.indexMemory.inUse, 0, "everything charged is given back");
});

test("a message larger than the whole budget still gets indexed, alone, instead of waiting forever", async (t) => {
	assert.ok(f?.indexMemory, "indexMemory exists");
	const { env, add } = await store(t);
	const id = await add(raw("huge", 100_000));
	const saved = f.indexMemory.total;
	t.after(() => (f.indexMemory.total = saved));
	f.indexMemory.total = 1000;
	const index = await f.getMessageIndex(env, id);
	assert.ok(index.size >= 100_000);
	assert.equal(f.indexMemory.inUse, 0);
});

test("a large BODY[] is read in ranges of at most one chunk, never as one buffer", async (t) => {
	assert.equal(typeof f?.openSection, "function", "src/lib/imap/fetch.ts exports openSection");
	assert.equal(typeof f.SECTION_CHUNK, "number");
	const { env, add, reads } = await store(t);
	const source = raw("big", 3 * f.SECTION_CHUNK + 12345);
	const id = await add(source);
	await f.getMessageIndex(env, id);
	reads.length = 0;
	const opened = await f.openSection(env, id, { part: "", kind: "all" });
	assert.equal(opened.length, source.length);
	assert.equal(opened.total, source.length);
	const pieces = [];
	for await (const piece of opened.chunks) pieces.push(Buffer.from(piece));
	assert.equal(Buffer.concat(pieces).toString("latin1"), source);
	assert.ok(reads.length >= 4, "several reads");
	for (const read of reads) assert.ok(read.range && read.range.length <= f.SECTION_CHUNK, `each read is a range of at most one chunk: ${JSON.stringify(read.range)}`);
	const partial = await f.openSection(env, id, { part: "", kind: "all", partial: { offset: 10, length: 20 } });
	const bytes = [];
	for await (const piece of partial.chunks) bytes.push(Buffer.from(piece));
	assert.equal(Buffer.concat(bytes).toString("latin1"), source.slice(10, 30));
});

test("the byte budget waits in order, clamps an oversize job and refuses beyond its queue", async () => {
	assert.equal(typeof budget.ByteBudget, "function", "src/lib/imap/budget.ts exports ByteBudget");
	const b = new budget.ByteBudget(100, 2);
	const r1 = await b.acquire(60);
	const order = [];
	const p2 = b.acquire(60).then((release) => (order.push("second"), release));
	const p3 = b.acquire(10).then((release) => (order.push("third"), release));
	await turns(5);
	assert.deepEqual(order, [], "the second waits, and the small third does not overtake it");
	await assert.rejects(() => b.acquire(1), /busy/i, "beyond the queue the server is busy");
	r1();
	const r2 = await p2;
	const r3 = await p3;
	assert.deepEqual(order, ["second", "third"]);
	r2();
	r3();
	r3();
	assert.equal(b.inUse, 0, "a release counts once");
	const big = await b.acquire(10_000);
	assert.equal(b.inUse, 100, "an oversize job is charged the whole budget");
	big();
});

test("the memory budget follows the container's limit and never exceeds today's cap", () => {
	assert.equal(typeof memory.memoryBudget, "function", "src/lib/imap/memory.ts exports memoryBudget");
	const MiB = 1024 * 1024;
	assert.equal(memory.memoryBudget(1 / 8, 256 * MiB, 384 * MiB), 48 * MiB, "a 384 MB container gets an eighth");
	assert.equal(memory.memoryBudget(1 / 8, 256 * MiB, 64 * 1024 * MiB), 256 * MiB, "a big machine keeps the cap");
	assert.ok(memory.memoryBudget(1 / 8, 256 * MiB, null) > 0, "an unknown limit falls back to the machine's memory");
	assert.equal(memory.parseCgroupLimit("max\n"), null);
	assert.equal(memory.parseCgroupLimit("402653184\n"), 384 * MiB);
	assert.equal(memory.parseCgroupLimit("9223372036854771712\n"), null, "cgroup v1 'unlimited'");
});
