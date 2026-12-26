import { parseGitHubRemote, parsePullRequestUrl, type RepoRef } from '@shared/github';
import { originForCache, type RunGit } from '../git/repo-git';
import type { GitHubService } from '../github/github-service';
import type { HostRepoRefs } from '../hosts/host-repo-refs';
import type { HelperAutomationsOptions } from './helper-automations';

/**
 * Returns the function that reads the GitHub repository of the "origin" remote of a folder, for `HostRepoRefs`. The app
 * saves the repository of this remote. `GitHubService.repoFor` gives the parent for a fork, so it is not the same value.
 * There is no cache, so each check sees the remote of that moment. It rejects when the host does not answer.
 */
export function originRepo(git: RunGit): (root: string) => Promise<RepoRef | null> {
    return async root => parseGitHubRemote(await originForCache(folder => git(folder, ['remote', 'get-url', 'origin']), root)) ?? null;
}

/**
 * The GitHub requests of the automations in the background helper. The data of a pull request and its checks can go into
 * the prompt of an agent on an SSH host. A process on the host can change the "origin" remote. So the engine calls
 * `checkHostRepo` before the data of a pull request goes to a host, and `checks` and `jobLog` make the same check: they
 * compare the remote with the saved repository, and fail when they are different. The summaries have no check, because the
 * task queue uses them only to find a pull request.
 * For a path on a host, the checks and the logs come from the repository of the pull request. For a fork, that is
 * usually the parent. The check permits only the saved repository and its parent.
 * `refs` reads the saved repositories again for each request, because the app changes them.
 */
export function helperGitHub(
    github: Pick<GitHubService, 'repoFor' | 'branchSummaries' | 'checks' | 'saveJobLog' | 'jobLog'>,
    refs: () => Pick<HostRepoRefs, 'check'>
): HelperAutomationsOptions['github'] {
    const repoOf = async (root: string, projectRepo: string | undefined, pullRequestUrl: string) => {
        const saved = await refs().check(root, projectRepo, pullRequestUrl);
        return saved ? (parsePullRequestUrl(pullRequestUrl)?.repo ?? saved) : github.repoFor(root);
    };
    return {
        checkHostRepo: async (root, projectRepo, pullRequestUrl) => {
            await refs().check(root, projectRepo, pullRequestUrl);
        },
        branchSummaries: root => github.branchSummaries(root),
        checks: async (root, projectRepo, sha, pullRequestUrl) => {
            const repo = await repoOf(root, projectRepo, pullRequestUrl);
            return repo ? github.checks(repo, sha) : [];
        },
        // Only for a worktree on this Mac: an agent on a host cannot read the file.
        saveJobLog: async (root, jobId) => {
            const repo = await github.repoFor(root);
            if (!repo) throw new Error('The worktree has no GitHub repository.');
            return github.saveJobLog(repo, jobId);
        },
        jobLog: async (root, projectRepo, jobId, pullRequestUrl) => {
            const repo = await repoOf(root, projectRepo, pullRequestUrl);
            if (!repo) throw new Error('The worktree has no GitHub repository.');
            return github.jobLog(repo, jobId);
        }
    };
}
