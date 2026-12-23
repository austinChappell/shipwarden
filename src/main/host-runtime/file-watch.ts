import { watch as fsWatch, type FSWatcher } from 'fs';
import { promises as fs } from 'fs';
import * as path from 'path';
import { parentPath } from '@shared/files';
import { git } from '../files/file-service';
import { FILES_CHANGED, type FilesChangedParams } from './protocol';

/** The time that the watch collects changes before it sends them. The `FileWatcher` of the Mac uses the same time. */
const DEBOUNCE_MS = 150;
/** The longest time that the watch collects changes before it sends them. */
const MAX_WAIT_MS = 1000;
/** The interval of the poll of the open folders that have no watch. */
export const POLL_INTERVAL_MS = 2000;
/** The number of open folders of each root that the poll checks. The poll forgets the folders that the app listed first. */
const MAX_POLLED_FOLDERS = 200;
/**
 * The folders that get no watch, also without git. The folders that git ignores get no watch too. They can contain very many folders, and the tree of the explorer does not need their
 * changes at once. The poll checks them when the app lists them. `FileService` skips the same folders without git.
 */
const UNWATCHED_NAMES = new Set(['.git', 'node_modules']);
/** The errors of `fs.watch` when the system has no more inotify watches or inotify instances. */
const LIMIT_CODES = new Set(['ENOSPC', 'EMFILE']);

/** The file with the number of inotify watches that each user of a Linux host can have. */
const MAX_USER_WATCHES_FILE = '/proc/sys/fs/inotify/max_user_watches';

/**
 * Returns the most watches of the daemon: half of the limit of the user. The agents and their programs run as the same
 * user, and they need watches too. A system without inotify has no limit.
 */
async function defaultMaxWatches(): Promise<number> {
    const limit = Number.parseInt(await fs.readFile(MAX_USER_WATCHES_FILE, 'utf8').catch(() => ''), 10);
    return Number.isFinite(limit) ? Math.floor(limit / 2) : Number.POSITIVE_INFINITY;
}

/**
 * Returns the warning when a tree needs more watches than it can get: the host has no free watch, or the daemon has its
 * part of the watches.
 */
export function inotifyLimitWarning(root: string): string {
    return (
        `The inotify limit of the host is too low to watch all folders of ${root}. ShipWarden checks the other open folders each ${POLL_INTERVAL_MS / 1000} seconds. ` +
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
    maxWaitMs?: number;
    /** Returns the most watches of all the trees. The service reads it at the start of each tree. */
    maxWatches?: () => Promise<number>;
}

/** The watches of all the trees of the service. */
interface WatchBudget {
    used: number;
    max: number;
}

/** A folder of the walk. Both paths are relative to the root of the tree. `repo` is the git repository of the folder. */
interface TreeFolder {
    relative: string;
    repo: string;
}

/**
 * Returns the folders that git ignores. The paths are relative to `cwd`. A folder with tracked files is not ignored.
 * Without git or without a repository, no folder is ignored.
 */
async function ignoredFolders(cwd: string, folders: string[]): Promise<string[]> {
    if (folders.length === 0) return [];
    // The "./" stops the special meaning of a name that starts with ":".
    const input = folders.map(folder => `./${folder}\0`).join('');
    const result = await git(cwd, ['check-ignore', '-z', '--stdin'], input).catch(() => undefined);
    if (result?.code !== 0) return [];
    return result.stdout
        .split('\0')
        .filter(Boolean)
        .map(item => item.slice(2));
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
 * The folders that git ignores get no watch, for example the output of a build. The daemon uses at most half of the inotify
 * watches of the user (`WatchBudget`). When a tree cannot get more watches, it polls the open folders that have no watch.
 * The poll also checks the open folders that never get a watch.
 */
class TreeWatch {
    private readonly folders = new Map<string, FSWatcher>();
    private readonly pending = new Set<string>();
    private readonly signatures = new Map<string, string>();
    /** The items with a `rename` event that `replaceRenamed` did not handle yet. */
    private readonly renamed = new Set<string>();
    private replacing: Promise<void> | undefined;
    private firstPendingAt = 0;
    private debounce: ReturnType<typeof setTimeout> | undefined;
    private poller: ReturnType<typeof setInterval> | undefined;
    private stopped = false;
    /** The warning when the tree cannot get more watches. */
    warning: string | undefined;
    /** Resolves after the first walk of the tree. */
    ready: Promise<void> = Promise.resolve();

    constructor(
        private readonly root: string,
        private readonly openFolders: () => Iterable<string>,
        private readonly onChange: (directories: string[], warning?: string) => void,
        private readonly options: Required<FileWatchOptions>,
        private readonly budget: WatchBudget
    ) {}

    /** Watches the folders of the tree. `ready` resolves after the walk of the tree. */
    start(): void {
        this.poller = setInterval(() => void this.poll(), this.options.pollMs);
        this.poller.unref?.();
        this.ready = this.walk();
    }

    private async walk(): Promise<void> {
        const max = await this.options.maxWatches();
        if (this.stopped) return;
        this.budget.max = max;
        await this.addTree([{ relative: '', repo: '' }]);
    }

    stop(): void {
        this.stopped = true;
        clearTimeout(this.debounce);
        clearInterval(this.poller);
        for (const folder of [...this.folders.keys()]) this.closeFolder(folder);
    }

    /**
     * Watches folders and the folders in them, one level at a time. The walk stops at the inotify limit. With `announce`,
     * each folder that gets a watch is also a change: a file can come into a new folder before its watch starts. The
     * caller checks that git does not ignore the start folders.
     */
    private async addTree(start: TreeFolder[], announce = false): Promise<void> {
        let level = start;
        while (level.length > 0 && !this.stopped && !this.warning) {
            const children: TreeFolder[] = [];
            for (const { relative, repo } of level) {
                if (this.folders.has(relative) || !this.addFolder(relative)) continue;
                if (announce) this.queue(relative);
                const dirents = await fs.readdir(path.join(this.root, relative), { withFileTypes: true }).catch(() => []);
                // A submodule or a nested repository has its own ignore rules. Git fails for its paths in the outer repository.
                const own = dirents.some(dirent => dirent.name === '.git') ? relative : repo;
                for (const dirent of dirents) {
                    if (!dirent.isDirectory() || UNWATCHED_NAMES.has(dirent.name)) continue;
                    children.push({ relative: relative ? `${relative}/${dirent.name}` : dirent.name, repo: own });
                }
            }
            level = await this.withoutIgnored(children);
        }
    }

    /** Returns the folders that git does not ignore. It runs git one time for each repository. */
    private async withoutIgnored(folders: TreeFolder[]): Promise<TreeFolder[]> {
        const repos = new Map<string, string[]>();
        for (const { relative, repo } of folders) {
            const list = repos.get(repo);
            if (list) list.push(relative);
            else repos.set(repo, [relative]);
        }
        const ignored = new Set<string>();
        for (const [repo, list] of repos) {
            if (this.stopped || this.warning) return [];
            const prefix = repo ? `${repo}/` : '';
            const names = await ignoredFolders(
                path.join(this.root, repo),
                list.map(relative => relative.slice(prefix.length))
            );
            for (const name of names) ignored.add(prefix + name);
        }
        return folders.filter(folder => !ignored.has(folder.relative));
    }

    /** Returns the nearest folder above an item that has a `.git` item, or the root. */
    private async repoOf(relative: string): Promise<string> {
        let folder = parentPath(relative);
        while (folder) {
            const found = await fs.lstat(path.join(this.root, folder, '.git')).catch(() => undefined);
            if (found) return folder;
            folder = parentPath(folder);
        }
        return '';
    }

    /** Watches one folder. Returns false when the folder gets no watch. */
    private addFolder(relative: string): boolean {
        if (this.stopped || this.warning) return false;
        if (this.budget.used >= this.budget.max) {
            this.limit(false);
            return false;
        }
        let watcher: FSWatcher;
        try {
            watcher = this.options.watch(path.join(this.root, relative), (event, name) => this.changed(relative, event, name));
        } catch (error) {
            if (isLimit(error)) this.limit(true);
            return false;
        }
        watcher.on('error', error => {
            // An old watcher of a folder that has a new watcher changes nothing.
            if (this.folders.get(relative) !== watcher) return;
            if (relative) this.removeFolders(new Set([relative]));
            else for (const folder of [...this.folders.keys()]) this.closeFolder(folder);
            if (isLimit(error)) this.limit(true);
            else this.queue(relative);
        });
        this.folders.set(relative, watcher);
        this.budget.used++;
        return true;
    }

    private closeFolder(relative: string): void {
        const watcher = this.folders.get(relative);
        if (!watcher) return;
        watcher.close();
        this.folders.delete(relative);
        this.budget.used--;
    }

    /** Stops the watches of folders and of the folders in them. */
    private removeFolders(removed: ReadonlySet<string>): void {
        for (const folder of [...this.folders.keys()]) {
            for (let item = folder; item; item = parentPath(item)) {
                if (!removed.has(item)) continue;
                this.closeFolder(folder);
                break;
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
        this.renamed.add(child);
        this.replacing ??= this.replaceRenamed().finally(() => {
            this.replacing = undefined;
        });
    }

    /**
     * Starts the watches of the items with a `rename` event again. An item can be a new folder with the same name as the
     * old folder. A watch stays on the old folder, so the function always removes the old watches. A symbolic link gets
     * no watch, as in the walk of `addTree`: its target can be a large tree outside the worktree. A folder that git
     * ignores gets no watch too. The function handles the events in groups, so many new folders need only a few git calls.
     */
    private async replaceRenamed(): Promise<void> {
        while (this.renamed.size > 0 && !this.stopped) {
            const items = new Set(this.renamed);
            this.renamed.clear();
            const folders: TreeFolder[] = [];
            for (const relative of items) {
                const stat = await fs.lstat(path.join(this.root, relative)).catch(() => undefined);
                if (stat?.isDirectory()) folders.push({ relative, repo: this.warning ? '' : await this.repoOf(relative) });
            }
            const watched = await this.withoutIgnored(folders);
            this.removeFolders(items);
            await this.addTree(watched, true);
        }
    }

    /**
     * Keeps the warning, and tells the apps at once. The tree gets no more watches. With `release`, the system has no free
     * watch: the tree then stops the newest half of its watches, so the other programs of the user can add watches.
     */
    private limit(release: boolean): void {
        if (this.warning) return;
        this.warning = inotifyLimitWarning(this.root);
        console.log(`[files] ${this.warning}`);
        if (release) {
            const folders = [...this.folders.keys()];
            for (const folder of folders.slice(Math.ceil(folders.length / 2))) this.closeFolder(folder);
        }
        this.onChange([], this.warning);
    }

    /**
     * Records a changed folder. The event goes out when no change comes for `debounceMs`, and at the latest `maxWaitMs`
     * after the first change. So a file that changes all the time, for example a log, does not stop the events.
     */
    private queue(relative: string): void {
        const now = Date.now();
        if (this.pending.size === 0) this.firstPendingAt = now;
        this.pending.add(relative);
        clearTimeout(this.debounce);
        const wait = Math.min(this.options.debounceMs, this.firstPendingAt + this.options.maxWaitMs - now);
        this.debounce = setTimeout(
            () => {
                const directories = [...this.pending];
                this.pending.clear();
                if (!this.stopped) this.onChange(directories);
            },
            Math.max(0, wait)
        );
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
    private readonly budget: WatchBudget = { used: 0, max: Number.POSITIVE_INFINITY };

    constructor(options: FileWatchOptions = {}) {
        this.options = {
            watch: options.watch ?? ((folder, listener) => fsWatch(folder, { persistent: false }, listener)),
            pollMs: options.pollMs ?? POLL_INTERVAL_MS,
            debounceMs: options.debounceMs ?? DEBOUNCE_MS,
            maxWaitMs: options.maxWaitMs ?? MAX_WAIT_MS,
            maxWatches: options.maxWatches ?? defaultMaxWatches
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
            // A change before the end of the walk can give no event. The app reads its files again after this call.
            await existing.ready;
            return;
        }
        const tree = new TreeWatch(
            checked,
            () => this.listedFolders.get(checked) ?? [],
            (directories, warning) => this.changed(checked, directories, warning),
            this.options,
            this.budget
        );
        this.trees.set(checked, tree);
        tree.start();
        await tree.ready;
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
