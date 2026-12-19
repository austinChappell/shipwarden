import type { HostConfig, HostConnectionState } from '@shared/hosts';
import type { TerminalReplay, TerminalSession } from '@shared/terminal';
import type { TerminalEvents } from '../terminal/terminal-manager';
import type { SshTarget } from './ssh-args';
import { sshTransport, type HostTransport } from './ssh-channel';
import { SshWorkspaceHost, type HostTiming } from './ssh-workspace-host';
import type { TerminalRouter } from './terminal-router';
import { watchNetwork } from './network-watch';

export interface SshHostsOptions {
    /** The folder of the ControlMaster sockets (`sshControlFolder`). */
    controlFolder: string;
    events: TerminalEvents;
    router: TerminalRouter;
    /**
     * Installs the runtime on the host when it is missing or old, and returns the folder of the build on the host.
     * Each connect calls it. When the build is on the host, the install sends nothing.
     */
    install(target: SshTarget, host: HostConfig): Promise<string>;
    onState?(hostId: string, state: HostConnectionState, error: string | undefined): void;
    /** Called after each connect of a host, also the first, with all sessions of the host. */
    onSessions?(hostId: string, sessions: TerminalSession[]): void;
    replay?(hostId: string, sessionId: string, replay: TerminalReplay): void;
    /** Only the tests change these. */
    transport?(target: SshTarget, host: HostConfig): HostTransport;
    watch?: typeof watchNetwork;
    timing?: Partial<HostTiming>;
}

/** The fields of a host that change its connection. A change of one of them makes a new connection. */
function connectionKey(host: HostConfig): string {
    return JSON.stringify([host.alias, host.settings.agentForwarding]);
}

/**
 * Keeps one `SshWorkspaceHost` for each host of `hosts.json`, and starts their connections. It tries to connect again
 * at once when the network changes and when the Mac wakes (`retryAll`).
 */
export class SshHosts {
    private readonly hosts = new Map<string, { host: SshWorkspaceHost; key: string }>();
    private stopWatch: (() => void) | undefined;

    constructor(private readonly options: SshHostsOptions) {}

    /** The SSH hosts, in the order of `hosts.json`. */
    list(): SshWorkspaceHost[] {
        return [...this.hosts.values()].map(entry => entry.host);
    }

    get(id: string): SshWorkspaceHost | undefined {
        return this.hosts.get(id)?.host;
    }

    /**
     * Makes the hosts of the configs and starts them. It stops the hosts that are not in the list, and makes a new
     * connection for a host with a changed alias or agent forwarding. The daemons on the hosts continue to run.
     */
    sync(configs: readonly HostConfig[]): void {
        const ids = new Set(configs.map(config => config.id));
        for (const [id, entry] of this.hosts) {
            if (!ids.has(id)) {
                entry.host.dispose();
                this.options.router.forgetHost(id);
                this.hosts.delete(id);
            }
        }
        for (const config of configs) {
            const key = connectionKey(config);
            const entry = this.hosts.get(config.id);
            if (entry?.key === key) continue;
            entry?.host.dispose();
            const host = this.create(config);
            this.hosts.set(config.id, { host, key });
            void host.start();
        }
        this.updateWatch();
    }

    /** Tries to connect each host again at once. A connected host sends a ping. */
    retryAll(): void {
        for (const { host } of this.hosts.values()) host.retryNow();
    }

    /** Closes all connections. The daemons and their sessions continue to run on the hosts. */
    dispose(): void {
        this.stopWatch?.();
        this.stopWatch = undefined;
        for (const { host } of this.hosts.values()) host.dispose();
        this.hosts.clear();
    }

    private create(config: HostConfig): SshWorkspaceHost {
        const target: SshTarget = { alias: config.alias, agentForwarding: config.settings.agentForwarding, controlFolder: this.options.controlFolder };
        const transport = this.options.transport?.(target, config) ?? sshTransport(target, { runtimeFolder: () => this.options.install(target, config) });
        return new SshWorkspaceHost({
            id: config.id,
            name: config.displayName,
            transport,
            events: this.options.events,
            router: this.options.router,
            ...(this.options.timing ? { timing: this.options.timing } : {}),
            onState: (state, error) => this.options.onState?.(config.id, state, error),
            onSessions: sessions => this.options.onSessions?.(config.id, sessions),
            replay: (sessionId, replay) => this.options.replay?.(config.id, sessionId, replay)
        });
    }

    /** Watches the network only while the app has SSH hosts. */
    private updateWatch(): void {
        if (this.hosts.size > 0 && !this.stopWatch) {
            this.stopWatch = (this.options.watch ?? watchNetwork)(() => this.retryAll());
        } else if (this.hosts.size === 0 && this.stopWatch) {
            this.stopWatch();
            this.stopWatch = undefined;
        }
    }
}
