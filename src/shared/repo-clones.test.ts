import { describe, expect, it } from 'vitest';
import type { HostConnectionState, HostStatus } from './hosts';
import { uncheckedClonesError } from './repo-clones';

const hosts = (connection: HostConnectionState): HostStatus[] =>
    [{ config: { id: 'build-1', alias: 'build-1', displayName: 'Build 1' }, connection, check: { state: 'unchecked' } }] as unknown as HostStatus[];

describe('uncheckedClonesError', () => {
    it('names the host and its state, and tells the user to connect it', () => {
        expect(uncheckedClonesError('feat/a', ['sw-ssh://build-1/home/me/api'], hosts('offline'))).toBe(
            'ShipWarden could not check the clone on the host "Build 1" (offline). It can have the worktree of feat/a, so ShipWarden did not make a new worktree. Connect the host, then try again.'
        );
    });

    it('names a host that does not answer, a host that is not in the list, and a clone on this Mac', () => {
        expect(uncheckedClonesError('b', ['sw-ssh://build-1/a', 'sw-ssh://build-1/a'], hosts('connected'))).toContain(
            'could not check the clone on the host "Build 1" (not answering).'
        );
        expect(uncheckedClonesError('b', ['/src/api', 'sw-ssh://other/a', 'sw-ssh://build-1/a'], hosts('reconnecting'))).toContain(
            'could not check the clone /src/api, the clone on the host "other", and the clone on the host "Build 1" (reconnecting).'
        );
        expect(uncheckedClonesError('b', ['/src/api'], [])).toMatch(/Try again in a few seconds\.$/);
    });
});
