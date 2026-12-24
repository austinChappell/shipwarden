import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostConfig } from '@shared/hosts';
import { HostStore } from '../hosts/host-store';
import type { SshTarget } from '../hosts/ssh-args';
import type { HostTerminals } from '../hosts/workspace-host';
import { HelperHosts, helperLocalHost, hostOwner } from './helper-hosts';

const host = (id: string, checked = true): HostConfig => ({
    id,
    alias: id,
    displayName: id,
    ...(checked ? { architecture: 'x64' as const } : {}),
    settings: { agentForwarding: false, appTools: true }
});

const terminals = { list: async () => [], isConnected: () => true } as unknown as HostTerminals;

describe('hostOwner', () => {
    it('gives a checked host to the helper only while no app is connected', () => {
        expect(hostOwner(host('h1'), false)).toBe('helper');
        expect(hostOwner(host('h1'), true)).toBe('app');
        expect(hostOwner(host('h1', false), false)).toBe('app');
        expect(hostOwner(host('h1', false), true)).toBe('app');
    });
});

describe('HelperHosts', () => {
    let userData: string;
    const created: HelperHosts[] = [];

    beforeEach(() => {
        userData = mkdtempSync(join(tmpdir(), 'sw-helper-hosts-'));
    });

    afterEach(() => {
        created.splice(0).forEach(item => item.dispose());
        rmSync(userData, { recursive: true, force: true });
    });

    /** Makes the helper hosts with a fake `ssh`. By default, a channel opens and never answers. */
    function make(open?: () => Promise<never>, allowed: () => Promise<boolean> = async () => true) {
        const opens: string[] = [];
        const closes: string[] = [];
        const targets: SshTarget[] = [];
        const agentKeys: (string | undefined)[] = [];
        let networkChanged: () => void = () => undefined;
        const helper = new HelperHosts({
            userData,
            local: helperLocalHost(terminals),
            isLocalSession: () => false,
            allowed,
            runtimes: { get: () => Promise.reject(new Error('no runtime in this test')) },
            events: { data: () => undefined, exit: () => undefined, agentState: () => undefined },
            log: () => undefined,
            handoverMs: 20,
            timing: { retryDelaysMs: [60_000], steadyRetryMs: 60_000 },
            watch: onChange => {
                networkChanged = onChange;
                return () => undefined;
            },
            transport: (target, config, _runtimeFolder, agentKey) => ({
                open: async () => {
                    agentKeys.push(agentKey);
                    targets.push(target);
                    opens.push(config.id);
                    if (open) return open();
                    return {
                        input: new PassThrough(),
                        output: new PassThrough(),
                        closed: new Promise<string>(() => undefined),
                        close: () => closes.push(config.id)
                    };
                },
                token: async () => 'token',
                run: async () => ({ code: 0, stdout: '', stderr: '' })
            })
        });
        created.push(helper);
        return { helper, opens, closes, targets, agentKeys, networkChanged: () => networkChanged() };
    }

    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

    it('has the local host and an SSH host for each checked host of hosts.json, after the handover time', async () => {
        const store = new HostStore(join(userData, 'hosts.json'));
        for (const config of [host('h1'), host('h2'), host('new', false)]) await store.save(config);
        const { helper, opens } = make();
        expect(helper.hosts.all().map(item => item.id)).toEqual(['local']);
        helper.start();
        await vi.waitFor(() => expect(opens).toEqual(['h1', 'h2']));
        expect(helper.hosts.all().map(item => item.id)).toEqual(['local', 'h1', 'h2']);
        expect(helper.hosts.resolve('sw-ssh://h2/home/me/app')).toMatchObject({ host: { id: 'h2' }, path: '/home/me/app' });
        expect(helper.hosts.resolve('/Users/me/app').host.id).toBe('local');
        // The app reads the same install ID, so the runtime sees one app.
        expect(readFileSync(join(userData, 'install-id'), 'utf8').trim()).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('connects to no host until the user permits it, and reads the setting again after the app closes', async () => {
        await new HostStore(join(userData, 'hosts.json')).save(host('h1'));
        let permitted = false;
        const allowed = vi.fn(async () => permitted);
        const { helper, opens } = make(undefined, allowed);
        helper.start();
        await vi.waitFor(() => expect(allowed).toHaveBeenCalledTimes(1));
        await wait(40);
        expect(opens).toEqual([]);
        expect(helper.hosts.all().map(item => item.id)).toEqual(['local']);
        // The host is not "connecting", because the helper does not connect to it.
        expect(await helper.links()).toMatchObject([{ connection: 'offline', notPermitted: true }]);
        expect(await helper.answers('h1')).toBe(false);

        // The user opens the app and permits it.
        helper.setAppConnected(true);
        expect((await helper.links())[0].notPermitted).toBeUndefined();
        permitted = true;
        helper.setAppConnected(false);
        await vi.waitFor(() => expect(opens).toEqual(['h1']));
    });

    it('does not name the permission for a host that only the app can connect to', async () => {
        await new HostStore(join(userData, 'hosts.json')).save(host('new', false));
        const { helper } = make(undefined, async () => false);
        helper.start();
        const [link] = await helper.links();
        expect(link.connection).toBe('offline');
        expect(link.notPermitted).toBeUndefined();
    });

    it('does not forward the SSH agent, also for a host with agent forwarding on', async () => {
        const store = new HostStore(join(userData, 'hosts.json'));
        const config = host('h1');
        await store.save({ ...config, settings: { ...config.settings, agentForwarding: true } });
        const { helper, targets, agentKeys } = make();
        helper.start();
        await vi.waitFor(() => expect(targets).toMatchObject([{ alias: 'h1', agentForwarding: false }]));
        // Without the key, the connect does not change the agent link that the app made on the host.
        expect(agentKeys).toEqual([undefined]);
        // The setting of the user does not change.
        expect((await store.list())[0].settings.agentForwarding).toBe(true);
    });

    it('gives the states of all hosts of hosts.json, also before the connections', async () => {
        const store = new HostStore(join(userData, 'hosts.json'));
        for (const config of [host('h1'), host('new', false)]) await store.save(config);
        const { helper, opens } = make();
        const states = async () => (await helper.links()).map(item => [item.config.id, item.connection]);
        expect(await states()).toEqual([
            ['h1', 'offline'],
            ['new', 'offline']
        ]);
        helper.start();
        expect(await states()).toEqual([
            ['h1', 'connecting'],
            ['new', 'offline']
        ]);
        await vi.waitFor(() => expect(opens).toEqual(['h1']));
        expect((await states())[0]).toEqual(['h1', 'connecting']);
        expect((await helper.links())[0].appWithoutWindow).toBeUndefined();
        expect((await helper.links())[0].notPermitted).toBeUndefined();
        helper.setAppConnected(true);
        expect((await helper.links())[0]).toMatchObject({ connection: 'offline', appWithoutWindow: true });
    });

    it('closes the connections at once when the app connects, and reads hosts.json again after the app closes', async () => {
        await new HostStore(join(userData, 'hosts.json')).save(host('h1'));
        const { helper, opens, closes } = make();
        helper.start();
        await vi.waitFor(() => expect(opens).toEqual(['h1']));
        await wait(10);

        helper.setAppConnected(true);
        expect(closes).toEqual(['h1']);
        expect(helper.hosts.all().map(item => item.id)).toEqual(['local']);
        expect(() => helper.hosts.resolve('sw-ssh://h1/home/me')).toThrow(/no host with the ID "h1"/);

        // The app adds a host while it is open.
        await new HostStore(join(userData, 'hosts.json')).save(host('h2'));
        await wait(60);
        expect(opens).toEqual(['h1']);
        helper.setAppConnected(false);
        await vi.waitFor(() => expect(opens).toEqual(['h1', 'h1', 'h2']));
    });

    it('does not connect when the app connects during the handover time, or before the start', async () => {
        await new HostStore(join(userData, 'hosts.json')).save(host('h1'));
        const { helper, opens } = make();
        helper.setAppConnected(false);
        await wait(60);
        expect(opens).toEqual([]);
        helper.start();
        helper.setAppConnected(true);
        await wait(60);
        expect(opens).toEqual([]);
        helper.setAppConnected(false);
        helper.dispose();
        await wait(60);
        expect(opens).toEqual([]);
    });

    it('tries again at once when the network changes', async () => {
        await new HostStore(join(userData, 'hosts.json')).save(host('h1'));
        const { helper, opens, networkChanged } = make(() => Promise.reject(new Error('no network')));
        helper.start();
        await vi.waitFor(() => expect(opens).toEqual(['h1']));
        // The first try ends before the change, and its retry waits for one minute.
        await wait(20);
        networkChanged();
        await vi.waitFor(() => expect(opens).toEqual(['h1', 'h1']));
    });
});
