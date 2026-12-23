import { definePlugin } from "@mailflare/plugin-sdk";

/**
 * IMAP and SMTP submission for mail apps, on the self-hosted server. Off until IMAP_ENABLED=1 / SUBMISSION_ENABLED=1.
 * The core knows two service names and nothing else about this package: `server.listener.v1` (server/runtime/plugin-listeners.ts)
 * and `app-passwords.protocols.v1` (src/lib/auth/app-passwords.ts).
 */
export default definePlugin({
	id: "app-imap",
	version: "1.0.0",
	mailflare: ">=0.6.0",
	name: "IMAP and SMTP submission",
	description: "Mail apps (Outlook, Thunderbird, phones) read by IMAP and send by SMTP submission. Self-host only.",
	capabilities: [],
	registers: {
		services: {
			"server.listener.v1": async (context: unknown) => (await import("./listeners")).startListeners(context as Parameters<typeof import("./listeners").startListeners>[0]),
			"app-passwords.protocols.v1": async () => (await import("./protocols")).offeredProtocols(),
			// For the import app: the provider's "important" mark becomes a keyword mail apps show.
			"imap.flags.v1": {
				setKeyword: async (env: CloudflareEnv, messageId: string, keyword: string, on: boolean) => (await import("./flags")).setKeyword(env, messageId, keyword, on),
				countKeyword: async (env: CloudflareEnv, mailboxIds: string[], keyword: string) => (await import("./flags")).countKeyword(env, mailboxIds, keyword),
			},
		},
		"app.jobs": [
			{
				id: "outbound-retry",
				name: "Outbound retry",
				schedule: "frequent",
				run: async ({ env, now }) => (await import("./lib/outbound-retry")).sweepOutbound(env as CloudflareEnv, now),
			},
			{
				id: "imap-prune",
				name: "IMAP cleanup",
				schedule: "daily",
				run: async ({ env, now }) => (await import("./jobs")).cleanUp(env as CloudflareEnv, now),
			},
		],
	},
});
