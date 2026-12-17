import type { PullRequest } from './github';

/** The latest review state of each reviewer that is not the author, from the newest review to the oldest. */
export function reviewedBy(pr: Pick<PullRequest, 'author' | 'reviews'>): Map<string, string> {
    const states = new Map<string, string>();
    for (const review of [...pr.reviews].reverse()) {
        const login = review.author?.login;
        if (!login || login === pr.author?.login || states.has(login)) continue;
        // A comment does not replace an earlier approval or request for changes.
        if (review.state === 'COMMENTED' && pr.reviews.some(item => item.author?.login === login && item.state !== 'COMMENTED')) continue;
        states.set(login, review.state);
    }
    return states;
}

/**
 * Returns the logins of the users that reviewed the pull request and that the user can ask for a new review.
 * - A user with a pending request is not in the list.
 * - A bot is not in the list. GitHub does not accept a review request for most bots.
 * - The list is empty for Bitbucket. Its API has no request for a new review.
 */
export function reReviewers(pr: Pick<PullRequest, 'author' | 'reviews' | 'reviewRequests' | 'host'>): string[] {
    if (pr.host === 'bitbucket') return [];
    const skipped = new Set([
        ...pr.reviewRequests.filter(item => item.kind === 'user').map(item => item.login),
        ...pr.reviews.flatMap(review => (review.author?.isBot || review.author?.login.endsWith('[bot]') ? [review.author.login] : []))
    ]);
    return [...reviewedBy(pr).keys()].filter(login => !skipped.has(login));
}
