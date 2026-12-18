import { LOCAL_HOST, parseWorkspacePath } from '@shared/workspace-path';
import { TerminalRouter } from './terminal-router';
import type { WorkspaceHost, WorkspaceHosts } from './workspace-host';

/**
 * Finds the host of a repository, a worktree, or a terminal session. A local path goes to the local host.
 * The `remotes` function gives the SSH hosts. The router knows the host of each session.
 */
export class WorkspaceHostRegistry implements WorkspaceHosts {
    constructor(
        readonly local: WorkspaceHost,
        private readonly remotes: () => readonly WorkspaceHost[] = () => [],
        readonly router: TerminalRouter = new TerminalRouter(local)
    ) {}

    resolve(pathOrUri: string): { host: WorkspaceHost; path: string } {
        const { host: id, path } = parseWorkspacePath(pathOrUri);
        if (id === LOCAL_HOST) {
            return { host: this.local, path };
        }
        const host = this.remotes().find(item => item.id === id);
        if (!host) {
            throw new Error(`ShipWarden has no host with the ID "${id}". The path "${pathOrUri}" is not available.`);
        }
        return { host, path };
    }

    /** A session that no remote host recorded goes to the local host. */
    ofSession(sessionId: string): WorkspaceHost {
        return this.router.hostOf(sessionId);
    }

    all(): WorkspaceHost[] {
        return [this.local, ...this.remotes()];
    }
}
