import { createServer as createPlainServer, type Server as PlainServer, type Socket } from "node:net";
import { createSecureContext, createServer as createTlsServer, type SecureContext, type Server as TlsServer, type TLSSocket } from "node:tls";
import { Admission, admissionLimits, type AdmissionTicket } from "../../lib/imap/admission";
import { APPEND_MEMORY_FACTOR, DEFAULT_IMAP_MAX_PER_IP, DEFAULT_MAX_MESSAGE_SIZE, MAX_APPEND_BUDGET, isLoopbackHost } from "../../lib/imap/config";
import { Gate } from "../../lib/imap/gate";
import { memoryBudget } from "../../lib/imap/memory";
import type { SniCallback } from "../runtime/host-certificates";
import type { CertificateMaterial } from "../runtime/tls-files";
import { ImapConnection, type ConnectionContext } from "./connection";
import { Notifier, type RealtimeSource } from "./notifier";
import type { MailTenantResolver } from "../../shims/mail-scope";

/**
 * The IMAP listeners: implicit TLS (993) and, when asked, a plain port that must
 * STARTTLS before login. Connections are counted when the TCP connection opens, so a
 * client that never finishes the TLS handshake still uses up its share; the limits are
 * per address (an IPv6 client by its /64, like the login guess budget), per user (after
 * login) and for the whole process.
 */
export type ImapServerOptions = {
	env: CloudflareEnv;
	hostname: string;
	/** Port for implicit TLS, 0 for any free port, null for none. */
	tlsPort: number | null;
	/** Port for STARTTLS, same meaning. */
	starttlsPort: number | null;
	/** Address to bind; by default every interface, IPv6 and IPv4 (IPv4 only where the system has no IPv6). */
	host?: string;
	certificate: CertificateMaterial | null;
	/** Picks the certificate by the name the client asks for; without one every client gets `certificate`. */
	sni?: SniCallback;
	allowPlaintext?: boolean;
	maxConnections?: number;
	maxPerIp?: number;
	maxPerUser?: number;
	failureDelayMs?: number;
	commandsPerSecond?: number;
	/** Most octets the body sections of one FETCH command may add up to. */
	maxFetchBytes?: number;
	/** FETCH commands one user may have running at once, over all its connections; more wait their turn. */
	maxFetchesPerUser?: number;
	/** The largest message one APPEND may carry (APPENDLIMIT). */
	maxMessageSize?: number;
	/**
	 * Memory the whole process may spend on APPEND data at once, each message charged `APPEND_MEMORY_FACTOR` times its
	 * size; over that an APPEND is told to try again. By default a quarter of the container's memory, at most 512 MiB
	 * (rc2 M8). One user may hold a quarter of it, or one message of the largest size if that is more.
	 */
	appendBudget?: number;
	pollMs?: number;
	timeouts?: ConnectionContext["timeouts"];
	/** The realtime hub, so new mail reaches IDLE clients at once instead of at the next poll. */
	realtime?: RealtimeSource;
	/** Multi-tenancy: routes each login to the tenant of its address's domain (each tenant brings its own notifier). */
	tenantFor?: MailTenantResolver;
};

export const DEFAULT_MAX_PER_IP = DEFAULT_IMAP_MAX_PER_IP;
export const DEFAULT_MAX_PER_USER = 20;
export const DEFAULT_MAX_FETCH_BYTES = 128 * 1024 * 1024;
/** Rc2 A4: a user's connections take turns at FETCH beyond this, so one account cannot make the process build many large indexes at once. */
export const DEFAULT_MAX_FETCHES_PER_USER = 3;
const TLS_HANDSHAKE_TIMEOUT_MS = 10_000;

export class ImapServer {
	readonly notifier: Notifier;
	private readonly connections = new Set<ImapConnection>();
	private readonly byUser = new Map<string, number>();
	/** APPEND memory held per user (per tenant), against the user's share of the budget. */
	private readonly appendByUser = new Map<string, number>();
	/** Connections per process, address, network and before login (rc2 M8). */
	private readonly admission: Admission;
	/** Admitted TLS sockets waiting for their handshake, by remote address and port, so the session can find its ticket. */
	private readonly pendingTickets = new Map<string, AdmissionTicket>();
	/** Running and waiting FETCH commands per user; an entry goes when its user has none. */
	private readonly fetchGates = new Map<string, Gate>();
	private appendInFlight = 0;
	private readonly appendBudget: number;
	private secureContext: SecureContext | null;
	private tlsServer: TlsServer | null = null;
	private plainServer: PlainServer | null = null;
	private stopping = false;
	private readonly allowPlaintext: boolean;
	private readonly maxPerUser: number;

	constructor(private readonly options: ImapServerOptions) {
		this.notifier = new Notifier(options.env, options.pollMs, options.realtime);
		this.secureContext = options.certificate ? this.contextFor(options.certificate) : null;
		this.admission = new Admission(admissionLimits(options.maxConnections ?? 500, options.maxPerIp ?? DEFAULT_MAX_PER_IP));
		this.appendBudget = options.appendBudget ?? memoryBudget(1 / 4, MAX_APPEND_BUDGET);
		this.maxPerUser = options.maxPerUser ?? DEFAULT_MAX_PER_USER;
		// LOGIN without TLS is for local testing only: it needs the flag and a loopback bind.
		if (options.allowPlaintext && !isLoopbackHost(options.host)) console.warn("IMAP_ALLOW_PLAINTEXT is ignored: the listener is not bound to a loopback address");
		this.allowPlaintext = !!options.allowPlaintext && isLoopbackHost(options.host);
	}

	private contextFor(material: CertificateMaterial): SecureContext {
		return createSecureContext({ key: material.key, cert: material.cert, minVersion: "TLSv1.2" });
	}

	/** Applies a renewed certificate to new connections; open ones keep theirs. */
	reloadCertificate(material: CertificateMaterial): void {
		this.secureContext = this.contextFor(material);
		this.tlsServer?.setSecureContext({ key: material.key, cert: material.cert, minVersion: "TLSv1.2" });
	}

	/** Memory charged to APPEND data right now: the declared sizes times `APPEND_MEMORY_FACTOR` (for tests and the status line). */
	get appendBytesInFlight(): number {
		return this.appendInFlight;
	}

	get connectionCount(): number {
		return this.admission.count;
	}

	/** Connections that have not logged in yet (for tests and the status line). */
	get preAuthCount(): number {
		return this.admission.preAuth;
	}

	private context(ticket?: AdmissionTicket): ConnectionContext {
		const maxMessageSize = Math.min(this.options.maxMessageSize ?? DEFAULT_MAX_MESSAGE_SIZE, Math.floor(this.appendBudget / APPEND_MEMORY_FACTOR));
		const userShare = Math.max(maxMessageSize * APPEND_MEMORY_FACTOR, Math.floor(this.appendBudget / 4));
		return {
			env: this.options.env,
			hostname: this.options.hostname,
			allowPlaintext: this.allowPlaintext,
			notifier: this.notifier,
			admitUser: (userId) => {
				const count = this.byUser.get(userId) ?? 0;
				if (count >= this.maxPerUser) return false;
				this.byUser.set(userId, count + 1);
				return true;
			},
			releaseUser: (userId) => {
				const count = (this.byUser.get(userId) ?? 1) - 1;
				if (count <= 0) this.byUser.delete(userId);
				else this.byUser.set(userId, count);
			},
			secureContext: () => this.secureContext,
			sni: this.options.sni,
			failureDelayMs: this.options.failureDelayMs ?? 1000,
			commandsPerSecond: this.options.commandsPerSecond ?? 100,
			fetchByteBudget: this.options.maxFetchBytes ?? DEFAULT_MAX_FETCH_BYTES,
			limitFetch: (userKey, job) => this.limitFetch(userKey, job),
			maxMessageSize,
			reserveAppend: (bytes, owner = "") => {
				const cost = bytes * APPEND_MEMORY_FACTOR;
				const held = this.appendByUser.get(owner) ?? 0;
				if (this.appendInFlight + cost > this.appendBudget || held + cost > userShare) return false;
				this.appendInFlight += cost;
				this.appendByUser.set(owner, held + cost);
				return true;
			},
			releaseAppend: (bytes, owner = "") => {
				const cost = bytes * APPEND_MEMORY_FACTOR;
				this.appendInFlight = Math.max(0, this.appendInFlight - cost);
				const left = (this.appendByUser.get(owner) ?? 0) - cost;
				if (left <= 0) this.appendByUser.delete(owner);
				else this.appendByUser.set(owner, left);
			},
			authenticated: () => ticket?.authenticated(),
			timeouts: this.options.timeouts,
			tenantFor: this.options.tenantFor,
		};
	}

	private async limitFetch<T>(userKey: string, job: () => Promise<T>): Promise<T> {
		let gate = this.fetchGates.get(userKey);
		if (!gate) {
			// Every connection of the user may wait (one command at a time each), so the queue never refuses.
			gate = new Gate(this.options.maxFetchesPerUser ?? DEFAULT_MAX_FETCHES_PER_USER, this.maxPerUser);
			this.fetchGates.set(userKey, gate);
		}
		try {
			return await gate.run(job);
		} finally {
			if (gate.running === 0 && gate.queued === 0 && this.fetchGates.get(userKey) === gate) this.fetchGates.delete(userKey);
		}
	}

	/** Counts the raw connection; null when a limit is reached. Released when the socket closes. */
	private admit(raw: Socket): AdmissionTicket | null {
		if (this.stopping) return null;
		const ticket = this.admission.admit(raw.remoteAddress);
		if (!ticket) return null;
		raw.once("close", () => ticket.release());
		raw.setNoDelay(true);
		return ticket;
	}

	private static socketKey(socket: Socket): string {
		return `${socket.remoteAddress}|${socket.remotePort}`;
	}

	private track(connection: ImapConnection): void {
		this.connections.add(connection);
		void connection.done.then(() => this.connections.delete(connection));
	}

	/** Starts the listeners; resolves with the ports actually bound. */
	async start(): Promise<{ tlsPort: number | null; starttlsPort: number | null }> {
		const { tlsPort, starttlsPort, host } = this.options;
		this.notifier.start();
		let boundTls: number | null = null;
		let boundStarttls: number | null = null;
		if (tlsPort !== null) {
			const certificate = this.options.certificate;
			if (!certificate) throw new Error("IMAP needs a TLS certificate (SMTP_TLS_KEY and SMTP_TLS_CERT)");
			const server = createTlsServer({ key: certificate.key, cert: certificate.cert, minVersion: "TLSv1.2", handshakeTimeout: TLS_HANDSHAKE_TIMEOUT_MS, ...(this.options.sni && { SNICallback: this.options.sni }) });
			this.tlsServer = server;
			const refused = new WeakSet<Socket>();
			server.on("connection", (raw: Socket) => {
				const ticket = this.admit(raw);
				if (!ticket) {
					refused.add(raw);
					raw.destroy();
					return;
				}
				const key = ImapServer.socketKey(raw);
				this.pendingTickets.set(key, ticket);
				raw.once("close", () => {
					if (this.pendingTickets.get(key) === ticket) this.pendingTickets.delete(key);
				});
			});
			server.on("secureConnection", (socket: TLSSocket) => {
				if (refused.has(socket)) return socket.destroy();
				const key = ImapServer.socketKey(socket);
				const ticket = this.pendingTickets.get(key);
				this.pendingTickets.delete(key);
				this.track(new ImapConnection(socket, this.context(ticket), true));
			});
			server.on("tlsClientError", () => undefined);
			server.on("error", (error) => console.error("IMAP TLS listener error", error));
			boundTls = await this.listen(server, tlsPort, host);
		}
		if (starttlsPort !== null) {
			if (!this.secureContext && !this.allowPlaintext) throw new Error("IMAP STARTTLS needs a TLS certificate (SMTP_TLS_KEY and SMTP_TLS_CERT)");
			const server = createPlainServer((socket) => {
				const ticket = this.admit(socket);
				if (!ticket) {
					socket.destroy();
					return;
				}
				this.track(new ImapConnection(socket, this.context(ticket), false));
			});
			server.on("error", (error) => console.error("IMAP STARTTLS listener error", error));
			this.plainServer = server;
			boundStarttls = await this.listen(server, starttlsPort, host);
		}
		return { tlsPort: boundTls, starttlsPort: boundStarttls };
	}

	/** Binds `host`, or with none given `::`, which takes IPv4 as well; where the system has no IPv6 it binds `0.0.0.0` instead. */
	private async listen(server: TlsServer | PlainServer, port: number, host: string | undefined): Promise<number> {
		const bind = (address: string) =>
			new Promise<number>((resolve, reject) => {
				server.once("error", reject);
				server.listen(port, address, () => {
					server.off("error", reject);
					resolve((server.address() as { port: number }).port);
				});
			});
		if (host !== undefined) return bind(host);
		try {
			return await bind("::");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EAFNOSUPPORT" && code !== "EADDRNOTAVAIL") throw error;
			return bind("0.0.0.0");
		}
	}

	/** Stops accepting, says goodbye to every session and waits (briefly) for them to end. */
	async stop(): Promise<void> {
		this.stopping = true;
		this.notifier.stop();
		const closed = [this.tlsServer, this.plainServer].filter((server): server is TlsServer | PlainServer => !!server).map((server) => new Promise<void>((resolve) => server.close(() => resolve())));
		for (const connection of this.connections) connection.shutdown();
		const hardStop = setTimeout(() => {
			for (const connection of this.connections) connection.destroy();
		}, 3000);
		// Sockets still in a TLS handshake are not sessions yet; they end on their own timeout, which is not worth waiting for.
		await Promise.race([Promise.all([...closed, ...[...this.connections].map((connection) => connection.done)]), new Promise((resolve) => setTimeout(resolve, 4000).unref())]);
		clearTimeout(hardStop);
	}
}
