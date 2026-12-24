import type { CheckRun } from './github';

/**
 * Text of agent dialogs that wait for a decision of the user, for example Claude Code's folder trust question.
 * The patterns have no spaces, because ShipWarden removes the whitespace from the screen text before the test.
 * ShipWarden must not answer these dialogs. A pasted prompt and Enter would select the default answer.
 */
const AGENT_DIALOG_PATTERN = /trustthisfolder|Entertoconfirm|Doyouwanttoproceed/i;

/**
 * True when the screen text of an agent shows a dialog that waits for the user.
 * ghostty-web 0.4 can return the text without its spaces. Thus the test removes all whitespace first.
 */
export function showsAgentDialog(screen: string): boolean {
    return AGENT_DIALOG_PATTERN.test(screen.replace(/\s+/g, ''));
}

/** The number of equal characters around a dialog text that show that the text is a part of the prompt. */
const PROMPT_CONTEXT_CHARS = 8;

/** Keeps only the letters and the digits. An agent can draw a border and line breaks in the prompt. */
const lettersOf = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * The same test as `showsAgentDialog`, for a screen after the paste of `prompt`. The prompt can contain the text of a
 * dialog, for example "Enter to confirm". Such a text on the screen is not a dialog when the text around it is also from
 * the prompt. When the prompt has almost no other text, the function cannot know the difference, and it returns true.
 */
export function showsAgentDialogAfterPaste(screen: string, prompt: string): boolean {
    if (!showsAgentDialog(screen)) return false;
    const shown = lettersOf(screen);
    const sent = lettersOf(prompt);
    const matchesOf = (text: string) => [...text.matchAll(new RegExp(AGENT_DIALOG_PATTERN, 'gi'))].map(match => ({ start: match.index, text: match[0] }));
    const inPrompt = matchesOf(sent);
    return !matchesOf(shown).every(match =>
        inPrompt.some(other => {
            if (other.text !== match.text) return false;
            const [shownEnd, sentEnd] = [match.start + match.text.length, other.start + match.text.length];
            let before = 0;
            while (before < Math.min(match.start, other.start) && shown[match.start - before - 1] === sent[other.start - before - 1]) before++;
            let after = 0;
            while (sentEnd + after < sent.length && shown[shownEnd + after] === sent[sentEnd + after]) after++;
            // The screen can show only a part of a long prompt, so the equal text does not always go to its start and its end.
            const startsInPrompt = before === other.start || before >= PROMPT_CONTEXT_CHARS;
            const endsInPrompt = sentEnd + after === sent.length || after >= PROMPT_CONTEXT_CHARS;
            return startsInPrompt && endsInPrompt && before + after >= PROMPT_CONTEXT_CHARS;
        })
    );
}

/**
 * Returns the number of image marks (for example "[Image #1]") on the screen of Claude Code. Claude Code adds a mark to
 * its prompt for each image that it reads from the clipboard. The screen text can lack its spaces, so the test removes
 * all whitespace first.
 */
export function countImageMarks(screen: string): number {
    return screen.replace(/\s+/g, '').match(/\[Image#\d+\]/gi)?.length ?? 0;
}

/** All control characters (C0, DEL, and C1), but not the new line and the tab. */
const CONTROL_CHARACTERS = /[^\P{Cc}\n\t]/gu;

/**
 * Returns the prompt as a bracketed paste. Then new lines in the prompt do not submit it early.
 * The prompt can have text that the user did not write, for example a CI log. An end mark (`ESC[201~`) in it would end the
 * paste, and the agent would get the remaining text as typed input. So the function removes the control characters.
 */
export function bracketedPaste(prompt: string): string {
    return `\x1b[200~${prompt.replace(/\r\n?/g, '\n').replace(CONTROL_CHARACTERS, '')}\x1b[201~`;
}

/** Returns the prompt that sends the log of one failed CI job to an agent. */
export function logPrompt(checkName: string, logPath: string): string {
    return `The CI job "${checkName}" failed on this branch. The full log is in ${logPath}. Find the cause of the failure and fix it.`;
}

/**
 * Returns the line of one failed check in the prompt for all failed checks.
 * `logPath` is the path of the saved log of a GitHub Actions job. Other checks give their link.
 */
export function checkLine(check: Pick<CheckRun, 'name' | 'url'>, logPath?: string): string {
    if (logPath !== undefined) {
        return `- "${check.name}": the full log is in ${logPath}`;
    }
    return `- "${check.name}"${check.url ? `: the details are at ${check.url}` : ''}`;
}

/** The most characters of the end of a log in a prompt to an agent on an SSH host. */
export const MAX_PROMPT_LOG_CHARS = 8_000;

/**
 * Returns the end of a log: at most `max` characters, from the start of a line. `truncated` is true when the log is
 * longer.
 */
export function logTail(log: string, max: number): { tail: string; truncated: boolean } {
    if (log.length <= max) return { tail: log, truncated: false };
    const end = log.slice(-max);
    const lineStart = end.indexOf('\n');
    return { tail: lineStart >= 0 ? end.slice(lineStart + 1) : end, truncated: true };
}

/** Returns the end of a log in a code block, for a prompt. An agent on an SSH host cannot read a log file of this Mac. */
function logBlock(log: string): string {
    const { tail, truncated } = logTail(log.trimEnd(), MAX_PROMPT_LOG_CHARS);
    return `${truncated ? `The last ${MAX_PROMPT_LOG_CHARS} characters of the log:` : 'The log:'}\n~~~~\n${tail}\n~~~~`;
}

/** Returns the prompt that sends the end of the log of one failed CI job to an agent on an SSH host. */
export function logTailPrompt(checkName: string, log: string): string {
    return `The CI job "${checkName}" failed on this branch. Find the cause of the failure and fix it.\n${logBlock(log)}`;
}

/** Returns the line of one failed check with the end of its log, for an agent on an SSH host. See `checkLine`. */
export function checkLogLine(check: Pick<CheckRun, 'name'>, log: string): string {
    return `- "${check.name}". ${logBlock(log)}`;
}

/** Returns the prompt that sends all failed checks of a pull request to an agent. Each line comes from `checkLine`. */
export function checksPrompt(lines: readonly string[]): string {
    return [
        `${lines.length === 1 ? 'A CI check' : `${lines.length} CI checks`} failed on the pull request of this branch:`,
        ...lines,
        'Find the cause of each failure and fix it. Run the tests, and then commit the fix.'
    ].join('\n');
}

/** Returns the name of the repository folder: the last part of its path. */
export function repoFolderName(repoPath: string): string {
    return repoPath.split('/').filter(Boolean).pop() ?? repoPath;
}
