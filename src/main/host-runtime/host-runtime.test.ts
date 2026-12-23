import { execFileSync } from 'child_process';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync
} from 'fs';
import { tmpdir } from 'os';
import { connect, createServer } from 'net';
import { basename, join, posix } from 'path';
import { PassThrough } from 'stream';
import {
    createMessageConnection,
    ResponseError,
    StreamMessageReader,
    StreamMessageWriter,
    type CancellationToken,
    type MessageConnection
} from 'vscode-jsonrpc/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentStateEvent, DataEvent } from '../pty-host/protocol';
import type { PtyHostServer } from '../pty-host/pty-host-server';
import { checkpointApi } from '../git/checkpoints';
import { GitChangesService } from '../git/git-changes-service';
import { GitWorktreeService } from '../worktrees/git-worktree-service';
import { FileService } from '../files/file-service';
import { connectToDaemon, runBridge, updateAgentLink } from './bridge';
import { CLI_PROTOCOL, parseCliConfig } from '@shared/cli';
import { cliScript } from './cli-config';
import { RELAY_CLI_TOKEN_WRONG, RelayServer, relayHasApp } from './relay';
import { BulkStore, hostTrash, pruneTrash, resultHandlers, startCleanupTimer, startRuntimeDaemon } from './daemon';
import { ensurePrivateFolder, readTokenFile } from './files';
import { canUseSystemd, daemonEnv, detachedEnv, launchDaemon, systemdRunArgs, type CommandResult, type DaemonCommand, type RunCommand } from './launch';
import {
    agentSocketLink,
    BULK_FILE_MAX_AGE_MS,
    CHANGES_METHODS,
    changesMethod,
    CHECKPOINT_METHODS,
    checkpointMethod,
    FILE_METHODS,
    fileMethod,
    FILES_CHANGED,
    FileWatchMethods,
    LspMethods,
    McpConfigMethods,
    RELAY_NOT_CONNECTED,
    relaySocketPath,
    runtimePaths,
    runtimeSocketFolder,
    runtimeSocketPath,
    WORKTREE_METHODS,
    worktreeMethod,
    type FilesChangedParams,
    type RemoteResult,
    type RuntimeHello
} from './protocol';

const TOKEN = 'a'.repeat(48);
const SHELL_ENV = { SHELL: '/bin/sh', PATH: '/usr/bin:/bin', HOME: tmpdir() };

/**
 * Writes a file again each 200 ms until the test is true. On macOS, FSEvents can miss a change just after a watch
 * starts, mostly on a busy machine. Linux hosts use inotify, which does not have this delay.
 */
async function writeUntil(file: string, test: () => boolean, timeout = 10_000): Promise<void> {
    const deadline = Date.now() + timeout;
    for (let index = 0; !test(); index++) {
        if (Date.now() > deadline) throw new Error(`No change of ${file} came in time.`);
        writeFileSync(file, `change ${index}\n`);
        const next = Date.now() + 200;
        while (!test() && Date.now() < next) await new Promise(resolve => setTimeout(resolve, 20));
    }
}

/** Sends one line to a relay socket, as `swr mcp` and the CLI do. Returns the answer line as JSON. */
function relay(socketPath: string, line: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const socket = connect(socketPath);
        let answer = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => (answer += chunk));
        socket.on('end', () => resolve(JSON.parse(answer)));
        socket.on('error', reject);
        socket.write(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`);
    });
}

function until(test: () => boolean, timeout = 5000): Promise<void> {
    const deadline = Date.now() + timeout;
    return new Promise((resolve, reject) => {
        const check = () => {
            if (test()) resolve();
            else if (Date.now() > deadline) reject(new Error('The condition did not become true in time.'));
            else setTimeout(check, 20);
        };
        check();
    });
}

describe('the socket folder', () => {
    it('uses ~/.shipwarden/host/run when the path is short', () => {
        expect(runtimeSocketFolder('/home/dev', 1000, 107)).toBe('/home/dev/.shipwarden/host/run');
        expect(runtimeSocketPath('/home/dev', 1000, '0123456789abcdef', 107)).toBe('/home/dev/.shipwarden/host/run/runtime-v2-0123456789abcdef.sock');
    });

    it('uses a folder in /tmp when the path is longer than the limit', () => {
        const home = `/home/${'x'.repeat(60)}`;
        const folder = runtimeSocketFolder(home, 1000, 107);
        expect(folder).toMatch(/^\/tmp\/sw-1000-[0-9a-f]{8}$/);
        expect(Buffer.byteLength(posix.join(folder, 'runtime-v1-0123456789abcdef.sock'))).toBeLessThanOrEqual(107);
        // The same home always gets the same folder, so the bridge and the daemon agree.
        expect(runtimeSocketFolder(home, 1000, 107)).toBe(folder);
    });

    it('allows 107 bytes on Linux: the path of 108 bytes has no room for the last 0 byte', () => {
        // A home of 53 bytes gives a path of exactly 107 bytes.
        const home = `/home/${'y'.repeat(47)}`;
        const path = posix.join(runtimePaths(home).run, 'runtime-v1-0123456789abcdef.sock');
        expect(Buffer.byteLength(path)).toBe(107);
        expect(runtimeSocketFolder(home, 1000, 107)).toBe(runtimePaths(home).run);
        expect(runtimeSocketFolder(`${home}z`, 1000, 107)).toMatch(/^\/tmp\//);
    });
});

/** Returns the public methods of a class. `file` is the source file of the class, which tells the private methods. */
function publicMethods(prototype: object, file: string): string[] {
    const source = readFileSync(join(__dirname, file), 'utf8');
    const hidden = new Set([...source.matchAll(/^ {4}(?:private|protected) (?:async )?(\w+)\(/gm)].map(match => match[1]));
    return Object.getOwnPropertyNames(prototype)
        .filter(name => name !== 'constructor' && typeof Object.getOwnPropertyDescriptor(prototype, name)?.value === 'function')
        .filter(name => !hidden.has(name))
        .sort();
}

describe('the allow lists of the method groups', () => {
    it('has each public method of GitWorktreeService, and no other method', () => {
        expect([...WORKTREE_METHODS].sort()).toEqual(publicMethods(GitWorktreeService.prototype, '../worktrees/git-worktree-service.ts'));
    });

    it('has each public method of GitChangesService, and no other method', () => {
        expect([...CHANGES_METHODS].sort()).toEqual(publicMethods(GitChangesService.prototype, '../git/git-changes-service.ts'));
    });

    it('has each function of checkpointApi, and no other function', () => {
        expect([...CHECKPOINT_METHODS].sort()).toEqual(Object.keys(checkpointApi).sort());
    });

    it('has each public method of FileService, except readExternal and copyIn', () => {
        const methods = publicMethods(FileService.prototype, '../files/file-service.ts').filter(name => name !== 'readExternal' && name !== 'copyIn');
        expect([...FILE_METHODS].sort()).toEqual(methods);
    });

    it('has the language server methods, and the daemon has a handler for each of them', async () => {
        expect(Object.values(LspMethods).sort()).toEqual(['lsp/resolve', 'lsp/send', 'lsp/start', 'lsp/stop']);
        const daemon = readFileSync(join(__dirname, 'daemon.ts'), 'utf8');
        for (const name of Object.keys(LspMethods)) expect(daemon).toContain(`[LspMethods.${name}]:`);
    });

    it('gives each method the prefix of its group', () => {
        expect(worktreeMethod('list')).toBe('worktrees/list');
        expect(changesMethod('status')).toBe('git/status');
        expect(checkpointMethod('rewind')).toBe('checkpoints/rewind');
        expect(fileMethod('readFile')).toBe('files/readFile');
    });
});

describe('the large results', () => {
    let folder: string;
    beforeEach(() => {
        folder = realpathSync(mkdtempSync(join(tmpdir(), 'swr-bulk-')));
    });
    afterEach(() => rmSync(folder, { recursive: true, force: true }));

    it('sends a small result in the answer, and writes a large result to a bulk file with mode 0600', async () => {
        const store = new BulkStore(folder, { inlineBytes: 20, maxBytes: 100 });
        expect(await store.wrap(undefined, 'git/stage')).toEqual({});
        expect(await store.wrap(null, 'git/blame')).toEqual({ value: null });
        expect(await store.wrap({ a: 1 }, 'git/status')).toEqual({ value: { a: 1 } });
        const large = { text: 'x'.repeat(40) };
        const result = (await store.wrap(large, 'git/contents')) as Extract<RemoteResult, { bulk: unknown }>;
        expect(result.bulk.id).toMatch(/^[0-9a-f]{32}$/);
        const file = join(folder, `${result.bulk.id}.json`);
        expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(large);
        expect(result.bulk.bytes).toBe(statSync(file).size);
        expect(statSync(file).mode & 0o777).toBe(0o600);
        await expect(store.wrap({ text: 'x'.repeat(200) }, 'git/contents')).rejects.toThrow('The limit for one result is');
    });

    it('reads large params from a bulk file and removes it, and refuses a reference that is not valid', async () => {
        const store = new BulkStore(folder);
        const id = 'b'.repeat(32);
        const file = join(folder, `${id}.json`);
        const json = JSON.stringify(['/a', 'é', null]);
        const bytes = Buffer.byteLength(json);
        const calls: unknown[][] = [];
        const target = { write: async (...args: unknown[]) => void calls.push(args) };
        const handlers = resultHandlers(['write'] as const, name => `f/${name}`, target, store);
        writeFileSync(file, json);
        expect(await handlers['f/write']({ bulk: { id, bytes } })).toEqual({});
        expect(calls).toEqual([['/a', 'é', undefined]]);
        expect(readdirSync(folder)).toEqual([]);

        // A file that is not complete does not reach the method.
        writeFileSync(file, json.slice(0, 4));
        await expect(handlers['f/write']({ bulk: { id, bytes } })).rejects.toThrow('not complete');
        expect(readdirSync(folder)).toEqual([]);
        await expect(handlers['f/write']({ bulk: { id: '../token', bytes: 1 } })).rejects.toThrow('not valid');
        expect(calls.length).toBe(1);
    });

    it('removes the bulk files that the app did not read in time', async () => {
        const store = new BulkStore(folder);
        writeFileSync(join(folder, 'old.json'), '1');
        writeFileSync(join(folder, 'new.json'), '2');
        const old = (Date.now() - BULK_FILE_MAX_AGE_MS - 60_000) / 1000;
        utimesSync(join(folder, 'old.json'), old, old);
        await store.sweep();
        expect(readdirSync(folder)).toEqual(['new.json']);
    });

    it('gives each handler of the allow list a RemoteResult, and the default values for null arguments', async () => {
        const calls: unknown[][] = [];
        const target = {
            one: async (...args: unknown[]) => {
                calls.push(args);
                return 'ok';
            },
            hidden: async () => 'no'
        };
        const handlers = resultHandlers(['one'] as const, name => `g/${name}`, target, new BulkStore(folder));
        expect(Object.keys(handlers)).toEqual(['g/one']);
        expect(await handlers['g/one']('/a', null)).toEqual({ value: 'ok' });
        expect(calls).toEqual([['/a', undefined]]);
    });

    it('moves a discarded file to the trash of the host, and removes old trash folders', async () => {
        const file = join(folder, 'gone.txt');
        writeFileSync(file, 'x');
        const trash = join(folder, 'trash');
        await hostTrash(trash)(file);
        expect(existsSync(file)).toBe(false);
        const [box] = readdirSync(trash);
        expect(readFileSync(join(trash, box, 'gone.txt'), 'utf8')).toBe('x');
        mkdirSync(join(trash, `${Date.now() - 8 * 24 * 60 * 60 * 1000}-old`));
        await pruneTrash(trash);
        expect(readdirSync(trash)).toEqual([box]);
    });

    it('removes old bulk files and old trash folders on a timer, while the daemon runs', async () => {
        const bulk = join(folder, 'bulk');
        const trash = join(folder, 'trash');
        mkdirSync(bulk);
        mkdirSync(trash);
        writeFileSync(join(bulk, 'old.json'), '1');
        const old = (Date.now() - BULK_FILE_MAX_AGE_MS - 60_000) / 1000;
        utimesSync(join(bulk, 'old.json'), old, old);
        mkdirSync(join(trash, `${Date.now() - 8 * 24 * 60 * 60 * 1000}-old`));
        const stop = startCleanupTimer(new BulkStore(bulk), trash, 10);
        try {
            await vi.waitFor(() => {
                expect(readdirSync(bulk)).toEqual([]);
                expect(readdirSync(trash)).toEqual([]);
            });
        } finally {
            stop();
        }
    });
});

describe('the private files', () => {
    let folder: string;
    afterEach(() => rmSync(folder, { recursive: true, force: true }));

    it('makes a folder with mode 0700 and refuses a link', () => {
        folder = mkdtempSync(join(tmpdir(), 'swr-'));
        const target = join(folder, 'run');
        ensurePrivateFolder(target);
        expect(statSync(target).mode & 0o777).toBe(0o700);
        symlinkSync(target, join(folder, 'link'));
        expect(() => ensurePrivateFolder(join(folder, 'link'))).toThrow('is not a folder');
    });

    it('reads a token file only with mode 0600', () => {
        folder = mkdtempSync(join(tmpdir(), 'swr-'));
        const file = join(folder, 'token');
        expect(() => readTokenFile(file)).toThrow('does not exist');
        writeFileSync(file, `${TOKEN}\n`, { mode: 0o644 });
        expect(() => readTokenFile(file)).toThrow('mode 0600');
        chmodSync(file, 0o600);
        expect(readTokenFile(file)).toBe(TOKEN);
    });
});

describe('the start of the daemon', () => {
    const user = 'dev';
    const command: DaemonCommand = {
        node: '/h/node',
        script: '/h/runtime.js',
        socketPath: '/h/run/runtime-v1-0123456789abcdef.sock',
        buildId: '0123456789abcdef',
        logPath: '/h/logs/runtime-0123456789abcdef.log',
        env: { PATH: '/usr/bin' }
    };
    /** The folders that the launch makes. The tests do not make real folders. */
    let logFolders: string[] = [];
    const makeLogFolder = (folder: string) => void logFolders.push(folder);
    beforeEach(() => {
        logFolders = [];
    });

    /** A fake command runner. The answers are keyed by the command name. */
    function fakeRun(answers: Record<string, CommandResult>): { run: RunCommand; calls: string[][] } {
        const calls: string[][] = [];
        return {
            calls,
            run: async (name, args) => {
                calls.push([name, ...args]);
                return answers[name] ?? { code: -1, stdout: '' };
            }
        };
    }

    it('uses systemd when the user manager runs and linger is on', async () => {
        const { run, calls } = fakeRun({
            systemctl: { code: 1, stdout: 'degraded\n' },
            loginctl: { code: 0, stdout: 'Linger=yes\n' },
            'systemd-run': { code: 0, stdout: '' }
        });
        const detached: boolean[] = [];
        expect(await launchDaemon({ command, user, run, detached: async (_, nohup) => void detached.push(nohup), makeLogFolder })).toBe('systemd');
        expect(detached).toEqual([]);
        // systemd needs the log folder too. Without it, the unit stops before Node starts.
        expect(logFolders).toEqual(['/h/logs']);
        expect(calls.at(-1)).toEqual(['systemd-run', ...systemdRunArgs(command)]);
        expect(systemdRunArgs(command)).toEqual(
            expect.arrayContaining([
                '--user',
                '--unit=shipwarden-runtime-0123456789abcdef',
                '--collect',
                '--property=KillMode=process',
                '--setenv=PATH=/usr/bin'
            ])
        );
        expect(systemdRunArgs(command).slice(-4)).toEqual(['/h/node', '/h/runtime.js', 'daemon', command.socketPath]);
    });

    it('uses setsid and nohup when linger is off', async () => {
        const { run } = fakeRun({
            systemctl: { code: 0, stdout: 'running' },
            loginctl: { code: 0, stdout: 'Linger=no' },
            sh: { code: 0, stdout: '/usr/bin/nohup' }
        });
        expect(await canUseSystemd(run, user)).toBe(false);
        const detached: boolean[] = [];
        expect(await launchDaemon({ command, user, run, detached: async (_, nohup) => void detached.push(nohup), makeLogFolder })).toBe('setsid');
        expect(detached).toEqual([true]);
    });

    it('uses setsid when the host has no systemd, or when systemd-run fails', async () => {
        expect(await canUseSystemd(fakeRun({}).run, user)).toBe(false);
        const { run } = fakeRun({
            systemctl: { code: 0, stdout: 'running' },
            loginctl: { code: 0, stdout: 'Linger=yes' },
            'systemd-run': { code: 1, stdout: '' }
        });
        const detached: boolean[] = [];
        expect(await launchDaemon({ command, user, run, detached: async (_, nohup) => void detached.push(nohup), makeLogFolder })).toBe('setsid');
        expect(detached).toEqual([false]);
    });

    it('gives the daemon only a few variables of the bridge', () => {
        expect(daemonEnv({ PATH: '/bin', SSH_AUTH_SOCK: '/tmp/agent', SHIPWARDEN_WORKTREES_DIR: '/w' })).toEqual({
            PATH: '/bin',
            SHIPWARDEN_WORKTREES_DIR: '/w'
        });
    });

    it('gives the detached daemon only the login variables and the variables of the command', () => {
        const bridgeEnv = {
            HOME: '/home/a',
            USER: 'a',
            LOGNAME: 'a',
            SHELL: '/bin/bash',
            PATH: '/old',
            SSH_AUTH_SOCK: '/tmp/agent',
            SSH_CONNECTION: '1.2.3.4 22 5.6.7.8 22',
            SHIPWARDEN_AGENT_KEY: 'key'
        };
        expect(detachedEnv(bridgeEnv, daemonEnv({ PATH: '/bin', SSH_AUTH_SOCK: '/tmp/agent' }))).toEqual({
            HOME: '/home/a',
            USER: 'a',
            LOGNAME: 'a',
            SHELL: '/bin/bash',
            PATH: '/bin'
        });
    });
});

describe('the socket folder of the bridge', () => {
    it('does not connect when the socket folder is not a private folder of this user', async () => {
        // realpath: on macOS, the temporary folder is a link.
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'swr-trap-')));
        const trap = join(root, 'trap');
        mkdirSync(trap);
        const link = join(root, 'run');
        symlinkSync(trap, link);
        // A process of another user listens on the socket in the folder that the link points to.
        let connections = 0;
        const server = createServer(socket => {
            connections++;
            socket.destroy();
        });
        await new Promise<void>(resolve => server.listen(join(trap, 'runtime.sock'), resolve));
        try {
            await expect(connectToDaemon({ socketPath: join(link, 'runtime.sock'), startDaemon: async () => undefined, timeoutMs: 500 })).rejects.toThrow(
                'is not a folder'
            );
            expect(connections).toBe(0);
        } finally {
            await new Promise(resolve => server.close(resolve));
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('updateAgentLink', () => {
    it('points the link of a host entry to the agent of its newest bridge, and removes it without an agent', () => {
        const folder = realpathSync(mkdtempSync(join(tmpdir(), 'swr-run-')));
        try {
            const socketPath = join(folder, 'runtime-v1-0123456789abcdef.sock');
            const link = agentSocketLink(socketPath, 'h1');
            expect(link).toMatch(new RegExp(`^${folder}/ssh-agent-[0-9a-f]{12}\\.sock$`));
            // The link path is not longer than the socket path, so a session can connect to it.
            expect(link.length).toBeLessThanOrEqual(socketPath.length);
            updateAgentLink(socketPath, 'h1', '/tmp/ssh-first/agent.1');
            expect(readlinkSync(link)).toBe('/tmp/ssh-first/agent.1');
            updateAgentLink(socketPath, 'h1', '/tmp/ssh-second/agent.2');
            expect(readlinkSync(link)).toBe('/tmp/ssh-second/agent.2');
            updateAgentLink(socketPath, 'h1', undefined);
            expect(existsSync(link) || readdirSync(folder).includes(basename(link))).toBe(false);
            // A second remove does not fail.
            updateAgentLink(socketPath, 'h1', undefined);
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    });
});

describe('the agent links of two host entries', () => {
    it('keeps a link for each entry, so one entry does not change the agent of the other', () => {
        const folder = realpathSync(mkdtempSync(join(tmpdir(), 'swr-run-')));
        try {
            const socketPath = join(folder, 'runtime-v1-0123456789abcdef.sock');
            expect(agentSocketLink(socketPath, 'h1')).not.toBe(agentSocketLink(socketPath, 'h2'));
            updateAgentLink(socketPath, 'h1', '/tmp/ssh-first/agent.1');
            // The second entry has no forwarding. Its connect does not remove the link of the first entry.
            updateAgentLink(socketPath, 'h2', undefined);
            expect(readlinkSync(agentSocketLink(socketPath, 'h1'))).toBe('/tmp/ssh-first/agent.1');
            expect(existsSync(agentSocketLink(socketPath, 'h2'))).toBe(false);
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    });
});

describe('the daemon and the bridge', () => {
    let home: string;
    let socketPath: string;
    const servers: PtyHostServer[] = [];
    const connections: MessageConnection[] = [];
    const inputs: PassThrough[] = [];

    afterEach(() => {
        connections.splice(0).forEach(connection => connection.dispose());
        inputs.splice(0).forEach(input => input.end());
        servers.splice(0).forEach(server => server.stop());
        rmSync(home, { recursive: true, force: true });
        rmSync(posix.dirname(socketPath), { recursive: true, force: true });
    });

    /** Returns the config of the `shipwarden` command that the daemon wrote. */
    function cliConfig(): { protocol: number; socket: string; token: string; pid: number; version: string } {
        return JSON.parse(readFileSync(join(home, '.shipwarden', 'cli.json'), 'utf8'));
    }

    function setup(): { starts: { count: number } } {
        // realpath: on macOS, the temporary folder is a link, and the private folder check refuses links.
        home = realpathSync(mkdtempSync(join(tmpdir(), 'swr-home-')));
        const paths = runtimePaths(home);
        mkdirSync(paths.root, { recursive: true, mode: 0o700 });
        writeFileSync(paths.token, TOKEN, { mode: 0o600 });
        socketPath = runtimeSocketPath(home, process.getuid?.() ?? 0, '0123456789abcdef');
        return { starts: { count: 0 } };
    }

    /** Starts a bridge as `swr connect` does, and returns a JSON-RPC connection on its stdin and stdout. */
    function bridge(starts: { count: number }) {
        const input = new PassThrough();
        const output = new PassThrough();
        inputs.push(input);
        const done = runBridge({
            socketPath,
            input,
            output,
            timeoutMs: 5000,
            startDaemon: async () => {
                starts.count++;
                const server = await startRuntimeDaemon({
                    socketPath,
                    buildId: '0123456789abcdef',
                    home,
                    loginEnv: async () => ({}),
                    idleMs: 50,
                    helloTimeoutMs: 1000,
                    onIdle: () => server?.stop()
                }).catch(() => undefined);
                if (server) servers.push(server);
            }
        });
        const connection = createMessageConnection(new StreamMessageReader(output), new StreamMessageWriter(input));
        connections.push(connection);
        const data: Record<string, string> = {};
        const states: AgentStateEvent[] = [];
        connection.onNotification('data', ({ id, data: chunk }: DataEvent) => {
            data[id] = (data[id] ?? '') + chunk;
        });
        connection.onNotification('agentState', (event: AgentStateEvent) => {
            states.push(event);
        });
        connection.listen();
        return { connection, done, data, states, input };
    }

    it('starts the daemon one time, and gives platform, home, and the hook files in hello', async () => {
        const { starts } = setup();
        const first = bridge(starts);
        const hello = await first.connection.sendRequest<RuntimeHello>('hello', { token: TOKEN });
        expect(hello.platform).toBe(`${process.platform}-${process.arch}`);
        expect(hello.home).toBe(home);
        expect(hello.buildId).toBe('0123456789abcdef');
        expect(hello.shellIntegration.hookSettingsPath).toBe(join(home, '.shipwarden/host/agents/claude-hooks.json'));
        expect(existsSync(hello.shellIntegration.hookSettingsPath)).toBe(true);
        expect(hello.shellIntegration.zshFolder).toBe(join(home, '.shipwarden/host/agents/zsh'));

        // A second bridge connects to the same daemon.
        const second = bridge(starts);
        expect((await second.connection.sendRequest<RuntimeHello>('hello', { token: TOKEN })).pid).toBe(hello.pid);
        expect(starts.count).toBe(1);
    });

    it('starts one daemon when two bridges start at the same time', async () => {
        const { starts } = setup();
        const [a, b] = [bridge(starts), bridge(starts)];
        await Promise.all([a.connection.sendRequest('hello', { token: TOKEN }), b.connection.sendRequest('hello', { token: TOKEN })]);
        expect(starts.count).toBe(1);
    });

    it('refuses calls before a correct hello, and closes the bridge after a wrong token', async () => {
        const { starts } = setup();
        const app = bridge(starts);
        await expect(app.connection.sendRequest('list')).rejects.toThrow('Send "hello" with the token first.');
        await expect(app.connection.sendRequest(worktreeMethod('list'), home)).rejects.toThrow('Send "hello" with the token first.');
        await expect(app.connection.sendRequest('hello', { token: 'wrong' })).rejects.toThrow('The token is not correct.');
        await app.done;
    });

    it('sends the events only to apps that sent a correct hello', async () => {
        const { starts } = setup();
        const app = bridge(starts);
        await app.connection.sendRequest('hello', { token: TOKEN });
        // An app on the socket that sends nothing.
        const silent = connect(socketPath);
        await new Promise(resolve => silent.once('connect', resolve));
        let silentBytes = 0;
        silent.on('data', chunk => (silentBytes += chunk.length));
        const wrong = bridge(starts);
        await expect(wrong.connection.sendRequest('hello', { token: 'wrong' })).rejects.toThrow('The token is not correct.');
        const session = await app.connection.sendRequest<{ id: string }>('create', {
            options: { cwd: home, title: 'shell', cols: 80, rows: 24, command: 'echo secret-output' },
            env: SHELL_ENV
        });
        await until(() => (app.data[session.id] ?? '').includes('secret-output'));
        expect(silentBytes).toBe(0);
        silent.destroy();
        expect(wrong.data).toEqual({});
        await app.connection.sendRequest('kill', session.id);
    });

    it('closes an app that does not send hello in time', async () => {
        const { starts } = setup();
        const app = bridge(starts);
        // A request with no hello starts the daemon and opens the connection.
        await expect(app.connection.sendRequest('list')).rejects.toThrow('Send "hello" with the token first.');
        await app.done;
    });

    it('runs the worktree methods of the allow list, and no other method', async () => {
        const { starts } = setup();
        const repo = join(home, 'repo');
        mkdirSync(repo);
        execFileSync('git', ['init', '-q', '-b', 'main', repo]);
        execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'first']);
        const app = bridge(starts);
        await app.connection.sendRequest('hello', { token: TOKEN });
        const worktrees = await app.connection.sendRequest<{ path: string; branch?: string }[]>(worktreeMethod('list'), repo);
        expect(worktrees.map(item => realpathSync(item.path))).toEqual([realpathSync(repo)]);
        const branches = await app.connection.sendRequest<{ local: string[] }>(worktreeMethod('branches'), repo);
        expect(branches.local).toContain('main');
        // A protected method of the class is not in the allow list.
        await expect(app.connection.sendRequest('worktrees/git', repo, ['status'])).rejects.toThrow();
    });

    it('runs the git changes and the checkpoint methods of the allow list, and no other method', async () => {
        const { starts } = setup();
        const repo = join(home, 'repo');
        mkdirSync(repo);
        execFileSync('git', ['init', '-q', '-b', 'main', repo]);
        // The commit of the service uses the identity of the repository. A CI machine has no global identity.
        execFileSync('git', ['-C', repo, 'config', 'user.name', 't']);
        execFileSync('git', ['-C', repo, 'config', 'user.email', 't@t']);
        writeFileSync(join(repo, 'a.txt'), 'one\n');
        const app = bridge(starts);
        await app.connection.sendRequest('hello', { token: TOKEN });
        const status = await app.connection.sendRequest<RemoteResult>(changesMethod('status'), repo);
        expect(status).toMatchObject({ value: { unborn: true, unstaged: [{ path: 'a.txt', kind: 'untracked' }] } });
        expect(await app.connection.sendRequest(changesMethod('stage'), repo, ['a.txt'])).toEqual({});
        expect(await app.connection.sendRequest(changesMethod('commit'), repo, 'first', null)).toMatchObject({ value: { summary: 'first' } });
        const created = await app.connection.sendRequest<RemoteResult>(checkpointMethod('create'), repo, { session: 's1', kind: 'prompt' });
        expect(created).toMatchObject({ value: { ref: 'refs/shipwarden/checkpoints/s1/000001' } });
        expect(await app.connection.sendRequest(checkpointMethod('list'), repo)).toMatchObject({ value: [{ ref: 'refs/shipwarden/checkpoints/s1/000001' }] });
        // The private methods of the class and the helpers of the checkpoints are not in the allow list.
        await expect(app.connection.sendRequest('git/readWorking', repo, 'a.txt')).rejects.toThrow();
        await expect(app.connection.sendRequest('checkpoints/snapshot', repo)).rejects.toThrow();
        // The daemon makes the private folders of the bulk files and the trash.
        expect(statSync(runtimePaths(home).bulk).mode & 0o777).toBe(0o700);
        expect(statSync(runtimePaths(home).trash).mode & 0o777).toBe(0o700);
    });

    it('runs the file methods in the worktree root, sends the watch events, and refuses a path outside the root', async () => {
        const { starts } = setup();
        const root = join(home, 'repo');
        mkdirSync(join(root, 'src'), { recursive: true });
        execFileSync('git', ['init', '-q', '-b', 'main', root]);
        writeFileSync(join(root, 'src', 'a.ts'), 'export const needle = 1;\n');
        const app = bridge(starts);
        const changes: FilesChangedParams[] = [];
        app.connection.onNotification(FILES_CHANGED, (params: FilesChangedParams) => {
            changes.push(params);
        });
        await app.connection.sendRequest('hello', { token: TOKEN });

        const listed = await app.connection.sendRequest<RemoteResult>(fileMethod('listDirectory'), root, '');
        expect(listed).toEqual({ value: [{ name: 'src', path: 'src', isDirectory: true, ignored: false }] });
        expect(await app.connection.sendRequest(fileMethod('readFile'), root, 'src/a.ts')).toEqual({ value: 'export const needle = 1;\n' });
        expect(await app.connection.sendRequest(fileMethod('writeFile'), root, 'src/b.ts', 'two\n')).toEqual({});
        expect(readFileSync(join(root, 'src', 'b.ts'), 'utf8')).toBe('two\n');
        // null is the default value: the search ignores case.
        expect(await app.connection.sendRequest(fileMethod('searchContents'), root, 'NEEDLE', null)).toMatchObject({
            value: { matches: [{ path: 'src/a.ts', line: 1 }], truncated: false }
        });
        expect(await app.connection.sendRequest(fileMethod('readRange'), root, 'src/b.ts', 0, 3)).toEqual({ value: Buffer.from('two').toString('base64') });
        // A deleted file goes to the trash of the host.
        expect(await app.connection.sendRequest(fileMethod('delete'), root, ['src/b.ts'])).toEqual({});
        expect(existsSync(join(root, 'src', 'b.ts'))).toBe(false);
        expect(readdirSync(runtimePaths(home).trash)).toHaveLength(1);

        // "Save again" for a deleted file sends null: the file must not exist.
        const save = (file: string, expected: string | null) => app.connection.sendRequest(fileMethod('saveFile'), root, file, 'mine\n', expected);
        expect(await save('src/b.ts', null)).toMatchObject({ value: { status: 'saved' } });
        expect(readFileSync(join(root, 'src', 'b.ts'), 'utf8')).toBe('mine\n');
        expect(await save('src/a.ts', null)).toMatchObject({ value: { status: 'conflict' } });
        // A link in the worktree cannot give a file outside the worktree.
        symlinkSync(join(home, '.shipwarden/host'), join(root, 'link'));
        await expect(app.connection.sendRequest(fileMethod('readFile'), root, 'link/token')).rejects.toThrow('outside the worktree');

        // A path outside the root and a relative root fail. readExternal and copyIn are not in the allow list.
        await expect(app.connection.sendRequest(fileMethod('readFile'), root, '../.shipwarden/host/token')).rejects.toThrow('outside the worktree');
        await expect(app.connection.sendRequest(fileMethod('readFile'), 'repo', 'src/a.ts')).rejects.toThrow('absolute path');
        await expect(app.connection.sendRequest('files/readExternal', join(home, '.shipwarden/host/token'))).rejects.toThrow();
        await expect(app.connection.sendRequest('files/copyIn', root, ['/etc/hosts'], '')).rejects.toThrow();

        // The watch sends the changed folder of the root.
        await app.connection.sendRequest(FileWatchMethods.watch, root);
        await writeUntil(join(root, 'src', 'c.ts'), () => changes.some(change => change.root === root && change.directories.includes('src')));
        await app.connection.sendRequest(FileWatchMethods.unwatch, root);
        await expect(app.connection.sendRequest(FileWatchMethods.watch, join(home, 'missing'))).rejects.toThrow('is not a folder');
    });

    it('runs terminals with the hook server of the daemon', async () => {
        const { starts } = setup();
        const app = bridge(starts);
        await app.connection.sendRequest('hello', { token: TOKEN });
        const hook =
            'curl -s --unix-socket "$SHIPWARDEN_HOOK_SOCKET" -H "x-shipwarden-token: $SHIPWARDEN_HOOK_TOKEN" ' +
            '-d \'{"prompt":"hi"}\' "http://host/hook/$SHIPWARDEN_SESSION_ID/UserPromptSubmit"; echo hook-sent';
        const session = await app.connection.sendRequest<{ id: string }>('create', {
            options: { cwd: home, title: 'agent', cols: 80, rows: 24, command: hook },
            env: SHELL_ENV
        });
        await until(() => (app.data[session.id] ?? '').includes('hook-sent'));
        await until(() => app.states.some(event => event.id === session.id && event.state === 'working'));
        expect((await app.connection.sendRequest<{ id: string }[]>('list')).map(item => item.id)).toContain(session.id);
        await app.connection.sendRequest('kill', session.id);
    });

    it('listens on the relay socket with mode 0600 in the private socket folder, and removes it at the stop', async () => {
        setup();
        const server = await startRuntimeDaemon({ socketPath, buildId: '0123456789abcdef', home, loginEnv: async () => ({}), onIdle: () => undefined });
        servers.push(server);
        const relayPath = relaySocketPath(socketPath, '0123456789abcdef');
        expect(posix.basename(relayPath)).toBe('relay-0123456789abcdef.sock');
        expect(statSync(relayPath).isSocket()).toBe(true);
        expect(statSync(relayPath).mode & 0o777).toBe(0o600);
        expect(statSync(posix.dirname(relayPath)).mode & 0o777).toBe(0o700);
        server.stop();
        expect(existsSync(relayPath)).toBe(false);
    });

    it('writes the config and the command of the shipwarden CLI, and removes the config at the stop', async () => {
        setup();
        const server = await startRuntimeDaemon({
            socketPath,
            buildId: '0123456789abcdef',
            home,
            loginEnv: async () => ({}),
            swrPath: '/opt/sw runtime/bin/swr',
            version: '1.2.3',
            onIdle: () => undefined
        });
        servers.push(server);
        const configPath = join(home, '.shipwarden', 'cli.json');
        const config = cliConfig();
        // The CLI code reads the file without change: the same CliConfig shape, with the relay socket of the daemon.
        expect(parseCliConfig(config)).toEqual(config);
        expect(config).toMatchObject({ protocol: CLI_PROTOCOL, socket: relaySocketPath(socketPath, '0123456789abcdef'), pid: process.pid, version: '1.2.3' });
        expect(config.token).toMatch(/^[0-9a-f]{64}$/);
        expect(statSync(configPath).mode & 0o777).toBe(0o600);
        const command = join(runtimePaths(home).bin, 'shipwarden');
        expect(readFileSync(command, 'utf8')).toBe(cliScript('/opt/sw runtime/bin/swr'));
        expect(statSync(command).mode & 0o777).toBe(0o755);
        expect(readdirSync(runtimePaths(home).bin)).toEqual(['shipwarden']);
        server.stop();
        expect(existsSync(configPath)).toBe(false);
        // The command stays, because another daemon can use it.
        expect(existsSync(command)).toBe(true);
    });

    it('keeps the config of another daemon at the stop, and writes its own config again when an app connects', async () => {
        const { starts } = setup();
        const app = bridge(starts);
        await app.connection.sendRequest('hello', { token: TOKEN, cli: true });
        // The write of the hello does not block the answer. Let it finish.
        await new Promise(resolve => setTimeout(resolve, 100));
        const configPath = join(home, '.shipwarden', 'cli.json');
        const own = cliConfig();
        // Another daemon writes its config.
        writeFileSync(configPath, JSON.stringify({ ...own, token: 'b'.repeat(64) }), { mode: 0o600 });
        // The link of an app to an outdated daemon sends no `cli`. The daemon does not take the command.
        const outdated = bridge(starts);
        await outdated.connection.sendRequest('hello', { token: TOKEN });
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(cliConfig().token).toBe('b'.repeat(64));
        const second = bridge(starts);
        await second.connection.sendRequest('hello', { token: TOKEN, cli: true });
        await until(() => cliConfig().token === own.token);
        writeFileSync(configPath, JSON.stringify({ ...own, token: 'b'.repeat(64) }), { mode: 0o600 });
        servers.forEach(server => server.stop());
        expect(cliConfig().token).toBe('b'.repeat(64));
    });

    it('takes the config again at a ping when the daemon in the file has no app, and keeps the file of a daemon with an app', async () => {
        const { starts } = setup();
        const app = bridge(starts);
        await app.connection.sendRequest('hello', { token: TOKEN, cli: true });
        await new Promise(resolve => setTimeout(resolve, 100));
        const configPath = join(home, '.shipwarden', 'cli.json');
        const own = cliConfig();
        // A different daemon wrote the file and stopped: nothing listens on its socket.
        writeFileSync(configPath, JSON.stringify({ ...own, socket: join(posix.dirname(socketPath), 'gone.sock'), token: 'b'.repeat(64) }), { mode: 0o600 });
        await app.connection.sendRequest('hello', { token: TOKEN, cli: true });
        await until(() => cliConfig().token === own.token);
        // A different daemon with a connected app keeps its file.
        const otherSocket = join(posix.dirname(socketPath), 'other.sock');
        const other = new RelayServer({ socketPath: otherSocket, app: () => ({}) as never });
        await other.start();
        try {
            expect(await relayHasApp(otherSocket)).toBe(true);
            writeFileSync(configPath, JSON.stringify({ ...own, socket: otherSocket, token: 'c'.repeat(64) }), { mode: 0o600 });
            await app.connection.sendRequest('hello', { token: TOKEN, cli: true });
            await new Promise(resolve => setTimeout(resolve, 200));
            expect(cliConfig().token).toBe('c'.repeat(64));
        } finally {
            other.stop();
        }
        expect(await relayHasApp(otherSocket)).toBe(false);
    });

    it('sends a CLI request to the app of its session, and gives the sessions the app ID', async () => {
        const { starts } = setup();
        const entryA = bridge(starts);
        await entryA.connection.sendRequest('hello', { token: TOKEN, appId: 'install:a', cli: true });
        entryA.connection.onRequest('relay/cli', () => ({ ok: true, result: { message: 'entry-a' } }));
        const entryB = bridge(starts);
        await entryB.connection.sendRequest('hello', { token: TOKEN, appId: 'install:b', cli: true });
        entryB.connection.onRequest('relay/cli', () => ({ ok: true, result: { message: 'entry-b' } }));
        const relayPath = relaySocketPath(socketPath, '0123456789abcdef');
        const request = { protocol: 1, token: cliConfig().token, command: 'status', args: {}, cwd: home };
        expect(await relay(relayPath, { ...request, app: 'install:a' })).toEqual({ ok: true, result: { message: 'entry-a' } });
        // Without the app ID, or with the ID of an app that is not connected, the newest app gets the request.
        expect(await relay(relayPath, request)).toEqual({ ok: true, result: { message: 'entry-b' } });
        expect(await relay(relayPath, { ...request, app: 'install:gone' })).toEqual({ ok: true, result: { message: 'entry-b' } });

        const session = await entryA.connection.sendRequest<{ id: string }>('create', {
            options: { cwd: home, title: 'shell', cols: 80, rows: 24, command: 'echo "app=$SHIPWARDEN_APP_ID"' },
            env: { ...SHELL_ENV, SHIPWARDEN_APP_ID: 'from-the-app' }
        });
        await until(() => (entryA.data[session.id] ?? '').includes('app=install:a'));
        await entryA.connection.sendRequest('kill', session.id);
    });

    it('answers each relay line with the error of a missing app when no app sent a correct hello', async () => {
        const { starts } = setup();
        const app = bridge(starts);
        // The app connects, but it does not send hello. So it gets no relay request.
        await expect(app.connection.sendRequest('list')).rejects.toThrow('Send "hello" with the token first.');
        app.connection.onRequest('relay/mcp', () => ({ wrong: true }));
        const relayPath = relaySocketPath(socketPath, '0123456789abcdef');
        const notConnected = { ok: false, error: { code: 'noWindow', message: RELAY_NOT_CONNECTED } };
        expect(RELAY_NOT_CONNECTED).toBe('ShipWarden is not connected to this host. Try again later.');
        expect(await relay(relayPath, { relay: 'mcp', token: 't', message: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).toEqual(notConnected);
        expect(await relay(relayPath, { protocol: 1, token: cliConfig().token, command: 'agent.list', args: {}, cwd: home })).toEqual(notConnected);
        expect(await relay(relayPath, 'not json')).toEqual({ ok: false, error: { code: 'badRequest', message: 'The request is not valid JSON.' } });
        expect(await relay(relayPath, '[1]')).toEqual({ ok: false, error: { code: 'badRequest', message: 'The request is not a JSON object.' } });
    });

    it('sends each relay line to the connected app as relay/mcp or relay/cli, and gives the answer back', async () => {
        const { starts } = setup();
        const app = bridge(starts);
        await app.connection.sendRequest('hello', { token: TOKEN });
        const got: [string, unknown][] = [];
        app.connection.onRequest('relay/mcp', (params: { token: string; message: { id: number } }) => {
            got.push(['mcp', params]);
            return { jsonrpc: '2.0', id: params.message.id, result: { tools: [] } };
        });
        app.connection.onRequest('relay/cli', (params: { request: { command: string } }) => {
            got.push(['cli', params]);
            if (params.request.command === 'fail') throw new ResponseError(1, 'The app refused it.');
            return { ok: true, result: { message: `ran ${params.request.command}` } };
        });
        const relayPath = relaySocketPath(socketPath, '0123456789abcdef');

        const message = { jsonrpc: '2.0', id: 7, method: 'tools/list' };
        expect(await relay(relayPath, { relay: 'mcp', token: 'mcp-token', message })).toEqual({
            ok: true,
            result: { jsonrpc: '2.0', id: 7, result: { tools: [] } }
        });
        const request = { protocol: 1, command: 'agent.list', args: {}, cwd: '/home/dev/repo' };
        // The CLI gets the answer of the app without change. The app gets the request without the token of the host.
        expect(await relay(relayPath, { ...request, token: cliConfig().token })).toEqual({ ok: true, result: { message: 'ran agent.list' } });
        expect(got).toEqual([
            ['mcp', { token: 'mcp-token', message }],
            ['cli', { request }]
        ]);
        // The relay refuses a CLI request without the token of the daemon. The app does not get it.
        expect(await relay(relayPath, { ...request, token: 'cli-token' })).toEqual({
            ok: false,
            error: { code: 'unauthorized', message: RELAY_CLI_TOKEN_WRONG }
        });
        expect(await relay(relayPath, request)).toEqual({ ok: false, error: { code: 'unauthorized', message: 'The request has no token.' } });
        expect(got).toHaveLength(2);
        // An error of the app goes to the agent.
        expect(await relay(relayPath, { ...request, token: cliConfig().token, command: 'fail' })).toEqual({
            ok: false,
            error: { code: 'failed', message: 'The app refused it.' }
        });
    });

    it('sends the relay requests to the newest app', async () => {
        const { starts } = setup();
        const first = bridge(starts);
        await first.connection.sendRequest('hello', { token: TOKEN });
        first.connection.onRequest('relay/cli', () => ({ ok: true, result: { message: 'first' } }));
        const second = bridge(starts);
        await second.connection.sendRequest('hello', { token: TOKEN });
        second.connection.onRequest('relay/cli', () => ({ ok: true, result: { message: 'second' } }));
        const relayPath = relaySocketPath(socketPath, '0123456789abcdef');
        const token = cliConfig().token;
        expect(await relay(relayPath, { command: 'x', token })).toEqual({ ok: true, result: { message: 'second' } });
        // The newest app disconnects. The older app gets the next request.
        second.input.end();
        await second.done;
        // The daemon sees the close of the bridge a short time later. Until then, the request fails as for a missing app.
        let answer: unknown;
        for (let tries = 0; tries < 50; tries++) {
            answer = await relay(relayPath, { command: 'x', token });
            if ((answer as { ok: boolean }).ok) break;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(answer).toEqual({ ok: true, result: { message: 'first' } });
    });

    it('sends an MCP message to the app that issued its token, also when a newer app is connected', async () => {
        const { starts } = setup();
        const mcpToken = 'm'.repeat(43);
        const macA = bridge(starts);
        await macA.connection.sendRequest('hello', { token: TOKEN, appId: 'mac-a' });
        macA.connection.onRequest('relay/mcp', (params: { message: { id: number } }) => ({ jsonrpc: '2.0', id: params.message.id, result: 'mac-a' }));
        macA.connection.onRequest('relay/cli', () => ({ ok: true, result: { message: 'mac-a' } }));
        // Mac A starts the agent: the daemon records the app of the token.
        await macA.connection.sendRequest(McpConfigMethods.write, { agent: 'codex', token: mcpToken });

        const macB = bridge(starts);
        await macB.connection.sendRequest('hello', { token: TOKEN, appId: 'mac-b' });
        macB.connection.onRequest('relay/mcp', (params: { message: { id: number } }) => ({ jsonrpc: '2.0', id: params.message.id, result: 'mac-b' }));
        macB.connection.onRequest('relay/cli', () => ({ ok: true, result: { message: 'mac-b' } }));
        const relayPath = relaySocketPath(socketPath, '0123456789abcdef');
        const message = { jsonrpc: '2.0', id: 3, method: 'tools/list' };

        expect(await relay(relayPath, { relay: 'mcp', token: mcpToken, message })).toEqual({ ok: true, result: { jsonrpc: '2.0', id: 3, result: 'mac-a' } });
        // A token without a record and each CLI request go to the newest app.
        expect(await relay(relayPath, { relay: 'mcp', token: 'n'.repeat(43), message })).toEqual({
            ok: true,
            result: { jsonrpc: '2.0', id: 3, result: 'mac-b' }
        });
        expect(await relay(relayPath, { command: 'x', token: cliConfig().token })).toEqual({ ok: true, result: { message: 'mac-b' } });

        // When Mac A disconnects, its agents get the error of a missing app, not a token error of Mac B.
        macA.input.end();
        await macA.done;
        let answer: unknown;
        for (let tries = 0; tries < 50; tries++) {
            answer = await relay(relayPath, { relay: 'mcp', token: mcpToken, message });
            if (!(answer as { ok: boolean }).ok) break;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(answer).toEqual({ ok: false, error: { code: 'noWindow', message: RELAY_NOT_CONNECTED } });

        // After a reconnect, Mac A gets the messages again, because the app ID does not change.
        const again = bridge(starts);
        await again.connection.sendRequest('hello', { token: TOKEN, appId: 'mac-a' });
        again.connection.onRequest('relay/mcp', (params: { message: { id: number } }) => ({ jsonrpc: '2.0', id: params.message.id, result: 'mac-a again' }));
        expect(await relay(relayPath, { relay: 'mcp', token: mcpToken, message })).toEqual({
            ok: true,
            result: { jsonrpc: '2.0', id: 3, result: 'mac-a again' }
        });
    });

    it('answers with the error of a missing app when the link to the app drops during a request', async () => {
        const { starts } = setup();
        const app = bridge(starts);
        await app.connection.sendRequest('hello', { token: TOKEN });
        let received = false;
        app.connection.onRequest('relay/mcp', () => {
            received = true;
            return new Promise(() => undefined);
        });
        const relayPath = relaySocketPath(socketPath, '0123456789abcdef');
        const answer = relay(relayPath, { relay: 'mcp', token: 't', message: { jsonrpc: '2.0', id: 1, method: 'tools/call' } });
        await until(() => received);
        app.input.end();
        expect(await answer).toEqual({ ok: false, error: { code: 'noWindow', message: RELAY_NOT_CONNECTED } });
    });

    it('cancels the request in the app when the agent closes the relay connection', async () => {
        const { starts } = setup();
        const app = bridge(starts);
        await app.connection.sendRequest('hello', { token: TOKEN });
        let cancelled = false;
        let received = false;
        app.connection.onRequest('relay/cli', (_params: unknown, token: CancellationToken) => {
            received = true;
            return new Promise(resolve =>
                token.onCancellationRequested(() => {
                    cancelled = true;
                    resolve({ ok: false, error: { code: 'failed', message: 'cancelled' } });
                })
            );
        });
        const socket = connect(relaySocketPath(socketPath, '0123456789abcdef'));
        socket.write(`${JSON.stringify({ command: 'agent.wait', token: cliConfig().token })}\n`);
        await until(() => received);
        socket.destroy();
        await until(() => cancelled);
    });

    it('does not start when the token file is missing', async () => {
        setup();
        rmSync(runtimePaths(home).token);
        await expect(
            startRuntimeDaemon({ socketPath, buildId: '0123456789abcdef', home, loginEnv: async () => ({}), onIdle: () => undefined })
        ).rejects.toThrow('does not exist');
    });
});
