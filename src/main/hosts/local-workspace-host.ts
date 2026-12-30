import { isRemoteWorkspacePath, LOCAL_HOST } from '@shared/workspace-path';
import type { FileWatcher } from '../files/file-watcher';
import type { HostChanges, HostCheckpoints, HostFiles, HostTerminals, HostWorktrees, Remote, WorkspaceHost } from './workspace-host';
import type { FileService } from '../files/file-service';
import type { LspTransport } from '../lsp/lsp-transport';

/**
 * For each method of a service, a function that returns the path arguments of a call. The guard checks only these
 * values. It does not check the other arguments, because a user can type a `sw-ssh://` path in terminal input or in a
 * prompt. A method that has no path argument returns an empty array.
 */
export type PathArgs<T> = {
    [K in keyof T]-?: T[K] extends (...args: infer A) => unknown ? (...args: A) => readonly (string | undefined)[] : never;
};

/** The path arguments of the terminal methods. `write`, `resize`, `kill`, and `replay` get a session ID, not a path. */
const TERMINAL_PATHS: PathArgs<HostTerminals> = {
    create: options => [options.cwd, options.worktreePath],
    list: () => [],
    replay: () => [],
    kill: () => [],
    killWorktree: worktreePath => [worktreePath],
    write: () => [],
    resize: () => [],
    isConnected: () => []
};

/** The path arguments of the worktree methods. Branch names, refs, and settings are not paths. */
export const WORKTREE_PATHS: PathArgs<HostWorktrees> = {
    list: repoPath => [repoPath],
    withDates: worktrees => worktrees.map(worktree => worktree.path),
    create: (options, parentFolder) => [options.repoPath, parentFolder],
    branches: repoPath => [repoPath],
    remove: (repoPath, worktreePath) => [repoPath, worktreePath],
    branchDetails: repoPath => [repoPath],
    checkoutBranch: repoPath => [repoPath],
    pullBranch: repoPath => [repoPath],
    deleteBranch: repoPath => [repoPath],
    deleteBranches: repoPath => [repoPath],
    deleteRemoteBranch: repoPath => [repoPath],
    uncommittedChanges: worktreePath => [worktreePath],
    ignoredMatches: repoPath => [repoPath],
    previewCopy: repoPath => [repoPath],
    copyIgnored: (repoPath, worktreePath) => [repoPath, worktreePath],
    clone: parentFolder => [parentFolder]
};

/** The path arguments of the git changes methods. The first argument is the worktree. `worktreeFiles` gets the repository. */
export const CHANGES_PATHS: PathArgs<HostChanges> = {
    fetch: worktree => [worktree],
    status: worktree => [worktree],
    rebaseState: worktree => [worktree],
    stage: worktree => [worktree],
    unstage: worktree => [worktree],
    contents: worktree => [worktree],
    conflictContents: worktree => [worktree],
    takeConflictSide: worktree => [worktree],
    resetConflict: worktree => [worktree],
    branchDiff: worktree => [worktree],
    branchContents: worktree => [worktree],
    blame: worktree => [worktree],
    fileHistory: worktree => [worktree],
    commitFileContents: worktree => [worktree],
    commit: worktree => [worktree],
    log: worktree => [worktree],
    lastMessage: worktree => [worktree],
    discard: worktree => [worktree],
    pull: worktree => [worktree],
    commitDraftInput: worktree => [worktree],
    pullRequestDraftInput: worktree => [worktree],
    pullRequestTemplate: worktree => [worktree],
    worktreeFiles: (repo, worktrees) => [repo, ...worktrees.map(worktree => worktree.path)],
    defaultBranch: worktree => [worktree],
    repoCommand: worktree => [worktree],
    rebase: worktree => [worktree],
    rebaseCheck: worktree => [worktree],
    rebaseContinue: worktree => [worktree],
    rebaseSkip: worktree => [worktree],
    rebaseAbort: worktree => [worktree],
    rebaseConflictInput: worktree => [worktree],
    pushWithLease: worktree => [worktree],
    push: worktree => [worktree]
};

/** The path arguments of the checkpoint functions. A ref, a session, and the options are not paths. */
export const CHECKPOINT_PATHS: PathArgs<HostCheckpoints> = {
    create: cwd => [cwd],
    list: cwd => [cwd],
    preview: cwd => [cwd],
    rewind: cwd => [cwd],
    removeWorktree: (repo, worktree) => [repo, worktree],
    prune: repo => [repo]
};

/**
 * The path arguments of the file methods. The root of each method is a path. `readExternal` gets an absolute path, and
 * the sources of `copyIn` are absolute paths. The other arguments are relative to the root.
 */
export const FILE_PATHS: PathArgs<HostFiles> = {
    listDirectory: root => [root],
    listFiles: root => [root],
    searchContents: root => [root],
    info: root => [root],
    readFile: root => [root],
    readRange: root => [root],
    readExternal: absolutePath => [absolutePath],
    writeFile: root => [root],
    saveFile: root => [root],
    checkCreate: root => [root],
    checkMove: root => [root],
    createFile: root => [root],
    createFolder: root => [root],
    move: root => [root],
    delete: root => [root],
    copyIn: (root, sources) => [root, ...sources],
    watch: root => [root],
    unwatch: root => [root]
};

/** The path arguments of the language server methods. The environment and the arguments of a command are not paths of a worktree. */
export const LSP_PATHS: PathArgs<LspTransport> = {
    resolve: (_languageId, root) => [root],
    start: options => [options.root]
};

/** Returns the files group of this Mac. It calls the file service and the file watcher with no change in behavior. */
export function localFiles(files: Remote<FileService>, watcher: Pick<FileWatcher, 'start' | 'stop'>): HostFiles {
    return {
        listDirectory: (root, directory) => files.listDirectory(root, directory),
        listFiles: root => files.listFiles(root),
        searchContents: (root, query, caseSensitive) => files.searchContents(root, query, caseSensitive),
        info: (root, file) => files.info(root, file),
        readFile: (root, file) => files.readFile(root, file),
        readRange: (root, file, start, length) => files.readRange(root, file, start, length),
        readExternal: absolutePath => files.readExternal(absolutePath),
        writeFile: (root, file, content) => files.writeFile(root, file, content),
        saveFile: (root, file, content, expected) => files.saveFile(root, file, content, expected),
        checkCreate: (root, target) => files.checkCreate(root, target),
        checkMove: (root, from, to) => files.checkMove(root, from, to),
        createFile: (root, file) => files.createFile(root, file),
        createFolder: (root, folder) => files.createFolder(root, folder),
        move: (root, from, to) => files.move(root, from, to),
        delete: (root, paths) => files.delete(root, paths),
        copyIn: (root, sources, directory) => files.copyIn(root, sources, directory),
        watch: async root => watcher.start(root),
        unwatch: async root => watcher.stop(root)
    };
}

/** The terminal methods that do not return a Promise. A guard of these methods throws. The other methods reject. */
const SYNC_TERMINAL_METHODS = new Set(['write', 'resize', 'isConnected']);

/**
 * Wraps the methods of a local service. A call with a `sw-ssh://` path in a path argument fails and does not get to the
 * service. `paths` gives the path arguments of each method. A method that returns a Promise gives a rejected Promise.
 * The methods in `syncMethods` throw.
 */
export function localOnly<T extends object>(target: T, group: string, paths: Partial<PathArgs<T>>, syncMethods: ReadonlySet<string> = new Set()): T {
    const wrappers = new Map<PropertyKey, unknown>();
    return new Proxy(target, {
        get(object, key) {
            const value: unknown = Reflect.get(object, key, object);
            if (typeof value !== 'function') return value;
            let wrapper = wrappers.get(key);
            if (!wrapper) {
                const pathsOf = (paths as Record<PropertyKey, ((...args: unknown[]) => readonly (string | undefined)[]) | undefined>)[key];
                wrapper = (...args: unknown[]) => {
                    const remote = pathsOf?.(...args).find(arg => typeof arg === 'string' && isRemoteWorkspacePath(arg));
                    if (remote !== undefined) {
                        const error = new Error(`The local ${group} cannot use the path "${remote}". This path is on an SSH host.`);
                        if (syncMethods.has(String(key))) throw error;
                        return Promise.reject(error);
                    }
                    return (value as (...params: unknown[]) => unknown).apply(object, args);
                };
                wrappers.set(key, wrapper);
            }
            return wrapper;
        }
    });
}

/**
 * The services of this Mac. It uses the PTY host client, the worktree service, the git changes service, the checkpoint
 * functions, the files group (`localFiles`), and the language server transport of the app, with no change in behavior.
 */
export class LocalWorkspaceHost implements WorkspaceHost {
    readonly id = LOCAL_HOST;
    readonly state = 'connected' as const;
    readonly terminals: HostTerminals;
    readonly worktrees: HostWorktrees;
    readonly changes: HostChanges;
    readonly checkpoints: HostCheckpoints;
    readonly files: HostFiles;
    readonly lsp: LspTransport;

    constructor(services: {
        terminals: HostTerminals;
        worktrees: HostWorktrees;
        changes: HostChanges;
        checkpoints: HostCheckpoints;
        files: HostFiles;
        lsp: LspTransport;
    }) {
        this.terminals = localOnly(services.terminals, 'terminals', TERMINAL_PATHS, SYNC_TERMINAL_METHODS);
        this.worktrees = localOnly(services.worktrees, 'worktrees', WORKTREE_PATHS);
        this.changes = localOnly(services.changes, 'git changes', CHANGES_PATHS);
        this.checkpoints = localOnly(services.checkpoints, 'checkpoints', CHECKPOINT_PATHS);
        this.files = localOnly(services.files, 'files', FILE_PATHS);
        this.lsp = localOnly(services.lsp, 'language servers', LSP_PATHS);
    }
}
