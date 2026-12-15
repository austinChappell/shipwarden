import { MAX_BATCH_PROMPT } from '@shared/batch-prompt';
import type { CliResult } from '@shared/cli';
import { formatAgo, pluralize } from '@shared/format';
import { repoLabel } from '@shared/github';
import { findPlan, stepRemoveProblem } from '@shared/plan-edits';
import { stepPrKey } from '@shared/plan-group-order';
import {
    commentPlace,
    findGroup,
    groupPullRequestKeys,
    parsePullRequestLink,
    prKey,
    reviewComment,
    selectReviewComments,
    withCommentText,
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
import { pause, REVIEW_POLL_MS } from './review-ops';

/** The group of the "group" value: a group ID, a group name, or the ID or the title of the plan of a group. */
async function groupOf(call: OpCall): Promise<PrGroup> {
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
        throw new CliError('notFound', `The plan "${plan.title}" has no PR group. The plan makes its group when it opens its first pull request.`);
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

export const GROUP_OPS: Record<string, OpHandler> = {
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
        const parsed = parsePullRequestLink(wanted.trim());
        if (!parsed) throw new CliError('badRequest', `"${wanted}" is not a pull request. Give its web address, or "owner/name#number".`);
        const key = prKey(parsed).toLowerCase();
        const pr = group.pullRequests.find(item => prKey(item).toLowerCase() === key);
        if (!pr) {
            const keys = group.pullRequests.map(prKey).join(', ');
            throw new CliError('notFound', `The PR group "${group.name}" does not have ${prKey(parsed)}. Its pull requests are: ${keys || 'none'}.`);
        }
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
