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
import { agentCommentApplies, parseAgentReview, reviewBody, reviewPrompt, withoutAgentTexts, type ParsedReview } from '@shared/agent-review';
import type { ReviewStrictness } from '@shared/review-strictness';
import { keyRoots, queryClient } from '../query-client';
import { defaultReviewStrictness } from './review-strictness';
import { errorText } from '../util';

/** The state of an agent review of a pull request. */
export type AgentReviewState =
    | { status: 'running'; id: string }
    | { status: 'done'; agent: string; comments: number; notes: number }
    | { status: 'error'; error: string };

export interface ReviewState {
    pending: PendingComment[];
    /** The text of the review that the user writes. It stays when the user changes tabs. */
    body: string;
    /** The review text just after the last agent review added its summary. Submit compares it with `body`. */
    agentBody?: string;
    agentReview?: AgentReviewState;
    /** The texts that agent reviews added to `body`. "Clear agent review" removes them. */
    agentTexts?: string[];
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

/**
 * Returns `current` with the parts that an action removed back, for an undo. `before` and `after` are the states just
 * before and just after the action. The removed pending comments go back to their old places. The review text goes
 * back only when nobody changed it after the action. A change after the action stays.
 */
export function undoReviewChange(before: ReviewState, after: ReviewState, current: ReviewState): ReviewState {
    const removed = before.pending.filter(item => !after.pending.includes(item) && !current.pending.includes(item));
    let pending = current.pending;
    if (removed.length > 0) {
        // The comments of `before` in their old order, then the comments that came after the action.
        const keep = new Set([...current.pending, ...removed]);
        pending = [...before.pending.filter(item => keep.has(item)), ...current.pending.filter(item => !before.pending.includes(item))];
    }
    const sameBody = current.body === after.body && before.body !== after.body;
    return {
        ...current,
        pending,
        ...(sameBody ? { body: before.body, agentBody: before.agentBody, agentTexts: before.agentTexts } : {}),
        agentReview: current.agentReview ?? (before.agentReview?.status === 'done' ? before.agentReview : undefined)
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
        this.update(target, number, state => ({ ...state, pending: [...state.pending, comment] }));
    }

    removePending(target: RepoTarget, number: number, comment: PendingComment): void {
        this.update(target, number, state => ({ ...state, pending: state.pending.filter(item => item !== comment) }));
    }

    /** Changes the text of a pending comment. An edit of an agent review comment also accepts the comment. */
    updatePending(target: RepoTarget, number: number, comment: PendingComment, body: string): void {
        this.update(target, number, state => ({
            ...state,
            pending: state.pending.map(item => (item === comment ? { ...item, body, needsDecision: undefined } : item))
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
            pending: body === undefined ? state.pending.filter(item => !same(item)) : state.pending.map(item => (same(item) ? { ...item, body } : item))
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

    /** Sets the review text. An empty text also clears `agentBody`, because no agent text is left. */
    setBody(target: RepoTarget, number: number, body: string): void {
        this.update(target, number, state => ({ ...state, body, agentBody: body ? state.agentBody : undefined }));
    }

    /**
     * Asks the agent of the repository to review the pull request. The agent posts nothing.
     * Its line comments become pending comments of the user, and its summary goes into the review text.
     * The user must accept or remove each line comment before the review can go out.
     * Without `strictness`, the review uses the default of the repository.
     */
    async runAgentReview(repo: RepoRef, pr: PullRequest, strictness?: ReviewStrictness): Promise<void> {
        if (this.get(repo, pr.number).agentReview?.status === 'running') return;
        const id = crypto.randomUUID();
        // A new review replaces the comments and the text of the last agent review.
        this.update(repo, pr.number, state => ({ ...withoutAgentReview(state), agentReview: { status: 'running', id } }));
        try {
            const [files, level] = await Promise.all([this.loadFiles(repo, pr.number), strictness ?? defaultReviewStrictness([repo])]);
            const prompt = reviewPrompt({ pr, repo, files, strictness: level });
            const result = await window.shipwarden.ask.run({ id, repo, headRefOid: pr.headRefOid, prompt });
            // The user can cancel the run, or start a new run, while this run works.
            if (!this.isRun(repo, pr.number, id)) return;
            this.applyAgentReview(repo, pr.number, parseAgentReview(result.answer, files), result.agent);
        } catch (error) {
            if (!this.isRun(repo, pr.number, id)) return;
            this.update(repo, pr.number, state => ({ ...state, agentReview: { status: 'error', error: errorText(error) } }));
        }
    }

    /**
     * Adds the result of an agent review to the review of the user: the line comments become pending comments, and the
     * summary goes at the end of the review text. The result replaces the comments and the text of the last agent review.
     * A comment on a line that changed after the agent read the files does not apply, so it is not added.
     * A group review uses this function for each pull request of the group.
     */
    applyAgentReview(target: RepoTarget, number: number, review: ParsedReview, agent: string): void {
        const text = reviewBody(review);
        const files = queryClient.getQueryData<PullRequestFile[]>(reviewKeys.files(target, number));
        const comments = files ? review.comments.filter(comment => agentCommentApplies(comment, files)) : review.comments;
        this.update(target, number, current => {
            const state = withoutAgentReview(current);
            const body = [state.body.trim(), text].filter(Boolean).join('\n\n');
            return {
                ...state,
                pending: [...state.pending, ...comments],
                body,
                agentBody: text ? body : state.agentBody,
                agentTexts: text ? [text] : undefined,
                agentReview: { status: 'done', agent, comments: comments.length, notes: review.unplaced.length }
            };
        });
    }

    /** Stops the agent review of a pull request. */
    cancelAgentReview(repo: RepoRef, number: number): void {
        const current = this.get(repo, number).agentReview;
        if (current?.status !== 'running') return;
        this.update(repo, number, state => ({ ...state, agentReview: undefined }));
        void window.shipwarden.ask.cancel(current.id);
    }

    /**
     * Removes the comments and the summary of the agent review: the accepted comments and the comments without a
     * decision. The comments of the user stay. A summary that the user changed stays.
     */
    clearAgentReview(target: RepoTarget, number: number): void {
        this.update(target, number, state => {
            const cleared = withoutAgentReview(state);
            return state.agentReview?.status === 'running' ? cleared : { ...cleared, agentReview: undefined };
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
        this.update(repo, number, state => ({ ...state, agentReview: undefined }));
    }

    private isRun(repo: RepoRef, number: number, id: string): boolean {
        const current = this.get(repo, number).agentReview;
        return current?.status === 'running' && current.id === id;
    }

    /**
     * Resets the review state after the review goes out: the pending comments, the review text and the agent review.
     * A running agent review continues.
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
