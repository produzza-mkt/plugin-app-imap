import { sql } from "drizzle-orm";
import { kit } from "@/db/schema/kits";
import { mailboxes, messages } from "@/db/schema";

const { table: sqliteTable, text, integer, bool, index, uniqueIndex, nowSeconds } = kit;

export const imapMailboxState = sqliteTable("imap_mailbox_state", {
	mailboxId: text("mailbox_id").primaryKey().references(() => mailboxes.id, { onDelete: "cascade" }),
	// Last jmap_changes.seq applied, and the mod-sequence counter of this mailbox.
	jmapSeq: integer("jmap_seq").notNull(),
	modseq: integer("modseq").notNull().default(1),
	updatedAt: integer("updated_at").notNull().default(nowSeconds),
});

export const imapFolderState = sqliteTable("imap_folder_state", {
	// mailbox_id:folder_key, computed in application code.
	id: text("id").primaryKey(),
	mailboxId: text("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
	// 'inbox' | 'sent' | 'drafts' | 'archive' | 'junk' | 'trash' | 'f:<folderId>'
	folderKey: text("folder_key").notNull(),
	uidvalidity: integer("uidvalidity").notNull(),
	uidNext: integer("uid_next").notNull().default(1),
	highestModseq: integer("highest_modseq").notNull().default(0),
	// Highest mod-sequence of any imap_expunged row that pruning dropped: a QRESYNC client at or above it gets an exact answer from what is kept.
	expungedFloor: integer("expunged_floor").notNull().default(0),
	initializedAt: integer("initialized_at").notNull().default(nowSeconds),
}, (t) => [uniqueIndex("imap_folder_state_folder_idx").on(t.mailboxId, t.folderKey)]);

export const imapUids = sqliteTable("imap_uids", {
	mailboxId: text("mailbox_id").notNull(),
	folderKey: text("folder_key").notNull(),
	uid: integer("uid").notNull(),
	// No foreign key: a deleted message must still resolve to its UID once, to be expunged.
	messageId: text("message_id").notNull(),
	modseq: integer("modseq").notNull(),
	// Drafts only: hash of the editable content, to detect an autosave that replaced the message.
	contentHash: text("content_hash"),
	// Who may see this UID: null for every user of the mailbox, else the user a private draft belongs to (empty when it has none, so nobody).
	// Set when the UID is assigned and never changed: a message whose visibility changes gets a new UID, so views only change inside sync batches.
	privateUserId: text("private_user_id"),
}, (t) => [
	uniqueIndex("imap_uids_uid_idx").on(t.mailboxId, t.folderKey, t.uid),
	uniqueIndex("imap_uids_message_idx").on(t.mailboxId, t.folderKey, t.messageId),
	index("imap_uids_message_id_idx").on(t.messageId),
	index("imap_uids_modseq_idx").on(t.mailboxId, t.folderKey, t.modseq),
]);

export const imapMessageFlags = sqliteTable("imap_message_flags", {
	messageId: text("message_id").primaryKey().references(() => messages.id, { onDelete: "cascade" }),
	answered: bool("answered").notNull().default(false),
	forwarded: bool("forwarded").notNull().default(false),
	deleted: bool("deleted").notNull().default(false),
	// JSON array, at most 50 atoms of at most 64 characters.
	keywords: text("keywords").notNull().default("[]"),
	updatedAt: integer("updated_at").notNull().default(nowSeconds),
});

export const imapExpunged = sqliteTable("imap_expunged", {
	mailboxId: text("mailbox_id").notNull(),
	folderKey: text("folder_key").notNull(),
	uid: integer("uid").notNull(),
	modseq: integer("modseq").notNull(),
	createdAt: integer("created_at").notNull().default(nowSeconds),
	// The mark of the UID that was expunged, so only the users who could see it are told it vanished.
	privateUserId: text("private_user_id"),
}, (t) => [
	uniqueIndex("imap_expunged_uid_idx").on(t.mailboxId, t.folderKey, t.uid),
	index("imap_expunged_modseq_idx").on(t.mailboxId, t.folderKey, t.modseq),
	// The daily prune looks for rows by age.
	index("imap_expunged_created_idx").on(t.createdAt, t.mailboxId, t.folderKey, t.modseq),
]);

export const imapMessageCache = sqliteTable("imap_message_cache", {
	messageId: text("message_id").primaryKey().references(() => messages.id, { onDelete: "cascade" }),
	// RFC822.SIZE of the served bytes.
	size: integer("size").notNull(),
	// Object key when the bytes were synthesized rather than stored.
	synthKey: text("synth_key"),
	envelope: text("envelope").notNull(),
	bodystructure: text("bodystructure").notNull(),
	headerSize: integer("header_size").notNull(),
	createdAt: integer("created_at").notNull().default(nowSeconds),
});

