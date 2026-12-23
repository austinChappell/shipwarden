import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalSession } from '@shared/terminal';
import { FileService } from '../files/file-service';
import type { LspTransport } from '../lsp/lsp-transport';
import { HostStore } from './host-store';
import { FILE_PATHS, LocalWorkspaceHost, localFiles, localOnly } from './local-workspace-host';
import { REMOTE_NOT_AVAILABLE } from '@shared/workspace-path';
import { CHANGES_PATHS, CHECKPOINT_PATHS } from './local-workspace-host';
import { unavailableGroup } from './ssh-workspace-host';
import type { HostChanges, HostCheckpoints, HostFiles, HostTerminals, HostWorktrees, WorkspaceHost } from './workspace-host';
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

function fakeChanges(): HostChanges {
    return {
        status: vi.fn(async () => ({ files: [] })),
        worktreeFiles: vi.fn(async () => [])
    } as unknown as HostChanges;
}

function fakeCheckpoints(): HostCheckpoints {
    return {
        list: vi.fn(async () => []),
        removeWorktree: vi.fn(async () => 0)
    } as unknown as HostCheckpoints;
}

function fakeFileService() {
    return {
        listDirectory: vi.fn(async () => []),
        listFiles: vi.fn(async () => []),
        searchContents: vi.fn(async () => ({ matches: [], truncated: false })),
        info: vi.fn(async () => ({ kind: 'text', size: 0 })),
        readFile: vi.fn(async () => 'text'),
        readRange: vi.fn(async () => Buffer.alloc(0)),
        readExternal: vi.fn(async () => 'text'),
        writeFile: vi.fn(async () => undefined),
        saveFile: vi.fn(async () => ({ status: 'saved' as const, hash: '' })),
        checkCreate: vi.fn(async () => undefined),
        checkMove: vi.fn(async () => undefined),
        createFile: vi.fn(async () => undefined),
        createFolder: vi.fn(async () => undefined),
        move: vi.fn(async () => undefined),
        delete: vi.fn(async () => undefined),
        copyIn: vi.fn(async () => [])
    };
}

function fakeWatcher() {
    return { start: vi.fn(), stop: vi.fn() };
}

function fakeLsp(): LspTransport {
    return { resolve: vi.fn(async () => undefined), start: vi.fn() };
}

/** The git groups, the files, and the language servers of a fake host. The tests of the terminals and the worktrees do not use them. */
const noGit = () => ({ changes: fakeChanges(), checkpoints: fakeCheckpoints(), files: localFiles(fakeFileService() as never, fakeWatcher()), lsp: fakeLsp() });

describe('LocalWorkspaceHost', () => {
    it('calls the local services with local paths', async () => {
        const terminals = fakeTerminals();
        const worktrees = fakeWorktrees();
        const host = new LocalWorkspaceHost({ terminals, worktrees, ...noGit() });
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
        const host = new LocalWorkspaceHost({ terminals, worktrees, ...noGit() });
        await expect(host.worktrees.list('sw-ssh://h1/home/me/app')).rejects.toThrow(/local worktrees cannot use the path "sw-ssh:\/\/h1\/home\/me\/app"/);
        await expect(host.terminals.create({ cwd: 'sw-ssh://h1/home/me', title: 'Shell', cols: 80, rows: 24 }, {})).rejects.toThrow(/SSH host/);
        await expect(host.terminals.killWorktree('sw-ssh://h1/home/me')).rejects.toThrow(/SSH host/);
        expect(worktrees.list).not.toHaveBeenCalled();
        expect(terminals.create).not.toHaveBeenCalled();
        expect(terminals.killWorktree).not.toHaveBeenCalled();
    });

    it('rejects a sw-ssh path in each path argument of the worktree methods', async () => {
        const worktrees = fakeWorktrees();
        const host = new LocalWorkspaceHost({ terminals: fakeTerminals(), worktrees, ...noGit() });
        await expect(host.worktrees.remove('/Users/me/app', 'sw-ssh://h1/home/me/wt')).rejects.toThrow(/SSH host/);
        await expect(host.worktrees.create({ repoPath: '/Users/me/app', branch: 'b' }, 'sw-ssh://h1/home')).rejects.toThrow(/SSH host/);
        await expect(host.terminals.create({ cwd: '/Users/me', worktreePath: 'sw-ssh://h1/home/me', title: 'Shell', cols: 80, rows: 24 }, {})).rejects.toThrow(
            /SSH host/
        );
    });

    it('passes a sw-ssh key in terminal input, in a command, and in the env', async () => {
        const terminals = fakeTerminals();
        const host = new LocalWorkspaceHost({ terminals, worktrees: fakeWorktrees(), ...noGit() });
        host.terminals.write('s1', 'sw-ssh://h1/home');
        expect(terminals.write).toHaveBeenCalledWith('s1', 'sw-ssh://h1/home');
        const options = { cwd: '/Users/me/app', title: 'Agent', cols: 80, rows: 24, command: 'claude "fix sw-ssh://h1/home/me/app"' };
        await host.terminals.create(options, { PROMPT: 'sw-ssh://h1/home' });
        expect(terminals.create).toHaveBeenCalledWith(options, { PROMPT: 'sw-ssh://h1/home' });
    });
});

describe('LocalWorkspaceHost git groups', () => {
    it('calls the git changes and the checkpoints with local paths', async () => {
        const changes = fakeChanges();
        const checkpoints = fakeCheckpoints();
        const host = new LocalWorkspaceHost({ terminals: fakeTerminals(), worktrees: fakeWorktrees(), ...noGit(), changes, checkpoints });
        await host.changes.status('/Users/me/app');
        expect(changes.status).toHaveBeenCalledWith('/Users/me/app');
        await host.checkpoints.list('/Users/me/app');
        expect(checkpoints.list).toHaveBeenCalledWith('/Users/me/app');
    });

    it('rejects a sw-ssh path and does not call the git changes or the checkpoints', async () => {
        const changes = fakeChanges();
        const checkpoints = fakeCheckpoints();
        const host = new LocalWorkspaceHost({ terminals: fakeTerminals(), worktrees: fakeWorktrees(), ...noGit(), changes, checkpoints });
        await expect(host.changes.status('sw-ssh://h1/home/me/app')).rejects.toThrow(/local git changes cannot use the path/);
        await expect(host.changes.worktreeFiles('/Users/me/app', [{ path: 'sw-ssh://h1/home/me/wt' } as never])).rejects.toThrow(/SSH host/);
        await expect(host.checkpoints.list('sw-ssh://h1/home/me/app')).rejects.toThrow(/local checkpoints cannot use the path/);
        await expect(host.checkpoints.removeWorktree('/Users/me/app', 'sw-ssh://h1/home/me/wt')).rejects.toThrow(/SSH host/);
        expect(changes.status).not.toHaveBeenCalled();
        expect(changes.worktreeFiles).not.toHaveBeenCalled();
        expect(checkpoints.list).not.toHaveBeenCalled();
        expect(checkpoints.removeWorktree).not.toHaveBeenCalled();
    });
});

describe('LocalWorkspaceHost files', () => {
    function setup() {
        const service = fakeFileService();
        const watcher = fakeWatcher();
        const host = new LocalWorkspaceHost({
            terminals: fakeTerminals(),
            worktrees: fakeWorktrees(),
            ...noGit(),
            files: localFiles(service as never, watcher)
        });
        return { service, watcher, host };
    }

    it('calls the file service and the file watcher with local paths', async () => {
        const { service, watcher, host } = setup();
        await expect(host.files.readFile('/Users/me/app', 'src/a.ts')).resolves.toBe('text');
        expect(service.readFile).toHaveBeenCalledWith('/Users/me/app', 'src/a.ts');
        await host.files.searchContents('/Users/me/app', 'needle', true);
        expect(service.searchContents).toHaveBeenCalledWith('/Users/me/app', 'needle', true);
        await host.files.copyIn('/Users/me/app', ['/Users/me/Desktop/a.png'], 'img');
        expect(service.copyIn).toHaveBeenCalledWith('/Users/me/app', ['/Users/me/Desktop/a.png'], 'img');
        await host.files.watch('/Users/me/app');
        expect(watcher.start).toHaveBeenCalledWith('/Users/me/app');
        await host.files.unwatch('/Users/me/app');
        expect(watcher.stop).toHaveBeenCalledWith('/Users/me/app');
    });

    it('rejects a sw-ssh path and does not call the file service or the file watcher', async () => {
        const { service, watcher, host } = setup();
        await expect(host.files.readFile('sw-ssh://h1/home/me/app', 'a.ts')).rejects.toThrow(/local files cannot use the path/);
        await expect(host.files.readExternal('sw-ssh://h1/home/me/app/a.ts')).rejects.toThrow(/SSH host/);
        await expect(host.files.copyIn('/Users/me/app', ['sw-ssh://h1/home/me/a.png'], '')).rejects.toThrow(/SSH host/);
        await expect(host.files.watch('sw-ssh://h1/home/me/app')).rejects.toThrow(/SSH host/);
        expect(service.readFile).not.toHaveBeenCalled();
        expect(service.readExternal).not.toHaveBeenCalled();
        expect(service.copyIn).not.toHaveBeenCalled();
        expect(watcher.start).not.toHaveBeenCalled();
    });

    it('gives a path map for each method of the file service', () => {
        const internal = ['constructor', 'ignoredPaths', 'locate', 'newEntry', 'movePaths'];
        const methods = Object.getOwnPropertyNames(FileService.prototype).filter(name => !internal.includes(name));
        expect(Object.keys(FILE_PATHS).sort()).toEqual([...methods, 'watch', 'unwatch'].sort());
    });
});

describe('LocalWorkspaceHost language servers', () => {
    it('calls the transport with local paths and rejects a sw-ssh path', async () => {
        const lsp = fakeLsp();
        const host = new LocalWorkspaceHost({ terminals: fakeTerminals(), worktrees: fakeWorktrees(), ...noGit(), lsp });
        await host.lsp.resolve('go', '/Users/me/app');
        expect(lsp.resolve).toHaveBeenCalledWith('go', '/Users/me/app');
        await expect(host.lsp.resolve('go', 'sw-ssh://h1/home/me/app')).rejects.toThrow(/local language servers cannot use the path/);
        const start = { root: 'sw-ssh://h1/home/me/app', languageId: 'go', command: { command: 'gopls', args: [] }, onStderr: () => undefined };
        await expect(host.lsp.start(start)).rejects.toThrow(/SSH host/);
        expect(lsp.start).not.toHaveBeenCalled();
    });
});

describe('unavailableGroup', () => {
    it('gives each git method of an SSH host, and each method rejects with the "not available" text', async () => {
        const changes = unavailableGroup<HostChanges>(Object.keys(CHANGES_PATHS));
        const checkpoints = unavailableGroup<HostCheckpoints>(Object.keys(CHECKPOINT_PATHS));
        expect(Object.keys(changes).sort()).toEqual(Object.keys(CHANGES_PATHS).sort());
        await expect(changes.status('/home/me/app')).rejects.toThrow(REMOTE_NOT_AVAILABLE);
        await expect(checkpoints.list('/home/me/app')).rejects.toThrow(REMOTE_NOT_AVAILABLE);
    });

    it('gives each file method of an SSH host, and each method rejects with the "not available" text', async () => {
        const files = unavailableGroup<HostFiles>(Object.keys(FILE_PATHS));
        expect(Object.keys(files).sort()).toEqual(Object.keys(FILE_PATHS).sort());
        await expect(files.readFile('/home/me/app', 'a.ts')).rejects.toThrow(REMOTE_NOT_AVAILABLE);
        await expect(files.watch('/home/me/app')).rejects.toThrow(REMOTE_NOT_AVAILABLE);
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
    const local = new LocalWorkspaceHost({ terminals: fakeTerminals(), worktrees: fakeWorktrees(), ...noGit() });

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
        const remote = { id: 'h1', state: 'connected', terminals: fakeTerminals(), worktrees: fakeWorktrees(), ...noGit() } satisfies WorkspaceHost;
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
        await store.save({ id: 'h1', alias: 'box', displayName: 'Box', architecture: 'x64', settings: { agentForwarding: false, appTools: false } });
        await store.save({ id: 'h1', alias: 'box', displayName: 'Build box', settings: { agentForwarding: true, appTools: false } });
        expect(await new HostStore(file).list()).toEqual([
            { id: 'h1', alias: 'box', displayName: 'Build box', settings: { agentForwarding: true, appTools: false } }
        ]);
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
        expect(await new HostStore(file).list()).toEqual([
            { id: 'h3', alias: 'dev', displayName: 'dev', settings: { agentForwarding: false, appTools: false } }
        ]);
    });

    it('keeps all changes of calls at the same time', async () => {
        const store = new HostStore(file);
        const settings = { agentForwarding: false, appTools: false };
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
        await expect(
            new HostStore(file).save({ id: 'local', alias: 'box', displayName: 'Box', settings: { agentForwarding: false, appTools: false } })
        ).rejects.toThrow(/not valid/);
    });
});
