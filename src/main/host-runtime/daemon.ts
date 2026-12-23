import { AsyncLocalStorage } from 'async_hooks';
import { randomBytes } from 'crypto';
import { mkdirSync } from 'fs';
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'fs/promises';
import { userInfo } from 'os';
import { basename, dirname, isAbsolute, join, posix } from 'path';
import { hookSettingsPaths, writeAgentHookFiles } from '../agents/hook-files';
import { shellIntegrationEnv, type ShellIntegration } from '../agents/shell-integration';
import type { PtyHostHello } from '../pty-host/protocol';
import { PtyHostServer } from '../pty-host/pty-host-server';
import { checkpointApi } from '../git/checkpoints';
import { GitChangesService, gitAgentSocket } from '../git/git-changes-service';
import { GitWorktreeService } from '../worktrees/git-worktree-service';
import { FileService } from '../files/file-service';
import { FileWatchService } from './file-watch';
import { cliConfigPath } from '../cli/paths';
import { HostCliConfig } from './cli-config';
import { currentUid, ensurePrivateFolder, readTokenFile } from './files';
import { McpConfigFiles } from './mcp-config';
import { CLI_APP_ID_ENV } from '@shared/cli';
import { agentDataRoots, mergeAgentRoots } from '../agents/agent-files';
import { readLoginAgentEnv, readLoginPath } from './login-env';
import { LspService } from './lsp-service';
import { setManagedFolder } from '../lsp/servers';
import { AgentFilesService } from './agent-files';
import { RelayServer, relayHasApp } from './relay';
import {
    AGENT_KEY_ENV,
    AgentFileMethods,
    agentSocketLink,
    BULK_FILE_MAX_AGE_MS,
    BULK_ID_PATTERN,
    CHANGES_METHODS,
    changesMethod,
    CHECKPOINT_METHODS,
    checkpointMethod,
    FILE_METHODS,
    fileMethod,
    FileWatchMethods,
    LspMethods,
    type FileMethodName,
    MAX_INLINE_RESULT_BYTES,
    McpConfigMethods,
    MAX_RESULT_BYTES,
    relaySocketPath,
    runtimePaths,
    WORKTREE_METHODS,
    worktreeMethod,
    type RemoteResult,
    type RuntimeHello
} from './protocol';

/** The daemon keeps the files of `git/discard` for this time. */
const TRASH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface RuntimeDaemonOptions {
    socketPath: string;
    buildId: string;
    /** The home folder of the user. The runtime files are in `<home>/.shipwarden/host`. */
    home: string;
    uid?: number;
    idleMs?: number;
    startupGraceMs?: number;
    /** Called when the daemon has nothing to do, or when an app asks it to stop. The process then exits. */
    onIdle(reason: string): void;
    /** The time that an app has to send a correct `hello`. The default is 10 seconds. */
    helloTimeoutMs?: number;
    /** The worktree service. Tests can give another one. */
    worktrees?: GitWorktreeService;
    /** The git changes service. Tests can give another one. */
    changes?: GitChangesService;
    /**
     * The full path of `swr` on the host. The MCP config of each agent session starts `swr mcp`. The default is
     * `bin/swr` next to the script of the process.
     */
    swrPath?: string;
    /** The version of the runtime in the config file of the CLI. */
    version?: string;
    /**
     * The environment that gives `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. The default is the environment of the process and
     * the values of the login shell (see `loginEnv`).
     */
    env?: NodeJS.ProcessEnv;
    /**
     * Reads `CLAUDE_CONFIG_DIR` and `CODEX_HOME` from the login shell. The daemon uses it only when `env` is not set.
     * The default runs the login shell of the user.
     */
    loginEnv?: () => Promise<NodeJS.ProcessEnv>;
    /** Reads the PATH of the login shell for the language servers. The default runs the login shell of the user. */
    loginPath?: () => Promise<string | undefined>;
    /** The clock of the time in the `hello` answer. The default is `Date.now`. Tests give a clock that is wrong. */
    now?: () => number;
}

/** The daemon removes the old MCP config files at this interval. */
const MCP_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/** JSON has no `undefined`. The handlers change each `null` argument to `undefined`, so the default values apply. */
function fromWire(params: unknown[]): unknown[] {
    return params.map(param => (param === null ? undefined : param));
}

/**
 * Returns the request handlers of the worktree group. Only the methods of the allow list get a handler.
 * JSON has no `undefined`, so the handlers change each `null` argument to `undefined`. Then the default values apply.
 */
export function worktreeHandlers(service: GitWorktreeService): Record<string, (...params: unknown[]) => unknown> {
    const handlers: Record<string, (...params: unknown[]) => unknown> = {};
    for (const name of WORKTREE_METHODS) {
        const method = service[name] as (...params: unknown[]) => unknown;
        handlers[worktreeMethod(name)] = (...params) => method.apply(service, fromWire(params));
    }
    return handlers;
}

export interface BulkLimits {
    /** The largest result on the main channel. */
    inlineBytes: number;
    /** The largest result. */
    maxBytes: number;
}

const DEFAULT_LIMITS: BulkLimits = { inlineBytes: MAX_INLINE_RESULT_BYTES, maxBytes: MAX_RESULT_BYTES };

/**
 * The bulk files of the large results (`docs/ssh-hosts-design.md`, section 5). The app reads a bulk file with a second
 * `ssh` command and then removes it. The store removes the files that are older than `BULK_FILE_MAX_AGE_MS`, for
 * example after the app lost the link.
 */
export class BulkStore {
    private lastSweep = 0;

    constructor(
        private readonly folder: string,
        private readonly limits: BulkLimits = DEFAULT_LIMITS
    ) {}

    /**
     * Returns the result for the wire. A small result goes in the answer. A large result goes in a new bulk file.
     * @throws An `Error` when the JSON of the result is larger than the limit.
     */
    async wrap(value: unknown, method: string): Promise<RemoteResult> {
        if (value === undefined) return {};
        const json = JSON.stringify(value);
        const bytes = Buffer.byteLength(json);
        if (bytes <= this.limits.inlineBytes) return { value };
        if (bytes > this.limits.maxBytes) {
            const mb = (count: number) => Math.ceil(count / (1024 * 1024));
            throw new Error(`The result of ${method} is ${mb(bytes)} MB. The limit for one result is ${mb(this.limits.maxBytes)} MB.`);
        }
        await this.sweep();
        const id = randomBytes(16).toString('hex');
        await writeFile(join(this.folder, `${id}.json`), json, { mode: 0o600, flag: 'wx' });
        return { bulk: { id, bytes } };
    }

    /**
     * Returns the params of a request. Small params come in the request. Large params are in a bulk file (`BulkParams`):
     * the function reads the file and removes it.
     * @throws An `Error` when the reference is not valid, or when the bulk file is missing or not complete.
     */
    async params(params: unknown[]): Promise<unknown[]> {
        const [first] = params;
        if (params.length !== 1 || !first || typeof first !== 'object' || !('bulk' in first)) return params;
        const { id, bytes } = (first as { bulk: { id?: unknown; bytes?: unknown } | null }).bulk ?? {};
        if (typeof id !== 'string' || !BULK_ID_PATTERN.test(id)) throw new Error('The ID of the large request is not valid. Try again.');
        const file = join(this.folder, `${id}.json`);
        try {
            const info = await stat(file).catch(() => undefined);
            if (!info || info.size !== bytes || info.size > this.limits.maxBytes) {
                throw new Error('The data of the large request on the host is missing or not complete. Try again.');
            }
            const value = JSON.parse(await readFile(file, 'utf8')) as unknown;
            if (!Array.isArray(value)) throw new Error('The data of the large request is not a list of params. Try again.');
            return value;
        } finally {
            await rm(file, { force: true });
        }
    }

    /** Removes the old bulk files. It runs at most one time each minute. The daemon also calls it on a timer. */
    async sweep(now = Date.now()): Promise<void> {
        if (now - this.lastSweep < 60_000) return;
        this.lastSweep = now;
        const names = await readdir(this.folder).catch(() => [] as string[]);
        await Promise.all(
            names.map(async name => {
                const file = join(this.folder, name);
                const info = await stat(file).catch(() => undefined);
                if (info && now - info.mtimeMs > BULK_FILE_MAX_AGE_MS) await rm(file, { force: true });
            })
        );
    }
}

/**
 * Returns the request handlers of a group whose params and results can be large (`git/`, `checkpoints/`, and `files/`).
 * Only the methods of the allow list get a handler. Each handler accepts `BulkParams` and sends a `RemoteResult`.
 */
export function resultHandlers<N extends string>(
    names: readonly N[],
    methodName: (name: N) => string,
    target: Record<N, unknown>,
    bulk: BulkStore
): Record<string, (...params: unknown[]) => Promise<RemoteResult>> {
    const handlers: Record<string, (...params: unknown[]) => Promise<RemoteResult>> = {};
    for (const name of names) {
        const method = target[name] as (...params: unknown[]) => unknown;
        const wire = methodName(name);
        handlers[wire] = async (...params) => bulk.wrap(await method.apply(target, fromWire(await bulk.params(params))), wire);
    }
    return handlers;
}

/**
 * Returns the trash of the host for `GitChangesService`. A Linux host has no Trash of the desktop, so the function moves
 * the file to `<folder>/<time>-<random>/<name>`. `pruneTrash` removes these folders after a few days.
 */
export function hostTrash(folder: string): (file: string) => Promise<void> {
    return async file => {
        const box = join(folder, `${Date.now()}-${randomBytes(4).toString('hex')}`);
        await mkdir(box, { recursive: true, mode: 0o700 });
        const target = join(box, basename(file));
        try {
            await rename(file, target);
        } catch (error) {
            // The file is on another file system. Copy it, and then remove it.
            if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
            await cp(file, target, { recursive: true });
            await rm(file, { recursive: true, force: true });
        }
    };
}

/** Removes the folders of the trash that are older than `maxAgeMs`. The name of each folder starts with its time. */
export async function pruneTrash(folder: string, now = Date.now(), maxAgeMs = TRASH_MAX_AGE_MS): Promise<void> {
    const names = await readdir(folder).catch(() => [] as string[]);
    await Promise.all(
        names.filter(name => now - (Number(name.split('-')[0]) || 0) > maxAgeMs).map(name => rm(join(folder, name), { recursive: true, force: true }))
    );
}

/**
 * Removes the old bulk files and the old trash folders at each interval, because a daemon can run for weeks. An unread
 * bulk file or a discarded file can contain secrets. The timer does not keep the process alive.
 * @returns A function that stops the timer.
 */
export function startCleanupTimer(bulk: BulkStore, trash: string, intervalMs = BULK_FILE_MAX_AGE_MS): () => void {
    const timer = setInterval(() => {
        void bulk.sweep().catch(() => undefined);
        void pruneTrash(trash).catch(() => undefined);
    }, intervalMs);
    timer.unref();
    return () => clearInterval(timer);
}

/**
 * Returns the file methods of the runtime (`FILE_METHODS`) for the file service of the host. Each method checks that the
 * root is an absolute path. The `confined` `FileService` then keeps the real path of each file in the root. `readRange`
 * gives the bytes as base64, because JSON has no bytes. `listDirectory` records the folder as an open folder of the
 * explorer, and `readFile` records the folder of the file. So the poll of the file watch can check them
 * (`FileWatchService.listed`).
 */
export function hostFileTarget(service: FileService, watches: Pick<FileWatchService, 'listed'>): Record<FileMethodName, (...params: never[]) => unknown> {
    const target = {} as Record<FileMethodName, (...params: unknown[]) => unknown>;
    for (const name of FILE_METHODS) {
        const method = service[name] as (...params: unknown[]) => unknown;
        target[name] = (root, ...rest) => {
            if (typeof root !== 'string' || !isAbsolute(root)) throw new Error('The root must be an absolute path on the host.');
            return method.call(service, root, ...rest);
        };
    }
    const listDirectory = target.listDirectory;
    target.listDirectory = async (root, directory) => {
        const entries = await listDirectory(root, directory);
        watches.listed(root as string, typeof directory === 'string' ? directory : '');
        return entries;
    };
    const readFile = target.readFile;
    target.readFile = async (root, file, ...rest) => {
        const content = await readFile(root, file, ...rest);
        watches.listed(root as string, posix.dirname(String(file)));
        return content;
    };
    const readRange = target.readRange;
    target.readRange = async (...params) => ((await readRange(...params)) as Buffer).toString('base64');
    return target;
}

/** Returns the login shell of the user, or undefined when the system does not tell it. */
function loginShell(): string | undefined {
    try {
        return userInfo().shell ?? undefined;
    } catch {
        return undefined;
    }
}

/**
 * Returns the environment of a new session on the host: the environment of the daemon, the variables of the app, and
 * the shell integration of the host. The app does not know the shell, the PATH, and the home folder of the host, so
 * the daemon adds them. The hook variables come from the terminal manager.
 *
 * The folder of the `shipwarden` command (`RuntimePaths.bin`) is at the start of the PATH, so an agent can run
 * `shipwarden` on the host. A login profile that sets the PATH again can remove it. The full path then still works.
 *
 * `SSH_AUTH_SOCK` is the agent link of the host entry that starts the session (`agentLink` of the `AGENT_KEY_ENV`
 * value of the app, see `agentSocketLink`). A session without a key gets no `SSH_AUTH_SOCK`. The daemon never gives
 * its own value: that socket is from the SSH session that started the daemon, and it stops to work when that SSH
 * session ends.
 */
export function remoteSessionEnv(
    daemon: NodeJS.ProcessEnv,
    fromApp: NodeJS.ProcessEnv,
    shellIntegration: ShellIntegration,
    home: string,
    agentLink: (key: string) => string,
    shellOf: () => string | undefined = loginShell
): NodeJS.ProcessEnv {
    const base: NodeJS.ProcessEnv = {
        ...daemon,
        HOME: daemon.HOME || home,
        SHELL: daemon.SHELL || shellOf() || '/bin/sh',
        ...fromApp
    };
    const key = fromApp[AGENT_KEY_ENV];
    delete base[AGENT_KEY_ENV];
    delete base.SSH_AUTH_SOCK;
    if (key) base.SSH_AUTH_SOCK = agentLink(key);
    const bin = runtimePaths(home).bin;
    const path = base.PATH ?? '';
    if (!path.split(':').includes(bin)) base.PATH = path ? `${bin}:${path}` : bin;
    return { ...base, ...shellIntegrationEnv(base, shellIntegration) };
}

/**
 * Starts the daemon of the runtime: the PTY host server, the hook server, the worktree methods, the git changes methods,
 * the checkpoint methods, the files of the worktrees and their watches, the language servers, the agent files, the MCP
 * config files, the relay socket, and the config of the `shipwarden` command (`docs/ssh-hosts-design.md`, sections 4, 5, and 7). Each app must send the token of the token file in `hello`. The
 * relay socket `relay-<buildId>.sock` is in the folder of the daemon socket.
 * @throws An `Error` when another daemon listens on the socket, when the socket folder is not safe, or when the token
 * file is missing or not safe.
 */
export async function startRuntimeDaemon(options: RuntimeDaemonOptions): Promise<PtyHostServer> {
    const uid = options.uid ?? currentUid();
    const paths = runtimePaths(options.home);
    ensurePrivateFolder(paths.root, uid);
    ensurePrivateFolder(dirname(options.socketPath), uid);
    // Stop now when the token file is not correct. Else no app can connect.
    readTokenFile(paths.token, uid);
    mkdirSync(paths.agents, { recursive: true });
    ensurePrivateFolder(paths.bulk, uid);
    ensurePrivateFolder(paths.trash, uid);
    const bulk = new BulkStore(paths.bulk);
    void bulk.sweep();
    void pruneTrash(paths.trash);

    const hookPaths = hookSettingsPaths(paths.agents);
    const shellIntegration: ShellIntegration = { hookSettingsPath: hookPaths.claude, geminiHookSettingsPath: hookPaths.gemini };
    writeAgentHookFiles(hookPaths, shellIntegration, paths.agents);
    const swrPath = options.swrPath ?? join(dirname(process.argv[1] ?? ''), 'bin', 'swr');
    const mcpFiles = new McpConfigFiles({
        folder: paths.mcp,
        swrPath,
        geminiHookSettingsPath: hookPaths.gemini,
        uid
    });
    void mcpFiles.prune();
    // The app ID from the `hello` of the app that sent the current request. `mcp/writeConfig` records it with the token.
    const requestApp = new AsyncLocalStorage<string | undefined>();
    const relayPath = relaySocketPath(options.socketPath, options.buildId);
    // The daemon gets no SHIPWARDEN_CLI_CONFIG, so the file is always ~/.shipwarden/cli.json.
    const cli = new HostCliConfig({
        configPath: cliConfigPath(options.home, {}),
        socketPath: relayPath,
        binFolder: paths.bin,
        swrPath,
        version: options.version ?? options.buildId
    });
    // The transcript readers of the app read only the files in the data folders of the agents. The daemon gets few
    // variables, and often only the shell profile sets CLAUDE_CONFIG_DIR and CODEX_HOME. So the daemon also reads them
    // from the login shell, where the agents start.
    const envs = options.env ? [options.env] : [process.env, await (options.loginEnv ?? readLoginAgentEnv)().catch(() => ({}))];
    const agentFiles = new AgentFilesService(mergeAgentRoots(...envs.map(env => agentDataRoots(options.home, env))));
    // A file that the explorer deletes goes to the trash of the host, as a file of `git/discard`.
    const fileWatches = new FileWatchService();
    const fileTarget = hostFileTarget(new FileService(hostTrash(paths.trash), { confined: true }), fileWatches);
    // The app uploads the language servers into this folder. The resolvers look there first, and then in the PATH.
    setManagedFolder(paths.languageServers);
    const lsp = new LspService({ bulk, loginPath: options.loginPath ?? (() => readLoginPath()) });
    const writeCli = () => void cli.write().catch(error => console.log(`The config of the shipwarden command was not written: ${String(error)}`));
    // At each hello of a current app, also a ping, the daemon takes the file again when the file is missing or when the
    // daemon in the file has no app, for example after the daemon of a different build stopped.
    let ensuring = false;
    const ensureCli = () => {
        if (ensuring) return;
        ensuring = true;
        void cli
            .ensure(socket => relayHasApp(socket))
            .catch(error => console.log(`The config of the shipwarden command was not written: ${String(error)}`))
            .finally(() => {
                ensuring = false;
            });
    };

    const server = new PtyHostServer({
        socketPath: options.socketPath,
        buildId: options.buildId,
        idleMs: options.idleMs,
        startupGraceMs: options.startupGraceMs,
        helloTimeoutMs: options.helloTimeoutMs,
        onIdle: options.onIdle,
        // The `shipwarden` command uses the daemon of the newest app. Only the link of an app to its current daemon sends
        // `cli`. So an outdated daemon does not write the files, and its `cli.remove()` does not remove the file of the
        // current daemon.
        onAppReady: params => {
            if (params?.cli === true) writeCli();
        },
        onHello: params => {
            if (params?.cli === true) ensureCli();
        },
        // Read the file at each hello, so a new install can change the token without a restart.
        token: () => readTokenFile(paths.token, uid),
        helloExtra: (): Omit<RuntimeHello, keyof PtyHostHello> => ({
            platform: `${process.platform}-${process.arch}`,
            home: options.home,
            shellIntegration,
            agentRoots: agentFiles.roots,
            now: (options.now ?? Date.now)()
        }),
        // The `shipwarden` command of a session sends the app ID of the entry that started it, so the relay selects that
        // entry when one app has two entries for this host.
        sessionEnv: (env, context) => {
            const result = remoteSessionEnv(process.env, env, shellIntegration, options.home, key => agentSocketLink(options.socketPath, key));
            delete result[CLI_APP_ID_ENV];
            if (context.appId) result[CLI_APP_ID_ENV] = context.appId;
            return result;
        },
        // Git gets the agent link of the app that sent the request. Without agent forwarding, git gets no agent.
        runMethod: (context, run) =>
            requestApp.run(context.appId, () => gitAgentSocket.run(context.agentKey ? agentSocketLink(options.socketPath, context.agentKey) : undefined, run)),
        methods: {
            ...worktreeHandlers(options.worktrees ?? new GitWorktreeService()),
            ...resultHandlers(CHANGES_METHODS, changesMethod, options.changes ?? new GitChangesService(hostTrash(paths.trash)), bulk),
            ...resultHandlers(CHECKPOINT_METHODS, checkpointMethod, checkpointApi, bulk),
            [McpConfigMethods.write]: params => mcpFiles.write(params as Parameters<McpConfigFiles['write']>[0], requestApp.getStore()),
            [McpConfigMethods.remove]: configFile => mcpFiles.remove(configFile),
            [AgentFileMethods.stat]: file => agentFiles.stat(file),
            [AgentFileMethods.readRange]: async (file, start, length) => bulk.wrap(await agentFiles.readRange(file, start, length), AgentFileMethods.readRange),
            [AgentFileMethods.list]: async folder => bulk.wrap(await agentFiles.list(folder), AgentFileMethods.list),
            [AgentFileMethods.copy]: (source, target) => agentFiles.copy(source, target),
            ...resultHandlers(FILE_METHODS, fileMethod, fileTarget, bulk)
        },
        appMethods: {
            [AgentFileMethods.watch]: (app, file) => agentFiles.watch(app, file),
            [AgentFileMethods.unwatch]: (app, file) => agentFiles.unwatch(app, file),
            [FileWatchMethods.watch]: (app, root) => fileWatches.watch(app, root),
            [FileWatchMethods.unwatch]: (app, root) => fileWatches.unwatch(app, root),
            [LspMethods.resolve]: (_app, languageId, root) => lsp.resolve(languageId, root),
            [LspMethods.start]: (app, params) => lsp.start(app, params),
            [LspMethods.send]: (app, ...params) => lsp.send(app, params),
            [LspMethods.stop]: (app, id) => lsp.stop(app, id)
        }
    });
    await server.start();
    // The agents on the host reach the MCP server and the CLI server of the apps through this socket. A token is valid
    // only in the app that issued it, so an MCP message goes to that app. When that app is not connected, the agent
    // gets the "not connected" error. A token without a record (from an older app) goes to the newest app, as each CLI
    // request: the daemon checks the CLI token itself.
    const relay = new RelayServer({
        socketPath: relayPath,
        app: (mcpToken, cliApp) => {
            // A CLI request goes to the entry of its session. When that entry is not connected, it goes to the newest app.
            if (cliApp) return server.appById(cliApp) ?? server.newestApp();
            const appId = mcpToken ? mcpFiles.appOf(mcpToken) : undefined;
            return appId ? server.appById(appId) : server.newestApp();
        },
        cliToken: cli.token
    });
    try {
        await relay.start();
    } catch (error) {
        server.stop();
        throw error;
    }
    // The first write finishes before the start, so the CLI works as soon as the daemon runs.
    await cli.write().catch(error => console.log(`The config of the shipwarden command was not written: ${String(error)}`));
    const stopCleanup = startCleanupTimer(bulk, paths.trash);
    const pruneTimer = setInterval(() => void mcpFiles.prune().catch(() => undefined), MCP_PRUNE_INTERVAL_MS);
    pruneTimer.unref();
    const stopServer = server.stop.bind(server);
    server.stop = () => {
        stopCleanup();
        clearInterval(pruneTimer);
        agentFiles.dispose();
        fileWatches.dispose();
        lsp.dispose();
        relay.stop();
        cli.remove();
        stopServer();
    };
    return server;
}
