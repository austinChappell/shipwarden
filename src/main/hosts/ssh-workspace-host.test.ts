import { execFileSync, spawn, spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs';
import { connect } from 'net';
import { tmpdir } from 'os';
import { join, posix } from 'path';
import { PassThrough } from 'stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostConnectionState } from '@shared/hosts';
import type { AgentUpdate } from '@shared/agents';
import type { TerminalReplay, TerminalSession } from '@shared/terminal';
import type { FilesChangedEvent } from '@shared/files';
import { textHash } from '../files/file-service';
import { REMOTE_NOT_AVAILABLE } from '@shared/workspace-path';
import type { LspTransport } from '../lsp/lsp-transport';
import { packServer } from '../lsp/server-install';
import { mcpStdioConfig } from '@shared/mcp';
import { runBridge } from '../host-runtime/bridge';
import { runMcpShim } from '../host-runtime/mcp-shim';
import { readConfig, sendRequest } from '../../cli/client';
import { CliActions } from '../cli/cli-actions';
import { CliHost } from '../cli/cli-host';
import type { McpWorktree } from '../mcp/tools';
import { OP_HANDLERS } from '../ops';
import { OpsRunner, type OpContext, type OpsService } from '../ops/ops-runner';
import { McpHttpServer } from '../mcp/server';
import { McpTools, type McpToolService } from '../mcp/tools';
import { startRuntimeDaemon } from '../host-runtime/daemon';
import {
    CHANGES_METHODS,
    CHECKPOINT_METHODS,
    FILE_METHODS,
    RELAY_NOT_CONNECTED,
    relaySocketPath,
    runtimePaths,
    runtimeSocketPath,
    WORKTREE_METHODS
} from '../host-runtime/protocol';
import { checkpointApi } from '../git/checkpoints';
import { GitChangesService } from '../git/git-changes-service';
import type { PtyHostServer } from '../pty-host/pty-host-server';
import type { TerminalEvents } from '../terminal/terminal-manager';
import { GitWorktreeService } from '../worktrees/git-worktree-service';
import { LocalWorkspaceHost } from './local-workspace-host';
import { watchNetwork, networkSignature } from './network-watch';
import { sshControlPath, type SshTarget } from './ssh-args';
import { sshTransport, type HostChannel, type HostTransport } from './ssh-channel';
import { forgetOnRuntimeError, keepRuntimeFolder, needsInstall, SshHosts } from './ssh-hosts';
import { listSocketsScript, OutdatedDaemon, parseSockets } from './outdated-daemon';
import {
    bulkParamsRequest,
    changesProxy,
    checkpointProxy,
    filesProxy,
    hostAsk,
    hostAskScript,
    hostAskStopScript,
    remoteValue,
    retryDelay,
    relayedCliRequest,
    SshWorkspaceHost,
    worktreeProxy,
    type HostCarryOver,
    type HostPaths,
    type HostTiming,
    type SshWorkspaceHostOptions
} from './ssh-workspace-host';
import { TerminalRouter } from './terminal-router';
import type { HostChanges, HostCheckpoints, HostFiles, HostTerminals, HostWorktrees } from './workspace-host';
import { WorkspaceHostRegistry } from './workspace-hosts';

const TOKEN = 'b'.repeat(48);
const BUILD = '0123456789abcdef';
const OLD_BUILD = 'fedcba9876543210';
const SHELL_ENV = { SHELL: '/bin/sh', PATH: '/usr/bin:/bin', HOME: tmpdir() };

function until(test: () => boolean, timeout = 8000): Promise<void> {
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

/** Sends one line to a relay socket, as an agent on the host does. Returns the answer line as JSON. */
function relay(socketPath: string, line: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const socket = connect(socketPath);
        let answer = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => (answer += chunk));
        socket.on('end', () => resolve(JSON.parse(answer)));
        socket.on('error', reject);
        socket.write(`${JSON.stringify(line)}\n`);
    });
}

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

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
}

describe('the retry schedule', () => {
    it('waits 1, 2, 4, 8, and 16 seconds, and then each 30 seconds', () => {
        expect([0, 1, 2, 3, 4, 5, 6, 20].map(failures => retryDelay(failures))).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000]);
    });
});

describe('the worktree proxy', () => {
    it('sends worktrees/<method> with the arguments by position, and sends null for undefined and for callbacks', async () => {
        const calls: [string, unknown[]][] = [];
        const proxy = worktreeProxy(async (method, params) => {
            calls.push([method, params]);
            return 'ok';
        });
        expect(Object.keys(proxy).sort()).toEqual([...WORKTREE_METHODS].sort());
        await proxy.create({ repoPath: '/r', branch: 'b' }, undefined, () => undefined);
        await proxy.withDates([]);
        expect(calls).toEqual([
            ['worktrees/create', [{ repoPath: '/r', branch: 'b' }, null, null]],
            ['worktrees/withDates', [[]]]
        ]);
    });
});

describe('the results of the worktree methods', () => {
    let folder: string;
    afterEach(() => rmSync(folder, { recursive: true, force: true }));

    it('survive JSON.parse(JSON.stringify(...)) for each method', async () => {
        folder = realpathSync(mkdtempSync(join(tmpdir(), 'sw-json-')));
        const origin = join(folder, 'origin.git');
        const repo = join(folder, 'repo');
        execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
        execFileSync('git', ['clone', '-q', origin, repo]);
        writeFileSync(join(repo, '.gitignore'), '.env\n');
        writeFileSync(join(repo, '.env'), 'A=1\n');
        git(repo, 'add', '.gitignore');
        git(repo, 'commit', '-q', '-m', 'first');
        git(repo, 'push', '-q', 'origin', 'main');
        git(repo, 'branch', 'old');
        git(repo, 'branch', 'old2');
        git(repo, 'push', '-q', 'origin', 'old2');
        writeFileSync(join(repo, 'dirty.txt'), 'x');

        const service = new GitWorktreeService();
        const copy = { enabled: true, mode: 'matching' as const, patterns: ['.env'], exclude: [] };
        const parent = join(folder, 'trees');
        const worktree = join(parent, 'feature');
        // The keys make the list complete: a new method of the service gives a type error here.
        const calls: { [K in keyof HostWorktrees]: () => Promise<unknown> } = {
            list: () => service.list(repo),
            withDates: async () => service.withDates(await service.list(repo)),
            create: () => service.create({ repoPath: repo, branch: 'feature', baseRef: 'main' }, parent),
            branches: () => service.branches(repo),
            branchDetails: () => service.branchDetails(repo),
            checkoutBranch: () => service.checkoutBranch(worktree, 'old', 'local'),
            pullBranch: () => service.pullBranch(repo, 'main'),
            uncommittedChanges: () => service.uncommittedChanges(repo),
            ignoredMatches: () => service.ignoredMatches(repo, copy),
            previewCopy: () => service.previewCopy(repo, copy),
            copyIgnored: () => service.copyIgnored(repo, worktree, copy),
            remove: () => service.remove(repo, worktree, true),
            deleteBranch: () => service.deleteBranch(repo, 'feature', true),
            deleteBranches: () => service.deleteBranches(repo, ['old'], true),
            deleteRemoteBranch: () => service.deleteRemoteBranch(repo, 'origin/old2'),
            clone: () => service.clone(join(folder, 'clones'), 'copy', origin)
        };
        for (const [name, call] of Object.entries(calls)) {
            const result = await call();
            // JSON-RPC sends no value for a method without a result. Its callers do not read it.
            if (result === undefined) continue;
            expect(JSON.parse(JSON.stringify(result)), name).toEqual(result);
        }
    });
});

/** The paths of a host "h1": the app path `sw-ssh://h1/<path>` and the path on the host. */
const H1_PATHS: HostPaths = {
    toHost: path => path.replace(/^sw-ssh:\/\/h1/, ''),
    toApp: path => (path.startsWith('/') ? `sw-ssh://h1${path}` : path)
};

describe('the git changes and checkpoint proxies', () => {
    const noBulk = async () => {
        throw new Error('No bulk read is expected.');
    };

    it('sends git/<method> with the paths on the host, and gives sw-ssh paths in the result of worktreeFiles', async () => {
        const calls: [string, unknown[]][] = [];
        const changes = changesProxy(
            async (method, params) => {
                calls.push([method, params]);
                if (method === 'git/worktreeFiles') return { value: [{ path: '/home/me/app', files: ['a.ts'] }] };
                return method === 'git/commit' ? { value: { hash: 'abc', summary: 'x' } } : {};
            },
            noBulk,
            H1_PATHS
        );
        expect(Object.keys(changes).sort()).toEqual([...CHANGES_METHODS].sort());
        expect(await changes.commit('sw-ssh://h1/home/me/app', 'x')).toEqual({ hash: 'abc', summary: 'x' });
        // A method without a result gives undefined, not null.
        expect(await changes.stage('/home/me/app', ['a.ts'])).toBeUndefined();
        expect(await changes.worktreeFiles('sw-ssh://h1/home/me/app', [{ path: 'sw-ssh://h1/home/me/app', branch: 'main' } as never])).toEqual([
            { path: 'sw-ssh://h1/home/me/app', files: ['a.ts'] }
        ]);
        expect(calls).toEqual([
            ['git/commit', ['/home/me/app', 'x']],
            ['git/stage', ['/home/me/app', ['a.ts']]],
            ['git/worktreeFiles', ['/home/me/app', [{ path: '/home/me/app', branch: 'main' }]]]
        ]);
    });

    it('sends checkpoints/<method>, and gives the worktree of each checkpoint as a sw-ssh path', async () => {
        const calls: [string, unknown[]][] = [];
        const meta = { worktree: '/home/me/app', session: 's1', turn: 1, kind: 'prompt', at: 1 };
        const checkpoints = checkpointProxy(
            async (method, params) => {
                calls.push([method, params]);
                if (method === 'checkpoints/list') return { value: [{ ...meta, ref: 'r', commit: 'c', files: [] }] };
                if (method === 'checkpoints/rewind') return { value: { restored: 1, removed: 0, reset: false, checkpoint: meta } };
                return { value: 2 };
            },
            noBulk,
            H1_PATHS
        );
        expect(Object.keys(checkpoints).sort()).toEqual([...CHECKPOINT_METHODS].sort());
        expect((await checkpoints.list('sw-ssh://h1/home/me/app'))[0].worktree).toBe('sw-ssh://h1/home/me/app');
        expect((await checkpoints.rewind('/home/me/app', 'r', { reset: false })).checkpoint.worktree).toBe('sw-ssh://h1/home/me/app');
        expect(await checkpoints.removeWorktree('sw-ssh://h1/home/me', 'sw-ssh://h1/home/me/app')).toBe(2);
        expect(calls.map(([, params]) => params)).toEqual([['/home/me/app'], ['/home/me/app', 'r', { reset: false }], ['/home/me', '/home/me/app']]);
    });

    it('sends files/<method> with the root on the host, gives the bytes of readRange, and has no readExternal or copyIn', async () => {
        const calls: [string, unknown[]][] = [];
        const files = filesProxy(
            async (method, params) => {
                calls.push([method, params]);
                if (method === 'files/readRange') return { value: Buffer.from('abc').toString('base64') };
                return method === 'files/readFile' ? { value: 'text' } : {};
            },
            noBulk,
            H1_PATHS
        );
        expect(Object.keys(files).sort()).toEqual([...FILE_METHODS, 'copyIn', 'readExternal'].sort());
        expect(await files.readFile('sw-ssh://h1/home/me/app', 'a.ts')).toBe('text');
        expect((await files.readRange('/home/me/app', 'a.png', 0, 3)).toString('utf8')).toBe('abc');
        // An undefined argument goes as null, and the host then uses the default value.
        expect(await files.searchContents('sw-ssh://h1/home/me/app', 'x', undefined)).toBeUndefined();
        expect(calls).toEqual([
            ['files/readFile', ['/home/me/app', 'a.ts']],
            ['files/readRange', ['/home/me/app', 'a.png', 0, 3]],
            ['files/searchContents', ['/home/me/app', 'x', null]]
        ]);
        await expect(files.readExternal('/etc/hosts')).rejects.toThrow(REMOTE_NOT_AVAILABLE);
        await expect(files.copyIn('/home/me/app', ['/Users/me/a.png'], '')).rejects.toThrow(REMOTE_NOT_AVAILABLE);
    });

    it('sends large params through a bulk file, and keeps the order of the saves of one file', async () => {
        const calls: [string, unknown[]][] = [];
        const uploads: { id: string; json: string; finish: () => void; fail: (error: Error) => void }[] = [];
        const request = bulkParamsRequest(
            async (method, params) => {
                calls.push([method, params]);
                return {};
            },
            (id, json) => new Promise<void>((resolve, reject) => uploads.push({ id, json, finish: resolve, fail: reject })),
            100
        );
        const large = ['/w', 'a.ts', 'é'.repeat(100)];
        const first = request('files/writeFile', large);
        const second = request('files/writeFile', ['/w', 'a.ts', 'new']);
        // A different file does not wait.
        await request('files/writeFile', ['/w', 'b.ts', 'b']);
        expect(calls).toEqual([['files/writeFile', ['/w', 'b.ts', 'b']]]);
        expect(JSON.parse(uploads[0].json)).toEqual(large);
        uploads[0].finish();
        await Promise.all([first, second]);
        expect(calls.slice(1)).toEqual([
            ['files/writeFile', [{ bulk: { id: uploads[0].id, bytes: Buffer.byteLength(uploads[0].json) } }]],
            ['files/writeFile', ['/w', 'a.ts', 'new']]
        ]);

        // An upload that fails sends no request, and the next save continues.
        const failed = request('files/writeFile', large);
        const next = request('files/writeFile', ['/w', 'a.ts', 'next']);
        uploads[1].fail(new Error('ssh failed'));
        await expect(failed).rejects.toThrow('ssh failed');
        await next;
        expect(calls.length).toBe(4);
        expect(calls[3][1]).toEqual(['/w', 'a.ts', 'next']);
    });

    it('reads a large result with readBulk, and refuses a result that is not valid', async () => {
        const id = 'a'.repeat(32);
        const reads: [string, number][] = [];
        const readBulk = async (bulkId: string, bytes: number) => {
            reads.push([bulkId, bytes]);
            return '{"original":"a","modified":"b","binary":false}';
        };
        expect(await remoteValue({ bulk: { id, bytes: 46 } }, readBulk)).toEqual({ original: 'a', modified: 'b', binary: false });
        expect(reads).toEqual([[id, 46]]);
        expect(await remoteValue({ value: null }, readBulk)).toBeNull();
        await expect(remoteValue(null, readBulk)).rejects.toThrow('not valid');
        await expect(remoteValue({ bulk: { id: '../x', bytes: 1 } }, readBulk)).rejects.toThrow('not valid');
        await expect(remoteValue({ bulk: { id, bytes: 1e12 } }, readBulk)).rejects.toThrow('not valid');
    });
});

describe('the results of the git changes and checkpoint methods', () => {
    let folder: string;
    afterEach(() => rmSync(folder, { recursive: true, force: true }));

    it('survive JSON.parse(JSON.stringify(...)) for each method', async () => {
        folder = realpathSync(mkdtempSync(join(tmpdir(), 'sw-json-')));
        const origin = join(folder, 'origin.git');
        const repo = join(folder, 'repo');
        execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
        execFileSync('git', ['clone', '-q', origin, repo]);
        git(repo, 'config', 'user.name', 't');
        git(repo, 'config', 'user.email', 't@t');
        writeFileSync(join(repo, 'a.txt'), 'one\n');
        git(repo, 'add', 'a.txt');
        git(repo, 'commit', '-q', '-m', 'first');
        git(repo, 'push', '-q', 'origin', 'main');
        git(repo, 'remote', 'set-head', 'origin', 'main');
        git(repo, 'checkout', '-q', '-b', 'feature');
        writeFileSync(join(repo, 'a.txt'), 'feature\n');
        git(repo, 'commit', '-q', '-am', 'feature change');
        git(repo, 'push', '-q', '-u', 'origin', 'feature');
        // A commit on main that conflicts with the feature branch, for the rebase methods.
        const other = join(folder, 'other');
        execFileSync('git', ['clone', '-q', origin, other]);
        writeFileSync(join(other, 'a.txt'), 'main\n');
        git(other, 'commit', '-q', '-am', 'main change');
        git(other, 'push', '-q', 'origin', 'main');
        git(repo, 'fetch', '-q');
        writeFileSync(join(repo, 'new.txt'), 'new\n');

        const service = new GitChangesService(async file => rmSync(file, { recursive: true, force: true }));
        const head = git(repo, 'rev-parse', 'HEAD').trim();
        const base = git(repo, 'rev-parse', 'origin/main').trim();
        const results: Record<string, unknown> = {};
        // The keys make the list complete: a new method of the service gives a type error here. The calls run in order.
        const changeCalls: { [K in keyof HostChanges]: () => Promise<unknown> } = {
            fetch: () => service.fetch(repo, 0),
            status: () => service.status(repo),
            stage: () => service.stage(repo, ['new.txt']),
            unstage: () => service.unstage(repo, ['new.txt']),
            contents: () => service.contents(repo, 'new.txt', 'unstaged'),
            branchDiff: () => service.branchDiff(repo),
            branchContents: () => service.branchContents(repo, 'a.txt', base),
            blame: () => service.blame(repo, 'a.txt'),
            fileHistory: () => service.fileHistory(repo, 'a.txt', 10),
            commitFileContents: () => service.commitFileContents(repo, head, 'a.txt'),
            lastMessage: () => service.lastMessage(repo),
            log: () => service.log(repo, 'all', 10),
            commitDraftInput: () => service.commitDraftInput(repo, true),
            pullRequestDraftInput: () => service.pullRequestDraftInput(repo),
            pullRequestTemplate: () => service.pullRequestTemplate(repo),
            worktreeFiles: () => service.worktreeFiles(repo, [{ path: repo, branch: 'feature' } as never]),
            defaultBranch: () => service.defaultBranch(repo),
            repoCommand: () => service.repoCommand(repo, ['remote', 'get-url', 'origin']),
            discard: () => service.discard(repo, ['new.txt']),
            commit: () => service.commit(repo, 'empty', true),
            pull: () => service.pull(repo).catch(error => ({ error: String(error) })),
            rebaseCheck: () => service.rebaseCheck(repo, 'main'),
            rebase: () => service.rebase(repo, 'main'),
            rebaseState: () => service.rebaseState(repo),
            rebaseConflictInput: () => service.rebaseConflictInput(repo),
            conflictContents: () => service.conflictContents(repo, 'a.txt'),
            resetConflict: () => service.resetConflict(repo, 'a.txt'),
            rebaseContinue: () => service.rebaseContinue(repo).catch(error => ({ error: String(error) })),
            takeConflictSide: () => service.takeConflictSide(repo, 'a.txt', 'incoming'),
            rebaseAbort: () => service.rebaseAbort(repo),
            rebaseSkip: async () => {
                await service.rebase(repo, 'main');
                return service.rebaseSkip(repo);
            },
            pushWithLease: () => service.pushWithLease(repo),
            push: () => service.push(repo)
        };
        for (const [name, call] of Object.entries(changeCalls)) results[`git/${name}`] = await call();

        writeFileSync(join(repo, 'b.txt'), 'b\n');
        const created = await checkpointApi.create(repo, { session: 's1', kind: 'prompt', prompt: 'hi' });
        writeFileSync(join(repo, 'b.txt'), 'changed\n');
        const checkpointCalls: { [K in keyof HostCheckpoints]: () => Promise<unknown> } = {
            create: async () => created,
            list: () => checkpointApi.list(repo),
            preview: () => checkpointApi.preview(repo, created?.ref ?? ''),
            rewind: () => checkpointApi.rewind(repo, created?.ref ?? '', { reset: false }),
            removeWorktree: () => checkpointApi.removeWorktree(repo, join(folder, 'gone')),
            prune: () => checkpointApi.prune(repo)
        };
        for (const [name, call] of Object.entries(checkpointCalls)) results[`checkpoints/${name}`] = await call();

        expect(results['checkpoints/create']).toMatchObject({ ref: expect.stringContaining('refs/shipwarden/checkpoints/') });
        expect(results['git/rebase']).toMatchObject({ status: 'conflict' });
        for (const [name, result] of Object.entries(results)) {
            // JSON-RPC sends no value for a method without a result. The runtime sends `{}`, and the app gives undefined.
            if (result === undefined) continue;
            expect(JSON.parse(JSON.stringify(result)), name).toEqual(result);
        }
    });
});

/** A fake `ssh host swr connect`: a bridge to a daemon in this process, with streams in place of `ssh`. */
class FakeLink {
    readonly servers: PtyHostServer[] = [];
    readonly channels: { channel: HostChannel; frozen: { value: boolean } }[] = [];
    readonly runs: { command: string; input?: string | Buffer }[] = [];
    home = '';
    failOpens = 0;
    /** The build of the daemon that `open` connects to. A test changes it to make a daemon of an older build. */
    build = BUILD;
    /** The idle time of a new daemon. */
    idleMs = 60_000;
    /** The difference of the clock in the `hello` answer of a new daemon, as the clock of a host that is wrong. */
    clockSkewMs = 0;
    /** The reasons of the daemons that stopped. */
    readonly stops: string[] = [];

    get socketPath(): string {
        return runtimeSocketPath(this.home, process.getuid?.() ?? 0, this.build);
    }

    setup(): void {
        this.home = realpathSync(mkdtempSync(join(tmpdir(), 'sw-ssh-home-')));
        const paths = runtimePaths(this.home);
        mkdirSync(paths.root, { recursive: true, mode: 0o700 });
        writeFileSync(paths.token, TOKEN, { mode: 0o600 });
        this.build = BUILD;
        this.idleMs = 60_000;
    }

    cleanup(): void {
        this.channels.splice(0).forEach(item => item.channel.close());
        this.runs.splice(0);
        this.failOpens = 0;
        this.stops.splice(0);
        this.servers.splice(0).forEach(server => server.stop());
        rmSync(this.home, { recursive: true, force: true });
        rmSync(posix.dirname(this.socketPath), { recursive: true, force: true });
    }

    transport(): HostTransport {
        return {
            open: async () => {
                if (this.failOpens > 0) {
                    this.failOpens -= 1;
                    throw new Error('ssh: connect to host test port 22: Connection refused');
                }
                return this.open(this.socketPath, this.build);
            },
            openBuild: async (buildId, socketPath) => this.open(socketPath, buildId),
            token: async () => TOKEN,
            // Runs the command with the local shell, as the login shell of the host does.
            run: async (command, options) => {
                this.runs.push({ command, ...(options?.input !== undefined ? { input: options.input } : {}) });
                try {
                    const stdout = execFileSync('/bin/sh', ['-c', command], { input: options?.input ?? '', encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
                    return { code: 0, stdout, stderr: '' };
                } catch (error) {
                    return { code: (error as { status?: number }).status ?? 1, stdout: '', stderr: String((error as { stderr?: unknown }).stderr ?? '') };
                }
            }
        };
    }

    /** The last channel. */
    get channel(): HostChannel {
        const last = this.channels.at(-1);
        if (!last) throw new Error('No channel is open.');
        return last.channel;
    }

    /** Stops the bytes from the daemon on the last channel, as a link that hangs. */
    freeze(): void {
        const last = this.channels.at(-1);
        if (last) last.frozen.value = true;
    }

    private open(socketPath: string, buildId: string): HostChannel {
        const input = new PassThrough();
        const fromBridge = new PassThrough();
        const output = new PassThrough();
        const frozen = { value: false };
        fromBridge.on('data', chunk => {
            if (!frozen.value) output.write(chunk);
        });
        let close: (reason: string) => void = () => undefined;
        const closed = new Promise<string>(resolve => {
            close = resolve;
        });
        void runBridge({
            socketPath,
            input,
            output: fromBridge,
            timeoutMs: 5000,
            startDaemon: async () => {
                const server = await startRuntimeDaemon({
                    socketPath,
                    buildId,
                    home: this.home,
                    loginEnv: async () => ({}),
                    loginPath: async () => process.env.PATH,
                    idleMs: this.idleMs,
                    startupGraceMs: this.idleMs,
                    now: () => Date.now() + this.clockSkewMs,
                    onIdle: reason => {
                        this.stops.push(`${buildId}: ${reason}`);
                        server.stop();
                    }
                });
                this.servers.push(server);
            }
        }).finally(() => close('The bridge ended.'));
        const channel: HostChannel = {
            input,
            output,
            closed,
            close: () => {
                // As a killed `ssh`: both streams end.
                input.end();
                output.end();
                close('ssh was killed.');
            }
        };
        this.channels.push({ channel, frozen });
        return channel;
    }
}

interface Recorded {
    data: Record<string, string>;
    exits: [string, number][];
    states: [string, AgentUpdate][];
    replays: [string, TerminalReplay][];
    hostStates: HostConnectionState[];
    sessionLists: string[][];
    /** The data chunks and the replays in the order of the events, with their sequence numbers. */
    order: ['data' | 'replay', string, number][];
    filesChanged: FilesChangedEvent[];
}

function recorder(): { events: TerminalEvents; recorded: Recorded } {
    const recorded: Recorded = { data: {}, exits: [], states: [], replays: [], hostStates: [], sessionLists: [], order: [], filesChanged: [] };
    return {
        recorded,
        events: {
            data: (id, data, seq) => {
                recorded.data[id] = (recorded.data[id] ?? '') + data;
                recorded.order.push(['data', id, seq]);
            },
            exit: (id, code) => recorded.exits.push([id, code]),
            agentState: (id, update) => recorded.states.push([id, update])
        }
    };
}

/**
 * A language server for the tests. It records the notifications, sends diagnostics for each "didOpen", and gives the record
 * and the text of the last document as the answer of "test/log".
 */
const FAKE_LANGUAGE_SERVER = `
let buffer = Buffer.alloc(0);
const log = [];
let last = {};
const send = message => {
    const text = JSON.stringify({ jsonrpc: '2.0', ...message });
    process.stdout.write('Content-Length: ' + Buffer.byteLength(text) + '\\r\\n\\r\\n' + text);
};
process.stdin.on('data', data => {
    buffer = Buffer.concat([buffer, data]);
    for (;;) {
        const end = buffer.indexOf('\\r\\n\\r\\n');
        if (end < 0) return;
        const length = Number(/Content-Length: (\\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
        if (buffer.length < end + 4 + length) return;
        const { id, method, params } = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString());
        buffer = buffer.subarray(end + 4 + length);
        if (method === 'initialize') {
            console.error('ready');
            send({ id, result: { processId: params.processId, root: params.rootUri, cwd: process.cwd() } });
        } else if (method === 'test/pid') send({ id, result: { pid: process.pid } });
        else if (method === 'test/log') send({ id, result: { log, text: last.text, uri: last.uri } });
        else if (params && params.textDocument) {
            log.push([method, params.textDocument.uri, params.textDocument.text ? params.textDocument.text.length : null]);
            if (method === 'textDocument/didOpen') {
                last = params.textDocument;
                send({ method: 'textDocument/publishDiagnostics', params: { uri: last.uri, diagnostics: [] } });
            }
        }
    }
});
`;

const FAST: Partial<HostTiming> = {
    retryDelaysMs: [200, 200, 200],
    steadyRetryMs: 60_000,
    pingIntervalMs: 60_000,
    pingTimeoutMs: 200,
    attachTimeoutMs: 3000,
    listTimeoutMs: 200
};

function fakeLocal(): LocalWorkspaceHost {
    const terminals = { list: async () => [], isConnected: () => true } as unknown as HostTerminals;
    return new LocalWorkspaceHost({
        terminals,
        worktrees: {} as HostWorktrees,
        changes: {} as HostChanges,
        checkpoints: {} as HostCheckpoints,
        files: {} as HostFiles,
        lsp: {} as LspTransport
    });
}

describe('SshWorkspaceHost', () => {
    const link = new FakeLink();
    const hosts: SshWorkspaceHost[] = [];

    afterEach(() => {
        hosts.splice(0).forEach(host => host.dispose());
        link.cleanup();
    });

    /** `reuse` keeps the home and the daemon of the last host, as an app restart does. */
    function makeHost(
        timing: Partial<HostTiming> = FAST,
        router?: TerminalRouter,
        reuse = false,
        carryOver?: HostCarryOver,
        agentKey?: string,
        mcp?: SshWorkspaceHostOptions['mcp'],
        appId?: string,
        cli?: SshWorkspaceHostOptions['cli'],
        background = false
    ) {
        if (!reuse) link.setup();
        const { events, recorded } = recorder();
        const transport = link.transport();
        const host = new SshWorkspaceHost({
            id: 'h1',
            name: 'devbox',
            transport,
            events,
            timing,
            ...(agentKey ? { agentKey } : {}),
            ...(mcp ? { mcp } : {}),
            ...(appId ? { appId } : {}),
            ...(cli ? { cli } : {}),
            ...(background ? { background } : {}),
            ...(router ? { router } : {}),
            ...(carryOver ? { carryOver } : {}),
            replay: (id, replay) => {
                recorded.replays.push([id, replay]);
                recorded.order.push(['replay', id, replay.seq]);
            },
            onState: state => recorded.hostStates.push(state),
            onSessions: sessions => recorded.sessionLists.push(sessions.map(session => session.id)),
            onFilesChanged: event => recorded.filesChanged.push(event)
        });
        hosts.push(host);
        return { host, recorded, transport };
    }

    it('runs the git changes and the checkpoints on the host, with the sw-ssh paths of the app', async () => {
        const { host } = makeHost();
        const repo = join(link.home, 'repo');
        mkdirSync(repo);
        execFileSync('git', ['init', '-q', '-b', 'main', repo]);
        // The commit of the service uses the identity of the repository. A CI machine has no global identity.
        git(repo, 'config', 'user.name', 't');
        git(repo, 'config', 'user.email', 't@t');
        writeFileSync(join(repo, 'a.txt'), 'one\n');
        await host.start();
        const uri = `sw-ssh://h1${repo}`;

        expect((await host.changes.status(uri)).unstaged).toEqual([{ path: 'a.txt', kind: 'untracked' }]);
        await host.changes.stage(uri, ['a.txt']);
        expect(await host.changes.commit(uri, 'first')).toMatchObject({ summary: 'first' });
        expect(await host.changes.lastMessage(uri)).toBe('first');
        // The code host services read the branch and the remote on the host.
        git(repo, 'remote', 'add', 'origin', 'git@github.com:acme/api.git');
        expect(await host.changes.repoCommand(uri, ['remote', 'get-url', 'origin'])).toBe('git@github.com:acme/api.git');
        expect(await host.changes.repoCommand(uri, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');
        await expect(host.changes.repoCommand(uri, ['remote', 'remove', 'origin'])).rejects.toThrow('ShipWarden does not run this git command');

        writeFileSync(join(repo, 'a.txt'), 'two\n');
        const created = await host.checkpoints.create(uri, { session: 's1', kind: 'prompt' });
        expect(created?.ref).toContain('refs/shipwarden/checkpoints/');
        // Nothing changed after the last checkpoint: the method gives undefined, not null.
        expect(await host.checkpoints.create(uri, { session: 's1', kind: 'prompt' })).toBeUndefined();
        writeFileSync(join(repo, 'a.txt'), 'three\n');
        const [listed] = await host.checkpoints.list(uri);
        expect(listed).toMatchObject({ ref: created?.ref, worktree: uri });
        const rewind = await host.checkpoints.rewind(uri, created?.ref ?? '', { reset: false });
        expect(rewind).toMatchObject({ restored: 1, checkpoint: { worktree: uri } });
        expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('two\n');

        // Two linked worktrees with a change each. The app gives the worktrees with sw-ssh paths.
        for (const name of ['wt1', 'wt2']) {
            git(repo, 'worktree', 'add', '-q', '-b', name, join(link.home, name));
            writeFileSync(join(link.home, name, `${name}.txt`), name);
        }
        const worktrees = (await host.worktrees.list(repo)).map(worktree => ({ ...worktree, path: `sw-ssh://h1${worktree.path}` }));
        const files = await host.changes.worktreeFiles(uri, worktrees);
        expect(files).toEqual([
            { path: `sw-ssh://h1${join(link.home, 'wt1')}`, branch: 'wt1', files: ['wt1.txt'] },
            { path: `sw-ssh://h1${join(link.home, 'wt2')}`, branch: 'wt2', files: ['wt2.txt'] }
        ]);
        // A path of another host never goes to this host.
        await expect(host.changes.status('sw-ssh://other/home/me')).rejects.toThrow('is not on the host "devbox"');
        // All results came on the main channel.
        expect(link.runs.filter(run => run.command.includes('/bulk/'))).toEqual([]);
    });

    /** Uploads a small language server in place of basedpyright, as `ServerInstaller` does. Returns the start options of a server. */
    async function installFakeServer(host: SshWorkspaceHost) {
        const staging = join(link.home, 'staging');
        mkdirSync(join(staging, 'package'), { recursive: true });
        writeFileSync(join(staging, 'package', 'langserver.index.js'), FAKE_LANGUAGE_SERVER);
        const archive = await packServer(staging, 'basedpyright');
        await host.serverInstallTarget().upload(archive);
        const root = join(link.home, 'my app');
        mkdirSync(root);
        const uri = `sw-ssh://h1${root}`;
        const command = await host.lsp.resolve('python', uri);
        if (!command) throw new Error('The host did not find the language server.');
        const stderr: string[] = [];
        return { archive, root, uri, stderr, start: { root: uri, languageId: 'python', command, onStderr: (text: string) => void stderr.push(text) } };
    }

    it('installs a language server on the host, runs it there, and maps the URIs of its messages', async () => {
        const { host } = makeHost();
        expect(() => host.serverInstallTarget()).toThrow('Try again when it is connected');
        await host.start();
        const { archive, root, stderr, start } = await installFakeServer(host);
        const servers = join(link.home, '.shipwarden', 'host', 'language-servers');
        expect(start.command.args).toEqual([join(servers, 'basedpyright', 'package', 'langserver.index.js'), '--stdio']);
        // A damaged archive does not replace the server.
        await expect(host.serverInstallTarget().upload({ ...archive, sha256: '0'.repeat(64) })).rejects.toThrow('SHA-256');
        expect(readdirSync(servers)).toEqual(['basedpyright']);

        const server = await host.lsp.start(start);
        const { connection } = server;
        const diagnostics: unknown[] = [];
        connection.onNotification('textDocument/publishDiagnostics', params => void diagnostics.push(params));
        connection.listen();
        // The process ID of the Mac does not exist on the host, so the server gets the ID of the daemon.
        expect(await connection.sendRequest('initialize', { processId: 1, rootUri: `file://${root}` })).toEqual({
            processId: process.pid,
            root: `file://${root}`,
            cwd: root
        });
        await until(() => stderr.join('').includes('ready'));

        // A message larger than the limit of the main channel, and small messages after it. They stay in order.
        const uri = `sw-ssh:/h1${root.replace(' ', '%20')}/a.py`;
        const text = 'file:///x '.repeat(40_000);
        void connection.sendNotification('textDocument/didOpen', { textDocument: { uri, text } });
        void connection.sendNotification('textDocument/didChange', { textDocument: { uri }, contentChanges: [{ text: 'b' }] });
        const answer = await connection.sendRequest<{ log: unknown[]; text: string; uri: string }>('test/log', {});
        expect(answer.log).toEqual([
            ['textDocument/didOpen', `file://${root.replace(' ', '%20')}/a.py`, text.length],
            ['textDocument/didChange', `file://${root.replace(' ', '%20')}/a.py`, null]
        ]);
        // The answer is large too. The text in it does not change.
        expect(answer.text).toBe(text);
        expect(answer.uri).toBe(uri);
        expect(diagnostics).toEqual([{ uri, diagnostics: [] }]);
        expect(link.runs.filter(run => run.command.includes('/bulk/'))).toHaveLength(2);
        expect(readdirSync(join(link.home, '.shipwarden', 'host', 'bulk'))).toEqual([]);

        server.stop();
        expect(await server.exit).toEqual({ code: null, signal: 'SIGTERM' });
        expect(() => connection.sendRequest('test/log', {})).toThrow('Connection is closed');
    });

    it('refuses a language without a server, a root that is not a folder, and a path of another host', async () => {
        const { host } = makeHost();
        await host.start();
        await expect(host.lsp.resolve('cobol', link.home)).rejects.toThrow('no language server for "cobol"');
        await expect(host.lsp.resolve('python', join(link.home, 'none'))).rejects.toThrow('is not a folder on the host');
        await expect(host.lsp.resolve('python', 'sw-ssh://other/home')).rejects.toThrow('is not on the host "devbox"');
    });

    it('stops the language servers when the link drops, and tells the app that they are lost', async () => {
        const { host } = makeHost();
        await host.start();
        const { start } = await installFakeServer(host);
        const server = await host.lsp.start(start);
        server.connection.listen();
        const { pid } = await server.connection.sendRequest<{ pid: number }>('test/pid', {});
        const alive = () => {
            try {
                return process.kill(pid, 0);
            } catch {
                return false;
            }
        };
        expect(alive()).toBe(true);
        link.channel.close();
        expect(await server.exit).toEqual({ code: null, signal: null, lost: 'ssh was killed.' });
        await until(() => !alive());
        // The host starts a new server after the reconnect.
        await until(() => host.state === 'connected');
        const next = await host.lsp.start(start);
        next.connection.listen();
        expect((await next.connection.sendRequest<{ pid: number }>('test/pid', {})).pid).not.toBe(pid);
        next.stop();
        await next.exit;
    });

    it('answers the relay requests of the agents on the host while it is connected', async () => {
        const { host } = makeHost();
        await host.start();
        const relayPath = relaySocketPath(link.socketPath, BUILD);
        const call = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'report_result' } };
        expect(await relay(relayPath, { relay: 'mcp', token: 't', message: call })).toEqual({
            ok: true,
            result: { jsonrpc: '2.0', id: 3, error: { code: -32601, message: 'The ShipWarden MCP tools are not available on the host "devbox".' } }
        });
        // A notification gets no JSON-RPC answer.
        expect(await relay(relayPath, { relay: 'mcp', token: 't', message: { jsonrpc: '2.0', method: 'notifications/initialized' } })).toEqual({
            ok: true,
            result: null
        });
        const { token } = JSON.parse(readFileSync(join(link.home, '.shipwarden', 'cli.json'), 'utf8')) as { token: string };
        expect(await relay(relayPath, { protocol: 1, token, command: 'agent.list', args: {}, cwd: '/home/dev' })).toEqual({
            ok: false,
            error: { code: 'failed', message: 'The shipwarden command is not available on the host "devbox".' }
        });

        // After the app disconnects, the daemon answers for the missing app.
        host.stop();
        await until(() => host.state === 'offline');
        let answer: unknown;
        for (let tries = 0; tries < 50; tries++) {
            answer = await relay(relayPath, { relay: 'mcp', token: 't', message: call });
            if (!(answer as { ok: boolean }).ok) break;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(answer).toEqual({ ok: false, error: { code: 'noWindow', message: RELAY_NOT_CONNECTED } });
    });

    it('runs a shipwarden command of the host with the CLI handler of the app, in the sw-ssh worktree of its folder', async () => {
        const worktree: McpWorktree = { path: 'sw-ssh://h1/home/dev/repo', name: 'repo', repo: 'sw-ssh://h1/home/dev/repo', isMain: true, agents: [] };
        const service = {
            version: '9.9.9',
            pid: 42,
            worktrees: async () => [worktree],
            mcpServer: async () => null,
            hosts: async () => [{ id: 'h1', name: 'devbox', alias: 'devbox', state: 'connected', appTools: true }]
        } as unknown as OpsService;
        const contexts: OpContext[] = [];
        const ops = new OpsRunner(service, OP_HANDLERS);
        const cli = new CliHost({
            socketPath: join(link.home, 'unused.sock'),
            configPath: join(link.home, 'unused.json'),
            version: '9.9.9',
            pid: 42,
            handler: new CliActions({
                run: (name, input, context) => {
                    contexts.push(context);
                    // A long command, as "agent wait". It ends when its signal aborts.
                    if (name === 'agent.wait') return new Promise(resolve => context.signal?.addEventListener('abort', () => resolve({}), { once: true }));
                    return ops.run(name, input, context);
                }
            })
        });
        const { host } = makeHost(FAST, undefined, false, undefined, undefined, undefined, undefined, (request, origin, signal) =>
            cli.relay(request, origin, signal)
        );
        await host.start();

        // The CLI code reads the config file of the runtime without change.
        const config = await readConfig(join(link.home, '.shipwarden', 'cli.json'));
        const status = await sendRequest(config, 'status', {}, '/home/dev/repo/src/');
        expect(status).toMatchObject({ ok: true, result: { worktree: 'sw-ssh://h1/home/dev/repo', version: '9.9.9' } });
        expect(contexts[0]).toMatchObject({ source: 'cli', cwd: 'sw-ssh://h1/home/dev/repo/src/', host: { id: 'h1', name: 'devbox' } });
        // A folder outside the worktrees is not a worktree. A relative cwd becomes empty.
        expect(await sendRequest(config, 'status', {}, '/home/dev')).toMatchObject({ ok: true, result: { worktree: null } });
        expect(await sendRequest(config, 'status', {}, 'repo')).toMatchObject({ ok: true, result: { worktree: null } });
        expect(contexts[2].cwd).toBe('');
        // A wrong token does not reach the app.
        expect(await sendRequest({ ...config, token: 'x' }, 'status', {}, '/home/dev/repo')).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
        expect(contexts).toHaveLength(3);
        // When the link drops, the command stops, and the CLI gets the error of a missing app.
        const waiting = sendRequest(config, 'agent.wait', {}, '/home/dev/repo');
        await until(() => contexts.length === 4);
        host.stop();
        expect(await waiting).toEqual({ ok: false, error: { code: 'noWindow', message: RELAY_NOT_CONNECTED } });
        await until(() => contexts[3].signal?.aborted === true);
    });

    it('gives a relayed CLI request the sw-ssh path of its folder, and an empty cwd for a path that is not absolute', () => {
        expect(relayedCliRequest({ command: 'status', cwd: '/home/dev/repo/../repo/src/' }, 'h1')).toEqual({
            command: 'status',
            cwd: 'sw-ssh://h1/home/dev/repo/src/'
        });
        expect(relayedCliRequest({ command: 'status', cwd: 'sw-ssh://other/home' }, 'h1')).toEqual({ command: 'status', cwd: '' });
        expect(relayedCliRequest({ command: 'status' }, 'h1')).toEqual({ command: 'status', cwd: '' });
        expect(relayedCliRequest('x', 'h1')).toBe('x');
    });

    it('calls get_task through swr mcp, and fails a call that waits for an approval when the link drops', async () => {
        const worktree = 'sw-ssh://h1/home/dev/repo';
        const mcpToken = 'm'.repeat(43);
        let approval: AbortSignal | undefined;
        const service = {
            linkedTask: async (path: string) =>
                path === worktree
                    ? {
                          connectionId: 'clickup',
                          link: { connectionId: 'clickup', pluginId: 'clickup', taskId: 't1', key: 'ENG-1', title: 'Fix the login' },
                          capabilities: { update: true, statuses: true, comments: false }
                      }
                    : undefined,
            taskRequest: async (_connection: string, method: string) => {
                if (method === 'tasks/get') return { id: 't1', key: 'ENG-1', title: 'Fix the login', status: { id: 's1', name: 'To do', category: 'todo' } };
                if (method === 'tasks/statuses') return [{ id: 's2', name: 'Done', category: 'done' }];
                throw new Error(`Unexpected ${method}`);
            },
            taskChanged: vi.fn(),
            // The approval waits on the Mac until the signal aborts.
            approve: (_worktree: string, _tool: string, _summary: string, signal: AbortSignal) =>
                new Promise<void>((_resolve, reject) => {
                    approval = signal;
                    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
                })
        } as unknown as McpToolService;
        const server = new McpHttpServer({
            identify: async token => (token === mcpToken ? { worktree } : undefined),
            tools: new McpTools(service),
            info: { name: 'shipwarden', title: 'ShipWarden', version: '1.0.0' }
        });
        const { host } = makeHost(FAST, undefined, false, undefined, undefined, (token, message, signal) => server.handleRelayed('h1', token, message, signal));
        await host.start();

        // The runtime writes the config file of the session with mode 0600 and the full path of swr.
        const written = await host.writeMcpConfig('claude', mcpToken);
        expect(written.command).toMatch(/\/bin\/swr$/);
        expect(written.configFile).toBeDefined();
        const configFile = written.configFile as string;
        expect(posix.dirname(configFile)).toBe(runtimePaths(link.home).mcp);
        expect(statSync(configFile).mode & 0o777).toBe(0o600);
        expect(JSON.parse(readFileSync(configFile, 'utf8'))).toEqual(mcpStdioConfig(written.command, mcpToken));
        expect(await host.writeMcpConfig('codex', mcpToken)).toEqual({ command: written.command });

        const input = new PassThrough();
        const output = new PassThrough();
        const answers: { id: unknown; result?: { structuredContent?: unknown; content?: { text: string }[] }; error?: { message: string } }[] = [];
        let rest = '';
        output.setEncoding('utf8');
        output.on('data', (chunk: string) => {
            rest += chunk;
            const lines = rest.split('\n');
            rest = lines.pop() ?? '';
            lines.forEach(line => answers.push(JSON.parse(line)));
        });
        const shim = runMcpShim({ input, output, socketPath: relaySocketPath(link.socketPath, BUILD), token: mcpToken });
        const send = (message: unknown) => input.write(`${JSON.stringify(message)}\n`);
        send({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }
        });
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_task', arguments: {} } });
        await until(() => answers.length >= 2);
        expect(answers.find(answer => answer.id === 1)?.result).toMatchObject({ serverInfo: { name: 'shipwarden' } });
        const task = answers.find(answer => answer.id === 2);
        expect(task?.result?.content?.[0].text).toContain('Fix the login');

        // A write tool waits for the approval on the Mac. The link drops, so the call fails and the approval stops.
        send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'set_task_status', arguments: { status: 'Done' } } });
        await until(() => approval !== undefined);
        host.stop();
        await until(() => answers.some(answer => answer.id === 3));
        expect(answers.find(answer => answer.id === 3)?.error?.message).toBe(RELAY_NOT_CONNECTED);
        await until(() => approval?.aborted === true);
        expect(service.taskChanged).not.toHaveBeenCalled();
        input.end();
        await shim;
    });

    it('reads a large result on a second ssh command, and removes its bulk file', async () => {
        const { host } = makeHost();
        const repo = join(link.home, 'repo');
        mkdirSync(repo);
        execFileSync('git', ['init', '-q', '-b', 'main', repo]);
        const big = `${'0123456789abcdé\n'.repeat(40_000)}`;
        writeFileSync(join(repo, 'big.txt'), big);
        await host.start();

        const contents = await host.changes.contents(`sw-ssh://h1${repo}`, 'big.txt', 'unstaged');
        expect(contents.modified).toBe(big);
        const reads = link.runs.filter(run => run.command.includes('/bulk/'));
        expect(reads.length).toBe(1);
        expect(reads[0].command).toMatch(/cat .*\/\.shipwarden\/host\/bulk\/[0-9a-f]{32}\.json/);
        expect(readdirSync(runtimePaths(link.home).bulk)).toEqual([]);
    });

    it('runs the files of a worktree on the host, reads a large file on a second ssh command, and watches the worktree', async () => {
        const { host, recorded } = makeHost({ ...FAST, retryDelaysMs: [300, 200] });
        const repo = join(link.home, 'repo');
        mkdirSync(join(repo, 'src'), { recursive: true });
        execFileSync('git', ['init', '-q', '-b', 'main', repo]);
        writeFileSync(join(repo, 'src', 'a.ts'), 'export const needle = 1;\n');
        const big = 'x'.repeat(400_000);
        writeFileSync(join(repo, 'big.txt'), big);
        await host.start();
        const uri = `sw-ssh://h1${repo}`;

        expect((await host.files.listDirectory(uri, '')).map(entry => entry.path)).toEqual(['src', 'big.txt']);
        expect(await host.files.readFile(uri, 'src/a.ts')).toBe('export const needle = 1;\n');
        await host.files.writeFile(uri, 'src/b.ts', 'two\n');
        expect(readFileSync(join(repo, 'src', 'b.ts'), 'utf8')).toBe('two\n');
        // A save fails when the file on the host is not the file that the editor read.
        expect(await host.files.saveFile(uri, 'src/b.ts', 'three\n', textHash('old\n'))).toEqual({ status: 'conflict', hash: textHash('two\n') });
        expect(await host.files.saveFile(uri, 'src/b.ts', 'two!\n', textHash('two\n'))).toEqual({ status: 'saved', hash: textHash('two!\n') });
        expect((await host.files.searchContents(uri, 'NEEDLE')).matches).toEqual([{ path: 'src/a.ts', line: 1, text: 'export const needle = 1;' }]);
        expect((await host.files.readRange(uri, 'src/b.ts', 1, 2)).toString('utf8')).toBe('wo');
        expect(await host.files.info(uri, 'big.txt')).toEqual({ size: 400_000, kind: 'text' });
        await expect(host.files.readFile(uri, '../.shipwarden/host/token')).rejects.toThrow('outside the worktree');

        // The contents of the big file come on a second ssh command, not on the main channel.
        expect(await host.files.readFile(uri, 'big.txt')).toBe(big);
        expect(link.runs.filter(run => run.command.includes('/bulk/')).length).toBe(1);
        expect(readdirSync(runtimePaths(link.home).bulk)).toEqual([]);

        // A large save goes to the host on a second ssh command too, and the runtime removes the bulk file.
        const saved = 'é'.repeat(200_000);
        await host.files.writeFile(uri, 'saved.txt', saved);
        expect(readFileSync(join(repo, 'saved.txt'), 'utf8')).toBe(saved);
        expect(link.runs.filter(run => run.command.includes('/bulk/') && run.input !== undefined).length).toBe(1);
        expect(readdirSync(runtimePaths(link.home).bulk)).toEqual([]);
        await expect(host.files.writeFile(uri, '../evil.txt', saved)).rejects.toThrow('outside the worktree');

        // A change gives an event with the sw-ssh root. After a reconnect, the host watches the root again and tells the
        // page to read the root again.
        await host.files.watch(uri);
        // A change before the end of the first walk gives no event, so the page reads all its files again.
        expect(recorded.filesChanged).toContainEqual({ root: uri, directories: [''], full: true });
        recorded.filesChanged.splice(0);
        await writeUntil(join(repo, 'src', 'c.ts'), () => recorded.filesChanged.some(event => event.root === uri && event.directories.includes('src')));
        link.channel.close();
        await until(() => host.state === 'reconnecting');
        await until(() => host.state === 'connected');
        await until(() => recorded.filesChanged.some(event => event.root === uri && event.full === true && event.warning === ''));
        recorded.filesChanged.splice(0);
        await writeUntil(join(repo, 'src', 'd.ts'), () => recorded.filesChanged.some(event => event.directories.includes('src')));

        // The last unwatch stops the watch on the host.
        await host.files.unwatch(uri);
        await new Promise(resolve => setTimeout(resolve, 300));
        recorded.filesChanged.splice(0);
        writeFileSync(join(repo, 'src', 'e.ts'), 'e\n');
        await new Promise(resolve => setTimeout(resolve, 500));
        expect(recorded.filesChanged).toEqual([]);
        await expect(host.files.watch(`sw-ssh://h1${join(link.home, 'missing')}`)).rejects.toThrow('is not a folder');
    }, 20_000);

    it('keeps the file watches when a new host replaces the host', async () => {
        const first = makeHost();
        const repo = join(link.home, 'repo');
        mkdirSync(repo);
        await first.host.start();
        await first.host.files.watch(`sw-ssh://h1${repo}`);
        const carryOver = first.host.handOff();
        first.host.dispose();
        const { host, recorded } = makeHost(FAST, undefined, true, carryOver);
        await host.start();
        // The first connect of the new host watches the root again and sends a change of the root.
        await until(() => recorded.filesChanged.some(event => event.root === `sw-ssh://h1${repo}` && event.directories.includes('')));
        recorded.filesChanged.splice(0);
        await writeUntil(join(repo, 'a.txt'), () => recorded.filesChanged.some(event => event.directories.includes('')));
    });

    it('sends the warning of a watch again to a second watch of the root', async () => {
        const { host, recorded } = makeHost();
        const repo = join(link.home, 'repo');
        mkdirSync(repo);
        await host.start();
        const root = `sw-ssh://h1${repo}`;
        await host.files.watch(root);
        // The runtime sends the warning one time, for example at the inotify limit.
        (host as unknown as { filesChanged(params: unknown): void }).filesChanged({ root: repo, directories: [], warning: 'No more watches.' });
        recorded.filesChanged.splice(0);
        await host.files.watch(root);
        expect(recorded.filesChanged).toEqual([{ root, directories: [], warning: 'No more watches.' }]);
    });

    it('refuses the git changes while the host is not connected', async () => {
        const { host } = makeHost();
        await expect(host.changes.status('sw-ssh://h1/home/me/app')).rejects.toThrow('The host "devbox" is offline');
    });

    it('gives a session the SSH agent link only when its host entry forwards the agent', async () => {
        const command = 'echo "agent=[$SSH_AUTH_SOCK]"';
        const forwarding = makeHost(FAST, undefined, false, undefined, 'install-a:h1');
        await forwarding.host.start();
        const withAgent = await forwarding.host.terminals.create({ cwd: link.home, title: 'a', cols: 80, rows: 24, command }, SHELL_ENV);
        await until(() => /agent=\[[^\]]*\]/.test(forwarding.recorded.data[withAgent.id] ?? ''));
        expect(forwarding.recorded.data[withAgent.id]).toMatch(/agent=\[\/\S+\/ssh-agent-[0-9a-f]{12}\.sock\]/);
        forwarding.host.dispose();

        const plain = makeHost(FAST, undefined, true);
        await plain.host.start();
        const noAgent = await plain.host.terminals.create({ cwd: link.home, title: 'b', cols: 80, rows: 24, command }, SHELL_ENV);
        await until(() => (plain.recorded.data[noAgent.id] ?? '').includes('agent=[]'));
    });

    it('connects, runs a terminal, and runs the worktree methods on the host', async () => {
        const router = new TerminalRouter(fakeLocal());
        const { host, recorded } = makeHost(FAST, router);
        await host.start();
        expect(host.state).toBe('connected');
        expect(recorded.hostStates).toEqual(['connecting', 'connected']);
        expect(host.hello?.home).toBe(link.home);

        const session = await host.terminals.create({ cwd: link.home, title: 'echo', cols: 80, rows: 24, command: 'echo hello-remote' }, SHELL_ENV);
        await until(() => (recorded.data[session.id] ?? '').includes('hello-remote'));
        expect(router.hostOf(session.id)).toBe(host);
        // The kept state comes without a request.
        expect(host.knownSession(session.id)).toMatchObject({ id: session.id, exited: false });
        expect(host.knownSession('other')).toBeUndefined();
        expect(router.hostOf('other')).not.toBe(host);

        const repo = join(link.home, 'repo');
        mkdirSync(repo);
        execFileSync('git', ['init', '-q', '-b', 'main', repo]);
        git(repo, 'commit', '-q', '--allow-empty', '-m', 'first');
        const worktrees = await host.worktrees.list(repo);
        expect(worktrees.map(item => realpathSync(item.path))).toEqual([repo]);
        expect((await host.worktrees.withDates(worktrees)).length).toBe(1);
    });

    it('reconnects after the ssh process ends, and sends the missed agent state and the replay one time', async () => {
        const { host, recorded } = makeHost({ ...FAST, retryDelaysMs: [800, 200] });
        await host.start();
        const hook =
            'sleep 0.3; curl -s --unix-socket "$SHIPWARDEN_HOOK_SOCKET" -H "x-shipwarden-token: $SHIPWARDEN_HOOK_TOKEN" ' +
            '-d \'{"prompt":"hi"}\' "http://host/hook/$SHIPWARDEN_SESSION_ID/UserPromptSubmit"; echo after-drop; exec sleep 30';
        const session = await host.terminals.create({ cwd: link.home, title: 'agent', cols: 80, rows: 24, command: hook }, SHELL_ENV);
        link.channel.close();
        await until(() => host.state === 'reconnecting');
        // An offline host gives its last known sessions, and refuses the worktree methods.
        expect((await host.terminals.list()).map(item => item.id)).toEqual([session.id]);
        await expect(host.worktrees.list(link.home)).rejects.toThrow('The host "devbox" is reconnecting.');

        await until(() => host.state === 'connected');
        expect(link.channels.length).toBe(2);
        expect(recorded.hostStates).toEqual(['connecting', 'connected', 'reconnecting', 'connected']);
        await until(() => recorded.replays.length > 0);
        const states = recorded.states.filter(([id]) => id === session.id);
        expect(states.map(([, update]) => update.state)).toEqual(['working']);
        expect(recorded.replays.map(([id]) => id)).toEqual([session.id]);
        expect(recorded.replays[0][1].data).toContain('after-drop');
        expect(recorded.exits).toEqual([]);

        // The session continues: input goes to the same shell.
        expect((await host.terminals.list()).find(item => item.id === session.id)?.exited).toBe(false);
    });

    it('records the sessions of the first connect in the router, and gives them to onSessions', async () => {
        const router = new TerminalRouter(fakeLocal());
        const first = makeHost(FAST, router);
        await first.host.start();
        expect(first.recorded.sessionLists).toEqual([[]]);
        const session = await first.host.terminals.create({ cwd: link.home, title: 'agent', cols: 80, rows: 24, command: 'exec sleep 30' }, SHELL_ENV);
        expect(router.hostOf(session.id)).toBe(first.host);

        // A restart of the app, or a new host after SshHosts.sync: the new host has no sessions and no list call yet.
        first.host.dispose();
        const second = makeHost(FAST, router, true);
        await second.host.start();
        expect(second.recorded.sessionLists).toEqual([[session.id]]);
        expect(router.hostOf(session.id)).toBe(second.host);
    });

    it('drops the events and the list entries of sessions on the Mac or on a different host', async () => {
        const router = new TerminalRouter(fakeLocal(), id => id === 'mac-1');
        router.record('other-1', { id: 'h2' } as SshWorkspaceHost);
        const { host, recorded } = makeHost(FAST, router);
        await host.start();
        const session = await host.terminals.create({ cwd: link.home, title: 'agent', cols: 80, rows: 24, command: 'exec sleep 30' }, SHELL_ENV);
        const internals = host as unknown as {
            hostEvents: TerminalEvents;
            whileWaiting<T>(run: () => Promise<T>): Promise<T>;
            remember(sessions: TerminalSession[]): TerminalSession[];
            sessions: Map<string, TerminalSession>;
            clockOffsetMs: number;
        };
        const events = internals.hostEvents;
        const done = { state: 'done' as const, at: 1 };
        // The app gets the time on its own clock. The estimate of the clock offset is not always 0, also on one machine.
        const received = () => ({ ...done, at: done.at - internals.clockOffsetMs });

        // A changed runtime sends events with the IDs of a session on the Mac, of a session on a different host, and of
        // an unknown session. The app gets none of them.
        for (const id of ['mac-1', 'other-1', 'unknown']) {
            events.agentState(id, done);
            events.exit(id, 0);
            events.data(id, 'x', 1);
        }
        expect(recorded.states.map(([id]) => id)).not.toContain('mac-1');
        expect(recorded.exits).toEqual([]);
        expect(Object.keys(recorded.data)).not.toContain('mac-1');
        expect(recorded.states.some(([id]) => id === 'other-1' || id === 'unknown')).toBe(false);

        // The events of a session of this host go to the app.
        events.agentState(session.id, done);
        expect(recorded.states).toContainEqual([session.id, received()]);

        // An event that comes before its session is known waits for the create, and then goes to the app.
        const late = { ...session, id: 'late-1' };
        await internals.whileWaiting(async () => {
            events.agentState('late-1', done);
            events.agentState('never-1', done);
            expect(recorded.states.some(([id]) => id === 'late-1')).toBe(false);
            internals.sessions.set('late-1', late);
        });
        expect(recorded.states).toContainEqual(['late-1', received()]);
        expect(recorded.states.some(([id]) => id === 'never-1')).toBe(false);

        // A list of the host does not take a session of the Mac or of a different host.
        const listed = internals.remember([
            { ...session, id: 'mac-1' },
            { ...session, id: 'other-1' },
            { ...session, id: 'mine-1' }
        ]);
        expect(listed.map(item => item.id)).toEqual(['mine-1']);
        expect(router.hostOf('other-1').id).toBe('h2');
        expect(host.knownSession('mac-1')).toBeUndefined();
    });

    it('ignores a listed session with a path that is not an absolute path on the host', async () => {
        const { host } = makeHost();
        await host.start();
        const session = await host.terminals.create({ cwd: link.home, title: 'agent', cols: 80, rows: 24, command: 'exec sleep 30' }, SHELL_ENV);
        const { client } = host as unknown as { client: { list(): Promise<TerminalSession[]> } };
        const base = { ...session, cwd: '/home/me/wt/fix', worktreePath: '/home/me/wt/fix', isAgent: true };
        client.list = async () => [
            { ...base, id: 'good' },
            { ...base, id: 'other-worktree', worktreePath: 'sw-ssh://B/home/me/wt/fix' },
            { ...base, id: 'other-folder', cwd: 'sw-ssh://B/home/me/wt/fix' },
            { ...base, id: 'relative', worktreePath: 'wt/fix' }
        ];
        const listed = await host.terminals.list();
        expect(listed.map(item => [item.id, item.cwd, item.worktreePath])).toEqual([['good', 'sw-ssh://h1/home/me/wt/fix', 'sw-ssh://h1/home/me/wt/fix']]);
        expect(host.knownSession('other-worktree')).toBeUndefined();
    });

    it('gives the exit of a killed session that comes after the kill', async () => {
        const { host, recorded } = makeHost();
        await host.start();
        const session = await host.terminals.create({ cwd: link.home, title: 'agent', cols: 80, rows: 24, command: 'exec sleep 30' }, SHELL_ENV);
        await host.terminals.kill(session.id);
        await until(() => recorded.exits.some(([id]) => id === session.id));
    });

    it('shows the sessions of a daemon of an older build as outdated, and sends their input to it', async () => {
        const router = new TerminalRouter(fakeLocal());
        const old = makeHost(FAST, router);
        link.build = OLD_BUILD;
        await old.host.start();
        const session = await old.host.terminals.create({ cwd: link.home, title: 'agent', cols: 80, rows: 24, command: 'exec cat' }, SHELL_ENV);
        old.host.dispose();

        // The app updates: the new host connects to the daemon of the new build.
        link.build = BUILD;
        const { host, recorded } = makeHost(FAST, router, true);
        await host.start();
        expect(recorded.sessionLists).toEqual([[session.id]]);
        const listed = (await host.terminals.list()).find(item => item.id === session.id);
        expect(listed?.hostOutdated).toBe(true);
        expect(router.hostOf(session.id)).toBe(host);

        host.terminals.write(session.id, 'to-old-daemon\n');
        await until(() => (recorded.data[session.id] ?? '').includes('to-old-daemon'));
        expect((await host.terminals.replay(session.id)).data).toContain('to-old-daemon');

        // A new session goes to the daemon of the new build.
        const fresh = await host.terminals.create({ cwd: link.home, title: 'new', cols: 80, rows: 24, command: 'exec sleep 30' }, SHELL_ENV);
        expect((await host.terminals.list()).find(item => item.id === fresh.id)?.hostOutdated).toBeUndefined();

        expect(await host.shutdownOutdated()).toBe(1);
        expect(recorded.exits).toEqual([[session.id, -1]]);
        await until(() => link.stops.some(reason => reason.startsWith(OLD_BUILD)));
        expect((await host.terminals.list()).map(item => item.id)).toEqual([fresh.id]);
    });

    it('relays an MCP message to the host entry that issued its token, also when another entry of the same login connects later', async () => {
        const mcpToken = 'e'.repeat(43);
        const got: string[] = [];
        const answer = (entry: string) => async (_token: string, message: unknown) => {
            got.push(entry);
            return { jsonrpc: '2.0', id: (message as { id: number }).id, result: entry };
        };
        const first = makeHost(FAST, undefined, false, undefined, undefined, answer('entry 1'), 'install-1:h1');
        await first.host.start();
        await first.host.writeMcpConfig('codex', mcpToken);
        // A second entry of the same app and login connects to the same daemon after the first.
        const second = makeHost(FAST, undefined, true, undefined, undefined, answer('entry 2'), 'install-1:h2');
        await second.host.start();
        const call = { jsonrpc: '2.0', id: 4, method: 'tools/list' };
        expect(await relay(relaySocketPath(link.socketPath, BUILD), { relay: 'mcp', token: mcpToken, message: call })).toEqual({
            ok: true,
            result: { jsonrpc: '2.0', id: 4, result: 'entry 1' }
        });
        expect(got).toEqual(['entry 1']);
        second.host.dispose();
    });

    it('connects the app and the background helper at the same time, and sends the relay requests only to the app', async () => {
        const mcpToken = 'f'.repeat(43);
        const app = makeHost(
            FAST,
            undefined,
            false,
            undefined,
            undefined,
            async (_token, message) => ({ jsonrpc: '2.0', id: (message as { id: number }).id, result: 'app' }),
            'install-1:h1',
            async () => ({ ok: true, result: { text: 'app' } })
        );
        await app.host.start();
        await app.host.writeMcpConfig('codex', mcpToken);
        // The helper has the same app ID and connects later, so it is the newest connection.
        const helper = makeHost(FAST, undefined, true, undefined, undefined, undefined, 'install-1:h1', undefined, true);
        await helper.host.start();
        expect([app.host.state, helper.host.state]).toEqual(['connected', 'connected']);
        expect(link.servers).toHaveLength(1);

        // Both get the output, and both can send input.
        const session = await helper.host.terminals.create({ cwd: link.home, title: 'cat', cols: 80, rows: 24, command: 'cat' }, SHELL_ENV);
        expect((await app.host.terminals.list()).map(item => item.id)).toEqual([session.id]);
        app.host.terminals.write(session.id, 'from-app\r');
        helper.host.terminals.write(session.id, 'from-helper\r');
        const got = (recorded: Recorded) => ['from-app', 'from-helper'].every(text => (recorded.data[session.id] ?? '').includes(text));
        await until(() => got(app.recorded) && got(helper.recorded));

        const relayPath = relaySocketPath(link.socketPath, BUILD);
        const { token } = JSON.parse(readFileSync(join(link.home, '.shipwarden', 'cli.json'), 'utf8')) as { token: string };
        const mcp = { relay: 'mcp', token: mcpToken, message: { jsonrpc: '2.0', id: 5, method: 'tools/list' } };
        const cli = { protocol: 1, token, command: 'agent.list', args: {}, cwd: '/home/dev' };
        // A ping of the helper must not change this.
        helper.host.retryNow();
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(await relay(relayPath, mcp)).toEqual({ ok: true, result: { jsonrpc: '2.0', id: 5, result: 'app' } });
        expect(await relay(relayPath, cli)).toEqual({ ok: true, result: { text: 'app' } });
        expect(await relay(relayPath, { ...cli, appId: 'install-1:h1' })).toEqual({ ok: true, result: { text: 'app' } });

        // While only the helper is connected, the agents get the "not connected" error, and the session continues.
        app.host.dispose();
        let answer: unknown;
        for (let tries = 0; tries < 50; tries++) {
            answer = await relay(relayPath, mcp);
            if (!(answer as { ok: boolean }).ok) break;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(answer).toEqual({ ok: false, error: { code: 'noWindow', message: RELAY_NOT_CONNECTED } });
        expect(await relay(relayPath, cli)).toEqual({ ok: false, error: { code: 'noWindow', message: RELAY_NOT_CONNECTED } });
        expect((await helper.host.terminals.list())[0]).toMatchObject({ id: session.id, exited: false });
        await helper.host.terminals.kill(session.id);
    });

    it('relays an MCP message of an agent on a daemon of an older build to the app that issued its token', async () => {
        const mcpToken = 'm'.repeat(43);
        const old = makeHost(FAST, undefined, false, undefined, undefined, undefined, 'install-1:h1');
        link.build = OLD_BUILD;
        await old.host.start();
        // The agent starts on the old daemon: the daemon records the app ID with the token.
        await old.host.writeMcpConfig('codex', mcpToken);
        await old.host.terminals.create({ cwd: link.home, title: 'agent', cols: 80, rows: 24, command: 'exec sleep 30' }, SHELL_ENV);
        old.host.dispose();

        // The app updates. It reaches the old daemon through its link to an outdated daemon.
        link.build = BUILD;
        const got: string[] = [];
        const mcp = async (token: string, message: unknown) => {
            got.push(token);
            return { jsonrpc: '2.0', id: (message as { id: number }).id, result: 'from the app' };
        };
        const { host, recorded } = makeHost(FAST, undefined, true, undefined, undefined, mcp, 'install-1:h1');
        await host.start();
        expect(recorded.sessionLists[0]).toHaveLength(1);
        const call = { jsonrpc: '2.0', id: 9, method: 'tools/list' };
        expect(
            await relay(relaySocketPath(runtimeSocketPath(link.home, process.getuid?.() ?? 0, OLD_BUILD), OLD_BUILD), {
                relay: 'mcp',
                token: mcpToken,
                message: call
            })
        ).toEqual({
            ok: true,
            result: { jsonrpc: '2.0', id: 9, result: 'from the app' }
        });
        expect(got).toEqual([mcpToken]);
    });

    it('closes the link to a daemon of an older build without sessions, so the daemon stops after its idle time', async () => {
        const old = makeHost();
        link.build = OLD_BUILD;
        link.idleMs = 300;
        await old.host.start();
        old.host.dispose();
        link.build = BUILD;
        const { host, recorded } = makeHost(FAST, undefined, true);
        await host.start();
        expect(recorded.sessionLists).toEqual([[]]);
        await until(() => link.stops.some(reason => reason === `${OLD_BUILD}: No app is connected and no session runs.`));
    });

    it('does not show or stop the daemon of another app of another build on the same login', async () => {
        // App A runs build OLD_BUILD. It stays connected and has a running session.
        const appA = makeHost();
        link.build = OLD_BUILD;
        link.idleMs = 300;
        await appA.host.start();
        const session = await appA.host.terminals.create({ cwd: link.home, title: 'agent', cols: 80, rows: 24, command: 'exec sleep 30' }, SHELL_ENV);

        // App B runs build BUILD.
        link.build = BUILD;
        const appB = makeHost(FAST, undefined, true);
        await appB.host.start();
        expect(appB.recorded.sessionLists).toEqual([[]]);
        expect(await appB.host.shutdownOutdated()).toBe(0);
        await new Promise(resolve => setTimeout(resolve, 500));
        expect(appA.host.state).toBe('connected');
        expect(link.stops).toEqual([]);
        expect((await appA.host.terminals.list()).find(item => item.id === session.id)?.exited).toBe(false);
    });

    it('closes the channel at once when the host stops during the token read', async () => {
        const { host, transport } = makeHost();
        let readToken: (token: string) => void = () => undefined;
        const token = vi.fn(() => new Promise<string>(resolve => (readToken = resolve)));
        transport.token = token;
        const started = host.start();
        await until(() => token.mock.calls.length === 1);
        const channel = link.channel;
        host.dispose();
        // The token read has no answer yet.
        await expect(Promise.race([channel.closed, new Promise(resolve => setTimeout(() => resolve('open'), 1000))])).resolves.not.toBe('open');
        readToken(TOKEN);
        await started;
        expect(host.state).toBe('offline');
        expect(link.channels).toHaveLength(1);
    });

    // The helper gives the hosts to the app while it is looking for older daemons.
    it.each(['openBuild', 'list', 'otherApps'] as const)('leaves no link to an older daemon when the host stops during %s', async step => {
        const old = makeHost();
        link.build = OLD_BUILD;
        await old.host.start();
        const session = await old.host.terminals.create({ cwd: link.home, title: 'agent', cols: 80, rows: 24, command: 'exec sleep 30' }, SHELL_ENV);
        old.host.dispose();
        link.build = BUILD;

        const helper = makeHost(FAST, undefined, true, undefined, undefined, undefined, undefined, undefined, true);
        const stopAt = async () => {
            helper.host.dispose();
            // The app connects only after the helper closed its links.
            await new Promise(resolve => setTimeout(resolve, 50));
        };
        const transport = helper.transport;
        const openBuild = transport.openBuild?.bind(transport);
        if (!openBuild) throw new Error('The transport has no openBuild.');
        const opened: HostChannel[] = [];
        transport.openBuild = async (...args) => {
            const channel = await openBuild(...args);
            opened.push(channel);
            if (step === 'openBuild') await stopAt();
            return channel;
        };
        const spy =
            step === 'openBuild'
                ? undefined
                : vi.spyOn(OutdatedDaemon.prototype, step).mockImplementationOnce(async function (this: OutdatedDaemon) {
                      // The answer comes, and the host stops before the search continues.
                      const answer = step === 'list' ? [{ ...session, hostOutdated: true }] : 0;
                      this.running.add(session.id);
                      await stopAt();
                      return answer as never;
                  });
        await helper.host.start();
        spy?.mockRestore();
        expect(opened).toHaveLength(1);
        await expect(Promise.race([opened[0].closed, new Promise(resolve => setTimeout(() => resolve('open'), 1000))])).resolves.not.toBe('open');

        // The app is the only app of the older daemon, so it shows the running agent.
        const { host, recorded } = makeHost(FAST, undefined, true);
        await host.start();
        expect(recorded.sessionLists).toEqual([[session.id]]);
        expect((await host.terminals.list())[0]).toMatchObject({ id: session.id, hostOutdated: true });
    });

    it('refuses "Stop" for an outdated daemon after another app connects to it', async () => {
        const old = makeHost();
        link.build = OLD_BUILD;
        await old.host.start();
        const session = await old.host.terminals.create({ cwd: link.home, title: 'agent', cols: 80, rows: 24, command: 'exec sleep 30' }, SHELL_ENV);
        old.host.dispose();
        link.build = BUILD;
        const { host, recorded } = makeHost(FAST, undefined, true);
        await host.start();
        expect(recorded.sessionLists).toEqual([[session.id]]);

        // The old app starts again and connects to its daemon.
        link.build = OLD_BUILD;
        const again = makeHost(FAST, undefined, true);
        await again.host.start();
        expect(await host.shutdownOutdated()).toBe(0);
        expect(recorded.exits).toEqual([]);
        expect(link.stops).toEqual([]);
    });

    it('gives a host that replaces another host the missed exits', async () => {
        const first = makeHost();
        await first.host.start();
        const session = await first.host.terminals.create({ cwd: link.home, title: 'agent', cols: 80, rows: 24, command: 'sleep 0.5; exit 3' }, SHELL_ENV);
        // SshHosts.sync makes a new host, for example after a change of the alias.
        const carryOver = first.host.handOff();
        first.host.dispose();
        await new Promise(resolve => setTimeout(resolve, 1000));
        const { host, recorded } = makeHost(FAST, undefined, true, carryOver);
        await host.start();
        expect(recorded.hostStates).toEqual(['reconnecting', 'connected']);
        expect(recorded.exits).toEqual([[session.id, 3]]);
    });

    it('keeps the transcript watches when a new host replaces the host, and stops them through the new host', async () => {
        const first = makeHost();
        await first.host.start();
        const folder = join(link.home, '.claude', 'projects', '-home-me-app');
        mkdirSync(folder, { recursive: true });
        const transcript = join(folder, '22222222-2222-3333-4444-555555555555.jsonl');
        writeFileSync(transcript, '{"a":1}\n');
        let changes = 0;
        const stop = await first.host.agentFiles.watch(transcript, () => changes++);
        // SshHosts.sync makes a new host, for example after a change of agent forwarding.
        const carryOver = first.host.handOff();
        first.host.dispose();
        const { host } = makeHost(FAST, undefined, true, carryOver);
        await host.start();
        // The first connect of the new host watches the file again and calls the listener.
        await until(() => changes > 0);
        const seen = changes;
        writeFileSync(transcript, '{"b":2}\n', { flag: 'a' });
        await until(() => changes > seen);

        // The stop function of the old host sends the unwatch through the new host.
        stop();
        await new Promise(resolve => setTimeout(resolve, 300));
        const stopped = changes;
        writeFileSync(transcript, '{"c":3}\n', { flag: 'a' });
        await new Promise(resolve => setTimeout(resolve, 500));
        expect(changes).toBe(stopped);
    });

    it('gives the last known sessions when a list does not answer in time', async () => {
        const { host } = makeHost();
        await host.start();
        const session = await host.terminals.create({ cwd: link.home, title: 'agent', cols: 80, rows: 24, command: 'exec sleep 30' }, SHELL_ENV);
        link.freeze();
        expect(host.state).toBe('connected');
        const started = Date.now();
        expect((await host.terminals.list()).map(item => item.id)).toEqual([session.id]);
        expect(Date.now() - started).toBeLessThan(2000);
    });

    it('reads, lists, copies, and watches the agent transcripts on the host, and gives the transcript as a sw-ssh path', async () => {
        const { host, recorded } = makeHost({ ...FAST, retryDelaysMs: [300, 200] });
        await host.start();
        const folder = join(link.home, '.claude', 'projects', '-home-me-app');
        mkdirSync(folder, { recursive: true });
        const transcript = join(folder, '11111111-2222-3333-4444-555555555555.jsonl');
        writeFileSync(transcript, '{"a":1}\n{"b":"é"}\n');
        expect(host.agentFiles.roots().claude).toContain(join(link.home, '.claude'));
        expect(await host.agentFiles.stat(transcript)).toMatchObject({ size: statSync(transcript).size, isFile: true, isDirectory: false });
        expect(await host.agentFiles.stat(join(folder, 'missing.jsonl'))).toBeUndefined();
        expect((await host.agentFiles.readRange(transcript, 8, 100)).toString('utf8')).toBe('{"b":"é"}\n');
        expect((await host.agentFiles.list(folder)).map(entry => entry.name)).toEqual([posix.basename(transcript)]);
        const copy = join(link.home, '.claude', 'projects', '-other', 'copy.jsonl');
        await host.agentFiles.copy(transcript, copy);
        expect(readFileSync(copy, 'utf8')).toBe(readFileSync(transcript, 'utf8'));
        // The runtime reads only the data folders of the agents, also through a symbolic link.
        await expect(host.agentFiles.stat(join(link.home, 'secret.txt'))).rejects.toThrow('is not in an agent data folder');
        execFileSync('ln', ['-s', link.home, join(link.home, '.claude', 'escape')]);
        await expect(host.agentFiles.readRange(join(link.home, '.claude', 'escape', '.shipwarden', 'host', 'token'), 0, 10)).rejects.toThrow('symbolic link');
        await expect(host.agentFiles.copy(transcript, join(link.home, '.claude', 'x.sh'))).rejects.toThrow('Only a transcript');

        // A watch gets the changes, and the host watches the file again after a reconnect.
        let changes = 0;
        const stop = await host.agentFiles.watch(transcript, () => changes++);
        writeFileSync(transcript, '{"c":3}\n', { flag: 'a' });
        await until(() => changes > 0);
        link.channel.close();
        await until(() => host.state === 'reconnecting');
        await until(() => host.state === 'connected');
        const seen = changes;
        writeFileSync(transcript, '{"d":4}\n', { flag: 'a' });
        await until(() => changes > seen);
        stop();

        // A watch that starts while the link is down starts after the connect, and its listener gets one call.
        link.channel.close();
        await until(() => host.state === 'reconnecting');
        let offlineChanges = 0;
        const stopOffline = await host.agentFiles.watch(transcript, () => offlineChanges++);
        await until(() => host.state === 'connected');
        await until(() => offlineChanges > 0);
        const seenOffline = offlineChanges;
        writeFileSync(transcript, '{"e":5}\n', { flag: 'a' });
        await until(() => offlineChanges > seenOffline);
        stopOffline();
        await expect(host.agentFiles.watch(join(link.home, 'other.jsonl'), () => undefined)).rejects.toThrow('is not in an agent data folder');

        // The transcript of a hook is a path on the host. The app gets its sw-ssh path, in the event and in the list.
        const hook =
            'curl -s --unix-socket "$SHIPWARDEN_HOOK_SOCKET" -H "x-shipwarden-token: $SHIPWARDEN_HOOK_TOKEN" ' +
            `-d '{"prompt":"hi","transcript_path":"${transcript}"}' "http://host/hook/$SHIPWARDEN_SESSION_ID/UserPromptSubmit"; exec sleep 30`;
        const session = await host.terminals.create({ cwd: link.home, title: 'agent', cols: 80, rows: 24, command: hook }, SHELL_ENV);
        await until(() => recorded.states.some(([id]) => id === session.id));
        const uri = `sw-ssh://h1${transcript}`;
        expect(recorded.states.find(([id]) => id === session.id)?.[1].transcript).toBe(uri);
        expect(host.knownSession(session.id)?.agentTranscript).toBe(uri);
        expect((await host.terminals.list()).find(item => item.id === session.id)?.agentTranscript).toBe(uri);

        // A transcript that is not an absolute path on the host does not go to the app: not a relative path, which the Mac
        // can resolve to a file of its own, and not the sw-ssh path of a different host.
        for (const bad of [transcript.slice(1), 'sw-ssh://other/home/x/.claude/projects/p/s.jsonl']) {
            const badHook =
                'curl -s --unix-socket "$SHIPWARDEN_HOOK_SOCKET" -H "x-shipwarden-token: $SHIPWARDEN_HOOK_TOKEN" ' +
                `-d '{"prompt":"hi","transcript_path":"${bad}"}' "http://host/hook/$SHIPWARDEN_SESSION_ID/UserPromptSubmit"; exec sleep 30`;
            const badSession = await host.terminals.create({ cwd: link.home, title: 'agent', cols: 80, rows: 24, command: badHook }, SHELL_ENV);
            await until(() => recorded.states.some(([id]) => id === badSession.id));
            expect(recorded.states.find(([id]) => id === badSession.id)?.[1].transcript).toBeUndefined();
            expect(host.knownSession(badSession.id)?.agentTranscript).toBeUndefined();
            expect((await host.terminals.list()).find(item => item.id === badSession.id)?.agentTranscript).toBeUndefined();
        }
        // The test does many steps on the link, a reconnect, and a watch. On a busy CI runner, it can take more than 5 seconds.
    }, 30_000);

    it('gives the times of the agent states in the clock of this Mac when the clock of the host is wrong', async () => {
        // The clock of the host is 5 minutes slow. A time of the host then is 5 minutes before the same time on the Mac.
        link.clockSkewMs = -5 * 60_000;
        try {
            const { host, recorded } = makeHost();
            await host.start();
            const hook =
                'curl -s --unix-socket "$SHIPWARDEN_HOOK_SOCKET" -H "x-shipwarden-token: $SHIPWARDEN_HOOK_TOKEN" ' +
                `-d '{"prompt":"hi"}' "http://host/hook/$SHIPWARDEN_SESSION_ID/UserPromptSubmit"; exec sleep 30`;
            const session = await host.terminals.create({ cwd: link.home, title: 'agent', cols: 80, rows: 24, command: hook }, SHELL_ENV);
            await until(() => recorded.states.some(([id]) => id === session.id));
            const near = (time: number | undefined) => Math.abs((time ?? 0) - (Date.now() + 5 * 60_000)) < 30_000;
            expect(near(recorded.states.find(([id]) => id === session.id)?.[1].at)).toBe(true);
            expect(near((await host.terminals.list()).find(item => item.id === session.id)?.agentStateAt)).toBe(true);
        } finally {
            link.clockSkewMs = 0;
        }
    });

    it('gives sw-ssh:// paths to the app and the paths on the host to the runtime', async () => {
        const { host, recorded } = makeHost();
        await host.start();
        const uri = `sw-ssh://h1${link.home}`;
        const session = await host.terminals.create({ cwd: uri, worktreePath: uri, title: 'sh', cols: 80, rows: 24, command: 'exec sleep 30' }, SHELL_ENV);
        expect(session).toMatchObject({ cwd: uri, worktreePath: uri });
        expect((await host.terminals.list()).find(item => item.id === session.id)).toMatchObject({ cwd: uri, worktreePath: uri });
        await host.terminals.killWorktree(uri);
        await until(() => recorded.exits.some(([id]) => id === session.id));
        await expect(host.terminals.create({ cwd: 'sw-ssh://other/tmp', title: 'sh', cols: 80, rows: 24 }, SHELL_ENV)).rejects.toThrow(
            'is not on the host "devbox"'
        );
    });

    it('gives the replay before the live output after a reconnect, and drops the input while the host is not connected', async () => {
        const { host, recorded } = makeHost({ ...FAST, retryDelaysMs: [500, 200] });
        await host.start();
        const command = 'i=0; while true; do i=$((i+1)); echo "tick $i"; sleep 0.05; done';
        const session = await host.terminals.create({ cwd: link.home, title: 'ticks', cols: 80, rows: 24, command }, SHELL_ENV);
        await until(() => (recorded.data[session.id] ?? '').includes('tick 3'));
        link.channel.close();
        await until(() => host.state === 'reconnecting');
        // The tab of an offline host does not take input. The input does not throw.
        expect(() => host.terminals.write(session.id, 'x')).not.toThrow();
        await expect(host.terminals.create({ cwd: link.home, title: 'sh', cols: 80, rows: 24 }, SHELL_ENV)).rejects.toThrow('is reconnecting');
        await until(() => host.state === 'connected');
        await until(() => recorded.replays.length > 0);
        const replayIndex = recorded.order.findIndex(([kind]) => kind === 'replay');
        const replaySeq = recorded.order[replayIndex][2];
        await until(() => recorded.order.slice(replayIndex + 1).some(([kind, id]) => kind === 'data' && id === session.id));
        const before = recorded.order.slice(0, replayIndex).filter(([kind, id]) => kind === 'data' && id === session.id);
        const after = recorded.order.slice(replayIndex + 1).filter(([kind, id]) => kind === 'data' && id === session.id);
        expect(before.every(([, , seq]) => seq <= replaySeq)).toBe(true);
        expect(after.every(([, , seq]) => seq > replaySeq)).toBe(true);
        // The replay has the output that the app did not get while the link was down.
        expect(replaySeq).toBeGreaterThan(before.at(-1)?.[2] ?? -1);
    });

    it('closes the link when a ping gets no answer, and connects again', async () => {
        const { host, recorded } = makeHost({ ...FAST, pingIntervalMs: 100 });
        await host.start();
        link.freeze();
        await until(() => recorded.hostStates.includes('reconnecting'));
        await until(() => host.state === 'connected' && link.channels.length === 2);
        expect(host.lastError).toBeUndefined();
    });

    it('tells if the host answers, also while the last known state is "connected"', async () => {
        const { host } = makeHost();
        expect(await host.answers()).toBe(false);
        await host.start();
        expect(await host.answers()).toBe(true);
        // An error of git on the host is not a link that is down.
        await expect(host.worktrees.list(join(link.home, 'missing'))).rejects.toThrow();
        expect(await host.answers()).toBe(true);
        link.freeze();
        expect(host.state).toBe('connected');
        expect(await host.answers()).toBe(false);
        expect(host.state).toBe('reconnecting');
    });

    it('is offline after the first retries fail, and tries at once on retryNow', async () => {
        const { host, recorded } = makeHost({ ...FAST, retryDelaysMs: [10, 10] });
        link.failOpens = 3;
        await host.start();
        await until(() => host.state === 'offline');
        expect(recorded.hostStates).toEqual(['connecting', 'offline']);
        expect(host.lastError).toContain('Connection refused');
        // The next retry is in 60 seconds. A wake of the Mac does not wait for it.
        host.retryNow();
        await until(() => host.state === 'connected');
    });

    it('sends a file on a second ssh command', async () => {
        const { host } = makeHost();
        const file = join(link.home, "a b's", 'file.txt');
        await host.upload(file, 'data');
        // No channel opens for the upload.
        expect(link.channels).toEqual([]);
        expect(link.runs.map(run => run.input)).toEqual(['data']);
        expect(readFileSync(file, 'utf8')).toBe('data');
        expect(readdirSync(posix.dirname(file))).toEqual(['file.txt']);
        await expect(host.upload('relative', 'x')).rejects.toThrow('is not absolute');
    });
});

describe('the ssh transport', () => {
    let folder: string;
    afterEach(() => rmSync(folder, { recursive: true, force: true }));

    it('starts no ssh when the host stops during the install of the runtime', async () => {
        folder = realpathSync(mkdtempSync(join(tmpdir(), 'sw-fake-ssh-')));
        const fake = join(folder, 'ssh');
        writeFileSync(fake, '#!/bin/sh\ntouch "$OUT/started"\n');
        chmodSync(fake, 0o755);
        let installed: (folder: string) => void = () => undefined;
        const runtimeFolder = vi.fn(() => new Promise<string>(resolve => (installed = resolve)));
        const transport = sshTransport(
            { alias: 'devbox', agentForwarding: false, controlFolder: folder },
            { runtimeFolder, binary: fake, env: { ...process.env, OUT: folder } }
        );
        const host = new SshWorkspaceHost({ id: 'h1', name: 'devbox', transport, events: recorder().events, timing: FAST });
        const started = host.start();
        await until(() => runtimeFolder.mock.calls.length === 1);
        host.dispose();
        installed('/x');
        await started;
        await new Promise(resolve => setTimeout(resolve, 200));
        expect(readdirSync(folder)).toEqual(['ssh']);
    });

    it('uses the same ControlMaster for the channel and for the bulk commands', async () => {
        folder = realpathSync(mkdtempSync(join(tmpdir(), 'sw-fake-ssh-')));
        const fake = join(folder, 'ssh');
        writeFileSync(fake, '#!/bin/sh\nprintf "%s\\n" "$@" > "$OUT/args.$$"\ncat > /dev/null\n');
        chmodSync(fake, 0o755);
        const target: SshTarget = { alias: 'devbox', agentForwarding: false, controlFolder: folder };
        const transport = sshTransport(target, {
            runtimeFolder: async () => '/home/me/.shipwarden/host/runtime/abc',
            agentKey: 'h1',
            binary: fake,
            env: { ...process.env, OUT: folder }
        });
        const channel = await transport.open();
        channel.input.end();
        expect(await channel.closed).toContain('exit code 0');
        await transport.run('sh -c true', { input: Buffer.from('bulk') });
        const old = await transport.openBuild?.('fedcba9876543210', '/home/me/.shipwarden/host/run/runtime-v1-fedcba9876543210.sock');
        old?.input.end();
        await old?.closed;
        await expect(transport.openBuild?.('../x', '/s')).rejects.toThrow('The build ID "../x" is not valid.');
        const runs = readdirSync(folder)
            .filter(name => name.startsWith('args.'))
            .map(name => readFileSync(join(folder, name), 'utf8').split('\n'));
        expect(runs.length).toBe(3);
        const controlPath = `ControlPath=${sshControlPath(folder, 'devbox')}`;
        for (const args of runs) expect(args).toContain(controlPath);
        // The bridge gets the ID of the host entry, so it changes only the agent link of this entry.
        expect(runs.some(args => args.includes('env SHIPWARDEN_AGENT_KEY=h1 /home/me/.shipwarden/host/runtime/abc/bin/swr connect'))).toBe(true);
        expect(runs.some(args => args.includes('sh -c true'))).toBe(true);
        // The signal stops ssh. The result has no error.
        const slow = join(folder, 'slow-ssh');
        writeFileSync(slow, '#!/bin/sh\nexec sleep 30\n');
        chmodSync(slow, 0o755);
        const controller = new AbortController();
        const running = sshTransport(target, { runtimeFolder: async () => '/x', binary: slow, env: process.env }).run('sh -c true', {
            signal: controller.signal
        });
        controller.abort();
        expect(await running).toMatchObject({ code: null, cancelled: true });
        expect(await running).not.toHaveProperty('error');
        expect(
            runs.some(args =>
                args.includes(
                    '/home/me/.shipwarden/host/runtime/fedcba9876543210/bin/swr connect /home/me/.shipwarden/host/run/runtime-v1-fedcba9876543210.sock'
                )
            )
        ).toBe(true);
    });
});

describe('the questions to agents on a host', () => {
    let home: string;
    afterEach(() => rmSync(home, { recursive: true, force: true }));

    /**
     * Runs the command of the transport with the local `sh`, as `ssh` runs it on the host. When the signal aborts, the
     * call ends at once, but the command continues, as the agent on the host continues when the local `ssh` stops.
     */
    const localTransport = (commands: string[]): Pick<HostTransport, 'run'> => ({
        run: (command, options = {}) =>
            new Promise(resolve => {
                commands.push(command);
                const child = spawn('/bin/sh', ['-c', command], { env: { PATH: process.env.PATH, HOME: home, SHELL: '/bin/sh' } });
                let stdout = '';
                let stderr = '';
                child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
                child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
                child.on('close', code => resolve({ code, stdout, stderr }));
                options.signal?.addEventListener('abort', () => resolve({ code: null, stdout, stderr, cancelled: true }), { once: true });
                child.stdin.end(options.input ?? '');
            })
    });

    /** Returns true when the process runs. */
    const alive = (pid: number) => {
        try {
            process.kill(pid, 0);
            return true;
        } catch {
            return false;
        }
    };

    it('stops the agent on the host when the question is cancelled, and not only the local ssh', async () => {
        home = realpathSync(mkdtempSync(join(tmpdir(), 'sw-host-ask-')));
        const commands: string[] = [];
        const ask = hostAsk(localTransport(commands), () => undefined);
        const controller = new AbortController();
        const pidFile = join(home, 'agent.pid');
        const answer = ask.run(home, { command: `sh -c 'echo $$ > agent.pid; exec sleep 30'`, prompt: '', timeoutMs: 60_000, signal: controller.signal });
        await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '');
        const pid = Number(readFileSync(pidFile, 'utf8').trim());
        expect(alive(pid)).toBe(true);
        controller.abort();
        await expect(answer).rejects.toThrow('The question was cancelled.');
        await until(() => !alive(pid));
        expect(commands).toHaveLength(2);
        // The stop removes the process ID file of the question.
        expect(readdirSync(join(home, '.shipwarden', 'host', 'ask'))).toEqual([]);
    });

    it('does not start a question when the signal aborted before the start', async () => {
        home = realpathSync(mkdtempSync(join(tmpdir(), 'sw-host-ask-')));
        const commands: string[] = [];
        const controller = new AbortController();
        controller.abort();
        await expect(
            hostAsk(localTransport(commands), () => undefined).run(home, { command: 'x', prompt: '', timeoutMs: 1000, signal: controller.signal })
        ).rejects.toThrow('The question was cancelled.');
        expect(commands).toEqual([]);
    });

    it('stops nothing when the process ID file of the question does not come', async () => {
        home = realpathSync(mkdtempSync(join(tmpdir(), 'sw-host-ask-')));
        const script = hostAskStopScript('missing').replace('-lt 5', '-lt 0');
        const result = spawnSync('/bin/sh', ['-c', script], { env: { PATH: process.env.PATH, HOME: home } });
        expect(result.status).toBe(0);
    });

    it('runs the agent in the worktree with the prompt on stdin, and returns the output after the marker', async () => {
        home = realpathSync(mkdtempSync(join(tmpdir(), 'sw-host-ask-')));
        const worktree = join(home, "it's here");
        mkdirSync(worktree);
        const commands: string[] = [];
        const ask = hostAsk(localTransport(commands), () => undefined);
        const answer = await ask.run(worktree, { command: `sh -c 'echo noise >&2; pwd; cat'`, prompt: 'Why?', timeoutMs: 60_000 });
        expect(answer).toBe(`${worktree}\nWhy?`);
        expect(commands[0]).toMatch(/^sh -c /);
    });

    it('gives the errors of the agent on the host', async () => {
        home = realpathSync(mkdtempSync(join(tmpdir(), 'sw-host-ask-')));
        const ask = hostAsk(localTransport([]), () => undefined);
        // An interactive shell without a terminal can write a note before the error of the agent.
        await expect(ask.run(home, { command: `sh -c 'echo bad >&2; exit 3'`, prompt: '', timeoutMs: 60_000 })).rejects.toThrow(
            /^The agent stopped with exit code 3\.\n[\s\S]*bad$/
        );
        await expect(ask.run(join(home, 'gone'), { command: 'true', prompt: '', timeoutMs: 60_000 })).rejects.toThrow('The agent stopped with exit code 1.');
        await expect(ask.run(home, { command: 'true', prompt: '', timeoutMs: 60_000 })).rejects.toThrow('The agent gave no answer.');
    });

    it('stops at the time limit with timeout, and passes the cancel and the time to ssh', async () => {
        home = realpathSync(mkdtempSync(join(tmpdir(), 'sw-host-ask-')));
        expect(hostAskScript('/w/a b', 'claude -p', 90_500, 'q1')).toContain('exec timeout -k 10 91 "${SHELL:-/bin/sh}" -l -i -c');
        expect(hostAskScript('/w/a b', 'claude -p', 1000, 'q1').split('\n')[0]).toBe("cd -- '/w/a b' || exit 1");
        expect(hostAskScript('/w/a b', 'claude -p', 1000, 'q1')).toContain('echo $$ > "$d"/q1');
        const options: unknown[] = [];
        const result = (value: { code: number | null; cancelled?: boolean; error?: { kind: 'timeout'; message: string } }) =>
            hostAsk(
                {
                    run: async (_command, runOptions) => {
                        options.push(runOptions);
                        return { stdout: '', stderr: '', ...value } as never;
                    }
                },
                () => undefined
            );
        const signal = new AbortController().signal;
        await expect(result({ code: 124 }).run('/w', { command: 'claude -p', prompt: 'Q', timeoutMs: 120_000, signal })).rejects.toThrow(
            'The agent did not answer in 2 minutes.'
        );
        expect(options[0]).toEqual({ input: 'Q', timeoutMs: 150_000, maxOutputBytes: 2 * 1024 * 1024, signal });
        await expect(result({ code: null, cancelled: true }).run('/w', { command: 'x', prompt: '', timeoutMs: 1000 })).rejects.toThrow(
            'The question was cancelled.'
        );
        await expect(
            result({ code: 255, error: { kind: 'timeout', message: 'late' } }).run('/w', { command: 'x', prompt: '', timeoutMs: 60_000 })
        ).rejects.toThrow('The agent did not answer in 1 minute.');
    });

    it('refuses a question while the host is not connected', async () => {
        home = realpathSync(mkdtempSync(join(tmpdir(), 'sw-host-ask-')));
        const commands: string[] = [];
        const ask = hostAsk(localTransport(commands), () => {
            throw new Error('The host "Build 1" is offline.');
        });
        await expect(ask.run('/w', { command: 'x', prompt: '', timeoutMs: 1000 })).rejects.toThrow('The host "Build 1" is offline.');
        expect(commands).toEqual([]);
    });
});

describe('the daemon sockets of older builds', () => {
    it('keeps the sockets of other builds in the socket folder of the host', () => {
        const run = '/home/me/.shipwarden/host/run';
        const output = [
            '1000',
            `${run}/runtime-v1-0123456789abcdef.sock`,
            `${run}/runtime-v1-fedcba9876543210.sock`,
            `${run}/runtime-v1-fedcba9876543210.sock`,
            '/tmp/sw-1000-deadbeef/runtime-v1-aaaaaaaaaaaaaaaa.sock',
            `${run}/runtime-v1-short.sock`,
            `${run}/runtime-v2-1111111111111111.sock`,
            // A newer protocol is not for this app.
            `${run}/runtime-v3-2222222222222222.sock`
        ].join('\n');
        // The daemon of protocol 1 keeps its sessions: protocol 2 changed no terminal method.
        expect(parseSockets(output, () => run, '0123456789abcdef')).toEqual([
            { buildId: 'fedcba9876543210', socketPath: `${run}/runtime-v1-fedcba9876543210.sock` },
            { buildId: '1111111111111111', socketPath: `${run}/runtime-v2-1111111111111111.sock` }
        ]);
        expect(parseSockets('no uid', () => run, '0123456789abcdef')).toEqual([]);
        expect(listSocketsScript("/home/o'neil")).toContain("'/home/o'\\''neil/.shipwarden/host/run'/runtime-v1-*.sock");
        expect(listSocketsScript('/home/me')).toContain('/home/me/.shipwarden/host/run/runtime-v2-*.sock');
    });
});

describe('TerminalRouter', () => {
    it('sends an unknown session to the local host, and forgets the sessions of a host', () => {
        const local = fakeLocal();
        const remote = { id: 'h1' } as SshWorkspaceHost;
        const router = new TerminalRouter(local);
        const registry = new WorkspaceHostRegistry(local, () => [remote], router);
        router.record('s1', remote);
        expect(registry.ofSession('s1')).toBe(remote);
        expect(registry.ofSession('s2')).toBe(local);
        router.forgetHost('h1');
        expect(registry.ofSession('s1')).toBe(local);
    });
});

describe('SshHosts', () => {
    it('starts a host for each config, watches the network only with hosts, and retries all hosts on a change', () => {
        let onChange: () => void = () => undefined;
        const stop = vi.fn();
        const watch = vi.fn((callback: () => void) => {
            onChange = callback;
            return stop;
        });
        const opens: string[] = [];
        const agentKeys: (string | undefined)[] = [];
        const install = vi.fn(async () => '/none');
        const hosts = new SshHosts({
            controlFolder: '/tmp/none',
            installId: 'install-a',
            events: recorder().events,
            router: new TerminalRouter(fakeLocal()),
            install,
            watch,
            timing: { retryDelaysMs: [60_000], steadyRetryMs: 60_000 },
            transport: (_target, config, runtimeFolder, agentKey) => ({
                open: async () => {
                    await runtimeFolder();
                    agentKeys.push(agentKey);
                    opens.push(config.id);
                    throw new Error('no ssh in this test');
                },
                token: async () => TOKEN,
                run: async () => ({ code: 0, stdout: '', stderr: '' })
            })
        });
        const config = { id: 'h1', alias: 'devbox', displayName: 'devbox', settings: { agentForwarding: false, appTools: false } };
        hosts.sync([config]);
        expect(hosts.list().map(host => host.id)).toEqual(['h1']);
        expect(watch).toHaveBeenCalledTimes(1);
        const first = hosts.get('h1');
        hosts.sync([{ ...config, displayName: 'Dev box' }]);
        expect(hosts.get('h1')).toBe(first);
        hosts.sync([{ ...config, settings: { agentForwarding: true, appTools: false } }]);
        expect(hosts.get('h1')).not.toBe(first);
        return until(() => opens.length >= 2).then(async () => {
            await until(() => hosts.get('h1')?.state === 'connecting' && opens.length === 2);
            onChange();
            await until(() => opens.length === 3);
            // The app sends the key also without forwarding, so its connect removes an old agent link.
            expect(agentKeys).toEqual(['install-a:h1', 'install-a:h1', 'install-a:h1']);
            // One install for each host object. The retry of the second host uses the kept folder.
            expect(install).toHaveBeenCalledTimes(2);
            hosts.sync([]);
            expect(stop).toHaveBeenCalledTimes(1);
            expect(hosts.list()).toEqual([]);
            hosts.dispose();
        });
    });
});

describe('the runtime folder of a host', () => {
    it('installs one time, and again only after a runtime error', async () => {
        const install = vi.fn(async () => '/home/me/.shipwarden/host/runtime/abc');
        const runtime = keepRuntimeFolder(install);
        await runtime.folder();
        await runtime.folder();
        expect(install).toHaveBeenCalledTimes(1);

        let close: (reason: string) => void = () => undefined;
        const channel = { closed: new Promise<string>(resolve => (close = resolve)) } as unknown as HostChannel;
        let tokenError: Error | undefined;
        const transport = forgetOnRuntimeError(
            {
                open: async () => {
                    await runtime.folder();
                    return channel;
                },
                token: async () => {
                    if (tokenError) throw tokenError;
                    return TOKEN;
                },
                run: async () => ({ code: 0, stdout: '', stderr: '' })
            },
            runtime.forget
        );

        // A dropped link does not install again.
        await transport.open();
        close('The connection to "devbox" closed (exit code 255).');
        await Promise.resolve();
        await transport.open();
        expect(install).toHaveBeenCalledTimes(1);
    });

    it('forgets the folder when swr is missing, the token is missing, or an install fails', async () => {
        const install = vi.fn(async () => '/folder');
        const runtime = keepRuntimeFolder(install);
        const missing = (reason: string) => {
            const channel = { closed: Promise.resolve(reason) } as unknown as HostChannel;
            return forgetOnRuntimeError(
                { open: async () => channel, token: async () => TOKEN, run: async () => ({ code: 0, stdout: '', stderr: '' }) },
                runtime.forget
            );
        };
        await runtime.folder();
        await missing('The connection to "devbox" closed (exit code 127).').open();
        await new Promise(resolve => setTimeout(resolve, 0));
        await runtime.folder();
        expect(install).toHaveBeenCalledTimes(2);

        const tokenless = forgetOnRuntimeError(
            {
                open: async () => ({ closed: new Promise<string>(() => undefined) }) as unknown as HostChannel,
                token: async () => {
                    throw new Error('ShipWarden cannot read the runtime token on "devbox". Install the runtime again.');
                },
                run: async () => ({ code: 0, stdout: '', stderr: '' })
            },
            runtime.forget
        );
        await expect(tokenless.token()).rejects.toThrow('Install the runtime again.');
        await runtime.folder();
        expect(install).toHaveBeenCalledTimes(3);

        install.mockRejectedValueOnce(new Error('no network'));
        runtime.forget();
        await expect(runtime.folder()).rejects.toThrow('no network');
        await expect(runtime.folder()).resolves.toBe('/folder');
        expect(install).toHaveBeenCalledTimes(5);
    });

    it('knows the errors that a new install fixes', () => {
        expect(needsInstall('The token file /root/.shipwarden/host/token does not exist. Install the runtime again.')).toBe(true);
        expect(needsInstall('The connection to "devbox" closed (exit code 127).')).toBe(true);
        expect(needsInstall('The connection to "devbox" closed (exit code 1).')).toBe(false);
        expect(needsInstall('The host did not answer in 10 seconds.')).toBe(false);
    });
});

describe('the network watch', () => {
    it('ignores the loopback addresses', () => {
        expect(
            networkSignature({
                lo0: [{ address: '127.0.0.1', internal: true } as never],
                en0: [{ address: '192.168.1.5', internal: false } as never]
            })
        ).toBe('en0 192.168.1.5');
    });

    it('calls the function when the addresses change', async () => {
        let value = 'a';
        const changes = vi.fn();
        const stop = watchNetwork(changes, 10, () => value);
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(changes).not.toHaveBeenCalled();
        value = 'b';
        await until(() => changes.mock.calls.length === 1);
        stop();
    });
});
