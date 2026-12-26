import type { AgentState } from '@shared/agents';
import type { HostLink } from '@shared/host-wait';
import type { TerminalReplay, TerminalSession } from '@shared/terminal';
import { remoteHostOf } from '@shared/workspace-path';
import type { WorkspaceHosts } from '../hosts/workspace-host';
import { hostProblem, markAwaySessions, type PhoneSession } from '../remote/remote-hosts';
import { HttpError } from '../remote/remote-server';

/** The sessions of one SSH host. The app sends this to the helper. */
export interface HostSessionList {
    link: HostLink;
    sessions: TerminalSession[];
}

/** The events of the sessions on the SSH hosts, for the phone server. `RemoteServer` has these functions. */
export interface HostSessionEvents {
    agentsChanged(): void;
    agentState(id: string, state: AgentState | undefined): void;
    terminalData(id: string, data: string, seq: number): void;
    terminalExited(id: string): void;
    /** The process with the SSH connections connected to the host, or gives the sessions of the host for the first time. */
    hostConnected(hostId: string, sessions: readonly TerminalSession[]): void;
}

/** The process that has the connections to the SSH hosts gives the sessions: the app, or the helper itself. */
export interface HostSessionSource {
    lists(): Promise<HostSessionList[]>;
    replay(id: string): Promise<TerminalReplay>;
    write(id: string, data: string): void;
}

/** Returns the sessions of each host of `links`. A host without a connection object in `hosts` gives no sessions. */
export async function hostSessionLists(links: readonly HostLink[], hosts: Pick<WorkspaceHosts, 'all'>): Promise<HostSessionList[]> {
    const all = new Map(hosts.all().map(host => [host.id, host]));
    return Promise.all(links.map(async link => ({ link, sessions: (await all.get(link.config.id)?.terminals.list()) ?? [] })));
}

/**
 * Finds a session in the lists, in their order. It reads the next list only when the session is not in the lists before.
 * With the local list first, a session on this Mac does not wait for a slow SSH host.
 */
export async function findSession(id: string, ...lists: (() => Promise<TerminalSession[]>)[]): Promise<TerminalSession | undefined> {
    for (const list of lists) {
        const session = (await list()).find(item => item.id === id);
        if (session) return session;
    }
    return undefined;
}

/**
 * Checks that the SSH host of a session takes input. A local session always does.
 * @throws An `HttpError` with a message for the phone when the host is not connected.
 */
export function checkHostInput(session: Pick<TerminalSession, 'cwd'>, links: readonly HostLink[]): void {
    const problem = hostProblem(session.cwd, links);
    if (problem) throw new HttpError(409, `${problem} The agent did not get the input.`);
}

/**
 * The sessions on the SSH hosts for the phone server in the background helper. While the app is open, the app has the
 * connections to the hosts (`hostOwner`), so the sessions come from the app. Else they come from the hosts of the helper.
 *
 * The connections move between the two processes in about 30 seconds. A host that is not connected keeps its last known
 * sessions, so the agents do not go away on the phone. This has no time limit, because the agents on the host continue to
 * run. `markAwaySessions` tells the phone that the host is not connected.
 */
export class HostSessions {
    private last = new Map<string, HostSessionList>();

    /** `source` returns the source for each call, because the app can open and close. */
    constructor(private readonly source: () => HostSessionSource) {}

    async list(): Promise<PhoneSession[]> {
        try {
            const lists = await this.source().lists();
            this.last = new Map(
                lists.map(item => {
                    const { id } = item.link.config;
                    const known = item.link.connection === 'connected' || item.sessions.length > 0;
                    return [id, known ? item : { ...item, sessions: this.last.get(id)?.sessions ?? [] }];
                })
            );
        } catch {
            // The app does not answer, for example while it closes. Then the input cannot reach the hosts too. The app is
            // open, so a missing permission of the helper is not the reason.
            this.last = new Map(
                [...this.last].map(([id, item]) => [id, { ...item, link: { ...item.link, connection: 'reconnecting', notPermitted: undefined } }])
            );
        }
        return [...this.last.values()].flatMap(item => markAwaySessions(item.sessions, [item.link]));
    }

    /** True for a session of the last list. */
    has(id: string): boolean {
        return [...this.last.values()].some(item => item.sessions.some(session => session.id === id));
    }

    /** Checks the state of the host in the last list. See `checkHostInput`. */
    checkInput(session: Pick<TerminalSession, 'cwd'>): void {
        if (!remoteHostOf(session.cwd)) return;
        checkHostInput(
            session,
            [...this.last.values()].map(item => item.link)
        );
    }

    replay(id: string): Promise<TerminalReplay> {
        return this.source().replay(id);
    }

    write(id: string, data: string): void {
        this.source().write(id, data);
    }
}
