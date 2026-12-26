import { posix } from 'path';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node';
import type { TerminalReplay, TerminalSession } from '@shared/terminal';
import { MIN_TERMINAL_PROTOCOL, REMOTE_PROTOCOL, RUNTIME_BUILD_ID_LENGTH } from '../host-runtime/protocol';
import { PtyHostClient } from '../pty-host/pty-host-client';
import { HostMethods, type PtyHostHello, type PtyHostShutdownParams, type PtyHostShutdownResult } from '../pty-host/protocol';
import type { PtyHostHelloParams } from '../pty-host/pty-host-server';
import type { TerminalEvents } from '../terminal/terminal-manager';
import { shellQuote } from './ssh-args';
import type { HostChannel } from './ssh-channel';

const SOCKET_NAME = new RegExp(`^runtime-v(\\d+)-([0-9a-f]{${RUNTIME_BUILD_ID_LENGTH}})\\.sock$`);

/** The protocols with the same terminal methods, from `MIN_TERMINAL_PROTOCOL` to `REMOTE_PROTOCOL`. */
const TERMINAL_PROTOCOLS = Array.from({ length: REMOTE_PROTOCOL - MIN_TERMINAL_PROTOCOL + 1 }, (_, index) => MIN_TERMINAL_PROTOCOL + index);

/**
 * The script that lists the daemon sockets of all builds on the host. The first line is the user ID. The sockets are in
 * `~/.shipwarden/host/run`, or in `/tmp/sw-<uid>-<hash>` when that path is too long (`runtimeSocketFolder`). The list
 * has the sockets of each protocol with the same terminal methods. So a daemon of an older protocol keeps its sessions.
 */
export function listSocketsScript(home: string): string {
    const run = shellQuote(`${home}/.shipwarden/host/run`);
    const globs = TERMINAL_PROTOCOLS.flatMap(version => {
        const name = `runtime-v${version}-*.sock`;
        return [`${run}/${name}`, `/tmp/sw-"$(id -u)"-*/${name}`];
    });
    return ['id -u', `for f in ${globs.join(' ')}; do`, '  if [ -S "$f" ]; then printf "%s\\n" "$f"; fi', 'done', 'true'].join('\n');
}

/** A daemon socket of a protocol with the same terminal methods. */
export interface DaemonSocket {
    buildId: string;
    socketPath: string;
}

/**
 * Reads the output of `listSocketsScript`. It keeps only the sockets in `folder` (the socket folder of the host), and
 * not the socket of `currentBuild`.
 */
export function parseSockets(output: string, folder: (uid: number) => string, currentBuild: string): DaemonSocket[] {
    const [uidLine, ...lines] = output.trim().split('\n');
    const uid = Number(uidLine);
    if (!Number.isInteger(uid)) return [];
    const expected = folder(uid);
    const sockets: DaemonSocket[] = [];
    for (const line of lines) {
        const socketPath = line.trim();
        const match = SOCKET_NAME.exec(posix.basename(socketPath));
        const version = Number(match?.[1]);
        const buildId = match?.[2];
        if (version < MIN_TERMINAL_PROTOCOL || version > REMOTE_PROTOCOL) continue;
        if (!buildId || buildId === currentBuild || posix.dirname(socketPath) !== expected) continue;
        if (!sockets.some(item => item.socketPath === socketPath)) sockets.push({ buildId, socketPath });
    }
    return sockets;
}

export interface OutdatedDaemonOptions {
    buildId: string;
    /** A channel to `swr connect <socket>` of the build of the daemon. */
    channel: HostChannel;
    token: string;
    /**
     * The app ID of the host entry (`SshWorkspaceHostOptions.appId`). Each `hello` sends it, so the daemon sends the MCP
     * messages of the agents of the app to this link.
     */
    appId?: string;
    /** True in the background helper (`SshWorkspaceHostOptions.background`). */
    background?: boolean;
    /** The events of the sessions. The SSH host gives the same functions as for its current daemon. */
    events: TerminalEvents;
    /** Called one time, when the link closes. */
    onClosed(daemon: OutdatedDaemon): void;
    /** Adds the handlers of the relay requests to the connection. The agents of the daemon use the relay too. */
    relay?(connection: MessageConnection): void;
}

/**
 * The link to a daemon of an older build on an SSH host (`docs/ssh-hosts-design.md`, section 4). The daemon keeps its
 * running sessions, and the app shows them with `hostOutdated`. The app makes no new sessions on it. When it has no
 * running session, the app closes the link, and the daemon stops after its idle time. A daemon that another app uses
 * (for example a second app of another build on the same login) does not stop, because that app is connected.
 */
export class OutdatedDaemon {
    readonly buildId: string;
    /** The sessions of the daemon with a running process. */
    readonly running = new Set<string>();
    private readonly client: PtyHostClient;
    private readonly connection: MessageConnection;
    private handedOver = false;
    private closed = false;

    constructor(private readonly options: OutdatedDaemonOptions) {
        this.buildId = options.buildId;
        const { channel, events } = options;
        this.connection = createMessageConnection(new StreamMessageReader(channel.output), new StreamMessageWriter(channel.input));
        options.relay?.(this.connection);
        this.client = new PtyHostClient({
            socketPath: `sw-ssh-outdated://${options.buildId}`,
            hostScript: '',
            logPath: '',
            buildId: options.buildId,
            connect: async () => {
                if (this.closed || this.handedOver) throw new Error(`The link to the runtime of build ${this.buildId} is closed.`);
                this.handedOver = true;
                return this.connection;
            },
            helloParams: () => this.helloParams(),
            events: {
                data: (id, data, seq) => events.data(id, data, seq),
                exit: (id, exitCode) => {
                    this.running.delete(id);
                    events.exit(id, exitCode);
                    this.closeIfDrained();
                },
                agentState: (id, update) => events.agentState(id, update),
                commandEnd: (id, exitCode) => events.commandEnd?.(id, exitCode)
            }
        });
        void channel.closed.then(() => this.close());
    }

    get isClosed(): boolean {
        return this.closed;
    }

    /** The sessions of the daemon, with `hostOutdated`. */
    async list(): Promise<TerminalSession[]> {
        const sessions = await this.client.list();
        for (const session of sessions) {
            if (session.exited) this.running.delete(session.id);
            else this.running.add(session.id);
        }
        return sessions.map(session => ({ ...session, hostOutdated: true }));
    }

    /**
     * Returns the number of the other apps that are connected to the daemon. It is undefined when the daemon does not
     * tell it.
     */
    async otherApps(): Promise<number | undefined> {
        const hello = await this.connection.sendRequest<PtyHostHello>(HostMethods.hello, this.helloParams());
        return hello.apps === undefined ? undefined : Math.max(0, hello.apps - 1);
    }

    /** The params of each `hello`: the token and the app ID. The link sends no agent key, because it makes no sessions. */
    private helloParams(): PtyHostHelloParams {
        const { token, appId, background } = this.options;
        return { token, ...(appId ? { appId } : {}), ...(background ? { background } : {}) };
    }

    replay(id: string): Promise<TerminalReplay> {
        return this.client.replay(id);
    }

    async kill(id: string): Promise<void> {
        await this.client.kill(id);
        this.running.delete(id);
        this.closeIfDrained();
    }

    killWorktree(worktreePath: string): Promise<void> {
        return this.client.killWorktree(worktreePath);
    }

    write(id: string, data: string): void {
        this.client.write(id, data);
    }

    resize(id: string, cols: number, rows: number): void {
        this.client.resize(id, cols, rows);
    }

    /**
     * Stops the daemon and its sessions, but only when no other app is connected to it. The sessions of another app must
     * not stop. Returns the IDs of the sessions that were running, or undefined when the daemon did not stop.
     */
    async shutdown(): Promise<string[] | undefined> {
        // A daemon that does not tell the number of apps can also not refuse the stop. So the app does not stop it.
        if ((await this.otherApps().catch(() => undefined)) !== 0) return undefined;
        // The daemon checks again when it gets the call, so an app that connects after the hello is safe.
        const params: PtyHostShutdownParams = { onlyIfAlone: true };
        const result = await this.connection.sendRequest<PtyHostShutdownResult | null>(HostMethods.shutdown, params).catch(() => undefined);
        if (!result?.stopped) {
            console.log(`[hosts] The runtime of build ${this.buildId} did not stop: ${result?.reason ?? 'no answer.'}`);
            return undefined;
        }
        const running = [...this.running];
        this.running.clear();
        this.close();
        return running;
    }

    /** Closes the link. The daemon and its sessions continue to run. */
    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.client.dispose();
        this.connection.dispose();
        this.options.channel.close();
        this.options.onClosed(this);
    }

    private closeIfDrained(): void {
        if (this.running.size > 0) return;
        console.log(`[hosts] The runtime of build ${this.buildId} has no running sessions. The app disconnects, so it stops.`);
        this.close();
    }
}
