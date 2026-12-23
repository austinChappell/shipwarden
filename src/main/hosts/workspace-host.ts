import type { HostConnectionState } from '@shared/hosts';
import type { CreateTerminalOptions, TerminalReplay, TerminalSession } from '@shared/terminal';
import type { LOCAL_HOST } from '@shared/workspace-path';
import type { HostAgentFiles } from '../agents/agent-files';
import type { FileService } from '../files/file-service';
import type { CheckpointApi } from '../git/checkpoints';
import type { GitChangesService } from '../git/git-changes-service';
import type { LspTransport } from '../lsp/lsp-transport';
import type { ServerInstallTarget } from '../lsp/server-install';
import type { GitWorktreeService } from '../worktrees/git-worktree-service';

/**
 * The public methods of `T`, with each result as a Promise. A method of a remote host sends a request and waits for the
 * answer, so each result is a Promise. The other members of `T` are not in this type.
 */
export type Remote<T> = {
    [K in keyof T as T[K] extends (...args: never[]) => unknown ? K : never]: T[K] extends (...args: infer A) => infer R
        ? (...args: A) => Promise<Awaited<R>>
        : never;
};

/** The terminal functions of one host. `PtyHostClient` has this shape. */
export interface HostTerminals {
    create(options: CreateTerminalOptions, env: NodeJS.ProcessEnv): Promise<TerminalSession>;
    /** The sessions of the host. */
    list(): Promise<TerminalSession[]>;
    replay(id: string): Promise<TerminalReplay>;
    kill(id: string): Promise<void>;
    /** Stops all sessions in the worktree. */
    killWorktree(worktreePath: string): Promise<void>;
    write(id: string, data: string): void;
    resize(id: string, cols: number, rows: number): void;
    /** True when the app has a connection to the terminal process of the host. */
    isConnected(): boolean;
}

/** The worktree and branch functions of one host. */
export type HostWorktrees = Remote<GitWorktreeService>;

/** The git changes of the worktrees of one host: status, diffs, commit, push, and rebase. */
export type HostChanges = Remote<GitChangesService>;

/** One question to an agent in print mode on a host (`ask_agent`). */
export interface HostAskRun {
    /** The print-mode command, from `printCommand`. */
    command: string;
    /** The prompt. The agent reads it on stdin. */
    prompt: string;
    timeoutMs: number;
    /** Stops the agent when it aborts. */
    signal?: AbortSignal;
}

/** The questions to agents in print mode on one host. */
export interface HostAsk {
    /**
     * Runs the agent in the folder of the host and returns its answer.
     * @throws An `Error` when the host is not connected, or when the agent fails, times out, or gives no answer.
     */
    run(folder: string, run: HostAskRun): Promise<string>;
}

/** The checkpoints of the agent turns of one host. */
export type HostCheckpoints = Remote<CheckpointApi>;

/**
 * The watches of the worktree folders of one host. The file explorer uses them to update itself when an agent changes
 * files. Each `watch` needs one `unwatch`. The app sends the changes on `files:changed`.
 */
export interface HostFileWatch {
    /** Starts a watch of the folder. A second call for the same folder adds one user to the watch. */
    watch(root: string): Promise<void>;
    /** Removes one user of the watch of the folder. The watch stops when it has no users. */
    unwatch(root: string): Promise<void>;
}

/** The files of the worktrees of one host: the file explorer, the editor, the search, and the watches. */
export type HostFiles = Remote<FileService> & HostFileWatch;

/**
 * The services of one machine that has worktrees (`docs/ssh-hosts-design.md`, section 8).
 * This version has the terminals, the worktrees, the git changes, the checkpoints, the files, and the
 * language servers.
 */
export interface WorkspaceHost {
    /** `local` for this Mac. Else the ID of an entry in `hosts.json`. */
    readonly id: typeof LOCAL_HOST | (string & {});
    readonly state: HostConnectionState;
    /** The home folder of the user on an SSH host, when the host was connected one time. The local host has none. */
    readonly home?: string;
    readonly terminals: HostTerminals;
    readonly worktrees: HostWorktrees;
    readonly changes: HostChanges;
    readonly checkpoints: HostCheckpoints;
    /** The files of the worktrees. Do not use it for the data folders of the agents. `agentFiles` has them. */
    readonly files: HostFiles;
    /** Starts and stops the language servers of the worktrees. `LspManager` uses it. */
    readonly lsp: LspTransport;
    /**
     * Returns the target for `ServerInstaller` to install a language server on an SSH host. The local host has none:
     * `ServerInstaller` then installs on this Mac.
     * @throws An `Error` when the host is not connected.
     */
    serverInstallTarget?(): ServerInstallTarget;
    /**
     * The files in the data folders of the agents of an SSH host: the transcripts of the chat, the token counter, the
     * search index, and the pinned and the recent sessions. The local host has none: the readers read the files of
     * this Mac directly.
     */
    readonly agentFiles?: HostAgentFiles;
    /**
     * Runs agents in print mode in the worktrees of an SSH host, for `ask_agent`. The local host has none: the app runs
     * the agent on this Mac with `AskAgentRunner`.
     */
    readonly ask?: HostAsk;
}

/** All hosts of the app. */
export interface WorkspaceHosts {
    /** The host of this Mac. */
    readonly local: WorkspaceHost;
    /**
     * Returns the host of a repository or worktree path, and the path on that host.
     * @throws An `Error` when the path is not valid, or when the app has no host with the ID of the path.
     */
    resolve(pathOrUri: string): { host: WorkspaceHost; path: string };
    /** Returns the host of a terminal session. */
    ofSession(sessionId: string): WorkspaceHost;
    /** All hosts, the local host first. */
    all(): WorkspaceHost[];
}
