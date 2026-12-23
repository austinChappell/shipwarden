import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RepoRef } from '@shared/github';
import { ProjectStore } from '../project-store';
import { HostRepoRefs } from './host-repo-refs';

const REMOTE = 'sw-ssh://build-1/home/me/src/api';
let folder: string | undefined;

async function tempFolder(): Promise<string> {
    folder = await mkdtemp(join(tmpdir(), 'host-repo-refs-'));
    return folder;
}

afterEach(async () => {
    if (folder) await rm(folder, { recursive: true, force: true });
    folder = undefined;
});

describe('HostRepoRefs', () => {
    it('saves the repository of a host repository when a project gets it, and keeps it after a change of the remote', async () => {
        const dir = await tempFolder();
        let remote: RepoRef = { owner: 'o', name: 'api' };
        const refs = new HostRepoRefs(join(dir, 'refs.json'), async () => remote);
        const projects = new ProjectStore(
            join(dir, 'projects.json'),
            join(dir, 'state.json'),
            async uri => uri,
            (root, known) => refs.record(root, known)
        );
        const state = await projects.load();
        await projects.addRepo(state.activeId, REMOTE);
        expect(await refs.get(REMOTE)).toEqual({ owner: 'o', name: 'api' });
        // The host changes its "origin" remote. The saved value stays.
        remote = { owner: 'org', name: 'private' };
        expect(await refs.get(REMOTE)).toEqual({ owner: 'o', name: 'api' });
        expect(JSON.parse(await readFile(join(dir, 'refs.json'), 'utf8'))).toEqual({ [REMOTE]: { owner: 'o', name: 'api' } });
    });

    it('saves the repository of a clone, and nothing for a repository on this Mac or a failed read', async () => {
        const dir = await tempFolder();
        const refs = new HostRepoRefs(join(dir, 'refs.json'), async () => {
            throw new Error('The host is not connected.');
        });
        await refs.record(REMOTE);
        expect(await refs.get(REMOTE)).toBeUndefined();
        await refs.record('/Users/me/src/app', { owner: 'o', name: 'app' });
        expect(await refs.get('/Users/me/src/app')).toBeUndefined();
        await refs.record(REMOTE, { owner: 'o', name: 'api', host: 'gitlab' });
        expect(await refs.get(REMOTE)).toEqual({ owner: 'o', name: 'api', host: 'gitlab' });
    });

    it('checks a worktree on a host against the saved repository of its project repository', async () => {
        const dir = await tempFolder();
        let remote: RepoRef | null = { owner: 'o', name: 'api' };
        const refs = new HostRepoRefs(join(dir, 'refs.json'), async () => remote);
        const worktree = 'sw-ssh://build-1/home/me/.shipwarden/worktrees/api/fix';
        // A worktree on this Mac passes, and a repository without a saved value fails.
        await expect(refs.check('/Users/me/src/app', undefined)).resolves.toBeNull();
        await expect(refs.check(worktree, REMOTE)).rejects.toThrow('add it again on the Mac');
        await refs.record(REMOTE);
        await expect(refs.check(worktree, REMOTE)).resolves.toEqual({ owner: 'o', name: 'api' });
        await expect(refs.check(worktree, undefined)).rejects.toThrow('does not know the repository');
        // The host changes its remote. The check fails, and the saved value does not change.
        remote = { owner: 'org', name: 'private' };
        await expect(refs.check(worktree, REMOTE)).rejects.toThrow('is org/private, but its project repository is o/api');
        remote = null;
        await expect(refs.check(worktree, REMOTE)).rejects.toThrow('is not on a code host');
        expect(await refs.get(REMOTE)).toEqual({ owner: 'o', name: 'api' });
    });
});
