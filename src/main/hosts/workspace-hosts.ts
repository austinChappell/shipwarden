import { LOCAL_HOST, parseWorkspacePath } from '@shared/workspace-path';
import type { WorkspaceHost, WorkspaceHosts } from './workspace-host';

/**
 * Finds the host of a repository, a worktree, or a terminal session. A local path goes to the local host.
 * This version has no remote hosts. The `remotes` function gives them in a later version.
 */
export class WorkspaceHostRegistry implements WorkspaceHosts {
    constructor(
        readonly local: WorkspaceHost,
        private readonly remotes: () => readonly WorkspaceHost[] = () => []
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

    /** All sessions are local in this version. */
    ofSession(_sessionId: string): WorkspaceHost {
        return this.local;
    }

    all(): WorkspaceHost[] {
        return [this.local, ...this.remotes()];
    }
}
