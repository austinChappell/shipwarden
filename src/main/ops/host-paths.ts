import { posix } from 'path';
import { workspacePath } from '@shared/workspace-path';

/** The params that can be a path of a worktree or a repository. `folder` is a path only without `host`. */
const PATH_PARAMS = ['worktree', 'repo', 'folder'] as const;

/**
 * Returns an absolute path of an SSH host as the `sw-ssh://` path of that host. A request from the host (its
 * `shipwarden` command or an agent of the host) gives paths on the host. The app reads a path without a host as a path
 * of the Mac. Other values, for example a name, "owner/name", or a `sw-ssh://` path, do not change.
 */
export function hostPathOf(value: string, hostId: string): string {
    if (!value.startsWith('/')) return value;
    return workspacePath({ host: hostId, path: posix.normalize(value).replace(/(.)\/+$/, '$1') });
}

function convert(value: unknown, hostId: string): unknown {
    if (typeof value === 'string') return hostPathOf(value, hostId);
    if (Array.isArray(value)) return value.map(item => (typeof item === 'string' ? hostPathOf(item, hostId) : item));
    return value;
}

/**
 * Returns the input of an operation from an SSH host with each absolute path as the `sw-ssh://` path of the host
 * (`hostPathOf`). It changes `worktree`, `repo` (a text or a list of texts), `folder`, and the `repo` of each item in
 * `steps`. `folder` does not change when the input has `host`: it is then a path on that host already.
 */
export function hostPaths(input: Record<string, unknown>, hostId: string): Record<string, unknown> {
    const result = { ...input };
    for (const name of PATH_PARAMS) {
        if (result[name] === undefined) continue;
        if (name === 'folder' && result.host !== undefined) continue;
        result[name] = convert(result[name], hostId);
    }
    if (Array.isArray(result.steps)) {
        result.steps = result.steps.map(step =>
            step && typeof step === 'object' && !Array.isArray(step) && 'repo' in step
                ? { ...step, repo: convert((step as { repo: unknown }).repo, hostId) }
                : step
        );
    }
    return result;
}
