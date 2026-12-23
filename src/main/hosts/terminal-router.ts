import type { TerminalSession } from '@shared/terminal';
import type { HostTerminals, WorkspaceHost } from './workspace-host';

/**
 * Knows the host of each terminal session (`docs/ssh-hosts-design.md`, section 8). A host records its sessions when it
 * creates or lists them. A session that the router does not know goes to the local host, so the local behavior does
 * not change.
 */
export class TerminalRouter {
    private readonly owners = new Map<string, WorkspaceHost>();

    constructor(
        private readonly local: WorkspaceHost,
        /** Returns true when the session is a session of the local host. */
        private readonly isLocal: (sessionId: string) => boolean = () => false
    ) {}

    /**
     * Returns true when the session belongs to a host that is not `hostId`: a different SSH host, or the local host. A
     * host must not give the events or the list entries of such a session.
     */
    belongsToOther(sessionId: string, hostId: string): boolean {
        const owner = this.owners.get(sessionId);
        if (owner) return owner.id !== hostId;
        return hostId !== this.local.id && this.isLocal(sessionId);
    }

    /** Returns the host of a session. */
    hostOf(sessionId: string): WorkspaceHost {
        return this.owners.get(sessionId) ?? this.local;
    }

    /** Records the host of a session. */
    record(sessionId: string, host: WorkspaceHost): void {
        if (host === this.local) {
            this.owners.delete(sessionId);
        } else {
            this.owners.set(sessionId, host);
        }
    }

    /** Forgets a session, for example after its exit. */
    forget(sessionId: string): void {
        this.owners.delete(sessionId);
    }

    /** Forgets all sessions of a host, for example when the user removes the host. */
    forgetHost(hostId: string): void {
        for (const [id, host] of this.owners) {
            if (host.id === hostId) this.owners.delete(id);
        }
    }

    /**
     * Wraps the terminals of a host. The wrapper records the host of each session that `create` and `list` give, and
     * forgets a session after `kill`.
     */
    track(host: () => WorkspaceHost, terminals: HostTerminals): HostTerminals {
        const recordAll = (sessions: TerminalSession[]) => {
            sessions.forEach(session => this.record(session.id, host()));
            return sessions;
        };
        return {
            create: async (options, env) => {
                const session = await terminals.create(options, env);
                this.record(session.id, host());
                return session;
            },
            list: async () => recordAll(await terminals.list()),
            replay: id => terminals.replay(id),
            kill: async id => {
                await terminals.kill(id);
                this.forget(id);
            },
            killWorktree: worktreePath => terminals.killWorktree(worktreePath),
            write: (id, data) => terminals.write(id, data),
            resize: (id, cols, rows) => terminals.resize(id, cols, rows),
            isConnected: () => terminals.isConnected()
        };
    }
}
