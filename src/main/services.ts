import { basename, join } from 'path';
import { mkdir } from 'fs/promises';
import { randomUUID } from 'crypto';
import * as os from 'os';
import { execFile } from 'child_process';
import { app, powerMonitor, shell } from 'electron';
import { IpcChannels } from '@shared/api';
import type { ShellIntegration } from './agents/shell-integration';
import { ShellAgents } from './agents/shell-agents';
import { AskAgentRunner } from './agents/ask-agent';
import { hookSettingsPaths } from './agents/hook-files';
import { OpencodeVersions } from './agents/opencode-version';
import type { MainWindow } from './app/main-window';
import { ConfirmDialogs } from './app/confirm';
import { FileService } from './files/file-service';
import { FileWatcher } from './files/file-watcher';
import { LocalLspTransport } from './lsp/local-lsp-transport';
import { LspManager } from './lsp/lsp-manager';
import { setManagedFolder } from './lsp/servers';
import { ServerInstaller } from './lsp/server-install';
import { PluginSettings } from './tasks/plugin-settings';
import { TaskHost } from './tasks/task-host';
import { mainWorktreeRoot, ProjectStore } from './project-store';
import { loadLoginShellPath, loginShellCaFile } from './shell-env';
import { TrustedCertificates } from './network/trusted-certificates';
import { NotesService } from './notes/notes-service';
import { AutomationStore } from './automations/automation-store';
import { EngineLock, EngineLockKeeper, engineLockPath } from './automations/engine-lock';
import { pendingRemoteRuns } from '@shared/automation-engine';
import { PromptStore } from './prompts/prompt-store';
import { KeybindingStore } from './keybindings/keybinding-store';
import { DICTATION_HELPER_NAME, DictationService } from './dictation/dictation-service';
import { DocumentConverter } from './documents/document-converter';
import { KEYBINDINGS_FILE_NAME } from '@shared/keybindings';
import type { HostLink } from '@shared/host-wait';
import { isRemoteWorkspacePath, remoteHostOf } from '@shared/workspace-path';
import { PlanStore } from './plans/plan-store';
import { Coordinators } from './coordinator/coordinators';
import { PrGroupStore } from './pr-groups/pr-group-store';
import { CompareStore } from './compare/compare-store';
import { QueueStore } from './queue/queue-store';
import { StatsRecorder } from './stats/stats-recorder';
import { StatsStore } from './stats/stats-store';
import { TokenCounter } from './automations/token-counter';
import { agentFileHostsOf, remoteAgentFileHosts, type AgentFileHosts } from './agents/agent-files';
import { PinnedSessions } from './agents/pinned-sessions';
import { RecentSessions } from './agents/recent-sessions';
import { TranscriptIndex } from './agents/transcript-index';
import { printCommand } from '@shared/ask-agent';
import { agentProgramOf } from '@shared/agent-programs';
import { LEGACY_NAMES } from './legacy-migration';
import { NotificationService } from './notifications';
import { buildSocketPath, ptyHostSocketFolder, ptyHostSocketPath } from './pty-host/protocol';
import { hostBuildId, PtyHostClient } from './pty-host/pty-host-client';
import { ProcessService } from './processes/process-service';
import { StaleShellCloser } from './terminal/stale-shells';
import { bundlePathOf, UpdateService } from './updates/update-service';
import { GitChangesService } from './git/git-changes-service';
import { CheckpointRecorder } from './git/checkpoint-recorder';
import { checkpointApi } from './git/checkpoints';
import { GitWorktreeService } from './worktrees/git-worktree-service';
import { HostRepoRefs } from './hosts/host-repo-refs';
import { HostStore } from './hosts/host-store';
import { LocalWorkspaceHost, localFiles } from './hosts/local-workspace-host';
import { uriWorktrees } from './hosts/uri-worktrees';
import { cloneForProject, projectCloneDeps } from './repo-clone';
import { WorkspaceHostRegistry } from './hosts/workspace-hosts';
import { hostGit } from './git/repo-git';
import { TerminalRouter } from './hosts/terminal-router';
import { hostInstaller } from './hosts/host-installer';
import { SshHosts } from './hosts/ssh-hosts';
import { ensureSshControlFolder, sshControlFolder } from './hosts/ssh-args';
import { HostRuntimeStore } from './hosts/runtime-store';
import { runPreflight } from './hosts/preflight';
import { HostSettings } from './hosts/host-settings';
import { readInstallId } from './hosts/install-id';
import { readSshConfigHosts } from './hosts/ssh-config';
import { runSshControl } from './hosts/ssh-command';
import { appToolsOffText, type HostArchitecture } from '@shared/hosts';
import type { TerminalEvents } from './terminal/terminal-manager';
import { ProjectWorktrees } from './worktrees/project-worktrees';
import { SettingsStore } from './settings-store';
import { SeenStore } from './seen-store';
import { SnoozeStore } from './snooze-store';
import { AnswersStore, CodeAnswersStore } from './answers-store';
import { ReviewCheckouts } from './review/review-checkouts';
import { pullRequestMergeQueue, pullRequestStack } from './source-host';
import { ReviewProviders } from './review-providers';
import { UsageService } from './usage/usage-service';
import { PushSender } from './push/push-notifier';
import { RemoteDevices } from './remote/remote-devices';
import { HttpError, localHosts, RemoteServer } from './remote/remote-server';
import { markAwaySessions } from './remote/remote-hosts';
import { RemoteSnapshotBuilder } from './remote/remote-snapshot';
import { ensureTlsIdentity } from './remote/tls-identity';
import { connectHelper, releaseHelperHosts } from './helper/helper-link';
import { helperPlist, LaunchAgent } from './helper/launch-agent';
import { HELPER_LABEL, helperSocketPath } from './helper/protocol';
import { checkHostInput, findSession, hostSessionLists, type HostSessionEvents } from './helper/host-sessions';
import { RemoteControl } from './helper/remote-control';
import { BrowserViews } from './browser/browser-views';
import { ScreenshotService } from './screenshots/screenshot-service';
import { ScreenshotStore } from './screenshots/screenshot-store';
import { checkCommand } from './command-check';
import { SetupChecks } from './setup-checks';
import { McpHost } from './mcp/mcp-host';
import { worktreesFromSnapshot } from './mcp/worktree-list';
import { isCliWriteAction, writeToolLabel } from '@shared/mcp';
import { CLI_NAME, type CliPageRequest, type CliPageResult, type CliResponse } from '@shared/cli';
import { CliActions } from './cli/cli-actions';
import { OP_HANDLERS, OpsRunner } from './ops';
import { changesOfRoot, filesOfRoot } from './ops/ops-runner';
import automationsReference from '../../docs/automations.md?raw';
import type { DraftSources } from './automations/automation-drafter';
import { CliHost } from './cli/cli-host';
import { CliInstaller } from './cli/cli-install';
import { CliPageBridge } from './cli/page-bridge';
import { CliError } from './cli/cli-server';
import { RemoteStarter } from './remote/remote-start';
import { SlackApi } from './slack/slack-api';
import { SlackBridge } from './slack/slack-bridge';
import { SlackTokenStore } from './slack/slack-tokens';
import { cliConfigPath, cliSocketPath } from './cli/paths';
import { AgentBrowser } from './browser/agent-browser';
import { findOverlaps } from '@shared/worktree-overlap';
import { agentForRepo, reviewSwarmForRepos } from '@shared/settings';

/** The parts of the app that the services need. */
export interface ServiceOptions {
    window: MainWindow;
    /** The folder of the built main process. The PTY host script is in this folder. */
    mainFolder: string;
    /** Handles a key of a browser view. Returns true when the app used the key. */
    onBrowserInput(id: string, input: Electron.Input): boolean;
    /**
     * True when `SHIPWARDEN_USER_DATA_DIR` selects a separate app data folder. The app then does not connect to the PTY
     * hosts of the old app name, so a test of a first start does not show the real terminals.
     */
    separateDataFolder?: boolean;
}

/** The services of the main process. `createServices` makes them. */
export type Services = ReturnType<typeof createServices>;

/**
 * Makes the services of the main process and connects them. Call it one time, before the app is ready.
 * Some services call other services in callbacks. The callbacks run after this function returns.
 */
export function createServices({ window, mainFolder, onBrowserInput, separateDataFolder = false }: ServiceOptions) {
    const userData = app.getPath('userData');
    const localWorktrees = new GitWorktreeService();
    // The worktree methods of the hosts come later in this function. The store calls them only after the start.
    // The review providers come later in this function. The store reads a remote only after the start.
    const hostRepoRefs = new HostRepoRefs({
        file: join(userData, 'host-repo-refs.json'),
        read: root => reviewProviders.repoFor(root),
        forget: roots => reviewProviders.forgetRemotes(roots),
        worktrees: async root => (await hostWorktrees.list(root)).map(item => item.path),
        parentOf: repo => reviewProviders.parentOf(repo)
    });
    /** The main worktree of the repository of a folder on an SSH host, as a `sw-ssh://` URI. The host runs git. */
    const hostRepoRoot = async (uri: string) => {
        const list = await hostWorktrees.list(uri);
        return list.find(item => item.isMain)?.path ?? list[0]?.path ?? uri;
    };
    const projects = new ProjectStore(
        join(userData, 'projects.json'),
        join(userData, 'state.json'),
        hostRepoRoot,
        (root, known) => hostRepoRefs.record(root, known),
        root => hostRepoRefs.remove(root)
    );
    const files = new FileService(file => shell.trashItem(file));
    /** The files of this Mac for the operations. An agent must not leave the worktree through a symbolic link. */
    const confinedFiles = new FileService(file => shell.trashItem(file), { confined: true });

    const fileWatcher = new FileWatcher(event => window.send(IpcChannels.filesChanged, event));
    // Language servers need the PATH of the login shell. Load it in the background.
    const shellReady = loadLoginShellPath();
    /** The pinned sessions. The terminal events use it, so it is set below with the other stores. */
    let pinnedSessions!: PinnedSessions;
    const certificates = new TrustedCertificates(join(userData, 'trusted-ca.pem'));
    /**
     * The extra CA certificates apply before the first network request. The settings store comes later in this function,
     * but this callback runs after the function returns.
     */
    const networkReady: Promise<void> = shellReady
        .then(async () => {
            await certificates.apply((await settings.get()).network, loginShellCaFile());
        })
        .catch(error => console.warn(`[network] The trusted certificates were not applied: ${error instanceof Error ? error.message : String(error)}`));
    /** The language servers that ShipWarden installs go here. The LSP launcher looks here before it looks in the PATH. */
    const languageServersFolder = join(userData, 'language-servers');
    setManagedFolder(languageServersFolder);
    const serverInstaller = new ServerInstaller({
        folder: languageServersFolder,
        // The downloads need the extra certificates of Settings › Network on a network that inspects TLS traffic.
        ready: networkReady,
        extraCertificateBundle: () => certificates.status().bundlePath,
        onState: state => window.send(IpcChannels.lspInstallState, state)
    });
    /**
     * The in-app browser. Each browser tab of a page has a WebContentsView in the window of that page. The events of a
     * view go to that window only.
     */
    const sendToBrowserOwner = (id: string, channel: string, ...args: unknown[]) => {
        const owner = browserViews.ownerOf(id);
        if (owner && !owner.isDestroyed()) owner.webContents.send(channel, ...args);
    };
    const browserViews = new BrowserViews(() => certificates.extraCertificates(), {
        onState: state => sendToBrowserOwner(state.id, IpcChannels.browserStateChanged, state),
        onOpenTab: (url, openerId) => sendToBrowserOwner(openerId, IpcChannels.browserOpenTab, url, openerId),
        onFocus: id => sendToBrowserOwner(id, IpcChannels.browserFocused, id),
        onInput: (id, input) => onBrowserInput(id, input),
        onFound: (id, active, matches) => sendToBrowserOwner(id, IpcChannels.browserFound, id, active, matches)
    });
    /**
     * The code review providers (GitHub and Azure DevOps accounts). Each pull request and pipeline call goes to the provider
     * of its target. The clients use the same trusted certificates as the in-app browser (`networkReady`).
     */
    const reviewProviders = new ReviewProviders({
        file: join(userData, 'review-providers.json'),
        // The file of the old Azure DevOps token, so that the migration of an older version keeps the token.
        secretsFile: join(userData, 'source-host-secrets.json'),
        ready: networkReady,
        legacyReviewOwners: async () => (await settings.get()).reviewOwners,
        onChanged: () => window.send(IpcChannels.reviewProvidersChanged),
        projectRepos: async () => (await projects.get()).projects.flatMap(project => project.repos),
        // The remote URL, the branch, and the HEAD commit come from the host of the worktree. The GitHub API calls stay on
        // this Mac with its token. `hosts` is made below. The providers call git only after `createServices` returns.
        git: (cwd, args) => hostGit(hosts)(cwd, args)
    });

    const tasks = new TaskHost({
        pluginFolders: [
            // The packaged app keeps the built-in plugins outside the asar archive, because a process cannot start in an archive folder.
            { path: app.isPackaged ? join(process.resourcesPath, 'plugins') : join(app.getAppPath(), 'plugins'), builtIn: true },
            { path: join(os.homedir(), '.shipwarden', 'plugins'), builtIn: false }
        ],
        settings: new PluginSettings(join(userData, 'plugin-settings.json')),
        repoFor: root => reviewProviders.githubRepoFor(root),
        allRepos: async () => (await projects.get()).projects.flatMap(project => project.repos),
        configFile: join(userData, 'task-managers.json'),
        legacySourcesFile: join(userData, 'task-sources.json'),
        linksFile: join(userData, 'task-links.json'),
        pullRequestLinksFile: join(userData, 'task-pull-requests.json'),
        onPullRequestLinksChanged: state => window.send(IpcChannels.tasksPullRequestLinksChanged, state),
        collectionsFile: join(userData, 'task-collections.json'),
        selectedConnectionsFile: join(userData, 'task-selected-connections.json'),
        onChanged: connectionId => window.send(IpcChannels.tasksChanged, connectionId),
        // A plugin is another process, so it gets the extra certificates as a bundle file.
        pluginEnv: async (): Promise<Record<string, string>> => {
            await networkReady;
            const bundle = certificates.status().bundlePath;
            return bundle ? { NODE_EXTRA_CA_CERTS: bundle } : {};
        }
    });

    /**
     * The event log of the agent stats (`agent-stats.jsonl`). It removes the lines older than 90 days at start.
     * The functions run later, at the first event, so they can use the services below.
     */
    const statsStore = new StatsStore(join(userData, 'agent-stats.jsonl'));
    void statsStore.prune();
    /** Finds the host of a `sw-ssh://` transcript. The transcript readers then read the file on the host. */
    const agentFileHosts: AgentFileHosts = file => agentFileHostsOf(hosts)(file);
    const statsTokens = new TokenCounter(undefined, agentFileHosts);
    const stats = new StatsRecorder({
        store: statsStore,
        // Each agent state event calls this. A local session needs no request to the SSH hosts, and a remote session uses
        // the state that its host keeps. So a slow host does not delay the stats.
        session: async id => {
            const host = hosts.ofSession(id);
            if (host !== localHost) return sshHosts.get(host.id)?.knownSession(id);
            return shellAgents.annotate(await localSessions()).find(session => session.id === id);
        },
        repoOf: worktree => reviewProviders.repoFor(worktree),
        tokens: async transcript => (await statsTokens.count(transcript, 0)).tokens,
        programOf: async name => {
            const agent = (await settings.get()).agents.find(item => item.name === name);
            return agent ? agentProgramOf(agent.command.trim()) : undefined;
        }
    });

    /**
     * The search index of the Claude Code transcripts (Agents view). It reads the new lines of a transcript at each agent
     * state change and at each change that the chat watch sees. A scan finds the other transcripts.
     */
    const transcriptIndex = new TranscriptIndex({
        file: join(userData, 'transcript-index.db'),
        hosts: agentFileHosts,
        // The registry starts later in this function. The first scan runs after it.
        connectedHosts: () => hosts.all().flatMap(host => (host.state === 'connected' && host.agentFiles ? [host.id] : []))
    });

    /**
     * Saves a git checkpoint of the worktree at each agent turn (Checkpoints tab). The work runs after the hook answered,
     * so it never delays the agent.
     */
    const checkpoints = new CheckpointRecorder({
        // A checkpoint runs git on this Mac, so a worktree on an SSH host gets none. Only the local host: a list of the
        // SSH hosts at each agent turn is a round trip with no use.
        session: async id => shellAgents.annotate(await localSessions()).find(session => session.id === id),
        create: (cwd, input) => {
            const { host, path } = hosts.resolve(cwd);
            return host.checkpoints.create(path, input);
        },
        onSaved: cwd => window.send(IpcChannels.checkpointsChanged, cwd)
    });
    /** Removes the checkpoints that are older than 7 days. It runs one time, at the start of the app. */
    const pruneOldCheckpoints = async () => {
        const repos = new Set((await projects.get()).projects.flatMap(project => project.repos));
        for (const repo of repos) {
            const prune = async () => {
                const { host, path } = hosts.resolve(repo);
                await host.checkpoints.prune(path);
            };
            await prune().catch(error => console.warn(`[checkpoints] The cleanup of ${repo} failed: ${String(error)}`));
        }
    };

    /**
     * The terminal sessions run in the PTY host, a separate process. When the app quits, the host and its agents
     * continue to run. The next app run connects to the same host and shows the sessions again.
     */
    const ptyHostScript = join(mainFolder, 'pty-host.js');
    const ptyHost = new PtyHostClient({
        // Each build has its own host. A host of an older build keeps its sessions, and new sessions use this build.
        socketPath: buildSocketPath(ptyHostSocketFolder(userData), hostBuildId(ptyHostScript)),
        olderSocketPaths: [
            ptyHostSocketPath(userData),
            ...(separateDataFolder ? [] : LEGACY_NAMES.map(name => ptyHostSocketPath(join(app.getPath('appData'), name))))
        ],
        hostScript: ptyHostScript,
        logPath: join(userData, 'pty-host.log'),
        events: terminalEvents(() => remote)
    });

    /**
     * The events of the sessions of all hosts: the local PTY host and the SSH hosts. `phone` gives the target for the phone
     * server. The background helper gets the events of the local PTY host itself, but not the events of the SSH hosts.
     */
    function terminalEvents(phone: () => Omit<HostSessionEvents, 'hostConnected'>): TerminalEvents {
        return {
            data: (id, data, seq) => {
                window.send(IpcChannels.terminalsData, id, data, seq);
                checkpoints.output(id);
                phone().terminalData(id, data, seq);
            },
            exit: (id, exitCode) => {
                void mcp.revokeSession(id).catch(() => undefined);
                slack.forget(id);
                coordinators.sessionExited(id);
                shellAgents.forget(id);
                stats.forget(id);
                checkpoints.forget(id);
                window.send(IpcChannels.terminalsExit, id, exitCode);
                phone().terminalExited(id);
            },
            agentState: (id, update) => {
                window.send(IpcChannels.terminalsAgentState, id, update);
                stats.agentState(id, update);
                checkpoints.agentState(id, update);
                // A resumed session can write its transcript in a new folder. The pin follows it.
                void pinnedSessions.track(update.transcript).catch(() => undefined);
                transcriptIndex.update(update.transcript);
                phone().agentsChanged();
                phone().agentState(id, update.state);
                slack.agentState(id, update);
            },
            commandEnd: (id, exitCode) => window.send(IpcChannels.terminalsCommandEnd, id, exitCode)
        };
    }

    /** The git changes of the local worktrees: status, stage, commit, and push. */
    const gitChanges = new GitChangesService(file => shell.trashItem(file));

    /**
     * The machines that have worktrees (`docs/ssh-hosts-design.md`, section 8). A local path goes to the local host,
     * which uses the PTY host, the worktree service, the git changes, and the checkpoint functions above. The SSH hosts
     * come from `hosts.json`. Without hosts in the file, the app opens no SSH connection.
     */
    const hostStore = new HostStore(join(userData, 'hosts.json'));
    const localHost = new LocalWorkspaceHost({
        terminals: ptyHost,
        worktrees: localWorktrees,
        changes: gitChanges,
        checkpoints: checkpointApi,
        files: localFiles(files, fileWatcher),
        lsp: new LocalLspTransport()
    });
    const terminalRouter = new TerminalRouter(localHost, id => ptyHost.has(id));
    /** The runtime packages for the SSH hosts, from the GitHub release of this app version. */
    const hostRuntimes = new HostRuntimeStore({
        folder: join(userData, 'host-runtime'),
        version: app.getVersion(),
        ready: networkReady,
        token: () => reviewProviders.optionalGitHubToken()
    });
    const controlFolder = sshControlFolder(userData);
    /** The CPU type of each host, from the preflight check. A host of `hosts.json` can have it already. */
    const hostArchitectures = new Map<string, HostArchitecture>();
    /** Settings › Hosts. `SshHosts` sends the connection states to it, so the page shows them. */
    let hostSettings: HostSettings | undefined;
    const sshHosts = new SshHosts({
        controlFolder,
        installId: readInstallId(join(userData, 'install-id')),
        events: terminalEvents(() => remote.hosts),
        router: terminalRouter,
        install: hostInstaller({ controlFolder, runtimes: hostRuntimes, architectures: hostArchitectures, log: message => console.log(`[hosts] ${message}`) }),
        onState: (id, state, error) => {
            console.log(`[hosts] The host ${id} is ${state}.${error ? ` ${error}` : ''}`);
            hostSettings?.connectionChanged();
            // The phone shows the agents of a host that is not connected in a different way.
            remote.hosts.agentsChanged();
        },
        // After an app restart or a window reload, the page knows the remote sessions only from this event.
        onSessions: (hostId, sessions) => {
            window.send(IpcChannels.terminalsHostSessions, sessions);
            remote.hosts.hostConnected(hostId, sessions);
        },
        // After a reconnect, the tab shows the output that it did not get.
        replay: (_hostId, sessionId, replay) => {
            window.send(IpcChannels.terminalsReplayed, sessionId, replay);
            remote.hosts.agentsChanged();
        },
        // The agents on the hosts reach the MCP server through `swr mcp` and the relay of the runtime.
        mcp: (hostId, token, message, signal) => mcp.relay(hostId, token, message, signal),
        // The `shipwarden` command on the hosts runs with the same handler as the local command. A write on a worktree
        // that is not on the host asks at each call. The command of a host works only when Settings › Hosts permits it
        // (`HostSettings.appTools`): the read commands ask nothing. `OpsRunner.run` checks the same setting for the MCP
        // app tools.
        cli: async (request, host, signal): Promise<CliResponse> => {
            if (!(await hostStore.get(host.id))?.settings.appTools) return { ok: false, error: { code: 'denied', message: appToolsOffText(host.name) } };
            return cli.relay(request, host, signal);
        },
        // The page gets the changes of a remote worktree as the changes of a local worktree, with the sw-ssh:// root.
        onFilesChanged: event => window.send(IpcChannels.filesChanged, event)
    });
    hostSettings = new HostSettings({
        store: hostStore,
        connections: sshHosts,
        controlFolder,
        prepareControlFolder: () => ensureSshControlFolder(controlFolder),
        // The background helper has the hosts while the app is closed. It closes its connections first.
        beforeConnect: () => releaseHelperHosts(helperSocketPath(userData)),
        preflight: target => runPreflight(target),
        readSuggestions: () => readSshConfigHosts(),
        // "Connect in terminal" runs ssh in a local session, in the login shell. So ssh gets the SSH agent of the shell.
        openTerminal: (title, command) => localHost.terminals.create({ cwd: os.homedir(), title, command, cols: 100, rows: 16 }, process.env),
        sessionRuns: async id => (await localHost.terminals.list()).some(session => session.id === id && !session.exited),
        control: (target, operation) => runSshControl(target, operation),
        onArchitecture: (id, architecture) => hostArchitectures.set(id, architecture),
        onRemoved: id => {
            // The search index holds the session text of the host. It must not stay on the Mac.
            void transcriptIndex
                .removeHost(id)
                .catch(error => console.warn(`[transcript-index] The rows of the host ${id} were not removed: ${String(error)}`));
            // A new host can get the same ID. Its agents and its CLI must not get the approvals of the removed host.
            // The MCP host starts later in this function. A remove comes after the start.
            void mcp.approvals.revokeHost(id).catch(error => console.warn(`[mcp] The approvals of the host ${id} were not removed: ${String(error)}`));
            // The trusted "owner/name" of the repositories of the host must not go to a new host with the same ID.
            void hostRepoRefs
                .removeHost(id)
                .catch(error => console.warn(`[hosts] The saved repositories of the host ${id} were not removed: ${String(error)}`));
        },
        onChanged: list => window.send(IpcChannels.hostsChanged, list)
    });
    // Starts the connections of the checked hosts. The app opens no SSH connection without hosts in hosts.json.
    void hostSettings
        .start()
        .catch(error => console.warn(`[hosts] ShipWarden cannot read hosts.json: ${error instanceof Error ? error.message : String(error)}`));
    // The link can be down after the Mac sleeps. Try at once, and do not wait for the next retry.
    // Electron gives powerMonitor only after the ready event.
    void app.whenReady().then(() => powerMonitor.on('resume', () => sshHosts.retryAll()));
    const hosts = new WorkspaceHostRegistry(localHost, () => sshHosts.list(), terminalRouter);
    /** The language servers of the worktrees. The host of each worktree runs them. */
    const lsp = new LspManager(message => window.send(IpcChannels.lspMessage, message), shellReady, serverInstaller, hosts);
    /** The worktree methods of all hosts. A worktree of an SSH host has a `sw-ssh://` path. */
    const hostWorktrees = uriWorktrees(hosts);
    /** The worktrees of a repository, from the host of the repository. */
    const listWorktrees = (repo: string) => hostWorktrees.list(repo);
    /** The sessions of all hosts. */
    const hostSessions = async () => (await Promise.all(hosts.all().map(host => host.terminals.list()))).flat();
    /** True when the app has a connection to the terminal process of a host. */
    const terminalsConnected = () => hosts.all().some(host => host.terminals.isConnected());
    /**
     * The sessions of this Mac. The PIDs of a session on an SSH host are PIDs of the host, so the process table of this
     * Mac does not have them. Only the local host gets the list: the shell agent scan calls this each 2 seconds, and a
     * slow SSH host must not delay it.
     */
    const localSessions = () => localHost.terminals.list();
    /** True when the app has a connection to the terminal process of this Mac. */
    const localConnected = () => localHost.terminals.isConnected();
    /** The SSH hosts of Settings › Hosts with their connection states. */
    const hostLinks = async (): Promise<HostLink[]> => (await hostSettings?.list()) ?? [];
    /** The name of an SSH host and the agents that its last preflight check found. */
    const hostAgents = async (hostId: string): Promise<{ name: string; agents?: readonly string[] } | undefined> => {
        const status = (await hostSettings?.list())?.find(item => item.config.id === hostId);
        if (!status) return undefined;
        return { name: status.config.displayName, ...(status.check.state === 'done' ? { agents: status.check.preflight.facts.agents } : {}) };
    };

    /** Finds new releases on GitHub and installs them. Only the packaged app installs. */
    const updates = new UpdateService({
        version: app.getVersion(),
        bundlePath: bundlePathOf(process.execPath, app.isPackaged),
        token: () => reviewProviders.optionalGitHubToken(),
        tempFolder: join(app.getPath('temp'), 'shipwarden-update'),
        onState: state => window.send(IpcChannels.updatesChanged, state),
        quit: () => app.quit()
    });

    /** The processes and ports of the worktrees. */
    const processes = new ProcessService({ sessions: () => localSessions(), hostPids: () => ptyHost.hostPids() });

    /** Finds the agents that the user starts in a shell tab, for example with `claude` or `codex`. */
    const shellAgents = new ShellAgents({
        sessions: () => (localConnected() ? localSessions() : Promise.resolve([])),
        hostPids: () => ptyHost.hostPids(),
        processTable: () => processes.table(),
        onState: (id, update) => {
            window.send(IpcChannels.terminalsAgentState, id, update);
            stats.agentState(id, update);
            remote.agentsChanged();
            remote.agentState(id, update.state);
            slack.agentState(id, update);
        },
        onProgram: (id, program) => {
            window.send(IpcChannels.terminalsAgentProgram, id, program ?? null);
            remote.agentsChanged();
        }
    });

    /** The sessions of the PTY host, with the agents that the app found in shell tabs. */
    const terminalSessions = async () => shellAgents.annotate(await hostSessions());
    /** The sessions for the phone, with a mark for the sessions whose SSH host is not connected. */
    const phoneSessions = async () => {
        const sessions = await terminalSessions();
        if (!sessions.some(session => isRemoteWorkspacePath(session.cwd))) return sessions;
        const links = await hostLinks().catch(() => undefined);
        return links ? markAwaySessions(sessions, links) : sessions;
    };

    /** The plan usage of Claude Code and Codex for the status bar. */
    const usage = new UsageService(`ShipWarden/${app.getVersion()}`, list => window.send(IpcChannels.usageChanged, list));
    const settings = new SettingsStore(join(userData, 'settings.json'));
    const seen = new SeenStore(join(userData, 'seen.json'));
    const snoozes = new SnoozeStore(join(userData, 'snoozes.json'));
    const answers = new AnswersStore(join(userData, 'agent-answers.json'));
    /** The local copies of pull requests for go to definition and the file explorer in the Review view. */
    const reviewCheckouts = new ReviewCheckouts({
        folder: join(os.homedir(), '.shipwarden', 'review'),
        indexFile: join(userData, 'review-checkouts.json'),
        findClone: repo => projectWorktrees.localClone(repo)
    });
    const codeAnswers = new CodeAnswersStore(join(userData, 'agent-code-answers.json'));
    /** A click on a notification brings the window to the front and tells the page where to go. */
    const notifications = new NotificationService(target => {
        const current = window.get();
        if (current) {
            if (current.isMinimized()) current.restore();
            current.show();
            current.focus();
            current.webContents.send(IpcChannels.notificationsClicked, target);
        }
    });
    /** The notes are in the home folder, not the app data folder, so the user and agents can find and open them. */
    const notes = new NotesService(join(os.homedir(), '.shipwarden', 'notes'), file => shell.trashItem(file));
    /** The automations are in the home folder too, so the user can read, change and share the files. The runs are local. */
    const automations = new AutomationStore(join(os.homedir(), '.shipwarden', 'automations'), join(userData, 'automation-runs.json'), file =>
        shell.trashItem(file)
    );
    /** The prompt templates are files in the home folder too, so the user can share them. */
    const prompts = new PromptStore(join(os.homedir(), '.shipwarden', 'prompts'), file => shell.trashItem(file));
    /** The keybindings file is in the home folder too. A separate app data folder (a test of a first start) has its own file. */
    const keybindings = new KeybindingStore(
        separateDataFolder ? join(userData, KEYBINDINGS_FILE_NAME) : join(os.homedir(), '.shipwarden', KEYBINDINGS_FILE_NAME)
    );
    /** The dictation helper is in Contents/Resources/native of the app. In development, "npm run build:dictation" builds it. */
    const dictation = new DictationService({
        helperPath: app.isPackaged
            ? join(process.resourcesPath, 'native', DICTATION_HELPER_NAME)
            : join(app.getAppPath(), 'native', 'build', DICTATION_HELPER_NAME),
        packaged: app.isPackaged
    });
    /** Converts the documents of the chat view. The agent reads the text files in this folder. */
    const documents = new DocumentConverter({ folder: join(userData, 'attachments') });
    const ptyHostLog = join(userData, 'pty-host.log');

    /**
     * The terminal sizes that the page sent. A session of an older PTY host has no size, and the phone's screen copy
     * needs the size of the terminal.
     */
    const terminalSizes = new Map<string, { cols: number; rows: number }>();

    /** The name of the Mac for the phone, for example "Austin's MacBook Pro". `scutil` reads it at the start. */
    let computerName = os.hostname().replace(/\.local$/, '');
    execFile('/usr/sbin/scutil', ['--get', 'ComputerName'], (error, stdout) => {
        if (!error && stdout.trim()) computerName = stdout.trim();
    });
    /** The Bonjour name of the Mac, for example "MacBook-Pro-5". The phone finds the Mac as "<name>.local". */
    let localHostName: string | undefined;
    execFile('/usr/sbin/scutil', ['--get', 'LocalHostName'], (error, stdout) => {
        if (!error && stdout.trim()) localHostName = stdout.trim();
    });

    const remoteSnapshot = new RemoteSnapshotBuilder({
        projects: () => projects.get(),
        worktrees: async repo => (await listWorktrees(repo)).filter(item => !reviewCheckouts.isInFolder(item.path)),
        settings: () => settings.get(),
        taskLinks: () => tasks.allLinks(),
        pullRequests: repo => reviewProviders.branchSummaries(repo),
        sessions: phoneSessions,
        hosts: hostLinks
    });

    /** Approves a pull request for the phone. The worktree must be a worktree of a project. */
    async function approveForPhone(worktreePath: string, number: number, headSha: string, body: string): Promise<void> {
        const worktree = await projectWorktrees.check(worktreePath);
        // A process on an SSH host can change the "origin" remote, so the approval uses only the saved repository.
        await hostRepoRefs.checkTarget(worktree, path => projectWorktrees.repoOf(path));
        await (await reviewProviders.for(worktree)).submitReview(worktree, number, headSha, 'APPROVE', body, []);
        remoteSnapshot.invalidate();
    }

    const notifyRemoteChanged = () => window.send(IpcChannels.remoteChanged);

    /**
     * The automation lock (see `EngineLock`). The app wants it while a window is open, because the page runs the
     * automations and the task queue. While no window is open, the background helper can take it. The helper can change
     * the run file, the queue file, and the task links, so the stores read their files again when the app gets the lock.
     */
    const engineOwnership = new EngineLockKeeper({
        lock: new EngineLock({ file: engineLockPath(userData), owner: 'app' }),
        wanted: () => window.all().length > 0,
        onAcquire: async () => {
            await Promise.all([automations.reloadRuns(), queue.reload(), tasks.reloadLinks()]);
        },
        onRelease: () => undefined,
        onOwnedChanged: owned => {
            window.send(IpcChannels.automationsEngineChanged, owned);
            void slack.setActive(owned);
        },
        log: message => console.info(`[automations] ${message}`)
    });

    /** The automation runs that are waiting for approval, for the phone. */
    const pendingRunsForPhone = async () => pendingRemoteRuns(await automations.runState());

    /** Approves or skips a run for the phone. The page runs the engine, so the answer goes to the page. */
    async function answerRunForPhone(id: string, approve: boolean): Promise<void> {
        const page = window.get();
        if (!engineOwnership.owns || !page || page.isDestroyed()) {
            throw new HttpError(503, 'The ShipWarden window is closed. Open it on the Mac, then try again.');
        }
        const run = (await automations.runState()).runs.find(item => item.id === id);
        if (run?.status !== 'pending') throw new HttpError(409, 'The run is not waiting for approval anymore.');
        page.webContents.send(IpcChannels.automationsAnswerRun, id, approve);
    }

    /** The bridge to the page. The `shipwarden` CLI and the phone use it for the work that the page owns. */
    const cliPage = new CliPageBridge(() => window.get());

    /** Sends a request of the phone to the page. A page error becomes an HTTP error for the phone. 503: no window is open. */
    async function pageForPhone(request: CliPageRequest): Promise<CliPageResult> {
        try {
            return await cliPage.request(request, new AbortController().signal);
        } catch (error) {
            if (!(error instanceof CliError)) throw error;
            throw new HttpError(error.code === 'noWindow' ? 503 : error.code === 'timeout' ? 504 : 409, error.message);
        }
    }

    /**
     * Starts agents for the phone with the start code of "Start in worktree" in the page. The main process checks the
     * values and the usage budget first.
     */
    const phoneStarter = new RemoteStarter({
        settings: () => settings.get(),
        projects: async () => (await projects.get()).projects,
        usage: async () => usage.get(),
        tasks: async () => {
            const result = await pageForPhone({ action: 'phone.tasks' });
            return { tasks: result.tasks ?? [], ...(result.tasksNote ? { note: result.tasksNote } : {}) };
        },
        start: async start => {
            const result = await pageForPhone({ action: 'phone.start', ...start });
            if (!result.sessionId || !result.worktreePath) throw new HttpError(500, 'The ShipWarden window did not send the new agent.');
            return { sessionId: result.sessionId, worktreePath: result.worktreePath };
        },
        sessions: terminalSessions,
        worktrees: repo => listWorktrees(repo),
        taskLinks: () => tasks.allLinks(),
        hosts: hostLinks
    });

    /**
     * Sends push notifications to the paired phones through the push relay (Settings › Mobile). The phone server sends
     * "Agent needs input" while this process runs it. The approvals go out from the process that runs the automations.
     */
    const push = new PushSender({
        settings: async () => (await settings.get()).remote,
        devices: () => new RemoteDevices(join(userData, 'remote-devices.json')),
        ready: networkReady,
        log: message => console.warn(`[push] ${message}`)
    });

    /**
     * The Slack connection (Settings › Slack). It runs in the process that holds the automation lock: here while a
     * window is open, else in the background helper. The tokens are in the keychain, so the helper can read them too.
     */
    const slackTokens = new SlackTokenStore(userData);
    const slack = new SlackBridge({
        settings: () => settings.get(),
        tokens: () => slackTokens.get(),
        projects: async () => (await projects.get()).projects,
        sessions: () => (terminalsConnected() ? terminalSessions() : Promise.resolve([])),
        write: (id, data) => hosts.ofSession(id).terminals.write(id, data),
        start: request => phoneStarter.start(request),
        threadsFile: join(userData, 'slack-threads.json'),
        api: new SlackApi({ ready: networkReady }),
        log: message => console.info(`[slack] ${message}`),
        onStatus: status => window.send(IpcChannels.slackChanged, status)
    });

    /** The HTTPS server for the phone app in this process. Each call makes a new server, which reads the paired phones again. */
    const createLocalRemote = () =>
        new RemoteServer({
            devices: new RemoteDevices(join(userData, 'remote-devices.json')),
            identity: () => ensureTlsIdentity(userData),
            hosts: () => localHosts(localHostName),
            push,
            backend: {
                macName: () => computerName,
                version: app.getVersion(),
                snapshot: () => remoteSnapshot.build(),
                // The size from the page is newer than the size of an older PTY host, which has none.
                sessions: async () => (await phoneSessions()).map(session => ({ ...session, ...terminalSizes.get(session.id) })),
                session: async id => {
                    const session = await findSession(id, async () => shellAgents.annotate(await localSessions()), terminalSessions);
                    return session && { ...session, ...terminalSizes.get(id) };
                },
                replay: id => hosts.ofSession(id).terminals.replay(id),
                write: (id, data) => hosts.ofSession(id).terminals.write(id, data),
                checkInput: async session => {
                    if (isRemoteWorkspacePath(session.cwd)) checkHostInput(session, await hostLinks());
                },
                approvePullRequest: approveForPhone,
                pendingRuns: pendingRunsForPhone,
                answerRun: answerRunForPhone,
                startOptions: () => phoneStarter.options(),
                startAgent: body => phoneStarter.start(body),
                onStatusChanged: notifyRemoteChanged
            }
        });

    /**
     * The background helper runs the phone server while the app is closed (Settings › Mobile). A launch agent starts it.
     * It is a second program in this build, like the PTY host.
     */
    const helperScript = join(mainFolder, 'helper.js');
    const helperLaunchAgent = new LaunchAgent(HELPER_LABEL);

    /**
     * The phone server runs only while Settings › Mobile has it on. It runs in the background helper when that setting
     * is on and the helper answers. Else it runs in this process.
     */
    const remote = new RemoteControl({
        createLocal: createLocalRemote,
        connectHelper: () =>
            connectHelper(helperSocketPath(userData), {
                snapshot: () => remoteSnapshot.build(),
                approvePullRequest: ({ worktreePath, number, headSha, body }) =>
                    approveForPhone(String(worktreePath), Number(number), String(headSha), String(body ?? '')),
                answerRun: ({ id, approve }) => answerRunForPhone(String(id), approve === true),
                startOptions: () => phoneStarter.options(),
                startAgent: body => phoneStarter.start(body),
                hostSessions: async () => hostSessionLists(await hostLinks(), hosts),
                hostReplay: id => hosts.ofSession(id).terminals.replay(id),
                hostWrite: (id, data) => hosts.ofSession(id).terminals.write(id, data),
                statusChanged: notifyRemoteChanged
            }),
        agent: {
            install: () =>
                helperLaunchAgent.install(
                    helperPlist({
                        label: HELPER_LABEL,
                        execPath: process.execPath,
                        helperScript,
                        userData,
                        version: app.getVersion(),
                        logPath: join(userData, 'helper.log'),
                        shell: process.env.SHELL
                    })
                ),
            remove: () => helperLaunchAgent.remove(),
            restart: () => helperLaunchAgent.restart()
        },
        helperBuildId: hostBuildId(helperScript),
        onHelperRuns: () => {
            for (const host of sshHosts.list()) {
                if (host.state !== 'connected') continue;
                void host.terminals.list().then(
                    sessions => remote.hosts.hostConnected(host.id, sessions),
                    () => undefined
                );
            }
        },
        onStatusChanged: notifyRemoteChanged
    });

    /** The worktrees and the repositories of the projects. */
    const projectWorktrees = new ProjectWorktrees({
        projectRepos: async () => (await projects.get()).projects.flatMap(project => project.repos),
        worktreePaths: async repo => (await listWorktrees(repo)).map(item => item.path),
        isReviewCheckout: path => reviewCheckouts.has(path),
        repoFor: root => reviewProviders.repoFor(root)
    });

    /** Screenshots of visual changes. The images go to `<app data>/screenshots`. */
    const screenshots = new ScreenshotService({
        store: new ScreenshotStore(userData),
        checkWorktree: worktree => projectWorktrees.check(worktree),
        repoOf: async worktree => (await projectWorktrees.repoOf(worktree)) ?? (await mainWorktreeRoot(worktree)),
        settingsOf: async repo => (await settings.get()).repos[repo]?.screenshots,
        capture: (url, options) => browserViews.capture(url, options),
        hostFor: worktree => reviewProviders.for(worktree),
        onProgress: progress => window.send(IpcChannels.screenshotsProgress, progress),
        git: hostGit(hosts)
    });

    /**
     * Stops a terminal session and the processes that its shell started. Some processes (for example a server that
     * ignores SIGHUP, or a background job) continue to run when only the shell stops.
     */
    async function killTerminal(id: string): Promise<void> {
        const host = hosts.ofSession(id);
        // The PIDs of a session on an SSH host are PIDs of the host. So only a local session gets the process stop.
        const session = host === localHost ? (await localSessions().catch(() => [])).find(item => item.id === id) : undefined;
        const pids = session?.pid && !session.exited ? await processes.descendantsOf(session.pid).catch(() => []) : [];
        await host.terminals.kill(id);
        shellAgents.forget(id);
        (host === localHost ? remote : remote.hosts).agentsChanged();
        processes.terminate(pids).catch(error => console.error('[processes] Cannot stop the processes of a terminal:', error));
    }

    /** Closes the shell tabs with no input and no output for 7 days (Settings › Worktrees). */
    const staleShells = new StaleShellCloser({
        enabled: async () => (await settings.get()).worktrees.closeStaleShells,
        // A shell on an SSH host has its processes on the host. This Mac cannot see if they run.
        sessions: async () => (localConnected() ? shellAgents.annotate(await localSessions()) : []),
        processTable: () => processes.table(),
        close: killTerminal
    });

    /** The setup checks of the welcome page and the checklist. They reuse the PATH check and the token order of the app. */
    const setupChecks = new SetupChecks({
        checkCommand: command => checkCommand(command, shellReady),
        settings: () => settings.get(),
        activeRepoCount: async () => {
            const state = await projects.get();
            return state.projects.find(project => project.id === state.activeId)?.repos.length ?? 0;
        },
        githubTokenSource: () => reviewProviders.githubTokenSource()
    });

    const askRunner = new AskAgentRunner();
    const plans = new PlanStore(join(userData, 'plans.json'));
    const prGroups = new PrGroupStore(join(userData, 'pr-groups.json'));
    const compare = new CompareStore(join(userData, 'agent-compare.json'));
    const queue = new QueueStore(join(userData, 'task-queue.json'));
    /**
     * The pinned Claude Code sessions. The agent that ran the session names it in print mode, with a small model. The
     * run saves no session and uses an empty temporary folder, so it does not add a session to the resume list.
     */
    pinnedSessions = new PinnedSessions({
        file: join(userData, 'pinned-sessions.json'),
        hosts: agentFileHosts,
        onChanged: state => window.send(IpcChannels.pinsChanged, state),
        ask: async (pin, prompt) => {
            await shellReady;
            const { agents } = await settings.get();
            const claude = agents.filter(agent => agentProgramOf(agent.command.trim()) === 'claude');
            const agent = claude.find(item => item.id === pin.agentId) ?? claude[0];
            const print = agent ? printCommand(agent.command) : undefined;
            if (!print) throw new Error('No Claude Code agent is in Settings › Agents.');
            const cwd = join(app.getPath('temp'), 'shipwarden-ask');
            await mkdir(cwd, { recursive: true });
            await networkReady;
            const bundle = certificates.status().bundlePath;
            return askRunner.run(`pin-name:${pin.id}`, {
                command: `${print} --model haiku --no-session-persistence`,
                prompt,
                cwd,
                env: bundle ? { NODE_EXTRA_CA_CERTS: bundle } : {},
                timeoutMs: 2 * 60_000
            });
        }
    });
    // A pinned session can continue outside ShipWarden. The backups of the pinned transcripts update at the start and each hour.
    void pinnedSessions.backupAll();
    setInterval(() => void pinnedSessions.backupAll(), 60 * 60_000).unref();
    const confirm = new ConfirmDialogs(() => window.get());

    /**
     * The coordinator runs: the MCP tool start_worker starts worker agents in new worktrees through the page. The runs
     * are plans in the plan file. The page shows them in the Plans view and patches its cache with each change.
     */
    const coordinators = new Coordinators({
        plans,
        settings: () => settings.get(),
        projects: async () => (await projects.get()).projects,
        usage: async () => usage.get(),
        queue: () => queue.get(),
        sessions: () => (terminalsConnected() ? terminalSessions() : Promise.resolve([])),
        repoOf: worktree => projectWorktrees.repoOf(worktree),
        start: async (start, signal) => {
            const result = await cliPage.request({ action: 'worker.start', ...start }, signal);
            if (!result.sessionId || !result.worktreePath) throw new Error('The ShipWarden window did not send the new worker.');
            return { worktreePath: result.worktreePath, sessionId: result.sessionId, ...(result.branch ? { branch: result.branch } : {}) };
        },
        send: async ({ repoPath, worktree, sessionId }, message) => {
            await cliPage.request({ action: 'agent.send', repoPath, worktreePath: worktree, prompt: message, sessionId }, new AbortController().signal);
        },
        pullRequest: async worktree => {
            const pr = (await reviewProviders.branchStatus(worktree))?.pullRequest;
            return pr ? { number: pr.number, url: pr.url, base: pr.baseRefName } : undefined;
        },
        onPlanChanged: plan => window.send(IpcChannels.plansChanged, plan),
        taskLink: async worktree => (await tasks.allLinks())[worktree],
        username: () => {
            try {
                return os.userInfo().username;
            } catch {
                return '';
            }
        }
    });
    coordinators.start();

    /**
     * The ShipWarden MCP server (Settings › Agents). Claude Code, Codex, Gemini CLI, and opencode agents get it at start. The tools act on the worktree of
     * the agent's token. The write tools ask the user the first time in each worktree, in the dialog of the page.
     */
    const mcp = new McpHost({
        userData,
        version: app.getVersion(),
        geminiHookSettingsPath: hookSettingsPaths(userData).gemini,
        askUser: ({ worktree, tool, summary, source, once, host }, signal) => {
            const fromCli = source ? source === 'cli' : isCliWriteAction(tool);
            const scope = once
                ? 'Allow applies to this call only.'
                : fromCli
                  ? 'Allow applies to this command in this folder until you revoke it in Settings › Agents.'
                  : 'Allow applies to this tool in this worktree until you revoke it in Settings › Agents.';
            return confirm.ask(
                {
                    title: `${writeToolLabel(tool)}?`,
                    message: fromCli
                        ? `A ${CLI_NAME} command${host ? ` on the host "${host}"` : ''} wants to act on "${basename(worktree)}".\n\n${summary}\n\n${scope} Without an answer in 2 minutes, the command fails.`
                        : `The agent in "${basename(worktree)}" wants to use the ShipWarden tool ${tool}.\n\n${summary}\n\n${scope} Without an answer in 2 minutes, the tool call fails.`,
                    confirmLabel: 'Allow',
                    cancelLabel: 'Deny'
                },
                signal
            );
        },
        onApprovalsChanged: approvals => window.send(IpcChannels.mcpApprovalsChanged, approvals),
        onWatchesChanged: watches => window.send(IpcChannels.mcpWatchesChanged, watches),
        removeHostConfig: async (hostId, file) => {
            await sshHosts.get(hostId)?.removeMcpConfig(file);
        },
        service: {
            worktrees: async (caller, all) => worktreesFromSnapshot(await remoteSnapshot.build(), caller, all),
            checkAppTools: async worktree => {
                const hostId = remoteHostOf(worktree);
                if (!hostId) return;
                const config = await hostStore.get(hostId);
                if (!config?.settings.appTools) throw new Error(appToolsOffText(config?.displayName ?? hostId));
            },
            checkHostRepo: async worktree => {
                if (!isRemoteWorkspacePath(worktree)) return;
                await hostRepoRefs.check(worktree, await projectWorktrees.repoOf(worktree).catch(() => undefined));
            },
            overlap: async caller => {
                const repo = await projectWorktrees.repoOf(caller);
                if (!repo) return undefined;
                const { host, path } = hosts.resolve(repo);
                const files = await host.changes.worktreeFiles(path, await listWorktrees(repo));
                return findOverlaps(files)[caller];
            },
            ask: async (target, prompt, { timeoutMs, signal }) => {
                await shellReady;
                const cwd = await projectWorktrees.check(target);
                const agent = agentForRepo(await settings.get(), await projectWorktrees.repoOf(cwd));
                const command = printCommand(agent.command);
                if (!command)
                    throw new Error(`ShipWarden can ask only Claude Code, Codex, Gemini CLI, or opencode. The agent of the other worktree is "${agent.name}".`);
                // The agent of a worktree on an SSH host runs on that host, in the worktree.
                const { host, path } = hosts.resolve(cwd);
                if (host.ask) return { agent: agent.name, answer: await host.ask.run(path, { command, prompt, timeoutMs, signal }) };
                await networkReady;
                const bundle = certificates.status().bundlePath;
                const id = `mcp:${randomUUID()}`;
                const cancel = () => askRunner.cancel(id);
                signal.addEventListener('abort', cancel, { once: true });
                try {
                    const answer = await askRunner.run(id, { command, prompt, cwd, env: bundle ? { NODE_EXTRA_CA_CERTS: bundle } : {}, timeoutMs });
                    return { agent: agent.name, answer };
                } finally {
                    signal.removeEventListener('abort', cancel);
                }
            },
            linkedTask: async caller => {
                const link = (await tasks.allLinks())[caller];
                if (!link) return undefined;
                const connectionId = link.connectionId ?? link.pluginId;
                return { connectionId, link, capabilities: (await tasks.source(connectionId)).capabilities };
            },
            taskRequest: <T>(connectionId: string, method: string, params: unknown) => tasks.request(connectionId, method, params) as Promise<T>,
            taskChanged: (connectionId, taskId, patch) => window.send(IpcChannels.tasksTaskChanged, connectionId, taskId, patch),
            pullRequests: {
                status: worktree => reviewProviders.branchStatus(worktree),
                create: async (worktree, request) => (await reviewProviders.for(worktree)).createPullRequest(worktree, request),
                template: async worktree => {
                    const { host, path } = hosts.resolve(worktree);
                    return (await host.changes.pullRequestTemplate(path)) ?? undefined;
                },
                change: async (worktree, number, change) => (await reviewProviders.for(worktree)).changePullRequest(worktree, number, change),
                reply: async (worktree, number, commentId, body) => (await reviewProviders.for(worktree)).replyToComment(worktree, number, commentId, body),
                checks: async (worktree, sha) => (await reviewProviders.for(worktree)).checks(worktree, sha),
                saveJobLog: async (worktree, jobId) => (await reviewProviders.for(worktree)).saveJobLog(worktree, jobId),
                jobLog: async (worktree, jobId) => (await reviewProviders.for(worktree)).jobLog(worktree, jobId),
                changed: change => window.send(IpcChannels.mcpPullRequestChanged, change)
            },
            // The page opens the tab of the worktree without a change of the selected worktree or tab.
            browser: new AgentBrowser({ views: browserViews, requestTab: (url, worktree) => window.send(IpcChannels.browserAgentOpen, url, worktree) }),
            workers: coordinators
        }
    });
    /**
     * The agent that writes an automation from a description: `shipwarden automation create`, the MCP tool
     * automation_create, and "Describe it…" in the Automations view.
     */
    const automationDrafter: DraftSources = {
        reference: automationsReference,
        ask: async (prompt, repo, signal) => {
            await shellReady;
            const agent = agentForRepo(await settings.get(), repo);
            const command = printCommand(agent.command);
            if (!command) {
                throw new Error(
                    `ShipWarden can write an automation only with Claude Code, Codex, Gemini CLI, or opencode. The agent "${agent.name}" runs "${agent.command}". Select a different agent in Settings › Agents.`
                );
            }
            // An empty folder: the prompt has all facts, and the run adds no session to the resume list of a repository.
            const cwd = join(app.getPath('temp'), 'shipwarden-ask');
            await mkdir(cwd, { recursive: true });
            await networkReady;
            const bundle = certificates.status().bundlePath;
            const id = `automation-draft:${randomUUID()}`;
            const cancel = () => askRunner.cancel(id);
            signal.addEventListener('abort', cancel, { once: true });
            try {
                const answer = await askRunner.run(id, {
                    command,
                    prompt,
                    cwd,
                    env: bundle ? { NODE_EXTRA_CA_CERTS: bundle } : {},
                    timeoutMs: 10 * 60_000
                });
                return { agent: agent.name, answer };
            } finally {
                signal.removeEventListener('abort', cancel);
            }
        },
        repos: async () => [...new Set((await projects.get()).projects.flatMap(project => project.repos))],
        takenIds: async () => (await automations.list()).automations.map(automation => automation.id),
        connections: async () =>
            (await tasks.connections()).filter(connection => connection.enabled).map(connection => ({ id: connection.id, name: connection.name }))
    };
    /**
     * The operations of the CLI and the MCP server (`src/shared/ops.ts`). Both run the same code with the same approvals.
     * The operations that act on agent tabs, the worktree list, the plans, and the automation engine go to the page.
     */
    const ops = new OpsRunner(
        {
            version: app.getVersion(),
            pid: process.pid,
            home: os.homedir(),
            mcpServer: async () => (await settings.get()).mcpServer,
            reviewSwarm: async (repos = []) => {
                const roots = await Promise.all(repos.map(repo => projectWorktrees.localClone(repo).catch(() => undefined)));
                return reviewSwarmForRepos(await settings.get(), roots);
            },
            worktrees: async () => worktreesFromSnapshot(await remoteSnapshot.build(), '', true),
            projects: async () => (await projects.get()).projects,
            hostRepoRef: repo => hostRepoRefs.get(repo),
            hostRepoOf: async folder => {
                const root = await hostRepoRoot(folder);
                return { root, repo: await hostRepoRefs.readFresh(root), saved: await hostRepoRefs.get(root) };
            },
            hosts: async () =>
                (await hostSettings.list()).map(status => ({
                    id: status.config.id,
                    name: status.config.displayName,
                    alias: status.config.alias,
                    state: status.connection,
                    appTools: status.config.settings.appTools,
                    ...(status.check.state === 'done' ? { agents: status.check.preflight.facts.agents } : {})
                })),
            codeFolder: async () => (await settings.get()).codeFolder || undefined,
            localClone: repo => projectWorktrees.localClone(repo),
            cloneRepo: (repo, host) => cloneForProject(projectCloneDeps({ hosts, projectWorktrees, reviewProviders, settings }), repo, host),
            agentFor: async (repo, agentId) => {
                const current = await settings.get();
                return agentId ? current.agents.find(agent => agent.id === agentId) : agentForRepo(current, repo);
            },
            files: worktree => {
                const { host, path } = hosts.resolve(worktree);
                return filesOfRoot(host === localHost ? confinedFiles : host.files, path);
            },
            changes: worktree => {
                const { host, path } = hosts.resolve(worktree);
                return changesOfRoot(host.changes, path);
            },
            scripts: async repo => (await settings.get()).repos[repo]?.scripts ?? [],
            approve: (request, signal) => mcp.approve(request, signal),
            sessions: () => (terminalsConnected() ? terminalSessions() : Promise.resolve([])),
            plans: () => plans.list(),
            groups: () => prGroups.list(),
            automations,
            automationDrafter,
            pullRequests: {
                branchStatus: worktree => reviewProviders.branchStatus(worktree),
                repoOf: root => reviewProviders.repoFor(root),
                list: (repo, filter, query) => reviewProviders.pullRequests(repo, filter, query),
                get: async (target, number) => (await reviewProviders.for(target)).pullRequest(target, number),
                checks: async (target, sha) => (await reviewProviders.for(target)).checks(target, sha),
                stack: async (target, current) => pullRequestStack(await reviewProviders.for(target), target, current),
                mergeQueue: async (target, branch) => pullRequestMergeQueue(await reviewProviders.for(target), target, branch),
                review: async (target, number, headSha, event, body) =>
                    (await reviewProviders.for(target)).submitReview(target, number, headSha, event, body, []),
                merge: async (target, number, headSha, method) => {
                    await (await reviewProviders.for(target)).merge(target, number, headSha, method);
                    stats.merged(target, number, method);
                },
                change: async (target, number, change) => (await reviewProviders.for(target)).changePullRequest(target, number, change),
                reply: async (target, number, commentId, body) => (await reviewProviders.for(target)).replyToComment(target, number, commentId, body),
                changed: change => window.send(IpcChannels.mcpPullRequestChanged, change)
            },
            tasks: {
                connections: () => tasks.connections(),
                source: connectionId => tasks.source(connectionId),
                request: <T>(connectionId: string, method: string, params: unknown) => tasks.request(connectionId, method, params) as Promise<T>,
                links: () => tasks.allLinks(),
                pullRequestLinks: () => tasks.pullRequestLinkState(),
                linkPullRequests: added => tasks.linkPullRequests(added),
                unlinkPullRequest: key => tasks.unlinkPullRequest(key),
                statsEvents: () => stats.events(),
                selectedConnection: () => tasks.selectedConnection(),
                selectedCollection: connectionId => tasks.selectedCollection(connectionId),
                changed: (connectionId, taskId, patch) => window.send(IpcChannels.tasksTaskChanged, connectionId, taskId, patch)
            },
            page: (request, signal) => cliPage.request(request, signal)
        },
        OP_HANDLERS
    );
    mcp.tools.setOps({ run: (name, input, context) => ops.run(name, input, context) });
    /**
     * The `shipwarden` CLI. Its local socket runs in this process now. The commands use the MCP tools and the same
     * approvals. The commands that act on agent tabs, the worktree list, and the automations go to the page.
     * `CliServer` uses no Electron API, so the background helper can run it later.
     */
    const cli = new CliHost({
        socketPath: cliSocketPath(userData),
        configPath: cliConfigPath(os.homedir(), process.env, separateDataFolder ? userData : undefined),
        version: app.getVersion(),
        pid: process.pid,
        handler: new CliActions(ops)
    });
    /** Settings › Agents › "Install the shipwarden command". The link goes to the launcher script in the app. */
    const cliInstaller = new CliInstaller({
        launcher: app.isPackaged ? join(process.resourcesPath, 'bin', CLI_NAME) : join(app.getAppPath(), 'bin', CLI_NAME),
        home: os.homedir(),
        alias: async () => {
            const { cliAlias } = await settings.get();
            return cliAlias.enabled ? cliAlias.name : undefined;
        },
        path: async () => {
            await shellReady;
            return process.env.PATH ?? '';
        }
    });
    const hookPaths = hookSettingsPaths(userData);
    /** The shell setup that adds the hook settings to a `claude`, `gemini` or `opencode` that the user types in a shell tab. */
    const shellIntegration: ShellIntegration = { hookSettingsPath: hookPaths.claude, geminiHookSettingsPath: hookPaths.gemini };
    const opencodeVersions = new OpencodeVersions(shellReady);

    return {
        automationDrafter,
        window,
        hosts,
        hostAgents,
        hostWorktrees,
        hostStore,
        hostSettings,
        sshHosts,
        ptyHost,
        projects,
        files,
        fileWatcher,
        shellReady,
        networkReady,
        lsp,
        serverInstaller,
        certificates,
        browserViews,
        reviewProviders,
        tasks,
        updates,
        processes,
        shellAgents,
        terminalSessions,
        killTerminal,
        staleShells,
        usage,
        settings,
        seen,
        snoozes,
        answers,
        reviewCheckouts,
        codeAnswers,
        notifications,
        notes,
        automations,
        engineOwnership,
        prompts,
        keybindings,
        dictation,
        documents,
        ptyHostLog,
        terminalSizes,
        remote,
        push,
        slack,
        slackTokens,
        projectWorktrees,
        hostRepoRefs,
        screenshots,
        askRunner,
        plans,
        coordinators,
        prGroups,
        compare,
        queue,
        stats,
        checkpoints,
        pruneOldCheckpoints,
        pinnedSessions,
        recentSessions: new RecentSessions({ hosts: agentFileHosts, remoteHosts: () => remoteAgentFileHosts(hosts) }),
        agentFileHosts,
        transcriptIndex,
        confirm,
        mcp,
        cli,
        cliPage,
        cliInstaller,
        hookPaths,
        shellIntegration,
        opencodeVersions,
        setupChecks
    };
}
