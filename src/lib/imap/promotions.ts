import { getDb } from "@/db";
import { loadPromotionModes } from "@/lib/promotions/settings";
import { PROMOTIONS_KEY } from "./folders";

/**
 * The Promotions folder: a mailbox in `separate` mode shows its Inbox promotions in a folder of their own, as the web app does.
 *
 * Two answers to "is it separate" exist on purpose. The setting is what the folder list and a message being filed follow.
 * What the UIDs were last built for (the folder's state row, which only a reconcile creates or removes) is what a client
 * holds, so everything that asks "is this message still in that folder" follows it. A sync makes the second match the first.
 */
type PromotionsEnv = Pick<CloudflareEnv, "DB">;

/** Of these mailboxes, the ones whose setting keeps promotions out of Inbox now. */
export async function separateMailboxes(env: PromotionsEnv, mailboxIds: string[]): Promise<Set<string>> {
	const separate = new Set<string>();
	// D1 binds at most 100 parameters per statement.
	for (let at = 0; at < mailboxIds.length; at += 90) {
		for (const [id, mode] of await loadPromotionModes(getDb(env), mailboxIds.slice(at, at + 90))) if (mode === "separate") separate.add(id);
	}
	return separate;
}

export const wantsPromotionsFolder = async (env: PromotionsEnv, mailboxId: string): Promise<boolean> => (await separateMailboxes(env, [mailboxId])).has(mailboxId);

/** Whether the mailbox's UIDs were built with a Promotions folder. */
export async function hasPromotionsFolder(env: PromotionsEnv, mailboxId: string): Promise<boolean> {
	return (await env.DB.prepare("SELECT id FROM imap_folder_state WHERE id = ?").bind(`${mailboxId}:${PROMOTIONS_KEY}`).all<{ id: string }>()).results.length > 0;
}
