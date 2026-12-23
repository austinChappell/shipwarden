import { describe, expect, it, vi } from 'vitest';
import type { HostConnectionState } from './hosts';
import { HOST_SETTLE_MS, HostSettle, hostWaits, type HostLink } from './host-wait';

const REPO = 'sw-ssh://build-1/home/me/src/api';

const link = (connection: HostConnectionState): HostLink[] => [
    { config: { id: 'build-1', alias: 'build-1', displayName: 'Build 1', settings: { agentForwarding: false, appTools: true } }, connection }
];

describe('hostWaits', () => {
    it('gives the reason of a run and of a task, and nothing for a local path', async () => {
        const waits = hostWaits({ hosts: async () => link('offline'), read: async () => [] });
        expect(await waits.wait(REPO, 'run')).toBe('Waiting for the host "Build 1" to connect (offline). The run starts when the host is connected.');
        expect(await waits.wait(REPO, 'task')).toContain('The task starts when the host is connected.');
        expect(await waits.wait('/repo', 'run')).toBeUndefined();
        expect(await waits.down('/repo', '/repo', 'run')).toBeUndefined();
    });

    it('tells what to do about a host that is not in the settings', async () => {
        const waits = hostWaits({ hosts: async () => [], read: async () => [] });
        expect(await waits.wait(REPO, 'run')).toContain('Add the host again, or skip the run.');
        expect(await waits.wait(REPO, 'task')).toContain('Add the host again, or remove the task from the queue.');
    });

    it('reads the repository to find a link that is down while the state is "connected"', async () => {
        const read = vi.fn(async (): Promise<unknown> => []);
        const waits = hostWaits({ hosts: async () => link('connected'), read });
        expect(await waits.down(REPO, REPO, 'run')).toBeUndefined();
        read.mockRejectedValueOnce(new Error('The link closed.'));
        expect(await waits.down(REPO, REPO, 'run')).toBe('Waiting for the host "Build 1" to answer. The run starts when the host answers.');
    });
});

describe('HostSettle', () => {
    it('settles for a time after the last wait', () => {
        const settle = new HostSettle();
        expect(settle.settling('a', 1000)).toBe(false);
        settle.waits('a', 1000);
        expect(settle.settling('a', 1000 + HOST_SETTLE_MS - 1)).toBe(true);
        expect(settle.settling('a', 1000 + HOST_SETTLE_MS)).toBe(false);
    });
});
