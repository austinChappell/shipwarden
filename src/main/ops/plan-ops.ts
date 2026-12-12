import { basename } from 'path';
import type { CliResult } from '@shared/cli';
import { applyPlanEdit, findPlan, findPlanStep, PlanEditError, type PlanEdit, type PlanOptionsInput, type StepInput } from '@shared/plan-edits';
import { newPlan, PLAN_STATUS_LABELS, planProblems, planReview, reviewText, STEP_STATUS_LABELS, type Plan, type PlanStep } from '@shared/plans';
import type { Project } from '@shared/projects';
import { CliError } from '../cli/cli-server';
import { clip } from '../mcp/tools';
import { findRepo, type OpCall, type OpHandler } from './ops-runner';

/** The plan of the "plan" value. */
async function planOf(call: OpCall): Promise<Plan> {
    const wanted = call.text('plan') ?? '';
    const found = findPlan(await call.service.plans(), wanted);
    if (!found) throw new CliError('notFound', `No plan has the ID or the title "${wanted}". Use plan.list to get the plans.`);
    if (Array.isArray(found)) {
        throw new CliError('badRequest', `${found.length} plans have the title "${wanted}". Give the ID: ${found.map(plan => plan.id).join(', ')}.`);
    }
    return found;
}

/** The step of the "step" value. */
function stepOf(call: OpCall, plan: Plan): PlanStep {
    const wanted = call.text('step') ?? '';
    const step = findPlanStep(plan, wanted);
    if (!step) throw new CliError('notFound', `The plan "${plan.title}" has no step "${wanted}". Give the ID, the number, or the title of a step.`);
    return step;
}

/** The project of the "project" value, else the project of the current repository, else the only project. */
async function projectOf(call: OpCall): Promise<Project> {
    const projects = await call.service.projects();
    const wanted = call.text('project');
    if (wanted) {
        const lower = wanted.trim().toLowerCase();
        const found = projects.find(project => project.id === wanted) ?? projects.find(project => project.name.trim().toLowerCase() === lower);
        if (!found) throw new CliError('notFound', `No project has the ID or the name "${wanted}". Use project.list to get the projects.`);
        return found;
    }
    const repo = (await call.here())?.repo;
    const here = repo ? projects.find(project => project.repos.includes(repo)) : undefined;
    if (here) return here;
    if (projects.length === 1) return projects[0];
    throw new CliError('badRequest', 'Give the project. Use project.list to get the projects.');
}

async function projectOfPlan(call: OpCall, plan: Plan): Promise<Project | undefined> {
    return (await call.service.projects()).find(project => project.id === plan.projectId);
}

/**
 * The repository of a step: the given folder or folder name in the project. Without a value, the current repository
 * when it is in the project, else the only repository of the project. Undefined when no default exists.
 */
async function stepRepo(call: OpCall, project: Project | undefined, wanted: string | undefined, required: boolean): Promise<string | undefined> {
    const repos = project?.repos ?? [];
    if (wanted) {
        const found = findRepo(repos, wanted);
        if (!found) {
            throw new CliError(
                'notFound',
                `The project has no repository "${wanted}". Its repositories are: ${repos.map(repo => basename(repo)).join(', ') || 'none'}.`
            );
        }
        return found;
    }
    if (!required) return undefined;
    const here = (await call.here())?.repo;
    if (here && repos.includes(here)) return here;
    if (repos.length === 1) return repos[0];
    throw new CliError(
        'badRequest',
        `Give the repository of the step. The repositories of the project are: ${repos.map(repo => basename(repo)).join(', ') || 'none'}.`
    );
}

/** The values of a step from the input of an operation, or from one item of the "steps" list of plan.create. */
function stepInput(values: Record<string, unknown>): StepInput {
    const input: StepInput = {};
    for (const key of ['title', 'description', 'summary'] as const) {
        const value = values[key];
        if (value === undefined) continue;
        if (typeof value !== 'string') throw new CliError('badRequest', `The step value "${key}" must be a text.`);
        input[key] = value;
    }
    for (const key of ['pullRequest', 'skip', 'reviewed'] as const) {
        const value = values[key];
        if (value === undefined) continue;
        if (typeof value !== 'boolean') throw new CliError('badRequest', `The step value "${key}" must be true or false.`);
        input[key] = value;
    }
    return input;
}

function optionsInput(call: OpCall): PlanOptionsInput {
    const options: PlanOptionsInput = {};
    for (const key of ['title', 'idea'] as const) {
        const value = call.input[key];
        if (typeof value === 'string') options[key] = value;
    }
    for (const key of ['draftPullRequests', 'stack', 'keepAgents', 'watchCi'] as const) {
        const value = call.flag(key);
        if (value !== undefined) options[key] = value;
    }
    return options;
}

/** Applies the edit to the saved plan, so a wrong edit fails before the approval. The page applies it again. */
function checkEdit(plan: Plan, edit: PlanEdit, now: number): Plan {
    try {
        return applyPlanEdit(plan, edit, now);
    } catch (error) {
        if (error instanceof PlanEditError) throw new CliError('badRequest', error.message);
        throw error;
    }
}

/** A short text of a plan for a person: the title, the status, and one line for each step. */
export function planText(plan: Plan, repoName: (repo: string) => string = basename): string {
    const review = planReview(plan);
    const lines = [`${plan.title}  [${PLAN_STATUS_LABELS[plan.status]}]  (${plan.id})`];
    if (plan.status === 'draft' && plan.steps.length > 0 && !review.complete) lines.push(reviewText(review));
    plan.steps.forEach((step, index) => {
        const parts = [`  ${index + 1}. ${step.title || 'No title'}`, `[${STEP_STATUS_LABELS[step.status]}]`];
        if (step.repo) parts.push(repoName(step.repo));
        if (step.pr) parts.push(`PR #${step.pr.number}`);
        if (plan.status === 'draft' && !step.skip && !step.reviewed) parts.push('(not reviewed)');
        lines.push(parts.join('  '));
        if (step.detail && (step.status === 'attention' || step.status === 'failed')) lines.push(`     ${step.detail}`);
    });
    if (plan.steps.length === 0) lines.push('  No steps.');
    return lines.join('\n');
}

/** Sends a plan edit to the page, and returns the saved plan. */
async function edit(call: OpCall, plan: Plan, change: PlanEdit, summary: string, message: (saved: Plan) => string): Promise<CliResult> {
    checkEdit(plan, change, call.now());
    await call.approve(`${summary} in the plan "${clip(plan.title, 80)}"`);
    const result = await call.page({ action: 'plan.edit', planId: plan.id, edit: change });
    const saved = result.plan ?? plan;
    return { message: `${message(saved)}\n\n${planText(saved)}`, plan: saved };
}

/** Runs a plan action of the plan runner in the page. */
async function runnerAction(call: OpCall, action: 'plan.run' | 'plan.pause' | 'plan.resume', summary: string): Promise<CliResult> {
    const plan = await planOf(call);
    if (plan.coordinator) throw new CliError('badRequest', 'The plan is a coordinator run. Its agent starts the workers.');
    if (action === 'plan.run') {
        if (plan.status !== 'draft') throw new CliError('badRequest', 'The plan ran already. Duplicate it in ShipWarden to run it again.');
        // A step with a new task needs the task manager of the plan. The page checks it again when it makes the tasks.
        const problems = planProblems(plan, (await projectOfPlan(call, plan))?.repos ?? [], true);
        if (problems.length > 0) throw new CliError('badRequest', problems.map(problem => problem.message).join(' '));
        const review = planReview(plan);
        if (!review.complete) throw new CliError('badRequest', `${reviewText(review)} Use plan.approve, or mark each step as reviewed.`);
    }
    if (action === 'plan.pause' && plan.status !== 'running')
        throw new CliError('badRequest', `The plan is ${PLAN_STATUS_LABELS[plan.status].toLowerCase()}. Only a running plan can pause.`);
    if (action === 'plan.resume' && plan.status !== 'paused')
        throw new CliError('badRequest', `The plan is ${PLAN_STATUS_LABELS[plan.status].toLowerCase()}. Only a paused plan can resume.`);
    await call.approve(`${summary} "${clip(plan.title, 80)}"`);
    const result = await call.page({ action, planId: plan.id });
    const saved = result.plan ?? plan;
    return { message: `${result.message}\n\n${planText(saved)}`, plan: saved };
}

async function stepAction(call: OpCall, command: 'continue' | 'done' | 'skip', summary: string): Promise<CliResult> {
    const plan = await planOf(call);
    const step = stepOf(call, plan);
    const number = plan.steps.indexOf(step) + 1;
    if (plan.coordinator) throw new CliError('badRequest', 'The plan is a coordinator run. Its agent controls the workers.');
    if (plan.status === 'draft') throw new CliError('badRequest', 'The plan is a draft. Use plan.step.update to change a step before the plan runs.');
    const stopped = step.status === 'running' || step.status === 'attention' || step.status === 'failed';
    if (command !== 'skip' && !stopped)
        throw new CliError(
            'badRequest',
            `Step ${number} is ${STEP_STATUS_LABELS[step.status].toLowerCase()}. Only a started step can continue or be marked as done.`
        );
    if (command === 'skip' && (step.status === 'done' || step.status === 'skipped'))
        throw new CliError('badRequest', `Step ${number} is ${STEP_STATUS_LABELS[step.status].toLowerCase()} already.`);
    await call.approve(`${summary} step ${number} "${clip(step.title, 80)}" of the plan "${clip(plan.title, 80)}"`);
    const result = await call.page({ action: 'plan.step', planId: plan.id, stepId: step.id, command });
    const saved = result.plan ?? plan;
    return { message: `${result.message}\n\n${planText(saved)}`, plan: saved };
}

export const PLAN_OPS: Record<string, OpHandler> = {
    async 'plan.list'(call) {
        const projects = await call.service.projects();
        const wanted = call.text('project');
        let project: Project | undefined;
        if (wanted) project = await projectOf(call);
        const status = call.text('status');
        const plans = (await call.service.plans()).filter(plan => (!project || plan.projectId === project.id) && (!status || plan.status === status));
        const items = plans.map(plan => ({
            id: plan.id,
            title: plan.title,
            status: plan.status,
            project: projects.find(item => item.id === plan.projectId)?.name ?? plan.projectId,
            steps: plan.steps.length,
            done: plan.steps.filter(step => step.status === 'done' || step.status === 'skipped').length,
            ...(plan.coordinator ? { coordinator: true } : {}),
            updatedAt: plan.updatedAt
        }));
        const message = items.length
            ? items.map(item => `${item.id}  ${item.title}  [${PLAN_STATUS_LABELS[item.status]}, ${item.done}/${item.steps} steps]  ${item.project}`).join('\n')
            : 'No plans.';
        return { message, plans: items };
    },

    async 'plan.get'(call) {
        const plan = await planOf(call);
        return { message: planText(plan), plan };
    },

    async 'plan.create'(call) {
        const project = await projectOf(call);
        const now = call.now();
        let plan: Plan = checkEdit(newPlan(project.id, now), { kind: 'update', options: optionsInput(call) }, now);
        const steps = call.input.steps;
        if (steps !== undefined && !Array.isArray(steps)) throw new CliError('badRequest', 'The value of "steps" must be a JSON list of steps.');
        for (const [index, item] of (steps ?? []).entries()) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) throw new CliError('badRequest', `Step ${index + 1} must be a JSON object.`);
            const values = item as Record<string, unknown>;
            const repo = await stepRepo(call, project, typeof values.repo === 'string' ? values.repo : undefined, true);
            plan = checkEdit(plan, { kind: 'step.add', step: { ...stepInput(values), ...(repo ? { repo } : {}) } }, now);
        }
        await call.approve(`Create the plan "${clip(plan.title, 80)}" with ${plan.steps.length} steps in ${project.name}`);
        const result = await call.page({ action: 'plan.create', plan });
        const saved = result.plan ?? plan;
        return { message: `Created the plan.\n\n${planText(saved)}`, plan: saved };
    },

    async 'plan.update'(call) {
        const plan = await planOf(call);
        const options = optionsInput(call);
        if (Object.keys(options).length === 0) throw new CliError('badRequest', 'Give a value to change, for example the title.');
        return edit(call, plan, { kind: 'update', options }, `Change ${Object.keys(options).join(', ')}`, () => 'Changed the plan.');
    },

    async 'plan.remove'(call) {
        const plan = await planOf(call);
        await call.approve(`Delete the plan "${clip(plan.title, 80)}" with ${plan.steps.length} steps`);
        const result = await call.page({ action: 'plan.remove', planId: plan.id });
        return { message: result.message, removed: plan.id };
    },

    async 'plan.approve'(call) {
        const plan = await planOf(call);
        return edit(call, plan, { kind: 'approve' }, 'Mark all steps as reviewed and confirm all decisions', () => 'Approved the plan.');
    },

    'plan.run': call => runnerAction(call, 'plan.run', 'Run the plan'),
    'plan.pause': call => runnerAction(call, 'plan.pause', 'Pause the plan'),
    'plan.resume': call => runnerAction(call, 'plan.resume', 'Resume the plan'),

    async 'plan.step.add'(call) {
        const plan = await planOf(call);
        const repo = await stepRepo(call, await projectOfPlan(call, plan), call.text('repo'), true);
        const position = call.number('position');
        const step = { ...stepInput(call.input), ...(repo ? { repo } : {}) };
        const change: PlanEdit = { kind: 'step.add', step, ...(position !== undefined ? { position: position - 1 } : {}) };
        return edit(call, plan, change, `Add the step "${clip(step.title ?? '', 80)}"`, saved => `Added the step. The plan has ${saved.steps.length} steps.`);
    },

    async 'plan.step.update'(call) {
        const plan = await planOf(call);
        const step = stepOf(call, plan);
        const repo = await stepRepo(call, await projectOfPlan(call, plan), call.text('repo'), false);
        const input = { ...stepInput(call.input), ...(repo ? { repo } : {}) };
        if (Object.keys(input).length === 0) throw new CliError('badRequest', 'Give a value to change, for example the title.');
        return edit(
            call,
            plan,
            { kind: 'step.update', stepId: step.id, step: input },
            `Change ${Object.keys(input).join(', ')} of step ${plan.steps.indexOf(step) + 1}`,
            () => 'Changed the step.'
        );
    },

    async 'plan.step.remove'(call) {
        const plan = await planOf(call);
        const step = stepOf(call, plan);
        const change: PlanEdit = { kind: 'step.remove', stepId: step.id };
        checkEdit(plan, change, call.now());
        const number = plan.steps.indexOf(step) + 1;
        const pr = step.pr ? ` Its pull request #${step.pr.number} goes from the PR group of the plan. The pull request stays open.` : '';
        // A step that started has a branch, and possibly a pull request. Each removal of such a step needs an approval.
        await call.approve(
            `Remove step ${number} "${clip(step.title, 80)}" from the plan "${clip(plan.title, 80)}".${pr}`,
            undefined,
            step.status !== 'pending'
        );
        const result = await call.page({ action: 'plan.edit', planId: plan.id, edit: change });
        const saved = result.plan ?? plan;
        return { message: `Removed the step. The plan has ${saved.steps.length} steps.\n\n${planText(saved)}`, plan: saved };
    },

    async 'plan.step.move'(call) {
        const plan = await planOf(call);
        const step = stepOf(call, plan);
        const to = call.number('to') ?? 0;
        return edit(
            call,
            plan,
            { kind: 'step.move', stepId: step.id, to: to - 1 },
            `Move step ${plan.steps.indexOf(step) + 1} to position ${to}`,
            () => 'Moved the step.'
        );
    },

    'plan.step.continue': call => stepAction(call, 'continue', 'Continue'),
    'plan.step.done': call => stepAction(call, 'done', 'Mark as done'),
    'plan.step.skip': call => stepAction(call, 'skip', 'Skip')
};
