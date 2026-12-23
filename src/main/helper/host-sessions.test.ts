import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_HOST_SETTINGS, type HostConnectionState } from '@shared/hosts';
import type { TerminalSession } from '@shared/terminal';
import type { WorkspaceHost } from '../hosts/workspace-host';
import { HttpError } from '../remote/remote-server';
import { findSession, HostSessions, hostSessionLists, type HostSessionList, type HostSessionSource } from './host-sessions';

const session = (id: string): TerminalSession => ({ id, title: 'Claude', cwd: 'sw-ssh://b1/home/me/api', isAgent: true, exited: false });
const link = (connection: HostConnectionState, id = 'b1') => ({
    config: { id, alias: id, displayName: 'Build server', settings: DEFAULT_HOST_SETTINGS },
    connection
});
const list = (connection: HostConnectionState, ...ids: string[]): HostSessionList => ({ link: link(connection), sessions: ids.map(session) });

describe('HostSessions', () => {
    function setup() {
        const calls: string[] = [];
        const source = (name: string, lists: () => Promise<HostSessionList[]>): HostSessionSource => ({
            lists,
            replay: async id => ({ data: `${name} ${id}`, seq: 1 }),
            write: id => calls.push(`${name} ${id}`)
        });
        let current: HostSessionSource;
        const sessions = new HostSessions(() => current);
        return {
            calls,
            sessions,
            use: (name: string, lists: () => Promise<HostSessionList[]>) => {
                current = source(name, lists);
            }
        };
    }
    const ids = async (sessions: HostSessions) => (await sessions.list()).map(item => item.id);

    it('keeps the sessions while the connection moves from the app to the helper', async () => {
        const { sessions, use, calls } = setup();
        use('app', async () => [list('connected', 'r1', 'r2')]);
        expect(await ids(sessions)).toEqual(['r1', 'r2']);
        expect(() => sessions.checkInput(session('r1'))).not.toThrow();
        sessions.write('r1', 'x');

        use('helper', async () => [list('connecting')]);
        expect(await ids(sessions)).toEqual(['r1', 'r2']);
        expect(sessions.has('r1')).toBe(true);
        expect(() => sessions.checkInput(session('r1'))).toThrow(HttpError);
        expect(() => sessions.checkInput(session('r1'))).toThrow('The host "Build server" is connecting. The agent did not get the input.');
        expect(() => sessions.checkInput({ cwd: '/repo' })).not.toThrow();

        // The connected host is right: the agent r2 closed.
        use('helper', async () => [list('connected', 'r1')]);
        expect(await ids(sessions)).toEqual(['r1']);
        expect(sessions.has('r2')).toBe(false);
        sessions.write('r1', 'x');
        expect(calls).toEqual(['app r1', 'helper r1']);
        expect((await sessions.replay('r1')).data).toBe('helper r1');

        // The user removed the host.
        use('helper', async () => []);
        expect(await ids(sessions)).toEqual([]);
    });

    it('refuses input when the app does not answer', async () => {
        const { sessions, use } = setup();
        use('app', async () => [list('connected', 'r1')]);
        await sessions.list();
        use('app', () => Promise.reject(new Error('The app did not answer.')));
        expect(await ids(sessions)).toEqual(['r1']);
        expect(() => sessions.checkInput(session('r1'))).toThrow('reconnecting');
    });
});

describe('findSession', () => {
    it('does not ask the hosts for a session on this Mac', async () => {
        const local = async () => [session('l1')];
        const hosts = vi.fn(async () => [session('r1')]);
        expect((await findSession('l1', local, hosts))?.id).toBe('l1');
        expect(hosts).not.toHaveBeenCalled();
        expect((await findSession('r1', local, hosts))?.id).toBe('r1');
        expect(await findSession('x', local, hosts)).toBeUndefined();
    });
});

describe('hostSessionLists', () => {
    it('gives the sessions of the SSH hosts only', async () => {
        const host = (id: string) => ({ id, terminals: { list: async () => [session(`s-${id}`)] } }) as unknown as WorkspaceHost;
        const lists = await hostSessionLists([link('connected'), link('offline', 'b2')], { all: () => [host('local'), host('b1')] });
        expect(lists.map(item => item.sessions.map(entry => entry.id))).toEqual([['s-b1'], []]);
    });
});
