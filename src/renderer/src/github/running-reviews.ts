import { useSyncExternalStore } from 'react';
import { pullRequestWebUrl, type PullRequest, type RepoRef } from '@shared/github';
import { sameRunningReviews, type RunningReview, type RunningReviewPullRequest } from '@shared/running-reviews';
import { queryClient } from '../query-client';
import { runningGroupReviews, subscribeGroupRuns } from './pr-group-store';
import { pullRequestQuery, reviewStore } from './review-store';

/** Adds the web address. The loaded pull request has the exact address of the host. */
function withUrl({ repo, number }: { repo: RepoRef; number: number }): RunningReviewPullRequest {
    const url = queryClient.getQueryData<PullRequest>(pullRequestQuery(repo, number).queryKey)?.url;
    return { repo, number, url: url ?? pullRequestWebUrl(repo, number) };
}

let current: readonly RunningReview[] = [];

/**
 * Returns the agent reviews that run now, the oldest first: the reviews of single pull requests and of PR groups.
 * The list stays the same object until a review starts, stops, or makes progress. The review store also reports each
 * key that the user types in a review text, and that must not render the sidebar again.
 */
export function runningReviews(): readonly RunningReview[] {
    const next = [
        ...reviewStore.runningReviews().map(
            ({ repo, pr, ...run }): RunningReview => ({
                ...run,
                title: pr.title,
                pullRequests: [{ repo, number: pr.number, url: pr.url }]
            })
        ),
        ...runningGroupReviews().map(
            ({ group, ...run }): RunningReview => ({
                ...run,
                title: group.name,
                groupId: group.id,
                pullRequests: group.pullRequests.map(withUrl)
            })
        )
    ].sort((a, b) => a.startedAt - b.startedAt);
    if (!sameRunningReviews(current, next)) current = next;
    return current;
}

function subscribe(listener: () => void): () => void {
    const stops = [reviewStore.subscribe(listener), subscribeGroupRuns(listener)];
    return () => stops.forEach(stop => stop());
}

/** The agent reviews that run now. Renders again when a review starts, stops, or makes progress. */
export function useRunningReviews(): readonly RunningReview[] {
    return useSyncExternalStore(subscribe, runningReviews);
}
