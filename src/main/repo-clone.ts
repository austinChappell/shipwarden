import * as os from 'os';
import * as path from 'path';
import { cloneUrl, type RepoRef } from '@shared/github';
import { HOST_CONNECTION_STATE_LABELS } from '@shared/hosts';
import type { HostCloneTarget } from '@shared/projects';
import { isSafeRepoName } from '@shared/review-checkout';
import { workspacePath } from '@shared/workspace-path';
import { withHostGitLogin } from './git/host-git-login';
import type { HostWorktrees, WorkspaceHosts } from './hosts/workspace-host';
import { sameRepo } from './ipc/args';
import { GitWorktreeService } from './worktrees/git-worktree-service';

export interface CloneRepoOptions {
    /** Returns the GitHub or Azure Repos repository of the "origin" remote of a folder, or null. */
    repoFor(root: string): Promise<RepoRef | null>;
    /** Returns the URL to clone. The default is the HTTPS URL on the host. Tests use a local folder. */
    cloneUrl?(repo: RepoRef): string;
    /** The worktree functions of the machine that runs `git clone`. The default is this Mac. */
    worktrees?: Pick<HostWorktrees, 'clone'>;
    /** Changes a path on the machine to a path of the app. The default keeps the path. */
    toApp?(folder: string): string;
}

/** Returns the absolute path of a folder. A leading "~" is the home folder. */
export function expandHome(folder: string, home = os.homedir()): string {
    if (folder === '~') return home;
    return folder.startsWith('~/') ? path.join(home, folder.slice(2)) : folder;
}

/**
 * Clones a GitHub or Azure Repos repository to <parent>/<name> for a project. It is a full clone with a checkout of the default branch.
 * When the folder is a clone of the same repository, the function uses it and does not clone.
 * Returns the folder of the clone, as a path of the app.
 * Throws an error when the folder exists and is not a clone of the repository, or when git fails.
 */
export async function cloneRepo(parent: string, repo: RepoRef, options: CloneRepoOptions): Promise<string> {
    if (!isSafeRepoName(repo)) {
        throw new Error(`"${repo.name}" is not a valid repository name.`);
    }
    const url = options.cloneUrl?.(repo) ?? cloneUrl(repo);
    const worktrees = options.worktrees ?? new GitWorktreeService();
    const result = await worktrees.clone(parent, repo.name, url);
    const root = options.toApp?.(result.path) ?? result.path;
    if (result.existed) {
        const ref = await options.repoFor(root).catch(() => null);
        if (!ref || !sameRepo(ref, repo)) {
            throw new Error(`The folder "${result.path}" exists and is not a clone of ${repo.owner}/${repo.name}. Choose a different folder.`);
        }
    }
    return root;
}

/**
 * Returns the host and the absolute parent folder on the host of a clone. It checks the values before the clone.
 * Throws an error when the host does not exist or is not connected, or when the folder is not absolute.
 */
export function hostCloneParent(hosts: WorkspaceHosts, target: HostCloneTarget): { host: ReturnType<WorkspaceHosts['resolve']>['host']; parent: string } {
    const host = hosts.all().find(item => item.id === target.host && item.id !== hosts.local.id);
    if (!host) throw new Error(`ShipWarden has no SSH host with the ID "${target.host}". Add the host in Settings › Hosts.`);
    if (host.state !== 'connected') {
        throw new Error(`The host is ${HOST_CONNECTION_STATE_LABELS[host.state].toLowerCase()}. Clone the repository when it is connected.`);
    }
    const text = target.folder.trim().replace(/(.)\/+$/, '$1');
    const needsHome = text === '~' || text.startsWith('~/');
    if (needsHome && !host.home) throw new Error('ShipWarden does not know the home folder of the host. Type the absolute path of the folder.');
    const parent = needsHome && host.home ? path.posix.join(host.home, text.slice(1)) : text;
    if (!parent.startsWith('/')) {
        throw new Error(`The folder "${text}" is not an absolute path on the host. Type a path that starts with "/" or "~/".`);
    }
    return { host, parent: path.posix.normalize(parent) };
}

/**
 * Clones a repository on an SSH host to <folder>/<name>. `git clone` runs on the host, so it uses the network and the
 * git login of the host. Returns the folder of the clone as a `sw-ssh://` URI. When git cannot log in to the remote,
 * the error also tells the fix.
 * Throws an error when the host is not connected, when the folder is not valid, or when the clone fails.
 */
export async function cloneRepoOnHost(
    hosts: WorkspaceHosts,
    target: HostCloneTarget,
    repo: RepoRef,
    options: Pick<CloneRepoOptions, 'repoFor' | 'cloneUrl'>
): Promise<string> {
    const { host, parent } = hostCloneParent(hosts, target);
    return withHostGitLogin(host.id, () =>
        cloneRepo(parent, repo, { ...options, worktrees: host.worktrees, toApp: folder => workspacePath({ host: host.id, path: folder }) })
    );
}

/** The parts of the app that `cloneForProject` uses. */
export interface ProjectCloneDeps {
    hosts: WorkspaceHosts;
    /** Returns the repository of the "origin" remote of a folder (a local path or a `sw-ssh://` URI), or null. */
    repoFor(folder: string): Promise<RepoRef | null>;
    /** Returns a clone of the repository on this Mac that a project has, or undefined. */
    localClone(repo: RepoRef): Promise<string | undefined>;
    /** Returns the code folder of Settings › Worktrees, or undefined when it is not set. */
    codeFolder(): Promise<string | undefined>;
    cloneUrl?(repo: RepoRef): string;
}

/**
 * Returns a clone of a repository for a project. The "Clone" dialog and the `project.repo.clone` operation use it.
 * - With `host`, the clone goes to <folder>/<name> on the SSH host. The result is a `sw-ssh://` URI.
 * - Without `host`, a clone on this Mac in another project is sufficient. Else the clone goes to <code folder>/<name>.
 * Throws an error when the code folder is not set, when the host or the folder is not valid, or when the clone fails.
 */
export async function cloneForProject(deps: ProjectCloneDeps, repo: RepoRef, host?: HostCloneTarget): Promise<string> {
    const options = { repoFor: deps.repoFor, ...(deps.cloneUrl ? { cloneUrl: deps.cloneUrl } : {}) };
    if (host) return cloneRepoOnHost(deps.hosts, host, repo, options);
    const existing = await deps.localClone(repo);
    if (existing) return existing;
    const codeFolder = await deps.codeFolder();
    if (!codeFolder) throw new Error('Set the code folder first. A clone goes into it.');
    return cloneRepo(expandHome(codeFolder), repo, options);
}

/**
 * Returns the parts of the app that a clone for a project uses. The IPC handler and the operations use the same parts.
 * The values have the shapes of the services of the main process.
 */
export function projectCloneDeps(services: {
    hosts: WorkspaceHosts;
    projectWorktrees: { localClone(repo: RepoRef): Promise<string | undefined> };
    reviewProviders: { repoFor(folder: string): Promise<RepoRef | null> };
    settings: { get(): Promise<{ codeFolder?: string }> };
}): ProjectCloneDeps {
    return {
        hosts: services.hosts,
        repoFor: folder => services.reviewProviders.repoFor(folder),
        localClone: repo => services.projectWorktrees.localClone(repo),
        codeFolder: async () => (await services.settings.get()).codeFolder || undefined
    };
}
