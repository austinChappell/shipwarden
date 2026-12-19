import { execFile, spawn } from 'child_process';
import { closeSync, mkdirSync, openSync } from 'fs';
import { dirname } from 'path';

/** The result of a short command. `code` is -1 when the command does not exist. */
export interface CommandResult {
    code: number;
    stdout: string;
}

/** Runs a short command and returns its exit code and output. */
export type RunCommand = (command: string, args: string[]) => Promise<CommandResult>;

export const runCommand: RunCommand = (command, args) =>
    new Promise(resolve => {
        execFile(command, args, { timeout: 5000 }, (error, stdout) => {
            const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
            resolve({ code, stdout: String(stdout) });
        });
    });

/** The states of `systemctl --user is-system-running` that mean the user manager runs. */
const USER_MANAGER_STATES = new Set(['running', 'degraded', 'starting', 'initializing']);

/**
 * Returns true when the daemon can run as a transient systemd user unit (`docs/ssh-hosts-design.md`, section 6).
 * The user manager must answer, and linger must be on. Without linger, systemd stops the unit when the user logs out.
 */
export async function canUseSystemd(run: RunCommand, user: string): Promise<boolean> {
    // A degraded system gives a code that is not 0. So the check reads the output.
    const state = await run('systemctl', ['--user', 'is-system-running']);
    if (!USER_MANAGER_STATES.has(state.stdout.trim())) {
        return false;
    }
    const linger = await run('loginctl', ['show-user', user, '-p', 'Linger']);
    return linger.code === 0 && linger.stdout.trim() === 'Linger=yes';
}

export interface DaemonCommand {
    /** The Node binary. */
    node: string;
    /** The runtime script. */
    script: string;
    socketPath: string;
    buildId: string;
    logPath: string;
    /** The environment variables that the daemon gets. */
    env: Record<string, string>;
}

/** Returns the arguments of `systemd-run` that start the daemon as a transient user unit. */
export function systemdRunArgs(command: DaemonCommand): string[] {
    return [
        '--user',
        `--unit=shipwarden-runtime-${command.buildId}`,
        '--collect',
        // The terminal processes continue to run when systemd stops the unit.
        '--property=KillMode=process',
        `--property=StandardOutput=append:${command.logPath}`,
        `--property=StandardError=append:${command.logPath}`,
        ...Object.entries(command.env).map(([key, value]) => `--setenv=${key}=${value}`),
        command.node,
        command.script,
        'daemon',
        command.socketPath
    ];
}

/** The environment variables that the daemon gets from the bridge. Each other variable comes from the app for each session. */
const DAEMON_ENV_KEYS = ['PATH', 'LANG', 'SHIPWARDEN_WORKTREES_DIR'];

/** Returns the environment variables of the bridge that the daemon gets. */
export function daemonEnv(env: NodeJS.ProcessEnv): Record<string, string> {
    const result: Record<string, string> = {};
    for (const key of DAEMON_ENV_KEYS) {
        const value = env[key];
        if (value) {
            result[key] = value;
        }
    }
    return result;
}

/**
 * The variables of the login that a systemd user unit also gets from the user manager.
 * The detached daemon gets only these variables of the bridge, plus `command.env`. It does not get `SSH_AUTH_SOCK` or
 * other variables of one SSH session. Else each later app on the host uses the agent of the first SSH session.
 */
const LOGIN_ENV_KEYS = ['HOME', 'USER', 'LOGNAME', 'SHELL'];

/** Returns the environment of the detached daemon. It is the same environment as the environment of the systemd unit. */
export function detachedEnv(env: NodeJS.ProcessEnv, commandEnv: Record<string, string>): Record<string, string> {
    const result: Record<string, string> = {};
    for (const key of LOGIN_ENV_KEYS) {
        const value = env[key];
        if (value) {
            result[key] = value;
        }
    }
    return { ...result, ...commandEnv };
}

/**
 * Starts the daemon in a new session with `nohup`. The daemon is not in the session of the SSH login,
 * so it gets no SIGHUP when the login ends. (`detached` makes Node call setsid.)
 * @throws An `Error` when the process does not start.
 */
export function startDetached(command: DaemonCommand, nohup: boolean): Promise<void> {
    const log = openSync(command.logPath, 'a', 0o600);
    const args = [command.script, 'daemon', command.socketPath];
    const env = detachedEnv(process.env, command.env);
    return new Promise((resolve, reject) => {
        const child = nohup
            ? spawn('nohup', [command.node, ...args], { detached: true, stdio: ['ignore', log, log], env })
            : spawn(command.node, args, { detached: true, stdio: ['ignore', log, log], env });
        child.once('spawn', () => {
            closeSync(log);
            child.unref();
            resolve();
        });
        child.once('error', error => {
            closeSync(log);
            reject(error);
        });
    });
}

export interface LaunchDaemonOptions {
    command: DaemonCommand;
    user: string;
    run?: RunCommand;
    /** Starts the process when systemd cannot. Tests can give another function. */
    detached?: (command: DaemonCommand, nohup: boolean) => Promise<void>;
    /** Makes the folder of the log file. Tests can give another function. */
    makeLogFolder?: (folder: string) => void;
    log?(message: string): void;
}

/**
 * Starts the daemon. It tries a transient systemd user unit first. When systemd cannot start it, it starts the daemon
 * with setsid and nohup. Returns the way that it used.
 * @throws An `Error` when no way starts the daemon.
 */
export async function launchDaemon(options: LaunchDaemonOptions): Promise<'systemd' | 'setsid'> {
    const run = options.run ?? runCommand;
    const log = options.log ?? (() => undefined);
    // Both ways need the folder. systemd cannot open the log file in a folder that does not exist. Then the unit
    // stops before Node starts, but systemd-run gives code 0.
    (options.makeLogFolder ?? (folder => mkdirSync(folder, { recursive: true })))(dirname(options.command.logPath));
    if (await canUseSystemd(run, options.user)) {
        const result = await run('systemd-run', systemdRunArgs(options.command));
        if (result.code === 0) {
            return 'systemd';
        }
        log(`systemd-run failed with code ${result.code}. The bridge uses setsid and nohup.`);
    }
    const nohup = (await run('sh', ['-c', 'command -v nohup'])).code === 0;
    await (options.detached ?? startDetached)(options.command, nohup);
    return 'setsid';
}
