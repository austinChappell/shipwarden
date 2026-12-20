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
}

/** The largest output that the app keeps of one short command. */
const MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * Runs one short command on a host through the ControlMaster, and returns its output (`docs/ssh-hosts-design.md`,
 * section 5). The function does not throw for an `ssh` error. The `error` field of the result tells it.
 */
export function runSshCommand(target: SshTarget, command: string, options: SshCommandOptions = {}): Promise<SshCommandResult> {
    const args = sshArgs(target, command);
    const env = options.env ?? sshEnv(process.env, loginShellSshAuthSock());
    return new Promise(resolve => {
        const child = spawn(options.binary ?? SSH_BINARY, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const append = (current: string, chunk: Buffer): string => (current.length < MAX_OUTPUT_BYTES ? current + chunk.toString('utf8') : current);
        child.stdout.on('data', (chunk: Buffer) => {
            stdout = append(stdout, chunk);
        });
        child.stderr.on('data', (chunk: Buffer) => {
            stderr = append(stderr, chunk);
        });
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGTERM');
        }, options.timeoutMs ?? 30_000);
        let done = false;
        const finish = (code: number | null, spawnError?: Error) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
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
