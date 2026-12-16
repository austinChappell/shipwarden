import { describe, expect, it } from 'vitest';
import type { ParsedReview } from './agent-review';
import { BUILT_IN_REVIEWERS } from './review-swarm';
import {
    changedSinceReview,
    commentPlace,
    findGroup,
    groupReviewComments,
    reviewCommentsPrompt,
    groupAgentRequest,
    groupPullRequestKeys,
    selectReviewComments,
    withCommentsSent,
    withCommentText,
    withoutComment,
    withCommentAt,
    withPullRequestAt,
    type GroupReviewResult,
    type PrGroup,
    groupCheckPrompt,
    groupFolderNote,
    groupReviewPrompt,
    joinGroupReviews,
    runGroupReviewSwarm,
    groupSize,
    movePullRequest,
    MAX_GROUP_PULL_REQUESTS,
    newGroup,
    normalizeGroup,
    parseGroupReview,
    parsePullRequestLink,
    prKey,
    withPullRequest
} from './pr-groups';

const api = { owner: 'octo', name: 'api' };
const web = { owner: 'octo', name: 'web' };
const azure = { owner: 'contoso/Web', name: 'app', host: 'azure' as const };

const PATCH = '@@ -1,2 +1,3 @@\n line one\n+added line\n line two';

function input(repo: typeof api, number: number, patch = PATCH) {
    return {
        repo,
        pr: {
            number,
            title: `PR ${number}`,
            url: `https://github.com/${repo.owner}/${repo.name}/pull/${number}`,
            baseRefName: 'main',
            headRefName: `feature-${number}`,
            baseRefOid: 'a'.repeat(40),
            headRefOid: 'b'.repeat(40)
        },
        files: [{ path: 'src/a.ts', status: 'modified', patch }]
    };
}

describe('parsePullRequestLink', () => {
    it('reads a GitHub link', () => {
        expect(parsePullRequestLink('https://github.com/octo/api/pull/12')).toEqual({ repo: api, number: 12 });
        expect(parsePullRequestLink(' https://github.com/octo/api/pull/12/files?x=1 ')).toEqual({ repo: api, number: 12 });
    });

    it('reads an Azure Repos link', () => {
        expect(parsePullRequestLink('https://dev.azure.com/contoso/Web/_git/app/pullrequest/7')).toEqual({ repo: azure, number: 7 });
        expect(parsePullRequestLink('https://contoso.visualstudio.com/Web/_git/app/pullrequest/7')).toEqual({ repo: azure, number: 7 });
    });

    it('reads the short form', () => {
        expect(parsePullRequestLink('octo/web#3')).toEqual({ repo: web, number: 3 });
    });

    it('refuses other texts', () => {
        expect(parsePullRequestLink('https://github.com/octo/api/issues/12')).toBeUndefined();
        expect(parsePullRequestLink('octo/web#0')).toBeUndefined();
        expect(parsePullRequestLink('hello')).toBeUndefined();
    });
});

describe('groups', () => {
    it('adds a pull request one time only', () => {
        const group = withPullRequest(newGroup(1), { repo: api, number: 1 });
        expect(withPullRequest(group, { repo: api, number: 1 })).toBe(group);
        expect(withPullRequest(group, { repo: web, number: 1 }).pullRequests.map(prKey)).toEqual(['octo/api#1', 'octo/web#1']);
    });

    it('puts a removed pull request back at its index, once', () => {
        const group = newGroup(1, 'x', [
            { repo: api, number: 1 },
            { repo: azure, number: 3 }
        ]);
        const keys = (value: typeof group) => value.pullRequests.map(prKey);
        expect(keys(withPullRequestAt(group, { repo: web, number: 2 }, 1))).toEqual(['octo/api#1', 'octo/web#2', 'azure:contoso/Web/app#3']);
        expect(keys(withPullRequestAt(group, { repo: web, number: 2 }, 9))).toEqual(['octo/api#1', 'azure:contoso/Web/app#3', 'octo/web#2']);
        expect(withPullRequestAt(group, { repo: api, number: 1 }, 1)).toBe(group);
    });

    it('refuses more than the maximum of pull requests', () => {
        let group = newGroup(1);
        for (let number = 1; number <= MAX_GROUP_PULL_REQUESTS; number++) group = withPullRequest(group, { repo: api, number });
        expect(() => withPullRequest(group, { repo: web, number: 1 })).toThrow(/at most/);
    });

    it('moves a pull request to a new place', () => {
        const group = newGroup(1, 'x', [
            { repo: api, number: 1 },
            { repo: web, number: 2 },
            { repo: azure, number: 3 }
        ]);
        const keys = (value: typeof group) => value.pullRequests.map(prKey);
        expect(keys(movePullRequest(group, 'octo/web#2', 0))).toEqual(['octo/web#2', 'octo/api#1', 'azure:contoso/Web/app#3']);
        expect(keys(movePullRequest(group, 'octo/web#2', 2))).toEqual(['octo/api#1', 'azure:contoso/Web/app#3', 'octo/web#2']);
        expect(keys(movePullRequest(group, 'octo/api#1', 2))).toEqual(['octo/web#2', 'azure:contoso/Web/app#3', 'octo/api#1']);
        expect(movePullRequest(group, 'octo/api#1', -1)).toBe(group);
        expect(movePullRequest(group, 'azure:contoso/Web/app#3', 3)).toBe(group);
        expect(movePullRequest(group, 'octo/api#1', 0)).toBe(group);
        expect(movePullRequest(group, 'other/repo#9', 1)).toBe(group);
    });

    it('counts the repositories', () => {
        expect(groupSize(newGroup(1))).toBe('No PRs');
        expect(
            groupSize(
                newGroup(1, 'x', [
                    { repo: api, number: 1 },
                    { repo: api, number: 2 },
                    { repo: azure, number: 3 }
                ])
            )
        ).toBe('3 PRs in 2 repositories');
    });

    it('normalizes a saved group', () => {
        const group = normalizeGroup({
            id: 'g1',
            name: '  ',
            pullRequests: [
                { repo: api, number: 1 },
                { repo: api, number: 1 },
                { repo: { owner: '' }, number: 2 },
                { repo: azure, number: -1 }
            ],
            lastReview: { at: 5, agent: 'Claude Code', summary: 'ok', heads: { 'octo/api#1': 'abc' }, counts: { 'octo/api#1': { comments: 2, notes: -1 } } }
        });
        expect(group?.name).toBe('New group');
        expect(group?.pullRequests).toEqual([{ repo: api, number: 1 }]);
        expect(group?.lastReview?.counts['octo/api#1']).toEqual({ comments: 2, notes: 0 });
        expect(normalizeGroup({ name: 'no id' })).toBeUndefined();
    });

    it('finds a pull request that changed since the last review', () => {
        const group = { lastReview: { at: 1, agent: '', summary: '', heads: { 'octo/api#1': 'abc' }, counts: {} } };
        expect(changedSinceReview(group, 'octo/api#1', 'abc')).toBe(false);
        expect(changedSinceReview(group, 'octo/api#1', 'def')).toBe(true);
        expect(changedSinceReview(group, 'octo/web#2', 'abc')).toBe(true);
        expect(changedSinceReview({}, 'octo/api#1', 'abc')).toBe(false);
    });
});

describe('groupReviewPrompt', () => {
    it('has each pull request, the note and the answer shape', () => {
        const prompt = groupReviewPrompt({ name: 'Auth', note: 'Merge the API first.', pullRequests: [input(api, 1), input(web, 2)] });
        expect(prompt).toContain('Review these 2 pull requests together');
        expect(prompt).toContain('Merge the API first.');
        expect(prompt).toContain('## Pull request 1: octo/api#1');
        expect(prompt).toContain('## Pull request 2: octo/web#2');
        expect(prompt).toContain('"pullRequests"');
    });

    it('has the instructions of the strictness level and the group scope', () => {
        const prompt = groupReviewPrompt({ name: 'Auth', note: '', pullRequests: [input(api, 1)], strictness: 'strict' });
        expect(prompt).toContain('also for small problems');
        expect(prompt).toContain('Look most at the problems between the pull requests');
    });

    it('gives each pull request a part of the diff limit', () => {
        const big = `@@ -1 +1 @@\n+${'x'.repeat(150_000)}`;
        const prompt = groupReviewPrompt({ name: 'Big', note: '', pullRequests: [input(api, 1, big), input(web, 2)] });
        expect(prompt).toContain('the diff is too large for this prompt');
        expect(prompt).toContain('+added line');
    });
});

describe('groupFolderNote', () => {
    it('lists the folders', () => {
        expect(groupFolderNote([{ key: 'octo/api#1', path: '/r/api' }])).toContain('- octo/api#1: /r/api');
    });
});

describe('parseGroupReview', () => {
    const files = [{ path: 'src/a.ts', patch: PATCH }];

    it('puts the comments on the pull requests', () => {
        const answer = JSON.stringify({
            summary: 'The client does not send the new field.',
            pullRequests: [
                { pr: 'octo/api#1', summary: 'API ok', comments: [{ path: 'src/a.ts', line: 2, side: 'RIGHT', body: 'Check this' }] },
                { pr: 'OCTO/WEB#2', summary: '', comments: [{ path: 'src/a.ts', line: 99, body: 'Not on a line' }] }
            ]
        });
        const result = parseGroupReview(answer, [
            { key: 'octo/api#1', files },
            { key: 'octo/web#2', files }
        ]);
        expect(result.summary).toBe('The client does not send the new field.');
        expect(result.reviews.get('octo/api#1')?.comments).toHaveLength(1);
        expect(result.reviews.get('octo/web#2')?.comments).toHaveLength(0);
        expect(result.reviews.get('octo/web#2')?.unplaced).toHaveLength(1);
    });

    it('keeps the notes for an unknown pull request in the summary', () => {
        const answer = JSON.stringify({ summary: 'S', pullRequests: [{ pr: 'other/repo#9', summary: 'Lost', comments: [{ path: 'x', line: 1, body: 'B' }] }] });
        const result = parseGroupReview(answer, [{ key: 'octo/api#1', files }]);
        expect(result.reviews.size).toBe(0);
        expect(result.summary).toContain('Notes for other/repo#9');
        expect(result.summary).toContain('Lost');
        expect(result.summary).toContain('B');
    });

    it('uses all of an answer that is not JSON as the summary', () => {
        expect(parseGroupReview('plain text', [])).toEqual({ summary: 'plain text', reviews: new Map() });
    });
});

describe('saved group review comments', () => {
    const review = (change: Partial<GroupReviewResult> = {}): GroupReviewResult => ({
        at: 5,
        agent: 'Claude Code',
        summary: '',
        heads: {},
        counts: {},
        comments: [
            { id: 'c1', key: 'octo/api#1', path: 'a.ts', line: 3, side: 'RIGHT', lineText: 'x()', body: 'Fix x.' },
            { id: 'c2', key: 'octo/web#2', body: 'General note.', sentAt: 4 }
        ],
        ...change
    });

    it('makes the comments of each pull request in the order of the keys, with the notes last', () => {
        const parsed = (path: string): ParsedReview => ({
            summary: 's',
            comments: [{ path, line: 4, startLine: 2, side: 'LEFT', body: 'Line.', lineText: 'old', fromAgent: true, fromReview: true, needsDecision: true }],
            unplaced: ['- `b.ts` line 9: One\n  two']
        });
        const reviews = new Map([
            ['octo/web#2', parsed('w.ts')],
            ['octo/api#1', parsed('a.ts')]
        ]);
        const comments = groupReviewComments(['octo/api#1', 'octo/web#2', 'octo/x#3'], reviews);
        expect(comments.map(comment => [comment.id, comment.key, comment.path])).toEqual([
            ['c1', 'octo/api#1', 'a.ts'],
            ['c2', 'octo/api#1', undefined],
            ['c3', 'octo/web#2', 'w.ts'],
            ['c4', 'octo/web#2', undefined]
        ]);
        expect(comments[0]).toEqual({ id: 'c1', key: 'octo/api#1', path: 'a.ts', line: 4, startLine: 2, side: 'LEFT', lineText: 'old', body: 'Line.' });
        expect(comments[1].body).toBe('`b.ts` line 9: One\ntwo');
    });

    it('keeps the comments in the group file, and drops the wrong ones', () => {
        const group = normalizeGroup({
            id: 'g1',
            lastReview: {
                ...review(),
                summaries: { 'octo/api#1': 'Good.', bad: 3 },
                comments: [
                    ...(review().comments ?? []),
                    { id: 'c1', key: 'octo/api#1', body: 'Same ID.' },
                    { id: 'c3', key: 'octo/api#1', body: '  ' },
                    { id: 'c4', key: 'octo/api#1', line: 3, body: 'No path, so no line.' }
                ]
            }
        });
        expect(group?.lastReview?.summaries).toEqual({ 'octo/api#1': 'Good.' });
        expect(group?.lastReview?.comments).toEqual([...(review().comments ?? []), { id: 'c4', key: 'octo/api#1', body: 'No path, so no line.' }]);
        // A review of an older version has no comments. It stays without them.
        expect(normalizeGroup({ id: 'g1', lastReview: { at: 5 } })?.lastReview?.comments).toBeUndefined();
    });

    it('selects the comments that are not sent, or the comments of the IDs', () => {
        expect(selectReviewComments(review()).map(comment => comment.id)).toEqual(['c1']);
        expect(selectReviewComments(review(), ['c2', 'c2']).map(comment => comment.id)).toEqual(['c2']);
        expect(() => selectReviewComments(review(), ['c9'])).toThrow('The review has no comment c9. Its comments are: c1, c2.');
    });

    it('changes the text of a comment, and the comment is not sent anymore', () => {
        const changed = withCommentText(review(), 'c2', '  New note.  ', 9);
        expect(changed.comments?.[1]).toEqual({ id: 'c2', key: 'octo/web#2', body: 'New note.', editedAt: 9 });
        // The same text changes nothing.
        expect(withCommentText(review(), 'c2', 'General note.', 9).comments?.[1]).toEqual(review().comments?.[1]);
        expect(() => withCommentText(review(), 'c2', '  ', 9)).toThrow('The text of the comment is empty.');
        expect(() => withCommentText(review(), 'c9', 'x', 9)).toThrow('Its comments are: c1, c2.');
    });

    it('removes a comment and counts one less for its pull request', () => {
        const counts = { 'octo/api#1': { comments: 1, notes: 0 }, 'octo/web#2': { comments: 0, notes: 1 } };
        const removed = withoutComment(review({ counts }), 'c2');
        expect(removed.comments?.map(comment => comment.id)).toEqual(['c1']);
        expect(removed.counts).toEqual({ 'octo/api#1': { comments: 1, notes: 0 }, 'octo/web#2': { comments: 0, notes: 0 } });
        expect(() => withoutComment(review(), 'c9')).toThrow('The review has no comment c9.');
    });

    it('puts a removed comment back at its index, and counts it again', () => {
        const counts = { 'octo/api#1': { comments: 1, notes: 0 }, 'octo/web#2': { comments: 0, notes: 1 } };
        const before = review({ counts });
        const removed = withoutComment(before, 'c1');
        expect(withCommentAt(removed, before.comments?.[0] as never, 0)).toEqual(before);
        expect(withCommentAt(before, before.comments?.[0] as never, 1)).toBe(before);
    });

    it('marks the sent comments', () => {
        const sent = withCommentsSent(review(), new Set(['c1']), 9);
        expect(sent.comments?.map(comment => comment.sentAt)).toEqual([9, 4]);
    });

    it('writes the place of a comment, and a prompt with each comment', () => {
        expect(commentPlace({ path: 'a.ts', line: 3, startLine: 1 })).toBe('a.ts:1-3');
        expect(commentPlace({})).toBe('General');
        const prompt = reviewCommentsPrompt(review().comments ?? []);
        expect(prompt).toContain('found 2 problems in this pull request');
        expect(prompt).toContain('1. `a.ts:3`\n   The line: `x()`\n\n   Fix x.');
        expect(prompt).toContain('2. General\n\n   General note.');
    });

    it('puts the prompt of the user after the comments of a pull request', () => {
        const comments = review().comments ?? [];
        expect(groupAgentRequest([], '  Rename it. ')).toBe('Rename it.');
        expect(groupAgentRequest(comments, '')).toBe(reviewCommentsPrompt(comments));
        expect(groupAgentRequest(comments, 'Run the tests.')).toBe(`${reviewCommentsPrompt(comments)}\n\nMore instructions from the user:\n\nRun the tests.`);
    });

    it('finds the pull requests of a group by number or by key', () => {
        const group = newGroup(1, 'G', [
            { repo: api, number: 4 },
            { repo: web, number: 4 },
            { repo: web, number: 9 }
        ]);
        expect(groupPullRequestKeys(group, ['9', 'OCTO/API#4', '#9'])).toEqual(['octo/web#9', 'octo/api#4']);
        expect(() => groupPullRequestKeys(group, ['4'])).toThrow('Give the key: octo/api#4, octo/web#4.');
        expect(() => groupPullRequestKeys(group, ['5'])).toThrow('Its pull requests are: octo/api#4, octo/web#4, octo/web#9.');
    });

    it('finds a group by its ID, its plan, or its name', () => {
        const groups: PrGroup[] = [
            { ...newGroup(1, 'Login'), id: 'g1', planId: 'p1' },
            { ...newGroup(1, 'Other'), id: 'g2' },
            { ...newGroup(1, 'other'), id: 'g3' }
        ];
        expect((findGroup(groups, 'g1') as PrGroup).id).toBe('g1');
        expect((findGroup(groups, 'p1') as PrGroup).id).toBe('g1');
        expect((findGroup(groups, ' login ') as PrGroup).id).toBe('g1');
        expect(findGroup(groups, 'OTHER')).toHaveLength(2);
        expect(findGroup(groups, 'none')).toBeUndefined();
    });
});

describe('group review swarm', () => {
    const security = BUILT_IN_REVIEWERS[0];
    const architecture = BUILT_IN_REVIEWERS[1];
    const group = { name: 'Auth', note: '', pullRequests: [input(api, 1), input(web, 2)] };
    const answer = (summary: string, pullRequests: object[]) => JSON.stringify({ summary, pullRequests });

    it('gives a specialist its area and keeps the group scope', () => {
        const prompt = groupReviewPrompt({ ...group, reviewer: security });
        expect(prompt).toContain('You are the Security reviewer');
        expect(prompt).toContain(`Your area: ${security.focus}`);
        expect(prompt).toContain('Look most at the problems between the pull requests');
    });

    it('joins the reviews of the reviewers by pull request, with the name of each reviewer', () => {
        const review = (summary: string, comment: string): ParsedReview => ({
            summary,
            comments: [{ path: 'src/a.ts', line: 2, side: 'RIGHT', body: comment, reviewer: summary }],
            unplaced: []
        });
        const joined = joinGroupReviews([
            { name: 'Security', review: { summary: 'Safe.', reviews: new Map([['octo/api#1', review('API safe.', 'A')]]) } },
            { name: 'Architecture', review: { summary: 'Clean.', reviews: new Map([['octo/api#1', review('API clean.', 'B')]]) } }
        ]);
        expect(joined.summary).toBe('**Security:** Safe.\n\n**Architecture:** Clean.');
        expect(joined.reviews.get('octo/api#1')?.summary).toBe('**Security:** API safe.\n\n**Architecture:** API clean.');
        expect(joined.reviews.get('octo/api#1')?.comments.map(item => item.body)).toEqual(['A', 'B']);
    });

    it('runs each reviewer as a separate agent, then checks the joined review in a separate agent', async () => {
        const asks: { key: string; prompt: string }[] = [];
        const result = await runGroupReviewSwarm(group, { reviewers: [security, architecture], rounds: 1 }, async request => {
            asks.push(request);
            if (request.key === 'reviewer:security') {
                expect(request.prompt).not.toContain('You are the Architecture reviewer');
                return {
                    agent: 'Claude Code',
                    answer: answer('Safe.', [{ pr: 'octo/api#1', summary: '', comments: [{ path: 'src/a.ts', line: 2, body: 'Escape it.' }] }])
                };
            }
            if (request.key === 'reviewer:architecture') {
                expect(request.prompt).not.toContain('Escape it.');
                return {
                    agent: 'Claude Code',
                    answer: answer('Clean.', [{ pr: 'octo/web#2', summary: '', comments: [{ path: 'src/a.ts', line: 2, body: 'Move it.' }] }])
                };
            }
            expect(request.prompt).toContain('"reviewer": "Security"');
            expect(request.prompt).toContain('"reviewer": "Architecture"');
            expect(request.prompt).toContain('Move a comment to the pull request where the change must happen.');
            return {
                agent: 'Codex',
                answer: answer('Checked.', [
                    { pr: 'octo/web#2', summary: 'Web.', comments: [{ path: 'src/a.ts', line: 2, reviewer: 'Architecture', body: 'Move it.' }] }
                ])
            };
        });
        expect(asks.map(item => item.key)).toEqual(['reviewer:security', 'reviewer:architecture', 'check:1']);
        expect(result.review.summary).toBe('Checked.');
        expect(result.review.reviews.get('octo/api#1')).toBeUndefined();
        expect(result.review.reviews.get('octo/web#2')?.comments[0].reviewer).toBe('Architecture');
        expect(result).toMatchObject({ agents: ['Claude Code', 'Codex'], reviewers: 2, rounds: 1, failed: [] });
    });

    it('uses the model and the strictness of each reviewer', async () => {
        const asks: { prompt: string; model?: string }[] = [];
        const strict = { ...security, model: 'opus', strictness: 'strict' as const };
        await runGroupReviewSwarm(group, { reviewers: [strict], rounds: 1, checkerModel: 'haiku' }, async request => {
            asks.push(request);
            return { agent: 'Claude Code', answer: answer('Safe.', []) };
        });
        expect(asks.map(item => item.model)).toEqual(['opus', 'haiku']);
        expect(asks[0].prompt).toContain('also for small problems');
        expect(asks[1].prompt).toContain('- Security: Strict.');
    });

    it('numbers the check rounds in the prompt', () => {
        const prompt = groupCheckPrompt(group, { summary: 'S', reviews: new Map() }, { round: 1, rounds: 2 });
        expect(prompt).toContain('This is check 1 of 2.');
    });

    it('keeps the reviewer and the swarm counts of a saved review', () => {
        const saved = normalizeGroup({
            id: 'g',
            name: 'G',
            pullRequests: [],
            lastReview: {
                at: 5,
                agent: 'Claude Code',
                summary: '',
                heads: {},
                counts: {},
                reviewers: 2,
                rounds: 1,
                failed: ['Tests: stopped'],
                comments: [{ id: 'c1', key: 'octo/api#1', body: 'B', reviewer: 'Security' }]
            }
        });
        expect(saved?.lastReview).toMatchObject({ reviewers: 2, rounds: 1, failed: ['Tests: stopped'] });
        expect(saved?.lastReview?.comments?.[0].reviewer).toBe('Security');
    });
});
