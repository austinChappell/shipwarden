import { describe, expect, it } from 'vitest';
import type { TerminalSession } from '@shared/terminal';
import type { Worktree } from '@shared/worktrees';
import type { WorkspaceHosts } from '../hosts/workspace-host';
import { HelperPlaces, helperSessionHost, helperTerminals } from './helper-workspaces';

const REMOTE = 'sw-ssh://build-1/home/me/src/api';

/** Two hosts with fake terminals. `calls` has the host of each call. */
function setup() {
    const calls: string[] = [];
    const hostOf = (id: string) => ({
        id,
        state: 'connected',
        home: `/home/${id}`,
        terminals: {
            create: async () => {
                calls.push(`create ${id}`);
                return { id: 'new' };
            },
            list: async () => [{ id: `s-${id}` }] as TerminalSession[],
            replay: async () => ({ data: id, seq: 0 }),
            write: () => calls.push(`write ${id}`)
        }
    });
    const all = [hostOf('local'), hostOf('build-1')];
    const hosts = {
        all: () => all,
        resolve: (path: string) => ({ host: path.startsWith('sw-ssh://') ? all[1] : all[0], path }),
        ofSession: (id: string) => all.find(host => id === `s-${host.id}`)
    } as unknown as WorkspaceHosts;
    return { hosts, calls };
}

describe('helperTerminals', () => {
    it('sends each call to the host of the folder or the session', async () => {
        const { hosts, calls } = setup();
        const terminals = helperTerminals(hosts);
        await terminals.create({ cwd: REMOTE, cols: 80, rows: 24 } as never, {});
        await terminals.create({ cwd: '/repo', cols: 80, rows: 24 } as never, {});
        terminals.write('s-build-1', 'x');
        expect(calls).toEqual(['create build-1', 'create local', 'write build-1']);
        expect((await terminals.list()).map(item => item.id)).toEqual(['s-local', 's-build-1']);
        expect((await terminals.replay('s-build-1')).data).toBe('build-1');
    });
});

describe('helperSessionHost', () => {
    it('gives the host of a remote path only', async () => {
        const source = { hosts: setup().hosts, links: async () => [{ config: { id: 'build-1', displayName: 'Build 1' } }] };
        expect(await helperSessionHost(source, REMOTE)).toEqual({ name: 'Build 1', home: '/home/build-1', connected: true });
        expect(await helperSessionHost(source, '/repo')).toBeUndefined();
    });
});

describe('HelperPlaces', () => {
    it('keeps the last worktrees of a repository on an offline host, and not of a local repository', async () => {
        let fail = false;
        const places = new HelperPlaces(async repo => {
            if (fail) throw new Error('not connected');
            return [{ path: `${repo}-wt` } as Worktree];
        });
        expect(await places.of(['/repo', REMOTE])).toHaveLength(2);
        fail = true;
        expect((await places.of(['/repo', REMOTE])).map(place => place.repo)).toEqual([REMOTE]);
    });
});
