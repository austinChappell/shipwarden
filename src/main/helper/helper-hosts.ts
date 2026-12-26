import { join } from 'path';
import type { HostLink } from '@shared/host-wait';
import type { HostConfig } from '@shared/hosts';
import type { TerminalSession } from '@shared/terminal';
import { FileService } from '../files/file-service';
import { FileWatcher } from '../files/file-watcher';
import { checkpointApi } from '../git/checkpoints';
import { GitChangesService } from '../git/git-changes-service';
import { hostInstaller } from '../hosts/host-installer';
import { HostStore } from '../hosts/host-store';
import { readInstallId } from '../hosts/install-id';
import { localFiles, LocalWorkspaceHost } from '../hosts/local-workspace-host';
import type { HostRuntimeStore } from '../hosts/runtime-store';
import { sshControlFolder } from '../hosts/ssh-args';
import { SshHosts, type SshHostsOptions } from '../hosts/ssh-hosts';
import { TerminalRouter } from '../hosts/terminal-router';
import type { HostTerminals, WorkspaceHost } from '../hosts/workspace-host';
import { WorkspaceHostRegistry } from '../hosts/workspace-hosts';
import { LocalLspTransport } from '../lsp/local-lsp-transport';
import type { TerminalEvents } from '../terminal/terminal-manager';
import { GitWorktreeService } from '../worktrees/git-worktree-service';

/**
 * The time that the helper waits after its start, and after the app disconnects, before it connects to the hosts. The app
 * tries to connect to the helper each 3 seconds, and it can take a few seconds to open. So a restart of the app or of the
 * helper does not move the connections two times.
 */
export const HOST_HANDOVER_MS = 30_000;

export type HostOwner = 'app' | 'helper';

/**
 * Selects the process that has the connection to an SSH host. The app has it while the app is connected to the helper: it
 * answers the MCP messages and the CLI of the agents on the host. Else the helper has it. Only the app makes the first
 * check of a host, so a host without a known CPU type always belongs to the app.
 *
 * Both processes can be connected for a short time. The runtime permits it, and it sends the relay requests only to the app
 * (`PtyHostHelloParams.background`).
 */
export function hostOwner(host: Pick<HostConfig, 'architecture'>, appConnected: boolean): HostOwner {
    return !appConnected && host.architecture !== undefined ? 'helper' : 'app';
}

/** Returns the host of this Mac for the helper. It uses no Electron, so it cannot move a file to the Trash. */
export function helperLocalHost(terminals: HostTerminals): LocalWorkspaceHost {
    const noTrash = () => Promise.reject(new Error('The background helper cannot move a file to the Trash. Open ShipWarden and try again.'));
    return new LocalWorkspaceHost({
        terminals,
        worktrees: new GitWorktreeService(),
        changes: new GitChangesService(noTrash),
        checkpoints: checkpointApi,
        files: localFiles(new FileService(noTrash), new FileWatcher(() => undefined)),
        lsp: new LocalLspTransport()
    });
}

/**
 * Returns the config that the helper connects with. The helper never forwards the SSH agent, because it starts at login and
 * can be connected all day. The user permits the forwarding only while ShipWarden is connected. The connect does
 * not change the agent link of the entry on the host: only the app makes and removes it.
 */
function withoutAgent(host: HostConfig): HostConfig {
    return { ...host, settings: { ...host.settings, agentForwarding: false } };
}

export interface HelperHostsOptions extends Pick<SshHostsOptions, 'configFile' | 'transport' | 'timing' | 'watch'> {
    /** The app data folder. The app and the helper use the same `hosts.json`, install ID, and ControlMaster folder. */
    userData: string;
    /** The host of this Mac (`helperLocalHost`). */
    local: WorkspaceHost;
    /** Returns true when the session is a session of this Mac. */
    isLocalSession(id: string): boolean;
    runtimes: Pick<HostRuntimeStore, 'get'>;
    /**
     * Returns true when the user permits the SSH connections of the helper (`RemoteSettings.connectHosts`). The helper
     * calls it before each connect. Only the app changes the setting, and the helper connects only after the app closes.
     */
    allowed(): Promise<boolean>;
    /** The events of the sessions on the SSH hosts. */
    events: TerminalEvents;
    /** Called when the connection state of a host changes. */
    onState?(): void;
    /** Called after each connect of a host, with all sessions of the host. */
    onSessions?(hostId: string, sessions: TerminalSession[]): void;
    log(message: string): void;
    /** Only the tests change it. */
    handoverMs?: number;
}

/**
 * The hosts of the background helper: this Mac, and the SSH hosts of `hosts.json` while the app is closed (`hostOwner`).
 *
 * The helper has no `powerMonitor`. After a sleep, the ping finds a dead link in about 40 seconds. A change of the network
 * starts a new try at once (`watchNetwork`), and the retry times are the same as in the app.
 */
export class HelperHosts {
    /** All hosts. While the app has the SSH hosts, `resolve` of a `sw-ssh://` path throws an error. */
    readonly hosts: WorkspaceHostRegistry;
    private readonly ssh: SshHosts;
    private started = false;
    private appConnected = false;
    private timer: ReturnType<typeof setTimeout> | undefined;

    constructor(private readonly options: HelperHostsOptions) {
        const { userData, log } = options;
        const router = new TerminalRouter(options.local, id => options.isLocalSession(id));
        const controlFolder = sshControlFolder(userData);
        this.ssh = new SshHosts({
            controlFolder,
            installId: readInstallId(join(userData, 'install-id')),
            background: true,
            events: options.events,
            router,
            onSessions: (hostId, sessions) => options.onSessions?.(hostId, sessions),
            install: hostInstaller({ controlFolder, runtimes: options.runtimes, log }),
            onState: (id, state, error) => {
                log(`The host ${id} is ${state}.${error ? ` ${error}` : ''}`);
                options.onState?.();
            },
            ...(options.configFile ? { configFile: options.configFile } : {}),
            ...(options.transport ? { transport: options.transport } : {}),
            ...(options.timing ? { timing: options.timing } : {}),
            ...(options.watch ? { watch: options.watch } : {})
        });
        this.hosts = new WorkspaceHostRegistry(options.local, () => this.ssh.list(), router);
    }

    /**
     * The hosts of `hosts.json` with their connection states. A host without a connection in the helper is "connecting"
     * while the handover time runs. It is "offline" when the helper does not connect to it (`hostOwner`), and when the
     * user does not permit the connections of the helper (`notPermitted`). While the app is connected to the helper, the
     * app has all hosts, and `appWithoutWindow` gives this reason.
     */
    async links(): Promise<HostLink[]> {
        const configs = await new HostStore(join(this.options.userData, 'hosts.json')).list();
        const allowed = await this.options.allowed();
        return configs.map(config => {
            const state = this.ssh.get(config.id)?.state;
            const owned = hostOwner(config, this.appConnected) === 'helper';
            return {
                config,
                connection: state ?? (this.started && allowed && owned ? 'connecting' : 'offline'),
                ...(this.appConnected ? { appWithoutWindow: true } : {}),
                // The permission does not help a host that only the app can connect to.
                ...(!state && !allowed && owned ? { notPermitted: true } : {})
            };
        });
    }

    /** Sends a ping to a host. Returns false when it does not answer, and when the helper has no connection to it. */
    async answers(id: string): Promise<boolean> {
        return (await this.ssh.get(id)?.answers()) ?? false;
    }

    /** Connects to the hosts after the handover time, when no app is connected then and the user permits it. */
    start(): void {
        this.started = true;
        this.schedule();
    }

    /** The app connected or disconnected. For `true`, the function closes the connections and stops the tries in progress. */
    setAppConnected(connected: boolean): void {
        this.appConnected = connected;
        if (connected) {
            clearTimeout(this.timer);
            if (this.ssh.list().length > 0) this.options.log('The app is open. The helper closes its connections to the SSH hosts.');
            this.ssh.sync([]);
        } else {
            this.schedule();
        }
    }

    /** Closes the connections. The runtimes on the hosts and their sessions continue to run. */
    dispose(): void {
        this.started = false;
        clearTimeout(this.timer);
        this.ssh.dispose();
    }

    private schedule(): void {
        clearTimeout(this.timer);
        if (!this.started || this.appConnected) return;
        this.timer = setTimeout(() => {
            void this.connect().catch(error =>
                this.options.log(`The helper cannot connect to the SSH hosts: ${error instanceof Error ? error.message : String(error)}`)
            );
        }, this.options.handoverMs ?? HOST_HANDOVER_MS);
    }

    private async connect(): Promise<void> {
        if (!(await this.options.allowed())) return;
        // Read the file again at each handover, because the app changes it.
        const configs = await new HostStore(join(this.options.userData, 'hosts.json')).list();
        // The app can connect, or the helper can stop, during the read.
        if (!this.started) return;
        this.ssh.sync(configs.filter(config => hostOwner(config, this.appConnected) === 'helper').map(withoutAgent));
    }
}
