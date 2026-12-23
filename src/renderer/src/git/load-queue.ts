/**
 * Runs loads with a limit for the loads that run at the same time. A new load of a key replaces the waiting load of the
 * same key. So quick changes of an agent do not add more and more requests on the link to an SSH host.
 */
export class LoadQueue {
    private readonly waiting = new Map<string, () => Promise<void>>();
    private running = 0;

    constructor(private readonly limit: number) {}

    /** Adds a load. The load must not reject. */
    add(key: string, load: () => Promise<void>): void {
        this.waiting.set(key, load);
        this.next();
    }

    /** Removes the loads that wait. The loads that run continue. */
    clear(): void {
        this.waiting.clear();
    }

    private next(): void {
        while (this.running < this.limit) {
            const [first] = this.waiting;
            if (!first) return;
            this.waiting.delete(first[0]);
            this.running++;
            void first[1]().finally(() => {
                this.running--;
                this.next();
            });
        }
    }
}
