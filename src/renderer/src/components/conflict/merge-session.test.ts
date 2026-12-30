import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SaveBase, SaveResult } from '@shared/files';
import { MergeSession, type SessionModel } from './merge-session';

type Listener = Parameters<SessionModel['onDidChangeContent']>[0];

/** A model with the edits, the versions, and the undo of Monaco. Each edit is one undo step, except between two stack stops. */
class FakeModel {
    private version = 1;
    private newest = 1;
    private stop = true;
    private readonly past: { text: string; version: number }[] = [];
    private listeners: Listener[] = [];
    private readonly eol: string;
    constructor(private text: string) {
        this.eol = text.includes('\r\n') ? '\r\n' : '\n';
        this.text = text.replaceAll('\r\n', '\n');
    }
    getAlternativeVersionId = () => this.version;
    getEOL = () => this.eol;
    getLinesContent = () => this.text.split('\n');
    getLineCount = () => this.getLinesContent().length;
    getLineMaxColumn = (line: number) => this.getLinesContent()[line - 1].length + 1;
    onDidChangeContent = (listener: Listener) => {
        this.listeners.push(listener);
        return { dispose: () => undefined };
    };
    pushStackElement = () => {
        this.stop = true;
    };
    dispose = () => undefined;
    private offset = (line: number, column: number) =>
        this.getLinesContent()
            .slice(0, line - 1)
            .reduce((sum, text) => sum + text.length + 1, column - 1);
    pushEditOperations = (_before: unknown, edits: { range: Range; text: string | null }[]) => {
        const [{ range, text }] = edits;
        const from = this.offset(range.startLineNumber, range.startColumn);
        const to = this.offset(range.endLineNumber, range.endColumn);
        if (from === to && !text) return null;
        if (this.stop) this.past.push({ text: this.text, version: this.version });
        this.stop = false;
        this.text = this.text.slice(0, from) + (text ?? '') + this.text.slice(to);
        this.version = ++this.newest;
        this.emit({ changes: [{ range, text: text ?? '', rangeOffset: from }] });
        return null;
    };
    undo(): void {
        const last = this.past.pop()!;
        this.stop = true;
        [this.text, this.version] = [last.text, last.version];
        this.emit({ isUndoing: true, changes: [] });
    }
    private emit(event: object): void {
        for (const listener of this.listeners) listener(event as Parameters<Listener>[0]);
    }
}
interface Range {
    startLineNumber: number;
    startColumn: number;
    endLineNumber: number;
    endColumn: number;
}

const WORKING = 'top\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main\nmiddle\n<<<<<<< HEAD\n=======\nnew\n>>>>>>> main\n';

describe('MergeSession', () => {
    let disk: string;
    const save = vi.fn(async (text: string, base: SaveBase): Promise<SaveResult> => {
        if (!('text' in base) || base.text !== disk) return { status: 'conflict', hash: 'x' };
        disk = text;
        return { status: 'saved', hash: 'y' };
    });
    const start = (working = WORKING) => {
        disk = working;
        let model!: FakeModel;
        const session = new MergeSession({
            working,
            current: 'top\na\nmiddle\n',
            incoming: 'top\nb\nmiddle\nnew\n',
            createModel: text => {
                model = new FakeModel(text);
                return model as unknown as SessionModel;
            },
            save
        });
        return { session, model };
    };
    const type = (model: FakeModel, line: number, column: number, text: string) =>
        model.pushEditOperations([], [{ range: { startLineNumber: line, startColumn: column, endLineNumber: line, endColumn: column }, text }]);
    beforeEach(() => {
        vi.useFakeTimers();
        save.mockClear();
    });
    afterEach(() => vi.useRealTimers());

    it('starts with the open conflicts, and saves nothing without a change', async () => {
        const { session } = start();
        expect(session.left).toBe(2);
        expect(session.text()).toBe(WORKING);
        expect(session.ranges).toEqual({
            current: [
                { start: 2, count: 1 },
                { start: 4, count: 0 }
            ],
            incoming: [
                { start: 2, count: 1 },
                { start: 4, count: 1 }
            ]
        });
        expect(await session.flush()).toBe(true);
        expect(save).not.toHaveBeenCalled();
    });

    it('saves a choice after a short time, and keeps the markers of the open conflicts', async () => {
        const { session } = start();
        session.choose(0, 'both');
        expect(session.saveState).toBe('saving');
        await vi.advanceTimersByTimeAsync(1000);
        expect(session.saveState).toBe('saved');
        expect(disk).toBe('top\na\nb\nmiddle\n<<<<<<< HEAD\n=======\nnew\n>>>>>>> main\n');
        expect(session.matches(disk)).toBe(true);
    });

    it('changes a choice, and opens a conflict again', () => {
        const { session } = start();
        session.choose(0, 'current');
        session.choose(1, 'incoming');
        expect(session.text()).toBe('top\na\nmiddle\nnew\n');
        session.choose(0, 'bothIncomingFirst');
        expect(session.text()).toBe('top\nb\na\nmiddle\nnew\n');
        session.reopen(0);
        session.reopen(1);
        expect(session.text()).toBe(WORKING);
    });

    it('gives the state of the conflicts again with undo', () => {
        const { session, model } = start();
        session.chooseAll('incoming');
        expect(session.left).toBe(0);
        expect(session.text()).toBe('top\nb\nmiddle\nnew\n');
        const { structure } = session;
        model.undo();
        expect(session.left).toBe(2);
        expect(session.text()).toBe(WORKING);
        expect(session.structure).toBeGreaterThan(structure);
    });

    it('follows the edits of the user', () => {
        const { session, model } = start();
        const { structure } = session;
        type(model, 1, 4, '\nadded');
        expect(session.structure).toBe(structure);
        expect(session.text()).toBe(WORKING.replace('top\n', 'top\nadded\n'));
        const line = session.write(0);
        type(model, line, 1, 'by hand');
        expect(session.regions[0].choice).toBe('edited');
        session.choose(1, 'neither');
        expect(session.text()).toBe('top\nadded\nby hand\nmiddle\n');
    });

    it('resolves a conflict in a file without other lines', () => {
        const { session } = start('<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main');
        session.choose(0, 'incoming');
        expect(session.text()).toBe('b\n');
        session.reopen(0);
        expect(session.left).toBe(1);
    });

    it('keeps the line ends and the byte order mark', async () => {
        const { session } = start(`\uFEFF${WORKING.replaceAll('\n', '\r\n')}`);
        session.chooseAll('current');
        expect(await session.flush()).toBe(true);
        expect(disk).toBe('\uFEFFtop\r\na\r\nmiddle\r\n');
    });

    it('does not replace a file that changed on the disk, until the user selects it', async () => {
        const { session } = start();
        disk = 'by an agent\n';
        session.choose(0, 'current');
        expect(await session.flush()).toBe(false);
        expect(session.saveState).toBe('conflict');
        session.choose(1, 'incoming');
        await vi.advanceTimersByTimeAsync(1000);
        expect(disk).toBe('by an agent\n');
        expect(await session.overwrite(disk)).toBe(true);
        expect(disk).toBe('top\na\nmiddle\nnew\n');
    });

    it('keeps the changes when a save fails, and tries again', async () => {
        const { session } = start();
        save.mockRejectedValueOnce(new Error('The host is offline.'));
        session.choose(0, 'current');
        expect(await session.flush()).toBe(false);
        expect(session).toMatchObject({ saveState: 'failed', saveError: 'The host is offline.', busy: true });
        expect(await session.flush()).toBe(true);
    });
});
