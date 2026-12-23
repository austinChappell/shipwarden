import { describe, expect, it, vi } from 'vitest';
import type { HostRepoRefs } from '../hosts/host-repo-refs';
import { helperGitHub } from './helper-github';

const REPO = 'sw-ssh://build-1/home/me/src/api';
const WORKTREE = 'sw-ssh://build-1/home/me/wt/fix';
const SAVED = { owner: 'me', name: 'api' };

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
        await expect(api.branchSummaries(REPO)).rejects.toThrow('origin');
        await expect(api.checks(WORKTREE, REPO, 'abc')).rejects.toThrow('origin');
        await expect(api.jobLog(WORKTREE, REPO, 1)).rejects.toThrow('origin');
        expect(github.branchSummaries).not.toHaveBeenCalled();
        expect(github.checks).not.toHaveBeenCalled();
        expect(github.jobLog).not.toHaveBeenCalled();
    });

    it('uses the saved repository for a host, and checks it with the project repository', async () => {
        const { github, checked, api } = setup(async () => SAVED);
        await api.branchSummaries(REPO);
        await api.checks(WORKTREE, REPO, 'abc');
        expect(checked.mock.calls).toEqual([
            [REPO, REPO],
            [WORKTREE, REPO]
        ]);
        expect(github.branchSummaries).toHaveBeenCalledWith(REPO);
        expect(github.checks).toHaveBeenCalledWith(SAVED, 'abc');
    });

    it('uses the remote of a worktree on this Mac', async () => {
        const { github, api } = setup(async () => null);
        await api.checks('/wt', '/repo', 'abc');
        expect(github.checks).toHaveBeenCalledWith({ owner: 'me', name: 'local' }, 'abc');
    });
});
