import { promises as fs, realpathSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agentDataRoots } from '../agents/agent-files';
import { AgentFilesService, MAX_AGENT_FILE_READ_BYTES, type AgentFileApp } from './agent-files';
import { AGENT_FILE_CHANGED } from './protocol';

function until(test: () => boolean, timeout = 5000): Promise<void> {
    const start = Date.now();
    return new Promise((resolve, reject) => {
        const check = () => {
            if (test()) resolve();
            else if (Date.now() - start > timeout) reject(new Error('The condition did not come true in time.'));
            else setTimeout(check, 20);
        };
        check();
    });
}

/** A fake app connection that records its notifications. `close` runs the close listeners. */
function fakeApp(): AgentFileApp & { files: string[]; close(): void } {
    const listeners: (() => void)[] = [];
    const files: string[] = [];
    return {
        files,
        sendNotification: async (method, params) => {
            if (method === AGENT_FILE_CHANGED) files.push(params.file);
        },
        onClose: listener => listeners.push(listener),
        close: () => listeners.forEach(listener => listener())
    };
}

describe('AgentFilesService', () => {
    let home: string;
    let transcript: string;
    let service: AgentFilesService;

    beforeEach(async () => {
        home = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), 'sw-runtime-agent-files-')));
        transcript = path.join(home, '.codex', 'sessions', '2026', 'rollout-1.jsonl');
        await fs.mkdir(path.dirname(transcript), { recursive: true });
        await fs.writeFile(transcript, '{"a":1}\n');
        service = new AgentFilesService(agentDataRoots(home, {}));
    });

    afterEach(async () => {
        service.dispose();
        await fs.rm(home, { recursive: true, force: true });
    });

    it('reads the Codex folder too, and refuses a range that is not valid', async () => {
        expect(Buffer.from(await service.readRange(transcript, 0, 100), 'base64').toString('utf8')).toBe('{"a":1}\n');
        await expect(service.readRange(transcript, -1, 10)).rejects.toThrow('integers');
        await expect(service.readRange(transcript, 0, MAX_AGENT_FILE_READ_BYTES + 1)).rejects.toThrow('smaller parts');
        await expect(service.stat('relative.jsonl')).rejects.toThrow('absolute path');
        expect(await service.list(path.join(home, '.claude', 'missing'))).toEqual([]);
    });

    it('sends a change only to the apps that watch the file, and stops the watches of an app when it closes', async () => {
        const first = fakeApp();
        const second = fakeApp();
        await service.watch(first, transcript);
        await service.watch(second, transcript);
        await fs.appendFile(transcript, '{"b":2}\n');
        await until(() => first.files.length > 0 && second.files.length > 0);
        expect(first.files[0]).toBe(transcript);

        service.unwatch(second, transcript);
        first.close();
        const counts = [first.files.length, second.files.length];
        await fs.appendFile(transcript, '{"c":3}\n');
        await new Promise(resolve => setTimeout(resolve, 200));
        expect([first.files.length, second.files.length]).toEqual(counts);
    });

    it('stops the watches of an app whose connection closes during the check, or is disposed without a close', async () => {
        const closing = fakeApp();
        const watching = service.watch(closing, transcript);
        closing.close();
        await watching;

        const disposeListeners: (() => void)[] = [];
        const disposed = { ...fakeApp(), onDispose: (listener: () => void) => disposeListeners.push(listener) };
        await service.watch(disposed, transcript);
        disposeListeners.forEach(listener => listener());

        const live = fakeApp();
        await service.watch(live, transcript);
        await fs.appendFile(transcript, '{"b":2}\n');
        await until(() => live.files.length > 0);
        expect(closing.files).toEqual([]);
        expect(disposed.files).toEqual([]);
    });

    it('sends the change to the other apps when the send to a closed connection throws, and stops the closed one', async () => {
        let sends = 0;
        const broken: AgentFileApp = {
            sendNotification: () => {
                sends++;
                throw new Error('The connection is disposed.');
            },
            onClose: () => undefined
        };
        const rejecting: AgentFileApp = {
            sendNotification: async () => {
                sends++;
                throw new Error('The connection is closed.');
            },
            onClose: () => undefined
        };
        const live = fakeApp();
        await service.watch(broken, transcript);
        await service.watch(rejecting, transcript);
        await service.watch(live, transcript);
        await fs.appendFile(transcript, '{"b":2}\n');
        await until(() => live.files.length > 0);
        expect(sends).toBe(2);

        // The failed apps have no watches now. Only the live app gets the next change.
        await new Promise(resolve => setTimeout(resolve, 50));
        await fs.appendFile(transcript, '{"c":3}\n');
        await until(() => live.files.length > 1);
        expect(sends).toBe(2);
    });
});
