import { posix } from 'path';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node';
import type { TerminalReplay, TerminalSession } from '@shared/terminal';
import { REMOTE_PROTOCOL, RUNTIME_BUILD_ID_LENGTH } from '../host-runtime/protocol';
import { PtyHostClient } from '../pty-host/pty-host-client';
import type { TerminalEvents } from '../terminal/terminal-manager';
import { shellQuote } from './ssh-args';
import type { HostChannel } from './ssh-channel';

const SOCKET_NAME = new RegExp(`^runtime-v${REMOTE_PROTOCOL}-([0-9a-f]{${RUNTIME_BUILD_ID_LENGTH}})\\.sock$`);

/**
 * The script that lists the daemon sockets of all builds on the host. The first line is the user ID. The sockets are in
 * `~/.shipwarden/host/run`, or in `/tmp/sw-<uid>-<hash>` when that path is too long (`runtimeSocketFolder`).
 */
export function listSocketsScript(home: string): string {
    const name = `runtime-v${REMOTE_PROTOCOL}-*.sock`;
    return [
        'id -u',
        `for f in ${shellQuote(`${home}/.shipwarden/host/run`)}/${name} /tmp/sw-"$(id -u)"-*/${name}; do`,
        '  if [ -S "$f" ]; then printf "%s\\n" "$f"; fi',
        'done',
        'true'
    ].join('\n');
}

/** A daemon socket of the same protocol. */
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
        const buildId = SOCKET_NAME.exec(posix.basename(socketPath))?.[1];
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
    /** The events of the sessions. The SSH host gives the same functions as for its current daemon. */
    events: TerminalEvents;
    /** Called one time, when the link closes. */
    onClosed(daemon: OutdatedDaemon): void;
}

/**
 * The link to a daemon of an older build on an SSH host (`docs/ssh-hosts-design.md`, section 4). The daemon keeps its
 * running sessions, and the app shows them with `hostOutdated`. The app makes no new sessions on it. When it has no
 * running session, the app closes the link, and the daemon stops after its idle time.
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
            helloParams: () => ({ token: options.token }),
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

    /** Stops the daemon and its sessions. Returns the IDs of the sessions that were running. */
    async shutdown(): Promise<string[]> {
        const running = [...this.running];
        this.running.clear();
        await this.client.shutdownHost().catch(() => undefined);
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
