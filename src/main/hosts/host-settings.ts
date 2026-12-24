import {
    DEFAULT_HOST_SETTINGS,
    hostIdFor,
    type HostAddInput,
    type HostArchitecture,
    type HostCheck,
    type HostConfig,
    type HostConnectionState,
    type HostStatus
} from '@shared/hosts';
import type { TerminalSession } from '@shared/terminal';
import type { HostStore } from './host-store';
import type { PreflightOutcome } from './preflight';
import { SSH_BINARY, shellQuote, sshDestination, sshMasterArgs, type SshTarget } from './ssh-args';
import { sshMessageNeedsTerminal } from './ssh-errors';

/** The part of `SshHosts` that Settings › Hosts uses. */
export interface HostConnections {
    sync(configs: readonly HostConfig[]): void;
    get(id: string): { state: HostConnectionState; lastError: string | undefined; retryNow(): void; answers(): Promise<boolean> } | undefined;
}

export interface HostSettingsOptions {
    store: HostStore;
    connections: HostConnections;
    /** The folder of the ControlMaster sockets (`sshControlFolder`). */
    controlFolder: string;
    /** Makes the control folder with mode 0700 (`ensureSshControlFolder`). */
    prepareControlFolder(): Promise<void>;
    /** `start` waits for it before the first connection. The app uses it to take the hosts from the background helper. */
    beforeConnect?(): Promise<void>;
    /** Runs the preflight check on the host (`runPreflight`). */
    preflight(target: SshTarget): Promise<PreflightOutcome>;
    /** Returns the host names of `~/.ssh/config` (`readSshConfigHosts`). */
    readSuggestions(): Promise<string[]>;
    /** Starts a local terminal session that runs the command in the login shell. */
    openTerminal(title: string, command: string): Promise<TerminalSession>;
    /** True while the local terminal session runs. */
    sessionRuns(id: string): Promise<boolean>;
    /** Runs `ssh -O check` (true when the master runs) or `ssh -O exit` (`runSshControl`). */
    control(target: SshTarget, operation: 'check' | 'exit'): Promise<boolean>;
    /** Called with the CPU type of a host after a good check. The runtime install uses it. */
    onArchitecture?(id: string, architecture: HostArchitecture): void;
    /** Called after the user removes a host, with its ID. */
    onRemoved?(id: string): void;
    /** Called after each change of a host status, with the full list. */
    onChanged?(list: HostStatus[]): void;
    /** Only the tests change these. */
    loginPollMs?: number;
    loginLimitMs?: number;
    now?(): number;
}

/** The time between two checks of the master while the user logs in. */
const LOGIN_POLL_MS = 1000;
/** The time after which the app stops to wait for the login in the terminal. */
const LOGIN_LIMIT_MS = 10 * 60_000;

interface LoginWait {
    sessionId: string;
    timer: ReturnType<typeof setTimeout> | undefined;
    startedAt: number;
}

/**
 * The work of Settings › Hosts (`docs/ssh-hosts-design.md`, sections 2 and 5): add, check, and remove hosts, the agent
 * forwarding setting, and "Connect in terminal". `hosts.json` keeps the hosts. The connections start only for the hosts
 * with a good check (a host with a known CPU type), so a host that is not supported makes no SSH connection.
 */
export class HostSettings {
    private readonly checks = new Map<string, HostCheck>();
    private readonly logins = new Map<string, LoginWait>();
    private configs: HostConfig[] = [];
    private loaded: Promise<void> | undefined;

    constructor(private readonly options: HostSettingsOptions) {}

    /**
     * Reads `hosts.json` and starts the connections of the hosts with a known CPU type. It checks each other host.
     * Call it one time, when the app starts.
     */
    start(): Promise<void> {
        this.loaded ??= Promise.all([this.options.store.list(), this.options.beforeConnect?.()]).then(([configs]) => {
            this.configs = configs;
            this.syncConnections();
            for (const config of configs) {
                if (!config.architecture) void this.check(config.id).catch(() => undefined);
            }
        });
        return this.loaded;
    }

    /** The hosts with their states, in the order of `hosts.json`. */
    async list(): Promise<HostStatus[]> {
        await this.start();
        return this.statuses();
    }

    /** Sends a ping to a host. Returns false when it does not answer, and when it has no connection. */
    async answers(id: string): Promise<boolean> {
        await this.start();
        return (await this.options.connections.get(id)?.answers()) ?? false;
    }

    /** The aliases of `~/.ssh/config` that are not hosts of the list yet. */
    async suggestions(): Promise<string[]> {
        await this.start();
        const added = new Set(this.configs.map(config => config.alias));
        return (await this.options.readSuggestions()).filter(alias => !added.has(alias));
    }

    /**
     * Adds a host to `hosts.json` and starts its check. The connection starts after a good check.
     * @throws An `Error` when the alias is not valid or the list has the alias already.
     */
    async add(input: HostAddInput): Promise<HostStatus[]> {
        await this.start();
        const alias = String(input?.alias ?? '').trim();
        // The same check as each ssh command, so a bad alias fails here and not later.
        sshDestination(alias);
        if (this.configs.some(config => config.alias === alias)) {
            throw new Error(`The host "${alias}" is in the list already.`);
        }
        const config: HostConfig = {
            id: hostIdFor(
                alias,
                this.configs.map(item => item.id)
            ),
            alias,
            displayName: alias,
            settings: { ...DEFAULT_HOST_SETTINGS }
        };
        await this.save(config);
        void this.check(config.id).catch(() => undefined);
        return this.statuses();
    }

    /**
     * Runs the preflight check of a host. After a good check, the app keeps the CPU type and starts the connection, or
     * tries to connect again at once.
     * @throws An `Error` when the list has no host with this ID.
     */
    async check(id: string): Promise<HostStatus[]> {
        await this.start();
        const config = this.require(id);
        this.setCheck(id, { state: 'checking' });
        let outcome: PreflightOutcome;
        try {
            await this.options.prepareControlFolder();
            outcome = await this.options.preflight(this.target(config));
        } catch (error) {
            outcome = {
                error: { kind: 'other', message: error instanceof Error ? error.message : String(error), detail: '', connectInTerminal: false }
            };
        }
        // The user can remove the host while the check runs.
        if (!this.configs.some(item => item.id === id)) return this.statuses();
        const checkedAt = this.now();
        if (outcome.error) {
            this.setCheck(id, { state: 'failed', error: outcome.error.message, connectInTerminal: outcome.error.connectInTerminal, checkedAt });
            return this.statuses();
        }
        const { preflight } = outcome;
        const architecture = preflight.facts.architecture;
        if (preflight.ok && architecture) {
            this.options.onArchitecture?.(id, architecture);
            const current = this.require(id);
            if (current.architecture !== architecture) await this.save({ ...current, architecture });
        }
        this.setCheck(id, { state: 'done', preflight, checkedAt });
        this.options.connections.get(id)?.retryNow();
        return this.statuses();
    }

    /**
     * Turns agent forwarding on or off for a host. The connection of the host starts again with the new setting,
     * through a new SSH master. Then the old master stops, so the host keeps no agent socket of the old setting.
     * @throws An `Error` when the list has no host with this ID.
     */
    async setAgentForwarding(id: string, on: boolean): Promise<HostStatus[]> {
        await this.start();
        const config = this.require(id);
        if (config.settings.agentForwarding !== on) {
            await this.save({ ...config, settings: { ...config.settings, agentForwarding: on } });
            await this.options.control(this.target(config), 'exit').catch(() => false);
        }
        return this.statuses();
    }

    /**
     * Lets a host use the operations of the app (the `shipwarden` command and the MCP app tools), or stops it. The change
     * applies to the next request. The connection does not start again.
     * @throws An `Error` when the list has no host with this ID.
     */
    async setAppTools(id: string, on: boolean): Promise<HostStatus[]> {
        await this.start();
        const config = this.require(id);
        if (config.settings.appTools !== on) await this.save({ ...config, settings: { ...config.settings, appTools: on } });
        return this.statuses();
    }

    /**
     * Stops the connection and the SSH master of a host, and removes the host from `hosts.json`. The runtime, the
     * worktrees, and the running sessions stay on the host. `onRemoved` gets the ID, so the app can remove the data of
     * the host.
     */
    async remove(id: string): Promise<HostStatus[]> {
        await this.start();
        const config = this.configs.find(item => item.id === id);
        if (!config) return this.statuses();
        this.stopLogin(id);
        this.configs = this.configs.filter(item => item.id !== id);
        this.checks.delete(id);
        this.syncConnections();
        await this.options.control(this.target(config), 'exit').catch(() => false);
        await this.options.store.remove(id);
        this.options.onRemoved?.(id);
        this.changed();
        return this.statuses();
    }

    /**
     * Opens a local terminal session with `ssh -o ControlMaster=yes … -N <host>`. The user accepts the host key or types
     * the password or the code there. When the master is ready, the app checks the host again and connects through the
     * master. The session ends by itself: `ControlPersist` moves the master to the background.
     * @throws An `Error` when the list has no host with this ID.
     */
    async connectInTerminal(id: string): Promise<TerminalSession> {
        await this.start();
        const config = this.require(id);
        this.stopLogin(id);
        await this.options.prepareControlFolder();
        const command = `exec ${[SSH_BINARY, ...sshMasterArgs(this.target(config))].map(shellQuote).join(' ')}`;
        const session = await this.options.openTerminal(`ssh ${config.alias}`, command);
        this.logins.set(id, { sessionId: session.id, timer: undefined, startedAt: this.now() });
        this.changed();
        this.scheduleLoginPoll(id);
        return session;
    }

    /** Stops the waits for the logins. The terminal sessions continue. */
    dispose(): void {
        for (const id of [...this.logins.keys()]) this.stopLogin(id, false);
    }

    /** Called by `SshHosts` when the connection state of a host changes. */
    connectionChanged(): void {
        this.changed();
    }

    private scheduleLoginPoll(id: string): void {
        const wait = this.logins.get(id);
        if (!wait) return;
        wait.timer = setTimeout(() => void this.pollLogin(id, wait), this.options.loginPollMs ?? LOGIN_POLL_MS);
    }

    private async pollLogin(id: string, wait: LoginWait): Promise<void> {
        if (this.logins.get(id) !== wait) return;
        const config = this.configs.find(item => item.id === id);
        if (!config) {
            this.stopLogin(id);
            return;
        }
        if (await this.options.control(this.target(config), 'check').catch(() => false)) {
            this.stopLogin(id);
            await this.check(id).catch(() => undefined);
            return;
        }
        if (this.logins.get(id) !== wait) return;
        const runs = await this.options.sessionRuns(wait.sessionId).catch(() => false);
        if (!runs) {
            this.stopLogin(id, false);
            this.setCheck(id, {
                state: 'failed',
                error: `The SSH login to "${config.alias}" stopped before the connection was ready. Click "Connect in terminal" to try again.`,
                connectInTerminal: true,
                checkedAt: this.now()
            });
            return;
        }
        if (this.now() - wait.startedAt >= (this.options.loginLimitMs ?? LOGIN_LIMIT_MS)) {
            this.stopLogin(id);
            return;
        }
        this.scheduleLoginPoll(id);
    }

    private stopLogin(id: string, notify = true): void {
        const wait = this.logins.get(id);
        if (!wait) return;
        clearTimeout(wait.timer);
        this.logins.delete(id);
        if (notify) this.changed();
    }

    private async save(config: HostConfig): Promise<void> {
        const saved = await this.options.store.save(config);
        const index = this.configs.findIndex(item => item.id === saved.id);
        this.configs = index < 0 ? [...this.configs, saved] : this.configs.map((item, i) => (i === index ? saved : item));
        this.syncConnections();
        this.changed();
    }

    /** Starts the connections of the hosts with a known CPU type, and stops the others. */
    private syncConnections(): void {
        this.options.connections.sync(this.configs.filter(config => config.architecture !== undefined));
    }

    private setCheck(id: string, check: HostCheck): void {
        this.checks.set(id, check);
        this.changed();
    }

    private changed(): void {
        this.options.onChanged?.(this.statuses());
    }

    private statuses(): HostStatus[] {
        return this.configs.map(config => {
            const connection = this.options.connections.get(config.id);
            const login = this.logins.get(config.id);
            return {
                config,
                connection: connection?.state ?? 'offline',
                ...(connection?.lastError && connection.state !== 'connected'
                    ? {
                          connectionError: connection.lastError,
                          ...(sshMessageNeedsTerminal(config.alias, connection.lastError) ? { connectionNeedsTerminal: true } : {})
                      }
                    : {}),
                check: this.checks.get(config.id) ?? { state: 'unchecked' },
                ...(login ? { loginSessionId: login.sessionId } : {})
            };
        });
    }

    private require(id: string): HostConfig {
        const config = this.configs.find(item => item.id === id);
        if (!config) {
            const ids = this.configs.map(item => `"${item.id}"`).join(', ');
            throw new Error(`No host has the ID "${id}". The hosts are: ${ids || 'none'}.`);
        }
        return config;
    }

    private target(config: HostConfig): SshTarget {
        return { alias: config.alias, agentForwarding: config.settings.agentForwarding, controlFolder: this.options.controlFolder };
    }

    private now(): number {
        return this.options.now?.() ?? Date.now();
    }
}
