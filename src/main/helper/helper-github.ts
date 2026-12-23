import type { GitHubService } from '../github/github-service';
import type { HostRepoRefs } from '../hosts/host-repo-refs';
import type { HelperAutomationsOptions } from './helper-automations';

/**
 * The GitHub requests of the automations in the background helper. The data of a pull request and its checks can go into
 * the prompt of an agent on an SSH host. A process on the host can change the "origin" remote, so each read for a path on a
 * host first compares the remote with the saved repository. When they are different, the read fails and gives no data.
 * `refs` reads the saved repositories again for each request, because the app changes them.
 */
export function helperGitHub(
    github: Pick<GitHubService, 'repoFor' | 'branchSummaries' | 'checks' | 'saveJobLog' | 'jobLog'>,
    refs: () => Pick<HostRepoRefs, 'check'>
): HelperAutomationsOptions['github'] {
    const repoOf = async (root: string, projectRepo: string | undefined) => (await refs().check(root, projectRepo)) ?? (await github.repoFor(root));
    return {
        branchSummaries: async root => {
            await refs().check(root, root);
            return github.branchSummaries(root);
        },
        checks: async (root, projectRepo, sha) => {
            const repo = await repoOf(root, projectRepo);
            return repo ? github.checks(repo, sha) : [];
        },
        // Only for a worktree on this Mac: an agent on a host cannot read the file.
        saveJobLog: async (root, jobId) => {
            const repo = await github.repoFor(root);
            if (!repo) throw new Error('The worktree has no GitHub repository.');
            return github.saveJobLog(repo, jobId);
        },
        jobLog: async (root, projectRepo, jobId) => {
            const repo = await repoOf(root, projectRepo);
            if (!repo) throw new Error('The worktree has no GitHub repository.');
            return github.jobLog(repo, jobId);
        }
    };
}
