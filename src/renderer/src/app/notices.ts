import type { NotificationTarget } from '@shared/api';
import type { NotificationEvent } from '@shared/notifications';
import type { TerminalSession } from '@shared/terminal';
import type { AgentAnswerNews } from '../agent-answers';

/** The content of a macOS notification, before the settings filter it. */
export interface Notice {
    event: NotificationEvent;
    title: string;
    body: string;
    target?: NotificationTarget;
}

/**
 * Returns the notification for an agent that needs input or that finished its turn.
 * The name is the task key of the worktree, else its branch, else the title of the session.
 */
export function agentNotice(
    session: Pick<TerminalSession, 'id' | 'title' | 'worktreePath'>,
    names: { taskKey?: string; branch?: string },
    state: 'waiting' | 'done',
    message?: string
): Notice {
    const name = (session.worktreePath && names.taskKey) || names.branch || session.title;
    return {
        event: state === 'waiting' ? 'agentWaiting' : 'agentDone',
        title: state === 'waiting' ? `${name} needs your input` : `${name} is done`,
        body: message ? message.slice(0, 180) : state === 'waiting' ? 'The agent is waiting for you.' : 'The agent finished its turn.',
        target: session.worktreePath ? { view: 'worktree', worktreePath: session.worktreePath, sessionId: session.id } : undefined
    };
}

/** Returns the notification for a saved script that ended. `branch` is the branch of its worktree. */
export function scriptNotice(session: Pick<TerminalSession, 'id' | 'title' | 'worktreePath'>, branch: string | undefined, exitCode: number): Notice {
    return {
        event: 'scriptDone',
        title: exitCode === 0 ? `${session.title} finished` : `${session.title} failed`,
        body: [exitCode === 0 ? '' : `Exit code ${exitCode}`, branch ?? ''].filter(Boolean).join(' · '),
        target: session.worktreePath ? { view: 'worktree', worktreePath: session.worktreePath, sessionId: session.id } : undefined
    };
}

/** Returns the notification for an agent that answered a chat or a question, or that failed. */
export function answerNotice({ id, agent, answer, error, path, title, place }: AgentAnswerNews): Notice {
    const file = path?.split('/').pop();
    const about = title ? ` about "${title}"` : file ? ` about ${file}` : '';
    return {
        event: 'agentAnswer',
        title: error === undefined ? `${agent ?? 'The agent'} answered${about}` : `The agent did not answer${about}`,
        body: (error ?? answer ?? '').trim().slice(0, 180),
        target: place && { view: 'answer', id }
    };
}

/** The counts of new Dashboard items in one refresh. */
export interface DashboardCounts {
    reviewRequests: number;
    myPullRequests: number;
    comments: number;
    /** The number of new pipeline runs that wait for the approval of the user. */
    approvals?: number;
    /** The title of the first new pipeline run or pull request, when there is one. */
    firstTitle?: string;
}

/** Returns the notification for new Dashboard items. Returns undefined when no item is new. */
export function dashboardNotice(counts: DashboardCounts): Notice | undefined {
    const { reviewRequests, myPullRequests, comments, approvals } = counts;
    const parts = [
        approvals ? `${approvals} pipeline run${approvals === 1 ? '' : 's'} to approve` : '',
        reviewRequests ? `${reviewRequests} pull request${reviewRequests === 1 ? '' : 's'} to review` : '',
        myPullRequests ? `${myPullRequests} of your pull requests need${myPullRequests === 1 ? 's' : ''} you` : '',
        comments ? `${comments} new comment${comments === 1 ? '' : 's'}` : ''
    ].filter(Boolean);
    if (parts.length === 0) return undefined;
    return {
        event: 'dashboard',
        title: `Dashboard: ${parts.join(', ')}`,
        body: counts.firstTitle ?? 'Open the Dashboard to see them.',
        target: { view: 'dashboard' }
    };
}

/** Returns the notification for a pull request whose CI checks finished. */
export function ciNotice(branch: string, passed: boolean, number: number, repoName: string, worktreePath: string | undefined): Notice {
    return {
        event: 'ciFinished',
        title: `CI ${passed ? 'passed' : 'failed'}: ${branch}`,
        body: `Pull request #${number} in ${repoName}`,
        target: worktreePath ? { view: 'worktree', worktreePath } : undefined
    };
}
