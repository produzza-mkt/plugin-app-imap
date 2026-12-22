import { and, eq, inArray, like, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { messages } from "@/db/schema";
import { imapMessageFlags } from "./schema";

/** Service `imap.flags.v1`: message keywords ($Important) for other apps, which cannot reach this package's tables. */
export async function setKeyword(env: CloudflareEnv, messageId: string, keyword: string, on: boolean): Promise<void> {
	const db = getDb(env);
	const [flags] = await db.select({ keywords: imapMessageFlags.keywords }).from(imapMessageFlags).where(eq(imapMessageFlags.messageId, messageId)).limit(1);
	const keywords = new Set<string>(flags ? (JSON.parse(flags.keywords) as string[]) : []);
	if (on) keywords.add(keyword);
	else keywords.delete(keyword);
	const value = JSON.stringify([...keywords]);
	if (flags) await db.update(imapMessageFlags).set({ keywords: value, updatedAt: Math.floor(Date.now() / 1000) }).where(eq(imapMessageFlags.messageId, messageId));
	else if (on) await db.insert(imapMessageFlags).values({ messageId, keywords: value }).onConflictDoNothing();
}

export async function countKeyword(env: CloudflareEnv, mailboxIds: string[], keyword: string): Promise<number> {
	if (!mailboxIds.length) return 0;
	const [row] = await getDb(env).select({ n: sql<number>`count(*)` }).from(imapMessageFlags).innerJoin(messages, eq(messages.id, imapMessageFlags.messageId))
		.where(and(inArray(messages.mailboxId, mailboxIds), like(imapMessageFlags.keywords, `%"${keyword}"%`)));
	return Number(row?.n ?? 0);
}
