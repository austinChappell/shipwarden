import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostRepoRefs } from '../hosts/host-repo-refs';
import { helperGitHub, originRepo } from './helper-github';

const REPO = 'sw-ssh://build-1/home/me/src/api';
const WORKTREE = 'sw-ssh://build-1/home/me/wt/fix';
const SAVED = { owner: 'me', name: 'api' };
const PR = 'https://github.com/me/api/pull/7';

function setup(check: HostRepoRefs['check']) {
    const github = {
        repoFor: vi.fn(async () => ({ owner: 'me', name: 'local' })),
        branchSummaries: vi.fn(async () => ({})),
        checks: vi.fn(async () => []),
        saveJobLog: vi.fn(async () => '/logs/1.log'),
        jobLog: vi.fn(async () => 'log')
    };
    const checked = vi.fn(check);
    return { github, checked, api: helperGitHub(github, () => ({ check: checked })) };
}

describe('helperGitHub', () => {
    it('reads nothing when the remote of a host is not the saved repository', async () => {
        const { github, api } = setup(() => Promise.reject(new Error('The "origin" remote is different.')));
        await expect(api.checkHostRepo(WORKTREE, REPO)).rejects.toThrow('origin');
        await expect(api.checks(WORKTREE, REPO, 'abc', PR)).rejects.toThrow('origin');
        await expect(api.jobLog(WORKTREE, REPO, 1, PR)).rejects.toThrow('origin');
        expect(github.checks).not.toHaveBeenCalled();
        expect(github.jobLog).not.toHaveBeenCalled();
    });

    it('uses the saved repository for a host, and checks it with the project repository', async () => {
        const { github, checked, api } = setup(async () => SAVED);
        await api.checkHostRepo(WORKTREE, REPO, PR);
        await api.checks(WORKTREE, REPO, 'abc', PR);
        expect(checked.mock.calls).toEqual([
            [WORKTREE, REPO, PR],
            [WORKTREE, REPO, PR]
        ]);
        expect(github.checks).toHaveBeenCalledWith(SAVED, 'abc');
    });

    it('reads the checks and the log of a fork from the repository of the pull request', async () => {
        const { github, api } = setup(async () => SAVED);
        const url = 'https://github.com/org/api/pull/7';
        await api.checks(WORKTREE, REPO, 'abc', url);
        await api.jobLog(WORKTREE, REPO, 1, url);
        expect(github.checks).toHaveBeenCalledWith({ owner: 'org', name: 'api' }, 'abc');
        expect(github.jobLog).toHaveBeenCalledWith({ owner: 'org', name: 'api' }, 1);
    });

    it('uses the remote of a worktree on this Mac', async () => {
        const { github, api } = setup(async () => null);
        await api.checks('/wt', '/repo', 'abc', PR);
        expect(github.checks).toHaveBeenCalledWith({ owner: 'me', name: 'local' }, 'abc');
    });
});

describe('originRepo', () => {
    let folder: string;
    beforeEach(async () => {
        folder = await mkdtemp(join(tmpdir(), 'helper-github-'));
    });
    afterEach(() => rm(folder, { recursive: true, force: true }));

    /** The check of the helper. "org/api" is the parent of the fork "me/api". */
    function checkOf(remote: { url: string }) {
        return new HostRepoRefs({
            file: join(folder, 'refs.json'),
            read: originRepo(async () => remote.url),
            forget: () => undefined,
            worktrees: async () => [],
            parentOf: async repo => (repo.owner === 'me' ? { owner: 'org', name: 'api' } : null)
        });
    }

    it('accepts a saved fork, and a pull request to its parent', async () => {
        const refs = checkOf({ url: 'git@github.com:me/api.git' });
        await refs.record(REPO, { repo: SAVED });
        await expect(refs.check(WORKTREE, REPO, 'https://github.com/org/api/pull/7')).resolves.toEqual(SAVED);
    });

    it('refuses a remote that changed to a fork of the saved repository, without a cache', async () => {
        const remote = { url: 'git@github.com:org/api.git' };
        const refs = checkOf(remote);
        await refs.record(REPO, { repo: { owner: 'org', name: 'api' } });
        await expect(refs.check(WORKTREE, REPO)).resolves.toEqual({ owner: 'org', name: 'api' });
        remote.url = 'git@github.com:me/api.git';
        await expect(refs.check(WORKTREE, REPO)).rejects.toThrow('The "origin" remote of this worktree is me/api');
    });

    it('rejects when the host does not answer', async () => {
        const read = originRepo(() => Promise.reject(new Error('The link closed.')));
        await expect(read(WORKTREE)).rejects.toThrow('The link closed.');
    });
});
