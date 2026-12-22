import { no } from "./errors";

/**
 * A budget of bytes shared by a process: a job takes its cost before it allocates and gives it back when done. A job
 * that does not fit waits, in order (a small job does not overtake a large one that came first, so the large one is
 * never starved), up to `maxWaiting` of them; beyond that the server is busy. A job larger than the whole budget is
 * charged the whole budget, so it runs alone instead of waiting forever.
 */
export class ByteBudget {
	private used = 0;
	private readonly waiting: Array<{ cost: number; grant: () => void }> = [];

	constructor(
		/** Bytes in the budget; may be changed while it runs (tests, a reconfigured server). */
		public total: number,
		readonly maxWaiting: number,
	) {}

	get inUse(): number {
		return this.used;
	}

	get queued(): number {
		return this.waiting.length;
	}

	private costOf(bytes: number): number {
		return Math.max(0, Math.min(Math.ceil(bytes), this.total));
	}

	/** Waits until `bytes` fit, then holds them; the returned function gives them back (calling it again does nothing). */
	async acquire(bytes: number): Promise<() => void> {
		const cost = this.costOf(bytes);
		if (!this.waiting.length && this.used + cost <= this.total) this.used += cost;
		else {
			if (this.waiting.length >= this.maxWaiting) throw no("Server busy, try again", "LIMIT");
			await new Promise<void>((grant) => this.waiting.push({ cost, grant }));
		}
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			this.used -= cost;
			this.drain();
		};
	}

	private drain(): void {
		while (this.waiting.length && this.used + this.waiting[0].cost <= Math.max(this.total, this.waiting[0].cost)) {
			const next = this.waiting.shift()!;
			this.used += next.cost;
			next.grant();
		}
	}
}
