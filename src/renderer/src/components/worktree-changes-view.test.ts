// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilesChangedEvent } from '@shared/files';

vi.mock('@pierre/diffs/react', () => ({ MultiFileDiff: () => null, Virtualizer: ({ children }: { children: unknown }) => children }));
const changes = { conflicted: [], staged: [], unstaged: ['src/a.ts', 'src/b.ts', 'lib/c.ts'].map(path => ({ path, kind: 'modified' })) };
vi.mock('../git/git-store', () => ({
    gitChanged: () => undefined,
    onGitChanged: () => () => undefined,
    useGitChanges: () => ({ changes, reload: () => undefined, refreshing: false })
}));
vi.mock('../hosts/host-queries', () => ({ useOfflineHost: () => undefined }));
vi.mock('./ChangesPanel', () => ({ confirmDiscard: vi.fn() }));
vi.mock('./diff-style', () => ({ DIFF_THEME: {} }));
vi.mock('./PullRequestFilesStream', () => ({
    FindBar: () => null,
    findLineElement: () => null,
    readStyle: () => 'unified',
    STYLE_KEY: 'k',
    THEME_CSS: '',
    useColorMode: () => 'dark'
}));

const listeners = new Set<(event: FilesChangedEvent) => void>();
const contents = vi.fn(async (_worktree: string, _path: string) => ({ original: 'a', modified: 'b' }));
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
(window as unknown as { shipwarden: unknown }).shipwarden = {
    git: { contents },
    files: {
        onChanged: (listener: (event: FilesChangedEvent) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }
    }
};
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { WorktreeChangesView } = await import('./WorktreeChangesView');

describe('WorktreeChangesView', () => {
    let root: ReturnType<typeof createRoot>;
    beforeEach(() => {
        contents.mockClear();
        root = createRoot(document.body.appendChild(document.createElement('div')));
    });
    afterEach(() => act(async () => root.unmount()));
    const show = (worktree: string) =>
        act(async () =>
            root.render(createElement(WorktreeChangesView, { worktree, focused: false, onOpenFile: () => undefined, onOpenConflict: () => undefined }))
        );
    const send = async (event: FilesChangedEvent) => {
        contents.mockClear();
        await act(async () => {
            listeners.forEach(listener => listener(event));
            await new Promise(resolve => setTimeout(resolve, 300));
        });
        return contents.mock.calls.map(call => call[1]);
    };

    it('loads only the files in the changed folders of a remote worktree', async () => {
        const worktree = 'sw-ssh://box/srv/app';
        await show(worktree);
        expect(contents).toHaveBeenCalledTimes(3);
        expect(await send({ root: worktree, directories: ['src', 'other'] })).toEqual(['src/a.ts', 'src/b.ts']);
        expect(await send({ root: worktree, directories: ['other'] })).toEqual([]);
        expect(await send({ root: worktree, directories: [], warning: 'x' })).toEqual([]);
        expect(await send({ root: worktree, directories: [''], full: true })).toHaveLength(3);
    });

    it('loads all files of a local worktree, as before', async () => {
        await show('/r/app');
        expect(await send({ root: '/r/app', directories: ['other'] })).toHaveLength(3);
    });
});
