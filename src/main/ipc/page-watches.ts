/** The events of a page (`Electron.WebContents`) that end its watches. */
export interface WatchPage {
    on(event: 'did-navigate', listener: () => void): unknown;
    once(event: 'destroyed', listener: () => void): unknown;
}

/**
 * The file watches of each page. A reload or a close of a page ends its views without an `unwatch`, so the class then
 * stops the watches of that page. Without it, the host keeps the watches, and the new page adds its watches to them.
 * The class uses `did-navigate`, because `did-start-loading` also comes for a frame in the page, for example a PDF file.
 */
export class PageWatches {
    private readonly roots = new Map<WatchPage, string[]>();

    constructor(
        private readonly start: (root: string) => Promise<void>,
        private readonly stop: (root: string) => Promise<void>,
        private readonly onError: (root: string, error: unknown) => void
    ) {}

    watch(page: WatchPage, root: string): void {
        if (!this.roots.has(page)) {
            this.roots.set(page, []);
            page.on('did-navigate', () => this.stopAll(page));
            page.once('destroyed', () => {
                this.stopAll(page);
                this.roots.delete(page);
            });
        }
        this.roots.get(page)?.push(root);
        this.start(root).catch(error => {
            // The host did not count this watch, so an `unwatch` must not stop the watch of a different view.
            this.remove(page, root);
            this.onError(root, error);
        });
    }

    unwatch(page: WatchPage, root: string): void {
        if (this.remove(page, root)) this.end(root);
    }

    private stopAll(page: WatchPage): void {
        const roots = this.roots.get(page)?.splice(0) ?? [];
        for (const root of roots) this.end(root);
    }

    private remove(page: WatchPage, root: string): boolean {
        const roots = this.roots.get(page);
        const index = roots?.indexOf(root) ?? -1;
        if (index < 0) return false;
        roots?.splice(index, 1);
        return true;
    }

    private end(root: string): void {
        this.stop(root).catch(error => this.onError(root, error));
    }
}
