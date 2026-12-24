import { spawn } from 'child_process';
import { posix } from 'path';
import { loginShellSshAuthSock } from '../shell-env';
import { SSH_BINARY, shellQuote, sshArgs, sshEnv, type SshTarget } from './ssh-args';
import { runSshCommand, type SshCommandOptions, type SshCommandResult } from './ssh-command';
import { parseSshError } from './ssh-errors';
import { AGENT_KEY_ENV } from '../host-runtime/protocol';

/** The largest part of the `ssh` error output that the app keeps. */
const MAX_STDERR_BYTES = 64 * 1024;

/** A byte stream to the runtime daemon of a host: the stdin and the stdout of `ssh host swr connect`. */
export interface HostChannel {
    /** The bytes to the daemon. */
    input: NodeJS.WritableStream;
    /** The bytes from the daemon. */
    output: NodeJS.ReadableStream;
    /** Resolves when the channel closes. The value tells the reason for the user. */
    closed: Promise<string>;
    /** Stops the channel. The daemon and its sessions continue to run. */
    close(): void;
}

/** Opens the channels and the short commands of one host. Tests give a fake. */
export interface HostTransport {
    /**
     * Opens a new channel to the daemon. The daemon starts when no daemon runs.
     * The open can install the runtime first. When `signal` aborts during the install, the function starts no `ssh`.
     * @throws An `Error` when `ssh` cannot connect, when the runtime is not installed, or when `signal` aborts.
     */
    open(signal?: AbortSignal): Promise<HostChannel>;
    /**
     * Opens a channel to the daemon of an older build on its socket. It runs the `swr` of that build, which is in the
     * folder next to the folder of the current build. The install keeps that folder while the daemon runs.
     * @throws An `Error` when the build ID is not valid or `ssh` cannot start.
     */
    openBuild?(buildId: string, socketPath: string): Promise<HostChannel>;
    /**
     * Reads the token that each app sends in `hello`.
     * @throws An `Error` when `ssh` fails or the token file is empty.
     */
    token(): Promise<string>;
    /**
     * Runs one short command on a second `ssh` process on the same ControlMaster. Large data goes this way, so it does
     * not stop the terminal output of the channel.
     */
    run(command: string, options?: Pick<SshCommandOptions, 'input' | 'timeoutMs' | 'maxOutputBytes' | 'signal'>): Promise<SshCommandResult>;
}

export interface SshTransportOptions extends Pick<SshCommandOptions, 'binary' | 'env'> {
    /**
     * Returns the folder of the runtime build on the host, for example `~/.shipwarden/host/runtime/<build ID>`.
     * The function can install the runtime first.
     */
    runtimeFolder(): Promise<string>;
    /**
     * The ID of the host entry. `swr connect` gets it as `SHIPWARDEN_AGENT_KEY`, so it changes only the SSH agent link
     * of this entry (`agentSocketLink`). Without the key, `swr connect` changes no link.
     */
    agentKey?: string;
}

/**
 * Returns the transport of a host over the system `ssh` (`docs/ssh-hosts-design.md`, section 5). The channel, the
 * token command, and the bulk commands all use the ControlMaster of the target. So the host asks for a second factor
 * only one time.
 */
export function sshTransport(target: SshTarget, options: SshTransportOptions): HostTransport {
    const ssh: Pick<SshCommandOptions, 'binary' | 'env'> = {
        ...(options.binary ? { binary: options.binary } : {}),
        ...(options.env ? { env: options.env } : {})
    };
    return {
        async open(signal) {
            const folder = await options.runtimeFolder();
            signal?.throwIfAborted();
            const swr = `${shellQuote(`${folder}/bin/swr`)} connect`;
            // `env` works in each login shell, also in a shell without the `NAME=value command` form.
            const command = options.agentKey ? `env ${AGENT_KEY_ENV}=${shellQuote(options.agentKey)} ${swr}` : swr;
            return openSshChannel(target, command, ssh);
        },
        async openBuild(buildId, socketPath) {
            if (!/^[0-9a-f]+$/.test(buildId)) throw new Error(`The build ID "${buildId}" is not valid.`);
            const swr = posix.join(posix.dirname(await options.runtimeFolder()), buildId, 'bin', 'swr');
            return openSshChannel(target, `${shellQuote(swr)} connect ${shellQuote(socketPath)}`, ssh);
        },
        async token() {
            const result = await runSshCommand(target, 'cat ~/.shipwarden/host/token', { ...ssh, timeoutMs: 20_000 });
            if (result.error) throw new Error(result.error.message);
            const token = result.stdout.trim();
            if (result.code !== 0 || !token) {
                throw new Error(`ShipWarden cannot read the runtime token on "${target.alias}". Install the runtime again.`);
            }
            return token;
        },
        run: (command, runOptions = {}) => runSshCommand(target, command, { ...ssh, ...runOptions })
    };
}

/**
 * Starts `ssh` with a long command and returns its streams as a channel. The channel closes when `ssh` exits.
 * The function does not wait for the connection: the first request on the channel shows if it works.
 */
export function openSshChannel(target: SshTarget, command: string, options: Pick<SshCommandOptions, 'binary' | 'env'> = {}): HostChannel {
    const env = options.env ?? sshEnv(process.env, loginShellSshAuthSock());
    const child = spawn(options.binary ?? SSH_BINARY, sshArgs(target, command), { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString('utf8');
    });
    // A write after the exit of ssh is not an error of the app. The close event tells the reason.
    child.stdin.on('error', () => undefined);
    const closed = new Promise<string>(resolve => {
        let done = false;
        const finish = (code: number | null, spawnError?: Error) => {
            if (done) return;
            done = true;
            if (spawnError) {
                resolve(`ShipWarden cannot run ssh: ${spawnError.message}`);
                return;
            }
            const error = parseSshError(target.alias, code, stderr);
            const runtime = /\[runtime\] (.+)/.exec(stderr)?.[1];
            resolve(error?.message ?? runtime ?? `The connection to "${target.alias}" closed (exit code ${code ?? 'none'}).`);
        };
        child.on('error', error => finish(null, error));
        child.on('close', code => finish(code));
    });
    return {
        input: child.stdin,
        output: child.stdout,
        closed,
        close: () => {
            child.stdin.end();
            if (child.exitCode === null) child.kill('SIGTERM');
        }
    };
}
