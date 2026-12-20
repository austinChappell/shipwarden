import { mkdirSync } from 'fs';
import { userInfo } from 'os';
import { dirname } from 'path';
import { hookSettingsPaths, writeAgentHookFiles } from '../agents/hook-files';
import { shellIntegrationEnv, type ShellIntegration } from '../agents/shell-integration';
import type { PtyHostHello } from '../pty-host/protocol';
import { PtyHostServer } from '../pty-host/pty-host-server';
import { GitWorktreeService } from '../worktrees/git-worktree-service';
import { currentUid, ensurePrivateFolder, readTokenFile } from './files';
import { AGENT_KEY_ENV, agentSocketLink, runtimePaths, WORKTREE_METHODS, worktreeMethod, type RuntimeHello } from './protocol';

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
}

/**
 * Returns the request handlers of the worktree group. Only the methods of the allow list get a handler.
 * JSON has no `undefined`, so the handlers change each `null` argument to `undefined`. Then the default values apply.
 */
export function worktreeHandlers(service: GitWorktreeService): Record<string, (...params: unknown[]) => unknown> {
    const handlers: Record<string, (...params: unknown[]) => unknown> = {};
    for (const name of WORKTREE_METHODS) {
        const method = service[name] as (...params: unknown[]) => unknown;
        handlers[worktreeMethod(name)] = (...params) =>
            method.apply(
                service,
                params.map(param => (param === null ? undefined : param))
            );
    }
    return handlers;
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
    return { ...base, ...shellIntegrationEnv(base, shellIntegration) };
}

/**
 * Starts the daemon of the runtime: the PTY host server, the hook server, and the worktree methods
 * (`docs/ssh-hosts-design.md`, sections 4 and 7). Each app must send the token of the token file in `hello`.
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

    const hookPaths = hookSettingsPaths(paths.agents);
    const shellIntegration: ShellIntegration = { hookSettingsPath: hookPaths.claude, geminiHookSettingsPath: hookPaths.gemini };
    writeAgentHookFiles(hookPaths, shellIntegration, paths.agents);

    const server = new PtyHostServer({
        socketPath: options.socketPath,
        buildId: options.buildId,
        idleMs: options.idleMs,
        startupGraceMs: options.startupGraceMs,
        helloTimeoutMs: options.helloTimeoutMs,
        onIdle: options.onIdle,
        // Read the file at each hello, so a new install can change the token without a restart.
        token: () => readTokenFile(paths.token, uid),
        helloExtra: (): Omit<RuntimeHello, keyof PtyHostHello> => ({
            platform: `${process.platform}-${process.arch}`,
            home: options.home,
            shellIntegration
        }),
        sessionEnv: env => remoteSessionEnv(process.env, env, shellIntegration, options.home, key => agentSocketLink(options.socketPath, key)),
        methods: worktreeHandlers(options.worktrees ?? new GitWorktreeService())
    });
    await server.start();
    return server;
}
