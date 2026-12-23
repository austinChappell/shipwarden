import { agentProgramOf } from './agent-programs';
import { isHostId } from './workspace-path';

/** The CPU architectures of the Linux hosts that the runtime supports. */
export type HostArchitecture = 'x64' | 'arm64';

/** The settings of one SSH host. */
export interface HostSettings {
    /** True to forward the SSH agent of this Mac to the host. It is off by default. */
    agentForwarding: boolean;
    /**
     * True to let the host use the operations of the app: the `shipwarden` command on the host, and the MCP app tools of
     * the agents on the host (`plan_*`, `task_*`, `agent_*`, and the others of `OPS`), also `list_worktrees` with "all".
     * The reads ask nothing, so the host can then read the data of all projects. It is on for a new host, and off for a
     * host from an earlier version.
     */
    appTools: boolean;
}

/** The label of `HostSettings.appTools` in Settings › Hosts. */
export const APP_TOOLS_LABEL = 'App tools';

/** The error of a request of a host when `HostSettings.appTools` is off. It tells the agent what to do. */
export function appToolsOffText(hostName: string): string {
    return `The app tools and the shipwarden command are off for the host "${hostName}". Ask the user to turn on "${APP_TOOLS_LABEL}" for this host in Settings › Hosts of ShipWarden.`;
}

/** One SSH host in `<app data>/hosts.json` (`docs/ssh-hosts-design.md`, section 8). */
export interface HostConfig {
    /** The ID in `sw-ssh://<id>/<path>`. It does not change when the user changes the alias. */
    id: string;
    /** The SSH alias or the `user@host` text that `ssh` connects to. */
    alias: string;
    /** The name that the app shows. */
    displayName: string;
    /** The architecture of the host. It is empty until the app checks the host. */
    architecture?: HostArchitecture;
    settings: HostSettings;
}

/**
 * The state of the connection to a host (`docs/ssh-hosts-design.md`, section 5):
 * - connecting: the first connection is not ready yet.
 * - connected: the app can use the terminals and the worktrees of the host.
 * - reconnecting: the link dropped, and the app tries again.
 * - offline: the app cannot connect after a few tries, or the app stopped the connection. The app tries again each
 *   30 seconds, after the Mac wakes, and when the network changes.
 */
export type HostConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'offline';

export const HOST_CONNECTION_STATE_LABELS: Record<HostConnectionState, string> = {
    connecting: 'Connecting',
    connected: 'Connected',
    reconnecting: 'Reconnecting',
    offline: 'Offline'
};

export const DEFAULT_HOST_SETTINGS: HostSettings = { agentForwarding: false, appTools: true };

/** Returns a valid host from a value of the file, or undefined when the value is not a valid host. */
export function normalizeHostConfig(value: unknown): HostConfig | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const item = value as Record<string, unknown>;
    if (typeof item.id !== 'string' || !isHostId(item.id)) return undefined;
    if (typeof item.alias !== 'string' || !item.alias.trim()) return undefined;
    const settings = item.settings && typeof item.settings === 'object' ? (item.settings as Record<string, unknown>) : {};
    return {
        id: item.id,
        alias: item.alias.trim(),
        displayName: typeof item.displayName === 'string' && item.displayName.trim() ? item.displayName.trim() : item.alias.trim(),
        ...(item.architecture === 'x64' || item.architecture === 'arm64' ? { architecture: item.architecture } : {}),
        // A host from an earlier version has no value. Its command stays off until the user turns it on.
        settings: { agentForwarding: settings.agentForwarding === true, appTools: settings.appTools === true }
    };
}

/** The agents that the preflight check looks for on a host. */
export const PREFLIGHT_AGENTS = ['claude', 'codex', 'gemini', 'opencode'] as const;

export type PreflightAgent = (typeof PREFLIGHT_AGENTS)[number];

/** The C library of a Linux host. */
export interface HostLibc {
    kind: 'glibc' | 'musl' | 'unknown';
    /** The version, for example "2.35". It is empty when the check cannot read it. */
    version?: string;
}

/** The facts that the preflight check reads on a host (`docs/ssh-hosts-design.md`, sections 6 and 9). */
export interface HostFacts {
    /** The kernel name of `uname -s`, for example "Linux". */
    os: string;
    /** The machine of `uname -m`, for example "x86_64". */
    machine: string;
    /** The architecture of the runtime package, or undefined when no package supports the machine. */
    architecture?: HostArchitecture;
    libc: HostLibc;
    /** The git version, for example "2.34.1". It is empty when git is not installed. */
    gitVersion?: string;
    curl: boolean;
    /** The logind setting KillUserProcesses. It is undefined when the check cannot read it. */
    killUserProcesses?: boolean;
    /** True when linger is on for the user. It is undefined when the host has no logind. */
    linger?: boolean;
    /** The SSH user on the host. */
    user: string;
    /** The home folder of the SSH user on the host. */
    home: string;
    /** The agents on the PATH of the host. */
    agents: PreflightAgent[];
}

/** One result of the preflight check. */
export interface PreflightProblem {
    /** An error stops the install. A warning or a note does not. A note only tells the user about a better setup. */
    level: 'error' | 'warning' | 'note';
    code: 'not-linux' | 'architecture' | 'musl' | 'old-glibc' | 'unknown-libc' | 'no-git' | 'no-curl' | 'kill-user-processes' | 'linger-off' | 'no-agents';
    message: string;
    /** A command that the user can run on the host to correct the problem. */
    command?: string;
}

export interface HostPreflight {
    facts: HostFacts;
    problems: PreflightProblem[];
    /** True when the check found no error. */
    ok: boolean;
}

/** The command that keeps the processes of the user alive after the last logout (`docs/ssh-hosts-design.md`, section 6). */
export const ENABLE_LINGER_COMMAND = 'loginctl enable-linger';

/**
 * The result of the last check of a host in Settings › Hosts:
 * - unchecked: the app did not check the host yet.
 * - checking: the check is running.
 * - done: SSH connected, and `preflight` has the result.
 * - failed: SSH cannot connect. `connectInTerminal` is true when the user can correct it in a terminal.
 */
export type HostCheck =
    | { state: 'unchecked' }
    | { state: 'checking' }
    | { state: 'done'; preflight: HostPreflight; checkedAt: number }
    | { state: 'failed'; error: string; connectInTerminal: boolean; checkedAt: number };

/** One host of Settings › Hosts: the config, the state of the connection, and the last check. */
export interface HostStatus {
    config: HostConfig;
    connection: HostConnectionState;
    /** Why the last connection failed or dropped. */
    connectionError?: string;
    /**
     * True when the user can correct `connectionError` in a terminal: accept the host key, or type a password or a code.
     * This can occur after a good check, for example when the SSH master stopped while the Mac was asleep.
     */
    connectionNeedsTerminal?: boolean;
    check: HostCheck;
    /**
     * The local terminal session of "Connect in terminal", while the user logs in. It is empty when no login is open.
     * The app removes it when the SSH master is ready or when the session ends.
     */
    loginSessionId?: string;
}

const SSH_ALIAS = /^[A-Za-z0-9._@:%[\]-]+$/;

/**
 * True when the text can be an SSH host: an alias of `~/.ssh/config`, `user@host`, or `user@host:port`. It does not start
 * with "-", and it has no space and no shell character. `sshDestination` also checks the port.
 */
export function isSshAlias(value: string): boolean {
    const text = value.trim();
    return text !== '' && !text.startsWith('-') && SSH_ALIAS.test(text);
}

/** The input of "Add host" in Settings › Hosts. */
export interface HostAddInput {
    /** An alias of `~/.ssh/config`, `user@host`, or `user@host:port`. */
    alias: string;
}

/**
 * Returns a new host ID for an alias: the alias in lowercase with only letters, digits, "-", and "_". When another host
 * has the ID, the function adds "-2", "-3", and so on. The result is never "local".
 */
export function hostIdFor(alias: string, existing: Iterable<string>): string {
    const taken = new Set(existing);
    const base =
        alias
            .trim()
            .toLowerCase()
            .replace(/^[^@]*@/, '')
            .replace(/[^a-z0-9_-]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 40) || 'host';
    const start = base === 'local' ? 'local-host' : base;
    if (!taken.has(start)) return start;
    for (let n = 2; ; n++) {
        const candidate = `${start}-${n}`;
        if (!taken.has(candidate)) return candidate;
    }
}

/** Returns the text of the check of a host for a status chip: "Ready", "Checking", and so on. */
export function hostCheckLabel(check: HostCheck): string {
    if (check.state === 'unchecked') return 'Not checked';
    if (check.state === 'checking') return 'Checking';
    if (check.state === 'failed') return 'Cannot connect';
    return check.preflight.ok ? 'Ready' : 'Not supported';
}

/**
 * Returns the error text when the agent of a command is not on the host, or undefined when it can start.
 * A command of an unknown program can start: the check knows only claude, codex, gemini, and opencode.
 * Without a check result, the agent can start too.
 */
export function missingAgentError(command: string | undefined, host: { name: string; agents?: readonly string[] }): string | undefined {
    const program = command ? agentProgramOf(command) : undefined;
    if (!program || !host.agents || host.agents.includes(program)) return undefined;
    const found = host.agents.length ? host.agents.join(', ') : 'none';
    return `The agent "${program}" is not installed on the host "${host.name}". The agents on the host are: ${found}. Install the agent on the host, or select one of these agents.`;
}

/**
 * Returns the agents that can start on a host: the agents with a program that the last preflight check found, and the
 * agents with a program that the check does not know. Without a check result (`found` is undefined), all agents.
 */
export function agentsOnHost<T extends { command: string }>(agents: readonly T[], found: readonly string[] | undefined): T[] {
    return agents.filter(agent => !missingAgentError(agent.command, { name: '', agents: found }));
}
