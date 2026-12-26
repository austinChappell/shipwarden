import { ipcMain, shell } from 'electron';
import { IpcChannels } from '@shared/api';
import type {
    MergeMethod,
    NewPullRequest,
    PendingComment,
    PullRequestChange,
    PullRequestFile,
    PullRequestFilter,
    PullRequestInto,
    ReactionContent,
    RepoRef,
    RepoTarget,
    ReviewEvent
} from '@shared/github';
import type { ReviewProviderChange, ReviewProviderKind } from '@shared/review-providers';
import type { Snooze } from '@shared/snooze';
import { stackEntryFrom } from '@shared/pr-stack';
import { pullRequestMergeQueue, pullRequestStack } from '../source-host';
import type { Services } from '../services';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import { approvalTargetOf, isWebUrl, newPullRequestOf, onlyStrings, optionalString, repoRefOf } from './args';

/** Registers the IPC handlers of the pull requests, the pipelines and the review providers (GitHub and Azure DevOps). */
export function registerGitHubIpc({
    reviewProviders,
    seen,
    snoozes,
    stats,
    hostRepoRefs,
    projectWorktrees
}: Pick<Services, 'reviewProviders' | 'seen' | 'snoozes' | 'stats' | 'hostRepoRefs' | 'projectWorktrees'>): void {
    // Each call goes to the provider of its target: Azure DevOps for a worktree with an Azure Repos remote or for an
    // Azure reference, else GitHub.
    const host = (target: RepoTarget) => reviewProviders.for(target);
    // A write with the code host token of this Mac for a path on an SSH host uses only the saved repository of the
    // project repository. A process on the host can change the "origin" remote. The reads for the window have no check. The
    // automation engine and the prompts with checks (`check-prompts.ts`) call `githubCheckHostRepo` before their data goes to
    // an agent on the host.
    const checkHostRepo = (target: unknown, pullRequestUrl?: string) =>
        hostRepoRefs.checkTarget(target, worktree => projectWorktrees.repoOf(worktree), pullRequestUrl);
    ipcMain.handle(IpcChannels.githubStatus, (_event, root: string) => reviewProviders.branchStatus(root));
    ipcMain.handle(IpcChannels.githubBranchSummaries, (_event, repoPath: string) => reviewProviders.branchSummaries(repoPath));
    ipcMain.handle(IpcChannels.githubMergedBranches, (_event, repoPath: string) => reviewProviders.mergedBranches(String(repoPath)));
    ipcMain.handle(IpcChannels.githubCheckHostRepo, (_event, root: unknown, pullRequestUrl?: unknown) =>
        checkHostRepo(root, pullRequestUrl === undefined ? undefined : String(pullRequestUrl))
    );
    ipcMain.handle(IpcChannels.githubCreatePullRequest, async (_event, root: string, request: NewPullRequest) => {
        await checkHostRepo(root);
        return (await host(root)).createPullRequest(root, newPullRequestOf(request));
    });
    ipcMain.handle(IpcChannels.githubSetPullRequestInto, async (_event, root: string, into: PullRequestInto) => {
        if (into !== 'parent' && into !== 'origin') throw new Error('The pull request target is not valid.');
        await checkHostRepo(root);
        const target = await host(String(root));
        if (!target.setPullRequestInto) throw new Error('This host has no forks.');
        return target.setPullRequestInto(String(root), into);
    });
    ipcMain.handle(IpcChannels.githubFiles, async (_event, target: RepoTarget, number: number) => (await host(target)).pullRequestFiles(target, number));
    ipcMain.handle(IpcChannels.githubCommitFiles, async (_event, target: RepoTarget, sha: string) => {
        if (typeof sha !== 'string' || !/^[0-9a-f]{4,64}$/i.test(sha)) throw new Error('The commit SHA is not valid.');
        return (await host(target)).commitFiles(target, sha);
    });
    ipcMain.handle(IpcChannels.githubFileVersions, async (_event, target: RepoTarget, file: PullRequestFile, baseSha: string, headSha: string) =>
        (await host(target)).fileVersions(target, file, baseSha, headSha)
    );
    ipcMain.handle(
        IpcChannels.githubSubmitReview,
        async (_event, target: RepoTarget, number: number, headSha: string, reviewEvent: ReviewEvent, body: string, comments: PendingComment[]) => {
            await checkHostRepo(target);
            return (await host(target)).submitReview(target, number, headSha, reviewEvent, body, comments);
        }
    );
    ipcMain.handle(IpcChannels.githubReply, async (_event, target: RepoTarget, number: number, commentId: number, body: string) => {
        await checkHostRepo(target);
        return (await host(target)).replyToComment(target, number, commentId, body);
    });
    ipcMain.handle(
        IpcChannels.githubSetReaction,
        async (_event, target: RepoTarget, number: number, subjectId: string, content: ReactionContent, on: boolean) => {
            await checkHostRepo(target);
            return (await host(target)).setReaction(target, number, subjectId, content, on);
        }
    );
    ipcMain.handle(IpcChannels.githubEditHistory, async (_event, target: RepoTarget, subjectId: unknown) => {
        const source = await host(target);
        return source.editHistory ? source.editHistory(target, String(subjectId)) : { count: 0, edits: [] };
    });
    ipcMain.handle(IpcChannels.githubSetThreadResolved, async (_event, target: RepoTarget, threadId: string, resolved: boolean) => {
        await checkHostRepo(target);
        return (await host(target)).setThreadResolved(threadId, resolved);
    });
    ipcMain.handle(IpcChannels.githubMerge, async (_event, target: RepoTarget, number: number, headSha: string, method: MergeMethod) => {
        await checkHostRepo(target);
        const result = await (await host(target)).merge(target, number, headSha, method);
        stats.merged(target, number, method);
        return result;
    });
    ipcMain.handle(IpcChannels.githubChecks, async (_event, target: RepoTarget, sha: string) => (await host(target)).checks(target, sha));
    ipcMain.handle(IpcChannels.githubJobProgress, async (_event, target: RepoTarget, jobId: number) => (await host(target)).jobProgress(target, Number(jobId)));
    ipcMain.handle(IpcChannels.githubJobLog, async (_event, target: RepoTarget, jobId: number) => (await host(target)).jobLog(target, jobId));
    ipcMain.handle(IpcChannels.githubSaveJobLog, async (_event, target: RepoTarget, jobId: number) => (await host(target)).saveJobLog(target, jobId));
    ipcMain.handle(IpcChannels.githubRerunJob, async (_event, target: RepoTarget, jobId: number) => {
        await checkHostRepo(target);
        return (await host(target)).rerunJob(target, jobId);
    });
    ipcMain.handle(IpcChannels.githubRerunFailedJobs, async (_event, target: RepoTarget, runId: number) => {
        await checkHostRepo(target);
        return (await host(target)).rerunFailedJobs(target, runId);
    });
    ipcMain.handle(IpcChannels.githubWorkflows, async (_event, target: RepoTarget, ref: string) => (await host(target)).workflows(target, ref));
    ipcMain.handle(IpcChannels.githubDispatchWorkflow, async (_event, target: RepoTarget, workflowId: number, ref: string, inputs?: Record<string, string>) => {
        await checkHostRepo(target);
        return (await host(target)).dispatchWorkflow(target, workflowId, ref, inputs && typeof inputs === 'object' ? inputs : undefined);
    });
    ipcMain.handle(IpcChannels.githubWorkflowRuns, async (_event, target: RepoTarget, workflowId?: number) =>
        (await host(target)).workflowRuns(target, typeof workflowId === 'number' ? workflowId : undefined)
    );
    ipcMain.handle(IpcChannels.githubRunJobs, async (_event, target: RepoTarget, runId: number) => (await host(target)).runJobs(target, Number(runId)));
    ipcMain.handle(IpcChannels.githubWorkflowJobs, async (_event, target: RepoTarget, path: unknown, sha: unknown) => {
        const source = await host(target);
        return source.workflowJobs && typeof path === 'string' && typeof sha === 'string' ? source.workflowJobs(target, path, sha) : null;
    });
    ipcMain.handle(IpcChannels.githubWorkflowRun, async (_event, target: RepoTarget, runId: number) => {
        const source = await host(target);
        return source.workflowRun ? source.workflowRun(target, Number(runId)) : null;
    });
    ipcMain.handle(IpcChannels.githubCancelRun, async (_event, target: RepoTarget, runId: number) => {
        await checkHostRepo(target);
        return (await host(target)).cancelRun(target, Number(runId));
    });
    ipcMain.handle(IpcChannels.githubRerunRun, async (_event, target: RepoTarget, runId: number) => {
        await checkHostRepo(target);
        return (await host(target)).rerunRun(target, Number(runId));
    });
    ipcMain.handle(IpcChannels.githubBranches, async (_event, target: RepoTarget) => (await host(target)).branches(target));
    ipcMain.handle(IpcChannels.githubPullRequest, async (_event, target: RepoTarget, number: number) => (await host(target)).pullRequest(target, number));
    ipcMain.handle(IpcChannels.githubSetFileViewed, async (_event, target: RepoTarget, pullRequestId: string, path: string, viewed: boolean) => {
        await checkHostRepo(target);
        return (await host(target)).setFileViewed(pullRequestId, path, viewed);
    });
    ipcMain.handle(IpcChannels.githubPullRequestCandidates, async (_event, target: RepoTarget) => (await host(target)).pullRequestCandidates(target));
    ipcMain.handle(IpcChannels.githubIssueReferences, async (_event, target: RepoTarget, query: unknown) =>
        (await host(target)).issueReferences(target, String(query ?? '').slice(0, 100))
    );
    ipcMain.handle(IpcChannels.githubPullRequestStack, async (_event, target: RepoTarget, current: unknown) => {
        const entry = stackEntryFrom(current);
        if (!entry) throw new Error('The pull request of the stack is not valid.');
        return pullRequestStack(await host(target), target, entry);
    });
    ipcMain.handle(IpcChannels.githubMergeQueue, async (_event, target: RepoTarget, branch: unknown) => {
        if (typeof branch !== 'string' || !branch) throw new Error('The branch of the merge queue is not valid.');
        return pullRequestMergeQueue(await host(target), target, branch);
    });
    ipcMain.handle(IpcChannels.githubIssueReference, async (_event, target: RepoTarget, number: number) =>
        (await host(target)).issueReference(target, Number(number))
    );
    ipcMain.handle(IpcChannels.githubChangePullRequest, async (_event, target: RepoTarget, number: number, change: PullRequestChange) => {
        await checkHostRepo(target);
        return (await host(target)).changePullRequest(target, number, change);
    });
    ipcMain.handle(IpcChannels.reviewProvidersList, () => reviewProviders.list());
    ipcMain.handle(IpcChannels.reviewProvidersAdd, (_event, kind: ReviewProviderKind, name: string) => reviewProviders.add(kind, String(name ?? '')));
    ipcMain.handle(IpcChannels.reviewProvidersUpdate, (_event, id: string, change: ReviewProviderChange) => reviewProviders.update(String(id), change ?? {}));
    ipcMain.handle(IpcChannels.reviewProvidersRemove, (_event, id: string) => reviewProviders.remove(String(id)));
    ipcMain.handle(IpcChannels.reviewProvidersSaveToken, (_event, id: string, token: string) => reviewProviders.saveToken(String(id), token));
    ipcMain.handle(IpcChannels.reviewProvidersClearToken, (_event, id: string) => reviewProviders.clearToken(String(id)));
    ipcMain.handle(IpcChannels.reviewProvidersTokenSource, (_event, id: string) => reviewProviders.tokenSource(String(id)));
    ipcMain.handle(IpcChannels.reviewProvidersTest, (_event, id: string, organization?: string) =>
        reviewProviders.test(String(id), optionalString(organization))
    );
    ipcMain.handle(IpcChannels.reviewProvidersGitHubOwners, (_event, id: string) => reviewProviders.githubOwners(String(id)));
    ipcMain.handle(IpcChannels.githubRepositories, () => reviewProviders.repositories());
    // A failed read on an SSH host is an error, not "no remote": the page must not take the folder for a folder that is
    // not a clone. A folder without an "origin" remote gives null.
    ipcMain.handle(IpcChannels.githubRepoOf, (_event, root: string) => {
        const path = String(root);
        const read = reviewProviders.repoFor(path);
        return isRemoteWorkspacePath(path) ? read : read.catch(() => null);
    });
    ipcMain.handle(IpcChannels.githubDashboardPullRequests, () => reviewProviders.dashboardPullRequests());
    ipcMain.handle(IpcChannels.githubDashboardComments, () => reviewProviders.dashboardComments());
    ipcMain.handle(IpcChannels.githubDashboardApprovals, () => reviewProviders.dashboardApprovals());
    ipcMain.handle(IpcChannels.githubApprovePipeline, (_event, target) => reviewProviders.approvePipeline(approvalTargetOf(target)));
    ipcMain.handle(IpcChannels.seenKeys, () => seen.keys());
    ipcMain.handle(IpcChannels.seenMark, (_event, keys: unknown) => seen.mark(onlyStrings(keys)));
    ipcMain.handle(IpcChannels.snoozesList, () => snoozes.list());
    ipcMain.handle(IpcChannels.snoozesSet, (_event, key: unknown, snooze: unknown) =>
        // The store checks the shape of the snooze and ignores bad data.
        snoozes.set(String(key), snooze === null ? null : (snooze as Snooze))
    );
    ipcMain.handle(IpcChannels.githubRepoPullRequests, (_event, repo: RepoRef) => reviewProviders.repoPullRequests(repoRefOf(repo)));
    ipcMain.handle(IpcChannels.githubPullRequests, (_event, repo: RepoRef, filter: PullRequestFilter, query?: string) =>
        reviewProviders.pullRequests(repoRefOf(repo), filter, optionalString(query))
    );
    ipcMain.on(IpcChannels.githubOpenInBrowser, (_event, url: string) => {
        // Commit statuses and task descriptions can link to other services, so any web URL is permitted.
        if (isWebUrl(url)) {
            shell.openExternal(url);
        }
    });
}
