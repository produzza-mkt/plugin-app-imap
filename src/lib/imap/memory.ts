import { readFileSync } from "node:fs";
import { totalmem } from "node:os";

/**
 * How much memory this process may count on: the container's limit (cgroup v2, then v1) when there is one, else
 * the machine's memory. The IMAP and submission budgets are fractions of it, never more than their fixed caps, so a
 * small container (the 384 MB of the D-OOM case) gets small budgets and a large machine keeps today's.
 */
const CGROUP_FILES = ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"];
/** cgroup v1 writes a huge number (close to 2^63) for "no limit". */
const UNLIMITED = 2 ** 60;
/** No budget goes below this, whatever the container says. */
const MIN_BUDGET = 16 * 1024 * 1024;

/** The limit in a cgroup memory file, or null for "max", an unlimited value or anything unreadable. */
export function parseCgroupLimit(text: string): number | null {
	const value = Number(text.trim());
	return Number.isFinite(value) && value > 0 && value < UNLIMITED ? value : null;
}

export function containerMemoryLimit(): number | null {
	for (const file of CGROUP_FILES) {
		try {
			const limit = parseCgroupLimit(readFileSync(file, "utf8"));
			if (limit !== null) return limit;
		} catch {
			// Not on Linux, or not in that cgroup version.
		}
	}
	return null;
}

function machineMemory(): number | null {
	try {
		const total = totalmem();
		return total > 0 ? total : null;
	} catch {
		return null;
	}
}

/** `fraction` of the memory available to the process, at most `cap` and at least 16 MiB (or `cap` when it is lower). */
export function memoryBudget(fraction: number, cap: number, limit: number | null = containerMemoryLimit()): number {
	const machine = machineMemory();
	const available = limit !== null ? Math.min(limit, machine ?? limit) : machine;
	if (available === null) return cap;
	return Math.min(cap, Math.max(MIN_BUDGET, Math.floor(available * fraction)));
}
