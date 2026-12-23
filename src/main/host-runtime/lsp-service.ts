import { spawn, type ChildProcess } from 'child_process';
import { stat } from 'fs/promises';
import { isAbsolute } from 'path';
import { StreamMessageReader, StreamMessageWriter, type Message, type RequestMessage, type ResponseMessage } from 'vscode-jsonrpc/node';
import type { LspServerExit } from '../lsp/lsp-transport';
import { serverForLanguage, setSearchPath, type ServerCommand } from '../lsp/servers';
import type { BulkStore } from './daemon';
import { LSP_ID_PATTERN, LSP_MESSAGE, type LspMessageParams, type LspStartParams } from './protocol';

/** The runtime reads the PATH of the login shell again after this time, so a new tool works without a restart. */
const PATH_MAX_AGE_MS = 60_000;
/** A server that does not stop in this time after SIGTERM gets SIGKILL. */
const KILL_DELAY_MS = 5000;

/** The connection of one app. The runtime sends the messages of its servers on it. */
export interface LspApp {
    sendNotification(method: string, params: LspMessageParams): Promise<void>;
    onClose(listener: () => void): unknown;
    /** The server disposes a connection after an error. The connection then can send no close event. */
    onDispose?(listener: () => void): unknown;
}

export interface LspServiceOptions {
    /** The bulk files of the large messages. */
    bulk: Pick<BulkStore, 'wrap' | 'params'>;
    /** Reads the PATH of the login shell. The daemon gets a short PATH, which often does not have `go` or `cargo`. */
    loginPath(): Promise<string | undefined>;
    /** Only the tests change it. */
    killDelayMs?: number;
}

interface RunningServer {
    child: ChildProcess;
    writer: StreamMessageWriter;
}

function isRequest(message: Message): message is RequestMessage {
    return 'method' in message && 'id' in message;
}

/**
 * The language server group of the runtime (`docs/ssh-hosts-design.md`, section 5). It starts the servers of the fixed
 * list `SERVER_DEFINITIONS` in the worktrees, and carries their JSON-RPC messages. An app gives a language, never a
 * command. Each server belongs to the app that started it, and stops when the connection of that app closes.
 */
export class LspService {
    /** The servers of each app, by server ID. */
    private readonly servers = new Map<LspApp, Map<string, RunningServer>>();
    /** The apps whose connection closed. A start that is in progress for such an app starts no server. */
    private readonly gone = new WeakSet<LspApp>();
    private path: { at: number; value: Promise<string | undefined> } | undefined;
    private disposed = false;

    constructor(private readonly options: LspServiceOptions) {}

    /**
     * Returns the command of the server for a language, or null when the server is not installed.
     * @throws An `Error` when no server of the list supports the language, or when the root is not a folder.
     */
    async resolve(languageId: unknown, root: unknown): Promise<ServerCommand | null> {
        const definition = typeof languageId === 'string' ? serverForLanguage(languageId) : undefined;
        if (!definition) throw new Error(`The runtime has no language server for "${String(languageId)}".`);
        if (typeof root !== 'string' || !isAbsolute(root) || !(await stat(root).catch(() => undefined))?.isDirectory()) {
            throw new Error(`The root "${String(root)}" is not a folder on the host. Use the absolute path of a worktree.`);
        }
        setSearchPath(await this.searchPath());
        return (await definition.resolve(root)) ?? null;
    }

    /**
     * Starts the server for a language in a worktree. The app then gets its messages, its stderr, and its exit on
     * `lsp/message`. A command that cannot start gives an exit with a `startError`.
     * @throws An `Error` when the params are not valid, or when the server is not installed.
     */
    async start(app: LspApp, params: unknown): Promise<void> {
        const { id, languageId, root } = (params ?? {}) as Partial<LspStartParams>;
        if (typeof id !== 'string' || !LSP_ID_PATTERN.test(id)) throw new Error('The ID of the language server is not valid. Use a new UUID.');
        const servers = this.serversOf(app);
        const command = await this.resolve(languageId, root);
        if (!command) throw new Error(`The language server for "${languageId}" is not installed on the host.`);
        if (this.disposed || this.gone.has(app)) return;
        if (servers.has(id)) throw new Error('A language server with this ID is running. Use a new UUID.');

        const path = await this.searchPath();
        if (this.disposed || this.gone.has(app)) return;
        const env: NodeJS.ProcessEnv = { ...process.env, ...(path ? { PATH: path } : {}), ...command.env };
        const child = spawn(command.command, command.args, { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
        servers.set(id, { child, writer: new StreamMessageWriter(child.stdin) });

        // A large message goes to a file first. The queue keeps the messages in order.
        let queue = Promise.resolve();
        const send = (make: () => LspMessageParams | Promise<LspMessageParams>) => {
            queue = queue
                .then(async () => {
                    if (!this.gone.has(app)) await app.sendNotification(LSP_MESSAGE, await make());
                })
                .catch(() => undefined);
        };
        let done = false;
        const finish = (exit: LspServerExit) => {
            if (done) return;
            done = true;
            servers.delete(id);
            send(() => ({ id, exit }));
        };
        // A write after the exit of the server is not an error of the runtime. The exit tells the reason.
        child.stdin.on('error', () => undefined);
        child.stderr.setEncoding('utf8').on('data', (stderr: string) => send(() => ({ id, stderr })));
        new StreamMessageReader(child.stdout).listen(message => send(async () => ({ id, message: await this.wrap(message) })));
        // "close" comes after "exit", when stdout and stderr are complete.
        child.on('close', (code, signal) => finish({ code, signal }));
        child.on('error', error => {
            if (child.pid === undefined) finish({ code: null, signal: null, startError: error.message });
        });
    }

    /**
     * Sends one JSON-RPC message to a server. The app waits for the answer of a large message before it sends the next one,
     * so the messages stay in order.
     * @throws An `Error` when the server is not running, or when the bulk file of a large message is not valid.
     */
    async send(app: LspApp, params: unknown[]): Promise<void> {
        const [id, message] = params.length === 1 ? await this.options.bulk.params(params) : params;
        const server = this.servers.get(app)?.get(String(id));
        if (!server) throw new Error('The language server is not running on the host.');
        if (!message || typeof message !== 'object') throw new Error('The message for the language server is not a JSON-RPC message.');
        await server.writer.write(this.withProcessId(message as Message));
    }

    /** Stops a server of the app. The app gets the exit. A server that is not running gives no error. */
    stop(app: LspApp, id: unknown): void {
        const server = this.servers.get(app)?.get(String(id));
        if (server) this.kill(server.child);
    }

    /** Stops all servers. */
    dispose(): void {
        this.disposed = true;
        for (const servers of this.servers.values()) {
            for (const { child } of servers.values()) child.kill();
        }
        this.servers.clear();
    }

    /**
     * Some servers stop when the process of `processId` does not run. The app sends its own process ID, which is a process
     * of the Mac. On the host, the daemon is the parent of the server.
     */
    private withProcessId(message: Message): Message {
        if (!isRequest(message) || message.method !== 'initialize') return message;
        return { ...message, params: { ...message.params, processId: process.pid } } as RequestMessage;
    }

    /** Returns the message for the wire. An answer that is too large becomes an error answer, so the request of the app ends. */
    private async wrap(message: Message): Promise<Extract<LspMessageParams, { message: unknown }>['message']> {
        try {
            return await this.options.bulk.wrap(message, LSP_MESSAGE);
        } catch (error) {
            const { id } = message as ResponseMessage;
            if ('method' in message || id === undefined) throw error;
            const text = error instanceof Error ? error.message : String(error);
            return { value: { jsonrpc: '2.0', id, error: { code: -32603, message: text } } };
        }
    }

    private searchPath(): Promise<string | undefined> {
        const now = Date.now();
        if (!this.path || now - this.path.at > PATH_MAX_AGE_MS) {
            this.path = { at: now, value: this.options.loginPath().catch(() => undefined) };
        }
        return this.path.value;
    }

    /** Returns the servers of an app. The first call adds the listeners that stop the servers when the connection closes. */
    private serversOf(app: LspApp): Map<string, RunningServer> {
        const known = this.servers.get(app);
        if (known) return known;
        const servers = new Map<string, RunningServer>();
        this.servers.set(app, servers);
        const stop = () => {
            if (this.gone.has(app)) return;
            this.gone.add(app);
            for (const { child } of servers.values()) this.kill(child);
            this.servers.delete(app);
        };
        app.onClose(stop);
        app.onDispose?.(stop);
        return servers;
    }

    private kill(child: ChildProcess): void {
        child.kill();
        const timer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, this.options.killDelayMs ?? KILL_DELAY_MS);
        timer.unref();
        child.once('exit', () => clearTimeout(timer));
    }
}
