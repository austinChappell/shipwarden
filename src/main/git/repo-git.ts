import { execFile } from 'child_process';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import type { WorkspaceHosts } from '../hosts/workspace-host';

/** Runs git in the folder and returns the output without the white space at the start and at the end. A failed command rejects. */
export type RunGit = (cwd: string, args: string[]) => Promise<string>;

/** Runs git on this Mac. The error has the command and the error output of git. */
export const localGit: RunGit = (cwd, args) =>
    new Promise((resolve, reject) => {
        execFile('git', args, { cwd, timeout: 30_000 }, (error, stdout, stderr) => {
            if (error) {
                reject(new Error(`The command "git ${args.join(' ')}" failed: ${(stderr || error.message).trim()}`));
            } else {
                resolve(stdout.trim());
            }
        });
    });

/** The git config key that `gh repo set-default` writes. The value "base" marks the remote that gets the pull requests. */
export const GH_RESOLVED_KEY = 'gh-resolved';

/**
 * True for a name that git accepts as a branch or a remote name, and that git cannot read as an option. It follows the
 * rules of `git check-ref-format`.
 */
function isSafeName(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        value !== '' &&
        !value.startsWith('-') &&
        !value.startsWith('/') &&
        !value.endsWith('/') &&
        !value.endsWith('.') &&
        !value.endsWith('.lock') &&
        !value.includes('..') &&
        !value.includes('@{') &&
        !value.includes('//') &&
        // No control characters, no space, and none of ~ ^ : ? * [ \.
        // eslint-disable-next-line no-control-regex
        !/[\x00-\x20\x7f~^:?*[\\]/.test(value)
    );
}

/** True for a clone URL of a GitHub repository that `cloneUrlLike` makes. */
function isGitHubCloneUrl(value: unknown): boolean {
    return typeof value === 'string' && /^(https:\/\/github\.com\/|git@github\.com:)[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/.test(value);
}

function same(args: readonly string[], expected: readonly string[]): boolean {
    return args.length === expected.length && args.every((arg, index) => arg === expected[index]);
}

/**
 * Returns an error text when the git command is not in the allow list of `repoCommand`, else undefined.
 *
 * The allow list has the commands that the code host services need for a worktree: the branch, the HEAD commit, a
 * remote branch, the main worktree, the remotes, and the remote config of `gh repo set-default`. The runtime on an SSH
 * host runs only these commands, so the app cannot run other git commands on the host with this method.
 */
export function repoCommandError(args: unknown): string | undefined {
    const denied = `ShipWarden does not run this git command on a host: git ${Array.isArray(args) ? args.join(' ') : String(args)}`;
    if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string')) return denied;
    const list = args as string[];
    /** True for the key `remote.<name>.gh-resolved` of a safe remote name. */
    const isResolvedKey = (key: string) => {
        const match = new RegExp(`^remote\\.(.+)\\.${GH_RESOLVED_KEY}$`).exec(key);
        return !!match && isSafeName(match[1]);
    };
    const allowed =
        same(list, ['rev-parse', '--abbrev-ref', 'HEAD']) ||
        same(list, ['rev-parse', 'HEAD']) ||
        same(list, ['rev-parse', '--path-format=absolute', '--git-common-dir']) ||
        (list.length === 4 &&
            same(list.slice(0, 3), ['rev-parse', '--verify', '--quiet']) &&
            list[3].startsWith('refs/remotes/') &&
            isSafeName(list[3].slice('refs/remotes/'.length))) ||
        same(list, ['remote']) ||
        (list.length === 3 && same(list.slice(0, 2), ['remote', 'get-url']) && isSafeName(list[2])) ||
        (list.length === 4 && same(list.slice(0, 2), ['remote', 'add']) && isSafeName(list[2]) && isGitHubCloneUrl(list[3])) ||
        same(list, ['config', '--get-regexp', `^remote\\..*\\.${GH_RESOLVED_KEY}$`]) ||
        (list.length === 3 && list[0] === 'config' && list[1] === '--unset-all' && isResolvedKey(list[2])) ||
        (list.length === 3 && list[0] === 'config' && isResolvedKey(list[1]) && list[2] === 'base');
    return allowed ? undefined : denied;
}

/**
 * Returns a `RunGit` that runs each command on the host of its folder (`docs/ssh-hosts-design.md`, section 8). A local
 * folder runs git on this Mac. A `sw-ssh://` folder runs git on its SSH host. The command must be in the allow list of
 * `repoCommand`.
 */
export function hostGit(hosts: Pick<WorkspaceHosts, 'resolve'>): RunGit {
    return async (cwd, args) => {
        const { host, path } = hosts.resolve(cwd);
        return host.changes.repoCommand(path, args);
    };
}

/** True when git says that the repository has no "origin" remote. This is an answer of git, not a failed read. */
export function isNoOriginError(error: unknown): boolean {
    return /No such remote '?origin'?/i.test(error instanceof Error ? error.message : String(error));
}

/**
 * Reads the "origin" URL of a worktree for a cache. A worktree without an "origin" remote gives an empty text.
 * @throws The error of the read for a worktree on an SSH host, when git did not answer that the remote is missing. The
 * host can be offline or connecting, so a cache must not keep an empty value. The next call tries again.
 */
export async function originForCache(read: (root: string) => Promise<string>, root: string): Promise<string> {
    try {
        return await read(root);
    } catch (error) {
        if (isRemoteWorkspacePath(root) && !isNoOriginError(error)) throw error;
        return '';
    }
}
