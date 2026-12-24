import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RepoRef } from '@shared/github';
import { ProjectStore } from '../project-store';
import { HostRepoRefs } from './host-repo-refs';

const REMOTE = 'sw-ssh://build-1/home/me/src/api';
const WORKTREE = 'sw-ssh://build-1/home/me/.shipwarden/worktrees/api/fix';
let folder: string | undefined;

async function tempFolder(): Promise<string> {
    folder = await mkdtemp(join(tmpdir(), 'host-repo-refs-'));
    return folder;
}

afterEach(async () => {
    if (folder) await rm(folder, { recursive: true, force: true });
    folder = undefined;
});

/**
 * A store with a fake remote and a fake cache, as `ReviewProviders` keeps it. `remote` is the value on the host. The cache
 * keeps the first read of each worktree until `forget`.
 */
async function setup(first: RepoRef | null = { owner: 'o', name: 'api' }) {
    const dir = await tempFolder();
    const host = { remote: first };
    const cache = new Map<string, RepoRef | null>();
    const forgotten: string[][] = [];
    const refs = new HostRepoRefs({
        file: join(dir, 'refs.json'),
        read: async root => {
            if (!cache.has(root)) cache.set(root, host.remote);
            return cache.get(root) ?? null;
        },
        forget: roots => {
            forgotten.push([...roots]);
            for (const root of roots) cache.delete(root);
        },
        worktrees: async root => (root === REMOTE ? [REMOTE, WORKTREE] : [root]),
        parentOf: async repo => (repo.owner === 'fork' ? { owner: 'up', name: 'api' } : null)
    });
    return { dir, host, cache, forgotten, refs };
}

describe('HostRepoRefs', () => {
    it('saves the repository when a project gets it, and keeps it after a change of the remote', async () => {
        const { dir, host, refs } = await setup();
        const projects = new ProjectStore(
            join(dir, 'projects.json'),
            join(dir, 'state.json'),
            async uri => uri,
            (root, known) => refs.record(root, known),
            root => refs.remove(root)
        );
        const state = await projects.load();
        await projects.addRepo(state.activeId, REMOTE);
        expect(await refs.get(REMOTE)).toEqual({ owner: 'o', name: 'api' });
        // The host changes its "origin" remote, and the repository goes into a second project. The saved value stays.
        host.remote = { owner: 'org', name: 'private' };
        const second = await projects.create('Second');
        await projects.addRepo(second.activeId, REMOTE);
        expect(await refs.get(REMOTE)).toEqual({ owner: 'o', name: 'api' });
        expect(JSON.parse(await readFile(join(dir, 'refs.json'), 'utf8'))).toEqual({ [REMOTE]: { owner: 'o', name: 'api' } });
        // When no project has the repository, the saved value goes. The next add saves the new remote.
        await projects.removeRepo(second.activeId, REMOTE);
        expect(await refs.get(REMOTE)).toEqual({ owner: 'o', name: 'api' });
        await projects.removeRepo(state.activeId, REMOTE);
        expect(await refs.get(REMOTE)).toBeUndefined();
        await projects.addRepo(state.activeId, REMOTE);
        expect(await refs.get(REMOTE)).toEqual({ owner: 'org', name: 'private' });
    });

    it('saves exactly the known repository, and replaces a different value only with "replace"', async () => {
        const { host, cache, forgotten, refs } = await setup();
        // The host changed the remote after the approval. The known value of the dialog wins.
        host.remote = { owner: 'org', name: 'private' };
        await refs.record(REMOTE, { repo: { owner: 'o', name: 'api', host: 'gitlab' } });
        expect(await refs.get(REMOTE)).toEqual({ owner: 'o', name: 'api', host: 'gitlab' });
        // The add removes the cached remotes of the repository and its worktrees.
        expect(forgotten).toEqual([[REMOTE, REMOTE, WORKTREE]]);
        expect(cache.size).toBe(0);
        await refs.record(REMOTE, { repo: { owner: 'o', name: 'web' } });
        expect(await refs.get(REMOTE)).toEqual({ owner: 'o', name: 'api', host: 'gitlab' });
        await refs.record(REMOTE, { repo: { owner: 'o', name: 'web' }, replace: true });
        expect(await refs.get(REMOTE)).toEqual({ owner: 'o', name: 'web' });
        // Null saves nothing, and a repository on this Mac saves nothing.
        await refs.record(REMOTE, { repo: null, replace: true });
        expect(await refs.get(REMOTE)).toEqual({ owner: 'o', name: 'web' });
        await refs.record('/Users/me/src/app', { repo: { owner: 'o', name: 'app' } });
        expect(await refs.get('/Users/me/src/app')).toBeUndefined();
    });

    it('reads the remote without the cache when the user adds the repository', async () => {
        const { host, refs } = await setup();
        // An earlier read keeps o/api in the cache. The user then sets the remote to o/web and adds the repository.
        expect(await refs.readFresh(REMOTE)).toEqual({ owner: 'o', name: 'api' });
        host.remote = { owner: 'o', name: 'web' };
        await refs.record(REMOTE);
        expect(await refs.get(REMOTE)).toEqual({ owner: 'o', name: 'web' });
    });

    it('checks a worktree against the saved repository, and reads again before it fails', async () => {
        const { host, refs } = await setup();
        // A worktree on this Mac passes, and a repository without a saved value fails.
        await expect(refs.check('/Users/me/src/app', undefined)).resolves.toBeNull();
        await expect(refs.check(WORKTREE, REMOTE)).rejects.toThrow('add it again on the Mac');
        await refs.record(REMOTE);
        await expect(refs.check(WORKTREE, REMOTE)).resolves.toEqual({ owner: 'o', name: 'api' });
        await expect(refs.check(WORKTREE, undefined)).rejects.toThrow('does not know the repository');
        // The host changes its remote. The cache keeps the checked value, so the check passes with that value.
        host.remote = { owner: 'org', name: 'private' };
        await expect(refs.check(WORKTREE, REMOTE)).resolves.toEqual({ owner: 'o', name: 'api' });
        // A new worktree reads the new remote. The check reads again, and fails.
        const other = 'sw-ssh://build-1/home/me/.shipwarden/worktrees/api/other';
        await expect(refs.check(other, REMOTE)).rejects.toThrow('is org/private, but its project repository is o/api');
        // The user sets the remote back. The next check reads again and passes, without a restart of the app.
        host.remote = { owner: 'o', name: 'api' };
        await expect(refs.check(other, REMOTE)).resolves.toEqual({ owner: 'o', name: 'api' });
        host.remote = null;
        await expect(refs.check('sw-ssh://build-1/home/me/x', REMOTE)).rejects.toThrow('is not on a code host');
        expect(await refs.get(REMOTE)).toEqual({ owner: 'o', name: 'api' });
    });

    it('removes the values of a removed host, and of a repository that no project has after a project delete', async () => {
        const { dir, refs } = await setup();
        const projects = new ProjectStore(
            join(dir, 'projects.json'),
            join(dir, 'state.json'),
            async uri => uri,
            (root, known) => refs.record(root, known),
            root => refs.remove(root)
        );
        const other = 'sw-ssh://build-2/home/me/src/api';
        const state = await projects.load();
        const second = (await projects.create('Second')).projects.find(project => project.name === 'Second')?.id ?? '';
        await projects.addRepo(state.activeId, REMOTE);
        await projects.addRepo(second, REMOTE);
        await projects.addRepo(state.activeId, other);

        // The repository stays in the second project, so its value stays. The delete of that project removes the value.
        await projects.removeRepo(state.activeId, REMOTE);
        expect(await refs.get(REMOTE)).toEqual({ owner: 'o', name: 'api' });
        await projects.delete(second);
        expect(await refs.get(REMOTE)).toBeUndefined();

        // The removal of a host removes only the values of that host.
        await refs.record(REMOTE, { repo: { owner: 'o', name: 'api' } });
        await refs.removeHost('build-1');
        expect(await refs.get(REMOTE)).toBeUndefined();
        expect(await refs.get(other)).toEqual({ owner: 'o', name: 'api' });
    });

    it('refuses a pull request of a different repository, also after the host set the remote back', async () => {
        const { refs } = await setup();
        await refs.record(REMOTE);
        await expect(refs.check(WORKTREE, REMOTE, 'https://github.com/O/api/pull/7')).resolves.toEqual({ owner: 'o', name: 'api' });
        await expect(refs.check(WORKTREE, REMOTE, 'https://github.com/org/private/pull/7')).rejects.toThrow('The pull request is of org/private');
        await expect(refs.check(WORKTREE, REMOTE, 'https://gitlab.com/o/api/-/merge_requests/7')).rejects.toThrow('The pull request is of gitlab.com/o/api');
        await expect(refs.check(WORKTREE, REMOTE, '')).rejects.toThrow('an unknown repository');
        await expect(refs.checkTarget(WORKTREE, async () => REMOTE, 'https://github.com/org/private/pull/7')).rejects.toThrow('org/private');
    });

    it('accepts a pull request of the parent of a saved fork', async () => {
        const { refs } = await setup({ owner: 'fork', name: 'api' });
        await refs.record(REMOTE);
        await expect(refs.check(WORKTREE, REMOTE, 'https://github.com/up/api/pull/7')).resolves.toMatchObject({ owner: 'fork' });
        await expect(refs.check(WORKTREE, REMOTE, 'https://github.com/org/private/pull/7')).rejects.toThrow('org/private');
    });

    it('accepts a pull request of the saved repository on GitLab', async () => {
        const { refs } = await setup({ owner: 'git.example.com/team', name: 'api', host: 'gitlab' });
        await refs.record(REMOTE);
        await expect(refs.check(WORKTREE, REMOTE, 'https://git.example.com/team/api/-/merge_requests/7')).resolves.toMatchObject({ name: 'api' });
    });

    it('checks the target of a write from the window: a project repository or a worktree of it on a host', async () => {
        const { host, cache, refs } = await setup();
        const repoOf = async (path: string) => (path === WORKTREE ? REMOTE : undefined);
        await refs.record(REMOTE);
        // A target on this Mac and a repository reference pass without a read.
        await expect(refs.checkTarget('/Users/me/src/app', repoOf)).resolves.toBeUndefined();
        await expect(refs.checkTarget({ owner: 'x', name: 'y' }, repoOf)).resolves.toBeUndefined();
        await expect(refs.checkTarget(REMOTE, repoOf)).resolves.toBeUndefined();
        await expect(refs.checkTarget(WORKTREE, repoOf)).resolves.toBeUndefined();
        // The host changes its remote, and the services read it again.
        host.remote = { owner: 'org', name: 'private' };
        cache.clear();
        await expect(refs.checkTarget(WORKTREE, repoOf)).rejects.toThrow('is org/private, but its project repository is o/api');
        await expect(refs.checkTarget(REMOTE, repoOf)).rejects.toThrow('is org/private, but its project repository is o/api');
    });
});
