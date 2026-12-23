import { appendFile, mkdir, mkdtemp, open, realpath, rm, utimes, writeFile } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TranscriptWatcher } from './transcript-watcher';

/** Waits until the check is true, or fails after the timeout. */
async function until(check: () => boolean, timeout = 3000): Promise<void> {
    const end = Date.now() + timeout;
    while (!check()) {
        if (Date.now() > end) throw new Error('Timed out');
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

/**
 * Writes to the file until the check is true, or fails after the timeout. On macOS, `fs.watch` starts its stream a
 * short time after the call. A write in that time gives no event. A busy CI machine makes that time longer.
 */
async function writeUntil(write: () => Promise<void>, check: () => boolean, timeout = 3000): Promise<void> {
    const end = Date.now() + timeout;
    while (!check()) {
        if (Date.now() > end) throw new Error('Timed out');
        await write();
        await until(check, 200).catch(() => undefined);
    }
}

describe('TranscriptWatcher', () => {
    let root: string;
    let watcher: TranscriptWatcher;
    let changes: string[];

    beforeEach(async () => {
        root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'transcript-watch-')));
        changes = [];
        watcher = new TranscriptWatcher(file => changes.push(file), [root]);
    });

    afterEach(async () => {
        watcher.dispose();
        await rm(root, { recursive: true, force: true });
    });

    it('refuses a file outside the Claude Code data folders', () => {
        expect(() => watcher.start(path.join(os.tmpdir(), 'x.jsonl'))).toThrow('agent data folder');
    });

    it('reports a change of the file, also when the file is made after the start', async () => {
        const file = path.join(root, 'session.jsonl');
        watcher.start(file);
        await writeUntil(
            () => appendFile(file, '{"a":1}\n'),
            () => changes.length > 0
        );
        expect(changes.every(item => item === file)).toBe(true);
        changes.length = 0;
        await appendFile(file, '{"b":2}\n');
        await until(() => changes.length > 0);
    });

    it('reports a change of the file, also when the folder of the file is made after the start', async () => {
        const folder = path.join(root, 'new-project');
        const file = path.join(folder, 'session.jsonl');
        watcher.start(file);
        // The watch of the parent folder can miss the first `mkdir`. A second `mkdir` gives no event, and the parent
        // watch gives no event for a write in the new folder. Thus each try also changes the times of the folder.
        await writeUntil(
            async () => {
                await mkdir(folder, { recursive: true });
                await appendFile(file, '{"a":1}\n');
                const now = new Date();
                await utimes(folder, now, now);
            },
            () => changes.length > 0
        );
        expect(changes.every(item => item === file)).toBe(true);
        changes.length = 0;
        // The new watch of the folder can also miss the first write.
        await writeUntil(
            () => appendFile(file, '{"b":2}\n'),
            () => changes.length > 0
        );
        expect(changes.every(item => item === file)).toBe(true);
    });

    it('reports each write to a file that stays open', async () => {
        // Codex keeps its session file open. On macOS, a folder watch reports such a write only when the file closes.
        const folder = path.join(root, '21');
        const file = path.join(folder, 'rollout.jsonl');
        watcher.start(file);
        await mkdir(folder);
        const handle = await open(file, 'a');
        try {
            // The parent watch can miss the `mkdir`, and the folder watch can miss the new file. Then no watch is on the
            // file, and a write to the open file gives no event. Thus each try also changes the times of the folder and
            // of the file, so the watches get an event and start the watch of the file.
            await writeUntil(
                async () => {
                    await handle.write('{"a":1}\n');
                    const now = new Date();
                    await utimes(folder, now, now);
                    await utimes(file, now, now);
                },
                () => changes.length > 0
            );
            for (let index = 0; index < 3; index++) {
                changes.length = 0;
                await handle.write(`{"b":${index}}\n`);
                await until(() => changes.length > 0);
            }
            expect(changes.every(item => item === file)).toBe(true);
        } finally {
            await handle.close();
        }
    });

    it('refuses a file when its folder and the parent folder are missing', () => {
        expect(() => watcher.start(path.join(root, 'a', 'b', 'session.jsonl'))).toThrow();
        // A failed start keeps no watch, so a new start tries again.
        expect(() => watcher.start(path.join(root, 'a', 'b', 'session.jsonl'))).toThrow();
    });

    it('does not report other files in the folder', async () => {
        watcher.start(path.join(root, 'session.jsonl'));
        await writeFile(path.join(root, 'other.jsonl'), '{}\n');
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(changes).toEqual([]);
    });

    it('stops after the last user', async () => {
        const file = path.join(root, 'session.jsonl');
        watcher.start(file);
        watcher.start(file);
        watcher.stop(file);
        await writeUntil(
            () => appendFile(file, '{}\n'),
            () => changes.length > 0
        );
        watcher.stop(file);
        changes.length = 0;
        await appendFile(file, '{}\n');
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(changes).toEqual([]);
    });
});
