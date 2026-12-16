import { withoutAgentTexts } from '@shared/agent-review';
import { pluralize } from '@shared/format';
import { undecidedCount, type PullRequest, type RepoRef } from '@shared/github';
import { queryClient } from '../query-client';
import { errorText } from '../util';
import { submitReview } from './pull-request-mutations';
import { reviewEvents } from './review-state';
import { pullRequestQuery, reviewStore, type AgentReviewState, type ReviewState } from './review-store';

/*
 * "Approve if no comments": the user reviewed a pull request and waits only for the agent review. ShipWarden approves
 * the pull request when the agent review finishes without comments. In all other cases, it does not approve, and the
 * review card shows the reason.
 */

/**
 * Returns why a finished agent review does not let the approval go out. Undefined: the review has no comments, and all
 * of its runs finished. An answer that ShipWarden cannot read has no comments, but it is not a clean review.
 */
export function autoApproveBlocker(review: AgentReviewState): string | undefined {
    if (review.status === 'running') return 'The agent review is running.';
    if (review.status === 'error') return 'The agent review failed.';
    const found = review.comments + review.notes + (review.outdated ?? 0);
    if (found > 0) return `The agent review has ${pluralize(found, 'comment')}.`;
    if (review.failed?.length) return 'A part of the agent review failed.';
    if (review.unreadable) return 'ShipWarden cannot read all of the agent review. Read its summary.';
    return undefined;
}

/**
 * Returns why the user cannot set the approval for the running agent review of the pull request. Undefined: they can.
 * `reviewedHead` is the head commit that the agents read. The user and the agents must review the same commit.
 */
export function autoApproveRefusal(pr: PullRequest, state: ReviewState, reviewedHead: string | undefined): string | undefined {
    if (pr.state !== 'OPEN') return `Pull request #${pr.number} is not open.`;
    if (!reviewEvents(pr).includes('APPROVE')) return `You cannot approve pull request #${pr.number}.`;
    if (state.agentReview?.status !== 'running' || reviewedHead === undefined) return `No agent review of #${pr.number} is running.`;
    if (undecidedCount(state.pending) > 0) return 'Accept or remove each agent comment first.';
    if (reviewedHead !== pr.headRefOid) return 'The agents are reviewing a different commit. Start a new agent review.';
    return undefined;
}

/** The head commit that the running agent review of a pull request reads. */
function reviewedHeadOf(repo: RepoRef, number: number): string | undefined {
    const { agentReview } = reviewStore.get(repo, number);
    return agentReview?.status === 'running' ? reviewStore.runningReviews().find(run => run.id === agentReview.id)?.pr.headRefOid : undefined;
}

/**
 * Approves the pull request when its running agent review finishes without comments. Throws when that is not possible.
 * `pr` is the pull request that the user sees. A new commit after it stops the approval.
 */
export function approveWhenClean(repo: RepoRef, pr: PullRequest): void {
    const refusal = autoApproveRefusal(pr, reviewStore.get(repo, pr.number), reviewedHeadOf(repo, pr.number));
    if (refusal) throw new Error(refusal);
    if (reviewStore.get(repo, pr.number).autoApprove?.status === 'waiting') return;
    reviewStore.setAutoApprove(repo, pr.number, { status: 'waiting' });
    const waiting = reviewStore.get(repo, pr.number).autoApprove;
    const stop = reviewStore.subscribe(() => {
        const state = reviewStore.get(repo, pr.number);
        // The user cancelled the approval or the agent review, or submitted a review.
        if (state.autoApprove !== waiting) return stop();
        if (state.agentReview?.status === 'running') return;
        stop();
        void settle(repo, pr, state.agentReview);
    });
}

/** Stops the approval that waits for the agent review. The agent review continues. */
export function cancelApproveWhenClean(repo: RepoRef, number: number): void {
    if (reviewStore.get(repo, number).autoApprove?.status !== 'sending') reviewStore.setAutoApprove(repo, number, undefined);
}

/** Approves the pull request after the agent review, or keeps the reason why not. */
async function settle(repo: RepoRef, pr: PullRequest, review: AgentReviewState | undefined): Promise<void> {
    const hold = (reason: string) => reviewStore.setAutoApprove(repo, pr.number, { status: 'held', reason });
    const blocker = review ? autoApproveBlocker(review) : 'The agent review stopped.';
    if (blocker) return hold(blocker);
    reviewStore.setAutoApprove(repo, pr.number, { status: 'sending' });
    try {
        // The cached copy can be old. The approval must not go to a commit that the user and the agents did not see.
        const fresh = await queryClient.fetchQuery({ ...pullRequestQuery(repo, pr.number), staleTime: 0 });
        if (fresh.state !== 'OPEN') return hold('The pull request is not open.');
        if (fresh.headRefOid !== pr.headRefOid) return hold('The pull request has new commits.');
        if (!reviewEvents(fresh).includes('APPROVE')) return hold('You cannot approve this pull request now.');
        const sent = reviewStore.get(repo, pr.number);
        if (undecidedCount(sent.pending) > 0) return hold('Some agent comments have no decision.');
        // The user did not read the summary of the agent, so it does not go out under their name.
        await submitReview(repo, fresh, 'APPROVE', withoutAgentTexts(sent.body, sent.agentTexts ?? []), sent.pending);
        reviewStore.finishAutoApprove(repo, pr.number, sent);
    } catch (error) {
        hold(errorText(error));
    }
}
