import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PullRequest } from '@shared/github';
import type { PrGroup } from '@shared/pr-groups';

const REPO = { owner: 'acme', name: 'app' };
const PR = { number: 1, title: 'Add login', url: 'https://github.com/acme/app/pull/1', headRefOid: 'sha' } as PullRequest;
const never = () => new Promise<never>(() => {});

beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('window', { shipwarden: { github: { files: never, pullRequest: never }, prGroups: {}, ask: { cancel: async () => {} } } });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

async function load() {
    const { runningReviews } = await import('./running-reviews');
    const { reviewStore } = await import('./review-store');
    const groups = await import('./pr-group-store');
    const { queryClient } = await import('../query-client');
    return { runningReviews, reviewStore, groups, queryClient };
}

describe('runningReviews', () => {
    it('lists the review of a pull request until the user cancels it', async () => {
        const { runningReviews, reviewStore } = await load();
        expect(runningReviews()).toEqual([]);
        void reviewStore.runAgentReview(REPO, PR);
        expect(runningReviews()).toMatchObject([{ title: 'Add login', pullRequests: [{ repo: REPO, number: 1, url: PR.url }] }]);
        reviewStore.cancelAgentReview(REPO, 1);
        expect(runningReviews()).toEqual([]);
    });

    it('keeps the same list when the user types a review text', async () => {
        const { runningReviews, reviewStore } = await load();
        void reviewStore.runAgentReview(REPO, PR);
        const before = runningReviews();
        reviewStore.setBody(REPO, 1, 'A note.');
        expect(runningReviews()).toBe(before);
    });

    it('lists the review of a PR group with the address of each pull request', async () => {
        const { runningReviews, groups, queryClient } = await load();
        const group: PrGroup = { id: 'g', name: 'Login plan', note: '', pullRequests: [{ repo: REPO, number: 2 }], createdAt: 1, updatedAt: 1 };
        queryClient.setQueryData(groups.groupsQuery.queryKey, [group]);
        void groups.runGroupReview('g');
        expect(runningReviews()).toMatchObject([
            { title: 'Login plan', groupId: 'g', pullRequests: [{ number: 2, url: 'https://github.com/acme/app/pull/2' }] }
        ]);
        groups.cancelGroupReview('g');
        expect(runningReviews()).toEqual([]);
    });
});
