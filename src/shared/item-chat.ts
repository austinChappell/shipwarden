import type { CommentChatMessage } from './comment-chat';
import { pluralize } from './format';
import { firstEditableIndex, planChangeProblem, PlanEditError } from './plan-edits';
import {
    answerProse,
    applyProposal,
    indent,
    MAX_PLAN_STEPS,
    parseProposal,
    PLAN_STATUS_LABELS,
    PROPOSAL_RULES,
    quoted,
    sameText,
    STEP_STATUS_LABELS,
    type Plan,
    type PlanProposal,
    type PlanStep,
    type PromptRepo
} from './plans';
import { commentPlace, groupContext, type GroupPromptInput, type GroupReviewResult } from './pr-groups';

/**
 * The chat about a plan or a PR group. The agent answers in print mode. It reads the code and does not change files.
 * In the chat of a plan, the agent can propose a change to the plan. The plan changes only when the user applies the
 * proposal.
 *
 * The functions of this module use no Electron API and no browser API.
 */

/** The plan or the PR group of a chat. */
export interface ItemChatSubject {
    kind: 'plan' | 'group';
    id: string;
}

/** One difference between a plan and a proposal. */
export interface PlanChange {
    /** For example 'Add step 3: "Write the docs"'. */
    text: string;
    /** The new instructions of the step, in Markdown. */
    detail?: string;
}

/** A change to the plan that the agent proposed in an answer. */
export interface ChatProposal {
    proposal: PlanProposal;
    /** The content of the plan that the agent read, from `planFingerprint`. The proposal applies to this content only. */
    base: string;
    changes: PlanChange[];
    applied?: boolean;
}

export interface ItemChatMessage extends CommentChatMessage {
    proposal?: ChatProposal;
}

/** The chat for the CLI and the MCP server. */
export interface ItemChatSnapshot {
    running: boolean;
    error?: string;
    messages: {
        id: string;
        role: 'user' | 'agent';
        text: string;
        agent?: string;
        at: number;
        /** `problem` tells why the proposal cannot apply now. */
        proposal?: { changes: PlanChange[]; applied: boolean; problem?: string };
    }[];
}

/** Returns the key of a chat. */
export function itemChatKey(subject: ItemChatSubject): string {
    return `${subject.kind}-chat:${subject.id}`;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Proposals                                                                                                           */
/* ------------------------------------------------------------------------------------------------------------------ */

/**
 * Returns a text that changes when the content of the plan changes: the steps, the decisions, or which steps started.
 * A review of a step, a confirmed decision, and the progress of a step that started do not change it.
 */
export function planFingerprint(plan: Pick<Plan, 'steps' | 'decisions'>): string {
    return JSON.stringify([
        plan.steps.map(step => [step.id, step.title, step.description, step.repo ?? '', step.pullRequest, step.skip, step.status !== 'pending']),
        (plan.decisions ?? []).map(decision => [decision.text, decision.detail ?? ''])
    ]);
}

/**
 * Returns the plan with the proposal. In a draft, the proposal replaces the steps and the decisions. In a plan that
 * ran, it replaces only the steps after the last step that started. Throws a PlanEditError with a message for the user.
 */
export function applyChatProposal(plan: Plan, proposal: PlanProposal, agent: string, now: number): Plan {
    const problem = planChangeProblem(plan);
    if (problem) throw new PlanEditError(problem);
    if (plan.status === 'draft') return applyProposal(plan, proposal, agent, now);
    const first = firstEditableIndex(plan);
    const kept = plan.steps.slice(0, first);
    // The agent lists all steps. The steps that started stay as they are.
    const rest = proposal.steps.filter(step => !kept.some(item => sameText(item.title, step.title)));
    const withoutRepo = rest.find(step => !step.repo);
    if (withoutRepo) throw new PlanEditError(`The step "${withoutRepo.title}" has no repository of the project. Ask the agent to select a repository.`);
    if (kept.length + rest.length > MAX_PLAN_STEPS) throw new PlanEditError(`A plan can have ${MAX_PLAN_STEPS} steps or fewer.`);
    const { steps } = applyProposal({ ...plan, steps: plan.steps.slice(first) }, { ...proposal, steps: rest }, agent, now);
    return { ...plan, steps: [...kept, ...steps], updatedAt: now };
}

/** Returns why a proposal cannot apply to the plan now, or undefined when it can. */
export function chatProposalProblem(plan: Plan, chat: ChatProposal): string | undefined {
    if (chat.applied) return 'You applied this change already.';
    const problem = planChangeProblem(plan);
    if (problem) return problem;
    if (planFingerprint(plan) !== chat.base) return 'The plan changed after this answer. Ask the agent for the change again.';
    try {
        applyChatProposal(plan, chat.proposal, '', 0);
        return undefined;
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
}

/**
 * Returns the plan without an applied proposal, for an undo. `before` is the plan before the proposal, and `applied` is
 * the fingerprint after it. The steps that started keep their progress. Throws an error when the plan changed again.
 */
export function undoChatProposal(current: Plan, before: Plan, applied: string): Plan {
    if (planFingerprint(current) !== applied) throw new PlanEditError('The plan changed after the proposal. ShipWarden keeps the new plan.');
    const first = firstEditableIndex(current);
    return {
        ...current,
        title: before.title,
        summary: before.summary,
        approach: before.approach,
        highlights: before.highlights,
        decisions: before.decisions,
        agent: before.agent,
        steps: [...current.steps.slice(0, first), ...before.steps.slice(first)]
    };
}

/** Returns the differences between two versions of a plan. The titles of the steps tell which steps are the same. */
export function planChanges(before: Pick<Plan, 'steps' | 'decisions'>, after: Pick<Plan, 'steps' | 'decisions'>): PlanChange[] {
    const changes: PlanChange[] = [];
    const find = (steps: readonly PlanStep[], title: string) => steps.find(step => sameText(step.title, title));
    before.steps.forEach((step, index) => {
        if (!find(after.steps, step.title)) changes.push({ text: `Remove step ${index + 1}: "${step.title}"` });
    });
    after.steps.forEach((step, index) => {
        const detail = step.description.trim() ? { detail: step.description } : {};
        const old = find(before.steps, step.title);
        if (!old) {
            changes.push({ text: `Add step ${index + 1}: "${step.title}"`, ...detail });
            return;
        }
        const parts = [
            old.description.trim() !== step.description.trim() ? 'the instructions' : '',
            old.repo !== step.repo ? 'the repository' : '',
            old.pullRequest !== step.pullRequest ? 'the pull request option' : ''
        ].filter(Boolean);
        if (parts.length > 0) changes.push({ text: `Change step ${index + 1}: "${step.title}" (${parts.join(', ')})`, ...detail });
    });
    const common = (from: readonly PlanStep[], other: readonly PlanStep[]) =>
        from.filter(step => find(other, step.title)).map(step => step.title.trim().toLowerCase());
    if (common(before.steps, after.steps).join('\n') !== common(after.steps, before.steps).join('\n')) changes.push({ text: 'Change the order of the steps' });
    const old = before.decisions ?? [];
    const next = after.decisions ?? [];
    for (const item of old) if (!next.some(other => sameText(other.text, item.text))) changes.push({ text: `Remove the decision "${item.text}"` });
    for (const item of next) {
        if (!old.some(other => sameText(other.text, item.text)))
            changes.push({ text: `Add the decision "${item.text}"`, ...(item.detail ? { detail: item.detail } : {}) });
    }
    return changes;
}

/**
 * Reads an answer in the chat of a plan. `plan` is the plan that the agent read. An answer with a plan in JSON gives a
 * proposal and the text before the JSON. An answer without a plan, or with a plan that changes nothing, is only text.
 */
export function readPlanAnswer(answer: string, plan: Plan, repos: readonly PromptRepo[]): { text: string; proposal?: ChatProposal } {
    if (planChangeProblem(plan)) return { text: answer };
    let proposal: PlanProposal;
    try {
        proposal = parseProposal(answer, repos);
    } catch {
        return { text: answer };
    }
    const prose = answerProse(answer);
    let after: Plan;
    try {
        after = applyChatProposal(plan, proposal, '', 0);
    } catch (error) {
        return { text: `${prose}\n\n${error instanceof Error ? error.message : String(error)}`.trim() };
    }
    const changes = planChanges(plan, after);
    if (changes.length === 0) return { text: prose || 'The plan needs no change.' };
    return { text: prose || 'I propose this change to the plan.', proposal: { proposal, base: planFingerprint(plan), changes } };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Prompts                                                                                                             */
/* ------------------------------------------------------------------------------------------------------------------ */

/** The earlier messages of the chat. The agent keeps no memory. The newest open proposal goes in as JSON, so the agent can change it. */
function historyParts(history: readonly ItemChatMessage[], repos: readonly PromptRepo[] = []): string[] {
    if (history.length === 0) return [];
    const last = history.findLast(message => message.proposal)?.proposal;
    const lines = history.map(message => {
        const { proposal } = message;
        const note = proposal
            ? `\n(You proposed a change to the plan: ${proposal.changes.map(change => change.text).join('; ')}. ${proposal.applied ? 'I applied it.' : 'I did not apply it.'})`
            : '';
        return `${message.role === 'user' ? 'Me' : 'You'}: ${message.text.trim()}${note}`;
    });
    const parts = [`Our chat until now:\n\n${quoted(lines.join('\n\n'))}`];
    if (last && !last.applied) {
        const { proposal } = last;
        const named = { ...proposal, steps: proposal.steps.map(step => ({ ...step, repo: repos.find(repo => repo.path === step.repo)?.name ?? step.repo })) };
        parts.push(`Your last proposal that I did not apply:\n\n${quoted(JSON.stringify(named, null, 2))}`);
    }
    return parts;
}

function stepText(step: PlanStep, index: number, repos: readonly PromptRepo[], folders: ReadonlySet<string>): string {
    const flags = [
        repos.find(repo => repo.path === step.repo)?.name ?? 'no repository',
        STEP_STATUS_LABELS[step.status].toLowerCase(),
        step.skip ? 'skipped' : '',
        step.pullRequest ? 'pull request' : 'no pull request'
    ].filter(Boolean);
    const lines = [`${index + 1}. ${step.title} [${[...new Set(flags)].join('; ')}]`];
    if (step.branch) lines.push(`   Branch: ${step.branch}`);
    if (step.worktreePath && folders.has(step.worktreePath)) lines.push(`   Worktree with the code of the step: ${step.worktreePath}`);
    if (step.pr) lines.push(`   Pull request: ${step.pr.url}`);
    if (step.detail) lines.push(`   Last message: ${step.detail}`);
    if (step.description.trim()) lines.push(indent(step.description.trim()));
    if (step.report?.trim()) lines.push(indent(`Report of the worker:\n${step.report.trim()}`));
    return lines.join('\n');
}

export interface PlanChatPromptInput {
    plan: Plan;
    repos: readonly PromptRepo[];
    /** The worktrees of the steps that exist. The agent can read them. */
    worktrees?: readonly string[];
    /** The messages before the new message, oldest first. */
    history: readonly ItemChatMessage[];
    message: string;
}

/** Returns the prompt for one message in the chat of a plan. */
export function planChatPrompt({ plan, repos, worktrees = [], history, message }: PlanChatPromptInput): string {
    const folders = new Set(worktrees);
    const parts = [
        `I want to talk with you about a plan. The title is "${plan.title}". The status is "${PLAN_STATUS_LABELS[plan.status]}". Each step of the plan is work for one coding agent in one git repository.`,
        `The repositories. Each line has the name and the folder of a repository:\n${repos.map(repo => `- ${repo.name}: ${repo.path}`).join('\n')}`
    ];
    if (plan.idea.trim()) parts.push(`The idea:\n\n${quoted(plan.idea.trim())}`);
    const approach = plan.approach ?? plan.summary;
    if (approach?.trim()) parts.push(`The approach:\n\n${quoted(approach.trim())}`);
    if (plan.highlights?.length) parts.push(`The highlights:\n\n${quoted(plan.highlights.map(item => `- ${item.label}: ${item.text}`).join('\n'))}`);
    if (plan.decisions?.length) {
        const lines = plan.decisions.map(item => `- ${item.text}${item.detail ? `\n${indent(item.detail)}` : ''}`);
        parts.push(`The decisions:\n\n${quoted(lines.join('\n'))}`);
    }
    const steps = plan.steps.map((step, index) => stepText(step, index, repos, folders)).join('\n');
    parts.push(steps ? `The steps:\n\n${quoted(steps)}` : 'The plan has no steps.');
    parts.push(...historyParts(history, repos));
    const problem = planChangeProblem(plan);
    parts.push(
        [
            'Read the code if it helps you. Do not change files. Write the answer in Markdown.',
            ...(problem
                ? [`The steps cannot change now. ${problem} If I ask for a change to the plan, tell me this.`]
                : [
                      'If my new message is a question, only answer it. Do not write a plan in JSON.',
                      'Only if my new message asks for a change to the plan, propose the full new plan in JSON. ShipWarden shows me the differences, and I decide whether to apply them. Do not say that the plan changed already.',
                      ...(plan.status === 'draft'
                          ? []
                          : ['The steps that started cannot change. Put them in the list with the same titles. Change only the steps that did not start.']),
                      'Change only what I ask for, and what must change because of it. Copy the title, the description, and the decisions of all other parts exactly, character by character. Do not improve or extend them.',
                      'The rules for a new plan:',
                      'Each step is one pull request in one repository. The steps are in the order to do them.',
                      ...PROPOSAL_RULES
                  ])
        ].join('\n')
    );
    parts.push(`My new message: ${message.trim()}`);
    return parts.join('\n\n');
}

export interface GroupChatPromptInput {
    group: GroupPromptInput;
    review?: GroupReviewResult;
    history: readonly ItemChatMessage[];
    message: string;
}

/** Returns the prompt for one message in the chat of a PR group. The main process adds a note about the folders. */
export function groupChatPrompt({ group, review, history, message }: GroupChatPromptInput): string {
    const parts = groupContext(group, `I want to talk with you about ${pluralize(group.pullRequests.length, 'pull request')}.`);
    if (review) {
        const comments = (review.comments ?? []).map(comment => `- ${comment.key}, ${commentPlace(comment)}: ${comment.body.trim()}`);
        const text = [review.summary.trim(), ...comments].filter(Boolean).join('\n');
        if (text) parts.push(`The last agent review of the pull requests. The code can be newer than the review:\n\n${quoted(text)}`);
    }
    parts.push(...historyParts(history));
    parts.push(
        'Answer my new message. Read more of the code if it helps you. Do not change files. Do not post comments. If I ask for a change to the code, write the instructions for the agent of each pull request. I send them myself. Write the answer in Markdown.'
    );
    parts.push(`My new message: ${message.trim()}`);
    return parts.join('\n\n');
}
