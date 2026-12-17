import { describe, expect, it } from 'vitest';
import {
    applyChatProposal,
    chatProposalProblem,
    groupChatPrompt,
    planChanges,
    planChatPrompt,
    planFingerprint,
    readPlanAnswer,
    undoChatProposal,
    type ItemChatMessage
} from './item-chat';
import { newPlan, newStep, type Plan, type PlanStep } from './plans';

const repos = [
    { name: 'api', path: '/r/api' },
    { name: 'web', path: '/r/web' }
];
const step = (id: string, title: string, change: Partial<PlanStep> = {}): PlanStep => ({
    ...newStep('/r/api'),
    id,
    title,
    description: `Do ${title}.`,
    ...change
});
const plan = (change: Partial<Plan> = {}): Plan => ({ ...newPlan('p', 1), id: 'plan1', title: 'Login', steps: [step('a', 'A'), step('b', 'B')], ...change });
const json = (steps: object[], more: object = {}) => `Here it is.\n\n\`\`\`json\n${JSON.stringify({ ...more, steps })}\n\`\`\``;
const raw = (title: string, change: object = {}) => ({ title, repo: 'api', description: `Do ${title}.`, pullRequest: true, ...change });

describe('readPlanAnswer', () => {
    it('gives only text for an answer to a question, also with other JSON in it', () => {
        expect(readPlanAnswer('Because of X.', plan(), repos)).toEqual({ text: 'Because of X.' });
        const config = 'Use this:\n```json\n{"strict": true}\n```';
        expect(readPlanAnswer(config, plan(), repos)).toEqual({ text: config });
    });

    it('gives the proposal and its differences', () => {
        const answer = readPlanAnswer(json([raw('B'), raw('A', { description: 'New.' }), raw('C', { repo: 'web' })]), plan(), repos);
        expect(answer.text).toBe('Here it is.');
        expect(answer.proposal?.changes).toEqual([
            { text: 'Change step 2: "A" (the instructions)', detail: 'New.' },
            { text: 'Add step 3: "C"', detail: 'Do C.' },
            { text: 'Change the order of the steps' }
        ]);
    });

    it('gives no proposal when nothing changes, or when the plan cannot change', () => {
        expect(readPlanAnswer(json([raw('A'), raw('B')]), plan(), repos)).toEqual({ text: 'Here it is.' });
        expect(readPlanAnswer(json([raw('C')]), plan({ status: 'done' }), repos).proposal).toBeUndefined();
    });

    it('tells why a proposal for a running plan cannot apply', () => {
        const answer = readPlanAnswer(json([raw('C', { repo: 'other' })]), plan({ status: 'paused' }), repos);
        expect(answer.proposal).toBeUndefined();
        expect(answer.text).toContain('The step "C" has no repository');
    });
});

describe('applyChatProposal', () => {
    const proposal = (titles: string[]) => ({ steps: titles.map(title => ({ title, description: `New ${title}.`, repo: '/r/api', pullRequest: true })) });

    it('keeps the steps that started, whether or not the agent lists them', () => {
        const running = plan({ status: 'running', steps: [step('a', 'A', { status: 'running', branch: 'x' }), step('b', 'B')] });
        for (const titles of [['A', 'C'], ['C']]) {
            const next = applyChatProposal(running, proposal(titles), 'Claude', 5);
            expect(next.steps[0]).toBe(running.steps[0]);
            expect(next.steps.map(item => item.title)).toEqual(['A', 'C']);
        }
        expect(applyChatProposal(running, proposal(['A']), 'Claude', 5).steps).toHaveLength(1);
    });

    it('refuses a done plan', () => {
        expect(() => applyChatProposal(plan({ status: 'done' }), proposal(['C']), 'Claude', 5)).toThrow('The plan is done.');
    });
});

describe('chatProposalProblem', () => {
    const base = plan();
    const chat = readPlanAnswer(json([raw('C')]), base, repos).proposal!;

    it('allows a plan with the same content, also after a review', () => {
        expect(chatProposalProblem(base, chat)).toBeUndefined();
        expect(chatProposalProblem({ ...base, steps: base.steps.map(item => ({ ...item, reviewed: true })) }, chat)).toBeUndefined();
    });

    it('refuses a plan that changed, a step that started, and a second apply', () => {
        expect(chatProposalProblem({ ...base, steps: base.steps.slice(1) }, chat)).toContain('The plan changed');
        expect(chatProposalProblem({ ...base, status: 'running', steps: [{ ...base.steps[0], status: 'running' }, base.steps[1]] }, chat)).toContain(
            'The plan changed'
        );
        expect(chatProposalProblem(base, { ...chat, applied: true })).toContain('already');
    });
});

describe('undoChatProposal', () => {
    it('puts the old steps back and keeps the progress of a step that started', () => {
        const before = plan({ status: 'running', steps: [step('a', 'A', { status: 'running' }), step('b', 'B')] });
        const after = applyChatProposal(before, { steps: [{ title: 'C', description: '', repo: '/r/api', pullRequest: true }] }, 'Claude', 5);
        const progressed = { ...after, steps: [{ ...after.steps[0], status: 'done' as const }, after.steps[1]] };
        const undone = undoChatProposal(progressed, before, planFingerprint(after));
        expect(undone.steps.map(item => [item.title, item.status])).toEqual([
            ['A', 'done'],
            ['B', 'pending']
        ]);
        expect(() => undoChatProposal({ ...after, steps: after.steps.slice(0, 1) }, before, planFingerprint(after))).toThrow('The plan changed');
    });
});

describe('planChanges', () => {
    it('lists the removed steps and the decisions', () => {
        const before = plan({ decisions: [{ id: '1', text: 'Old', confirmed: true }] });
        const after = plan({ steps: [step('a', 'A')], decisions: [{ id: '2', text: 'New', detail: 'Why', confirmed: false }] });
        expect(planChanges(before, after)).toEqual([
            { text: 'Remove step 2: "B"' },
            { text: 'Remove the decision "Old"' },
            { text: 'Add the decision "New"', detail: 'Why' }
        ]);
    });
});

describe('the prompts', () => {
    it('gives the agent the plan, the open proposal, and the rule for a question', () => {
        const proposal = readPlanAnswer(json([raw('C', { repo: 'web' })]), plan(), repos).proposal;
        const history: ItemChatMessage[] = [
            { id: '1', role: 'user', text: 'Use one step.', at: 1 },
            { id: '2', role: 'agent', text: 'Here it is.', at: 2, proposal }
        ];
        const steps = [step('a', 'A', { worktreePath: '/w/a' }), step('b', 'B', { worktreePath: '/w/gone' })];
        const text = planChatPrompt({ plan: plan({ steps }), repos, worktrees: ['/w/a'], history, message: ' Why? ' });
        expect(text).toContain('1. A [api; not started; pull request]');
        expect(text).toContain('Worktree with the code of the step: /w/a');
        expect(text).not.toContain('/w/gone');
        expect(text).toContain('I did not apply it.');
        expect(text).toContain('"repo": "web"');
        expect(text).toContain('If my new message is a question, only answer it.');
        expect(text.endsWith('My new message: Why?')).toBe(true);
    });

    it('asks for no plan when the plan is done', () => {
        const text = planChatPrompt({ plan: plan({ status: 'done' }), repos, history: [], message: 'Why?' });
        expect(text).toContain('The steps cannot change now.');
        expect(text).not.toContain('```json');
    });

    it('gives the agent the pull requests and the last review of a group', () => {
        const pr = { number: 7, title: 'Add login', url: 'u', baseRefName: 'main', headRefName: 'login', baseRefOid: 'b', headRefOid: 'h' };
        const text = groupChatPrompt({
            group: {
                name: 'Login',
                note: 'API first.',
                pullRequests: [{ pr, repo: { owner: 'o', name: 'app' }, files: [{ path: 'a.ts', status: 'modified', patch: '@@ x' }] }]
            },
            review: {
                at: 1,
                agent: 'C',
                summary: 'Fine.',
                heads: {},
                counts: {},
                comments: [{ id: 'c1', key: 'o/app#7', path: 'a.ts', line: 3, body: 'Rename.' }]
            },
            history: [],
            message: 'Is it safe?'
        });
        expect(text).toContain('I want to talk with you about 1 pull request.');
        expect(text).toContain('API first.');
        expect(text).toContain('@@ x');
        expect(text).toContain('- o/app#7, a.ts:3: Rename.');
        expect(text).not.toContain('Review these');
    });
});
