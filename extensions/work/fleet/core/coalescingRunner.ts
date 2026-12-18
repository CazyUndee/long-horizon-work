/**
 * Serialize a long-running job while coalescing overlapping requests.
 *
 * The manager must stay responsive while reviews/merges run. A request that arrives while the
 * job is active is remembered as one extra pass instead of starting a second concurrent loop.
 */
export class CoalescingRunner {
	private readonly work: (all: boolean) => Promise<void>;
	private readonly onError: (error: unknown) => void;
	private running = false;
	private pending = false;
	private pendingAll = false;

	constructor(work: (all: boolean) => Promise<void>, onError: (error: unknown) => void = () => {}) {
		this.work = work;
		this.onError = onError;
	}

	get busy(): boolean {
		return this.running;
	}

	/** Start now, or coalesce into one more pass after the active run. */
	request(all = false): "started" | "queued" {
		if (this.running) {
			this.pending = true;
			this.pendingAll = this.pendingAll || all;
			return "queued";
		}
		void this.run(all);
		return "started";
	}

	private async run(all: boolean): Promise<void> {
		this.running = true;
		let runAll = all;
		try {
			for (;;) {
				try {
					await this.work(runAll);
				} catch (error) {
					this.onError(error);
				}
				if (!this.pending) break;
				runAll = this.pendingAll;
				this.pending = false;
				this.pendingAll = false;
			}
		} finally {
			this.running = false;
		}
	}
}
