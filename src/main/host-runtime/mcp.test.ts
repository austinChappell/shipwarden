import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough } from 'stream';
import { afterEach, describe, expect, it } from 'vitest';
import { MCP_TOKEN_MAX_AGE_MS, mcpStdioConfig } from '@shared/mcp';
import { McpConfigFiles } from './mcp-config';
import { MCP_TOKEN_MISSING, runMcpShim } from './mcp-shim';
import { RELAY_NOT_CONNECTED } from './protocol';

const TOKEN = 'a'.repeat(43);
const SWR = '/home/me/.shipwarden/host/runtime/0123456789abcdef/bin/swr';
const folders: string[] = [];
const servers: Server[] = [];

function tempFolder(): string {
    const folder = mkdtempSync(join(tmpdir(), 'swr-mcp-'));
    folders.push(folder);
    return folder;
}

afterEach(() => {
    servers.splice(0).forEach(server => server.close());
    folders.splice(0).forEach(folder => rmSync(folder, { recursive: true, force: true }));
});

describe('McpConfigFiles', () => {
    function setup() {
        const root = tempFolder();
        const gemini = join(root, 'gemini-hooks.json');
        writeFileSync(gemini, JSON.stringify({ hooks: { SessionStart: [] }, mcpServers: { mine: { command: 'x' } } }));
        const folder = join(root, 'mcp');
        return { folder, files: new McpConfigFiles({ folder, swrPath: SWR, geminiHookSettingsPath: gemini }) };
    }

    it('writes a private config file for Claude Code and Gemini CLI, and no file for Codex and opencode', async () => {
        const { folder, files } = setup();
        const claude = await files.write({ agent: 'claude', token: TOKEN });
        expect(claude.command).toBe(SWR);
        const claudeFile = claude.configFile as string;
        expect(JSON.parse(readFileSync(claudeFile, 'utf8'))).toEqual(mcpStdioConfig(SWR, TOKEN));
        expect(statSync(claudeFile).mode & 0o777).toBe(0o600);
        expect(statSync(folder).mode & 0o777).toBe(0o700);

        const gemini = await files.write({ agent: 'gemini', token: TOKEN });
        // The file of Gemini CLI starts from the hook settings, and the servers of the user stay.
        expect(JSON.parse(readFileSync(gemini.configFile as string, 'utf8'))).toEqual({
            hooks: { SessionStart: [] },
            mcpServers: { mine: { command: 'x' }, shipwarden: { command: SWR, args: ['mcp'], env: { SHIPWARDEN_MCP_TOKEN: TOKEN } } }
        });
        expect(await files.write({ agent: 'codex', token: TOKEN })).toEqual({ command: SWR });
        expect(await files.write({ agent: 'opencode', token: TOKEN })).toEqual({ command: SWR });
        expect(readdirSync(folder)).toHaveLength(2);
    });

    it('records the app of each token in a private file that stays after a restart, and prunes old records', async () => {
        const { folder, files } = setup();
        await files.write({ agent: 'codex', token: TOKEN }, 'mac-a');
        await files.write({ agent: 'claude', token: 'b'.repeat(43) });
        expect(files.appOf(TOKEN)).toBe('mac-a');
        expect(files.appOf('b'.repeat(43))).toBeUndefined();
        const record = join(folder, 'token-apps.json');
        expect(statSync(record).mode & 0o777).toBe(0o600);
        // The file keeps only the hash of the token.
        expect(readFileSync(record, 'utf8')).not.toContain(TOKEN);

        const restarted = new McpConfigFiles({ folder, swrPath: SWR, geminiHookSettingsPath: join(folder, 'none.json') });
        expect(restarted.appOf(TOKEN)).toBe('mac-a');
        await restarted.prune(Date.now() + MCP_TOKEN_MAX_AGE_MS + 1000);
        expect(restarted.appOf(TOKEN)).toBeUndefined();
        expect(new McpConfigFiles({ folder, swrPath: SWR, geminiHookSettingsPath: join(folder, 'none.json') }).appOf(TOKEN)).toBeUndefined();
    });

    it('refuses a wrong agent or token, and removes only its own files', async () => {
        const { folder, files } = setup();
        await expect(files.write({ agent: 'bash' as never, token: TOKEN })).rejects.toThrow('claude, codex, gemini, or opencode');
        await expect(files.write({ agent: 'claude', token: 'bad token' })).rejects.toThrow('token is not valid');
        const { configFile } = await files.write({ agent: 'claude', token: TOKEN });
        await expect(files.remove('/etc/passwd')).rejects.toThrow('not an MCP config file');
        await expect(files.remove(join(folder, '..', 'gemini-hooks.json'))).rejects.toThrow('not an MCP config file');
        await files.remove(configFile);
        // A second remove is not an error.
        await files.remove(configFile);
        expect(readdirSync(folder)).toEqual([]);
    });

    it('removes the files that are older than the maximum age of a token', async () => {
        const { folder, files } = setup();
        const old = (await files.write({ agent: 'claude', token: TOKEN })).configFile as string;
        const fresh = (await files.write({ agent: 'claude', token: TOKEN })).configFile as string;
        const past = (Date.now() - MCP_TOKEN_MAX_AGE_MS - 60_000) / 1000;
        utimesSync(old, past, past);
        await files.prune();
        expect(readdirSync(folder)).toEqual([fresh.split('/').pop()]);
    });
});

describe('swr mcp', () => {
    /** Starts a fake relay socket. Each connection gets the answer of `answer` for its line. */
    async function fakeRelay(answer: (line: { token: string; message: { id?: unknown } }) => unknown): Promise<{ path: string; lines: unknown[] }> {
        const path = join(tempFolder(), 'relay.sock');
        const lines: unknown[] = [];
        const server = createServer(socket => {
            let buffer = '';
            socket.setEncoding('utf8');
            socket.on('data', (chunk: string) => {
                buffer += chunk;
                const end = buffer.indexOf('\n');
                if (end < 0) return;
                const line = JSON.parse(buffer.slice(0, end));
                lines.push(line);
                socket.end(`${JSON.stringify(answer(line))}\n`);
            });
        });
        servers.push(server);
        await new Promise<void>(resolve => server.listen(path, resolve));
        return { path, lines };
    }

    /** Sends the messages, waits for the given number of answers, and then closes stdin. */
    async function run(socketPath: string, token: string | undefined, messages: string[], answerCount: number): Promise<unknown[]> {
        const input = new PassThrough();
        const output = new PassThrough();
        let text = '';
        output.setEncoding('utf8');
        output.on('data', (chunk: string) => (text += chunk));
        const answers = () =>
            text
                .split('\n')
                .filter(Boolean)
                .map(line => JSON.parse(line));
        const done = runMcpShim({ input, output, socketPath, token });
        messages.forEach(message => input.write(`${message}\n`));
        while (answers().length < answerCount) await new Promise(resolve => setTimeout(resolve, 5));
        input.end();
        await done;
        return answers();
    }

    it('sends each message with the token to the relay, and writes the answers of the app', async () => {
        const relay = await fakeRelay(line =>
            line.message.id === undefined ? { ok: true, result: null } : { ok: true, result: { jsonrpc: '2.0', id: line.message.id, result: {} } }
        );
        const answers = await run(
            relay.path,
            TOKEN,
            [JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }), JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), 'not json'],
            2
        );
        expect(relay.lines).toEqual([
            { relay: 'mcp', token: TOKEN, message: { jsonrpc: '2.0', id: 1, method: 'ping' } },
            { relay: 'mcp', token: TOKEN, message: { jsonrpc: '2.0', method: 'notifications/initialized' } }
        ]);
        expect(answers).toContainEqual({ jsonrpc: '2.0', id: 1, result: {} });
        expect(answers).toContainEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'The message is not valid JSON.' } });
        expect(answers).toHaveLength(2);
    });

    it('answers with an error when no app is connected, when no runtime listens, and when the session has no token', async () => {
        const relay = await fakeRelay(() => ({ ok: false, error: { code: 'noWindow', message: RELAY_NOT_CONNECTED } }));
        const ping = JSON.stringify({ jsonrpc: '2.0', id: 'a', method: 'ping' });
        expect(await run(relay.path, TOKEN, [ping], 1)).toEqual([{ jsonrpc: '2.0', id: 'a', error: { code: -32000, message: RELAY_NOT_CONNECTED } }]);
        expect(await run(join(tempFolder(), 'none.sock'), TOKEN, [ping], 1)).toEqual([
            { jsonrpc: '2.0', id: 'a', error: { code: -32000, message: RELAY_NOT_CONNECTED } }
        ]);
        expect(await run(relay.path, undefined, [ping, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })], 1)).toEqual([
            { jsonrpc: '2.0', id: 'a', error: { code: -32000, message: MCP_TOKEN_MISSING } }
        ]);
    });

    it('closes the open relay connections when stdin closes', async () => {
        const path = join(tempFolder(), 'relay.sock');
        let received!: () => void;
        const lineReceived = new Promise<void>(resolve => (received = resolve));
        let closed!: () => void;
        const connectionClosed = new Promise<void>(resolve => (closed = resolve));
        // The relay never answers, as for a tool that is waiting for an approval.
        const server = createServer(socket => {
            socket.on('data', () => received());
            socket.on('close', () => closed());
        });
        servers.push(server);
        await new Promise<void>(resolve => server.listen(path, resolve));
        const input = new PassThrough();
        const output = new PassThrough();
        let text = '';
        output.setEncoding('utf8');
        output.on('data', (chunk: string) => (text += chunk));
        const done = runMcpShim({ input, output, socketPath: path, token: TOKEN });
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_task_status' } })}\n`);
        await lineReceived;
        input.end();
        await done;
        await connectionClosed;
        expect(text).toBe('');
    });
});
