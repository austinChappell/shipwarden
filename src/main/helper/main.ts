/**
 * The entry point of the background helper.
 * A macOS launch agent starts it with Electron's Node runtime (ELECTRON_RUN_AS_NODE=1), at login and after a stop.
 * It runs the phone server while ShipWarden is closed. The agents stay in the PTY host.
 * When the user turns on "Run while ShipWarden is closed", it also runs the schedule and CI automations and the task
 * queue while no ShipWarden window is open, also for repositories on SSH hosts (see `HelperAutomations`).
 * Arguments: <app data folder> <app version>.
 */
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { homedir, hostname, userInfo } from 'os';
import { dirname, join, relative, resolve, isAbsolute } from 'path';
import { ResponseError } from 'vscode-jsonrpc/node';
import { pendingRemoteRuns } from '@shared/automation-engine';
import { normalizeRunState } from '@shared/automations';
import { hostWaits } from '@shared/host-wait';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import { localProjects, normalizeProjects } from '@shared/projects';
import type { TaskLink } from '@shared/tasks';
import type { TerminalReplay, TerminalSession } from '@shared/terminal';
import { hookSettingsPaths } from '../agents/hook-files';
import { ShellAgents } from '../agents/shell-agents';
import { shellIntegrationEnv } from '../agents/shell-integration';
import { sendHttpRequest } from '../automations/http-request';
import { GitHubClient } from '../github/github-client';
import { GitHubService } from '../github/github-service';
import { TrustedCertificates } from '../network/trusted-certificates';
import { LEGACY_NAMES } from '../legacy-migration';
import { ProcessService } from '../processes/process-service';
import { buildSocketPath, ptyHostSocketFolder, ptyHostSocketPath } from '../pty-host/protocol';
import { hostBuildId, PtyHostClient } from '../pty-host/pty-host-client';
import { approvalMessage, PushSender, worktreeLabel } from '../push/push-notifier';
import { RemoteDevices } from '../remote/remote-devices';
import { HttpError, localHosts, RemoteServer } from '../remote/remote-server';
import { RemoteSnapshotBuilder } from '../remote/remote-snapshot';
import { RemoteStarter } from '../remote/remote-start';
import { ensureTlsIdentity } from '../remote/tls-identity';
import { SettingsStore } from '../settings-store';
import { SlackApi } from '../slack/slack-api';
import { SlackBridge } from '../slack/slack-bridge';
import { SlackTokenStore } from '../slack/slack-tokens';
import { ScreenMirror } from '../remote/screen-mirror';
import { loadLoginShellPath, loginShellCaFile } from '../shell-env';
import { JsonStore } from '../tasks/json-store';
import { UsageService } from '../usage/usage-service';
import { hostGit } from '../git/repo-git';
import { HostRepoRefs } from '../hosts/host-repo-refs';
import { uriWorktrees } from '../hosts/uri-worktrees';
import { HostRuntimeStore } from '../hosts/runtime-store';
import { worktreesRoot } from '../worktrees/git-worktree-service';
import { HelperAgents } from './headless-agents';
import { HelperAutomations } from './helper-automations';
import { helperGitHub, originRepo } from './helper-github';
import { HelperHosts, helperLocalHost } from './helper-hosts';
import { HelperPlaces, helperSessionHost, helperTerminals } from './helper-workspaces';
import { HelperServer } from './helper-server';
import { PhonePrompts } from './phone-prompts';
import { findSession, HostSessions, hostSessionLists } from './host-sessions';
import { helperSocketPath } from './protocol';

const [userData, version = 'unknown'] = process.argv.slice(2);

function log(message: string): void {
    console.log(`${new Date().toISOString()} [helper] ${message}`);
}

if (!userData) {
    console.error('[helper] The app data folder is missing. Usage: helper <app data folder> <app version>');
    process.exit(2);
}

const ptyHostScript = join(__dirname, 'pty-host.js');
const reviewFolder = join(homedir(), '.shipwarden', 'review');
/** The terminal sizes that the page sent. A session of an older PTY host has no size. */
const terminalSizes = new Map<string, { cols: number; rows: number }>();

function scutil(key: string): Promise<string | undefined> {
    return new Promise(done => {
        execFile('/usr/sbin/scutil', ['--get', key], (error, stdout) => done(!error && stdout.trim() ? stdout.trim() : undefined));
    });
}

let computerName = hostname().replace(/\.local$/, '');
let localHostName: string | undefined;
void scutil('ComputerName').then(name => {
    if (name) computerName = name;
});
void scutil('LocalHostName').then(name => {
    localHostName = name;
});

const terminals = new PtyHostClient({
    socketPath: buildSocketPath(ptyHostSocketFolder(userData), hostBuildId(ptyHostScript)),
    olderSocketPaths: [ptyHostSocketPath(userData), ...LEGACY_NAMES.map(name => ptyHostSocketPath(join(dirname(userData), name)))],
    hostScript: ptyHostScript,
    logPath: join(userData, 'pty-host.log'),
    events: {
        data: (id, data, seq) => remote.terminalData(id, data, seq),
        exit: id => {
            shellAgents.forget(id);
            slack.forget(id);
            remote.terminalExited(id);
        },
        agentState: (id, update) => {
            remote.agentsChanged();
            remote.agentState(id, update.state);
            slack.agentState(id, update);
        }
    }
});

const processes = new ProcessService({ sessions: () => terminals.list(), hostPids: () => terminals.hostPids() });

/** Finds the agents in shell tabs, as the app does. The helper has its own scan, because the app can be closed. */
const shellAgents = new ShellAgents({
    sessions: () => (terminals.isConnected() ? terminals.list() : Promise.resolve([])),
    hostPids: () => terminals.hostPids(),
    processTable: () => processes.table(),
    onState: (id, update) => {
        remote.agentsChanged();
        remote.agentState(id, update.state);
        slack.agentState(id, update);
    },
    onProgram: () => remote.agentsChanged()
});

/** The sessions of this Mac, with the agents that the helper found in shell tabs. */
const localSessions = async (): Promise<TerminalSession[]> => shellAgents.annotate(await terminals.list());

function inReviewFolder(target: string): boolean {
    const path = relative(reviewFolder, resolve(target));
    return path !== '' && !path.startsWith('..') && !isAbsolute(path);
}

const localHost = helperLocalHost(terminals);

/** The projects with all repositories, also on SSH hosts. The phone, the automations, and the task queue use them. */
const readAllProjects = async () => normalizeProjects(JSON.parse(await fs.readFile(join(userData, 'projects.json'), 'utf8').catch(() => '{}')), randomUUID);

/** The projects with the repositories on this Mac only. Slack uses them. */
const readLocalProjects = async () => localProjects(await readAllProjects()).projects;

const settingsFile = join(userData, 'settings.json');
const readSettings = () => new SettingsStore(settingsFile).get();

/**
 * The network requests of the automations use the extra CA certificates of Settings › Network, as in the app. They
 * apply after the login shell PATH loads (in `main`).
 */
const certificates = new TrustedCertificates(join(userData, 'trusted-ca.pem'));
let networkStarted: () => void = () => undefined;
const networkReady = new Promise<void>(resolve => {
    networkStarted = resolve;
});
/**
 * GitHub for the CI automations. The token comes from GITHUB_TOKEN or the GitHub CLI. The saved tokens of
 * Settings › Code review are encrypted with the keychain of the app, so the helper cannot read them.
 */
const githubClient = new GitHubClient({ ready: networkReady });
/**
 * The SSH hosts while the app is closed. The automations and the task queue read the sessions of the hosts at each round.
 * The phone server gets the events of these sessions. Slack sees only the sessions and the repositories of this Mac.
 */
const helperHosts = new HelperHosts({
    userData,
    local: localHost,
    isLocalSession: id => terminals.has(id),
    allowed: async () => (await readSettings()).remote.connectHosts,
    runtimes: new HostRuntimeStore({
        folder: join(userData, 'host-runtime'),
        version,
        ready: networkReady,
        token: () => githubClient.optionalToken()
    }),
    events: {
        data: (id, data, seq) => remote.terminalData(id, data, seq),
        exit: id => remote.terminalExited(id),
        agentState: (id, update) => {
            remote.agentsChanged();
            remote.agentState(id, update.state);
        }
    },
    // The phone shows the agents of a host that is not connected in a different way.
    onState: () => remote.agentsChanged(),
    onSessions: (hostId, sessions) => remote.hostConnected(hostId, sessions),
    log: message => log(`[hosts] ${message}`)
});

/** The worktrees and the terminals of this Mac and of the SSH hosts, for the automations and the task queue. */
const allWorktrees = uriWorktrees(helperHosts.hosts);
const allTerminals = helperTerminals(helperHosts.hosts);
const places = new HelperPlaces(repo => allWorktrees.list(repo));

/**
 * The sessions on the SSH hosts for the phone. While the app is open, the app has the connections to the hosts, so the
 * list, the output, and the input go through the app.
 */
const hostSessions = new HostSessions(() =>
    control.hasApp()
        ? {
              // Without hosts, the local agents do not wait for the app.
              lists: async () => ((await helperHosts.links()).length > 0 ? control.appHostSessions() : []),
              replay: id => control.appHostReplay(id),
              write: (id, data) => control.appHostWrite(id, data)
          }
        : {
              lists: async () => hostSessionLists(await helperHosts.links(), helperHosts.hosts),
              replay: id => helperHosts.hosts.ofSession(id).terminals.replay(id),
              write: (id, data) => helperHosts.hosts.ofSession(id).terminals.write(id, data)
          }
);

/** The sessions of this Mac and of the SSH hosts, for the phone. */
const phoneSessions = async (): Promise<TerminalSession[]> => (await Promise.all([localSessions(), hostSessions.list()])).flat();

/**
 * The snapshot while the app is closed, with the repositories and the agents on the SSH hosts. Each call reads the files again, because the app changes them.
 * It has no pull requests: only the app reads GitHub and Azure DevOps (with its tokens and trusted certificates).
 */
const ownSnapshot = new RemoteSnapshotBuilder({
    projects: readAllProjects,
    worktrees: async repo => (await allWorktrees.list(repo)).filter(item => !inReviewFolder(item.path)),
    settings: readSettings,
    taskLinks: () => new JsonStore<Record<string, TaskLink>>(join(userData, 'task-links.json'), () => ({})).get(),
    pullRequests: () => Promise.reject(new Error('The helper does not read pull requests.')),
    sessions: async () => (await phoneSessions()).map(session => phonePrompts.annotate(session)),
    hosts: () => helperHosts.links()
});

/** GitHub for the CI automations. For a repository on a host, git runs on that host. */
const repoGit = hostGit(helperHosts.hosts);
const github = new GitHubService(githubClient, repoGit);

/** The saved repository on the code host of each repository on an SSH host. The app writes the file. */
const readHostRepoRefs = () =>
    new HostRepoRefs({
        file: join(userData, 'host-repo-refs.json'),
        read: originRepo(repoGit),
        forget: roots => roots.forEach(root => github.forgetRemote(root)),
        worktrees: async root => (await allWorktrees.list(root)).map(item => item.path),
        parentOf: repo => github.parentOf(repo)
    });

/** The text of the screen of a session, from the output of its terminal. */
async function screenText(id: string): Promise<string | undefined> {
    const session = terminalSizes.get(id) ?? (await allTerminals.list()).find(item => item.id === id);
    return screenOf(() => allTerminals.replay(id), session);
}

/** The text of a screen with the output of `load`. Undefined when the output does not load. */
async function screenOf(load: () => Promise<TerminalReplay>, size: { cols?: number; rows?: number } | undefined): Promise<string | undefined> {
    const mirror = new ScreenMirror(size?.cols ?? 120, size?.rows ?? 32);
    try {
        const replay = await load();
        await mirror.write(replay.data, replay.seq);
        return mirror.screenText();
    } catch {
        return undefined;
    } finally {
        mirror.dispose();
    }
}

const hookPaths = hookSettingsPaths(userData);
const helperAgents = new HelperAgents({
    terminals: allTerminals,
    worktrees: allWorktrees,
    host: path => helperSessionHost(helperHosts, path),
    settings: readSettings,
    hookPaths,
    env: () => {
        // launchd starts the helper with ELECTRON_RUN_AS_NODE. An agent must not get it: an Electron app in its shell would run as Node.
        const { ELECTRON_RUN_AS_NODE: _node, ...env } = process.env;
        return { ...env, ...shellIntegrationEnv(env, { hookSettingsPath: hookPaths.claude, geminiHookSettingsPath: hookPaths.gemini }) };
    },
    worktreesRoot: worktreesRoot(),
    home: homedir(),
    username: userInfo().username,
    saveTaskLink: (path, link) =>
        new JsonStore<Record<string, TaskLink>>(join(userData, 'task-links.json'), () => ({})).update(all => ({ ...all, [path]: link })).then(() => undefined),
    screenText,
    log: message => log(`[agents] ${message}`)
});

/** Shows a macOS notification when Settings › Notifications allows the "Automations" event. */
function notify(title: string, body: string): void {
    void readSettings().then(settings => {
        const { enabled, events } = settings.notifications;
        if (!enabled || !events.automation.enabled) return;
        const script = `display notification ${JSON.stringify(body)} with title "ShipWarden" subtitle ${JSON.stringify(title)}`;
        execFile('/usr/bin/osascript', ['-e', script], error => {
            if (error) log(`The notification did not show: ${error.message}`);
        });
    });
}

/**
 * Sends push notifications through the push relay (Settings › Mobile): "Agent needs input" while the helper runs the
 * phone server, and the approvals while the helper runs the automations.
 */
const push = new PushSender({
    settings: async () => (await readSettings()).remote,
    devices: () => new RemoteDevices(join(userData, 'remote-devices.json')),
    ready: networkReady,
    log: message => log(`[push] ${message}`)
});

/** The sessions, the output, and the input for the phone. They go to this Mac, or to the process that has the SSH hosts. */
const phoneSession = (id: string) => findSession(id, localSessions, () => hostSessions.list());
const phoneReplay = (id: string) => (hostSessions.has(id) ? hostSessions.replay(id) : terminals.replay(id));
const phoneWrite = (id: string, data: string) => (hostSessions.has(id) ? hostSessions.write(id, data) : terminals.write(id, data));

/** The prompts of the agents that the helper started for the phone. */
const phonePrompts = new PhonePrompts({
    session: phoneSession,
    checkInput: session => hostSessions.checkInput(session),
    screenText: session => screenOf(() => phoneReplay(session.id), terminalSizes.get(session.id) ?? session),
    write: phoneWrite,
    onChanged: () => remote.agentsChanged(),
    onFailed: (session, note) => {
        log(`[agents] ${session.title}: ${note}`);
        notify(session.title, note);
        const worktree = worktreeLabel(session.worktreePath);
        void push.send({ kind: 'needsInput', agentId: session.id, ...(worktree ? { worktree } : {}) }).catch(() => undefined);
    }
});

const automations = new HelperAutomations({
    userData,
    automationsFolder: join(homedir(), '.shipwarden', 'automations'),
    settings: readSettings,
    places: async () => {
        const repos = [...new Set((await readAllProjects()).projects.flatMap(project => project.repos))];
        return (await places.of(repos)).filter(place => !inReviewFolder(place.worktree.path));
    },
    agents: helperAgents,
    hosts: hostWaits({ hosts: () => helperHosts.links(), answers: id => helperHosts.answers(id) }),
    github: helperGitHub(github, readHostRepoRefs),
    http: request => sendHttpRequest(request, networkReady),
    notify,
    onPending: run => void push.send(approvalMessage(run)).catch(() => undefined),
    // The Slack connection runs in the process that holds the automation lock, so Slack gets each question one time only.
    onOwnedChanged: owned => void slack.setActive(owned),
    log: message => log(`[automations] ${message}`)
});

/** The pending runs come from the run file. The owner of the automation lock writes it, so each call reads it again. */
async function pendingRuns() {
    const text = await fs.readFile(join(userData, 'automation-runs.json'), 'utf8').catch(() => '{}');
    try {
        return pendingRemoteRuns(normalizeRunState(JSON.parse(text)));
    } catch {
        return [];
    }
}

/** Approves or skips a run for the phone: in the helper when it runs the automations, else in the open app. */
async function answerRun(id: string, approve: boolean): Promise<void> {
    try {
        if (await automations.answerRun(id, approve)) return;
    } catch (error) {
        throw new HttpError(409, error instanceof Error ? error.message : String(error));
    }
    if (!control.hasApp()) {
        throw new HttpError(503, 'Open ShipWarden on the Mac, or turn on "Run while ShipWarden is closed" in Automations, to answer this run.');
    }
    try {
        await control.appAnswerRun({ id, approve });
    } catch (error) {
        throw new HttpError(409, error instanceof Error ? error.message : String(error));
    }
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * The plan usage for the usage budget of a start from the phone. The helper has no timer for it. It loads only when the
 * phone opens the start screen or starts an agent, and Settings › Agents has a budget. The service waits between
 * two requests, the same as in the app.
 */
const usage = new UsageService(`ShipWarden/${version}`, () => undefined);

/** Starts agents for the phone while the app is closed: a new worktree and the agent, on this Mac or on an SSH host. */
const ownStarter = new RemoteStarter({
    settings: readSettings,
    projects: async () => (await readAllProjects()).projects,
    usage: async () => {
        await networkReady;
        return usage.refresh();
    },
    tasks: async () => ({ tasks: [], note: 'Open ShipWarden on the Mac to start an agent on a task.' }),
    start: async start => {
        if (start.task) throw new HttpError(503, 'Open ShipWarden on the Mac to start an agent on a task.');
        const branch = start.branch ?? start.promptBranch;
        if (!branch) throw new HttpError(400, 'The start has no branch.');
        let started: Awaited<ReturnType<HelperAgents['startInNewWorktree']>>;
        try {
            started = await helperAgents.startInNewWorktree(start.repoPath, branch, '', start.agentId, undefined, start.model);
        } catch (error) {
            throw new HttpError(409, errorMessage(error));
        }
        const { worktree, session } = started;
        // The phone shows the agent at once. The prompt goes in when the agent is ready and shows no question.
        if (start.prompt) void phonePrompts.send(session, start.prompt);
        return { worktreePath: worktree.path, sessionId: session.id };
    },
    sessions: phoneSessions,
    worktrees: repo => allWorktrees.list(repo),
    taskLinks: () => new JsonStore<Record<string, TaskLink>>(join(userData, 'task-links.json'), () => ({})).get(),
    hosts: () => helperHosts.links()
});

/** The HTTP status of an error of the app. The app sends the status of its `HttpError` as the error code. */
function appStatus(error: unknown): number | undefined {
    return error instanceof ResponseError && error.code >= 400 && error.code < 600 ? error.code : undefined;
}

/** The choices of the start screen: from the app while it is open (it has the tasks), else from the helper. */
async function startOptions() {
    if (control.hasApp()) {
        try {
            return await control.appStartOptions();
        } catch (error) {
            log(`The app did not send the start options: ${errorMessage(error)}`);
        }
    }
    return ownStarter.options();
}

/**
 * Starts an agent for the phone. While the app is open, the page starts it with the code of "Start in worktree". When
 * the app has no window (status 503), the helper starts it. After another error, the helper does not try again, because
 * the app possibly started the agent.
 */
async function startAgent(body: unknown) {
    if (!control.hasApp()) return ownStarter.start(body);
    try {
        return await control.appStartAgent(body);
    } catch (error) {
        const status = appStatus(error);
        if (status === 503) {
            const { repoPath } = (body ?? {}) as { repoPath?: unknown };
            if (typeof repoPath === 'string' && isRemoteWorkspacePath(repoPath)) {
                throw new HttpError(
                    503,
                    'The open ShipWarden app has the connection to the SSH host, but it has no window. Open its window on the Mac, then try again.'
                );
            }
            return ownStarter.start(body);
        }
        throw new HttpError(status ?? 504, status ? errorMessage(error) : `ShipWarden on the Mac did not finish the start: ${errorMessage(error)}`);
    }
}

/**
 * The Slack connection (Settings › Slack) while the helper holds the automation lock. The app is closed then, so the
 * settings and the tokens do not change until the app takes the lock back.
 */
const slack = new SlackBridge({
    settings: readSettings,
    tokens: () => new SlackTokenStore(userData).get(),
    projects: readLocalProjects,
    sessions: () => (terminals.isConnected() ? localSessions() : Promise.resolve([])),
    write: (id, data) => terminals.write(id, data),
    start: request => startAgent(request),
    threadsFile: join(userData, 'slack-threads.json'),
    api: new SlackApi({ ready: networkReady }),
    log: message => log(`[slack] ${message}`)
});

/** The snapshot of the app, with the last known worktrees of the hosts that the app did not connect to yet. */
async function appSnapshot() {
    const snapshot = await ownSnapshot.merge(await control.appSnapshot());
    return {
        ...snapshot,
        agents: snapshot.agents.map(agent => {
            const message = phonePrompts.note(agent.id);
            return message ? { ...agent, message } : agent;
        })
    };
}

const remote: RemoteServer = new RemoteServer({
    devices: new RemoteDevices(join(userData, 'remote-devices.json')),
    identity: () => ensureTlsIdentity(userData),
    hosts: () => localHosts(localHostName),
    push,
    backend: {
        macName: () => computerName,
        version,
        // While the app is open, it makes the snapshot with the pull requests.
        snapshot: () =>
            control.hasApp()
                ? appSnapshot().catch(error => {
                      log(`The app did not send the snapshot: ${error instanceof Error ? error.message : String(error)}`);
                      return ownSnapshot.build();
                  })
                : ownSnapshot.build(),
        sessions: async () => (await phoneSessions()).map(session => phonePrompts.annotate({ ...session, ...terminalSizes.get(session.id) })),
        session: async id => {
            const session = await phoneSession(id);
            return session && { ...session, ...terminalSizes.get(id) };
        },
        replay: phoneReplay,
        write: (id, data) => {
            phonePrompts.inputSent(id);
            phoneWrite(id, data);
        },
        checkInput: async session => hostSessions.checkInput(session),
        approvePullRequest: async (worktreePath, number, headSha, body) => {
            if (!control.hasApp()) {
                throw new HttpError(503, 'Open ShipWarden on the Mac to approve a pull request.');
            }
            await control.appApprove({ worktreePath, number, headSha, body });
        },
        pendingRuns,
        answerRun,
        startOptions,
        startAgent,
        onStatusChanged: () => control.statusChanged()
    }
});

const control = new HelperServer({
    socketPath: helperSocketPath(userData),
    buildId: hostBuildId(__filename),
    remote,
    onResize: (id, cols, rows) => {
        terminalSizes.set(id, { cols, rows });
        remote.terminalResized(id, cols, rows);
    },
    onAppConnected: connected => {
        helperHosts.setAppConnected(connected);
        remote.agentsChanged();
    }
});

async function stop(code: number): Promise<never> {
    shellAgents.stop();
    await automations.stop().catch(() => undefined);
    await slack.stop().catch(() => undefined);
    control.stop();
    // The SSH links close. The ControlMasters and the runtimes on the hosts continue to run.
    helperHosts.dispose();
    await remote.stop().catch(() => undefined);
    // The PTY host and its sessions continue to run.
    terminals.dispose();
    process.exit(code);
}

// launchd sends SIGTERM when the user turns the setting off and at logout.
process.on('SIGTERM', () => void stop(0));
process.on('SIGINT', () => void stop(0));
process.on('SIGPIPE', () => undefined);
process.on('uncaughtException', error => log(`Uncaught error: ${error.stack ?? error.message}`));

async function main(): Promise<void> {
    // launchd gives a minimal PATH. git and the agents are often in folders of the login shell PATH.
    await loadLoginShellPath();
    await control.start();
    log(`Listening on ${helperSocketPath(userData)} (pid ${process.pid}, version ${version}).`);
    shellAgents.start();
    const settings = await readSettings();
    await certificates
        .apply(settings.network, loginShellCaFile())
        .catch(error => log(`The trusted certificates were not applied: ${error instanceof Error ? error.message : String(error)}`));
    networkStarted();
    // After the login shell loads: ssh needs its SSH agent.
    helperHosts.start();
    automations.start();
    await remote.apply(settings.remote);
    const status = await remote.status();
    log(status.running ? `The phone server listens on port ${status.port}.` : `The phone server does not listen.${status.error ? ` ${status.error}` : ''}`);
}

main().catch(error => {
    log(`The helper did not start: ${error instanceof Error ? error.message : String(error)}`);
    // launchd starts the helper again after the throttle interval.
    process.exit(1);
});
