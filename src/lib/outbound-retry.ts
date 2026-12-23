import { and, asc, eq, exists, gte, isNotNull, isNull, like, lt, or } from "drizzle-orm";
import { getDb } from "@/db";
import { messages, outboundJobs } from "@/db/schema";
import { readOutboundFailure } from "@/lib/email/outbound-failure";
import type { StoredOutboundFailure } from "@/lib/email/outbound-failure-types";
import type { SendEmailInput } from "@/lib/email/send";
// A namespace, so that a test of another app that replaces this module by a stub of `sendEmail` still bundles.
import * as mail from "@/lib/email/send";
import { dispatchWebhooks } from "@/lib/email/webhooks";
import { newId } from "@/lib/ids";

/**
 * Sends again, by itself, what a provider refused for now. A failed job goes back to the core's own queue of scheduled
 * sends, with the same job id (the provider's idempotency key), so claiming, cancelling and "send now" work as for any
 * scheduled message.
 *
 * Only a send whose author was told it was accepted is retried: a scheduled one, one held for the undo window, or a
 * submission answered 250 (`adoptSubmission`). They are the jobs with a `scheduledAt`. An immediate send from the web or
 * the API reported its error, and whoever got it may send again: retrying it here too would deliver two copies.
 * An outcome the provider did not confirm is never retried.
 */
const PLUGIN_ID = "app-imap";
const MINUTE = 60_000;
const FIRST_DELAY_MS = MINUTE;
const MAX_DELAY_MS = 60 * MINUTE;
/** Counted from the first failure. Below the 24 hours a Resend idempotency key lives. */
const WINDOW_MS = 23 * 60 * MINUTE;
/** A delivery with no answer after this long died with its process. */
const STUCK_MS = 30 * MINUTE;
/** The queue wakes a due job by itself; past this its wake-up was lost. */
const OVERDUE_MS = 2 * MINUTE;
/** Older than this, a send lost by a version whose queue lived in memory is left for its author to decide. */
const OVERDUE_LIMIT_MS = 24 * 60 * MINUTE;
const BATCH = 25;

type Db = ReturnType<typeof getDb>;
type Job = { id: string; messageId: string | null; payload: string; error: string | null; updatedAt: Date };
const jobColumns = { id: outboundJobs.id, messageId: outboundJobs.messageId, payload: outboundJobs.payload, error: outboundJobs.error, updatedAt: outboundJobs.updatedAt };

/** When to try again, doubling from a minute to an hour; null once the window is over. */
export function nextAttempt(firstFailure: number, lastFailure: number): number | null {
	const delay = Math.min(MAX_DELAY_MS, Math.max(FIRST_DELAY_MS, lastFailure - firstFailure));
	const at = lastFailure + delay;
	return at <= firstFailure + WINDOW_MS ? at : null;
}

/** Puts one failed job back in the queue. False when it must stay failed or something else changed it first. */
async function requeue(env: CloudflareEnv, db: Db, job: Job): Promise<boolean> {
	if (!job.messageId || !job.error) return false;
	const failure = readOutboundFailure(job.error, job.id);
	if (failure.kind !== "temporary" || !failure.retrySafe) return false;
	const input = JSON.parse(job.payload) as SendEmailInput;
	const own = input.pluginOptions?.[PLUGIN_ID];
	const lastFailure = job.updatedAt.getTime();
	const firstFailure = typeof own?.failingSince === "number" ? own.failingSince : lastFailure;
	const at = nextAttempt(firstFailure, lastFailure);
	if (at === null) return false;
	const scheduledAt = new Date(Math.max(at, Date.now()));
	const payload = JSON.stringify({ ...input, pluginOptions: { ...input.pluginOptions, [PLUGIN_ID]: { ...own, failingSince: firstFailure } } });
	// The exact failure that was read: the user's own retry, or another run, may have taken the job meanwhile. A message
	// moved to Trash is no longer `failed`, and stays unsent.
	const claimed = await db.update(outboundJobs)
		.set({ status: "queued", scheduledAt, payload, updatedAt: new Date() })
		.where(and(
			eq(outboundJobs.id, job.id),
			eq(outboundJobs.status, "failed"),
			eq(outboundJobs.error, job.error),
			exists(db.select({ id: messages.id }).from(messages).where(and(eq(messages.id, job.messageId), eq(messages.status, "failed"), isNull(messages.providerMessageId)))),
		))
		.returning({ id: outboundJobs.id });
	if (!claimed.length) return false;
	// From here the job will go out whatever happens below, so nothing may report it as failed.
	try {
		await db.update(messages).set({ status: "queued" }).where(and(eq(messages.id, job.messageId), eq(messages.status, "failed")));
		await mail.enqueueOutboundJob(env, job.id, job.messageId, scheduledAt);
	} catch (error) {
		console.error("Outbound retry: the queue was not woken; the next sweep does it", { jobId: job.id, error });
	}
	console.log("Outbound retry scheduled", { jobId: job.id, messageId: job.messageId, reference: failure.reference, at: scheduledAt.toISOString() });
	return true;
}

/** The options that let `adoptSubmission` find the job of a send that threw. */
export const submissionOptions = (token: string) => ({ [PLUGIN_ID]: { submission: token } });

/** Takes over a submission that failed only for now. The message id when Mailflare will send it, null when the client must be told. */
export async function adoptSubmission(env: CloudflareEnv, userId: string, token: string): Promise<string | null> {
	const db = getDb(env);
	const [job] = await db.select(jobColumns).from(outboundJobs)
		.where(and(eq(outboundJobs.userId, userId), eq(outboundJobs.status, "failed"), gte(outboundJobs.createdAt, new Date(Date.now() - 60 * MINUTE)), like(outboundJobs.payload, `%"submission":"${token}"%`)))
		.limit(1);
	return job && (await requeue(env, db, job)) ? job.messageId : null;
}

/** Ends a delivery that died with its process. The provider may hold the message, so it is reported and never sent again. */
async function settleStuck(env: CloudflareEnv, db: Db, now: Date) {
	const before = new Date(now.getTime() - STUCK_MS);
	// An immediate send stays `queued`, with no time, while the provider is called.
	const stuck = and(lt(outboundJobs.updatedAt, before), or(eq(outboundJobs.status, "sending"), and(eq(outboundJobs.status, "queued"), isNull(outboundJobs.scheduledAt))));
	const jobs = await db.select({ id: outboundJobs.id, userId: outboundJobs.userId, messageId: outboundJobs.messageId }).from(outboundJobs).where(stuck).limit(BATCH);
	for (const job of jobs) {
		const failure: StoredOutboundFailure = { kind: "unconfirmed", retrySafe: false, version: newId("failure"), detail: "The server stopped while sending; the message may have been delivered" };
		const ended = await db.update(outboundJobs).set({ status: "failed", error: JSON.stringify(failure), updatedAt: new Date() }).where(and(eq(outboundJobs.id, job.id), stuck)).returning({ id: outboundJobs.id });
		if (!ended.length || !job.messageId) continue;
		await db.update(messages).set({ status: "failed" }).where(and(eq(messages.id, job.messageId), eq(messages.status, "queued")));
		console.error("Outbound delivery interrupted; not sent again", { jobId: job.id, messageId: job.messageId });
		await dispatchWebhooks(env, job.userId, "message.failed", { messageId: job.messageId, error: failure.detail });
	}
}

/** Every minute. */
export async function sweepOutbound(env: CloudflareEnv, now: Date): Promise<void> {
	const db = getDb(env);
	await settleStuck(env, db, now);

	const failed = await db.select(jobColumns).from(outboundJobs)
		.innerJoin(messages, and(eq(messages.id, outboundJobs.messageId), eq(messages.status, "failed")))
		.where(and(
			eq(outboundJobs.status, "failed"),
			isNotNull(outboundJobs.scheduledAt),
			gte(outboundJobs.updatedAt, new Date(now.getTime() - WINDOW_MS)),
			// The stored failure is JSON; filtering here keeps final failures from filling the batch.
			like(outboundJobs.error, '%"kind":"temporary"%'),
			like(outboundJobs.error, '%"retrySafe":true%'),
		))
		.orderBy(asc(outboundJobs.updatedAt)).limit(500);
	let taken = 0;
	for (const job of failed) {
		if (taken >= BATCH) break;
		try {
			if (await requeue(env, db, job)) taken += 1;
		} catch (error) {
			console.error("Outbound retry failed", { jobId: job.id, error });
		}
	}

	const overdue = await db.select({ id: outboundJobs.id, messageId: outboundJobs.messageId, scheduledAt: outboundJobs.scheduledAt }).from(outboundJobs)
		.where(and(eq(outboundJobs.status, "queued"), isNotNull(outboundJobs.messageId), gte(outboundJobs.scheduledAt, new Date(now.getTime() - OVERDUE_LIMIT_MS)), lt(outboundJobs.scheduledAt, new Date(now.getTime() - OVERDUE_MS))))
		.orderBy(asc(outboundJobs.scheduledAt)).limit(BATCH);
	for (const job of overdue) {
		// Claimed as the queue does, so a wake-up that arrives after all cannot send it twice.
		await mail.processOutboundQueue(env, { kind: "email.scheduled", jobId: job.id, messageId: job.messageId!, scheduledAt: job.scheduledAt!.toISOString() })
			.catch((error) => console.error("Outbound sweep: delivery failed", { jobId: job.id, error }));
	}
}
