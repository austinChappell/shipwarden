import { useCallback, useSyncExternalStore } from 'react';
import { askPrompt, sliceLines } from '@shared/ask-agent';
import { targetKey, type PullRequest, type PullRequestFile, type RepoRef } from '@shared/github';
import { reportAgentAnswer } from '../agent-answers';
import { errorText } from '../util';
import { addLoaded, answerQuestion, changeQuestion, failQuestion, fromSaved, toSaved, type AgentQuestion } from './agent-questions';
import { reviewStore } from './review-store';

const EMPTY: AgentQuestion[] = [];

/** The data that a question needs. */
export interface DiffQuestionContext {
    repo: RepoRef;
    pr: PullRequest;
    /** The file of the question. With it, the prompt has the diff and the lines. */
    file?: PullRequestFile;
    onError(message: string): void;
}

/**
 * The questions to the agent about the diffs of the pull requests, by pull request. A question continues when the user
 * opens a different page. The main process keeps each answer on disk.
 */
const lists = new Map<string, AgentQuestion[]>();
const listeners = new Set<() => void>();

const keyOf = (repo: RepoRef, number: number) => `${targetKey(repo)}#${number}`;

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

function update(repo: RepoRef, number: number, change: (list: AgentQuestion[]) => AgentQuestion[]): void {
    const key = keyOf(repo, number);
    lists.set(key, change(lists.get(key) ?? EMPTY));
    for (const listener of listeners) listener();
}

/** Returns the questions about a pull request. */
export function diffQuestions(repo: RepoRef | undefined, number: number): AgentQuestion[] {
    return (repo && lists.get(keyOf(repo, number))) ?? EMPTY;
}

/** Returns the questions about a pull request. The component renders again when they change. */
export function useDiffQuestions(repo: RepoRef | undefined, number: number): AgentQuestion[] {
    const snapshot = useCallback(() => diffQuestions(repo, number), [repo, number]);
    return useSyncExternalStore(subscribe, snapshot);
}

/** Loads the saved answers of a pull request. A question that is in the list already stays as it is. */
export async function loadDiffQuestions(repo: RepoRef, number: number): Promise<void> {
    const saved = await window.shipwarden.ask.answers(repo, number);
    update(repo, number, list => addLoaded(list, saved.map(fromSaved)));
}

/** Changes the fields of one question. */
export function changeDiffQuestion(repo: RepoRef, number: number, id: string, change: Partial<AgentQuestion>): void {
    update(repo, number, list => changeQuestion(list, id, change));
}

/** Removes a question from the list. A question that runs stops. */
export function removeDiffQuestion(repo: RepoRef, number: number, question: AgentQuestion): void {
    if (question.status === 'running') void window.shipwarden.ask.cancel(question.id);
    update(repo, number, list => list.filter(item => item.id !== question.id));
}

/** Adds a question, and sends it to the agent. */
export function askDiffQuestion(context: DiffQuestionContext, at: Pick<AgentQuestion, 'path' | 'side' | 'startLine' | 'line'>, text: string): Promise<void> {
    const { path, side, startLine, line } = at;
    const question: AgentQuestion = { id: crypto.randomUUID(), path, side, startLine, line, question: text, status: 'running' };
    update(context.repo, context.pr.number, list => [...list, question]);
    return runDiffQuestion(context, question);
}

/** Sends a question to the agent. The answer shows under the lines of the question. */
export async function runDiffQuestion(context: DiffQuestionContext, question: AgentQuestion): Promise<void> {
    const { repo, pr, file, onError } = context;
    const { id, path, side, startLine, line } = question;
    const isRunning = () => diffQuestions(repo, pr.number).some(item => item.id === id && item.status === 'running');
    const place = { kind: 'review', repo, number: pr.number, path, line, side } as const;
    changeDiffQuestion(repo, pr.number, id, { status: 'running', error: undefined, answer: undefined });
    let code: string | undefined;
    if (file) {
        try {
            const versions = await reviewStore.fileVersions(repo, file, pr.baseRefOid, pr.headRefOid);
            if (!versions.unavailable) code = sliceLines(side === 'LEFT' ? versions.base : versions.head, startLine, line);
        } catch {
            // The prompt has the diff. The agent can read the file itself.
        }
    }
    // The user can cancel the question before the agent starts.
    if (!isRunning()) return;
    const prompt = askPrompt({ pr, repo, path, side, startLine, endLine: line, code, patch: file?.patch, question: question.question });
    try {
        const result = await window.shipwarden.ask.run({ id, repo, headRefOid: pr.headRefOid, prompt });
        // A question that the user removed does not come back.
        if (!isRunning()) return;
        const answeredAt = Date.now();
        update(repo, pr.number, list => answerQuestion(list, id, result, pr.headRefOid, answeredAt));
        const saved = toSaved(question, repo, pr.number, result, pr.headRefOid, answeredAt);
        window.shipwarden.ask.saveAnswer(saved).catch(err => onError(`The answer was not saved. ${errorText(err)}`));
        reportAgentAnswer({ id, agent: result.agent, answer: result.answer, path, place });
    } catch (err) {
        if (!isRunning()) return;
        const error = errorText(err);
        update(repo, pr.number, list => failQuestion(list, id, error));
        reportAgentAnswer({ id, error, path, place });
    }
}
