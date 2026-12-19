import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { HostConnectionState, HostStatus } from '@shared/hosts';

vi.stubGlobal('window', { shipwarden: { hosts: {} } });

let mod: typeof import('./host-queries');
let client: typeof import('../query-client');
beforeAll(async () => {
    mod = await import('./host-queries');
    client = await import('../query-client');
});

function status(id: string, connection: HostConnectionState): HostStatus {
    return { config: { id, alias: id, displayName: id, settings: {} }, connection, check: { state: 'unchecked' } } as unknown as HostStatus;
}

describe('isRemoteHostConnected', () => {
    it('is true only for a path of a connected host in the cache', () => {
        expect(mod.isRemoteHostConnected('sw-ssh://box/srv/api')).toBe(false);
        client.queryClient.setQueryData(mod.hostListKey, [status('box', 'connected'), status('old', 'offline')]);
        expect(mod.isRemoteHostConnected('sw-ssh://box/srv/api')).toBe(true);
        expect(mod.isRemoteHostConnected('sw-ssh://old/srv/api')).toBe(false);
        expect(mod.isRemoteHostConnected('sw-ssh://gone/srv/api')).toBe(false);
        expect(mod.isRemoteHostConnected('/r/api')).toBe(false);
    });
});
