import type {
    BranchStatus,
    BranchSummary,
    CheckRun,
    CommitFiles,
    EditHistory,
    FileVersions,
    IssueReference,
    JobProgress,
    MergedPullRequest,
    MergeMethod,
    NewPullRequest,
    PendingComment,
    PullRequest,
    PullRequestCandidates,
    PullRequestChange,
    PullRequestFile,
    PullRequestInto,
    ReactionContent,
    RepoRef,
    RepoTarget,
    ReviewEvent,
    SourceHostKind,
    Workflow
} from '@shared/github';
import type { WorkflowRun } from '@shared/pipelines';
import { walkStack, type PullRequestStack, type StackPullRequest, type StackStep } from '@shared/pr-stack';
import type { MergeQueue } from '@shared/merge-queue';
import type { WorkflowJobSpec } from '@shared/workflow-graph';
import { GitHubError } from './github/github-client';
import type { GitHubService } from './github/github-service';
import type { UploadFile } from './screenshots/screenshot-upload';

/**
 * A service that keeps repositories, pull requests and pipelines, for example GitHub or Azure DevOps.
 * The IPC handlers call the host of the target, so the page uses one API for all hosts.
 * A target is a worktree path or a GitHub repository of the Review view.
 */
export interface SourceHost {
    readonly kind: SourceHostKind;
    /** Removes the cached remote of a worktree, so the next call reads the "origin" remote again. */
    forgetRemote(root: string): void;
    /** Returns the branch, its pull request and the commit for checks. Returns null when the worktree has no remote of this host. */
    branchStatus(root: string): Promise<BranchStatus | null>;
    branchSummaries(root: string): Promise<Record<string, BranchSummary>>;
    /** Returns the newest merged pull request of each branch, from the recently merged pull requests. One request. */
    mergedBranches(root: string): Promise<Record<string, MergedPullRequest>>;
    /** Creates a pull request from the branch of the worktree. Returns its number. */
    createPullRequest(root: string, request: NewPullRequest): Promise<number>;
    /** Selects the repository that gets the pull requests of a fork. Only a host with forks has this method. */
    setPullRequestInto?(root: string, into: PullRequestInto): Promise<void>;
    pullRequest(target: RepoTarget, number: number): Promise<PullRequest>;
    pullRequestFiles(target: RepoTarget, number: number): Promise<PullRequestFile[]>;
    setFileViewed(pullRequestId: string, path: string, viewed: boolean): Promise<void>;
    /** Returns the changed files of one commit and its first parent, for the diff of one commit. */
    commitFiles(target: RepoTarget, sha: string): Promise<CommitFiles>;
    fileVersions(target: RepoTarget, file: PullRequestFile, baseSha: string, headSha: string): Promise<FileVersions>;
    submitReview(target: RepoTarget, number: number, headSha: string, event: ReviewEvent, body: string, comments: PendingComment[]): Promise<void>;
    replyToComment(target: RepoTarget, number: number, commentId: number, body: string): Promise<void>;
    setThreadResolved(threadId: string, resolved: boolean): Promise<void>;
    /**
     * Adds (`on`) or removes a reaction of the user to a comment or a review. `subjectId` is the `id` of the item.
     * The host accepts only the reactions in `PullRequest.reactionKinds`.
     */
    setReaction(target: RepoTarget, number: number, subjectId: string, content: ReactionContent, on: boolean): Promise<void>;
    /**
     * Returns the versions of the text of a comment, a review, or a pull request. `subjectId` is the `id` of the item.
     * Only a host with an edit history has this method.
     */
    editHistory?(target: RepoTarget, subjectId: string): Promise<EditHistory>;
    merge(target: RepoTarget, number: number, headSha: string, method: MergeMethod): Promise<void>;
    changePullRequest(target: RepoTarget, number: number, change: PullRequestChange): Promise<void>;
    pullRequestCandidates(target: RepoTarget): Promise<PullRequestCandidates>;
    /** The issues and the pull requests that match a "#" reference in a comment. A host without this feature returns an empty list. */
    issueReferences(target: RepoTarget, query: string): Promise<IssueReference[]>;
    /**
     * Returns the pull request whose head branch is `down`, and the open pull requests whose base branch is `up`, for
     * the stack of a pull request. Only a host with stacks has this method. Null skips that side.
     */
    stackStep?(target: RepoTarget, down: string | null, up: string | null): Promise<StackStep>;
    /**
     * Returns the merge queue of a base branch, the next to merge first. Returns null when the branch has no merge
     * queue. Only a host with merge queues has this method.
     */
    mergeQueue?(target: RepoTarget, branch: string): Promise<MergeQueue | null>;
    /** The issue or the pull request with the number. A host without this feature returns null. */
    issueReference(target: RepoTarget, number: number): Promise<IssueReference | null>;
    checks(target: RepoTarget, sha: string): Promise<CheckRun[]>;
    jobProgress(target: RepoTarget, jobId: number): Promise<JobProgress>;
    jobLog(target: RepoTarget, jobId: number): Promise<string>;
    saveJobLog(target: RepoTarget, jobId: number): Promise<string>;
    rerunJob(target: RepoTarget, jobId: number): Promise<void>;
    rerunFailedJobs(target: RepoTarget, runId: number): Promise<void>;
    workflows(target: RepoTarget, ref: string): Promise<Workflow[]>;
    dispatchWorkflow(target: RepoTarget, workflowId: number, ref: string, inputs?: Record<string, string>): Promise<void>;
    workflowRuns(target: RepoTarget, workflowId?: number): Promise<WorkflowRun[]>;
    runJobs(target: RepoTarget, runId: number): Promise<CheckRun[]>;
    /**
     * Returns the jobs of a workflow file at a commit, with their needs, for the graph of a run. Only a host with
     * workflow files has this method. Returns null when the file is not found.
     */
    workflowJobs?(target: RepoTarget, path: string, sha: string): Promise<WorkflowJobSpec[] | null>;
    /** Returns one workflow run, for the graph of the checks of a commit. Only a host with workflow files has this method. */
    workflowRun?(target: RepoTarget, runId: number): Promise<WorkflowRun>;
    cancelRun(target: RepoTarget, runId: number): Promise<void>;
    rerunRun(target: RepoTarget, runId: number): Promise<void>;
    branches(target: RepoTarget): Promise<string[]>;
    /**
     * Uploads the screenshot images, builds the comment with their addresses, and adds the comment to the pull request.
     * `body` gets the address of each file, in the order of the files. Returns the address of the comment when it is known.
     */
    postScreenshots?(target: RepoTarget, number: number, files: UploadFile[], body: (urls: string[]) => string): Promise<string | undefined>;
}

/** Adapts `GitHubService`, which takes a repository, to `SourceHost`, which takes a target. */
export class GitHubHost implements SourceHost {
    readonly kind = 'github' as const;

    constructor(
        private readonly github: GitHubService,
        private readonly repoOf: (target: RepoTarget) => Promise<RepoRef>
    ) {}

    forgetRemote(root: string) {
        this.github.forgetRemote(root);
    }
    branchStatus(root: string) {
        return this.github.branchStatus(root);
    }
    branchSummaries(root: string) {
        return this.github.branchSummaries(root);
    }
    mergedBranches(root: string) {
        return this.github.mergedBranches(root);
    }
    createPullRequest(root: string, request: NewPullRequest) {
        return this.github.createPullRequest(root, request);
    }
    setPullRequestInto(root: string, into: PullRequestInto) {
        return this.github.setPullRequestInto(root, into);
    }
    async pullRequest(target: RepoTarget, number: number) {
        return this.github.pullRequest(await this.repoOf(target), number);
    }
    async pullRequestFiles(target: RepoTarget, number: number) {
        return this.github.pullRequestFiles(await this.repoOf(target), number);
    }
    setFileViewed(pullRequestId: string, path: string, viewed: boolean) {
        return this.github.setFileViewed(pullRequestId, path, viewed);
    }
    async commitFiles(target: RepoTarget, sha: string) {
        return this.github.commitFiles(await this.repoOf(target), sha);
    }
    async fileVersions(target: RepoTarget, file: PullRequestFile, baseSha: string, headSha: string) {
        return this.github.fileVersions(await this.repoOf(target), file, baseSha, headSha);
    }
    async submitReview(target: RepoTarget, number: number, headSha: string, event: ReviewEvent, body: string, comments: PendingComment[]) {
        return this.github.submitReview(await this.repoOf(target), number, headSha, event, body, comments);
    }
    async replyToComment(target: RepoTarget, number: number, commentId: number, body: string) {
        return this.github.replyToComment(await this.repoOf(target), number, commentId, body);
    }
    setThreadResolved(threadId: string, resolved: boolean) {
        return this.github.setThreadResolved(threadId, resolved);
    }
    editHistory(_target: RepoTarget, subjectId: string) {
        return this.github.editHistory(subjectId);
    }
    setReaction(_target: RepoTarget, _number: number, subjectId: string, content: ReactionContent, on: boolean) {
        return this.github.setReaction(subjectId, content, on);
    }
    async merge(target: RepoTarget, number: number, headSha: string, method: MergeMethod) {
        return this.github.merge(await this.repoOf(target), number, headSha, method);
    }
    async changePullRequest(target: RepoTarget, number: number, change: PullRequestChange) {
        return this.github.changePullRequest(await this.repoOf(target), number, change);
    }
    async pullRequestCandidates(target: RepoTarget) {
        return this.github.pullRequestCandidates(await this.repoOf(target));
    }
    async issueReferences(target: RepoTarget, query: string) {
        return this.github.issueReferences(await this.repoOf(target), query);
    }
    async issueReference(target: RepoTarget, number: number) {
        return this.github.issueReference(await this.repoOf(target), number);
    }
    async checks(target: RepoTarget, sha: string) {
        try {
            return await this.github.checks(await this.repoOf(target), sha);
        } catch (err) {
            // A worktree of a fork reads the checks from the parent. The parent does not have a commit that has no pull request yet.
            if (typeof target === 'string' && err instanceof GitHubError && err.status === 422) return [];
            throw err;
        }
    }
    async jobProgress(target: RepoTarget, jobId: number) {
        return this.github.jobProgress(await this.repoOf(target), jobId);
    }
    async jobLog(target: RepoTarget, jobId: number) {
        return this.github.jobLog(await this.repoOf(target), jobId);
    }
    async saveJobLog(target: RepoTarget, jobId: number) {
        return this.github.saveJobLog(await this.repoOf(target), jobId);
    }
    async rerunJob(target: RepoTarget, jobId: number) {
        return this.github.rerunJob(await this.repoOf(target), jobId);
    }
    async rerunFailedJobs(target: RepoTarget, runId: number) {
        return this.github.rerunFailedJobs(await this.repoOf(target), runId);
    }
    async workflows(target: RepoTarget, ref: string) {
        return this.github.workflows(await this.repoOf(target), ref);
    }
    async dispatchWorkflow(target: RepoTarget, workflowId: number, ref: string, inputs?: Record<string, string>) {
        return this.github.dispatchWorkflow(await this.repoOf(target), workflowId, ref, inputs);
    }
    async workflowRuns(target: RepoTarget, workflowId?: number) {
        return this.github.workflowRuns(await this.repoOf(target), workflowId);
    }
    async runJobs(target: RepoTarget, runId: number) {
        return this.github.runJobs(await this.repoOf(target), runId);
    }
    async workflowRun(target: RepoTarget, runId: number) {
        return this.github.workflowRun(await this.repoOf(target), runId);
    }
    async stackStep(target: RepoTarget, down: string | null, up: string | null) {
        return this.github.stackStep(await this.repoOf(target), down, up);
    }
    async mergeQueue(target: RepoTarget, branch: string) {
        return this.github.mergeQueue(await this.repoOf(target), branch);
    }
    async workflowJobs(target: RepoTarget, path: string, sha: string) {
        return this.github.workflowJobs(await this.repoOf(target), path, sha);
    }
    async cancelRun(target: RepoTarget, runId: number) {
        return this.github.cancelRun(await this.repoOf(target), runId);
    }
    async rerunRun(target: RepoTarget, runId: number) {
        return this.github.rerunRun(await this.repoOf(target), runId);
    }
    async branches(target: RepoTarget) {
        return this.github.branches(await this.repoOf(target));
    }
    async postScreenshots(target: RepoTarget, number: number, files: UploadFile[], body: (urls: string[]) => string) {
        return this.github.postScreenshots(await this.repoOf(target), number, files, body);
    }
}

/**
 * Returns the stack of a pull request: the pull requests below and above it, the bottom first. A host without stacks
 * returns null. The page and the operation `pr.stack` both use this function.
 */
export async function pullRequestStack(host: SourceHost, target: RepoTarget, current: StackPullRequest): Promise<PullRequestStack | null> {
    const step = host.stackStep?.bind(host);
    return step ? walkStack(current, (down, up) => step(target, down, up)) : null;
}

/**
 * Returns the merge queue of a base branch, the next to merge first. Returns null when the branch has no merge queue,
 * or when the host has no merge queues. The page and the operation `pr.queue` both use this function.
 */
export async function pullRequestMergeQueue(host: SourceHost, target: RepoTarget, branch: string): Promise<MergeQueue | null> {
    return host.mergeQueue ? host.mergeQueue(target, branch) : null;
}
