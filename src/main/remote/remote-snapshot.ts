import { basename } from 'path';
import { ciStateOf, idleReasonText } from '@shared/agent-overview';
import type { BranchSummary } from '@shared/github';
import type { HostLink } from '@shared/host-wait';
import type { ProjectsState } from '@shared/projects';
import type { RemoteAgent, RemoteProject, RemoteRepo, RemoteSnapshot, RemoteWorktree } from '@shared/remote';
import { REPO_COLORS, repoDisplayName, type AppSettings } from '@shared/settings';
import type { TaskLink } from '@shared/tasks';
import { runsAgent, type TerminalSession } from '@shared/terminal';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import type { Worktree } from '@shared/worktrees';
import { hostNameOf, type PhoneSession } from './remote-hosts';

/** The pull request summaries of a repository stay for this time, because each load is a GitHub request. */
const PULL_REQUEST_TTL_MS = 60_000;

/** The time that the snapshot waits for an SSH host. A dead link must not delay the local repositories. */
const HOST_ANSWER_MS = 5000;

export interface SnapshotSources {
    projects(): Promise<ProjectsState>;
    worktrees(repo: string): Promise<Worktree[]>;
    settings(): Promise<AppSettings>;
    taskLinks(): Promise<Record<string, TaskLink>>;
    /** The open pull requests of a repository, by branch. */
    pullRequests(repo: string): Promise<Record<string, BranchSummary>>;
    sessions(): Promise<TerminalSession[]>;
    /** The SSH hosts of Settings › Hosts, for the host names. */
    hosts(): Promise<readonly HostLink[]>;
    /** Only the tests change it. */
    hostAnswerMs?: number;
}

/** Rejects when the promise does not settle in time. The work of the promise continues. */
function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('The host did not answer in time.')), ms);
    });
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** The reason of an agent whose SSH host is not connected. */
const HOST_AWAY_REASON = 'No connection to the host';

/**
 * Converts a session to an agent for the phone. `checks` is the check state of the pull request of the agent's
 * worktree (`BranchSummary.checks`), or undefined when it has no pull request or the state is not known.
 * The state of an agent is not known while its SSH host is not connected.
 */
export function agentOf(session: PhoneSession, checks?: string | null, now = Date.now()): RemoteAgent {
    const away = session.hostAway === true;
    const reason = away
        ? HOST_AWAY_REASON
        : idleReasonText({
              agentState: session.agentState,
              waitFor: session.agentWaitFor,
              ci: ciStateOf(checks),
              lastOutputAt: session.lastActiveAt,
              now,
              exited: session.exited,
              exitCode: session.exitCode
          });
    return {
        id: session.id,
        title: session.title,
        worktreePath: session.worktreePath,
        cwd: session.cwd,
        state: away ? undefined : session.agentState,
        message: session.agentMessage,
        prompt: session.agentPrompt,
        stateAt: away ? undefined : session.agentStateAt,
        exited: session.exited,
        ...(reason ? { reason } : {})
    };
}

/** Converts a worktree to a worktree for the phone, with its task and its pull request. */
export function remoteWorktreeOf(worktree: Worktree, settings: Pick<AppSettings, 'worktreeNames'>, link?: TaskLink, pr?: BranchSummary): RemoteWorktree {
    return {
        path: worktree.path,
        branch: worktree.branch,
        name: settings.worktreeNames?.[worktree.path] ?? worktree.branch ?? basename(worktree.path),
        isMain: worktree.isMain,
        ...(link ? { task: { title: link.title, key: link.key, url: link.url } } : {}),
        ...(pr
            ? {
                  pullRequest: {
                      number: pr.number,
                      title: pr.title,
                      url: pr.url,
                      isDraft: pr.isDraft,
                      reviewDecision: pr.reviewDecision,
                      checks: pr.checks,
                      headSha: pr.headSha
                  }
              }
            : {})
    };
}

/** Converts a worktree of a snapshot back. The snapshot does not have the git data, and the phone does not show it. */
function worktreeOf({ path, branch, isMain }: RemoteWorktree): Worktree {
    return { path, ...(branch ? { branch } : {}), head: '', isMain, isBare: false, locked: false, prunable: false };
}

/**
 * Makes the data of the phone's start screen: the projects with their repositories and worktrees, and the agents.
 * A repository that fails (for example a deleted folder) shows with no worktrees. GitHub errors show no pull requests.
 * A repository on an SSH host that does not answer shows its last known worktrees, so the phone keeps the names of its agents.
 */
export class RemoteSnapshotBuilder {
    private readonly pullRequestCache = new Map<string, { at: number; value: Record<string, BranchSummary> }>();
    /** The last worktrees of each repository on an SSH host. */
    private readonly lastWorktrees = new Map<string, Worktree[]>();

    constructor(
        private readonly sources: SnapshotSources,
        private readonly now: () => number = Date.now
    ) {}

    async build(): Promise<Omit<RemoteSnapshot, 'protocol' | 'mac'>> {
        const [state, settings, links, sessions, hosts] = await Promise.all([
            this.sources.projects(),
            this.sources.settings(),
            this.sources.taskLinks().catch(() => ({}) as Record<string, TaskLink>),
            this.sources.sessions().catch(() => [] as TerminalSession[]),
            this.sources.hosts().catch(() => [] as HostLink[])
        ]);
        const repoPaths = [...new Set(state.projects.flatMap(project => project.repos))];
        const repos = new Map(
            await Promise.all(
                repoPaths.map(async repo => {
                    const [worktrees, pullRequests] = await Promise.all([this.worktrees(repo), this.pullRequests(repo)]);
                    const color = settings.repos[repo]?.color;
                    const host = hostNameOf(repo, hosts);
                    return [
                        repo,
                        {
                            path: repo,
                            name: repoDisplayName(settings, repo),
                            ...(color ? { color: REPO_COLORS[color] } : {}),
                            worktrees: worktrees
                                .filter(worktree => !worktree.isBare)
                                .map(worktree =>
                                    remoteWorktreeOf(worktree, settings, links[worktree.path], worktree.branch ? pullRequests[worktree.branch] : undefined)
                                ),
                            ...(host ? { host } : {})
                        }
                    ] as const;
                })
            )
        );
        const projects: RemoteProject[] = state.projects.map(project => ({
            id: project.id,
            name: project.name,
            repos: project.repos
                .map(repo => repos.get(repo))
                .filter(repo => !!repo)
                .map(repo => ({ ...repo, worktrees: [...repo.worktrees] }))
        }));
        const checks = checksByWorktree(projects);
        const now = this.now();
        return {
            projects,
            agents: sessions.filter(session => session.isAgent || runsAgent(session)).map(session => agentOf(session, checkOf(checks, session), now))
        };
    }

    /** Forgets the pull requests of a repository, for example after an approval. */
    invalidate(repo?: string): void {
        if (repo) this.pullRequestCache.delete(repo);
        else this.pullRequestCache.clear();
    }

    /**
     * Uses a snapshot that the other process made, while the connections to the SSH hosts move between the app and the
     * helper. It remembers the worktrees of the hosts for the snapshots of this process. A repository always has its main
     * worktree, so an empty list is from a host that did not answer. It then gets the last known worktrees.
     */
    async merge<T extends { projects: RemoteProject[] }>(snapshot: T): Promise<T> {
        const missing: RemoteRepo[] = [];
        for (const repo of snapshot.projects.flatMap(project => project.repos)) {
            if (!isRemoteWorkspacePath(repo.path)) continue;
            if (repo.worktrees.length === 0) missing.push(repo);
            else this.lastWorktrees.set(repo.path, repo.worktrees.map(worktreeOf));
        }
        if (!missing.some(repo => this.lastWorktrees.has(repo.path))) return snapshot;
        const [settings, links] = await Promise.all([this.sources.settings(), this.sources.taskLinks().catch(() => ({}) as Record<string, TaskLink>)]);
        for (const repo of missing) {
            const last = (this.lastWorktrees.get(repo.path) ?? []).filter(worktree => !worktree.isBare);
            repo.worktrees = last.map(worktree => remoteWorktreeOf(worktree, settings, links[worktree.path]));
        }
        return snapshot;
    }

    private async worktrees(repo: string): Promise<Worktree[]> {
        if (!isRemoteWorkspacePath(repo)) return this.sources.worktrees(repo).catch(() => []);
        const load = this.sources.worktrees(repo).then(list => {
            this.lastWorktrees.set(repo, list);
            return list;
        });
        return inTime(load, this.sources.hostAnswerMs ?? HOST_ANSWER_MS).catch(() => this.lastWorktrees.get(repo) ?? []);
    }

    private async pullRequests(repo: string): Promise<Record<string, BranchSummary>> {
        const cached = this.pullRequestCache.get(repo);
        if (cached && this.now() - cached.at < PULL_REQUEST_TTL_MS) return cached.value;
        try {
            const load = this.sources.pullRequests(repo).then(value => {
                this.pullRequestCache.set(repo, { at: this.now(), value });
                return value;
            });
            // Git reads the "origin" remote on the host. A late answer goes into the cache for the next snapshot.
            return await (isRemoteWorkspacePath(repo) ? inTime(load, this.sources.hostAnswerMs ?? HOST_ANSWER_MS) : load);
        } catch {
            // Without GitHub (no login, no network), the worktrees show without pull requests. Keep old data when it exists.
            return cached?.value ?? {};
        }
    }
}

/** The check state of the pull request of each worktree in a snapshot, by worktree path. */
export function checksByWorktree(projects: readonly RemoteProject[]): Map<string, string | null> {
    const checks = new Map<string, string | null>();
    for (const worktree of projects.flatMap(project => project.repos.flatMap(repo => repo.worktrees))) {
        if (worktree.pullRequest) checks.set(worktree.path, worktree.pullRequest.checks);
    }
    return checks;
}

/** The check state of the pull request of a session's worktree. Undefined when the worktree has no pull request. */
export function checkOf(checks: ReadonlyMap<string, string | null>, session: TerminalSession): string | null | undefined {
    return session.worktreePath ? checks.get(session.worktreePath) : undefined;
}
