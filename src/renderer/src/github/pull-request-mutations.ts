import type {
    GitHubLabel,
    MergeMethod,
    NewPullRequest,
    PendingComment,
    PullRequest,
    PullRequestChange,
    PullRequestInto,
    ReactionContent,
    RepoRef,
    RepoTarget,
    RequestedReviewer,
    ReviewEvent,
    ReviewThread
} from '@shared/github';
import type { AgentPullRequestChange } from '@shared/mcp';
import { keyRoots, queryClient } from '../query-client';
import { applyMerged } from './review-overview-store';
import {
    changedPullRequest,
    cachedPullRequest,
    changesMergeState,
    invalidatePullRequest,
    mergeStateMayBeOld,
    mergedPullRequest,
    reviewedPullRequest,
    reviewStateOf,
    viewerOf,
    withReaction,
    withReply,
    withThreadResolved,
    writePullRequest
} from './pull-request-cache';

/*
 * The changes to a pull request on GitHub or Azure DevOps. Each function sends the change to the host and then
 * puts the known result into the cache. The views then show the change without a new request.
 */

const api = () => window.shipwarden.github;

/** The ID of a comment or a review that exists only in the cache. The next load replaces it with the real item. */
let nextLocalId = 0;
function localId(kind: string): string {
    return `local-${kind}-${Date.now()}-${nextLocalId++}`;
}

/** The author of a local comment or review. Without a known login, the author shows as "you". */
function viewer(pr: PullRequest) {
    return viewerOf(queryClient, pr) ?? { login: 'you' };
}

/**
 * Merges a pull request. `repo` is the repository of the pull request. With it, the Review view and the Dashboard
 * also update their lists, and the merged list of the repository loads again.
 */
export async function mergePullRequest(target: RepoTarget, pr: PullRequest, method: MergeMethod, repo: RepoRef | undefined): Promise<void> {
    await api().merge(target, pr.number, pr.headRefOid, method);
    applyMerge(pr, repo);
}

/** Puts a merge into the cache. */
function applyMerge(pr: PullRequest, repo: RepoRef | undefined): void {
    if (repo) applyMerged([{ repo, number: pr.number }]);
    // This patch also covers the branch status and the branch summaries. A second patch of a merged item changes nothing.
    writePullRequest(queryClient, pr, mergedPullRequest);
}

/**
 * Changes the details, the base branch, the draft state, the auto-merge, an assignee, a reviewer or a label of a pull request.
 * A new base branch also changes the commits, the files and the merge state. The host calculates them, so the pull request loads again.
 */
export async function changePullRequest(target: RepoTarget, pr: PullRequest, change: PullRequestChange, knownLabels?: GitHubLabel[]): Promise<void> {
    await api().changePullRequest(target, pr.number, change);
    writePullRequest(queryClient, pr, current => changedPullRequest(current, change, knownLabels, viewerOf(queryClient, current)));
    if (change.kind === 'base') await invalidatePullRequest(queryClient, pr.url);
}

/**
 * Asks one user or team for a review of a pull request that the caller knows only by its number and address, for
 * example an automation. A cached copy of the pull request gets the new reviewer. Without a cached copy, nothing loads.
 */
export async function requestReviewer(target: RepoTarget, pr: { number: number; url: string }, reviewer: RequestedReviewer): Promise<void> {
    const change: PullRequestChange = { kind: 'reviewer', reviewer, add: true };
    await api().changePullRequest(target, pr.number, change);
    const cached = cachedPullRequest(queryClient, pr.url);
    if (cached) writePullRequest(queryClient, cached, current => changedPullRequest(current, change, undefined, viewerOf(queryClient, current)));
}

/**
 * Marks a draft pull request as ready for review, for a caller that knows only its number and address, for example an
 * automation. The change needs the ID of the pull request, so a pull request without a cached copy loads one time.
 * Returns false when the pull request is not a draft. Then nothing changes.
 */
export async function markPullRequestReady(target: RepoTarget, pr: { number: number; url: string }): Promise<boolean> {
    const full = cachedPullRequest(queryClient, pr.url) ?? (await api().pullRequest(target, pr.number));
    if (!full.isDraft) return false;
    await changePullRequest(target, full, { kind: 'draft', pullRequestId: full.id, draft: false });
    return true;
}

/** The time between the review and the second load, when the merge state of the first load can be old. */
export const MERGE_STATE_RELOAD_MS = 3_000;

/**
 * Submits a review with the pending comments. The pull request loads again in two cases:
 * - The review has comments. The comments become new threads on the host. A reply needs their IDs, and the IDs are not known here.
 * - The review approves or blocks. The host calculates the new merge state, and the merge button needs it.
 *   When the merge state of that load can be old, the pull request loads one more time after MERGE_STATE_RELOAD_MS.
 */
export async function submitReview(target: RepoTarget, pr: PullRequest, event: ReviewEvent, body: string, comments: PendingComment[]): Promise<void> {
    await api().submitReview(target, pr.number, pr.headRefOid, event, body, comments);
    await applyReview(pr, event, body, comments.length > 0);
}

/** Puts a review into the cache. The pull request loads again when the review had comments or changes the merge state. */
async function applyReview(pr: PullRequest, event: ReviewEvent, body: string, hadComments: boolean): Promise<void> {
    const submittedAt = new Date().toISOString();
    writePullRequest(queryClient, pr, current => reviewedPullRequest(current, { id: localId('review'), event, body, viewer: viewer(current), submittedAt }), {
        state: reviewStateOf(event),
        submittedAt
    });
    if (hadComments || changesMergeState(event)) {
        await invalidatePullRequest(queryClient, pr.url);
    }
    if (changesMergeState(event)) {
        const loaded = cachedPullRequest(queryClient, pr.url);
        if (loaded && mergeStateMayBeOld(loaded)) {
            setTimeout(() => void invalidatePullRequest(queryClient, pr.url), MERGE_STATE_RELOAD_MS);
        }
    }
}

/** Adds a reply at the end of a review thread. */
export async function replyToThread(target: RepoTarget, pr: PullRequest, thread: ReviewThread, body: string): Promise<void> {
    const last = thread.comments[thread.comments.length - 1];
    await api().reply(target, pr.number, last.databaseId, body);
    writePullRequest(queryClient, pr, current =>
        withReply(current, thread.id, {
            id: localId('comment'),
            // The host puts a reply to any comment of a thread at the end of the thread. A next reply to this ID is correct.
            databaseId: last.databaseId,
            author: viewer(current),
            body,
            createdAt: new Date().toISOString(),
            url: last.url
        })
    );
}

/**
 * Adds (`on`) or removes a reaction of the user to a comment or a review. `subjectId` is the `id` of the item.
 * The cache gets the new count, so the pull request does not load again.
 */
export async function setReaction(target: RepoTarget, pr: PullRequest, subjectId: string, content: ReactionContent, on: boolean): Promise<void> {
    await api().setReaction(target, pr.number, subjectId, content, on);
    writePullRequest(queryClient, pr, current => withReaction(current, subjectId, content, on));
}

/** Resolves a review thread, or makes it not resolved. */
export async function setThreadResolved(target: RepoTarget, pr: PullRequest, thread: ReviewThread, resolved: boolean): Promise<void> {
    await api().setThreadResolved(target, thread.id, resolved);
    writePullRequest(queryClient, pr, current => withThreadResolved(current, thread.id, resolved));
}

/**
 * Creates a pull request from the branch of a worktree. The host returns only the number, so the status of the
 * worktree and the branch summaries load again.
 */
export async function createPullRequest(root: string, request: NewPullRequest): Promise<void> {
    await api().createPullRequest(root, request);
    await Promise.all([
        queryClient.invalidateQueries({ queryKey: [...keyRoots.branchStatus, root] }),
        queryClient.invalidateQueries({ queryKey: keyRoots.branchSummaries })
    ]);
}

/**
 * Loads the status of a worktree again after a push. The status tells if the branch is on the remote, and the
 * Pull request tab uses it to enable "Create pull request".
 */
export async function branchPushed(root: string): Promise<void> {
    await queryClient.invalidateQueries({ queryKey: [...keyRoots.branchStatus, root] });
}

/**
 * Selects the repository that gets the pull requests of a fork: the parent or the fork. The change applies to all
 * worktrees of the repository and changes the repository of their pull requests and checks, so that data loads again.
 */
export async function setPullRequestInto(root: string, into: PullRequestInto): Promise<void> {
    await api().setPullRequestInto(root, into);
    await Promise.all(
        [keyRoots.branchStatus, keyRoots.branchSummaries, keyRoots.mergedBranches, keyRoots.checks].map(queryKey => queryClient.invalidateQueries({ queryKey }))
    );
}

/**
 * Puts a change of an MCP pull request tool into the cache. The tool sent the change to the host already.
 * - A new pull request: the tool gives the new state of the worktree. The branch summaries load again, as after
 *   `createPullRequest`.
 * - A change or a reply: the same patch as the change of the user.
 */
export async function applyAgentPullRequestChange(change: AgentPullRequestChange): Promise<void> {
    switch (change.kind) {
        case 'created':
            queryClient.setQueryData([...keyRoots.branchStatus, change.worktree], change.status);
            await queryClient.invalidateQueries({ queryKey: keyRoots.branchSummaries });
            return;
        case 'changed':
            writePullRequest(queryClient, change.pr, current => changedPullRequest(current, change.change, [], viewerOf(queryClient, current)));
            if (change.change.kind === 'base') await invalidatePullRequest(queryClient, change.pr.url);
            return;
        case 'reply': {
            const thread = change.pr.threads.find(item => item.id === change.threadId);
            const last = thread?.comments[thread.comments.length - 1];
            writePullRequest(queryClient, change.pr, current =>
                withReply(current, change.threadId, {
                    id: localId('comment'),
                    databaseId: change.commentId,
                    author: viewer(current),
                    body: change.body,
                    createdAt: new Date().toISOString(),
                    url: last?.url ?? change.pr.url
                })
            );
            return;
        }
        case 'reviewed':
            await applyReview(change.pr, change.event, change.body, false);
            return;
        case 'merged':
            applyMerge(change.pr, change.repo);
            return;
    }
}
