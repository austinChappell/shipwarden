import { basename } from 'path';

/** The number of the private OSC sequence that marks the end of a command. A terminal ignores an unknown OSC number. */
const END_OSC = 7717;

/** The longest exit code and the end character after the prefix of the mark. */
const MAX_MARK_END = 8;

/** Ctrl+C: the control character, and the key codes of the kitty keyboard protocol (some programs turn it on). */
const CTRL_C = /\x03|\x1b\[99;5(?::1)?u/;

/**
 * The exit codes of a process that SIGHUP, SIGINT, SIGKILL, or SIGTERM stopped. The Processes panel and a closed tab
 * use these signals, so the user stopped the command.
 */
const STOPPED_CODES = new Set([129, 130, 137, 143]);

/**
 * Returns the shell code that prints the mark with the exit code of the command before it. The code starts on a new
 * line, so a comment at the end of the command does not hide it.
 */
export function commandEndCode(id: string, shell: string): string {
    const status = basename(shell) === 'fish' ? '$status' : '$?';
    return `\nprintf '\\033]${END_OSC};${id};%s\\007' "${status}"\n`;
}

/**
 * Finds the end of a command in a terminal tab that keeps a shell after the command. It calls `onEnd` one time at most.
 * A command that runs until the user stops it, for example a dev server, does not call `onEnd` when the user stops it.
 * When such a command fails without the user, it calls `onEnd` with the exit code.
 */
export class CommandEndWatcher {
    private readonly prefix: string;
    /** The end of the output before, because the mark can be in two chunks. */
    private tail = '';
    private finished = false;
    private interrupted = false;

    constructor(
        id: string,
        private readonly onEnd: (exitCode: number) => void
    ) {
        this.prefix = `\x1b]${END_OSC};${id};`;
    }

    /** Reads the output of the terminal. */
    output(data: string): void {
        if (this.finished) return;
        const text = this.tail + data;
        const start = text.indexOf(this.prefix);
        if (start >= 0) {
            const from = start + this.prefix.length;
            const end = text.indexOf('\x07', from);
            if (end >= 0) {
                this.end(Number(text.slice(from, end)) || 0);
                return;
            }
        }
        this.tail = text.slice(-(this.prefix.length + MAX_MARK_END));
    }

    /** Reads the input of the terminal. Ctrl+C means that the user stops the command. */
    input(data: string): void {
        if (CTRL_C.test(data)) this.interrupted = true;
    }

    /** The shell ended before the mark, for example after `exit 1` or `set -e` in the command. */
    exit(exitCode: number): void {
        this.end(exitCode);
    }

    /** The user closed the tab. */
    cancel(): void {
        this.finished = true;
        this.tail = '';
    }

    private end(exitCode: number): void {
        if (this.finished) return;
        this.cancel();
        if (!this.interrupted && !STOPPED_CODES.has(exitCode)) this.onEnd(exitCode);
    }
}
