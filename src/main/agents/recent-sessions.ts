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
}

/** A place with Claude Code data folders: this Mac or an SSH host. */
interface Machine {
    io: AgentFileIo;
    roots: readonly string[];
    /** Returns the app path of a path on the machine. */
    toApp(machinePath: string): string;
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
    private readonly cache = new Map<string, CacheEntry>();

    constructor(options: RecentSessionsOptions = {}) {
        this.roots = options.roots ?? claudeDataRoots;
        this.now = options.now ?? Date.now;
        this.hosts = options.hosts ?? noAgentFileHosts;
        this.remoteHosts = options.remoteHosts ?? (() => []);
    }

    /** The recent interactive sessions, the newest first. */
    async list(): Promise<RecentSession[]> {
        const since = this.now() - RECENT_SESSION_DAYS * DAY_MS;
        const machines: Machine[] = [
            { io: localAgentFiles, roots: this.roots(), toApp: machinePath => machinePath },
            ...this.remoteHosts().map(host => ({ io: host.files, roots: host.roots.claude, toApp: host.toApp }))
        ];
        const lists = await Promise.all(
            machines.flatMap(machine =>
                machine.roots.map(root =>
                    recentFiles(machine, path.join(root, 'projects'), since).catch(error => {
                        // A host can drop during the list. The list then has the sessions of the other machines.
                        console.warn(`[recent-sessions] ShipWarden cannot list the sessions in ${machine.toApp(root)}: ${String(error)}`);
                        return [] as TranscriptFile[];
                    })
                )
            )
        );
        const files = lists.flat();
        files.sort((a, b) => b.mtimeMs - a.mtimeMs);
        const seen = new Set<string>();
        const sessions: RecentSession[] = [];
        const kept = new Set<string>();
        for (const file of files) {
            if (sessions.length >= MAX_RECENT_SESSIONS) break;
            kept.add(file.key);
            const session = await this.read(file);
            // A resume in another folder makes a copy. The newest copy wins.
            if (!session || seen.has(session.sessionId)) continue;
            seen.add(session.sessionId);
            sessions.push(session);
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
        let session: RecentSession | undefined;
        try {
            const summary = await summarizeFile(file.machine.io, file.path, file.size);
            const found = recentSessionOf(summary, { transcript: file.key, sessionId: file.sessionId, updatedAt: file.mtimeMs });
            session = found && { ...found, cwd: file.machine.toApp(found.cwd) };
        } catch {
            session = undefined;
        }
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
async function summarizeFile(io: AgentFileIo, file: string, size: number): Promise<TranscriptSummary> {
    const headSize = Math.min(size, HEAD_BYTES);
    const head = await io.readRange(file, 0, headSize);
    // The last line of the head can be incomplete. A file that fits in the head has only complete lines.
    let summary = summarizeTranscriptLines({}, lines(head, false, headSize < size));
    if (size > headSize) {
        const tailStart = Math.max(headSize, size - TAIL_BYTES);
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
