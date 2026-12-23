import { EventEmitter } from 'events';
import { mkdirSync, rmSync, watch, writeFileSync, type FSWatcher } from 'fs';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileWatchService, type FileWatchApp, type FileWatchOptions } from './file-watch';
import { FILES_CHANGED, type FilesChangedParams } from './protocol';

function until(test: () => boolean, timeout = 5000): Promise<void> {
    const deadline = Date.now() + timeout;
    return new Promise((resolve, reject) => {
        const check = () => {
            if (test()) resolve();
            else if (Date.now() > deadline) reject(new Error('The condition did not become true in time.'));
            else setTimeout(check, 20);
        };
        check();
    });
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Writes a file again each 200 ms until the test is true. On macOS, FSEvents can miss a change just after a watch
 * starts, mostly on a busy machine. Linux hosts use inotify, which does not have this delay.
 */
async function writeUntil(file: string, test: () => boolean, timeout = 10_000): Promise<void> {
    const deadline = Date.now() + timeout;
    for (let index = 0; !test(); index++) {
        if (Date.now() > deadline) throw new Error(`No change of ${file} came in time.`);
        writeFileSync(file, `change ${index}\n`);
        const next = Date.now() + 200;
        while (!test() && Date.now() < next) await new Promise(resolve => setTimeout(resolve, 20));
    }
}

/** A fake connection of an app. It records the notifications, and `close` runs the close listeners. */
function fakeApp(): FileWatchApp & { events: FilesChangedParams[]; close(): void } {
    const listeners: (() => void)[] = [];
    const events: FilesChangedParams[] = [];
    return {
        events,
        sendNotification: async (method, params) => {
            expect(method).toBe(FILES_CHANGED);
            events.push(params);
        },
        onClose: listener => listeners.push(listener),
        close: () => listeners.forEach(listener => listener())
    };
}

/** Returns a watch function that throws ENOSPC after `limit` watches, as Linux does at the inotify limit. */
function limitedWatch(limit: number): { watch: NonNullable<FileWatchOptions['watch']>; folders: string[] } {
    const folders: string[] = [];
    return {
        folders,
        watch: (folder, listener) => {
            if (folders.length >= limit) {
                throw Object.assign(new Error(`ENOSPC: System limit for number of file watchers reached, watch '${folder}'`), { code: 'ENOSPC' });
            }
            folders.push(folder);
            return watch(folder, { persistent: false }, listener) as FSWatcher;
        }
    };
}

/** Returns a watch function without the file system. The test sends the events with `rename`. */
function manualWatch() {
    const open: { folder: string; listener: (event: string, name: string) => void }[] = [];
    let started = 0;
    const watchFolder: NonNullable<FileWatchOptions['watch']> = (folder, listener) => {
        const entry = { folder, listener };
        open.push(entry);
        started++;
        return Object.assign(new EventEmitter(), { close: () => void open.splice(open.indexOf(entry), 1) }) as unknown as FSWatcher;
    };
    return {
        watch: watchFolder,
        open,
        started: () => started,
        folders: () => open.map(entry => entry.folder).sort(),
        rename: (folder: string, name: string) => open.filter(entry => entry.folder === folder).forEach(entry => entry.listener('rename', name))
    };
}

describe('FileWatchService', () => {
    let root: string;
    let service: FileWatchService | undefined;

    beforeEach(async () => {
        root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'swr-watch-')));
        await fs.mkdir(path.join(root, 'src', 'deep'), { recursive: true });
        await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
        await fs.mkdir(path.join(root, '.git'));
    });

    afterEach(async () => {
        service?.dispose();
        service = undefined;
        await fs.rm(root, { recursive: true, force: true });
    });

    it('watches each folder except .git and node_modules, and sends the changed folders', async () => {
        const { watch: counted, folders } = limitedWatch(Number.POSITIVE_INFINITY);
        service = new FileWatchService({ watch: counted, debounceMs: 20 });
        const app = fakeApp();
        await service.watch(app, root);
        expect(folders.map(folder => path.relative(root, folder)).sort()).toEqual(['', 'src', 'src/deep']);

        await writeUntil(path.join(root, 'src', 'deep', 'a.txt'), () => app.events.some(event => event.directories.includes('src/deep')));
        expect(app.events.every(event => event.root === root)).toBe(true);

        // A new folder gets a watch, so a file in it gives an event too.
        await fs.mkdir(path.join(root, 'src', 'new'));
        await until(() => folders.includes(path.join(root, 'src', 'new')));
        await writeUntil(path.join(root, 'src', 'new', 'b.txt'), () => app.events.some(event => event.directories.includes('src/new')));

        // A file that comes into a new folder before the folder has a watch: the new folder is a change too.
        await fs.mkdir(path.join(root, 'src', 'fast', 'inner'), { recursive: true });
        await fs.writeFile(path.join(root, 'src', 'fast', 'inner', 'c.txt'), 'c');
        await until(() => app.events.some(event => event.directories.includes('src/fast/inner')));
    });

    it('gives no watch to a new symbolic link to a folder', async () => {
        const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'swr-outside-')));
        try {
            await fs.mkdir(path.join(outside, 'inner'));
            const manual = manualWatch();
            service = new FileWatchService({ watch: manual.watch, debounceMs: 5 });
            const app = fakeApp();
            await service.watch(app, root);
            const before = manual.folders();
            await fs.symlink(outside, path.join(root, 'data'));
            manual.rename(root, 'data');
            await until(() => app.events.length > 0);
            await sleep(100);
            expect(manual.folders()).toEqual(before);
        } finally {
            await fs.rm(outside, { recursive: true, force: true });
        }
    });

    it('watches a folder again when a new folder with the same name replaces it', async () => {
        const manual = manualWatch();
        service = new FileWatchService({ watch: manual.watch, debounceMs: 5 });
        await service.watch(fakeApp(), root);
        const src = path.join(root, 'src');
        const before = manual.folders();
        const old = manual.open.filter(entry => entry.folder.startsWith(src));
        expect(old.length).toBe(2);

        // Both events come after the new folder exists.
        rmSync(src, { recursive: true });
        mkdirSync(path.join(src, 'deep'), { recursive: true });
        manual.rename(root, 'src');
        manual.rename(root, 'src');
        await until(() => old.every(entry => !manual.open.includes(entry)) && manual.open.length === before.length);
        await sleep(50);
        // Each folder has one watch, and no old watch is open.
        expect(manual.folders()).toEqual(before);
        expect(manual.open.some(entry => old.includes(entry))).toBe(false);
    });

    it('starts no watch when the unwatch or the close comes during the check of the root', async () => {
        const manual = manualWatch();
        service = new FileWatchService({ watch: manual.watch });
        const app = fakeApp();
        const watching = service.watch(app, root);
        service.unwatch(app, root);
        await watching;
        expect(manual.started()).toBe(0);

        // One unwatch is sufficient for watch, unwatch, and watch in a sequence without a wait.
        const first = service.watch(app, root);
        service.unwatch(app, root);
        await Promise.all([first, service.watch(app, root)]);
        expect(manual.folders()).toContain(root);
        service.unwatch(app, root);
        expect(manual.folders()).toEqual([]);

        // A check that fails leaves no count, so a later watch and unwatch pair stops the tree.
        const late = path.join(root, 'late');
        await expect(service.watch(app, late)).rejects.toThrow('is not a folder');
        await fs.mkdir(late);
        await service.watch(app, late);
        service.unwatch(app, late);
        expect(manual.folders()).toEqual([]);

        const closing = service.watch(app, root);
        app.close();
        await closing;
        expect(manual.folders()).toEqual([]);
    });

    it('polls the open folders without a watch at the inotify limit, and tells each app how to raise the limit', async () => {
        const { watch: limited } = limitedWatch(1);
        service = new FileWatchService({ watch: limited, debounceMs: 20, pollMs: 50 });
        const app = fakeApp();
        await service.watch(app, root);
        await until(() => app.events.some(event => event.warning !== undefined));
        expect(app.events.find(event => event.warning)?.warning).toContain('fs.inotify.max_user_watches');

        // The explorer opens src/deep. The poll then finds a new file in it.
        service.listed(root, 'src/deep');
        await sleep(150);
        await fs.writeFile(path.join(root, 'src', 'deep', 'c.txt'), 'c');
        await until(() => app.events.some(event => event.directories.includes('src/deep')));

        // The poll also checks an open folder in node_modules, which never gets a watch.
        service.listed(root, 'node_modules/pkg');
        await sleep(150);
        await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), '');
        await until(() => app.events.some(event => event.directories.includes('node_modules/pkg')));

        // A second app of the same root gets the warning too.
        const second = fakeApp();
        await service.watch(second, root);
        expect(second.events.some(event => event.warning?.includes('max_user_watches'))).toBe(true);
    });

    it('stops the watches of an app when its connection closes, and refuses a root that is not a folder', async () => {
        service = new FileWatchService({ debounceMs: 20 });
        const app = fakeApp();
        const other = fakeApp();
        await service.watch(app, root);
        await service.watch(other, root);
        app.close();
        await writeUntil(path.join(root, 'src', 'x.txt'), () => other.events.length > 0);
        expect(app.events).toEqual([]);

        // The last unwatch stops the watch of the root.
        service.unwatch(other, root);
        const seen = other.events.length;
        await fs.writeFile(path.join(root, 'src', 'y.txt'), 'y');
        await sleep(200);
        expect(other.events.length).toBe(seen);

        await expect(service.watch(fakeApp(), 'relative/path')).rejects.toThrow('absolute path');
        await expect(service.watch(fakeApp(), path.join(root, 'missing'))).rejects.toThrow('is not a folder');
    });
});
