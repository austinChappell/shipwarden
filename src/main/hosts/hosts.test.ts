import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalSession } from '@shared/terminal';
import { HostStore } from './host-store';
import { LocalWorkspaceHost, localOnly } from './local-workspace-host';
import type { HostTerminals, HostWorktrees, WorkspaceHost } from './workspace-host';
import { WorkspaceHostRegistry } from './workspace-hosts';

function fakeTerminals(): HostTerminals {
    return {
        create: vi.fn(async options => ({ id: 's1', title: options.title, cwd: options.cwd }) as unknown as TerminalSession),
        list: vi.fn(async () => []),
        replay: vi.fn(async () => ({ data: '', seq: 0 })),
        kill: vi.fn(async () => undefined),
        killWorktree: vi.fn(async () => undefined),
        write: vi.fn(),
        resize: vi.fn(),
        isConnected: vi.fn(() => true)
    };
}

function fakeWorktrees(): HostWorktrees {
    return {
        list: vi.fn(async () => []),
        create: vi.fn(async () => ({ path: '/x', head: '' })),
        remove: vi.fn(async () => undefined),
        branches: vi.fn(async () => ({ local: [], remote: [] }))
    } as unknown as HostWorktrees;
}

describe('LocalWorkspaceHost', () => {
    it('calls the local services with local paths', async () => {
        const terminals = fakeTerminals();
        const worktrees = fakeWorktrees();
        const host = new LocalWorkspaceHost({ terminals, worktrees });
        await host.worktrees.list('/Users/me/app');
        expect(worktrees.list).toHaveBeenCalledWith('/Users/me/app');
        await host.terminals.create({ cwd: '/Users/me/app', title: 'Shell', cols: 80, rows: 24 }, {});
        expect(terminals.create).toHaveBeenCalledTimes(1);
        host.terminals.write('s1', 'ls');
        expect(terminals.write).toHaveBeenCalledWith('s1', 'ls');
        expect(host.terminals.isConnected()).toBe(true);
        expect(host.id).toBe('local');
        expect(host.state).toBe('connected');
    });

    it('rejects a sw-ssh path and does not call the service', async () => {
        const terminals = fakeTerminals();
        const worktrees = fakeWorktrees();
        const host = new LocalWorkspaceHost({ terminals, worktrees });
        await expect(host.worktrees.list('sw-ssh://h1/home/me/app')).rejects.toThrow(/local worktrees cannot use the path "sw-ssh:\/\/h1\/home\/me\/app"/);
        await expect(host.terminals.create({ cwd: 'sw-ssh://h1/home/me', title: 'Shell', cols: 80, rows: 24 }, {})).rejects.toThrow(/SSH host/);
        await expect(host.terminals.killWorktree('sw-ssh://h1/home/me')).rejects.toThrow(/SSH host/);
        expect(worktrees.list).not.toHaveBeenCalled();
        expect(terminals.create).not.toHaveBeenCalled();
        expect(terminals.killWorktree).not.toHaveBeenCalled();
    });

    it('rejects a sw-ssh path in each path argument of the worktree methods', async () => {
        const worktrees = fakeWorktrees();
        const host = new LocalWorkspaceHost({ terminals: fakeTerminals(), worktrees });
        await expect(host.worktrees.remove('/Users/me/app', 'sw-ssh://h1/home/me/wt')).rejects.toThrow(/SSH host/);
        await expect(host.worktrees.create({ repoPath: '/Users/me/app', branch: 'b' }, 'sw-ssh://h1/home')).rejects.toThrow(/SSH host/);
        await expect(host.terminals.create({ cwd: '/Users/me', worktreePath: 'sw-ssh://h1/home/me', title: 'Shell', cols: 80, rows: 24 }, {})).rejects.toThrow(
            /SSH host/
        );
    });

    it('passes a sw-ssh key in terminal input, in a command, and in the env', async () => {
        const terminals = fakeTerminals();
        const host = new LocalWorkspaceHost({ terminals, worktrees: fakeWorktrees() });
        host.terminals.write('s1', 'sw-ssh://h1/home');
        expect(terminals.write).toHaveBeenCalledWith('s1', 'sw-ssh://h1/home');
        const options = { cwd: '/Users/me/app', title: 'Agent', cols: 80, rows: 24, command: 'claude "fix sw-ssh://h1/home/me/app"' };
        await host.terminals.create(options, { PROMPT: 'sw-ssh://h1/home' });
        expect(terminals.create).toHaveBeenCalledWith(options, { PROMPT: 'sw-ssh://h1/home' });
    });
});

describe('localOnly', () => {
    it('keeps "this" of the service', async () => {
        class Service {
            private readonly prefix = 'at ';
            async where(folder: string) {
                return this.prefix + folder;
            }
        }
        const service = localOnly(new Service(), 'test', {});
        await expect(service.where('/tmp')).resolves.toBe('at /tmp');
    });

    it('checks only the path arguments that the map gives', async () => {
        const service = localOnly({ run: async (_folder: string, _text: string) => 'ran', other: async (_value: string) => 'ran' }, 'test', {
            run: folder => [folder]
        });
        await expect(service.run('sw-ssh://h1/x', 'text')).rejects.toThrow(/SSH host/);
        await expect(service.run('/local', 'sw-ssh://h1/x')).resolves.toBe('ran');
        await expect(service.other('sw-ssh://h1/x')).resolves.toBe('ran');
    });

    it('throws for a sync method with a sw-ssh path', () => {
        const service = localOnly({ open: (_folder: string) => 'opened' }, 'test', { open: folder => [folder] }, new Set(['open']));
        expect(() => service.open('sw-ssh://h1/x')).toThrow(/SSH host/);
    });
});

describe('WorkspaceHostRegistry', () => {
    const local = new LocalWorkspaceHost({ terminals: fakeTerminals(), worktrees: fakeWorktrees() });

    it('gives the local host for a local path', () => {
        const hosts = new WorkspaceHostRegistry(local);
        expect(hosts.resolve('/Users/me/app')).toEqual({ host: local, path: '/Users/me/app' });
        expect(hosts.ofSession('s1')).toBe(local);
        expect(hosts.all()).toEqual([local]);
    });

    it('fails for a host that the app does not have', () => {
        const hosts = new WorkspaceHostRegistry(local);
        expect(() => hosts.resolve('sw-ssh://h1/home/me')).toThrow(/no host with the ID "h1"/);
    });

    it('gives a remote host and the path on it', () => {
        const remote = { id: 'h1', state: 'connected', terminals: fakeTerminals(), worktrees: fakeWorktrees() } satisfies WorkspaceHost;
        const hosts = new WorkspaceHostRegistry(local, () => [remote]);
        expect(hosts.resolve('sw-ssh://h1/home/me')).toEqual({ host: remote, path: '/home/me' });
        expect(hosts.all()).toEqual([local, remote]);
    });
});

describe('HostStore', () => {
    let dir: string;
    let file: string;

    beforeEach(async () => {
        dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shipwarden-hosts-'));
        file = path.join(dir, 'hosts.json');
    });

    afterEach(async () => {
        await fs.rm(dir, { recursive: true, force: true });
    });

    it('is empty with no file and does not make the file', async () => {
        expect(await new HostStore(file).list()).toEqual([]);
        await expect(fs.access(file)).rejects.toThrow();
    });

    it('keeps, replaces, and removes hosts', async () => {
        const store = new HostStore(file);
        await store.save({ id: 'h1', alias: 'box', displayName: 'Box', architecture: 'x64', settings: { agentForwarding: false } });
        await store.save({ id: 'h1', alias: 'box', displayName: 'Build box', settings: { agentForwarding: true } });
        expect(await new HostStore(file).list()).toEqual([{ id: 'h1', alias: 'box', displayName: 'Build box', settings: { agentForwarding: true } }]);
        await store.remove('h1');
        expect(await new HostStore(file).list()).toEqual([]);
    });

    it('ignores entries that are not valid and fills the defaults', async () => {
        await fs.writeFile(
            file,
            JSON.stringify({
                hosts: [
                    { id: 'a b', alias: 'x' },
                    { id: 'h2', alias: '' },
                    { id: 'h3', alias: ' dev ', architecture: 'mips' }
                ]
            })
        );
        expect(await new HostStore(file).list()).toEqual([{ id: 'h3', alias: 'dev', displayName: 'dev', settings: { agentForwarding: false } }]);
    });

    it('keeps all changes of calls at the same time', async () => {
        const store = new HostStore(file);
        const settings = { agentForwarding: false };
        await store.save({ id: 'h1', alias: 'one', displayName: 'One', settings });
        await store.save({ id: 'h2', alias: 'two', displayName: 'Two', settings });
        await Promise.all([
            store.save({ id: 'h1', alias: 'one', displayName: 'One', architecture: 'arm64', settings }),
            store.save({ id: 'h3', alias: 'three', displayName: 'Three', architecture: 'x64', settings }),
            store.remove('h2')
        ]);
        const hosts = await new HostStore(file).list();
        expect(hosts.map(host => [host.id, host.architecture])).toEqual([
            ['h1', 'arm64'],
            ['h3', 'x64']
        ]);
    });

    it('rejects a host that is not valid', async () => {
        await expect(new HostStore(file).save({ id: 'local', alias: 'box', displayName: 'Box', settings: { agentForwarding: false } })).rejects.toThrow(
            /not valid/
        );
    });
});
