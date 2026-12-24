import { parsePullRequestUrl, sameRepoRef, type RepoRef } from '@shared/github';
import type { KnownRemote } from '@shared/projects';
import { isRemoteWorkspacePath, remoteHostOf } from '@shared/workspace-path';
import { JsonStore } from '../tasks/json-store';

type Saved = Record<string, RepoRef>;

/** Returns the value when it is a correct `RepoRef`, else undefined. */
function repoRefOf(value: unknown): RepoRef | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const raw = value as Record<string, unknown>;
    if (typeof raw.owner !== 'string' || !raw.owner || typeof raw.name !== 'string' || !raw.name) return undefined;
    return { owner: raw.owner, name: raw.name, ...(typeof raw.host === 'string' ? { host: raw.host as RepoRef['host'] } : {}) };
}

/** Returns "owner/name" of a repository on the code host. */
function refText(ref: RepoRef): string {
    return `${ref.owner}/${ref.name}`;
}

export interface HostRepoRefsOptions {
    /** The JSON file on this Mac that keeps the saved repositories. */
    file: string;
    /** Reads the repository on the code host from the "origin" remote of a worktree. It can use a cached remote. */
    read(root: string): Promise<RepoRef | null>;
    /** Removes the cached remotes of the worktrees, so the next `read` reads the remote again. */
    forget(roots: readonly string[]): void;
    /** The worktrees of a repository. Their cached remotes go when the user adds the repository. */
    worktrees(root: string): Promise<string[]>;
    /** The parent of a GitHub fork, or null. The pull requests of a fork can go to its parent. */
    parentOf(repo: RepoRef): Promise<RepoRef | null>;
}

/**
 * Keeps the repository on the code host ("owner/name") of each project repository on an SSH host, in a file on this Mac.
 * ShipWarden saves it when the user adds the repository to a project.
 *
 * A request from an SSH host uses this value, not the "origin" remote: the host can change its remote at each time,
 * and then select a repository that the code host token of this Mac can reach. A different value replaces the saved
 * value only after a dialog that shows the two values (`KnownRemote.replace`), or after the user removes the repository
 * from all projects.
 */
export class HostRepoRefs {
    private readonly store: JsonStore<Saved>;

    constructor(private readonly options: HostRepoRefsOptions) {
        this.store = new JsonStore<Saved>(options.file, () => ({}));
    }

    /**
     * Reads the repository on the code host of a repository on an SSH host without the cached remotes of the repository
     * and its worktrees. Returns null when no code host knows the remote, or when the read fails.
     */
    async readFresh(root: string): Promise<RepoRef | null> {
        await this.forgetAll(root);
        return this.options.read(root).catch(() => null);
    }

    /**
     * Saves the repository on the code host of a repository on an SSH host. Without `known`, it reads the "origin" remote
     * without the cache. A repository on this Mac, a failed read, and a `known.repo` of null save nothing. A value that is
     * different from the saved value replaces it only with `known.replace`.
     */
    async record(root: string, known?: KnownRemote): Promise<void> {
        if (!isRemoteWorkspacePath(root)) return;
        let ref: RepoRef | null;
        if (known) {
            ref = known.repo;
            // The cached remotes must not keep an older value than the saved value.
            await this.forgetAll(root);
        } else {
            ref = await this.readFresh(root);
        }
        if (!ref) return;
        const saved = await this.get(root);
        if (saved && !sameRepoRef(saved, ref) && !known?.replace) return;
        const value: RepoRef = { owner: ref.owner, name: ref.name, ...(ref.host ? { host: ref.host } : {}) };
        await this.store.update(values => ({ ...values, [root]: value }));
    }

    /** Removes the saved repository of a repository that no project has now. */
    async remove(root: string): Promise<void> {
        if (!(await this.get(root))) return;
        await this.store.update(values => {
            const { [root]: _removed, ...rest } = values;
            return rest;
        });
    }

    /**
     * Checks a worktree on an SSH host before a tool uses the code host token of this Mac. The "origin" remote of the
     * worktree must give the saved repository of its project repository. When the cached remote is different, the check
     * reads the remote again, so a remote that the user set back passes. A worktree on this Mac passes at once.
     * With `pullRequestUrl`, the check also compares the repository of a pull request whose data goes to the host. The app
     * loaded that data earlier, and the remote of the host was possibly different at that time.
     * @returns The saved repository, or null for a worktree on this Mac.
     * @throws An error that tells what to do when ShipWarden has no saved repository, or when the remote or the pull
     * request is different.
     */
    async check(worktree: string, projectRepo: string | undefined, pullRequestUrl?: string): Promise<RepoRef | null> {
        if (!isRemoteWorkspacePath(worktree)) return null;
        const saved = projectRepo ? await this.get(projectRepo) : undefined;
        if (!saved) {
            throw new Error(
                `ShipWarden does not know the repository on the code host of "${projectRepo ?? worktree}". Ask the user to remove the repository from all projects and add it again on the Mac. Then ShipWarden saves its "owner/name".`
            );
        }
        let current = await this.options.read(worktree);
        if (!sameRepoRef(current, saved)) {
            this.options.forget([worktree]);
            current = await this.options.read(worktree);
        }
        if (!sameRepoRef(current, saved)) {
            throw new Error(
                `The "origin" remote of this worktree is ${current ? refText(current) : 'not on a code host'}, but its project repository is ${refText(saved)}. ShipWarden uses only the saved repository for a worktree on an SSH host. Set the remote back, or ask the user to remove the repository from all projects and add it again on the Mac.`
            );
        }
        if (pullRequestUrl !== undefined) await this.checkPullRequest(saved, pullRequestUrl);
        return saved;
    }

    /** Throws an error when the pull request is not of the saved repository, and not of the parent of a saved fork. */
    private async checkPullRequest(saved: RepoRef, url: string): Promise<void> {
        const repo = parsePullRequestUrl(url)?.repo;
        if (sameRepoRef(repo, saved)) return;
        // GitHub gives the parent of the saved repository, so the host cannot select it.
        if (repo && !saved.host && sameRepoRef(repo, await this.options.parentOf(saved))) return;
        throw new Error(
            `The pull request is of ${repo ? refText(repo) : 'an unknown repository'}, but the project repository of this worktree is ${refText(saved)}. ShipWarden did not send the data of the pull request to the SSH host. When the repository has a new name, ask the user to set the "origin" remote to it, remove the repository from all projects, and add it again on the Mac.`
        );
    }

    /**
     * Removes the saved repositories of all paths on a host. A new host can get the ID of a removed host, and it must not
     * get the repositories of the removed host.
     */
    async removeHost(hostId: string): Promise<void> {
        const saved = await this.store.get();
        if (!Object.keys(saved).some(key => remoteHostOf(key) === hostId)) return;
        await this.store.update(current => Object.fromEntries(Object.entries(current).filter(([key]) => remoteHostOf(key) !== hostId)));
    }

    /**
     * Checks the target of a code host write from the window, for example a new pull request of a plan step. A worktree
     * or a repository on an SSH host must have the saved repository as its "origin" remote, as for the MCP tools and the
     * CLI. Other targets pass at once. `repoOf` gives the project repository of a worktree. See `check` for `pullRequestUrl`.
     * @throws The error of `check`. It gives the remote and the saved repository.
     */
    async checkTarget(target: unknown, repoOf: (worktree: string) => Promise<string | undefined>, pullRequestUrl?: string): Promise<void> {
        if (typeof target !== 'string' || !isRemoteWorkspacePath(target)) return;
        const projectRepo = (await this.get(target)) ? target : await repoOf(target).catch(() => undefined);
        await this.check(target, projectRepo, pullRequestUrl);
    }

    /** Returns the saved repository on the code host of a repository on an SSH host, or undefined. */
    async get(root: string): Promise<RepoRef | undefined> {
        const saved = await this.store.get();
        return Object.hasOwn(saved, root) ? repoRefOf(saved[root]) : undefined;
    }

    /** Removes the cached remotes of a repository and its worktrees. */
    private async forgetAll(root: string): Promise<void> {
        const worktrees = await this.options.worktrees(root).catch(() => []);
        this.options.forget([root, ...worktrees]);
    }
}
