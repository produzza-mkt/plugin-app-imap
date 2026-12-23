/** What a server with multi-tenancy publishes on `globalThis`; absent on a server with a single tenant. */
type Host = { current(): object | undefined };

/**
 * A `Map` with entries of its own per tenant, or a plain one when the server has a single tenant. It is keyed by the
 * tenant's scope object, so a tenant that is closed and opened again starts empty. Outside any tenant it throws: there
 * is no default one.
 */
export class TenantMap<K, V> {
	private byTenant = new WeakMap<object, Map<K, V>>();
	private readonly single = new Map<K, V>();

	private get map(): Map<K, V> {
		const host = (globalThis as { __mailflareTenancy?: Host }).__mailflareTenancy;
		if (!host) return this.single;
		const scope = host.current();
		if (!scope) throw new Error("No tenant in context: a per-tenant cache of the IMAP plugin was read outside a tenant");
		let map = this.byTenant.get(scope);
		if (!map) this.byTenant.set(scope, map = new Map());
		return map;
	}

	get size() { return this.map.size; }
	get(key: K) { return this.map.get(key); }
	has(key: K) { return this.map.has(key); }
	set(key: K, value: V) { this.map.set(key, value); return this; }
	delete(key: K) { return this.map.delete(key); }
	clear() { this.map.clear(); }
	keys() { return this.map.keys(); }
	values() { return this.map.values(); }
	entries() { return this.map.entries(); }
	[Symbol.iterator]() { return this.map[Symbol.iterator](); }
	/** Drops the entries of every tenant. */
	clearAll() { this.byTenant = new WeakMap(); this.single.clear(); }
}
