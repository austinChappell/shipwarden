import { useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
    targetKey,
    type CommitFiles,
    type DiffSide,
    type FileVersions,
    type PendingComment,
    type PullRequest,
    type PullRequestFile,
    type RepoRef,
    type RepoTarget
} from '@shared/github';
import { agentCommentApplies, reviewBody, withoutAgentTexts, type ParsedReview } from '@shared/agent-review';
import { runReviewSwarm, swarmPlan, type SwarmChoice, type SwarmPlan, type SwarmStep } from '@shared/review-swarm';
import { keyRoots, queryClient } from '../query-client';
import { defaultReviewStrictness, reviewSwarmSettings } from './review-strictness';
import { errorText } from '../util';
import { pluralize } from '@shared/format';
import type { AgentReviewSnapshot } from '@shared/cli';

/** The state of an agent review of a pull request. */
export type AgentReviewState =
    | {
          status: 'running';
          id: string;
          /** The progress for the user, for example "2 of 4 reviewers are done". */
          progress?: string;
          /** All reviewers and check rounds of the review. Missing until the plan is known. */
          steps?: SwarmStep[];
      }
    | {
          status: 'done';
          agent: string;
          comments: number;
          notes: number;
          /** The number of specialist reviewers. 0 or missing: one general review. */
          reviewers?: number;
          /** The number of check rounds that finished. */
          rounds?: number;
          /** The runs that failed. The review does not contain them. */
          failed?: string[];
          /** The number of comments that the review does not show, because their lines changed. */
          outdated?: number;
          /** True when a part of the answer has a wrong format. */
          unreadable?: true;
      }
    | { status: 'error'; error: string };

/**
 * The approval that waits for the agent review. See `approveWhenClean`.
 * - "waiting": the agent review is running.
 * - "sending": the agent review has no comments, and the approval is going out.
 * - "approved": the approval went out.
 * - "held": ShipWarden did not approve. `reason` is a sentence for the user.
 */
export type AutoApproveState = { status: 'waiting' } | { status: 'sending' } | { status: 'approved' } | { status: 'held'; reason: string };

/**
 * Returns who wrote a done agent review, for the status line. A general review gives the agent name. A swarm gives
 * the reviewers and the check rounds, for example "3 reviewers and 1 check round (Claude Code)".
 */
export function agentReviewAuthor(review: Extract<AgentReviewState, { status: 'done' }>): string {
    const parts = [...(review.reviewers ? [pluralize(review.reviewers, 'reviewer')] : []), ...(review.rounds ? [pluralize(review.rounds, 'check round')] : [])];
    return parts.length ? `${parts.join(' and ')} (${review.agent})` : review.agent;
}

/** Returns the agent review of a review state for the CLI and the MCP server. */
export function agentReviewSnapshot(state: ReviewState): AgentReviewSnapshot {
    const review = state.agentReview;
    const comments = state.pending
        .filter(comment => comment.fromReview)
        .map(comment => ({
            path: comment.path,
            line: comment.line,
            side: comment.side,
            ...(comment.reviewer ? { reviewer: comment.reviewer } : {}),
            body: comment.body,
            accepted: !comment.needsDecision
        }));
    const summary = state.agentTexts?.join('\n\n');
    const base = { comments, ...(summary ? { summary } : {}), ...(state.autoApprove ? { autoApprove: state.autoApprove } : {}) };
    if (!review) return { status: hasAgentReview(state) ? 'done' : 'none', ...base };
    if (review.status === 'running') {
        const { progress, steps } = review;
        return { status: 'running', ...(progress ? { progress } : {}), ...(steps ? { steps } : {}), ...base };
    }
    if (review.status === 'error') return { status: 'error', error: review.error, ...base };
    const { status, agent, reviewers, rounds, failed } = review;
    return { status, agent, ...(reviewers ? { reviewers } : {}), ...(rounds ? { rounds } : {}), ...(failed ? { failed } : {}), ...base };
}

/** The choice of the user for one agent review. A missing value uses the settings. */
export type AgentReviewOptions = SwarmChoice;

/** Returns the plan of an agent review of the repositories from the settings and the choice of the user. */
export async function agentReviewPlan(repos: readonly RepoRef[], choice: SwarmChoice = {}): Promise<SwarmPlan> {
    return swarmPlan(await reviewSwarmSettings(repos), choice);
}

export interface ReviewState {
    pending: PendingComment[];
    /** The text of the review that the user writes. It stays when the user changes tabs. */
    body: string;
    /** The review text just after the last agent review added its summary. Submit compares it with `body`. */
    agentBody?: string;
    agentReview?: AgentReviewState;
    /** The texts that agent reviews added to `body`. "Clear agent review" removes them. */
    agentTexts?: string[];
    /** The approval that waits for the agent review, or its result. */
    autoApprove?: AutoApproveState;
}

const EMPTY: ReviewState = { pending: [], body: '' };

/** The query keys of the pull requests in the Review view, and of their files. */
export const reviewKeys = {
    /** One pull request. `invalidatePullRequestData` reaches it. */
    pullRequest: (target: RepoTarget, number: number) => [...keyRoots.pullRequest, targetKey(target), number] as const,
    /** The changed files of a pull request. */
    files: (target: RepoTarget, number: number) => [...keyRoots.pullRequestFiles, targetKey(target), number] as const,
    /** The changed files of one commit. */
    commitFiles: (target: RepoTarget, sha: string) => [...keyRoots.pullRequestFiles, targetKey(target), 'commit', sha] as const,
    /** The base and head text of a file. The text of a commit does not change. */
    fileVersions: (target: RepoTarget, path: string, baseSha: string, headSha: string) =>
        [...keyRoots.pullRequestFiles, targetKey(target), 'versions', path, baseSha, headSha] as const
};

/** The query of one pull request. The query cache keeps it, so a pull request that opens again shows at once. */
export function pullRequestQuery(repo: RepoRef, number: number) {
    return { queryKey: reviewKeys.pullRequest(repo, number), queryFn: () => window.shipwarden.github.pullRequest(repo, number) };
}

/** Sets the viewed flag of one file in a file list. */
export function withViewed(files: PullRequestFile[], path: string, viewed: boolean): PullRequestFile[] {
    return files.map(file => (file.path === path ? { ...file, viewed } : file));
}

function key(target: RepoTarget, number: number): string {
    return `${targetKey(target)}#${number}`;
}

/** Returns true when the review state has comments or text from an agent review. */
export function hasAgentReview(state: Pick<ReviewState, 'pending' | 'agentTexts'>): boolean {
    return state.pending.some(comment => comment.fromReview) || !!state.agentTexts?.length;
}

/** Removes the comments and the texts of all agent reviews from a review state. The comments of the user stay. */
export function withoutAgentReview(state: ReviewState): ReviewState {
    if (!hasAgentReview(state)) return state;
    return {
        ...state,
        pending: state.pending.filter(comment => !comment.fromReview),
        body: withoutAgentTexts(state.body, state.agentTexts ?? []),
        agentBody: undefined,
        agentTexts: undefined
    };
}

/** Returns the comment with a new ID. Each comment that goes into the store gets its own ID. */
function withId(comment: PendingComment): PendingComment {
    return { ...comment, id: crypto.randomUUID() };
}

/** Returns true when the two objects are the same pending comment. The text can be different. */
function isSameComment(a: PendingComment, b: PendingComment): boolean {
    return a === b || (a.id !== undefined && a.id === b.id);
}

/** Returns true when `current` has an agent review that started after the action of an undo. */
function hasNewerReview(before: ReviewState, after: ReviewState, current: ReviewState): boolean {
    if (current.agentReview && current.agentReview !== after.agentReview) return true;
    return current.pending.some(item => item.fromReview && !before.pending.some(old => isSameComment(old, item)));
}

/**
 * Returns `current` with the parts that an action removed back, for an undo. `before` and `after` are the states just
 * before and just after the action. The removed pending comments go back to their old places. The review text goes
 * back only when nobody changed it after the action. A change after the action stays. A comment that the action changed
 * gets its old text back. After a new agent review, the comments and the text of the old agent review do not go back.
 */
export function undoReviewChange(before: ReviewState, after: ReviewState, current: ReviewState): ReviewState {
    const newer = hasNewerReview(before, after, current);
    const find = (list: PendingComment[], comment: PendingComment) => list.find(item => isSameComment(item, comment));
    // The comments of `before` in their old order, then the comments that came after the action.
    const old = before.pending.flatMap(item => {
        const changed = find(after.pending, item);
        const now = find(current.pending, item);
        // The action removed the comment.
        if (!changed && !now) return newer && item.fromReview ? [] : [item];
        if (!now) return [];
        // The action changed the text, and nobody changed the text after the action.
        return [changed && changed.body !== item.body && now.body === changed.body ? item : now];
    });
    const pending = [...old, ...current.pending.filter(item => !find(before.pending, item))];
    const sameBody = !newer && current.body === after.body && before.body !== after.body;
    return {
        ...current,
        pending,
        ...(sameBody ? { body: before.body, agentBody: before.agentBody, agentTexts: before.agentTexts } : {}),
        agentReview: current.agentReview ?? (!newer && before.agentReview?.status === 'done' ? before.agentReview : undefined)
    };
}

/**
 * Keeps the review state of each pull request that the user has open: the comments that wait for the next review,
 * the review text and the agent review. The query cache keeps the changed files and the loaded file versions.
 */
class ReviewStore {
    private readonly states = new Map<string, ReviewState>();
    private readonly listeners = new Set<() => void>();
    /** The head commit of the last file load of each pull request. */
    private readonly filesHeads = new Map<string, string>();

    constructor() {
        // New changed files (for example after a push) remove the agent review comments that do not apply now.
        queryClient.getQueryCache().subscribe(event => {
            if (event.type !== 'updated' || event.action.type !== 'success') return;
            const [first, second, target, number] = event.query.queryKey;
            const [root, kind] = keyRoots.pullRequestFiles;
            if (first !== root || second !== kind || typeof target !== 'string' || typeof number !== 'number') return;
            this.dropVoidComments(`${target}#${number}`, event.action.data as PullRequestFile[]);
        });
    }

    get(target: RepoTarget, number: number): ReviewState {
        return this.states.get(key(target, number)) ?? EMPTY;
    }

    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    };

    addPending(target: RepoTarget, number: number, comment: PendingComment): void {
        this.update(target, number, state => ({ ...state, pending: [...state.pending, withId(comment)] }));
    }

    removePending(target: RepoTarget, number: number, comment: PendingComment): void {
        this.update(target, number, state => ({ ...state, pending: state.pending.filter(item => item !== comment) }));
    }

    /** Changes the text of a pending comment. An edit of an agent review comment also accepts the comment. */
    updatePending(target: RepoTarget, number: number, comment: PendingComment, body: string): void {
        this.update(target, number, state => ({
            ...state,
            pending: state.pending.map(item => (item === comment ? { ...item, body, needsDecision: undefined, sentToAgent: undefined } : item))
        }));
    }

    /**
     * Changes or removes the agent comment that a group review added to the pull request: the comment with the place
     * and the text of `match`. Without `body`, the comment goes. A comment that the user changed has a different text,
     * so it stays as it is.
     */
    replaceAgentComment(
        target: RepoTarget,
        number: number,
        match: { path: string; line: number; side: DiffSide; body: string },
        body: string | undefined
    ): void {
        const same = (item: PendingComment) =>
            !!item.fromAgent && item.path === match.path && item.line === match.line && item.side === match.side && item.body === match.body;
        if (!this.get(target, number).pending.some(same)) return;
        this.update(target, number, state => ({
            ...state,
            pending:
                body === undefined
                    ? state.pending.filter(item => !same(item))
                    : state.pending.map(item => (same(item) ? { ...item, body, sentToAgent: undefined } : item))
        }));
    }

    /**
     * Runs `action` on the review state of the pull request, and returns a function that undoes it. The undo puts back
     * only what the action removed (see `undoReviewChange`).
     */
    withUndo(target: RepoTarget, number: number, action: () => void): () => void {
        const before = this.get(target, number);
        action();
        const after = this.get(target, number);
        if (after === before) return () => {};
        return () => this.update(target, number, current => undoReviewChange(before, after, current));
    }

    /** Accepts a comment from an agent review. The comment then goes out with the review. */
    acceptPending(target: RepoTarget, number: number, comment: PendingComment): void {
        this.update(target, number, state => ({
            ...state,
            pending: state.pending.map(item => (item === comment ? { ...item, needsDecision: undefined } : item))
        }));
    }

    /** Marks a comment as sent to an agent. The comment stays pending. An edit of the text removes the mark. */
    markPendingSent(target: RepoTarget, number: number, comment: PendingComment): void {
        this.update(target, number, state => ({
            ...state,
            pending: state.pending.map(item => (item === comment ? { ...item, sentToAgent: true } : item))
        }));
    }

    /** Sets the review text. An empty text also clears `agentBody`, because no agent text is left. */
    setBody(target: RepoTarget, number: number, body: string): void {
        this.update(target, number, state => ({ ...state, body, agentBody: body ? state.agentBody : undefined }));
    }

    /** The IDs of the agent runs of each running agent review, by the ID of the review. A cancel stops all of them. */
    private readonly asks = new Map<string, Set<string>>();
    /** The pull request and the start time of each agent review, by the ID of the review. */
    private readonly runs = new Map<string, { repo: RepoRef; pr: PullRequest; startedAt: number }>();

    /** Returns the agent reviews that run now. A cancelled review is not in the list. */
    runningReviews(): { id: string; repo: RepoRef; pr: PullRequest; startedAt: number; progress?: string }[] {
        return [...this.runs].flatMap(([id, run]) => {
            const review = this.get(run.repo, run.pr.number).agentReview;
            if (review?.status !== 'running' || review.id !== id) return [];
            return [{ id, ...run, ...(review.progress ? { progress: review.progress } : {}) }];
        });
    }

    /**
     * Asks agents to review the pull request. The agents post nothing.
     * Their line comments become pending comments of the user, and the summary goes into the review text.
     * The user must accept or remove each line comment before the review can go out.
     * Without a choice, the review uses the default strictness of each reviewer, else of the repository, and the
     * reviewers and the check rounds of the settings. See `runReviewSwarm`.
     */
    async runAgentReview(repo: RepoRef, pr: PullRequest, options: AgentReviewOptions = {}): Promise<void> {
        if (this.get(repo, pr.number).agentReview?.status === 'running') return;
        const id = crypto.randomUUID();
        const asks = new Set<string>();
        this.asks.set(id, asks);
        this.runs.set(id, { repo, pr, startedAt: Date.now() });
        // A new review replaces the comments and the text of the last agent review.
        this.update(repo, pr.number, state => ({ ...withoutAgentReview(state), agentReview: { status: 'running', id }, autoApprove: undefined }));
        try {
            const [files, level, plan] = await Promise.all([
                this.loadFiles(repo, pr.number),
                options.strictness ?? defaultReviewStrictness([repo]),
                agentReviewPlan([repo], options)
            ]);
            const result = await runReviewSwarm(
                { pr, repo, files, strictness: level },
                plan,
                async request => {
                    // A cancelled review starts no more agent runs.
                    if (!this.isRun(repo, pr.number, id)) throw new Error('The review was cancelled.');
                    const askId = `${id}:${request.key}`;
                    asks.add(askId);
                    try {
                        return await window.shipwarden.ask.run({
                            id: askId,
                            repo,
                            headRefOid: pr.headRefOid,
                            prompt: request.prompt,
                            agentId: request.agentId,
                            model: request.model
                        });
                    } finally {
                        asks.delete(askId);
                    }
                },
                progress => {
                    if (!this.isRun(repo, pr.number, id)) return;
                    this.update(repo, pr.number, state => ({
                        ...state,
                        agentReview: { status: 'running', id, progress: progress.text, steps: progress.steps }
                    }));
                }
            );
            // The user can cancel the run, or start a new run, while this run works.
            if (!this.isRun(repo, pr.number, id)) return;
            this.applyAgentReview(repo, pr.number, result.review, result.agents.join(', ') || 'The agent', {
                reviewers: result.reviewers,
                rounds: result.rounds,
                failed: result.failed
            });
        } catch (error) {
            if (!this.isRun(repo, pr.number, id)) return;
            this.update(repo, pr.number, state => ({ ...state, agentReview: { status: 'error', error: errorText(error) } }));
        } finally {
            this.asks.delete(id);
            this.runs.delete(id);
        }
    }

    /**
     * Adds the result of an agent review to the review of the user: the line comments become pending comments, and the
     * summary goes at the end of the review text. The result replaces the comments and the text of the last agent review.
     * A comment on a line that changed after the agent read the files does not apply, so it is not added.
     * A group review uses this function for each pull request of the group.
     */
    applyAgentReview(
        target: RepoTarget,
        number: number,
        review: ParsedReview,
        agent: string,
        swarm: { reviewers?: number; rounds?: number; failed?: string[] } = {}
    ): void {
        const text = reviewBody(review);
        const files = queryClient.getQueryData<PullRequestFile[]>(reviewKeys.files(target, number));
        const comments = files ? review.comments.filter(comment => agentCommentApplies(comment, files)) : review.comments;
        this.update(target, number, current => {
            const state = withoutAgentReview(current);
            const body = [state.body.trim(), text].filter(Boolean).join('\n\n');
            return {
                ...state,
                pending: [...state.pending, ...comments.map(withId)],
                body,
                agentBody: text ? body : state.agentBody,
                agentTexts: text ? [text] : undefined,
                agentReview: {
                    status: 'done',
                    agent,
                    comments: comments.length,
                    notes: review.unplaced.length,
                    ...(swarm.reviewers ? { reviewers: swarm.reviewers } : {}),
                    ...(swarm.rounds ? { rounds: swarm.rounds } : {}),
                    ...(swarm.failed?.length ? { failed: swarm.failed } : {}),
                    ...(comments.length < review.comments.length ? { outdated: review.comments.length - comments.length } : {}),
                    ...(review.unreadable ? { unreadable: true as const } : {})
                }
            };
        });
    }

    /** Stops the agent review of a pull request: all agent runs of the review. */
    cancelAgentReview(repo: RepoRef, number: number): void {
        const current = this.get(repo, number).agentReview;
        if (current?.status !== 'running') return;
        this.update(repo, number, state => ({ ...state, agentReview: undefined, autoApprove: undefined }));
        for (const askId of this.asks.get(current.id) ?? []) void window.shipwarden.ask.cancel(askId);
        this.asks.delete(current.id);
    }

    /**
     * Removes the comments and the summary of the agent review: the accepted comments and the comments without a
     * decision. The comments of the user stay. A summary that the user changed stays.
     */
    clearAgentReview(target: RepoTarget, number: number): void {
        this.update(target, number, state => {
            const cleared = withoutAgentReview(state);
            return state.agentReview?.status === 'running' ? cleared : { ...cleared, agentReview: undefined, autoApprove: undefined };
        });
    }

    /** Removes the agent review comments that do not apply to the new changed files of a pull request. */
    private dropVoidComments(stateKey: string, files: PullRequestFile[]): void {
        const state = this.states.get(stateKey);
        if (!state || !Array.isArray(files)) return;
        const pending = state.pending.filter(comment => agentCommentApplies(comment, files));
        if (pending.length === state.pending.length) return;
        this.states.set(stateKey, { ...state, pending });
        this.listeners.forEach(listener => listener());
    }

    /** Hides the result of the last agent review. */
    dismissAgentReview(repo: RepoRef, number: number): void {
        this.update(repo, number, state => ({ ...state, agentReview: undefined, autoApprove: undefined }));
    }

    /** Sets the state of the approval that waits for the agent review. `auto-approve.ts` calls it. */
    setAutoApprove(target: RepoTarget, number: number, autoApprove: AutoApproveState | undefined): void {
        this.update(target, number, state => ({ ...state, autoApprove }));
    }

    /**
     * Removes the parts of the review that went out with the approval. `sent` is the state that went out. The summary
     * of the agent did not go out, so it stays. A change of the user after `sent` also stays.
     */
    finishAutoApprove(target: RepoTarget, number: number, sent: ReviewState): void {
        this.update(target, number, state => {
            const text = (sent.agentTexts ?? []).join('\n\n');
            return {
                ...state,
                pending: state.pending.filter(comment => !sent.pending.some(item => isSameComment(item, comment) && item.body === comment.body)),
                ...(state.body === sent.body ? { body: text, agentBody: text || undefined } : {}),
                autoApprove: { status: 'approved' }
            };
        });
    }

    private isRun(repo: RepoRef, number: number, id: string): boolean {
        const current = this.get(repo, number).agentReview;
        return current?.status === 'running' && current.id === id;
    }

    /**
     * Resets the review state after the review goes out: the pending comments, the review text and the agent review.
     * A running agent review continues. An approval that waits for it does not, because the user made a decision.
     */
    finishReview(target: RepoTarget, number: number): void {
        this.update(target, number, state => ({
            pending: [],
            body: '',
            agentReview: state.agentReview?.status === 'running' ? state.agentReview : undefined
        }));
    }

    /**
     * Returns the changed files of a pull request. Cached files return immediately. Stale files then load again in
     * the background. `force` loads the files now.
     * `headRefOid` is the head commit that the caller shows. When it is different from the head commit of the last
     * load, the files load now. The cached files are for the old commit, also when they are not stale.
     */
    async loadFiles(target: RepoTarget, number: number, force = false, headRefOid?: string): Promise<PullRequestFile[]> {
        const stateKey = key(target, number);
        const lastHead = this.filesHeads.get(stateKey);
        const newHead = headRefOid !== undefined && lastHead !== undefined && lastHead !== headRefOid;
        if (headRefOid !== undefined) this.filesHeads.set(stateKey, headRefOid);
        const options = { queryKey: reviewKeys.files(target, number), queryFn: () => window.shipwarden.github.files(target, number) };
        return force || newHead ? queryClient.fetchQuery({ ...options, staleTime: 0 }) : queryClient.ensureQueryData({ ...options, revalidateIfStale: true });
    }

    /**
     * Marks a file as viewed or not viewed on GitHub. The list changes at once, and goes back when the request fails.
     * `pullRequestId` is the node ID of the pull request.
     */
    async setViewed(target: RepoTarget, number: number, pullRequestId: string, path: string, viewed: boolean): Promise<void> {
        const change = (value: boolean) =>
            queryClient.setQueryData<PullRequestFile[]>(reviewKeys.files(target, number), files => files && withViewed(files, path, value));
        change(viewed);
        try {
            await window.shipwarden.github.setFileViewed(target, pullRequestId, path, viewed);
        } catch (error) {
            change(!viewed);
            throw error;
        }
    }

    /** Returns the base and head text of a file. The result stays in the cache for the same commits. */
    fileVersions(target: RepoTarget, file: PullRequestFile, baseSha: string, headSha: string): Promise<FileVersions> {
        const queryKey = reviewKeys.fileVersions(target, file.path, baseSha, headSha);
        // The text of a commit does not change. Thus a stale mark (after a change of the pull request) does not load it again.
        const cachedVersions = queryClient.getQueryData<FileVersions>(queryKey);
        if (cachedVersions) return Promise.resolve(cachedVersions);
        return queryClient.fetchQuery({
            queryKey,
            queryFn: () => window.shipwarden.github.fileVersions(target, file, baseSha, headSha),
            staleTime: Number.POSITIVE_INFINITY
        });
    }

    private update(target: RepoTarget, number: number, change: (state: ReviewState) => ReviewState): void {
        this.states.set(key(target, number), change(this.get(target, number)));
        this.listeners.forEach(listener => listener());
    }
}

export const reviewStore = new ReviewStore();

/**
 * Returns the review state of a pull request with its cached files, and renders again when they change.
 * The hook does not load the files. `reviewStore.loadFiles` loads them.
 */
export function useReviewState(target: RepoTarget | undefined, number: number | undefined): ReviewState & { files?: PullRequestFile[] } {
    const state = useSyncExternalStore(reviewStore.subscribe, () => (target && number ? reviewStore.get(target, number) : EMPTY));
    const files = useQuery({
        queryKey: reviewKeys.files(target ?? '', number ?? 0),
        queryFn: () => window.shipwarden.github.files(target as RepoTarget, number as number),
        enabled: false
    });
    return { ...state, files: target && number ? files.data : undefined };
}

/** Loads the changed files of one commit. A commit does not change, so the result stays in the cache and does not load again. */
export function useCommitFiles(target: RepoTarget, sha: string) {
    return useQuery<CommitFiles>({
        queryKey: reviewKeys.commitFiles(target, sha),
        queryFn: () => window.shipwarden.github.commitFiles(target, sha),
        staleTime: Number.POSITIVE_INFINITY
    });
}
