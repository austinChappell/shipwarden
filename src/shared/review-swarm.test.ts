import { describe, expect, it } from 'vitest';
import { checkPrompt, reviewJson, reviewPrompt, type ReviewPromptInput } from './agent-review';
import {
    BUILT_IN_REVIEWERS,
    DEFAULT_REVIEW_SWARM,
    joinReviews,
    MAX_REVIEW_ROUNDS,
    normalizeRepoReviewSwarm,
    normalizeReviewSwarm,
    runReviewSwarm,
    sharedRepoSwarm,
    swarmPlan,
    swarmPlanText,
    withRepoSwarm,
    type SwarmAskRequest
} from './review-swarm';

const PATCH = ['@@ -1,3 +1,3 @@', ' a', '-b', '+c', ' d'].join('\n');
const INPUT: ReviewPromptInput = {
    pr: { number: 7, title: 'Login', url: 'https://x/7', baseRefName: 'main', headRefName: 'login', baseRefOid: 'b1', headRefOid: 'h1' },
    repo: { owner: 'o', name: 'app' },
    files: [{ path: 'src/x.ts', status: 'modified', patch: PATCH }],
    strictness: 'balanced'
};

const answer = (summary: string, comments: object[] = []) => JSON.stringify({ summary, comments });

describe('normalizeReviewSwarm', () => {
    it('gives the built-in reviewers when nothing is saved', () => {
        const swarm = normalizeReviewSwarm(undefined);
        expect(swarm.reviewers.map(item => item.id)).toEqual(BUILT_IN_REVIEWERS.map(item => item.id));
        expect(swarm.defaultReviewers).toEqual([]);
        expect(swarm.rounds).toBe(0);
    });

    it('drops bad reviewers, duplicates, unknown defaults, and rounds out of range', () => {
        const swarm = normalizeReviewSwarm({
            reviewers: [{ name: 'A11y', focus: 'Labels.' }, { name: 'A11y', focus: 'Again.' }, { name: '', focus: 'x' }, 'bad'],
            defaultReviewers: ['a11y', 'security'],
            rounds: 9,
            checkerAgentId: ' codex '
        });
        expect(swarm.reviewers).toEqual([{ id: 'a11y', name: 'A11y', focus: 'Labels.' }]);
        expect(swarm.defaultReviewers).toEqual(['a11y']);
        expect(swarm.rounds).toBe(MAX_REVIEW_ROUNDS);
        expect(swarm.checkerAgentId).toBe('codex');
    });

    it('keeps an empty list of reviewers', () => {
        expect(normalizeReviewSwarm({ reviewers: [] }).reviewers).toEqual([]);
    });
});

describe('swarmPlan', () => {
    const settings = { ...DEFAULT_REVIEW_SWARM, defaultReviewers: ['security'], rounds: 1 };

    it('uses the settings without a choice', () => {
        const plan = swarmPlan(settings);
        expect(plan.reviewers.map(item => item.id)).toEqual(['security']);
        expect(plan.rounds).toBe(1);
        expect(swarmPlanText(plan)).toBe('Security, then 1 check round');
    });

    it('uses the choice, and an empty list gives a general review', () => {
        expect(swarmPlanText(swarmPlan(settings, { reviewers: ['security', 'tests', 'product'], rounds: 2 }))).toBe(
            'Security, Tests, and Product, then 2 check rounds'
        );
        expect(swarmPlanText(swarmPlan(settings, { reviewers: [], rounds: 0 }))).toBe('One general review');
    });

    it('names the valid reviewers for an unknown ID', () => {
        expect(() => swarmPlan(settings, { reviewers: ['speed'] })).toThrow('No reviewer has the ID "speed". The reviewers are: security, architecture');
    });
});

describe('the prompts', () => {
    it('gives a specialist its area', () => {
        const prompt = reviewPrompt({ ...INPUT, reviewer: { name: 'Security', focus: 'Security. Find injection.' } });
        expect(prompt).toContain('You are the Security reviewer');
        expect(prompt).toContain('Your area: Security. Find injection.');
        expect(prompt).not.toContain('Find bugs, security problems, missing tests');
    });

    it('gives the checker the review as JSON with the reviewers', () => {
        const review = {
            summary: 'S',
            comments: [{ path: 'src/x.ts', line: 2, side: 'RIGHT' as const, body: '**Must fix:** Rename c.', reviewer: 'Security' }],
            unplaced: ['- far']
        };
        expect(JSON.parse(reviewJson(review))).toEqual({
            summary: 'S',
            comments: [{ path: 'src/x.ts', line: 2, side: 'RIGHT', category: 'must-fix', reviewer: 'Security', body: 'Rename c.' }],
            otherNotes: ['- far']
        });
        const prompt = checkPrompt(INPUT, review, { round: 2, rounds: 3 });
        expect(prompt).toContain('This is check 2 of 3.');
        expect(prompt).toContain('"reviewer": "Checker"');
    });
});

describe('joinReviews', () => {
    it('puts the summary of each reviewer under its name', () => {
        const joined = joinReviews([
            { name: 'Security', review: { summary: 'Safe.', comments: [], unplaced: ['- a'] } },
            { name: 'Tests', review: { summary: 'No tests.', comments: [], unplaced: [] } }
        ]);
        expect(joined.summary).toBe('**Security:** Safe.\n\n**Tests:** No tests.');
        expect(joined.unplaced).toEqual(['- a']);
    });
});

describe('runReviewSwarm', () => {
    const security = BUILT_IN_REVIEWERS[0];
    const tests = { ...BUILT_IN_REVIEWERS.find(item => item.id === 'tests')!, agentId: 'codex' };

    it('runs one general review without reviewers and rounds', async () => {
        const asks: SwarmAskRequest[] = [];
        const result = await runReviewSwarm(INPUT, { reviewers: [], rounds: 0 }, async request => {
            asks.push(request);
            return { agent: 'Claude Code', answer: answer('Fine.', [{ path: 'src/x.ts', line: 2, body: 'Rename c.' }]) };
        });
        expect(asks.map(item => item.key)).toEqual(['review']);
        expect(result.review.summary).toBe('Fine.');
        expect(result.review.comments[0].reviewer).toBeUndefined();
        expect(result).toMatchObject({ agents: ['Claude Code'], reviewers: 0, rounds: 0, failed: [] });
    });

    it('runs the reviewers with their agents, then each check round on the result of the round before', async () => {
        const asks: SwarmAskRequest[] = [];
        const progress: string[] = [];
        const result = await runReviewSwarm(
            INPUT,
            { reviewers: [security, tests], rounds: 2, checkerAgentId: 'checker' },
            async request => {
                asks.push(request);
                if (request.key === 'reviewer:security')
                    return { agent: 'Claude Code', answer: answer('Safe.', [{ path: 'src/x.ts', line: 2, body: 'Escape c.' }]) };
                if (request.key === 'reviewer:tests') return { agent: 'Codex', answer: answer('No tests.', [{ path: 'src/x.ts', line: 3, body: 'Test d.' }]) };
                if (request.key === 'check:1') {
                    expect(request.prompt).toContain('"reviewer": "Security"');
                    expect(request.prompt).toContain('"reviewer": "Tests"');
                    return { agent: 'Claude Code', answer: answer('Round 1.', [{ path: 'src/x.ts', line: 2, reviewer: 'Security', body: 'Escape c.' }]) };
                }
                expect(request.prompt).toContain('Round 1.');
                expect(request.prompt).not.toContain('Test d.');
                return { agent: 'Claude Code', answer: answer('Round 2.', [{ path: 'src/x.ts', line: 2, reviewer: 'Checker', body: 'Escape c.' }]) };
            },
            item => progress.push(item.text)
        );
        expect(asks.map(item => [item.key, item.agentId])).toEqual([
            ['reviewer:security', undefined],
            ['reviewer:tests', 'codex'],
            ['check:1', 'checker'],
            ['check:2', 'checker']
        ]);
        expect(progress).toEqual([
            '0 of 2 reviewers are done',
            '1 of 2 reviewers are done',
            '2 of 2 reviewers are done',
            'Check round 1 of 2 is running',
            'Check round 2 of 2 is running'
        ]);
        expect(result.review.summary).toBe('Round 2.');
        expect(result.review.comments.map(item => item.reviewer)).toEqual(['Checker']);
        expect(result).toMatchObject({ agents: ['Claude Code', 'Codex'], reviewers: 2, rounds: 2, failed: [] });
    });

    it('continues without a failed reviewer, and keeps the review of the round before a failed check', async () => {
        const result = await runReviewSwarm(INPUT, { reviewers: [security, tests], rounds: 2 }, async request => {
            if (request.key === 'reviewer:tests') throw new Error('The agent stopped.');
            if (request.key === 'check:1') return { agent: 'Claude Code', answer: 'I cannot answer in JSON.' };
            return { agent: 'Claude Code', answer: answer('Safe.', [{ path: 'src/x.ts', line: 2, body: 'Escape c.' }]) };
        });
        expect(result.review.summary).toBe('Safe.');
        expect(result.review.comments.map(item => item.reviewer)).toEqual(['Security']);
        expect(result.rounds).toBe(0);
        expect(result.failed).toEqual(['Tests: The agent stopped.', 'Check round 1: The answer is not JSON.']);
    });

    it('fails when all reviewers fail', async () => {
        await expect(
            runReviewSwarm(INPUT, { reviewers: [security], rounds: 1 }, async () => {
                throw new Error('No agent.');
            })
        ).rejects.toThrow('All reviewers failed. Security: No agent.');
    });
});

describe('the defaults of a repository', () => {
    const global = { ...DEFAULT_REVIEW_SWARM, defaultReviewers: ['security'], rounds: 1 };

    it('keeps only valid values', () => {
        expect(normalizeRepoReviewSwarm({ defaultReviewers: ['Tests', 'tests', 3], rounds: 7 })).toEqual({
            defaultReviewers: ['tests'],
            rounds: MAX_REVIEW_ROUNDS
        });
        expect(normalizeRepoReviewSwarm({ defaultReviewers: [] })).toEqual({ defaultReviewers: [] });
        expect(normalizeRepoReviewSwarm({})).toBeUndefined();
    });

    it('replaces the global defaults, and drops a reviewer that does not exist now', () => {
        const swarm = withRepoSwarm(global, { defaultReviewers: ['tests', 'gone'] });
        expect(swarm.defaultReviewers).toEqual(['tests']);
        expect(swarm.rounds).toBe(1);
        expect(withRepoSwarm(global, { rounds: 0 }).defaultReviewers).toEqual(['security']);
    });

    it('uses the defaults of the repositories of a group when they are the same, else the global defaults', () => {
        const tests = { defaultReviewers: ['tests'], rounds: 2 };
        expect(sharedRepoSwarm(global, [tests, { rounds: 2, defaultReviewers: ['tests'] }])).toMatchObject(tests);
        expect(sharedRepoSwarm(global, [tests, undefined])).toBe(global);
    });
});
