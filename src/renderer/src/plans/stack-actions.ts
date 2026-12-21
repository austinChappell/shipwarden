import { useSyncExternalStore } from 'react';
import type { MergedPullRequest, PullRequest } from '@shared/github';
import type { Plan, PlanStep } from '@shared/plans';
import type { Worktree } from '@shared/worktrees';
import { parsePullRequestLink, prKey } from '@shared/pr-groups';
import {
    mergeStack,
    rebaseStack,
    stackEntries,
    stackLines,
    type MergeStackResult,
    type StackEntry,
    type StackItemState,
    type StackRunResult
} from '@shared/stack-actions';
import { confirmDialog, promptDialog } from '../components/ConfirmDialog';
import { gitChanged } from '../git/git-store';
import { mergeBlocker, selectMergeMethod } from '../github/merge-state';
import { cachedPullRequest, writePullRequest } from '../github/pull-request-cache';
import { mergePullRequest } from '../github/pull-request-mutations';
import { keyRoots, queryClient } from '../query-client';
import { agentStateStore } from '../terminal/agent-state-store';
import { budgetWait } from '../usage-budget';
import { errorText } from '../util';
import { loadPullRequest } from './plan-actions';
import { cachedPlan, updatePlan } from './plan-queries';
import { planRunner } from './plan-runner';

/*
 * "Rebase stack" and "Merge stack" on the page of a plan PR group. The order and the stops are in
 * `@shared/stack-actions`. This module gives it the git calls, the calls of the review provider of each repository, and
 * the cache. Each result patches the cache, so the page shows it without a new load.
 */

const api = window.shipwarden;

export type StackActionKind = 'rebase' | 'merge';

/** A stack action of a group that runs or finished. */
export interface StackRun {
    status: 'running' | 'finished';
    kind: StackActionKind;
    /** The state of each pull request, by `prKey`. */
    items: Record<string, StackItemState>;
    /** The result, when the run finished. */
    result?: StackRunResult;
}

/** True when a stack action of the group is running. */
export function isStackRunning(groupId: string): boolean {
    return runs.get(groupId)?.status === 'running';
}

/** The state of the stack action of a group. */
export type StackRunState = { status: 'idle' } | StackRun;

const IDLE: StackRunState = { status: 'idle' };
let runs = new Map<string, StackRunState>();
const listeners = new Set<() => void>();

function setRun(groupId: string, state: StackRunState): void {
    runs = new Map(runs).set(groupId, state);
    listeners.forEach(listener => listener());
}

function patchRun(groupId: string, change: (state: StackRun) => StackRunState): void {
    const current = runs.get(groupId);
    if (current && current.status !== 'idle') setRun(groupId, change(current));
}

/** The state of the stack action of a group. */
export function useStackRun(groupId: string): StackRunState {
    return useSyncExternalStore(
        listener => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        () => runs.get(groupId) ?? IDLE
    );
}

/** Hides the result of the last stack action of the group. */
export function dismissStackRun(groupId: string): void {
    setRun(groupId, IDLE);
}

/** The key of the pull request of a step, as the rows of the group use it. */
function keyOf(step: PlanStep): string | undefined {
    const link = step.pr ? parsePullRequestLink(step.pr.url) : undefined;
    return link ? prKey(link) : undefined;
}

/** The merged pull request of the branch of a step, from the merged list of the repository in the cache. */
function mergedOf(step: PlanStep): MergedPullRequest | undefined {
    if (!step.repo || !step.branch || !step.pr) return undefined;
    const merged = queryClient.getQueryData<Record<string, MergedPullRequest>>([...keyRoots.mergedBranches, step.repo])?.[step.branch];
    return merged?.number === step.pr.number ? merged : undefined;
}

/**
 * The worktree of the branch of a step, from the worktree list of its repository in the cache. A step that has no saved
 * worktree can have one: the user can make the worktree after the plan links the pull request.
 */
function branchWorktree(step: PlanStep): string | undefined {
    if (step.worktreePath || !step.repo || !step.branch) return step.worktreePath;
    return queryClient.getQueryData<Worktree[]>([...keyRoots.worktrees, step.repo])?.find(item => item.branch === step.branch)?.path;
}

/**
 * The open pull requests of the plan as a stack, the bottom first. It uses only the cache. A plan without "Stack the
 * steps" also has entries: each pull request then has its own base, for example main.
 */
export function planStack(plan: Plan): StackEntry[] {
    return stackEntries(
        plan.steps.map(step => {
            const worktreePath = branchWorktree(step);
            return worktreePath === step.worktreePath ? step : { ...step, worktreePath };
        }),
        keyOf,
        step => {
            if (mergedOf(step)) return true;
            const pr = step.pr ? cachedPullRequest(queryClient, step.pr.url) : undefined;
            return !!pr && pr.state !== 'OPEN';
        },
        step => mergedOf(step)?.headSha || (step.pr ? cachedPullRequest(queryClient, step.pr.url)?.headRefOid : undefined) || undefined
    );
}

/** The reason that a pull request cannot use "Merge stack", or undefined. The rows load the pull requests already. */
export function mergeStackBlocker(pr: PullRequest | undefined): string | undefined {
    if (pr?.state !== 'OPEN') return undefined;
    if (pr.mergeQueueRequired) return `#${pr.number} needs the merge queue. Merge it from its page.`;
    if (pr.allowedMergeMethods.length === 0) return `The repository of #${pr.number} allows no merge method.`;
    return undefined;
}

/** Why the branch of a step cannot rebase now: an agent that works in the worktree can mix its edits with the rebase. */
function busyReason(plan: Plan, entry: StackEntry): string | undefined {
    const step = plan.steps.find(item => item.id === entry.stepId);
    const state = step?.sessionId ? agentStateStore.getSnapshot().get(step.sessionId)?.state : undefined;
    return state === 'working' || state === 'starting' ? 'The agent of the branch is working. Wait until it stops.' : undefined;
}

/**
 * Saves the worktree of each entry on its step when the step has none. The agent of a step works in the saved worktree.
 */
async function saveWorktrees(planId: string, entries: readonly StackEntry[]): Promise<void> {
    const found = new Map(entries.flatMap(entry => (entry.worktreePath ? [[entry.stepId, entry.worktreePath] as const] : [])));
    const missing = cachedPlan(planId)?.steps.some(step => !step.worktreePath && found.has(step.id));
    if (!missing) return;
    await updatePlan(planId, plan => ({
        ...plan,
        steps: plan.steps.map(step => {
            const worktreePath = found.get(step.id);
            return !step.worktreePath && worktreePath ? { ...step, worktreePath } : step;
        })
    }));
}

/** Changes the base of the pull request of a step, and patches the cache and the plan. */
async function retarget(planId: string, entry: StackEntry, base: string): Promise<void> {
    const step = cachedPlan(planId)?.steps.find(item => item.id === entry.stepId);
    if (!step?.repo) throw new Error('The step has no repository.');
    await api.github.changePullRequest(step.repo, entry.number, { kind: 'base', base });
    const cached = cachedPullRequest(queryClient, entry.url);
    if (cached) writePullRequest(queryClient, cached, current => ({ ...current, baseRefName: base }));
    await updatePlan(planId, plan => ({
        ...plan,
        steps: plan.steps.map(item => (item.id === entry.stepId && item.pr ? { ...item, pr: { ...item.pr, base } } : item))
    }));
}

/** Asks the user before a stack action. The dialog lists the pull requests in the order of the run. */
/**
 * Asks the user before "Rebase stack". The user can write more instructions for the agents. Resolves the
 * instructions (empty when the user wrote none), or undefined when the user cancels.
 */
function confirmRebaseStack(entries: readonly StackEntry[]): Promise<string | undefined> {
    return promptDialog({
        title: `Rebase ${entries.length === 1 ? 'the branch' : `the ${entries.length} branches`} of the stack?`,
        message:
            'The agent of each branch rebases it onto its parent, the bottom first. The agent resolves the conflicts, runs the tests, and pushes with --force-with-lease. ShipWarden waits for each agent before the next branch. A branch without a worktree gets a new worktree. A branch that is up to date gets no agent. The run stops when an agent does not push.\n\nEach agent also gets the instructions below. They are optional.',
        detail: stackLines(entries),
        placeholder: 'Instructions for the agents, for example how to resolve a conflict',
        multiline: true,
        confirmLabel: 'Rebase with agents',
        danger: true
    });
}

function confirmMergeStack(entries: readonly StackEntry[]): Promise<boolean> {
    return confirmDialog({
        title: `Merge ${entries.length === 1 ? 'the pull request' : `the ${entries.length} pull requests`} of the stack?`,
        message:
            'ShipWarden merges the pull requests from the bottom up with the merge method of each repository. After each merge, the next pull request gets the new base. It stops at the first pull request that is not ready, and it does not wait for checks.',
        detail: stackLines(entries),
        confirmLabel: 'Merge'
    });
}

/** Starts the run state of a group with each pull request as "waiting". */
function startRun(groupId: string, kind: StackActionKind): void {
    setRun(groupId, { status: 'running', kind, items: {} });
}

function progressOf(groupId: string) {
    return (key: string, state: StackItemState) => patchRun(groupId, current => ({ ...current, items: { ...current.items, [key]: state } }));
}

/** True while a stack action of the group runs. */
function running(groupId: string): boolean {
    return runs.get(groupId)?.status === 'running';
}

/**
 * "Rebase stack": asks the user, then rebases and pushes each branch of the stack of the plan. Returns after the run.
 * It throws an error with a message when the run cannot start.
 */
export async function runRebaseStack(groupId: string, planId: string): Promise<void> {
    const plan = cachedPlan(planId);
    if (!plan || running(groupId)) return;
    const entries = planStack(plan);
    if (entries.length === 0) throw new Error('The plan has no open pull requests to rebase.');
    const instructions = await confirmRebaseStack(entries);
    if (instructions === undefined) return;
    await saveWorktrees(planId, entries);
    startRun(groupId, 'rebase');
    planRunner.hold(planId);
    // The children use the head of their parent on the host before the run as their old base.
    const heads = new Map(entries.map(entry => [entry.key, cachedPullRequest(queryClient, entry.url)?.headRefOid]));
    let result: StackRunResult;
    try {
        result = await rebaseStack(entries, {
            git: {
                check: (worktree, onto, oldBases) => api.git.rebaseCheck(worktree, onto, oldBases).finally(gitChanged),
                changes: worktree => api.git.changes(worktree),
                pushWithLease: worktree => api.git.pushWithLease(worktree).finally(gitChanged)
            },
            agent: (entry, prompt) => rebaseWithAgent(planId, entry, prompt).finally(gitChanged),
            busyReason: entry => busyReason(plan, entry),
            createWorktree: entry => planRunner.createStepWorktree(planId, entry.stepId).finally(gitChanged),
            retarget: (entry, base) => retarget(planId, entry, base),
            headBefore: entry => heads.get(entry.key) || undefined,
            instructions,
            progress: (key, state) => {
                progressOf(groupId)(key, state);
                // A pushed branch has no rebase that waits anymore.
                const entry = entries.find(item => item.key === key);
                if (state.status === 'done' && entry?.restackWaiting) void planRunner.restackPushed(planId, entry.stepId);
            }
        });
    } catch (error) {
        result = { status: 'stopped', key: '', reason: 'error', text: errorText(error) };
    } finally {
        await planRunner.release(planId);
    }
    patchRun(groupId, current => ({ ...current, status: 'finished', result }));
}

/** The start of a turn is a little before the prompt. This covers the clocks of the agent and the app. */
const TURN_MARGIN_MS = 2000;
/** The longest time that "Rebase stack" waits for one agent. Then the run checks the branch and stops. */
const AGENT_TURN_TIMEOUT_MS = 60 * 60_000;

/**
 * Gives the rebase prompt to the agent of the step, and waits until the agent ends its turn. Without an agent, a new
 * agent starts. The usage budget can stop a new agent.
 */
async function rebaseWithAgent(planId: string, entry: StackEntry, prompt: string): Promise<void> {
    const step = cachedPlan(planId)?.steps.find(item => item.id === entry.stepId);
    const wait = budgetWait(undefined, step?.repo);
    if (wait) throw new Error(`The usage budget stops new agents: ${wait}.`);
    const from = Date.now() - TURN_MARGIN_MS;
    await planRunner.followUp(planId, entry.stepId, prompt, `Rebasing ${entry.branch} onto ${entry.onto}`);
    const sessionId = cachedPlan(planId)?.steps.find(item => item.id === entry.stepId)?.sessionId;
    if (!sessionId) throw new Error('The agent did not start.');
    await waitForTurnEnd(sessionId, from, AGENT_TURN_TIMEOUT_MS);
}

/**
 * Waits until the agent of a session ends a turn that started after `from`, or stops, or its tab closes. Only "done"
 * ends a turn: a new agent can be "idle" before it gets the prompt. After `timeout`, the wait ends too.
 */
export function waitForTurnEnd(sessionId: string, from: number, timeout: number): Promise<void> {
    return new Promise(resolve => {
        let seen = false;
        const ended = () => {
            const update = agentStateStore.getSnapshot().get(sessionId);
            if (!update) return seen;
            seen = true;
            return update.state === 'exited' || (update.state === 'done' && update.at >= from);
        };
        if (ended()) {
            resolve();
            return;
        }
        const finish = () => {
            clearTimeout(limit);
            unsubscribe();
            resolve();
        };
        const limit = setTimeout(finish, timeout);
        const unsubscribe = agentStateStore.subscribe(() => {
            if (ended()) finish();
        });
    });
}

/** Puts the merged pull requests into the merged list of each repository, so the plan sees them without a load. */
function patchMergedBranches(plan: Plan, merged: MergeStackResult['merged']): void {
    for (const { entry, pr } of merged) {
        const step = plan.steps.find(item => item.id === entry.stepId);
        if (!step?.repo) continue;
        queryClient.setQueryData<Record<string, MergedPullRequest>>([...keyRoots.mergedBranches, step.repo], list => ({
            ...(list ?? {}),
            [entry.branch]: { number: pr.number, title: pr.title, headSha: pr.headRefOid }
        }));
    }
}

/**
 * "Merge stack": asks the user, then merges the ready pull requests of the stack from the bottom up. Each merge goes
 * to the review provider of the repository. Returns after the run.
 */
export async function runMergeStack(groupId: string, planId: string): Promise<void> {
    const plan = cachedPlan(planId);
    if (!plan || running(groupId)) return;
    const entries = planStack(plan);
    if (entries.length === 0) throw new Error('The plan has no open pull requests to merge.');
    if (!(await confirmMergeStack(entries))) return;
    startRun(groupId, 'merge');
    planRunner.hold(planId);
    const stepOf = (entry: StackEntry): PlanStep => {
        const step = cachedPlan(planId)?.steps.find(item => item.id === entry.stepId);
        if (!step?.repo) throw new Error(`The step of #${entry.number} has no repository.`);
        return step;
    };
    let result: MergeStackResult;
    try {
        result = await mergeStack(entries, {
            host: {
                // The load writes the pull request into the cache, so the rows show the newest state.
                load: entry => loadPullRequest(stepOf(entry)),
                merge: (entry, pr, method) => mergePullRequest(stepOf(entry).repo as string, pr, method, parsePullRequestLink(pr.url)?.repo),
                retarget: (entry, base) => retarget(planId, entry, base),
                wait: ms => new Promise(resolve => setTimeout(resolve, ms))
            },
            blocker: pr => {
                if (!pr.viewerCanMerge) return `You cannot merge #${pr.number}. Ask for write access to the repository.`;
                return mergeStackBlocker(pr) ?? mergeBlocker(pr);
            },
            method: pr => selectMergeMethod(pr, undefined),
            progress: progressOf(groupId)
        });
        patchMergedBranches(plan, result.merged);
    } catch (error) {
        result = { status: 'stopped', key: '', reason: 'error', text: errorText(error), merged: [] };
    } finally {
        // The plan now sees the merges, and rebases the branch above the last merge when that is necessary.
        await planRunner.release(planId);
    }
    patchRun(groupId, current => ({ ...current, status: 'finished', result }));
}
