import { applyPluginMigrations } from "@/lib/plugins/migrations";
import { applyMigrations as applyCore } from "../../../../server/runtime/migrate";

/** The core's migrations and then the plugins' own, as the server does at start-up. */
export async function applyMigrations(database: Parameters<typeof applyCore>[0], directory: string): Promise<void> {
	await applyCore(database, directory);
	await applyPluginMigrations(database as unknown as D1Database, "sqlite");
}
