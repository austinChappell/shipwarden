import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PullRequest, ReviewThread } from '@shared/github';

const REPO = { owner: 'acme', name: 'app' };
const PR = { number: 1, title: 'Add login', url: 'u', baseRefName: 'main', headRefName: 'login', headRefOid: 'sha' } as PullRequest;
const THREAD = { id: 't1', path: 'src/a.ts', side: 'RIGHT', line: 4, startLine: null, isResolved: false, comments: [] } as unknown as ReviewThread;
const AT = { path: 'src/a.ts', side: 'RIGHT', startLine: 3, line: 4 } as const;

const run = vi.fn();
const cancel = vi.fn(async () => {});

beforeEach(() => {
    vi.resetModules();
    run.mockReset();
    vi.stubGlobal('window', { shipwarden: { ask: { run, cancel, saveAnswer: async () => {}, saveCodeAnswer: async () => {}, answers: async () => [] } } });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

async function load() {
    const answers = await import('../agent-answers');
    const news: unknown[] = [];
    answers.onAgentAnswer(item => news.push(item));
    return {
        answers,
        news,
        chats: await import('./comment-chat-store'),
        questions: await import('./diff-question-store'),
        code: await import('../editor/code-questions')
    };
}

describe('the news of a comment chat', () => {
    const context = { target: REPO, pr: PR, subject: { kind: 'thread', thread: THREAD } } as const;

    it('reports the answer with the place of the comment', async () => {
        const { answers, news, chats } = await load();
        run.mockResolvedValue({ agent: 'Claude Code', answer: 'Yes.' });
        await chats.sendChatMessage(context, 'Is this correct?');
        const id = chats.chatKeyOf(context);
        expect(news).toMatchObject([{ id, agent: 'Claude Code', answer: 'Yes.' }]);
        expect(answers.answerPlace(id)).toEqual({ kind: 'review', repo: REPO, number: 1, path: 'src/a.ts', line: 4, side: 'RIGHT' });
    });

    it('reports a failure, but not a run that the user stopped', async () => {
        const { news, chats } = await load();
        run.mockRejectedValueOnce(new Error('No agent.'));
        await chats.sendChatMessage(context, 'One');
        expect(news).toMatchObject([{ error: 'No agent.' }]);
        let fail: (error: Error) => void = () => {};
        run.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
        const sending = chats.sendChatMessage(context, 'Two');
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
        chats.cancelChatRun(chats.chatKeyOf(context));
        fail(new Error('The question was cancelled.'));
        await sending;
        expect(news).toHaveLength(1);
    });
});

describe('the news of a question about a diff', () => {
    const context = { repo: REPO, pr: PR, onError: () => {} };

    it('keeps the question without a view, and reports the answer', async () => {
        const { news, questions } = await load();
        run.mockResolvedValue({ agent: 'Claude Code', answer: 'Because.' });
        const asking = questions.askDiffQuestion(context, AT, 'Why?');
        expect(questions.diffQuestions(REPO, 1)).toMatchObject([{ question: 'Why?', status: 'running' }]);
        await asking;
        expect(questions.diffQuestions(REPO, 1)).toMatchObject([{ status: 'done', answer: 'Because.' }]);
        expect(news).toMatchObject([{ answer: 'Because.', place: { kind: 'review', number: 1, path: 'src/a.ts', line: 4 } }]);
    });

    it('does not start the agent for a question that the user removed, and gives no news', async () => {
        const { news, questions } = await load();
        const asking = questions.askDiffQuestion(context, AT, 'Why?');
        questions.removeDiffQuestion(REPO, 1, questions.diffQuestions(REPO, 1)[0]);
        await asking;
        expect(questions.diffQuestions(REPO, 1)).toEqual([]);
        expect(news).toEqual([]);
    });
});

describe('the news of a question in the editor', () => {
    it('reports the answer with the file of the worktree', async () => {
        const { news, code } = await load();
        run.mockResolvedValue({ agent: 'Claude Code', answer: 'Because.' });
        code.codeQuestions.ask('/w', 'src/a.ts', 3, 4, 'x', 'Why?', () => {});
        await vi.waitFor(() => expect(news).toHaveLength(1));
        expect(news).toMatchObject([{ answer: 'Because.', place: { kind: 'file', worktree: '/w', path: 'src/a.ts', line: 4 } }]);
    });
});
