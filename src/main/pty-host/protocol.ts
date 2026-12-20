import { createHash } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AgentUpdate } from '@shared/agents';
import type { CreateTerminalOptions } from '@shared/terminal';

/**
 * The version of the protocol between the app and the PTY host.
 * Change it when a change breaks old hosts or old apps. Each version has its own socket,
 * so an old host keeps its sessions and a new app starts a new host.
 */
export const PTY_HOST_PROTOCOL = 1;

/** Returns the socket path of the PTY host in a folder. Hosts before the per-build sockets use this path. */
export function ptyHostSocketPath(folder: string): string {
    return join(folder, `pty-host-v${PTY_HOST_PROTOCOL}.sock`);
}

/**
 * The last argument of the host script when launchd starts it. The process then starts the host as a detached process
 * and exits. See host-launch.ts.
 */
export const PTY_HOST_DETACH_ARG = '--detach';

/** The prefix of the file name of a per-build socket. */
export const BUILD_SOCKET_PREFIX = `pty-host-v${PTY_HOST_PROTOCOL}-`;

/**
 * Returns the socket path of the agent hook server of a PTY host. The name has the same length as the host socket name,
 * so the path also stays below the limit of macOS. The ".hook" ending keeps the file out of the list of host sockets.
 */
export function hookSocketPath(hostSocketPath: string): string {
    return hostSocketPath.endsWith('.sock') ? `${hostSocketPath.slice(0, -'.sock'.length)}.hook` : `${hostSocketPath}.hook`;
}

/** macOS accepts a socket path of at most 104 bytes. A longer path gets a folder in the temporary folder. */
const MAX_SOCKET_PATH_BYTES = 100;

/**
 * Returns the folder of the per-build sockets of an app data folder.
 * When a socket path in the app data folder is too long, the folder is in the temporary folder, with a hash of the app data folder.
 */
export function ptyHostSocketFolder(folder: string): string {
    const longest = join(folder, `${BUILD_SOCKET_PREFIX}${'0'.repeat(16)}.sock`);
    if (Buffer.byteLength(longest) <= MAX_SOCKET_PATH_BYTES) {
        return folder;
    }
    // A short name, so that the socket path in the temporary folder of macOS (about 50 bytes) stays below the limit.
    return join(tmpdir(), `sw-${createHash('sha256').update(folder).digest('hex').slice(0, 8)}`);
}

/**
 * Returns the socket path of the PTY host of one build. Each build has its own socket, so a new build can start
 * its host while a host of an older build still runs its sessions.
 */
export function buildSocketPath(socketFolder: string, buildId: string): string {
    return join(socketFolder, `${BUILD_SOCKET_PREFIX}${buildId}.sock`);
}

export interface PtyHostHello {
    protocol: number;
    /**
     * Identifies the code of the host. A host of another build is outdated: it keeps its running sessions, but it gets
     * no new sessions. When it has no running sessions, the app stops it.
     */
    buildId: string;
    pid: number;
    /** The number of sessions with a running process. */
    liveSessions: number;
    /**
     * The number of apps that are connected to the host, with the app that sends the `hello`. An app that waits for its
     * `hello` also counts. A host of an older build does not send it.
     */
    apps?: number;
}

/**
 * The params of `shutdown`. Without params, the host always stops. With a condition, the host stops only when the
 * condition is true at the time of the call, so a session or an app that comes after a `list` is safe.
 */
export interface PtyHostShutdownParams {
    /** Stop only when no other app is connected. */
    onlyIfAlone?: boolean;
    /** Stop only when no session has a running process. */
    onlyIfNoSessions?: boolean;
}

/** The answer of `shutdown`. A host of an older build gives no answer, and it always stops. */
export interface PtyHostShutdownResult {
    stopped: boolean;
    /** Why the host did not stop. */
    reason?: string;
}

export interface PtyHostCreateParams {
    options: CreateTerminalOptions;
    /** The environment of the new process. The app sends it, because the host does not have the login shell PATH of the app. */
    env: Record<string, string>;
}

/** Requests and notifications from the app to the host. */
export const HostMethods = {
    hello: 'hello',
    create: 'create',
    list: 'list',
    replay: 'replay',
    kill: 'kill',
    killWorktree: 'killWorktree',
    shutdown: 'shutdown',
    write: 'write',
    resize: 'resize'
} as const;

/** Notifications from the host to each connected app. */
export const HostEvents = {
    data: 'data',
    exit: 'exit',
    agentState: 'agentState',
    commandEnd: 'commandEnd'
} as const;

export interface DataEvent {
    id: string;
    data: string;
    seq: number;
}

export interface ExitEvent {
    id: string;
    exitCode: number;
}

/** The command of a session ended, but its shell continues. */
export interface CommandEndEvent {
    id: string;
    exitCode: number;
}

export interface AgentStateEvent extends AgentUpdate {
    id: string;
}
