import type { IssueComment, PullRequest, PullRequestCommit, Review, TimelineEvent } from '@shared/github';

/** One row of the activity timeline on the Overview tab. */
export type TimelineItem =
    | { type: 'comment'; id: string; createdAt: string; comment: IssueComment }
    /** `dismissed` is true for a review that a user dismissed later. The review then has its state from before the dismissal. */
    | { type: 'review'; id: string; createdAt: string; review: Review; dismissed?: boolean }
    /** Commits that follow each other in the timeline. GitHub shows them as one group. */
    | { type: 'commits'; id: string; createdAt: string; commits: PullRequestCommit[] }
    | { type: 'event'; id: string; createdAt: string; event: TimelineEvent };

/** Returns the state of each dismissed review before its dismissal, by review ID. The dismissal events give the states. */
function statesBeforeDismissal(pr: PullRequest): Map<string, string> {
    const states = new Map<string, string>();
    for (const event of pr.timeline ?? []) {
        if (event.kind === 'reviewDismissed' && event.reviewId && event.previousState) states.set(event.reviewId, event.previousState);
    }
    return states;
}

/** Returns the timeline item of a review, or null when the timeline does not show the review. */
function reviewItem(review: Review, previousStates: Map<string, string>): TimelineItem | null {
    const createdAt = review.submittedAt ?? '';
    // A dismissed approval or change request shows with its first decision, so the user sees that it occurred.
    const previous = review.state === 'DISMISSED' ? previousStates.get(review.id) : undefined;
    if (previous && previous !== 'COMMENTED' && previous !== 'DISMISSED') {
        return { type: 'review', id: review.id, createdAt, review: { ...review, state: previous }, dismissed: true };
    }
    if (!review.body.trim() && (review.state === 'COMMENTED' || review.state === 'DISMISSED')) return null;
    return { type: 'review', id: review.id, createdAt, review };
}

/**
 * Merges the comments, the reviews, the commits and the events of a pull request into one list, the oldest first.
 * A review without text and without a decision is left out, because its comments show in the review threads.
 */
export function buildTimeline(pr: PullRequest): TimelineItem[] {
    const previousStates = statesBeforeDismissal(pr);
    const items: TimelineItem[] = [
        ...pr.issueComments.map((comment): TimelineItem => ({ type: 'comment', id: comment.id, createdAt: comment.createdAt, comment })),
        ...pr.reviews.map(review => reviewItem(review, previousStates)).filter(item => item !== null),
        ...pr.commits.map((commit): TimelineItem => ({ type: 'commits', id: commit.oid, createdAt: commit.committedDate, commits: [commit] })),
        ...(pr.timeline ?? []).map((event): TimelineItem => ({ type: 'event', id: event.id, createdAt: event.createdAt, event }))
    ];
    // A stable sort keeps the order of items with the same time.
    items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    const merged: TimelineItem[] = [];
    for (const item of items) {
        const last = merged[merged.length - 1];
        if (item.type === 'commits' && last?.type === 'commits') {
            merged[merged.length - 1] = { ...last, commits: [...last.commits, ...item.commits] };
        } else {
            merged.push(item);
        }
    }
    return merged;
}
