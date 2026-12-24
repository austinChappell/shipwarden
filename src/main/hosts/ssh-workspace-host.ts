import { randomBytes, randomUUID } from 'crypto';
import { posix } from 'path';
import {
    createMessageConnection,
    ParameterStructures,
    StreamMessageReader,
    StreamMessageWriter,
    type CancellationToken,
    type MessageConnection
} from 'vscode-jsonrpc/node';
import type { HookAgent } from '@shared/agents';
import { HOST_CONNECTION_STATE_LABELS, type HostConnectionState } from '@shared/hosts';
import type { Checkpoint, CheckpointMeta } from '@shared/checkpoints';
import type { CliResponse } from '@shared/cli';
import type { CliRelayHost } from '../cli/cli-server';
import type { CreateTerminalOptions, TerminalReplay, TerminalSession } from '@shared/terminal';
import type { WorktreeFiles } from '@shared/worktree-overlap';
import type { FilesChangedEvent } from '@shared/files';
import type { Worktree } from '@shared/worktrees';
import { LOCAL_HOST, parseWorkspacePath, REMOTE_NOT_AVAILABLE, workspacePath } from '@shared/workspace-path';
import {
    AGENT_FILE_CHANGED,
    AGENT_KEY_ENV,
    AgentFileMethods,
    BULK_ID_PATTERN,
    bulkFilePath,
    CHANGES_METHODS,
    changesMethod,
    CHECKPOINT_METHODS,
    checkpointMethod,
    FILE_METHODS,
    fileMethod,
    FILES_CHANGED,
    FileWatchMethods,
    LSP_MESSAGE,
    MAX_RESULT_BYTES,
    MAX_INLINE_RESULT_BYTES,
    maxSocketPathBytes,
    McpConfigMethods,
    RelayMethods,
    runtimePaths,
    runtimeSocketFolder,
    WORKTREE_METHODS,
    worktreeMethod,
    type AgentFileChangedParams,
    type AgentFileEntry,
    type AgentFileStat,
    type BulkParams,
    type FilesChangedParams,
    type LspMessageParams,
    type RelayCliParams,
    type RelayMcpParams,
    type RuntimeHello,
    type RuntimeMcpConfig
} from '../host-runtime/protocol';
import { HostMethods } from '../pty-host/protocol';
import type { ServerInstallTarget } from '../lsp/server-install';
import { PtyHostClient } from '../pty-host/pty-host-client';
import type { PtyHostHelloParams } from '../pty-host/pty-host-server';
import type { TerminalEvents } from '../terminal/terminal-manager';
import { listSocketsScript, OutdatedDaemon, parseSockets } from './outdated-daemon';
import { shellQuote } from './ssh-args';
import { serverUploadCommand } from './server-upload';
import type { HostChannel, HostTransport } from './ssh-channel';
import { SshLspTransport } from './ssh-lsp-transport';
import type { TerminalRouter } from './terminal-router';
import type { HostAgentFiles } from '../agents/agent-files';
import { askAnswer, askScript, askTimeoutMessage, MAX_ASK_OUTPUT } from '../agents/ask-agent';
import type { HostAsk, HostChanges, HostCheckpoints, HostFiles, HostTerminals, HostWorktrees, WorkspaceHost } from './workspace-host';

/** The time between two `hello` pings on a connected link. */
export const PING_INTERVAL_MS = 30_000;
/** A ping without an answer in this time means that the link is down. */
export const PING_TIMEOUT_MS = 10_000;
/** The waits before the first retries. After them, the host is offline, and the app tries each `STEADY_RETRY_MS`. */
export const RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000, 8000, 16_000];
export const STEADY_RETRY_MS = 30_000;
/** The time for the `hello` and the `list` of a new channel. */
const ATTACH_TIMEOUT_MS = 30_000;
/** The most events of unknown sessions that the host holds while a create or a connect is in progress. */
const MAX_EARLY_EVENTS = 2000;
/**
 * The time for a `list` on a connected link. After it, the list gives the last known sessions. So a stalled link does
 * not stop the callers that also need the local sessions.
 */
export const LIST_TIMEOUT_MS = 3000;
/** A large upload on a VPN can be slow. */
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;
/** The time to read one large result on the second `ssh` command. */
const BULK_TIMEOUT_MS = 2 * 60 * 1000;

export interface HostTiming {
    pingIntervalMs: number;
    pingTimeoutMs: number;
    retryDelaysMs: readonly number[];
    steadyRetryMs: number;
    attachTimeoutMs: number;
    listTimeoutMs: number;
}

const DEFAULT_TIMING: HostTiming = {
    pingIntervalMs: PING_INTERVAL_MS,
    pingTimeoutMs: PING_TIMEOUT_MS,
    retryDelaysMs: RETRY_DELAYS_MS,
    steadyRetryMs: STEADY_RETRY_MS,
    attachTimeoutMs: ATTACH_TIMEOUT_MS,
    listTimeoutMs: LIST_TIMEOUT_MS
};

/** Returns the wait before a retry. `failures` is the number of failed tries in a row before this retry. */
export function retryDelay(failures: number, timing: Pick<HostTiming, 'retryDelaysMs' | 'steadyRetryMs'> = DEFAULT_TIMING): number {
    return timing.retryDelaysMs[failures] ?? timing.steadyRetryMs;
}

/**
 * The state that a new host of the same ID takes from the old host, when `SshHosts.sync` replaces it. With it, the first
 * connect of the new host is a reconnect: the page gets the exits, the agent states, and the output that it missed.
 */
export interface HostCarryOver {
    sessions: TerminalSession[];
    seqs: [string, number][];
    outdatedBuilds: [string, string][];
    everConnected: boolean;
    /** The transcript watches. The new host watches them on its first connect, and their stop functions act on it. */
    agentWatches?: AgentWatches;
    /** The watched worktree roots on the host, with the number of watches of each root. The new host watches them on its first connect. */
    fileWatches?: Map<string, number>;
}

/**
 * The transcript watches of a host ID. When `SshHosts.sync` replaces a host, the new host takes the same object and
 * becomes its owner. So a stop function of a watch of the old host sends `agentFiles/unwatch` through the new host.
 */
export interface AgentWatches {
    /** The listeners of each watched transcript, by its path on the host. */
    readonly files: Map<string, Set<() => void>>;
    /** The host that has the watches now. */
    owner: SshWorkspaceHost;
}

export interface SshWorkspaceHostOptions {
    /** The ID of the host in `hosts.json`. */
    id: string;
    /** The name of the host in messages. */
    name: string;
    transport: HostTransport;
    /** The events of the sessions of the host. The app gives the same functions as for the local PTY host. */
    events: TerminalEvents;
    /**
     * Called after a reconnect for each session that has output that the app did not get. The tab shows the replay in
     * place of its screen. It ignores the live chunks with a sequence number that is not larger than `replay.seq`.
     */
    replay?(id: string, replay: TerminalReplay): void;
    /**
     * Called after each connect, also the first, with all sessions of the host. After an app restart, the page knows
     * the remote sessions only from this call.
     */
    onSessions?(sessions: TerminalSession[]): void;
    /** Called when the state changes. `error` tells why the last try failed. */
    onState?(state: HostConnectionState, error: string | undefined): void;
    /**
     * The key of the SSH agent link of this host entry (`agentKeyOf`). Each new session gets it, and then the forwarded
     * agent. Undefined when agent forwarding is off: the sessions then get no agent.
     */
    agentKey?: string;
    /**
     * The stable ID of the app and the host entry (`<install ID>:<entry ID>`). Each `hello` sends it, also the `hello`
     * of an outdated daemon. So the runtime sends the MCP messages of a token to the entry that issued the token.
     */
    appId?: string;
    /**
     * True in the background helper. Each `hello` then sends `background` in place of `cli`. So the runtime sends no MCP
     * message and no `shipwarden` command to this connection, also when the app has the same `appId`.
     */
    background?: boolean;
    /** Records the host of each session. */
    router?: TerminalRouter;
    /** The state of the old host that this host replaces. */
    carryOver?: HostCarryOver;
    /** Only the tests change it. */
    timing?: Partial<HostTiming>;
    /**
     * Handles one MCP message of an agent on the host (`McpHost.relay`). Returns the JSON-RPC answer, or undefined for a
     * notification. The signal aborts when the agent goes away or when the link drops.
     */
    mcp?(token: string, message: unknown, signal: AbortSignal): Promise<unknown>;
    /**
     * Runs one request of the `shipwarden` command on the host (`CliHost.relay`). The runtime checked the token, and the
     * host changed `cwd` to the `sw-ssh://` path. `host` is this host, so the approvals know where the request comes
     * from. The signal aborts when the CLI goes away or when the link drops.
     */
    cli?(request: unknown, host: CliRelayHost, signal: AbortSignal): Promise<CliResponse>;
    /**
     * Called when files change in a watched worktree of the host (`files.watch`). The root is the `sw-ssh://` path of the
     * worktree, as the page gave it. The main process sends the event to the page on `files:changed`.
     */
    onFilesChanged?(event: FilesChangedEvent): void;
}

/**
 * Returns the relayed CLI request with its `cwd` as the `sw-ssh://` path of the host. So the commands that act on the
 * current worktree find the remote worktree. A `cwd` that is not an absolute path becomes empty. So the CLI of a host can
 * never give a path of the Mac or of another host.
 */
export function relayedCliRequest(request: unknown, hostId: string): unknown {
    if (!request || typeof request !== 'object' || Array.isArray(request)) return request;
    const { cwd } = request as { cwd?: unknown };
    const onHost = typeof cwd === 'string' && cwd.startsWith('/') ? workspacePath({ host: hostId, path: posix.normalize(cwd) }) : '';
    return { ...request, cwd: onHost };
}

/**
 * Runs the work of a relay request with a signal. The signal aborts when the runtime cancels the request (the agent went
 * away), or when the link to the runtime closes.
 */
async function withRelaySignal<T>(cancel: CancellationToken, connection: MessageConnection, work: (signal: AbortSignal) => T | Promise<T>): Promise<T> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const listeners = [cancel.onCancellationRequested(abort), connection.onClose(abort), connection.onDispose(abort)];
    if (cancel.isCancellationRequested) abort();
    try {
        return await work(controller.signal);
    } finally {
        listeners.forEach(listener => listener.dispose());
    }
}

/** Rejects when the promise does not settle in time. */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** JSON has no `undefined` and no functions. A progress callback does not go to the host, and the host gets `null`. */
function toWire(value: unknown): unknown {
    return value === undefined || typeof value === 'function' ? null : value;
}

/**
 * Returns the worktree methods of a host. A call sends `worktrees/<method>` with the arguments by position.
 * The runtime runs the same `GitWorktreeService` and has the same allow list (`WORKTREE_METHODS`).
 * Progress callbacks (the `onStep` of `create` and the `onItem` of `copyIgnored`) do not go to the host.
 */
export function worktreeProxy(request: (method: string, params: unknown[]) => Promise<unknown>): HostWorktrees {
    const proxy: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    for (const name of WORKTREE_METHODS) {
        proxy[name] = (...args) => request(worktreeMethod(name), args.map(toWire));
    }
    return proxy as unknown as HostWorktrees;
}

/**
 * Returns a group of methods that a host does not have yet. Each method rejects with `REMOTE_NOT_AVAILABLE`.
 * `methods` gives the names of the methods.
 */
export function unavailableGroup<T>(methods: readonly string[]): T {
    const group: Record<string, () => Promise<never>> = {};
    for (const name of methods) {
        group[name] = () => Promise.reject(new Error(REMOTE_NOT_AVAILABLE));
    }
    return group as T;
}

/** The exit code of `timeout` when the time of the command ends. */
const TIMEOUT_EXIT_CODE = 124;
/** The extra time of `ssh` after the time of the agent. So `timeout` on the host stops the agent first. */
const ASK_SSH_MARGIN_MS = 30_000;

/** The folder on the host with the process ID of each question that runs, so the app can stop the question. */
const ASK_PID_FOLDER = '"$HOME/.shipwarden/host/ask"';
/** The time that a stop request waits for the process ID file of a question that is starting. */
const ASK_STOP_WAIT_SECONDS = 5;
/** The time limit of the `ssh` call that stops a question. */
const ASK_STOP_TIMEOUT_MS = 15_000;

/**
 * Returns the script that runs an agent in print mode in a folder of the host. The agent runs in an interactive login
 * shell, as on the Mac, so the PATH of the user on the host applies. `timeout` stops the agent on the host when the
 * time ends. A host without `timeout` runs the agent without it, and the app stops `ssh` after the time.
 *
 * The script writes its process ID to the file `id` in the ask folder, and then replaces itself with `exec`. So the ID
 * is the ID of `timeout` or of the agent, and also the ID of its process group: GNU `timeout` makes a new process group,
 * and sshd starts the command of a session without a terminal in a new session. `hostAskStopScript` uses this file.
 */
export function hostAskScript(folder: string, command: string, timeoutMs: number, id: string): string {
    const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
    const shell = `"\${SHELL:-/bin/sh}" -l -i -c ${shellQuote(askScript(command))}`;
    return [
        `cd -- ${shellQuote(folder)} || exit 1`,
        `d=${ASK_PID_FOLDER}`,
        // The file of a question that ended normally stays. Remove the files that are older than one day.
        `mkdir -p "$d" && find "$d" -type f -mmin +1440 -exec rm -f {} + 2>/dev/null`,
        `echo $$ > "$d"/${shellQuote(id)}`,
        `if command -v timeout >/dev/null 2>&1; then exec timeout -k 10 ${seconds} ${shell}; fi`,
        `exec ${shell}`
    ].join('\n');
}

/**
 * Returns the script that stops the question `id` on the host. It waits a few seconds for the process ID file of a
 * question that is starting. It sends TERM to the process group, or to the process when no group has the ID. Then
 * `timeout -k` sends KILL to the agent when the agent did not stop.
 */
export function hostAskStopScript(id: string): string {
    return [
        `f=${ASK_PID_FOLDER}/${shellQuote(id)}`,
        `i=0`,
        `while [ ! -f "$f" ] && [ "$i" -lt ${ASK_STOP_WAIT_SECONDS} ]; do sleep 1; i=$((i+1)); done`,
        `p=$(cat "$f" 2>/dev/null) || exit 0`,
        `rm -f "$f"`,
        `case "$p" in ''|*[!0-9]*) exit 0 ;; esac`,
        `kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null`,
        `exit 0`
    ].join('\n');
}

/**
 * Returns the questions to agents on a host. Each question runs on a second `ssh` process on the same ControlMaster,
 * with the prompt on stdin. So a long answer does not stop the terminal output of the channel. When the signal aborts,
 * the app stops the local `ssh` and stops the agent on the host with a second `ssh` call. Without that call, the agent
 * continues on the host until `timeout` stops it, because sshd does not send a signal to a session without a terminal.
 */
export function hostAsk(transport: Pick<HostTransport, 'run'>, checkConnected: () => void): HostAsk {
    return {
        run: async (folder, { command, prompt, timeoutMs, signal }) => {
            checkConnected();
            if (signal?.aborted) throw new Error('The question was cancelled.');
            const id = randomUUID();
            const stop = () => {
                void transport.run(`sh -c ${shellQuote(hostAskStopScript(id))}`, { timeoutMs: ASK_STOP_TIMEOUT_MS }).catch(() => undefined);
            };
            signal?.addEventListener('abort', stop, { once: true });
            try {
                const result = await transport.run(`sh -c ${shellQuote(hostAskScript(folder, command, timeoutMs, id))}`, {
                    input: prompt,
                    timeoutMs: timeoutMs + ASK_SSH_MARGIN_MS,
                    maxOutputBytes: MAX_ASK_OUTPUT,
                    ...(signal ? { signal } : {})
                });
                if (result.cancelled) throw new Error('The question was cancelled.');
                if (result.code === TIMEOUT_EXIT_CODE || result.error?.kind === 'timeout') throw new Error(askTimeoutMessage(timeoutMs));
                if (result.error) throw new Error(result.error.message);
                return askAnswer(result.code, result.stdout, result.stderr);
            } finally {
                signal?.removeEventListener('abort', stop);
            }
        }
    };
}

/** Reads a bulk file of the host. It gets the ID and the size in bytes, and returns the JSON text. */
export type ReadBulk = (id: string, bytes: number) => Promise<string>;

/**
 * Returns the value of a `RemoteResult` of the runtime. A large result is in a bulk file: `readBulk` reads it with a
 * second `ssh` command.
 * @throws An `Error` when the result is not a `RemoteResult`, or when the bulk file is not valid.
 */
export async function remoteValue(result: unknown, readBulk: ReadBulk): Promise<unknown> {
    if (!result || typeof result !== 'object') {
        throw new Error('The runtime on the host sent a result that is not valid. Install the runtime again.');
    }
    if (!('bulk' in result)) return (result as { value?: unknown }).value;
    const { id, bytes } = (result as { bulk: { id?: unknown; bytes?: unknown } }).bulk ?? {};
    if (typeof id !== 'string' || !BULK_ID_PATTERN.test(id) || typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 0 || bytes > MAX_RESULT_BYTES) {
        throw new Error('The runtime on the host sent a large result that is not valid. Install the runtime again.');
    }
    return JSON.parse(await readBulk(id, bytes)) as unknown;
}

/** Writes a bulk file on the host. It gets the ID and the JSON text. */
export type WriteBulk = (id: string, json: string) => Promise<void>;

/**
 * Returns a request function that sends large params through a bulk file (`BulkParams`). `writeBulk` writes the file with a
 * second `ssh` command, so a save of a big file does not stop the terminal input and the ping on the main channel.
 *
 * A small request is faster than an upload. So a later call of the same method for the same first two params (the root and
 * the file) waits for the upload. Else an old large save could replace a newer small save.
 */
export function bulkParamsRequest(
    request: (method: string, params: unknown[]) => Promise<unknown>,
    writeBulk: WriteBulk,
    inlineBytes = MAX_INLINE_RESULT_BYTES
): (method: string, params: unknown[]) => Promise<unknown> {
    const uploads = new Map<string, Promise<unknown>>();
    const sendLarge = async (method: string, json: string, bytes: number) => {
        const id = randomBytes(16).toString('hex');
        await writeBulk(id, json);
        const reference: BulkParams = { bulk: { id, bytes } };
        return request(method, [reference]);
    };
    return async (method, params) => {
        const json = JSON.stringify(params);
        const bytes = Buffer.byteLength(json);
        const large = bytes > inlineBytes;
        if (bytes > MAX_RESULT_BYTES) {
            const mb = (count: number) => Math.ceil(count / (1024 * 1024));
            throw new Error(`The data of ${method} is ${mb(bytes)} MB. The limit for one request is ${mb(MAX_RESULT_BYTES)} MB.`);
        }
        if (!large && uploads.size === 0) return request(method, params);
        const key = JSON.stringify([method, params[0], params[1]]);
        const before = uploads.get(key);
        if (!large && !before) return request(method, params);
        const send = () => (large ? sendLarge(method, json, bytes) : request(method, params));
        // An error of the call before does not stop this call.
        const call = before ? before.then(send, send) : send();
        uploads.set(key, call);
        try {
            return await call;
        } finally {
            if (uploads.get(key) === call) uploads.delete(key);
        }
    };
}

/** Changes a path of the app to a path on the host, and a path on the host to a `sw-ssh://` path of the app. */
export interface HostPaths {
    toHost(path: string): string;
    toApp(path: string): string;
}

/**
 * Returns a group of methods whose results can be large. A call sends `<group>/<method>` with the arguments by position
 * and gets a `RemoteResult`. `args` and `result` change the paths of one method.
 */
function resultGroup<T, N extends string>(
    names: readonly N[],
    methodName: (name: N) => string,
    request: (method: string, params: unknown[]) => Promise<unknown>,
    readBulk: ReadBulk,
    args: (name: N, params: unknown[]) => unknown[],
    result: (name: N, value: unknown) => unknown
): T {
    const group: Record<string, (...params: unknown[]) => Promise<unknown>> = {};
    for (const name of names) {
        group[name] = async (...params) => result(name, await remoteValue(await request(methodName(name), args(name, params).map(toWire)), readBulk));
    }
    return group as T;
}

/**
 * Returns the git changes methods of a host. A call sends `git/<method>`. The runtime runs the same `GitChangesService`
 * and has the same allow list (`CHANGES_METHODS`). The first argument is a worktree or a repository: an app path of this
 * host or a path on the host. The worktrees of `worktreeFiles` can have either path too. The result of `worktreeFiles`
 * has `sw-ssh://` paths, as the worktree list of the app.
 */
export function changesProxy(request: (method: string, params: unknown[]) => Promise<unknown>, readBulk: ReadBulk, paths: HostPaths): HostChanges {
    return resultGroup<HostChanges, keyof HostChanges>(
        CHANGES_METHODS,
        changesMethod,
        request,
        readBulk,
        (name, params) => {
            const [first, ...rest] = params;
            const onHost = [typeof first === 'string' ? paths.toHost(first) : first, ...rest];
            if (name === 'worktreeFiles' && Array.isArray(onHost[1])) {
                onHost[1] = (onHost[1] as Worktree[]).map(worktree => ({ ...worktree, path: paths.toHost(worktree.path) }));
            }
            return onHost;
        },
        (name, value) => (name === 'worktreeFiles' ? (value as WorktreeFiles[]).map(item => ({ ...item, path: paths.toApp(item.path) })) : value)
    );
}

/**
 * Returns the checkpoint methods of a host. A call sends `checkpoints/<method>`. The runtime runs the same checkpoint
 * functions and has the same allow list (`CHECKPOINT_METHODS`). The worktree of a checkpoint in a result is a
 * `sw-ssh://` path.
 */
export function checkpointProxy(request: (method: string, params: unknown[]) => Promise<unknown>, readBulk: ReadBulk, paths: HostPaths): HostCheckpoints {
    const meta = <M extends CheckpointMeta>(item: M): M => ({ ...item, worktree: paths.toApp(item.worktree) });
    return resultGroup<HostCheckpoints, keyof HostCheckpoints>(
        CHECKPOINT_METHODS,
        checkpointMethod,
        request,
        readBulk,
        (name, params) => {
            const onHost = [...params];
            const pathCount = name === 'removeWorktree' ? 2 : 1;
            for (let index = 0; index < pathCount; index++) {
                if (typeof onHost[index] === 'string') onHost[index] = paths.toHost(onHost[index] as string);
            }
            return onHost;
        },
        (name, value) => {
            if (name === 'list') return (value as Checkpoint[]).map(meta);
            if (name === 'rewind') {
                const rewind = value as { checkpoint: CheckpointMeta };
                return { ...rewind, checkpoint: meta(rewind.checkpoint) };
            }
            return value;
        }
    );
}

/**
 * Returns the file methods of a host, without the watches. A call sends `files/<method>` with the root on the host. The
 * runtime runs the same `FileService` and has the same allow list (`FILE_METHODS`). A large result (a big file or many
 * search matches) comes on a second `ssh` command, and large params (a save of a big file) go on one. `readRange` gets the bytes as base64. The host does not have
 * `readExternal` (a file outside the worktree) and `copyIn` (files of the Mac): they reject with `REMOTE_NOT_AVAILABLE`.
 */
export function filesProxy(
    request: (method: string, params: unknown[]) => Promise<unknown>,
    readBulk: ReadBulk,
    paths: Pick<HostPaths, 'toHost'>
): Omit<HostFiles, 'watch' | 'unwatch'> {
    const group = resultGroup<Record<string, (...params: unknown[]) => Promise<unknown>>, (typeof FILE_METHODS)[number]>(
        FILE_METHODS,
        fileMethod,
        request,
        readBulk,
        (_name, params) => {
            const [root, ...rest] = params;
            return [typeof root === 'string' ? paths.toHost(root) : root, ...rest];
        },
        (name, value) => (name === 'readRange' ? Buffer.from(String(value), 'base64') : value)
    );
    return {
        ...group,
        ...unavailableGroup<Pick<HostFiles, 'readExternal' | 'copyIn'>>(['readExternal', 'copyIn'])
    } as unknown as Omit<HostFiles, 'watch' | 'unwatch'>;
}

/**
 * The services of one SSH host (`docs/ssh-hosts-design.md`, sections 5, 6, and 8). The terminals, the worktrees, the git
 * changes, and the checkpoints use one JSON-RPC connection on the stdin and stdout of `ssh host swr connect`. Large data
 * (uploads, big diffs, and big file contents in both directions) uses a second `ssh` command on the same ControlMaster.
 *
 * The host watches the link: a `hello` ping each 30 seconds must get an answer in 10 seconds. When the link drops,
 * the host tries again after 1, 2, 4, 8, and 16 seconds, and then each 30 seconds. After a reconnect, it calls `list`,
 * sends the agent states that the app missed (one time for each session), and calls `replay` for each open session.
 *
 * The sessions of the app have `sw-ssh://<id>/<path>` paths, as the worktrees. The runtime gets the paths on the host.
 * While the host is not connected, the terminals keep the last sessions and do not take input.
 */
export class SshWorkspaceHost implements WorkspaceHost {
    readonly id: string;
    readonly terminals: HostTerminals;
    readonly worktrees: HostWorktrees;
    /** The git changes of the worktrees on the host. A large result comes on a second `ssh` command. */
    readonly changes: HostChanges;
    /** The checkpoints of the worktrees on the host. */
    readonly checkpoints: HostCheckpoints;
    /** The files of the worktrees on the host: the explorer, the editor, the search, the media files, and the watches. */
    readonly files: HostFiles;
    /** The language servers of the worktrees. They run on the host, and their messages use the main channel. */
    readonly lsp: SshLspTransport;
    /** The files in the data folders of the agents on the host, for the transcript readers. */
    readonly agentFiles: HostAgentFiles;
    /** The questions of `ask_agent` to agents in the worktrees of the host. */
    readonly ask: HostAsk;
    /** The `hello` answer of the daemon on the last connection. */
    hello: RuntimeHello | undefined;
    /**
     * The clock of the host minus the clock of this Mac, in milliseconds. The agent states of the host have times of
     * the host. The plan runner and `agent send --wait` compare them with times of this Mac.
     */
    private clockOffsetMs = 0;
    /** Why the last try failed, or why the link dropped. */
    lastError: string | undefined;

    private currentState: HostConnectionState = 'offline';
    private readonly hostEvents: TerminalEvents;
    private readonly timing: HostTiming;
    private readonly client: PtyHostClient;
    private channel: HostChannel | undefined;
    private connection: MessageConnection | undefined;
    /** True after the client got the connection. The client gets each connection only one time. */
    private handedOver = false;
    private token = '';
    private everConnected = false;
    private failures = 0;
    private stopped = true;
    private connecting: Promise<void> | undefined;
    private retryTimer: ReturnType<typeof setTimeout> | undefined;
    private pingTimer: ReturnType<typeof setTimeout> | undefined;
    /** The last known sessions of the host. The app compares them with the `list` after a reconnect. */
    private readonly sessions = new Map<string, TerminalSession>();
    /** The sequence number of the last output chunk that the app got, for each session. */
    private readonly seqs = new Map<string, number>();
    /** The links to the daemons of older builds, which keep their running sessions. */
    private readonly outdated = new Set<OutdatedDaemon>();
    /** The daemon that `discoverOutdated` checks now. It is not in `outdated` yet, so `dropLink` must close it too. */
    private checking: OutdatedDaemon | undefined;
    /** Stops the try that has no `channel` yet: it installs the runtime, opens the channel, or reads the token. */
    private opening: AbortController | undefined;
    /** The outdated daemon of each of its sessions. The other sessions are on the daemon of the current build. */
    private readonly outdatedOwners = new Map<string, OutdatedDaemon>();
    /** The build of each session of an outdated daemon. It stays when the link drops, so a failed link keeps the sessions. */
    private readonly outdatedBuilds = new Map<string, string>();
    /**
     * The live chunks of each open session while a reconnect waits for the replay of the session. The tab shows the
     * replay first, and then these chunks.
     */
    private held: Map<string, [string, number][]> | undefined;
    /**
     * The events of sessions that this host does not know yet. An event can arrive before `create` returns, or before the
     * list of a connect. The host sends them when the session is known, and drops them when no create or connect is in
     * progress.
     */
    private early: { id: string; send: () => void }[] = [];
    /** The number of creates and connects in progress. */
    private waits = 0;
    /** The sessions that a `kill` removed. Their exit event can come after the kill, and the app still gets it. */
    private readonly killed = new Set<string>();
    /** The transcript watches. The host watches them again after a reconnect. */
    private readonly agentWatches: AgentWatches;
    /** The watched worktree roots on the host, with the number of watches of each root. */
    private readonly fileWatches: Map<string, number>;
    /** The last warning of the watch of each root, for example the inotify limit. */
    private readonly fileWarnings = new Map<string, string>();

    constructor(private readonly options: SshWorkspaceHostOptions) {
        this.id = options.id;
        this.agentWatches = options.carryOver?.agentWatches ?? { files: new Map(), owner: this };
        this.agentWatches.owner = this;
        this.fileWatches = options.carryOver?.fileWatches ?? new Map();
        this.timing = { ...DEFAULT_TIMING, ...options.timing };
        const { events } = options;
        // The same functions get the events of the current daemon and of the outdated daemons.
        const deliver: TerminalEvents = {
            data: (id, data, seq) => {
                const held = this.held?.get(id);
                if (held) {
                    held.push([data, seq]);
                    return;
                }
                this.seqs.set(id, seq);
                events.data(id, data, seq);
            },
            exit: (id, exitCode) => {
                const session = this.sessions.get(id);
                if (session) this.sessions.set(id, { ...session, exited: true, exitCode });
                this.seqs.delete(id);
                this.outdatedOwners.delete(id);
                this.outdatedBuilds.delete(id);
                options.router?.forget(id);
                events.exit(id, exitCode);
            },
            agentState: (id, hostUpdate) => {
                // The transcript is a file on the host. The app keeps its sw-ssh:// path, so the readers find the host. Each
                // process on the host with the hook token can send this value, so the app drops a path that is not absolute.
                // The time comes from the clock of the host. The app compares it with its own times.
                const { transcript: hostTranscript, ...rest } = hostUpdate;
                const transcript = this.toAppTranscript(hostTranscript);
                const timed = { ...rest, at: this.toAppTime(hostUpdate.at) };
                const update: typeof hostUpdate = transcript ? { ...timed, transcript } : timed;
                const session = this.sessions.get(id);
                if (session) {
                    this.sessions.set(id, {
                        ...session,
                        agentState: update.state,
                        agentMessage: update.message,
                        agentWaitFor: update.waitFor,
                        ...(update.transcript ? { agentTranscript: update.transcript } : {})
                    });
                }
                events.agentState(id, update);
            },
            commandEnd: (id, exitCode) => events.commandEnd?.(id, exitCode)
        };
        // A changed runtime can send events with the ID of a session of the Mac or of a different host. The app gets only
        // the events of the sessions of this host.
        const hostEvents: TerminalEvents = {
            data: (id, data, seq) => this.gate(id, () => deliver.data(id, data, seq)),
            exit: (id, exitCode) => {
                if (this.killed.delete(id)) deliver.exit(id, exitCode);
                else this.gate(id, () => deliver.exit(id, exitCode));
            },
            agentState: (id, update) => this.gate(id, () => deliver.agentState(id, update)),
            commandEnd: (id, exitCode) => this.gate(id, () => deliver.commandEnd?.(id, exitCode))
        };
        this.hostEvents = hostEvents;
        this.client = new PtyHostClient({
            // The label of the link in the log. The client opens no socket with the connect option.
            socketPath: `sw-ssh://${options.id}`,
            hostScript: '',
            logPath: '',
            buildId: 'remote',
            connect: async () => this.handOver(),
            helloParams: () => this.helloParams(),
            events: hostEvents
        });
        // The sessions of the app have sw-ssh:// paths. The runtime gets and gives the paths on the host.
        const terminals: HostTerminals = {
            create: async (createOptions, env) => {
                if (this.currentState !== 'connected') throw this.notConnected();
                // The key gives the session the SSH agent link of this host entry, not of another entry or another install with
                // the same login. Without forwarding, the session gets no key and no agent.
                const { agentKey } = this.options;
                const sessionEnv = agentKey ? { ...env, [AGENT_KEY_ENV]: agentKey } : env;
                return this.whileWaiting(async () => {
                    const session = this.toApp(await this.client.create(this.toHostOptions(createOptions), sessionEnv));
                    if (!session) throw new Error(`The host "${this.options.name}" gave a session with a path that is not on this host.`);
                    if (this.belongsToOther(session.id)) {
                        throw new Error(`The host "${this.options.name}" gave the ID of a session that is not on this host.`);
                    }
                    this.sessions.set(session.id, session);
                    return session;
                });
            },
            list: () => this.listSessions(),
            replay: async id => {
                if (this.currentState !== 'connected') throw this.notConnected();
                return this.ownerOf(id).replay(id);
            },
            kill: async id => {
                if (this.currentState !== 'connected') throw this.notConnected();
                await this.ownerOf(id).kill(id);
                // An exit that came before the answer is in the session. Only a session without it waits for its exit.
                if (this.sessions.get(id)?.exited === false) this.killed.add(id);
                this.sessions.delete(id);
                this.seqs.delete(id);
                this.outdatedOwners.delete(id);
                this.outdatedBuilds.delete(id);
            },
            killWorktree: async worktreePath => {
                if (this.currentState !== 'connected') throw this.notConnected();
                const hostPath = this.toHostPath(worktreePath);
                await Promise.all([
                    this.client.killWorktree(hostPath),
                    ...[...this.outdated].map(daemon => daemon.killWorktree(hostPath).catch(() => undefined))
                ]);
            },
            // The tabs of an offline host do not take input. The input does not wait for the reconnect.
            write: (id, data) => {
                if (this.currentState === 'connected') this.ownerOf(id).write(id, data);
            },
            resize: (id, cols, rows) => {
                if (this.currentState === 'connected') this.ownerOf(id).resize(id, cols, rows);
            },
            isConnected: () => this.currentState === 'connected'
        };
        this.terminals = options.router ? options.router.track(() => this, terminals) : terminals;
        const { carryOver } = options;
        if (carryOver) {
            this.everConnected = carryOver.everConnected;
            for (const session of carryOver.sessions) {
                this.sessions.set(session.id, session);
                // The tabs send their input to this host now. The old host is disposed.
                options.router?.record(session.id, this);
            }
            carryOver.seqs.forEach(([id, seq]) => this.seqs.set(id, seq));
            carryOver.outdatedBuilds.forEach(([id, build]) => this.outdatedBuilds.set(id, build));
        }
        const request = (method: string, params: unknown[]) => this.request(method, params);
        const readBulk: ReadBulk = (id, bytes) => this.readBulk(id, bytes);
        const paths: HostPaths = { toHost: path => this.toHostPath(path), toApp: path => this.toAppPath(path) };
        this.worktrees = worktreeProxy(request);
        const bulkRequest = bulkParamsRequest(request, (id, json) => this.writeBulk(id, json));
        this.changes = changesProxy(bulkRequest, readBulk, paths);
        this.checkpoints = checkpointProxy(bulkRequest, readBulk, paths);
        this.files = {
            ...filesProxy(bulkRequest, readBulk, paths),
            watch: async root => this.watchFiles(root),
            unwatch: async root => this.unwatchFiles(root)
        };
        this.lsp = new SshLspTransport({ hostId: this.id, toHost: paths.toHost, request, bulkRequest, value: result => remoteValue(result, readBulk) });
        this.agentFiles = {
            roots: () => {
                if (!this.hello?.agentRoots) throw this.notConnected();
                return this.hello.agentRoots;
            },
            stat: async file => ((await request(AgentFileMethods.stat, [file])) as AgentFileStat | null) ?? undefined,
            readRange: async (file, start, length) =>
                Buffer.from(String(await remoteValue(await request(AgentFileMethods.readRange, [file, start, length]), readBulk)), 'base64'),
            list: async folder => (await remoteValue(await request(AgentFileMethods.list, [folder]), readBulk)) as AgentFileEntry[],
            copy: async (source, target) => {
                await request(AgentFileMethods.copy, [source, target]);
            },
            watch: (file, onChange) => this.watchAgentFile(file, onChange)
        };
        this.ask = hostAsk(options.transport, () => {
            if (this.currentState !== 'connected') throw this.notConnected();
        });
    }

    get state(): HostConnectionState {
        return this.currentState;
    }

    /**
     * Returns the last known state of a session. It sends no request. The events, the lists, and the reconcile keep the
     * state current. Use it for a frequent lookup, for example at each agent state event.
     */
    knownSession(id: string): TerminalSession | undefined {
        return this.sessions.get(id);
    }

    /** Starts the connection. The host then keeps it and connects again when the link drops. */
    start(): Promise<void> {
        if (!this.stopped) return this.connecting ?? Promise.resolve();
        this.stopped = false;
        this.failures = 0;
        this.setState(this.everConnected ? 'reconnecting' : 'connecting');
        return this.connectNow();
    }

    /**
     * Tries again at once, for example after the Mac wakes or when the network changes. A connected host sends a ping,
     * because the link can be down before `ssh` sees it.
     */
    retryNow(): void {
        if (this.stopped) return;
        if (this.currentState === 'connected') {
            void this.ping();
            return;
        }
        this.failures = 0;
        void this.connectNow();
    }

    /**
     * Sends a ping now. Returns true when the host answers it. The last known state can be "connected" while the link is
     * down. Without an answer, the host closes the link and connects again.
     */
    async answers(): Promise<boolean> {
        return this.ping();
    }

    /**
     * Stops the daemons of older builds and their sessions. The daemon of the current build continues to run.
     * Returns the number of sessions that stopped.
     */
    async shutdownOutdated(): Promise<number> {
        const daemons = [...this.outdated];
        let stopped = 0;
        await Promise.all(
            daemons.map(async daemon => {
                const running = await daemon.shutdown();
                if (!running) return;
                stopped += running.length;
                running.forEach(id => this.hostEvents.exit(id, -1));
            })
        );
        return stopped;
    }

    /** Stops the connection and the retries. The daemon and its sessions continue to run on the host. */
    stop(): void {
        this.stopped = true;
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
        clearTimeout(this.pingTimer);
        this.opening?.abort(new Error('The connection stopped.'));
        this.dropLink();
        this.setState('offline');
    }

    /** Returns the state that a new host of the same ID takes over. Call it before `dispose`. */
    handOff(): HostCarryOver {
        return {
            sessions: [...this.sessions.values()],
            seqs: [...this.seqs],
            outdatedBuilds: [...this.outdatedBuilds],
            everConnected: this.everConnected,
            agentWatches: this.agentWatches,
            fileWatches: this.fileWatches
        };
    }

    /** Stops the connection, and closes the client for good. */
    dispose(): void {
        this.stop();
        this.client.dispose();
    }

    /**
     * Writes a file on the host through a second `ssh` command on the same ControlMaster. So a large file does not stop
     * the terminal output. The write is atomic: a temporary file, then a rename.
     * @throws An `Error` when `ssh` fails or the host cannot write the file.
     */
    async upload(remotePath: string, data: Buffer | string): Promise<void> {
        if (!remotePath.startsWith('/')) {
            throw new Error(`The path "${remotePath}" on the host is not absolute. Use a path that starts with "/".`);
        }
        const target = shellQuote(remotePath);
        const script = `set -e; mkdir -p ${shellQuote(posix.dirname(remotePath))}; tmp=$(mktemp ${target}.XXXXXX); cat > "$tmp"; mv "$tmp" ${target}`;
        const result = await this.options.transport.run(`sh -c ${shellQuote(script)}`, { input: data, timeoutMs: UPLOAD_TIMEOUT_MS });
        if (result.error) throw new Error(result.error.message);
        if (result.code !== 0) {
            const detail = result.stderr.trim().split('\n').at(-1) ?? '';
            throw new Error(`ShipWarden cannot write ${remotePath} on "${this.options.name}" (exit code ${result.code}).${detail ? ` ${detail}` : ''}`);
        }
    }

    /**
     * Returns the target for `ServerInstaller`. The Mac downloads the Linux build of a language server, and the host gets it
     * through a second `ssh` command on the same ControlMaster.
     * @throws An `Error` when the host is not connected.
     */
    serverInstallTarget(): ServerInstallTarget {
        const { hello } = this;
        if (!hello || this.currentState !== 'connected') throw this.notConnected();
        const [platform, arch] = hello.platform.split('-');
        const folder = runtimePaths(hello.home).languageServers;
        return {
            id: this.id,
            name: this.options.name,
            platform,
            arch,
            folder,
            upload: async archive => {
                if (this.currentState !== 'connected') throw this.notConnected();
                const result = await this.options.transport.run(serverUploadCommand(folder, archive), { input: archive.data, timeoutMs: UPLOAD_TIMEOUT_MS });
                if (result.error) throw new Error(result.error.message);
                if (result.code !== 0) {
                    const detail = result.stderr.trim().split('\n').at(-1) ?? '';
                    throw new Error(
                        `ShipWarden cannot install the language server on "${this.options.name}" (exit code ${result.code}).${detail ? ` ${detail}` : ''}`
                    );
                }
            }
        };
    }

    /** The home folder of the user on the host, from the `hello` of the last connection. */
    get home(): string | undefined {
        return this.hello?.home;
    }

    /** Returns the path on the host of a `sw-ssh://` path of this host. A plain path is already a path on the host. */
    private toHostPath(path: string): string {
        const parsed = parseWorkspacePath(path);
        if (parsed.host !== LOCAL_HOST && parsed.host !== this.id) {
            throw new Error(`The path "${path}" is not on the host "${this.options.name}".`);
        }
        return parsed.path;
    }

    private toHostOptions(options: CreateTerminalOptions): CreateTerminalOptions {
        return {
            ...options,
            cwd: this.toHostPath(options.cwd),
            ...(options.worktreePath ? { worktreePath: this.toHostPath(options.worktreePath) } : {})
        };
    }

    /** Returns the `sw-ssh://` path of an absolute path on the host. Another value does not change. */
    private toAppPath(path: string): string {
        return path.startsWith('/') ? workspacePath({ host: this.id, path }) : path;
    }

    /**
     * Returns the `sw-ssh://` path of a transcript on this host. The value comes from the host. So the function returns
     * undefined for a value that is not an absolute path, for example a relative path or a `sw-ssh://` path of a
     * different host. The app then does not read a file of the Mac or of a different host for this host.
     */
    private toAppTranscript(file: string | undefined): string | undefined {
        if (!file?.startsWith('/')) return undefined;
        return workspacePath({ host: this.id, path: file });
    }

    /**
     * Returns the session with the `sw-ssh://` paths of this host, as the app keeps them. The transcript is a path too.
     * The values come from the host. So the function returns undefined for a session with a folder or a worktree that is not
     * an absolute path, for example a `sw-ssh://` path of a different host. Else the session looks like an agent of that
     * host, and it gets the prompts for that host.
     */
    private toApp(session: TerminalSession): TerminalSession | undefined {
        const absolute = (value: unknown) => typeof value === 'string' && value.startsWith('/');
        if (!absolute(session.cwd) || (session.worktreePath && !absolute(session.worktreePath))) {
            console.warn(`[hosts] "${this.options.name}" listed the session ${session.id} with a path that is not on the host. The app ignores it.`);
            return undefined;
        }
        const uri = (path: string) => workspacePath({ host: this.id, path });
        const { agentTranscript, ...rest } = session;
        const transcript = this.toAppTranscript(agentTranscript);
        return {
            ...rest,
            ...(session.agentStateAt !== undefined ? { agentStateAt: this.toAppTime(session.agentStateAt) } : {}),
            ...(session.lastActiveAt !== undefined ? { lastActiveAt: this.toAppTime(session.lastActiveAt) } : {}),
            cwd: uri(session.cwd),
            ...(session.worktreePath ? { worktreePath: uri(session.worktreePath) } : {}),
            ...(transcript ? { agentTranscript: transcript } : {})
        };
    }

    /** Returns the sessions of a list of the host, as the app keeps them. See `toApp`. */
    private toAppSessions(sessions: readonly TerminalSession[]): TerminalSession[] {
        return sessions.flatMap(session => this.toApp(session) ?? []);
    }

    /**
     * Watches a transcript on the host. The first listener of a file sends `agentFiles/watch`, and the last one sends
     * `agentFiles/unwatch`. After a reconnect, `rewatchAgentFiles` sends the watches again. While the host is not
     * connected, the function keeps the listener and returns. The watch then starts after the connect.
     * @throws An `Error` when the runtime cannot watch the file.
     */
    private async watchAgentFile(file: string, onChange: () => void): Promise<() => void> {
        const hostPath = posix.normalize(file);
        const listener = () => onChange();
        const watches = this.agentWatches.files;
        const existing = watches.get(hostPath);
        if (existing) {
            existing.add(listener);
        } else {
            // The set is in the map before the request, so a second call during the request sends no second watch.
            const listeners = new Set([listener]);
            watches.set(hostPath, listeners);
            try {
                await this.request(AgentFileMethods.watch, [hostPath]);
            } catch (error) {
                // While the host is not connected, the listener stays. `rewatchAgentFiles` then starts the watch after
                // the connect and calls the listener, so the chat reads the file again.
                if (this.currentState !== 'connected') return this.unwatchFunction(hostPath, listener);
                listeners.delete(listener);
                if (listeners.size === 0 && watches.get(hostPath) === listeners) watches.delete(hostPath);
                throw error;
            }
        }
        return this.unwatchFunction(hostPath, listener);
    }

    /**
     * Returns the function that removes one listener of a watch. The last listener of a file stops the watch on the
     * host. The function acts on the current owner of the watches, also after `SshHosts.sync` replaced this host.
     */
    private unwatchFunction(hostPath: string, listener: () => void): () => void {
        const watches = this.agentWatches;
        return () => {
            const current = watches.files.get(hostPath);
            if (!current?.delete(listener) || current.size > 0) return;
            watches.files.delete(hostPath);
            const owner = watches.owner;
            if (owner.currentState === 'connected') void owner.request(AgentFileMethods.unwatch, [hostPath]).catch(() => undefined);
        };
    }

    /** Sends the watches of the transcripts again on a new connection. The files can have changed while the link was down. */
    private rewatchAgentFiles(): void {
        for (const [hostPath, listeners] of this.agentWatches.files) {
            void this.request(AgentFileMethods.watch, [hostPath]).then(
                () => listeners.forEach(listener => listener()),
                error => console.warn(`[hosts] No watch of ${hostPath} on "${this.options.name}": ${error instanceof Error ? error.message : String(error)}`)
            );
        }
    }

    /**
     * Watches a worktree root on the host. The first watch of a root sends `files/watch`. While the host is not connected,
     * the function keeps the watch and returns. `rewatchFiles` then starts it after the connect.
     *
     * The page can read a file before the host watches its folder, and a change between them gives no event. So the page
     * gets a full change after the walk of the host, and it reads the open folders and the open files again.
     * @throws An `Error` when the runtime cannot watch the root, for example when the root is not a folder.
     */
    private async watchFiles(root: string): Promise<void> {
        const hostPath = posix.normalize(this.toHostPath(root));
        const count = this.fileWatches.get(hostPath) ?? 0;
        this.fileWatches.set(hostPath, count + 1);
        if (count > 0) {
            // The caller can be a new page that does not have the warning.
            const warning = this.fileWarnings.get(hostPath);
            if (warning) this.options.onFilesChanged?.({ root: this.toAppPath(hostPath), directories: [], warning });
            return;
        }
        const hadWarning = this.fileWarnings.delete(hostPath);
        try {
            await this.request(FileWatchMethods.watch, [hostPath]);
        } catch (error) {
            if (this.currentState !== 'connected') return;
            this.unwatchFiles(root, false);
            throw error;
        }
        if (this.fileWatches.has(hostPath)) this.sendFullChange(hostPath, hadWarning);
    }

    /**
     * Tells the page that each file of a watched root can have a change. With `withWarning`, the event also has the current
     * warning of the watch. An empty text removes the old warning of the page.
     */
    private sendFullChange(hostPath: string, withWarning: boolean): void {
        const warning = withWarning ? { warning: this.fileWarnings.get(hostPath) ?? '' } : {};
        this.options.onFilesChanged?.({ root: this.toAppPath(hostPath), directories: [''], full: true, ...warning });
    }

    /** Removes one watch of a root. The last watch of a root sends `files/unwatch` when the host is connected. */
    private unwatchFiles(root: string, send = true): void {
        const hostPath = posix.normalize(this.toHostPath(root));
        const count = this.fileWatches.get(hostPath);
        if (!count) return;
        if (count > 1) {
            this.fileWatches.set(hostPath, count - 1);
            return;
        }
        this.fileWatches.delete(hostPath);
        if (send && this.currentState === 'connected') void this.request(FileWatchMethods.unwatch, [hostPath]).catch(() => undefined);
    }

    /**
     * Sends the watches of the worktree roots again on a new connection. The files can have changed while the link was
     * down, so the page gets a full change and reads the open folders and the open files again.
     */
    private rewatchFiles(): void {
        for (const hostPath of this.fileWatches.keys()) {
            this.fileWarnings.delete(hostPath);
            void this.request(FileWatchMethods.watch, [hostPath]).then(
                () => this.sendFullChange(hostPath, true),
                error => console.warn(`[hosts] No watch of ${hostPath} on "${this.options.name}": ${error instanceof Error ? error.message : String(error)}`)
            );
        }
    }

    /** Gives a change of a watched root to the app. The app drops a root that it does not watch. */
    private filesChanged(params: FilesChangedParams | undefined): void {
        const root = typeof params?.root === 'string' ? posix.normalize(params.root) : '';
        if (!this.fileWatches.has(root) || !Array.isArray(params?.directories)) return;
        const directories = params.directories.filter((item): item is string => typeof item === 'string');
        const warning = typeof params.warning === 'string' ? params.warning : undefined;
        if (warning) {
            this.fileWarnings.set(root, warning);
            console.warn(`[hosts] ${this.options.name}: ${warning}`);
        }
        this.options.onFilesChanged?.({ root: this.toAppPath(root), directories, ...(warning ? { warning } : {}) });
    }

    private agentFileChanged(params: AgentFileChangedParams | undefined): void {
        const file = typeof params?.file === 'string' ? params.file : '';
        this.agentWatches.files.get(file)?.forEach(listener => listener());
    }

    /**
     * Reads a large result from its bulk file on the host, with a second `ssh` command on the same ControlMaster. So the
     * result does not stop the terminal output on the main channel. The command removes the file after the read.
     * @throws An `Error` when the host is not connected, when `ssh` fails, or when the file is not complete.
     */
    private async readBulk(id: string, bytes: number): Promise<string> {
        const home = this.hello?.home;
        if (!home || this.currentState !== 'connected') throw this.notConnected();
        const file = shellQuote(bulkFilePath(home, id));
        const result = await this.options.transport.run(`sh -c ${shellQuote(`cat ${file} && rm -f ${file}`)}`, {
            timeoutMs: BULK_TIMEOUT_MS,
            maxOutputBytes: bytes + 1
        });
        if (result.error) throw new Error(result.error.message);
        if (result.code !== 0) {
            const detail = result.stderr.trim().split('\n').at(-1) ?? '';
            throw new Error(
                `ShipWarden cannot read a large result on "${this.options.name}" (exit code ${result.code}). Try again.${detail ? ` ${detail}` : ''}`
            );
        }
        if (Buffer.byteLength(result.stdout) !== bytes) {
            throw new Error(`The large result from "${this.options.name}" is not complete. Try again.`);
        }
        return result.stdout;
    }

    /**
     * Writes the large params of a request to a bulk file on the host. The runtime reads the file and removes it.
     * @throws An `Error` when the host is not connected, when `ssh` fails, or when the host cannot write the file.
     */
    private async writeBulk(id: string, json: string): Promise<void> {
        const home = this.hello?.home;
        if (!home || this.currentState !== 'connected') throw this.notConnected();
        await this.upload(bulkFilePath(home, id), json);
    }

    private setState(state: HostConnectionState): void {
        if (state === this.currentState) return;
        this.currentState = state;
        this.options.onState?.(state, state === 'connected' ? undefined : this.lastError);
    }

    /**
     * Saves the difference between the clock of the host and the clock of this Mac, from the time in a `hello` answer.
     * The time of the host is at the middle of the request. An older runtime sends no time: the difference stays.
     */
    private setClock(hello: Partial<RuntimeHello> | undefined, sentAt: number): void {
        if (typeof hello?.now !== 'number' || !Number.isFinite(hello.now)) return;
        const receivedAt = Date.now();
        this.clockOffsetMs = Math.round(hello.now - (sentAt + receivedAt) / 2);
    }

    /** Returns a time of the clock of the host as a time of the clock of this Mac. */
    private toAppTime(hostTime: number): number {
        return hostTime - this.clockOffsetMs;
    }

    /** The error of a call while the host is not connected. */
    private notConnected(): Error {
        const state = HOST_CONNECTION_STATE_LABELS[this.currentState].toLowerCase();
        const reason = this.lastError ? ` ${this.lastError}` : '';
        return new Error(`The host "${this.options.name}" is ${state}. Try again when it is connected.${reason}`);
    }

    /** Gives the new connection to the PTY host client, one time. */
    private handOver(): MessageConnection {
        if (!this.connection || this.handedOver) throw this.notConnected();
        this.handedOver = true;
        return this.connection;
    }

    private async request(method: string, params: unknown[]): Promise<unknown> {
        const connection = this.connection;
        if (!connection || this.currentState !== 'connected') throw this.notConnected();
        return connection.sendRequest(method, ParameterStructures.byPosition, ...params);
    }

    /**
     * Keeps the sessions of a `list`, and records this host as their host in the router. A normal list only adds and
     * updates sessions: a list on a link that drops gives no sessions, and that must not clear the sessions that the
     * reconcile compares. Only the reconcile replaces them. A replace also removes the old router records of this host
     * ID, for example of a host that `SshHosts.sync` replaced.
     */
    private remember(sessions: TerminalSession[], replace = false): TerminalSession[] {
        const { router } = this.options;
        if (replace) {
            this.sessions.clear();
            router?.forgetHost(this.id);
        }
        const own = this.ownSessions(sessions);
        own.forEach(session => {
            this.sessions.set(session.id, session);
            router?.record(session.id, this);
        });
        return own;
    }

    /**
     * Returns the sessions of the host. A host that is not connected gives its last known sessions, so the tabs keep
     * their last screen. A list that fails or does not answer in time also gives them.
     */
    private async listSessions(): Promise<TerminalSession[]> {
        if (this.currentState !== 'connected') return [...this.sessions.values()];
        try {
            return this.remember(await withTimeout(this.listAll(), this.timing.listTimeoutMs, 'The host did not answer the list.'));
        } catch (error) {
            console.warn(`[hosts] The list of "${this.options.name}" failed: ${error instanceof Error ? error.message : String(error)}`);
            return [...this.sessions.values()];
        }
    }

    /** The sessions of the current daemon and of the outdated daemons. An outdated daemon that fails gives its last known sessions. */
    private async listAll(): Promise<TerminalSession[]> {
        // The last known sessions already have the sw-ssh:// paths.
        const lists = await Promise.all([
            this.client.list().then(list => this.toAppSessions(list)),
            ...[...this.outdated].map(daemon =>
                daemon.list().then(
                    list => this.toAppSessions(list),
                    () => [...this.sessions.values()].filter(session => this.outdatedOwners.get(session.id) === daemon)
                )
            )
        ]);
        return lists.flat();
    }

    /** Returns true when the session belongs to the Mac or to a different host. */
    private belongsToOther(id: string): boolean {
        return this.options.router?.belongsToOther(id, this.id) ?? false;
    }

    /** Returns the sessions of a list without the sessions that belong to the Mac or to a different host. */
    private ownSessions(sessions: TerminalSession[]): TerminalSession[] {
        return sessions.filter(session => {
            if (!this.belongsToOther(session.id)) return true;
            console.warn(`[hosts] "${this.options.name}" listed the session ${session.id} of a different host. The app ignores it.`);
            return false;
        });
    }

    /**
     * Sends the event of a session of this host. The event of an unknown session waits while a create or a connect is in
     * progress, because its session can come with the result. Otherwise the host drops it.
     */
    private gate(id: string, send: () => void): void {
        if (this.sessions.has(id)) {
            send();
            return;
        }
        if (this.waits > 0 && this.early.length < MAX_EARLY_EVENTS) this.early.push({ id, send });
    }

    /** Runs a create or a connect. After it, the host sends the held events of the known sessions. */
    private async whileWaiting<T>(run: () => Promise<T>): Promise<T> {
        this.waits++;
        try {
            return await run();
        } finally {
            this.waits--;
            const early = this.early;
            this.early = [];
            for (const event of early) {
                if (this.sessions.has(event.id)) event.send();
                else if (this.waits > 0) this.early.push(event);
            }
        }
    }

    /** Returns the client of the daemon that has the session. */
    private ownerOf(id: string): Pick<PtyHostClient, 'replay' | 'kill' | 'write' | 'resize'> {
        const daemon = this.outdatedOwners.get(id);
        return daemon && !daemon.isClosed ? daemon : this.client;
    }

    /**
     * Finds the daemons of older builds on the host (`docs/ssh-hosts-design.md`, section 4). The app keeps a link to each
     * daemon with running sessions, and returns these sessions with `hostOutdated`. It stops a daemon without running
     * sessions. An error does not stop the connect: the app then keeps the last known sessions of that daemon. When the
     * link of `opened` drops or the host stops, the function leaves no open link to a daemon. Else the daemon counts this
     * link as another app, and the next process does not show its sessions.
     */
    private async discoverOutdated(hello: RuntimeHello, token: string, opened: HostChannel): Promise<TerminalSession[]> {
        const { transport, name } = this.options;
        if (!transport.openBuild) return [];
        const result = await transport.run(`sh -c ${shellQuote(listSocketsScript(hello.home))}`, { timeoutMs: this.timing.attachTimeoutMs });
        if (result.error || result.code !== 0) {
            console.warn(`[hosts] ShipWarden cannot list the runtime sockets on "${name}": ${result.error?.message ?? result.stderr.trim()}`);
            return [];
        }
        const platform = hello.platform.split('-')[0] as NodeJS.Platform;
        const folder = (uid: number) => runtimeSocketFolder(hello.home, uid, maxSocketPathBytes(platform));
        const sessions: TerminalSession[] = [];
        for (const socket of parseSockets(result.stdout, folder, hello.buildId)) {
            if (this.channel !== opened) break;
            let daemon: OutdatedDaemon | undefined;
            try {
                const channel = await transport.openBuild(socket.buildId, socket.socketPath);
                if (this.channel !== opened) {
                    channel.close();
                    break;
                }
                daemon = new OutdatedDaemon({
                    buildId: socket.buildId,
                    channel,
                    token,
                    ...(this.options.appId ? { appId: this.options.appId } : {}),
                    ...(this.options.background ? { background: true } : {}),
                    events: this.hostEvents,
                    relay: connection => this.listenRelay(connection),
                    onClosed: closed => this.outdated.delete(closed)
                });
                this.checking = daemon;
                const listed = await withTimeout(daemon.list(), this.timing.attachTimeoutMs, `The runtime of build ${socket.buildId} did not answer.`);
                if (daemon.running.size === 0) {
                    // Only close the link. Without apps, the daemon stops after its idle time. Another app keeps it.
                    console.log(`[hosts] The runtime of build ${socket.buildId} on "${name}" has no running sessions. The app disconnects.`);
                    daemon.close();
                    continue;
                }
                const others = await withTimeout(daemon.otherApps(), this.timing.attachTimeoutMs, `The runtime of build ${socket.buildId} did not answer.`);
                if (others !== 0) {
                    // Another app uses this daemon, for example an app of another build on the same login. Its sessions
                    // are not outdated, and this app must not stop them.
                    console.log(`[hosts] Another app uses the runtime of build ${socket.buildId} on "${name}". The app does not show its sessions.`);
                    daemon.close();
                    continue;
                }
                // `dropLink` or the daemon can close the link just after the answer.
                if (daemon.isClosed) throw new Error('The link closed.');
                console.log(`[hosts] The runtime of build ${socket.buildId} on "${name}" has ${daemon.running.size} running sessions. It keeps them.`);
                this.outdated.add(daemon);
                for (const session of listed) {
                    this.outdatedOwners.set(session.id, daemon);
                    this.outdatedBuilds.set(session.id, socket.buildId);
                }
                sessions.push(...this.toAppSessions(listed));
            } catch (error) {
                daemon?.close();
                if (this.channel !== opened) break;
                // Keep the last known sessions of the daemon. The reconcile then does not report them as ended.
                sessions.push(...[...this.sessions.values()].filter(session => this.outdatedBuilds.get(session.id) === socket.buildId));
                console.warn(
                    `[hosts] No link to the runtime of build ${socket.buildId} on "${name}": ${error instanceof Error ? error.message : String(error)}`
                );
            } finally {
                if (this.checking === daemon) this.checking = undefined;
            }
        }
        return sessions;
    }

    private connectNow(): Promise<void> {
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
        this.connecting ??= this.whileWaiting(() => this.tryConnect()).finally(() => {
            this.connecting = undefined;
        });
        return this.connecting;
    }

    private async tryConnect(): Promise<void> {
        let channel: HostChannel | undefined;
        // The output that the app got before this try. Live chunks can arrive before the replay, so the replay compares
        // with this copy.
        const seen = new Map(this.seqs);
        if (this.everConnected) {
            this.held = new Map([...this.sessions.values()].filter(session => !session.exited).map(session => [session.id, []]));
        }
        try {
            // The open can install the runtime, which makes the token file. So the token comes after it.
            const { channel: opened, token } = await this.openChannel();
            channel = opened;
            this.token = token;
            this.channel = opened;
            this.connection = createMessageConnection(new StreamMessageReader(opened.output), new StreamMessageWriter(opened.input));
            this.listenRelay(this.connection);
            this.connection.onNotification(LSP_MESSAGE, (params: LspMessageParams) => this.lsp.receive(params));
            this.handedOver = false;
            void opened.closed.then(reason => this.onClosed(opened, reason));
            const connection = this.connection;
            // The list makes the client take the connection and send `hello` with the token.
            const hostSessions = await withTimeout(this.client.list(), this.timing.attachTimeoutMs, 'The runtime on the host did not answer.');
            // A second `hello` gives the facts of the host. It also shows that the link is still up after the list.
            const sentAt = Date.now();
            this.hello = await withTimeout(
                connection.sendRequest<RuntimeHello>(HostMethods.hello, { ...this.helloParams(), token }),
                this.timing.attachTimeoutMs,
                'The runtime on the host did not answer.'
            );
            this.setClock(this.hello, sentAt);
            // After the clock: the sessions have times of the host.
            const sessions = this.toAppSessions(hostSessions);
            if (this.channel !== opened) throw new Error(this.lastError ?? 'The connection closed.');
            const outdated = await this.discoverOutdated(this.hello, token, opened);
            if (this.channel !== opened) throw new Error(this.lastError ?? 'The connection closed.');
            const reconnect = this.everConnected;
            this.everConnected = true;
            this.failures = 0;
            this.lastError = undefined;
            this.setState('connected');
            this.schedulePing();
            this.rewatchAgentFiles();
            this.rewatchFiles();
            await this.reconcile([...sessions, ...outdated], reconnect, seen);
            this.options.onSessions?.([...this.sessions.values()]);
        } catch (error) {
            // The tabs ignore the chunks that they show already.
            this.releaseHeld();
            if (this.stopped) return;
            const previous = this.lastError;
            this.lastError = error instanceof Error ? error.message : String(error);
            // An offline host fails each 30 seconds. The log of the background helper has no size limit, so log each error one time.
            if (this.lastError !== previous) console.warn(`[hosts] ShipWarden cannot connect to "${this.options.name}": ${this.lastError}`);
            if (channel && this.channel === channel) this.dropLink();
            else channel?.close();
            this.scheduleRetry();
        }
    }

    /**
     * Opens the channel and reads the token. `stop` closes the channel at once, also during the token read.
     * @throws An `Error` when the open or the token read fails, or when the host stops. The channel is then closed.
     */
    private async openChannel(): Promise<{ channel: HostChannel; token: string }> {
        const opening = new AbortController();
        const { signal } = opening;
        this.opening = opening;
        let channel: HostChannel | undefined;
        const close = () => channel?.close();
        try {
            channel = await this.options.transport.open(signal);
            signal.throwIfAborted();
            signal.addEventListener('abort', close, { once: true });
            const token = await this.options.transport.token();
            signal.throwIfAborted();
            return { channel, token };
        } catch (error) {
            close();
            throw error;
        } finally {
            signal.removeEventListener('abort', close);
            if (this.opening === opening) this.opening = undefined;
        }
    }

    /** Closes the channel and the connection, and resets the client. It reports no exits: the host keeps the sessions. */
    private dropLink(): void {
        clearTimeout(this.pingTimer);
        const channel = this.channel;
        this.channel = undefined;
        this.connection?.dispose();
        this.connection = undefined;
        // The daemon stops the language servers of a connection that closes.
        this.lsp.linkDropped(this.lastError ?? `The app closed the connection to "${this.options.name}".`);
        this.client.reset();
        channel?.close();
        // The links to the outdated daemons use the same SSH connection. The next connect finds the daemons again.
        [...this.outdated].forEach(daemon => daemon.close());
        this.checking?.close();
        this.outdatedOwners.clear();
    }

    private onClosed(channel: HostChannel, reason: string): void {
        if (channel !== this.channel) return;
        this.lastError ??= reason;
        console.warn(`[hosts] The link to "${this.options.name}" dropped: ${reason}`);
        this.dropLink();
        if (this.stopped || this.connecting) {
            // A try that runs now fails and schedules the retry.
            return;
        }
        this.setState('reconnecting');
        this.scheduleRetry();
    }

    private scheduleRetry(): void {
        if (this.stopped || this.retryTimer) return;
        const delay = retryDelay(this.failures, this.timing);
        this.failures += 1;
        if (this.failures > this.timing.retryDelaysMs.length) {
            this.setState('offline');
        } else {
            this.setState(this.everConnected ? 'reconnecting' : 'connecting');
        }
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            void this.connectNow();
        }, delay);
    }

    private schedulePing(): void {
        clearTimeout(this.pingTimer);
        this.pingTimer = setTimeout(() => void this.ping(), this.timing.pingIntervalMs);
    }

    /**
     * The params of each `hello`: the token, the app ID, `cli` (or `background` in the helper), and the agent key when
     * agent forwarding is on. With the key, git on the host uses the forwarded SSH agent, for example for `git push`. With
     * `cli`, the `shipwarden` command of the host uses this daemon. `OutdatedDaemon` does not send `cli`.
     */
    private helloParams(): PtyHostHelloParams {
        const { agentKey, appId, background } = this.options;
        return { token: this.token, ...(background ? { background } : { cli: true }), ...(appId ? { appId } : {}), ...(agentKey ? { agentKey } : {}) };
    }

    /**
     * Adds the handlers of the relay requests to a connection to a daemon (`docs/ssh-hosts-design.md`, section 7). The
     * agents on the host send their MCP messages and their `shipwarden` commands through the relay socket of the daemon.
     * The client of the connection calls `listen` later.
     */
    private listenRelay(connection: MessageConnection): void {
        connection.onNotification(AGENT_FILE_CHANGED, (params: AgentFileChangedParams) => this.agentFileChanged(params));
        connection.onNotification(FILES_CHANGED, (params: FilesChangedParams) => this.filesChanged(params));
        connection.onRequest(RelayMethods.mcp, (params: RelayMcpParams, cancel: CancellationToken) => this.relayMcp(params, cancel, connection));
        connection.onRequest(
            RelayMethods.cli,
            (params: RelayCliParams, cancel: CancellationToken): Promise<unknown> => this.relayCli(params, cancel, connection)
        );
    }

    /**
     * Gives a `relay/mcp` request to the MCP server of the app, with the token of the session. A notification gets null.
     * When the agent goes away, the runtime cancels the request, and the tool stops its work. When the link drops, the
     * tool stops too, for example a write tool that waits for an approval. The runtime then gives the agent the "not
     * connected" error, so the change must not occur after an approval.
     */
    private async relayMcp(params: RelayMcpParams, cancel: CancellationToken, connection: MessageConnection): Promise<unknown> {
        const message = params?.message;
        const answer = await withRelaySignal(cancel, connection, signal =>
            this.options.mcp ? this.options.mcp(typeof params?.token === 'string' ? params.token : '', message, signal) : this.mcpUnavailable(message)
        );
        return answer ?? null;
    }

    /** The answer to an MCP message when the app has no MCP server for the host. A notification gets no answer. */
    private mcpUnavailable(message: unknown): unknown {
        const id = message && typeof message === 'object' && 'id' in message ? (message as { id: unknown }).id : undefined;
        if (id === undefined || id === null) return undefined;
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `The ShipWarden MCP tools are not available on the host "${this.options.name}".` } };
    }

    /**
     * Writes the MCP config file of a new agent session on the host (`docs/ssh-hosts-design.md`, section 7). The file has
     * mode 0600 and the full path of `swr`.
     * @throws An `Error` when the host is not connected.
     */
    async writeMcpConfig(agent: HookAgent, token: string): Promise<RuntimeMcpConfig> {
        return (await this.request(McpConfigMethods.write, [{ agent, token }])) as RuntimeMcpConfig;
    }

    /**
     * Removes the MCP config file of a session on the host.
     * @throws An `Error` when the host is not connected.
     */
    async removeMcpConfig(configFile: string): Promise<void> {
        await this.request(McpConfigMethods.remove, [configFile]);
    }

    /**
     * Gives a `relay/cli` request to the CLI server of the app, with the `cwd` as the `sw-ssh://` path of this host. The
     * request runs with the same handler and the same approvals as a local request. When the CLI goes away or the link
     * drops, the command stops, as for an MCP tool call.
     */
    private async relayCli(params: RelayCliParams, cancel: CancellationToken, connection: MessageConnection): Promise<CliResponse> {
        const { cli } = this.options;
        if (!cli) {
            return { ok: false, error: { code: 'failed', message: `The shipwarden command is not available on the host "${this.options.name}".` } };
        }
        const request = relayedCliRequest(params?.request, this.options.id);
        const host: CliRelayHost = { id: this.options.id, name: this.options.name };
        return withRelaySignal(cancel, connection, signal => cli(request, host, signal));
    }

    /**
     * Sends a `hello`. Without an answer in time, the link is down: the host closes the channel and connects again.
     * Returns true when the answer came on the current link.
     */
    private async ping(): Promise<boolean> {
        const connection = this.connection;
        const channel = this.channel;
        if (!connection || !channel || this.currentState !== 'connected') return false;
        clearTimeout(this.pingTimer);
        try {
            const sentAt = Date.now();
            const hello = await withTimeout(
                connection.sendRequest<RuntimeHello>(HostMethods.hello, this.helloParams()),
                this.timing.pingTimeoutMs,
                `The host did not answer in ${Math.round(this.timing.pingTimeoutMs / 1000)} seconds.`
            );
            // The clock of the host can change, for example after a sync with a time server.
            if (this.channel !== channel) return false;
            this.setClock(hello, sentAt);
            this.schedulePing();
            return true;
        } catch (error) {
            if (this.channel !== channel) return false;
            this.lastError = error instanceof Error ? error.message : String(error);
            // The close of the channel starts the reconnect.
            channel.close();
            this.onClosed(channel, this.lastError);
            return false;
        }
    }

    /**
     * Compares the sessions after a reconnect with the sessions before it. The app gets:
     * - an exit for each session that ended while the link was down,
     * - the last agent state of each session whose state changed, one time, so the page shows the notifications that it
     *   missed (for example a "Waiting for approval" from the night),
     * - the replay of each open session with output that it did not get.
     */
    private async reconcile(sessions: TerminalSession[], reconnect: boolean, seen: ReadonlyMap<string, number>): Promise<void> {
        const before = new Map(this.sessions);
        sessions = this.remember(sessions, true);
        if (!reconnect) return;
        const { events } = this.options;
        const now = new Map(sessions.map(session => [session.id, session]));
        const open: string[] = [];
        for (const [id, old] of before) {
            const session = now.get(id);
            if (!session) {
                // The daemon restarted, for example after a reboot of the host. The session does not exist now.
                if (!old.exited) events.exit(id, -1);
                this.seqs.delete(id);
                this.options.router?.forget(id);
                continue;
            }
            if (session.exited) {
                if (!old.exited) events.exit(id, session.exitCode ?? -1);
                continue;
            }
            open.push(id);
            if (
                session.agentState &&
                (session.agentState !== old.agentState || session.agentMessage !== old.agentMessage || session.agentWaitFor !== old.agentWaitFor)
            ) {
                events.agentState(id, {
                    state: session.agentState,
                    ...(session.agentMessage ? { message: session.agentMessage } : {}),
                    ...(session.agentWaitFor ? { waitFor: session.agentWaitFor } : {}),
                    ...(session.agentModel ? { model: session.agentModel } : {}),
                    ...(session.agentTranscript ? { transcript: session.agentTranscript } : {}),
                    at: session.agentStateAt ?? Date.now()
                });
            }
        }
        for (const id of open) {
            let shown = seen.get(id) ?? -1;
            try {
                const replay = await this.ownerOf(id).replay(id);
                if (replay.seq > shown) {
                    shown = replay.seq;
                    this.seqs.set(id, replay.seq);
                    this.options.replay?.(id, replay);
                }
            } catch (error) {
                console.warn(`[hosts] No replay of ${id} on "${this.options.name}": ${error instanceof Error ? error.message : String(error)}`);
            }
            this.releaseHeld(id, shown);
        }
        this.releaseHeld();
    }

    /**
     * Sends the held live chunks of a session that are newer than `shown`, and stops to hold its chunks. Without a
     * session, it does this for all sessions.
     */
    private releaseHeld(id?: string, shown = -1): void {
        const held = this.held;
        if (!held) return;
        const ids = id === undefined ? [...held.keys()] : [id];
        for (const sessionId of ids) {
            const chunks = held.get(sessionId);
            held.delete(sessionId);
            for (const [data, seq] of chunks ?? []) {
                if (seq <= shown) continue;
                this.seqs.set(sessionId, seq);
                this.options.events.data(sessionId, data, seq);
            }
        }
        if (held.size === 0 && this.held === held) this.held = undefined;
    }
}
