import { pluralize } from './format';
import type { RepoRef } from './github';

/** One pull request of a running agent review. */
export interface RunningReviewPullRequest {
    repo: RepoRef;
    number: number;
    /** The web address. It finds the review of a branch, because a branch summary has no repository. */
    url: string;
}

/** An agent review that runs now: the review of one pull request, or the review of a PR group. */
export interface RunningReview {
    /** The ID of the run. A new review of the same pull request has a new ID. */
    id: string;
    /** The title of the pull request, or the name of the group. */
    title: string;
    /** The ID of the PR group. Undefined for the review of one pull request. */
    groupId?: string;
    pullRequests: readonly RunningReviewPullRequest[];
    /** The progress, for example "2 of 4 reviewers are done". */
    progress?: string;
    /** The start time, in milliseconds. */
    startedAt: number;
}

/** Returns the running review that reads the pull request with the web address. The case of the address does not matter. */
export function reviewOfUrl(reviews: readonly RunningReview[], url: string | undefined): RunningReview | undefined {
    const wanted = url?.toLowerCase();
    return wanted ? reviews.find(review => review.pullRequests.some(pr => pr.url.toLowerCase() === wanted)) : undefined;
}

/** Returns the progress of a running review, for a list row or a tooltip. */
export function runningReviewText(review: RunningReview): string {
    if (review.progress) return review.progress;
    return review.groupId ? `The agent is reading ${pluralize(review.pullRequests.length, 'pull request')}` : 'The agent is reading the pull request';
}

/** Returns the tooltip of the mark of a running review, for example "Agent review is running: 2 of 4 reviewers are done". */
export function runningReviewTitle(review: RunningReview): string {
    return `${review.groupId ? `Agent review of the group “${review.title}”` : 'Agent review'} is running: ${runningReviewText(review)}`;
}

/** Returns true when both lists show the same reviews with the same progress. */
export function sameRunningReviews(a: readonly RunningReview[], b: readonly RunningReview[]): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}
