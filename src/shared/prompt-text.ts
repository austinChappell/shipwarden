import { unwrapPastedContent } from './pasted-content';

/** The tags of the messages that Claude Code adds for itself, not for the user. */
const HIDDEN_TAGS = /^<(local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|bash-stdout|bash-stderr|user-memory-input)>/;

/**
 * Returns the text of a user prompt as the user wrote it, or undefined for a message that the user did not write.
 * - A slash command shows as the command and its arguments, for example "/review 12".
 * - A shell command (bash mode) shows with its "!" mark, for example "! git status".
 */
export function promptText(raw: string): string | undefined {
    const text = unwrapPastedContent(raw).trim();
    if (!text || HIDDEN_TAGS.test(text)) return undefined;
    const command = /<command-name>([\s\S]*?)<\/command-name>/.exec(text);
    if (command) {
        const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
        const name = command[1].trim();
        return args ? `${name} ${args}` : name;
    }
    if (text.startsWith('<command-message>')) return undefined;
    const shell = /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(text);
    if (shell) {
        const input = shell[1].trim();
        return input ? `! ${input}` : undefined;
    }
    return text;
}
