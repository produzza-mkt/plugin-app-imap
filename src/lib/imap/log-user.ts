import { createHmac, randomBytes } from "node:crypto";

/**
 * The user name of a failed IMAP or SMTP login as it goes into the log line (rc2 B5). A client that swaps the fields,
 * or a user who pastes an app password in the wrong box, would otherwise write a secret into the log. So the name is
 * logged as typed (quoted, cut to 64 characters) only when it looks like an address; anything else is logged as a hash
 * keyed with a secret made at start, so the same input gives the same hash for fail2ban and the like, but a hash says
 * nothing about the input, not even to someone who can guess it, and nothing links hashes across restarts.
 */
const KEY = randomBytes(32);
const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)+$/;

export function loggableUser(username: string): string {
	if (username === "") return '""';
	if (username.length <= 254 && ADDRESS.test(username)) return JSON.stringify(username.slice(0, 64));
	return `hash:${createHmac("sha256", KEY).update(username, "utf8").digest("hex").slice(0, 16)}`;
}
