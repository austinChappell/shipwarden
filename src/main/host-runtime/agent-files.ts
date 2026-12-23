import { promises as fs } from 'fs';
import * as path from 'path';
import { isInsideRoots, localAgentFiles } from '../agents/agent-files';
import { TranscriptWatcher } from '../agents/transcript-watcher';
import { AGENT_FILE_CHANGED, type AgentFileChangedParams, type AgentFileEntry, type AgentFileRoots, type AgentFileStat } from './protocol';

/** The largest read of one `agentFiles/readRange` call. The transcript readers read at most 4 MiB at a time. */
export const MAX_AGENT_FILE_READ_BYTES = 8 * 1024 * 1024;

/** The connection of one app. The runtime sends the change events of its watches on it. */
export interface AgentFileApp {
    sendNotification(method: string, params: AgentFileChangedParams): Promise<void>;
    onClose(listener: () => void): unknown;
    /** The server disposes a connection after an error. The connection then can send no close event. */
    onDispose?(listener: () => void): unknown;
}

/** Returns the real path of a path. A missing path gives the real path of its nearest parent, with the rest of the path. */
async function realPathOf(file: string): Promise<string> {
    let current = file;
    const rest: string[] = [];
    for (;;) {
        try {
            return path.join(await fs.realpath(current), ...rest.reverse());
        } catch {
            const parent = path.dirname(current);
            if (parent === current) return file;
            rest.push(path.basename(current));
            current = parent;
        }
    }
}

/**
 * The agent files group of the runtime (`docs/ssh-hosts-design.md`, section 8). It reads, lists, copies, and watches
 * only the files in the data folders of the agents on the host (`~/.claude`, `~/.codex`, and the folders of
 * `CLAUDE_CONFIG_DIR` and `CODEX_HOME`). A path outside these folders gets an error, also through a symbolic link.
 */
export class AgentFilesService {
    private readonly allRoots: string[];
    private readonly watcher: TranscriptWatcher;
    /** The watched files of each app, with the number of watches of each file. */
    private readonly watches = new Map<AgentFileApp, Map<string, number>>();
    /** The apps that have the close and dispose listeners. */
    private readonly tracked = new WeakSet<AgentFileApp>();
    /** The apps whose connection closed. A watch of such an app does not start. */
    private readonly gone = new WeakSet<AgentFileApp>();

    constructor(readonly roots: AgentFileRoots) {
        this.allRoots = [...roots.claude, ...roots.codex];
        this.watcher = new TranscriptWatcher(file => this.changed(file), this.allRoots);
    }

    /**
     * Returns the size, the time, and the type of a path, or null when the path does not exist.
     * @throws An `Error` when the path is not in an agent data folder.
     */
    async stat(file: unknown): Promise<AgentFileStat | null> {
        return (await localAgentFiles.stat(await this.check(file))) ?? null;
    }

    /**
     * Reads at most `length` bytes of a file from `start`, as base64.
     * @throws An `Error` when the path is not in an agent data folder, when the range is not valid, or when the file
     * cannot be read.
     */
    async readRange(file: unknown, start: unknown, length: unknown): Promise<string> {
        const checked = await this.check(file);
        if (!Number.isSafeInteger(start) || (start as number) < 0 || !Number.isSafeInteger(length) || (length as number) < 0) {
            throw new Error('The start and the length of the read must be integers that are 0 or more.');
        }
        if ((length as number) > MAX_AGENT_FILE_READ_BYTES) {
            throw new Error(`A read can have at most ${MAX_AGENT_FILE_READ_BYTES} bytes. Read the file in smaller parts.`);
        }
        return (await localAgentFiles.readRange(checked, start as number, length as number)).toString('base64');
    }

    /**
     * Returns the items of a folder with their sizes and times. A missing folder gives an empty list.
     * @throws An `Error` when the path is not in an agent data folder.
     */
    async list(folder: unknown): Promise<AgentFileEntry[]> {
        return localAgentFiles.list(await this.check(folder));
    }

    /**
     * Copies a transcript (a `.jsonl` file) to another place in the agent data folders. Session resume uses it.
     * @throws An `Error` when a path is not a `.jsonl` file in an agent data folder, or when the copy fails.
     */
    async copy(source: unknown, target: unknown): Promise<void> {
        const from = await this.check(source);
        const to = await this.check(target);
        if (!from.endsWith('.jsonl') || !to.endsWith('.jsonl')) throw new Error('Only a transcript (a .jsonl file) can be copied.');
        await localAgentFiles.copy(from, to);
    }

    /**
     * Starts one watch of a transcript for an app. The app gets an `agentFiles/changed` notification at each change. The
     * watches of an app stop when its connection closes.
     * @throws An `Error` when the path is not a transcript in an agent data folder, or when the folder cannot be watched.
     */
    async watch(app: AgentFileApp, file: unknown): Promise<void> {
        // The listeners come before the check, so a close during the check also stops the watch.
        this.track(app);
        const checked = await this.check(file);
        if (this.gone.has(app)) return;
        this.watcher.start(checked);
        let files = this.watches.get(app);
        if (!files) {
            files = new Map();
            this.watches.set(app, files);
        }
        files.set(checked, (files.get(checked) ?? 0) + 1);
    }

    /** Adds the close and dispose listeners of an app one time. */
    private track(app: AgentFileApp): void {
        if (this.tracked.has(app)) return;
        this.tracked.add(app);
        const stop = () => {
            this.gone.add(app);
            this.stopApp(app);
        };
        app.onClose(stop);
        app.onDispose?.(stop);
    }

    /** Stops one watch of a transcript for an app. A file that the app does not watch does nothing. */
    unwatch(app: AgentFileApp, file: unknown): void {
        const files = this.watches.get(app);
        const key = typeof file === 'string' ? path.resolve(file) : '';
        const count = files?.get(key);
        if (!files || !count) return;
        if (count > 1) files.set(key, count - 1);
        else files.delete(key);
        this.watcher.stop(key);
    }

    /** Stops all watches. */
    dispose(): void {
        this.watches.clear();
        this.watcher.dispose();
    }

    private stopApp(app: AgentFileApp): void {
        const files = this.watches.get(app);
        this.watches.delete(app);
        for (const [file, count] of files ?? []) {
            for (let index = 0; index < count; index++) this.watcher.stop(file);
        }
    }

    /**
     * Sends a change to each app that watches the file. A send to a closed connection can throw at once or fail later.
     * In both cases the service stops the watches of that app, and the other apps still get the change.
     */
    private changed(file: string): void {
        for (const [app, files] of [...this.watches]) {
            if (!files.has(file)) continue;
            const failed = () => {
                this.gone.add(app);
                this.stopApp(app);
            };
            try {
                void app.sendNotification(AGENT_FILE_CHANGED, { file }).catch(failed);
            } catch {
                failed();
            }
        }
    }

    /**
     * Returns the absolute path when it is in an agent data folder. The real path (without symbolic links) must also be
     * in the real path of an agent data folder.
     * @throws An `Error` when the path is not an absolute path in an agent data folder.
     */
    private async check(file: unknown): Promise<string> {
        if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('The path must be an absolute path on the host.');
        const resolved = path.resolve(file);
        if (!isInsideRoots(resolved, this.allRoots)) {
            throw new Error(`The path ${resolved} is not in an agent data folder: ${this.allRoots.join(', ')}.`);
        }
        const real = await realPathOf(resolved);
        const realRoots = await Promise.all(this.allRoots.map(realPathOf));
        if (!isInsideRoots(real, realRoots)) {
            throw new Error(`The path ${resolved} goes out of the agent data folders through a symbolic link.`);
        }
        return resolved;
    }
}
