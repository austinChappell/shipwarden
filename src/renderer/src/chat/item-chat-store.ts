import { useSyncExternalStore } from 'react';
import {
    applyChatProposal,
    chatProposalProblem,
    groupChatPrompt,
    itemChatKey,
    planChatPrompt,
    planFingerprint,
    readPlanAnswer,
    undoChatProposal,
    type ItemChatMessage,
    type ItemChatSnapshot,
    type ItemChatSubject
} from '@shared/item-chat';
import { PlanEditError } from '@shared/plan-edits';
import { localPromptRepos, type Plan, type PromptRepo } from '@shared/plans';
import type { PrGroup } from '@shared/pr-groups';
import { reportAgentAnswer } from '../agent-answers';
import { cachedGroup } from '../github/pr-group-store';
import { pullRequestQuery, reviewStore } from '../github/review-store';
import { adoptSavedPlan, flushDraftEditor } from '../plans/draft-editors';
import { cachedPlan, exploreStateOf, updatePlan } from '../plans/plan-queries';
import { queryClient } from '../query-client';
import { errorText } from '../util';

/** The chat with the agent about a plan or a PR group. */
export interface ItemChat {
    messages: ItemChatMessage[];
    /** The ID of the agent run while the agent writes an answer. */
    running?: string;
    error?: string;
    /** True when the panel of the chat shows. */
    open: boolean;
    /** The text in the chat box. */
    draft: string;
}

const EMPTY: ItemChat = { messages: [], open: false, draft: '' };

/** The chats of this app session, by key. A chat stays when its page closes. The chats do not go to disk. */
const chats = new Map<string, ItemChat>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

function notify(): void {
    for (const listener of listeners) listener();
}

function chatOf(subject: ItemChatSubject): ItemChat {
    return chats.get(itemChatKey(subject)) ?? EMPTY;
}

function change(subject: ItemChatSubject, update: (chat: ItemChat) => ItemChat): void {
    chats.set(itemChatKey(subject), update(chatOf(subject)));
    notify();
}

/** Returns the chat of a plan or a PR group. The component renders again when the chat changes. */
export function useItemChat(subject: ItemChatSubject): ItemChat {
    const key = itemChatKey(subject);
    return useSyncExternalStore(subscribe, () => chats.get(key) ?? EMPTY);
}

/** Shows or hides the panel of the chat. */
export function setItemChatOpen(subject: ItemChatSubject, open: boolean): void {
    change(subject, chat => ({ ...chat, open }));
}

/** Keeps the text of the chat box. */
export function setItemChatDraft(subject: ItemChatSubject, draft: string): void {
    change(subject, chat => ({ ...chat, draft }));
}

/** Stops the agent run of the chat. The message of the user stays. */
export function stopItemChat(subject: ItemChatSubject): void {
    const run = chatOf(subject).running;
    if (!run) return;
    change(subject, chat => ({ ...chat, running: undefined }));
    if (subject.kind === 'plan') void window.shipwarden.plans.cancelExplore(run);
    else void window.shipwarden.prGroups.cancelReview(run);
}

/** Removes all messages of the chat and stops its agent run. Returns a function that puts the messages back. */
export function clearItemChat(subject: ItemChatSubject): () => void {
    stopItemChat(subject);
    const removed = chatOf(subject).messages;
    change(subject, chat => ({ ...chat, messages: [], error: undefined }));
    return () => change(subject, chat => ({ ...chat, messages: [...removed, ...chat.messages.filter(message => !removed.includes(message))] }));
}

/** Returns the chat for the CLI and the MCP server. */
export function itemChatSnapshot(subject: ItemChatSubject): ItemChatSnapshot {
    const chat = chatOf(subject);
    const plan = subject.kind === 'plan' ? cachedPlan(subject.id) : undefined;
    return {
        running: !!chat.running,
        ...(chat.error ? { error: chat.error } : {}),
        messages: chat.messages.map(({ proposal, ...message }) => {
            if (!proposal) return message;
            const problem = plan && chatProposalProblem(plan, proposal);
            return { ...message, proposal: { changes: proposal.changes, applied: !!proposal.applied, ...(problem ? { problem } : {}) } };
        })
    };
}

/** An answer of the agent, before it goes into the chat. */
type Answer = Pick<ItemChatMessage, 'text' | 'agent' | 'proposal'>;

/** Returns the worktrees of the steps that still exist. The agent reads the code of the steps in them. */
async function stepWorktrees(plan: Plan): Promise<string[]> {
    const wanted = plan.steps.flatMap(step => (step.repo && step.worktreePath ? [{ repo: step.repo, path: step.worktreePath }] : []));
    const lists = await Promise.all([...new Set(wanted.map(item => item.repo))].map(repo => window.shipwarden.worktrees.list(repo).catch(() => [])));
    const existing = new Set(lists.flat().map(worktree => worktree.path));
    return [...new Set(wanted.map(item => item.path))].filter(path => existing.has(path));
}

async function askAboutPlan(run: string, plan: Plan, allRepos: readonly PromptRepo[], history: ItemChatMessage[], message: string): Promise<Answer> {
    const repos = localPromptRepos(allRepos);
    const worktrees = localPromptRepos((await stepWorktrees(plan)).map(path => ({ path }))).map(item => item.path);
    const prompt = planChatPrompt({ plan, repos, worktrees, history, message });
    const folders = [...new Set([...repos.map(repo => repo.path), ...worktrees])];
    if (!isRun({ kind: 'plan', id: plan.id }, run)) return { text: '' };
    const result = await window.shipwarden.plans.explore({ id: run, repos: folders, prompt });
    return { ...readPlanAnswer(result.answer, plan, repos), agent: result.agent };
}

async function askAboutGroup(run: string, group: PrGroup, history: ItemChatMessage[], message: string): Promise<Answer> {
    if (group.pullRequests.length === 0) throw new Error('The group has no pull requests. Add a pull request first.');
    // The cached data is sufficient for a chat. A new head commit gives new files.
    const pullRequests = await Promise.all(
        group.pullRequests.map(async ({ repo, number }) => {
            const pr = await queryClient.ensureQueryData(pullRequestQuery(repo, number));
            return { pr, repo, files: await reviewStore.loadFiles(repo, number, false, pr.headRefOid) };
        })
    );
    const prompt = groupChatPrompt({ group: { name: group.name, note: group.note, pullRequests }, review: group.lastReview, history, message });
    if (!isRun({ kind: 'group', id: group.id }, run)) return { text: '' };
    const result = await window.shipwarden.prGroups.review({
        id: run,
        prompt,
        pullRequests: pullRequests.map(({ pr, repo }) => ({ repo, number: pr.number, headRefOid: pr.headRefOid }))
    });
    return { text: result.answer, agent: result.agent };
}

function isRun(subject: ItemChatSubject, run: string): boolean {
    return chatOf(subject).running === run;
}

/**
 * Sends a message of the user to the agent, and adds the answer to the chat. The agent runs in print mode, so it does
 * not change files. `repos` are the repositories of the project of a plan. A message while the agent writes does
 * nothing.
 */
export async function sendItemChat(subject: ItemChatSubject, text: string, repos: readonly PromptRepo[] = []): Promise<void> {
    const message = text.trim();
    const { running, messages: history } = chatOf(subject);
    if (!message || running) return;
    const run = `chat-${crypto.randomUUID()}`;
    change(subject, chat => ({
        ...chat,
        draft: chat.draft.trim() === message ? '' : chat.draft,
        error: undefined,
        running: run,
        messages: [...chat.messages, { id: crypto.randomUUID(), role: 'user', text: message, at: Date.now() }]
    }));
    const key = itemChatKey(subject);
    const place = { kind: 'item', subject } as const;
    const title = () => (subject.kind === 'plan' ? cachedPlan(subject.id)?.title : cachedGroup(subject.id)?.name);
    /** True when the answer is still for this chat. The chat of a plan or a group that the user deleted goes away. */
    const current = () => {
        if (!isRun(subject, run)) return false;
        if (title() !== undefined) return true;
        chats.delete(key);
        notify();
        return false;
    };
    try {
        let answer: Answer;
        if (subject.kind === 'plan') {
            await flushDraftEditor(subject.id);
            const plan = cachedPlan(subject.id);
            if (!plan) throw new Error('The plan does not exist anymore.');
            answer = await askAboutPlan(run, plan, repos, history, message);
        } else {
            const group = cachedGroup(subject.id);
            if (!group) throw new Error('The group does not exist anymore.');
            answer = await askAboutGroup(run, group, history, message);
        }
        // A run that the user stopped or cleared does not add its answer.
        if (!current()) return;
        change(subject, chat => ({ ...chat, running: undefined, messages: [...chat.messages, { id: run, role: 'agent', at: Date.now(), ...answer }] }));
        reportAgentAnswer({ id: key, agent: answer.agent, answer: answer.text, title: title(), place });
    } catch (err) {
        if (!current()) return;
        const error = errorText(err);
        change(subject, chat => ({ ...chat, running: undefined, error }));
        reportAgentAnswer({ id: key, error, title: title(), place });
    }
}

/** Sends the last message of the user again, after an error or a stop. */
export function retryItemChat(subject: ItemChatSubject, repos: readonly PromptRepo[] = []): void {
    const chat = chatOf(subject);
    const last = chat.messages.at(-1);
    if (chat.running || last?.role !== 'user') return;
    change(subject, current => ({ ...current, messages: current.messages.slice(0, -1) }));
    void sendItemChat(subject, last.text, repos);
}

function setApplied(subject: ItemChatSubject, messageId: string, applied: boolean): void {
    change(subject, chat => ({
        ...chat,
        messages: chat.messages.map(message =>
            message.id === messageId && message.proposal ? { ...message, proposal: { ...message.proposal, applied } } : message
        )
    }));
}

/**
 * Applies the proposal of a message to the plan of the chat. Throws an error with a message for the user when the plan
 * changed after the answer. Returns a function that takes the change back.
 */
export async function applyItemChatProposal(planId: string, messageId: string): Promise<() => Promise<void>> {
    const subject: ItemChatSubject = { kind: 'plan', id: planId };
    const message = chatOf(subject).messages.find(item => item.id === messageId);
    const proposal = message?.proposal;
    if (!message || !proposal) throw new Error('The message has no proposal.');
    await flushDraftEditor(planId);
    if (exploreStateOf(planId).running) throw new Error('An agent is exploring the plan. Wait until it finishes.');
    let before: Plan | undefined;
    const saved = await updatePlan(planId, plan => {
        // The check is in the queue of plan saves, so no other change can come between the check and the save.
        const problem = chatProposalProblem(plan, proposal);
        if (problem) throw new PlanEditError(problem);
        before = plan;
        return applyChatProposal(plan, proposal.proposal, message.agent ?? 'the agent', Date.now());
    });
    if (!saved || !before) throw new Error('The plan does not exist anymore.');
    const old = before;
    const applied = planFingerprint(cachedPlan(planId) ?? saved);
    setApplied(subject, messageId, true);
    adoptSavedPlan(planId);
    return async () => {
        await flushDraftEditor(planId);
        await updatePlan(planId, plan => undoChatProposal(plan, old, applied));
        setApplied(subject, messageId, false);
        adoptSavedPlan(planId);
    };
}
