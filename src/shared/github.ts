import type { WorkflowInput } from './pipelines';
import type { ReviewStatus } from './review-queue';
import { azureBuildsWebUrl, azureRepoOf, azureRepoWebUrl } from './azure-devops';
import { gitlabRepoOf, gitlabRepoWebUrl } from './gitlab';
import { bitbucketPipelinesWebUrl, bitbucketPullRequestWebUrl, bitbucketRepoOf, bitbucketRepoWebUrl } from './bitbucket';
import { giteaActionsWebUrl, giteaPullRequestWebUrl, giteaRepoOf, giteaRepoWebUrl } from './gitea';
import { EMOJI_SHORTCODES } from './emoji-shortcodes';

/**
 * A repository on GitHub, on Azure Repos, on GitLab, on Bitbucket Cloud, or on a Gitea or Forgejo server.
 * For an Azure Repos repository, `owner` is "organization/project" and `host` is "azure".
 * For a GitLab project, `owner` is "server host/namespace" (for example "gitlab.com/acme/platform") and `host` is "gitlab".
 * For a Bitbucket repository, `owner` is the workspace, `name` is the repository slug, and `host` is "bitbucket".
 * For a Gitea or Forgejo repository, `owner` is "server host/owner" (for example "git.example.com/acme") and `host` is "gitea".
 */
export interface RepoRef {
    owner: string;
    name: string;
    /** The host of the repository. Undefined means GitHub. */
    host?: SourceHostKind;
}

/**
 * The repository of a request: a worktree path (ShipWarden finds the repository from its "origin" remote),
 * or a repository without a local checkout, for example in the Review view.
 */
export type RepoTarget = string | RepoRef;

/** Returns a text key for a target, for example for a cache. */
export function targetKey(target: RepoTarget): string {
    if (typeof target === 'string') return target;
    return target.host && target.host !== 'github' ? repoId(target) : `github:${target.owner}/${target.name}`;
}

/** The start of the ID of an Azure Repos repository. */
const AZURE_REPO_PREFIX = 'azure:';
/** The start of the ID of a GitLab project. */
const GITLAB_REPO_PREFIX = 'gitlab:';
/** The start of the ID of a Bitbucket repository. */
const BITBUCKET_REPO_PREFIX = 'bitbucket:';
/** The start of the ID of a Gitea or Forgejo repository. */
const GITEA_REPO_PREFIX = 'gitea:';

/** The start of the repository ID of each host that is not GitHub. */
const REPO_PREFIXES: [SourceHostKind, string][] = [
    ['azure', AZURE_REPO_PREFIX],
    ['gitlab', GITLAB_REPO_PREFIX],
    ['bitbucket', BITBUCKET_REPO_PREFIX],
    ['gitea', GITEA_REPO_PREFIX]
];

/**
 * Returns the ID of a repository for the page, for example for a cache or a list.
 * A GitHub repository gives "owner/name". An Azure Repos repository gives "azure:organization/project/name".
 */
export function repoId(repo: RepoRef): string {
    const prefix = REPO_PREFIXES.find(([host]) => host === repo.host)?.[1] ?? '';
    return `${prefix}${repo.owner}/${repo.name}`;
}

/** Reads an ID from `repoId`. The name is the text after the last "/". */
export function parseRepoId(id: string): RepoRef {
    const [host, prefix] = REPO_PREFIXES.find(([, start]) => id.startsWith(start)) ?? [undefined, ''];
    const text = id.slice(prefix.length);
    const slash = host ? text.lastIndexOf('/') : text.indexOf('/');
    const owner = slash < 0 ? text : text.slice(0, slash);
    const name = slash < 0 ? '' : text.slice(slash + 1);
    return host ? { owner, name, host } : { owner, name };
}

/** Returns the name of a repository for the UI, for example "octo/app" or "contoso/Web/app". */
export function repoLabel(repo: RepoRef): string {
    return `${repo.owner}/${repo.name}`;
}

/** True when two references are the same repository. The match ignores case. */
export function sameRepoRef(a: RepoRef | null | undefined, b: RepoRef | null | undefined): boolean {
    return (
        !!a &&
        !!b &&
        (a.host ?? 'github') === (b.host ?? 'github') &&
        a.owner.toLowerCase() === b.owner.toLowerCase() &&
        a.name.toLowerCase() === b.name.toLowerCase()
    );
}

/** Returns the web page of a repository. */
export function repoWebUrl(repo: RepoRef): string {
    const azure = azureRepoOf(repo);
    if (azure) return azureRepoWebUrl(azure);
    const gitlab = gitlabRepoOf(repo);
    if (gitlab) return gitlabRepoWebUrl(gitlab);
    const bitbucket = bitbucketRepoOf(repo);
    if (bitbucket) return bitbucketRepoWebUrl(bitbucket);
    const gitea = giteaRepoOf(repo);
    return gitea ? giteaRepoWebUrl(gitea) : `https://github.com/${repo.owner}/${repo.name}`;
}

/** Returns the web page of a pull request. */
export function pullRequestWebUrl(repo: RepoRef, number: number): string {
    if (azureRepoOf(repo)) return `${repoWebUrl(repo)}/pullrequest/${number}`;
    if (gitlabRepoOf(repo)) return `${repoWebUrl(repo)}/-/merge_requests/${number}`;
    const bitbucket = bitbucketRepoOf(repo);
    if (bitbucket) return bitbucketPullRequestWebUrl(bitbucket, number);
    const gitea = giteaRepoOf(repo);
    if (gitea) return giteaPullRequestWebUrl(gitea, number);
    return `${repoWebUrl(repo)}/pull/${number}`;
}

/** A pull request or an issue that a web address points to. */
export interface ItemLink {
    repo: RepoRef;
    number: number;
}

/** The tab of a pull request page that a web address points to: "/files" gives the files, "/checks" gives the checks. */
export type PullRequestLinkTab = 'overview' | 'files' | 'checks';

/** Decodes a part of a web address. A bad escape keeps the part as it is. */
function decodePart(part: string): string {
    try {
        return decodeURIComponent(part);
    } catch {
        return part;
    }
}

/**
 * Reads the repository and the number of a pull request from its web address. Returns undefined for other addresses.
 * It accepts these forms, also with a query or a "#" part:
 * - https://github.com/{owner}/{repo}/pull/{number}, also with "/files", "/commits" or "/checks" after the number
 * - https://dev.azure.com/{org}/{project}/_git/{repo}/pullrequest/{number}
 * - https://{org}.visualstudio.com/[DefaultCollection/]{project}/_git/{repo}/pullrequest/{number}
 * - https://{gitlab host}/{group}/[{subgroup}/]{project}/-/merge_requests/{number}, also with "/diffs" or "/pipelines"
 * - https://bitbucket.org/{workspace}/{repo}/pull-requests/{number}, also with "/diff" or "/commits"
 * - https://{gitea host}/{owner}/{repo}/pulls/{number}, also with "/files" or "/commits". GitHub, GitLab, and Bitbucket
 *   do not use this form, so another host is a Gitea or Forgejo server.
 */
export function parsePullRequestUrl(url: string): (ItemLink & { tab: PullRequestLinkTab }) | undefined {
    const github = /^https?:\/\/(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)\/pull\/(\d{1,9})(?:\/([^/?#]*))?\/?(?:[?#].*)?$/i.exec(url);
    if (github) {
        const tab = github[4] === 'files' ? 'files' : github[4] === 'checks' ? 'checks' : 'overview';
        return { repo: { owner: decodePart(github[1]), name: decodePart(github[2]) }, number: Number(github[3]), tab };
    }
    const azure =
        /^https?:\/\/dev\.azure\.com\/([^/?#]+)\/([^/?#]+)\/_git\/([^/?#]+)\/pullrequest\/(\d{1,9})\/?(?:[?#].*)?$/i.exec(url) ??
        /^https?:\/\/([^./]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/?#]+)\/_git\/([^/?#]+)\/pullrequest\/(\d{1,9})\/?(?:[?#].*)?$/i.exec(url);
    if (azure) {
        const [organization, project, name] = azure.slice(1, 4).map(decodePart);
        return { repo: { owner: `${organization}/${project}`, name, host: 'azure' }, number: Number(azure[4]), tab: 'overview' };
    }
    const bitbucket = /^https?:\/\/(?:www\.)?bitbucket\.org\/([^/?#]+)\/([^/?#]+)\/pull-requests\/(\d{1,9})(?:\/([^/?#]*))?\/?(?:[?#].*)?$/i.exec(url);
    if (bitbucket) {
        const tab = bitbucket[4] === 'diff' ? 'files' : 'overview';
        return { repo: { owner: decodePart(bitbucket[1]), name: decodePart(bitbucket[2]), host: 'bitbucket' }, number: Number(bitbucket[3]), tab };
    }
    const gitlab = /^https?:\/\/([^/?#@]+)\/((?:[^/?#]+\/)+)([^/?#]+)\/-\/merge_requests\/(\d{1,9})(?:\/([^/?#]*))?\/?(?:[?#].*)?$/i.exec(url);
    if (gitlab) {
        const namespace = gitlab[2].replace(/\/$/, '').split('/').map(decodePart).join('/');
        const tab = gitlab[5] === 'diffs' ? 'files' : gitlab[5] === 'pipelines' ? 'checks' : 'overview';
        return { repo: { owner: `${gitlab[1].toLowerCase()}/${namespace}`, name: decodePart(gitlab[3]), host: 'gitlab' }, number: Number(gitlab[4]), tab };
    }
    const gitea = /^https?:\/\/([^/?#@]+)\/([^/?#]+)\/([^/?#]+)\/pulls\/(\d{1,9})(?:\/([^/?#]*))?\/?(?:[?#].*)?$/i.exec(url);
    if (gitea && !/^(?:www\.)?(?:github\.com|bitbucket\.org)$/i.test(gitea[1])) {
        const tab = gitea[5] === 'files' ? 'files' : 'overview';
        return {
            repo: { owner: `${gitea[1].toLowerCase()}/${decodePart(gitea[2])}`, name: decodePart(gitea[3]), host: 'gitea' },
            number: Number(gitea[4]),
            tab
        };
    }
    return undefined;
}

/**
 * Reads the repository and the number of a GitHub issue from its web address, for example https://github.com/acme/app/issues/12.
 * A "#12" reference links to this address. The number can also be a pull request, because GitHub sends the address to the pull request.
 */
export function parseIssueUrl(url: string): ItemLink | undefined {
    const match = /^https?:\/\/(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)\/issues\/(\d{1,9})\/?(?:[?#].*)?$/i.exec(url);
    return match ? { repo: { owner: decodePart(match[1]), name: decodePart(match[2]) }, number: Number(match[3]) } : undefined;
}

/** Returns the web page of the pipelines of a repository: GitHub Actions, the builds of the Azure DevOps project, or the GitLab pipelines. */
export function pipelinesWebUrl(repo: RepoRef): string {
    const azure = azureRepoOf(repo);
    if (azure) return azureBuildsWebUrl(azure);
    const bitbucket = bitbucketRepoOf(repo);
    if (bitbucket) return bitbucketPipelinesWebUrl(bitbucket);
    const gitea = giteaRepoOf(repo);
    if (gitea) return giteaActionsWebUrl(gitea);
    return gitlabRepoOf(repo) ? `${repoWebUrl(repo)}/-/pipelines` : `${repoWebUrl(repo)}/actions`;
}

/** Returns the URL that `git clone` uses for a repository. */
export function cloneUrl(repo: RepoRef): string {
    const azure = azureRepoOf(repo);
    if (azure) return azureRepoWebUrl(azure);
    const gitlab = gitlabRepoOf(repo);
    if (gitlab) return `${gitlabRepoWebUrl(gitlab)}.git`;
    const bitbucket = bitbucketRepoOf(repo);
    if (bitbucket) return `${bitbucketRepoWebUrl(bitbucket)}.git`;
    const gitea = giteaRepoOf(repo);
    return gitea ? `${giteaRepoWebUrl(gitea)}.git` : `https://github.com/${repo.owner}/${repo.name}.git`;
}

/**
 * Returns the ref on the "origin" remote that has the head commit of a pull request.
 * Azure Repos has only the merge ref. The head commit is the second parent of its commit.
 * GitLab keeps the head commit of a merge request in "refs/merge-requests/<iid>/head".
 * Bitbucket has no ref for a pull request. The refspec gets all branches, so the source branch of a pull request from
 * the same repository comes too. A pull request from a fork does not.
 * Gitea and Forgejo keep the head commit of a pull request in "refs/pull/<number>/head", as GitHub does.
 */
export function pullRequestRef(repo: RepoRef, number: number): string {
    if (repo.host === 'azure') return `refs/pull/${number}/merge`;
    if (repo.host === 'gitlab') return `refs/merge-requests/${number}/head`;
    if (repo.host === 'bitbucket') return '+refs/heads/*:refs/remotes/origin/*';
    return `refs/pull/${number}/head`;
}

/** The pull requests that the Review view lists. */
export type PullRequestFilter = 'open' | 'review' | 'mine' | 'assigned' | 'closed' | 'merged';

export const PULL_REQUEST_FILTERS: { id: PullRequestFilter; label: string }[] = [
    { id: 'open', label: 'Open' },
    { id: 'review', label: 'Needs my review' },
    { id: 'mine', label: 'Mine' },
    { id: 'assigned', label: 'Assigned to me' },
    { id: 'closed', label: 'Closed' }
];

/** Returns the GitHub search qualifiers of a filter. */
export function pullRequestSearch(repo: RepoRef, filter: PullRequestFilter, query?: string): string {
    const qualifiers: Record<PullRequestFilter, string> = {
        open: 'is:open',
        review: 'is:open review-requested:@me',
        mine: 'is:open author:@me',
        assigned: 'is:open assignee:@me',
        closed: 'is:closed',
        merged: 'is:merged'
    };
    return [`repo:${repo.owner}/${repo.name}`, 'is:pr', qualifiers[filter], query?.trim()].filter(Boolean).join(' ');
}

/** A pull request in the list of the Review view. */
export interface PullRequestSummary {
    number: number;
    title: string;
    author: string | null;
    isDraft: boolean;
    state: PullRequestState;
    updatedAt: string;
    reviewDecision: ReviewDecision;
    /** The combined CI state of the head commit, for example SUCCESS, FAILURE or PENDING. */
    checks: string | null;
    comments: number;
    additions: number;
    deletions: number;
    viewerDidAuthor: boolean;
    /** The logins of the assignees. */
    assignees: string[];
    /** The logins of the requested reviewers and of the people who reviewed. A requested team is "org/team". */
    reviewers: string[];
    reviewStatus: ReviewStatus;
}

/** A GitHub user or organization that the user can select for the Review view. */
export interface GitHubOwner {
    login: string;
    kind: 'user' | 'organization';
}

/** A repository in the repository picker of the Review view. */
export interface GitHubRepoInfo {
    owner: string;
    name: string;
    /** The host of the repository. Undefined means GitHub. */
    host?: SourceHostKind;
    /** The time of the last push, for the order of the picker. */
    pushedAt?: string;
}

export type PullRequestState = 'OPEN' | 'CLOSED' | 'MERGED';
export type ReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
export type MergeMethod = 'merge' | 'squash' | 'rebase';
/**
 * The result of a review. GitHub accepts APPROVE, REQUEST_CHANGES and COMMENT.
 * Azure DevOps uses votes: APPROVE (10), APPROVE_WITH_SUGGESTIONS (5), WAIT_FOR_AUTHOR (-5) and REJECT (-10).
 * GitLab accepts APPROVE, COMMENT and UNAPPROVE (the user revokes an approval).
 * Bitbucket accepts APPROVE, REQUEST_CHANGES, COMMENT and UNAPPROVE.
 * Gitea and Forgejo accept APPROVE, REQUEST_CHANGES and COMMENT.
 */
export type ReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT' | 'APPROVE_WITH_SUGGESTIONS' | 'WAIT_FOR_AUTHOR' | 'REJECT' | 'UNAPPROVE';

/** The service that keeps the repository, its pull requests and its pipelines. */
export type SourceHostKind = 'github' | 'azure' | 'gitlab' | 'bitbucket' | 'gitea';

/** The name of a host for the UI, for example "Open on Azure DevOps". */
export function hostLabel(host: SourceHostKind | undefined): string {
    return host === 'azure' ? 'Azure DevOps' : host === 'gitlab' ? 'GitLab' : host === 'bitbucket' ? 'Bitbucket' : host === 'gitea' ? 'Gitea' : 'GitHub';
}

/** True for a host whose CI has pipelines (Azure DevOps, GitLab, and Bitbucket). GitHub, Gitea, and Forgejo have workflows. */
export function hostHasPipelines(host: SourceHostKind | undefined): boolean {
    return host === 'azure' || host === 'gitlab' || host === 'bitbucket';
}

/** The data of a new pull request from the branch of a worktree. */
export interface NewPullRequest {
    title: string;
    body: string;
    /** The target branch. Without it, the default branch of the repository. */
    base?: string;
    draft: boolean;
}
export type DiffSide = 'LEFT' | 'RIGHT';

export interface GitHubUser {
    login: string;
    avatarUrl?: string;
    /** The full name of the user. Only the list of assignable users has it. Many users have no name. */
    name?: string;
    /** True for a bot. Only the authors of the reviews on GitHub have it. */
    isBot?: boolean;
}

/** A reaction to a comment. The names are the names of the GitHub API. */
export type ReactionContent = 'THUMBS_UP' | 'THUMBS_DOWN' | 'LAUGH' | 'HOORAY' | 'CONFUSED' | 'HEART' | 'ROCKET' | 'EYES';

/** The reactions of GitHub, in the order of the GitHub picker. */
export const GITHUB_REACTIONS: readonly ReactionContent[] = ['THUMBS_UP', 'THUMBS_DOWN', 'LAUGH', 'HOORAY', 'CONFUSED', 'HEART', 'ROCKET', 'EYES'];

/** The emoji and the name of each reaction. */
export const REACTION_INFO: Record<ReactionContent, { emoji: string; label: string }> = {
    THUMBS_UP: { emoji: '👍', label: 'Thumbs up' },
    THUMBS_DOWN: { emoji: '👎', label: 'Thumbs down' },
    LAUGH: { emoji: '😄', label: 'Laugh' },
    HOORAY: { emoji: '🎉', label: 'Hooray' },
    CONFUSED: { emoji: '😕', label: 'Confused' },
    HEART: { emoji: '❤️', label: 'Heart' },
    ROCKET: { emoji: '🚀', label: 'Rocket' },
    EYES: { emoji: '👀', label: 'Eyes' }
};

/** The users that gave one reaction to a comment. */
export interface Reaction {
    content: ReactionContent;
    count: number;
    /** True when the signed-in user gave this reaction. */
    viewerHasReacted: boolean;
}

/** Returns the reactions that the host of the pull request accepts. */
export function reactionKinds(pr: Pick<PullRequest, 'reactionKinds'>): readonly ReactionContent[] {
    return pr.reactionKinds ?? GITHUB_REACTIONS;
}

/**
 * Returns the reactions after the user adds (`on`) or removes a reaction. A reaction with no users goes away.
 * The result keeps the order of `kinds`.
 */
export function toggledReactions(
    reactions: readonly Reaction[] | undefined,
    content: ReactionContent,
    on: boolean,
    kinds: readonly ReactionContent[]
): Reaction[] {
    const current = reactions ?? [];
    const old = current.find(reaction => reaction.content === content);
    if (!!old?.viewerHasReacted === on) return [...current];
    const count = (old?.count ?? 0) + (on ? 1 : -1);
    const others = current.filter(reaction => reaction.content !== content);
    const next = count > 0 ? [...others, { content, count, viewerHasReacted: on }] : others;
    const order = (item: ReactionContent) => {
        const index = kinds.indexOf(item);
        return index < 0 ? kinds.length : index;
    };
    return next.sort((a, b) => order(a.content) - order(b.content));
}

export interface ReviewComment {
    /** The GraphQL node ID. */
    id: string;
    /** The REST ID. The reply endpoint needs it. */
    databaseId: number;
    author: GitHubUser | null;
    body: string;
    createdAt: string;
    url: string;
    /** The diff hunk that ends at the last line of the comment. Suggested changes use it to find the old lines. */
    diffHunk?: string;
    /** The `id` of the review that contains the comment. Undefined when the host gives no review. */
    reviewId?: string;
    /** The reactions with one or more users. Undefined when the host gives no reactions. */
    reactions?: Reaction[];
}

export interface ReviewThread {
    id: string;
    path: string;
    /** The line in the current diff. It is null when the thread is outdated. */
    line: number | null;
    originalLine: number | null;
    /** The first line of a comment on more than one line, in the current diff. Null for one line or an outdated thread. */
    startLine?: number | null;
    /** The first line of a comment on more than one line, in the commit of the comment. Null for one line. */
    originalStartLine?: number | null;
    side: DiffSide;
    isResolved: boolean;
    isOutdated: boolean;
    comments: ReviewComment[];
}

export interface Review {
    /** The GraphQL node ID. */
    id: string;
    author: GitHubUser | null;
    state: string;
    body: string;
    submittedAt: string | null;
    url: string;
    /** The reactions with one or more users. Undefined when the host gives no reactions. */
    reactions?: Reaction[];
    /** The time of the last change to the text. Undefined when nobody changed the text, or when the host does not tell. */
    lastEditedAt?: string | null;
    /** The user that changed the text last. */
    editor?: GitHubUser | null;
}

/** A comment in the conversation of a pull request, not on a line of code. */
export interface IssueComment {
    /** The GraphQL node ID. */
    id: string;
    author: GitHubUser | null;
    body: string;
    createdAt: string;
    url: string;
    /** The reactions with one or more users. Undefined when the host gives no reactions. */
    reactions?: Reaction[];
    /** The time of the last change to the text. Undefined when nobody changed the text, or when the host does not tell. */
    lastEditedAt?: string | null;
    /** The user that changed the text last. */
    editor?: GitHubUser | null;
}

/** One version of the text of a comment, a review, or a description. */
export interface ContentEdit {
    id: string;
    /** The time of the change. */
    editedAt: string;
    /** The user that made the change. Null when the account does not exist now. */
    editor: GitHubUser | null;
    /** The text after the change. Null when a user deleted this version from the history. */
    body: string | null;
    /** True for the first version, when the author wrote the text. */
    created: boolean;
}

/** The edit history of a comment, a review, or a description. */
export interface EditHistory {
    /** The number of changes after the creation. */
    count: number;
    /** The versions, the newest first. The list can have only the newest versions of a long history. */
    edits: ContentEdit[];
}

export interface PullRequest {
    id: string;
    number: number;
    title: string;
    body: string;
    url: string;
    state: PullRequestState;
    isDraft: boolean;
    /** MERGEABLE, CONFLICTING or UNKNOWN. */
    mergeable: string;
    /** For example CLEAN, BLOCKED, BEHIND, DIRTY, UNSTABLE. */
    mergeStateStatus: string;
    reviewDecision: ReviewDecision;
    author: GitHubUser | null;
    baseRefName: string;
    headRefName: string;
    /** True when the head branch is in a fork. Then the "origin" remote does not have the branch. Undefined when not known. */
    isCrossRepository?: boolean;
    baseRefOid: string;
    headRefOid: string;
    additions: number;
    deletions: number;
    changedFiles: number;
    createdAt: string;
    viewerDidAuthor: boolean;
    reviews: Review[];
    /** The newest 50 comments of the conversation, the oldest first. */
    issueComments: IssueComment[];
    threads: ReviewThread[];
    allowedMergeMethods: MergeMethod[];
    defaultMergeMethod: MergeMethod;
    /** The newest 100 commits, the oldest first. */
    commits: PullRequestCommit[];
    commitCount: number;
    /** The number of checks and statuses on the head commit. */
    checkCount: number;
    assignees: GitHubUser[];
    /** The users and teams that GitHub asks for a review and that did not review yet. */
    reviewRequests: RequestedReviewer[];
    /** True when the host asks the signed-in user for a review and the user did not review yet. Undefined when not known. */
    viewerIsRequested?: boolean;
    labels: GitHubLabel[];
    /** True when the user can change the title and the description, can close or reopen the pull request, and can make it a draft or ready for review. */
    viewerCanUpdate: boolean;
    /** True when the user can change the assignees, the reviewers and the labels. This needs triage access or more. */
    viewerCanManage: boolean;
    /** The auto-merge that is on for the pull request. Null when auto-merge is off. */
    autoMerge: AutoMerge | null;
    /** True when the user can turn on auto-merge. False when the repository does not allow auto-merge. */
    viewerCanEnableAutoMerge: boolean;
    /** True when the user can turn off auto-merge. */
    viewerCanDisableAutoMerge: boolean;
    /**
     * True when the base branch needs a merge queue. Then the user cannot merge the pull request directly.
     * The user adds it to the queue, and GitHub merges it. Undefined means false.
     */
    mergeQueueRequired?: boolean;
    /** The place of the pull request in the merge queue. Null or undefined when the pull request is not in the queue. */
    mergeQueueEntry?: MergeQueueEntry | null;
    /** True when the user can merge the pull request. This needs write access or more. Branch rules can still block the merge. */
    viewerCanMerge: boolean;
    /** The host of the pull request. Undefined means GitHub. */
    host?: SourceHostKind;
    /** The review events that the host accepts, in the order of the buttons. Undefined means the GitHub events. */
    reviewEvents?: ReviewEvent[];
    /** The reactions that the host accepts on a comment. Undefined means the GitHub reactions. Empty means no reactions. */
    reactionKinds?: ReactionContent[];
    /** False when the host has no assignees, for example Azure DevOps. Undefined means true. */
    hasAssignees?: boolean;
    /** The newest 100 events of the pull request, the oldest first. Undefined when the host gives no events. */
    timeline?: TimelineEvent[];
}

/**
 * One event in the history of a pull request, for example a label that a user added.
 * Comments, reviews and commits are not events. The pull request has them in other fields.
 */
export type TimelineEvent = { id: string; createdAt: string; actor: string | null } & (
    | { kind: 'assigned' | 'unassigned'; user: string }
    | { kind: 'labeled' | 'unlabeled'; label: GitHubLabel }
    | { kind: 'reviewRequested' | 'reviewRequestRemoved'; reviewer: string }
    | {
          kind:
              | 'closed'
              | 'reopened'
              | 'readyForReview'
              | 'convertToDraft'
              | 'autoMergeEnabled'
              | 'autoMergeDisabled'
              | 'addedToMergeQueue'
              | 'removedFromMergeQueue'
              | 'headRefRestored';
      }
    | { kind: 'merged'; commit: string | null; commitUrl: string | null; base: string }
    | { kind: 'renamed'; from: string; to: string }
    | { kind: 'forcePushed'; before: string | null; after: string | null }
    | { kind: 'headRefDeleted'; branch: string }
    | { kind: 'baseChanged'; from: string; to: string }
    | {
          kind: 'reviewDismissed';
          reviewer: string | null;
          message: string | null;
          /** The ID of the dismissed review. Undefined when the host does not tell. */
          reviewId?: string;
          /** The state of the review before the dismissal, for example APPROVED. Undefined when the host does not tell. */
          previousState?: string;
      }
    | { kind: 'referenced'; repo: string; number: number; title: string; url: string }
);

/** An auto-merge on a pull request. GitHub merges the pull request with `method` when all the requirements pass. */
export interface AutoMerge {
    method: MergeMethod;
    /** The login of the user that turned on auto-merge. */
    enabledBy: string | null;
}

/** A pull request in the merge queue of its base branch. */
export interface MergeQueueEntry {
    /** The place in the queue. 1 is the next to merge. Null when not known yet. */
    position: number | null;
    /** The state of the entry. GitHub merges the pull request when the state is MERGEABLE. */
    state: 'QUEUED' | 'AWAITING_CHECKS' | 'MERGEABLE' | 'UNMERGEABLE' | 'LOCKED';
    /** The login of the user that added the pull request to the queue. */
    enqueuedBy: string | null;
}

/** A label of a pull request. `color` is a hex color without "#". */
export interface GitHubLabel {
    name: string;
    color: string;
    description?: string | null;
}

/** A user or a team that GitHub asks for a review. A team has the slug of the team in `login`. */
export interface RequestedReviewer {
    kind: 'user' | 'team';
    login: string;
    /** The name of a team, for example "Platform". */
    name?: string;
}

/** A team that can review the pull requests of a repository. */
export interface GitHubTeam {
    /** The slug of the team, for example "platform". */
    slug: string;
    /** The name of the team, for example "Platform". */
    name: string;
}

/** The users, the teams and the labels that the user can add to the pull requests of a repository. */
export interface PullRequestCandidates {
    users: GitHubUser[];
    labels: GitHubLabel[];
    /** The teams that can review. Only GitHub gives teams. */
    teams?: GitHubTeam[];
}

/** An issue or a pull request that a comment can link to with "#123". */
export interface IssueReference {
    number: number;
    title: string;
    kind: 'issue' | 'pullRequest';
    /** OPEN or CLOSED. A pull request can also be MERGED. */
    state: 'OPEN' | 'CLOSED' | 'MERGED';
    /** True for a draft pull request. */
    isDraft?: boolean;
}

/** One change to a pull request. */
export type PullRequestChange =
    | { kind: 'details'; title?: string; body?: string; state?: 'open' | 'closed' }
    /** `pullRequestId` is the node ID. True makes the pull request a draft. False marks it as ready for review. */
    | { kind: 'draft'; pullRequestId: string; draft: boolean }
    /** `pullRequestId` is the node ID. A method turns on auto-merge. Null turns it off. `headSha` stops the merge if the branch changes. */
    | { kind: 'autoMerge'; pullRequestId: string; method: MergeMethod | null; headSha: string }
    /** `pullRequestId` is the node ID. True adds the pull request to the merge queue. False removes it. `headSha` stops the add if the branch changes. */
    | { kind: 'mergeQueue'; pullRequestId: string; add: boolean; headSha: string }
    | { kind: 'assignee'; login: string; add: boolean }
    | { kind: 'reviewer'; reviewer: RequestedReviewer; add: boolean }
    | { kind: 'label'; name: string; add: boolean }
    /** Points the pull request at a different base branch (the branch that it merges into). */
    | { kind: 'base'; base: string };

/** The permissions of a repository that let a user change the assignees, the reviewers and the labels. */
export function canManagePullRequests(permission: string | null | undefined): boolean {
    return ['ADMIN', 'MAINTAIN', 'WRITE', 'TRIAGE'].includes(permission ?? '');
}

/** The permissions of a repository that let a user merge a pull request. */
export function canMergePullRequests(permission: string | null | undefined): boolean {
    return ['ADMIN', 'MAINTAIN', 'WRITE'].includes(permission ?? '');
}

export interface PullRequestCommit {
    oid: string;
    abbreviatedOid: string;
    messageHeadline: string;
    committedDate: string;
    url: string;
    /** The GitHub login of the author, else the name from git. */
    author: string | null;
}

export interface PullRequestFile {
    path: string;
    previousPath?: string;
    /** added, removed, modified, renamed, copied, changed or unchanged. */
    status: string;
    additions: number;
    deletions: number;
    /** True when the user marked the file as viewed, the same state as the "Viewed" box on GitHub. */
    viewed?: boolean;
    /** The "@@" hunks of the change. GitHub leaves them out for a large or binary file. */
    patch?: string;
}

/** The changed files of one commit, and the commit before it. */
export interface CommitFiles {
    /** The first parent of the commit. Null for the first commit of a repository. */
    parentSha: string | null;
    files: PullRequestFile[];
}

/** The two versions of a file in a pull request. */
export interface FileVersions {
    base: string;
    head: string;
    /** True when a version is too large or is a binary file. */
    unavailable?: boolean;
}

/** A comment that the user wrote and that goes out with the next review. */
export interface PendingComment {
    /** The ID of the comment in this app session. The review store sets it. An edit of the comment keeps it. */
    id?: string;
    path: string;
    /** The last line of the comment. */
    line: number;
    /** The first line of a comment on more than one line. Undefined for one line. */
    startLine?: number;
    /** The text of the lines when the user started a suggested change. The suggestion shows it as the old lines. */
    originalCode?: string;
    side: DiffSide;
    body: string;
    /** True when an agent review wrote the comment. The user can change it. It goes out as the user's comment. */
    fromAgent?: boolean;
    /**
     * True when an agent review wrote the comment and the user did not accept it yet.
     * The user must accept or remove each such comment before the review can go out.
     */
    needsDecision?: boolean;
    /** True when an agent review wrote the comment. "Clear agent review" and a new agent review remove it. */
    fromReview?: boolean;
    /** The text of the line when the agent review wrote the comment. A change of this line removes the comment. */
    lineText?: string;
    /** The name of the specialist reviewer of an agent review that wrote the comment, for example "Security". */
    reviewer?: string;
    /** True when the user sent the comment with its current text to an agent. The comment stays pending. */
    sentToAgent?: boolean;
}

/** Returns the number of pending comments that the user must accept or remove before the review can go out. */
export function undecidedCount(comments: PendingComment[]): number {
    return comments.filter(comment => comment.needsDecision).length;
}

export type CheckStatus = 'queued' | 'in_progress' | 'completed' | 'waiting' | 'requested' | 'pending';
export type CheckConclusion = 'success' | 'failure' | 'neutral' | 'cancelled' | 'skipped' | 'timed_out' | 'action_required' | 'stale' | 'error' | null;

export interface CheckRun {
    /** For a GitHub Actions check, this is also the job ID. */
    id: number;
    name: string;
    status: CheckStatus;
    conclusion: CheckConclusion;
    startedAt: string | null;
    completedAt: string | null;
    url: string | null;
    /** The workflow run ID for a GitHub Actions job. It is undefined for other checks. */
    runId?: number;
    /** True for a GitHub Actions job. Only these have logs and can run again. */
    isActions: boolean;
    /** True for a commit status (the older status API), not a check run. */
    isStatus?: boolean;
    /**
     * True when the check is an old result and the job waits for a new result. The old result is from an older attempt
     * of its run, or from an older run that a newer run of the same workflow replaces.
     */
    waitingForRerun?: boolean;
    /**
     * The ID of the newer run that replaces the run of this check. The newer run has the same workflow and event. The
     * check is old and waits for the job of the newer run. The job graph shows the check in the graph of the newer run.
     */
    newerRunId?: number;
}

/** A step of a GitHub Actions job. */
export interface JobStep {
    number: number;
    name: string;
    status: CheckStatus;
    conclusion: CheckConclusion;
    startedAt: string | null;
    completedAt: string | null;
}

/**
 * The live state of a GitHub Actions job: its steps. GitHub updates the steps while the job runs. The log comes only
 * when the job completes.
 */
export interface JobProgress {
    status: CheckStatus;
    conclusion: CheckConclusion;
    startedAt: string | null;
    completedAt: string | null;
    steps: JobStep[];
}

export interface Workflow {
    id: number;
    name: string;
    path: string;
    /** True when the workflow has a `workflow_dispatch` trigger, so the user can start it by hand. */
    dispatchable: boolean;
    /** The inputs of the `workflow_dispatch` trigger. */
    inputs: WorkflowInput[];
}

/** The GitHub state of one worktree. */
export interface BranchStatus {
    repo: RepoRef;
    branch: string;
    /** The commit that the checks belong to: the PR head, or the local HEAD when there is no PR. */
    sha: string;
    pullRequest: PullRequest | null;
    /** The host of the repository. Undefined means GitHub. */
    host?: SourceHostKind;
    /** The web page that creates a pull request for the branch. Undefined means the GitHub compare page. */
    createUrl?: string;
    /** Set when the "origin" remote is a fork on GitHub. `repo` is then the repository that gets the pull requests. */
    fork?: ForkTarget;
    /**
     * False when the "origin" remote has no copy of the branch, so a pull request cannot start from it. The check uses the
     * remote-tracking branch of the last fetch or push. Undefined means that the host does not check.
     */
    pushed?: boolean;
}

/** The repository that gets the pull requests of a fork: the parent repository or the fork. */
export type PullRequestInto = 'parent' | 'origin';

/**
 * The pull request target of a worktree whose "origin" remote is a fork. The branches go to the fork.
 * The pull requests go to the parent by default. `gh repo set-default` and ShipWarden change the target in the git config.
 */
export interface ForkTarget {
    /** The fork: the repository of the "origin" remote. */
    origin: RepoRef;
    /** The repository that the fork came from. */
    parent: RepoRef;
    /** The repository that gets the pull requests. */
    into: PullRequestInto;
}

/**
 * Parses a GitHub remote URL.
 * Accepts git@github.com:owner/name.git, ssh://git@github.com/owner/name and https://github.com/owner/name.git.
 */
export function parseGitHubRemote(url: string): RepoRef | undefined {
    const match = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/(?:[^@/]+@)?github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
    return match ? { owner: match[1], name: match[2] } : undefined;
}

/** Finds the workflow run ID in the details URL of a GitHub Actions check: .../actions/runs/<run>/job/<job>. */
export function parseActionsRunId(url: string | null | undefined): number | undefined {
    const match = /\/actions\/runs\/(\d+)/.exec(url ?? '');
    return match ? Number(match[1]) : undefined;
}

/**
 * Keeps only the newest check of each name. GitHub returns one check run for each attempt,
 * so a job that ran again shows two times without this filter. A newer check run has a larger ID.
 */
export function latestChecks(checks: readonly CheckRun[]): CheckRun[] {
    const newest = new Map<string, CheckRun>();
    for (const check of checks) {
        const key = `${check.isStatus ? 'status' : 'check'}:${check.name}`;
        const current = newest.get(key);
        if (!current || check.id > current.id) {
            newest.set(key, check);
        }
    }
    return [...newest.values()];
}

/** The pull request and CI state of a branch, for the worktree list. */
export interface BranchSummary {
    number: number;
    title?: string;
    url: string;
    /** The head commit of the PR. */
    headSha?: string;
    isDraft: boolean;
    reviewDecision: ReviewDecision;
    /** The combined state of the checks of the PR head: SUCCESS, FAILURE, ERROR, PENDING or EXPECTED. Null without checks. */
    checks: string | null;
    /**
     * The relation of the signed-in user to the PR. "author": the user opened the PR.
     * "involved": the user is an assignee, a requested reviewer, a reviewer or a commenter. Undefined: no relation, or not known.
     */
    viewerRole?: 'author' | 'involved';
}

/** The newest merged pull request of a branch. */
export interface MergedPullRequest {
    number: number;
    title?: string;
    /** The head commit of the pull request when it was merged. */
    headSha: string;
}

/** A summary of the checks of one commit. */
export type CheckSummary = 'success' | 'failure' | 'pending' | 'none';

export function summarizeChecks(checks: readonly CheckRun[]): CheckSummary {
    if (checks.length === 0) {
        return 'none';
    }
    if (checks.some(check => ['failure', 'timed_out', 'cancelled', 'action_required', 'error'].includes(check.conclusion ?? ''))) {
        return 'failure';
    }
    if (checks.some(check => check.status !== 'completed')) {
        return 'pending';
    }
    return 'success';
}

/**
 * Makes a GitHub Actions log easier to read.
 * It removes ANSI escape codes and the timestamp at the start of each line.
 */
export function cleanActionsLog(log: string): string {
    return log
        .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
        .replace(/^﻿/, '')
        .split(/\r?\n/)
        .map(line => line.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/, ''))
        .join('\n');
}

/** Returns the last lines of a log. An agent prompt does not need the full log. */
export function tailLines(text: string, count: number): string {
    const lines = text.split('\n');
    return lines.slice(Math.max(0, lines.length - count)).join('\n');
}

const ATTACHMENT_ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * Finds the signed image URLs in HTML that GitHub rendered, by attachment ID.
 * An image of a private repository is a `github.com/user-attachments` link, which works only with a GitHub
 * login session. The rendered HTML has a signed URL for the same image instead. It is valid for a few minutes.
 */
export function signedImageUrls(html: string[]): Map<string, string> {
    const urls = new Map<string, string>();
    const pattern = new RegExp(`https://private-user-images\\.githubusercontent\\.com/[^"'\\s<>]*?-(${ATTACHMENT_ID})\\.[A-Za-z0-9]+\\?jwt=[^"'\\s<>]+`, 'g');
    for (const text of html) {
        for (const match of text.matchAll(pattern)) {
            urls.set(match[1], match[0].replace(/&amp;/g, '&'));
        }
    }
    return urls;
}

/** Replaces each `github.com/user-attachments/assets/<id>` link that has a signed URL with that URL. */
export function withSignedImages(text: string, urls: Map<string, string>): string {
    if (urls.size === 0) {
        return text;
    }
    return text.replace(new RegExp(`https://github\\.com/user-attachments/assets/(${ATTACHMENT_ID})`, 'g'), (link, id: string) => urls.get(id) ?? link);
}

/**
 * Replaces each `:shortcode:` of a GitHub emoji with the emoji, for example ":warning:" → "⚠️".
 * Text in code spans and code blocks does not change. An unknown shortcode, or text such as "10:30:00", does not change.
 */
export function withEmoji(text: string): string {
    if (!text.includes(':')) {
        return text;
    }
    return text
        .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/)
        .map((part, index) => (index % 2 === 1 ? part : part.replace(/:([a-z0-9_+-]+):/gi, (code, name: string) => EMOJI_SHORTCODES[name] ?? code)))
        .join('');
}
