import type { BranchDetails } from '@shared/branches';
import type { Worktree } from '@shared/worktrees';
import { isRemoteWorkspacePath, LOCAL_HOST, workspacePath } from '@shared/workspace-path';
import { WORKTREE_METHODS } from '../host-runtime/protocol';
import type { HostWorktrees, WorkspaceHost, WorkspaceHosts } from './workspace-host';

const METHODS: ReadonlySet<string> = new Set(WORKTREE_METHODS);

/** Returns the first repository or worktree path in the arguments of a worktree method. */
function firstPath(args: readonly unknown[]): string | undefined {
    const first = args[0];
    if (typeof first === 'string') return first;
    if (Array.isArray(first)) return (first[0] as Worktree | undefined)?.path;
    if (first && typeof first === 'object' && typeof (first as { repoPath?: unknown }).repoPath === 'string') {
        return (first as { repoPath: string }).repoPath;
    }
    return undefined;
}

/**
 * Changes each path in the arguments to the path on the host. All paths must be on the same host.
 * @throws An `Error` when a path is on a different host.
 */
function argsOnHost(hosts: WorkspaceHosts, host: WorkspaceHost, args: readonly unknown[]): unknown[] {
    const onHost = (value: string): string => {
        const resolved = hosts.resolve(value);
        if (resolved.host.id !== host.id) {
            throw new Error(`The path "${value}" is not on the host of the repository. Use paths of one host in one call.`);
        }
        return resolved.path;
    };
    return args.map(arg => {
        if (typeof arg === 'string') return isRemoteWorkspacePath(arg) ? onHost(arg) : arg;
        if (Array.isArray(arg)) {
            return arg.map(item =>
                item && typeof item === 'object' && typeof (item as Worktree).path === 'string' ? { ...item, path: onHost((item as Worktree).path) } : item
            );
        }
        if (arg && typeof arg === 'object' && typeof (arg as { repoPath?: unknown }).repoPath === 'string') {
            return { ...arg, repoPath: onHost((arg as { repoPath: string }).repoPath) };
        }
        return arg;
    });
}

/** Changes the paths in the result of a worktree method to `sw-ssh://` URIs of the host. Only these methods return paths. */
function resultFromHost(method: string, hostId: string, result: unknown): unknown {
    const uri = (path: string) => workspacePath({ host: hostId, path });
    const worktree = (item: Worktree): Worktree => ({ ...item, path: uri(item.path) });
    switch (method) {
        case 'list':
        case 'withDates':
            return (result as Worktree[]).map(worktree);
        case 'create':
            return worktree(result as Worktree);
        case 'branchDetails': {
            const details = result as BranchDetails;
            return {
                ...details,
                mainWorktree: uri(details.mainWorktree),
                local: details.local.map(branch => (branch.worktree ? { ...branch, worktree: uri(branch.worktree) } : branch))
            };
        }
        default:
            return result;
    }
}

/**
 * The worktree methods of all hosts, with the paths of the app (`docs/ssh-hosts-design.md`, section 8). A method finds
 * the host of its first path. A local path goes to the local host without a change. For an SSH host, the method sends
 * the paths on the host, and changes the paths of the result to `sw-ssh://` URIs. So the page and the stores keep one
 * key for each repository and worktree.
 */
export function uriWorktrees(hosts: WorkspaceHosts): HostWorktrees {
    const proxy: Record<string, unknown> = {};
    return new Proxy(proxy as unknown as HostWorktrees, {
        get(_target, key) {
            // Only the worktree methods. So the object is not a "thenable", and a wrong name gives undefined.
            if (typeof key !== 'string' || !METHODS.has(key)) return undefined;
            return async (...args: unknown[]) => {
                const path = firstPath(args);
                if (path === undefined || !isRemoteWorkspacePath(path)) {
                    return (hosts.local.worktrees as unknown as Record<string, (...params: unknown[]) => Promise<unknown>>)[key](...args);
                }
                const { host } = hosts.resolve(path);
                const call = (host.worktrees as unknown as Record<string, ((...params: unknown[]) => Promise<unknown>) | undefined>)[key];
                if (!call) throw new Error(`The host "${host.id}" has no worktree method "${key}".`);
                const result = await call(...argsOnHost(hosts, host, args));
                return host.id === LOCAL_HOST ? result : resultFromHost(key, host.id, result);
            };
        }
    });
}
