import { describe, expect, it } from 'vitest';
import type { GitHubUser, Review } from './github';
import { reReviewers, reviewedBy } from './re-review';

const review = (author: GitHubUser | null, state: string): Review => ({ id: `${author?.login}-${state}`, author, state, body: '', submittedAt: null, url: '' });
const author = { login: 'me' };

describe('reviewedBy', () => {
    it('keeps the latest state of each reviewer, and a comment does not replace a verdict', () => {
        const reviews = [
            review({ login: 'ann' }, 'CHANGES_REQUESTED'),
            review({ login: 'bo' }, 'COMMENTED'),
            review({ login: 'ann' }, 'APPROVED'),
            review({ login: 'ann' }, 'COMMENTED'),
            review(author, 'COMMENTED'),
            review(null, 'APPROVED')
        ];
        expect([...reviewedBy({ author, reviews })]).toEqual([
            ['ann', 'APPROVED'],
            ['bo', 'COMMENTED']
        ]);
    });
});

describe('reReviewers', () => {
    const reviews = [
        review({ login: 'ann' }, 'CHANGES_REQUESTED'),
        review({ login: 'bo' }, 'APPROVED'),
        review({ login: 'copilot', isBot: true }, 'COMMENTED'),
        review({ login: 'ci[bot]' }, 'COMMENTED')
    ];

    it('skips bots and users with a pending request', () => {
        expect(reReviewers({ author, reviews, reviewRequests: [{ kind: 'user', login: 'bo' }] })).toEqual(['ann']);
        expect(reReviewers({ author, reviews, reviewRequests: [{ kind: 'team', login: 'bo' }] })).toEqual(['bo', 'ann']);
    });

    it('gives no users for Bitbucket', () => {
        expect(reReviewers({ author, reviews, reviewRequests: [], host: 'bitbucket' })).toEqual([]);
    });
});
