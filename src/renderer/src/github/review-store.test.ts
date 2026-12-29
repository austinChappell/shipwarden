import { describe, expect, it, vi } from 'vitest';
import type { PendingComment, PullRequestFile } from '@shared/github';
import { queryClient } from '../query-client';
import { hasAgentReview, reviewKeys, reviewStore, undoReviewChange, withViewed, withoutAgentReview, type ReviewState } from './review-store';

const REPO = { owner: 'acme', name: 'app' };
const PATCH = ['@@ -1,2 +1,2 @@', ' a', '-b', '+c'].join('\n');
const mine: PendingComment = { path: 'x.ts', line: 1, side: 'RIGHT', body: 'Mine.' };
const agentComment: PendingComment = {
    path: 'x.ts',
    line: 2,
    side: 'RIGHT',
    body: 'Agent.',
    fromAgent: true,
    needsDecision: true,
    fromReview: true,
    lineText: 'c'
};
/** The comment with the ID that the store sets. */
const withAnyId = (comment: PendingComment) => ({ ...comment, id: expect.any(String) });
const review = { summary: 'Agent summary.', comments: [agentComment], unplaced: [] };

describe('withViewed', () => {
    it('changes the viewed flag of the file with the path only', () => {
        const files = [
            { path: 'a.ts', viewed: false },
            { path: 'b.ts', viewed: false }
        ] as PullRequestFile[];
        expect(withViewed(files, 'b.ts', true).map(file => file.viewed)).toEqual([false, true]);
    });
});

describe('reviewKeys', () => {
    it('puts the pull request under the pull request root, so that invalidatePullRequestData reaches it', () => {
        expect(reviewKeys.pullRequest({ owner: 'acme', name: 'app' }, 7)).toEqual(['github', 'pullRequest', 'github:acme/app', 7]);
    });
});

describe('withoutAgentReview', () => {
    it('removes the agent comments, accepted or not, and the agent text', () => {
        const accepted = { ...agentComment, needsDecision: undefined };
        const state = { pending: [mine, agentComment, accepted], body: 'My note.\n\nAgent summary.', agentBody: 'x', agentTexts: ['Agent summary.'] };
        expect(withoutAgentReview(state)).toEqual({ pending: [mine], body: 'My note.', agentBody: undefined, agentTexts: undefined });
    });
});

describe('reviewStore agent review', () => {
    it('replaces the last agent review with a new one', () => {
        reviewStore.addPending(REPO, 1, mine);
        reviewStore.setBody(REPO, 1, 'My note.');
        reviewStore.applyAgentReview(REPO, 1, review, 'claude');
        reviewStore.applyAgentReview(REPO, 1, { ...review, summary: 'Second.' }, 'claude');
        const state = reviewStore.get(REPO, 1);
        expect(state.pending).toEqual([withAnyId(mine), withAnyId(agentComment)]);
        expect(state.body).toBe('My note.\n\nSecond.');
    });

    it('clears the agent comments and the summary', () => {
        reviewStore.addPending(REPO, 2, mine);
        reviewStore.applyAgentReview(REPO, 2, review, 'claude');
        reviewStore.clearAgentReview(REPO, 2);
        const state = reviewStore.get(REPO, 2);
        expect(state.pending).toEqual([withAnyId(mine)]);
        expect(state.body).toBe('');
        expect(state.agentReview).toBeUndefined();
    });

    it('removes an agent comment when new files change its line', () => {
        queryClient.setQueryData(reviewKeys.files(REPO, 3), [{ path: 'x.ts', patch: PATCH }]);
        reviewStore.addPending(REPO, 3, mine);
        reviewStore.applyAgentReview(REPO, 3, review, 'claude');
        expect(reviewStore.get(REPO, 3).pending).toEqual([withAnyId(mine), withAnyId(agentComment)]);
        queryClient.setQueryData(reviewKeys.files(REPO, 3), [{ path: 'x.ts', patch: ['@@ -1,2 +1,2 @@', ' a', '-b', '+d'].join('\n') }]);
        expect(reviewStore.get(REPO, 3).pending).toEqual([withAnyId(mine)]);
    });

    it('accepts an agent comment when the user edits it', () => {
        reviewStore.applyAgentReview(REPO, 4, review, 'claude');
        const [comment] = reviewStore.get(REPO, 4).pending;
        reviewStore.updatePending(REPO, 4, comment, 'Changed.');
        expect(reviewStore.get(REPO, 4).pending).toEqual([withAnyId({ ...agentComment, body: 'Changed.', needsDecision: undefined })]);
    });

    it('removes the agent review, the comments, and the text after the review goes out', () => {
        reviewStore.addPending(REPO, 5, mine);
        reviewStore.applyAgentReview(REPO, 5, review, 'claude');
        reviewStore.finishReview(REPO, 5);
        expect(reviewStore.get(REPO, 5)).toEqual({ pending: [], body: '', agentReview: undefined });
        expect(hasAgentReview(reviewStore.get(REPO, 5))).toBe(false);
    });
});

describe('reviewStore sent comments', () => {
    it('marks only the sent comment, also after another comment goes', () => {
        const second = { ...agentComment, body: 'Second.' };
        reviewStore.applyAgentReview(REPO, 20, { ...review, comments: [agentComment, second] }, 'claude');
        reviewStore.markPendingSent(REPO, 20, reviewStore.get(REPO, 20).pending[0]);
        expect(reviewStore.get(REPO, 20).pending.map(item => !!item.sentToAgent)).toEqual([true, false]);
        reviewStore.removePending(REPO, 20, reviewStore.get(REPO, 20).pending[0]);
        expect(reviewStore.get(REPO, 20).pending.map(item => [item.body, !!item.sentToAgent])).toEqual([['Second.', false]]);
    });

    it('removes the mark when the text changes', () => {
        reviewStore.addPending(REPO, 21, mine);
        reviewStore.markPendingSent(REPO, 21, reviewStore.get(REPO, 21).pending[0]);
        reviewStore.updatePending(REPO, 21, reviewStore.get(REPO, 21).pending[0], 'New.');
        expect(reviewStore.get(REPO, 21).pending[0].sentToAgent).toBeUndefined();
    });

    it('removes a comment that went out with the approval, also when the user sent it to an agent after that', () => {
        reviewStore.addPending(REPO, 22, mine);
        const sent = reviewStore.get(REPO, 22);
        reviewStore.markPendingSent(REPO, 22, sent.pending[0]);
        reviewStore.finishAutoApprove(REPO, 22, sent);
        expect(reviewStore.get(REPO, 22).pending).toEqual([]);
    });
});

describe('reviewStore.withUndo', () => {
    it('does not put the old agent review back after a new agent review', () => {
        reviewStore.applyAgentReview(REPO, 23, review, 'claude');
        const undo = reviewStore.withUndo(REPO, 23, () => reviewStore.clearAgentReview(REPO, 23));
        reviewStore.applyAgentReview(REPO, 23, { ...review, summary: 'New.', comments: [{ ...agentComment, body: 'New comment.' }] }, 'claude');
        undo();
        expect(reviewStore.get(REPO, 23).pending.map(item => item.body)).toEqual(['New comment.']);
        expect(reviewStore.get(REPO, 23).body).toBe('New.');
    });

    it('puts the old text back after a change, without a second comment', () => {
        reviewStore.applyAgentReview(REPO, 24, review, 'claude');
        const undo = reviewStore.withUndo(REPO, 24, () =>
            reviewStore.replaceAgentComment(REPO, 24, { path: 'x.ts', line: 2, side: 'RIGHT', body: 'Agent.' }, 'Changed.')
        );
        undo();
        expect(reviewStore.get(REPO, 24).pending.map(item => item.body)).toEqual(['Agent.']);
    });
});

describe('reviewStore.loadFiles', () => {
    it('loads the files again for a new head commit, also when the cached files are fresh', async () => {
        const responses = [[{ path: 'old.ts' }], [{ path: 'new.ts' }]];
        let calls = 0;
        const files = vi.fn(async () => responses[calls++]);
        vi.stubGlobal('window', { shipwarden: { github: { files } } });
        try {
            expect(await reviewStore.loadFiles(REPO, 6, false, 'sha1')).toEqual([{ path: 'old.ts' }]);
            // The same head commit uses the fresh cache.
            expect(await reviewStore.loadFiles(REPO, 6, false, 'sha1')).toEqual([{ path: 'old.ts' }]);
            expect(files).toHaveBeenCalledTimes(1);
            expect(await reviewStore.loadFiles(REPO, 6, false, 'sha2')).toEqual([{ path: 'new.ts' }]);
            expect(files).toHaveBeenCalledTimes(2);
            expect(queryClient.getQueryData(reviewKeys.files(REPO, 6))).toEqual([{ path: 'new.ts' }]);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('undoReviewChange', () => {
    const other: PendingComment = { ...agentComment, line: 3, body: 'Other.' };
    const before: ReviewState = {
        pending: [mine, agentComment, other],
        body: 'Agent summary.',
        agentBody: 'Agent summary.',
        agentTexts: ['Agent summary.'],
        agentReview: { status: 'done', agent: 'Claude Code', comments: 2, notes: 0 }
    };

    it('puts back the removed comments at their places and the review text', () => {
        const after = withoutAgentReview({ ...before, agentReview: undefined });
        expect(undoReviewChange(before, after, after)).toEqual(before);
    });

    it('keeps the changes after the action', () => {
        const after: ReviewState = { ...before, pending: [mine, other] };
        const added: PendingComment = { ...mine, body: 'New.' };
        const current: ReviewState = { ...after, pending: [mine, other, added], body: 'Mine now.' };
        const undone = undoReviewChange(before, after, current);
        expect(undone.pending).toEqual([mine, agentComment, other, added]);
        expect(undone.body).toBe('Mine now.');
    });
});
