import { execFile } from 'child_process';
import { mkdtemp, rm } from 'fs/promises';
import { promisify } from 'util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentUpdate } from '@shared/agents';
import type { HostConnectionState } from '@shared/hosts';
import type { TerminalReplay } from '@shared/terminal';
import { runPreflight } from '../../src/main/hosts/preflight';
import { installRuntime } from '../../src/main/hosts/runtime-install';
import { SSH_BINARY, sshControlPath, sshEnv, type SshTarget } from '../../src/main/hosts/ssh-args';
import { sshTransport, type HostChannel, type HostTransport } from '../../src/main/hosts/ssh-channel';
import { SshWorkspaceHost } from '../../src/main/hosts/ssh-workspace-host';
import { dockerAvailable, startDockerHost, type DockerHost } from './docker-host';
import { loadPackage } from './runtime-package';

/**
 * The integration test of `SshWorkspaceHost` against a Docker host (docs/ssh-hosts-design.md, sections 5, 6, and 11):
 * connect, install the runtime, start a PTY that runs `echo`, send a hook event with `curl`, kill the `ssh` process,
 * reconnect, and check `replay`. It needs the runtime package (see runtime-install.test.ts).
 */

const run = promisify(execFile);
const env = sshEnv(process.env, undefined);

function until(test: () => boolean, timeout = 30_000): Promise<void> {
    const deadline = Date.now() + timeout;
    return new Promise((resolve, reject) => {
        const check = () => {
            if (test()) resolve();
            else if (Date.now() > deadline) reject(new Error('The condition did not become true in time.'));
            else setTimeout(check, 50);
        };
        check();
    });
}

beforeAll(async () => {
    if (!(await dockerAvailable())) {
        throw new Error('Docker is not running. Start Docker Desktop (or the Docker daemon) and run npm run test:remote again.');
    }
});

describe('SshWorkspaceHost on the plain test host', () => {
    let docker: DockerHost;
    let target: SshTarget;
    let host: SshWorkspaceHost;
    const channels: HostChannel[] = [];
    const data: Record<string, string> = {};
    const states: [string, AgentUpdate][] = [];
    const exits: [string, number][] = [];
    const replays: [string, TerminalReplay][] = [];
    const hostStates: HostConnectionState[] = [];

    beforeAll(async () => {
        docker = await startDockerHost('plain');
        target = {
            alias: docker.alias,
            agentForwarding: false,
            controlFolder: await mkdtemp('/tmp/sw-ctl-'),
            configFile: docker.configFile,
            connectTimeout: 10
        };
        const preflight = await runPreflight(target, { env });
        const arch = preflight.preflight?.facts.architecture;
        if (!arch) throw new Error(`The test host has no runtime architecture: ${JSON.stringify(preflight)}`);
        const pkg = await loadPackage(arch);
        const ssh = sshTransport(target, { env, runtimeFolder: async () => (await installRuntime(target, pkg, { env })).folder });
        // The test keeps each channel, so it can kill its ssh process.
        const transport: HostTransport = {
            ...ssh,
            open: async () => {
                const channel = await ssh.open();
                channels.push(channel);
                return channel;
            }
        };
        host = new SshWorkspaceHost({
            id: 'docker',
            name: docker.alias,
            transport,
            events: {
                data: (id, chunk) => {
                    data[id] = (data[id] ?? '') + chunk;
                },
                exit: (id, code) => exits.push([id, code]),
                agentState: (id, update) => states.push([id, update])
            },
            // The first retry waits 5 seconds, so the hook surely arrives while the link is down.
            timing: { retryDelaysMs: [5000, 1000] },
            replay: (id, replay) => replays.push([id, replay]),
            onState: state => hostStates.push(state)
        });
    });

    afterAll(async () => {
        host?.dispose();
        if (target) {
            await run(
                SSH_BINARY,
                [
                    '-F',
                    docker.configFile,
                    '-o',
                    `ControlPath=${sshControlPath(target.controlFolder, target.alias, target.configFile)}`,
                    '-O',
                    'exit',
                    target.alias
                ],
                { env }
            ).catch(() => undefined);
            await rm(target.controlFolder, { recursive: true, force: true });
        }
        await docker?.stop();
    });

    it('connects, runs echo and a hook, and gets the missed output and state after a reconnect', async () => {
        await host.start();
        expect(host.state).toBe('connected');
        expect(host.hello?.home).toBe('/home/tester');

        const echo = await host.terminals.create(
            { cwd: '/home/tester', title: 'echo', cols: 80, rows: 24, command: 'echo hello-from-docker' },
            {
                SHELL: '/bin/sh',
                PATH: '/usr/bin:/bin',
                HOME: '/home/tester'
            }
        );
        await until(() => (data[echo.id] ?? '').includes('hello-from-docker'));

        // The hook arrives while the link is down. The runtime keeps the state.
        const hook =
            'sleep 2; curl -s --unix-socket "$SHIPWARDEN_HOOK_SOCKET" -H "x-shipwarden-token: $SHIPWARDEN_HOOK_TOKEN" ' +
            '-d \'{"prompt":"hi"}\' "http://host/hook/$SHIPWARDEN_SESSION_ID/UserPromptSubmit"; echo after-drop; exec sleep 120';
        const agent = await host.terminals.create(
            { cwd: '/home/tester', title: 'agent', cols: 80, rows: 24, command: hook },
            {
                SHELL: '/bin/sh',
                PATH: '/usr/bin:/bin',
                HOME: '/home/tester'
            }
        );
        expect(channels.length).toBe(1);
        // Kill the ssh process of the channel. The ControlMaster and the daemon continue.
        channels[0].close();
        await until(() => host.state === 'reconnecting');
        await until(() => host.state === 'connected' && channels.length === 2);
        await until(() => replays.some(([id]) => id === agent.id), 60_000);

        expect(hostStates.slice(0, 4)).toEqual(['connecting', 'connected', 'reconnecting', 'connected']);
        const replay = replays.find(([id]) => id === agent.id)?.[1];
        expect(replay?.data).toContain('after-drop');
        expect(states.filter(([id]) => id === agent.id).map(([, update]) => update.state)).toEqual(['working']);
        expect(exits.filter(([id]) => id === agent.id)).toEqual([]);
        // The replay of the host has the output from before the drop too.
        expect((await host.terminals.replay(echo.id)).data).toContain('hello-from-docker');
        await host.terminals.kill(agent.id);
    }, 180_000);

    it('starts a session as the app does, and replays the output of the drop after the reconnect', async () => {
        if (host.state !== 'connected') await host.start();
        // The app sends sw-ssh:// paths and no environment of the Mac. The runtime adds the environment of the host.
        const uri = 'sw-ssh://docker/home/tester';
        const command =
            'echo "home=$HOME hooks=$SHIPWARDEN_HOOK_SETTINGS socket=${SHIPWARDEN_HOOK_SOCKET:+yes}"; ' +
            'i=0; while true; do i=$((i+1)); echo "tick $i"; sleep 0.2; done';
        const session = await host.terminals.create({ cwd: uri, worktreePath: uri, title: 'agent', cols: 80, rows: 24, isAgent: true, command }, {});
        expect(session).toMatchObject({ cwd: uri, worktreePath: uri });
        await until(() => (data[session.id] ?? '').includes('tick 3'));
        expect(data[session.id]).toContain('home=/home/tester hooks=/home/tester/.shipwarden/host/agents/claude-hooks.json socket=yes');
        expect((await host.terminals.list()).find(item => item.id === session.id)).toMatchObject({ cwd: uri, worktreePath: uri });

        const ticks = () => [...(data[session.id] ?? '').matchAll(/tick (\d+)/g)].map(match => Number(match[1]));
        const shown = Math.max(...ticks());
        const count = channels.length;
        channels.at(-1)?.close();
        await until(() => host.state !== 'connected');
        await until(() => host.state === 'connected' && channels.length === count + 1, 60_000);
        await until(() => replays.some(([id]) => id === session.id), 60_000);
        // The agent continued while the link was down. The replay has the ticks that the app did not get.
        const replay = replays.find(([id]) => id === session.id)?.[1];
        const replayed = [...(replay?.data ?? '').matchAll(/tick (\d+)/g)].map(match => Number(match[1]));
        expect(Math.max(...replayed)).toBeGreaterThan(shown + 5);
        expect(exits.filter(([id]) => id === session.id)).toEqual([]);
        await host.terminals.kill(session.id);
    }, 180_000);
});
