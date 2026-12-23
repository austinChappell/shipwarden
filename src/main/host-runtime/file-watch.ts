import { watch as fsWatch, type FSWatcher } from 'fs';
import { promises as fs } from 'fs';
import * as path from 'path';
import { FILES_CHANGED, type FilesChangedParams } from './protocol';

/** The time that the watch collects changes before it sends them. The `FileWatcher` of the Mac uses the same time. */
const DEBOUNCE_MS = 150;
/** The interval of the poll of the open folders that have no watch. */
export const POLL_INTERVAL_MS = 2000;
/** The number of open folders of each root that the poll checks. The poll forgets the folders that the app listed first. */
const MAX_POLLED_FOLDERS = 200;
/**
 * The folders that get no watch. They can contain very many folders, and the tree of the explorer does not need their
 * changes at once. The poll checks them when the app lists them. `FileService` skips the same folders without git.
 */
const UNWATCHED_NAMES = new Set(['.git', 'node_modules']);
/** The errors of `fs.watch` when the system has no more inotify watches or inotify instances. */
const LIMIT_CODES = new Set(['ENOSPC', 'EMFILE']);

/** Returns the warning when the host has no more inotify watches. */
export function inotifyLimitWarning(root: string): string {
    return (
        `The host has no more inotify watches. ShipWarden checks the open folders of ${root} each ${POLL_INTERVAL_MS / 1000} seconds. ` +
        'To watch all folders, raise fs.inotify.max_user_watches on the host, for example: ' +
        'echo fs.inotify.max_user_watches=524288 | sudo tee /etc/sysctl.d/60-shipwarden.conf && sudo sysctl --system'
    );
}

/** The connection of one app. The runtime sends the change events of its watches on it. */
export interface FileWatchApp {
    sendNotification(method: string, params: FilesChangedParams): Promise<void>;
    onClose(listener: () => void): unknown;
    /** The server disposes a connection after an error. The connection then can send no close event. */
    onDispose?(listener: () => void): unknown;
}

/** The functions that the tests replace. */
export interface FileWatchOptions {
    /** The default is `fs.watch`. */
    watch?: (folder: string, listener: (event: string, name: string | Buffer | null) => void) => FSWatcher;
    pollMs?: number;
    debounceMs?: number;
}

/** Returns true when the error tells that the system has no more inotify watches. */
function isLimit(error: unknown): boolean {
    return LIMIT_CODES.has((error as NodeJS.ErrnoException)?.code ?? '');
}

/** Returns a value that changes when an item of the folder is added, removed, or changed. A missing folder gives ''. */
async function folderSignature(folder: string): Promise<string> {
    const names = await fs.readdir(folder).catch(() => undefined);
    if (!names) return '';
    const items = await Promise.all(
        names.sort().map(async name => {
            const stat = await fs.lstat(path.join(folder, name)).catch(() => undefined);
            return stat ? `${name}:${stat.mtimeMs}:${stat.size}` : name;
        })
    );
    return `ok\0${items.join('\0')}`;
}

/**
 * The watch of one worktree tree. Each folder gets one `fs.watch` without `recursive`. On Linux, the recursive `fs.watch`
 * of Node throws an uncaught `ENOSPC` error when a new folder comes after the inotify limit, and the daemon must not
 * stop. A folder watch can fail with a clear error, and the watch then continues.
 *
 * When the system has no more inotify watches, the tree keeps its watches and polls the open folders that have no watch.
 * The poll also checks the open folders in `.git` and `node_modules`, which get no watch.
 */
class TreeWatch {
    private readonly folders = new Map<string, FSWatcher>();
    private readonly pending = new Set<string>();
    private readonly signatures = new Map<string, string>();
    private debounce: ReturnType<typeof setTimeout> | undefined;
    private poller: ReturnType<typeof setInterval> | undefined;
    private stopped = false;
    /** The warning when the system has no more inotify watches. */
    warning: string | undefined;

    constructor(
        private readonly root: string,
        private readonly openFolders: () => Iterable<string>,
        private readonly onChange: (directories: string[], warning?: string) => void,
        private readonly options: Required<FileWatchOptions>
    ) {}

    /** Watches the folders of the tree. The function returns after the walk of the tree. */
    async start(): Promise<void> {
        this.poller = setInterval(() => void this.poll(), this.options.pollMs);
        this.poller.unref?.();
        await this.addTree('');
    }

    stop(): void {
        this.stopped = true;
        clearTimeout(this.debounce);
        clearInterval(this.poller);
        for (const watcher of this.folders.values()) watcher.close();
        this.folders.clear();
    }

    /**
     * Watches a folder and the folders in it, breadth first. The walk stops at the inotify limit. With `announce`, each
     * folder that gets a watch is also a change: a file can come into a new folder before its watch starts.
     */
    private async addTree(start: string, announce = false): Promise<void> {
        const queue = [start];
        while (queue.length > 0 && !this.stopped && !this.warning) {
            const relative = queue.shift() as string;
            if (this.folders.has(relative) || !this.addFolder(relative)) continue;
            if (announce) this.queue(relative);
            const dirents = await fs.readdir(path.join(this.root, relative), { withFileTypes: true }).catch(() => []);
            for (const dirent of dirents) {
                if (dirent.isDirectory() && !UNWATCHED_NAMES.has(dirent.name)) queue.push(relative ? `${relative}/${dirent.name}` : dirent.name);
            }
        }
    }

    /** Watches one folder. Returns false when the folder gets no watch. */
    private addFolder(relative: string): boolean {
        if (this.stopped || this.warning) return false;
        let watcher: FSWatcher;
        try {
            watcher = this.options.watch(path.join(this.root, relative), (event, name) => this.changed(relative, event, name));
        } catch (error) {
            if (isLimit(error)) this.limit();
            return false;
        }
        watcher.on('error', error => {
            this.removeFolder(relative);
            if (isLimit(error)) this.limit();
            else this.queue(relative);
        });
        this.folders.set(relative, watcher);
        return true;
    }

    /** Stops the watches of a folder and of the folders in it. */
    private removeFolder(relative: string): void {
        for (const [folder, watcher] of [...this.folders]) {
            if (folder === relative || (relative === '' ? true : folder.startsWith(`${relative}/`))) {
                watcher.close();
                this.folders.delete(folder);
            }
        }
    }

    /** Handles one event of a folder watch. A new folder gets a watch. A removed folder loses its watches. */
    private changed(relative: string, event: string, name: string | Buffer | null): void {
        if (this.stopped) return;
        const item = name ? name.toString() : '';
        // Changes in the .git folder do not change the file tree. The `FileWatcher` of the Mac ignores them too.
        if (relative === '' && item === '.git') return;
        this.queue(relative);
        if (!item || event !== 'rename' || UNWATCHED_NAMES.has(item)) return;
        const child = relative ? `${relative}/${item}` : item;
        void this.replaceTree(child);
    }

    /**
     * Starts the watches of an item again after a `rename` event of its name. The item can be a new folder with the same
     * name as the old folder. A watch stays on the old folder, so the function always removes the old watches. A symbolic
     * link gets no watch, as in the walk of `addTree`: its target can be a large tree outside the worktree.
     */
    private async replaceTree(relative: string): Promise<void> {
        const stat = await fs.lstat(path.join(this.root, relative)).catch(() => undefined);
        this.removeFolder(relative);
        if (stat?.isDirectory()) await this.addTree(relative, true);
    }

    /** Keeps the warning, and tells the apps at once. The tree keeps its watches. */
    private limit(): void {
        if (this.warning) return;
        this.warning = inotifyLimitWarning(this.root);
        console.log(`[files] ${this.warning}`);
        this.onChange([], this.warning);
    }

    private queue(relative: string): void {
        this.pending.add(relative);
        clearTimeout(this.debounce);
        this.debounce = setTimeout(() => {
            const directories = [...this.pending];
            this.pending.clear();
            if (!this.stopped) this.onChange(directories);
        }, this.options.debounceMs);
    }

    /** Checks the open folders that have no watch. The first check of a folder only keeps its signature. */
    private async poll(): Promise<void> {
        const folders = [...this.openFolders()].filter(folder => !this.folders.has(folder));
        for (const folder of folders) {
            const signature = await folderSignature(path.join(this.root, folder));
            if (this.stopped) return;
            const last = this.signatures.get(folder);
            this.signatures.set(folder, signature);
            if (last !== undefined && last !== signature) this.queue(folder);
        }
        for (const folder of this.signatures.keys()) {
            if (!folders.includes(folder)) this.signatures.delete(folder);
        }
    }
}

/**
 * The file watches of the runtime (`docs/ssh-hosts-design.md`, sections 5 and 12). Each app can watch worktree roots.
 * The app gets a `files/changed` notification for each change in a watched tree. The apps share one watch of a root.
 * The watches of an app stop when its connection closes.
 */
export class FileWatchService {
    private readonly trees = new Map<string, TreeWatch>();
    /**
     * The watched roots of each app, with the number of watches of each root. A root is here from the start of the
     * `watch` call, also before its tree starts. The tree of a root stops when no app has the root here.
     */
    private readonly watches = new Map<FileWatchApp, Map<string, number>>();
    /** The folders that the apps listed in each root, in the order of the last list. The poll checks them. */
    private readonly listedFolders = new Map<string, Set<string>>();
    private readonly tracked = new WeakSet<FileWatchApp>();
    private readonly gone = new WeakSet<FileWatchApp>();
    private readonly options: Required<FileWatchOptions>;

    constructor(options: FileWatchOptions = {}) {
        this.options = {
            watch: options.watch ?? ((folder, listener) => fsWatch(folder, { persistent: false }, listener)),
            pollMs: options.pollMs ?? POLL_INTERVAL_MS,
            debounceMs: options.debounceMs ?? DEBOUNCE_MS
        };
    }

    /**
     * Starts one watch of a root for an app. The call returns after the walk of the tree. When the watch has a warning,
     * the app gets it in a `files/changed` notification.
     * @throws An `Error` when the root is not an absolute path of a folder.
     */
    async watch(app: FileWatchApp, root: unknown): Promise<void> {
        // The listeners come before the check, so a close during the check also stops the watch.
        this.track(app);
        if (this.gone.has(app)) return;
        const checked = absoluteRoot(root);
        let roots = this.watches.get(app);
        if (!roots) {
            roots = new Map();
            this.watches.set(app, roots);
        }
        // The count comes before the check, so an `unwatch` during the check finds it.
        roots.set(checked, (roots.get(checked) ?? 0) + 1);
        try {
            await checkFolder(checked);
        } catch (error) {
            this.unwatch(app, checked);
            throw error;
        }
        // An `unwatch`, a close, or a dispose during the check removed the count.
        if (!this.watches.get(app)?.has(checked)) return;
        const existing = this.trees.get(checked);
        if (existing) {
            if (existing.warning) this.send(app, { root: checked, directories: [], warning: existing.warning });
            return;
        }
        const tree = new TreeWatch(
            checked,
            () => this.listedFolders.get(checked) ?? [],
            (directories, warning) => this.changed(checked, directories, warning),
            this.options
        );
        this.trees.set(checked, tree);
        await tree.start();
    }

    /** Stops one watch of a root for an app. A root that the app does not watch does nothing. */
    unwatch(app: FileWatchApp, root: unknown): void {
        const roots = this.watches.get(app);
        const key = typeof root === 'string' ? path.resolve(root) : '';
        const count = roots?.get(key);
        if (!roots || !count) return;
        if (count > 1) roots.set(key, count - 1);
        else roots.delete(key);
        this.release(key);
    }

    /**
     * Records a folder that an app listed, as an open folder of the explorer. The poll checks it when it has no watch.
     * Each root keeps the last `MAX_POLLED_FOLDERS` folders.
     */
    listed(root: string, directory: string): void {
        const key = path.resolve(root);
        const folder = path.posix
            .normalize(directory || '.')
            .replace(/^\.$/, '')
            .replace(/\/$/, '');
        let folders = this.listedFolders.get(key);
        if (!folders) {
            folders = new Set();
            this.listedFolders.set(key, folders);
        }
        folders.delete(folder);
        folders.add(folder);
        if (folders.size > MAX_POLLED_FOLDERS) folders.delete(folders.values().next().value as string);
    }

    /** Stops all watches. */
    dispose(): void {
        for (const tree of this.trees.values()) tree.stop();
        this.trees.clear();
        this.watches.clear();
    }

    /** Stops the tree of a root when no app watches the root. */
    private release(root: string): void {
        if ([...this.watches.values()].some(roots => roots.has(root))) return;
        this.trees.get(root)?.stop();
        this.trees.delete(root);
        this.listedFolders.delete(root);
    }

    private track(app: FileWatchApp): void {
        if (this.tracked.has(app)) return;
        this.tracked.add(app);
        const stop = () => {
            this.gone.add(app);
            this.stopApp(app);
        };
        app.onClose(stop);
        app.onDispose?.(stop);
    }

    private stopApp(app: FileWatchApp): void {
        const roots = this.watches.get(app);
        this.watches.delete(app);
        for (const root of roots?.keys() ?? []) this.release(root);
    }

    /** Sends a change to each app that watches the root. */
    private changed(root: string, directories: string[], warning?: string): void {
        for (const [app, roots] of [...this.watches]) {
            if (roots.has(root)) this.send(app, { root, directories, ...(warning ? { warning } : {}) });
        }
    }

    /** A send to a closed connection can throw at once or fail later. In both cases the service stops the watches of the app. */
    private send(app: FileWatchApp, params: FilesChangedParams): void {
        const failed = () => {
            this.gone.add(app);
            this.stopApp(app);
        };
        try {
            void app.sendNotification(FILES_CHANGED, params).catch(failed);
        } catch {
            failed();
        }
    }
}

/**
 * Returns the root as a normalized absolute path.
 * @throws An `Error` when the root is not an absolute path.
 */
function absoluteRoot(root: unknown): string {
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('The root must be an absolute path on the host.');
    return path.resolve(root);
}

/** @throws An `Error` when the root is not a folder. */
async function checkFolder(root: string): Promise<void> {
    const stat = await fs.stat(root).catch(() => undefined);
    if (!stat?.isDirectory()) throw new Error(`The root ${root} is not a folder on the host.`);
}
