import { connect, type Socket } from 'net';
import { createInterface } from 'readline';
import type { Readable, Writable } from 'stream';
import { RELAY_NOT_CONNECTED, type RelayMcpAnswer, type RelayMcpLine } from './protocol';

/** The JSON-RPC error code of a server error. The shim uses it when the app does not answer. */
const SERVER_ERROR = -32000;

/** The error when the session has no MCP token. */
export const MCP_TOKEN_MISSING = 'The session has no ShipWarden MCP token. Start the agent again in ShipWarden.';

export interface McpShimOptions {
    /** The JSON-RPC lines of the agent. */
    input: Readable;
    /** The answers to the agent, one JSON line each. */
    output: Writable;
    /** The relay socket of the runtime (`relaySocketPath`). */
    socketPath: string;
    /** The MCP token of the session (`SHIPWARDEN_MCP_TOKEN`). */
    token: string | undefined;
}

/** Returns the ID of a JSON-RPC request, or undefined for a notification or a value that is not a request. */
function requestId(message: unknown): string | number | null | undefined {
    if (!message || typeof message !== 'object' || Array.isArray(message) || !('id' in message)) return undefined;
    const id = (message as { id: unknown }).id;
    return typeof id === 'string' || typeof id === 'number' || id === null ? id : undefined;
}

/**
 * The stdio MCP server of an agent on an SSH host: `swr mcp` (`docs/ssh-hosts-design.md`, section 7). It reads JSON-RPC
 * lines on stdin. It sends each message with the token of the session to the relay socket of the runtime, on its own
 * connection. The runtime sends the message to the app, and the shim writes the answer of the app on stdout. Messages
 * run at the same time, so a long tool call does not stop a ping.
 *
 * When no app is connected, or when the link drops during a call, a request gets the error "ShipWarden is not connected
 * to this host. Try again later." When stdin closes, the shim waits for the open calls and then returns.
 */
export async function runMcpShim(options: McpShimOptions): Promise<void> {
    const { output, socketPath, token } = options;
    const open = new Set<Promise<void>>();
    const write = (value: unknown) => {
        output.write(`${JSON.stringify(value)}\n`);
    };
    const fail = (id: string | number | null | undefined, code: number, message: string) => {
        // A notification gets no answer.
        if (id !== undefined) write({ jsonrpc: '2.0', id, error: { code, message } });
    };
    const lines = createInterface({ input: options.input, crlfDelay: Infinity });
    for await (const line of lines) {
        if (!line.trim()) continue;
        let message: unknown;
        try {
            message = JSON.parse(line);
        } catch {
            fail(null, -32700, 'The message is not valid JSON.');
            continue;
        }
        const id = requestId(message);
        if (!token) {
            fail(id, SERVER_ERROR, MCP_TOKEN_MISSING);
            continue;
        }
        const call = relayLine(socketPath, { relay: 'mcp', token, message }).then(answer => {
            if (!answer.ok) fail(id, SERVER_ERROR, answer.error.message);
            else if (answer.result !== null && answer.result !== undefined) write(answer.result);
        });
        open.add(call);
        void call.finally(() => open.delete(call));
    }
    await Promise.all(open);
}

/** Sends one line to the relay socket and returns the answer line. A failure of the socket gives the "not connected" error. */
function relayLine(socketPath: string, line: RelayMcpLine): Promise<RelayMcpAnswer> {
    return new Promise(resolve => {
        let socket: Socket;
        let answer = '';
        let settled = false;
        const done = (value: RelayMcpAnswer) => {
            if (settled) return;
            settled = true;
            socket.destroy();
            resolve(value);
        };
        const notConnected = () => done({ ok: false, error: { code: 'noWindow', message: RELAY_NOT_CONNECTED } });
        socket = connect(socketPath);
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
            answer += chunk;
            const end = answer.indexOf('\n');
            if (end >= 0) parse(answer.slice(0, end));
        });
        socket.on('end', () => (answer.trim() ? parse(answer) : notConnected()));
        // No runtime listens on the socket, or the runtime stopped during the call.
        socket.on('error', notConnected);
        socket.on('close', notConnected);
        socket.write(`${JSON.stringify(line)}\n`);
        function parse(text: string): void {
            try {
                done(JSON.parse(text) as RelayMcpAnswer);
            } catch {
                done({ ok: false, error: { code: 'failed', message: 'The answer of the runtime is not valid JSON.' } });
            }
        }
    });
}
