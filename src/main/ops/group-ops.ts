import { MAX_BATCH_PROMPT } from '@shared/batch-prompt';
import type { CliResult } from '@shared/cli';
import { formatAgo, pluralize } from '@shared/format';
import { repoLabel } from '@shared/github';
import { checkHostRepo } from './pr-ops';
import { canReorderStarted, findPlan, stepRemoveProblem } from '@shared/plan-edits';
import type { Plan } from '@shared/plans';
import { stepPrKey } from '@shared/plan-group-order';
import {
    commentPlace,
    findGroup,
    groupPullRequestKeys,
    groupSize,
    MAX_GROUP_NAME,
    MAX_GROUP_PULL_REQUESTS,
    MAX_NOTE_LENGTH,
    newGroup,
    prKey,
    reviewComment,
    selectReviewComments,
    withCommentText,
    type GroupPullRequest,
    type GroupReviewComment,
    type GroupReviewResult,
    type PrGroup
} from '@shared/pr-groups';
import { isReviewStrictness } from '@shared/review-strictness';
import { normalizeReviewSwarm, swarmPlan, swarmPlanText } from '@shared/review-swarm';
import { waitTimeoutMs } from '../cli/agent-wait';
import { CliError } from '../cli/cli-server';
import { clip } from '../mcp/tools';
import type { OpCall, OpHandler } from './ops-runner';
import { planOf } from './plan-ops';
import { pullRequestLink } from './pull-request-link';
import { pause, REVIEW_POLL_MS } from './review-ops';

/** The group of the "group" value: a group ID, a group name, or the ID or the title of the plan of a group. */
export async function groupOf(call: OpCall): Promise<PrGroup> {
    const wanted = call.text('group') ?? '';
    const groups = await call.service.groups();
    const found = findGroup(groups, wanted);
    if (Array.isArray(found)) {
        throw new CliError('badRequest', `${found.length} PR groups have the name "${wanted}". Give the ID: ${found.map(group => group.id).join(', ')}.`);
    }
    if (found) return found;
    const plan = findPlan(await call.service.plans(), wanted);
    if (Array.isArray(plan)) {
        throw new CliError('badRequest', `${plan.length} plans have the title "${wanted}". Give the ID of the plan: ${plan.map(item => item.id).join(', ')}.`);
    }
    if (plan) {
        const ofPlan = groups.find(group => group.planId === plan.id);
        if (ofPlan) return ofPlan;
        throw new CliError(
            'notFound',
            `The plan "${plan.title}" has no PR group. The plan makes its group when it opens its first pull request. To make it now, use group.create with the plan.`
        );
    }
    const names = groups.map(group => `"${group.name}" (${group.id})`).join(', ');
    throw new CliError('notFound', `No PR group has the ID or the name "${wanted}". The groups are: ${names || 'none'}.`);
}

/** The last review of a group. A group without a review gives an error that tells what to do. */
function reviewOf(group: PrGroup): GroupReviewResult {
    if (!group.lastReview) throw new CliError('notFound', `The PR group "${group.name}" has no review. Review it with the agent in ShipWarden first.`);
    return group.lastReview;
}

/** A text of a group review for a person: the summary, then the summary and the comments of each pull request. */
export function groupReviewText(group: PrGroup, review: GroupReviewResult, now: number): string {
    const swarm = [...(review.reviewers ? [pluralize(review.reviewers, 'reviewer')] : []), ...(review.rounds ? [pluralize(review.rounds, 'check round')] : [])];
    const lines = [
        `Review of "${group.name}"  (${group.id})  by ${review.agent || 'the agent'}${swarm.length ? ` (${swarm.join(' and ')})` : ''}, ${formatAgo(new Date(review.at).toISOString(), now)}`
    ];
    for (const failed of review.failed ?? []) lines.push(`Failed: ${failed}`);
    if (review.summary.trim()) lines.push('', review.summary.trim());
    const comments = review.comments;
    if (!comments) {
        lines.push('', 'An older version of ShipWarden made this review. It did not keep the comments. Review the group again.');
        return lines.join('\n');
    }
    for (const pr of group.pullRequests) {
        const key = prKey(pr);
        const own = comments.filter(comment => comment.key === key);
        const summary = review.summaries?.[key]?.trim();
        if (own.length === 0 && !summary) continue;
        lines.push('', `## ${repoLabel(pr.repo)}#${pr.number}${pr.title ? `: ${pr.title}` : ''}  (${pluralize(own.length, 'comment')})`);
        if (summary) lines.push(summary);
        for (const comment of own) {
            lines.push('', `[${comment.id}] ${commentPlace(comment)}${comment.reviewer ? `  (${comment.reviewer})` : ''}${comment.sentAt ? '  (sent)' : ''}`);
            if (comment.lineText?.trim()) lines.push(`    ${comment.lineText.trim()}`);
            lines.push(comment.body.trim());
        }
    }
    if (comments.length === 0) lines.push('', 'The agent wrote no comments.');
    return lines.join('\n');
}

/** The comment of the "comment" value in the last review of the group. A wrong ID gives the list of the IDs. */
function commentOf(call: OpCall, review: GroupReviewResult): GroupReviewComment {
    try {
        return reviewComment(review, call.text('comment')?.trim() ?? '');
    } catch (error) {
        throw new CliError('badRequest', error instanceof Error ? error.message : String(error));
    }
}

/** The pull request of the group with the link. A wrong link gives the list of the pull requests. */
function memberOf(group: PrGroup, wanted: string): GroupPullRequest {
    const link = pullRequestLink(wanted);
    const key = prKey(link).toLowerCase();
    const pr = group.pullRequests.find(item => prKey(item).toLowerCase() === key);
    if (pr) return pr;
    const keys = group.pullRequests.map(prKey).join(', ');
    throw new CliError('notFound', `The PR group "${group.name}" does not have ${prKey(link)}. Its pull requests are: ${keys || 'none'}.`);
}

/** Loads a pull request of the code host for a group. A pull request that does not exist fails before the approval. */
async function loadPullRequest(call: OpCall, link: Pick<GroupPullRequest, 'repo' | 'number'>): Promise<GroupPullRequest> {
    // The load uses the code host token of the Mac. A request from an SSH host can load only the repositories of projects.
    await checkHostRepo(call, link.repo);
    const pr = await call.service.pullRequests.get(link.repo, link.number);
    return { repo: link.repo, number: link.number, title: pr.title };
}

function checkName(name: string): string {
    const text = name.trim();
    if (!text) throw new CliError('badRequest', 'The name of the PR group is empty. Give a name.');
    if (text.length > MAX_GROUP_NAME) throw new CliError('badRequest', `The name is too long. The maximum is ${MAX_GROUP_NAME} characters.`);
    return text;
}

function checkNote(note: string): string {
    if (note.length > MAX_NOTE_LENGTH) throw new CliError('badRequest', `The note is too long. The maximum is ${MAX_NOTE_LENGTH} characters.`);
    return note;
}

/** The plan of a group, or undefined. */
async function planOfGroup(call: OpCall, group: PrGroup): Promise<Plan | undefined> {
    return group.planId ? (await call.service.plans()).find(item => item.id === group.planId) : undefined;
}

/** The values of a group for the JSON output. The review has its own operation, so only its time is here. */
function groupJson(group: PrGroup, plan: Plan | undefined) {
    return {
        id: group.id,
        name: group.name,
        note: group.note,
        ...(group.planId ? { planId: group.planId } : {}),
        ...(plan ? { plan: plan.title } : {}),
        pullRequests: group.pullRequests.map((pr, index) => {
            const key = prKey(pr);
            const step = plan?.steps.findIndex(item => stepPrKey(item) === key.toLowerCase()) ?? -1;
            return { position: index + 1, key, number: pr.number, ...(pr.title ? { title: pr.title } : {}), ...(step >= 0 ? { step: step + 1 } : {}) };
        }),
        ...(group.lastReview ? { reviewedAt: group.lastReview.at } : {})
    };
}

/** A short text of a group for a person: the name, the plan, the note, and one line for each pull request. */
function groupText(group: PrGroup, plan: Plan | undefined, now: number): string {
    const value = groupJson(group, plan);
    const lines = [`${group.name}  [${groupSize(group)}]  (${group.id})`];
    if (plan) lines.push(`Plan: ${plan.title}  (${plan.id})`);
    if (group.lastReview) lines.push(`Reviewed ${formatAgo(new Date(group.lastReview.at).toISOString(), now)}`);
    if (group.note.trim()) lines.push(`Note: ${group.note.trim()}`);
    for (const pr of value.pullRequests) lines.push(`  ${pr.position}. ${pr.key}${pr.title ? `  ${pr.title}` : ''}${pr.step ? `  (step ${pr.step})` : ''}`);
    if (value.pullRequests.length === 0) lines.push('  No pull requests.');
    return lines.join('\n');
}

/** The result of a change of a group. */
async function groupResult(call: OpCall, message: string, group: PrGroup): Promise<CliResult> {
    const plan = await planOfGroup(call, group);
    return { message: `${message}\n\n${groupText(group, plan, call.now())}`, group: groupJson(group, plan) };
}

/** The whole-number position of the "to" value, from 1. */
function positionOf(call: OpCall, count: number): number {
    const to = call.number('to') ?? 0;
    if (!Number.isInteger(to) || to < 1 || to > count) throw new CliError('badRequest', `The position must be a whole number from 1 to ${count}.`);
    return to;
}

export const GROUP_OPS: Record<string, OpHandler> = {
    'group.list': async call => {
        const [groups, plans] = await Promise.all([call.service.groups(), call.service.plans()]);
        const items = groups.map(group =>
            groupJson(
                group,
                plans.find(plan => plan.id === group.planId)
            )
        );
        const lines = groups.map(
            (group, index) => `${group.id}  ${group.name}  [${groupSize(group)}]${items[index].plan ? `  plan: ${items[index].plan}` : ''}`
        );
        return { message: lines.join('\n') || 'No PR groups.', groups: items };
    },

    'group.get': async call => {
        const group = await groupOf(call);
        const plan = await planOfGroup(call, group);
        return { message: groupText(group, plan, call.now()), group: groupJson(group, plan) };
    },

    'group.create': async call => {
        const raw = call.input.pullRequests;
        const values = Array.isArray(raw) ? raw.filter((value): value is string => typeof value === 'string' && !!value.trim()) : [];
        const note = call.text('note');
        if (call.text('plan')) {
            if (call.text('name') || values.length > 0 || note) {
                throw new CliError(
                    'badRequest',
                    'The group of a plan gets its name, its note, and its pull requests from the plan. Give only the plan, then use group.update.'
                );
            }
            const plan = await planOf(call);
            const count = plan.steps.filter(stepPrKey).length;
            if (count === 0) throw new CliError('badRequest', `The plan "${plan.title}" has no pull requests. Assign them with plan.step.pr.link first.`);
            await call.approve(`Make the PR group of the plan "${clip(plan.title, 80)}" with ${pluralize(count, 'pull request')}`);
            const saved = (await call.page({ action: 'group.create.plan', planId: plan.id })).group;
            return saved ? groupResult(call, 'Saved the PR group of the plan.', saved) : { message: 'Saved the PR group of the plan.' };
        }
        const name = checkName(call.text('name') ?? '');
        const links = [...new Map(values.map(pullRequestLink).map(link => [prKey(link).toLowerCase(), link])).values()];
        if (links.length > MAX_GROUP_PULL_REQUESTS) throw new CliError('badRequest', `A group can have at most ${MAX_GROUP_PULL_REQUESTS} pull requests.`);
        const group = { ...newGroup(call.now(), name), note: checkNote(note ?? '') };
        group.pullRequests = await Promise.all(links.map(link => loadPullRequest(call, link)));
        await call.approve(
            `Create the PR group "${clip(name, 80)}" with ${pluralize(links.length, 'pull request')}${links.length ? `: ${links.map(prKey).join(', ')}` : ''}`
        );
        return groupResult(call, 'Created the PR group.', (await call.page({ action: 'group.create', group })).group ?? group);
    },

    'group.update': async call => {
        const group = await groupOf(call);
        const { name: rawName, note: rawNote } = call.input;
        const name = typeof rawName === 'string' ? checkName(rawName) : undefined;
        const clear = call.flag('clearNote') === true;
        if (clear && rawNote !== undefined) throw new CliError('badRequest', 'Give the note or clearNote. Do not give both.');
        const note = clear ? '' : typeof rawNote === 'string' ? checkNote(rawNote) : undefined;
        if (name === undefined && note === undefined) throw new CliError('badRequest', 'Give a value to change: the name or the note.');
        const parts = [
            ...(name !== undefined ? [`the name to "${clip(name, 80)}"`] : []),
            ...(note !== undefined ? [note.trim() ? `the note to: ${clip(note.trim(), 200)}` : 'the note to an empty text'] : [])
        ];
        await call.approve(`Change the PR group "${clip(group.name, 80)}": ${parts.join(', and ')}`);
        const change = { ...(name !== undefined ? { name } : {}), ...(note !== undefined ? { note } : {}) };
        return groupResult(
            call,
            'Changed the PR group.',
            (await call.page({ action: 'group.update', groupId: group.id, ...change })).group ?? { ...group, ...change }
        );
    },

    'group.remove': async call => {
        const group = await groupOf(call);
        await call.approve(
            `Delete the PR group "${clip(group.name, 80)}" with ${pluralize(group.pullRequests.length, 'pull request')}. The pull requests stay.`
        );
        await call.page({ action: 'group.remove', groupId: group.id });
        return { message: `Deleted the PR group "${group.name}".`, removed: group.id };
    },

    'group.pr.add': async call => {
        const group = await groupOf(call);
        const link = pullRequestLink(call.text('pr') ?? '');
        const key = prKey(link);
        if (group.pullRequests.some(item => prKey(item).toLowerCase() === key.toLowerCase())) {
            throw new CliError('badRequest', `The PR group "${group.name}" has ${key} already.`);
        }
        if (group.pullRequests.length >= MAX_GROUP_PULL_REQUESTS)
            throw new CliError('badRequest', `A group can have at most ${MAX_GROUP_PULL_REQUESTS} pull requests.`);
        const pullRequest = await loadPullRequest(call, link);
        await call.approve(`Add ${key} "${clip(pullRequest.title ?? '', 80)}" to the PR group "${clip(group.name, 80)}"`);
        const saved = (await call.page({ action: 'group.pr.add', groupId: group.id, pullRequest })).group;
        return groupResult(call, `Added ${key} to the PR group.`, saved ?? group);
    },

    'group.pr.move': async call => {
        const group = await groupOf(call);
        const pr = memberOf(group, call.text('pr') ?? '');
        const to = positionOf(call, group.pullRequests.length);
        if (group.pullRequests.indexOf(pr) === to - 1) throw new CliError('badRequest', `${prKey(pr)} is at position ${to} already.`);
        const plan = await planOfGroup(call, group);
        if (plan && !canReorderStarted(plan)) {
            throw new CliError(
                'badRequest',
                `The plan "${plan.title}" of the PR group is running. The order can change when no step runs. Pause the plan first.`
            );
        }
        await call.approve(
            `Move ${prKey(pr)} to position ${to} in the PR group "${clip(group.name, 80)}".${plan ? ` The plan "${clip(plan.title, 80)}" gets the same order.` : ''}`
        );
        const saved = (await call.page({ action: 'group.pr.move', groupId: group.id, key: prKey(pr), to: to - 1 })).group;
        return groupResult(call, `Moved ${prKey(pr)} to position ${to}.`, saved ?? group);
    },

    'group.review.run': async call => {
        const group = await groupOf(call);
        if (group.pullRequests.length === 0) throw new CliError('badRequest', `The PR group "${group.name}" has no pull requests. Add a pull request first.`);
        const strictness = call.text('strictness');
        if (strictness !== undefined && !isReviewStrictness(strictness)) {
            throw new CliError('badRequest', 'The strictness must be "relaxed", "balanced", or "strict".');
        }
        const raw = call.input.reviewers;
        const reviewers = Array.isArray(raw)
            ? raw
                  .filter((id): id is string => typeof id === 'string')
                  .map(id => id.trim())
                  .filter(Boolean)
            : undefined;
        const rounds = call.number('rounds');
        let text: string;
        try {
            const swarm = normalizeReviewSwarm(await call.service.reviewSwarm(group.pullRequests.map(item => item.repo)));
            text = swarmPlanText(swarmPlan(swarm, { reviewers, rounds }));
        } catch (error) {
            throw new CliError('badRequest', error instanceof Error ? error.message : String(error));
        }
        const state = async () => (await call.page({ action: 'group.review.state', groupId: group.id })).groupRun ?? { status: 'idle' as const };
        if ((await state()).status === 'running') {
            throw new CliError('badRequest', `A review of "${group.name}" is running. Wait until it finishes, or cancel it in ShipWarden.`);
        }
        await call.approve(`Review the PR group "${clip(group.name, 80)}" (${pluralize(group.pullRequests.length, 'pull request')}) with agents: ${text}`);
        await call.page({
            action: 'group.review.run',
            groupId: group.id,
            ...(strictness ? { strictness } : {}),
            ...(reviewers ? { reviewers } : {}),
            ...(rounds !== undefined ? { rounds } : {})
        });
        if (!call.flag('wait')) {
            return {
                message: `Started the review of "${group.name}": ${text}. Get the result with group.review.get.`,
                group: { id: group.id, name: group.name }
            };
        }
        const end = call.now() + waitTimeoutMs(call.number('timeout'));
        let current = await state();
        while (current.status === 'running') {
            if (call.now() >= end) return { message: `The review of "${group.name}" is still running. Get the result later with group.review.get.` };
            await (call.service.sleep ?? pause)(REVIEW_POLL_MS, call.signal);
            current = await state();
        }
        if (current.status === 'error') throw new CliError('failed', `The review of "${group.name}" failed: ${current.error ?? 'unknown error'}`);
        const done = (await call.service.groups()).find(item => item.id === group.id) ?? group;
        const review = reviewOf(done);
        return { message: groupReviewText(done, review, call.now()), group: { id: done.id, name: done.name, planId: done.planId }, review };
    },

    'group.review.get': async call => {
        const group = await groupOf(call);
        const review = reviewOf(group);
        return { message: groupReviewText(group, review, call.now()), group: { id: group.id, name: group.name, planId: group.planId }, review };
    },

    'group.review.send': async call => {
        const group = await groupOf(call);
        const review = reviewOf(group);
        const raw = call.input.comments;
        const ids = Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string' && !!id.trim()).map(id => id.trim()) : undefined;
        let comments: ReturnType<typeof selectReviewComments>;
        try {
            comments = selectReviewComments(review, ids);
        } catch (error) {
            throw new CliError('badRequest', error instanceof Error ? error.message : String(error));
        }
        if (comments.length === 0) {
            throw new CliError('badRequest', 'All comments of the review are sent. Give the IDs of the comments to send them again.');
        }
        const keys = [...new Set(comments.map(comment => comment.key))];
        await call.approve(
            `Send ${pluralize(comments.length, 'comment')} of the review of "${clip(group.name, 80)}" to the agents of ${pluralize(keys.length, 'pull request')}: ${keys.join(', ')}`
        );
        const prompt = call.text('prompt')?.trim();
        if (prompt && prompt.length > MAX_BATCH_PROMPT)
            throw new CliError('badRequest', `The prompt is too long. The maximum is ${MAX_BATCH_PROMPT} characters.`);
        const result = await call.page({
            action: 'group.review.send',
            groupId: group.id,
            commentIds: comments.map(comment => comment.id),
            push: call.flag('push') ?? true,
            ...(prompt ? { prompt } : {})
        });
        const output: CliResult = { message: result.message, sent: result.sent ?? [], results: result.results ?? [] };
        return output;
    },

    'group.prompt': async call => {
        const group = await groupOf(call);
        const prompt = call.text('prompt')?.trim() ?? '';
        if (!prompt) throw new CliError('badRequest', 'The prompt is empty. Write the prompt for the agents.');
        if (prompt.length > MAX_BATCH_PROMPT) throw new CliError('badRequest', `The prompt is too long. The maximum is ${MAX_BATCH_PROMPT} characters.`);
        if (group.pullRequests.length === 0) throw new CliError('badRequest', `The PR group "${group.name}" has no pull requests.`);
        const raw = call.input.pullRequests;
        const values = Array.isArray(raw) ? raw.filter((value): value is string => typeof value === 'string' && !!value.trim()) : [];
        let keys: string[];
        try {
            keys = values.length > 0 ? groupPullRequestKeys(group, values) : group.pullRequests.map(prKey);
        } catch (error) {
            throw new CliError('badRequest', error instanceof Error ? error.message : String(error));
        }
        await call.approve(
            `Send a prompt to the agents of ${pluralize(keys.length, 'pull request')} of "${clip(group.name, 80)}" (${keys.join(', ')}): ${clip(prompt, 200)}`
        );
        const result = await call.page({ action: 'group.prompt', groupId: group.id, keys, prompt, push: call.flag('push') ?? true });
        const output: CliResult = { message: result.message, results: result.results ?? [] };
        return output;
    },

    'group.review.comment.edit': async call => {
        const group = await groupOf(call);
        const review = reviewOf(group);
        const comment = commentOf(call, review);
        const body = call.text('body') ?? '';
        try {
            // The same check as the page, before the approval.
            withCommentText(review, comment.id, body, call.now());
        } catch (error) {
            throw new CliError('badRequest', error instanceof Error ? error.message : String(error));
        }
        await call.approve(
            `Change the comment ${comment.id} (${comment.key}, ${commentPlace(comment)}) of the review of "${clip(group.name, 80)}" to: ${clip(body.trim(), 200)}`
        );
        const result = await call.page({ action: 'group.review.comment', groupId: group.id, commentId: comment.id, body });
        return { message: result.message };
    },

    'group.review.comment.remove': async call => {
        const group = await groupOf(call);
        const review = reviewOf(group);
        const comment = commentOf(call, review);
        await call.approve(
            `Remove the comment ${comment.id} (${comment.key}, ${commentPlace(comment)}) from the review of "${clip(group.name, 80)}": ${clip(comment.body.trim(), 200)}`
        );
        const result = await call.page({ action: 'group.review.comment', groupId: group.id, commentId: comment.id });
        return { message: result.message };
    },

    'group.pr.remove': async call => {
        const group = await groupOf(call);
        const wanted = call.text('pr') ?? '';
        const pr = memberOf(group, wanted);
        const key = prKey(pr).toLowerCase();
        const plan = group.planId ? (await call.service.plans()).find(item => item.id === group.planId) : undefined;
        const step = plan?.steps.find(item => stepPrKey(item) === key);
        const problem = plan && step ? stepRemoveProblem(plan, step.id) : undefined;
        if (problem) throw new CliError('badRequest', `${prKey(pr)} is a step of the plan "${plan?.title}". ${problem}`);
        const alsoStep =
            plan && step ? ` Step ${plan.steps.indexOf(step) + 1} "${clip(step.title, 80)}" also goes from the plan "${clip(plan.title, 80)}".` : '';
        await call.approve(`Remove ${prKey(pr)} from the PR group "${clip(group.name, 80)}".${alsoStep}`);
        return { message: (await call.page({ action: 'group.pr.remove', groupId: group.id, key: prKey(pr) })).message };
    },

    'group.review.clear': async call => {
        const group = await groupOf(call);
        const review = reviewOf(group);
        const count = review.comments?.length ?? 0;
        await call.approve(`Clear the review of the PR group "${clip(group.name, 80)}": its summary and ${pluralize(count, 'comment')}`);
        return { message: (await call.page({ action: 'group.review.clear', groupId: group.id })).message };
    }
};
