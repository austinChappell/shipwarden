import { createHash } from 'crypto';
import { posix } from 'path';
import type { HostChanges, HostCheckpoints, HostFiles, HostWorktrees } from '../hosts/workspace-host';
import type { HookAgent } from '@shared/agents';
import type { ShellIntegration } from '../agents/shell-integration';
import type { LspServerExit } from '../lsp/lsp-transport';
import type { PtyHostHello } from '../pty-host/protocol';

/**
 * The version of the protocol between the app and the runtime on an SSH host (`docs/ssh-hosts-design.md`, section 4).
 * Change it when a change breaks old runtimes or old apps. Each version has its own socket.
 */
export const REMOTE_PROTOCOL = 2;

/**
 * The oldest protocol with the same terminal methods. The app keeps the sessions of the daemons of older builds from this
 * protocol on. Version 2 added the `git/` and `checkpoints/` groups, and changed no terminal method.
 */
export const MIN_TERMINAL_PROTOCOL = 1;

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
    copyIgnored: true,
    clone: true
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

/** The prefix of the methods of the git changes group. */
export const CHANGES_METHOD_PREFIX = 'git/';

/**
 * All public methods of `GitChangesService`. The type makes the list complete: a new public method of the class gives
 * a type error here until the list has it.
 */
const CHANGES_METHOD_SET: Record<keyof HostChanges, true> = {
    fetch: true,
    status: true,
    rebaseState: true,
    stage: true,
    unstage: true,
    contents: true,
    conflictContents: true,
    takeConflictSide: true,
    resetConflict: true,
    branchDiff: true,
    branchContents: true,
    blame: true,
    fileHistory: true,
    commitFileContents: true,
    commit: true,
    log: true,
    lastMessage: true,
    discard: true,
    pull: true,
    commitDraftInput: true,
    pullRequestDraftInput: true,
    pullRequestTemplate: true,
    worktreeFiles: true,
    defaultBranch: true,
    repoCommand: true,
    rebase: true,
    rebaseCheck: true,
    rebaseContinue: true,
    rebaseSkip: true,
    rebaseAbort: true,
    rebaseConflictInput: true,
    pushWithLease: true,
    push: true
};

/** The allow list of the git changes methods that the runtime runs. The app and the runtime use the same list. */
export const CHANGES_METHODS = Object.keys(CHANGES_METHOD_SET) as readonly (keyof HostChanges)[];

/** Returns the protocol name of a git changes method, for example `git/status`. */
export function changesMethod(name: keyof HostChanges): string {
    return `${CHANGES_METHOD_PREFIX}${name}`;
}

/** The prefix of the methods of the checkpoints group. */
export const CHECKPOINT_METHOD_PREFIX = 'checkpoints/';

/** All functions of `checkpointApi`. The type makes the list complete. */
const CHECKPOINT_METHOD_SET: Record<keyof HostCheckpoints, true> = {
    create: true,
    list: true,
    preview: true,
    rewind: true,
    removeWorktree: true,
    prune: true
};

/** The allow list of the checkpoint methods that the runtime runs. The app and the runtime use the same list. */
export const CHECKPOINT_METHODS = Object.keys(CHECKPOINT_METHOD_SET) as readonly (keyof HostCheckpoints)[];

/** Returns the protocol name of a checkpoint method, for example `checkpoints/list`. */
export function checkpointMethod(name: keyof HostCheckpoints): string {
    return `${CHECKPOINT_METHOD_PREFIX}${name}`;
}

/** The prefix of the methods of the files group (`docs/ssh-hosts-design.md`, section 5). */
export const FILE_METHOD_PREFIX = 'files/';

/**
 * The methods of `FileService` that the runtime runs. The type makes the list complete: a new public method of the
 * class gives a type error here until the list or the exclusions have it. The runtime does not run these methods:
 * - `readExternal`: it reads a file outside the worktree root.
 * - `copyIn`: its sources are files on the Mac.
 * - `watch` and `unwatch`: they are in `FileWatchMethods`, because each app has its own watches.
 */
const FILE_METHOD_SET: Record<Exclude<keyof HostFiles, 'readExternal' | 'copyIn' | 'watch' | 'unwatch'>, true> = {
    listDirectory: true,
    listFiles: true,
    searchContents: true,
    info: true,
    readFile: true,
    readRange: true,
    writeFile: true,
    saveFile: true,
    checkCreate: true,
    checkMove: true,
    createFile: true,
    createFolder: true,
    move: true,
    delete: true
};

/** A file method that the runtime runs. */
export type FileMethodName = keyof typeof FILE_METHOD_SET;

/**
 * The allow list of the file methods that the runtime runs. The app and the runtime use the same list. The first
 * argument of each method is the worktree root: an absolute path on the host. The runtime uses a
 * `confined` `FileService`: it checks the real path of each file, so a call cannot leave the root, also through a
 * symbolic link. The result is a `RemoteResult`. `readRange` sends the bytes as base64.
 */
export const FILE_METHODS = Object.keys(FILE_METHOD_SET) as readonly FileMethodName[];

/** Returns the protocol name of a file method, for example `files/readFile`. */
export function fileMethod(name: FileMethodName): string {
    return `${FILE_METHOD_PREFIX}${name}`;
}

/**
 * The watch methods of the files group. The param is the worktree root on the host. The app then gets a `files/changed`
 * notification for each change in the tree. The watches of an app stop when its connection closes.
 */
export const FileWatchMethods = {
    watch: 'files/watch',
    unwatch: 'files/unwatch'
} as const;

/** The notification of the runtime when files in a watched tree change. The params are `FilesChangedParams`. */
export const FILES_CHANGED = 'files/changed';

/** The params of `files/changed`. */
export interface FilesChangedParams {
    /** The root on the host, as the app gave it to `files/watch`. */
    root: string;
    /** The folders that changed, relative to the root. An empty string is the root. */
    directories: string[];
    /** A problem of the watch that the user can correct, for example the inotify limit. */
    warning?: string;
}

/**
 * The methods of the language server group (`docs/ssh-hosts-design.md`, section 5). They are the allow list: the app and
 * the runtime use the same names. The app never sends a command. It sends a language, and the runtime finds the command in
 * its fixed list of servers (`SERVER_DEFINITIONS`). The servers of an app stop when its connection closes. The methods are
 * new in protocol 2 and change no other method, so the protocol number stays the same.
 */
export const LspMethods = {
    /** The params are a language ID and a worktree root on the host. The result is a `ServerCommand`, or null when the server is not installed. */
    resolve: 'lsp/resolve',
    /** The param is an `LspStartParams`. */
    start: 'lsp/start',
    /** The params are the ID of a server and one JSON-RPC message for it. Large params come as `BulkParams`. */
    send: 'lsp/send',
    /** The param is the ID of a server. */
    stop: 'lsp/stop'
} as const;

/** The notification of the runtime with the output of a language server. The params are `LspMessageParams`. */
export const LSP_MESSAGE = 'lsp/message';

/** The pattern of the ID of a language server. The app makes the ID, so it knows the server before the first message. */
export const LSP_ID_PATTERN = /^[0-9a-f-]{36}$/;

/** The param of `lsp/start`. */
export interface LspStartParams {
    /** A new UUID. */
    id: string;
    languageId: string;
    /** The worktree root on the host. */
    root: string;
}

/**
 * The params of `lsp/message`: one JSON-RPC message of the server, a part of its stderr, or its exit. The exit is the last
 * one. A large message is in a bulk file.
 */
export type LspMessageParams = { id: string } & ({ message: RemoteResult } | { stderr: string } | { exit: LspServerExit });

/**
 * The largest result in bytes of JSON that the daemon sends on the main channel. A larger result (a big diff or the
 * contents of a big file) goes in a bulk file, and the app reads it with a second `ssh` command. So a large result does
 * not stop the terminal output.
 */
export const MAX_INLINE_RESULT_BYTES = 256 * 1024;

/** The largest result in bytes of JSON of one method. The daemon refuses a larger result. */
export const MAX_RESULT_BYTES = 64 * 1024 * 1024;

/** The daemon removes a bulk file that the app did not read in this time. */
export const BULK_FILE_MAX_AGE_MS = 10 * 60 * 1000;

/** The pattern of the ID of a bulk file: 32 hex characters. */
export const BULK_ID_PATTERN = /^[0-9a-f]{32}$/;

/**
 * The result of a method of the `git/`, `checkpoints/`, and `files/` groups, and a message of `lsp/message`:
 * - `{ value }`: the result. A method without a result sends `{}`. So `undefined` and `null` stay different.
 * - `{ bulk }`: the result is in the bulk file `<bulk folder>/<id>.json`, with `bytes` bytes of JSON.
 */
export type RemoteResult = { value?: unknown } | { bulk: { id: string; bytes: number } };

/**
 * The only param of a request whose params are larger than `MAX_INLINE_RESULT_BYTES` of JSON, for example a save of a big
 * file. The app writes the JSON array of the params to the bulk file with a second `ssh` command, and then sends this
 * reference. So a large save does not stop the terminal input and the ping. The groups with a `RemoteResult` accept it.
 */
export interface BulkParams {
    bulk: { id: string; bytes: number };
}

/** Returns the bulk file of an ID on the host. */
export function bulkFilePath(home: string, id: string): string {
    return posix.join(runtimePaths(home).bulk, `${id}.json`);
}

/** The `hello` answer of the runtime. It has the fields of the PTY host and more. */
export interface RuntimeHello extends PtyHostHello {
    /** The system and the CPU of the host, for example `linux-x64`. */
    platform: string;
    /** The home folder of the user on the host. */
    home: string;
    /** The hook settings files and the shell integration on the host, for the environment of new sessions. */
    shellIntegration: ShellIntegration;
    /** The data folders of the agents on the host. The agent files group reads only the files in these folders. */
    agentRoots: AgentFileRoots;
    /**
     * The time of the clock of the host when it answered, in milliseconds since 1970. The app uses it to correct the
     * times of the host, for example the time of an agent state. An older runtime does not send it.
     */
    now?: number;
}

/** The params of the `hello` request to the runtime. */
export interface RuntimeHelloParams {
    /** The content of the token file on the host. */
    token: string;
    /**
     * The stable ID of the app: the install ID of its data folder. The relay sends the MCP messages of a token to the app
     * that issued the token (`docs/ssh-hosts-design.md`, section 7). An older app does not send it.
     */
    appId?: string;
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
    /** The large results of methods, until the app reads them. Mode 0700. */
    bulk: string;
    /** The files that `git/discard` removes. The host has no Trash, so the daemon keeps them here for a few days. */
    trash: string;
    /** The file with the token that each app sends in `hello`. Mode 0600. */
    token: string;
    /** The MCP config files of the agent sessions. They contain the MCP tokens. Mode 0700, and each file has mode 0600. */
    mcp: string;
    /**
     * The folder of the `shipwarden` command of the agent sessions (`docs/ssh-hosts-design.md`, section 7). Each new
     * session gets it at the start of its PATH. It has no other command, so it does not hide a command of the host.
     */
    bin: string;
    /** The language servers that the app uploads. */
    languageServers: string;
}

/** Returns the folders and files of the runtime for a home folder. */
export function runtimePaths(home: string): RuntimePaths {
    const root = posix.join(home, '.shipwarden', 'host');
    return {
        root,
        run: posix.join(root, 'run'),
        agents: posix.join(root, 'agents'),
        logs: posix.join(root, 'logs'),
        bulk: posix.join(root, 'bulk'),
        trash: posix.join(root, 'trash'),
        token: posix.join(root, 'token'),
        mcp: posix.join(root, 'mcp'),
        bin: posix.join(root, 'bin'),
        languageServers: posix.join(root, 'language-servers')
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

/**
 * The requests from the runtime to the app (`docs/ssh-hosts-design.md`, section 7). An agent on the host sends a line to
 * the relay socket of the runtime. The runtime sends the line to the newest connected app as one of these requests, and
 * gives the answer back to the agent. The methods are new in protocol 2 and change no other method, so the protocol
 * number stays the same.
 */
export const RelayMethods = {
    /** A JSON-RPC message of `swr mcp` for the MCP server of the app. The params are `RelayMcpParams`. */
    mcp: 'relay/mcp',
    /** A request of the `shipwarden` command on the host for the CLI server of the app. The params are `RelayCliParams`. */
    cli: 'relay/cli'
} as const;

/** The error of a relay request when no app is connected, or when the link to the app drops during the request. */
export const RELAY_NOT_CONNECTED = 'ShipWarden is not connected to this host. Try again later.';

/** The largest relay line in bytes. A longer line is not a relay request. */
export const MAX_RELAY_LINE_BYTES = 4 * 1024 * 1024;

/**
 * A line of `swr mcp` on the relay socket. A line without `relay: "mcp"` is a request of the `shipwarden` command, in the
 * shape of `CliRequest`. So the CLI code can use the relay socket without change.
 */
export interface RelayMcpLine {
    relay: 'mcp';
    /** The MCP token of the session. The app checks it. */
    token: string;
    /** One JSON-RPC message from the agent. */
    message: unknown;
}

/** The params of `relay/mcp`. */
export interface RelayMcpParams {
    token: string;
    message: unknown;
}

/** The params of `relay/cli`. */
export interface RelayCliParams {
    /**
     * The request line of the `shipwarden` command, as JSON, without the token. The runtime checked the token. The app
     * checks the other fields, and changes `cwd` to the `sw-ssh://` path of the host.
     */
    request: unknown;
}

/**
 * The answer line of the runtime to `swr mcp`. `result` is the JSON-RPC answer of the app, or null for a notification.
 * A request of the `shipwarden` command gets the `CliResponse` of the app as the answer line.
 */
export type RelayMcpAnswer = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

/**
 * Returns the relay socket of a build. It is in the folder of the daemon socket (mode 0700), and its name is shorter
 * than the name of the daemon socket. So its path is not too long.
 */
export function relaySocketPath(daemonSocketPath: string, buildId: string): string {
    return posix.join(posix.dirname(daemonSocketPath), `relay-${buildId}.sock`);
}

/**
 * The methods of the MCP config files of the agent sessions on the host (`docs/ssh-hosts-design.md`, section 7). The
 * app calls `mcp/writeConfig` before it starts an agent, and `mcp/removeConfig` when the agent exits. The methods are new
 * in protocol 2 and change no other method, so the protocol number stays the same.
 */
export const McpConfigMethods = {
    /** The params are `RuntimeMcpConfigParams`. The result is a `RuntimeMcpConfig`. */
    write: 'mcp/writeConfig',
    /** The param is the `configFile` of a `RuntimeMcpConfig`. */
    remove: 'mcp/removeConfig'
} as const;

/** The params of `mcp/writeConfig`. */
export interface RuntimeMcpConfigParams {
    /** The agent of the session. Claude Code and Gemini CLI get a config file. Codex and opencode get no file. */
    agent: HookAgent;
    /** The MCP token of the session. */
    token: string;
}

/** The result of `mcp/writeConfig`. */
export interface RuntimeMcpConfig {
    /** The full path of `swr` on the host. The agent starts `swr mcp`. */
    command: string;
    /** The config file of the session on the host, with mode 0600. Undefined when the agent gets no file. */
    configFile?: string;
}

/** The pattern of the name of an MCP config file on the host: 32 hex characters and `.json`. */
export const MCP_CONFIG_FILE_PATTERN = /^[0-9a-f]{32}\.json$/;

/**
 * The methods of the agent files group (`docs/ssh-hosts-design.md`, section 8). The transcript readers of the app read
 * the files of the agents on the host with them: the chat, the token counter, the search index, and the pinned and the
 * recent sessions. The runtime reads only the files in the data folders of the agents (`AgentFileRoots`). The
 * `files/` group reads the files of the worktrees. The methods are new in protocol 2 and change no other method, so
 * the protocol number stays the same.
 */
export const AgentFileMethods = {
    /** The param is a file or a folder. The result is an `AgentFileStat`, or null when the path does not exist. */
    stat: 'agentFiles/stat',
    /**
     * The params are a file, the first byte, and the number of bytes. The result is a `RemoteResult` with the bytes as
     * base64. A read after the end of the file gives fewer bytes.
     */
    readRange: 'agentFiles/readRange',
    /** The param is a folder. The result is a `RemoteResult` with an `AgentFileEntry` array. A missing folder gives []. */
    list: 'agentFiles/list',
    /**
     * The params are the source file and the target file. The runtime makes the folder of the target and copies the file
     * atomically. Session resume uses it.
     */
    copy: 'agentFiles/copy',
    /** The param is a transcript file. The app then gets an `agentFiles/changed` notification at each change of the file. */
    watch: 'agentFiles/watch',
    /** The param is a transcript file. It stops one `watch` of the app. */
    unwatch: 'agentFiles/unwatch'
} as const;

/** The notification of the runtime when a watched transcript changes. The params are `AgentFileChangedParams`. */
export const AGENT_FILE_CHANGED = 'agentFiles/changed';

/** The params of `agentFiles/changed`. */
export interface AgentFileChangedParams {
    /** The path of the file on the host, as the app gave it to `agentFiles/watch`. */
    file: string;
}

/** The size, the time, and the type of a file or a folder in an agent data folder. */
export interface AgentFileStat {
    size: number;
    mtimeMs: number;
    isFile: boolean;
    isDirectory: boolean;
}

/** One item of a folder in an agent data folder. */
export interface AgentFileEntry extends AgentFileStat {
    name: string;
}

/** The data folders of the agents on a machine. The agent files group reads only the files in these folders. */
export interface AgentFileRoots {
    /** `~/.claude`, and `CLAUDE_CONFIG_DIR` when it is set. */
    claude: string[];
    /** `CODEX_HOME` when it is set, else `~/.codex`. */
    codex: string[];
}
