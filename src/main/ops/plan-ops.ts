import { basename } from 'path';
import type { CliResult } from '@shared/cli';
import {
    applyPlanEdit,
    findPlan,
    findPlanDecision,
    findPlanStep,
    PlanEditError,
    planPullRequestProblem,
    stepPullRequestProblem,
    type PlanEdit,
    type PlanOptionsInput,
    type StepInput
} from '@shared/plan-edits';
import {
    duplicatePlan,
    MAX_PLAN_STEPS,
    MAX_TITLE_LENGTH,
    newPlan,
    PLAN_STATUS_LABELS,
    planProblems,
    planReview,
    reviewText,
    STEP_STATUS_LABELS,
    type Plan,
    type PlanStep
} from '@shared/plans';
import { isHostWait } from '@shared/host-wait';
import { repoLabel, sameRepoRef } from '@shared/github';
import { projectRepoRef } from './pr-ops';
import { stepPrKey } from '@shared/plan-group-order';
import { prKey } from '@shared/pr-groups';
import { taskLinkOf, type Task, type TaskCollection } from '@shared/tasks';
import type { Project } from '@shared/projects';
import { remoteHostOf } from '@shared/workspace-path';
import { CliError } from '../cli/cli-server';
import { clip } from '../mcp/tools';
import { connectionOf, request } from './task-ops';
import { pullRequestLink } from './pull-request-link';
import { findRepo, type OpCall, type OpHandler } from './ops-runner';

/** The plan of the "plan" value. */
export async function planOf(call: OpCall): Promise<Plan> {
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
export async function projectOf(call: OpCall): Promise<Project> {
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

export async function projectOfPlan(call: OpCall, plan: Plan): Promise<Project | undefined> {
    return (await call.service.projects()).find(project => project.id === plan.projectId);
}

/** The name of a repository for a person: the folder name, and the host of a repository on an SSH host. */
export function repoName(repo: string): string {
    const host = remoteHostOf(repo);
    return host ? `${basename(repo)} (host ${host})` : basename(repo);
}

/**
 * The repositories of a project for an error message: the folder names. A folder name that two repositories have, for
 * example a clone on this Mac and a clone on an SSH host, gives the full paths of these repositories.
 */
function repoChoices(repos: readonly string[]): string {
    const unique = [...new Set(repos)];
    const names = unique.map(repo => basename(repo));
    return unique.map((repo, index) => (names.filter(name => name === names[index]).length > 1 ? repo : names[index])).join(', ') || 'none';
}

/**
 * The repository of a step: the given folder or folder name in the project. Without a value, the current repository
 * when it is in the project, else the only repository of the project. Undefined when no default exists. A folder name
 * that two repositories of the project have gives an error with their full paths.
 */
async function stepRepo(call: OpCall, project: Project | undefined, wanted: string | undefined, required: boolean): Promise<string | undefined> {
    const repos = project?.repos ?? [];
    if (wanted) {
        const found = findRepo(repos, wanted);
        if (!found) throw new CliError('notFound', `The project has no repository "${wanted}". Its repositories are: ${repoChoices(repos)}.`);
        const name = wanted.trim().replace(/\/+$/, '');
        const sameName = found === name ? [] : [...new Set(repos)].filter(repo => basename(repo) === name);
        if (sameName.length > 1) {
            throw new CliError(
                'badRequest',
                `${sameName.length} repositories of the project have the name "${name}". Give the full path of one: ${sameName.join(', ')}.`
            );
        }
        return found;
    }
    if (!required) return undefined;
    const here = (await call.here())?.repo;
    if (here && repos.includes(here)) return here;
    if (repos.length === 1) return repos[0];
    throw new CliError('badRequest', `Give the repository of the step. The repositories of the project are: ${repoChoices(repos)}.`);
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
    for (const key of ['draftPullRequests', 'stack', 'keepAgents', 'watchCi', 'prGroup'] as const) {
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
export function planText(plan: Plan, nameOf: (repo: string) => string = repoName): string {
    const review = planReview(plan);
    const lines = [`${plan.title}  [${PLAN_STATUS_LABELS[plan.status]}]  (${plan.id})`];
    if (plan.status === 'draft' && plan.steps.length > 0 && !review.complete) lines.push(reviewText(review));
    plan.steps.forEach((step, index) => {
        const parts = [`  ${index + 1}. ${step.title || 'No title'}`, `[${STEP_STATUS_LABELS[step.status]}]`];
        if (step.repo) parts.push(nameOf(step.repo));
        if (step.task.kind === 'new') parts.push('new task');
        if (step.task.kind === 'existing') parts.push(`task ${step.task.link.key ?? clip(step.task.link.title, 60)}`);
        if (step.pr) parts.push(`PR #${step.pr.number}`);
        if (plan.status === 'draft' && !step.skip && !step.reviewed) parts.push('(not reviewed)');
        lines.push(parts.join('  '));
        // A pending step of a running plan that waits for its SSH host tells why the plan does not continue.
        const hostWaiting = step.status === 'pending' && plan.status === 'running' && isHostWait(step.detail);
        if (step.detail && (step.status === 'attention' || step.status === 'failed' || hostWaiting)) lines.push(`     ${step.detail}`);
    });
    if (plan.status === 'draft' && plan.taskTarget) lines.push(`New tasks go into: ${plan.taskTarget.collectionName ?? plan.taskTarget.collectionId}`);
    if (plan.steps.length === 0) lines.push('  No steps.');
    if (plan.status === 'draft' && plan.decisions?.length) {
        lines.push('Decisions:');
        plan.decisions.forEach((decision, index) => lines.push(`  ${index + 1}. ${decision.text}${decision.confirmed ? '' : '  (not confirmed)'}`));
    }
    return lines.join('\n');
}

/** The collection of the "collection" value: an ID or a name. Without it, the selected collection of the connection. */
async function collectionFor(call: OpCall, connectionId: string): Promise<TaskCollection> {
    const wanted = (call.text('collection') ?? (await call.service.tasks.selectedCollection(connectionId)))?.trim();
    if (!wanted) throw new CliError('badRequest', 'Give the collection. Use task.connections with "collections" to get the IDs.');
    const list = await request<TaskCollection[]>(call, connectionId, 'collections/list', {});
    const byId = list.find(item => item.id === wanted);
    if (byId) return byId;
    const byName = list.filter(item => item.name.trim().toLowerCase() === wanted.toLowerCase());
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) {
        const ids = byName.map(item => `${item.id}${item.path ? ` (${item.path})` : ''}`).join(', ');
        throw new CliError('badRequest', `${byName.length} collections have the name "${wanted}". Give the ID: ${ids}.`);
    }
    throw new CliError('notFound', `No collection has the ID or the name "${wanted}". Use task.connections with "collections" to get the IDs.`);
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

/**
 * Checks the pull request of the "pr" value for a plan, before the approval: it exists, no other step has it, and its
 * repository is in the project of the plan. Returns its key, its link, its title, and the repositories of the project.
 */
async function planPullRequest(call: OpCall, plan: Plan, exceptStepId?: string) {
    const text = (call.text('pr') ?? '').trim();
    const link = pullRequestLink(text);
    const key = prKey(link);
    const taken = plan.steps.findIndex(step => step.id !== exceptStepId && stepPrKey(step) === key.toLowerCase());
    if (taken >= 0) throw new CliError('badRequest', `Step ${taken + 1} of the plan "${plan.title}" has ${key} already.`);
    const repos = (await projectOfPlan(call, plan))?.repos ?? [];
    await checkProjectClone(call, repos, link.repo);
    const pr = await call.service.pullRequests.get(link.repo, link.number);
    return { key, link: text, title: pr.title, repos };
}

/** Throws an error when no repository of the project is a clone of the repository of a pull request. */
async function checkProjectClone(call: OpCall, repos: readonly string[], repo: ReturnType<typeof pullRequestLink>['repo']): Promise<void> {
    // For a request from an SSH host, a repository on a host gives its saved value. The host can change its remote.
    const remotes = await Promise.all(repos.map(path => projectRepoRef(call, path)));
    if (!remotes.some(remote => sameRepoRef(remote, repo))) {
        throw new CliError('badRequest', `The project of the plan has no clone of ${repoLabel(repo)}. Add the repository to the project in ShipWarden first.`);
    }
}

/**
 * Creates a plan for the pull requests of the "pullRequests" value. Each pull request becomes a done step, and the plan
 * does not run. Checks all pull requests before the approval.
 */
async function createPlanFromPullRequests(call: OpCall, project: Project, values: readonly string[]): Promise<CliResult> {
    const other = ['steps', 'idea', 'draftPullRequests', 'stack', 'keepAgents', 'watchCi', 'prGroup'].filter(key => call.input[key] !== undefined);
    if (other.length > 0) {
        throw new CliError(
            'badRequest',
            `Do not give ${other.join(', ')} with pullRequests. A plan of pull requests that exist does not run. Give only the title, the project, and the pull requests.`
        );
    }
    if (values.length === 0) throw new CliError('badRequest', 'Give one pull request or more in pullRequests.');
    if (values.length > MAX_PLAN_STEPS) throw new CliError('badRequest', `A plan can have ${MAX_PLAN_STEPS} steps or fewer.`);
    const keys = new Set<string>();
    for (const value of values) {
        const link = pullRequestLink(value);
        const key = prKey(link);
        if (keys.has(key.toLowerCase())) throw new CliError('badRequest', `${key} is in the list two times. Give each pull request one time.`);
        keys.add(key.toLowerCase());
        await checkProjectClone(call, project.repos, link.repo);
    }
    const title = (call.text('title') ?? '').trim().slice(0, MAX_TITLE_LENGTH);
    if (!title) throw new CliError('badRequest', 'Give the title of the plan.');
    await call.approve(
        `Create the plan "${clip(title, 80)}" in ${project.name} with ${values.length} pull requests as done steps: ${[...values].map(value => prKey(pullRequestLink(value))).join(', ')}`
    );
    const result = await call.page({ action: 'plan.create.prs', projectId: project.id, title, links: [...values], repos: project.repos });
    if (!result.plan) return { message: result.message };
    return { message: `Created the plan.\n\n${planText(result.plan)}`, plan: result.plan };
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
        const prs = call.input.pullRequests;
        if (prs !== undefined) {
            const values = Array.isArray(prs) ? prs.filter((value): value is string => typeof value === 'string' && !!value.trim()) : [];
            return createPlanFromPullRequests(call, project, values);
        }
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

    async 'plan.duplicate'(call) {
        const plan = await planOf(call);
        if (plan.coordinator) throw new CliError('badRequest', 'The plan is a coordinator run. ShipWarden cannot duplicate it.');
        const title = call.text('title')?.trim();
        const copy = duplicatePlan(plan, call.now());
        if (title) copy.title = title.slice(0, MAX_TITLE_LENGTH);
        await call.approve(`Duplicate the plan "${clip(plan.title, 80)}" as the draft "${clip(copy.title, 80)}"`);
        const saved = (await call.page({ action: 'plan.create', plan: copy })).plan ?? copy;
        return { message: `Made a copy of the plan.\n\n${planText(saved)}`, plan: saved };
    },

    async 'plan.pr.add'(call) {
        const plan = await planOf(call);
        const problem = planPullRequestProblem(plan);
        if (problem) throw new CliError('badRequest', problem);
        const { key, link, title, repos } = await planPullRequest(call, plan);
        await call.approve(`Add ${key} "${clip(title, 80)}" as a done step to the plan "${clip(plan.title, 80)}"`);
        const saved = (await call.page({ action: 'plan.pr.add', planId: plan.id, link, repos })).plan ?? plan;
        return { message: `Added ${key} to the plan.\n\n${planText(saved)}`, plan: saved };
    },

    async 'plan.decision.confirm'(call) {
        const plan = await planOf(call);
        const wanted = call.text('decision') ?? '';
        const decision = findPlanDecision(plan, wanted);
        if (!decision) {
            const count = plan.decisions?.length ?? 0;
            throw new CliError('notFound', `The plan "${plan.title}" has no decision "${wanted}". It has ${count} decisions. Use plan.get to get them.`);
        }
        const confirmed = call.flag('confirmed') ?? true;
        return edit(
            call,
            plan,
            { kind: 'decision.confirm', decisionId: decision.id, confirmed },
            `${confirmed ? 'Confirm' : 'Open again'} the decision "${clip(decision.text, 120)}"`,
            () => (confirmed ? 'Confirmed the decision.' : 'Opened the decision again.')
        );
    },

    async 'plan.task.target'(call) {
        const plan = await planOf(call);
        if (call.flag('clear')) {
            if (call.text('connection') || call.text('collection')) throw new CliError('badRequest', 'Give "clear" without the connection and the collection.');
            return edit(call, plan, { kind: 'task.target' }, 'Remove the task manager', () => 'Removed the task manager from the plan.');
        }
        // A plan that ran fails here, before a request to the task manager.
        checkEdit(plan, { kind: 'task.target' }, call.now());
        const connection = await connectionOf(call);
        const collection = await collectionFor(call, connection.id);
        const target = { connectionId: connection.id, collectionId: collection.id, collectionName: collection.name };
        const { capabilities } = await call.service.tasks.source(connection.id);
        const note = capabilities.create ? '' : ` ${connection.name} cannot make tasks. You can link only tasks that exist.`;
        return edit(
            call,
            plan,
            { kind: 'task.target', target },
            `Set the collection "${clip(collection.name, 80)}" of ${connection.name} for the new tasks`,
            () => `Set the task manager of the plan.${note}`
        );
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

    async 'plan.step.task'(call) {
        const plan = await planOf(call);
        const step = stepOf(call, plan);
        const number = plan.steps.indexOf(step) + 1;
        const taskId = call.text('task')?.trim();
        const makeNew = call.flag('new') === true;
        const clear = call.flag('clear') === true;
        if ([!!taskId, makeNew, clear].filter(Boolean).length !== 1) throw new CliError('badRequest', 'Give one value: the task ID, "new", or "clear".');
        if (!taskId) {
            if (call.text('connection'))
                throw new CliError('badRequest', 'Give the connection only with a task ID. plan.task.target sets the connection of the new tasks.');
            if (makeNew && plan.taskTarget && !(await call.service.tasks.source(plan.taskTarget.connectionId)).capabilities.create) {
                throw new CliError('badRequest', 'The task manager of the plan cannot make tasks. Give a task that exists.');
            }
            return edit(
                call,
                plan,
                { kind: 'step.task', stepId: step.id, task: { kind: makeNew ? 'new' : 'none' } },
                makeNew ? `Make a new task for step ${number} at the start` : `Remove the task from step ${number}`,
                () => (makeNew ? 'ShipWarden makes the task when the plan starts.' : 'Removed the task from the step.')
            );
        }
        // A step that started fails here, before a request to the task manager.
        checkEdit(plan, { kind: 'step.task', stepId: step.id, task: { kind: 'none' } }, call.now());
        const connectionId = call.text('connection') || !plan.taskTarget ? (await connectionOf(call)).id : plan.taskTarget.connectionId;
        const { pluginId } = await call.service.tasks.source(connectionId);
        const task = await request<Task>(call, connectionId, 'tasks/get', { id: taskId });
        const label = task.key ? `${task.key} "${clip(task.title, 80)}"` : `"${clip(task.title, 80)}"`;
        return edit(
            call,
            plan,
            { kind: 'step.task', stepId: step.id, task: { kind: 'existing', link: taskLinkOf(task, connectionId, pluginId) } },
            `Link the task ${label} to step ${number}`,
            () => `Linked the task ${label} to step ${number}.`
        );
    },

    async 'plan.step.pr.link'(call) {
        const plan = await planOf(call);
        const step = stepOf(call, plan);
        const problem = stepPullRequestProblem(plan, step.id);
        if (problem) throw new CliError('badRequest', problem);
        const { key, link, title, repos } = await planPullRequest(call, plan, step.id);
        const number = plan.steps.indexOf(step) + 1;
        if (stepPrKey(step) === key.toLowerCase() && step.status === 'done') throw new CliError('badRequest', `Step ${number} has ${key} already.`);
        const old = step.pr && stepPrKey(step) !== key.toLowerCase() ? ` It replaces #${step.pr.number}.` : '';
        const next = plan.status === 'running' && step.status !== 'done' ? ' The step becomes done, and the plan starts the next step.' : '';
        await call.approve(`Link ${key} "${clip(title, 80)}" to step ${number} "${clip(step.title, 80)}" of the plan "${clip(plan.title, 80)}".${old}${next}`);
        const saved = (await call.page({ action: 'plan.step.pr.link', planId: plan.id, stepId: step.id, link, repos })).plan ?? plan;
        return { message: `Linked ${key} to step ${number}.\n\n${planText(saved)}`, plan: saved };
    },

    'plan.step.continue': call => stepAction(call, 'continue', 'Continue'),
    'plan.step.done': call => stepAction(call, 'done', 'Mark as done'),
    'plan.step.skip': call => stepAction(call, 'skip', 'Skip')
};
