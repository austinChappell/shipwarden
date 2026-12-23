import { execFile } from 'child_process';
import { mkdtemp, rm } from 'fs/promises';
import { promisify } from 'util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentUpdate } from '@shared/agents';
import type { HostConnectionState } from '@shared/hosts';
import type { FilesChangedEvent } from '@shared/files';
import type { LspInstallState, LspServerMessage } from '@shared/lsp';
import type { TerminalReplay } from '@shared/terminal';
import { runPreflight } from '../../src/main/hosts/preflight';
import { installRuntime } from '../../src/main/hosts/runtime-install';
import { shellQuote, SSH_BINARY, sshControlPath, sshEnv, type SshTarget } from '../../src/main/hosts/ssh-args';
import { sshTransport, type HostChannel, type HostTransport } from '../../src/main/hosts/ssh-channel';
import { SshWorkspaceHost } from '../../src/main/hosts/ssh-workspace-host';
import type { WorkspaceHosts } from '../../src/main/hosts/workspace-host';
import { cloneRepoOnHost } from '../../src/main/repo-clone';
import { RELAY_NOT_CONNECTED } from '../../src/main/host-runtime/protocol';
import { CliActions } from '../../src/main/cli/cli-actions';
import { CliHost } from '../../src/main/cli/cli-host';
import type { McpWorktree } from '../../src/main/mcp/tools';
import { OP_HANDLERS } from '../../src/main/ops';
import { OpsRunner, type OpsService } from '../../src/main/ops/ops-runner';
import { textHash } from '../../src/main/files/file-service';
import { LspManager } from '../../src/main/lsp/lsp-manager';
import { ServerInstaller } from '../../src/main/lsp/server-install';
import { agentFileHostsOf, remoteAgentFileHosts } from '../../src/main/agents/agent-files';
import { readChatTranscript } from '../../src/main/agents/transcript-reader';
import { ChatTranscriptWatcher } from '../../src/main/agents/transcript-watcher';
import { RecentSessions } from '../../src/main/agents/recent-sessions';
import { dockerAvailable, startDockerHost, type DockerHost } from './docker-host';
import { loadPackage } from './runtime-package';

/**
 * The integration test of `SshWorkspaceHost` against a Docker host (docs/ssh-hosts-design.md, sections 5, 6, and 11):
 * connect, install the runtime, start a PTY that runs `echo`, send a hook event with `curl`, kill the `ssh` process,
 * reconnect, and check `replay`. It also runs git, checkpoints, a clone, the relay, the shipwarden command, the files of
 * a worktree, the transcript readers, and two language servers on the host. The language servers come from the npm registry, so
 * the machine of the test needs the internet. It needs the runtime package (see
 * runtime-install.test.ts).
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
    let bulk: HostTransport;
    const channels: HostChannel[] = [];
    const data: Record<string, string> = {};
    const states: [string, AgentUpdate][] = [];
    const exits: [string, number][] = [];
    const replays: [string, TerminalReplay][] = [];
    const hostStates: HostConnectionState[] = [];
    const filesChanged: ((event: FilesChangedEvent) => void)[] = [];

    // The CLI handler of the app, with one worktree: the home folder of the test user.
    const home: McpWorktree = { path: 'sw-ssh://docker/home/tester', name: 'tester', repo: 'sw-ssh://docker/home/tester', isMain: true, agents: [] };
    // "App tools" is on for the test host, so the app answers the commands of the host.
    const opsService = {
        version: '9.9.9',
        pid: 42,
        worktrees: async () => [home],
        mcpServer: async () => null,
        hosts: async () => [{ id: 'docker', name: docker.alias, alias: docker.alias, state: 'connected', appTools: true }]
    } as unknown as OpsService;
    const cli = new CliHost({
        socketPath: '/tmp/unused.sock',
        configPath: '/tmp/unused.json',
        version: '9.9.9',
        pid: 42,
        handler: new CliActions(new OpsRunner(opsService, OP_HANDLERS))
    });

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
        bulk = ssh;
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
            onState: state => hostStates.push(state),
            cli: (request, origin, signal) => cli.relay(request, origin, signal),
            onFilesChanged: event => filesChanged.forEach(listener => listener(event))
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

    it('runs git and checkpoints on the host: status, diff, commit, branch diff, a checkpoint, and a rewind', async () => {
        if (host.state !== 'connected') await host.start();
        /** Runs a script on the host and returns its output. */
        const sh = async (script: string): Promise<string> => {
            const result = await bulk.run(`sh -c ${shellQuote(`set -e; cd /home/tester; ${script}`)}`);
            if (result.code !== 0) throw new Error(`The script failed: ${result.stderr}`);
            return result.stdout;
        };
        await sh(
            [
                'rm -rf origin.git repo',
                'git init -q --bare -b main origin.git',
                'git clone -q origin.git repo 2>/dev/null',
                'cd repo',
                'git config user.name tester',
                'git config user.email tester@example.invalid',
                'echo one > a.txt',
                'git add a.txt',
                'git commit -q -m first',
                'git push -q origin main',
                'git remote set-head origin main',
                'git checkout -q -b feature',
                'echo two > a.txt',
                // A file larger than the limit of the main channel. Its contents come on a second ssh command.
                "head -c 400000 /dev/zero | tr '\\0' x > big.txt"
            ].join('; ')
        );
        const uri = 'sw-ssh://docker/home/tester/repo';

        const status = await host.changes.status(uri);
        expect(status.branch).toBe('feature');
        expect(status.unstaged).toEqual(
            expect.arrayContaining([
                { path: 'a.txt', kind: 'modified' },
                { path: 'big.txt', kind: 'untracked' }
            ])
        );
        expect(await host.changes.contents(uri, 'a.txt', 'unstaged')).toEqual({ original: 'one\n', modified: 'two\n', binary: false });
        const big = await host.changes.contents(uri, 'big.txt', 'unstaged');
        expect(big.modified).toBe('x'.repeat(400_000));
        // The command removed the bulk file after the read.
        expect((await sh('ls -A .shipwarden/host/bulk')).trim()).toBe('');

        await host.changes.stage(uri, ['a.txt', 'big.txt']);
        expect(await host.changes.commit(uri, 'feature work')).toMatchObject({ summary: 'feature work' });
        const diff = await host.changes.branchDiff(uri);
        expect(diff.base).toMatch(/^[0-9a-f]{40}$/);
        expect(diff.files.map(file => file.path).sort()).toEqual(['a.txt', 'big.txt']);

        await sh('echo three > repo/a.txt');
        const created = await host.checkpoints.create(uri, { session: 'remote-test', kind: 'prompt', prompt: 'hi' });
        expect(created?.ref).toContain('refs/shipwarden/checkpoints/');
        await sh('echo four > repo/a.txt');
        const [listed] = await host.checkpoints.list(uri);
        expect(listed).toMatchObject({ ref: created?.ref, worktree: uri, files: [{ path: 'a.txt', status: 'modified' }] });
        const rewind = await host.checkpoints.rewind(uri, created?.ref ?? '', { reset: false });
        expect(rewind).toMatchObject({ restored: 1, removed: 0, reset: false, checkpoint: { worktree: uri } });
        expect(await sh('cat repo/a.txt')).toBe('three\n');
    }, 180_000);

    it('clones a repository on the host into a folder of the home folder', async () => {
        if (host.state !== 'connected') await host.start();
        const sh = async (script: string): Promise<string> => {
            const result = await bulk.run(`sh -c ${shellQuote(`set -e; cd /home/tester; ${script}`)}`);
            if (result.code !== 0) throw new Error(`The script failed: ${result.stderr}`);
            return result.stdout;
        };
        // The test host has no network link to GitHub. A bare repository on the host is the origin.
        await sh(
            [
                'rm -rf seed seed.git clones',
                'git init -q -b main seed',
                'cd seed',
                'echo hello > README.md',
                'git add README.md',
                'git -c user.name=tester -c user.email=tester@example.invalid commit -q -m first',
                'cd ..',
                'git clone -q --bare seed seed.git'
            ].join('; ')
        );
        const hosts = { local: { id: 'local' }, all: () => [host] } as unknown as WorkspaceHosts;
        const repo = { owner: 'acme', name: 'web' };
        const repoFor = async (folder: string) => (folder === 'sw-ssh://docker/home/tester/clones/web' ? repo : null);
        const cloneUrl = () => '/home/tester/seed.git';

        // The parent folder does not exist yet. The host makes it.
        const root = await cloneRepoOnHost(hosts, { host: 'docker', folder: '~/clones' }, repo, { repoFor, cloneUrl });
        expect(root).toBe('sw-ssh://docker/home/tester/clones/web');
        expect(await sh('cat clones/web/README.md')).toBe('hello\n');
        expect((await sh('git -C clones/web rev-parse --abbrev-ref HEAD')).trim()).toBe('main');

        // A second clone uses the folder.
        expect(await cloneRepoOnHost(hosts, { host: 'docker', folder: '/home/tester/clones' }, repo, { repoFor, cloneUrl })).toBe(root);

        // A failed clone leaves no folder.
        const missing = { owner: 'acme', name: 'missing' };
        await expect(
            cloneRepoOnHost(hosts, { host: 'docker', folder: '~/clones' }, missing, { repoFor, cloneUrl: () => '/home/tester/none.git' })
        ).rejects.toThrow('git clone failed');
        expect((await sh('ls clones')).trim()).toBe('web');
    }, 180_000);

    it('relays a line of an agent on the host to the app, and answers for a missing app after the app disconnects', async () => {
        if (host.state !== 'connected') await host.start();
        const buildId = host.hello?.buildId ?? '';
        const runtime = `/home/tester/.shipwarden/host/runtime/${buildId}`;
        const relayPath = `/home/tester/.shipwarden/host/run/relay-${buildId}.sock`;
        // The Node binary of the runtime sends one line to the relay socket, as `swr mcp` and the CLI do.
        const client =
            'const s=require("net").connect(process.argv[1]);let a="";s.setEncoding("utf8");' +
            's.on("data",c=>a+=c);s.on("end",()=>process.stdout.write(a));s.write(process.argv[2]+"\\n");';
        const send = async (line: unknown): Promise<unknown> => {
            const result = await bulk.run(`${runtime}/bin/node -e ${shellQuote(client)} ${shellQuote(relayPath)} ${shellQuote(JSON.stringify(line))}`);
            if (result.code !== 0) throw new Error(`The relay client failed: ${result.stderr}`);
            return JSON.parse(result.stdout);
        };
        const mode = await bulk.run(`stat -c %a ${shellQuote(relayPath)} /home/tester/.shipwarden/host/run`);
        expect(mode.stdout.trim().split('\n')).toEqual(['600', '700']);

        const call = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
        expect(await send({ relay: 'mcp', token: 't', message: call })).toEqual({
            ok: true,
            result: { jsonrpc: '2.0', id: 1, error: { code: -32601, message: `The ShipWarden MCP tools are not available on the host "${docker.alias}".` } }
        });
        // `swr mcp` reads the JSON-RPC lines of an agent on stdin and writes the answers of the app on stdout. The end of
        // stdin cancels the open calls, so stdin stays open until the answer is in the file.
        const shim = await bulk.run(
            `out=$(mktemp) && { printf '%s\\n' ${shellQuote(JSON.stringify(call))}; while [ ! -s "$out" ]; do sleep 0.1; done; } | env SHIPWARDEN_MCP_TOKEN=t ${runtime}/bin/swr mcp > "$out"; code=$?; cat "$out"; rm -f "$out"; exit $code`
        );
        expect(shim.code).toBe(0);
        expect(JSON.parse(shim.stdout)).toEqual({
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32601, message: `The ShipWarden MCP tools are not available on the host "${docker.alias}".` }
        });
        // The relay refuses a CLI request without the token of ~/.shipwarden/cli.json.
        expect(await send({ protocol: 1, token: 't', command: 'agent.list', args: {}, cwd: '/home/tester' })).toMatchObject({
            ok: false,
            error: { code: 'unauthorized' }
        });

        // Without an app, the daemon answers each line with the error of a missing app.
        host.stop();
        await until(() => host.state === 'offline');
        let answer: unknown;
        for (let tries = 0; tries < 20; tries++) {
            answer = await send({ relay: 'mcp', token: 't', message: call });
            if (!(answer as { ok: boolean }).ok) break;
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        expect(answer).toEqual({ ok: false, error: { code: 'noWindow', message: RELAY_NOT_CONNECTED } });
        await host.start();
    }, 180_000);

    it('runs shipwarden status and shipwarden skill install on the host, also from the PATH of a session', async () => {
        if (host.state !== 'connected') await host.start();
        const shipwarden = '/home/tester/.shipwarden/host/bin/shipwarden';
        const modes = await bulk.run(`stat -c %a ${shipwarden} /home/tester/.shipwarden/cli.json`);
        expect(modes.stdout.trim().split('\n')).toEqual(['755', '600']);

        // The cwd of the CLI becomes the sw-ssh:// path, so the command finds the worktree of the folder.
        const status = await bulk.run(`mkdir -p /home/tester/src && cd /home/tester/src && ${shipwarden} status --json`);
        expect(status.code).toBe(0);
        expect(JSON.parse(status.stdout)).toMatchObject({ version: '9.9.9', pid: 42, worktree: 'sw-ssh://docker/home/tester' });
        const text = await bulk.run(`cd /tmp && ${shipwarden} status`);
        expect(text.stdout).toContain('The working folder is not in a worktree of ShipWarden.');

        const skill = await bulk.run(`${shipwarden} skill install && head -c 3 /home/tester/.claude/skills/shipwarden/SKILL.md`);
        expect(skill.code).toBe(0);
        expect(skill.stdout).toContain('Installed the skill in /home/tester/.claude/skills/shipwarden/SKILL.md.');
        expect(skill.stdout).toContain('---');

        // A session of the app finds `shipwarden` on its PATH.
        const uri = 'sw-ssh://docker/home/tester';
        const session = await host.terminals.create(
            { cwd: uri, worktreePath: uri, title: 'cli', cols: 120, rows: 24, command: 'shipwarden status; echo "cli-done=$?"' },
            {}
        );
        await until(() => (data[session.id] ?? '').includes('cli-done='));
        expect(data[session.id]).toContain('ShipWarden 9.9.9 is running (PID 42).');
        expect(data[session.id]).toContain('Worktree: tester (sw-ssh://docker/home/tester)');
        expect(data[session.id]).toContain('cli-done=0');
        await host.terminals.kill(session.id);

        // Without an app, the command fails with the error of a missing app.
        host.stop();
        await until(() => host.state === 'offline');
        let missing = await bulk.run(`${shipwarden} status`);
        for (let tries = 0; tries < 20 && missing.code === 0; tries++) {
            await new Promise(resolve => setTimeout(resolve, 250));
            missing = await bulk.run(`${shipwarden} status`);
        }
        expect(missing.code).toBe(4);
        expect(missing.stderr).toContain(RELAY_NOT_CONNECTED);
        await host.start();
    }, 180_000);
    it('reads, writes, searches, and watches the files of a worktree on the host, and refuses a path outside the root', async () => {
        if (host.state !== 'connected') await host.start();
        const changes: FilesChangedEvent[] = [];
        filesChanged.push(event => changes.push(event));
        const setup = await bulk.run(
            `sh -c ${shellQuote(
                [
                    'set -e',
                    'rm -rf /home/tester/files',
                    'mkdir -p /home/tester/files/src',
                    'cd /home/tester/files',
                    'git init -q -b main',
                    "printf 'export const needle = 1;\\n' > src/a.ts",
                    // A file larger than the limit of the main channel. Its contents come on a second ssh command.
                    "head -c 400000 /dev/zero | tr '\\0' y > big.txt"
                ].join('; ')
            )}`
        );
        expect(setup.code).toBe(0);
        const uri = 'sw-ssh://docker/home/tester/files';

        expect((await host.files.listDirectory(uri, '')).map(entry => entry.path)).toEqual(['src', 'big.txt']);
        expect(await host.files.readFile(uri, 'src/a.ts')).toBe('export const needle = 1;\n');
        await host.files.writeFile(uri, 'src/b.ts', 'export const other = 2;\n');
        expect((await bulk.run('cat /home/tester/files/src/b.ts')).stdout).toBe('export const other = 2;\n');
        const conflict = await host.files.saveFile(uri, 'src/b.ts', 'mine\n', textHash('old\n'));
        expect(conflict).toEqual({ status: 'conflict', hash: textHash('export const other = 2;\n') });
        expect(await host.files.saveFile(uri, 'src/b.ts', 'mine\n', conflict.hash)).toEqual({ status: 'saved', hash: textHash('mine\n') });
        expect((await bulk.run('cat /home/tester/files/src/b.ts')).stdout).toBe('mine\n');
        expect((await host.files.searchContents(uri, 'NEEDLE')).matches).toEqual([{ path: 'src/a.ts', line: 1, text: 'export const needle = 1;' }]);
        expect((await host.files.readRange(uri, 'src/a.ts', 7, 5)).toString('utf8')).toBe('const');
        expect(await host.files.readFile(uri, 'big.txt')).toBe('y'.repeat(400_000));
        // A large save goes to the host on a second ssh command.
        await host.files.writeFile(uri, 'saved.txt', 'z'.repeat(400_000));
        expect((await bulk.run('wc -c < /home/tester/files/saved.txt')).stdout.trim()).toBe('400000');
        // The commands and the runtime removed the bulk files.
        expect((await bulk.run('ls -A /home/tester/.shipwarden/host/bulk')).stdout.trim()).toBe('');

        // The watch of the runtime sends a change of an agent on the host, with the sw-ssh root of the worktree.
        await host.files.watch(uri);
        expect((await bulk.run('mkdir -p /home/tester/files/src/new && echo c > /home/tester/files/src/new/c.ts')).code).toBe(0);
        await until(() => changes.some(event => event.root === uri && event.directories.includes('src')));
        await until(() => changes.some(event => event.root === uri && event.directories.includes('src/new')));
        await host.files.unwatch(uri);

        // A path outside the worktree root fails on the host.
        await expect(host.files.readFile(uri, '../.shipwarden/host/token')).rejects.toThrow('outside the worktree');
        await expect(host.files.writeFile(uri, '../evil.txt', 'x')).rejects.toThrow('outside the worktree');
        expect((await bulk.run('test -e /home/tester/evil.txt')).code).not.toBe(0);
    }, 180_000);

    it('reads, watches, and resumes a transcript of an agent on the host', async () => {
        if (host.state !== 'connected') await host.start();
        const session = '1c9b47cc-a11d-4e49-a0f7-78590b290474';
        const file = `/home/tester/.claude/projects/-home-tester/${session}.jsonl`;
        const line = (text: string) =>
            JSON.stringify({
                type: 'user',
                uuid: text,
                cwd: '/home/tester',
                entrypoint: 'cli',
                timestamp: new Date().toISOString(),
                message: { role: 'user', content: text }
            });
        const write = await bulk.run(
            `mkdir -p /home/tester/.claude/projects/-home-tester && printf '%s\\n' ${shellQuote(line('Hello from the host'))} > ${file}`
        );
        expect(write.code).toBe(0);
        const registry = { resolve: (uri: string) => ({ host, path: uri.slice('sw-ssh://docker'.length) }), all: () => [host] };
        const hosts = agentFileHostsOf(registry);
        const uri = `sw-ssh://docker${file}`;

        const first = await readChatTranscript(uri, -1, hosts);
        expect(first.lines.map(item => JSON.parse(item).message.content)).toEqual(['Hello from the host']);

        // The watch of the runtime reports a new line, and the next read gets only that line.
        const changed: string[] = [];
        const watcher = new ChatTranscriptWatcher(changedFile => changed.push(changedFile), [], hosts);
        await watcher.start(uri);
        await bulk.run(`printf '%s\\n' ${shellQuote(line('Second prompt'))} >> ${file}`);
        await until(() => changed.includes(uri));
        const second = await readChatTranscript(uri, first.offset, hosts);
        expect(second.lines.map(item => JSON.parse(item).message.content)).toEqual(['Second prompt']);
        watcher.dispose();

        // A file outside the agent data folders is refused on the host.
        await expect(host.agentFiles.stat('/etc/passwd')).rejects.toThrow('is not in an agent data folder');

        // The recent sessions list the host, and a resume copies the transcript into the folder of another worktree.
        const recent = new RecentSessions({ roots: () => [], hosts, remoteHosts: () => remoteAgentFileHosts(registry) });
        expect((await recent.list()).map(item => [item.transcript, item.cwd])).toEqual([[uri, 'sw-ssh://docker/home/tester']]);
        const destination = await recent.prepareResume(uri, 'sw-ssh://docker/home/tester/src');
        expect(destination).toBe(`sw-ssh://docker/home/tester/.claude/projects/-home-tester-src/${session}.jsonl`);
        const copied = await bulk.run(`cat /home/tester/.claude/projects/-home-tester-src/${session}.jsonl`);
        expect(copied.stdout).toContain('Second prompt');
    }, 180_000);

    it('installs a language server on the host, gets a diagnostic of a file, and stops the server', async () => {
        if (host.state !== 'connected') await host.start();
        const uri = 'sw-ssh://docker/home/tester/py app';
        const text = 'count: int = "one"\n';
        expect((await bulk.run(`mkdir -p '/home/tester/py app' && printf %s ${shellQuote(text)} > '/home/tester/py app/main.py'`)).code).toBe(0);

        // This machine downloads basedpyright and uploads it. The host downloads nothing.
        const folder = await mkdtemp('/tmp/sw-lsp-');
        const states: LspInstallState[] = [];
        const installer = new ServerInstaller({
            folder,
            ready: Promise.resolve(),
            extraCertificateBundle: () => undefined,
            onState: state => states.push(state)
        });
        const messages: LspServerMessage[] = [];
        const manager = new LspManager(message => messages.push(message), Promise.resolve(), installer, {
            resolve: path => ({ host, path: path.slice('sw-ssh://docker'.length) })
        });
        try {
            expect(await manager.missing(uri, 'python')).toMatchObject({
                serverId: 'python',
                install: { folder: '/home/tester/.shipwarden/host/language-servers/basedpyright' }
            });
            await installer.install('python', host.serverInstallTarget());
            expect(states.at(-1)).toEqual({ serverId: 'python', hostId: 'docker', status: 'done' });
            expect(await manager.missing(uri, 'python')).toBeUndefined();

            const info = await manager.ensure(uri, 'python');
            if (!info) throw new Error(`The language server did not start: ${JSON.stringify(messages)}`);
            const file = 'sw-ssh:/docker/home/tester/py%20app/main.py';
            manager.notify(info.key, 'textDocument/didOpen', { textDocument: { uri: file, languageId: 'python', version: 1, text } });
            // The server gives its diagnostics as an answer, because the app tells it that it can ask for them.
            const report = (await manager.request(info.key, 'textDocument/diagnostic', { textDocument: { uri: file } })) as { items: { message: string }[] };
            expect(report.items.map(item => item.message).join('\n')).toContain('is not assignable to');

            // A definition in the same file has the URI of the app.
            const definition = await manager.request(info.key, 'textDocument/definition', { textDocument: { uri: file }, position: { line: 0, character: 1 } });
            expect(JSON.stringify(definition)).toContain(file);

            // The server also runs after a few seconds. It stops itself when the process of "processId" does not exist.
            await new Promise(resolve => setTimeout(resolve, 5000));
            const running = 'pgrep -f [l]angserver.index.js';
            expect((await bulk.run(running)).code).toBe(0);
            await manager.stopRoot(uri);
            for (let tries = 0; tries < 40 && (await bulk.run(running)).code === 0; tries++) await new Promise(resolve => setTimeout(resolve, 250));
            expect((await bulk.run(running)).code).toBe(1);
            // A stop that the user asked for is not a crash.
            expect(messages.filter(message => message.method.startsWith('shipwarden/'))).toEqual([]);
        } finally {
            await rm(folder, { recursive: true, force: true });
        }
    }, 300_000);

    it('installs TypeScript on the host, gives a definition, and starts again after the link drops', async () => {
        if (host.state !== 'connected') await host.start();
        const uri = 'sw-ssh://docker/home/tester/ts-app';
        const text = "import { b } from './b';\nexport const a: number = b;\n";
        const setup = [
            'mkdir -p /home/tester/ts-app /home/tester/old-app/node_modules/typescript/lib',
            'cd /home/tester/ts-app',
            `printf %s ${shellQuote(text)} > a.ts`,
            `printf %s ${shellQuote("export const b = 'one';\n")} > b.ts`,
            'cd /home/tester/old-app/node_modules/typescript',
            `printf %s ${shellQuote('{"version":"5.9.3"}')} > package.json`,
            'touch lib/tsserver.js'
        ];
        expect((await bulk.run(setup.join(' && '))).code).toBe(0);

        const folder = await mkdtemp('/tmp/sw-lsp-');
        const installer = new ServerInstaller({ folder, ready: Promise.resolve(), extraCertificateBundle: () => undefined, onState: () => undefined });
        const messages: LspServerMessage[] = [];
        const manager = new LspManager(message => messages.push(message), Promise.resolve(), installer, {
            resolve: path => ({ host, path: path.slice('sw-ssh://docker'.length) })
        });
        const file = 'sw-ssh:/docker/home/tester/ts-app/a.ts';
        const check = async () => {
            const info = await manager.ensure(uri, 'typescript');
            if (!info) throw new Error(`The language server did not start: ${JSON.stringify(messages)}`);
            manager.notify(info.key, 'textDocument/didOpen', { textDocument: { uri: file, languageId: 'typescript', version: 1, text } });
            const report = (await manager.request(info.key, 'textDocument/diagnostic', { textDocument: { uri: file } })) as { items: { message: string }[] };
            expect(report.items.map(item => item.message).join('\n')).toContain('is not assignable to');
            const position = { line: 1, character: 25 };
            expect(JSON.stringify(await manager.request(info.key, 'textDocument/definition', { textDocument: { uri: file }, position }))).toContain(
                'sw-ssh:/docker/home/tester/ts-app/b.ts'
            );
            expect(JSON.stringify(await manager.request(info.key, 'textDocument/hover', { textDocument: { uri: file }, position }))).toContain('one');
        };
        try {
            // The runtime includes no TypeScript, so the UI offers the install.
            expect(await manager.missing(uri, 'typescript')).toMatchObject({ host: { id: 'docker' }, install: {} });
            await installer.install('typescript', host.serverInstallTarget());
            expect(await manager.missing(uri, 'typescript')).toBeUndefined();
            await check();

            // A worktree with an older TypeScript gets typescript-language-server with its own tsserver.js.
            const legacy = await host.lsp.resolve('typescript', '/home/tester/old-app');
            expect(legacy?.args[0]).toBe('/home/tester/.shipwarden/host/language-servers/typescript/legacy/package/lib/cli.mjs');
            expect(legacy?.initializationOptions).toMatchObject({ tsserver: { path: '/home/tester/old-app/node_modules/typescript/lib/tsserver.js' } });

            // The app loses the server with the link. This is not a crash, and the same worktree gets a new server.
            channels.at(-1)?.close();
            await until(() => host.state === 'reconnecting');
            await until(() => messages.length > 0);
            expect(messages.map(message => message.method)).toEqual(['shipwarden/serverExited']);
            await expect(manager.ensure(uri, 'typescript')).rejects.toThrow('is reconnecting');
            await until(() => host.state === 'connected');
            await check();
            expect(messages).toHaveLength(1);
        } finally {
            await manager.stopAll();
            await rm(folder, { recursive: true, force: true });
        }
    }, 300_000);
});
