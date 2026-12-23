import type { RepoRef } from '@shared/github';

/** The key in the local storage of the page. */
const STORAGE_KEY = 'shipwarden.hostRepoRemotes';

/** The last known "origin" remote of each repository on an SSH host. Null: the repository has no "origin" remote. */
export type KnownRemotes = Record<string, RepoRef | null>;

/** Reads the saved remotes. A value that is not valid gives an empty list. */
export function parseKnownRemotes(text: string | null): KnownRemotes {
    if (!text) return {};
    try {
        const data: unknown = JSON.parse(text);
        if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
        const result: KnownRemotes = {};
        for (const [path, value] of Object.entries(data as Record<string, unknown>)) {
            if (value === null) result[path] = null;
            else if (isRepoRef(value)) result[path] = { owner: value.owner, name: value.name, ...(value.host ? { host: value.host } : {}) };
        }
        return result;
    } catch {
        return {};
    }
}

function isRepoRef(value: unknown): value is RepoRef {
    const ref = value as RepoRef | undefined;
    return !!ref && typeof ref === 'object' && typeof ref.owner === 'string' && typeof ref.name === 'string';
}

/**
 * Returns the last known remote of a repository on an SSH host, or undefined when ShipWarden never read it. The remote
 * stays known after a restart of the app, so ShipWarden can tell if a folder on an offline host is a clone.
 */
export function knownRemoteOf(repoPath: string): RepoRef | null | undefined {
    const known = parseKnownRemotes(localStorage.getItem(STORAGE_KEY));
    return Object.hasOwn(known, repoPath) ? known[repoPath] : undefined;
}

/** Saves the remote of a repository on an SSH host that answered. */
export function saveKnownRemote(repoPath: string, remote: RepoRef | null): void {
    const known = parseKnownRemotes(localStorage.getItem(STORAGE_KEY));
    known[repoPath] = remote;
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(known));
    } catch {
        // A full storage only stops the save. ShipWarden reads the remote again when the host is connected.
    }
}
