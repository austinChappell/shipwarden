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
    type QueueState
} from '@shared/task-queue';
import { HostSettle, type HostWaits } from '@shared/host-wait';
import type { TerminalSession } from '@shared/terminal';
import { isRemoteWorkspacePath } from '@shared/workspace-path';

/** The part of the queue store that the runner uses. `QueueStore` has this shape. */
export interface HeadlessQueueStore {
    get(): Promise<QueueState>;
    save(state: QueueState): Promise<QueueState>;
}

export interface HeadlessQueueOptions {
    store: HeadlessQueueStore;
    sessions(): Promise<TerminalSession[]>;
    /** The newest branch summaries by repository. The "pull request" mode finishes an item with a pull request. */
    summaries(): Record<string, Record<string, BranchSummary>>;
    /** The checks of the SSH hosts. */
    hosts: HostWaits;
    /** Makes the branch name of the task of an item. */
    taskBranch(item: QueueItem): Promise<string>;
    /** Rejects when the branch already has a worktree on the SSH host of the repository, or when the host does not answer. */
    checkNewBranch(repoPath: string, branch: string): Promise<void>;
    /**
     * Makes the worktree of the task and starts its agent. Throws an error with a message. With `branch`, the worktree is on
     * that branch. With `reuse`, the task uses the worktree that an earlier try made on it.
     */
    startTask(item: QueueItem, branch?: string, reuse?: boolean): Promise<{ worktree: { path: string; branch?: string }; session: TerminalSession }>;
    now?: () => number;
    log?: (message: string) => void;
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Runs the task queue in the background helper while ShipWarden is closed. It uses the scheduler of
 * `@shared/task-queue`, the same as the runner of the page. Each round reads the queue file, finishes the items whose
 * agent finished, and starts the next items up to the limit. The usage budget of Settings › Agents needs the usage
 * data of the app, so the helper does not check it.
 */
export class HeadlessQueue {
    private readonly options: HeadlessQueueOptions;
    private readonly now: () => number;
    private startedAt = 0;
    /** The running items whose host connected a moment ago. */
    private readonly hostSettle = new HostSettle();
    private started = false;
    private round: Promise<void> | undefined;

    constructor(options: HeadlessQueueOptions) {
        this.options = options;
        this.now = options.now ?? Date.now;
    }

    /** True when the queue has running items in the "pull request" mode. The poller then loads their summaries. */
    async reposToWatch(): Promise<string[]> {
        const state = await this.options.store.get();
        if (state.settings.finishWhen !== 'pullRequest') return [];
        return [...new Set(state.items.filter(item => item.status === 'running').map(item => item.repoPath))];
    }

    /** A start that did not end when the last owner stopped goes back to the queue. */
    async start(): Promise<void> {
        if (this.started) return;
        this.started = true;
        this.startedAt = this.now();
        await this.change(state => recoverQueue(state, this.now()));
    }

    /** Stops the rounds. Waits for the round that runs now, so a start does not stay "starting". */
    async stop(): Promise<void> {
        this.started = false;
        await this.round;
    }

    /** Runs one round. A call during a round waits for that round. */
    tick(): Promise<void> {
        if (!this.started) return Promise.resolve();
        this.round ??= this.runRound().finally(() => {
            this.round = undefined;
        });
        return this.round;
    }

    private async runRound(): Promise<void> {
        try {
            await this.finishItems();
            await this.startItems();
        } catch (error) {
            this.options.log?.(`A round of the queue failed: ${errorText(error)}`);
        }
    }

    private async change(change: (state: QueueState) => QueueState): Promise<QueueState> {
        const before = await this.options.store.get();
        const next = change(before);
        return next === before ? before : this.options.store.save(next);
    }

    private async finishItems(): Promise<void> {
        const now = this.now();
        // The waits come before the list: a host that connects between them can be missing from the list.
        const hostWaits = await queueHostWaits(await this.options.store.get(), this.options.hosts);
        const sessions = await this.options.sessions();
        const summaries = this.options.summaries();
        for (const id of hostWaits.keys()) this.hostSettle.waits(id, now);
        // Just after the start, the session list can still miss the agents that kept working. Do not count them as exited yet.
        const settling = now - this.startedAt < START_GRACE_MS;
        await this.change(state => {
            let next = state;
            for (const item of state.items) {
                if (item.status !== 'running' || hostWaits.has(item.id)) continue;
                const seen = observeQueueAgent(item, sessions, summaries, now, session => ({
                    state: session.agentState,
                    at: session.agentStateAt,
                    lastOutput: session.lastActiveAt
                }));
                if ((settling || this.hostSettle.settling(item.id, now)) && !seen.alive) continue;
                const reason = finishReason(item, seen, state.settings, now);
                if (reason) next = markFinished(next, item.id, reason, now);
            }
            return next;
        });
    }

    private async startItems(): Promise<void> {
        const state = await this.options.store.get();
        const hostWaits = await queueHostWaits(state, this.options.hosts);
        const plan = nextStarts(state, this.now(), undefined, hostWaits, this.hostSettle.releases(hostWaits.keys(), this.now()));
        // The starts run one after the other. Two git worktree commands at the same time can fail on the same repository.
        for (const item of plan.items) {
            if (!this.started) return;
            await this.change(state => markStarting(state, item.id, this.now()));
            try {
                // The item keeps the branch before a start on a host, so the next try finds the worktree that the host made.
                const branch = item.startBranch ?? (isRemoteWorkspacePath(item.repoPath) ? await this.options.taskBranch(item) : undefined);
                // A worktree that exists before the first start is not from this item. Its agent must not get the prompt.
                if (branch && item.startBranch === undefined) await this.options.checkNewBranch(item.repoPath, branch);
                if (branch) await this.change(current => markStartBranch(current, item.id, branch));
                const { worktree, session } = await this.options.startTask(item, branch, item.startBranch !== undefined);
                await this.change(state =>
                    markStarted(
                        state,
                        item.id,
                        { worktreePath: worktree.path, ...(worktree.branch ? { branch: worktree.branch } : {}), sessionId: session.id },
                        this.now()
                    )
                );
            } catch (error) {
                if (await this.options.hosts.down(item.repoPath, 'task')) {
                    await this.change(current => markStartWaiting(current, item.id, this.now()));
                    continue;
                }
                // The worktree is from this item. The next start uses it.
                const keptBranch = error instanceof AgentStartError ? error.branch : undefined;
                this.options.log?.(`${item.task.key ?? item.task.title} did not start: ${errorText(error)}`);
                await this.change(state => markStartFailed(state, item.id, errorText(error), this.now(), keptBranch));
            }
        }
    }
}
