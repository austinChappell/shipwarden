import { describe, expect, it } from 'vitest';
import { reviewOfUrl, runningReviewText, runningReviewTitle, type RunningReview } from './running-reviews';

const REPO = { owner: 'acme', name: 'app' };
const pr = (number: number) => ({ repo: REPO, number, url: `https://github.com/acme/app/pull/${number}` });
const single: RunningReview = { id: 'a', title: 'Add login', pullRequests: [pr(1)], startedAt: 1 };
const group: RunningReview = { id: 'b', title: 'Login plan', groupId: 'g', pullRequests: [pr(2), pr(3)], startedAt: 2 };

describe('reviewOfUrl', () => {
    it('finds the review of a pull request and of a group member, in any case', () => {
        expect(reviewOfUrl([single, group], 'https://github.com/Acme/App/pull/1')).toBe(single);
        expect(reviewOfUrl([single, group], pr(3).url)).toBe(group);
    });

    it('finds nothing for a different pull request or without an address', () => {
        expect(reviewOfUrl([single, group], pr(11).url)).toBeUndefined();
        expect(reviewOfUrl([single, group], undefined)).toBeUndefined();
    });
});

describe('runningReviewText', () => {
    it('shows the progress, else what the agent reads', () => {
        expect(runningReviewText({ ...single, progress: '2 of 4 reviewers are done' })).toBe('2 of 4 reviewers are done');
        expect(runningReviewText(single)).toBe('The agent is reading the pull request');
        expect(runningReviewText(group)).toBe('The agent is reading 2 pull requests');
    });

    it('names the group in the tooltip', () => {
        expect(runningReviewTitle(single)).toBe('Agent review is running: The agent is reading the pull request');
        expect(runningReviewTitle(group)).toContain('Login plan');
    });
});
