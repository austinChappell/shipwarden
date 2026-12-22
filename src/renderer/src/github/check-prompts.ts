import { checkLine, checkLogLine, logPrompt, logTailPrompt } from '@shared/agent-text';
import type { CheckRun, RepoTarget } from '@shared/github';

const api = window.shipwarden;

/**
 * Returns the line of one failed check for the prompt of all failed checks. A GitHub Actions job gets its log. An agent
 * on this Mac gets the path of the saved log. An agent on an SSH host cannot read that file, so it gets the end of the
 * log in the prompt.
 */
export async function failedCheckLine(target: RepoTarget, check: CheckRun, agentOnHost: boolean): Promise<string> {
    if (!check.isActions) return checkLine(check);
    if (agentOnHost) return checkLogLine(check, await api.github.jobLog(target, check.id));
    return checkLine(check, await api.github.saveJobLog(target, check.id));
}

/** Returns the prompt for the log of one failed GitHub Actions job. See `failedCheckLine`. */
export async function failedJobPrompt(target: RepoTarget, check: CheckRun, agentOnHost: boolean): Promise<string> {
    if (agentOnHost) return logTailPrompt(check.name, await api.github.jobLog(target, check.id));
    return logPrompt(check.name, await api.github.saveJobLog(target, check.id));
}
