import { realpathSync } from 'fs';
import { tmpdir } from 'os';
import { describe, expect, it, vi } from 'vitest';
import { SERVER_CRASHED, type LspServerCrash, type LspServerMessage } from '@shared/lsp';
import { LOCAL_HOST, parseWorkspacePath, REMOTE_NOT_AVAILABLE } from '@shared/workspace-path';
import { unavailableGroup } from '../hosts/ssh-workspace-host';
import type { WorkspaceHost } from '../hosts/workspace-host';
import type { LspServerExit, LspTransport } from './lsp-transport';
import type { ServerInstaller } from './server-install';

// By default, a server that writes to stderr and stops with exit code 3 before it answers "initialize".
const server = vi.hoisted(() => ({ command: { command: 'sh', args: ['-c', 'echo "Could not find gem sorbet" >&2; exit 3'] } }));

vi.mock('./servers', () => ({
    serverForLanguage: () => ({
        id: 'ruby',
        name: 'Sorbet or ruby-lsp',
        languages: ['ruby'],
        installable: false,
        installHint: 'Run "gem install ruby-lsp".',
        resolve: async () => server.command
    })
}));

const { LspManager } = await import('./lsp-manager');
const { LocalLspTransport } = await import('./local-lsp-transport');

const hostWith = (lsp: LspTransport) => ({ lsp }) as WorkspaceHost;
/** A local path goes to the transport of this Mac. A `sw-ssh://` path goes to a host without language servers. */
const hosts = {
    resolve: (pathOrUri: string) => {
        const { host, path } = parseWorkspacePath(pathOrUri);
        return { host: hostWith(host === LOCAL_HOST ? new LocalLspTransport() : unavailableGroup<LspTransport>(['resolve', 'start'])), path };
    }
};

/** A server that answers each request, and stops with exit code 4 when it gets the "crash" notification. */
const WORKING_SERVER = `
let buffer = Buffer.alloc(0);
process.stdin.on('data', data => {
    buffer = Buffer.concat([buffer, data]);
    for (;;) {
        const end = buffer.indexOf('\\r\\n\\r\\n');
        if (end < 0) return;
        const length = Number(/Content-Length: (\\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
        if (buffer.length < end + 4 + length) return;
        const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString());
        buffer = buffer.subarray(end + 4 + length);
        if (message.method === 'crash') { console.error('it broke'); process.exitCode = 4; process.stdin.destroy(); return; }
        if (message.method === 'exit') process.exit(0);
        if (message.id === undefined) continue;
        const result = message.method === 'initialize' ? { capabilities: { hoverProvider: true } } : { method: message.method, cwd: process.cwd() };
        const text = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
        process.stdout.write('Content-Length: ' + Buffer.byteLength(text) + '\\r\\n\\r\\n' + text);
    }
});
`;

describe('LspManager', () => {
    it('reports a server that stops at the start, with the exit code and the stderr lines', async () => {
        const messages: LspServerMessage[] = [];
        const manager = new LspManager(message => messages.push(message), Promise.resolve(), {} as ServerInstaller, hosts);

        expect(await manager.ensure('/tmp', 'ruby')).toBeUndefined();

        const crashes = messages.filter(message => message.method === SERVER_CRASHED);
        expect(crashes).toHaveLength(1);
        expect(crashes[0].params as LspServerCrash).toEqual({
            serverId: 'ruby',
            name: 'Sorbet or ruby-lsp',
            root: '/tmp',
            languages: ['ruby'],
            command: 'sh -c echo "Could not find gem sorbet" >&2; exit 3',
            reason: 'exit code 3',
            output: 'Could not find gem sorbet'
        });
    });

    it('reports a command that does not exist', async () => {
        server.command = { command: '/no/such/srb', args: [] };
        const messages: LspServerMessage[] = [];
        const manager = new LspManager(message => messages.push(message), Promise.resolve(), {} as ServerInstaller, hosts);

        expect(await manager.ensure('/tmp', 'ruby')).toBeUndefined();

        const crash = messages.find(message => message.method === SERVER_CRASHED)?.params as LspServerCrash;
        expect(crash.reason).toBe('it did not start: spawn /no/such/srb ENOENT');
    });

    it('runs a server in the worktree and stops it without a crash', async () => {
        server.command = { command: process.execPath, args: ['-e', WORKING_SERVER] };
        const messages: LspServerMessage[] = [];
        const manager = new LspManager(message => messages.push(message), Promise.resolve(), {} as ServerInstaller, hosts);
        const root = realpathSync(tmpdir());

        const info = await manager.ensure(root, 'ruby');
        expect(info).toEqual({ key: `ruby:${root}`, serverId: 'ruby', root, capabilities: { hoverProvider: true } });
        expect(await manager.request(info!.key, 'test/echo', {})).toEqual({ method: 'test/echo', cwd: root });

        await manager.stopRoot(root);
        expect(() => manager.request(info!.key, 'test/echo', {})).toThrow(/is not running/);
        expect(messages).toEqual([]);
    });

    it('reports a running server that stops, and then its exit', async () => {
        server.command = { command: process.execPath, args: ['-e', WORKING_SERVER] };
        const messages: LspServerMessage[] = [];
        const manager = new LspManager(message => messages.push(message), Promise.resolve(), {} as ServerInstaller, hosts);

        const info = await manager.ensure('/tmp', 'ruby');
        manager.notify(info!.key, 'crash', {});
        await vi.waitFor(() => expect(messages).toHaveLength(2), 5000);

        expect(messages[0]).toMatchObject({ method: SERVER_CRASHED, params: { reason: 'exit code 4', output: 'it broke' } });
        expect(messages[1]).toEqual({ key: info!.key, method: 'shipwarden/serverExited', params: { code: 4 } });
    });

    it('does not report a crash when the app loses the link to the host of the server', async () => {
        const messages: LspServerMessage[] = [];
        const local = new LocalLspTransport();
        let lose: () => void = () => undefined;
        const lsp: LspTransport = {
            resolve: async () => ({ command: process.execPath, args: ['-e', WORKING_SERVER] }),
            start: async options => {
                const process = await local.start(options);
                const exit = new Promise<LspServerExit>(resolve => {
                    lose = () => resolve({ code: null, signal: null, lost: 'ssh was killed.' });
                });
                return { ...process, exit };
            }
        };
        const manager = new LspManager(message => messages.push(message), Promise.resolve(), {} as ServerInstaller, {
            resolve: () => ({ host: hostWith(lsp), path: '/tmp' })
        });
        const info = await manager.ensure('sw-ssh://h1/tmp', 'ruby');
        manager.notify(info!.key, 'exit', {});
        lose();
        await vi.waitFor(() => expect(messages).toHaveLength(1));
        expect(messages[0]).toEqual({ key: 'ruby:sw-ssh://h1/tmp', method: 'shipwarden/serverExited', params: { code: null } });
    });

    it('reports a crash with the reason when the app stopped the server because a message was lost', async () => {
        const messages: LspServerMessage[] = [];
        const local = new LocalLspTransport();
        let fail: () => void = () => undefined;
        const lsp: LspTransport = {
            resolve: async () => ({ command: process.execPath, args: ['-e', WORKING_SERVER] }),
            start: async options => {
                const process = await local.start(options);
                const exit = new Promise<LspServerExit>(resolve => {
                    fail = () => resolve({ code: null, signal: null, failed: 'The disk is full.' });
                });
                return { ...process, exit };
            }
        };
        const manager = new LspManager(message => messages.push(message), Promise.resolve(), {} as ServerInstaller, {
            resolve: () => ({ host: hostWith(lsp), path: '/tmp' })
        });
        const info = await manager.ensure('sw-ssh://h1/tmp', 'ruby');
        manager.notify(info!.key, 'exit', {});
        fail();
        await vi.waitFor(() => expect(messages).toHaveLength(2));
        expect(messages[0]).toMatchObject({ method: SERVER_CRASHED, params: { reason: 'a message was lost: The disk is full' } });
        expect(messages[1]).toMatchObject({ method: 'shipwarden/serverExited' });
    });

    it('does not start a local server for a worktree on an SSH host', async () => {
        const messages: LspServerMessage[] = [];
        const manager = new LspManager(message => messages.push(message), Promise.resolve(), {} as ServerInstaller, hosts);

        await expect(manager.ensure('sw-ssh://h1/tmp', 'ruby')).rejects.toThrow(REMOTE_NOT_AVAILABLE);
        expect(messages).toEqual([]);
    });

    it('names the host of a missing server and tells how to install it there', async () => {
        const manager = new LspManager(() => undefined, Promise.resolve(), {} as ServerInstaller, {
            resolve: () => ({
                host: {
                    lsp: { resolve: async () => undefined },
                    serverInstallTarget: () => ({ id: 'h1', name: 'devbox' })
                } as unknown as WorkspaceHost,
                path: '/srv/app'
            })
        });
        const missing = await manager.missing('sw-ssh://h1/srv/app', 'ruby');
        expect(missing).toMatchObject({ serverId: 'ruby', host: { id: 'h1', name: 'devbox' } });
        expect(missing?.unavailable).toContain('Do this on "devbox".');

        const local = new LspManager(() => undefined, Promise.resolve(), {} as ServerInstaller, {
            resolve: () => ({ host: { lsp: { resolve: async () => undefined } } as unknown as WorkspaceHost, path: '/r' })
        });
        expect(await local.missing('/r', 'ruby')).toEqual({
            serverId: 'ruby',
            name: 'Sorbet or ruby-lsp',
            unavailable: 'Run "gem install ruby-lsp". Then restart ShipWarden.'
        });
    });
});
