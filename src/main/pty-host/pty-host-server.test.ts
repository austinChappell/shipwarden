import { AsyncLocalStorage } from 'async_hooks';
import { mkdtempSync, rmSync } from 'fs';
import { connect } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { createMessageConnection, SocketMessageReader, SocketMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node';
import { afterEach, describe, expect, it } from 'vitest';
import { HostMethods } from './protocol';
import { PtyHostServer } from './pty-host-server';

const TOKEN = 'secret';

describe('the request context of the PTY host server', () => {
    let folder: string;
    let server: PtyHostServer | undefined;
    const connections: MessageConnection[] = [];

    afterEach(() => {
        connections.splice(0).forEach(connection => connection.dispose());
        server?.stop();
        server = undefined;
        rmSync(folder, { recursive: true, force: true });
    });

    async function setup() {
        folder = mkdtempSync(join(tmpdir(), 'sw-ctx-'));
        const socketPath = join(folder, 'host.sock');
        const agentKey = new AsyncLocalStorage<string | undefined>();
        server = new PtyHostServer({
            socketPath,
            buildId: 'test',
            onIdle: () => undefined,
            token: () => TOKEN,
            methods: {
                // The await shows that the key stays after an async step of the handler.
                'test/agentKey': async () => {
                    await Promise.resolve();
                    return agentKey.getStore() ?? 'none';
                }
            },
            runMethod: (context, run) => agentKey.run(context.agentKey, run)
        });
        await server.start();
        const open = async (): Promise<MessageConnection> => {
            const socket = connect(socketPath);
            await new Promise<void>((resolve, reject) => socket.once('connect', resolve).once('error', reject));
            const connection = createMessageConnection(new SocketMessageReader(socket), new SocketMessageWriter(socket));
            connection.listen();
            connections.push(connection);
            return connection;
        };
        return { open };
    }

    it('gives each request the agent key from the hello of its connection', async () => {
        const { open } = await setup();
        const forwarded = await open();
        await forwarded.sendRequest(HostMethods.hello, { token: TOKEN, agentKey: 'h1' });
        expect(await forwarded.sendRequest('test/agentKey')).toBe('h1');
        // A ping without a key keeps the key.
        await forwarded.sendRequest(HostMethods.hello, { token: TOKEN });
        expect(await forwarded.sendRequest('test/agentKey')).toBe('h1');

        // Another app on the same daemon has no agent forwarding. Its requests get no key.
        const plain = await open();
        await plain.sendRequest(HostMethods.hello, { token: TOKEN });
        expect(await plain.sendRequest('test/agentKey')).toBe('none');
        expect(await forwarded.sendRequest('test/agentKey')).toBe('h1');
    });
});
