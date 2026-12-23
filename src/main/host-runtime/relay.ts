import { chmodSync, unlinkSync } from 'fs';
import { connect, createServer, type Server, type Socket } from 'net';
import { CancellationTokenSource, ErrorCodes, ResponseError, type MessageConnection } from 'vscode-jsonrpc/node';
import type { CliResponse } from '@shared/cli';
import { sameToken } from '../cli/cli-server';
import { MAX_RELAY_LINE_BYTES, RELAY_NOT_CONNECTED, RelayMethods, type RelayCliParams, type RelayMcpAnswer, type RelayMcpParams } from './protocol';

export interface RelayServerOptions {
    /** The relay socket (`relaySocketPath`). Its folder must have mode 0700. */
    socketPath: string;
    /**
     * Returns the connection of the app that gets a relay request, or undefined when that app is not connected. A
     * `relay/mcp` request gives the MCP token: only the app that issued the token can check it. A `relay/cli` request
     * gives no token. It gives the app ID of the session (`CLI_APP_ID_ENV`) when the CLI sent one. With no arguments,
     * the result tells if an app is connected (`{ relay: "apps" }`).
     */
    app(mcpToken?: string, appId?: string): MessageConnection | undefined;
    /**
     * The token of the `shipwarden` command on the host (`HostCliConfig`). The relay refuses a CLI request without it.
     * Without this option, the relay refuses each CLI request.
     */
    cliToken?: string;
}

/** The error of a CLI request with a wrong token. The CLI exits with the code of a missing app. */
export const RELAY_CLI_TOKEN_WRONG = 'The token in ~/.shipwarden/cli.json is not valid. Connect ShipWarden to this host again, then try again.';

/** The errors of vscode-jsonrpc when the link to the app drops before the answer. */
const LINK_ERRORS = new Set<number>([ErrorCodes.MessageWriteError, ErrorCodes.PendingResponseRejected, ErrorCodes.ConnectionInactive]);

/** Returns true when the app did not answer the request: no app is connected, or the link dropped. */
function linkError(error: unknown): boolean {
    return !(error instanceof ResponseError) || LINK_ERRORS.has(error.code);
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * The relay socket of the runtime (`docs/ssh-hosts-design.md`, sections 7 and 10). The agents on the host use it to
 * reach the MCP server and the CLI server of the app. Each connection carries one request line and one answer line,
 * both JSON, as the CLI server of the app:
 * - A line with `relay: "mcp"` (`RelayMcpLine`) goes to the app that issued its token, as `relay/mcp`. The answer is a
 *   `RelayMcpAnswer`.
 * - Each other line goes to the newest app as `relay/cli`. The answer is the `CliResponse` of the app.
 *
 * The socket listens only on a Unix socket with mode 0600 in a folder with mode 0700. It opens no TCP port. The app
 * checks the MCP tokens. The relay checks the token of a CLI request, and removes it before it sends the request.
 */
export class RelayServer {
    private server: Server | undefined;
    private readonly sockets = new Set<Socket>();

    constructor(private readonly options: RelayServerOptions) {}

    /**
     * Listens on the relay socket. It removes an old socket file first. The daemon starts the relay only after it
     * listens on its own socket, so no other daemon of this build uses the file.
     * @throws An `Error` when the server cannot listen on the socket.
     */
    async start(): Promise<void> {
        const { socketPath } = this.options;
        try {
            unlinkSync(socketPath);
        } catch {
            // There was no socket file.
        }
        await new Promise<void>((resolve, reject) => {
            const server = createServer(socket => this.accept(socket));
            server.once('error', reject);
            server.listen(socketPath, () => {
                server.removeListener('error', reject);
                chmodSync(socketPath, 0o600);
                this.server = server;
                resolve();
            });
        });
    }

    /** Closes the open connections and the socket, and removes the socket file. */
    stop(): void {
        this.sockets.forEach(socket => socket.destroy());
        this.sockets.clear();
        this.server?.close();
        this.server = undefined;
        try {
            unlinkSync(this.options.socketPath);
        } catch {
            // The socket file is already removed.
        }
    }

    private accept(socket: Socket): void {
        this.sockets.add(socket);
        // The agent closed the connection, for example after Ctrl-C. The app stops the work of the request.
        const cancel = new CancellationTokenSource();
        let buffer = '';
        let started = false;
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
            if (started) return;
            buffer += chunk;
            const end = buffer.indexOf('\n');
            if (end < 0) {
                if (Buffer.byteLength(buffer) > MAX_RELAY_LINE_BYTES) {
                    started = true;
                    this.reply(socket, { ok: false, error: { code: 'badRequest', message: 'The request is too large.' } });
                }
                return;
            }
            started = true;
            void this.run(buffer.slice(0, end), cancel).then(answer => this.reply(socket, answer));
        });
        socket.on('close', () => {
            this.sockets.delete(socket);
            cancel.cancel();
            cancel.dispose();
        });
        socket.on('error', () => undefined);
    }

    /** Sends one line to the app. Returns the answer line. */
    private async run(line: string, cancel: CancellationTokenSource): Promise<RelayMcpAnswer | CliResponse> {
        let value: unknown;
        try {
            value = JSON.parse(line);
        } catch {
            return { ok: false, error: { code: 'badRequest', message: 'The request is not valid JSON.' } };
        }
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            return { ok: false, error: { code: 'badRequest', message: 'The request is not a JSON object.' } };
        }
        const record = value as Record<string, unknown>;
        // Another daemon asks if an app is connected, before it takes the config file of the `shipwarden` command.
        if (record.relay === 'apps') return { ok: true, result: { connected: this.options.app() !== undefined } };
        if (record.relay === 'mcp') {
            const params: RelayMcpParams = { token: typeof record.token === 'string' ? record.token : '', message: record.message ?? null };
            try {
                const result = await this.send(RelayMethods.mcp, params, cancel, params.token);
                return { ok: true, result: result ?? null };
            } catch (error) {
                return {
                    ok: false,
                    error: linkError(error) ? { code: 'noWindow', message: RELAY_NOT_CONNECTED } : { code: 'failed', message: messageOf(error) }
                };
            }
        }
        // The token check is first, so a caller without the token learns nothing about the app.
        if (!sameToken(record.token, this.options.cliToken ?? '')) {
            return { ok: false, error: { code: 'unauthorized', message: record.token ? RELAY_CLI_TOKEN_WRONG : 'The request has no token.' } };
        }
        // The app does not need the token of the host. The app ID selects the app.
        const { token: _token, app, ...request } = record;
        const params: RelayCliParams = { request };
        try {
            return (await this.send(RelayMethods.cli, params, cancel, undefined, typeof app === 'string' && app ? app : undefined)) as CliResponse;
        } catch (error) {
            // The CLI shows the message, and exits with the code of a missing app.
            return { ok: false, error: linkError(error) ? { code: 'noWindow', message: RELAY_NOT_CONNECTED } : { code: 'failed', message: messageOf(error) } };
        }
    }

    /**
     * Sends a request to the app.
     * @throws An `Error` when no app is connected or when the link drops. A `ResponseError` when the app answers with an error.
     */
    private async send(method: string, params: unknown, cancel: CancellationTokenSource, mcpToken?: string, appId?: string): Promise<unknown> {
        const app = this.options.app(mcpToken, appId);
        if (!app) throw new Error(RELAY_NOT_CONNECTED);
        return app.sendRequest(method, params, cancel.token);
    }

    private reply(socket: Socket, answer: RelayMcpAnswer | CliResponse): void {
        if (socket.destroyed) return;
        socket.end(`${JSON.stringify(answer)}\n`);
    }
}

/**
 * Asks the relay socket of a daemon if an app is connected (`{ relay: "apps" }`). Returns false when no daemon listens
 * on the socket or when no answer comes in time. Returns true when an app is connected, or when the answer is not
 * known (for example a daemon of an older build), so the caller does not take the file of a daemon that can work.
 */
export function relayHasApp(socketPath: string, timeoutMs = 2000): Promise<boolean> {
    return new Promise(resolve => {
        const socket = connect(socketPath);
        let buffer = '';
        let settled = false;
        const settle = (value: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            resolve(value);
        };
        const timer = setTimeout(() => settle(false), timeoutMs);
        socket.setEncoding('utf8');
        socket.once('connect', () => socket.write(`${JSON.stringify({ relay: 'apps' })}\n`));
        socket.on('data', (chunk: string) => {
            buffer += chunk;
            const end = buffer.indexOf('\n');
            if (end < 0) return;
            try {
                const answer = JSON.parse(buffer.slice(0, end)) as { ok?: boolean; result?: { connected?: unknown } };
                settle(answer.ok !== true || typeof answer.result?.connected !== 'boolean' ? true : answer.result.connected);
            } catch {
                settle(true);
            }
        });
        socket.once('close', () => settle(false));
        socket.once('error', () => settle(false));
    });
}
