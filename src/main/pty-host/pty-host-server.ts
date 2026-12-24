import { timingSafeEqual } from 'crypto';
import { chmodSync, unlinkSync } from 'fs';
import { connect, createServer, type Server, type Socket } from 'net';
import { createMessageConnection, ErrorCodes, ResponseError, SocketMessageReader, SocketMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node';
import { agentStateFromHook } from '@shared/agents';
import type { CreateTerminalOptions } from '@shared/terminal';
import { HookServer } from '../agents/hook-server';
import { TerminalManager } from '../terminal/terminal-manager';
import {
    HostEvents,
    HostMethods,
    PTY_HOST_PROTOCOL,
    hookSocketPath,
    type PtyHostCreateParams,
    type PtyHostHello,
    type PtyHostShutdownParams,
    type PtyHostShutdownResult
} from './protocol';

export interface PtyHostServerOptions {
    socketPath: string;
    buildId: string;
    /** The time that the host waits with no app and no running session before it calls `onIdle`. */
    idleMs?: number;
    /** The time that a new host waits for the first app. The app that started the host connects in this time. */
    startupGraceMs?: number;
    /** Called when the host has nothing to do, or when an app asks it to stop. The host process then exits. */
    onIdle(reason: string): void;
    /**
     * Returns the token that each app must send in `hello`. The runtime on an SSH host sets it.
     * Without this option, the host accepts each app that can open the socket.
     * @throws An `Error` when the host cannot read the token. The `hello` call then fails.
     */
    token?(): string;
    /**
     * The time that an app has to send a correct `hello` when the host has a token. The host then closes the connection.
     * The default is 10 seconds.
     */
    helloTimeoutMs?: number;
    /** Returns more fields for the `hello` answer. */
    helloExtra?(): Record<string, unknown>;
    /**
     * Called when an app can use the host: after its first correct `hello`, or at the connect when the host has no
     * token. It gets the params of that `hello`. Without a token, it gets undefined. The runtime on an SSH host writes
     * the config file of the `shipwarden` command again when the params have `cli: true`.
     */
    onAppReady?(params: PtyHostHelloParams | undefined): void;
    /**
     * Called after each correct `hello` of an app, also a ping and the first `hello` (after `onAppReady`). The runtime
     * on an SSH host checks the config file of the `shipwarden` command when the params have `cli: true`.
     */
    onHello?(params: PtyHostHelloParams | undefined): void;
    /**
     * Returns the environment of a new session from the environment that the app sent. Without this option, the
     * session gets the environment of the app. The runtime on an SSH host adds its own environment: the app does not
     * know the shell, the PATH, and the home folder of the host. `context` has the facts of the app that creates the
     * session.
     */
    sessionEnv?(env: NodeJS.ProcessEnv, context: PtyHostRequestContext): NodeJS.ProcessEnv;
    /** More requests, for example `worktrees/list`. Each handler gets the params of the request as arguments. */
    methods?: Readonly<Record<string, (...params: unknown[]) => unknown>>;
    /**
     * Runs each request of `methods`. It gets the facts of the app that sent the request. Without this option, the
     * handler runs directly. The runtime on an SSH host uses it to give git the SSH agent of the app.
     */
    runMethod?(context: PtyHostRequestContext, run: () => unknown): unknown;
    /**
     * More requests whose handler needs the connection of the app, for example a watch that sends events to that app
     * only. Each handler gets the connection first, then the params of the request.
     */
    appMethods?: Readonly<Record<string, (app: MessageConnection, ...params: unknown[]) => unknown>>;
}

/** The facts of the app that sent a request of `methods`. */
export interface PtyHostRequestContext {
    /** The agent key from the `hello` of the app. Undefined when the app has no agent forwarding. */
    agentKey?: string;
    /** The app ID from the `hello` of the app. Undefined when the app did not send one, for example an older app. */
    appId?: string;
}

/** The params of `hello` when the host has a token. */
export interface PtyHostHelloParams {
    token?: string;
    /**
     * The key of the SSH agent link of the app (`agentSocketLink`). The app sends it only when agent forwarding is on.
     * The requests of `methods` on this connection then get it.
     */
    agentKey?: string;
    /**
     * The stable ID of the app (the install ID of its data folder). It does not change after a reconnect or a restart.
     * The requests of `methods` on this connection get it, and `appById` finds the connection.
     */
    appId?: string;
    /**
     * True when the app uses this daemon as its current daemon. Then the `shipwarden` command of the host uses this
     * daemon. The link of the app to an outdated daemon does not send it. So an outdated daemon does not take the
     * command from the current daemon.
     */
    cli?: boolean;
    /**
     * True when the background helper of the app connects, not the app. The helper cannot answer the MCP messages and the
     * CLI requests, so `newestApp` and `appById` do not return its connection. The agents then get the "not connected"
     * error while only the helper is connected. An older host ignores the field.
     */
    background?: boolean;
}

/** Returns true when the two tokens are equal. The time of the check does not depend on the content. */
function sameToken(actual: unknown, expected: string): boolean {
    if (typeof actual !== 'string' || !expected) {
        return false;
    }
    const a = Buffer.from(actual);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
}

/** Returns true when a process listens on the socket. */
function socketIsLive(socketPath: string): Promise<boolean> {
    return new Promise(resolve => {
        const socket = connect(socketPath);
        socket.once('connect', () => {
            socket.destroy();
            resolve(true);
        });
        socket.once('error', () => resolve(false));
    });
}

/**
 * The server of the PTY host. It keeps the terminal processes and the agent hook server
 * in a process that is not the app, so agents continue to run when the app quits.
 * Each app connects through a Unix socket and gets the events of all sessions.
 */
export class PtyHostServer {
    /** The apps that can get the events. With a token, an app gets into this set only after a correct `hello`. */
    private readonly clients = new Set<MessageConnection>();
    /** The apps that did not send a correct `hello` yet. They get no events. */
    private readonly pending = new Set<MessageConnection>();
    /** The app ID of each app that sent one in `hello`. */
    private readonly appIds = new Map<MessageConnection, string>();
    /** The connections of background helpers (`PtyHostHelloParams.background`). They get the events, but no relay requests. */
    private readonly backgroundClients = new Set<MessageConnection>();
    private readonly terminals: TerminalManager;
    private readonly hookServer: HookServer;
    private server: Server | undefined;
    private idleTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(private readonly options: PtyHostServerOptions) {
        this.terminals = new TerminalManager({
            data: (id, data, seq) => this.broadcast(HostEvents.data, { id, data, seq }),
            exit: (id, exitCode) => {
                this.broadcast(HostEvents.exit, { id, exitCode });
                this.checkIdle();
            },
            agentState: (id, update) => this.broadcast(HostEvents.agentState, { id, ...update }),
            commandEnd: (id, exitCode) => this.broadcast(HostEvents.commandEnd, { id, exitCode })
        });
        this.hookServer = new HookServer((sessionId, event, payload) => {
            if (event === 'Notification') {
                // The fields of a notification decide between "needs input" and "idle". The log helps when an agent version changes them.
                console.log(`[agents] Notification for ${sessionId}: type=${String(payload.notification_type)} message=${String(payload.message)}`);
            }
            const change = agentStateFromHook(event, payload, this.terminals.agentState(sessionId));
            if (change) {
                this.terminals.setAgentState(sessionId, change);
            }
        });
    }

    /**
     * Starts the hook server and listens on the socket.
     * Throws an error when another host already listens on the socket.
     */
    async start(): Promise<void> {
        if (await socketIsLive(this.options.socketPath)) {
            throw new Error(`Another PTY host listens on ${this.options.socketPath}.`);
        }
        try {
            // A host that stopped without cleanup leaves its socket file.
            unlinkSync(this.options.socketPath);
        } catch {
            // There was no socket file.
        }
        try {
            this.terminals.setHookEnvironment(await this.hookServer.start(hookSocketPath(this.options.socketPath)));
        } catch (error) {
            // Without the hook server, agents still run. ShipWarden then shows no agent state.
            console.warn(`[agents] The hook server did not start: ${error instanceof Error ? error.message : String(error)}`);
        }
        await new Promise<void>((resolve, reject) => {
            const server = createServer(socket => this.accept(socket));
            server.once('error', reject);
            server.listen(this.options.socketPath, () => {
                chmodSync(this.options.socketPath, 0o600);
                this.server = server;
                resolve();
            });
        });
        this.checkIdle(this.options.startupGraceMs ?? 30_000);
    }

    /** Stops all sessions and closes the socket. */
    stop(): void {
        clearTimeout(this.idleTimer);
        this.terminals.killAll();
        this.hookServer.stop();
        this.clients.forEach(client => client.dispose());
        this.clients.clear();
        this.pending.forEach(client => client.dispose());
        this.pending.clear();
        this.server?.close();
        this.server = undefined;
    }

    /**
     * Returns the connection of the newest app with a correct `hello`, or undefined when no app is connected. The runtime
     * on an SSH host sends the relay requests on it.
     */
    newestApp(): MessageConnection | undefined {
        return [...this.clients].filter(client => !this.backgroundClients.has(client)).at(-1);
    }

    /**
     * Returns the connection of the newest app with a correct `hello` and this app ID, or undefined when that app is not
     * connected.
     */
    appById(appId: string): MessageConnection | undefined {
        return [...this.clients].filter(client => this.appIds.get(client) === appId && !this.backgroundClients.has(client)).at(-1);
    }

    private accept(socket: Socket): void {
        const connection = createMessageConnection(new SocketMessageReader(socket), new SocketMessageWriter(socket));
        clearTimeout(this.idleTimer);

        // With a token, the app must send a correct `hello` before each other call and before it gets the events.
        let authorized = !this.options.token;
        let helloTimer: ReturnType<typeof setTimeout> | undefined;
        const context: PtyHostRequestContext = {};
        if (authorized) {
            this.clients.add(connection);
            this.options.onAppReady?.(undefined);
        } else {
            this.pending.add(connection);
            // An app that does not send a correct hello in this time loses the connection.
            helloTimer = setTimeout(() => socket.destroy(), this.options.helloTimeoutMs ?? 10_000);
        }
        const guard =
            <A extends unknown[], R>(handler: (...args: A) => R) =>
            (...args: A): R => {
                if (!authorized) {
                    throw new ResponseError(ErrorCodes.InvalidRequest, 'Send "hello" with the token first.');
                }
                return handler(...args);
            };
        const guardNotification =
            <A extends unknown[]>(handler: (...args: A) => void) =>
            (...args: A): void => {
                if (authorized) {
                    handler(...args);
                }
            };

        connection.onRequest(HostMethods.hello, (params?: PtyHostHelloParams): PtyHostHello => {
            const agentKey = params?.agentKey;
            const appId = params?.appId;
            if (this.options.token) {
                if (!sameToken(params?.token, this.options.token())) {
                    // Close the connection after the answer. A wrong token gets no second try on the same connection.
                    setTimeout(() => socket.destroy(), 50);
                    throw new ResponseError(ErrorCodes.InvalidRequest, 'The token is not correct.');
                }
                if (params?.background === true) this.backgroundClients.add(connection);
                if (!authorized) {
                    authorized = true;
                    clearTimeout(helloTimer);
                    this.pending.delete(connection);
                    this.clients.add(connection);
                    this.options.onAppReady?.(params);
                }
            }
            // A hello without a key (for example a ping) keeps the key of an earlier hello.
            if (typeof agentKey === 'string' && agentKey) context.agentKey = agentKey;
            if (typeof appId === 'string' && appId) {
                context.appId = appId;
                this.appIds.set(connection, appId);
            }
            this.options.onHello?.(params);
            return {
                ...this.options.helloExtra?.(),
                protocol: PTY_HOST_PROTOCOL,
                buildId: this.options.buildId,
                pid: process.pid,
                liveSessions: this.terminals.liveCount(),
                apps: this.clients.size + this.pending.size
            };
        });
        connection.onRequest(
            HostMethods.create,
            guard(({ options, env }: PtyHostCreateParams) =>
                this.terminals.create(options as CreateTerminalOptions, this.options.sessionEnv ? this.options.sessionEnv(env ?? {}, context) : env)
            )
        );
        connection.onRequest(
            HostMethods.list,
            guard(() => this.terminals.list())
        );
        connection.onRequest(
            HostMethods.replay,
            guard((id: string) => this.terminals.replay(id))
        );
        connection.onRequest(
            HostMethods.kill,
            guard((id: string) => {
                this.terminals.kill(id);
                this.checkIdle();
            })
        );
        connection.onRequest(
            HostMethods.killWorktree,
            guard((worktreePath: string) => {
                this.terminals.killWorktree(worktreePath);
                this.checkIdle();
            })
        );
        connection.onRequest(
            HostMethods.shutdown,
            guard((params?: PtyHostShutdownParams): PtyHostShutdownResult => {
                // Without params, vscode-jsonrpc gives the cancellation token here. It has none of these fields.
                const others = this.clients.size - (this.clients.has(connection) ? 1 : 0) + this.pending.size;
                if (params?.onlyIfAlone === true && others > 0) {
                    return { stopped: false, reason: `${others} other apps are connected.` };
                }
                const live = this.terminals.liveCount();
                if (params?.onlyIfNoSessions === true && live > 0) {
                    return { stopped: false, reason: `${live} sessions are running.` };
                }
                // Answer first. Then stop, so the app gets the answer.
                setTimeout(() => this.options.onIdle(`An app asked the host to stop. ${live} running sessions stop.`), 50);
                return { stopped: true };
            })
        );
        connection.onNotification(
            HostMethods.write,
            guardNotification((id: string, data: string) => this.terminals.write(id, data))
        );
        connection.onNotification(
            HostMethods.resize,
            guardNotification((id: string, cols: number, rows: number) => this.terminals.resize(id, cols, rows))
        );
        for (const [method, handler] of Object.entries(this.options.methods ?? {})) {
            // vscode-jsonrpc adds a cancellation token as the last argument. The handler does not get it.
            connection.onRequest(
                method,
                guard((...args: unknown[]) => {
                    const run = () => handler(...args.slice(0, -1));
                    return this.options.runMethod ? this.options.runMethod({ ...context }, run) : run();
                })
            );
        }
        for (const [method, handler] of Object.entries(this.options.appMethods ?? {})) {
            connection.onRequest(
                method,
                guard((...args: unknown[]) => handler(connection, ...args.slice(0, -1)))
            );
        }

        const remove = () => {
            clearTimeout(helloTimer);
            const known = this.pending.delete(connection);
            this.appIds.delete(connection);
            this.backgroundClients.delete(connection);
            if (this.clients.delete(connection) || known) {
                connection.dispose();
                this.checkIdle();
            }
        };
        connection.onClose(remove);
        connection.onError(() => remove());
        socket.on('close', remove);
        connection.listen();
    }

    private broadcast(method: string, params: object): void {
        for (const client of this.clients) {
            client.sendNotification(method, params).catch(() => undefined);
        }
    }

    /** Starts the idle timer when no app is connected and no session has a running process. */
    private checkIdle(delayMs = this.options.idleMs ?? 10_000): void {
        clearTimeout(this.idleTimer);
        // `stop` ends the sessions, and their exits come after it. A stopped server is not idle.
        if (!this.server) return;
        // An app that waits for hello also counts. The hello timer closes it within a short time.
        if (this.clients.size > 0 || this.pending.size > 0 || this.terminals.liveCount() > 0) {
            return;
        }
        this.idleTimer = setTimeout(() => this.options.onIdle('No app is connected and no session runs.'), delayMs);
    }
}
