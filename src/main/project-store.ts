import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import {
    addRepo,
    createProject,
    deleteProject,
    moveProject,
    moveRepo,
    normalizeProjects,
    removeRepo,
    renameProject,
    setActiveProject,
    type KnownRemote,
    type ProjectsState
} from '@shared/projects';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import { JsonStore } from './tasks/json-store';

/**
 * Keeps the projects and their repositories in `projects.json`.
 * At the first start, the repository of the old single-repository state (`state.json`) goes into the "Default" project.
 * The SHIPWARDEN_REPO environment variable adds its repository to the active project.
 */
export class ProjectStore {
    private readonly store: JsonStore<Partial<ProjectsState>>;
    private state: ProjectsState | undefined;

    constructor(
        private readonly file: string,
        private readonly legacyStateFile: string,
        /**
         * Returns the main worktree of a repository on an SSH host, as a `sw-ssh://` URI. The host runs git. Without it, the
         * store refuses paths on SSH hosts.
         */
        private readonly remoteRoot?: (uri: string) => Promise<string>,
        /**
         * Saves the repository on the code host of a repository on an SSH host that a project gets. `known` is the
         * repository that the user saw. Requests from the host use the saved value (`HostRepoRefs`).
         */
        private readonly remoteAdded?: (root: string, known?: KnownRemote) => Promise<void>,
        /** Removes the saved repository on the code host of a repository on an SSH host that no project has now. */
        private readonly remoteRemoved?: (root: string) => Promise<void>
    ) {
        this.store = new JsonStore<Partial<ProjectsState>>(file, () => ({}));
    }

    async load(): Promise<ProjectsState> {
        let exists = true;
        try {
            await fs.access(this.file);
        } catch {
            exists = false;
        }
        let state = normalizeProjects(await this.store.get(), randomUUID);
        if (!exists) {
            const legacy = await readLegacyRepo(this.legacyStateFile);
            const root = legacy ? await mainWorktreeRoot(legacy) : undefined;
            if (root) {
                state = addRepo(state, state.activeId, root);
            }
        }
        const fromEnv = process.env.SHIPWARDEN_REPO ? await mainWorktreeRoot(process.env.SHIPWARDEN_REPO) : undefined;
        if (fromEnv) {
            state = addRepo(state, state.activeId, fromEnv);
        }
        return this.save(state);
    }

    async get(): Promise<ProjectsState> {
        return this.state ?? this.load();
    }

    async create(name: string): Promise<ProjectsState> {
        return this.save(createProject(await this.get(), randomUUID(), name));
    }

    async rename(id: string, name: string): Promise<ProjectsState> {
        return this.save(renameProject(await this.get(), id, name));
    }

    async delete(id: string): Promise<ProjectsState> {
        const before = await this.get();
        return this.removeGone(before, await this.save(deleteProject(before, id)));
    }

    async setActive(id: string): Promise<ProjectsState> {
        return this.save(setActiveProject(await this.get(), id));
    }

    /**
     * Adds the repository that contains the folder to a project. A folder that is not in a git repository goes into the
     * project as it is. A `sw-ssh://` folder is on an SSH host, and the host finds its repository. Throws an error when
     * the path is not a folder, or when the host is not connected. `known` is the repository on the code host of a folder
     * on an SSH host that the user saw before the add.
     */
    async addRepo(id: string, folder: string, known?: KnownRemote): Promise<ProjectsState> {
        const remote = isRemoteWorkspacePath(folder);
        const root = remote ? await this.remoteRepoRoot(folder) : ((await mainWorktreeRoot(folder)) ?? (await plainFolder(folder)));
        if (remote) await this.remoteAdded?.(root, known);
        return this.save(addRepo(await this.get(), id, root));
    }

    private async remoteRepoRoot(uri: string): Promise<string> {
        if (!this.remoteRoot) throw new Error(`ShipWarden cannot add the folder "${uri}". This path is on an SSH host.`);
        return this.remoteRoot(uri);
    }

    async removeRepo(id: string, repo: string): Promise<ProjectsState> {
        const before = await this.get();
        return this.removeGone(before, await this.save(removeRepo(before, id, repo)));
    }

    /** Calls `remoteRemoved` for each repository on an SSH host that was in a project before and is in no project now. */
    private async removeGone(before: ProjectsState, after: ProjectsState): Promise<ProjectsState> {
        if (!this.remoteRemoved) return after;
        const kept = new Set(after.projects.flatMap(project => project.repos));
        const gone = new Set(before.projects.flatMap(project => project.repos).filter(repo => isRemoteWorkspacePath(repo) && !kept.has(repo)));
        for (const repo of gone) {
            await this.remoteRemoved(repo).catch(error => console.warn(`[projects] The saved repository of ${repo} was not removed: ${String(error)}`));
        }
        return after;
    }

    async move(id: string, toIndex: number): Promise<ProjectsState> {
        return this.save(moveProject(await this.get(), id, toIndex));
    }

    async moveRepo(id: string, repo: string, toIndex: number): Promise<ProjectsState> {
        return this.save(moveRepo(await this.get(), id, repo, toIndex));
    }

    private async save(state: ProjectsState): Promise<ProjectsState> {
        this.state = state;
        await this.store.update(() => state);
        return state;
    }
}

async function readLegacyRepo(file: string): Promise<string | undefined> {
    try {
        const value = JSON.parse(await fs.readFile(file, 'utf8')) as { lastRepo?: unknown };
        return typeof value.lastRepo === 'string' ? value.lastRepo : undefined;
    } catch {
        return undefined;
    }
}

/** Returns the real path of a folder without git. Throws an error when the path is not a folder. */
async function plainFolder(folder: string): Promise<string> {
    const real = await fs.realpath(folder).catch(() => undefined);
    if (!real || !(await fs.stat(real)).isDirectory()) {
        throw new Error(`The folder "${folder}" does not exist.`);
    }
    return real;
}

/**
 * Returns the root folder of the main worktree of the repository that contains the local folder.
 * Returns undefined when the folder is not in a git repository, or when the folder is on an SSH host.
 */
export function mainWorktreeRoot(folder: string): Promise<string | undefined> {
    // A folder on an SSH host has no git on this Mac. The host finds its repository (`remoteRepoRoot`).
    if (isRemoteWorkspacePath(folder)) return Promise.resolve(undefined);
    return new Promise(resolve => {
        // The common git directory is the .git folder of the main worktree, also when the folder is in a linked worktree.
        execFile('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: folder }, (error, stdout) => {
            if (error) {
                resolve(undefined);
                return;
            }
            const commonDir = stdout.trim();
            resolve(path.basename(commonDir) === '.git' ? path.dirname(commonDir) : commonDir);
        });
    });
}
