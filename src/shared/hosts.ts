import { isHostId } from './workspace-path';

/** The CPU architectures of the Linux hosts that the runtime supports. */
export type HostArchitecture = 'x64' | 'arm64';

/** The settings of one SSH host. */
export interface HostSettings {
    /** True to forward the SSH agent of this Mac to the host. It is off by default. */
    agentForwarding: boolean;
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

export const DEFAULT_HOST_SETTINGS: HostSettings = { agentForwarding: false };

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
        settings: { agentForwarding: settings.agentForwarding === true }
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

/** One result of the preflight check. An error stops the install. A warning does not. */
export interface PreflightProblem {
    level: 'error' | 'warning';
    code: 'not-linux' | 'architecture' | 'musl' | 'old-glibc' | 'unknown-libc' | 'no-git' | 'no-curl' | 'kill-user-processes' | 'no-agents';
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
