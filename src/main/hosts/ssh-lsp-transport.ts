import { randomUUID } from 'crypto';
import {
    AbstractMessageReader,
    AbstractMessageWriter,
    createMessageConnection,
    type DataCallback,
    type Disposable,
    type Message,
    type MessageReader,
    type MessageWriter
} from 'vscode-jsonrpc/node';
import { LspMethods, MAX_INLINE_RESULT_BYTES, type LspMessageParams, type LspStartParams } from '../host-runtime/protocol';
import type { LspServerExit, LspServerProcess, LspServerStart, LspTransport } from '../lsp/lsp-transport';
import { toAppMessage, toHostMessage } from '../lsp/lsp-uris';
import type { ServerCommand } from '../lsp/servers';

const NOT_RUNNING = 'The language server on the host is not running.';

type Request = (method: string, params: unknown[]) => Promise<unknown>;

export interface SshLspTransportOptions {
    /** The ID of the host in `hosts.json`. The `sw-ssh:` URIs of the app have it. */
    hostId: string;
    /** Changes a path of the app to a path on the host. */
    toHost(path: string): string;
    /** Sends a request on the main channel. It rejects when the host is not connected. */
    request: Request;
    /** Sends a request with large params through a bulk file (`bulkParamsRequest`). */
    bulkRequest: Request;
    /** Returns the value of a `RemoteResult`. It reads a large value with a second `ssh` command (`remoteValue`). */
    value(result: unknown): Promise<unknown>;
}

/** Gives the messages of a server on the host to its `MessageConnection`. It holds the messages that come before `listen`. */
class HostMessageReader extends AbstractMessageReader implements MessageReader {
    private callback: DataCallback | undefined;
    private early: Message[] = [];

    listen(callback: DataCallback): Disposable {
        this.callback = callback;
        const early = this.early;
        this.early = [];
        early.forEach(callback);
        return {
            dispose: () => {
                this.callback = undefined;
            }
        };
    }

    receive(message: Message): void {
        if (this.callback) this.callback(message);
        else this.early.push(message);
    }

    close(): void {
        this.fireClose();
    }
}

/** Sends the messages of a `MessageConnection` to a server on the host. */
class HostMessageWriter extends AbstractMessageWriter implements MessageWriter {
    constructor(private readonly send: (message: Message) => Promise<void>) {
        super();
    }

    write(message: Message): Promise<void> {
        return this.send(message);
    }

    end(): void {
        // `LspServerProcess.stop` stops the server.
    }
}

/** A language server on the host. */
interface RemoteServer {
    reader: HostMessageReader;
    onStderr(text: string): void;
    /** Resolves `exit` of the process. */
    exit(exit: LspServerExit): void;
    /** The events of the server that the app handles now. They stay in order, also when a large message comes on a second `ssh` command. */
    received: Promise<void>;
    /** The large message that is on its way to the host. The later messages wait for it. Undefined when there is none. */
    uploading?: Promise<void>;
    /** True after a message was lost. The server then gets no more messages, and the app ignores its messages. */
    broken?: boolean;
}

/** Returns true for a request. Its caller gets the error when the send fails, so the server and the app still agree. */
function isRequest(message: Message): boolean {
    return 'method' in message && 'id' in message;
}

/**
 * Runs the language servers of a worktree on its SSH host (`docs/ssh-hosts-design.md`, section 5). The runtime starts the
 * servers and carries their messages: `lsp/send` to a server, and `lsp/message` from a server. The transport changes the
 * URIs of the messages (`lsp-uris.ts`), so the app sees only `sw-ssh:` URIs. When the link drops, the servers stop.
 */
export class SshLspTransport implements LspTransport {
    private readonly servers = new Map<string, RemoteServer>();

    constructor(private readonly options: SshLspTransportOptions) {}

    async resolve(languageId: string, root: string): Promise<ServerCommand | undefined> {
        const command = await this.options.request(LspMethods.resolve, [languageId, this.options.toHost(root)]);
        return (command as ServerCommand | null) ?? undefined;
    }

    async start({ root, languageId, onStderr }: LspServerStart): Promise<LspServerProcess> {
        const id = randomUUID();
        const reader = new HostMessageReader();
        const exit = new Promise<LspServerExit>(resolve => {
            // The server is in the map before the request, because its first message can come before the answer.
            this.servers.set(id, { reader, onStderr, exit: resolve, received: Promise.resolve() });
        });
        const params: LspStartParams = { id, languageId, root: this.options.toHost(root) };
        try {
            await this.options.request(LspMethods.start, [params]);
        } catch (error) {
            this.servers.delete(id);
            throw error;
        }
        return {
            connection: createMessageConnection(reader, new HostMessageWriter(message => this.send(id, message))),
            exit,
            stop: () => this.stop(id)
        };
    }

    /** Handles a `lsp/message` notification of the runtime. It ignores a server that it does not know. */
    receive(params: LspMessageParams | undefined): void {
        const server = this.servers.get(params?.id ?? '');
        if (!params || !server) return;
        server.received = server.received
            .then(() => this.handle(params, server))
            // Without this message, a request can wait forever. So stop the server.
            .catch(error => this.fail(params.id, server, error));
    }

    /** The link to the host dropped. The runtime stops the servers of the connection. */
    linkDropped(reason: string): void {
        for (const id of [...this.servers.keys()]) this.finish(id, { code: null, signal: null, lost: reason });
    }

    private async handle(params: LspMessageParams, server: RemoteServer): Promise<void> {
        if ('stderr' in params) {
            server.onStderr(params.stderr);
        } else if ('exit' in params) {
            this.finish(params.id, params.exit);
        } else {
            if (server.broken) return;
            const message = (await this.options.value(params.message)) as Message;
            // A send can fail during the read. An answer that comes after it can be for old text.
            if (server.broken) return;
            server.reader.receive(toAppMessage(message, this.options.hostId));
        }
    }

    private finish(id: string, exit: LspServerExit): void {
        const server = this.servers.get(id);
        if (!server) return;
        this.servers.delete(id);
        server.exit(exit);
        server.reader.close();
    }

    private stop(id: string): void {
        if (this.servers.has(id)) void this.options.request(LspMethods.stop, [id]).catch(() => undefined);
    }

    /**
     * Stops a server after a bulk transfer lost one of its messages. The answer to the stop request shows if the link is up:
     * - The host answers: the link is up, so no reconnect starts the server again. The exit has `failed`, and the user sees it.
     * - The request fails: the link is dropping. The exit has `lost`, and the server starts again after the reconnect.
     * When the link drops before the answer, `linkDropped` reports the exit.
     */
    private fail(id: string, server: RemoteServer, error: unknown): void {
        if (server.broken || this.servers.get(id) !== server) return;
        server.broken = true;
        const reason = error instanceof Error ? error.message : String(error);
        void this.options.request(LspMethods.stop, [id]).then(
            () => this.finish(id, { code: null, signal: null, failed: reason }),
            () => this.finish(id, { code: null, signal: null, lost: reason })
        );
    }

    /**
     * Sends a message to a server. A large message, for example a big file in `textDocument/didOpen`, uses a second `ssh`
     * command. The messages after it wait, because a server needs the messages in order. A small message does not wait
     * for the answer of the message before it.
     *
     * When a notification or an answer is lost, the server has old text or waits forever. So the server stops.
     */
    private async send(id: string, message: Message): Promise<void> {
        const server = this.servers.get(id);
        if (!server || server.broken) throw new Error(NOT_RUNNING);
        const params = [id, toHostMessage(message, this.options.hostId)];
        const large = Buffer.byteLength(JSON.stringify(params)) > MAX_INLINE_RESULT_BYTES;
        if (!large && !server.uploading) {
            try {
                await this.options.request(LspMethods.send, params);
            } catch (error) {
                // The host refuses a small message only when the server is stopping. Its exit comes next and tells the reason.
                if (!isRequest(message) && !server.broken) {
                    server.broken = true;
                    this.stop(id);
                }
                throw error;
            }
            return;
        }
        const send = async () => {
            // A message before this one can fail while this one waits.
            if (server.broken || this.servers.get(id) !== server) throw new Error(NOT_RUNNING);
            try {
                await this.options.bulkRequest(LspMethods.send, params);
            } catch (error) {
                if (!isRequest(message)) this.fail(id, server, error);
                throw error;
            }
        };
        const sent = (server.uploading ?? Promise.resolve()).then(send, send);
        server.uploading = sent;
        try {
            await sent;
        } finally {
            if (server.uploading === sent) server.uploading = undefined;
        }
    }
}
