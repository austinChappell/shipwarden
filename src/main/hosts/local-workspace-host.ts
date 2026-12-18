import { isRemoteWorkspacePath, LOCAL_HOST } from '@shared/workspace-path';
import type { HostTerminals, HostWorktrees, WorkspaceHost } from './workspace-host';

/** The terminal methods that do not return a Promise. A guard of these methods throws. The other methods reject. */
const SYNC_TERMINAL_METHODS = new Set(['write', 'resize', 'isConnected']);

/** Returns the first argument that is a `sw-ssh://` path. It looks in strings, in arrays, and in the fields of objects. */
function remotePathIn(args: readonly unknown[]): string | undefined {
    for (const arg of args) {
        if (typeof arg === 'string') {
            if (isRemoteWorkspacePath(arg)) return arg;
        } else if (Array.isArray(arg)) {
            const found = remotePathIn(arg);
            if (found) return found;
        } else if (arg && typeof arg === 'object') {
            const found = remotePathIn(Object.values(arg));
            if (found) return found;
        }
    }
    return undefined;
}

/**
 * Wraps the methods of a local service. A call with a `sw-ssh://` path fails and does not get to the service.
 * A method that returns a Promise gives a rejected Promise. The methods in `syncMethods` throw.
 */
export function localOnly<T extends object>(target: T, group: string, syncMethods: ReadonlySet<string> = new Set()): T {
    const wrappers = new Map<PropertyKey, unknown>();
    return new Proxy(target, {
        get(object, key) {
            const value: unknown = Reflect.get(object, key, object);
            if (typeof value !== 'function') return value;
            let wrapper = wrappers.get(key);
            if (!wrapper) {
                wrapper = (...args: unknown[]) => {
                    const remote = remotePathIn(args);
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
        this.terminals = localOnly(services.terminals, 'terminals', SYNC_TERMINAL_METHODS);
        this.worktrees = localOnly(services.worktrees, 'worktrees');
    }
}
