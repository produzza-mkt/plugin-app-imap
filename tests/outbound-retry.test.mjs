import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeHelpers, seedWorld } from "./helpers/imap-world.mjs";

// The retry of temporary refusals: what goes out again, what never does, and that nothing goes out twice.
const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const directory = mkdtempSync(join(process.env.TMPDIR ?? root, "mailflare-outbound-retry-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { sweepOutbound, adoptSubmission, submissionOptions, nextAttempt } from "./packages/plugin-app-imap/src/lib/outbound-retry.ts";
			export { sendEmail, processOutboundQueue } from "./src/lib/email/send.ts";
			export { cancelScheduledSend } from "./src/lib/email/scheduled.ts";
			export { getDb } from "./src/db/index.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./packages/plugin-app-imap/tests/helpers/migrate.ts";
			export { openFileBucket } from "./server/runtime/file-bucket.ts";
		`,
		resolveDir: root,
		sourcefile: "outbound-retry-test-entry.ts",
	},
	outfile: join(directory, "entry.mjs"), bundle: true, platform: "node", format: "esm", target: "node22", tsconfig: join(root, "tsconfig.json"), packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" }, logLevel: "silent",
});
const m = await import(pathToFileURL(join(directory, "entry.mjs")).href);
const MIN = 60_000;
const BUSY = "SMTP DATA failed: 451 busy";

async function world(t) {
	for (const name of ["error", "log"]) t.mock.method(console, name, () => undefined);
	const database = new m.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await m.applyMigrations(database, join(root, "drizzle/migrations"));
	const sqlite = database.db;
	seedWorld(sqlite);
	makeHelpers(sqlite);
	sqlite.prepare("UPDATE domains SET sending_provider = 'cloudflare'").run();
	const w = { sqlite, calls: 0, delivered: 0, woken: [], fail: BUSY };
	w.env = {
		DB: database, BUCKET: m.openFileBucket(mkdtempSync(join(directory, "blobs-"))), MAILFLARE_RUNTIME: "node", APP_URL: "https://mail.example.test",
		OUTBOUND_QUEUE: { send: async (body, options) => void w.woken.push({ body, ...options }) },
		EMAIL: { send: async () => { w.calls += 1; if (w.fail) throw new Error(w.fail); w.delivered += 1; return { messageId: `<ok-${w.calls}@example.test>` }; } },
	};
	w.send = (extra = {}) => m.sendEmail(w.env, { userId: "u1", mailboxId: "m1", from: "me@example.test", to: "a@x.test", subject: "s", text: "t", ...extra });
	w.job = () => sqlite.prepare("SELECT * FROM outbound_jobs").get();
	w.message = () => sqlite.prepare("SELECT status FROM messages").get().status;
	/** Makes the job due and delivers it, as the queue would. */
	w.deliver = async () => {
		sqlite.prepare("UPDATE outbound_jobs SET scheduled_at = ? WHERE status = 'queued'").run(Math.floor(Date.now() / 1000) - 1);
		const job = w.job();
		await m.processOutboundQueue(w.env, { kind: "email.scheduled", jobId: job.id, messageId: job.message_id, scheduledAt: new Date().toISOString() }).catch(() => undefined);
	};
	w.sweep = (now = new Date()) => m.sweepOutbound(w.env, now);
	/** A scheduled message whose first delivery was refused. */
	w.failedScheduled = async () => { await w.send({ scheduledAt: new Date(Date.now() + 60 * MIN) }); await w.deliver(); assert.equal(w.job().status, "failed"); };
	return w;
}

test("the wait doubles from a minute to an hour and ends 23 hours after the first failure", () => {
	const at = (minutes) => m.nextAttempt(0, minutes * MIN);
	assert.deepEqual([0, 1, 2, 4, 8, 16, 32, 64, 124].map((x) => at(x) / MIN), [1, 2, 4, 8, 16, 32, 64, 124, 184]);
	assert.equal(at(22 * 60) / MIN, 23 * 60);
	assert.equal(at(22 * 60 + 1), null);
});

test("a scheduled message refused for now goes out later, once, with the same job", async (t) => {
	const w = await world(t);
	await w.failedScheduled();
	const { id } = w.job();
	w.woken.length = 0;
	await w.sweep();
	assert.equal(w.job().status, "queued");
	assert.equal(w.message(), "queued");
	assert.equal(w.woken.length, 1);
	assert.ok(w.woken[0].delaySeconds > 50 && w.woken[0].delaySeconds <= 61, String(w.woken[0].delaySeconds));
	w.fail = null;
	await w.deliver();
	assert.equal(w.job().status, "sent");
	assert.equal(w.job().id, id);
	assert.equal(w.message(), "sent");
	await w.sweep();
	await w.deliver();
	assert.equal(w.delivered, 1);
});

test("two sweeps at once put the job back a single time", async (t) => {
	const w = await world(t);
	await w.failedScheduled();
	w.woken.length = 0;
	await Promise.all([w.sweep(), w.sweep()]);
	assert.equal(w.woken.length, 1);
});

test("the window counts from the first failure and survives each attempt", async (t) => {
	const w = await world(t);
	await w.failedScheduled();
	await w.sweep();
	const since = JSON.parse(w.job().payload).pluginOptions["app-imap"].failingSince;
	await w.deliver();
	await w.sweep();
	const again = JSON.parse(w.job().payload);
	assert.equal(again.pluginOptions["app-imap"].failingSince, since);
	await w.deliver();
	again.pluginOptions["app-imap"].failingSince = Date.now() - 23 * 60 * MIN;
	w.sqlite.prepare("UPDATE outbound_jobs SET payload = ?").run(JSON.stringify(again));
	await w.sweep();
	assert.equal(w.job().status, "failed", "past the window it stays failed");
});

test("an immediate send reported its error, so it is not sent again behind its author's back", async (t) => {
	const w = await world(t);
	await assert.rejects(w.send());
	await w.sweep();
	assert.equal(w.job().status, "failed");
	assert.equal(w.calls, 1);
});

test("a final refusal and an unconfirmed outcome are not retried", async (t) => {
	for (const fail of ["SMTP DATA failed: 550 no", "AWS request failed (503): x", "who knows"]) {
		const w = await world(t);
		w.fail = fail;
		await w.failedScheduled();
		await w.sweep();
		assert.equal(w.job().status, "failed", fail);
	}
});

test("a message moved to Trash while failed stays unsent; one cancelled while waiting too", async (t) => {
	const trashed = await world(t);
	await trashed.failedScheduled();
	trashed.sqlite.prepare("UPDATE messages SET status = 'trash'").run();
	await trashed.sweep();
	assert.equal(trashed.job().status, "failed");

	const cancelled = await world(t);
	await cancelled.failedScheduled();
	await cancelled.sweep();
	assert.equal(await m.cancelScheduledSend(m.getDb(cancelled.env), cancelled.job().message_id), true);
	await cancelled.sweep(new Date(Date.now() + 10 * MIN));
	assert.equal(cancelled.message(), "draft");
	assert.equal(cancelled.calls, 1);
});

test("a submission is taken over only by its own token, and then goes out", async (t) => {
	const w = await world(t);
	await assert.rejects(w.send({ pluginOptions: m.submissionOptions("token-a") }));
	assert.equal(await m.adoptSubmission(w.env, "u1", "token-b"), null);
	assert.equal(await m.adoptSubmission(w.env, "u2", "token-a"), null);
	assert.equal(await m.adoptSubmission(w.env, "u1", "token-a"), w.job().message_id);
	w.fail = null;
	await w.deliver();
	assert.equal(w.delivered, 1);
});

test("a queue that cannot be woken does not undo the takeover: the sweep delivers it", async (t) => {
	const w = await world(t);
	await assert.rejects(w.send({ pluginOptions: m.submissionOptions("token-a") }));
	w.env.OUTBOUND_QUEUE.send = async () => { throw new Error("disk full"); };
	assert.ok(await m.adoptSubmission(w.env, "u1", "token-a"));
	w.fail = null;
	const overdue = (seconds) => w.sqlite.prepare("UPDATE outbound_jobs SET scheduled_at = ?").run(Math.floor(Date.now() / 1000) - seconds);
	overdue(25 * 3600);
	await w.sweep();
	assert.equal(w.delivered, 0, "a send lost long ago does not go out by surprise");
	overdue(180);
	await w.sweep();
	assert.equal(w.delivered, 1);
});

test("a delivery cut off by a crash ends as unconfirmed and is never sent again; a recent one is left alone", async (t) => {
	for (const cut of ["status = 'sending'", "status = 'queued', scheduled_at = NULL"]) {
		const w = await world(t);
		await w.send({ scheduledAt: new Date(Date.now() + 60 * MIN) });
		w.sqlite.exec(`UPDATE outbound_jobs SET ${cut}`);
		await w.sweep();
		assert.notEqual(w.job().status, "failed", "it may still be running");
		await w.sweep(new Date(Date.now() + 31 * MIN));
		assert.equal(w.job().status, "failed");
		assert.equal(JSON.parse(w.job().error).kind, "unconfirmed");
		assert.equal(w.message(), "failed");
		await w.sweep(new Date(Date.now() + 40 * MIN));
		assert.equal(w.calls, 0);
	}
});
