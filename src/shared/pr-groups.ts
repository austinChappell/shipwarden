import { categoryInstructions, splitCategory } from './comment-category';
import { extractJson, fileDiffs, MAX_REVIEW_PATCH, readReview, type CheckRound, type ParsedReview, type ReviewPromptInput } from './agent-review';
import { ownReviewerLevels, runSwarm, type SwarmAsk, type SwarmPlan, type SwarmProgress, type SwarmResult, type SwarmShape } from './review-swarm';
import { parseAzureRemote } from './azure-devops';
import { DEFAULT_REVIEW_STRICTNESS, reviewerLevelInstructions, strictnessInstructions, type ReviewerLevel, type ReviewStrictness } from './review-strictness';
import { pluralize } from './format';
import { parsePullRequestUrl, repoId, type DiffSide, type RepoRef } from './github';

/**
 * PR groups: a saved list of pull requests that an agent reviews together. The pull requests can be in different
 * repositories, and on GitHub or Azure Repos. The agent reads all of them in one run, so it can find problems
 * between them, for example an API change that the client does not use correctly.
 *
 * The functions of this module use no Electron API and no browser API. The main process and the page both use them.
 */

/** A pull request of a group. */
export interface GroupPullRequest {
    repo: RepoRef;
    number: number;
    /** The title when the user added the pull request. The page shows it before the pull request loads. */
    title?: string;
}

/** The counts of the last group review for one pull request. */
export interface GroupReviewCounts {
    /** The comments on lines of the diff. They became pending comments. */
    comments: number;
    /** The comments that are not on a changed line. They went into the review text. */
    notes: number;
}

/**
 * One comment of a group review. The group file keeps it, so the page of the group and the page of its plan show it
 * after a restart. A comment without `path` is a note that is not on a changed line.
 */
export interface GroupReviewComment {
    /** The ID of the comment in the review, for example "c3". */
    id: string;
    /** The pull request of the comment, by `prKey`. */
    key: string;
    path?: string;
    /** The last line of the comment. */
    line?: number;
    /** The first line of a comment on more than one line. */
    startLine?: number;
    side?: DiffSide;
    /** The text of the line when the agent wrote the comment. */
    lineText?: string;
    /** The comment, in Markdown. */
    body: string;
    /** When the user sent the comment to the agent of its pull request. */
    sentAt?: number;
    /** When the user last changed the text of the comment. */
    editedAt?: number;
    /** The name of the specialist reviewer that wrote the comment, for example "Security". */
    reviewer?: string;
}

/** The result of the last group review. */
export interface GroupReviewResult {
    at: number;
    /** The name of the agent, for example "Claude Code". */
    agent: string;
    /** The summary of the agent for all pull requests, in Markdown. */
    summary: string;
    /** The head commit of each pull request at the review, by `prKey`. */
    heads: Record<string, string>;
    /** The counts for each pull request, by `prKey`. */
    counts: Record<string, GroupReviewCounts>;
    /** The summary of the agent for each pull request, by `prKey`. Reviews before this field have none. */
    summaries?: Record<string, string>;
    /** All comments of the review, in the order of the pull requests. Reviews before this field have none. */
    comments?: GroupReviewComment[];
    /** The number of specialist reviewers. 0 or missing: one general review. */
    reviewers?: number;
    /** The number of check rounds that finished. */
    rounds?: number;
    /** The agent runs that failed. The review does not contain them. */
    failed?: string[];
}

export interface PrGroup {
    id: string;
    name: string;
    /** Context for the agent from the user, for example the merge order. Markdown. */
    note: string;
    pullRequests: GroupPullRequest[];
    /** The plan that made the group, if a plan made it. */
    planId?: string;
    createdAt: number;
    updatedAt: number;
    lastReview?: GroupReviewResult;
}

/** A pull request for a group review run in the main process. */
export interface GroupReviewTarget {
    repo: RepoRef;
    number: number;
    /** The head commit. The main process makes a local copy of the pull request at this commit. */
    headRefOid: string;
}

/** A request to the main process to review the pull requests of a group. The agent does not change files. */
export interface GroupReviewRequest {
    /** An ID for `cancelReview`. */
    id: string;
    pullRequests: GroupReviewTarget[];
    /** The full prompt, from `groupReviewPrompt`. The main process adds a note about the folders. */
    prompt: string;
    /** The ID of the agent in Settings › Agents. Without it, or for an unknown ID, the agent of the first repository. */
    agentId?: string;
    /** The model of the agent. See `reviewAgent`. */
    model?: string;
}

export interface GroupReviewAnswer {
    agent: string;
    answer: string;
}

export const MAX_GROUP_NAME = 120;
/**
 * The maximum count of pull requests in a group. A plan makes a group with a pull request for each step, so this is
 * also the maximum count of steps in a plan.
 */
export const MAX_GROUP_PULL_REQUESTS = 50;
export const MAX_NOTE_LENGTH = 20_000;
const MAX_SUMMARY_LENGTH = 100_000;
const MAX_COMMENT_LENGTH = 20_000;
const MAX_REVIEW_COMMENTS = 2_000;

/** Makes a short random ID. */
export function newGroupId(): string {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Returns the key of a pull request, for example "octo/app#12" or "azure:org/project/app#12". */
export function prKey(pr: { repo: RepoRef; number: number }): string {
    return `${repoId(pr.repo)}#${pr.number}`;
}

/** Returns the size of a group for the UI, for example "3 PRs in 2 repositories" or "No PRs". */
export function groupSize(group: Pick<PrGroup, 'pullRequests'>): string {
    if (group.pullRequests.length === 0) return 'No PRs';
    const repos = new Set(group.pullRequests.map(pr => repoId(pr.repo).toLowerCase())).size;
    return `${pluralize(group.pullRequests.length, 'PR')} in ${pluralize(repos, 'repository', 'repositories')}`;
}

/** Makes a new group. */
export function newGroup(now: number, name = 'New group', pullRequests: GroupPullRequest[] = []): PrGroup {
    return { id: newGroupId(), name, note: '', pullRequests: uniquePullRequests(pullRequests), createdAt: now, updatedAt: now };
}

/** Returns the group with the pull request at the end. A pull request that is in the group already stays in its place. */
export function withPullRequest(group: PrGroup, pr: GroupPullRequest): PrGroup {
    if (group.pullRequests.some(item => prKey(item) === prKey(pr))) return group;
    if (group.pullRequests.length >= MAX_GROUP_PULL_REQUESTS) {
        throw new Error(`A group can have at most ${MAX_GROUP_PULL_REQUESTS} pull requests.`);
    }
    return { ...group, pullRequests: [...group.pullRequests, pr] };
}

/**
 * Returns the group with the pull request at index `to`. An index past the start or the end of the list, or a key that
 * is not in the group, changes nothing.
 */
export function movePullRequest(group: PrGroup, key: string, to: number): PrGroup {
    const from = group.pullRequests.findIndex(pr => prKey(pr) === key);
    if (from < 0 || to < 0 || to >= group.pullRequests.length || to === from) return group;
    const pullRequests = [...group.pullRequests];
    const [moved] = pullRequests.splice(from, 1);
    pullRequests.splice(to, 0, moved);
    return { ...group, pullRequests };
}

/**
 * Returns the group with a removed pull request back at the index, for an undo. A pull request that is in the group
 * already stays in its place. An index past the end puts the pull request last.
 */
export function withPullRequestAt(group: PrGroup, pr: GroupPullRequest, index: number): PrGroup {
    if (group.pullRequests.some(item => prKey(item) === prKey(pr))) return group;
    const pullRequests = withPullRequest(group, pr).pullRequests.slice(0, -1);
    pullRequests.splice(Math.max(0, Math.min(index, pullRequests.length)), 0, pr);
    return { ...group, pullRequests };
}

function uniquePullRequests(list: GroupPullRequest[]): GroupPullRequest[] {
    const seen = new Set<string>();
    const result: GroupPullRequest[] = [];
    for (const pr of list) {
        const key = prKey(pr);
        if (seen.has(key) || result.length >= MAX_GROUP_PULL_REQUESTS) continue;
        seen.add(key);
        result.push(pr);
    }
    return result;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Links                                                                                                               */
/* ------------------------------------------------------------------------------------------------------------------ */

/**
 * Reads a pull request from a text. Returns undefined for other texts. It accepts these forms:
 * - https://github.com/{owner}/{name}/pull/{number}
 * - https://dev.azure.com/{org}/{project}/_git/{repo}/pullrequest/{number}
 * - https://{org}.visualstudio.com/{project}/_git/{repo}/pullrequest/{number}
 * - https://{gitlab host}/{group}/{project}/-/merge_requests/{number}
 * - https://bitbucket.org/{workspace}/{repo}/pull-requests/{number}
 * - https://{gitea host}/{owner}/{repo}/pulls/{number}
 * - {owner}/{name}#{number}
 */
export function parsePullRequestLink(text: string): { repo: RepoRef; number: number } | undefined {
    const value = text.trim();
    let match = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(value);
    if (match) return pullRequestOf({ owner: match[1], name: match[2] }, match[3]);
    match = /^(https?:\/\/[^\s]+\/_git\/[^/\s?#]+)\/pullrequest\/(\d+)(?:[/?#].*)?$/i.exec(value);
    if (match) {
        const azure = parseAzureRemote(match[1]);
        if (azure) return pullRequestOf({ owner: `${azure.organization}/${azure.project}`, name: azure.repository, host: 'azure' }, match[2]);
        return undefined;
    }
    if (/\/-\/merge_requests\/\d+/.test(value) || /^https?:\/\/(?:www\.)?bitbucket\.org\//i.test(value) || /^https?:\/\/[^\s]+\/pulls\/\d+/i.test(value)) {
        const link = parsePullRequestUrl(value);
        const host = link?.repo.host;
        return link && (host === 'gitlab' || host === 'bitbucket' || host === 'gitea') ? { repo: link.repo, number: link.number } : undefined;
    }
    match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/.exec(value);
    if (match) return pullRequestOf({ owner: match[1], name: match[2] }, match[3]);
    return undefined;
}

function pullRequestOf(repo: RepoRef, number: string): { repo: RepoRef; number: number } | undefined {
    const value = Number(number);
    return Number.isInteger(value) && value > 0 ? { repo, number: value } : undefined;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Normalize                                                                                                           */
/* ------------------------------------------------------------------------------------------------------------------ */

function record(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown, max: number): string | undefined {
    return typeof value === 'string' ? value.slice(0, max) : undefined;
}

function time(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function repoOf(value: unknown): RepoRef | undefined {
    const raw = record(value);
    const owner = text(raw.owner, 400)?.trim();
    const name = text(raw.name, 400)?.trim();
    if (!owner || !name) return undefined;
    return raw.host === 'azure' || raw.host === 'gitlab' || raw.host === 'bitbucket' || raw.host === 'gitea'
        ? { owner, name, host: raw.host }
        : { owner, name };
}

function groupPullRequestOf(value: unknown): GroupPullRequest | undefined {
    const raw = record(value);
    const repo = repoOf(raw.repo);
    const number = raw.number;
    if (!repo || typeof number !== 'number' || !Number.isInteger(number) || number <= 0) return undefined;
    const title = text(raw.title, 500)?.trim();
    return title ? { repo, number, title } : { repo, number };
}

function stringMap(value: unknown, max: number): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [key, item] of Object.entries(record(value))) {
        if (typeof item === 'string' && item) result[key.slice(0, 1000)] = item.slice(0, max);
    }
    return result;
}

function countsOf(value: unknown): Record<string, GroupReviewCounts> {
    const result: Record<string, GroupReviewCounts> = {};
    for (const [key, item] of Object.entries(record(value))) {
        const raw = record(item);
        const count = (field: unknown) => (typeof field === 'number' && Number.isInteger(field) && field >= 0 ? field : 0);
        result[key.slice(0, 1000)] = { comments: count(raw.comments), notes: count(raw.notes) };
    }
    return result;
}

function lineOf(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function reviewCommentOf(value: unknown): GroupReviewComment | undefined {
    const raw = record(value);
    const id = text(raw.id, 100)?.trim();
    const key = text(raw.key, 1000)?.trim();
    const body = text(raw.body, MAX_COMMENT_LENGTH);
    if (!id || !key || !body?.trim()) return undefined;
    const comment: GroupReviewComment = { id, key, body };
    const path = text(raw.path, 1000)?.trim();
    const line = lineOf(raw.line);
    if (path) comment.path = path;
    if (path && line) {
        comment.line = line;
        const startLine = lineOf(raw.startLine);
        if (startLine && startLine < line) comment.startLine = startLine;
        comment.side = raw.side === 'LEFT' ? 'LEFT' : 'RIGHT';
    }
    const lineText = text(raw.lineText, 2000);
    if (lineText !== undefined && comment.line) comment.lineText = lineText;
    const sentAt = time(raw.sentAt);
    if (sentAt) comment.sentAt = sentAt;
    const editedAt = time(raw.editedAt);
    if (editedAt) comment.editedAt = editedAt;
    const reviewer = text(raw.reviewer, 40)?.trim();
    if (reviewer) comment.reviewer = reviewer;
    return comment;
}

function reviewResultOf(value: unknown): GroupReviewResult | undefined {
    const raw = record(value);
    const at = time(raw.at);
    if (!at) return undefined;
    const result: GroupReviewResult = {
        at,
        agent: text(raw.agent, 200) ?? '',
        summary: text(raw.summary, MAX_SUMMARY_LENGTH) ?? '',
        heads: stringMap(raw.heads, 100),
        counts: countsOf(raw.counts)
    };
    if (raw.summaries !== undefined) result.summaries = stringMap(raw.summaries, MAX_SUMMARY_LENGTH);
    const reviewers = lineOf(raw.reviewers);
    if (reviewers) result.reviewers = reviewers;
    const rounds = lineOf(raw.rounds);
    if (rounds) result.rounds = rounds;
    if (Array.isArray(raw.failed)) {
        const failed = raw.failed.map(item => text(item, 1000)).filter((item): item is string => !!item?.trim());
        if (failed.length) result.failed = failed.slice(0, 20);
    }
    if (Array.isArray(raw.comments)) {
        const seen = new Set<string>();
        result.comments = raw.comments
            .map(reviewCommentOf)
            .filter((comment): comment is GroupReviewComment => {
                if (!comment || seen.has(comment.id)) return false;
                seen.add(comment.id);
                return true;
            })
            .slice(0, MAX_REVIEW_COMMENTS);
    }
    return result;
}

/** Returns a valid group, or undefined when the value has no ID. */
export function normalizeGroup(value: unknown): PrGroup | undefined {
    const raw = record(value);
    const id = text(raw.id, 100)?.trim();
    if (!id) return undefined;
    const now = Date.now();
    const pullRequests = uniquePullRequests(
        (Array.isArray(raw.pullRequests) ? raw.pullRequests : []).map(groupPullRequestOf).filter((pr): pr is GroupPullRequest => !!pr)
    );
    const group: PrGroup = {
        id,
        name: text(raw.name, MAX_GROUP_NAME)?.trim() || 'New group',
        note: text(raw.note, MAX_NOTE_LENGTH) ?? '',
        pullRequests,
        createdAt: time(raw.createdAt) ?? now,
        updatedAt: time(raw.updatedAt) ?? now
    };
    const planId = text(raw.planId, 100)?.trim();
    if (planId) group.planId = planId;
    const lastReview = reviewResultOf(raw.lastReview);
    if (lastReview) group.lastReview = lastReview;
    return group;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Review                                                                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

/** True when the pull request has a new head commit since the last group review, or was not in that review. */
export function changedSinceReview(group: Pick<PrGroup, 'lastReview'>, key: string, headRefOid: string | undefined): boolean {
    const head = group.lastReview?.heads[key];
    return !!group.lastReview && (!head || (!!headRefOid && head !== headRefOid));
}

/**
 * Returns the comments of a group review for the group file: the line comments, then the notes that are not on a
 * changed line, for each pull request in the order of `keys`. Each comment gets an ID that is unique in the review.
 */
export function groupReviewComments(keys: readonly string[], reviews: ReadonlyMap<string, ParsedReview>): GroupReviewComment[] {
    const result: GroupReviewComment[] = [];
    const id = () => `c${result.length + 1}`;
    for (const key of keys) {
        const review = reviews.get(key);
        if (!review) continue;
        for (const comment of review.comments) {
            result.push({
                id: id(),
                key,
                path: comment.path,
                line: comment.line,
                ...(comment.startLine ? { startLine: comment.startLine } : {}),
                side: comment.side,
                ...(comment.lineText !== undefined ? { lineText: comment.lineText } : {}),
                body: comment.body,
                ...(comment.reviewer ? { reviewer: comment.reviewer } : {})
            });
        }
        // An unplaced note is a Markdown list item that names its place. The list mark goes.
        for (const note of review.unplaced) result.push({ id: id(), key, body: note.replace(/^- /, '').replace(/\n {2}/g, '\n') });
    }
    return result.slice(0, MAX_REVIEW_COMMENTS);
}

/** Returns the place of a comment for a person, for example "src/api.ts:12", "src/api.ts:10-12", or "General". */
export function commentPlace(comment: Pick<GroupReviewComment, 'path' | 'line' | 'startLine'>): string {
    if (!comment.path) return 'General';
    if (!comment.line) return comment.path;
    return `${comment.path}:${comment.startLine ? `${comment.startLine}-` : ''}${comment.line}`;
}

/**
 * Returns the request for the agent of one pull request: fix the selected comments of a group review. The caller puts
 * it in a batch prompt, which tells the agent its pull request and the other pull requests of the group.
 */
export function reviewCommentsPrompt(comments: readonly GroupReviewComment[]): string {
    const items = comments.map((comment, index) => {
        const place = comment.path ? `\`${commentPlace(comment)}\`${comment.side === 'LEFT' ? ' (a removed line)' : ''}` : 'General';
        const code = comment.lineText?.trim() ? `\n   The line: \`${comment.lineText.trim()}\`` : '';
        return `${index + 1}. ${place}${code}\n\n${comment.body.trim().replace(/^/gm, '   ')}`;
    });
    return [
        `A review of the PR group found ${pluralize(comments.length, 'problem')} in this pull request. Fix each one. If a comment is wrong, do not change the code for it, and tell why in your answer.`,
        items.join('\n\n')
    ].join('\n\n');
}

/**
 * Returns the request for the agent of one pull request: the review comments of the pull request, then the text of the
 * user. Returns an empty text when both are empty.
 */
export function groupAgentRequest(comments: readonly GroupReviewComment[], prompt: string): string {
    const text = prompt.trim();
    if (comments.length === 0) return text;
    const review = reviewCommentsPrompt(comments);
    return text ? `${review}\n\nMore instructions from the user:\n\n${text}` : review;
}

/**
 * Finds the pull requests of a group from a list of numbers ("12") or keys ("octo/api#12"). The case does not matter.
 * Throws an error that lists the pull requests of the group when a value does not match exactly one pull request.
 */
export function groupPullRequestKeys(group: Pick<PrGroup, 'pullRequests'>, values: readonly string[]): string[] {
    const keys = group.pullRequests.map(prKey);
    const list = keys.join(', ') || 'none';
    return [
        ...new Set(
            values.map(raw => {
                const value = raw.trim().replace(/^#/, '');
                const found = /^\d+$/.test(value)
                    ? keys.filter(key => key.endsWith(`#${value}`))
                    : keys.filter(key => key.toLowerCase() === value.toLowerCase());
                if (found.length === 1) return found[0];
                if (found.length > 1) throw new Error(`More than one pull request has the number ${value}. Give the key: ${found.join(', ')}.`);
                throw new Error(`The group has no pull request "${raw}". Its pull requests are: ${list}.`);
            })
        )
    ];
}

/** Returns the review with the comments of the IDs marked as sent at `now`. */
export function withCommentsSent(review: GroupReviewResult, ids: ReadonlySet<string>, now: number): GroupReviewResult {
    return { ...review, comments: review.comments?.map(comment => (ids.has(comment.id) ? { ...comment, sentAt: now } : comment)) };
}

/** Returns the comment of the ID. Throws an error that lists the IDs of the review when the ID is not in the review. */
export function reviewComment(review: GroupReviewResult, id: string): GroupReviewComment {
    const all = review.comments ?? [];
    const found = all.find(comment => comment.id === id);
    if (!found) throw new Error(`The review has no comment ${id}. Its comments are: ${all.map(comment => comment.id).join(', ') || 'none'}.`);
    return found;
}

/**
 * Returns the review with a new text for the comment of the ID. The text of a sent comment changed after the agent got
 * it, so the comment is not sent anymore. Throws an error for a wrong ID, an empty text, or a text that is too long.
 */
export function withCommentText(review: GroupReviewResult, id: string, body: string, now: number): GroupReviewResult {
    reviewComment(review, id);
    const text = body.trim();
    if (!text) throw new Error('The text of the comment is empty. To remove the comment, remove it instead.');
    if (text.length > MAX_COMMENT_LENGTH) throw new Error(`The text of the comment is too long. The limit is ${MAX_COMMENT_LENGTH} characters.`);
    return {
        ...review,
        comments: review.comments?.map(comment => {
            if (comment.id !== id || comment.body === text) return comment;
            const { sentAt: _sent, ...rest } = comment;
            return { ...rest, body: text, editedAt: now };
        })
    };
}

/** Returns the review without the comment of the ID. The counts of its pull request go down by one. Throws for a wrong ID. */
export function withoutComment(review: GroupReviewResult, id: string): GroupReviewResult {
    const removed = reviewComment(review, id);
    const counts = review.counts[removed.key];
    const field = removed.path ? 'comments' : 'notes';
    return {
        ...review,
        comments: review.comments?.filter(comment => comment.id !== id),
        counts: counts ? { ...review.counts, [removed.key]: { ...counts, [field]: Math.max(0, counts[field] - 1) } } : review.counts
    };
}

/**
 * Returns the review with a removed comment back at the index, for an undo. The counts of its pull request go up by
 * one. A comment with the same ID stays as it is.
 */
export function withCommentAt(review: GroupReviewResult, comment: GroupReviewComment, index: number): GroupReviewResult {
    const comments = review.comments ?? [];
    if (comments.some(item => item.id === comment.id)) return review;
    const next = [...comments];
    next.splice(Math.max(0, Math.min(index, next.length)), 0, comment);
    const counts = review.counts[comment.key];
    const field = comment.path ? 'comments' : 'notes';
    return {
        ...review,
        comments: next,
        counts: counts ? { ...review.counts, [comment.key]: { ...counts, [field]: counts[field] + 1 } } : review.counts
    };
}

/**
 * Returns the comments of the IDs. Without IDs, returns the comments that the user did not send yet.
 * Throws an error that names the IDs that the review does not have.
 */
export function selectReviewComments(review: GroupReviewResult, ids?: readonly string[]): GroupReviewComment[] {
    const all = review.comments ?? [];
    if (!ids || ids.length === 0) return all.filter(comment => !comment.sentAt);
    const byId = new Map(all.map(comment => [comment.id, comment]));
    const missing = ids.filter(id => !byId.has(id));
    if (missing.length) {
        throw new Error(`The review has no comment ${missing.join(', ')}. Its comments are: ${all.map(comment => comment.id).join(', ') || 'none'}.`);
    }
    return [...new Set(ids)].map(id => byId.get(id) as GroupReviewComment);
}

/** Finds a group by its ID, by its name (case is ignored), or by the ID of its plan. A name of more than one group gives a list. */
export function findGroup(groups: readonly PrGroup[], wanted: string): PrGroup | PrGroup[] | undefined {
    const value = wanted.trim();
    const byId = groups.find(group => group.id === value) ?? groups.find(group => group.planId === value);
    if (byId) return byId;
    const lower = value.toLowerCase();
    const named = groups.filter(group => group.name.trim().toLowerCase() === lower);
    return named.length > 1 ? named : named[0];
}

export interface GroupPromptInput {
    name: string;
    note: string;
    /** The pull requests in the order of the group. */
    pullRequests: ReviewPromptInput[];
    /** How many comments the agent writes. Without it, "balanced". */
    strictness?: ReviewStrictness;
    /** The reviewers with their own strictness. Only a check prompt uses them. */
    reviewerLevels?: readonly ReviewerLevel[];
    /** The specialist reviewer of the review. Without it, the agent does a general review. */
    reviewer?: { name: string; focus: string };
}

/** The sentence about what a group review looks at most. */
const GROUP_SCOPE =
    'Look most at the problems between the pull requests: changed contracts, names, types and data shapes that do not match, a missing change on one side, and a merge or deploy order that breaks something.';

/**
 * Returns the parts of a group prompt about the pull requests: the group, its note, and the diff of each pull request.
 * All diffs share one limit. Each pull request gets an equal part of the rest of the limit, so a large pull request
 * does not push out the others. `task` is the first sentence.
 */
export function groupContext(input: GroupPromptInput, task = `Review these ${input.pullRequests.length} pull requests together.`): string[] {
    const parts = [`${task} They belong together: "${input.name}". A change in one pull request can need a change in another one.`];
    if (input.note.trim()) {
        parts.push(`A note from the reviewer about the group:\n\n${input.note.trim()}`);
    }
    let left = MAX_REVIEW_PATCH;
    input.pullRequests.forEach((item, index) => {
        const { pr, repo } = item;
        const share = Math.floor(left / (input.pullRequests.length - index));
        const { diffs, skipped, used } = fileDiffs(item.files, share);
        left -= used;
        const section = [
            `## Pull request ${index + 1}: ${prKey({ repo, number: pr.number })}`,
            `"${pr.title}": ${pr.url}`,
            `It merges ${pr.headRefName} (${pr.headRefOid}) into ${pr.baseRefName} (${pr.baseRefOid}).`
        ];
        if (pr.body?.trim()) section.push(`The description:\n\n${pr.body.trim()}`);
        section.push(`The diff of each file. Each file starts with a "---" line:\n\n${diffs.join('\n\n') || '(no diff)'}`);
        if (skipped.length) section.push(`These files are not in the diff above:\n${skipped.map(file => `- ${file}`).join('\n')}`);
        parts.push(section.join('\n\n'));
    });
    return parts;
}

/** The lines of a group prompt about the shape of the answer. `reviewer` adds the "reviewer" field to each comment. */
function groupAnswerInstructions(reviewer: boolean): string[] {
    const field = reviewer ? ', "reviewer": "<reviewer name>"' : '';
    return [
        'Read more of the code if it helps you. Do not change files. Do not post comments.',
        'Put a comment on the pull request where the change must happen. If both sides must change, write a comment on each side.',
        'Your answer must be one JSON object and nothing else, with this shape:',
        `{"summary": "<the review of the group as a whole, in Markdown>", "pullRequests": [{"pr": "<the key after 'Pull request N:'>", "summary": "<the review of this pull request, in Markdown>", "comments": [{"path": "<file path>", "line": <line number>, "side": "RIGHT", "category": "<category>"${field}, "body": "<the comment, in Markdown>"}]}]}`,
        '"side" is "RIGHT" for a line of the new version (an added line or a context line) and "LEFT" for a removed line.',
        '"line" is the line number in that version of the file. It must be a line in a "@@" hunk of the diff of that pull request.',
        categoryInstructions(),
        'Do not put the category in "body". ShipWarden adds it.'
    ];
}

/**
 * Returns the prompt that asks an agent to review the pull requests of a group together, and to answer in JSON. With
 * `reviewer`, the agent is a specialist: it looks only at the area of the reviewer, and other agents look at the other
 * areas.
 */
export function groupReviewPrompt(input: GroupPromptInput): string {
    const reviewer = input.reviewer;
    const role = reviewer
        ? [`You are the ${reviewer.name} reviewer of a team of review agents. Other agents review the other areas. Write only about your area.`]
        : [];
    const focus = reviewer ? `Your area: ${reviewer.focus.trim()}` : undefined;
    return [
        ...groupContext(input),
        [...role, ...strictnessInstructions(input.strictness ?? DEFAULT_REVIEW_STRICTNESS, GROUP_SCOPE, focus), ...groupAnswerInstructions(false)].join('\n')
    ].join('\n\n');
}

/** Returns a group review as JSON for a check prompt, in the order of `keys`. */
export function groupReviewJson(review: ParsedGroupReview, keys: readonly string[]): string {
    const pullRequests = keys.flatMap(key => {
        const item = review.reviews.get(key);
        if (!item) return [];
        const comments = item.comments.map(comment => {
            const { category, text: body } = splitCategory(comment.body);
            return {
                path: comment.path,
                line: comment.line,
                side: comment.side,
                ...(category ? { category } : {}),
                ...(comment.reviewer ? { reviewer: comment.reviewer } : {}),
                body: body.trim()
            };
        });
        return [{ pr: key, summary: item.summary, comments, otherNotes: item.unplaced }];
    });
    return JSON.stringify({ summary: review.summary, pullRequests }, null, 2);
}

/**
 * Returns the prompt that asks an agent to check a group review of other agents and to answer with a better review in
 * JSON. The agent removes wrong comments and duplicates, corrects comments, and adds the problems that the review missed.
 */
export function groupCheckPrompt(input: GroupPromptInput, review: ParsedGroupReview, round: CheckRound): string {
    const keys = input.pullRequests.map(item => prKey({ repo: item.repo, number: item.pr.number }));
    const which = round.rounds > 1 ? ` This is check ${round.round} of ${round.rounds}.` : '';
    return [
        ...groupContext(input),
        `Other review agents reviewed these pull requests. Their review is below, as JSON. You check their review.${which}`,
        groupReviewJson(review, keys),
        [
            'Do these steps:',
            '1. Read the code of each comment. Remove each comment that is wrong, that is not important, or that is not about the changes of the pull requests.',
            '2. When two or more comments are about the same problem, keep one comment. Join the important text of the others into it.',
            '3. Correct each comment that is partly wrong. Correct its category if necessary. Move a comment to the pull request where the change must happen.',
            '4. Find the important problems that the review did not find, most of all the problems between the pull requests. Add a comment for each one.',
            '5. Make each note of "otherNotes" a comment on a line of the diff if possible. Else, put it in the summary or remove it.',
            '6. Write a new summary of the group and of each pull request. Do not write about the other agents or about this check.',
            'Keep the "reviewer" value of each comment that stays. A joined comment gets the "reviewer" value of one of its comments. A comment that you add gets "reviewer": "Checker".',
            ...strictnessInstructions(input.strictness ?? DEFAULT_REVIEW_STRICTNESS, GROUP_SCOPE),
            ...reviewerLevelInstructions(input.reviewerLevels),
            ...groupAnswerInstructions(true)
        ].join('\n')
    ].join('\n\n');
}

/** Returns the note about the folders that the main process puts before the prompt of a group review. */
export function groupFolderNote(folders: { key: string; path: string }[]): string {
    return [
        'Each pull request has a local copy at its head commit. The copies are git worktrees. You can read all of them:',
        ...folders.map(folder => `- ${folder.key}: ${folder.path}`),
        'The current folder is the copy of the first pull request.'
    ].join('\n');
}

export interface ParsedGroupReview {
    summary: string;
    /** The review of each pull request, by `prKey`. A pull request without a review from the agent is not in the map. */
    reviews: Map<string, ParsedReview>;
}

/**
 * Reads the answer of a group review. A review for a key that is not in the group goes into the summary.
 * When the answer is not JSON, all of it is the summary.
 */
export function parseGroupReview(answer: string, pullRequests: { key: string; files: { path: string; patch?: string }[] }[]): ParsedGroupReview {
    const data = extractJson(answer);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return { summary: answer.trim(), reviews: new Map() };
    }
    return readGroupReview(data, pullRequests);
}

/**
 * Reads one group review object of an agent: `{ summary, pullRequests }`. A review for a key that is not in the group
 * goes into the summary. `reviewer` is the name of the specialist that wrote the review.
 */
export function readGroupReview(
    data: object,
    pullRequests: { key: string; files: { path: string; patch?: string }[] }[],
    reviewer?: string
): ParsedGroupReview {
    const raw = data as { summary?: unknown; pullRequests?: unknown };
    const summaryParts = [typeof raw.summary === 'string' ? raw.summary.trim() : ''];
    const byKey = new Map(pullRequests.map(item => [item.key.toLowerCase(), item]));
    const reviews = new Map<string, ParsedReview>();
    for (const item of Array.isArray(raw.pullRequests) ? raw.pullRequests : []) {
        if (!item || typeof item !== 'object') continue;
        const pr = (item as { pr?: unknown }).pr;
        const wanted = typeof pr === 'string' ? pr.trim().toLowerCase() : '';
        const target = byKey.get(wanted);
        // Without a target, no file has lines. Then all comments of the item go to `unplaced`.
        const review = readReview(item, target?.files ?? [], reviewer);
        if (!target) {
            const lost = [review.summary, ...review.unplaced].filter(Boolean).join('\n');
            if (lost) summaryParts.push(`Notes for ${wanted || 'an unknown pull request'}:\n\n${lost}`);
            continue;
        }
        const before = reviews.get(target.key);
        reviews.set(target.key, before ? mergeReviews(before, review) : review);
    }
    return { summary: summaryParts.filter(Boolean).join('\n\n'), reviews };
}

function mergeReviews(first: ParsedReview, second: ParsedReview): ParsedReview {
    return {
        summary: [first.summary, second.summary].filter(Boolean).join('\n\n'),
        comments: [...first.comments, ...second.comments],
        unplaced: [...first.unplaced, ...second.unplaced]
    };
}

/**
 * Joins the group reviews of the reviewers into one group review: the summaries of each reviewer under its name, then
 * all comments of each pull request. The comments keep their reviewer.
 */
export function joinGroupReviews(items: readonly { name: string; review: ParsedGroupReview }[]): ParsedGroupReview {
    const named = (name: string, text: string) => (text.trim() ? `**${name}:** ${text.trim()}` : '');
    const reviews = new Map<string, ParsedReview>();
    for (const { name, review } of items) {
        for (const [key, item] of review.reviews) {
            const labeled = { ...item, summary: named(name, item.summary) };
            const before = reviews.get(key);
            reviews.set(key, before ? mergeReviews(before, labeled) : labeled);
        }
    }
    return {
        summary: items
            .map(item => named(item.name, item.review.summary))
            .filter(Boolean)
            .join('\n\n'),
        reviews
    };
}

/**
 * Runs a review swarm on a group. Each reviewer and each check round is a separate agent run in fresh copies of the
 * pull requests, so a reviewer does not see the work of the other reviewers. See `runSwarm`.
 */
export function runGroupReviewSwarm(
    input: GroupPromptInput,
    plan: SwarmPlan,
    ask: SwarmAsk,
    onProgress?: (progress: SwarmProgress) => void
): Promise<SwarmResult<ParsedGroupReview>> {
    const files = input.pullRequests.map(item => ({ key: prKey({ repo: item.repo, number: item.pr.number }), files: item.files }));
    const reviewerLevels = ownReviewerLevels(plan, input.strictness);
    const shape: SwarmShape<ParsedGroupReview> = {
        reviewPrompt: reviewer => groupReviewPrompt(reviewer ? { ...input, reviewer, strictness: reviewer.strictness ?? input.strictness } : input),
        checkPrompt: (review, round) => groupCheckPrompt({ ...input, reviewerLevels }, review, round),
        read: (data, reviewer) => readGroupReview(data, files, reviewer),
        fallback: answer => ({ summary: answer.trim(), reviews: new Map() }),
        join: joinGroupReviews
    };
    return runSwarm(shape, plan, ask, onProgress);
}
