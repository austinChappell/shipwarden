import { describe, expect, it, vi } from 'vitest';
import type { HostConnectionState } from './hosts';
import { checkNewBranch, HOST_PLACE_MS, HOST_SETTLE_MS, HostSettle, hostWaits, isHostWait, type HostLink } from './host-wait';

const REPO = 'sw-ssh://build-1/home/me/src/api';

const link = (connection: HostConnectionState): HostLink[] => [
    { config: { id: 'build-1', alias: 'build-1', displayName: 'Build 1', settings: { agentForwarding: false, appTools: true } }, connection }
];

describe('checkNewBranch', () => {
    const list = async () => [{ path: `${REPO}-wt`, branch: 'eng-7' }];

    it('refuses a branch that has a worktree on the host', async () => {
        await expect(checkNewBranch(REPO, 'eng-7', list)).rejects.toThrow(`The branch "eng-7" already has a worktree: ${REPO}-wt.`);
        await expect(checkNewBranch(REPO, 'eng-8', list)).resolves.toBeUndefined();
    });

    it('gives the error of the list, and does not read the list of a repository on this Mac', async () => {
        const fails = vi.fn(async () => Promise.reject(new Error('The link closed.')));
        await expect(checkNewBranch(REPO, 'eng-7', fails)).rejects.toThrow('The link closed.');
        fails.mockClear();
        await expect(checkNewBranch('/repo', 'eng-7', fails)).resolves.toBeUndefined();
        expect(fails).not.toHaveBeenCalled();
    });
});

describe('hostWaits', () => {
    it('gives the reason of a run and of a task, and nothing for a local path', async () => {
        const waits = hostWaits({ hosts: async () => link('offline'), answers: async () => true });
        expect(await waits.wait(REPO, 'run')).toBe('Waiting for the host "Build 1" to connect (offline). The run starts when the host is connected.');
        expect(await waits.wait(REPO, 'task')).toContain('The task starts when the host is connected.');
        expect(await waits.wait('/repo', 'run')).toBeUndefined();
        expect(await waits.down('/repo', 'run')).toBeUndefined();
    });

    it('tells what to do about a host that is not in the settings', async () => {
        const waits = hostWaits({ hosts: async () => [], answers: async () => true });
        expect(await waits.wait(REPO, 'run')).toContain('Add the host again, or skip the run.');
        expect(await waits.wait(REPO, 'task')).toContain('Add the host again, or remove the task from the queue.');
    });

    it('tells that the app without a window has the connections', async () => {
        const waits = hostWaits({ hosts: async () => link('offline').map(item => ({ ...item, appWithoutWindow: true })), answers: async () => true });
        const text = await waits.wait(REPO, 'run');
        expect(text).toContain('ShipWarden is open without a window. Open its window or quit it.');
        expect(isHostWait(text)).toBe(true);
    });

    it('names the setting when the helper has no permission to connect', async () => {
        const waits = hostWaits({ hosts: async () => link('offline').map(item => ({ ...item, notPermitted: true })), answers: async () => false });
        const text = await waits.wait(REPO, 'run');
        expect(text).toContain('Open ShipWarden, or turn on "Connect to SSH hosts when ShipWarden is closed" in Settings › Mobile.');
        expect(isHostWait(text)).toBe(true);
    });

    it('sends a ping to find a link that is down while the state is "connected"', async () => {
        const answers = vi.fn(async (_id: string) => true);
        const waits = hostWaits({ hosts: async () => link('connected'), answers });
        // The host answers, so the error of the call is a real error, for example a repository that does not exist.
        expect(await waits.down(REPO, 'run')).toBeUndefined();
        expect(answers).toHaveBeenCalledWith('build-1');
        const text = 'Waiting for the host "Build 1" to answer. The run starts when the host answers.';
        answers.mockResolvedValueOnce(false);
        expect(await waits.down(REPO, 'run')).toBe(text);
        answers.mockRejectedValueOnce(new Error('The link closed.'));
        expect(await waits.down(REPO, 'run')).toBe(text);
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

    it('releases the place after a long wait without a break', () => {
        const settle = new HostSettle();
        const step = HOST_SETTLE_MS / 2;
        let now = 0;
        for (; now < HOST_PLACE_MS; now += step) {
            settle.waits('a', now);
            expect(settle.releases(['a'], now).size).toBe(0);
        }
        settle.waits('a', now);
        expect([...settle.releases(['a'], now)]).toEqual(['a']);
        // The host was connected for a time, so a new wait starts.
        now += HOST_SETTLE_MS;
        settle.waits('a', now);
        expect(settle.releases(['a'], now).size).toBe(0);
    });
});
