import { sweepOrphanedImapCache } from "./lib/imap/cache-sweeper";
import { pruneImapExpunged } from "./lib/imap/expunge-prune";

/** Daily, only with IMAP on: old expunge records, and on Sundays the cached bodies whose message is gone. */
export async function cleanUp(env: CloudflareEnv, now: Date): Promise<void> {
	if (process.env.IMAP_ENABLED !== "1") return;
	await pruneImapExpunged(env, now);
	if (now.getUTCDay() === 0) await sweepOrphanedImapCache(env, now);
}
