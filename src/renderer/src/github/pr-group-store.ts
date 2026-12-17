import { useMemo, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ReviewPromptInput } from '@shared/agent-review';
import {
    groupAgentRequest,
    groupReviewComments,
    runGroupReviewSwarm,
    prKey,
    selectReviewComments,
    reviewComment,
    withCommentsSent,
    withCommentText,
    withCommentAt,
    withoutComment,
    type GroupReviewComment,
    type GroupReviewCounts,
    type GroupReviewResult,
    type PrGroup
} from '@shared/pr-groups';
import { pluralize } from '@shared/format';
import { MAX_BATCH_PROMPT } from '@shared/batch-prompt';
import { keyRoots, queryClient } from '../query-client';
import { errorText } from '../util';
import { promptGroupAgents, type BatchSendResult } from './pr-group-agents';
import { agentReviewPlan, pullRequestQuery, reviewStore, type AgentReviewOptions } from './review-store';
import { defaultReviewStrictness } from './review-strictness';

const api = window.shipwarden.prGroups;

/** The query of all groups. Only this module changes the groups, and each save patches the cache. */
export const groupsQuery = {
    queryKey: [...keyRoots.prGroups, 'list'] as const,
    queryFn: () => api.list(),
    staleTime: Number.POSITIVE_INFINITY,
    refetchInterval: false as const
};

const NO_GROUPS: PrGroup[] = [];

/** All groups, the newest change first, and whether they loaded. */
export function useGroups(): { groups: PrGroup[]; loaded: boolean } {
    const query = useQuery(groupsQuery);
    return { groups: query.data ?? NO_GROUPS, loaded: query.isSuccess };
}

/** The group with the ID, or undefined. */
export function useGroup(id: string | undefined): PrGroup | undefined {
    const { groups } = useGroups();
    return useMemo(() => groups.find(group => group.id === id), [groups, id]);
}

/** Returns all groups. The first call loads them from the file. Then they come from the cache. */
export function loadGroups(): Promise<PrGroup[]> {
    return queryClient.ensureQueryData(groupsQuery);
}

/** Returns the cached group with the ID. */
export function cachedGroup(id: string): PrGroup | undefined {
    return queryClient.getQueryData<PrGroup[]>(groupsQuery.queryKey)?.find(group => group.id === id);
}

function putInCache(group: PrGroup): void {
    queryClient.setQueryData<PrGroup[]>(groupsQuery.queryKey, list => [group, ...(list ?? []).filter(item => item.id !== group.id)]);
}

/** The saves of each group, in order. A change starts from the result of the change before it. */
const saving = new Map<string, Promise<unknown>>();

/**
 * Changes a group and saves it. The cache shows the change at once. The changes of one group run one after the
 * other, and each change reads the newest copy. Returns the saved group, or undefined when the group does not exist.
 * When `change` throws an error, nothing changes and the promise rejects.
 */
export function updateGroup(id: string, change: (group: PrGroup) => PrGroup): Promise<PrGroup | undefined> {
    const previous = saving.get(id) ?? Promise.resolve();
    const next = previous
        .catch(() => undefined)
        .then(async () => {
            const current = cachedGroup(id);
            if (!current) return undefined;
            const changed = { ...change(current), updatedAt: Date.now() };
            putInCache(changed);
            return api.save(changed);
        });
    saving.set(id, next);
    const done = () => {
        if (saving.get(id) === next) saving.delete(id);
    };
    // The caller gets the error of a change that fails.
    next.then(done, done);
    return next;
}

/** Saves a new group and puts it first in the cache. */
export async function createGroup(group: PrGroup): Promise<PrGroup> {
    putInCache(group);
    return api.save(group);
}

/** Removes a group from the file and from the cache. A review that runs stops. */
export async function removeGroup(id: string): Promise<void> {
    cancelGroupReview(id);
    await api.remove(id);
    queryClient.setQueryData<PrGroup[]>(groupsQuery.queryKey, list => list?.filter(group => group.id !== id));
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Group reviews                                                                                                       */
/* ------------------------------------------------------------------------------------------------------------------ */

/** The state of the review of a group: it runs, or it failed with an error. A done review is in `lastReview`. */
export type GroupRunState =
    | { status: 'idle' }
    | {
          status: 'running';
          id: string;
          /** The start time, in milliseconds. */
          startedAt: number;
          stage: 'load' | 'agent';
          /** The progress of a review swarm, for example "2 of 4 reviewers are done". */
          progress?: string;
      }
    | { status: 'error'; error: string };

/** The IDs of the agent runs of each running group review, by the ID of the review. A cancel stops all of them. */
const groupAsks = new Map<string, Set<string>>();

/** Returns the review state of a group for the CLI and the MCP server. */
export function groupRunSnapshot(groupId: string): { status: 'idle' | 'running' | 'error'; progress?: string; error?: string } {
    const run = runOf(groupId);
    if (run.status === 'running') return { status: 'running', ...(run.progress ? { progress: run.progress } : {}) };
    if (run.status === 'error') return { status: 'error', error: run.error };
    return { status: 'idle' };
}

/** Returns the status text of a running group review. */
export function groupRunText(run: Extract<GroupRunState, { status: 'running' }>, pullRequests: number): string {
    if (run.stage === 'load') return 'Loading the pull requests…';
    const what = run.progress ?? `The agent is reading ${pluralize(pullRequests, 'pull request')}`;
    return `${what}. This can take a few minutes. You can leave this page.`;
}

const IDLE: GroupRunState = { status: 'idle' };
let runs: ReadonlyMap<string, GroupRunState> = new Map();
const listeners = new Set<() => void>();

function setRun(groupId: string, state: GroupRunState): void {
    const next = new Map(runs);
    if (state.status === 'idle') next.delete(groupId);
    else next.set(groupId, state);
    runs = next;
    listeners.forEach(listener => listener());
}

function runOf(groupId: string): GroupRunState {
    return runs.get(groupId) ?? IDLE;
}

function isRun(groupId: string, id: string): boolean {
    const current = runOf(groupId);
    return current.status === 'running' && current.id === id;
}

/** Calls `listener` after each change of a group review. Returns a function that stops the calls. */
export function subscribeGroupRuns(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** Returns the group reviews that run now, with their groups. */
export function runningGroupReviews(): { id: string; group: PrGroup; startedAt: number; progress?: string }[] {
    return [...runs].flatMap(([groupId, run]) => {
        const group = run.status === 'running' ? cachedGroup(groupId) : undefined;
        if (run.status !== 'running' || !group) return [];
        return [{ id: run.id, group, startedAt: run.startedAt, ...(run.progress ? { progress: run.progress } : {}) }];
    });
}

/** The review state of a group, for a view. The view can close and open again while the agent works. */
export function useGroupRun(groupId: string | undefined): GroupRunState {
    return useSyncExternalStore(subscribeGroupRuns, () => (groupId ? runOf(groupId) : IDLE));
}

/**
 * Asks agents to review all pull requests of the group together. The agents post nothing.
 * The line comments for each pull request become pending comments of the user on that pull request, and the summary
 * of each pull request goes into its review text. The summary of the group goes into `lastReview` of the group.
 * Without a choice, the review uses the default strictness, reviewers, and check rounds of the repositories.
 * Each specialist reviewer and each check round is a separate agent run, so the reviewers do not see the work of the
 * others. See `runGroupReviewSwarm`.
 */
export async function runGroupReview(groupId: string, options: AgentReviewOptions = {}): Promise<void> {
    const group = cachedGroup(groupId);
    if (!group || runOf(groupId).status === 'running') return;
    if (group.pullRequests.length === 0) {
        setRun(groupId, { status: 'error', error: 'The group has no pull requests. Add a pull request first.' });
        return;
    }
    const id = crypto.randomUUID();
    const startedAt = Date.now();
    const asks = new Set<string>();
    groupAsks.set(id, asks);
    setRun(groupId, { status: 'running', id, startedAt, stage: 'load' });
    try {
        // The newest data: the agent must review the current head commits.
        const loaded = await Promise.all(
            group.pullRequests.map(async item => {
                const [pr, files] = await Promise.all([
                    queryClient.fetchQuery({ ...pullRequestQuery(item.repo, item.number), staleTime: 0 }),
                    reviewStore.loadFiles(item.repo, item.number, true)
                ]);
                return { item, pr, files, key: prKey(item) };
            })
        );
        if (!isRun(groupId, id)) return;
        setRun(groupId, { status: 'running', id, startedAt, stage: 'agent' });
        const inputs: ReviewPromptInput[] = loaded.map(({ item, pr, files }) => ({ pr, repo: item.repo, files }));
        const repos = group.pullRequests.map(item => item.repo);
        const [level, plan] = await Promise.all([options.strictness ?? defaultReviewStrictness(repos), agentReviewPlan(repos, options)]);
        if (!isRun(groupId, id)) return;
        const targets = loaded.map(({ item, pr }) => ({ repo: item.repo, number: item.number, headRefOid: pr.headRefOid }));
        const result = await runGroupReviewSwarm(
            { name: group.name, note: group.note, pullRequests: inputs, strictness: level },
            plan,
            async request => {
                // A cancelled review starts no more agent runs.
                if (!isRun(groupId, id)) throw new Error('The review was cancelled.');
                const askId = `${id}-${request.key.replace(/[^a-z0-9-]/gi, '-')}`;
                asks.add(askId);
                try {
                    return await api.review({
                        id: askId,
                        prompt: request.prompt,
                        pullRequests: targets,
                        ...(request.agentId ? { agentId: request.agentId } : {}),
                        ...(request.model ? { model: request.model } : {})
                    });
                } finally {
                    asks.delete(askId);
                }
            },
            progress => {
                if (isRun(groupId, id)) setRun(groupId, { status: 'running', id, startedAt, stage: 'agent', progress: progress.text });
            }
        );
        if (!isRun(groupId, id)) return;

        const parsed = result.review;
        const agent = result.agents.join(', ');
        const heads: Record<string, string> = {};
        const counts: Record<string, GroupReviewCounts> = {};
        const summaries: Record<string, string> = {};
        for (const { item, pr, key } of loaded) {
            heads[key] = pr.headRefOid;
            const review = parsed.reviews.get(key);
            counts[key] = { comments: review?.comments.length ?? 0, notes: review?.unplaced.length ?? 0 };
            if (review?.summary) summaries[key] = review.summary;
            if (review) reviewStore.applyAgentReview(item.repo, item.number, review, agent, result);
        }
        // The group file keeps the comments, so the review stays after the page closes and after a restart.
        const comments = groupReviewComments(
            loaded.map(({ key }) => key),
            parsed.reviews
        );
        await updateGroup(groupId, current => ({
            ...current,
            // The titles can change. The list shows the newest titles before the pull requests load.
            pullRequests: current.pullRequests.map(item => {
                const found = loaded.find(entry => entry.key === prKey(item));
                return found ? { ...item, title: found.pr.title } : item;
            }),
            lastReview: {
                at: Date.now(),
                agent,
                summary: parsed.summary,
                heads,
                counts,
                summaries,
                comments,
                ...(result.reviewers ? { reviewers: result.reviewers } : {}),
                ...(result.rounds ? { rounds: result.rounds } : {}),
                ...(result.failed.length ? { failed: result.failed } : {})
            }
        }));
        setRun(groupId, IDLE);
    } catch (error) {
        if (!isRun(groupId, id)) return;
        setRun(groupId, { status: 'error', error: errorText(error) });
    } finally {
        groupAsks.delete(id);
    }
}

/** Stops the review of a group. */
export function cancelGroupReview(groupId: string): void {
    const current = runOf(groupId);
    if (current.status !== 'running') return;
    setRun(groupId, IDLE);
    for (const askId of groupAsks.get(current.id) ?? []) void api.cancelReview(askId);
    groupAsks.delete(current.id);
}

/** Hides the error of the last review of a group. */
export function dismissGroupError(groupId: string): void {
    if (runOf(groupId).status === 'error') setRun(groupId, IDLE);
}

/**
 * Removes the last review of a group: its summary and its saved comments. The agent review comments that wait in the
 * review of each pull request of the group also go, as for "Clear agent review" of one pull request. The comments of
 * the user stay. A review that runs continues. Returns a function that puts the review and the agent comments back.
 */
export async function clearGroupReview(groupId: string): Promise<() => Promise<void>> {
    const group = cachedGroup(groupId);
    if (!group) throw new Error('The group does not exist anymore.');
    const review = group.lastReview;
    const undoComments = group.pullRequests.map(pr => reviewStore.withUndo(pr.repo, pr.number, () => reviewStore.clearAgentReview(pr.repo, pr.number)));
    await updateGroup(groupId, ({ lastReview: _removed, ...rest }) => rest);
    // The undo puts the review back. A new review of the group after the clear wins, so the undo then fails.
    return async () => {
        if (!review) return;
        const current = cachedGroup(groupId);
        if (!current) throw new Error('The group does not exist anymore.');
        if (current.lastReview) throw new Error('The group has a new review. ShipWarden keeps the new review.');
        await updateGroup(groupId, item => (item.lastReview ? item : { ...item, lastReview: review }));
        for (const undo of undoComments) undo();
    };
}

/**
 * Changes the text of a comment of the last review of a group. Without `body`, removes the comment. The agent comment
 * that waits in the review of its pull request changes in the same way. Throws an error for a wrong ID or an empty text.
 * Returns a function that puts the old comment back.
 */
export async function editGroupReviewComment(groupId: string, id: string, body: string | undefined): Promise<() => Promise<void>> {
    const group = cachedGroup(groupId);
    if (!group) throw new Error('The group does not exist anymore.');
    if (!group.lastReview) throw new Error(`The group "${group.name}" has no review.`);
    const before = reviewComment(group.lastReview, id);
    const index = (group.lastReview.comments ?? []).indexOf(before);
    const reviewAt = group.lastReview.at;
    const now = Date.now();
    // The pure functions check the ID and the text before the save. An error rejects the promise and changes nothing.
    const change = (current: PrGroup): PrGroup => {
        if (!current.lastReview) throw new Error(`The group "${current.name}" has no review.`);
        return {
            ...current,
            lastReview: body === undefined ? withoutComment(current.lastReview, id) : withCommentText(current.lastReview, id, body, now)
        };
    };
    change(group);
    await updateGroup(groupId, change);
    const pr = group.pullRequests.find(item => prKey(item) === before.key);
    let undoPending = () => {};
    if (pr && before.path && before.line && before.side) {
        const match = { path: before.path, line: before.line, side: before.side, body: before.body };
        undoPending = reviewStore.withUndo(pr.repo, pr.number, () => reviewStore.replaceAgentComment(pr.repo, pr.number, match, body?.trim()));
    }
    // The undo puts the old comment back in the same review. A new review of the group after the change wins.
    return async () => {
        const current = cachedGroup(groupId);
        if (!current) throw new Error('The group does not exist anymore.');
        if (current.lastReview?.at !== reviewAt) throw new Error('The group has a new review. ShipWarden keeps the new review.');
        await updateGroup(groupId, item => {
            if (item.lastReview?.at !== reviewAt) return item;
            const kept = withoutCommentIfPresent(item.lastReview, id);
            return { ...item, lastReview: withCommentAt(kept, before, index) };
        });
        undoPending();
    };
}

/** Returns the review without the comment of the ID. A review without that comment stays the same. */
function withoutCommentIfPresent(review: GroupReviewResult, id: string): GroupReviewResult {
    return review.comments?.some(comment => comment.id === id) ? withoutComment(review, id) : review;
}

/** The result of `sendToGroupAgents` and `sendGroupReviewComments`. */
export interface GroupCommentsSendResult {
    /** The result for each pull request that got a request. */
    results: BatchSendResult[];
    /** The IDs of the comments that an agent got. */
    sent: string[];
}

/** What `sendToGroupAgents` sends. */
export interface GroupAgentsSend {
    /** The pull requests, by `prKey`, that get the prompt. The pull requests of the comments also get a request. */
    keys?: readonly string[];
    /** The IDs of the review comments to send. Each agent gets only the comments of its pull request. */
    commentIds?: readonly string[];
    /** More instructions for each agent, after the comments of its pull request. */
    prompt?: string;
    /** True: the agents commit and push their changes. */
    push: boolean;
}

/**
 * Sends one request to the agent of each pull request: the selected review comments of its pull request, and the
 * prompt. A pull request without a worktree gets a new worktree. The review marks each comment that an agent got as
 * sent. Throws an error before it sends, when a pull request would get an empty request.
 */
export async function sendToGroupAgents(groupId: string, request: GroupAgentsSend): Promise<GroupCommentsSendResult> {
    const group = cachedGroup(groupId);
    if (!group) throw new Error('The group does not exist anymore.');
    const prompt = request.prompt?.trim() ?? '';
    if (prompt.length > MAX_BATCH_PROMPT) throw new Error(`The prompt is too long. The maximum is ${MAX_BATCH_PROMPT} characters.`);
    const ids = request.commentIds ?? [];
    if (ids.length > 0 && !group.lastReview) throw new Error(`The group "${group.name}" has no review. Review it with the agent first.`);
    const comments = ids.length > 0 && group.lastReview ? selectReviewComments(group.lastReview, ids) : [];
    const byKey = new Map<string, GroupReviewComment[]>();
    for (const comment of comments) byKey.set(comment.key, [...(byKey.get(comment.key) ?? []), comment]);
    const targets = [...new Set([...(request.keys ?? []), ...byKey.keys()])];
    if (targets.length === 0) throw new Error('Select a pull request, or a comment of the review.');
    const missing = targets.filter(key => !group.pullRequests.some(pr => prKey(pr) === key));
    if (missing.length) throw new Error(`The group has no pull request ${missing.join(', ')} now.`);
    const empty = targets.filter(key => !byKey.has(key));
    if (empty.length > 0 && !prompt) {
        throw new Error(`Write a prompt for ${empty.join(', ')}, or select a comment of ${empty.length === 1 ? 'that pull request' : 'these pull requests'}.`);
    }
    // Without comments, all agents get the same request. With comments, each agent gets its own request.
    const text = comments.length === 0 ? prompt : (key: string) => groupAgentRequest(byKey.get(key) ?? [], prompt);
    const results = await promptGroupAgents(group, targets, text, request.push);
    const sentKeys = new Set(results.filter(item => !item.error).map(item => item.key));
    const sent = comments.filter(comment => sentKeys.has(comment.key)).map(comment => comment.id);
    if (sent.length) {
        const now = Date.now();
        const idSet = new Set(sent);
        await updateGroup(groupId, current => (current.lastReview ? { ...current, lastReview: withCommentsSent(current.lastReview, idSet, now) } : current));
    }
    return { results, sent };
}

/**
 * Sends comments of the last review of a group to the agents of their pull requests. Each agent gets only the comments
 * of its pull request, in one prompt, and then the prompt of the user. Without IDs, all comments that the user did not
 * send yet go.
 */
export async function sendGroupReviewComments(groupId: string, ids?: readonly string[], push = true, prompt?: string): Promise<GroupCommentsSendResult> {
    const group = cachedGroup(groupId);
    if (!group) throw new Error('The group does not exist anymore.');
    if (!group.lastReview) throw new Error(`The group "${group.name}" has no review. Review it with the agent first.`);
    const comments = selectReviewComments(group.lastReview, ids);
    if (comments.length === 0) throw new Error('No comment is left to send. Select the comments to send again.');
    return sendToGroupAgents(groupId, { commentIds: comments.map(comment => comment.id), prompt, push });
}
