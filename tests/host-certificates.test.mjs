import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { connect as netConnect, createServer } from "node:net";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { connect as tlsConnect } from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// One certificate per host name (SNI) on every way into the mail listeners: IMAP and submission, implicit TLS and STARTTLS.

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-host-certs-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { startListeners } from "./packages/plugin-app-imap/src/listeners.ts";
			export { ImapServer } from "./packages/plugin-app-imap/src/server/imap/server.ts";
			export { SubmissionServer } from "./packages/plugin-app-imap/src/server/submission.ts";
			export { HostCertificates } from "./packages/plugin-app-imap/src/server/runtime/host-certificates.ts";
		`,
		resolveDir: root,
		sourcefile: "host-certs-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
});
const m = await import(pathToFileURL(join(directory, "entry.mjs")).href);

let made = 0;
/** Every certificate made here, so clients can validate the server without a real authority. */
const trusted = [];
/** A throwaway pair for `host`; returns its paths, content and fingerprint. */
function pair(host) {
	const base = join(directory, `pair-${++made}`);
	const [keyPath, certPath] = [`${base}.key`, `${base}.crt`];
	execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "2", "-subj", `/CN=${host}`, "-addext", `subjectAltName=DNS:${host}`], { stdio: "ignore" });
	const cert = readFileSync(certPath);
	trusted.push(cert);
	return { keyPath, certPath, key: readFileSync(keyPath), cert, print: new X509Certificate(cert).fingerprint256 };
}
let clock = Date.now() / 1000;
/** Puts a pair in the host's folder, with a new time so the change shows even on a coarse clock. */
function install(hosts, host, { keyPath, certPath }) {
	mkdirSync(join(hosts, host), { recursive: true });
	clock += 10;
	for (const [from, name] of [[keyPath, "privkey.pem"], [certPath, "fullchain.pem"]]) {
		copyFileSync(from, join(hosts, host, name));
		utimesSync(join(hosts, host, name), clock, clock);
	}
}

/** Reads one line; for the clear part of STARTTLS. */
const line = (socket, done) => new Promise((resolve, reject) => {
	let text = "";
	const onData = (chunk) => {
		text += chunk.toString("latin1");
		if (done.test(text)) { socket.off("data", onData); resolve(text); }
	};
	socket.on("data", onData);
	socket.once("error", reject);
});

/** The fingerprint the server presents, by the way in; `servername` "" sends no SNI. */
async function presented(way, port, servername) {
	const options = { host: "127.0.0.1", port, servername, ca: trusted, checkServerIdentity: () => undefined };
	if (way.starttls) {
		const plain = netConnect({ host: "127.0.0.1", port });
		await line(plain, /\r\n$/);
		if (way.smtp) {
			plain.write("EHLO test\r\n");
			await line(plain, /^250 .*\r\n$/m);
			plain.write("STARTTLS\r\n");
		} else plain.write("a STARTTLS\r\n");
		await line(plain, /\r\n$/);
		delete options.host;
		delete options.port;
		options.socket = plain;
	}
	return new Promise((resolve, reject) => {
		const socket = tlsConnect(options, () => {
			resolve(socket.getPeerX509Certificate().fingerprint256);
			socket.destroy();
		});
		socket.once("error", reject);
	});
}
const WAYS = {
	"IMAP TLS": {},
	"IMAP STARTTLS": { starttls: true },
	"submission TLS": { smtp: true },
	"submission STARTTLS": { smtp: true, starttls: true },
};

test("each host gets its own certificate on the four ways in; unknown names and clients without SNI get the default one", async (t) => {
	t.mock.method(console, "log", () => {});
	const hosts = mkdtempSync(join(directory, "hosts-"));
	const [own, a, b] = [pair("mail.own.test"), pair("mail.a.test"), pair("mail.b.test")];
	install(hosts, "mail.a.test", a);
	install(hosts, "mail.b.test", b);
	const certificates = new m.HostCertificates(hosts);
	const options = { env: {}, hostname: "mail.own.test", tlsPort: 0, starttlsPort: 0, host: "127.0.0.1", certificate: { key: own.key, cert: own.cert }, sni: certificates.sni };
	const imap = new m.ImapServer({ ...options, failureDelayMs: 0, pollMs: 60_000 });
	const submission = new m.SubmissionServer(options);
	const [imapPorts, submissionPorts] = [await imap.start(), await submission.start()];
	t.after(() => Promise.all([imap.stop(), submission.stop()]));
	const port = (way) => (way.smtp ? submissionPorts : imapPorts)[way.starttls ? "starttlsPort" : "tlsPort"];
	const expectAll = async (expected) => {
		for (const [name, way] of Object.entries(WAYS)) {
			for (const [servername, print] of expected) assert.equal(await presented(way, port(way), servername), print, `${name}, servername "${servername}"`);
		}
	};
	await expectAll([["mail.a.test", a.print], ["MAIL.B.test", b.print], ["mail.unknown.test", own.print], ["", own.print]]);

	// A renewal of A, a new client C, B gone: all without a restart. The default certificate renews on its own.
	const [a2, c, own2] = [pair("mail.a.test"), pair("mail.c.test"), pair("mail.own.test")];
	install(hosts, "mail.a.test", a2);
	install(hosts, "mail.c.test", c);
	rmSync(join(hosts, "mail.b.test"), { recursive: true });
	certificates.refresh();
	imap.reloadCertificate({ key: own2.key, cert: own2.cert });
	submission.reloadCertificate({ key: own2.key, cert: own2.cert });
	await expectAll([["mail.a.test", a2.print], ["mail.c.test", c.print], ["mail.b.test", own2.print], ["", own2.print]]);
});

test("a pair that is broken, half written or for another host keeps what the host had and leaves the others alone", (t) => {
	t.mock.method(console, "log", () => {});
	const errors = t.mock.method(console, "error", () => {});
	const hosts = mkdtempSync(join(directory, "hosts-"));
	const [a, b] = [pair("mail.a.test"), pair("mail.b.test")];
	install(hosts, "mail.a.test", a);
	install(hosts, "mail.b.test", b);
	mkdirSync(join(hosts, "not a host"));
	writeFileSync(join(hosts, "privkey.pem"), a.key);
	const certificates = new m.HostCertificates(hosts);
	const context = (host) => { let found; certificates.sni(host, (error, value) => { assert.equal(error, null); found = value; }); return found; };
	assert.deepEqual(certificates.hosts, ["mail.a.test", "mail.b.test"]);
	const [before, other] = [context("mail.a.test"), context("mail.b.test")];
	assert.ok(before && other && before !== other);

	const renewed = pair("mail.a.test");
	install(hosts, "mail.a.test", { keyPath: a.keyPath, certPath: renewed.certPath }); // the certificate was replaced, the key not yet
	certificates.refresh();
	certificates.refresh();
	assert.equal(context("mail.a.test"), before);
	assert.equal(errors.mock.callCount(), 1, "the same failure is logged once");
	install(hosts, "mail.a.test", b); // somebody else's pair
	certificates.refresh();
	assert.equal(context("mail.a.test"), before);
	install(hosts, "mail.a.test", renewed);
	certificates.refresh();
	assert.notEqual(context("mail.a.test"), before);
	assert.equal(context("mail.b.test"), other);

	rmSync(hosts, { recursive: true });
	certificates.refresh();
	assert.deepEqual(certificates.hosts, ["mail.a.test", "mail.b.test"], "an unreadable directory changes nothing");
	assert.equal(context("../mail.a.test"), undefined);
});

const freePort = () => new Promise((resolve) => {
	const server = createServer().listen(0, "127.0.0.1", () => {
		const { port } = server.address();
		server.close(() => resolve(port));
	});
});

test("SMTP_TLS_HOSTS_DIR switches it on for the real listeners", async (t) => {
	t.mock.method(console, "log", () => {});
	const hosts = mkdtempSync(join(directory, "hosts-"));
	const [own, a] = [pair("mail.own.test"), pair("mail.a.test")];
	install(hosts, "mail.a.test", a);
	const [imapPort, submissionPort] = [await freePort(), await freePort()];
	const settings = {
		SMTP_TLS_KEY: own.keyPath, SMTP_TLS_CERT: own.certPath, SMTP_TLS_HOSTS_DIR: hosts, MAIL_HOSTNAME: "mail.own.test",
		IMAP_ENABLED: "1", IMAP_HOST: "127.0.0.1", IMAP_PORT: String(imapPort), IMAP_STARTTLS_PORT: "0",
		SUBMISSION_ENABLED: "1", SUBMISSION_HOST: "127.0.0.1", SUBMISSIONS_PORT: String(submissionPort), SUBMISSION_PORT: "0",
	};
	const previous = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
	Object.assign(process.env, settings);
	t.after(() => { for (const [name, value] of Object.entries(previous)) value === undefined ? delete process.env[name] : (process.env[name] = value); });
	const stop = await m.startListeners({ env: {} });
	t.after(stop);
	for (const port of [imapPort, submissionPort]) {
		assert.equal(await presented({}, port, "mail.a.test"), a.print);
		assert.equal(await presented({}, port, "mail.own.test"), own.print);
	}
});
