import type { AgentReviewSnapshot, CliResult } from '@shared/cli';
import { pluralize } from '@shared/format';
import type { RepoRef } from '@shared/github';
import { isReviewStrictness } from '@shared/review-strictness';
import { normalizeReviewSwarm, swarmPlan, swarmPlanText } from '@shared/review-swarm';
import { waitTimeoutMs } from '../cli/agent-wait';
import { CliError } from '../cli/cli-server';
import { clip } from '../mcp/tools';
import { openPullRequest, placeOf, pullRequestOf, repoRefOf } from './pr-ops';
import type { OpCall, OpHandler } from './ops-runner';

/** The time between two reads of a running review, when `review.run` waits. */
export const REVIEW_POLL_MS = 3_000;

/** The pull request of the input, with its repository on the code host. The page keeps the reviews by that repository. */
async function reviewTarget(call: OpCall) {
    const { place, pr } = await pullRequestOf(call);
    const repo = await repoRefOf(call, place);
    if (!repo) throw new CliError('notFound', `ShipWarden does not know the code host of "${place.label}".`);
    return { place, pr, repo };
}

/** Returns a text of an agent review for a person: the state, the summary, and the comments. */
export function agentReviewText(number: number, review: AgentReviewSnapshot): string {
    if (review.status === 'none') return `#${number} has no agent review. Start one with review.run.`;
    if (review.status === 'running') return `The agent review of #${number} is running${review.progress ? `: ${review.progress}` : ''}.`;
    const lines: string[] = [];
    if (review.status === 'error') lines.push(`The agent review of #${number} failed: ${review.error ?? 'unknown error'}`);
    else {
        const swarm = [
            ...(review.reviewers ? [pluralize(review.reviewers, 'reviewer')] : []),
            ...(review.rounds ? [pluralize(review.rounds, 'check round')] : [])
        ];
        lines.push(
            `Agent review of #${number}${review.agent ? ` by ${review.agent}` : ''}${swarm.length ? ` (${swarm.join(' and ')})` : ''}: ${pluralize(review.comments.length, 'comment')}.`
        );
    }
    for (const failed of review.failed ?? []) lines.push(`Failed: ${failed}`);
    if (review.summary?.trim()) lines.push('', review.summary.trim());
    for (const comment of review.comments) {
        const who = comment.reviewer ? `  (${comment.reviewer})` : '';
        lines.push(
            '',
            `${comment.path} line ${comment.line}${comment.side === 'LEFT' ? ' (old)' : ''}${who}${comment.accepted ? '  [accepted]' : ''}`,
            comment.body.trim()
        );
    }
    return lines.join('\n');
}

/** Waits `ms` milliseconds. An abort of the call stops the wait with an error. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(new CliError('failed', 'The command was cancelled.'));
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(new CliError('failed', 'The command was cancelled.'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

async function snapshotOf(call: OpCall, repo: RepoRef, number: number): Promise<AgentReviewSnapshot> {
    const result = await call.page({ action: 'review.get', repo, number });
    return result.agentReview ?? { status: 'none', comments: [] };
}

/** The repository of `review.reviewers`: the "repo" value, else the repository of the current worktree. Undefined: none. */
async function listRepo(call: OpCall): Promise<RepoRef | undefined> {
    if (call.text('repo')) return repoRefOf(call, await placeOf(call));
    const here = await call.here();
    if (!here) return undefined;
    return (await call.service.pullRequests.repoOf(here.repo).catch(() => null)) ?? undefined;
}

function reviewResult(number: number, review: AgentReviewSnapshot): CliResult {
    return { message: agentReviewText(number, review), number, agentReview: review };
}

export const REVIEW_OPS: Record<string, OpHandler> = {
    async 'review.run'(call) {
        const { place, pr, repo } = await reviewTarget(call);
        openPullRequest(pr);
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
            text = swarmPlanText(swarmPlan(normalizeReviewSwarm(await call.service.reviewSwarm([repo])), { reviewers, rounds }));
        } catch (error) {
            throw new CliError('badRequest', error instanceof Error ? error.message : String(error));
        }
        const running = await snapshotOf(call, repo, pr.number);
        if (running.status === 'running') {
            throw new CliError('badRequest', `An agent review of #${pr.number} is running. Wait for it with review.get, or cancel it in ShipWarden.`);
        }
        await call.approve(`Run an agent review of #${pr.number} "${clip(pr.title, 80)}" in ${place.label}: ${text}`);
        let review = (
            await call.page({
                action: 'review.run',
                repo,
                number: pr.number,
                ...(strictness ? { strictness } : {}),
                ...(reviewers ? { reviewers } : {}),
                ...(rounds !== undefined ? { rounds } : {})
            })
        ).agentReview ?? { status: 'running', comments: [] };
        if (call.flag('wait')) {
            const end = call.now() + waitTimeoutMs(call.number('timeout'));
            while (review.status === 'running') {
                if (call.now() >= end) {
                    return {
                        ...reviewResult(pr.number, review),
                        message: `The agent review of #${pr.number} is still running. Get the result later with review.get.`
                    };
                }
                await (call.service.sleep ?? pause)(REVIEW_POLL_MS, call.signal);
                review = await snapshotOf(call, repo, pr.number);
            }
            return reviewResult(pr.number, review);
        }
        return {
            ...reviewResult(pr.number, review),
            message: `Started the agent review of #${pr.number}: ${text}. Get the result with review.get.`
        };
    },

    async 'review.get'(call) {
        const { pr, repo } = await reviewTarget(call);
        return reviewResult(pr.number, await snapshotOf(call, repo, pr.number));
    },

    async 'review.reviewers'(call) {
        const repo = await listRepo(call);
        const swarm = normalizeReviewSwarm(await call.service.reviewSwarm(repo ? [repo] : []));
        const lines = swarm.reviewers.map(reviewer => {
            const own = [
                ...(reviewer.agentId ? [`agent: ${reviewer.agentId}`] : []),
                ...(reviewer.model ? [`model: ${reviewer.model}`] : []),
                ...(reviewer.strictness ? [`strictness: ${reviewer.strictness}`] : [])
            ];
            const isDefault = swarm.defaultReviewers.includes(reviewer.id) ? '  (default)' : '';
            return `${reviewer.id}${isDefault}${own.length ? `  [${own.join(', ')}]` : ''}  ${reviewer.focus}`;
        });
        lines.push(
            '',
            `Default${repo ? ` for ${repo.owner}/${repo.name}` : ''}: ${swarmPlanText(swarmPlan(swarm))}.`,
            'Change the reviewers in ShipWarden: Settings › Code review › Review swarm.'
        );
        return {
            message: swarm.reviewers.length ? lines.join('\n') : 'No reviewers. Add reviewers in ShipWarden: Settings › Code review › Review swarm.',
            reviewers: swarm.reviewers.map(({ id, name, focus, agentId, model, strictness }) => ({
                id,
                name,
                focus,
                default: swarm.defaultReviewers.includes(id),
                ...(agentId ? { agentId } : {}),
                ...(model ? { model } : {}),
                ...(strictness ? { strictness } : {})
            })),
            defaultReviewers: swarm.defaultReviewers,
            rounds: swarm.rounds
        };
    }
};
