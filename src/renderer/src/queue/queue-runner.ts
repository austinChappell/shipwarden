import type { AgentMode } from '@shared/agent-modes';
import type { AgentUpdate } from '@shared/agents';
import type { BranchSummary } from '@shared/github';
import {
    AgentStartError,
    finishReason,
    markFinished,
    markStarted,
    markStartBranch,
    markStartFailed,
    markStarting,
    markStartWaiting,
    nextStarts,
    observeQueueAgent,
    queueHostWaits,
    recoverQueue,
    START_GRACE_MS,
    type QueueItem,
    type StartCheck
} from '@shared/task-queue';
import { taskPrompt, type Task } from '@shared/tasks';
import type { TerminalSession } from '@shared/terminal';
import { checkNewBranch, HostSettle } from '@shared/host-wait';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import type { Worktree } from '@shared/worktrees';
import { remoteHosts } from '../hosts/host-queries';
import { agentStateStore } from '../terminal/agent-state-store';
import { outputActivity } from '../terminal/output-activity';
import { budgetWait } from '../usage-budget';
import { errorText } from '../util';
import { cachedQueue, changeQueue, queueQuery } from './queue-queries';
import { queryClient } from '../query-client';

const api = window.shipwarden;

/** The functions of the app that the runner uses. They do not show dialogs or banners. They throw an error with a message. */
export interface QueueRunnerActions {
    /** The start of "Start in worktree" without the dialog: the branch template, the worktree, the link, and the agent. */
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
}

/** The newest state of the app. App gives it to the runner at each render. */
export interface QueueRunnerContext {
    /** False until the settings loaded. The runner does nothing before. */
    ready: boolean;
    sessions: TerminalSession[];
    /** The open pull requests by repository and head branch. */
    summaries: Record<string, Record<string, BranchSummary>>;
    actions: QueueRunnerActions;
}

/**
 * Runs the task queue while the app is open. The scheduler is in `@shared/task-queue`. This class gives it what the
 * app sees, starts the items that it selects, and saves each change.
 *
 * Each round does 2 steps:
 * 1. A running item whose agent finished (see `finishReason`) becomes "done". Its place is free.
 * 2. The next queued items start, up to the limit. Each start uses the start code of "Start in worktree".
 */
export class QueueRunner {
    private context: QueueRunnerContext | undefined;
    private started = false;
    /** The time of the first ready state. */
    private startedAt = 0;
    /** The running items whose host connected a moment ago. */
    private readonly hostSettle = new HostSettle();
    /** The running items that do not use a place now, because their SSH host is away for a long time. The Queue page reads it. */
    released: ReadonlySet<string> = new Set();
    private ticking = false;
    /** True when a new round must follow the round that runs now. */
    private again = false;
    private soon: ReturnType<typeof setTimeout> | undefined;

    /**
     * The check before each start. It returns why the queue must wait, or undefined. It checks the usage budget of
     * Settings › Agents for the agent of the item. Each item that a check stops stays queued, and the next round checks
     * again. The timer of `useQueueRunner` runs a round every 30 seconds, so the queue continues after the reset.
     */
    canStart: StartCheck = item => budgetWait(item.agentId, item.repoPath);

    /** Gives the runner the newest state of the app. The first ready state recovers the queue that the app read. */
    setContext(context: QueueRunnerContext): void {
        this.context = context;
        if (context.ready && !this.started) {
            this.started = true;
            this.startedAt = Date.now();
            void this.recover();
        }
    }

    private get ready(): QueueRunnerContext | undefined {
        return this.context?.ready && this.started ? this.context : undefined;
    }

    /** A start that did not end when the app stopped goes back to the queue. Then the first round runs. */
    private async recover(): Promise<void> {
        try {
            await changeQueue(state => recoverQueue(state, Date.now()));
        } catch (error) {
            console.warn(`[queue] The queue did not load: ${errorText(error)}`);
        }
        await this.tick();
    }

    /** A new agent state. An agent of the queue that stops its work can free a place. */
    onAgentState(sessionId: string, update: AgentUpdate): void {
        if (!this.ready || update.state === 'working') return;
        if (!cachedQueue().items.some(item => item.status === 'running' && item.sessionId === sessionId)) return;
        clearTimeout(this.soon);
        // Wait a moment: the agent can start a new turn at once, for example after a queued message.
        this.soon = setTimeout(() => void this.tick(), 2000);
    }

    /** Runs one round. A call during a round runs one more round after it. */
    async tick(): Promise<void> {
        if (!this.ready) return;
        if (this.ticking) {
            this.again = true;
            return;
        }
        this.ticking = true;
        try {
            do {
                this.again = false;
                const context = this.ready;
                if (!context) return;
                await this.finishItems(context);
                await this.startItems(context);
            } while (this.again);
        } catch (error) {
            console.warn(`[queue] A round of the queue failed: ${errorText(error)}`);
        } finally {
            this.ticking = false;
        }
    }

    private async finishItems(context: QueueRunnerContext): Promise<void> {
        const now = Date.now();
        const hostWaits = await queueHostWaits(cachedQueue(), remoteHosts);
        for (const id of hostWaits.keys()) this.hostSettle.waits(id, now);
        // Just after the start of the app, the session list can still miss the agents that kept working. Do not count
        // them as exited yet.
        const settling = now - this.startedAt < START_GRACE_MS;
        await changeQueue(state => {
            let next = state;
            for (const item of state.items) {
                if (item.status !== 'running' || hostWaits.has(item.id)) continue;
                const seen = observeQueueAgent(item, context.sessions, context.summaries, now, session => {
                    const update = agentStateStore.getSnapshot().get(session.id);
                    return { state: update?.state ?? session.agentState, at: update?.at, lastOutput: outputActivity.get(session.id) ?? session.lastActiveAt };
                });
                if ((settling || this.hostSettle.settling(item.id, now)) && !seen.alive) continue;
                const reason = finishReason(item, seen, state.settings, now);
                if (reason) next = markFinished(next, item.id, reason, now);
            }
            return next;
        });
    }

    private async startItems(context: QueueRunnerContext): Promise<void> {
        await queryClient.ensureQueryData(queueQuery);
        const hostWaits = await queueHostWaits(cachedQueue(), remoteHosts);
        this.released = this.hostSettle.releases(hostWaits.keys(), Date.now());
        const plan = nextStarts(cachedQueue(), Date.now(), this.canStart, hostWaits, this.released);
        // The starts run one after the other. Two git worktree commands at the same time can fail on the same repository.
        for (const item of plan.items) {
            await changeQueue(state => markStarting(state, item.id, Date.now()));
            await this.start(context, item);
        }
    }

    private async start(context: QueueRunnerContext, item: QueueItem): Promise<void> {
        try {
            // The item keeps the branch before a start on a host, so the next try finds the worktree that the host made.
            const branch =
                item.startBranch ??
                (isRemoteWorkspacePath(item.repoPath) ? (await context.actions.suggestTaskBranch(item.task, item.repoPath)).branch : undefined);
            // A worktree that exists before the first start is not from this item. Its agent must not get the prompt.
            if (branch && item.startBranch === undefined) await checkNewBranch(item.repoPath, branch, api.worktrees.list);
            if (branch) await changeQueue(state => markStartBranch(state, item.id, branch));
            const { worktree, session } = await context.actions.startTaskQuietly(
                item.task,
                item.connectionId,
                item.pluginId,
                item.repoPath,
                branch => taskPrompt(item.task, branch),
                item.agentId,
                undefined,
                undefined,
                branch,
                item.startBranch !== undefined
            );
            await changeQueue(state =>
                markStarted(
                    state,
                    item.id,
                    { worktreePath: worktree.path, ...(worktree.branch ? { branch: worktree.branch } : {}), sessionId: session.id },
                    Date.now()
                )
            );
        } catch (error) {
            if (await remoteHosts.down(item.repoPath, 'task')) {
                await changeQueue(state => markStartWaiting(state, item.id, Date.now()));
                return;
            }
            console.warn(`[queue] ${item.task.key ?? item.task.title} did not start: ${errorText(error)}`);
            // The worktree is from this item. The next start uses it.
            const keptBranch = error instanceof AgentStartError ? error.branch : undefined;
            await changeQueue(state => markStartFailed(state, item.id, errorText(error), Date.now(), keptBranch));
        }
    }
}

/** The one runner of the app. */
export const queueRunner = new QueueRunner();
