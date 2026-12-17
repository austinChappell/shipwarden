import type { DiffSide, PullRequest, PullRequestFile, RepoRef } from '@shared/github';
import type { ItemChatSubject } from '@shared/item-chat';

/** The place of a chat or a question, so a click on its notification can show it. */
export type AnswerPlace =
    /** The "Files changed" tab of a pull request in the Review view. */
    | { kind: 'review'; repo: RepoRef; number: number; path?: string; line?: number; side?: DiffSide }
    /** A diff tab of a worktree. */
    | { kind: 'diff'; worktree: string; pr: PullRequest; file: PullRequestFile; line?: number }
    /** A file in the editor of a worktree. */
    | { kind: 'file'; worktree: string; path: string; line: number }
    /** The chat of a plan or a PR group. */
    | { kind: 'item'; subject: ItemChatSubject };

/** The end of an agent run for a chat or a question. A run that the user stops gives no news. */
export interface AgentAnswerNews {
    /** The ID of the chat or the question. The element that shows it has this ID (see `answerMarker`). */
    id: string;
    /** The name of the agent. Undefined when the run failed. */
    agent?: string;
    /** The answer in Markdown. Undefined when the run failed. */
    answer?: string;
    /** The error of a run that failed. */
    error?: string;
    path?: string;
    /** The title of the plan or the name of the PR group, when the chat is about one. */
    title?: string;
    place?: AnswerPlace;
}

const listeners = new Set<(news: AgentAnswerNews) => void>();
/** The place of each answer of this app session, for a click on its notification. */
const places = new Map<string, AnswerPlace>();

/** Calls the listener when an agent answers a chat or a question, or when its run fails. */
export function onAgentAnswer(listener: (news: AgentAnswerNews) => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** Tells the listeners that an agent run ended. */
export function reportAgentAnswer(news: AgentAnswerNews): void {
    if (news.place) places.set(news.id, news.place);
    for (const listener of listeners) listener(news);
}

/** Returns the place of an answer. */
export function answerPlace(id: string): AnswerPlace | undefined {
    return places.get(id);
}

/** The attribute that marks the element of a chat or a question. `isAnswerOnScreen` finds the element with it. */
export function answerMarker(id: string): { 'data-agent-answer': string } {
    return { 'data-agent-answer': id };
}

/** True when a part of the chat or the question is in the visible part of the window. */
export function isAnswerOnScreen(id: string): boolean {
    return [...document.querySelectorAll<HTMLElement>('[data-agent-answer]')].some(element => {
        if (element.dataset.agentAnswer !== id) return false;
        const box = element.getBoundingClientRect();
        // A hidden element has an empty box.
        if (box.width === 0 || box.height === 0) return false;
        let { top, bottom } = box;
        // The element can be outside the visible part of a box that scrolls or clips.
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
            if (getComputedStyle(parent).overflowY === 'visible') continue;
            const clip = parent.getBoundingClientRect();
            top = Math.max(top, clip.top);
            bottom = Math.min(bottom, clip.bottom);
        }
        return Math.min(bottom, window.innerHeight) > Math.max(top, 0);
    });
}
