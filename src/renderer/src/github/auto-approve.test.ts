import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingComment, PullRequest } from '@shared/github';

const REPO = { owner: 'acme', name: 'app' };
const PR = {
    number: 1,
    title: 'Add login',
    url: 'https://github.com/acme/app/pull/1',
    state: 'OPEN',
    headRefOid: 'sha1',
    reviews: [],
    reviewRequests: [],
    threads: []
} as unknown as PullRequest;
const PATCH = ['@@ -1,2 +1,2 @@', ' a', '-b', '+c'].join('\n');
const mine: PendingComment = { path: 'x.ts', line: 1, side: 'RIGHT', body: 'Mine.' };
/** The comment with the ID that the store sets. */
const mineInStore = { ...mine, id: expect.any(String) };
const CLEAN = JSON.stringify({ summary: 'No problems.', comments: [] });

let answer: (text: string) => void;
let fail: (error: Error) => void;
let submitReview: ReturnType<typeof vi.fn>;
let pullRequest: ReturnType<typeof vi.fn>;

beforeEach(() => {
    vi.resetModules();
    submitReview = vi.fn(async () => undefined);
    pullRequest = vi.fn(async () => PR);
    const run = () =>
        new Promise((resolve, reject) => {
            answer = text => resolve({ agent: 'Claude Code', answer: text });
            fail = reject;
        });
    vi.stubGlobal('window', {
        shipwarden: {
            github: { files: async () => [{ path: 'x.ts', status: 'modified', patch: PATCH }], pullRequest, submitReview },
            ask: { run, cancel: async () => undefined }
        }
    });
    vi.doMock('./review-strictness', () => ({
        defaultReviewStrictness: async () => 'balanced',
        reviewSwarmSettings: async () => ({ reviewers: [], defaultReviewers: [], rounds: 0 })
    }));
});

afterEach(() => {
    vi.doUnmock('./review-strictness');
    vi.unstubAllGlobals();
});

/** Starts an agent review that waits for `answer`. */
async function start() {
    const { reviewStore } = await import('./review-store');
    const { approveWhenClean, cancelApproveWhenClean } = await import('./auto-approve');
    answer = undefined as never;
    const done = reviewStore.runAgentReview(REPO, PR);
    await vi.waitFor(() => expect(answer).toBeDefined());
    const state = () => reviewStore.get(REPO, 1);
    return { reviewStore, approveWhenClean, cancelApproveWhenClean, done, state };
}

describe('approveWhenClean', () => {
    it('approves after a review without comments, with the parts of the user only', async () => {
        const { reviewStore, approveWhenClean, state } = await start();
        reviewStore.setBody(REPO, 1, 'Looks good.');
        reviewStore.addPending(REPO, 1, mine);
        approveWhenClean(REPO, PR);
        expect(state().autoApprove).toEqual({ status: 'waiting' });
        answer(CLEAN);
        await vi.waitFor(() => expect(state().autoApprove).toEqual({ status: 'approved' }));
        expect(submitReview).toHaveBeenCalledTimes(1);
        expect(submitReview).toHaveBeenCalledWith(REPO, 1, 'sha1', 'APPROVE', 'Looks good.', [mineInStore]);
        expect(state()).toMatchObject({ pending: [], body: 'No problems.' });
    });

    it.each([
        ['a comment', JSON.stringify({ summary: '', comments: [{ path: 'x.ts', line: 2, body: 'Wrong.' }] }), 'has 1 comment'],
        ['a comment outside the diff', JSON.stringify({ summary: '', comments: [{ path: 'y.ts', line: 9, body: 'Wrong.' }] }), 'has 1 comment'],
        ['an answer that is not JSON', 'I found two bugs.', 'cannot read'],
        ['an answer without a comment list', '{"summary":"Two bugs."}', 'cannot read'],
        ['a comment without a text', JSON.stringify({ summary: '', comments: [{ path: 'x.ts', line: 2 }] }), 'cannot read']
    ])('does not approve after %s', async (_name, text, reason) => {
        const { approveWhenClean, state } = await start();
        approveWhenClean(REPO, PR);
        answer(text);
        await vi.waitFor(() => expect(state().autoApprove).toMatchObject({ status: 'held', reason: expect.stringContaining(reason) }));
        expect(submitReview).not.toHaveBeenCalled();
    });

    it('does not approve after a failed review', async () => {
        const { approveWhenClean, state } = await start();
        approveWhenClean(REPO, PR);
        fail(new Error('The agent stopped.'));
        await vi.waitFor(() => expect(state().autoApprove).toMatchObject({ status: 'held' }));
        expect(submitReview).not.toHaveBeenCalled();
    });

    it('does not approve a new commit', async () => {
        const { approveWhenClean, state } = await start();
        approveWhenClean(REPO, PR);
        pullRequest.mockResolvedValue({ ...PR, headRefOid: 'sha2' });
        answer(CLEAN);
        await vi.waitFor(() => expect(state().autoApprove).toEqual({ status: 'held', reason: 'The pull request has new commits.' }));
        expect(submitReview).not.toHaveBeenCalled();
    });

    it('keeps the review of the user when the approval fails', async () => {
        const { reviewStore, approveWhenClean, state } = await start();
        reviewStore.addPending(REPO, 1, mine);
        submitReview.mockRejectedValue(new Error('No access.'));
        approveWhenClean(REPO, PR);
        answer(CLEAN);
        await vi.waitFor(() => expect(state().autoApprove).toEqual({ status: 'held', reason: 'No access.' }));
        expect(state().pending).toEqual([mineInStore]);
    });

    it('does not approve after the user stops the approval or submits a review', async () => {
        for (const stop of ['cancel', 'submit']) {
            const { reviewStore, approveWhenClean, cancelApproveWhenClean, done, state } = await start();
            approveWhenClean(REPO, PR);
            if (stop === 'cancel') cancelApproveWhenClean(REPO, 1);
            else reviewStore.finishReview(REPO, 1);
            answer(CLEAN);
            await done;
            expect(state().agentReview?.status).toBe('done');
            expect(state().autoApprove).toBeUndefined();
        }
        expect(submitReview).not.toHaveBeenCalled();
    });

    it('refuses the author, a different commit, and a pull request without a running review', async () => {
        const { reviewStore, approveWhenClean } = await start();
        expect(() => approveWhenClean(REPO, { ...PR, viewerDidAuthor: true })).toThrow('cannot approve');
        expect(() => approveWhenClean(REPO, { ...PR, headRefOid: 'sha2' })).toThrow('different commit');
        reviewStore.cancelAgentReview(REPO, 1);
        expect(() => approveWhenClean(REPO, PR)).toThrow('No agent review');
    });
});

describe('autoApproveBlocker', () => {
    it('stops the approval when a reviewer or a check round failed', async () => {
        const { autoApproveBlocker } = await import('./auto-approve');
        const done = { status: 'done' as const, agent: 'Claude Code', comments: 0, notes: 0 };
        expect(autoApproveBlocker(done)).toBeUndefined();
        expect(autoApproveBlocker({ ...done, failed: ['Tests: stopped'] })).toContain('failed');
        expect(autoApproveBlocker({ ...done, outdated: 1 })).toContain('1 comment');
    });
});
