import { isRemoteWorkspacePath, LOCAL_HOST } from '@shared/workspace-path';
import type { HostChanges, HostCheckpoints, HostTerminals, HostWorktrees, WorkspaceHost } from './workspace-host';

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
 * The services of this Mac. It uses the PTY host client, the worktree service, the git changes service, and the
 * checkpoint functions of the app, with no change in behavior.
 */
export class LocalWorkspaceHost implements WorkspaceHost {
    readonly id = LOCAL_HOST;
    readonly state = 'connected' as const;
    readonly terminals: HostTerminals;
    readonly worktrees: HostWorktrees;
    readonly changes: HostChanges;
    readonly checkpoints: HostCheckpoints;

    constructor(services: { terminals: HostTerminals; worktrees: HostWorktrees; changes: HostChanges; checkpoints: HostCheckpoints }) {
        this.terminals = localOnly(services.terminals, 'terminals', TERMINAL_PATHS, SYNC_TERMINAL_METHODS);
        this.worktrees = localOnly(services.worktrees, 'worktrees', WORKTREE_PATHS);
        this.changes = localOnly(services.changes, 'git changes', CHANGES_PATHS);
        this.checkpoints = localOnly(services.checkpoints, 'checkpoints', CHECKPOINT_PATHS);
    }
}
