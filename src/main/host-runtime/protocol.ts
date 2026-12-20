import { createHash } from 'crypto';
import { posix } from 'path';
import type { HostWorktrees } from '../hosts/workspace-host';
import type { ShellIntegration } from '../agents/shell-integration';
import type { PtyHostHello } from '../pty-host/protocol';

/**
 * The version of the protocol between the app and the runtime on an SSH host (`docs/ssh-hosts-design.md`, section 4).
 * Change it when a change breaks old runtimes or old apps. Each version has its own socket.
 */
export const REMOTE_PROTOCOL = 1;

/** The number of hex characters of a runtime build ID. A short ID keeps the socket path below the limit. */
export const RUNTIME_BUILD_ID_LENGTH = 16;

/** The prefix of the methods of the worktree group. */
export const WORKTREE_METHOD_PREFIX = 'worktrees/';

/**
 * All public methods of `GitWorktreeService`. The type makes the list complete: a new public method of the class
 * gives a type error here until the list has it.
 */
const WORKTREE_METHOD_SET: Record<keyof HostWorktrees, true> = {
    list: true,
    withDates: true,
    create: true,
    branches: true,
    remove: true,
    deleteBranch: true,
    branchDetails: true,
    checkoutBranch: true,
    pullBranch: true,
    deleteBranches: true,
    deleteRemoteBranch: true,
    uncommittedChanges: true,
    ignoredMatches: true,
    previewCopy: true,
    copyIgnored: true
};

/**
 * The allow list of the worktree methods that the runtime runs. The app and the runtime use the same list.
 * The runtime does not run a method that is not in this list.
 */
export const WORKTREE_METHODS = Object.keys(WORKTREE_METHOD_SET) as readonly (keyof HostWorktrees)[];

/** Returns the protocol name of a worktree method, for example `worktrees/list`. */
export function worktreeMethod(name: keyof HostWorktrees): string {
    return `${WORKTREE_METHOD_PREFIX}${name}`;
}

/** The `hello` answer of the runtime. It has the fields of the PTY host and more. */
export interface RuntimeHello extends PtyHostHello {
    /** The system and the CPU of the host, for example `linux-x64`. */
    platform: string;
    /** The home folder of the user on the host. */
    home: string;
    /** The hook settings files and the shell integration on the host, for the environment of new sessions. */
    shellIntegration: ShellIntegration;
}

/** The params of the `hello` request to the runtime. */
export interface RuntimeHelloParams {
    /** The content of the token file on the host. */
    token: string;
}

/** The folders and files of the runtime in the home folder of the host. All paths are POSIX paths. */
export interface RuntimePaths {
    /** `~/.shipwarden/host` */
    root: string;
    /** The sockets, when their paths are not too long. Mode 0700. */
    run: string;
    /** The hook settings files and the shell integration. */
    agents: string;
    logs: string;
    /** The file with the token that each app sends in `hello`. Mode 0600. */
    token: string;
}

/** Returns the folders and files of the runtime for a home folder. */
export function runtimePaths(home: string): RuntimePaths {
    const root = posix.join(home, '.shipwarden', 'host');
    return {
        root,
        run: posix.join(root, 'run'),
        agents: posix.join(root, 'agents'),
        logs: posix.join(root, 'logs'),
        token: posix.join(root, 'token')
    };
}

/** Returns the file name of the daemon socket of a build. */
export function runtimeSocketName(buildId: string): string {
    return `runtime-v${REMOTE_PROTOCOL}-${buildId}.sock`;
}

/** Returns the log file of the daemon of a build. */
export function runtimeLogPath(home: string, buildId: string): string {
    return posix.join(runtimePaths(home).logs, `runtime-${buildId}.log`);
}

/**
 * The variable with the key of an agent link. The app sets it to the ID of the host entry: on the command of
 * `swr connect`, and in the environment of each new session. The daemon removes it from the environment of the session.
 */
export const AGENT_KEY_ENV = 'SHIPWARDEN_AGENT_KEY';

/**
 * Returns the stable link to the SSH agent of one host entry of the app (`key`). It is in the folder of the daemon
 * socket, and its name is shorter than the socket name, so its path is not too long. At each connect, the bridge of the
 * entry points the link to its `SSH_AUTH_SOCK`. Each session that the entry starts gets the link as `SSH_AUTH_SOCK`.
 * So a session can use the forwarded agent also after the SSH session that started the daemon ends. Two entries, or
 * two Macs, with the same login on the host have two links. So the agent setting of one entry does not change the
 * sessions of the other entry.
 */
export function agentSocketLink(socketPath: string, key: string): string {
    const hash = createHash('sha256').update(key).digest('hex').slice(0, 12);
    return posix.join(posix.dirname(socketPath), `ssh-agent-${hash}.sock`);
}

/**
 * The longest socket path in bytes that the system accepts, without the last 0 byte.
 * Linux has 108 bytes for the path, macOS has 104 bytes.
 */
export function maxSocketPathBytes(platform: NodeJS.Platform = process.platform): number {
    return platform === 'linux' ? 107 : 103;
}

/**
 * Returns the folder of the runtime sockets. It is `~/.shipwarden/host/run` when the longest socket path in it is short
 * enough. Else it is `/tmp/sw-<uid>-<hash>`. The runtime does not use `$XDG_RUNTIME_DIR`, because systemd removes it
 * when the last session of the user ends without linger.
 */
export function runtimeSocketFolder(home: string, uid: number, maxBytes = maxSocketPathBytes()): string {
    const run = runtimePaths(home).run;
    const longest = posix.join(run, runtimeSocketName('0'.repeat(RUNTIME_BUILD_ID_LENGTH)));
    if (Buffer.byteLength(longest) <= maxBytes) {
        return run;
    }
    return `/tmp/sw-${uid}-${createHash('sha256').update(run).digest('hex').slice(0, 8)}`;
}

/** Returns the daemon socket of a build. */
export function runtimeSocketPath(home: string, uid: number, buildId: string, maxBytes?: number): string {
    return posix.join(runtimeSocketFolder(home, uid, maxBytes), runtimeSocketName(buildId));
}
