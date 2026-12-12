import { MAX_PLAN_STEPS, MAX_TITLE_LENGTH, newStep, type Plan, type PlanStep } from './plans';

/**
 * The changes to a plan that the `shipwarden` CLI and the MCP server can make. The main process checks the values and
 * sends the change to the page. The page applies it with `applyPlanEdit` in its queue of plan saves, so a change does
 * not overwrite a change of the plan runner.
 *
 * The functions of this module use no Electron API and no browser API.
 */

/** The values of a step that an edit can set. A missing value does not change. */
export interface StepInput {
    title?: string;
    description?: string;
    /** The root folder of the main worktree of the repository. */
    repo?: string;
    summary?: string;
    pullRequest?: boolean;
    skip?: boolean;
    reviewed?: boolean;
}

/** The options of a plan that an edit can set. A missing value does not change. */
export interface PlanOptionsInput {
    title?: string;
    idea?: string;
    draftPullRequests?: boolean;
    /** True: the steps stack. False: each step starts from the default branch. */
    stack?: boolean;
    keepAgents?: boolean;
    watchCi?: boolean;
}

export type PlanEdit =
    | { kind: 'update'; options: PlanOptionsInput }
    /** Marks all steps as reviewed and confirms all decisions. */
    | { kind: 'approve' }
    /** `position` is 0-based. Undefined: the step goes last. */
    | { kind: 'step.add'; step: StepInput; position?: number }
    | { kind: 'step.update'; stepId: string; step: StepInput }
    | { kind: 'step.remove'; stepId: string }
    /** `to` is the new 0-based position. */
    | { kind: 'step.move'; stepId: string; to: number };

/** An error with a message for the user. */
export class PlanEditError extends Error {}

/**
 * Returns the step with the ID, the 1-based number, or the title. An ID wins over a number, and a number wins over a
 * title. A title must match one step only.
 */
export function findPlanStep(plan: Pick<Plan, 'steps'>, wanted: string): PlanStep | undefined {
    const text = wanted.trim();
    const byId = plan.steps.find(step => step.id === text);
    if (byId) return byId;
    if (/^\d+$/.test(text)) return plan.steps[Number(text) - 1];
    const lower = text.toLowerCase();
    const byTitle = plan.steps.filter(step => step.title.trim().toLowerCase() === lower);
    return byTitle.length === 1 ? byTitle[0] : undefined;
}

/**
 * Returns the plan with the ID or the title. An ID wins over a title. A title must match one plan only, else the
 * result is the list of the plans with that title.
 */
export function findPlan<T extends Pick<Plan, 'id' | 'title'>>(plans: readonly T[], wanted: string): T | T[] | undefined {
    const text = wanted.trim();
    const byId = plans.find(plan => plan.id === text);
    if (byId) return byId;
    const lower = text.toLowerCase();
    const byTitle = plans.filter(plan => plan.title.trim().toLowerCase() === lower);
    if (byTitle.length === 1) return byTitle[0];
    return byTitle.length > 1 ? byTitle : undefined;
}

/** The index of the first step that an edit can change: the step after the last step that started. */
export function firstEditableIndex(plan: Pick<Plan, 'steps'>): number {
    let index = 0;
    plan.steps.forEach((step, at) => {
        if (step.status !== 'pending') index = at + 1;
    });
    return index;
}

function checkPlanCanChange(plan: Plan): void {
    if (plan.coordinator) throw new PlanEditError('The plan is a coordinator run. Its agent changes the steps.');
    if (plan.status === 'done') throw new PlanEditError('The plan is done. Duplicate it in ShipWarden to change it.');
}

function editableStepIndex(plan: Plan, stepId: string): number {
    const index = plan.steps.findIndex(step => step.id === stepId);
    if (index < 0) throw new PlanEditError('The step does not exist anymore.');
    if (plan.steps[index].status !== 'pending')
        throw new PlanEditError(`Step ${index + 1} started already. ShipWarden can change only the steps that did not start.`);
    return index;
}

function clampPosition(plan: Plan, position: number | undefined, length: number): number {
    const first = firstEditableIndex(plan);
    if (position === undefined) return length;
    if (!Number.isInteger(position) || position < 0) throw new PlanEditError('The position must be a whole number of 1 or more.');
    if (position < first) throw new PlanEditError(`The steps before step ${first + 1} started already. Give a position of ${first + 1} or more.`);
    return Math.min(position, length);
}

function stepWith(step: PlanStep, input: StepInput): PlanStep {
    const next: PlanStep = { ...step };
    if (input.title !== undefined) next.title = input.title.trim().slice(0, MAX_TITLE_LENGTH);
    if (input.description !== undefined) next.description = input.description;
    if (input.repo !== undefined) next.repo = input.repo;
    if (input.pullRequest !== undefined) next.pullRequest = input.pullRequest;
    if (input.skip !== undefined) next.skip = input.skip;
    if (input.summary !== undefined) {
        if (input.summary.trim()) next.summary = input.summary.trim();
        else delete next.summary;
    }
    if (input.reviewed !== undefined) {
        if (input.reviewed) next.reviewed = true;
        else delete next.reviewed;
    }
    return next;
}

/**
 * Returns why the step cannot go from the plan, or undefined when it can go. A step that did not start can always go.
 * A step that started can go only when the plan does not run and the step is not active. The plan runner finds its
 * steps by their place in the list, so a change of the list while a step runs can confuse it. A done plan can lose a
 * step, for example a pull request that the user does not want to merge.
 */
export function stepRemoveProblem(plan: Pick<Plan, 'steps' | 'status' | 'coordinator'>, stepId: string): string | undefined {
    if (plan.coordinator) return 'The plan is a coordinator run. Its agent changes the steps.';
    const index = plan.steps.findIndex(step => step.id === stepId);
    if (index < 0) return 'The step does not exist anymore.';
    const step = plan.steps[index];
    if (step.status === 'pending') return undefined;
    if (step.status === 'running' || step.status === 'attention' || step.status === 'failed')
        return `Step ${index + 1} is active. Skip the step or mark it as done first.`;
    if (plan.status === 'running') return `The plan is running. Pause the plan first, then remove step ${index + 1}.`;
    return undefined;
}

/** Returns the plan without the step. Throws a PlanEditError when the step cannot go (see `stepRemoveProblem`). */
export function withoutStep<P extends Pick<Plan, 'steps' | 'status' | 'coordinator'>>(plan: P, stepId: string): P {
    const problem = stepRemoveProblem(plan, stepId);
    if (problem) throw new PlanEditError(problem);
    return { ...plan, steps: plan.steps.filter(step => step.id !== stepId) };
}

/**
 * Returns the plan with a removed step back at its old index, for an undo. A step with the same ID stays where it is.
 * An index past the end puts the step last.
 */
export function withStepAt<P extends Pick<Plan, 'steps'>>(plan: P, step: PlanStep, index: number): P {
    if (plan.steps.some(item => item.id === step.id)) return plan;
    const steps = [...plan.steps];
    steps.splice(Math.max(0, Math.min(index, steps.length)), 0, step);
    return { ...plan, steps };
}

/** Applies an edit to a plan. Returns the new plan. Throws a PlanEditError with a message for the user. */
export function applyPlanEdit(plan: Plan, edit: PlanEdit, now: number): Plan {
    // A done plan can lose a step. All other edits need a plan that is not done.
    if (edit.kind === 'step.remove' && plan.status === 'done') return { ...withoutStep(plan, edit.stepId), updatedAt: now };
    checkPlanCanChange(plan);
    switch (edit.kind) {
        case 'update': {
            const { options } = edit;
            const next: Plan = { ...plan, updatedAt: now };
            if (options.title !== undefined) {
                const title = options.title.trim().slice(0, MAX_TITLE_LENGTH);
                if (!title) throw new PlanEditError('The plan title is empty. Give a title.');
                next.title = title;
            }
            if (options.idea !== undefined) next.idea = options.idea;
            if (options.draftPullRequests !== undefined) next.draftPullRequests = options.draftPullRequests;
            if (options.stack !== undefined) {
                if (options.stack) delete next.noStack;
                else next.noStack = true;
            }
            if (options.keepAgents !== undefined) {
                if (options.keepAgents) next.keepAgents = true;
                else delete next.keepAgents;
            }
            if (options.watchCi !== undefined) {
                if (options.watchCi) next.watchCi = true;
                else delete next.watchCi;
            }
            return next;
        }
        case 'approve':
            if (plan.status !== 'draft') throw new PlanEditError('The plan is not a draft. Only a draft needs approval.');
            return {
                ...plan,
                updatedAt: now,
                steps: plan.steps.map(step => (step.skip ? step : { ...step, reviewed: true })),
                ...(plan.decisions ? { decisions: plan.decisions.map(decision => ({ ...decision, confirmed: true })) } : {})
            };
        case 'step.add': {
            if (plan.steps.length >= MAX_PLAN_STEPS) throw new PlanEditError(`A plan can have ${MAX_PLAN_STEPS} steps or fewer.`);
            const title = edit.step.title?.trim();
            if (!title) throw new PlanEditError('The step needs a title.');
            const step = stepWith(newStep(edit.step.repo), edit.step);
            const steps = [...plan.steps];
            steps.splice(clampPosition(plan, edit.position, steps.length), 0, step);
            return { ...plan, steps, updatedAt: now };
        }
        case 'step.update': {
            const index = editableStepIndex(plan, edit.stepId);
            if (edit.step.title !== undefined && !edit.step.title.trim()) throw new PlanEditError('The step title is empty. Give a title.');
            const steps = [...plan.steps];
            steps[index] = stepWith(steps[index], edit.step);
            return { ...plan, steps, updatedAt: now };
        }
        case 'step.remove':
            return { ...withoutStep(plan, edit.stepId), updatedAt: now };
        case 'step.move': {
            const index = editableStepIndex(plan, edit.stepId);
            const steps = [...plan.steps];
            const [step] = steps.splice(index, 1);
            steps.splice(clampPosition(plan, edit.to, steps.length), 0, step);
            return { ...plan, steps, updatedAt: now };
        }
    }
}
