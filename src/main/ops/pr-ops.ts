import { basename } from 'path';
import type {
    CheckRun,
    MergeMethod,
    PullRequest,
    PullRequestChange,
    PullRequestFilter,
    RepoRef,
    RepoTarget,
    RequestedReviewer,
    ReviewEvent
} from '@shared/github';
import { sameRepoRef } from '@shared/github';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import { reReviewers, reviewedBy } from '@shared/re-review';
import { stackEntryOf, stackText } from '@shared/pr-stack';
import { aheadOf, mergeQueueText } from '@shared/merge-queue';
import { CliError } from '../cli/cli-server';
import { appliedChange, changeText, clip, pullRequestChanges, pullRequestSummary, threadOf, type McpWorktree } from '../mcp/tools';
import { findUniqueRepo, type OpCall, type OpHandler } from './ops-runner';

/** The conclusions of a failed check. */
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'error']);

const REVIEW_EVENTS: Record<string, ReviewEvent> = { approve: 'APPROVE', 'request-changes': 'REQUEST_CHANGES', comment: 'COMMENT' };

/** The repository of a pull request: a local folder, or a repository on the code host. */
export interface PrPlace {
    target: RepoTarget;
    /** The text of the repository for a person. */
    label: string;
    /** The worktree when the place comes from a worktree. Its branch can give the number of the pull request. */
    worktree?: McpWorktree;
}

/** Returns "owner/name" of a repository on the code host. */
export function repoRefText(ref: RepoRef): string {
    return `${ref.owner}/${ref.name}`;
}

/**
 * Returns the repository on the code host of a project repository. For a request from an SSH host, a repository on a
 * host gives only the value that ShipWarden saved when the user added the repository: the host can change its "origin"
 * remote. Undefined when ShipWarden does not know the repository.
 */
export async function projectRepoRef(call: OpCall, repo: string): Promise<RepoRef | undefined> {
    if (isRemoteWorkspacePath(repo)) {
        const saved = await call.service.hostRepoRef(repo);
        if (saved || call.requestHost) return saved;
    }
    return (await call.service.pullRequests.repoOf(repo).catch(() => null)) ?? undefined;
}

/**
 * Returns the repository on the code host of a project repository for a request from an SSH host.
 * @throws A `CliError` when ShipWarden has no saved value for a repository on a host.
 */
async function trustedRepoRef(call: OpCall, repo: string): Promise<RepoRef> {
    const ref = await projectRepoRef(call, repo);
    if (ref) return ref;
    throw new CliError(
        'denied',
        `ShipWarden does not know the repository on the code host of "${repo}". Ask the user to remove the repository from its project and add it again on the Mac. Then ShipWarden saves its "owner/name".`
    );
}

/**
 * Refuses a repository on the code host from an SSH host when no repository of a ShipWarden project is that repository.
 * The app uses the code host token of the Mac, so a host must not reach each repository that the token can reach. A
 * repository on a host gives only its saved value (`projectRepoRef`).
 * @throws A `CliError` that tells the agent what to give.
 */
export async function checkHostRepo(call: OpCall, target: RepoRef): Promise<void> {
    if (!call.requestHost) return;
    for (const repo of await call.repos()) {
        if (sameRepoRef(await projectRepoRef(call, repo), target)) return;
    }
    throw new CliError(
        'denied',
        `"${repoRefText(target)}" is not a repository of a ShipWarden project. A request from an SSH host can use only the pull requests of these repositories. Give a repository of a project.`
    );
}

/**
 * Returns the place of a pull request for a request from an SSH host. The target is the repository on the code host
 * that ShipWarden knows, not a path: the host can change the "origin" remote of a path. The label is "owner/name", so
 * the approval names the repository that changes.
 */
async function hostPlaceOf(call: OpCall, wanted: string | undefined): Promise<PrPlace> {
    if (wanted) {
        const repo = findUniqueRepo(await call.repos(), wanted);
        if (repo) {
            const ref = await trustedRepoRef(call, repo);
            return { target: ref, label: repoRefText(ref) };
        }
        const match = /^([\w.-]+)\/([\w.-]+)$/.exec(wanted.trim());
        if (!match) throw new CliError('notFound', `"${wanted}" is not a repository of a ShipWarden project, and it is not "owner/name".`);
        const target = { owner: match[1], name: match[2] };
        await checkHostRepo(call, target);
        return { target, label: repoRefText(target) };
    }
    const worktree = await call.target();
    const ref = await trustedRepoRef(call, worktree.repo);
    return { target: ref, label: `${repoRefText(ref)} (${worktree.name})`, worktree };
}

export async function placeOf(call: OpCall): Promise<PrPlace> {
    const wanted = call.text('repo');
    if (call.requestHost) return hostPlaceOf(call, wanted);
    if (wanted) {
        // A repository of a project. A repository on an SSH host reads its remote URL on the host.
        const repo = findUniqueRepo(await call.repos(), wanted);
        if (repo) return { target: repo, label: basename(repo) };
        const match = /^([\w.-]+)\/([\w.-]+)$/.exec(wanted.trim());
        if (match) return { target: { owner: match[1], name: match[2] }, label: wanted.trim() };
        throw new CliError('notFound', `"${wanted}" is not a repository of a ShipWarden project, and it is not "owner/name".`);
    }
    const worktree = await call.target();
    return { target: worktree.path, label: worktree.name, worktree };
}

async function numberOf(call: OpCall, place: PrPlace): Promise<number> {
    const given = call.number('number');
    if (given !== undefined) {
        if (!Number.isInteger(given) || given <= 0) throw new CliError('badRequest', 'The number of the pull request must be a whole number.');
        return given;
    }
    if (place.worktree) {
        const status = await call.service.pullRequests.branchStatus(place.worktree.path);
        // For a request from an SSH host, the target is the saved repository. The branch status reads the "origin"
        // remote on the host, so its number must be of the same repository.
        if (status?.repo && typeof place.target !== 'string' && !sameRepoRef(status.repo, place.target)) {
            throw new CliError(
                'denied',
                `The "origin" remote of "${place.worktree.name}" is ${repoRefText(status.repo)}, but its project repository is ${repoRefText(place.target)}. Give the number of the pull request.`
            );
        }
        const number = status?.pullRequest?.number;
        if (number) return number;
        throw new CliError('notFound', `The branch of "${place.worktree.name}" has no pull request. Give the number of a pull request.`);
    }
    throw new CliError('badRequest', 'Give the number of the pull request.');
}

/** Loads the pull request of the input. */
export async function pullRequestOf(call: OpCall): Promise<{ place: PrPlace; pr: PullRequest }> {
    const place = await placeOf(call);
    const number = await numberOf(call, place);
    return { place, pr: await call.service.pullRequests.get(place.target, number) };
}

/** The repository on the code host, for the Review view and the Dashboard. Undefined when it is not known. */
export async function repoRefOf(call: OpCall, place: PrPlace): Promise<RepoRef | undefined> {
    if (typeof place.target !== 'string') return place.target;
    return (await call.service.pullRequests.repoOf(place.target).catch(() => null)) ?? undefined;
}

export function openPullRequest(pr: PullRequest): void {
    if (pr.state !== 'OPEN') throw new CliError('badRequest', `Pull request #${pr.number} is ${pr.state.toLowerCase()}.`);
}

/** Returns the reviewers of the input, else the users that can review the pull request again. */
function requestedReviewersOf(call: OpCall, pr: PullRequest): RequestedReviewer[] {
    const raw = call.input.reviewers;
    const texts = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string' && !!item.trim()) : [];
    const given = [...new Set(texts.map(item => item.trim()))];
    if (given.length === 0) {
        const again = reReviewers(pr);
        if (again.length > 0) return again.map(login => ({ kind: 'user', login }));
        throw new CliError('badRequest', `No user can review #${pr.number} again: no reviews, or the requests are pending. Give the reviewers.`);
    }
    return given.map((value): RequestedReviewer => {
        const reviewer: RequestedReviewer = value.startsWith('team:') ? { kind: 'team', login: value.slice(5).trim() } : { kind: 'user', login: value };
        if (!reviewer.login) throw new CliError('badRequest', 'Give the slug of the team after "team:".');
        if (reviewer.kind === 'user' && reviewer.login === pr.author?.login) {
            throw new CliError('badRequest', `${reviewer.login} is the author of #${pr.number}. The author cannot review the pull request.`);
        }
        if (pr.host === 'bitbucket' && reviewedBy(pr).has(reviewer.login)) {
            throw new CliError('badRequest', `${reviewer.login} reviewed #${pr.number}. The Bitbucket API cannot request a new review.`);
        }
        return reviewer;
    });
}

export const PR_OPS: Record<string, OpHandler> = {
    async 'pr.list'(call) {
        const place = await placeOf(call);
        const repo = await repoRefOf(call, place);
        if (!repo) throw new CliError('notFound', `ShipWarden does not know the code host of "${place.label}".`);
        const filter = (call.text('filter') ?? 'open') as PullRequestFilter;
        const list = await call.service.pullRequests.list(repo, filter, call.text('query'));
        const message = list.length
            ? list
                  .map(
                      pr =>
                          `#${pr.number}  ${pr.title}  [${pr.isDraft ? 'draft' : pr.state.toLowerCase()}${pr.checks ? `, ${pr.checks.toLowerCase()}` : ''}${pr.reviewDecision ? `, ${pr.reviewDecision.toLowerCase()}` : ''}]  ${pr.author ?? ''}`
                  )
                  .join('\n')
            : `No ${filter} pull requests in ${place.label}.`;
        return { message, repository: `${repo.owner}/${repo.name}`, pullRequests: list };
    },

    async 'pr.get'(call) {
        const { pr } = await pullRequestOf(call);
        const summary = pullRequestSummary(pr, false);
        const lines = [
            `#${pr.number}  ${pr.title}`,
            `${pr.isDraft ? 'Draft, ' : ''}${pr.state.toLowerCase()}, ${pr.headRefName} → ${pr.baseRefName}`,
            `Review: ${pr.reviewDecision ?? 'none'}. Merge state: ${pr.mergeStateStatus ?? 'unknown'}.`,
            pr.url
        ];
        if (pr.body) lines.push('', pr.body);
        return { message: lines.join('\n'), pullRequest: summary };
    },

    async 'pr.checks'(call) {
        const { place, pr } = await pullRequestOf(call);
        const checks = await call.service.pullRequests.checks(place.target, pr.headRefOid);
        const failed = (check: CheckRun) => check.status === 'completed' && FAILED_CONCLUSIONS.has(check.conclusion ?? '');
        const count = (match: (check: CheckRun) => boolean) => checks.filter(match).length;
        const summary = {
            total: checks.length,
            failed: count(failed),
            pending: count(check => check.status !== 'completed'),
            passed: count(check => check.status === 'completed' && !failed(check))
        };
        const lines = [`#${pr.number}: ${summary.passed} passed, ${summary.failed} failed, ${summary.pending} pending.`];
        for (const check of checks) lines.push(`  ${check.status === 'completed' ? (check.conclusion ?? 'done') : check.status}  ${check.name}`);
        return {
            message: lines.join('\n'),
            number: pr.number,
            sha: pr.headRefOid,
            summary,
            checks: checks.map(check => ({
                id: check.id,
                name: check.name,
                status: check.status,
                conclusion: check.conclusion,
                ...(check.url ? { url: check.url } : {})
            }))
        };
    },

    async 'pr.stack'(call) {
        const { place, pr } = await pullRequestOf(call);
        const stack = await call.service.pullRequests.stack(place.target, stackEntryOf(pr));
        if (!stack) throw new CliError('badRequest', `The code host of "${place.label}" has no stacks. Only GitHub has stacks.`);
        return { message: stackText(stack), current: stack.current, pullRequests: stack.items, others: stack.others };
    },

    async 'pr.queue'(call) {
        const { place, pr } = await pullRequestOf(call);
        const queue = await call.service.pullRequests.mergeQueue(place.target, pr.baseRefName);
        if (!queue) {
            throw new CliError(
                'badRequest',
                `${pr.baseRefName} in "${place.label}" has no merge queue. Only GitHub has merge queues, and only on branches with the rule.`
            );
        }
        const ahead = aheadOf(queue, pr.number);
        return {
            message: mergeQueueText(queue, pr.number),
            number: pr.number,
            branch: queue.branch,
            url: queue.url,
            total: queue.total,
            inQueue: ahead !== undefined,
            ahead: ahead?.length ?? null,
            pullRequests: queue.items
        };
    },

    async 'pr.review'(call) {
        const { place, pr } = await pullRequestOf(call);
        openPullRequest(pr);
        const event = REVIEW_EVENTS[call.text('event') ?? ''];
        const body = call.text('body') ?? '';
        if (event !== 'APPROVE' && !body.trim()) throw new CliError('badRequest', 'This review needs a text. Give the body.');
        const verb = event === 'APPROVE' ? 'Approve' : event === 'REQUEST_CHANGES' ? 'Request changes on' : 'Comment on';
        await call.approve(`${verb} #${pr.number} "${clip(pr.title, 80)}" in ${place.label}${body ? `: ${clip(body)}` : ''}`);
        await call.service.pullRequests.review(place.target, pr.number, pr.headRefOid, event, body);
        call.service.pullRequests.changed({ kind: 'reviewed', pr, event, body });
        return {
            message: `${event === 'APPROVE' ? 'Approved' : event === 'REQUEST_CHANGES' ? 'Requested changes on' : 'Commented on'} #${pr.number}.`,
            number: pr.number,
            url: pr.url,
            event
        };
    },

    async 'pr.merge'(call) {
        const { place, pr } = await pullRequestOf(call);
        openPullRequest(pr);
        const method = (call.text('method') ?? 'merge') as MergeMethod;
        await call.approve(`Merge #${pr.number} "${clip(pr.title, 80)}" into ${pr.baseRefName} in ${place.label} (${method})`);
        await call.service.pullRequests.merge(place.target, pr.number, pr.headRefOid, method);
        const repo = await repoRefOf(call, place);
        call.service.pullRequests.changed({ kind: 'merged', pr, ...(repo ? { repo } : {}) });
        return { message: `Merged #${pr.number} into ${pr.baseRefName}.`, number: pr.number, url: pr.url, method };
    },

    async 'pr.update'(call) {
        const { place, pr } = await pullRequestOf(call);
        const changes = pullRequestChanges(pr, call.input);
        if (changes.length === 0) return { message: `#${pr.number} has these values already.`, number: pr.number, url: pr.url, changed: [] };
        await call.approve(`Change #${pr.number} in ${place.label}: ${changes.map(changeText).join(', ')}`);
        let current = pr;
        for (const change of changes) {
            await call.service.pullRequests.change(place.target, pr.number, change);
            call.service.pullRequests.changed({ kind: 'changed', pr: current, change });
            current = appliedChange(current, change);
        }
        const changed = changes.map(changeText);
        return { message: `Changed #${pr.number}: ${changed.join(', ')}.`, number: pr.number, url: pr.url, changed };
    },

    async 'pr.reviewer.request'(call) {
        const { place, pr } = await pullRequestOf(call);
        openPullRequest(pr);
        const reviewers = requestedReviewersOf(call, pr);
        const names = reviewers.map(reviewer => (reviewer.kind === 'team' ? `team ${reviewer.login}` : reviewer.login));
        await call.approve(`Request a review of #${pr.number} "${clip(pr.title, 80)}" in ${place.label} from ${names.join(', ')}`);
        for (const reviewer of reviewers) {
            const change: PullRequestChange = { kind: 'reviewer', reviewer, add: true };
            await call.service.pullRequests.change(place.target, pr.number, change);
            call.service.pullRequests.changed({ kind: 'changed', pr, change });
        }
        return { message: `Requested a review of #${pr.number} from ${names.join(', ')}.`, number: pr.number, url: pr.url, reviewers };
    },

    async 'pr.reply'(call) {
        const { place, pr } = await pullRequestOf(call);
        const commentId = call.number('comment') ?? 0;
        const body = call.text('body') ?? '';
        const thread = threadOf(pr, commentId);
        if (!thread) {
            throw new CliError(
                'notFound',
                `No review comment of #${pr.number} has the ID ${commentId}. Use pr.get to get the IDs. Only comments on lines of code can get a reply.`
            );
        }
        await call.approve(`Reply to ${thread.comments[0]?.author?.login ?? 'a comment'} on ${thread.path} in #${pr.number} in ${place.label}: ${clip(body)}`);
        await call.service.pullRequests.reply(place.target, pr.number, commentId, body);
        call.service.pullRequests.changed({ kind: 'reply', pr, threadId: thread.id, commentId, body });
        return { message: `Replied on ${thread.path} in #${pr.number}.`, number: pr.number, path: thread.path };
    }
};
