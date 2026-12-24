import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hostCheckLabel, hostIdFor, isSshAlias, type HostConfig, type HostConnectionState, type HostFacts, type HostStatus } from '@shared/hosts';
import type { TerminalSession } from '@shared/terminal';
import { HostSettings, type HostConnections, type HostSettingsOptions } from './host-settings';
import { HostStore } from './host-store';
import { checkHostFacts, type PreflightOutcome } from './preflight';
import { sshControlArgs } from './ssh-args';
import { parseSshError } from './ssh-errors';

const goodFacts: HostFacts = {
    os: 'Linux',
    machine: 'x86_64',
    architecture: 'x64',
    libc: { kind: 'glibc', version: '2.35' },
    gitVersion: '2.34.1',
    curl: true,
    killUserProcesses: false,
    linger: true,
    user: 'me',
    home: '/home/me',
    agents: ['claude']
};

/** A fake of `SshHosts`: it keeps the synced configs and a state for each host. */
function fakeConnections() {
    const synced: HostConfig[][] = [];
    const states = new Map<string, HostConnectionState>();
    const retries: string[] = [];
    const errors = new Map<string, string>();
    const connections: HostConnections = {
        sync: configs => {
            synced.push([...configs]);
            for (const id of [...states.keys()]) if (!configs.some(config => config.id === id)) states.delete(id);
            for (const config of configs) if (!states.has(config.id)) states.set(config.id, 'connecting');
        },
        get: id => {
            const state = states.get(id);
            return state
                ? {
                      state,
                      lastError: state === 'offline' ? (errors.get(id) ?? 'The link dropped.') : undefined,
                      retryNow: () => retries.push(id),
                      answers: async () => state === 'connected'
                  }
                : undefined;
        }
    };
    return { connections, synced, states, retries, errors };
}

/** Waits for the checks that `add` and `start` run in the background, and for their writes to `hosts.json`. */
function settle(settings: HostSettings) {
    return vi.waitFor(async () => {
        const list = await settings.list();
        const waiting = list.filter(status => status.check.state === 'checking' || (status.check.state === 'unchecked' && !status.config.architecture));
        expect(waiting).toEqual([]);
        await new Promise(resolve => setTimeout(resolve, 20));
    });
}

describe('HostSettings', () => {
    let folder: string;
    let store: HostStore;

    beforeEach(async () => {
        folder = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-host-settings-'));
        store = new HostStore(path.join(folder, 'hosts.json'));
    });

    /** The services of the test. Their background checks end before the folder goes. */
    let created: HostSettings[] = [];

    afterEach(async () => {
        vi.useRealTimers();
        for (const settings of created) {
            settings.dispose();
            await settle(settings);
        }
        created = [];
        await fs.rm(folder, { recursive: true, force: true });
    });

    function create(overrides: Partial<HostSettingsOptions> = {}) {
        const fake = fakeConnections();
        const changes: HostStatus[][] = [];
        const preflight = vi.fn(async (): Promise<PreflightOutcome> => ({ preflight: checkHostFacts(goodFacts) }));
        const control = vi.fn(async () => true);
        const settings = new HostSettings({
            store,
            connections: fake.connections,
            controlFolder: '/tmp/sw-test-ssh',
            prepareControlFolder: async () => undefined,
            preflight,
            readSuggestions: async () => ['build-1', 'devbox'],
            openTerminal: async title => ({ id: 'login-1', title, cwd: '/Users/me' }) as TerminalSession,
            sessionRuns: async () => true,
            control,
            onChanged: list => changes.push(list),
            ...overrides
        });
        created.push(settings);
        return { settings, ...fake, changes, preflight, control };
    }

    it('waits for the background helper before the first connection', async () => {
        await store.save({ id: 'h1', alias: 'devbox', displayName: 'devbox', architecture: 'x64', settings: { agentForwarding: false, appTools: true } });
        let release: () => void = () => undefined;
        const { settings, synced } = create({ beforeConnect: () => new Promise(resolve => (release = resolve)) });
        const started = settings.start();
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(synced).toEqual([]);
        release();
        await started;
        expect(synced.map(list => list.map(host => host.id))).toEqual([['h1']]);
    });

    it('adds a host, checks it, keeps the CPU type, and then connects', async () => {
        const { settings, synced, retries, preflight } = create();
        const added = await settings.add({ alias: ' me@build-1:2222 ' });
        // A new host gets the shipwarden command.
        expect(added).toMatchObject([{ config: { id: 'build-1-2222', alias: 'me@build-1:2222', settings: { agentForwarding: false, appTools: true } } }]);
        // No connection before a good check.
        expect(synced.at(-1)).toEqual([]);
        await settle(settings);
        expect(preflight).toHaveBeenCalledWith(expect.objectContaining({ alias: 'me@build-1:2222', agentForwarding: false }));
        const [status] = await settings.list();
        expect(status.check.state).toBe('done');
        expect(hostCheckLabel(status.check)).toBe('Ready');
        expect(status.config.architecture).toBe('x64');
        expect(status.connection).toBe('connecting');
        expect(synced.at(-1)?.map(config => config.id)).toEqual(['build-1-2222']);
        expect(retries).toEqual(['build-1-2222']);
        expect((await store.list())[0].architecture).toBe('x64');
    });

    it('refuses a bad alias and an alias that is in the list', async () => {
        const { settings } = create();
        await expect(settings.add({ alias: '-oProxyCommand=x' })).rejects.toThrow(/is not valid/);
        await expect(settings.add({ alias: 'a b' })).rejects.toThrow(/is not valid/);
        await settings.add({ alias: 'devbox' });
        await expect(settings.add({ alias: 'devbox' })).rejects.toThrow('The host "devbox" is in the list already.');
        expect(await store.list()).toHaveLength(1);
    });

    it('suggests only the aliases that are not in the list', async () => {
        const { settings } = create();
        await settings.add({ alias: 'devbox' });
        expect(await settings.suggestions()).toEqual(['build-1']);
    });

    it('does not connect to a host that the check refuses, and shows the reason', async () => {
        const { settings, synced } = create({
            preflight: async () => ({ preflight: checkHostFacts({ ...goodFacts, gitVersion: undefined }) })
        });
        await settings.add({ alias: 'devbox' });
        await settle(settings);
        const [status] = await settings.list();
        expect(hostCheckLabel(status.check)).toBe('Not supported');
        expect(status.check.state === 'done' && status.check.preflight.problems[0].code).toBe('no-git');
        expect(status.config.architecture).toBeUndefined();
        expect(synced.every(list => list.length === 0)).toBe(true);
    });

    it('shows an SSH error and the "Connect in terminal" flag', async () => {
        const { settings } = create({
            preflight: async () => ({
                error: { kind: 'permission-denied', message: 'SSH cannot log in to "devbox" without a prompt.', detail: '', connectInTerminal: true }
            })
        });
        await settings.add({ alias: 'devbox' });
        await settle(settings);
        const [status] = await settings.list();
        expect(status.check).toMatchObject({ state: 'failed', error: 'SSH cannot log in to "devbox" without a prompt.', connectInTerminal: true });
        expect(hostCheckLabel(status.check)).toBe('Cannot connect');
    });

    it('starts the connections of the checked hosts at start, and checks the others', async () => {
        await store.save({
            id: 'old',
            alias: 'old',
            displayName: 'old',
            architecture: 'arm64',
            settings: { agentForwarding: false, appTools: false }
        });
        await store.save({ id: 'new', alias: 'new', displayName: 'new', settings: { agentForwarding: false, appTools: false } });
        const { settings, synced, preflight } = create();
        await settings.start();
        expect(synced[0].map(config => config.id)).toEqual(['old']);
        await settle(settings);
        expect(preflight).toHaveBeenCalledTimes(1);
        expect(preflight).toHaveBeenCalledWith(expect.objectContaining({ alias: 'new' }));
        expect(synced.at(-1)?.map(config => config.id)).toEqual(['old', 'new']);
    });

    it('turns agent forwarding on and makes a new connection with it', async () => {
        const { settings, synced, control } = create();
        await settings.add({ alias: 'devbox' });
        await settle(settings);
        const list = await settings.setAgentForwarding('devbox', true);
        expect(list[0].config.settings.agentForwarding).toBe(true);
        expect(synced.at(-1)?.[0].settings.agentForwarding).toBe(true);
        expect((await store.list())[0].settings.agentForwarding).toBe(true);
        // The old master keeps the old forwarding, so it stops.
        expect(control).toHaveBeenCalledTimes(1);
        expect(control).toHaveBeenCalledWith(expect.objectContaining({ alias: 'devbox', agentForwarding: false }), 'exit');
        await settings.setAgentForwarding('devbox', true);
        expect(control).toHaveBeenCalledTimes(1);
        await settings.setAgentForwarding('devbox', false);
        expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ alias: 'devbox', agentForwarding: true }), 'exit');
        await expect(settings.setAgentForwarding('nope', true)).rejects.toThrow('No host has the ID "nope". The hosts are: "devbox".');
    });

    it('keeps the shipwarden command off for a host of an earlier version, and turns it on without a new connection', async () => {
        // A host of an earlier version has no value in hosts.json.
        const old = { id: 'devbox', alias: 'devbox', displayName: 'devbox', architecture: 'x64', settings: { agentForwarding: false } };
        await fs.writeFile(path.join(folder, 'hosts.json'), JSON.stringify({ hosts: [old] }));
        const { settings, control } = create();
        expect((await settings.list())[0].config.settings.appTools).toBe(false);
        const list = await settings.setAppTools('devbox', true);
        expect(list[0].config.settings.appTools).toBe(true);
        expect((await store.list())[0].settings.appTools).toBe(true);
        expect(control).not.toHaveBeenCalled();
        await expect(settings.setAppTools('nope', true)).rejects.toThrow('No host has the ID "nope".');
    });

    it('removes a host: stops the connection and the master, and does not touch the host', async () => {
        const removed: string[] = [];
        const { settings, synced, control } = create({ onRemoved: id => removed.push(id) });
        await settings.add({ alias: 'devbox' });
        await settle(settings);
        const list = await settings.remove('devbox');
        expect(list).toEqual([]);
        expect(synced.at(-1)).toEqual([]);
        expect(control).toHaveBeenCalledWith(expect.objectContaining({ alias: 'devbox' }), 'exit');
        expect(await store.list()).toEqual([]);
        // The app removes the data of the host, for example its rows in the search index.
        expect(removed).toEqual(['devbox']);
        // A second remove does nothing.
        await expect(settings.remove('devbox')).resolves.toEqual([]);
        expect(removed).toEqual(['devbox']);
    });

    it('opens ssh -N in a terminal, waits for the master, and then checks the host', async () => {
        vi.useFakeTimers();
        let ready = false;
        const openTerminal = vi.fn(async (title: string, _command: string) => ({ id: 'login-1', title, cwd: '/Users/me' }) as TerminalSession);
        const preflight = vi.fn(async (): Promise<PreflightOutcome> => ({ preflight: checkHostFacts(goodFacts) }));
        const { settings } = create({
            openTerminal,
            preflight,
            control: async (_target, operation) => (operation === 'check' ? ready : true),
            loginPollMs: 1000
        });
        await store.save({
            id: 'devbox',
            alias: 'devbox',
            displayName: 'devbox',
            architecture: 'x64',
            settings: { agentForwarding: false, appTools: false }
        });
        await settings.start();
        const session = await settings.connectInTerminal('devbox');
        expect(session.id).toBe('login-1');
        const command = openTerminal.mock.calls[0][1];
        expect(command).toMatch(/^exec \/usr\/bin\/ssh -o ControlMaster=yes -o ControlPath=\/tmp\/sw-test-ssh\/[0-9a-f]{12} -o ControlPersist=10m/);
        expect(command).toMatch(/-o ForwardAgent=no -N devbox$/);
        expect((await settings.list())[0].loginSessionId).toBe('login-1');
        await vi.advanceTimersByTimeAsync(1000);
        expect(preflight).not.toHaveBeenCalled();
        ready = true;
        await vi.advanceTimersByTimeAsync(1000);
        expect(preflight).toHaveBeenCalledTimes(1);
        const [status] = await settings.list();
        expect(status.loginSessionId).toBeUndefined();
        expect(status.check.state).toBe('done');
    });

    it('stops to wait when the login session ends before the master is ready', async () => {
        vi.useFakeTimers();
        const { settings } = create({ control: async () => false, sessionRuns: async () => false, loginPollMs: 1000 });
        // A host with a CPU type gets no check at start, so no write runs in the background.
        await store.save({
            id: 'devbox',
            alias: 'devbox',
            displayName: 'devbox',
            architecture: 'x64',
            settings: { agentForwarding: false, appTools: false }
        });
        await settings.start();
        await settings.connectInTerminal('devbox');
        await vi.advanceTimersByTimeAsync(1000);
        const [status] = await settings.list();
        expect(status.loginSessionId).toBeUndefined();
        expect(status.check).toMatchObject({ state: 'failed', connectInTerminal: true });
        expect(status.check.state === 'failed' && status.check.error).toContain('stopped before the connection was ready');
    });

    it('shows the connection state and its error, and sends each change', async () => {
        const { settings, states, changes } = create();
        await settings.add({ alias: 'devbox' });
        await settle(settings);
        states.set('devbox', 'offline');
        settings.connectionChanged();
        expect(changes.at(-1)?.[0]).toMatchObject({ connection: 'offline', connectionError: 'The link dropped.' });
        expect(changes.at(-1)?.[0].connectionNeedsTerminal).toBeUndefined();
    });

    it('asks for "Connect in terminal" when the connection needs a prompt after a good check', async () => {
        const { settings, states, errors, changes } = create();
        await settings.add({ alias: 'devbox' });
        await settle(settings);
        states.set('devbox', 'offline');
        for (const stderr of ['user@devbox: Permission denied (keyboard-interactive).', 'Host key verification failed.']) {
            errors.set('devbox', parseSshError('devbox', 255, stderr)?.message ?? '');
            settings.connectionChanged();
            expect(changes.at(-1)?.[0]).toMatchObject({ check: { state: 'done' }, connectionNeedsTerminal: true });
        }
        errors.set('devbox', parseSshError('devbox', 255, 'ssh: connect to host devbox port 22: Connection refused')?.message ?? '');
        settings.connectionChanged();
        expect(changes.at(-1)?.[0].connectionNeedsTerminal).toBeUndefined();
    });
});

describe('hostIdFor', () => {
    it('makes an ID from the alias, without the user, and adds a number for a taken ID', () => {
        expect(hostIdFor('Build-1', [])).toBe('build-1');
        expect(hostIdFor('me@10.0.0.5:2222', [])).toBe('10-0-0-5-2222');
        expect(hostIdFor('devbox', ['devbox', 'devbox-2'])).toBe('devbox-3');
        expect(hostIdFor('local', [])).toBe('local-host');
        expect(hostIdFor('@@@', [])).toBe('host');
    });
});

describe('isSshAlias', () => {
    it('accepts an alias, user@host, and user@host:port, and refuses options and shell characters', () => {
        expect(isSshAlias('build-1')).toBe(true);
        expect(isSshAlias(' me@build-1:2222 ')).toBe(true);
        expect(isSshAlias('-oProxyCommand=x')).toBe(false);
        expect(isSshAlias('a b')).toBe(false);
        expect(isSshAlias('a;b')).toBe(false);
        expect(isSshAlias('')).toBe(false);
    });
});

describe('sshControlArgs', () => {
    it('gives the ControlPath of the host and the operation', () => {
        const args = sshControlArgs({ alias: 'me@devbox:2222', agentForwarding: false, controlFolder: '/tmp/c' }, 'check');
        expect(args.slice(2)).toEqual(['-O', 'check', 'ssh://me@devbox:2222']);
        expect(args[1]).toMatch(/^ControlPath=\/tmp\/c\/[0-9a-f]{12}$/);
    });
});
