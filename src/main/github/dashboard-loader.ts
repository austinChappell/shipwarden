import type { MergeMethod, RepoRef } from '@shared/github';
import {
    DASHBOARD_WINDOW_DAYS,
    myPullRequestReasons,
    newComments,
    ownerQualifiers,
    type DashboardPullRequests,
    type PullRequestCommentItem,
    type ReviewActivity,
    type ReviewRequestItem
} from '@shared/dashboard';
import { hasActivityAfterReview, lastActivityOf, reviewActivitySeenKey } from '@shared/review-queue';
import { fetchCurrentRollups, isFailedRollup } from './current-checks';
import type { GitHubClient } from './github-client';

const DASHBOARD_COMMENT_FIELDS = 'id url createdAt bodyText bodyHTML author { __typename login }';

const DASHBOARD_SUMMARY_FIELDS = `
  id number title url state isDraft updatedAt createdAt reviewDecision mergeable headRefOid isMergeQueueEnabled isInMergeQueue
  repository { name owner { login } viewerDefaultMergeMethod }
  author { login }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;

/**
 * The fields of the comment searches. The comments come from a second query, so these searches need only the
 * identity of each pull request. GitHub calculates the merge state and the CI state slowly, so these searches do not ask for them.
 */
const DASHBOARD_COMMENT_SEARCH_FIELDS = 'id number title url state updatedAt repository { name owner { login } }';

/** The comments of pull requests by node ID. The Dashboard asks only for pull requests that changed. */
const DASHBOARD_COMMENTS_QUERY = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on PullRequest {
  id updatedAt
  comments(last: 20) { nodes { ${DASHBOARD_COMMENT_FIELDS} } }
  reviews(last: 20) { nodes { ${DASHBOARD_COMMENT_FIELDS} state } }
  reviewThreads(last: 30) { nodes { path comments(last: 10) { nodes { ${DASHBOARD_COMMENT_FIELDS} } } } }
} } }`;

/**
 * The number of pull requests in one request for comments. A larger request can pass the time limit of GitHub (502).
 * A request that passes the time limit also counts for the secondary rate limit.
 */
const DASHBOARD_COMMENTS_BATCH = 5;

/** The number of the user's pull requests in the Dashboard. Each one asks for its review threads, so a larger number makes a slow query. */
const MY_PULL_REQUESTS_LIMIT = 50;

function dashboardRepo(pr: Pick<DashboardPr, 'repository'>): RepoRef {
    return { owner: pr.repository.owner.login, name: pr.repository.name };
}

/** The newest comments and reviews. A snooze "until new activity" compares the time of the newest one. */
const DASHBOARD_COMMENT_TIME_FIELDS = `
  comments(last: 10) { nodes { createdAt author { __typename login } } }
  reviews(last: 10) { nodes { submittedAt author { __typename login } } }`;

/** The last review of the user and the newest comments and reviews. Only the search for the reviewed pull requests asks for them. */
const DASHBOARD_ACTIVITY_FIELDS = `
  viewerLatestReview { state submittedAt commit { oid } }${DASHBOARD_COMMENT_TIME_FIELDS}`;

/** The unresolved review threads of the user's pull requests. Only the search for the user's pull requests asks for them. */
const DASHBOARD_THREAD_FIELDS = `reviewThreads(first: 100) { nodes { isResolved } } ${DASHBOARD_COMMENT_TIME_FIELDS}`;

function dashboardSearch(first: number, fields: string): string {
    return `query($q: String!) { viewer { login } search(query: $q, type: ISSUE, first: ${first}) { nodes { ... on PullRequest { ${fields} } } } }`;
}

interface DashboardComment {
    id: string;
    url: string;
    createdAt: string;
    bodyText: string;
    bodyHTML: string;
    author: { __typename: string; login: string } | null;
    state?: string;
}

interface DashboardPr {
    id: string;
    number: number;
    title: string;
    url: string;
    state: string;
    isDraft: boolean;
    updatedAt: string;
    createdAt: string;
    reviewDecision: string | null;
    mergeable: string;
    headRefOid: string;
    isMergeQueueEnabled: boolean;
    isInMergeQueue: boolean;
    repository: { name: string; owner: { login: string }; viewerDefaultMergeMethod?: 'MERGE' | 'SQUASH' | 'REBASE' };
    author: { login: string } | null;
    commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] };
    reviewThreads?: { nodes: { isResolved: boolean }[] };
    viewerLatestReview?: { state: string; submittedAt: string | null; commit: { oid: string } | null } | null;
    comments?: { nodes: { createdAt: string; author: { __typename?: string; login: string } | null }[] };
    reviews?: { nodes: { submittedAt: string | null; author: { __typename?: string; login: string } | null }[] };
}

/** A pull request of a comment search. It has only the fields of `DASHBOARD_COMMENT_SEARCH_FIELDS`. */
type DashboardCommentPr = Pick<DashboardPr, 'id' | 'number' | 'title' | 'url' | 'state' | 'updatedAt' | 'repository'>;

/** The time of the newest comment or review from another person. Undefined when the search did not ask for the comments. */
function lastActivityOfPr(pr: DashboardPr, viewer: string): string | undefined {
    return lastActivityOf(viewer, [
        ...(pr.comments?.nodes ?? []).map(item => ({ at: item.createdAt, author: item.author })),
        ...(pr.reviews?.nodes ?? []).map(item => ({ at: item.submittedAt, author: item.author }))
    ]);
}

/** Returns the new activity after the last review of the viewer, or undefined when the pull request has none. */
function reviewActivity(pr: DashboardPr, viewer: string): ReviewActivity | undefined {
    const review = pr.viewerLatestReview;
    if (!review || review.state === 'PENDING' || !review.submittedAt) return undefined;
    const fields = {
        url: pr.url,
        headRefOid: pr.headRefOid,
        viewerReview: { state: review.state, submittedAt: review.submittedAt, commitOid: review.commit?.oid ?? null },
        lastActivityAt: lastActivityOfPr(pr, viewer)
    };
    if (!hasActivityAfterReview(fields)) return undefined;
    const reviewedAt = Date.parse(review.submittedAt);
    return {
        reviewState: review.state,
        reviewedAt: review.submittedAt,
        newCommits: !!review.commit && review.commit.oid !== pr.headRefOid,
        lastCommentAt: fields.lastActivityAt && Date.parse(fields.lastActivityAt) > reviewedAt ? fields.lastActivityAt : undefined,
        seenKey: reviewActivitySeenKey(fields)
    };
}

interface DashboardPrComments {
    id: string;
    updatedAt: string;
    comments: { nodes: DashboardComment[] };
    reviews: { nodes: DashboardComment[] };
    reviewThreads: { nodes: { path: string; comments: { nodes: DashboardComment[] } }[] };
}

/** Loads the pull requests and the new comments for the Dashboard. It keeps the comments in memory between loads. */
export class DashboardLoader {
    /** The comments of each pull request for the Dashboard, by node ID, with the `updatedAt` of the pull request at the load. */
    private readonly dashboardCommentCache = new Map<string, DashboardPrComments>();

    constructor(private readonly client: GitHubClient) {}

    /** Returns the review requests and the user's open pull requests that need an action, for the Dashboard. */
    async dashboardPullRequests(owners: string[] | 'all' | undefined): Promise<DashboardPullRequests> {
        const scope = `${ownerQualifiers(owners)} archived:false is:pr`.trim();
        const [review, mine, reviewed] = await Promise.all([
            this.dashboardSearch(`${scope} is:open draft:false review-requested:@me sort:updated-desc`, 100, DASHBOARD_COMMENT_TIME_FIELDS),
            this.dashboardSearch(`${scope} is:open author:@me sort:updated-desc`, MY_PULL_REQUESTS_LIMIT, DASHBOARD_THREAD_FIELDS),
            this.dashboardSearch(`${scope} is:open draft:false reviewed-by:@me -author:@me sort:updated-desc`, 50, DASHBOARD_ACTIVITY_FIELDS)
        ]);
        const item = (pr: DashboardPr, viewer: string): ReviewRequestItem => ({
            repo: dashboardRepo(pr),
            number: pr.number,
            title: pr.title,
            url: pr.url,
            author: pr.author?.login ?? null,
            updatedAt: pr.updatedAt,
            createdAt: pr.createdAt,
            headSha: pr.headRefOid,
            lastActivityAt: lastActivityOfPr(pr, viewer)
        });
        // A request from GitHub comes first. A reviewed pull request shows only when it has new activity after the review.
        // A failed rollup can contain the failed checks of a replaced run. These pull requests load their checks again.
        const checksOf = (pr: DashboardPr) => pr.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null;
        const rollups = await fetchCurrentRollups(
            this.client,
            mine.prs.filter(pr => isFailedRollup(checksOf(pr))).map(pr => pr.id)
        );
        const requested = new Set(review.prs.map(pr => pr.id));
        const active = reviewed.prs.flatMap(pr => {
            if (requested.has(pr.id)) return [];
            const activity = reviewActivity(pr, reviewed.viewer);
            return activity ? [{ ...item(pr, reviewed.viewer), activity }] : [];
        });
        return {
            reviewRequests: [...review.prs.map(pr => item(pr, review.viewer)), ...active],
            myPullRequests: mine.prs
                .map(pr => ({
                    id: pr.id,
                    repo: dashboardRepo(pr),
                    number: pr.number,
                    title: pr.title,
                    url: pr.url,
                    updatedAt: pr.updatedAt,
                    createdAt: pr.createdAt,
                    reasons: myPullRequestReasons({ ...pr, checks: rollups.get(pr.id)?.state ?? checksOf(pr) }),
                    headSha: pr.headRefOid,
                    mergeMethod: pr.repository.viewerDefaultMergeMethod?.toLowerCase() as MergeMethod | undefined,
                    mergeQueueRequired: pr.isMergeQueueEnabled,
                    unresolvedThreads: pr.reviewThreads?.nodes.filter(thread => !thread.isResolved).length,
                    lastActivityAt: lastActivityOfPr(pr, mine.viewer)
                }))
                .filter(pr => pr.reasons.length > 0)
        };
    }

    /**
     * Returns the new comments for the Dashboard, on pull requests of the user or where the user commented or reviewed.
     * GitHub search is slow for these searches, so they come after the pull requests.
     */
    async dashboardComments(owners: string[] | 'all' | undefined): Promise<PullRequestCommentItem[]> {
        const since = new Date(Date.now() - DASHBOARD_WINDOW_DAYS * 24 * 3600 * 1000);
        const recent = `${ownerQualifiers(owners)} archived:false is:pr updated:>=${since.toISOString().slice(0, 10)} sort:updated-desc`.trim();
        const results = await Promise.all([
            this.dashboardCommentSearch(`${recent} author:@me`),
            this.dashboardCommentSearch(`${recent} commenter:@me`),
            this.dashboardCommentSearch(`${recent} reviewed-by:@me`)
        ]);
        const viewer = results[0].viewer;
        const involved = new Map<string, DashboardCommentPr>();
        for (const pr of results.flatMap(result => result.prs)) {
            involved.set(pr.id, pr);
        }
        await this.loadDashboardComments([...involved.values()]);

        const comments = new Map<string, PullRequestCommentItem>();
        for (const pr of involved.values()) {
            const loaded = this.dashboardCommentCache.get(pr.id);
            if (!loaded) continue;
            const all = [
                ...loaded.comments.nodes.map(comment => ({ comment, path: undefined as string | undefined })),
                // A review with no text and no decision is only the container of its line comments.
                ...loaded.reviews.nodes
                    .filter(item => item.bodyText.trim() || item.state === 'APPROVED' || item.state === 'CHANGES_REQUESTED')
                    .map(comment => ({ comment, path: undefined as string | undefined })),
                ...loaded.reviewThreads.nodes.flatMap(thread => thread.comments.nodes.map(comment => ({ comment, path: thread.path })))
            ].map(({ comment, path }) => ({
                id: comment.id,
                author: comment.author?.login ?? null,
                isBot: comment.author?.__typename === 'Bot' || !!comment.author?.login.endsWith('[bot]'),
                createdAt: comment.createdAt,
                comment,
                path
            }));
            for (const { comment, path } of newComments(all, viewer, since)) {
                comments.set(comment.id, {
                    id: comment.id,
                    repo: dashboardRepo(pr),
                    number: pr.number,
                    prTitle: pr.title,
                    prUrl: pr.url,
                    author: comment.author!.login,
                    text: comment.bodyText,
                    html: comment.bodyHTML,
                    createdAt: comment.createdAt,
                    url: comment.url,
                    path,
                    reviewState: comment.state,
                    prState: pr.state
                });
            }
        }
        return [...comments.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    private dashboardSearch(q: string, first: number, extraFields = ''): Promise<{ viewer: string; prs: DashboardPr[] }> {
        return this.search<DashboardPr>(q, first, `${DASHBOARD_SUMMARY_FIELDS} ${extraFields}`);
    }

    /** Finds the pull requests of a comment search, with only the fields that the comment list needs. */
    private dashboardCommentSearch(q: string): Promise<{ viewer: string; prs: DashboardCommentPr[] }> {
        return this.search<DashboardCommentPr>(q, 30, DASHBOARD_COMMENT_SEARCH_FIELDS);
    }

    private async search<T extends { number: number }>(q: string, first: number, fields: string): Promise<{ viewer: string; prs: T[] }> {
        const data = await this.client.graphql<{ viewer: { login: string }; search: { nodes: (T | Record<string, never>)[] } }>(
            dashboardSearch(first, fields),
            {
                q
            }
        );
        return { viewer: data.viewer.login, prs: data.search.nodes.filter((node): node is T => 'number' in node) };
    }

    /**
     * Loads the comments of the pull requests that changed since the last load, 5 pull requests in each request.
     * A failed request fails the load. The pull requests of the batches that loaded keep their comments.
     * The comments of a pull request without a change come from memory, so a refresh is cheap.
     */
    private async loadDashboardComments(prs: DashboardCommentPr[]): Promise<void> {
        const changed = prs.filter(pr => this.dashboardCommentCache.get(pr.id)?.updatedAt !== pr.updatedAt).map(pr => pr.id);
        const batches: string[][] = [];
        for (let index = 0; index < changed.length; index += DASHBOARD_COMMENTS_BATCH) {
            batches.push(changed.slice(index, index + DASHBOARD_COMMENTS_BATCH));
        }
        // Two requests at the same time. More can trigger the secondary rate limit of GitHub.
        let next = 0;
        await Promise.all(
            [0, 1].map(async () => {
                while (next < batches.length) {
                    const ids = batches[next++];
                    const data = await this.client.graphql<{ nodes: (DashboardPrComments | null)[] }>(DASHBOARD_COMMENTS_QUERY, { ids });
                    for (const node of data.nodes) {
                        if (node && 'comments' in node) {
                            this.dashboardCommentCache.set(node.id, node);
                        }
                    }
                }
            })
        );
        // Forget pull requests that are not in the Dashboard searches any more.
        const current = new Set(prs.map(pr => pr.id));
        for (const id of this.dashboardCommentCache.keys()) {
            if (!current.has(id)) this.dashboardCommentCache.delete(id);
        }
    }
}
