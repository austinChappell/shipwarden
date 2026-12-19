import { isRemoteWorkspacePath, LOCAL_HOST } from '@shared/workspace-path';
import type { HostTerminals, HostWorktrees, WorkspaceHost } from './workspace-host';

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
    copyIgnored: (repoPath, worktreePath) => [repoPath, worktreePath]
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

/** The services of this Mac. It uses the PTY host client and the worktree service of the app, with no change in behavior. */
export class LocalWorkspaceHost implements WorkspaceHost {
    readonly id = LOCAL_HOST;
    readonly state = 'connected' as const;
    readonly terminals: HostTerminals;
    readonly worktrees: HostWorktrees;

    constructor(services: { terminals: HostTerminals; worktrees: HostWorktrees }) {
        this.terminals = localOnly(services.terminals, 'terminals', TERMINAL_PATHS, SYNC_TERMINAL_METHODS);
        this.worktrees = localOnly(services.worktrees, 'worktrees', WORKTREE_PATHS);
    }
}
