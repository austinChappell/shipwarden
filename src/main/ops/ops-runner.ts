import { basename } from 'path';
import type { Automation, AutomationList } from '@shared/automations';
import type { Factory } from '@shared/factories';
import type { StatsEvent } from '@shared/stats';
import type { ReviewSwarmSettings } from '@shared/review-swarm';
import type { TaskPullRequest, TaskPullRequestState } from '@shared/task-pull-requests';
import type { CliPageRequest, CliPageResult, CliResult } from '@shared/cli';
import type {
    BranchStatus,
    CheckRun,
    MergeMethod,
    PullRequest,
    PullRequestChange,
    PullRequestSummary,
    PullRequestFilter,
    RepoRef,
    RepoTarget,
    ReviewEvent
} from '@shared/github';
import type { AgentPullRequestChange } from '@shared/mcp';
import { checkOpInput, findOp, opApproval, type OpSpec } from '@shared/ops';
import type { PullRequestStack, StackPullRequest } from '@shared/pr-stack';
import type { MergeQueue } from '@shared/merge-queue';
import type { Plan } from '@shared/plans';
import type { PrGroup } from '@shared/pr-groups';
import type { HostCloneTarget, Project } from '@shared/projects';
import type { AgentDefinition, RepoScript } from '@shared/settings';
import type { ConnectionInfo, Task, TaskSource, TaskLink } from '@shared/tasks';
import type { TerminalSession } from '@shared/terminal';
import { appToolsOffText, HOST_CONNECTION_STATE_LABELS, type HostConnectionState } from '@shared/hosts';
import { outsideCallerHost, remoteHostOf } from '@shared/workspace-path';
import type { DraftSources } from '../automations/automation-drafter';
import { CliError, type CliRelayHost } from '../cli/cli-server';
import { hostPaths } from './host-paths';
import type { ApprovalRequest } from '../mcp/approvals';
import type { HostChanges, HostFiles } from '../hosts/workspace-host';
import { findWorktree, type McpWorktree } from '../mcp/tools';

/** Who runs an operation, and from where. */
export interface OpContext {
    source: 'cli' | 'agent';
    /** The working folder of the CLI. It selects the current worktree. */
    cwd?: string;
    /** The worktree of the agent that calls the MCP tool. It is the current worktree, and the key of the approvals. */
    caller?: string;
    /** The terminal session of the agent that calls the MCP tool. */
    sessionId?: string;
    /**
     * The SSH host that relayed the request of its `shipwarden` command. It is undefined for the local CLI and for the MCP
     * server.
     */
    host?: CliRelayHost;
    signal: AbortSignal;
}

/** The pull request calls of the operations. They go to the review provider of the target. */
export interface OpsPullRequests {
    branchStatus(worktree: string): Promise<BranchStatus | null>;
    /** The repository on the code host of a local repository folder. */
    repoOf(root: string): Promise<RepoRef | null>;
    list(repo: RepoRef, filter: PullRequestFilter, query?: string): Promise<PullRequestSummary[]>;
    get(target: RepoTarget, number: number): Promise<PullRequest>;
    checks(target: RepoTarget, sha: string): Promise<CheckRun[]>;
    /** The stack of a pull request, the bottom first. Null when the host has no stacks. */
    stack(target: RepoTarget, current: StackPullRequest): Promise<PullRequestStack | null>;
    /** The merge queue of a base branch, the next to merge first. Null when the branch or the host has no merge queue. */
    mergeQueue(target: RepoTarget, branch: string): Promise<MergeQueue | null>;
    review(target: RepoTarget, number: number, headSha: string, event: ReviewEvent, body: string): Promise<void>;
    merge(target: RepoTarget, number: number, headSha: string, method: MergeMethod): Promise<void>;
    change(target: RepoTarget, number: number, change: PullRequestChange): Promise<void>;
    reply(target: RepoTarget, number: number, commentId: number, body: string): Promise<void>;
    /** Tells the page about a change, so it can patch its cached copies. */
    changed(change: AgentPullRequestChange): void;
}

/** The task manager calls of the operations. */
export interface OpsTasks {
    connections(): Promise<ConnectionInfo[]>;
    source(connectionId: string): Promise<TaskSource>;
    request<T>(connectionId: string, method: string, params: unknown): Promise<T>;
    links(): Promise<Record<string, TaskLink>>;
    /** The links between tasks and pull requests. */
    pullRequestLinks(): Promise<TaskPullRequestState>;
    /** Adds links between tasks and pull requests. The page gets the change. Returns all links. */
    linkPullRequests(added: TaskPullRequest[]): Promise<TaskPullRequestState>;
    /** Removes a link by its key. The page gets the change. Returns all links. */
    unlinkPullRequest(key: string): Promise<TaskPullRequestState>;
    /** The events of the agent stats log. They give the pull requests of the work before the links existed. */
    statsEvents(): Promise<StatsEvent[]>;
    selectedConnection(): Promise<string | undefined>;
    selectedCollection(connectionId: string): Promise<string | undefined>;
    /** Tells the page that a task changed, so it can patch its cached copies. */
    changed(connectionId: string, taskId: string, patch: Partial<Task>): void;
}

/** One SSH host of Settings › Hosts. */
export interface OpsHost {
    /** The ID in `sw-ssh://<id>/<path>`. */
    id: string;
    name: string;
    alias: string;
    state: HostConnectionState;
    /** The agents that the last preflight check found on the host. It is undefined when the app has no check result. */
    agents?: readonly string[];
    /** True when the host can use the operations of the app (`HostSettings.appTools`). */
    appTools: boolean;
}

/** The file methods that the operations use. */
const OPS_FILE_METHODS = [
    'listDirectory',
    'listFiles',
    'searchContents',
    'info',
    'readFile',
    'writeFile',
    'saveFile',
    'checkCreate',
    'checkMove',
    'createFile',
    'createFolder',
    'move',
    'delete'
] as const satisfies readonly (keyof HostFiles)[];

type OpsFileMethod = (typeof OPS_FILE_METHODS)[number];

/** The files of one worktree. The methods are the methods of the file explorer and the editor, without the root. */
export type OpsFiles = {
    [K in OpsFileMethod]: HostFiles[K] extends (root: string, ...args: infer A) => infer R ? (...args: A) => R : never;
};

/** Returns the files of a root of a host. The operations and the window then run the same code. */
export function filesOfRoot(files: Pick<HostFiles, OpsFileMethod>, root: string): OpsFiles {
    return Object.fromEntries(
        OPS_FILE_METHODS.map(name => [name, (...args: unknown[]) => (files[name] as (...params: unknown[]) => unknown)(root, ...args)])
    ) as unknown as OpsFiles;
}

/** The git methods that the conflict operations use. */
const OPS_CHANGES_METHODS = ['status', 'stage', 'conflictContents', 'takeConflictSide', 'resetConflict'] as const satisfies readonly (keyof HostChanges)[];

type OpsChangesMethod = (typeof OPS_CHANGES_METHODS)[number];

/** The git changes of one worktree. The methods are the methods of the Changes tab, without the worktree. */
export type OpsChanges = {
    [K in OpsChangesMethod]: HostChanges[K] extends (worktree: string, ...args: infer A) => infer R ? (...args: A) => R : never;
};

/** Returns the git changes of a worktree of a host. The operations and the window then run the same code. */
export function changesOfRoot(changes: Pick<HostChanges, OpsChangesMethod>, root: string): OpsChanges {
    return Object.fromEntries(
        OPS_CHANGES_METHODS.map(name => [name, (...args: unknown[]) => (changes[name] as (...params: unknown[]) => unknown)(root, ...args)])
    ) as unknown as OpsChanges;
}

/** The parts of the app that the operations use. The tests give fakes. */
export interface OpsService {
    version: string;
    pid: number;
    home: string;
    /** True when Settings › Agents gives agents the MCP tools. */
    mcpServer(): Promise<boolean>;
    /**
     * The reviewers and the check rounds of an agent review of pull requests in the repositories: the global settings
     * with the defaults of the repositories. Without repositories, the global settings.
     */
    reviewSwarm(repos?: readonly RepoRef[]): Promise<ReviewSwarmSettings>;
    /** All worktrees of the projects, with their tasks, pull requests, and agents. */
    worktrees(): Promise<McpWorktree[]>;
    projects(): Promise<Project[]>;
    /**
     * The repository on the code host of a project repository on an SSH host, as ShipWarden saved it when the user added
     * the repository. It is undefined when ShipWarden has no saved value.
     */
    hostRepoRef(repo: string): Promise<RepoRef | undefined>;
    /**
     * Finds the repository of a folder on an SSH host: its main worktree, the repository on the code host of its "origin"
     * remote (read without the cache, null when no code host knows it), and the saved repository (`hostRepoRef`).
     */
    hostRepoOf(folder: string): Promise<{ root: string; repo: RepoRef | null; saved?: RepoRef }>;
    /** The SSH hosts of Settings › Hosts, with the states of their connections. */
    hosts(): Promise<OpsHost[]>;
    /** The code folder of Settings › Worktrees. It is undefined when it is not set. */
    codeFolder(): Promise<string | undefined>;
    /** A clone of the repository on this Mac that a project has, or undefined. */
    localClone(repo: RepoRef): Promise<string | undefined>;
    /**
     * Clones a repository for a project, as the "Clone" dialog. With `host`, git clone runs on the SSH host. Returns the
     * folder of the clone: a local path or a `sw-ssh://` URI. It does not add the clone to a project.
     */
    cloneRepo(repo: RepoRef, host?: HostCloneTarget): Promise<string>;
    /**
     * The agent that a new session in the repository starts: the agent with the ID, else the agent of the repository.
     * It is undefined when no agent has the ID.
     */
    agentFor(repo: string, agentId?: string): Promise<AgentDefinition | undefined>;
    /**
     * The files of a worktree: a local path or a `sw-ssh://` path. The host of the worktree runs the file service. The
     * service must be `confined`, so a symbolic link in the worktree cannot give a file outside the worktree.
     */
    files(worktree: string): OpsFiles;
    /** The git changes of a worktree: a local path or a `sw-ssh://` path. The host of the worktree runs git. */
    changes(worktree: string): OpsChanges;
    /** The saved scripts of a repository folder. */
    scripts(repo: string): Promise<RepoScript[]>;
    /** Asks the user, as for the MCP write tools. Rejects when the user denies. */
    approve(request: ApprovalRequest, signal: AbortSignal): Promise<void>;
    sessions(): Promise<TerminalSession[]>;
    plans(): Promise<Plan[]>;
    /** The PR groups in the group file. */
    groups(): Promise<PrGroup[]>;
    automations: {
        list(): Promise<AutomationList>;
        save(value: unknown, previousId?: string): Promise<Automation>;
        remove(id: string): Promise<void>;
        exportText(id: string): Promise<string>;
        /** Writes the full list of factories. Throws an `AutomationError` when a repository is in two factories. */
        saveFactories(value: unknown): Promise<Factory[]>;
    };
    /** The sources of the agent that writes an automation from a description. */
    automationDrafter: DraftSources;
    pullRequests: OpsPullRequests;
    tasks: OpsTasks;
    /** Sends a request to the page. Rejects when no window is open. */
    page(request: CliPageRequest, signal: AbortSignal): Promise<CliPageResult>;
    now?(): number;
    /** Waits `ms` milliseconds. The tests give a fake that does not wait. */
    sleep?(ms: number, signal: AbortSignal): Promise<void>;
}

/** Returns the worktree that contains the folder. A nested worktree wins over its parent. */
export function worktreeAt(list: readonly McpWorktree[], folder: string): McpWorktree | undefined {
    const path = folder.replace(/\/+$/, '');
    return list.filter(item => path === item.path || path.startsWith(`${item.path}/`)).sort((a, b) => b.path.length - a.path.length)[0];
}

/** Finds a repository by its path or its folder name. */
export function findRepo(repos: readonly string[], wanted: string): string | undefined {
    const text = wanted.trim().replace(/\/+$/, '');
    const unique = [...new Set(repos)];
    return unique.find(repo => repo === text) ?? unique.find(repo => basename(repo) === text);
}

/**
 * Finds a repository by its path or its folder name, as `findRepo`. A folder name can be on this Mac and on SSH hosts at
 * the same time, so a name that two repositories have gives an error with their full paths. `place` tells where the
 * repositories are, for the error.
 * @throws A `CliError` when the folder name is not unique.
 */
export function findUniqueRepo(repos: readonly string[], wanted: string, place = 'the projects'): string | undefined {
    const found = findRepo(repos, wanted);
    const name = wanted.trim().replace(/\/+$/, '');
    if (!found || found === name) return found;
    const sameName = [...new Set(repos)].filter(repo => basename(repo) === name);
    if (sameName.length === 1) return found;
    throw new CliError('badRequest', `${sameName.length} repositories of ${place} have the name "${name}". Give the full path of one: ${sameName.join(', ')}.`);
}

/**
 * One call of an operation: its spec, its checked input, and the helpers that the handlers share. The helpers select
 * the worktree, ask for the approval, and send requests to the page.
 */
export class OpCall {
    private worktreeList: Promise<McpWorktree[]> | undefined;

    constructor(
        readonly spec: OpSpec,
        readonly input: Record<string, unknown>,
        readonly context: OpContext,
        readonly service: OpsService
    ) {}

    get signal(): AbortSignal {
        return this.context.signal;
    }

    /** The ID of the SSH host that sent the request (`requestHostOf`), or undefined for a request of the Mac. */
    get requestHost(): string | undefined {
        return requestHostOf(this.context);
    }

    /** The name of the operation in the text of an error: the CLI command or the MCP tool. */
    get command(): string {
        return this.context.source === 'cli' ? `shipwarden ${this.spec.name.split('.').join(' ')}` : this.spec.name.replace(/\./g, '_');
    }

    text(name: string): string | undefined {
        const value = this.input[name];
        return typeof value === 'string' && value.trim() ? value : undefined;
    }

    number(name: string): number | undefined {
        const value = this.input[name];
        return typeof value === 'number' ? value : undefined;
    }

    flag(name: string): boolean | undefined {
        const value = this.input[name];
        return typeof value === 'boolean' ? value : undefined;
    }

    now(): number {
        return (this.service.now ?? Date.now)();
    }

    worktrees(): Promise<McpWorktree[]> {
        this.worktreeList ??= this.service.worktrees();
        return this.worktreeList;
    }

    /** The current worktree: the worktree of the agent, or the worktree of the working folder of the CLI. */
    async here(): Promise<McpWorktree | undefined> {
        const list = await this.worktrees();
        if (this.context.caller) return list.find(item => item.path === this.context.caller) ?? worktreeAt(list, this.context.caller);
        return this.context.cwd ? worktreeAt(list, this.context.cwd) : undefined;
    }

    /** The worktree of the "worktree" value, else the current worktree. */
    async target(): Promise<McpWorktree> {
        const list = await this.worktrees();
        const wanted = this.text('worktree');
        if (wanted) {
            const found = findWorktree(list, wanted);
            if (!found) {
                // The list has no worktrees of a host that is not connected. Give the state of the host, not "no worktree".
                await this.checkHost(wanted);
                throw new CliError(
                    'notFound',
                    `No worktree has the path, branch, or name "${wanted}". Use worktree.list or list_worktrees to get the worktrees.`
                );
            }
            return found;
        }
        const here = await this.here();
        if (!here) {
            // An agent in a worktree on a host that is not connected gets the state of the host.
            const from = this.context.caller ?? this.context.cwd;
            if (from) await this.checkHost(from);
            throw new CliError(
                'badRequest',
                `The folder ${this.context.cwd ?? this.context.caller ?? ''} is not in a worktree of ShipWarden. Give the worktree.`
            );
        }
        return here;
    }

    /**
     * Fails when the path is on an SSH host that is missing or not connected. A local path passes. The error gives the
     * state of the host.
     */
    async checkHost(path: string): Promise<void> {
        const hostId = remoteHostOf(path);
        if (!hostId) return;
        const host = (await this.service.hosts()).find(item => item.id === hostId);
        if (!host) throw new CliError('notFound', `ShipWarden has no SSH host with the ID "${hostId}". Add the host in Settings › Hosts.`);
        if (host.state !== 'connected') {
            throw new CliError(
                'badRequest',
                `The host "${host.name}" is ${HOST_CONNECTION_STATE_LABELS[host.state].toLowerCase()}. Try again when it is connected.`
            );
        }
    }

    /** All repository folders of the projects. */
    async repos(): Promise<string[]> {
        const projects = await this.service.projects();
        const fromWorktrees = (await this.worktrees()).map(item => item.repo);
        return [...new Set([...projects.flatMap(project => project.repos), ...fromWorktrees])];
    }

    /**
     * Asks the user to approve the operation. A "read" operation needs no approval. The key of a "write" approval is
     * the worktree of the agent, else `key`, else the current worktree, else the home folder. `once` asks for the
     * approval of this call only, as for a "confirm" operation. Use it for a call of a "write" operation that is
     * difficult to undo.
     *
     * When the agent is in a worktree on an SSH host, and `key` is missing or not on the same host, the call asks at each
     * call.
     *
     * The `shipwarden` command of an SSH host must not use an approval of the Mac. So a relayed request asks at each
     * call when the handler gives no `key`, or when `key` is not on the same host. The host selects the `cwd`, so the
     * current worktree does not show what the operation changes. A handler that acts only on one worktree gives that
     * worktree as `key`.
     */
    async approve(summary: string, key?: string, once = false): Promise<void> {
        if (this.spec.kind === 'read') return;
        const { caller, host } = this.context;
        const worktree = caller ?? key ?? (await this.here())?.path ?? this.service.home;
        // An agent on an SSH host must not use its approval for work outside the host, as the `shipwarden` command of
        // the host. So a call asks at each call when its key is outside the host of the agent, and when it has no key:
        // such an operation changes the data of the app on the Mac, for example an automation or a plan.
        const offHost =
            (caller !== undefined && remoteHostOf(caller) !== undefined && (key === undefined || outsideCallerHost(caller, key))) ||
            (host !== undefined && (key === undefined || remoteHostOf(key) !== host.id));
        try {
            await this.service.approve(
                {
                    worktree,
                    tool: opApproval(this.spec),
                    summary,
                    source: this.context.source,
                    ...(host ? { host: host.name } : {}),
                    ...(this.spec.kind === 'confirm' || once || offHost ? { once: true } : {})
                },
                this.signal
            );
        } catch (error) {
            throw new CliError('denied', error instanceof Error ? error.message : String(error));
        }
    }

    page(request: CliPageRequest): Promise<CliPageResult> {
        return this.service.page(request, this.signal);
    }
}

/**
 * Returns the ID of the SSH host that sent the request: the host of the `shipwarden` command, or the host of the worktree
 * of the agent. Returns undefined for a request of the Mac.
 */
export function requestHostOf(context: OpContext): string | undefined {
    return context.host?.id ?? (context.caller ? remoteHostOf(context.caller) : undefined);
}

/** The handler of an operation. It returns `message` for a person and the other values for a script or an agent. */
export type OpHandler = (call: OpCall) => Promise<CliResult>;

/** Runs the operations for the CLI and the MCP server. */
export class OpsRunner {
    constructor(
        private readonly service: OpsService,
        private readonly handlers: Readonly<Record<string, OpHandler>>
    ) {}

    /** Runs an operation. Throws a CliError for a wrong name, a wrong value, a denied approval, or a missing item. */
    async run(name: string, raw: Record<string, unknown>, context: OpContext): Promise<CliResult> {
        const spec = findOp(name);
        const handler = this.handlers[name];
        if (!spec || !handler) throw new CliError('badRequest', `The app does not know the operation "${name}".`);
        const checked = checkOpInput(spec, raw);
        if ('error' in checked) throw new CliError('badRequest', checked.error);
        // A request of the `shipwarden` command of a host, or of an agent on a host, gives paths on that host.
        const hostId = requestHostOf(context);
        if (hostId) await this.checkAppTools(hostId, context);
        const input = hostId
            ? hostPaths(
                  checked.input,
                  hostId,
                  spec.params.filter(param => param.path).map(param => param.name)
              )
            : checked.input;
        return handler(new OpCall(spec, input, context, this.service));
    }

    /**
     * Refuses a request of a host when Settings › Hosts does not permit the app tools for it (`HostSettings.appTools`).
     * The reads ask nothing, so the setting is the only limit on the data that a host can read.
     * @throws A `CliError` with the code "denied".
     */
    private async checkAppTools(hostId: string, context: OpContext): Promise<void> {
        const host = (await this.service.hosts()).find(item => item.id === hostId);
        if (host?.appTools) return;
        throw new CliError('denied', appToolsOffText(host?.name ?? context.host?.name ?? hostId));
    }
}
