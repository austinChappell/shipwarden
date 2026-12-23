import { chmodSync, mkdirSync, unlinkSync } from 'fs';
import { connect, createServer, type Server, type Socket } from 'net';
import { dirname } from 'path';
import { createMessageConnection, SocketMessageReader, SocketMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node';
import { normalizeRemoteSettings, type RemoteSnapshot, type RemoteStartOptions, type RemoteStartResult } from '@shared/remote';
import type { AgentState } from '@shared/agents';
import type { TerminalReplay, TerminalSession } from '@shared/terminal';
import type { RemoteServer } from '../remote/remote-server';
import type { HostSessionList } from './host-sessions';
import {
    AppMethods,
    HELPER_PROTOCOL,
    HelperMethods,
    type AnswerRunParams,
    type ApproveParams,
    type DevicePermissionsParams,
    type HelperHello
} from './protocol';

/** The app does not answer a request in this time. The helper then uses its own data. */
const APP_TIMEOUT_MS = 20_000;
/** A start makes a worktree (with a fetch) and waits for the agent, so it can take a few minutes. */
const APP_START_TIMEOUT_MS = 3 * 60_000;
/** The list of the sessions on the hosts. The app waits at most 3 seconds for a host, and the local agents wait for this list. */
const APP_SESSIONS_TIMEOUT_MS = 5000;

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

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('The app did not answer.')), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export interface HelperServerOptions {
    socketPath: string;
    buildId: string;
    remote: RemoteServer;
    /** Receives the terminal size that the page sent. */
    onResize(id: string, cols: number, rows: number): void;
    /**
     * Called with true at the first `hello` of an app, before the answer, and with false when the last of these apps
     * disconnects. A connection without a `hello` (for example the check of a second helper) does not count.
     */
    onAppConnected?(connected: boolean): void;
}

/**
 * The control socket of the background helper. The app connects to it, sends the phone settings and the requests of
 * the settings page, and answers the requests that need the app (the pull requests).
 * The socket file has mode 0600, so only the user can connect. This is the same as the PTY host socket.
 */
export class HelperServer {
    private server: Server | undefined;
    /** The connected apps. The last one answers the requests of the helper. */
    private readonly apps: MessageConnection[] = [];
    /** The apps that sent a `hello`. */
    private readonly greeted = new Set<MessageConnection>();

    constructor(private readonly options: HelperServerOptions) {}

    async start(): Promise<void> {
        const { socketPath } = this.options;
        if (await socketIsLive(socketPath)) {
            throw new Error(`Another helper listens on ${socketPath}.`);
        }
        try {
            unlinkSync(socketPath);
        } catch {
            // There was no socket file.
        }
        mkdirSync(dirname(socketPath), { recursive: true });
        await new Promise<void>((resolve, reject) => {
            const server = createServer(socket => this.accept(socket));
            server.once('error', reject);
            server.listen(socketPath, () => {
                chmodSync(socketPath, 0o600);
                this.server = server;
                resolve();
            });
        });
    }

    stop(): void {
        this.apps.splice(0).forEach(app => app.dispose());
        this.server?.close();
        this.server = undefined;
        try {
            unlinkSync(this.options.socketPath);
        } catch {
            // The socket file is already removed.
        }
    }

    /** True when an app is connected. */
    hasApp(): boolean {
        return this.apps.length > 0;
    }

    /** Asks the app for the full snapshot. Rejects when no app is connected or the app does not answer. */
    async appSnapshot(): Promise<Omit<RemoteSnapshot, 'protocol' | 'mac'>> {
        const app = this.apps.at(-1);
        if (!app) throw new Error('ShipWarden is not open.');
        return withTimeout(app.sendRequest<Omit<RemoteSnapshot, 'protocol' | 'mac'>>(AppMethods.snapshot), APP_TIMEOUT_MS);
    }

    /** Asks the app to approve a pull request. Rejects when no app is connected. */
    async appApprove(params: ApproveParams): Promise<void> {
        const app = this.apps.at(-1);
        if (!app) throw new Error('ShipWarden is not open.');
        await withTimeout(app.sendRequest(AppMethods.approvePullRequest, params), APP_TIMEOUT_MS);
    }

    /** Asks the app to approve or skip an automation run. Rejects when no app is connected or the app refuses. */
    async appAnswerRun(params: AnswerRunParams): Promise<void> {
        const app = this.apps.at(-1);
        if (!app) throw new Error('ShipWarden is not open.');
        await withTimeout(app.sendRequest(AppMethods.answerRun, params), APP_TIMEOUT_MS);
    }

    /** Asks the app for the choices of the start screen of the phone. Rejects when no app is connected. */
    async appStartOptions(): Promise<RemoteStartOptions> {
        const app = this.apps.at(-1);
        if (!app) throw new Error('ShipWarden is not open.');
        return withTimeout(app.sendRequest<RemoteStartOptions>(AppMethods.startOptions), APP_TIMEOUT_MS);
    }

    /**
     * Asks the app to start an agent for the phone. The error of the app keeps its HTTP status as the code of a
     * `ResponseError`. Rejects when no app is connected.
     */
    async appStartAgent(body: unknown): Promise<RemoteStartResult> {
        const app = this.apps.at(-1);
        if (!app) throw new Error('ShipWarden is not open.');
        return withTimeout(app.sendRequest<RemoteStartResult>(AppMethods.startAgent, body), APP_START_TIMEOUT_MS);
    }

    /** Asks the app for the sessions on the SSH hosts. Rejects when no app is connected. */
    async appHostSessions(): Promise<HostSessionList[]> {
        const app = this.apps.at(-1);
        if (!app) throw new Error('ShipWarden is not open.');
        return withTimeout(app.sendRequest<HostSessionList[]>(AppMethods.hostSessions), APP_SESSIONS_TIMEOUT_MS);
    }

    /** Asks the app for the output of a session on an SSH host. Rejects when no app is connected. */
    async appHostReplay(id: string): Promise<TerminalReplay> {
        const app = this.apps.at(-1);
        if (!app) throw new Error('ShipWarden is not open.');
        return withTimeout(app.sendRequest<TerminalReplay>(AppMethods.hostReplay, id), APP_TIMEOUT_MS);
    }

    /** Sends input to a session on an SSH host through the app. */
    appHostWrite(id: string, data: string): void {
        void this.apps
            .at(-1)
            ?.sendNotification(AppMethods.hostWrite, id, data)
            .catch(() => undefined);
    }

    /** Tells the apps that the devices or the phone connections changed. */
    statusChanged(): void {
        for (const app of this.apps) void app.sendNotification(AppMethods.statusChanged).catch(() => undefined);
    }

    private accept(socket: Socket): void {
        const connection = createMessageConnection(new SocketMessageReader(socket), new SocketMessageWriter(socket));
        const { remote } = this.options;
        this.apps.push(connection);
        connection.onRequest(HelperMethods.hello, (): HelperHello => {
            this.greeted.add(connection);
            if (this.greeted.size === 1) this.options.onAppConnected?.(true);
            return { protocol: HELPER_PROTOCOL, buildId: this.options.buildId, pid: process.pid };
        });
        connection.onRequest(HelperMethods.apply, (settings: unknown) => remote.apply(normalizeRemoteSettings(settings)));
        connection.onRequest(HelperMethods.status, () => remote.status());
        connection.onRequest(HelperMethods.startPairing, () => remote.startPairing());
        connection.onRequest(HelperMethods.cancelPairing, () => remote.cancelPairing());
        connection.onRequest(HelperMethods.removeDevice, (id: unknown) => remote.removeDevice(String(id)));
        connection.onRequest(HelperMethods.setDevicePermissions, (params: DevicePermissionsParams) =>
            remote.setDevicePermissions(String(params?.id), { canStartAgents: params?.permissions?.canStartAgents === true })
        );
        connection.onNotification(HelperMethods.terminalResized, (id: unknown, cols: unknown, rows: unknown) => {
            if (Number(cols) > 0 && Number(rows) > 0) this.options.onResize(String(id), Number(cols), Number(rows));
        });
        connection.onNotification(HelperMethods.hostAgentsChanged, () => remote.agentsChanged());
        connection.onNotification(HelperMethods.hostAgentState, (id: string, state: AgentState | null) => remote.agentState(id, state ?? undefined));
        connection.onNotification(HelperMethods.hostTerminalData, (id: string, data: string, seq: number) => remote.terminalData(id, data, seq));
        connection.onNotification(HelperMethods.hostTerminalExited, (id: string) => remote.terminalExited(id));
        connection.onNotification(HelperMethods.hostConnected, (hostId: string, sessions: TerminalSession[]) => remote.hostConnected(hostId, sessions));
        const remove = () => {
            const index = this.apps.indexOf(connection);
            if (index >= 0) {
                this.apps.splice(index, 1);
                connection.dispose();
            }
            if (this.greeted.delete(connection) && this.greeted.size === 0) this.options.onAppConnected?.(false);
        };
        connection.onClose(remove);
        connection.onError(() => remove());
        socket.on('close', remove);
        connection.listen();
    }
}
