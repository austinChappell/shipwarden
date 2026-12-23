import { promises as fs } from 'fs';
import { dirname } from 'path';
import type { RepoRef } from '@shared/github';
import { parseWorkspacePath, remoteHostOf } from '@shared/workspace-path';

export interface HostReposOptions {
    /** The JSON file on the Mac that keeps the expected repositories. */
    file: string;
    /**
     * The code host repository of a worktree, from its "origin" remote. Null when no code host knows the remote. It must
     * use the same read of the remote as the provider services (`ReviewProviders.repoFor`), so the tool uses the checked
     * repository.
     */
    repoOf(worktree: string): Promise<RepoRef | null>;
    /** The project repository of a worktree, or undefined when no project has the worktree. */
    projectRepoOf(worktree: string): Promise<string | undefined>;
}

/** Returns the text of a repository for a person: "owner/name". */
export function repoRefText(ref: RepoRef): string {
    return `${ref.owner}/${ref.name}`;
}

/** Returns true when the two values are the same repository on the same code host. */
function sameRef(a: RepoRef, b: RepoRef): boolean {
    return (a.host ?? 'github') === (b.host ?? 'github') && a.owner.toLowerCase() === b.owner.toLowerCase() && a.name.toLowerCase() === b.name.toLowerCase();
}

/** Returns the record of a repository from the file, or undefined for a value that is not valid. */
function refOf(value: unknown): RepoRef | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const { owner, name, host } = value as Record<string, unknown>;
    if (typeof owner !== 'string' || typeof name !== 'string' || !owner || !name) return undefined;
    return { owner, name, ...(typeof host === 'string' ? { host: host as RepoRef['host'] } : {}) };
}

/**
 * Keeps the expected code host repository of each repository on an SSH host on the Mac.
 *
 * The app finds the repository of a worktree from its "origin" remote. A process on the host can change that remote,
 * and the app then uses the code host token of the Mac for a different repository. So before a tool or a command uses
 * the token for a worktree on a host, it calls `check`. The user approves the repository the first time, and again when
 * the remote changes. The key is the project repository of the worktree, so a new worktree of the same repository and a
 * restart of the app do not ask again.
 */
export class HostRepos {
    private records: Promise<Record<string, RepoRef>> | undefined;
    private writes: Promise<void> = Promise.resolve();

    constructor(private readonly options: HostReposOptions) {}

    /**
     * Checks the code host repository of a worktree on an SSH host. A local worktree passes at once. When the repository
     * is not the expected one, or when no repository is expected, `ask` asks the user, and the answer becomes the
     * expected repository.
     * @returns The repository of the worktree, or null when no code host knows its remote.
     * @throws The error of `ask` when the user does not approve.
     */
    async check(worktree: string, ask: (summary: string) => Promise<void>): Promise<RepoRef | null> {
        const hostId = remoteHostOf(worktree);
        if (!hostId) return null;
        const ref = await this.options.repoOf(worktree);
        if (!ref) return null;
        const key = (await this.options.projectRepoOf(worktree).catch(() => undefined)) ?? worktree;
        const records = await this.load();
        const expected = records[key];
        if (expected && sameRef(expected, ref)) return ref;
        const path = parseWorkspacePath(key).path;
        const use = `Let agents and commands on the host "${hostId}" use ${repoRefText(ref)} with the code host token of this Mac.`;
        await ask(
            expected
                ? `The "origin" remote of ${path} on the host "${hostId}" changed from ${repoRefText(expected)} to ${repoRefText(ref)}. ${use}`
                : `The "origin" remote of ${path} on the host "${hostId}" is ${repoRefText(ref)}. ${use}`
        );
        records[key] = ref;
        await this.save(records);
        return ref;
    }

    private load(): Promise<Record<string, RepoRef>> {
        this.records ??= fs
            .readFile(this.options.file, 'utf8')
            .then(text => {
                const raw = JSON.parse(text) as unknown;
                const result: Record<string, RepoRef> = {};
                if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                    for (const [key, value] of Object.entries(raw)) {
                        const ref = refOf(value);
                        if (ref) result[key] = ref;
                    }
                }
                return result;
            })
            .catch(() => ({}));
        return this.records;
    }

    /** Writes the records in a temporary file, and then renames it. One write runs at a time. */
    private save(records: Record<string, RepoRef>): Promise<void> {
        const write = this.writes.then(async () => {
            const temp = `${this.options.file}.${process.pid}.tmp`;
            await fs.mkdir(dirname(this.options.file), { recursive: true });
            await fs.writeFile(temp, JSON.stringify(records, null, 2), { mode: 0o600 });
            await fs.rename(temp, this.options.file);
        });
        this.writes = write.catch(() => undefined);
        return write;
    }
}
