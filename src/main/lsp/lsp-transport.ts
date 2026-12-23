import type { MessageConnection } from 'vscode-jsonrpc/node';
import type { ServerCommand } from './servers';

/** How a language server stopped. */
export interface LspServerExit {
    code: number | null;
    signal: string | null;
    /** Why the server did not start, for example "spawn gopls ENOENT". Undefined for a server that started. */
    startError?: string;
    /** Why the app lost the server, for example because the link to the SSH host dropped. The server has no fault. */
    lost?: string;
    /**
     * Why the app stopped the server itself: a message to or from the server was lost, but the host is still connected. The
     * user must see this reason, because no reconnect starts the server again.
     */
    failed?: string;
}

/** What `LspTransport.start` starts. */
export interface LspServerStart {
    /** The worktree root on the host. The server runs in this folder. */
    root: string;
    /** The language of the server. An SSH host finds the command from it, so the app sends no command to the host. */
    languageId: string;
    /** The command from `resolve`. */
    command: ServerCommand;
    /** Gets each part of the text that the server writes to stderr. */
    onStderr(text: string): void;
}

/** A language server process on a host. */
export interface LspServerProcess {
    /** The connection to the server. The caller adds its handlers, calls `listen`, and disposes the connection. */
    readonly connection: MessageConnection;
    /**
     * Resolves when the server stopped and its stderr is complete, or when the server cannot start. It never rejects.
     */
    readonly exit: Promise<LspServerExit>;
    /** Stops the process. The caller sends the LSP "shutdown" request and the "exit" notification before this call. */
    stop(): void;
}

/** Starts and stops the language servers of one host. The paths are paths on that host. */
export interface LspTransport {
    /** Returns the command of the server for the language, or undefined when the server is not installed on the host. */
    resolve(languageId: string, root: string): Promise<ServerCommand | undefined>;
    /** Starts a language server. A command that cannot start gives a process with a `startError` in `exit`. */
    start(options: LspServerStart): Promise<LspServerProcess>;
}
