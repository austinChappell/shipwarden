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
    return { list: vi.fn(async () => []), branches: vi.fn(async () => ({ local: [], remote: [] })) } as unknown as HostWorktrees;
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

    it('throws for a sync method with a sw-ssh path', () => {
        const terminals = fakeTerminals();
        const host = new LocalWorkspaceHost({ terminals, worktrees: fakeWorktrees() });
        expect(() => host.terminals.write('s1', 'sw-ssh://h1/home')).toThrow(/SSH host/);
        expect(terminals.write).not.toHaveBeenCalled();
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
        const service = localOnly(new Service(), 'test');
        await expect(service.where('/tmp')).resolves.toBe('at /tmp');
    });

    it('finds a sw-ssh path in arrays and in the fields of objects', async () => {
        const service = localOnly({ run: async (_value: unknown) => 'ran' }, 'test');
        await expect(service.run([{ path: 'sw-ssh://h1/x' }])).rejects.toThrow(/SSH host/);
        await expect(service.run({ nested: { path: '/local' } })).resolves.toBe('ran');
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

    it('rejects a host that is not valid', async () => {
        await expect(new HostStore(file).save({ id: 'local', alias: 'box', displayName: 'Box', settings: { agentForwarding: false } })).rejects.toThrow(
            /not valid/
        );
    });
});
