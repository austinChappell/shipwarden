import { promises as fs, realpathSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TokenCounter } from '../automations/token-counter';
import {
    agentDataRoots,
    agentFileHostsOf,
    isInsideRoots,
    localAgentFiles,
    remoteAgentFileHosts,
    type AgentFileHosts,
    type HostAgentFiles
} from './agent-files';
import { PinnedSessions } from './pinned-sessions';
import { RecentSessions } from './recent-sessions';
import { TranscriptIndex } from './transcript-index';
import { readChatTranscript } from './transcript-reader';
import { ChatTranscriptWatcher, TranscriptWatcher } from './transcript-watcher';

const SESSION = '1c9b47cc-a11d-4e49-a0f7-78590b290474';
const NOW = Date.UTC(2026, 11, 20, 12);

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

function transcriptLines(prompt: string, cwd: string): string {
    const lines = [
        {
            type: 'user',
            uuid: 'u1',
            cwd,
            gitBranch: 'main',
            entrypoint: 'cli',
            timestamp: new Date(NOW).toISOString(),
            message: { role: 'user', content: prompt }
        },
        {
            type: 'assistant',
            uuid: 'a1',
            timestamp: new Date(NOW).toISOString(),
            message: {
                id: 'm1',
                role: 'assistant',
                model: 'claude-sonnet-4-5',
                content: [{ type: 'text', text: 'Done.' }],
                usage: { input_tokens: 10, output_tokens: 5 }
            }
        }
    ];
    return `${lines.map(line => JSON.stringify(line)).join('\n')}\n`;
}

/**
 * A fake SSH host with the ID `h1`. Its "home folder" is a temporary folder of this machine, and its agent files are the
 * local functions. So the readers use the remote code paths with real files.
 */
function fakeHost(home: string): { files: HostAgentFiles; registry: Parameters<typeof agentFileHostsOf>[0]; hosts: AgentFileHosts } {
    const watcher = new Map<string, Set<() => void>>();
    const roots = agentDataRoots(home, {});
    const fsWatcher = new TranscriptWatcher(file => watcher.get(file)?.forEach(listener => listener()), [...roots.claude, ...roots.codex]);
    const files: HostAgentFiles = {
        ...localAgentFiles,
        roots: () => roots,
        async watch(file, onChange) {
            fsWatcher.start(file);
            const listeners = watcher.get(file) ?? new Set();
            listeners.add(onChange);
            watcher.set(file, listeners);
            return () => {
                listeners.delete(onChange);
                fsWatcher.stop(file);
            };
        }
    };
    const host = { id: 'h1', state: 'connected', agentFiles: files };
    const local = { id: 'local', state: 'connected' };
    const registry = {
        resolve: (uri: string) => {
            if (!uri.startsWith('sw-ssh://h1/')) throw new Error(`ShipWarden has no host for "${uri}".`);
            return { host, path: uri.slice('sw-ssh://h1'.length) };
        },
        all: () => [local, host]
    };
    return { files, registry, hosts: agentFileHostsOf(registry) };
}

describe('the transcript readers for an agent on an SSH host', () => {
    let dir: string;
    let home: string;
    let projects: string;
    let transcript: string;
    let uri: string;
    let host: ReturnType<typeof fakeHost>;

    beforeEach(async () => {
        dir = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), 'sw-agent-files-')));
        home = path.join(dir, 'host-home');
        projects = path.join(home, '.claude', 'projects');
        await fs.mkdir(path.join(projects, '-home-me-app'), { recursive: true });
        transcript = path.join(projects, '-home-me-app', `${SESSION}.jsonl`);
        await fs.writeFile(transcript, transcriptLines('Fix the remote test', '/home/me/app'));
        await fs.utimes(transcript, new Date(NOW), new Date(NOW));
        uri = `sw-ssh://h1${transcript}`;
        host = fakeHost(home);
    });

    afterEach(async () => {
        await fs.rm(dir, { recursive: true, force: true });
    });

    it('finds the host of a sw-ssh path, and no host for a local path', () => {
        expect(host.hosts('/Users/me/.claude/projects/x/y.jsonl')).toBeUndefined();
        const remote = host.hosts(uri);
        expect(remote?.path).toBe(transcript);
        expect(remote?.toApp('/a/b')).toBe('sw-ssh://h1/a/b');
        expect(() => host.hosts('sw-ssh://h2/x.jsonl')).toThrow('no host');
        expect(remoteAgentFileHosts(host.registry).map(machine => machine.roots.claude)).toEqual([[path.join(home, '.claude')]]);
    });

    it('reads the chat of a remote transcript in the data folders of the host', async () => {
        const chunk = await readChatTranscript(uri, -1, host.hosts);
        expect(chunk.lines).toHaveLength(2);
        expect(chunk.offset).toBe((await fs.stat(transcript)).size);
        await expect(readChatTranscript(`sw-ssh://h1${path.join(home, 'notes.jsonl')}`, -1, host.hosts)).rejects.toThrow('agent data folder');
    });

    it('watches a remote transcript and reports the sw-ssh path', async () => {
        const changed: string[] = [];
        const watcher = new ChatTranscriptWatcher(file => changed.push(file), [], host.hosts);
        await watcher.start(uri);
        await fs.appendFile(transcript, '{"type":"user"}\n');
        await until(() => changed.length > 0);
        expect(changed[0]).toBe(uri);
        watcher.stop(uri);
        await expect(watcher.start(`sw-ssh://h1${path.join(home, 'x.jsonl')}`)).rejects.toThrow('agent data folder');
        watcher.dispose();
    });

    it('counts the tokens of a remote transcript', async () => {
        const counter = new TokenCounter([], host.hosts);
        expect((await counter.count(uri, 0)).tokens).toBeGreaterThan(0);
        await expect(counter.count(`sw-ssh://h1${path.join(home, 'x.jsonl')}`, 0)).rejects.toThrow('data folder');
    });

    it('lists the recent sessions of a connected host with sw-ssh paths, and resumes one only on the same host', async () => {
        const recent = new RecentSessions({ roots: () => [], now: () => NOW, hosts: host.hosts, remoteHosts: () => remoteAgentFileHosts(host.registry) });
        const list = await recent.list();
        expect(list.map(item => [item.sessionId, item.transcript, item.cwd])).toEqual([[SESSION, uri, 'sw-ssh://h1/home/me/app']]);

        const destination = await recent.prepareResume(uri, 'sw-ssh://h1/home/me/other');
        expect(destination).toBe(`sw-ssh://h1${path.join(projects, '-home-me-other', `${SESSION}.jsonl`)}`);
        expect(await fs.readFile(path.join(projects, '-home-me-other', `${SESSION}.jsonl`), 'utf8')).toBe(await fs.readFile(transcript, 'utf8'));
        await expect(recent.prepareResume(uri, '/Users/me/app')).rejects.toThrow('Resume it in a worktree on the same host');
        await expect(recent.prepareResume('/Users/me/.claude/projects/x/y.jsonl', 'sw-ssh://h1/home/me/app')).rejects.toThrow('Resume it in a local worktree');
    });

    it('pins a remote session with its fallback name, and resumes it on the host without a backup copy', async () => {
        const backupDir = path.join(dir, 'backups');
        const asked: string[] = [];
        const pins = new PinnedSessions({
            file: path.join(dir, 'pins.json'),
            onChanged: () => undefined,
            ask: async (_pin, prompt) => {
                asked.push(prompt);
                return 'Remote fix';
            },
            roots: () => [],
            backupDir,
            hosts: host.hosts
        });
        const pin = await pins.pin({ transcript: uri, cwd: 'sw-ssh://h1/home/me/app', fallbackName: 'x' });
        expect(pin).toMatchObject({ transcript: uri, cwd: 'sw-ssh://h1/home/me/app', sessionId: SESSION, name: 'x' });
        // The agent of the Mac does not get the session text of the host. The pin keeps its fallback name.
        expect(pin.naming).toBeUndefined();
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(asked).toEqual([]);
        expect((await pins.list())[0]?.name).toBe('x');
        await pins.backupAll();
        expect(await fs.readdir(backupDir).catch(() => [])).toEqual([]);

        const resumed = await pins.prepareResume(pin.id, { cwd: 'sw-ssh://h1/home/me/other' });
        expect(resumed.transcript).toBe(`sw-ssh://h1${path.join(projects, '-home-me-other', `${SESSION}.jsonl`)}`);
        expect(resumed.cwd).toBe('sw-ssh://h1/home/me/other');
        await expect(pins.prepareResume(pin.id, { cwd: '/Users/me/app' })).rejects.toThrow('same host');
        await expect(pins.pin({ transcript: `sw-ssh://h1${path.join(home, 'x.jsonl')}`, cwd: 'sw-ssh://h1/home/me/app' })).rejects.toThrow('agent data folder');
    });

    it('indexes a remote transcript from its updates, keeps it at a local scan, and gives its folder as a sw-ssh path', async () => {
        const localRoot = path.join(dir, 'local-claude');
        await fs.mkdir(path.join(localRoot, 'projects'), { recursive: true });
        const index = new TranscriptIndex({ file: path.join(dir, 'index.db'), roots: () => [localRoot], hosts: host.hosts });
        try {
            index.update(uri);
            await index.idle();
            const hits = (await index.search({ text: 'remote' })).hits;
            expect(hits.map(hit => [hit.sessionId, hit.transcript, hit.cwd])).toEqual([[SESSION, uri, 'sw-ssh://h1/home/me/app']]);
            await index.scan();
            expect((await index.search({ text: 'remote', folders: ['sw-ssh://h1/home/me/app'] })).hits).toHaveLength(1);
        } finally {
            index.close();
        }
    });
});

describe('isInsideRoots', () => {
    it('accepts an absolute path in a folder and refuses a path that is not absolute', () => {
        const root = path.resolve('/Users/me/.claude');
        expect(isInsideRoots(path.join(root, 'projects', 'p', 's.jsonl'), [root])).toBe(true);
        expect(isInsideRoots(path.join(root, '..', 'other.jsonl'), [root])).toBe(false);
        // A relative path resolves against the working folder of the process. So it is never inside, also when it matches.
        const relative = path.relative(process.cwd(), path.join(root, 'projects', 'p', 's.jsonl'));
        expect(path.resolve(relative).startsWith(root)).toBe(true);
        expect(isInsideRoots(relative, [root])).toBe(false);
    });
});
