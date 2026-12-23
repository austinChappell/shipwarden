import type { ServerCapabilities } from 'vscode-languageserver-protocol';

/** Returns the worktree root in the key of a server (`LspServerInfo.key`). */
export function rootOfServerKey(key: string): string {
    return key.slice(key.indexOf(':') + 1);
}

/** A running language server for one worktree. */
export interface LspServerInfo {
    /** A unique key: "<server id>:<worktree root>". */
    key: string;
    serverId: string;
    root: string;
    capabilities: ServerCapabilities;
}

/** How ShipWarden can install a missing language server into its own folder. */
export interface LspInstallPlan {
    /** What the install does, for the dialog that asks the user. */
    description: string;
    /** The URL of the download, or the command that ShipWarden runs. */
    source: string;
    /** The folder that receives the server. For an SSH host, it is a folder on the host. */
    folder: string;
}

/** A language server that a worktree needs, but that is not installed. */
export interface LspMissingServer {
    serverId: string;
    /** The name that the UI shows, for example "rust-analyzer". */
    name: string;
    /** The SSH host that needs the server. Undefined for this Mac. */
    host?: { id: string; name: string };
    /** The install that ShipWarden can do. Undefined when ShipWarden cannot install the server. */
    install?: LspInstallPlan;
    /** Why ShipWarden cannot install the server, for example "Go is not in the PATH". */
    unavailable?: string;
}

/** The state of an install of a language server. */
export interface LspInstallState {
    serverId: string;
    /** The ID of the SSH host that receives the server. Undefined for this Mac. */
    hostId?: string;
    status: 'running' | 'done' | 'error';
    /** The current step, for example "Downloading". */
    step?: string;
    /** The part of the download that is complete, from 0 to 1. Undefined when the size is not known. */
    progress?: number;
    /** The error text when the status is "error". */
    error?: string;
}

/**
 * A language server that stopped, but ShipWarden did not stop it.
 * The UI shows a banner in the files of the server. ShipWarden does not start the server again until the user clicks "Try again".
 */
export interface LspServerCrash {
    serverId: string;
    /** The name that the UI shows, for example "Sorbet or ruby-lsp". */
    name: string;
    root: string;
    /** The languages of the server. The banner shows in the files of these languages. */
    languages: string[];
    /** The command line that started the server. */
    command: string;
    /** Why the server stopped, for example "exit code 1". */
    reason: string;
    /** The last lines that the server wrote to stderr. Empty when the server wrote nothing. */
    output: string;
}

/** The method of the message that tells the UI about an `LspServerCrash`. */
export const SERVER_CRASHED = 'shipwarden/serverCrashed';

/** Returns the last `maxLines` lines of the text, with at most `maxChars` characters. */
export function lastLines(text: string, maxLines: number, maxChars = 8000): string {
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
        lines.pop();
    }
    const tail = lines.slice(-maxLines).join('\n');
    return tail.length > maxChars ? `…${tail.slice(tail.length - maxChars)}` : tail;
}

/** Returns why a process stopped, for example "exit code 1" or "signal SIGKILL". */
export function exitReason(code: number | null, signal: string | null): string {
    if (code !== null) {
        return `exit code ${code}`;
    }
    return signal ? `signal ${signal}` : 'no exit code';
}

/** A notification or request from a language server that the UI must handle. */
export interface LspServerMessage {
    key: string;
    method: string;
    params: unknown;
    /** Set when the server waits for a result. The UI sends the result with `lsp.respond`. */
    id?: number;
}

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
    ts: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    tsx: 'typescriptreact',
    js: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    jsx: 'javascriptreact',
    rs: 'rust',
    py: 'python',
    pyi: 'python',
    go: 'go',
    rb: 'ruby',
    rbi: 'ruby',
    rake: 'ruby',
    gemspec: 'ruby',
    ru: 'ruby'
};

/** The files without an extension that a language server supports, by file name. */
const LANGUAGE_BY_FILE_NAME: Record<string, string> = {
    Gemfile: 'ruby',
    Rakefile: 'ruby',
    Guardfile: 'ruby'
};

/** Returns the LSP language ID for a file path, or undefined when no language server supports the file. */
export function lspLanguageId(path: string): string | undefined {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.');
    if (dot <= 0) {
        return LANGUAGE_BY_FILE_NAME[name];
    }
    // Declaration files such as "index.d.ts" are TypeScript.
    return LANGUAGE_BY_EXTENSION[name.slice(dot + 1).toLowerCase()];
}

/**
 * Returns the worktree root that contains the absolute path.
 * When roots are nested, the longest root wins.
 */
export function rootForPath(roots: readonly string[], path: string): string | undefined {
    let best: string | undefined;
    for (const root of roots) {
        if ((path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`)) && (!best || root.length > best.length)) {
            best = root;
        }
    }
    return best;
}

/** A content change with its offset in the old text. */
export interface OffsetChange {
    rangeOffset: number;
}

/**
 * Sorts the changes of one edit so that the change with the largest offset comes first.
 * The changes of one edit do not overlap and use offsets in the old text.
 * A server applies them in order, so the last change must come first. Then the earlier offsets stay correct.
 */
export function sortChangesForLsp<T extends OffsetChange>(changes: readonly T[]): T[] {
    return [...changes].sort((a, b) => b.rangeOffset - a.rangeOffset);
}
