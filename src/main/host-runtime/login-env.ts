import { execFile } from 'child_process';
import { userInfo } from 'os';
import { extractMarkedPath } from '../shell-env';

/** The variables of the login shell that move the data folders of the agents. */
export const AGENT_ROOT_ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME'] as const;

/** The longest time of the login shell. A slow profile must not stop the start of the daemon. */
const LOGIN_SHELL_TIMEOUT_MS = 3000;

/** Runs a shell with arguments and returns its output. Returns an empty string when the shell fails. */
export type RunShell = (shell: string, args: string[], timeoutMs: number) => Promise<string>;

const runShell: RunShell = (shell, args, timeoutMs) =>
    new Promise(resolve => {
        const child = execFile(shell, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (_error, stdout) => resolve(String(stdout ?? '')));
        // The shell must not wait for input.
        child.stdin?.end();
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
export async function readLoginAgentEnv(
    shell: string | undefined = loginShellOfUser(),
    run: RunShell = runShell
): Promise<NodeJS.ProcessEnv> {
    if (!shell) return {};
    // "-i" also reads the interactive profile (for example ~/.bashrc), where many users export the variables.
    const output = await run(shell, ['-l', '-i', '-c', loginEnvScript(AGENT_ROOT_ENV_KEYS)], LOGIN_SHELL_TIMEOUT_MS);
    return parseLoginEnv(output, AGENT_ROOT_ENV_KEYS);
}

function loginShellOfUser(): string | undefined {
    try {
        return userInfo().shell || process.env.SHELL || undefined;
    } catch {
        return process.env.SHELL || undefined;
    }
}
