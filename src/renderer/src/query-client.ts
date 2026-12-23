import { QueryClient } from '@tanstack/react-query';

/** The time that loaded data stays fresh. A view that opens in this time shows the data and does not load it again. */
export const STALE_MS = 5 * 60_000;

/**
 * The cache of the loaded data of the views, for the session.
 * A view that opens again shows its cached data immediately. Stale data loads again in the background.
 * Data that a view shows now loads again after STALE_MS. The timer stops when no view shows the data,
 * or when the window is hidden.
 */
export const queryClient = new QueryClient({
    defaultOptions: {
        queries: {
            staleTime: STALE_MS,
            refetchInterval: STALE_MS,
            refetchIntervalInBackground: false,
            // Keep the data for the session. A view that opens after a long time still shows its last data first.
            gcTime: Number.POSITIVE_INFINITY,
            // The views show the error of a failed request, and the user can try again.
            retry: false
        },
        mutations: {
            retry: false
        }
    }
});

/**
 * The first parts of the query keys. Each query key starts with one of these roots, and then adds its own parts.
 * A change can mark all data of a root as stale with one call: `queryClient.invalidateQueries({ queryKey: keyRoots.x })`.
 */
export const keyRoots = {
    /** The Dashboard: pull requests, comments and task activity. */
    dashboard: ['dashboard'],
    /** The GitHub and Azure repositories of the review providers. */
    repositories: ['github', 'repositories'],
    /** The open pull requests of each repository, for the Review view. */
    repoPullRequests: ['github', 'repoPullRequests'],
    /** The GitHub repository of a local repository. */
    repoOf: ['github', 'repoOf'],
    /** The pull request template of the repository of a worktree. */
    pullRequestTemplate: ['git', 'pullRequestTemplate'],
    /** One pull request with its details, threads and timeline. */
    pullRequest: ['github', 'pullRequest'],
    /** The files and the file versions of a pull request. */
    pullRequestFiles: ['github', 'pullRequestFiles'],
    /** The pull requests that a worktree branch can link to. */
    pullRequestCandidates: ['github', 'pullRequestCandidates'],
    /** The issues and the pull requests for a "#" reference in a comment, by repository and query. */
    issueReferences: ['github', 'issueReferences'],
    /** The versions of the text of a comment or a review, by repository, item, and time of the last change. */
    editHistory: ['github', 'editHistory'],
    /** The issue or the pull request with a number, by repository and number. */
    issueReference: ['github', 'issueReference'],
    /** The stack of a pull request, by repository, number, and branches. */
    pullRequestStack: ['github', 'pullRequestStack'],
    /** The merge queue of a base branch, by repository, branch, and the place of the pull request in the queue. */
    mergeQueue: ['github', 'mergeQueue'],
    /** The one-sentence summary of a pull request from an agent, by worktree, number and head commit. The automations use it. */
    pullRequestSummary: ['automations', 'pullRequestSummary'],
    /** The pull request and CI state of each branch of a repository. */
    branchSummaries: ['github', 'branchSummaries'],
    /** The newest merged pull request of each branch of a repository. */
    mergedBranches: ['github', 'mergedBranches'],
    /** The pull request and CI state of one worktree branch. */
    branchStatus: ['github', 'branchStatus'],
    /** The branches of a repository. */
    branches: ['github', 'branches'],
    /** The CI checks of a commit. */
    checks: ['github', 'checks'],
    /** The workflows, workflow runs, run jobs and job logs. */
    workflows: ['github', 'workflows'],
    workflowRuns: ['github', 'workflowRuns'],
    runJobs: ['github', 'runJobs'],
    jobLog: ['github', 'jobLog'],
    /** The review providers (GitHub and Azure DevOps accounts). */
    reviewProviders: ['reviewProviders'],
    /** The task managers, the task plugins and the task data. */
    tasks: ['tasks'],
    /** The usage limits of the agent providers. */
    usage: ['usage'],
    /** The setup checks of the welcome page. They load only on request, and a fix updates one entry. */
    setup: ['setup'],
    /** The state of the app updates. */
    updates: ['updates'],
    /** The state of the network certificates. */
    network: ['network'],
    /** The SSH hosts of Settings › Hosts and the aliases of ~/.ssh/config. Local data: the main process sends each change. */
    hosts: ['hosts'],
    /** The folders and the file information of worktrees on SSH hosts. The watch events of the host patch them. */
    files: ['files'],
    /** The Slack connection state and the Slack channels. Only the channel list asks Slack, when the channel picker opens. */
    slack: ['slack'],
    /** The listening ports of each worktree, for the sidebar. */
    worktreePorts: ['worktreePorts'],
    /** The tokens of each agent session, from the Claude Code transcripts. Local data: no request goes to a service. */
    agentTokens: ['agentTokens'],
    /** The worktrees of each repository folder. Local data: no request goes to a service. */
    worktrees: ['worktrees'],
    /** The changed files of the worktrees of each repository, for the overlap warning. Local data: no request goes to a service. */
    worktreeFiles: ['worktreeFiles'],
    /** The automation files and the run history. Local data: no request goes to a service. */
    automations: ['automations'],
    /** The installed code editors for "Open in editor". Local data: no request goes to a service. */
    editors: ['editors'],
    /** The prompt template files. Local data: no request goes to a service. */
    prompts: ['prompts'],
    /** The keybindings file of the user. Local data: no request goes to a service. */
    keybindings: ['keybindings'],
    /** The app version, the data folder and the login name. Local data: no request goes to a service. */
    appInfo: ['appInfo'],
    /** The path of the notes folder of the Scratch Pad. Local data: no request goes to a service. */
    notesFolder: ['notesFolder'],
    /** The plans of the projects. Local data: no request goes to a service. */
    plans: ['plans'],
    /** The PR groups of the Review view. Local data: no request goes to a service. */
    prGroups: ['prGroups'],
    /** The agent comparisons of the tasks. Local data: no request goes to a service. */
    compare: ['compare'],
    /** The task queue. Local data: no request goes to a service. */
    queue: ['queue'],
    /** The event log of the agent stats. Local data: the main process reads `agent-stats.jsonl`. */
    stats: ['stats'],
    /** The checkpoints of the agent turns in each worktree. Local data: git runs on this Mac. */
    checkpoints: ['checkpoints'],
    /** The screenshots of visual changes of each worktree branch, and their images. Local data: the main process keeps the files. */
    screenshots: ['screenshots'],
    /** The pinned agent sessions. Local data: the main process sends each change. */
    pins: ['pins'],
    /** The approvals of the MCP write tools in each worktree. Local data: the main process sends each change. */
    mcpApprovals: ['mcpApprovals'],
    mcpWatches: ['mcpWatches'],
    /** The state of the `shipwarden` link. Local data: the main process reads the link on this Mac. */
    cliInstall: ['cliInstall'],
    /** The Claude Code sessions of the last 3 days. Local data: the main process reads the transcripts on this Mac. */
    recentSessions: ['recentSessions'],
    /** The search across all Claude Code transcripts. Local data: the main process keeps the index on this Mac. */
    transcriptSearch: ['transcriptSearch'],
    /** The local and remote branches of each repository, for the Branches page. Git runs on this Mac. Only a refresh fetches the remotes. */
    repoBranches: ['repoBranches'],
    /** The changes of a worktree branch since its base, and the file versions. Local data: git runs on this Mac. */
    branchDiff: ['branchDiff'],
    /** The PATH check of each agent command. Local data: no request goes to a service. */
    agentCheck: ['agentCheck'],
    /** The models of each agent command. Each load starts the agent program on this Mac, and the program asks its service. */
    agentModels: ['agentModels']
} as const;

/** The roots that a change to a pull request, a branch or a CI run can make stale. */
const PULL_REQUEST_ROOTS = [
    keyRoots.pullRequest,
    keyRoots.pullRequestFiles,
    keyRoots.branchSummaries,
    keyRoots.mergedBranches,
    keyRoots.branchStatus,
    keyRoots.repoPullRequests,
    keyRoots.checks,
    keyRoots.workflowRuns,
    keyRoots.runJobs,
    keyRoots.dashboard
];

/**
 * Marks the data of all pull requests, branches and CI runs as stale. The data that shows now loads again.
 * This function sends many requests. Use it only as a last resort.
 * After a change, first write the new data into the cache with `setQueryData` or `setQueriesData`.
 * When the new data is not known, mark only the narrowest key as stale.
 */
export function invalidatePullRequestData(): Promise<void> {
    return Promise.all(PULL_REQUEST_ROOTS.map(queryKey => queryClient.invalidateQueries({ queryKey }))).then(() => undefined);
}
