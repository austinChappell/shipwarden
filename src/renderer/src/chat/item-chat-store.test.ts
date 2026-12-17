import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newPlan, newStep, type Plan } from '@shared/plans';

const explore = vi.fn();
const review = vi.fn();
const cancelExplore = vi.fn(async () => {});
const repos = [{ name: 'api', path: '/r/api' }];
const subject = { kind: 'plan', id: 'plan1' } as const;

const plan = (change: Partial<Plan> = {}): Plan => ({
    ...newPlan('p', 1),
    id: 'plan1',
    title: 'Login',
    steps: [{ ...newStep('/r/api'), id: 'a', title: 'A', description: 'Do A.' }],
    ...change
});
const proposal = `Better.\n\n\`\`\`json\n${JSON.stringify({ steps: [{ title: 'B', repo: 'api', description: 'Do B.' }] })}\n\`\`\``;

beforeEach(() => {
    vi.resetModules();
    explore.mockReset();
    review.mockReset();
    cancelExplore.mockClear();
    vi.stubGlobal('window', {
        shipwarden: {
            plans: { explore, cancelExplore, save: async (value: Plan) => value, list: async () => [] },
            prGroups: { review, cancelReview: async () => {}, save: async (value: unknown) => value },
            github: {
                pullRequest: async (_repo: unknown, number: number) => ({ number, title: 'Add login', url: 'u', headRefOid: 'sha' }),
                files: async () => [{ path: 'a.ts', status: 'modified', patch: '@@ login' }]
            },
            worktrees: { list: async () => [{ path: '/w/a' }] }
        }
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

async function load(saved = plan()) {
    const queries = await import('../plans/plan-queries');
    await queries.createPlan(saved);
    const answers = await import('../agent-answers');
    const news: unknown[] = [];
    answers.onAgentAnswer(item => news.push(item));
    return { queries, news, store: await import('./item-chat-store'), editors: await import('../plans/draft-editors') };
}

describe('the chat of a PR group', () => {
    const group = { kind: 'group', id: 'g1' } as const;
    const repo = { owner: 'o', name: 'app' };

    async function loadGroup(pullRequests: { repo: typeof repo; number: number }[]) {
        const { newGroup } = await import('@shared/pr-groups');
        const { createGroup } = await import('../github/pr-group-store');
        await createGroup({ ...newGroup(1, 'Login', pullRequests), id: 'g1' });
        return import('./item-chat-store');
    }

    it('gives the agent the diffs and the head commit of each pull request', async () => {
        const store = await loadGroup([{ repo, number: 7 }]);
        review.mockResolvedValue({ agent: 'C', answer: 'It is safe.' });
        await store.sendItemChat(group, 'Is it safe?');
        expect(review.mock.calls[0][0]).toMatchObject({ pullRequests: [{ repo, number: 7, headRefOid: 'sha' }], prompt: expect.stringContaining('@@ login') });
        expect(store.itemChatSnapshot(group).messages[1]).toMatchObject({ role: 'agent', text: 'It is safe.' });
    });

    it('tells the user when the group is empty', async () => {
        const store = await loadGroup([]);
        await store.sendItemChat(group, 'Is it safe?');
        expect(store.itemChatSnapshot(group).error).toContain('no pull requests');
        expect(review).not.toHaveBeenCalled();
    });
});

describe('the chat of a plan', () => {
    it('answers a question and does not change the plan', async () => {
        const { queries, news, store } = await load();
        explore.mockResolvedValue({ agent: 'Claude Code', answer: 'Because.' });
        await store.sendItemChat(subject, ' Why? ', repos);
        const { messages, running } = store.itemChatSnapshot(subject);
        expect(running).toBe(false);
        expect(messages).toMatchObject([
            { role: 'user', text: 'Why?' },
            { role: 'agent', text: 'Because.', agent: 'Claude Code' }
        ]);
        expect(queries.cachedPlan('plan1')?.steps[0].title).toBe('A');
        expect(news).toMatchObject([{ title: 'Login', answer: 'Because.', place: { kind: 'item', subject } }]);
    });

    it('lets the agent read the worktrees of the steps that exist', async () => {
        const steps = ['/w/a', '/w/gone'].map((worktreePath, index) => ({ ...newStep('/r/api'), id: `s${index}`, title: `S${index}`, worktreePath }));
        const { store } = await load(plan({ steps }));
        explore.mockResolvedValue({ agent: 'C', answer: 'Yes.' });
        await store.sendItemChat(subject, 'Is it done?', repos);
        expect(explore.mock.calls[0][0].repos).toEqual(['/r/api', '/w/a']);
    });

    it('changes the plan only when the user applies the proposal, and takes it back', async () => {
        const { queries, store, editors } = await load();
        const adopt = vi.fn();
        const flush = vi.fn(async () => {});
        editors.registerDraftEditor('plan1', { flush, adopt });
        explore.mockResolvedValue({ agent: 'C', answer: proposal });
        await store.sendItemChat(subject, 'Use B.', repos);
        expect(flush).toHaveBeenCalled();
        const titles = () => queries.cachedPlan('plan1')?.steps.map(step => step.title);
        expect(titles()).toEqual(['A']);
        const id = store.itemChatSnapshot(subject).messages[1].id;
        const undo = await store.applyItemChatProposal('plan1', id);
        expect(titles()).toEqual(['B']);
        expect(adopt).toHaveBeenCalledTimes(1);
        expect(store.itemChatSnapshot(subject).messages[1].proposal?.applied).toBe(true);
        await expect(store.applyItemChatProposal('plan1', id)).rejects.toThrow('already');
        await undo();
        expect(titles()).toEqual(['A']);
        expect(store.itemChatSnapshot(subject).messages[1].proposal).toMatchObject({ applied: false });
    });

    it('refuses a proposal after the plan changed', async () => {
        const { queries, store } = await load();
        explore.mockResolvedValue({ agent: 'C', answer: proposal });
        await store.sendItemChat(subject, 'Use B.', repos);
        await queries.updatePlan('plan1', current => ({ ...current, steps: [...current.steps, { ...newStep('/r/api'), title: 'Mine' }] }));
        await expect(store.applyItemChatProposal('plan1', store.itemChatSnapshot(subject).messages[1].id)).rejects.toThrow('The plan changed');
        expect(queries.cachedPlan('plan1')?.steps).toHaveLength(2);
    });

    it('drops the answer of a run that the user stopped', async () => {
        const { news, store } = await load();
        let finish: (value: unknown) => void = () => {};
        explore.mockReturnValue(new Promise(resolve => (finish = resolve)));
        const sending = store.sendItemChat(subject, 'Why?', repos);
        await vi.waitFor(() => expect(explore).toHaveBeenCalled());
        store.stopItemChat(subject);
        expect(cancelExplore).toHaveBeenCalledWith(explore.mock.calls[0][0].id);
        finish({ agent: 'C', answer: 'Late.' });
        await sending;
        expect(store.itemChatSnapshot(subject).messages).toHaveLength(1);
        expect(news).toEqual([]);
    });

    it('keeps the message after an error', async () => {
        const { store } = await load();
        explore.mockRejectedValue(new Error('No agent.'));
        await store.sendItemChat(subject, 'Why?', repos);
        expect(store.itemChatSnapshot(subject)).toMatchObject({ running: false, error: 'No agent.', messages: [{ text: 'Why?' }] });
    });
});
