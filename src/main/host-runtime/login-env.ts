import { spawn } from 'child_process';
import { userInfo } from 'os';
import { extractMarkedPath } from '../shell-env';

/** The variables of the login shell that move the data folders of the agents. */
export const AGENT_ROOT_ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME'] as const;

/** The longest time of the login shell. A slow profile must not stop the start of the daemon. */
const LOGIN_SHELL_TIMEOUT_MS = 3000;

/** The time after the exit of the shell for the rest of its output. */
const EXIT_GRACE_MS = 200;

/** The largest output of the login shell that the function keeps. */
const MAX_OUTPUT_BYTES = 1024 * 1024;

/** Runs a shell with arguments and returns its output. Returns an empty string when the shell fails. */
export type RunShell = (shell: string, args: string[], timeoutMs: number) => Promise<string>;

/**
 * Runs the shell in its own process group. At the end or at the time limit, the function sends SIGKILL to the group
 * and returns the output that it has. An interactive bash ignores SIGTERM, and a child of the shell can keep the output open, so the
 * function does not wait for the end of the shell.
 */
export const runShell: RunShell = (shell, args, timeoutMs) =>
    new Promise(resolve => {
        const chunks: Buffer[] = [];
        let size = 0;
        let done = false;
        const child = spawn(shell, args, { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            // Stop the shell and each child that is still in its group. The shell only reads two variables.
            if (child.pid !== undefined) {
                try {
                    process.kill(-child.pid, 'SIGKILL');
                } catch {
                    // The group has no process now.
                }
            }
            child.stdout?.destroy();
            child.unref();
            resolve(Buffer.concat(chunks).toString('utf8'));
        };
        const timer = setTimeout(finish, timeoutMs);
        child.stdout?.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size <= MAX_OUTPUT_BYTES) chunks.push(chunk);
        });
        // A child of the shell can keep the output open after the shell ends. So the function waits for the end of the
        // output only for a short time after the exit.
        child.on('exit', () => {
            child.stdout?.once('end', finish);
            setTimeout(finish, EXIT_GRACE_MS).unref();
        });
        child.on('error', finish);
    });

/** Returns the marker of one variable in the output of the login shell. */
function markerOf(name: string): string {
    return `__SHIPWARDEN_${name}__`;
}

/** Returns the script that prints each variable between its markers. Profiles can print other text, so the markers find the values. */
export function loginEnvScript(names: readonly string[]): string {
    return names.map(name => `printf '${markerOf(name)}%s${markerOf(name)}' "$${name}"`).join('; ');
}

/** Reads the values of the variables from the output of `loginEnvScript`. An empty value is not in the result. */
export function parseLoginEnv(output: string, names: readonly string[]): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const name of names) {
        const value = extractMarkedPath(output, markerOf(name))?.trim();
        if (value) env[name] = value;
    }
    return env;
}

/**
 * Reads `CLAUDE_CONFIG_DIR` and `CODEX_HOME` from the login shell of the user. The daemon does not get these variables:
 * the bridge and systemd give it only some variables, and often only the shell profile sets them. The agents start in
 * the login shell, so they use these values.
 * Returns an empty environment when the shell fails or does not answer in 3 seconds.
 */
export function readLoginAgentEnv(shell: string | undefined = loginShellOfUser(), run: RunShell = runShell): Promise<NodeJS.ProcessEnv> {
    return readLoginEnv(AGENT_ROOT_ENV_KEYS, shell, run);
}

/** Reads the PATH of the login shell. The language servers need it, for example to find `go` and `cargo`. */
export async function readLoginPath(shell: string | undefined = loginShellOfUser(), run: RunShell = runShell): Promise<string | undefined> {
    return (await readLoginEnv(['PATH'], shell, run)).PATH;
}

async function readLoginEnv(names: readonly string[], shell: string | undefined, run: RunShell): Promise<NodeJS.ProcessEnv> {
    if (!shell) return {};
    // "-i" also reads the interactive profile (for example ~/.bashrc), where many users export the variables.
    const output = await run(shell, ['-l', '-i', '-c', loginEnvScript(names)], LOGIN_SHELL_TIMEOUT_MS);
    return parseLoginEnv(output, names);
}

function loginShellOfUser(): string | undefined {
    try {
        return userInfo().shell || process.env.SHELL || undefined;
    } catch {
        return process.env.SHELL || undefined;
    }
}
