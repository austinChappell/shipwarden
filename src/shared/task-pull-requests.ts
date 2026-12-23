import { parsePullRequestLink, prKey } from './pr-groups';
import { parseRepoId, pullRequestWebUrl, type MergedPullRequest, type RepoRef } from './github';
import type { StatsEvent } from './stats';
import type { Plan } from './plans';
import { linkMatchesTask, type Task, type TaskLink } from './tasks';

/**
 * The links between tasks and pull requests.
 *
 * A task can have many pull requests, for example one in each repository or a stack. A pull request can close many
 * tasks. A link does not need a worktree, so it stays after ShipWarden removes the worktree. The task view shows the
 * progress of each linked pull request, and `task.progress` gives the same data.
 *
 * The links come from:
 * - worktree: a worktree with a task has a pull request on its branch. ShipWarden adds the link automatically, also for
 *   a pull request that a terminal command opened.
 * - plan: a plan step with a task has a pull request.
 * - manual: the user linked the pull request in the task view, or with `task.pr.link`.
 * - agent: an agent linked the pull request with the MCP tool task_pr_link.
 *
 * When the user removes a link, its key goes into `removed`, so the automatic links do not add it again. A manual
 * link of the same pair removes the key from `removed`.
 *
 * The links are local to this Mac, in one file: <app data>/task-pull-requests.json.
 *
 * The functions of this module use no Electron API and no browser API. The main process and the page both use them.
 */

export type LinkSource = 'worktree' | 'plan' | 'manual' | 'agent';

export interface TaskPullRequest {
    task: TaskLink;
    pullRequest: {
        repo: RepoRef;
        number: number;
        url: string;
        title?: string;
    };
    /** The main worktree of the local repository, when ShipWarden knows it. The factory of the task comes from it. */
    repo?: string;
    /** The head branch of the pull request, when ShipWarden knows it. */
    branch?: string;
    /**
     * The worktree that made a "worktree" link. When the user unlinks the worktree from the task, or links it to
     * another task, ShipWarden removes the links of the worktree from the old task.
     */
    worktree?: string;
    source: LinkSource;
    /** The time in milliseconds when ShipWarden made the link. */
    createdAt: number;
}

export interface TaskPullRequestState {
    /** The links by `linkKey`. */
    links: Record<string, TaskPullRequest>;
    /** The keys of the links that the user removed. The automatic links do not add them again. */
    removed: string[];
}

export const EMPTY_LINKS: TaskPullRequestState = { links: {}, removed: [] };

/** The most links that the file keeps. A new link removes the oldest link. */
export const MAX_LINKS = 5000;

/** The key of a task: its connection and its ID. */
export function taskKeyOf(task: Pick<TaskLink, 'connectionId' | 'pluginId' | 'taskId'>): string {
    return `${task.connectionId ?? task.pluginId}:${task.taskId}`;
}

/** The key of a link: the task and the pull request. The names of repositories are not case sensitive. */
export function linkKey(task: Pick<TaskLink, 'connectionId' | 'pluginId' | 'taskId'>, pr: { repo: RepoRef; number: number }): string {
    return `${taskKeyOf(task)}|${prKey(pr).toLowerCase()}`;
}

/** Reads the content of the link file. A wrong value gives no links. */
export function normalizeLinks(value: unknown): TaskPullRequestState {
    const raw = value && typeof value === 'object' ? (value as Partial<TaskPullRequestState>) : {};
    const links = raw.links && typeof raw.links === 'object' ? raw.links : {};
    const removed = Array.isArray(raw.removed) ? raw.removed.filter((key): key is string => typeof key === 'string') : [];
    return { links, removed };
}

/**
 * Adds links. A link that exists keeps its source and its time, and gets the new title, repository, and branch. An
 * automatic link whose key the user removed is not added. A manual or agent link removes its key from `removed`.
 * Returns the same state when nothing changes.
 */
export function withLinks(state: TaskPullRequestState, added: readonly TaskPullRequest[]): TaskPullRequestState {
    let links = state.links;
    let removed = state.removed;
    for (const link of added) {
        const key = linkKey(link.task, link.pullRequest);
        const explicit = link.source === 'manual' || link.source === 'agent';
        if (!explicit && removed.includes(key)) continue;
        if (explicit && removed.includes(key)) removed = removed.filter(item => item !== key);
        const old = links[key];
        const next: TaskPullRequest = old
            ? {
                  ...old,
                  task: { ...old.task, ...link.task },
                  pullRequest: { ...old.pullRequest, ...link.pullRequest },
                  ...(link.repo ? { repo: link.repo } : {}),
                  ...(link.branch ? { branch: link.branch } : {})
              }
            : link;
        if (old && JSON.stringify(old) === JSON.stringify(next)) continue;
        // One copy for all the links. A copy for each link is slow for a large list.
        if (links === state.links) links = { ...links };
        links[key] = next;
    }
    if (links === state.links && removed === state.removed) return state;
    const keys = Object.keys(links);
    if (keys.length > MAX_LINKS) {
        const newest = Object.entries(links)
            .sort(([, a], [, b]) => b.createdAt - a.createdAt)
            .slice(0, MAX_LINKS);
        links = Object.fromEntries(newest);
    }
    return { links, removed };
}

/** Removes a link. Its key goes into `removed`, so the automatic links do not add it again. */
export function withoutLink(state: TaskPullRequestState, key: string): TaskPullRequestState {
    if (!state.links[key] && state.removed.includes(key)) return state;
    const { [key]: _old, ...links } = state.links;
    return { links, removed: state.removed.includes(key) ? state.removed : [...state.removed, key] };
}

/** The pull requests of a task, the oldest link first. A link of an older version can match by the web address of the task. */
export function pullRequestsOfTask(state: TaskPullRequestState, connectionId: string, task: Pick<Task, 'id' | 'url'>): TaskPullRequest[] {
    return Object.values(state.links)
        .filter(link => linkMatchesTask(link.task, connectionId, task))
        .sort((a, b) => a.createdAt - b.createdAt);
}

/** The tasks of a pull request, the oldest link first. */
export function tasksOfPullRequest(state: TaskPullRequestState, pr: { repo: RepoRef; number: number }): TaskPullRequest[] {
    const wanted = prKey(pr).toLowerCase();
    return Object.values(state.links)
        .filter(link => prKey(link.pullRequest).toLowerCase() === wanted)
        .sort((a, b) => a.createdAt - b.createdAt);
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Automatic links                                                                                                    */
/* ------------------------------------------------------------------------------------------------------------------ */

/** A worktree with a task, and the pull request of its branch. */
export interface WorktreePullRequest {
    task: TaskLink;
    /** The worktree folder. */
    worktree: string;
    /** The main worktree of the repository. */
    repo: string;
    branch?: string;
    /** The web address of the pull request. The repository and the number come from it. */
    url: string;
    number: number;
    title?: string;
}

/** The link of a worktree pull request. Undefined when ShipWarden cannot read the web address. */
export function worktreeLink(item: WorktreePullRequest, now: number): TaskPullRequest | undefined {
    const parsed = parsePullRequestLink(item.url);
    if (!parsed) return undefined;
    return {
        task: item.task,
        pullRequest: { repo: parsed.repo, number: item.number, url: item.url, ...(item.title ? { title: item.title } : {}) },
        repo: item.repo,
        ...(item.branch ? { branch: item.branch } : {}),
        worktree: item.worktree,
        source: 'worktree',
        createdAt: now
    };
}

/** The links of the plan steps that have a task and a pull request. */
export function planLinks(plans: readonly Plan[], now: number): TaskPullRequest[] {
    const out: TaskPullRequest[] = [];
    for (const plan of plans) {
        for (const step of plan.steps) {
            if (step.task.kind !== 'existing' || !step.pr) continue;
            const parsed = parsePullRequestLink(step.pr.url);
            if (!parsed) continue;
            out.push({
                task: step.task.link,
                pullRequest: { repo: parsed.repo, number: step.pr.number, url: step.pr.url },
                ...(step.repo ? { repo: step.repo } : {}),
                ...(step.branch ? { branch: step.branch } : {}),
                source: 'plan',
                createdAt: now
            });
        }
    }
    return out;
}

/**
 * The keys of the "worktree" links of a worktree for a task. When the worktree loses the task, these links go away
 * without a mark in `removed`, so a later link of the same worktree and task adds them again.
 */
export function worktreeLinkKeys(state: TaskPullRequestState, worktree: string, task: TaskLink): string[] {
    return Object.entries(state.links)
        .filter(
            ([, link]) =>
                link.source === 'worktree' &&
                link.worktree === worktree &&
                linkMatchesTask(link.task, task.connectionId ?? task.pluginId, { id: task.taskId, url: task.url })
        )
        .map(([key]) => key);
}

/** Removes links without a mark in `removed`. Returns the same state when nothing changes. */
export function withoutLinks(state: TaskPullRequestState, keys: readonly string[]): TaskPullRequestState {
    if (!keys.some(key => state.links[key])) return state;
    const links = { ...state.links };
    for (const key of keys) delete links[key];
    return { links, removed: state.removed };
}

/** The text of a task in the stats log: its key and its title, else its title (see `recordTaskStart`). */
export function statsTaskText(task: Pick<Task, 'key' | 'title'>): string {
    return task.key ? `${task.key} ${task.title}` : task.title;
}

/**
 * The links of a task from the agent stats log, for work that started before the links existed. A "start" line has
 * the worktree and the task. The "ci" and "merge" lines of the same worktree have the pull request. A line counts only
 * between the start of the task and the next start in the same worktree, because a later task can use the same
 * folder. A task with a key matches by the key, because the title can change. The log keeps 90 days.
 */
export function statsLinks(events: readonly StatsEvent[], task: Pick<Task, 'key' | 'title'>, link: TaskLink): TaskPullRequest[] {
    const text = statsTaskText(task);
    const matches = (value: string | undefined) => !!value && (value === text || (!!task.key && value.startsWith(`${task.key} `)));
    const out = new Map<string, TaskPullRequest>();
    const starts = events.filter((event): event is Extract<StatsEvent, { type: 'start' }> => event.type === 'start');
    for (const start of starts) {
        if (!matches(start.task)) continue;
        const next = starts.find(other => other.worktree === start.worktree && other.at > start.at);
        const end = next?.at ?? Number.POSITIVE_INFINITY;
        for (const event of events) {
            if (event.type !== 'ci' && event.type !== 'merge') continue;
            if (event.worktree !== start.worktree || event.at < start.at || event.at >= end) continue;
            const fromUrl = event.type === 'merge' && event.url ? parsePullRequestLink(event.url) : undefined;
            const repo = fromUrl?.repo ?? (event.repo ? parseRepoId(event.repo) : undefined);
            if (!repo?.owner || !repo.name) continue;
            const url = (event.type === 'merge' ? event.url : undefined) ?? pullRequestWebUrl(repo, event.number);
            const key = linkKey(link, { repo, number: event.number });
            if (out.has(key)) continue;
            out.set(key, {
                task: link,
                pullRequest: { repo, number: event.number, url },
                worktree: start.worktree,
                source: 'worktree',
                createdAt: event.at
            });
        }
    }
    return [...out.values()];
}

/** The links of `candidates` that `state` does not have and that the user did not remove. */
export function missingLinks(state: TaskPullRequestState, candidates: readonly TaskPullRequest[]): TaskPullRequest[] {
    return candidates.filter(link => {
        const key = linkKey(link.task, link.pullRequest);
        return !state.links[key] && !state.removed.includes(key);
    });
}

/**
 * The merged pull request of a worktree that ShipWarden removes, from the facts that the caller has. Undefined when
 * the branch has no merged pull request. A merged pull request of the branch name counts only when its head is the
 * head of the worktree, because an older branch can have the same name.
 */
export function mergedPullRequestOf(
    worktree: { head: string },
    current: { state: string; number: number; title?: string; url: string } | null | undefined,
    merged: (MergedPullRequest & { url?: string }) | undefined
): { number: number; title?: string; url?: string } | undefined {
    if (current?.state === 'MERGED') return { number: current.number, ...(current.title ? { title: current.title } : {}), url: current.url };
    if (merged && merged.headSha === worktree.head) return { number: merged.number, ...(merged.title ? { title: merged.title } : {}) };
    return undefined;
}
