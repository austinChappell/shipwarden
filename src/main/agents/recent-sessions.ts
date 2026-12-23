import * as path from 'path';
import { sessionIdOf } from '@shared/pinned-sessions';
import {
    MAX_RECENT_SESSIONS,
    RECENT_SESSION_DAYS,
    recentSessionOf,
    summarizeTranscriptLines,
    type RecentSession,
    type TranscriptSummary
} from '@shared/recent-sessions';
import { claudeDataRoots } from '../automations/token-counter';
import { localAgentFiles, noAgentFileHosts, type AgentFileHosts, type AgentFileIo, type RemoteAgentMachine } from './agent-files';
import { copyTranscriptFor, resumeMachineOf } from './session-resume';

/** ShipWarden reads this many bytes from the start of a transcript: the folder, the branch, and the first prompt. */
const HEAD_BYTES = 128 * 1024;
/** ShipWarden reads this many bytes from the end of a transcript: the newest title and branch. */
const TAIL_BYTES = 256 * 1024;
/**
 * The tail of a transcript on a host. As base64, a result must stay smaller than `MAX_INLINE_RESULT_BYTES` (256 KiB),
 * so the read needs no second `ssh` command. 128 KiB is about 171 KiB as base64.
 */
const REMOTE_TAIL_BYTES = 128 * 1024;
/** The time limit of the list and the reads of one host. A slow or dead host must not stop the sessions of the Mac. */
const HOST_TIME_LIMIT_MS = 8000;
/** The largest number of reads at the same time on one host. */
const HOST_PARALLEL_READS = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

interface CacheEntry {
    mtimeMs: number;
    size: number;
    session: RecentSession | undefined;
}

export interface RecentSessionsOptions {
    roots?: () => readonly string[];
    now?: () => number;
    /** Finds the host of a `sw-ssh://` transcript, for a resume. */
    hosts?: AgentFileHosts;
    /** The connected SSH hosts. The list adds the recent sessions of their agents. */
    remoteHosts?: () => readonly RemoteAgentMachine[];
    /** The time limit of each host in one list. Only the tests change it. */
    hostTimeLimitMs?: number;
}

/** A place with Claude Code data folders: this Mac or an SSH host. */
interface Machine {
    io: AgentFileIo;
    roots: readonly string[];
    /** Returns the app path of a path on the machine. */
    toApp(machinePath: string): string;
    /** The limits of a host for one list. This Mac has no limits. */
    limit?: HostLimit;
}

/** The time limit and the parallel reads of one host in one list. */
class HostLimit {
    private running = 0;
    private readonly waiting: (() => void)[] = [];
    private readonly expired: Promise<undefined>;
    private timer: NodeJS.Timeout | undefined;
    /** True after the time limit. Then each next call of the host stops at once. */
    over = false;

    constructor(timeLimitMs: number) {
        this.expired = new Promise(resolve => {
            this.timer = setTimeout(() => {
                this.over = true;
                resolve(undefined);
            }, timeLimitMs);
            this.timer.unref?.();
        });
    }

    /** Runs the call when a place is free. Returns undefined when the time limit comes first. */
    async run<T>(call: () => Promise<T>): Promise<T | undefined> {
        if (this.over) return undefined;
        if (this.running >= HOST_PARALLEL_READS) await new Promise<void>(resolve => this.waiting.push(resolve));
        this.running++;
        try {
            if (this.over) return undefined;
            return await Promise.race([call(), this.expired]);
        } finally {
            this.running--;
            this.waiting.shift()?.();
        }
    }

    dispose(): void {
        clearTimeout(this.timer);
    }
}

/**
 * Lists the Claude Code sessions of the last RECENT_SESSION_DAYS days from the transcripts in
 * `<Claude data>/projects/<folder>/<session ID>.jsonl`, on this Mac and on the connected SSH hosts. ShipWarden reads
 * only the start and the end of each transcript, and it keeps the result until the file changes. A session on a host
 * has `sw-ssh://` paths for its transcript and its folder.
 */
export class RecentSessions {
    private readonly roots: () => readonly string[];
    private readonly now: () => number;
    private readonly hosts: AgentFileHosts;
    private readonly remoteHosts: () => readonly RemoteAgentMachine[];
    private readonly hostTimeLimitMs: number;
    private readonly cache = new Map<string, CacheEntry>();

    constructor(options: RecentSessionsOptions = {}) {
        this.roots = options.roots ?? claudeDataRoots;
        this.now = options.now ?? Date.now;
        this.hosts = options.hosts ?? noAgentFileHosts;
        this.remoteHosts = options.remoteHosts ?? (() => []);
        this.hostTimeLimitMs = options.hostTimeLimitMs ?? HOST_TIME_LIMIT_MS;
    }

    /**
     * The recent interactive sessions, the newest first. Each host has a time limit, so a slow or dead host does not
     * stop the list. The list then has the sessions that the host gave in that time.
     */
    async list(): Promise<RecentSession[]> {
        const since = this.now() - RECENT_SESSION_DAYS * DAY_MS;
        const machines: Machine[] = [
            { io: localAgentFiles, roots: this.roots(), toApp: machinePath => machinePath },
            ...this.remoteHosts().map(host => ({
                io: host.files,
                roots: host.roots.claude,
                toApp: host.toApp,
                limit: new HostLimit(this.hostTimeLimitMs)
            }))
        ];
        try {
            return await this.listOf(machines, since);
        } finally {
            for (const machine of machines) machine.limit?.dispose();
        }
    }

    private async listOf(machines: readonly Machine[], since: number): Promise<RecentSession[]> {
        const lists = await Promise.all(
            machines.flatMap(machine =>
                machine.roots.map(async root => {
                    try {
                        const listed = recentFiles(machine, path.join(root, 'projects'), since);
                        return (machine.limit ? await machine.limit.run(() => listed) : await listed) ?? [];
                    } catch (error) {
                        // A host can drop during the list. The list then has the sessions of the other machines.
                        console.warn(`[recent-sessions] ShipWarden cannot list the sessions in ${machine.toApp(root)}: ${String(error)}`);
                        return [] as TranscriptFile[];
                    }
                })
            )
        );
        const files = lists.flat();
        files.sort((a, b) => b.mtimeMs - a.mtimeMs);
        const seen = new Set<string>();
        const sessions: RecentSession[] = [];
        const kept = new Set<string>();
        // Read the files in groups, the newest first. The reads of a group run at the same time, so a host does not
        // make the reads of the other machines wait. The sessions keep the order of the files.
        let next = 0;
        while (sessions.length < MAX_RECENT_SESSIONS && next < files.length) {
            const group = files.slice(next, next + MAX_RECENT_SESSIONS - sessions.length);
            next += group.length;
            const read = await Promise.all(
                group.map(file => {
                    kept.add(file.key);
                    return this.read(file);
                })
            );
            for (const session of read) {
                if (sessions.length >= MAX_RECENT_SESSIONS) break;
                // A resume in another folder makes a copy. The newest copy wins.
                if (!session || seen.has(session.sessionId)) continue;
                seen.add(session.sessionId);
                sessions.push(session);
            }
        }
        for (const key of this.cache.keys()) if (!kept.has(key)) this.cache.delete(key);
        return sessions;
    }

    /**
     * Makes a recent session available to Claude Code in the target folder. Returns the transcript path there. A session
     * on an SSH host resumes only in a folder on the same host, and the result is a `sw-ssh://` path. Throws an error
     * when the transcript is not a Claude Code transcript.
     */
    async prepareResume(transcript: string, cwd: string): Promise<string> {
        const machine = resumeMachineOf(String(transcript ?? ''), String(cwd ?? ''), this.hosts, this.roots());
        const sessionId = sessionIdOf(machine.source);
        if (!sessionId) throw new Error('The transcript name is not a Claude Code session ID.');
        return machine.toApp(await copyTranscriptFor(machine.source, sessionId, machine.cwd, undefined, machine.io));
    }

    private async read(file: TranscriptFile): Promise<RecentSession | undefined> {
        const cached = this.cache.get(file.key);
        if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) return cached.session;
        const { machine } = file;
        const tailBytes = machine.limit ? REMOTE_TAIL_BYTES : TAIL_BYTES;
        let summary: TranscriptSummary | undefined;
        try {
            const reading = () => summarizeFile(machine.io, file.path, file.size, tailBytes);
            summary = machine.limit ? await machine.limit.run(reading) : await reading();
        } catch {
            summary = undefined;
        }
        // A failed read or the time limit saves nothing. For a host, a dropped link makes each read fail, and a saved
        // result would hide the session until its file changes.
        if (!summary) return undefined;
        const found = recentSessionOf(summary, { transcript: file.key, sessionId: file.sessionId, updatedAt: file.mtimeMs });
        const session = found && { ...found, cwd: machine.toApp(found.cwd) };
        this.cache.set(file.key, { mtimeMs: file.mtimeMs, size: file.size, session });
        return session;
    }
}

interface TranscriptFile {
    machine: Machine;
    /** The path on the machine. */
    path: string;
    /** The app path: the path on this Mac, or the `sw-ssh://` path on a host. */
    key: string;
    sessionId: string;
    mtimeMs: number;
    size: number;
}

/** Returns the transcripts in the folders of `projects` that changed after `since`. Subagent transcripts are not included. */
async function recentFiles(machine: Machine, projects: string, since: number): Promise<TranscriptFile[]> {
    const folders = (await machine.io.list(projects)).filter(folder => folder.isDirectory);
    const lists = await Promise.all(
        folders.map(async folder => {
            const dir = path.join(projects, folder.name);
            const entries = await machine.io.list(dir);
            return entries.flatMap(entry => {
                const file = path.join(dir, entry.name);
                const sessionId = sessionIdOf(file);
                if (!sessionId || !entry.isFile || entry.mtimeMs < since) return [];
                return [{ machine, path: file, key: machine.toApp(file), sessionId, mtimeMs: entry.mtimeMs, size: entry.size }];
            });
        })
    );
    return lists.flat();
}

/** Reads the start and the end of a transcript and returns its summary. */
async function summarizeFile(io: AgentFileIo, file: string, size: number, tailBytes: number): Promise<TranscriptSummary> {
    const headSize = Math.min(size, HEAD_BYTES);
    const head = await io.readRange(file, 0, headSize);
    // The last line of the head can be incomplete. A file that fits in the head has only complete lines.
    let summary = summarizeTranscriptLines({}, lines(head, false, headSize < size));
    if (size > headSize) {
        const tailStart = Math.max(headSize, size - tailBytes);
        const tail = await io.readRange(file, tailStart, size - tailStart);
        summary = summarizeTranscriptLines(summary, lines(tail, tailStart > headSize, false));
    }
    return summary;
}

/** Returns the lines of a buffer. It skips an incomplete first line or an incomplete last line. */
function lines(buffer: Buffer, skipFirst: boolean, skipLast: boolean): string[] {
    const from = skipFirst ? buffer.indexOf(0x0a) + 1 : 0;
    const to = skipLast ? buffer.lastIndexOf(0x0a) : buffer.length;
    if (from <= 0 && skipFirst) return [];
    if (to < from) return [];
    return buffer.subarray(from, to).toString('utf8').split('\n').filter(Boolean);
}
