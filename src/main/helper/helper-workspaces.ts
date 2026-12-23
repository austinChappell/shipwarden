import type { WorktreePlace } from '@shared/automation-events';
import { isRemoteWorkspacePath, remoteHostOf } from '@shared/workspace-path';
import type { Worktree } from '@shared/worktrees';
import type { WorkspaceHosts } from '../hosts/workspace-host';
import type { HelperTerminals } from './headless-agents';

/**
 * The terminals of all hosts for the automations and the task queue of the helper. A session goes to the host of its
 * folder. An offline host gives its last known sessions.
 */
export function helperTerminals(hosts: WorkspaceHosts): HelperTerminals {
    return {
        create: (options, env) => hosts.resolve(options.cwd).host.terminals.create(options, env),
        list: async () => (await Promise.all(hosts.all().map(host => host.terminals.list()))).flat(),
        replay: id => hosts.ofSession(id).terminals.replay(id),
        write: (id, data) => hosts.ofSession(id).terminals.write(id, data)
    };
}

/** Returns the host of a path for a new agent session. A local path gives undefined. */
export async function helperSessionHost(
    hosts: { hosts: WorkspaceHosts; links(): Promise<readonly { config: { id: string; displayName: string } }[]> },
    path: string
): Promise<{ name: string; home: string | undefined; connected: boolean } | undefined> {
    const id = remoteHostOf(path);
    if (!id) return undefined;
    const name = (await hosts.links()).find(link => link.config.id === id)?.config.displayName ?? id;
    const { host } = hosts.hosts.resolve(path);
    return { name, home: host.home, connected: host.state === 'connected' };
}

/**
 * Lists the worktrees of the repositories for the automations. A repository on this Mac that does not load gives no
 * worktrees. A repository on an offline host gives its last list, so a CI failure of its branch still starts a run. The
 * run then waits for the host.
 */
export class HelperPlaces {
    private readonly last = new Map<string, Worktree[]>();

    constructor(private readonly list: (repo: string) => Promise<Worktree[]>) {}

    async of(repos: readonly string[]): Promise<(WorktreePlace & { worktree: Worktree })[]> {
        const lists = await Promise.all(repos.map(async repo => (await this.worktrees(repo)).map(worktree => ({ repo, worktree }))));
        return lists.flat();
    }

    private async worktrees(repo: string): Promise<Worktree[]> {
        const remote = isRemoteWorkspacePath(repo);
        try {
            const list = await this.list(repo);
            if (remote) this.last.set(repo, list);
            return list;
        } catch {
            return remote ? (this.last.get(repo) ?? []) : [];
        }
    }
}
