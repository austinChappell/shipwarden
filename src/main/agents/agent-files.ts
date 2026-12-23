import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { isRemoteWorkspacePath, workspacePath } from '@shared/workspace-path';
import type { AgentFileEntry, AgentFileRoots, AgentFileStat } from '../host-runtime/protocol';

/**
 * The file reads of the transcript readers on one machine (`docs/ssh-hosts-design.md`, section 8). The local functions
 * read the files of this Mac. An SSH host sends the calls to the `agentFiles/` group of its runtime.
 */
export interface AgentFileIo {
    /** Returns the size, the time, and the type of a path. Returns undefined when the path does not exist. */
    stat(file: string): Promise<AgentFileStat | undefined>;
    /** Reads at most `length` bytes from `start`. A read after the end of the file gives fewer bytes. */
    readRange(file: string, start: number, length: number): Promise<Buffer>;
    /** Returns the items of a folder with their sizes and times. A missing folder gives an empty list. */
    list(folder: string): Promise<AgentFileEntry[]>;
    /** Copies a file. The function makes the folder of the target. The copy is atomic. */
    copy(source: string, target: string): Promise<void>;
}

/** The agent files of an SSH host. The runtime reads only the files in the data folders of the agents on the host. */
export interface HostAgentFiles extends AgentFileIo {
    /**
     * The data folders of the agents on the host.
     * @throws An `Error` when the app was never connected to the host.
     */
    roots(): AgentFileRoots;
    /**
     * Watches a transcript on the host. `onChange` gets each change. The host watches the file again after a reconnect.
     * While the host is not connected, the watch starts after the connect, and `onChange` then gets one call.
     * @returns A function that stops the watch.
     * @throws An `Error` when the app was never connected to the host, or when the runtime cannot watch the file.
     */
    watch(file: string, onChange: () => void): Promise<() => void>;
}

/** The agent files of one SSH host, with its data folders. */
export interface RemoteAgentMachine {
    files: HostAgentFiles;
    roots: AgentFileRoots;
    /** Returns the `sw-ssh://` path of a path on the host. */
    toApp(hostPath: string): string;
}

/** A transcript file on an SSH host. */
export interface RemoteAgentFile extends RemoteAgentMachine {
    /** The path of the file on the host. */
    path: string;
}

/**
 * Returns the host of a `sw-ssh://` transcript path. Returns undefined for a path of this Mac. The transcript readers
 * read a local path directly.
 * @throws An `Error` when the host is not known or was never connected.
 */
export type AgentFileHosts = (file: string) => RemoteAgentFile | undefined;

/** A resolver that knows no host. Each path is a path of this Mac. */
export const noAgentFileHosts: AgentFileHosts = () => undefined;

/** The part of a host that the transcript readers use. */
interface AgentFileHost {
    readonly id: string;
    readonly state: string;
    readonly agentFiles?: HostAgentFiles;
}

/** The part of the host registry that the transcript readers use. */
interface AgentFileHostRegistry {
    resolve(pathOrUri: string): { host: AgentFileHost; path: string };
    all(): AgentFileHost[];
}

/** Returns the agent files of each connected SSH host. A host that was never connected is not in the list. */
export function remoteAgentFileHosts(hosts: AgentFileHostRegistry): RemoteAgentMachine[] {
    const machines: RemoteAgentMachine[] = [];
    for (const host of hosts.all()) {
        if (!host.agentFiles || host.state !== 'connected') continue;
        try {
            machines.push({ files: host.agentFiles, roots: host.agentFiles.roots(), toApp: onHost => workspacePath({ host: host.id, path: onHost }) });
        } catch {
            // The host has no hello yet.
        }
    }
    return machines;
}

/** Returns the resolver of the transcript paths of the hosts of the app. */
export function agentFileHostsOf(hosts: AgentFileHostRegistry): AgentFileHosts {
    return file => {
        if (!isRemoteWorkspacePath(file)) return undefined;
        const { host, path: hostPath } = hosts.resolve(file);
        if (!host.agentFiles) throw new Error(`The host "${host.id}" cannot read the files of its agents.`);
        return { files: host.agentFiles, path: hostPath, roots: host.agentFiles.roots(), toApp: onHost => workspacePath({ host: host.id, path: onHost }) };
    };
}

/** Returns the data folders of the agents for a home folder and an environment. */
export function agentDataRoots(home: string, env: NodeJS.ProcessEnv): AgentFileRoots {
    const claude = [path.join(home, '.claude')];
    if (env.CLAUDE_CONFIG_DIR) claude.push(path.resolve(env.CLAUDE_CONFIG_DIR));
    return { claude, codex: [env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(home, '.codex')] };
}

/** Returns the data folders of all the environments, without duplicates. */
export function mergeAgentRoots(...all: AgentFileRoots[]): AgentFileRoots {
    return { claude: [...new Set(all.flatMap(roots => roots.claude))], codex: [...new Set(all.flatMap(roots => roots.codex))] };
}

/**
 * Returns true when the absolute path is in one of the folders. A folder itself is not in it. A path that is not absolute
 * gives false, because it can resolve against the working folder of the process.
 */
export function isInsideRoots(file: string, roots: readonly string[]): boolean {
    if (!path.isAbsolute(file)) return false;
    const resolved = path.resolve(file);
    return roots.some(root => resolved.startsWith(`${root}${path.sep}`));
}

function statOf(stat: Awaited<ReturnType<typeof fs.stat>>): AgentFileStat {
    return { size: Number(stat.size), mtimeMs: Number(stat.mtimeMs), isFile: stat.isFile(), isDirectory: stat.isDirectory() };
}

/** The agent files of this machine. The callers check the folders. The runtime on a host adds its own check. */
export const localAgentFiles: AgentFileIo = {
    stat: file => fs.stat(file).then(statOf, () => undefined),
    async readRange(file, start, length) {
        const handle = await fs.open(file, 'r');
        try {
            const buffer = Buffer.alloc(Math.max(0, length));
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
            return buffer.subarray(0, bytesRead);
        } finally {
            await handle.close();
        }
    },
    async list(folder) {
        const names = await fs.readdir(folder).catch(() => [] as string[]);
        const entries = await Promise.all(
            names.map(name =>
                fs.stat(path.join(folder, name)).then(
                    stat => ({ name, ...statOf(stat) }),
                    () => undefined
                )
            )
        );
        return entries.filter((entry): entry is AgentFileEntry => !!entry);
    },
    async copy(source, target) {
        await fs.mkdir(path.dirname(target), { recursive: true });
        // A copy to a temporary file and a rename: a reader never sees half a file.
        const temporary = `${target}.${randomUUID()}.tmp`;
        try {
            await fs.copyFile(source, temporary);
            await fs.rename(temporary, target);
        } catch (error) {
            await fs.rm(temporary, { force: true }).catch(() => undefined);
            throw error;
        }
    }
};
