import { ipBucket } from "../../shims/core-helpers";

/**
 * Which connections the IMAP and submission listeners take (rc2 M8). A connection is counted when it opens, before a
 * byte is read, against four limits: the process, its address (an IPv6 client by its /64, as the login guess budget
 * counts it), its network (an IPv6 /48, an IPv4 /24, so a client with a whole /48 cannot rotate through /64s to take
 * every connection) and the connections that have not logged in yet. That last cap leaves `reservedForAuth`
 * connections that only sessions which logged in can hold, so a flood of clients that never log in cannot push out
 * the users already working.
 */
export type AdmissionLimits = { maxConnections: number; maxPerIp: number; maxPerNetwork: number; reservedForAuth: number };

/** One admitted connection: mark it logged in once, release it once (both are safe to call again). */
export type AdmissionTicket = { authenticated(): void; release(): void };

/** The network an address belongs to for the per-network limit: an IPv4 address (also one mapped into IPv6) by its /24, an IPv6 address by its /48. */
export function networkBucket(ip: string): string {
	const bucket = ipBucket(ip);
	if (!bucket.endsWith("::/64")) {
		const octets = bucket.split(".");
		return octets.length === 4 ? `${octets.slice(0, 3).join(".")}.0/24` : bucket;
	}
	return `${bucket.slice(0, -"::/64".length).split(":").slice(0, 3).join(":")}::/48`;
}

/**
 * The limits a listener uses when only its process and per-address caps are configured: a network may hold a
 * quarter of the process (never less than one address may), and a fifth of the process is kept for logged-in
 * sessions (none on a server so small that it would leave no room to log in).
 */
export function admissionLimits(maxConnections: number, maxPerIp: number): AdmissionLimits {
	const reservedForAuth = Math.min(Math.floor(maxConnections / 5), Math.max(0, maxConnections - 1));
	return { maxConnections, maxPerIp, maxPerNetwork: Math.max(maxPerIp, Math.floor(maxConnections / 4)), reservedForAuth };
}

export class Admission {
	private total = 0;
	private waiting = 0;
	private readonly byIp = new Map<string, number>();
	private readonly byNetwork = new Map<string, number>();

	constructor(readonly limits: AdmissionLimits) {}

	/** Connections open now. */
	get count(): number {
		return this.total;
	}

	/** Connections open now that have not logged in. */
	get preAuth(): number {
		return this.waiting;
	}

	/** Counts a new connection from `ip`, or null when a limit is reached (the caller closes the socket). */
	admit(ip: string | null | undefined): AdmissionTicket | null {
		const { maxConnections, maxPerIp, maxPerNetwork, reservedForAuth } = this.limits;
		const address = ip ? ipBucket(ip) : "unknown";
		const network = ip ? networkBucket(ip) : "unknown";
		const perIp = this.byIp.get(address) ?? 0;
		const perNetwork = this.byNetwork.get(network) ?? 0;
		if (this.total >= maxConnections || perIp >= maxPerIp || perNetwork >= maxPerNetwork || this.waiting >= maxConnections - reservedForAuth) return null;
		this.total += 1;
		this.waiting += 1;
		this.byIp.set(address, perIp + 1);
		this.byNetwork.set(network, perNetwork + 1);
		let loggedIn = false;
		let released = false;
		return {
			authenticated: () => {
				if (loggedIn || released) return;
				loggedIn = true;
				this.waiting -= 1;
			},
			release: () => {
				if (released) return;
				released = true;
				this.total -= 1;
				if (!loggedIn) this.waiting -= 1;
				decrement(this.byIp, address);
				decrement(this.byNetwork, network);
			},
		};
	}
}

function decrement(counts: Map<string, number>, key: string): void {
	const left = (counts.get(key) ?? 1) - 1;
	if (left <= 0) counts.delete(key);
	else counts.set(key, left);
}
