import { sameRepoRef, type RepoRef } from '@shared/github';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import { JsonStore } from '../tasks/json-store';

type Saved = Record<string, RepoRef>;

/** Returns the value when it is a correct `RepoRef`, else undefined. */
function repoRefOf(value: unknown): RepoRef | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const raw = value as Record<string, unknown>;
    if (typeof raw.owner !== 'string' || !raw.owner || typeof raw.name !== 'string' || !raw.name) return undefined;
    return { owner: raw.owner, name: raw.name, ...(typeof raw.host === 'string' ? { host: raw.host as RepoRef['host'] } : {}) };
}

/**
 * Keeps the repository on the code host ("owner/name") of each project repository on an SSH host, in a file on this Mac.
 * ShipWarden saves it when the user adds the repository to a project.
 *
 * A request from an SSH host uses this value, not the "origin" remote: the host can change its remote at each time,
 * and then select a repository that the code host token of this Mac can reach.
 */
export class HostRepoRefs {
    private readonly store: JsonStore<Saved>;

    constructor(
        file: string,
        /** Reads the repository on the code host from the "origin" remote of the repository. */
        private readonly read: (root: string) => Promise<RepoRef | null>
    ) {
        this.store = new JsonStore<Saved>(file, () => ({}));
    }

    /**
     * Saves the repository on the code host of a repository on an SSH host. Without `known`, it reads the "origin" remote.
     * A failed read saves nothing. A repository on this Mac saves nothing.
     */
    async record(root: string, known?: RepoRef): Promise<void> {
        if (!isRemoteWorkspacePath(root)) return;
        const ref = known ?? (await this.read(root).catch(() => null));
        if (!ref) return;
        const value: RepoRef = { owner: ref.owner, name: ref.name, ...(ref.host ? { host: ref.host } : {}) };
        await this.store.update(saved => ({ ...saved, [root]: value }));
    }

    /**
     * Checks a worktree on an SSH host before a tool uses the code host token of this Mac. The "origin" remote of the
     * worktree must give the saved repository of its project repository. A worktree on this Mac passes at once.
     * @returns The saved repository, or null for a worktree on this Mac.
     * @throws An error that tells what to do when ShipWarden has no saved repository, or when the remote is different.
     */
    async check(worktree: string, projectRepo: string | undefined): Promise<RepoRef | null> {
        if (!isRemoteWorkspacePath(worktree)) return null;
        const saved = projectRepo ? await this.get(projectRepo) : undefined;
        if (!saved) {
            throw new Error(
                `ShipWarden does not know the repository on the code host of "${projectRepo ?? worktree}". Ask the user to remove the repository from its project and add it again on the Mac. Then ShipWarden saves its "owner/name".`
            );
        }
        const current = await this.read(worktree);
        if (!sameRepoRef(current, saved)) {
            throw new Error(
                `The "origin" remote of this worktree is ${current ? `${current.owner}/${current.name}` : 'not on a code host'}, but its project repository is ${saved.owner}/${saved.name}. ShipWarden uses only the saved repository for a worktree on an SSH host. Set the remote back, or ask the user to add the repository again on the Mac.`
            );
        }
        return saved;
    }

    /** Returns the saved repository on the code host of a repository on an SSH host, or undefined. */
    async get(root: string): Promise<RepoRef | undefined> {
        const saved = await this.store.get();
        return Object.hasOwn(saved, root) ? repoRefOf(saved[root]) : undefined;
    }
}
