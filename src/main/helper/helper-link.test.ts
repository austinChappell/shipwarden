import { mkdtempSync, rmSync } from 'fs';
import { connect as connectSocket, createServer } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { ResponseError } from 'vscode-jsonrpc/node';
import { DEFAULT_HOST_SETTINGS } from '@shared/hosts';
import { HttpError, type RemoteServer } from '../remote/remote-server';
import { connectHelper, releaseHelperHosts, type HelperConnection } from './helper-link';
import { HelperServer } from './helper-server';
import type { HostSessionList } from './host-sessions';

const noHosts = { hostSessions: async () => [], hostReplay: async () => ({ data: '', seq: 0 }), hostWrite: () => undefined };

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
            statusChanged: () => undefined,
            ...noHosts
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

describe('the sessions on the SSH hosts', () => {
    it('go from the app to the phone server of the helper, and the input goes back', async () => {
        const folder = mkdtempSync(join(tmpdir(), 'sw-link-'));
        const calls: unknown[][] = [];
        const record =
            (name: string) =>
            (...args: unknown[]) =>
                void calls.push([name, ...args]);
        const remote = {
            agentsChanged: record('changed'),
            agentState: record('state'),
            terminalData: record('data'),
            terminalExited: record('exited'),
            hostConnected: record('connected')
        } as unknown as RemoteServer;
        const server = new HelperServer({ socketPath: join(folder, 'h.sock'), buildId: 'b', remote, onResize: () => undefined });
        await expect(server.appHostSessions()).rejects.toThrow('not open');
        await server.start();
        const list: HostSessionList[] = [
            { link: { config: { id: 'b1', alias: 'b', displayName: 'Build', settings: DEFAULT_HOST_SETTINGS }, connection: 'connected' }, sessions: [] }
        ];
        const link = await connectHelper(join(folder, 'h.sock'), {
            snapshot: async () => ({ projects: [], agents: [] }),
            approvePullRequest: async () => undefined,
            answerRun: async () => undefined,
            startOptions: async () => ({ repos: [], agents: [], tasks: [] }),
            startAgent: async () => Promise.reject(new Error('not used')),
            statusChanged: () => undefined,
            hostSessions: async () => list,
            hostReplay: async id => ({ data: `screen of ${id}`, seq: 4 }),
            hostWrite: record('write')
        });
        try {
            await link!.hello();
            expect(await server.appHostSessions()).toEqual(list);
            expect(await server.appHostReplay('r1')).toEqual({ data: 'screen of r1', seq: 4 });
            server.appHostWrite('r1', 'yes');
            link!.hosts.agentsChanged();
            link!.hosts.agentState('r1', 'waiting');
            link!.hosts.agentState('r1', undefined);
            link!.hosts.terminalData('r1', 'x', 5);
            link!.hosts.terminalExited('r1');
            link!.hosts.hostConnected('b1', []);
            for (let i = 0; i < 100 && calls.length < 7; i++) await new Promise(resolve => setTimeout(resolve, 5));
            expect(calls.filter(call => call[0] === 'write')).toEqual([['write', 'r1', 'yes']]);
            expect(calls.filter(call => call[0] !== 'write')).toEqual([
                ['changed'],
                ['state', 'r1', 'waiting'],
                ['state', 'r1', undefined],
                ['data', 'r1', 'x', 5],
                ['exited', 'r1'],
                ['connected', 'b1', []]
            ]);
        } finally {
            link?.close();
            server.stop();
            rmSync(folder, { recursive: true, force: true });
        }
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
