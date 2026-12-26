import { X509Certificate } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createSecureContext, type SecureContext } from "node:tls";

/**
 * One certificate per host name (SNI), so each tenant's mail apps can use their own `mail.<domain>`. The directory holds
 * one folder per host with `fullchain.pem` and `privkey.pem`. A client that asks for a name without a folder, or for no
 * name, gets the listener's own certificate.
 */
type Entry = { stamp: string; context: SecureContext };

export type SniCallback = (servername: string, done: (error: Error | null, context?: SecureContext) => void) => void;

const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export class HostCertificates {
	private readonly entries = new Map<string, Entry>();
	/** The last failure logged per host, so a pair that stays bad is reported once and not at every check. */
	private readonly reported = new Map<string, string>();

	constructor(private readonly directory: string) {
		this.refresh();
	}

	get hosts(): string[] {
		return [...this.entries.keys()].sort();
	}

	/**
	 * Reads the folders again: new hosts come in, renewed pairs replace the old ones, removed hosts go. A pair that cannot
	 * be read or does not fit its host keeps that host's previous certificate and leaves the others alone.
	 */
	refresh(): void {
		let names: string[];
		try {
			names = readdirSync(this.directory, { withFileTypes: true }).filter((entry) => entry.isDirectory() && HOST_NAME.test(entry.name)).map((entry) => entry.name);
		} catch (error) {
			this.report("", "The TLS host directory cannot be read; keeping the previous certificates", error);
			return;
		}
		this.reported.delete("");
		for (const host of this.entries.keys()) if (!names.includes(host)) this.entries.delete(host);
		for (const host of names) {
			try {
				const certPath = join(this.directory, host, "fullchain.pem");
				const keyPath = join(this.directory, host, "privkey.pem");
				const stamp = `${statSync(keyPath).mtimeMs}:${statSync(certPath).mtimeMs}`;
				if (this.entries.get(host)?.stamp === stamp) continue;
				const cert = readFileSync(certPath);
				const key = readFileSync(keyPath);
				if (!new X509Certificate(cert).checkHost(host)) throw new Error("the certificate is not for this host");
				// Throws when the key is not the certificate's, as between the two writes of a renewal.
				const context = createSecureContext({ key, cert, minVersion: "TLSv1.2" });
				this.entries.set(host, { stamp, context });
				this.reported.delete(host);
				console.log(`TLS certificate loaded for ${host}`);
			} catch (error) {
				this.report(host, `TLS certificate for ${host} not loaded; keeping what it had`, error);
			}
		}
	}

	/** Reads the folders again every `intervalMs`; returns the way to stop. */
	watch(intervalMs: number): () => void {
		const timer = setInterval(() => this.refresh(), intervalMs);
		timer.unref();
		return () => clearInterval(timer);
	}

	/** For `tls.createServer`, `TLSSocket` and smtp-server: no context means the listener's own certificate. */
	readonly sni: SniCallback = (servername, done) => done(null, this.entries.get(servername.toLowerCase().replace(/\.$/, ""))?.context);

	private report(key: string, message: string, error: unknown): void {
		const detail = String(error);
		if (this.reported.get(key) === detail) return;
		this.reported.set(key, detail);
		console.error(message, error);
	}
}
