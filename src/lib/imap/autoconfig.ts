import { readImapConfig, readSubmissionConfig, imapIsOffered, submissionIsOffered } from "./config";

/**
 * Thunderbird's mail autoconfiguration document (`config-v1.1.xml`, also read by K-9/Thunderbird for Android, FairEmail,
 * Evolution and others), built from the same settings the listeners start with. It names only what is actually on:
 * nothing at all when neither IMAP nor submission is offered, or when MAIL_HOSTNAME (the name the certificate is for)
 * is not set. The user name is the full address; the password is an app password, which the client cannot know, so
 * `password-cleartext` (sent only inside TLS, as the listeners require) is the right mechanism to name.
 */
type Source = Record<string, string | undefined>;

const escapeXml = (value: string) => value.replace(/[<>&"']/g, (character) => `&#${character.charCodeAt(0)};`);

/** The domain of an `emailaddress=` query value, or null when it is not a plain address. */
export function autoconfigDomain(emailAddress: string | null): string | null {
	const at = emailAddress?.lastIndexOf("@") ?? -1;
	if (!emailAddress || at < 1) return null;
	const domain = emailAddress.slice(at + 1).trim().toLowerCase();
	return /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain) ? domain : null;
}

export function buildMailAutoconfig(source: Source, domain: string | null): string | null {
	const hostname = source.MAIL_HOSTNAME?.trim();
	if (!hostname) return null;
	const imap = readImapConfig(source);
	const submission = readSubmissionConfig(source);
	const servers: string[] = [];
	const server = (direction: "incoming" | "outgoing", type: "imap" | "smtp", port: number, socket: "SSL" | "STARTTLS") =>
		[
			`    <${direction}Server type="${type}">`,
			`      <hostname>${escapeXml(hostname)}</hostname>`,
			`      <port>${port}</port>`,
			`      <socketType>${socket}</socketType>`,
			"      <authentication>password-cleartext</authentication>",
			"      <username>%EMAILADDRESS%</username>",
			`    </${direction}Server>`,
		].join("\n");
	if (imapIsOffered(source)) {
		if (imap.port > 0) servers.push(server("incoming", "imap", imap.port, "SSL"));
		if (imap.starttlsPort > 0 && imap.hasCertificate) servers.push(server("incoming", "imap", imap.starttlsPort, "STARTTLS"));
	}
	if (submissionIsOffered(source)) {
		if (submission.tlsPort > 0) servers.push(server("outgoing", "smtp", submission.tlsPort, "SSL"));
		if (submission.port > 0 && submission.hasCertificate) servers.push(server("outgoing", "smtp", submission.port, "STARTTLS"));
	}
	if (!servers.some((entry) => entry.includes("<incomingServer"))) return null;
	const id = domain ?? hostname;
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<clientConfig version="1.1">',
		`  <emailProvider id="${escapeXml(id)}">`,
		`    <domain>${escapeXml(id)}</domain>`,
		"    <displayName>Mailflare</displayName>",
		"    <displayShortName>Mailflare</displayShortName>",
		...servers,
		"  </emailProvider>",
		"</clientConfig>",
		"",
	].join("\n");
}

/**
 * GET handler shared by `/.well-known/autoconfig/mail/config-v1.1.xml` and `/mail/config-v1.1.xml` (the path Thunderbird
 * asks `autoconfig.<domain>` for). Node/Docker only: the listeners exist nowhere else. 404 when nothing is offered.
 */
export function serveMailAutoconfig(request: Request, source: Source, isNode: boolean): Response {
	const body = isNode ? buildMailAutoconfig(source, autoconfigDomain(new URL(request.url).searchParams.get("emailaddress"))) : null;
	if (!body) return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
	return new Response(body, { headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" } });
}
