import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilesChangedEvent, SaveBase, SaveResult } from '@shared/files';
import type { HostConnectionState } from '@shared/hosts';

/** A small model with the parts of the Monaco model that the store uses. */
class FakeModel {
    private version = 1;
    private listeners: (() => void)[] = [];
    private disposed = false;
    constructor(private text: string) {}
    getValue = () => this.text;
    getAlternativeVersionId = () => this.version;
    getFullModelRange = () => ({});
    isDisposed = () => this.disposed;
    onDidChangeContent = (listener: () => void) => void this.listeners.push(listener);
    pushEditOperations = (_before: unknown, edits: { text: string }[]) => this.type(edits[0].text);
    dispose = () => {
        this.disposed = true;
    };
    type(text: string): void {
        this.text = text;
        this.version++;
        this.listeners.forEach(listener => listener());
    }
}

vi.mock('./monaco', () => ({
    monaco: {
        Uri: {
            file: (path: string) => ({ scheme: 'file', path }),
            from: (parts: unknown) => parts
        },
        editor: { getModel: () => null, createModel: (text: string) => new FakeModel(text) }
    }
}));

/** The files on the host, by path. `save` compares texts, as the host compares hashes. The hash of a text is the text. */
const disk = new Map<string, string>();
let changed: (event: FilesChangedEvent) => void = () => undefined;
const files = {
    read: vi.fn(async (_root: string, path: string) => {
        const text = disk.get(path);
        if (text === undefined) throw new Error('ENOENT');
        return text;
    }),
    write: vi.fn(async (_root: string, path: string, text: string) => void disk.set(path, text)),
    save: vi.fn(async (_root: string, path: string, text: string, base: SaveBase): Promise<SaveResult> => {
        const current = disk.get(path) ?? null;
        if (current !== ('text' in base ? base.text : base.hash)) return { status: 'conflict', hash: current };
        disk.set(path, text);
        return { status: 'saved', hash: text };
    }),
    watch: vi.fn(),
    unwatch: vi.fn(),
    onChanged: (listener: typeof changed) => {
        changed = listener;
        return () => undefined;
    }
};
vi.stubGlobal('window', { shipwarden: { files, hosts: {} } });

const { DocumentStore, modelUri } = await import('./documents');
const { queryClient } = await import('../query-client');
const { hostListKey } = await import('../hosts/host-queries');

const ROOT = 'sw-ssh://Box/srv/app';
const connect = (connection: HostConnectionState) =>
    queryClient.setQueryData(hostListKey, [{ config: { id: 'Box', alias: 'box', displayName: 'Box', settings: {} }, connection }]);
const settle = () => new Promise(resolve => setTimeout(resolve));

describe('DocumentStore for a worktree on an SSH host', () => {
    let store: InstanceType<typeof DocumentStore>;
    let model: FakeModel;
    beforeEach(async () => {
        vi.clearAllMocks();
        disk.clear();
        disk.set('src/a.ts', 'one');
        connect('connected');
        store = new DocumentStore();
        model = (await store.open(ROOT, 'src/a.ts')) as unknown as FakeModel;
    });

    it('gives the model a URI that the language servers of the Mac do not take', () => {
        expect(modelUri(ROOT, 'src/a.ts')).toEqual({ scheme: 'sw-ssh', path: '/Box/srv/app/src/a.ts' });
        expect(modelUri('/r/app', 'a.ts')).toEqual({ scheme: 'file', path: '/r/app/a.ts' });
    });

    it('saves the file again and again without a conflict', async () => {
        model.type('two');
        await store.save(ROOT, 'src/a.ts');
        model.type('three');
        const first = store.save(ROOT, 'src/a.ts');
        model.type('four');
        await Promise.all([first, store.save(ROOT, 'src/a.ts')]);
        expect(disk.get('src/a.ts')).toBe('four');
        expect(store.isDirty(ROOT, 'src/a.ts')).toBe(false);
        expect(store.conflictOf(ROOT, 'src/a.ts')).toBeUndefined();
    });

    it('shows a conflict when the file changed on the host, and overwrites only that file', async () => {
        const listener = vi.fn();
        store.onConflictChange(listener);
        model.type('mine');
        disk.set('src/a.ts', 'agent');
        await store.save(ROOT, 'src/a.ts');
        expect(store.conflictOf(ROOT, 'src/a.ts')).toEqual({ deleted: false });
        expect(listener).toHaveBeenCalledTimes(1);
        expect([disk.get('src/a.ts'), store.isDirty(ROOT, 'src/a.ts')]).toEqual(['agent', true]);

        // The agent changes the file again before the user selects "Overwrite".
        disk.set('src/a.ts', 'agent 2');
        await store.overwrite(ROOT, 'src/a.ts');
        expect(disk.get('src/a.ts')).toBe('agent 2');
        await store.overwrite(ROOT, 'src/a.ts');
        expect(disk.get('src/a.ts')).toBe('mine');
        expect(store.conflictOf(ROOT, 'src/a.ts')).toBeUndefined();
        expect(store.isDirty(ROOT, 'src/a.ts')).toBe(false);
    });

    it('loads the version of the host in place of the text of the user', async () => {
        model.type('mine');
        disk.set('src/a.ts', 'agent');
        await store.save(ROOT, 'src/a.ts');
        await store.loadFromDisk(ROOT, 'src/a.ts');
        expect(model.getValue()).toBe('agent');
        expect(store.conflictOf(ROOT, 'src/a.ts')).toBeUndefined();
        expect(store.isDirty(ROOT, 'src/a.ts')).toBe(false);
    });

    it('tells that the file is gone', async () => {
        model.type('mine');
        disk.delete('src/a.ts');
        await store.save(ROOT, 'src/a.ts');
        expect(store.conflictOf(ROOT, 'src/a.ts')).toEqual({ deleted: true });
        await store.overwrite(ROOT, 'src/a.ts');
        expect(disk.get('src/a.ts')).toBe('mine');
    });

    it('keeps the text and does not save while the host is not connected', async () => {
        connect('offline');
        model.type('mine');
        await expect(store.save(ROOT, 'src/a.ts')).rejects.toThrow('The host "Box" is offline. ShipWarden did not save "src/a.ts".');
        expect(files.save).not.toHaveBeenCalled();
        expect(store.isDirty(ROOT, 'src/a.ts')).toBe(true);
        connect('connected');
        await store.save(ROOT, 'src/a.ts');
        expect(disk.get('src/a.ts')).toBe('mine');
    });

    it('loads the change of an agent, also after a full change, but keeps the text that the user types during the read', async () => {
        disk.set('src/a.ts', 'agent');
        changed({ root: ROOT, directories: ['lib'] });
        await settle();
        expect(model.getValue()).toBe('one');
        changed({ root: ROOT, directories: [''], full: true });
        await settle();
        expect(model.getValue()).toBe('agent');
        model.type('agent and me');
        await store.save(ROOT, 'src/a.ts');
        expect(store.conflictOf(ROOT, 'src/a.ts')).toBeUndefined();

        disk.set('src/a.ts', 'agent 2');
        changed({ root: ROOT, directories: ['src'] });
        model.type('typed');
        await settle();
        expect(model.getValue()).toBe('typed');
    });

    /** Moves the file on the host, then its document, as the Files tab does. */
    const move = async (from: string, to: string) => {
        disk.set(to, disk.get(from) as string);
        disk.delete(from);
        await store.rename(ROOT, from, to);
        return store.get(ROOT, to) as unknown as FakeModel;
    };

    it('keeps the conflict of a renamed file, and overwrites only the file of the conflict', async () => {
        model.type('mine');
        disk.set('src/a.ts', 'agent');
        await store.save(ROOT, 'src/a.ts');
        const next = await move('src/a.ts', 'src/b.ts');
        expect(next.getValue()).toBe('mine');
        expect(model.isDisposed()).toBe(true);
        expect(store.conflictOf(ROOT, 'src/b.ts')).toEqual({ deleted: false });
        await store.save(ROOT, 'src/b.ts');
        expect(disk.get('src/b.ts')).toBe('agent');
        await store.overwrite(ROOT, 'src/b.ts');
        expect([disk.get('src/b.ts'), store.isDirty(ROOT, 'src/b.ts')]).toEqual(['mine', false]);
    });

    it('finds the change of an agent that came before the rename', async () => {
        model.type('mine');
        disk.set('src/a.ts', 'agent');
        await move('src/a.ts', 'src/b.ts');
        await store.save(ROOT, 'src/b.ts');
        expect(store.conflictOf(ROOT, 'src/b.ts')).toEqual({ deleted: false });
        expect(disk.get('src/b.ts')).toBe('agent');
    });

    it('keeps the unsaved text when the link drops after the move', async () => {
        const dirty = vi.fn();
        store.onDirtyChange(dirty);
        model.type('mine');
        files.read.mockClear();
        connect('offline');
        const next = await move('src/a.ts', 'src/b.ts');
        expect([next.getValue(), store.isDirty(ROOT, 'src/b.ts')]).toEqual(['mine', true]);
        expect(files.read).not.toHaveBeenCalled();
        expect(dirty).toHaveBeenLastCalledWith(ROOT, 'src/b.ts', true);
        connect('connected');
        await store.save(ROOT, 'src/b.ts');
        expect([disk.get('src/b.ts'), store.isDirty(ROOT, 'src/b.ts')]).toEqual(['mine', false]);
    });

    it('keeps the text that the user types after a rename during a save', async () => {
        model.type('mine');
        let finish = () => {};
        files.save.mockImplementationOnce(async (_root, path, text) => {
            disk.set(path, text);
            await new Promise<void>(resolve => {
                finish = resolve;
            });
            return { status: 'saved', hash: text };
        });
        const saving = store.save(ROOT, 'src/a.ts');
        await settle();
        const next = await move('src/a.ts', 'src/b.ts');
        next.type('mine 2');
        finish();
        await saving;
        expect(store.isDirty(ROOT, 'src/b.ts')).toBe(true);
        await store.save(ROOT, 'src/b.ts');
        expect([disk.get('src/b.ts'), store.isDirty(ROOT, 'src/b.ts')]).toEqual(['mine 2', false]);
    });

    it('writes a local file without the check, as before', async () => {
        const local = (await store.open('/r/app', 'src/a.ts')) as unknown as FakeModel;
        local.type('mine');
        disk.set('src/a.ts', 'agent');
        await store.save('/r/app', 'src/a.ts');
        expect(disk.get('src/a.ts')).toBe('mine');
        expect(files.save).not.toHaveBeenCalled();
    });
});
