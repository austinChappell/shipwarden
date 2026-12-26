import { checkLine, checkLogLine, logPrompt, logTailPrompt } from '@shared/agent-text';
import type { CheckRun, RepoTarget } from '@shared/github';
import { isRemoteWorkspacePath } from '@shared/workspace-path';

const api = window.shipwarden;

/**
 * Rejects when the "origin" remote of a target on an SSH host is not the saved repository. A process on the host can set the
 * remote to a private repository that the token of this Mac can read, and the prompt would send its data to the host. An
 * agent on this Mac, and a repository that the user selected in the Review view, need no check.
 */
async function checkTarget(target: RepoTarget, agentOnHost: boolean): Promise<void> {
    if (agentOnHost && typeof target === 'string' && isRemoteWorkspacePath(target)) await api.github.checkHostRepo(target);
}

/**
 * Returns the line of one failed check for the prompt of all failed checks. A GitHub Actions job gets its log. An agent
 * on this Mac gets the path of the saved log. An agent on an SSH host cannot read that file, so it gets the end of the
 * log in the prompt. It rejects when `checkTarget` rejects.
 */
export async function failedCheckLine(target: RepoTarget, check: CheckRun, agentOnHost: boolean): Promise<string> {
    await checkTarget(target, agentOnHost);
    if (!check.isActions) return checkLine(check);
    if (agentOnHost) return checkLogLine(check, await api.github.jobLog(target, check.id));
    return checkLine(check, await api.github.saveJobLog(target, check.id));
}

/** Returns the prompt for the log of one failed GitHub Actions job. See `failedCheckLine`. */
export async function failedJobPrompt(target: RepoTarget, check: CheckRun, agentOnHost: boolean): Promise<string> {
    await checkTarget(target, agentOnHost);
    if (agentOnHost) return logTailPrompt(check.name, await api.github.jobLog(target, check.id));
    return logPrompt(check.name, await api.github.saveJobLog(target, check.id));
}
