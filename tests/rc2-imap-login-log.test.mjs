import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// rc2 P4, finding B5 (second half): the IMAP and SMTP failed-login lines logged the user name field as typed. A client
// that swaps the fields writes an app password there, and it went to the log. Now the field is logged only when it
// looks like an address; anything else becomes a keyed hash (same input, same hash, within one process).

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const directory = mkdtempSync(join(process.env.TMPDIR ?? root, "mailflare-rc2-login-log-"));
after(() => rmSync(directory, { recursive: true, force: true }));
let mod = {};
try {
	await build({
		stdin: { contents: `export * from "./packages/plugin-app-imap/src/lib/imap/log-user.ts";`, resolveDir: root, sourcefile: "log-user-entry.ts" },
		outfile: join(directory, "log-user.mjs"), bundle: true, platform: "node", format: "esm", target: "node22", packages: "external", logLevel: "silent",
	});
	mod = await import(pathToFileURL(join(directory, "log-user.mjs")).href);
} catch {
	// The module does not exist before the fix; the tests below fail by assertion.
}

test("a user name that looks like an address is logged as it is (quoted, cut to 64 characters)", () => {
	assert.equal(typeof mod.loggableUser, "function", "src/lib/imap/log-user.ts exports loggableUser");
	assert.equal(mod.loggableUser("me@example.test"), '"me@example.test"');
	assert.equal(mod.loggableUser("Me.Two+tag@Sub.Example.test"), '"Me.Two+tag@Sub.Example.test"');
	assert.equal(mod.loggableUser(""), '""', "an empty field is not a secret");
	const long = `${"a".repeat(60)}@example.test`;
	assert.equal(mod.loggableUser(long), JSON.stringify(long.slice(0, 64)));
});

test("anything else (a pasted app password, control or 8-bit characters) is logged as a hash, never as typed", () => {
	assert.equal(typeof mod.loggableUser, "function");
	const secret = "mfk_app_3f9a8c7b6d5e4f3a2b1c0d9e8f7a6b5c";
	const logged = mod.loggableUser(secret);
	assert.match(logged, /^hash:[0-9a-f]{16}$/);
	assert.ok(!logged.includes(secret.slice(4, 12)));
	assert.equal(mod.loggableUser(secret), logged, "the same input gives the same hash, so repeated failures can be told apart");
	assert.notEqual(mod.loggableUser(`${secret}x`), logged);
	for (const odd of ["me@Example.testé", "x\x01y", 'a"b@example.test', "two@@example.test", "no-at-sign", "me@", "@example.test", "me@exa mple.test"]) {
		assert.match(mod.loggableUser(odd), /^hash:[0-9a-f]{16}$/, JSON.stringify(odd));
	}
});
