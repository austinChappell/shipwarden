import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, promises as fs, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { RepoRef } from '@shared/github';
import type { HostConnectionState } from '@shared/hosts';
import type { WorkspaceHost, WorkspaceHosts } from './hosts/workspace-host';
import { cloneForProject, cloneRepo, cloneRepoOnHost, expandHome, hostCloneParent } from './repo-clone';
import { GitWorktreeService } from './worktrees/git-worktree-service';

describe('expandHome', () => {
    it('replaces a leading "~" with the home folder', () => {
        expect(expandHome('~', '/Users/me')).toBe('/Users/me');
        expect(expandHome('~/code', '/Users/me')).toBe('/Users/me/code');
        expect(expandHome('/srv/code', '/Users/me')).toBe('/srv/code');
    });
});

describe('cloneRepo', () => {
    let tmp: string;
    let origin: string;
    let parent: string;
    const repo: RepoRef = { owner: 'acme', name: 'api' };
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    /** The folder of each clone has the "origin" remote of acme/api. Other folders have no GitHub remote. */
    const options = (cloneUrl = () => origin) => ({
        cloneUrl,
        repoFor: async (root: string) => (existsSync(path.join(root, '.git')) && root.endsWith('api') ? repo : null)
    });

    beforeEach(async () => {
        tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'shipwarden-clone-test-')));
        const seed = path.join(tmp, 'seed');
        await fs.mkdir(seed);
        git(seed, 'init', '-q', '-b', 'main');
        writeFileSync(path.join(seed, 'main.ts'), 'export const a = 1;');
        git(seed, 'add', 'main.ts');
        git(seed, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'first');
        origin = path.join(tmp, 'origin.git');
        git(tmp, 'clone', '-q', '--bare', seed, origin);
        parent = path.join(tmp, 'code');
        await fs.mkdir(parent);
    });

    afterEach(async () => {
        await fs.rm(tmp, { recursive: true, force: true });
    });

    it('clones the repository into a folder with the repository name', async () => {
        const root = await cloneRepo(parent, repo, options());
        expect(root).toBe(path.join(parent, 'api'));
        expect(existsSync(path.join(root, 'main.ts'))).toBe(true);
    });

    it('uses a folder that is a clone of the same repository', async () => {
        const first = await cloneRepo(parent, repo, options());
        const second = await cloneRepo(
            parent,
            repo,
            options(() => path.join(tmp, 'missing.git'))
        );
        expect(second).toBe(first);
    });

    it('does not use a folder that is not a clone of the repository', async () => {
        await fs.mkdir(path.join(parent, 'api'));
        await expect(cloneRepo(parent, repo, options())).rejects.toThrow('is not a clone of acme/api');
    });

    it('removes the folder when the clone fails', async () => {
        await expect(
            cloneRepo(
                parent,
                repo,
                options(() => path.join(tmp, 'missing.git'))
            )
        ).rejects.toThrow('git clone failed');
        expect(existsSync(path.join(parent, 'api'))).toBe(false);
    });

    it('leaves no temporary folder after a clone', async () => {
        await cloneRepo(parent, repo, options());
        expect(await fs.readdir(parent)).toEqual(['api']);
    });

    /** A service that does not see the target at the first check, as when another clone makes it while git runs. */
    class LateTargetService extends GitWorktreeService {
        private checks = 0;
        protected override async exists(target: string): Promise<boolean> {
            return this.checks++ === 0 ? false : super.exists(target);
        }
    }

    it('does not remove a folder that another clone makes while git runs', async () => {
        const other = path.join(parent, 'api');
        await fs.mkdir(other);
        writeFileSync(path.join(other, 'keep.txt'), 'only copy');
        await expect(
            cloneRepo(parent, repo, { ...options(() => path.join(tmp, 'missing.git')), worktrees: new LateTargetService() })
        ).rejects.toThrow('git clone failed');
        await expect(cloneRepo(parent, repo, { ...options(), worktrees: new LateTargetService() })).rejects.toThrow('is not a clone of acme/api');
        expect(await fs.readFile(path.join(other, 'keep.txt'), 'utf8')).toBe('only copy');
        expect(await fs.readdir(parent)).toEqual(['api']);
    });

    it('rejects a repository name that is not a folder name', async () => {
        await expect(cloneRepo(parent, { owner: 'acme', name: '..' }, options())).rejects.toThrow('not a valid repository name');
    });
});

describe('GitWorktreeService.clone', () => {
    it('rejects a name that is not a folder name, and a parent that is not absolute', async () => {
        const service = new GitWorktreeService();
        await expect(service.clone('/tmp', '../x', 'https://example.com/x.git')).rejects.toThrow('not a valid folder name');
        await expect(service.clone('src', 'x', 'https://example.com/x.git')).rejects.toThrow('not an absolute path');
    });
});

describe('the clone on an SSH host', () => {
    const repo: RepoRef = { owner: 'acme', name: 'web' };
    /** A fake host. Its clone records the call and gives `existed`. */
    function fakeHosts(state: HostConnectionState = 'connected', existed = false, home: string | null = '/home/me') {
        const calls: [string, string, string][] = [];
        const remote = {
            id: 'build-1',
            state,
            home: home ?? undefined,
            worktrees: {
                clone: async (parent: string, name: string, url: string) => {
                    calls.push([parent, name, url]);
                    return { path: `${parent}/${name}`, existed };
                }
            }
        } as unknown as WorkspaceHost;
        const local = { id: 'local', state: 'connected' } as unknown as WorkspaceHost;
        const hosts = { local, all: () => [local, remote], resolve: () => ({ host: remote, path: '/' }), ofSession: () => local } as WorkspaceHosts;
        return { hosts, calls };
    }

    it('runs git clone on the host and gives a sw-ssh:// URI', async () => {
        const { hosts, calls } = fakeHosts();
        const root = await cloneRepoOnHost(hosts, { host: 'build-1', folder: '~/src/' }, repo, { repoFor: async () => null });
        expect(calls).toEqual([['/home/me/src', 'web', 'https://github.com/acme/web.git']]);
        expect(root).toBe('sw-ssh://build-1/home/me/src/web');
    });

    it('uses a folder on the host with a clone of the same repository', async () => {
        const { hosts } = fakeHosts('connected', true);
        const asked: string[] = [];
        const repoFor = async (folder: string) => {
            asked.push(folder);
            return repo;
        };
        expect(await cloneRepoOnHost(hosts, { host: 'build-1', folder: '/srv' }, repo, { repoFor })).toBe('sw-ssh://build-1/srv/web');
        expect(asked).toEqual(['sw-ssh://build-1/srv/web']);
        await expect(cloneRepoOnHost(hosts, { host: 'build-1', folder: '/srv' }, repo, { repoFor: async () => null })).rejects.toThrow(
            'The folder "/srv/web" exists and is not a clone of acme/web'
        );
    });

    it('tells the fix when git on the host cannot log in', async () => {
        const { hosts } = fakeHosts();
        const host = hosts.all()[1] as unknown as { worktrees: { clone(): Promise<never> } };
        host.worktrees.clone = async () => {
            throw new Error('git clone failed: git@github.com: Permission denied (publickey).');
        };
        await expect(cloneRepoOnHost(hosts, { host: 'build-1', folder: '/srv' }, repo, { repoFor: async () => null })).rejects.toThrow(
            'Turn on agent forwarding for "build-1"'
        );
    });

    it('checks the host and the folder', () => {
        expect(() => hostCloneParent(fakeHosts().hosts, { host: 'nope', folder: '/srv' })).toThrow('no SSH host with the ID "nope"');
        expect(() => hostCloneParent(fakeHosts().hosts, { host: 'local', folder: '/srv' })).toThrow('no SSH host with the ID "local"');
        expect(() => hostCloneParent(fakeHosts('offline').hosts, { host: 'build-1', folder: '/srv' })).toThrow('The host is offline');
        expect(() => hostCloneParent(fakeHosts().hosts, { host: 'build-1', folder: 'src' })).toThrow('is not an absolute path on the host');
        expect(() => hostCloneParent(fakeHosts('connected', false, null).hosts, { host: 'build-1', folder: '~/src' })).toThrow('does not know the home folder');
        expect(hostCloneParent(fakeHosts().hosts, { host: 'build-1', folder: '~' }).parent).toBe('/home/me');
    });

    it('does not use a clone on this Mac for a clone on a host', async () => {
        const { hosts, calls } = fakeHosts();
        const deps = { hosts, repoFor: async () => null, localClone: async () => '/Users/me/code/web', codeFolder: async () => '~/code' };
        expect(await cloneForProject(deps, repo, { host: 'build-1', folder: '/srv' })).toBe('sw-ssh://build-1/srv/web');
        expect(await cloneForProject(deps, repo)).toBe('/Users/me/code/web');
        expect(calls).toHaveLength(1);
    });

    it('needs the code folder for a clone on this Mac', async () => {
        const deps = { hosts: fakeHosts().hosts, repoFor: async () => null, localClone: async () => undefined, codeFolder: async () => undefined };
        await expect(cloneForProject(deps, repo)).rejects.toThrow('Set the code folder first');
    });
});
