import type { NotificationTarget } from '@shared/api';
import type { AgentMode } from '@shared/agent-modes';
import {
    automationMatches,
    branchName,
    flattenActions,
    taskValues,
    usesVariable,
    dueScheduleSlot,
    eventVariables,
    firedKey,
    localDateTime,
    needsRepo,
    renderTemplate,
    tokenLimitReached,
    taskMatchesTrigger,
    taskRepo,
    planUsageReached,
    usageThresholdEvents,
    type Automation,
    type AutomationAction,
    type AutomationEvent,
    type AutomationRun,
    type AutomationSettings,
    type Trigger,
    type TriggerType
} from '@shared/automations';
import { conditionHolds, describeCondition } from '@shared/automation-templates';
import {
    channelLabel,
    checksRunVariables,
    checksVariable,
    clipDetail,
    decideRun,
    describeActions,
    actionNeedsHost,
    holdRun,
    newRunId,
    pullRequestHostPath,
    runHostPath,
    runHttpAction,
    StopRun,
    type RunLog,
    type RunVariables,
    OPEN_RUN_STATES,
    scheduleEvent
} from '@shared/automation-engine';
import {
    agentDoneEvent,
    agentNeedsInputEvent,
    NeedsInputTimers,
    type AgentWait,
    ciFailedEvents,
    closedPullRequests,
    commentEvents,
    conflictEvents,
    mergeCandidates,
    mergedEvent,
    mergedPullRequestOf,
    overlapEvents,
    pullRequestResolver,
    taskEvent,
    taskKey,
    type WorktreePlace
} from '@shared/automation-events';
import type { AgentUpdate } from '@shared/agents';
import type { BranchSummary, CheckRun, MergedPullRequest, RepoRef, RequestedReviewer } from '@shared/github';
import type { NotificationSettings } from '@shared/notifications';
import { linkMatchesTask, pickCollection, type StartStatusResult, type Task, type TaskLink, type TaskPerson, type TaskSource } from '@shared/tasks';
import type { TerminalSession } from '@shared/terminal';
import type { ProviderUsage } from '@shared/usage';
import { budgetWait } from '../usage-budget';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import type { Worktree } from '@shared/worktrees';
import { PEOPLE_STALE_MS } from '../components/tasks/use-assignee-filter';
import { loadTaskList } from '../components/tasks/use-task-list';
import { findFreshTask, taskQueryKeys, type CachedDetail } from '../components/tasks/task-view-logic';
import { collectionsQueryOptions } from '../components/tasks/use-task-source';
import type { DashboardNews } from '../dashboard-store';
import { ciKeys } from '../github/ci-queries';
import { markPullRequestReady, requestReviewer } from '../github/pull-request-mutations';
import { branchStatusKey } from '../github/use-branch-status';
import { keyRoots, queryClient } from '../query-client';
import type { OverlapsByRepo } from '../git/overlap-query';
import { agentStateStore } from '../terminal/agent-state-store';
import { outputActivity } from '../terminal/output-activity';
import { addRunToCache, automationRunsQuery, cachedRunState, patchRunState, replaceRunInCache } from './automation-queries';
import { chatConnectionOf } from './chat-queries';
import { checkNewBranch, HostSettle } from '@shared/host-wait';
import { remoteHosts } from '../hosts/host-queries';
import { queueTask } from '../queue/queue-queries';
import type { McpWatch } from '@shared/mcp';
import { PullRequestWatcher } from './pr-watcher';

const api = window.shipwarden;

/** A "Task matches" automation reads its collection at most one time in this interval. The Dashboard uses the same interval. */
export const TASK_POLL_MS = 5 * 60_000;
/** An agent without hooks is busy while its terminal printed output in this time. */
const QUIET_MS = 10_000;

/** The setting "Remove merged worktrees" reads the merged pull requests of each repository at most one time in this interval. */
export const MERGED_SWEEP_MS = 15 * 60_000;

/** The actions that do not use the worktree of the event. The setting "Remove merged worktrees" does not wait for them. */
const WORKTREE_FREE_ACTIONS: ReadonlySet<AutomationAction['type']> = new Set(['moveTask', 'notify', 'postMessage', 'queueTask', 'requestReview', 'markReady']);

/** A worktree of any project, with its repository folder. */
export interface EnginePlace extends WorktreePlace {
    worktree: Worktree;
}

/** The functions of the app that run the actions. They do not show dialogs or banners. They throw an error with a message. */
export interface EngineActions {
    promptAgent(
        worktree: Pick<Worktree, 'path'>,
        prompt: string,
        target?: { sessionId?: string; agentId?: string; repoPath?: string; mode?: AgentMode }
    ): Promise<TerminalSession>;
    startTaskQuietly(
        task: Task,
        connectionId: string,
        pluginId: string,
        repoPath: string,
        prompt: (branch: string) => string,
        agentId?: string,
        mode?: AgentMode,
        model?: string,
        branchName?: string,
        reuse?: boolean
    ): Promise<{ worktree: Worktree; session: TerminalSession }>;
    /** Makes the branch name of a task, as `startTaskQuietly` does without `branchName`. */
    suggestTaskBranch(task: Task, repoPath: string): Promise<{ branch: string }>;
    /** With `reuse`, a worktree that an earlier try made on the branch gets the prompt. */
    startInNewWorktree(
        repoPath: string,
        branch: string,
        prompt: string,
        agentId?: string,
        mode?: AgentMode,
        model?: string,
        reuse?: boolean
    ): Promise<{ worktree: Worktree; session: TerminalSession }>;
    removeWorktreeQuietly(repoPath: string, worktree: Worktree, deleteBranch: boolean, mergedHead?: string): Promise<string>;
    moveTaskToStatus(task: Task, connectionId: string, status: string): Promise<StartStatusResult>;
}

/** The newest state of the app. App gives it to the engine at each render. */
export interface EngineContext {
    /** False until the automations, the runs and the settings loaded. The engine does nothing before. */
    ready: boolean;
    automations: Automation[];
    settings: AutomationSettings;
    /** True when the worktree setting "Remove merged worktrees" is on. */
    removeMergedWorktrees: boolean;
    notifications: NotificationSettings;
    usage: readonly ProviderUsage[];
    sessions: TerminalSession[];
    places: EnginePlace[];
    /** The open pull requests by repository and head branch. Only the repositories that the engine watches. */
    summaries: Record<string, Record<string, BranchSummary>>;
    links: Record<string, TaskLink>;
    actions: EngineActions;
    /** The watches of the MCP tool watch_pull_request. */
    watches: McpWatch[];
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** The name of a reviewer in the run history: "@login" for a user, the name or the slug for a team. */
function reviewerLabel(reviewer: RequestedReviewer): string {
    return reviewer.kind === 'team' ? `the team ${reviewer.name ?? reviewer.login}` : `@${reviewer.login}`;
}

/**
 * Asks each reviewer for a review of the pull request, one request for each reviewer. A failure for one reviewer (for
 * example the author of the pull request) does not stop the others. The step fails only when all requests fail.
 */
async function requestReviews(target: string | undefined, pr: AutomationEvent['pr'], reviewers: RequestedReviewer[]): Promise<string> {
    if (!pr) throw new Error('The branch has no open pull request.');
    if (!target) throw new Error('The worktree does not exist anymore.');
    const results = await Promise.allSettled(reviewers.map(reviewer => requestReviewer(target, pr, reviewer)));
    const asked = reviewers.filter((_, index) => results[index].status === 'fulfilled').map(reviewerLabel);
    const failed = reviewers.flatMap((reviewer, index) => {
        const result = results[index];
        return result.status === 'rejected' ? [`${reviewerLabel(reviewer)}: ${errorText(result.reason)}`] : [];
    });
    if (asked.length === 0) throw new Error(`GitHub refused the reviewers of #${pr.number}.\n${failed.join('\n')}`);
    const done = `Asked ${asked.join(', ')} for a review of #${pr.number}.`;
    return failed.length > 0 ? `${done}\nGitHub refused:\n${failed.join('\n')}` : done;
}

/** Marks the pull request of the event as ready for review. A pull request that is not a draft stays as it is. */
async function markReady(target: string | undefined, pr: AutomationEvent['pr']): Promise<string> {
    if (!pr) throw new Error('The branch has no open pull request.');
    if (!target) throw new Error('The worktree does not exist anymore.');
    const changed = await markPullRequestReady(target, pr);
    return changed ? `Marked #${pr.number} as ready for review.` : `#${pr.number} is not a draft. Nothing changed.`;
}

/** A file name for a note: the characters that a note name does not accept become spaces. */
function noteFileName(text: string): string {
    return (
        text
            .replace(/[/\\:*?"<>|]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim() || 'Automation'
    );
}

/**
 * Runs the automations while the app is open. It gets events from the data that the app loads already (the branch
 * summaries, the Dashboard refreshes and the agent hooks). It reads task collections and runs schedules on a timer.
 *
 * For each event and each automation that matches, it records a run in the main process. The main process refuses a
 * second run of the same event, also after a restart. Then the run waits for approval, waits for a busy agent, or
 * runs its actions.
 */
export class AutomationEngine {
    private context: EngineContext | undefined;
    private previousSummaries: Record<string, Record<string, BranchSummary>> = {};
    /** The start of the engine. A schedule time before it does not run. */
    private readonly startedAt = Date.now();
    /** When each automation became active (not "off"). A schedule time before it does not run. */
    private readonly activeSince = new Map<string, number>();
    /** The task automations that must record their current list again, because they were "off". */
    private readonly needsSeed = new Set<string>();
    private readonly lastTaskPoll = new Map<string, number>();
    /** The runs whose actions run now. */
    private readonly executing = new Set<string>();
    /** The worktrees of the manual runs, by path. `context.places` does not always contain them. */
    private readonly manualPlaces = new Map<string, EnginePlace>();
    /** The paths of the worktrees that the setting "Remove merged worktrees" removes now. */
    private readonly removing = new Set<string>();
    /** The time of the last sweep of each repository. A worktree that git refused waits for the next sweep. */
    private readonly lastSweep = new Map<string, number>();
    private started = false;
    private ticking = false;
    private heldTimer: ReturnType<typeof setTimeout> | undefined;
    /** The usage of the last `checkUsage`. A new list from the main process starts a new check. */
    private lastUsage: readonly ProviderUsage[] | undefined;
    /** Sends the events of the watched pull requests to their agents (the MCP tool watch_pull_request). */
    private readonly watcher = new PullRequestWatcher({
        send: async (watch, message, pullRequestUrl) => {
            const actions = this.context?.actions;
            if (!actions) throw new Error('The automation engine is not ready.');
            // The message has data of the pull request. See `pullRequestHostPath`.
            if (isRemoteWorkspacePath(watch.worktree)) await api.github.checkHostRepo(watch.worktree, pullRequestUrl);
            await actions.promptAgent({ path: watch.worktree }, message, { sessionId: watch.sessionId });
        },
        end: watch => api.mcp.unwatch(watch.id)
    });
    /** The timers of the "agent.needsInput" automations, one wait for each waiting agent. */
    private readonly needsInput = new NeedsInputTimers((wait, idleFor) => this.onNeedsInput(wait, idleFor));

    /** Gives the engine the newest state of the app. */
    setContext(context: EngineContext): void {
        this.context = context;
        this.watcher.setWatches(context.watches);
        const now = Date.now();
        for (const automation of context.automations) {
            const active = automation.status !== 'off';
            const known = this.activeSince.has(automation.id);
            if (active && !known) {
                this.activeSince.set(automation.id, now);
                // An automation that was off can have tasks that match now. They must not all start agents.
                if (this.started) this.needsSeed.add(automation.id);
            }
            if (!active && known) this.activeSince.delete(automation.id);
        }
        if (context.ready && !this.started) {
            this.started = true;
            void this.recover();
        }
        // The main process sends each new usage. A new list can reach the percent of a "usage.threshold" automation.
        if (context.usage !== this.lastUsage && this.ready) {
            this.lastUsage = context.usage;
            this.checkUsage(context);
        }
    }

    /**
     * Starts the runs of the "usage.threshold" automations: one event for each window at or above the percent. The key
     * of the event has the reset period of the window. The run store refuses a key that fired, so a window fires one
     * time until it resets, also when the usage loads again or the app starts again.
     */
    private checkUsage(context: EngineContext): void {
        const now = Date.now();
        for (const automation of this.active('usage.threshold')) {
            if (automation.trigger.type !== 'usage.threshold') continue;
            const { fired } = cachedRunState();
            const isFired = (key: string) => fired[firedKey(automation.id, { key })] !== undefined;
            for (const event of usageThresholdEvents(context.usage, automation.trigger.percent, now, isFired)) this.dispatch(event, [automation]);
        }
    }

    private get ready(): EngineContext | undefined {
        return this.context?.ready && this.started ? this.context : undefined;
    }

    /** The automations that can run for a trigger. */
    private active(trigger: TriggerType): Automation[] {
        return (this.context?.automations ?? []).filter(automation => automation.status !== 'off' && automation.trigger.type === trigger);
    }

    /**
     * After a start: a run that was "running" when the app closed cannot continue, so it fails. Held and pending runs
     * stay, and the timer tries the held runs again.
     */
    private async recover(): Promise<void> {
        await queryClient.fetchQuery(automationRunsQuery);
        for (const run of cachedRunState().runs.filter(item => item.status === 'running')) {
            await this.update(run.id, { status: 'failed', detail: 'ShipWarden stopped during the run.' });
        }
    }

    /* -------------------------------------------------------------------------------------------------------------- */
    /* Events                                                                                                          */
    /* -------------------------------------------------------------------------------------------------------------- */

    /** New branch summaries: CI failures and merged pull requests. The first summaries of a repository give no events. */
    onSummaries(summaries: Record<string, Record<string, BranchSummary>>): void {
        const context = this.ready;
        const previous = this.previousSummaries;
        this.previousSummaries = { ...previous, ...summaries };
        if (!context) return;
        const now = Date.now();
        const ciRules = this.active('ci.failed');
        const watchCi = ciRules.length > 0 || this.watcher.wants('ci.failed');
        const watchMerges = this.active('pr.merged').length > 0 || context.removeMergedWorktrees;
        const watchClosed = this.watcher.active();
        for (const [repo, after] of Object.entries(summaries)) {
            const before = previous[repo];
            if (!before || before === after) continue;
            if (watchCi) {
                for (const event of ciFailedEvents(repo, before, after, context.places, now)) this.dispatch(event);
            }
            if (watchMerges || watchClosed) {
                for (const closed of closedPullRequests(repo, before, after, context.places)) {
                    if (watchMerges) void this.checkMerged(repo, closed.branch, closed.summary, closed.place as EnginePlace);
                    this.watcher.onClosed(closed.place.worktree.path, closed.summary.number);
                }
            }
        }
    }

    /**
     * A pull request left the open list. One request tells whether it is merged or closed. A merged pull request
     * starts the "pr.merged" automations. Then the setting "Remove merged worktrees" removes the worktree.
     */
    private async checkMerged(repo: string, branch: string, summary: BranchSummary, place: EnginePlace): Promise<void> {
        let event: AutomationEvent;
        try {
            const path = place.worktree.path;
            const status = await queryClient.fetchQuery({ queryKey: branchStatusKey(path), queryFn: () => api.github.status(path), staleTime: 0 });
            const pr = status?.pullRequest;
            if (!pr || pr.number !== summary.number || pr.state !== 'MERGED') return;
            event = mergedEvent(repo, branch, summary, place, Date.now());
        } catch (error) {
            console.warn(`[automations] The state of pull request #${summary.number} did not load: ${errorText(error)}`);
            return;
        }
        this.dispatch(event);
        const context = this.ready;
        if (!context?.removeMergedWorktrees) return;
        // An automation that is on and uses the worktree for this event goes first: an agent action or a "Remove the
        // worktree" action. The sweep removes the worktree later, when no run uses it.
        const automationUsesWorktree = context.automations.some(
            automation =>
                automation.status === 'on' &&
                !context.settings.paused &&
                automationMatches(automation, event) &&
                automation.actions.some(action => !WORKTREE_FREE_ACTIONS.has(action.type))
        );
        if (!automationUsesWorktree && summary.headSha) {
            await this.removeMerged(context, place, { number: summary.number, title: summary.title, headSha: summary.headSha });
        }
    }

    /**
     * The sweep of the setting "Remove merged worktrees". It finds the worktrees whose pull request is merged, also when
     * the merge happened while the app was closed. One request for each repository reads its merged pull requests, at
     * most one time in `MERGED_SWEEP_MS`. A worktree goes away only when its HEAD is the head commit of the merged pull
     * request. A worktree with new commits, or a branch name that a new worktree uses again, stays.
     */
    private async sweepMerged(context: EngineContext): Promise<void> {
        if (!context.removeMergedWorktrees) return;
        const candidates = mergeCandidates(context.places, context.summaries).filter(place => !this.removing.has(place.worktree.path));
        const now = Date.now();
        const repos = [...new Set(candidates.map(place => place.repo))].filter(repo => now - (this.lastSweep.get(repo) ?? 0) >= MERGED_SWEEP_MS);
        for (const repo of repos) {
            this.lastSweep.set(repo, now);
            let merged: Record<string, MergedPullRequest>;
            try {
                merged = await queryClient.fetchQuery({
                    queryKey: [...keyRoots.mergedBranches, repo],
                    queryFn: () => api.github.mergedBranches(repo),
                    staleTime: MERGED_SWEEP_MS
                });
            } catch (error) {
                console.warn(`[worktrees] The merged pull requests of ${repo} did not load: ${errorText(error)}`);
                continue;
            }
            for (const place of candidates.filter(item => item.repo === repo)) {
                const pr = mergedPullRequestOf(place.worktree, merged);
                if (pr) await this.removeMerged(context, place, pr);
            }
        }
    }

    /**
     * Removes the worktree and the local branch of a merged pull request. The worktree stays while an agent in it is
     * busy or an automation run for it is not finished. Git refuses a worktree with uncommitted changes. A branch with
     * commits that are not in the pull request stays.
     */
    private async removeMerged(context: EngineContext, place: EnginePlace, pr: MergedPullRequest): Promise<void> {
        const path = place.worktree.path;
        if (this.removing.has(path)) return;
        const agentWorks = context.sessions.some(session => session.worktreePath === path && session.isAgent && !session.exited && agentBusy(session));
        const runOpen = cachedRunState().runs.some(run => run.worktreePath === path && OPEN_RUN_STATES.has(run.status));
        if (agentWorks || runOpen) return;
        this.removing.add(path);
        try {
            const result = await context.actions.removeWorktreeQuietly(place.repo, place.worktree, true, pr.headSha);
            console.info(`[worktrees] Pull request #${pr.number} is merged. ${result}`);
        } catch (error) {
            console.warn(`[worktrees] Pull request #${pr.number} is merged, but the worktree stays: ${errorText(error)}`);
        } finally {
            this.removing.delete(path);
        }
    }

    /** New Dashboard items: comments, reviews and merge conflicts on pull requests of worktree branches. */
    async onDashboardNews(news: DashboardNews): Promise<void> {
        const context = this.ready;
        if (!context) return;
        const wantComments = (this.active('pr.comment').length > 0 || this.watcher.wants('pr.comment')) && news.prComments.length > 0;
        const wantConflicts = (this.active('pr.conflict').length > 0 || this.watcher.wants('pr.conflict')) && news.myPullRequests.length > 0;
        if (!wantComments && !wantConflicts) return;
        // The GitHub repository of each watched folder. The cache keeps it for the session.
        const remotes: Record<string, RepoRef | null> = {};
        await Promise.all(
            Object.keys(context.summaries).map(async repo => {
                remotes[repo] = await queryClient
                    .fetchQuery({ queryKey: [...keyRoots.repoOf, repo], queryFn: () => api.github.repoOf(repo), staleTime: Number.POSITIVE_INFINITY })
                    .catch(() => null);
            })
        );
        const resolve = pullRequestResolver(remotes, context.summaries, context.places);
        const now = Date.now();
        if (wantComments) commentEvents(news.prComments, resolve, now).forEach(event => this.dispatch(event));
        if (wantConflicts) conflictEvents(news.myPullRequests, resolve, now).forEach(event => this.dispatch(event));
    }

    /**
     * New overlaps of worktree changes, by repository. Each overlap of a worktree starts "worktree.overlap" runs. The
     * key of an event contains the shared files, so the same overlap starts no second run.
     */
    onOverlaps(overlaps: OverlapsByRepo): void {
        const context = this.ready;
        if (!context || this.active('worktree.overlap').length === 0) return;
        const now = Date.now();
        for (const [repo, byPath] of Object.entries(overlaps)) {
            for (const event of overlapEvents(repo, byPath, context.places, now)) this.dispatch(event);
        }
    }

    /**
     * A new agent state. "done" can start an "agent.done" run. "waiting" starts the timers of the "agent.needsInput"
     * runs, and a different state cancels them. A ready agent can take a held run.
     */
    onAgentState(sessionId: string, update: AgentUpdate): void {
        const context = this.ready;
        if (!context) return;
        const idleFors = this.active('agent.needsInput').map(automation =>
            automation.trigger.type === 'agent.needsInput' ? (automation.trigger.idleFor ?? 0) : 0
        );
        this.needsInput.onState(sessionId, update, idleFors);
        if (update.state === 'done' && this.active('agent.done').length > 0) {
            const session = context.sessions.find(item => item.id === sessionId);
            const event = session && agentDoneEvent(session, update, context.places, context.summaries);
            if (event) this.dispatch(event);
        }
        if (update.state === 'done' || update.state === 'exited') {
            void this.endTurns(sessionId, update.at);
        }
        if (update.state === 'done' || update.state === 'idle') {
            // Wait a moment: the agent can start a new turn at once, for example after a queued message.
            clearTimeout(this.heldTimer);
            this.heldTimer = setTimeout(() => void this.retryHeld(), 2000);
        }
    }

    /** A wait of an agent reached the wait time of the "agent.needsInput" automations. */
    private onNeedsInput(wait: AgentWait, idleFor: number): void {
        const context = this.ready;
        if (!context) return;
        const session = context.sessions.find(item => item.id === wait.sessionId && !item.exited);
        const event = session && agentNeedsInputEvent(session, wait, idleFor, context.places, context.summaries);
        if (event) this.dispatch(event);
    }

    /** The timer: schedules, task collections, held runs and merged worktrees. App calls it every 30 seconds. */
    async tick(): Promise<void> {
        const context = this.ready;
        if (!context || this.ticking) return;
        this.ticking = true;
        try {
            await this.runSchedules();
            await this.pollTasks(context);
            await this.retryHeld();
            await this.countOpenTurns(context);
            await this.sweepMerged(context);
        } finally {
            this.ticking = false;
        }
    }

    private async runSchedules(): Promise<void> {
        const now = new Date();
        for (const automation of this.active('schedule')) {
            const trigger = automation.trigger;
            if (trigger.type !== 'schedule') continue;
            const notBefore = Math.max(this.startedAt, this.activeSince.get(automation.id) ?? this.startedAt);
            const slot = dueScheduleSlot(trigger, now, cachedRunState().scheduleRuns[automation.id], notBefore);
            if (!slot) continue;
            const at = slot.getTime();
            await api.automations.setScheduleRun(automation.id, at);
            patchRunState(state => ({ ...state, scheduleRuns: { ...state.scheduleRuns, [automation.id]: at } }));
            this.dispatch(scheduleEvent(automation, slot), [automation]);
        }
    }

    /** Reads the collections of each "Task matches" automation, at most one time in TASK_POLL_MS. */
    private async pollTasks(context: EngineContext): Promise<void> {
        const now = Date.now();
        for (const automation of this.active('task.new')) {
            const trigger = automation.trigger;
            const { connectionId, collections } = automation.binding;
            if (trigger.type !== 'task.new' || !connectionId || !collections?.length) continue;
            if (now - (this.lastTaskPoll.get(automation.id) ?? 0) < TASK_POLL_MS) continue;
            this.lastTaskPoll.set(automation.id, now);
            const reseed = this.needsSeed.has(automation.id);
            // A task can be in two collections, for example a ClickUp task in two lists. It starts one run only.
            const dispatched = new Set<string>();
            let failed = false;
            for (const [index, collection] of collections.entries()) {
                try {
                    await this.pollCollection(context, automation, trigger, connectionId, collection.id, index === 0, reseed, dispatched, now);
                } catch (error) {
                    failed = true;
                    console.warn(`[automations] "${automation.name}" did not read the tasks of ${collection.name ?? collection.id}: ${errorText(error)}`);
                }
            }
            // A collection that failed must record its list on the next poll, so keep the flag.
            if (!failed) this.needsSeed.delete(automation.id);
        }
    }

    /** Reads one collection of a "Task matches" automation and starts a run for each new task that matches. */
    private async pollCollection(
        context: EngineContext,
        automation: Automation,
        trigger: Extract<Trigger, { type: 'task.new' }>,
        connectionId: string,
        collectionId: string,
        first: boolean,
        reseed: boolean,
        dispatched: Set<string>,
        now: number
    ): Promise<void> {
        const request = <T>(method: string, params: unknown) => api.tasks.request(connectionId, method, params) as Promise<T>;
        const { source, tasks } = await loadCollectionTasks(connectionId, collectionId);
        let me: string | undefined;
        if (trigger.assignedToMe && source.capabilities.assignees) {
            const people = await queryClient.fetchQuery({
                queryKey: taskQueryKeys.people(connectionId, collectionId),
                queryFn: () => request<{ people: TaskPerson[]; me?: string }>('people/list', { collection: collectionId }),
                staleTime: PEOPLE_STALE_MS
            });
            me = people.me;
        }
        const links = Object.values(context.links);
        const matches = tasks.filter(task => taskMatchesTrigger(trigger, task, me) && !links.some(link => linkMatchesTask(link, connectionId, task)));
        const state = cachedRunState();
        const scope = `${automation.id}|${collectionId}`;
        // An older version recorded one entry for the automation. That entry is for its first collection.
        const seeded = state.seeded.includes(scope) || (first && state.seeded.includes(automation.id));
        if (!seeded || reseed) {
            // The first list: these tasks were there before the automation. Only later tasks start runs.
            const keys = matches.map(task => taskKey(connectionId, task.id));
            await api.automations.seed(automation.id, keys, scope);
            patchRunState(current => ({
                ...current,
                seeded: [...new Set([...current.seeded, scope])],
                fired: { ...current.fired, ...Object.fromEntries(keys.map(key => [firedKey(automation.id, { key }), now])) }
            }));
            return;
        }
        const needs = needsRepo(automation);
        for (const task of matches) {
            const repoPath = taskRepo(automation.binding, task);
            // A task without a repository waits. It runs when it gets a label with a repository.
            if (needs && !repoPath) continue;
            const event = taskEvent(task, connectionId, source.pluginId, repoPath, now);
            if (dispatched.has(event.key) || state.fired[firedKey(automation.id, event)] !== undefined) continue;
            dispatched.add(event.key);
            this.dispatch(event, [automation]);
        }
    }

    /* -------------------------------------------------------------------------------------------------------------- */
    /* Runs                                                                                                            */
    /* -------------------------------------------------------------------------------------------------------------- */

    /** Starts a run of each matching automation. `only` limits the automations, for an event of one automation. */
    private dispatch(event: AutomationEvent, only?: Automation[]): void {
        for (const automation of only ?? this.context?.automations ?? []) {
            if (automationMatches(automation, event)) void this.fire(automation, event);
        }
        if (!only) this.watcher.onEvent(event);
    }

    private async fire(automation: Automation, event: AutomationEvent): Promise<void> {
        const context = this.ready;
        if (!context) return;
        const run = decideRun(automation, event, cachedRunState(), { settings: context.settings, usage: context.usage, now: Date.now() });
        if (!run) return;
        const claimed = await this.claim(run);
        if (!claimed) return;
        if (claimed.status === 'pending') {
            this.notify(`${automation.name} is waiting for your approval`, event.label, { view: 'automations' });
        } else if (claimed.status === 'running') {
            await this.execute(claimed);
        }
    }

    private async claim(run: AutomationRun): Promise<AutomationRun | null> {
        const claimed = await api.automations.claim(run);
        if (claimed) addRunToCache(claimed);
        return claimed;
    }

    private async update(id: string, change: Parameters<typeof api.automations.updateRun>[1]): Promise<AutomationRun | undefined> {
        const updated = await api.automations.updateRun(id, change);
        if (updated) replaceRunInCache(updated);
        return updated;
    }

    /**
     * Starts a manual run of an automation for an event that `manual*Event` made. The run ignores the trigger, the
     * status "off", the approval, the pause and the limits. A dry-run automation records a dry run only.
     * `place` is the worktree of the event. The engine does not know the worktrees of other projects while no
     * automation is on. With `dryRun`, the run is a dry run for each status, for example a test from the editor.
     */
    async runNow(automationId: string, event: AutomationEvent, place?: EnginePlace, options: { dryRun?: boolean } = {}): Promise<void> {
        const context = this.ready;
        if (!context) throw new Error('The automations did not load yet. Try again in a few seconds.');
        const automation = context.automations.find(item => item.id === automationId);
        if (!automation) throw new Error('The automation does not exist anymore.');
        const when = automation.conditions?.when;
        if (when && !conditionHolds(when, eventVariables(event))) {
            throw new Error(`The conditions of the automation do not agree with ${event.label}: ${describeCondition(when)}.`);
        }
        if (place) this.manualPlaces.set(place.worktree.path, place);
        const now = Date.now();
        const dryRun = options.dryRun || automation.status === 'dry-run';
        const claimed = await this.claim({
            id: newRunId(now),
            automationId: automation.id,
            automationName: automation.name,
            status: dryRun ? 'dry-run' : 'running',
            event: { ...event, manual: true },
            createdAt: now,
            updatedAt: now,
            ...(dryRun ? { detail: `A dry run. The automation would: ${describeActions(automation.actions)}.` } : {}),
            ...(event.worktreePath ? { worktreePath: event.worktreePath } : {})
        });
        if (!claimed) throw new Error('The run did not start. Try again.');
        // Do not wait for the actions. They can take minutes. The run history shows the result and the errors.
        if (!dryRun) void this.execute(claimed);
    }

    /** Runs a pending run that the user approved. */
    async approve(runId: string): Promise<void> {
        const run = cachedRunState().runs.find(item => item.id === runId);
        if (run?.status !== 'pending') return;
        const updated = await this.update(run.id, { status: 'running', detail: '' });
        if (updated) await this.execute(updated);
    }

    /** Stops a pending or held run. Its event does not run again. */
    async skip(runId: string): Promise<void> {
        const run = cachedRunState().runs.find(item => item.id === runId);
        if (run?.status !== 'pending' && run?.status !== 'held') return;
        await this.update(run.id, { status: 'skipped', detail: 'You skipped the run.' });
    }

    /** Tries the held runs again. A run whose agent is ready now runs. */
    private async retryHeld(): Promise<void> {
        for (const run of cachedRunState().runs.filter(item => item.status === 'held')) {
            await this.execute(run);
        }
    }

    /** Returns why the run must wait now, or undefined. */
    private holdReason(context: EngineContext, automation: Automation, run: AutomationRun): string | undefined {
        const actions = flattenActions(automation.actions);
        if (actions.some(action => action.type === 'sendToAgent')) {
            const session = this.agentOf(context, run.event);
            if (session && agentBusy(session)) return 'Waiting for the agent to finish its turn.';
        }
        if (actions.some(action => action.type === 'startAgent')) {
            // The usage budget of Settings › Agents. The run waits and starts after the reset. The text has the clock time
            // only, so the run does not change each minute.
            const repoPath = run.event.repoPath ?? automation.binding.repos?.[0];
            for (const action of actions) {
                const wait = action.type === 'startAgent' ? budgetWait(action.agentId, repoPath) : undefined;
                if (wait) return wait;
            }
            const working = cachedRunState().runs.filter(item => {
                if (item.automationId !== automation.id || item.id === run.id || !item.sessionId) return false;
                const session = context.sessions.find(entry => entry.id === item.sessionId && !entry.exited);
                return !!session && agentBusy(session);
            }).length;
            if (working >= automation.limits.maxRunning) {
                return `Waits until fewer agents of this automation work. ${working} work now, and the limit is ${automation.limits.maxRunning}.`;
            }
        }
        return undefined;
    }

    /** The agent session for a run: the session of an "agent.done" or "agent.needsInput" event, else the agent of the worktree. */
    private agentOf(context: EngineContext, event: AutomationEvent): TerminalSession | undefined {
        if (event.sessionId) {
            const session = context.sessions.find(item => item.id === event.sessionId && !item.exited);
            if (session) return session;
        }
        return context.sessions.find(item => item.worktreePath === event.worktreePath && item.isAgent && !item.exited);
    }

    /** Runs the actions of a run in order. A held run that must still wait stays held. */
    private async execute(run: AutomationRun): Promise<void> {
        const context = this.ready;
        if (!context || this.executing.has(run.id)) return;
        this.executing.add(run.id);
        const log: RunLog = { lines: [], actions: 0 };
        try {
            const automation = context.automations.find(item => item.id === run.automationId);
            if (!automation) {
                await this.update(run.id, { status: 'failed', detail: 'The automation does not exist anymore.' });
                return;
            }
            const manual = run.event.manual === true;
            if (automation.status === 'off' && !manual) {
                await this.update(run.id, { status: 'skipped', detail: 'The automation is off.' });
                return;
            }
            // A held run waited. The usage or the tokens can be above a limit now.
            const overLimit =
                run.status === 'held' && !manual
                    ? (planUsageReached(context.usage, automation, context.settings.pauseAtUsage) ??
                      tokenLimitReached(cachedRunState().runs, automation, context.settings.dailyTokens, Date.now()))
                    : undefined;
            if (overLimit) {
                await this.update(run.id, { status: 'skipped', detail: overLimit });
                return;
            }
            const hostPath = runHostPath(automation, run.event);
            const hostHold = hostPath ? await remoteHosts.wait(hostPath, 'run') : undefined;
            const hold = hostHold ?? this.holdReason(context, automation, run);
            if (hold) {
                const next = holdRun(run, hold, !!hostHold, Date.now());
                if (next.status === 'failed') {
                    await this.fail(run, automation, next.detail);
                } else if (run.status !== 'held' || run.detail !== hold || run.heldSince === undefined) {
                    await this.update(run.id, next);
                }
                return;
            }
            if (run.status !== 'running') await this.update(run.id, { status: 'running', detail: '' });
            // Load the task lists before the actions, so a task lookup reads the cache and the Tasks view has the same data.
            if (looksUpTask(automation, run.event)) await this.hydrateTaskLists(context, automation, run.event);
            const prPath = pullRequestHostPath(automation, run.event);
            if (prPath) await api.github.checkHostRepo(prPath, run.event.pr?.url);
            const extra = await this.extraVariables(context, automation, run.event);
            const variables = { ...extra, values: eventVariables(run.event, extra.values) };
            try {
                await this.runActions(context, automation, run, automation.actions, variables, log);
            } catch (error) {
                if (!(error instanceof StopRun)) throw error;
                log.lines.push(error.detail);
            }
            await this.update(run.id, { status: 'done', detail: clipDetail(log.lines.filter(Boolean).join('\n')) });
        } catch (error) {
            const automation = context.automations.find(item => item.id === run.automationId);
            // A host that went down is not a failure. The run waits, and the timer tries it again. After a finished action,
            // the run fails, because a new try would do that action again.
            const hostPath = automation && log.actions === 0 ? runHostPath(automation, run.event) : undefined;
            const down = hostPath ? await remoteHosts.down(hostPath, 'run') : undefined;
            if (down) {
                const next = holdRun(run, down, true, Date.now());
                if (next.status === 'failed') await this.fail(run, automation, next.detail);
                else await this.update(run.id, next);
                return;
            }
            // Keep the results of the actions that ran before the error.
            await this.fail(run, automation, [...log.lines.filter(Boolean), errorText(error)].join('\n'));
        } finally {
            this.executing.delete(run.id);
        }
    }

    /** Ends the open turns of a session: the agent finished the turn that a run started, or it exited. Then counts their tokens. */
    private async endTurns(sessionId: string, at: number): Promise<void> {
        for (const run of cachedRunState().runs) {
            const turn = run.turn;
            if (turn?.sessionId !== sessionId || turn.to !== undefined || at < turn.from) continue;
            const updated = await this.update(run.id, { turn: { ...turn, to: at } });
            if (updated) await this.countTurn(updated);
        }
    }

    /** The runs whose host connected a moment ago. */
    private readonly hostSettle = new HostSettle();

    /** Counts the tokens of the turns that did not end, and of the ended turns without a last count. */
    private async countOpenTurns(context: EngineContext): Promise<void> {
        const since = Date.now() - 2 * 24 * 3600_000;
        for (const run of cachedRunState().runs) {
            const turn = run.turn;
            if (!turn || turn.counted || run.createdAt < since) continue;
            // A closed tab ends the turn. Its transcript stays, so the last count still works.
            // While a host is offline, its sessions and transcripts are not available. The count continues after the connect.
            if (run.worktreePath && (await remoteHosts.wait(run.worktreePath, 'run'))) this.hostSettle.waits(run.id, Date.now());
            if (this.hostSettle.settling(run.id, Date.now())) continue;
            if (turn.to === undefined && !context.sessions.some(item => item.id === turn.sessionId && !item.exited)) {
                const updated = await this.update(run.id, { turn: { ...turn, to: Date.now() } });
                if (updated) await this.countTurn(updated);
                continue;
            }
            await this.countTurn(run);
        }
    }

    /**
     * Counts the tokens of the turn of a run in the transcript of its session. Only Claude Code and Codex sessions have a transcript.
     * A count after the end of the turn is the last one.
     */
    private async countTurn(run: AutomationRun): Promise<void> {
        const turn = run.turn;
        if (!turn) return;
        const transcript =
            agentStateStore.getSnapshot().get(turn.sessionId)?.transcript ?? this.context?.sessions.find(item => item.id === turn.sessionId)?.agentTranscript;
        const done = turn.to !== undefined;
        if (!transcript) {
            if (done) await this.update(run.id, { turn: { ...turn, counted: true } });
            return;
        }
        try {
            const { tokens, cacheReads } = await api.automations.countTokens(transcript, turn.from, turn.to);
            if (tokens !== run.tokens || cacheReads !== run.cacheReads || done) {
                await this.update(run.id, { tokens, cacheReads, ...(done ? { turn: { ...turn, counted: true } } : {}) });
            }
        } catch (error) {
            console.warn(`[automations] The tokens of a run were not counted: ${errorText(error)}`);
            if (done) await this.update(run.id, { turn: { ...turn, counted: true } });
        }
    }

    private async fail(run: AutomationRun, automation: Automation | undefined, detail: string): Promise<void> {
        await this.update(run.id, { status: 'failed', detail: clipDetail(detail) });
        this.notify(`${automation?.name ?? run.automationName} failed`, detail, { view: 'automations' });
    }

    /**
     * The variables that need a request: the failed checks of a pull request, with the paths of their saved logs, the
     * details of the task of a worktree, and the summary of a pull request. They load only when a text of the
     * automation uses them.
     */
    private async extraVariables(context: EngineContext, automation: Automation, event: AutomationEvent): Promise<RunVariables> {
        const [task, checks, summary] = await Promise.all([
            this.linkedTaskVariables(context, automation, event),
            this.checkVariables(automation, event),
            this.summaryVariables(automation, event)
        ]);
        return { values: { ...task, ...checks.values, ...summary }, agentValues: checks.agentValues };
    }

    /**
     * The "pr.summary" variable: one sentence from the agent of the repository. The cache keeps the sentence for each
     * commit, so a second run on the same commit does not ask the agent again. A failure does not stop the run. The
     * variable then stays empty.
     */
    private async summaryVariables(automation: Automation, event: AutomationEvent): Promise<Record<string, string>> {
        const pr = event.pr;
        if (!pr || !event.worktreePath || !usesVariable(automation, 'pr.summary')) return {};
        const worktree = event.worktreePath;
        try {
            const result = await queryClient.fetchQuery({
                queryKey: [...keyRoots.pullRequestSummary, worktree, pr.number, pr.headSha ?? null],
                queryFn: () =>
                    api.ask.draft({ id: crypto.randomUUID(), worktree, kind: 'pullRequestSummary', pullRequest: { title: pr.title, body: pr.body } }),
                staleTime: Number.POSITIVE_INFINITY
            });
            return { 'pr.summary': result.text };
        } catch (error) {
            console.warn(`[automations] "${automation.name}" did not get the summary of the pull request: ${errorText(error)}`);
            return {};
        }
    }

    /** The variables of the task of the worktree. A failure does not stop the run. The variables then stay empty. */
    private async linkedTaskVariables(context: EngineContext, automation: Automation, event: AutomationEvent): Promise<Record<string, string | undefined>> {
        const link = event.worktreePath ? context.links[event.worktreePath] : undefined;
        if (event.task || !link || !usesVariable(automation, 'task.')) return {};
        try {
            return taskValues(await linkedTask(link));
        } catch (error) {
            console.warn(`[automations] "${automation.name}" did not load the task of the worktree: ${errorText(error)}`);
            return {};
        }
    }

    private async checkVariables(automation: Automation, event: AutomationEvent): Promise<RunVariables> {
        const canHaveChecks = event.trigger === 'ci.failed' || event.trigger === 'manual';
        if (!canHaveChecks || !usesVariable(automation, 'checks') || !event.worktreePath || !event.pr?.headSha) {
            return { values: {}, agentValues: {} };
        }
        const target = event.worktreePath;
        const sha = event.pr.headSha;
        // The names of the checks and the logs can go to the SSH host. A process on the host can change the "origin" remote,
        // so the check compares the remote with the saved repository before each read. When they are different, the run fails.
        if (isRemoteWorkspacePath(target)) await api.github.checkHostRepo(target);
        const checks = await queryClient.fetchQuery({ queryKey: ciKeys.checks(target, sha), queryFn: () => api.github.checks(target, sha), staleTime: 0 });
        // Without a log, the line has the link of the check.
        const readLog = async (check: CheckRun) => {
            await api.github.checkHostRepo(target);
            return api.github.jobLog(target, check.id);
        };
        return checksRunVariables(
            await checksVariable(
                checks,
                check => api.github.saveJobLog(target, check.id).catch(() => undefined),
                isRemoteWorkspacePath(target) ? check => readLog(check).catch(() => undefined) : undefined
            )
        );
    }

    /** Runs a list of actions in order. An "If" action runs one of its lists. A "Stop" action throws `StopRun`. */
    private async runActions(
        context: EngineContext,
        automation: Automation,
        run: AutomationRun,
        actions: readonly AutomationAction[],
        variables: RunVariables,
        log: RunLog
    ): Promise<void> {
        const { values } = variables;
        for (const action of actions) {
            if (action.type === 'if') {
                const agrees = conditionHolds(action.condition, values);
                log.lines.push(`If ${describeCondition(action.condition)}: ${agrees ? 'yes' : 'no'}.`);
                await this.runActions(context, automation, run, agrees ? action.then : (action.else ?? []), variables, log);
                continue;
            }
            if (action.type === 'stop') {
                const reason = action.reason ? renderTemplate(action.reason, values) : undefined;
                if (action.fail) throw new Error(reason ?? 'A "Stop" action failed the run.');
                throw new StopRun(reason ?? 'A "Stop" action stopped the run.');
            }
            log.lines.push(await this.runAction(context, automation, run, action, variables, log.actions === 0));
            log.actions += 1;
        }
    }

    private async runAction(
        context: EngineContext,
        automation: Automation,
        run: AutomationRun,
        action: AutomationAction,
        variables: RunVariables,
        first: boolean
    ): Promise<string> {
        const { values, agentValues } = variables;
        const event = run.event;
        const place = await this.placeOf(context, event, actionNeedsHost(action.type));
        switch (action.type) {
            case 'sendToAgent': {
                if (!place) throw new Error('The worktree does not exist anymore.');
                const session = await context.actions.promptAgent(place.worktree, renderTemplate(action.prompt, { ...values, ...agentValues }), {
                    ...(event.trigger === 'agent.done' && event.sessionId ? { sessionId: event.sessionId } : {}),
                    repoPath: place.repo,
                    ...(action.mode ? { mode: action.mode } : {})
                });
                await this.update(run.id, { sessionId: session.id, worktreePath: place.worktree.path, turn: { sessionId: session.id, from: turnStart() } });
                return `Sent the prompt to ${session.title} in ${place.worktree.branch ?? place.worktree.path}.`;
            }
            case 'startAgent': {
                const repoPath = event.repoPath ?? automation.binding.repos?.[0];
                if (!repoPath) throw new Error('The automation has no repository. Select one in the editor.');
                // The branch of an earlier try whose host went down. Only the first action of a run can have it.
                const earlier = first ? run.startBranch : undefined;
                const onHost = isRemoteWorkspacePath(repoPath);
                // The run keeps the branch before the start, so the next try finds the worktree that the host made.
                const taskBranch =
                    onHost && event.trigger === 'task.new' && event.task
                        ? (earlier ?? (await context.actions.suggestTaskBranch(event.task, repoPath)).branch)
                        : undefined;
                if (taskBranch && !earlier) await this.keepNewBranch(run, repoPath, taskBranch);
                const started =
                    event.trigger === 'task.new' && event.task && event.connectionId && event.pluginId
                        ? await context.actions.startTaskQuietly(
                              event.task,
                              event.connectionId,
                              event.pluginId,
                              repoPath,
                              branch => renderTemplate(action.prompt, { ...values, ...agentValues, branch }),
                              action.agentId,
                              action.mode,
                              undefined,
                              taskBranch,
                              !!earlier
                          )
                        : await this.startScheduled(context, automation, run, action, repoPath, variables, earlier);
                await this.update(run.id, {
                    sessionId: started.session.id,
                    worktreePath: started.worktree.path,
                    turn: { sessionId: started.session.id, from: turnStart() }
                });
                return `Started ${started.session.title} in a new worktree on ${started.worktree.branch ?? started.worktree.path}.`;
            }
            case 'queueTask': {
                if (!event.task || !event.connectionId || !event.pluginId) throw new Error('The event has no task.');
                const repoPath = event.repoPath ?? automation.binding.repos?.[0];
                if (!repoPath) throw new Error('The automation has no repository. Select one in the editor.');
                const { item, added } = await queueTask({
                    connectionId: event.connectionId,
                    pluginId: event.pluginId,
                    task: event.task,
                    repoPath,
                    ...(action.agentId ? { agentId: action.agentId } : {}),
                    addedBy: automation.name
                });
                const name = item.task.key ?? item.task.title;
                return added ? `Added ${name} to the queue.` : `${name} is in the queue already.`;
            }
            case 'runHeadless': {
                const folder = event.worktreePath ?? event.repoPath ?? automation.binding.repos?.[0];
                if (!folder) throw new Error('The automation has no repository. Select one in the editor.');
                const result = await api.ask.run({
                    id: `automation-${run.id}`,
                    worktree: folder,
                    prompt: renderTemplate(action.prompt, { ...values, ...agentValues }),
                    withTokens: true
                });
                if (result.tokens !== undefined) {
                    const before = cachedRunState().runs.find(item => item.id === run.id);
                    await this.update(run.id, {
                        tokens: (before?.tokens ?? 0) + result.tokens,
                        cacheReads: (before?.cacheReads ?? 0) + (result.cacheReads ?? 0)
                    });
                }
                if (!action.saveNote) return clipDetail(`${result.agent} answered:\n${result.answer}`);
                const { date, time } = localDateTime(new Date());
                const name = `Automations/${noteFileName(automation.name)} ${date} ${time.replace(':', '')}.md`;
                const note = await api.notes.create(name, `# ${automation.name}\n\n_${date} ${time} · ${result.agent}_\n\n${result.answer}\n`);
                await this.update(run.id, { noteName: note.name });
                return `Saved the answer of ${result.agent} in the file "${note.name}".`;
            }
            case 'moveTask':
                return this.moveTask(context, event, action.status);
            case 'removeWorktree': {
                if (!place || !event.repoPath) throw new Error('The worktree does not exist anymore.');
                const busy = context.sessions.find(item => item.worktreePath === place.worktree.path && item.isAgent && !item.exited && agentBusy(item));
                if (busy) throw new Error('An agent is working in the worktree. ShipWarden did not remove it.');
                return context.actions.removeWorktreeQuietly(event.repoPath, place.worktree, action.deleteBranch === true);
            }
            case 'requestReview':
                return requestReviews(place?.worktree.path ?? event.repoPath, event.pr, action.reviewers);
            case 'markReady':
                return markReady(place?.worktree.path ?? event.repoPath, event.pr);
            case 'notify': {
                const target: NotificationTarget =
                    event.worktreePath && place ? { view: 'worktree', worktreePath: event.worktreePath } : { view: 'automations' };
                this.notify(renderTemplate(action.title, values), action.body ? renderTemplate(action.body, values) : event.label, target, true);
                return 'Showed a notification.';
            }
            case 'postMessage': {
                const connectionId = await chatConnectionOf(action.connectionId);
                const text = renderTemplate(action.message, values).trim();
                if (!text) throw new Error('The message is empty after ShipWarden put in the variables.');
                await api.tasks.request(connectionId, 'chat/post', { channel: action.channel.id, text });
                return `Posted a message to ${channelLabel(action.channel)}.`;
            }
            case 'http':
                return runHttpAction(automation, action, values, request => api.automations.http(request));
            case 'if':
            case 'stop':
                // `runActions` runs these actions.
                return '';
        }
    }

    /**
     * The worktree of an event. A worktree on an SSH host is possibly not in the lists yet when its host connected just
     * now. With `needsHost`, the function then reads the list of its repository from the host.
     */
    private async placeOf(context: EngineContext, event: AutomationEvent, needsHost: boolean): Promise<EnginePlace | undefined> {
        const path = event.worktreePath;
        if (!path) return undefined;
        const known = context.places.find(item => item.worktree.path === path) ?? this.manualPlaces.get(path);
        if (known || !needsHost || !event.repoPath || !isRemoteWorkspacePath(path)) return known;
        const repo = event.repoPath;
        const worktree = (await api.worktrees.list(repo)).find(item => item.path === path);
        return worktree ? { repo, worktree } : undefined;
    }

    /**
     * Saves the branch of the first start on an SSH host. A worktree that exists before is not from this run, and its agent
     * must not get the prompt. So the run fails then.
     */
    private async keepNewBranch(run: AutomationRun, repoPath: string, branch: string): Promise<void> {
        await checkNewBranch(repoPath, branch, api.worktrees.list);
        await this.update(run.id, { startBranch: branch });
    }

    /** Makes a worktree for a scheduled run. The branch name comes from the action, with the variables. */
    private async startScheduled(
        context: EngineContext,
        automation: Automation,
        run: AutomationRun,
        action: Extract<AutomationAction, { type: 'startAgent' }>,
        repoPath: string,
        { values, agentValues }: RunVariables,
        earlier: string | undefined
    ) {
        const template = action.branch ?? `automation/${automation.id}-{{date}}-{{time}}`;
        const branch = earlier ?? branchName(renderTemplate(template, { ...values, time: values.time?.replace(':', '') }));
        if (!earlier && isRemoteWorkspacePath(repoPath)) await this.keepNewBranch(run, repoPath, branch);
        return context.actions.startInNewWorktree(
            repoPath,
            branch,
            renderTemplate(action.prompt, { ...values, ...agentValues, branch }),
            action.agentId,
            action.mode,
            undefined,
            !!earlier
        );
    }

    /**
     * Loads the task lists of the connection of the worktree task into the cache: the collections of the automation and
     * the collection of the Tasks view. A list that loaded in the last TASK_POLL_MS does not load again.
     * A failure does not stop the run. The task lookup then asks the task manager for the task.
     */
    private async hydrateTaskLists(context: EngineContext, automation: Automation, event: AutomationEvent): Promise<void> {
        const link = event.worktreePath ? context.links[event.worktreePath] : undefined;
        if (!link) return;
        const connectionId = link.connectionId ?? link.pluginId;
        try {
            const ids = new Set(automation.binding.connectionId === connectionId ? (automation.binding.collections ?? []).map(item => item.id) : []);
            const source = await queryClient.fetchQuery<TaskSource>({
                queryKey: taskQueryKeys.source(connectionId),
                queryFn: () => api.tasks.source(connectionId)
            });
            const collections = await queryClient.fetchQuery(collectionsQueryOptions(connectionId));
            const shown = pickCollection(collections.list, collections.saved, source.capabilities.defaultCollectionOnly);
            if (shown) ids.add(shown);
            await Promise.all([...ids].map(id => loadCollectionTasks(connectionId, id)));
        } catch (error) {
            console.warn(`[automations] "${automation.name}" did not load the task lists: ${errorText(error)}`);
        }
    }

    /** Moves the task of the event, or the task of the worktree. A worktree without a task is not an error. */
    private async moveTask(context: EngineContext, event: AutomationEvent, status: string): Promise<string> {
        let task = event.task;
        let connectionId = event.connectionId;
        if (!task) {
            const link = event.worktreePath ? context.links[event.worktreePath] : undefined;
            if (!link) return 'The worktree has no task, so no task moved.';
            connectionId = link.connectionId ?? link.pluginId;
            task = await linkedTask(link);
        }
        if (!connectionId) return 'The task has no task manager, so it did not move.';
        const name = task.key ?? task.title;
        const result = await context.actions.moveTaskToStatus(task, connectionId, status);
        switch (result) {
            case 'moved':
                return `Moved ${name} to "${status}".`;
            case 'already':
                return `${name} has the status "${status}" already.`;
            case 'missing':
                throw new Error(`The task manager has no status "${status}" for ${name}.`);
            case 'unsupported':
                throw new Error('The task manager cannot change the status of tasks.');
            case 'none':
                return 'No status to move to.';
        }
    }

    /**
     * Shows a notification when Settings › Notifications allows the "Automations" event. A "notify" action (`always`)
     * needs only the main switch of the notifications.
     */
    private notify(title: string, body: string | undefined, target: NotificationTarget, always = false): void {
        const settings = this.context?.notifications;
        if (!settings?.enabled) return;
        const event = settings.events.automation;
        if (!always && !event.enabled) return;
        if (!always && !settings.whenFocused && document.hasFocus()) return;
        api.notifications.show({ title, body: body ? clipDetail(body).slice(0, 300) : undefined, sound: event.sound, target });
    }
}

/**
 * Reads the task source and the tasks of one collection, with the default filter. The Tasks view uses the same keys,
 * so the view shows the new list and sends no request. A list that is newer than TASK_POLL_MS does not load again.
 */
export async function loadCollectionTasks(connectionId: string, collectionId: string): Promise<{ source: TaskSource; tasks: Task[] }> {
    const request = <T>(method: string, params: unknown) => api.tasks.request(connectionId, method, params) as Promise<T>;
    const source = await queryClient.fetchQuery<TaskSource>({
        queryKey: taskQueryKeys.source(connectionId),
        queryFn: () => api.tasks.source(connectionId)
    });
    const filter = source.filters.find(item => item.default)?.id ?? source.filters[0]?.id;
    const tasks = await queryClient.fetchQuery({
        queryKey: taskQueryKeys.list(connectionId, collectionId, filter),
        queryFn: () => loadTaskList(request, collectionId, filter),
        staleTime: TASK_POLL_MS
    });
    return { source, tasks };
}

/** True when an action must find a task that the event does not contain: the task of the worktree. */
function looksUpTask(automation: Automation, event: AutomationEvent): boolean {
    return !event.task && (flattenActions(automation.actions).some(action => action.type === 'moveTask') || usesVariable(automation, 'task.'));
}

/** The task of a worktree link: from the cache, else from the task manager. */
async function linkedTask(link: TaskLink): Promise<Task> {
    const connectionId = link.connectionId ?? link.pluginId;
    return cachedTask(connectionId, link.taskId) ?? ((await api.tasks.request(connectionId, 'tasks/get', { id: link.taskId })) as Task);
}

/**
 * The task from the cache: from a list of the connection, or from the details of the task, if they loaded in the last
 * TASK_POLL_MS. Undefined when the cache has no fresh copy.
 */
function cachedTask(connectionId: string, taskId: string): Task | undefined {
    const cache = queryClient.getQueryCache();
    const lists = cache.findAll({ queryKey: [...keyRoots.tasks, 'list', connectionId] }).map(query => ({
        tasks: query.state.data as Task[] | undefined,
        updatedAt: query.state.dataUpdatedAt,
        invalidated: query.state.isInvalidated
    }));
    const detail = cache.find<CachedDetail>({ queryKey: taskQueryKeys.detail(connectionId, taskId), exact: true });
    if (detail?.state.data) {
        lists.push({ tasks: [detail.state.data.task], updatedAt: detail.state.dataUpdatedAt, invalidated: detail.state.isInvalidated });
    }
    return findFreshTask(lists, taskId, Date.now(), TASK_POLL_MS);
}

/** The start of the turn of a prompt that ShipWarden just sent. A small margin covers the clocks of the agent and the app. */
function turnStart(): number {
    return Date.now() - 2000;
}

/** True while the agent works, starts or waits for an answer. An agent without hooks is busy while it prints output. */
function agentBusy(session: TerminalSession): boolean {
    const state = agentStateStore.getSnapshot().get(session.id)?.state;
    if (state) return state === 'working' || state === 'starting' || state === 'waiting';
    const last = outputActivity.get(session.id);
    return last !== undefined && Date.now() - last < QUIET_MS;
}

export const automationEngine = new AutomationEngine();
