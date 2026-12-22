import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { localAgentFiles, type HostAgentFiles, type RemoteAgentMachine } from './agent-files';
import { RecentSessions } from './recent-sessions';

const NOW = Date.UTC(2026, 10, 19, 12);
const HOUR = 60 * 60 * 1000;
const ID_A = '1c9b47cc-a11d-4e49-a0f7-78590b290474';
const ID_B = '2c9b47cc-a11d-4e49-a0f7-78590b290474';
const ID_C = '3c9b47cc-a11d-4e49-a0f7-78590b290474';
const ID_D = '4c9b47cc-a11d-4e49-a0f7-78590b290474';

function transcript(prompt: string, extra: { entrypoint?: string; title?: string; padding?: number } = {}): string {
    const lines = [
        { type: 'user', message: { role: 'user', content: prompt }, cwd: '/w/app', gitBranch: 'main', entrypoint: extra.entrypoint ?? 'cli' },
        ...Array.from({ length: extra.padding ?? 0 }, (_, index) => ({ type: 'assistant', uuid: `a${index}`, message: { content: 'x'.repeat(1000) } })),
        { type: 'user', message: { role: 'user', content: 'later' }, cwd: '/w/app', gitBranch: 'feature' },
        ...(extra.title ? [{ type: 'ai-title', aiTitle: extra.title }] : [])
    ];
    return `${lines.map(line => JSON.stringify(line)).join('\n')}\n`;
}

describe('RecentSessions', () => {
    let dir: string;
    let root: string;
    let folder: string;

    beforeEach(async () => {
        dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shipwarden-recent-'));
        root = path.join(dir, '.claude');
        folder = path.join(root, 'projects', '-w-app');
        await fs.mkdir(folder, { recursive: true });
    });
    afterEach(async () => {
        await fs.rm(dir, { recursive: true, force: true });
    });

    async function write(id: string, content: string, ageMs: number, into = folder): Promise<string> {
        const file = path.join(into, `${id}.jsonl`);
        await fs.writeFile(file, content);
        const time = new Date(NOW - ageMs);
        await fs.utimes(file, time, time);
        return file;
    }

    it('lists the interactive sessions of the last 3 days, the newest first', async () => {
        await write(ID_A, transcript('First task', { title: 'Fix the login test' }), 2 * HOUR);
        await write(ID_B, transcript('Second task', { padding: 600 }), HOUR);
        await write(ID_C, transcript('Old task'), 4 * 24 * HOUR);
        await write(ID_D, transcript('Print run', { entrypoint: 'sdk-cli' }), HOUR);
        const recent = new RecentSessions({ roots: () => [root], now: () => NOW });
        const list = await recent.list();
        expect(list.map(item => [item.sessionId, item.name, item.branch])).toEqual([
            [ID_B, 'Second task', 'feature'],
            [ID_A, 'Fix the login test', 'feature']
        ]);
        expect(list[0]?.cwd).toBe('/w/app');
    });

    /** A fake host. Its files are in a folder of this Mac. `readRange` can fail, wait, or count its calls. */
    function fakeHost(readRange: HostAgentFiles['readRange'] = localAgentFiles.readRange): RemoteAgentMachine & { hostRoot: string } {
        const hostRoot = path.join(dir, 'host', '.claude');
        const files = { ...localAgentFiles, readRange } as HostAgentFiles;
        return { files, roots: { claude: [hostRoot], codex: [] }, toApp: onHost => `sw-ssh://h1${onHost}`, hostRoot };
    }

    it('does not save a failed read of a host, so the session shows at the next list', async () => {
        let fail = true;
        const host = fakeHost(async (file, start, length) => {
            if (fail) throw new Error('The host "h1" is reconnecting.');
            return localAgentFiles.readRange(file, start, length);
        });
        const hostFolder = path.join(host.hostRoot, 'projects', '-w-app');
        await fs.mkdir(hostFolder, { recursive: true });
        await write(ID_B, transcript('Host task'), HOUR, hostFolder);
        const recent = new RecentSessions({ roots: () => [root], now: () => NOW, remoteHosts: () => [host] });
        expect(await recent.list()).toEqual([]);
        fail = false;
        expect((await recent.list()).map(item => [item.sessionId, item.cwd])).toEqual([[ID_B, 'sw-ssh://h1/w/app']]);
    });

    it('lists the sessions of the Mac when a host does not answer, and reads a host with a small tail and few parallel reads', async () => {
        await write(ID_A, transcript('Local task'), 2 * HOUR);
        const dead = fakeHost(() => new Promise(() => undefined));
        const hostFolder = path.join(dead.hostRoot, 'projects', '-w-app');
        await fs.mkdir(hostFolder, { recursive: true });
        await write(ID_B, transcript('Host task'), HOUR, hostFolder);
        const started = Date.now();
        const slow = new RecentSessions({ roots: () => [root], now: () => NOW, remoteHosts: () => [dead], hostTimeLimitMs: 200 });
        expect((await slow.list()).map(item => item.sessionId)).toEqual([ID_A]);
        expect(Date.now() - started).toBeLessThan(2000);

        // A list of a folder that does not answer stops at the time limit too.
        const deadList = { ...fakeHost(), files: { ...localAgentFiles, list: () => new Promise(() => undefined) } as unknown as HostAgentFiles };
        const blocked = new RecentSessions({ roots: () => [root], now: () => NOW, remoteHosts: () => [deadList], hostTimeLimitMs: 200 });
        expect((await blocked.list()).map(item => item.sessionId)).toEqual([ID_A]);

        const lengths: number[] = [];
        let running = 0;
        let most = 0;
        const counted = fakeHost(async (file, start, length) => {
            lengths.push(length);
            running++;
            most = Math.max(most, running);
            await new Promise(resolve => setTimeout(resolve, 5));
            running--;
            return localAgentFiles.readRange(file, start, length);
        });
        await write(ID_B, transcript('Large host task', { padding: 600 }), HOUR, hostFolder);
        await write(ID_C, transcript('Host task C'), HOUR, hostFolder);
        await write(ID_D, transcript('Host task D'), HOUR, hostFolder);
        const id = (n: number) => `${n}c9b47cc-a11d-4e49-a0f7-78590b290475`;
        for (let n = 5; n <= 9; n++) await write(id(n), transcript(`Host task ${n}`), HOUR, hostFolder);
        const list = await new RecentSessions({ roots: () => [root], now: () => NOW, remoteHosts: () => [counted] }).list();
        expect(list).toHaveLength(9);
        expect(list.find(item => item.sessionId === ID_B)?.branch).toBe('feature');
        expect(Math.max(...lengths)).toBeLessThanOrEqual(128 * 1024);
        expect(most).toBeLessThanOrEqual(3);
    });

    it('shows a session one time when a resume made a copy in another folder', async () => {
        const other = path.join(root, 'projects', '-w-other');
        await fs.mkdir(other, { recursive: true });
        await write(ID_A, transcript('Task'), 2 * HOUR);
        const copy = await write(ID_A, transcript('Task'), HOUR, other);
        const list = await new RecentSessions({ roots: () => [root], now: () => NOW }).list();
        expect(list).toHaveLength(1);
        expect(list[0]?.transcript).toBe(copy);
    });

    it('copies the transcript into the Claude Code folder of the target for a resume', async () => {
        const source = await write(ID_A, transcript('Task'), HOUR);
        const recent = new RecentSessions({ roots: () => [root], now: () => NOW });
        const destination = await recent.prepareResume(source, '/w/other');
        expect(destination).toBe(path.join(root, 'projects', '-w-other', `${ID_A}.jsonl`));
        expect(await fs.readFile(destination, 'utf8')).toBe(await fs.readFile(source, 'utf8'));
        await expect(recent.prepareResume(path.join(dir, 'outside.jsonl'), '/w/other')).rejects.toThrow('not in an agent data folder');
    });
});
