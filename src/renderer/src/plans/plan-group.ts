import { stepRemoveProblem, withoutStep, withStepAt } from '@shared/plan-edits';
import { groupInPlanOrder, planInGroupOrder, stepPrKey } from '@shared/plan-group-order';
import {
    movePullRequest,
    newGroup,
    parsePullRequestLink,
    prKey,
    withPullRequest,
    withPullRequestAt,
    type GroupPullRequest,
    type PrGroup
} from '@shared/pr-groups';
import type { Plan, PlanStep } from '@shared/plans';
import { cachedGroup, createGroup, loadGroups, removeGroup, updateGroup, useGroups } from '../github/pr-group-store';
import { cachedPlan, loadPlans, updatePlan } from './plan-queries';

/** The pull requests of the steps, in the order of the steps. */
export function planPullRequests(plan: Plan): GroupPullRequest[] {
    return plan.steps.flatMap(step => {
        const parsed = step.pr ? parsePullRequestLink(step.pr.url) : undefined;
        return parsed ? [{ ...parsed, title: step.title }] : [];
    });
}

/** The note that ShipWarden writes for the group of a plan: the source plan and the merge order. */
function planGroupNote(title: string, pullRequests: GroupPullRequest[]): string {
    return `The pull requests come from the plan "${title}". Merge them in this order: ${pullRequests.map(pr => prKey(pr)).join(', ')}.`;
}

/**
 * Returns `next` with the merge order of its pull requests in the note. A note that the user changed stays. `before` is
 * the group before the change: its note shows whether ShipWarden wrote the note.
 */
function withMergeOrderNote(before: PrGroup, next: PrGroup, planTitle: string): PrGroup {
    const autoNote = before.note === planGroupNote(planTitle, before.pullRequests);
    return autoNote ? { ...next, note: planGroupNote(planTitle, next.pullRequests) } : next;
}

/**
 * Returns the PR group of the plan with all pull requests of the plan. The group of an earlier call gets the new pull
 * requests. Without a group, a new group gets the title of the plan, and the merge order as its note. The group keeps
 * the ID of the plan in `planId`. This is the link between the plan and the group.
 */
export async function syncPlanGroup(plan: Plan, pullRequests = planPullRequests(plan)): Promise<PrGroup> {
    const existing = (await loadGroups()).find(group => group.planId === plan.id);
    if (existing) {
        const updated = await updateGroup(existing.id, current =>
            withMergeOrderNote(
                current,
                pullRequests.reduce((group, pr) => withPullRequest(group, pr), current),
                plan.title
            )
        );
        return updated ?? existing;
    }
    return createGroup({ ...newGroup(Date.now(), plan.title, pullRequests), planId: plan.id, note: planGroupNote(plan.title, pullRequests) });
}

/**
 * Makes the PR group of a plan when the user asks for it, or updates the group that exists. The next pull requests of
 * the plan go into the group too, also when the user turned the group off before.
 */
export async function openPlanGroup(plan: Plan): Promise<PrGroup> {
    if (plan.noPrGroup) await updatePlan(plan.id, current => ({ ...current, noPrGroup: undefined }));
    return syncPlanGroup(plan);
}

/** Deletes a group. The plan of the group does not make the group again with its next pull request. */
export async function deleteGroup(groupId: string): Promise<void> {
    const planId = cachedGroup(groupId)?.planId;
    await removeGroup(groupId);
    if (planId) await updatePlan(planId, plan => ({ ...plan, noPrGroup: true }));
}

/**
 * Gives the PR group of a plan the new title of the plan. The name and the note change only when ShipWarden wrote them.
 * A name or a note that the user changed stays.
 */
export async function renamePlanGroup(planId: string, before: string, after: string): Promise<void> {
    const group = (await loadGroups()).find(item => item.planId === planId);
    if (!group) return;
    await updateGroup(group.id, current => ({
        ...current,
        name: current.name === before ? after : current.name,
        note: current.note === planGroupNote(before, current.pullRequests) ? planGroupNote(after, current.pullRequests) : current.note
    }));
}

/**
 * Removes a pull request from the PR group of the plan, for example the old pull request of a step. A note that
 * ShipWarden wrote gets the new merge order.
 */
export async function removeFromPlanGroup(plan: Plan, key: string): Promise<void> {
    const group = (await loadGroups()).find(item => item.planId === plan.id);
    if (!group) return;
    const lower = key.toLowerCase();
    await updateGroup(group.id, current =>
        withMergeOrderNote(current, { ...current, pullRequests: current.pullRequests.filter(pr => prKey(pr).toLowerCase() !== lower) }, plan.title)
    );
}

/** The PR group of the plan, or undefined. */
export function usePlanGroup(planId: string): PrGroup | undefined {
    const { groups } = useGroups();
    return groups.find(group => group.planId === planId);
}

/** Puts the pull requests of the PR group of the plan in the order of the steps of the plan. */
export async function syncGroupOrder(plan: Plan): Promise<void> {
    const group = (await loadGroups()).find(item => item.planId === plan.id);
    if (!group) return;
    await updateGroup(group.id, current => withMergeOrderNote(current, groupInPlanOrder(current, plan), plan.title));
}

/**
 * Moves a pull request of a group to the index `to`. When a plan made the group, the steps of the plan get the same
 * order as the pull requests.
 */
export async function moveGroupPullRequest(groupId: string, key: string, to: number): Promise<void> {
    const planId = cachedGroup(groupId)?.planId;
    const plan = planId ? cachedPlan(planId) : undefined;
    const group = await updateGroup(groupId, current => {
        const next = movePullRequest(current, key, to);
        return plan ? withMergeOrderNote(current, next, plan.title) : next;
    });
    if (group && plan) await updatePlan(plan.id, current => planInGroupOrder(current, group));
}

/** What `removeGroupPullRequest` and `removePlanStep` remove: the step of a plan, and its pull request in a group. */
interface LinkedRemoval {
    plan?: Plan;
    step?: PlanStep;
    group?: PrGroup;
    /** The key of the pull request (`prKey`). */
    key?: string;
}

/**
 * Removes a step from its plan and its pull request from the PR group, in one action. So the plan and the group keep
 * the same pull requests. Returns a function that puts both back at their old places. Throws an error with a message
 * for the user when the step cannot go now. Then nothing changes.
 */
async function removeLinked({ plan, step, group, key }: LinkedRemoval): Promise<() => Promise<void>> {
    if (plan && step) {
        const problem = stepRemoveProblem(plan, step.id);
        if (problem) throw new Error(problem);
    }
    const stepIndex = plan && step ? plan.steps.indexOf(step) : -1;
    const lower = key?.toLowerCase();
    const prIndex = group && lower ? group.pullRequests.findIndex(item => prKey(item).toLowerCase() === lower) : -1;
    const pr = group && prIndex >= 0 ? group.pullRequests[prIndex] : undefined;
    if (plan && step) await updatePlan(plan.id, current => withoutStep(current, step.id));
    if (group && pr) {
        await updateGroup(group.id, current => {
            const next = { ...current, pullRequests: current.pullRequests.filter(item => prKey(item).toLowerCase() !== lower) };
            return plan ? withMergeOrderNote(current, next, plan.title) : next;
        });
    }
    return async () => {
        if (plan && step) await updatePlan(plan.id, current => withStepAt(current, step, stepIndex));
        if (group && pr) {
            await updateGroup(group.id, current => {
                const next = withPullRequestAt(current, pr, prIndex);
                return plan ? withMergeOrderNote(current, next, plan.title) : next;
            });
        }
    };
}

/** The step of the plan with the pull request of the key, or undefined. */
export function stepOfPullRequest(plan: Plan, key: string): PlanStep | undefined {
    const lower = key.toLowerCase();
    return plan.steps.find(step => stepPrKey(step) === lower);
}

/**
 * Removes a pull request from a group. When a plan made the group, the step of the pull request goes from the plan
 * too. Else the plan puts the pull request back in the group with its next pull request. Returns the undo.
 */
export async function removeGroupPullRequest(groupId: string, key: string): Promise<() => Promise<void>> {
    const group = cachedGroup(groupId);
    if (!group) throw new Error('The group does not exist anymore.');
    const plan = group.planId ? (await loadPlans()).find(item => item.id === group.planId) : undefined;
    return removeLinked({ plan, step: plan && stepOfPullRequest(plan, key), group, key });
}

/** Removes a step from a plan. Its pull request goes from the PR group of the plan too. Returns the undo. */
export async function removePlanStep(planId: string, stepId: string): Promise<() => Promise<void>> {
    const plan = cachedPlan(planId);
    if (!plan) throw new Error('The plan does not exist anymore.');
    const step = plan.steps.find(item => item.id === stepId);
    if (!step) throw new Error('The step does not exist anymore.');
    const key = step.pr && parsePullRequestLink(step.pr.url);
    const group = key ? (await loadGroups()).find(item => item.planId === planId) : undefined;
    return removeLinked({ plan, step, group, key: key ? prKey(key) : undefined });
}
