import { HOST_CONNECTION_STATE_LABELS, type HostStatus } from './hosts';
import { isRemoteWorkspacePath, remoteHostOf } from './workspace-path';

/** A folder of a repository in a project, on this Mac or on an SSH host. */
export interface RepoClone {
    projectId: string;
    repoPath: string;
}

/** The clones of a repository in the projects. */
export interface RepoClones {
    /** The clones with the repository as their "origin" remote. The first clone is the preferred one. */
    clones: RepoClone[];
    /** The folders that ShipWarden could not check, because their SSH host is not connected. They can be clones. */
    unchecked: RepoClone[];
}

/** Returns "the clone on the host "Build 1" (offline)" for a path on a host, and "the clone /path" for a path on this Mac. */
function cloneText(path: string, hosts: readonly HostStatus[]): string {
    const id = remoteHostOf(path);
    if (!id) return `the clone ${path}`;
    const status = hosts.find(item => item.config.id === id);
    if (!status) return `the clone on the host "${id}"`;
    const state = status.connection === 'connected' ? 'not answering' : HOST_CONNECTION_STATE_LABELS[status.connection].toLowerCase();
    return `the clone on the host "${status.config.displayName}" (${state})`;
}

/** Joins the parts with commas and "and": "A", "A and B", "A, B, and C". */
function joinAnd(parts: readonly string[]): string {
    if (parts.length <= 2) return parts.join(' and ');
    return `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}`;
}

/**
 * Returns the error for a branch that no checked clone has, when ShipWarden could not check some clones. A clone that
 * ShipWarden could not check can have the worktree of the branch. A new worktree in another clone then gives two
 * agents on one branch, so ShipWarden makes no worktree.
 */
export function uncheckedClonesError(branch: string, paths: readonly string[], hosts: readonly HostStatus[]): string {
    const unique = [...new Set(paths)];
    const next = unique.some(isRemoteWorkspacePath) ? 'Connect the host, then try again.' : 'Try again in a few seconds.';
    return `ShipWarden could not check ${joinAnd(unique.map(path => cloneText(path, hosts)))}. It can have the worktree of ${branch}, so ShipWarden did not make a new worktree. ${next}`;
}
