import { allowAppPasswordGuess } from "@/lib/auth/app-passwords";
import type { DatabaseDialect } from "@/db/dialect";
import { isExternalDatabase } from "@/db/external";
import { isUniqueConstraintError } from "@/lib/database-errors";

/*
 * Helpers our old fork had added to core files. They live here so the core stays as published.
 */

/** Copy of the private `ipBucket` in src/lib/auth/app-passwords.ts: an IPv4 address, or the /64 of an IPv6 one. */
export function ipBucket(ip: string): string {
	const text = ip.trim().replace(/^\[|\]$/g, "").replace(/%.*$/, "").toLowerCase();
	const mapped = text.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
	if (mapped) return mapped[1];
	if (!text.includes(":")) return text;
	const [head, tail = ""] = text.split("::");
	const left = head ? head.split(":") : [];
	const right = tail ? tail.split(":") : [];
	const groups = text.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
	return groups.slice(0, 4).map((group) => (Number.parseInt(group || "0", 16) || 0).toString(16)).join(":") + "::/64";
}

/** The guess budget DAV and JMAP use, for protocols with no HTTP request: the socket's address is handed over in the header the self-host server stamps. */
export function allowAppPasswordGuessFrom(env: CloudflareEnv, ip: string | null, password: string, kind?: "app"): Promise<boolean> {
	const request = new Request("http://localhost/", { headers: ip ? { "x-mailflare-client-ip": ip } : {} });
	return allowAppPasswordGuess(env, request, password, kind);
}

/** How far a failed send got. The core's `sendEmail` does not say, so the answer is always "unknown" here. */
export type DeliveryFailure = { providerAccepted: true; messageId: string } | { providerAccepted: false; final: boolean };
export function deliveryFailureOf(_error: unknown): DeliveryFailure | null {
	return null;
}

/** Copy of the private helper in src/lib/database-errors.ts. */
function errorChainMatches(error: unknown, pattern: RegExp, codes: readonly (string | number)[] = []): boolean {
	let current: unknown = error;
	const visited = new Set<unknown>();
	while (current && !visited.has(current)) {
		visited.add(current);
		if (typeof current === "object") {
			const { code, errno } = current as { code?: unknown; errno?: unknown };
			if (codes.some((c) => c === code || c === errno)) return true;
		}
		if (pattern.test(current instanceof Error ? current.message : String(current))) return true;
		if (typeof current !== "object" || !("cause" in current)) break;
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

const RETRYABLE_CODES = new Set(["40001", "40P01", "1213", "1205"]);

/**
 * A write that lost a race and is safe to run again from the start: a unique
 * violation, a PostgreSQL serialization failure (40001) or deadlock (40P01), a
 * MySQL deadlock (1213) or lock wait timeout (1205). The transaction rolled back,
 * so nothing it did is visible.
 */
export function isRetryableConflictError(error: unknown): boolean {
	if (isUniqueConstraintError(error) || errorChainMatches(error, /could not serialize access|deadlock detected|deadlock found when trying to get lock|lock wait timeout exceeded/i)) return true;
	let current: unknown = error;
	const visited = new Set<unknown>();
	while (current && typeof current === "object" && !visited.has(current)) {
		visited.add(current);
		const { code, errno } = current as { code?: unknown; errno?: unknown };
		if (RETRYABLE_CODES.has(String(code)) || RETRYABLE_CODES.has(String(errno))) return true;
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

/** The dialect `env.DB` speaks; SQLite for anything that is not an external database. */
export function getDialect(env: Pick<CloudflareEnv, "DB">): DatabaseDialect {
	return isExternalDatabase(env.DB) ? env.DB.config.dialect : "sqlite";
}
