import { mkdtempSync, rmSync } from 'fs';
import { connect as connectSocket, createServer } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { ResponseError } from 'vscode-jsonrpc/node';
import { HttpError, type RemoteServer } from '../remote/remote-server';
import { connectHelper, releaseHelperHosts, type HelperConnection } from './helper-link';
import { HelperServer } from './helper-server';

describe('the start requests between the helper and the app', () => {
    const cleanups: (() => void)[] = [];
    afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()));

    async function connect(startAgent: (body: unknown) => Promise<never>): Promise<{ server: HelperServer; link: HelperConnection }> {
        const folder = mkdtempSync(join(tmpdir(), 'sw-link-'));
        const server = new HelperServer({ socketPath: join(folder, 'h.sock'), buildId: 'b', remote: {} as RemoteServer, onResize: () => undefined });
        await server.start();
        const link = await connectHelper(join(folder, 'h.sock'), {
            snapshot: async () => ({ projects: [], agents: [] }),
            approvePullRequest: async () => undefined,
            answerRun: async () => undefined,
            startOptions: async () => ({ repos: [], agents: [], tasks: [] }),
            startAgent,
            statusChanged: () => undefined
        });
        cleanups.push(() => {
            link?.close();
            server.stop();
            rmSync(folder, { recursive: true, force: true });
        });
        await link!.hello();
        return { server, link: link! };
    }

    it('gives the HTTP status of an error of the app to the helper', async () => {
        const { server } = await connect(async () => {
            throw new HttpError(503, 'The ShipWarden window is closed.');
        });
        const error = await server.appStartAgent({ repoPath: '/repo', prompt: 'x' }).catch(caught => caught);
        expect(error).toBeInstanceOf(ResponseError);
        expect((error as ResponseError<unknown>).code).toBe(503);
        expect((error as Error).message).toBe('The ShipWarden window is closed.');
        expect(await server.appStartOptions()).toEqual({ repos: [], agents: [], tasks: [] });
    });
});

describe('the release of the SSH hosts', () => {
    const cleanups: (() => void)[] = [];
    afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()));

    function folder(): string {
        const path = mkdtempSync(join(tmpdir(), 'sw-link-'));
        cleanups.push(() => rmSync(path, { recursive: true, force: true }));
        return path;
    }

    it('tells the helper about the app before the hello answer, and again when the app disconnects', async () => {
        const socketPath = join(folder(), 'h.sock');
        const changes: boolean[] = [];
        const server = new HelperServer({
            socketPath,
            buildId: 'b',
            remote: {} as RemoteServer,
            onResize: () => undefined,
            onAppConnected: connected => changes.push(connected)
        });
        await server.start();
        cleanups.push(() => server.stop());

        // A connection without a hello is not an app.
        await new Promise<void>(resolve => {
            const socket = connectSocket(socketPath, () => socket.end());
            socket.on('close', () => resolve());
        });
        expect(changes).toEqual([]);

        await releaseHelperHosts(socketPath);
        expect(changes[0]).toBe(true);
        for (let i = 0; i < 100 && changes.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
        expect(changes).toEqual([true, false]);
    });

    it('returns without a helper, and stops the wait for a helper that does not answer', async () => {
        const path = folder();
        await releaseHelperHosts(join(path, 'none.sock'));
        const server = createServer(() => undefined);
        await new Promise<void>(resolve => server.listen(join(path, 'h.sock'), resolve));
        cleanups.push(() => server.close());
        const started = Date.now();
        await releaseHelperHosts(join(path, 'h.sock'), 50);
        expect(Date.now() - started).toBeLessThan(1500);
    });
});
