/** The base has one tenant per process, so the per-tenant cache is a plain map. Kept as a type of its own: the only place to change if tenancy comes back. */
export class TenantMap<K, V> extends Map<K, V> {
	clearAll(): void {
		this.clear();
	}
}
