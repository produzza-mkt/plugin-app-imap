import { readImapConfig, readSubmissionConfig } from "./lib/imap/config";
import { Notifier } from "./server/imap/notifier";
import { ImapServer } from "./server/imap/server";
import { HostCertificates } from "./server/runtime/host-certificates";
import { readCertificate, watchCertificate } from "./server/runtime/tls-files";
import { SubmissionServer } from "./server/submission";
import type { MailTenantResolver, MailTenantScope } from "./shims/mail-scope";

/** What the self-hosted server hands to a `server.listener.v1` service. */
export type ListenerContext = {
	env: CloudflareEnv;
	/** Multi-tenancy: the tenant of a login address. The server knows nothing of notifiers, so its scope has none. */
	tenantFor?: (address: string) => Promise<Omit<MailTenantScope, "notifier"> | null>;
};

/** Gives each tenant's runtime (one env object each) a notifier of its own, started on its first login and stopped with it. */
export function withNotifiers(tenantFor: NonNullable<ListenerContext["tenantFor"]>, pollMs?: number): MailTenantResolver {
	const notifiers = new WeakMap<CloudflareEnv, Notifier>();
	return async (address) => {
		const scope = await tenantFor(address);
		if (!scope) return null;
		let notifier = notifiers.get(scope.env);
		if (!notifier) {
			const created = new Notifier(scope.env, pollMs);
			notifiers.set(scope.env, created);
			// Started in the tenant's context, so its poll timer runs as this tenant.
			scope.run(() => created.start());
			scope.onClose(() => created.stop());
			notifier = created;
		}
		return { ...scope, notifier };
	};
}

/** A port set to 0 means "none". */
const port = (value: number) => (value > 0 ? value : null);

type Listener = { start(): Promise<{ tlsPort: number | null; starttlsPort: number | null }> };

async function listen<T extends Listener>(name: string, ports: { tls: number | null; starttls: number | null }, secured: boolean, create: () => T): Promise<T | null> {
	if (ports.tls === null && ports.starttls === null) {
		console.warn(`${name} is on but has no port; it is not started`);
		return null;
	}
	if (!secured) {
		console.error(`${name} needs SMTP_TLS_KEY and SMTP_TLS_CERT; it is not started`);
		return null;
	}
	try {
		const server = create();
		const bound = await server.start();
		console.log(`${name} listening on port ${[bound.tlsPort, bound.starttlsPort].filter((value) => value !== null).join(", ")}`);
		return server;
	} catch (error) {
		console.error(`${name} failed to start`, error);
		return null;
	}
}

/**
 * Starts the listeners that are switched on and returns the way to stop them. The core does not announce new mail inside
 * the process, so open sessions learn of it from the notifier's poll (5 seconds).
 * Both share the inbound SMTP certificate, and `SMTP_TLS_HOSTS_DIR` adds one per host name (see host-certificates.ts).
 */
export async function startListeners({ env, tenantFor: route }: ListenerContext): Promise<() => Promise<void>> {
	const tenantFor = route && withNotifiers(route);
	const { SMTP_TLS_KEY: keyPath, SMTP_TLS_CERT: certPath } = process.env;
	const files = keyPath && certPath ? { keyPath, certPath } : null;
	const hostsDirectory = process.env.SMTP_TLS_HOSTS_DIR?.trim();
	const hosts = files && hostsDirectory ? new HostCertificates(hostsDirectory) : null;
	const certificate = () => (files ? readCertificate(files) : null);

	const imapConfig = readImapConfig(process.env);
	const imapPorts = { tls: port(imapConfig.port), starttls: port(imapConfig.starttlsPort) };
	const imap = imapConfig.enabled
		? await listen("IMAP", imapPorts, !!files || imapConfig.allowPlaintext, () => new ImapServer({
			env,
			hostname: imapConfig.hostname ?? "localhost",
			tlsPort: imapPorts.tls,
			starttlsPort: imapPorts.starttls,
			host: imapConfig.host,
			certificate: certificate(),
			sni: hosts?.sni,
			allowPlaintext: imapConfig.allowPlaintext,
			maxConnections: imapConfig.maxConnections,
			maxPerIp: imapConfig.maxPerIp,
			maxMessageSize: imapConfig.maxMessageSize,
			tenantFor,
		}))
		: null;

	const config = readSubmissionConfig(process.env);
	const ports = { tls: port(config.tlsPort), starttls: port(config.port) };
	const submission = config.enabled
		? await listen("SMTP submission", ports, !!files || config.allowPlaintext, () => new SubmissionServer({
			env,
			hostname: config.hostname ?? "localhost",
			tlsPort: ports.tls,
			starttlsPort: ports.starttls,
			host: config.host,
			certificate: certificate(),
			sni: hosts?.sni,
			allowPlaintext: config.allowPlaintext,
			maxPerIp: config.maxPerIp,
			maxPerHour: config.maxPerHour,
			maxRecipientsPerHour: config.maxRecipientsPerHour,
			maxSize: config.maxSize,
			tenantFor,
		}))
		: null;

	const stopWatch = files && (imap || submission)
		? watchCertificate(files, 10 * 60_000, (material) => {
			imap?.reloadCertificate(material);
			submission?.reloadCertificate(material);
		})
		: () => {};
	const stopHosts = hosts && (imap || submission) ? hosts.watch(10 * 60_000) : () => {};
	return async () => {
		stopWatch();
		stopHosts();
		await Promise.allSettled([imap?.stop(), submission?.stop()]);
	};
}
