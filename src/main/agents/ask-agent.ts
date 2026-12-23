import { spawn } from 'child_process';
import { afterMarker, stripTerminalCodes } from '@shared/ask-agent';
import { pluralize } from '@shared/format';

/** The marker before the agent output. The startup files of an interactive shell can write text before it. */
const MARKER = '__SHIPWARDEN_ANSWER__';
/** The most output that the runner keeps. */
export const MAX_ASK_OUTPUT = 2 * 1024 * 1024;
/** The end of the errors that a failure message shows. */
const MAX_ERROR = 2000;
export const DEFAULT_ASK_TIMEOUT_MS = 10 * 60_000;

/** Returns the shell script that writes the marker and then runs the print-mode command. */
export function askScript(command: string): string {
    return `printf '%s' '${MARKER}'; exec ${command}`;
}

/** Returns the message of a question that did not get an answer in time. */
export function askTimeoutMessage(timeoutMs: number): string {
    return `The agent did not answer in ${pluralize(Math.max(1, Math.round(timeoutMs / 60_000)), 'minute')}.`;
}

/**
 * Returns the answer of a finished print-mode run: the output after the marker, without terminal codes.
 * @throws An `Error` with the end of the errors when the exit code is not 0 or the answer is empty.
 */
export function askAnswer(code: number | null, stdout: string, stderr: string): string {
    const answer = stripTerminalCodes(afterMarker(stdout, MARKER)).trim();
    const errors = stripTerminalCodes(stderr).trim();
    if (code !== 0) {
        const detail = errors || answer;
        throw new Error(`The agent stopped with exit code ${code}.${detail ? `\n${detail.slice(-MAX_ERROR)}` : ''}`);
    }
    if (!answer) throw new Error(`The agent gave no answer.${errors ? `\n${errors.slice(-MAX_ERROR)}` : ''}`);
    return answer;
}

export interface AskRun {
    /** The print-mode command, from `printCommand`. */
    command: string;
    prompt: string;
    cwd: string;
    env: Record<string, string>;
    timeoutMs?: number;
    shell?: string;
}

/**
 * Runs agents in print mode for the "Ask agent" box. Each run has an ID, so the user can cancel it.
 * The command runs in an interactive login shell, the same as an agent terminal, so the PATH, the aliases and
 * NODE_EXTRA_CA_CERTS of the user's shell apply.
 */
export class AskAgentRunner {
    private readonly running = new Map<string, () => void>();

    /** Runs the command and returns its output. Rejects when the command fails, times out or is cancelled. */
    run(id: string, options: AskRun): Promise<string> {
        this.cancel(id);
        const shell = options.shell ?? (process.env.SHELL || '/bin/zsh');
        const script = askScript(options.command);
        const timeoutMs = options.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
        return new Promise((resolve, reject) => {
            let stdout = '';
            let stderr = '';
            let stopped: 'timeout' | 'cancel' | undefined;
            const child = spawn(shell, ['-l', '-i', '-c', script], {
                cwd: options.cwd,
                env: { ...process.env, ...options.env },
                stdio: ['pipe', 'pipe', 'pipe']
            });
            const stop = (reason: 'timeout' | 'cancel') => {
                stopped = reason;
                child.kill('SIGTERM');
            };
            const cancel = () => stop('cancel');
            this.running.set(id, cancel);
            const timer = setTimeout(() => stop('timeout'), timeoutMs);
            child.stdout.on('data', (data: Buffer) => {
                stdout = (stdout + data.toString()).slice(0, MAX_ASK_OUTPUT);
            });
            child.stderr.on('data', (data: Buffer) => {
                stderr = (stderr + data.toString()).slice(-MAX_ERROR);
            });
            // The agent can exit before it reads all of the prompt. The close event then reports the failure.
            child.stdin.on('error', () => undefined);
            child.stdin.end(options.prompt);
            const finish = () => {
                clearTimeout(timer);
                if (this.running.get(id) === cancel) this.running.delete(id);
            };
            child.on('error', error => {
                finish();
                reject(error);
            });
            child.on('close', code => {
                finish();
                if (stopped === 'cancel') return reject(new Error('The question was cancelled.'));
                if (stopped === 'timeout') return reject(new Error(askTimeoutMessage(timeoutMs)));
                try {
                    resolve(askAnswer(code, stdout, stderr));
                } catch (error) {
                    reject(error);
                }
            });
        });
    }

    /** Stops a run. Does nothing when the run is not active. */
    cancel(id: string): void {
        this.running.get(id)?.();
    }

    /** Stops all runs, for example when the app quits. */
    cancelAll(): void {
        [...this.running.values()].forEach(cancel => cancel());
    }
}
