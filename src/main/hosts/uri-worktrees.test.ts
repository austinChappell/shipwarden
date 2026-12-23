import { describe, expect, it, vi } from 'vitest';
import type { BranchDetails } from '@shared/branches';
import type { Worktree } from '@shared/worktrees';
import type { LspTransport } from '../lsp/lsp-transport';
import { uriWorktrees } from './uri-worktrees';
import type { HostChanges, HostCheckpoints, HostFiles, HostTerminals, HostWorktrees, WorkspaceHost } from './workspace-host';
import { WorkspaceHostRegistry } from './workspace-hosts';

const worktree = (path: string, isMain = false): Worktree => ({ path, head: 'abc', isMain, isBare: false, locked: false, prunable: false });

function fakeWorktrees(root: string): HostWorktrees {
    return {
        list: vi.fn(async () => [worktree(root, true), worktree(`${root}-fix`)]),
        withDates: vi.fn(async (list: Worktree[]) => list),
        create: vi.fn(async () => worktree(`${root}-new`)),
        remove: vi.fn(async () => undefined),
        uncommittedChanges: vi.fn(async () => ''),
        branchDetails: vi.fn(
            async (): Promise<BranchDetails> => ({
                mainWorktree: root,
                local: [{ name: 'fix', worktree: `${root}-fix` } as never, { name: 'old' } as never],
                remote: []
            })
        )
    } as unknown as HostWorktrees;
}

/** The git groups, the files, and the language servers of a fake host. These tests do not use them. */
const noGit = { changes: {} as HostChanges, checkpoints: {} as HostCheckpoints, files: {} as HostFiles, lsp: {} as LspTransport };

function setup() {
    const local = {
        id: 'local',
        state: 'connected',
        terminals: {} as HostTerminals,
        worktrees: fakeWorktrees('/Users/me/app'),
        ...noGit
    } satisfies WorkspaceHost;
    const remote = {
        id: 'build-1',
        state: 'connected',
        terminals: {} as HostTerminals,
        worktrees: fakeWorktrees('/home/me/api'),
        ...noGit
    } satisfies WorkspaceHost;
    const hosts = new WorkspaceHostRegistry(local, () => [remote]);
    return { local, remote, worktrees: uriWorktrees(hosts) };
}

describe('uriWorktrees', () => {
    it('sends a local path to the local host without a change', async () => {
        const { local, remote, worktrees } = setup();
        expect((await worktrees.list('/Users/me/app')).map(item => item.path)).toEqual(['/Users/me/app', '/Users/me/app-fix']);
        expect(local.worktrees.list).toHaveBeenCalledWith('/Users/me/app');
        expect(remote.worktrees.list).not.toHaveBeenCalled();
    });

    it('sends the path on the host, and gives sw-ssh:// paths in the result', async () => {
        const { remote, worktrees } = setup();
        const list = await worktrees.list('sw-ssh://build-1/home/me/api');
        expect(remote.worktrees.list).toHaveBeenCalledWith('/home/me/api');
        expect(list.map(item => item.path)).toEqual(['sw-ssh://build-1/home/me/api', 'sw-ssh://build-1/home/me/api-fix']);
        expect((await worktrees.withDates(list)).map(item => item.path)).toEqual(list.map(item => item.path));
        expect(remote.worktrees.withDates).toHaveBeenCalledWith([
            expect.objectContaining({ path: '/home/me/api' }),
            expect.objectContaining({ path: '/home/me/api-fix' })
        ]);
    });

    it('changes the paths of create, remove, and branchDetails', async () => {
        const { remote, worktrees } = setup();
        const created = await worktrees.create({ repoPath: 'sw-ssh://build-1/home/me/api', branch: 'new' }, undefined);
        expect(remote.worktrees.create).toHaveBeenCalledWith({ repoPath: '/home/me/api', branch: 'new' }, undefined);
        expect(created.path).toBe('sw-ssh://build-1/home/me/api-new');
        await worktrees.remove('sw-ssh://build-1/home/me/api', 'sw-ssh://build-1/home/me/api-new', true);
        expect(remote.worktrees.remove).toHaveBeenCalledWith('/home/me/api', '/home/me/api-new', true);
        const details = await worktrees.branchDetails('sw-ssh://build-1/home/me/api');
        expect(details.mainWorktree).toBe('sw-ssh://build-1/home/me/api');
        expect(details.local.map(branch => branch.worktree)).toEqual(['sw-ssh://build-1/home/me/api-fix', undefined]);
    });

    it('rejects paths of two hosts in one call, and a host that the app does not have', async () => {
        const { remote, worktrees } = setup();
        await expect(worktrees.remove('sw-ssh://build-1/home/me/api', 'sw-ssh://other/x')).rejects.toThrow('no host with the ID "other"');
        await expect(worktrees.list('sw-ssh://other/x')).rejects.toThrow('no host with the ID "other"');
        expect(remote.worktrees.remove).not.toHaveBeenCalled();
    });
});
