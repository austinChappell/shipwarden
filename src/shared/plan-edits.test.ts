import { describe, expect, it } from 'vitest';
import { applyPlanEdit, findPlan, findPlanStep, firstEditableIndex, PlanEditError, stepRemoveProblem, withStepAt } from './plan-edits';
import { MAX_PLAN_STEPS, newPlan, newStep, type Plan, type PlanStep } from './plans';

const step = (id: string, change: Partial<PlanStep> = {}): PlanStep => ({ ...newStep('/r/app'), id, title: `Step ${id}`, ...change });

function plan(change: Partial<Plan> = {}): Plan {
    return { ...newPlan('p1', 1), id: 'plan1', title: 'Plan', steps: [step('a'), step('b'), step('c')], ...change };
}

const ids = (value: Plan) => value.steps.map(item => item.id);

describe('findPlanStep and findPlan', () => {
    it('finds a step by its ID, its number, or one matching title', () => {
        const value = plan({ steps: [step('a'), step('b', { title: 'Same' }), step('c', { title: 'same' })] });
        expect(findPlanStep(value, 'a')?.id).toBe('a');
        expect(findPlanStep(value, '2')?.id).toBe('b');
        expect(findPlanStep(value, 'Step a')?.id).toBe('a');
        expect(findPlanStep(value, 'same')).toBeUndefined();
        expect(findPlanStep(value, '9')).toBeUndefined();
    });

    it('finds a plan by its ID or one matching title, and lists the plans with the same title', () => {
        const plans = [plan(), plan({ id: 'plan2', title: 'Other' }), plan({ id: 'plan3', title: 'other' })];
        expect(findPlan(plans, 'plan1')).toBe(plans[0]);
        expect(findPlan(plans, ' Plan ')).toBe(plans[0]);
        expect(findPlan(plans, 'OTHER')).toEqual([plans[1], plans[2]]);
        expect(findPlan(plans, 'none')).toBeUndefined();
    });
});

describe('applyPlanEdit', () => {
    it('adds a step at a position or last', () => {
        const last = applyPlanEdit(plan(), { kind: 'step.add', step: { title: ' New ', description: 'Do it', reviewed: true } }, 5);
        expect(last.steps).toHaveLength(4);
        expect(last.steps[3]).toMatchObject({ title: 'New', description: 'Do it', reviewed: true, status: 'pending', pullRequest: true });
        expect(last.updatedAt).toBe(5);
        const first = applyPlanEdit(plan(), { kind: 'step.add', step: { title: 'New', repo: '/r/api' }, position: 0 }, 5);
        expect(first.steps[0]).toMatchObject({ title: 'New', repo: '/r/api' });
        expect(() => applyPlanEdit(plan(), { kind: 'step.add', step: { title: ' ' } }, 5)).toThrow('needs a title');
    });

    it('keeps a new step after the steps that started', () => {
        const running = plan({ status: 'running', steps: [step('a', { status: 'done' }), step('b', { status: 'running' }), step('c')] });
        expect(firstEditableIndex(running)).toBe(2);
        expect(() => applyPlanEdit(running, { kind: 'step.add', step: { title: 'X' }, position: 1 }, 5)).toThrow('Give a position of 3 or more');
        expect(ids(applyPlanEdit(running, { kind: 'step.add', step: { title: 'X' }, position: 2 }, 5))[2]).not.toBe('c');
    });

    it('changes, removes, and moves only the steps that did not start', () => {
        const running = plan({ status: 'running', steps: [step('a', { status: 'running' }), step('b'), step('c')] });
        expect(() => applyPlanEdit(running, { kind: 'step.update', stepId: 'a', step: { title: 'X' } }, 5)).toThrow('started already');
        expect(() => applyPlanEdit(running, { kind: 'step.remove', stepId: 'a' }, 5)).toThrow(PlanEditError);
        expect(() => applyPlanEdit(running, { kind: 'step.move', stepId: 'c', to: 0 }, 5)).toThrow('Give a position of 2 or more');
        expect(ids(applyPlanEdit(running, { kind: 'step.move', stepId: 'c', to: 1 }, 5))).toEqual(['a', 'c', 'b']);
        expect(ids(applyPlanEdit(running, { kind: 'step.remove', stepId: 'b' }, 5))).toEqual(['a', 'c']);
        const changed = applyPlanEdit(plan(), { kind: 'step.update', stepId: 'b', step: { summary: '', reviewed: false, skip: true, pullRequest: false } }, 5);
        expect(changed.steps[1]).toMatchObject({ skip: true, pullRequest: false });
        expect(changed.steps[1]).not.toHaveProperty('reviewed');
        expect(() => applyPlanEdit(plan(), { kind: 'step.update', stepId: 'x', step: { title: 'X' } }, 5)).toThrow('does not exist');
    });

    it('changes the options of the plan', () => {
        const changed = applyPlanEdit(
            plan({ keepAgents: true }),
            { kind: 'update', options: { title: 'New', stack: false, keepAgents: false, watchCi: true } },
            5
        );
        expect(changed).toMatchObject({ title: 'New', noStack: true, watchCi: true });
        expect(changed).not.toHaveProperty('keepAgents');
        expect(() => applyPlanEdit(plan(), { kind: 'update', options: { title: ' ' } }, 5)).toThrow('title is empty');
    });

    it('approves a draft: all steps that run are reviewed and all decisions are confirmed', () => {
        const draft = plan({ steps: [step('a'), step('b', { skip: true })], decisions: [{ id: 'd', text: 'One', confirmed: false }] });
        const approved = applyPlanEdit(draft, { kind: 'approve' }, 5);
        expect(approved.steps.map(item => item.reviewed ?? false)).toEqual([true, false]);
        expect(approved.decisions?.[0].confirmed).toBe(true);
        expect(() => applyPlanEdit(plan({ status: 'running' }), { kind: 'approve' }, 5)).toThrow('not a draft');
    });

    it('refuses a done plan, a coordinator run, and too many steps', () => {
        const add = { kind: 'step.add', step: { title: 'X' } } as const;
        expect(() => applyPlanEdit(plan({ status: 'done' }), add, 5)).toThrow('is done');
        expect(() => applyPlanEdit(plan({ coordinator: { worktree: '/w', depth: 0 } }), add, 5)).toThrow('coordinator run');
        const full = plan({ steps: Array.from({ length: MAX_PLAN_STEPS }, (_item, index) => step(String(index))) });
        expect(() => applyPlanEdit(full, add, 5)).toThrow(`${MAX_PLAN_STEPS} steps or fewer`);
    });
});

describe('stepRemoveProblem and withStepAt', () => {
    it('removes a step that started only when the plan does not run and the step is not active', () => {
        const done = step('a', { status: 'done', pr: { url: 'https://github.com/o/r/pull/1', number: 1, base: 'main' } });
        const paused = plan({ status: 'paused', steps: [done, step('b', { status: 'attention' }), step('c')] });
        expect(stepRemoveProblem(paused, 'a')).toBeUndefined();
        expect(stepRemoveProblem(paused, 'b')).toBe('Step 2 is active. Skip the step or mark it as done first.');
        expect(stepRemoveProblem(paused, 'c')).toBeUndefined();
        expect(stepRemoveProblem(paused, 'x')).toBe('The step does not exist anymore.');
        expect(stepRemoveProblem({ ...paused, status: 'running' }, 'a')).toBe('The plan is running. Pause the plan first, then remove step 1.');
        expect(ids(applyPlanEdit(paused, { kind: 'step.remove', stepId: 'a' }, 5))).toEqual(['b', 'c']);
    });

    it('removes a step from a done plan, but does not change its content', () => {
        const done = plan({ status: 'done', steps: [step('a', { status: 'done' }), step('b', { status: 'done' })] });
        const removed = applyPlanEdit(done, { kind: 'step.remove', stepId: 'a' }, 5);
        expect(ids(removed)).toEqual(['b']);
        expect(removed.updatedAt).toBe(5);
        expect(() => applyPlanEdit(done, { kind: 'step.add', step: { title: 'X' } }, 5)).toThrow('is done');
    });

    it('puts a removed step back at its old index, once', () => {
        const value = plan();
        const removed = value.steps[1];
        const without = { ...value, steps: value.steps.filter(item => item.id !== 'b') };
        expect(ids(withStepAt(without, removed, 1))).toEqual(['a', 'b', 'c']);
        expect(ids(withStepAt(without, removed, 9))).toEqual(['a', 'c', 'b']);
        expect(withStepAt(value, removed, 0)).toBe(value);
    });
});

describe('the changes of a plan that ran', () => {
    const done = plan({ status: 'done', steps: [step('a', { status: 'done' }), step('b', { status: 'done' })] });

    it('can change the title and the order, but not the options', () => {
        expect(applyPlanEdit(done, { kind: 'update', options: { title: 'New' } }, 2).title).toBe('New');
        expect(ids(applyPlanEdit(done, { kind: 'step.move', stepId: 'b', to: 0 }, 2))).toEqual(['b', 'a']);
        expect(() => applyPlanEdit(done, { kind: 'update', options: { title: 'New', idea: 'x' } }, 2)).toThrow('The plan is done.');
    });

    it('keeps the order of the started steps while the plan runs', () => {
        expect(() => applyPlanEdit({ ...done, status: 'running' }, { kind: 'step.move', stepId: 'b', to: 0 }, 2)).toThrow('Pause the plan first');
    });

    it('turns the PR group off and on', () => {
        const off = applyPlanEdit(plan(), { kind: 'update', options: { prGroup: false } }, 2);
        expect(off.noPrGroup).toBe(true);
        expect(applyPlanEdit(off, { kind: 'update', options: { prGroup: true } }, 3)).not.toHaveProperty('noPrGroup');
    });
});
