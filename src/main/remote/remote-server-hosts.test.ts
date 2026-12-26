import { mkdtempSync, rmSync } from 'fs';
import { request } from 'https';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_REMOTE_SETTINGS, type RemoteProject, type ScreenSnapshot } from '@shared/remote';
import type { TerminalReplay, TerminalSession } from '@shared/terminal';
import { NEEDS_INPUT_DELAY_MS } from '../push/push-notifier';
import { RemoteDevices } from './remote-devices';
import { HttpError, RemoteServer, type RemoteBackend } from './remote-server';
import { ensureTlsIdentity } from './tls-identity';

const CWD = 'sw-ssh://build-1/home/me/.shipwarden/worktrees/api/fix-login';

describe('RemoteServer with an agent on an SSH host', () => {
    let folder: string;
    let server: RemoteServer;
    let token: string;
    let session: TerminalSession;
    let replay: () => Promise<TerminalReplay>;
    let connected: boolean;
    let snapshot: () => Promise<{ projects: RemoteProject[]; agents: [] }>;
    const push = vi.fn(async () => undefined);
    const write = vi.fn();
    const sessions = vi.fn(async () => [session]);
    const closes: (() => void)[] = [];

    beforeEach(async () => {
        folder = mkdtempSync(join(tmpdir(), 'sw-remote-host-'));
        session = { id: 'r1', title: 'Claude', cwd: CWD, worktreePath: CWD, isAgent: true, exited: false, cols: 40, rows: 3 };
        replay = async () => ({ data: 'first', seq: 1 });
        connected = true;
        snapshot = async () => ({ projects: [], agents: [] });
        const devices = new RemoteDevices(join(folder, 'devices.json'));
        server = new RemoteServer({
            devices,
            identity: () => ensureTlsIdentity(folder),
            hosts: () => ['127.0.0.1'],
            listenHost: '127.0.0.1',
            push: { send: push },
            backend: {
                macName: () => 'Mac',
                version: '1',
                snapshot: () => snapshot(),
                sessions,
                session: async (id: string) => (id === session.id ? session : undefined),
                replay: () => replay(),
                write,
                checkInput: async () => {
                    if (!connected) throw new HttpError(409, 'The host "Build server" is offline.');
                },
                onStatusChanged: () => undefined
            } as unknown as RemoteBackend
        });
        await server.apply({ ...DEFAULT_REMOTE_SETTINGS, enabled: true, port: 0 });
        token = (await devices.pair(devices.startPairing().code, 'Phone'))!.token;
    });

    afterEach(async () => {
        vi.useRealTimers();
        closes.splice(0).forEach(close => close());
        await server.stop();
        rmSync(folder, { recursive: true, force: true });
        vi.clearAllMocks();
    });

    /** Opens a GET request and returns the text that it got until now. */
    function open(path: string): () => string {
        let body = '';
        const req = request({ host: '127.0.0.1', port: server.port, path, rejectUnauthorized: false, headers: { Authorization: `Bearer ${token}` } });
        req.on('response', res => res.setEncoding('utf8').on('data', chunk => (body += chunk)));
        req.on('error', () => undefined);
        req.end();
        closes.push(() => req.destroy());
        return () => body;
    }

    /** Opens a screen stream. `text` gives the first line of the last screen, and `ended` tells if the stream had an exit. */
    function openScreen() {
        let body = '';
        const req = request({
            host: '127.0.0.1',
            port: server.port,
            path: '/v1/sessions/r1/screen',
            rejectUnauthorized: false,
            headers: { Authorization: `Bearer ${token}` }
        });
        req.on('response', res => res.setEncoding('utf8').on('data', chunk => (body += chunk)));
        req.on('error', () => undefined);
        req.end();
        closes.push(() => req.destroy());
        return {
            text: () => {
                const last = [...body.matchAll(/event: screen\ndata: (.*)\n\n/g)].at(-1);
                return last && (JSON.parse(last[1]) as ScreenSnapshot).lines[0].map(run => run.t).join('');
            },
            ended: () => body.includes('event: exit')
        };
    }

    function input(): Promise<number | undefined> {
        return new Promise((resolve, reject) => {
            const req = request(
                {
                    host: '127.0.0.1',
                    port: server.port,
                    method: 'POST',
                    path: '/v1/sessions/r1/input',
                    rejectUnauthorized: false,
                    headers: { Authorization: `Bearer ${token}` }
                },
                res => {
                    res.resume();
                    resolve(res.statusCode);
                }
            );
            req.on('error', reject);
            req.end(JSON.stringify({ text: 'yes' }));
        });
    }

    it('shows the screen, and loads it again after a connect of the host', async () => {
        const screen = openScreen();
        await vi.waitFor(() => expect(screen.text()).toBe('first'));
        server.terminalData('r1', ' live', 2);
        await vi.waitFor(() => expect(screen.text()).toBe('first live'));

        // The link was down, and this process missed output. A live chunk comes before the replay.
        let answer: (value: TerminalReplay) => void = () => undefined;
        replay = () => new Promise(resolve => (answer = resolve));
        server.hostConnected('build-1', [session]);
        server.terminalData('r1', '!', 6);
        server.terminalData('r1', 'old', 5);
        answer({ data: 'all output', seq: 5 });
        await vi.waitFor(() => expect(screen.text()).toBe('all output!'));

        // A replay that fails keeps the screen. A different host changes nothing.
        replay = () => Promise.reject(new Error('offline'));
        server.hostConnected('build-1', [session]);
        server.hostConnected('build-2', []);
        server.terminalData('r1', '?', 7);
        await vi.waitFor(() => expect(screen.text()).toBe('all output!?'));
        expect(screen.ended()).toBe(false);

        // The agent ended while the link was down.
        server.hostConnected('build-1', []);
        await vi.waitFor(() => expect(screen.ended()).toBe(true));
    });

    it('sends a new snapshot after a connect of the host', async () => {
        const events = open('/v1/events');
        await vi.waitFor(() => expect(events()).toContain('event: agents'));
        expect(events()).not.toContain('event: snapshot');
        snapshot = async () => ({ projects: [{ id: 'p', name: 'After the connect', repos: [] }], agents: [] });
        server.hostConnected('build-1', [session]);
        await vi.waitFor(() => expect(events()).toMatch(/event: snapshot\ndata: .*After the connect/));
    });

    it('sends a new snapshot when the host connected while the phone loaded its state', async () => {
        let answer: () => void = () => undefined;
        snapshot = () => new Promise(resolve => (answer = () => resolve({ projects: [], agents: [] })));
        const state = open('/v1/state');
        await vi.waitFor(() => {
            answer();
            expect(state()).toContain('protocol');
        });
        server.hostConnected('build-1', [session]);
        snapshot = async () => ({ projects: [], agents: [] });
        const events = open('/v1/events');
        await vi.waitFor(() => expect(events()).toContain('event: snapshot'));
    });

    it('refuses input while the host is not connected', async () => {
        expect(await input()).toBe(200);
        connected = false;
        expect(await input()).toBe(409);
        expect(write).toHaveBeenCalledExactlyOnceWith('r1', 'yes');
    });

    it('does not read the full list, which waits for all hosts, for a screen or an input', async () => {
        const screen = openScreen();
        await vi.waitFor(() => expect(screen.text()).toBe('first'));
        expect(await input()).toBe(200);
        expect(sessions).not.toHaveBeenCalled();
    });

    it('sends one notification for a wait that started before the connect of the host', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const waiting: TerminalSession = { ...session, agentState: 'waiting', agentStateAt: Date.now() + 1000 };
        server.hostConnected('build-1', [waiting]);
        server.agentState('r1', 'waiting');
        await vi.advanceTimersByTimeAsync(NEEDS_INPUT_DELAY_MS);
        server.hostConnected('build-1', [waiting]);
        await vi.advanceTimersByTimeAsync(NEEDS_INPUT_DELAY_MS);
        expect(push).toHaveBeenCalledExactlyOnceWith({ kind: 'needsInput', agentId: 'r1', worktree: 'fix-login' });

        // The agent got its answer while the link was down. A wait from before the start of this process sends nothing.
        server.hostConnected('build-1', [{ ...session, agentState: 'working' }]);
        server.hostConnected('build-1', [{ ...waiting, agentStateAt: 1 }]);
        await vi.advanceTimersByTimeAsync(NEEDS_INPUT_DELAY_MS);
        expect(push).toHaveBeenCalledOnce();
    });
});
