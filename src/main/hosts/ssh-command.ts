import { spawn } from 'child_process';
import { loginShellSshAuthSock } from '../shell-env';
import { SSH_BINARY, sshArgs, sshControlArgs, sshEnv, type SshTarget } from './ssh-args';
import { parseSshError, type SshError } from './ssh-errors';

export interface SshCommandResult {
    /** The exit code of the command on the host. It is null when the app stopped `ssh` after the timeout. */
    code: number | null;
    stdout: string;
    stderr: string;
    /** The `ssh` error, or undefined when `ssh` connected. */
    error?: SshError;
    /** True when the signal of the options stopped `ssh`. The result then has no error and no exit code. */
    cancelled?: boolean;
}

export interface SshCommandOptions {
    /** The text or the bytes that the command reads on stdin. */
    input?: string | Buffer;
    /** The milliseconds before the app stops `ssh`. The default is 30 seconds. */
    timeoutMs?: number;
    /** The `ssh` binary. Only the tests change it. */
    binary?: string;
    /** The environment of `ssh`. The default is the environment of the app with SSH_AUTH_SOCK of the login shell. */
    env?: NodeJS.ProcessEnv;
    /** The largest output in bytes that the result keeps, for stdout and for stderr. The default is 1 MiB. */
    maxOutputBytes?: number;
    /** Stops `ssh` when it aborts. */
    signal?: AbortSignal;
}

/** The largest output that the app keeps of one short command, when the options do not give a limit. */
const MAX_OUTPUT_BYTES = 1024 * 1024;

/** Keeps the bytes of a stream up to a limit. It decodes the text only at the end, so a character that two chunks share stays correct. */
function outputBuffer(limit: number): { add(chunk: Buffer): void; text(): string } {
    const chunks: Buffer[] = [];
    let size = 0;
    return {
        add(chunk) {
            if (size >= limit) return;
            const part = chunk.length > limit - size ? chunk.subarray(0, limit - size) : chunk;
            chunks.push(part);
            size += part.length;
        },
        text: () => Buffer.concat(chunks).toString('utf8')
    };
}

/**
 * Runs one short command on a host through the ControlMaster, and returns its output (`docs/ssh-hosts-design.md`,
 * section 5). The function does not throw for an `ssh` error. The `error` field of the result tells it.
 */
export function runSshCommand(target: SshTarget, command: string, options: SshCommandOptions = {}): Promise<SshCommandResult> {
    const args = sshArgs(target, command);
    const env = options.env ?? sshEnv(process.env, loginShellSshAuthSock());
    return new Promise(resolve => {
        const child = spawn(options.binary ?? SSH_BINARY, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
        const limit = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
        const out = outputBuffer(limit);
        const err = outputBuffer(limit);
        let timedOut = false;
        let cancelled = false;
        const cancel = () => {
            cancelled = true;
            child.kill('SIGTERM');
        };
        child.stdout.on('data', (chunk: Buffer) => out.add(chunk));
        child.stderr.on('data', (chunk: Buffer) => err.add(chunk));
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGTERM');
        }, options.timeoutMs ?? 30_000);
        let done = false;
        const finish = (code: number | null, spawnError?: Error) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', cancel);
            const stdout = out.text();
            const stderr = err.text();
            if (cancelled && !spawnError) {
                resolve({ code: null, stdout, stderr, cancelled: true });
                return;
            }
            let error = parseSshError(target.alias, code, stderr);
            if (spawnError) {
                error = { kind: 'other', message: `ShipWarden cannot run ssh: ${spawnError.message}`, detail: spawnError.message, connectInTerminal: false };
            } else if (timedOut) {
                error = {
                    kind: 'timeout',
                    message: `The command on "${target.alias}" did not finish in time. Make sure that the host is on and that this Mac can reach it.`,
                    detail: stderr.trim().split('\n').at(-1) ?? '',
                    connectInTerminal: false
                };
            }
            resolve({ code: timedOut ? null : code, stdout, stderr, ...(error ? { error } : {}) });
        };
        child.on('error', spawnError => finish(null, spawnError));
        child.on('close', code => finish(code));
        if (options.signal?.aborted) cancel();
        else options.signal?.addEventListener('abort', cancel, { once: true });
        // A command that does not read stdin can close it first. The error event of stdin is not a failure of ssh.
        child.stdin.on('error', () => {});
        child.stdin.end(options.input ?? '');
    });
}

/**
 * Runs `ssh -O check` or `ssh -O exit` for the master of a host. Returns true when `ssh` exits with 0: the master runs
 * ("check"), or the master stopped ("exit"). The function does not throw.
 */
export function runSshControl(target: SshTarget, operation: 'check' | 'exit', options: Pick<SshCommandOptions, 'binary' | 'env'> = {}): Promise<boolean> {
    return new Promise(resolve => {
        let args: string[];
        try {
            args = sshControlArgs(target, operation);
        } catch {
            resolve(false);
            return;
        }
        const child = spawn(options.binary ?? SSH_BINARY, args, { env: options.env ?? sshEnv(process.env, loginShellSshAuthSock()), stdio: 'ignore' });
        const timer = setTimeout(() => child.kill('SIGTERM'), 10_000);
        child.on('error', () => {
            clearTimeout(timer);
            resolve(false);
        });
        child.on('close', code => {
            clearTimeout(timer);
            resolve(code === 0);
        });
    });
}
