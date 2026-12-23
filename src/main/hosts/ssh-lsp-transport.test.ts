import { describe, expect, it, vi } from 'vitest';
import { LspMethods, MAX_INLINE_RESULT_BYTES } from '../host-runtime/protocol';
import type { LspServerExit } from '../lsp/lsp-transport';
import { SshLspTransport, type SshLspTransportOptions } from './ssh-lsp-transport';

const LARGE = 'x'.repeat(MAX_INLINE_RESULT_BYTES + 1);

/** Starts a server on a fake host. `requests` has the calls of the main channel. */
async function startServer(options: Partial<SshLspTransportOptions> = {}) {
    const requests: [string, unknown[]][] = [];
    const answer = options.request ?? (async () => undefined);
    const transport = new SshLspTransport({
        hostId: 'h1',
        toHost: path => path,
        bulkRequest: async () => {
            throw new Error('The disk is full.');
        },
        value: async result => (result as { value: unknown }).value,
        ...options,
        request: (method, params) => {
            requests.push([method, params]);
            return answer(method, params);
        }
    });
    const server = await transport.start({ root: '/w', languageId: 'go', command: { command: 'gopls', args: [] }, onStderr: () => undefined });
    server.connection.listen();
    const { id } = requests[0][1][0] as { id: string };
    let exit: LspServerExit | undefined;
    void server.exit.then(value => (exit = value));
    const methods = () => requests.map(([method]) => method);
    return { transport, server, id, methods, exit: () => exit };
}

/** Answers the stop request only when the test calls `resolve` or `reject`. */
function heldStop() {
    let resolve: (value: unknown) => void = () => undefined;
    let reject: (error: Error) => void = () => undefined;
    const stopped = new Promise<unknown>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    const request = (method: string) => (method === LspMethods.stop ? stopped : Promise.resolve(undefined));
    return { resolve, reject, request };
}

describe('SshLspTransport', () => {
    it('stops the server when a large notification fails, and sends no later message', async () => {
        const { server, methods } = await startServer();
        const large = server.connection.sendNotification('textDocument/didChange', { text: LARGE });
        const waiting = server.connection.sendNotification('textDocument/didChange', { text: 'b' });
        await expect(large).rejects.toThrow('The disk is full.');
        await expect(waiting).rejects.toThrow('is not running');
        expect(await server.exit).toEqual({ code: null, signal: null, failed: 'The disk is full.' });
        expect(methods()).toEqual([LspMethods.start, LspMethods.stop]);
    });

    it('does not stop the server when a large request fails, because the caller gets the error', async () => {
        const { server, methods, exit } = await startServer();
        await expect(server.connection.sendRequest('test/large', { text: LARGE })).rejects.toThrow('The disk is full.');
        await server.connection.sendNotification('textDocument/didChange', { text: 'b' });
        expect(methods()).toEqual([LspMethods.start, LspMethods.send]);
        expect(exit()).toBeUndefined();
    });

    it('reports the reason when the read of a large message fails and the host still answers', async () => {
        const stop = heldStop();
        const received = vi.fn();
        const { transport, server, id, exit } = await startServer({
            request: stop.request,
            value: async result => {
                if ('bulk' in (result as object)) throw new Error('The read timed out.');
                return (result as { value: unknown }).value;
            }
        });
        server.connection.onNotification('test/after', received);
        transport.receive({ id, message: { bulk: { id: 'a'.repeat(32), bytes: 1 } } });
        transport.receive({ id, message: { value: { jsonrpc: '2.0', method: 'test/after' } as never } });
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(exit()).toBeUndefined();
        stop.resolve(undefined);
        expect(await server.exit).toEqual({ code: null, signal: null, failed: 'The read timed out.' });
        expect(received).not.toHaveBeenCalled();
    });

    it('reports a lost server when a bulk transfer fails a moment before the link drops', async () => {
        const dropped = heldStop();
        const first = await startServer({ request: dropped.request });
        await expect(first.server.connection.sendNotification('textDocument/didOpen', { text: LARGE })).rejects.toThrow();
        first.transport.linkDropped('ssh was killed.');
        dropped.reject(new Error('The connection got disposed.'));
        expect(await first.server.exit).toEqual({ code: null, signal: null, lost: 'ssh was killed.' });

        // The stop request can also fail before the app sees that the link dropped.
        const closing = heldStop();
        const second = await startServer({ request: closing.request });
        await expect(second.server.connection.sendNotification('textDocument/didOpen', { text: LARGE })).rejects.toThrow();
        closing.reject(new Error('Connection is closed.'));
        expect(await second.server.exit).toEqual({ code: null, signal: null, lost: 'The disk is full.' });
    });

    it('reports the exit code when the host refuses a small notification because the server is stopping', async () => {
        const { transport, server, id, methods, exit } = await startServer({
            request: async method => {
                if (method === LspMethods.send) throw new Error('write EPIPE');
            }
        });
        await expect(server.connection.sendNotification('textDocument/didChange', { text: 'b' })).rejects.toThrow('EPIPE');
        await expect(server.connection.sendNotification('textDocument/didChange', { text: 'c' })).rejects.toThrow('is not running');
        expect(methods()).toEqual([LspMethods.start, LspMethods.send, LspMethods.stop]);
        expect(exit()).toBeUndefined();
        transport.receive({ id, exit: { code: 4, signal: null } });
        expect(await server.exit).toEqual({ code: 4, signal: null });
    });
});
