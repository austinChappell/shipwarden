import type { CliResponse } from '@shared/cli';
import type { CliRelayHost } from '../cli/cli-server';
import type { HostConfig, HostConnectionState } from '@shared/hosts';
import type { FilesChangedEvent } from '@shared/files';
import type { TerminalReplay, TerminalSession } from '@shared/terminal';
import type { TerminalEvents } from '../terminal/terminal-manager';
import type { SshTarget } from './ssh-args';
import { sshTransport, type HostTransport } from './ssh-channel';
import { SshWorkspaceHost, type HostCarryOver, type HostTiming } from './ssh-workspace-host';
import type { TerminalRouter } from './terminal-router';
import { agentKeyOf } from './install-id';
import { watchNetwork } from './network-watch';

export interface SshHostsOptions {
    /** The folder of the ControlMaster sockets (`sshControlFolder`). */
    controlFolder: string;
    /** The random ID of this app install (`readInstallId`). It makes the SSH agent links of this install unique. */
    installId: string;
    events: TerminalEvents;
    router: TerminalRouter;
    /**
     * Installs the runtime on the host when it is missing or old, and returns the folder of the build on the host.
     * The first connect calls it. The next connects use the same folder. A runtime error makes the next connect call
     * it again (`needsInstall`).
     */
    install(target: SshTarget, host: HostConfig): Promise<string>;
    onState?(hostId: string, state: HostConnectionState, error: string | undefined): void;
    /** Called after each connect of a host, also the first, with all sessions of the host. */
    onSessions?(hostId: string, sessions: TerminalSession[]): void;
    replay?(hostId: string, sessionId: string, replay: TerminalReplay): void;
    /** Handles one MCP message of an agent on the host with the ID (`SshWorkspaceHostOptions.mcp`). */
    mcp?(hostId: string, token: string, message: unknown, signal: AbortSignal): Promise<unknown>;
    /** Runs one request of the `shipwarden` command on a host (`SshWorkspaceHostOptions.cli`). */
    cli?(request: unknown, host: CliRelayHost, signal: AbortSignal): Promise<CliResponse>;
    /** Called when files change in a watched worktree of a host (`SshWorkspaceHostOptions.onFilesChanged`). */
    onFilesChanged?(event: FilesChangedEvent): void;
    /** True in the background helper (`SshWorkspaceHostOptions.background`). */
    background?: boolean;
    /** Only the tests change these. `configFile` replaces `~/.ssh/config`. */
    configFile?: string;
    transport?(target: SshTarget, host: HostConfig, runtimeFolder: () => Promise<string>, agentKey: string | undefined): HostTransport;
    watch?: typeof watchNetwork;
    timing?: Partial<HostTiming>;
}

/** The exit code of the login shell when it cannot find the command, for example a missing `swr`. */
const COMMAND_NOT_FOUND_CODE = 127;

/**
 * Returns true when a connect failed because the runtime on the host is missing or damaged, so a new install can fix
 * it. The runtime errors end with "Install the runtime again." (`host-runtime/files.ts` and `sshTransport.token`).
 * A missing `swr` closes the channel with exit code 127 (`openSshChannel`).
 */
export function needsInstall(reason: string): boolean {
    return reason.includes('Install the runtime again.') || reason.includes(`(exit code ${COMMAND_NOT_FOUND_CODE})`);
}

/**
 * Keeps the runtime folder of a good install. `folder` installs only on the first call and after `forget`. A failed
 * install keeps nothing, so the next call tries again.
 */
export function keepRuntimeFolder(install: () => Promise<string>): { folder(): Promise<string>; forget(): void } {
    let kept: Promise<string> | undefined;
    return {
        folder: () => {
            if (!kept) {
                const next = install();
                kept = next;
                next.catch(() => {
                    if (kept === next) kept = undefined;
                });
            }
            return kept;
        },
        forget: () => {
            kept = undefined;
        }
    };
}

/** Wraps a transport. A runtime error on a channel or on the token read calls `forget`, so the next open installs again. */
export function forgetOnRuntimeError(transport: HostTransport, forget: () => void): HostTransport {
    return {
        open: async signal => {
            const channel = await transport.open(signal);
            void channel.closed.then(reason => {
                if (needsInstall(reason)) forget();
            });
            return channel;
        },
        token: async () => {
            try {
                return await transport.token();
            } catch (error) {
                if (needsInstall(error instanceof Error ? error.message : String(error))) forget();
                throw error;
            }
        },
        run: (command, options) => transport.run(command, options),
        // A channel to an older build does not change the folder of the current build.
        ...(transport.openBuild ? { openBuild: transport.openBuild.bind(transport) } : {})
    };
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
            // The new host takes the sessions of the old host. So its first connect sends the exits, the agent states,
            // and the output that the page missed during the change.
            const carryOver = entry?.host.handOff();
            entry?.host.dispose();
            const host = this.create(config, carryOver);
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

    private create(config: HostConfig, carryOver?: HostCarryOver): SshWorkspaceHost {
        const target: SshTarget = {
            alias: config.alias,
            agentForwarding: config.settings.agentForwarding,
            controlFolder: this.options.controlFolder,
            ...(this.options.configFile ? { configFile: this.options.configFile } : {})
        };
        // A new host (a changed alias or agent forwarding) gets a new cache, so it checks the runtime again.
        const runtime = keepRuntimeFolder(() => this.options.install(target, config));
        // Each connect of the app sends the key, so a connect without forwarding removes the agent link of this entry. Only a
        // session of an entry with forwarding gets the key and the agent.
        const agentKey = agentKeyOf(this.options.installId, config.id);
        // The helper has the same key as the app. A late connect of the helper must not remove the link that the app made.
        const linkKey = this.options.background ? undefined : agentKey;
        const base =
            this.options.transport?.(target, config, runtime.folder, linkKey) ??
            sshTransport(target, { runtimeFolder: runtime.folder, ...(linkKey ? { agentKey: linkKey } : {}) });
        const transport = forgetOnRuntimeError(base, runtime.forget);
        const mcp = this.options.mcp?.bind(this.options);
        return new SshWorkspaceHost({
            id: config.id,
            name: config.displayName,
            transport,
            ...(config.settings.agentForwarding ? { agentKey } : {}),
            // Two entries of one app can connect to the same daemon (the same login). So the ID names the entry too, as
            // the agent key: the relay must send the MCP messages of a token to the entry of its worktree.
            appId: agentKey,
            ...(this.options.background ? { background: true } : {}),
            events: this.options.events,
            router: this.options.router,
            ...(carryOver ? { carryOver } : {}),
            ...(this.options.timing ? { timing: this.options.timing } : {}),
            onState: (state, error) => this.options.onState?.(config.id, state, error),
            onSessions: sessions => this.options.onSessions?.(config.id, sessions),
            replay: (sessionId, replay) => this.options.replay?.(config.id, sessionId, replay),
            ...(mcp ? { mcp: (token, message, signal) => mcp(config.id, token, message, signal) } : {}),
            ...(this.options.cli ? { cli: this.options.cli } : {}),
            onFilesChanged: event => this.options.onFilesChanged?.(event)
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
