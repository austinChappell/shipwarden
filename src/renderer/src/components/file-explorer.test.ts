// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileEntry, FilesChangedEvent } from '@shared/files';
import type { HostConnectionState } from '@shared/hosts';

const file = (path: string, isDirectory = false): FileEntry => ({ name: path.slice(path.lastIndexOf('/') + 1), path, isDirectory, ignored: false });

/** The folders on the host. */
let folders: Record<string, FileEntry[]> = {};
const listeners = new Set<(event: FilesChangedEvent) => void>();
const files = {
    listDirectory: vi.fn(async (_root: string, directory: string) => {
        if (!folders[directory]) throw new Error('ENOENT');
        return folders[directory];
    }),
    listFiles: vi.fn(async () => ['README.md', 'src/a.ts']),
    searchContents: vi.fn(),
    watch: vi.fn(),
    unwatch: vi.fn(),
    onChanged: (listener: (event: FilesChangedEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
    }
};
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
// jsdom has no scrollIntoView. A click on a row scrolls to the row.
Element.prototype.scrollIntoView = () => undefined;
(window as unknown as { shipwarden: unknown }).shipwarden = { files, hosts: { list: async () => [] }, editors: { list: async () => ({ editors: [] }) } };

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClientProvider } = await import('@tanstack/react-query');
const { queryClient } = await import('../query-client');
const { hostListKey } = await import('../hosts/host-queries');
const { applyWatchWarning } = await import('../files/file-queries');
const { FileExplorer } = await import('./FileExplorer');

const ROOT = 'sw-ssh://box/srv/app';
const connect = (connection: HostConnectionState) =>
    queryClient.setQueryData(hostListKey, [{ config: { id: 'box', alias: 'box', displayName: 'Box', settings: {} }, connection }]);
/** Sends a warning event. The query cache tells the component in the next task. */
const warn = (event: FilesChangedEvent) =>
    act(async () => {
        applyWatchWarning(event);
        await new Promise(resolve => setTimeout(resolve, 5));
    });
const send = (event: FilesChangedEvent) => act(async () => listeners.forEach(listener => listener(event)));

describe('FileExplorer for a worktree on an SSH host', () => {
    let container: HTMLDivElement;
    let root: ReturnType<typeof createRoot>;
    const render = (offline?: { title: string }) =>
        act(async () =>
            root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(FileExplorer, { root: ROOT, onOpenFile, offline })))
        );
    const onOpenFile = vi.fn();
    const rows = () => [...container.querySelectorAll('[role=treeitem]')].map(row => row.getAttribute('data-path'));
    const type = (text: string) =>
        act(async () => {
            const input = container.querySelector('input') as HTMLInputElement;
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });

    beforeEach(() => {
        vi.clearAllMocks();
        queryClient.clear();
        connect('connected');
        folders = { '': [file('src', true), file('README.md')], src: [file('src/a.ts')] };
        container = document.body.appendChild(document.createElement('div'));
        root = createRoot(container);
    });
    afterEach(async () => {
        await act(async () => root.unmount());
        container.remove();
    });

    it('loads only the changed folder that shows', async () => {
        await render();
        expect(rows()).toEqual(['src', 'README.md']);
        folders[''] = [file('src', true), file('new.ts'), file('README.md')];
        files.listDirectory.mockClear();
        await send({ root: ROOT, directories: ['', 'src'] });
        expect(rows()).toEqual(['src', 'new.ts', 'README.md']);
        expect(files.listDirectory.mock.calls).toEqual([[ROOT, '']]);
    });

    it('patches the file list of the filter and does not load it again', async () => {
        await render();
        await type('ts');
        expect(container.textContent).toContain('1 match in file names');
        folders.src = [file('src/a.ts'), file('src/b.ts')];
        await send({ root: ROOT, directories: ['src'] });
        expect(container.textContent).toContain('2 matches in file names');
        expect(files.listFiles).toHaveBeenCalledTimes(1);
        // After a reconnect, each folder can have a change, so the list loads again.
        await send({ root: ROOT, directories: [''], full: true });
        expect(files.listFiles).toHaveBeenCalledTimes(2);
    });

    it('keeps the last files while the host is offline, and changes nothing', async () => {
        await render();
        await act(async () => root.unmount());
        connect('offline');
        files.listDirectory.mockClear();
        root = createRoot(container);
        await render({ title: 'Box: Offline' });
        expect(rows()).toEqual(['src', 'README.md']);
        expect(container.textContent).toContain('Box: Offline. These files are from the last connection.');
        expect(container.querySelector<HTMLButtonElement>('[aria-label="New file"]')?.disabled).toBe(true);
        expect(files.listDirectory).not.toHaveBeenCalled();

        connect('connected');
        folders[''] = [file('README.md')];
        await render();
        await send({ root: ROOT, directories: [''], full: true });
        expect(rows()).toEqual(['README.md']);
        expect(container.textContent).not.toContain('Offline');
    });

    it('loads the root and the expanded folders after a reconnect when the cache has no content', async () => {
        connect('offline');
        await render({ title: 'Box: Offline' });
        expect(rows()).toEqual([]);
        connect('connected');
        // The event can come before the render without "offline".
        await send({ root: ROOT, directories: [''], full: true });
        await render();
        expect(rows()).toEqual(['src', 'README.md']);

        connect('offline');
        await render({ title: 'Box: Offline' });
        await act(async () => (container.querySelector('[data-path="src"]') as HTMLElement).click());
        expect(rows()).toEqual(['src', 'README.md']);
        connect('connected');
        await render();
        await send({ root: ROOT, directories: [''], full: true });
        expect(rows()).toEqual(['src', 'src/a.ts', 'README.md']);
    });

    it('shows the error of a folder that exists but cannot load, and closes the folder', async () => {
        await render();
        const click = () => act(async () => (container.querySelector('[data-path="src"]') as HTMLElement).click());
        files.listDirectory.mockRejectedValueOnce(new Error('The path "src" is outside the worktree.'));
        await click();
        expect(container.textContent).toContain('The path "src" is outside the worktree.');
        expect(container.querySelector('[data-path="src"]')?.getAttribute('aria-expanded')).toBe('false');
        await click();
        expect(rows()).toEqual(['src', 'src/a.ts', 'README.md']);
        // A deleted folder gives no error.
        await render();
        delete folders.src;
        await send({ root: ROOT, directories: ['src'] });
        expect(container.textContent).not.toContain('ENOENT');
    });

    it('loads the root with the Refresh button when the tree has no content', async () => {
        connect('offline');
        await render({ title: 'Box: Offline' });
        connect('connected');
        await render();
        expect(rows()).toEqual([]);
        await act(async () => container.querySelector<HTMLButtonElement>('[aria-label^="Refresh"]')?.click());
        expect(rows()).toEqual(['src', 'README.md']);
    });

    it('shows the warning of the file watch until the watch has no problem', async () => {
        await render();
        await warn({ root: ROOT, directories: [], warning: 'The host has no more inotify watches.' });
        expect(container.textContent).toContain('no more inotify watches');
        await warn({ root: ROOT, directories: ['src'] });
        expect(container.textContent).toContain('no more inotify watches');
        await warn({ root: ROOT, directories: [''], full: true, warning: '' });
        expect(container.textContent).not.toContain('no more inotify watches');
    });
});
