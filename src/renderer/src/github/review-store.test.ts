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
        expect(state.pending).toEqual([mine, agentComment]);
        expect(state.body).toBe('My note.\n\nSecond.');
    });

    it('clears the agent comments and the summary', () => {
        reviewStore.addPending(REPO, 2, mine);
        reviewStore.applyAgentReview(REPO, 2, review, 'claude');
        reviewStore.clearAgentReview(REPO, 2);
        const state = reviewStore.get(REPO, 2);
        expect(state.pending).toEqual([mine]);
        expect(state.body).toBe('');
        expect(state.agentReview).toBeUndefined();
    });

    it('removes an agent comment when new files change its line', () => {
        queryClient.setQueryData(reviewKeys.files(REPO, 3), [{ path: 'x.ts', patch: PATCH }]);
        reviewStore.addPending(REPO, 3, mine);
        reviewStore.applyAgentReview(REPO, 3, review, 'claude');
        expect(reviewStore.get(REPO, 3).pending).toEqual([mine, agentComment]);
        queryClient.setQueryData(reviewKeys.files(REPO, 3), [{ path: 'x.ts', patch: ['@@ -1,2 +1,2 @@', ' a', '-b', '+d'].join('\n') }]);
        expect(reviewStore.get(REPO, 3).pending).toEqual([mine]);
    });

    it('accepts an agent comment when the user edits it', () => {
        reviewStore.applyAgentReview(REPO, 4, review, 'claude');
        const [comment] = reviewStore.get(REPO, 4).pending;
        reviewStore.updatePending(REPO, 4, comment, 'Changed.');
        expect(reviewStore.get(REPO, 4).pending).toEqual([{ ...agentComment, body: 'Changed.', needsDecision: undefined }]);
    });

    it('removes the agent review, the comments, and the text after the review goes out', () => {
        reviewStore.addPending(REPO, 5, mine);
        reviewStore.applyAgentReview(REPO, 5, review, 'claude');
        reviewStore.finishReview(REPO, 5);
        expect(reviewStore.get(REPO, 5)).toEqual({ pending: [], body: '', agentReview: undefined });
        expect(hasAgentReview(reviewStore.get(REPO, 5))).toBe(false);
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
