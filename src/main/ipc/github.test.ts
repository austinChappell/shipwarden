import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IpcChannels } from '@shared/api';
import type { Services } from '../services';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
    ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler), on: () => undefined },
    shell: {}
}));

const { registerGitHubIpc } = await import('./github');

const WORKTREE = 'sw-ssh://build-1/home/me/api-fix';

describe('a review from the window', () => {
    const submitReview = vi.fn(async () => undefined);
    const checkTarget = vi.fn(async (_target: unknown) => undefined);

    beforeEach(() => {
        vi.clearAllMocks();
        registerGitHubIpc({
            reviewProviders: { for: async () => ({ submitReview }) },
            hostRepoRefs: { checkTarget },
            projectWorktrees: { repoOf: async () => undefined }
        } as unknown as Services);
    });

    const review = () => handlers.get(IpcChannels.githubSubmitReview)!({}, WORKTREE, 7, 'abc', 'APPROVE', '', []);

    it('checks the saved repository of a worktree on an SSH host first', async () => {
        await review();
        expect(checkTarget.mock.calls[0][0]).toBe(WORKTREE);
        expect(submitReview).toHaveBeenCalledExactlyOnceWith(WORKTREE, 7, 'abc', 'APPROVE', '', []);
    });

    it('sends no review when the "origin" remote is a different repository', async () => {
        checkTarget.mockRejectedValueOnce(new Error('The "origin" remote of this worktree is org/private.'));
        await expect(review()).rejects.toThrow('org/private');
        expect(submitReview).not.toHaveBeenCalled();
    });
});

describe('the other writes from the window', () => {
    it.each([
        IpcChannels.githubReply,
        IpcChannels.githubSetReaction,
        IpcChannels.githubSetThreadResolved,
        IpcChannels.githubSetFileViewed,
        IpcChannels.githubRerunJob,
        IpcChannels.githubRerunFailedJobs,
        IpcChannels.githubRerunRun,
        IpcChannels.githubCancelRun,
        IpcChannels.githubDispatchWorkflow
    ])('%s stops before it selects the provider when the repository is different', async channel => {
        const provider = vi.fn();
        const checkTarget = vi.fn().mockRejectedValue(new Error('The "origin" remote of this worktree is org/private.'));
        registerGitHubIpc({
            reviewProviders: { for: provider },
            hostRepoRefs: { checkTarget },
            projectWorktrees: { repoOf: async () => undefined }
        } as unknown as Services);
        await expect(handlers.get(channel)!({}, WORKTREE, 7, 'x', 'y', true)).rejects.toThrow('org/private');
        expect(provider).not.toHaveBeenCalled();
    });
});
