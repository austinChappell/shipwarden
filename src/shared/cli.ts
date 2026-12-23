/**
 * The `shipwarden` command. It sends one request to the running app through a local socket, and prints the answer.
 * The functions of this module use no Electron API. The app, the CLI, and the tests use them.
 */

import type { AgentDialog } from './agent-dialog';
import type { DiffSide, RepoRef } from './github';
import type { ItemChatSnapshot, ItemChatSubject } from './item-chat';
import type { ReviewStrictness } from './review-strictness';
import type { SwarmStep } from './review-swarm';
import { findOp } from './ops';
import type { PlanEdit } from './plan-edits';
import type { Plan, PromptRepo } from './plans';
import type { KnownRemote } from './projects';
import type { GroupPullRequest, PrGroup } from './pr-groups';
import type { RemoteTaskChoice } from './remote';
import type { RepoScript } from './settings';

/**
 * The version of the protocol between the CLI and the app.
 * Change it when a change breaks old CLI scripts or old apps.
 */
export const CLI_PROTOCOL = 1;

/** The name of the command in a shell, and of the link that Settings › Agents adds. */
export const CLI_NAME = 'shipwarden';

/**
 * The variable of a session on an SSH host with the app ID of the host entry that started the session. The CLI sends it
 * as `app`, so the relay of the host sends the request to that entry. A local CLI request has no `app`.
 */
export const CLI_APP_ID_ENV = 'SHIPWARDEN_APP_ID';

/** The short name of the command that a new installation adds next to `shipwarden`. */
export const DEFAULT_CLI_ALIAS = 'sw';

/** The second name of the command (Settings › Agents). When it is on, the link of the alias goes to the same launcher. */
export interface CliAliasSettings {
    enabled: boolean;
    /** The name of the alias, for example "sw". */
    name: string;
}

export const DEFAULT_CLI_ALIAS_SETTINGS: CliAliasSettings = { enabled: true, name: DEFAULT_CLI_ALIAS };

/** True when the name is a valid alias: 1 to 32 letters, digits, ".", "_", or "-", and not "shipwarden". */
export function isValidCliAlias(name: string): boolean {
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(name) && name !== CLI_NAME;
}

/** Converts a stored value to valid alias settings. A wrong value gets the default. */
export function normalizeCliAlias(raw: unknown): CliAliasSettings {
    const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    return { enabled: value.enabled !== false, name: isValidCliAlias(name) ? name : DEFAULT_CLI_ALIAS };
}

/** The name of the file that tells the CLI the socket path and the token. The file has mode 0600. */
export const CLI_CONFIG_NAME = 'cli.json';

/** An environment variable with the path of another config file, for example for a second app data folder. */
export const CLI_CONFIG_ENV = 'SHIPWARDEN_CLI_CONFIG';

/**
 * A command of the CLI is the name of an operation (see `src/shared/ops.ts`), for example "plan.step.add". The first
 * CLI version sent the same names, so its scripts continue to work.
 */
export type CliCommand = string;

export function isCliCommand(value: unknown): value is CliCommand {
    return typeof value === 'string' && findOp(value) !== undefined;
}

/** The values of a request: the input of the operation. A "json" value can be any JSON value. */
export type CliArgs = Record<string, unknown>;

/** One request of the CLI. The CLI writes it as one line of JSON, and then waits for one answer line. */
export interface CliRequest {
    protocol: number;
    token: string;
    command: CliCommand;
    args: CliArgs;
    /** The working folder of the CLI. It selects the worktree when the request has no "worktree" value. */
    cwd: string;
}

/** The error codes of an answer. The CLI uses them for its exit code. */
export type CliErrorCode = 'unauthorized' | 'badRequest' | 'notFound' | 'denied' | 'timeout' | 'failed' | 'noWindow';

/** The answer to a request. `message` is the text for a person. The other values are for `--json`. */
export type CliResponse = { ok: true; result: CliResult } | { ok: false; error: { code: CliErrorCode; message: string } };

export interface CliResult {
    message?: string;
    [key: string]: unknown;
}

/** The content of the config file. The app writes it at each start. */
export interface CliConfig {
    protocol: number;
    socket: string;
    token: string;
    /** The PID of the app that wrote the file. It helps a person who reads the file. */
    pid: number;
    version: string;
}

/** Returns a valid config, or undefined for a wrong value. */
export function parseCliConfig(value: unknown): CliConfig | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const config = value as Partial<CliConfig>;
    if (typeof config.socket !== 'string' || !config.socket || typeof config.token !== 'string' || !config.token) return undefined;
    return {
        protocol: typeof config.protocol === 'number' ? config.protocol : 0,
        socket: config.socket,
        token: config.token,
        pid: typeof config.pid === 'number' ? config.pid : 0,
        version: typeof config.version === 'string' ? config.version : ''
    };
}

/** The exit code of the CLI for an error code. 2 is a usage error, 3 is a timeout, and 4 is a missing app. */
export function exitCodeOf(code: CliErrorCode): number {
    switch (code) {
        case 'badRequest':
            return 2;
        case 'timeout':
            return 3;
        case 'noWindow':
            return 4;
        default:
            return 1;
    }
}

/**
 * A request from the main process to the page. The page owns the agent tabs, the worktree list, and the automation
 * engine, so these commands run in the page. The main process checks the values and the approval first.
 * The phone app uses the same bridge for its start screen (`phone.tasks`) and its starts (`phone.start`).
 */
export type CliPageRequest =
    | {
          action: 'worktree.create';
          repoPath: string;
          branch: string;
          baseRef?: string;
          agentId?: string;
          prompt?: string;
          /**
           * The task of the new worktree. The worktree links to it. `status` is the name of the status for the task.
           * Null keeps the status. Without it, the task gets the start status of its connection.
           */
          task?: { connectionId: string; pluginId: string; id: string; status?: string | null };
      }
    /**
     * Adds the repository of a folder to a project. `folder` is a local path or a `sw-ssh://` URI. `known` is the
     * repository on the code host of a folder on an SSH host that the approval showed. The add saves exactly this value.
     */
    | { action: 'project.repo.add'; projectId: string; folder: string; known?: KnownRemote }
    /** Adds a script to a repository, or changes the script with the same ID. */
    | { action: 'script.save'; repoPath: string; script: RepoScript }
    | { action: 'worktree.remove'; repoPath: string; worktreePath: string; deleteBranch: boolean }
    /** Links the worktree to the task, as "Link to Task…" of the worktree menu. The task loses its link to another worktree. */
    | { action: 'worktree.task.link'; worktreePath: string; task: { connectionId: string; pluginId: string; id: string } }
    /** Removes the task link of the worktree, as "Unlink Task" of the worktree menu. */
    | { action: 'worktree.task.unlink'; worktreePath: string }
    /** An operation moved or renamed a file or a folder. The open tabs and the documents go to the new path. The paths are relative. */
    | { action: 'file.moved'; worktreePath: string; from: string; to: string }
    /** An operation deleted files or folders. Their tabs close. A file with unsaved changes asks the user first. */
    | { action: 'file.deleted'; worktreePath: string; paths: string[] }
    | { action: 'agent.start'; repoPath: string; worktreePath: string; agentId?: string; prompt?: string }
    | { action: 'agent.send'; repoPath: string; worktreePath: string; prompt: string; sessionId?: string }
    | { action: 'automation.run'; automationId: string; repoPath?: string; worktreePath?: string }
    | {
          action: 'phone.start';
          repoPath: string;
          agentId: string;
          model?: string;
          /** The branch from the phone. Without it, a task start uses the branch template. */
          branch?: string;
          /** The branch of a prompt start without a branch from the phone. */
          promptBranch?: string;
          task?: { connectionId: string; id: string };
          prompt?: string;
      }
    | { action: 'phone.tasks' }
    /** A worker of the MCP tool start_worker: a new worktree and a new agent. The prompt goes in after the start. */
    | { action: 'worker.start'; repoPath: string; branch: string; baseRef?: string; agentId: string; model?: string; prompt: string }
    /** Stops the agents of the sessions and closes their tabs. */
    | { action: 'agent.stop'; sessionIds: string[] }
    /** Reads the dialog that the agent shows now. The result has `dialog`, or no dialog. */
    | { action: 'agent.dialog'; sessionId: string }
    /** Selects the choice `choice` in the dialog of the agent. `label` is the label that the main process checked. */
    | { action: 'agent.answer'; sessionId: string; choice: number; label: string }
    /** Saves a new plan. The main process made it valid. */
    | { action: 'plan.create'; plan: Plan }
    /** Changes a plan in the queue of plan saves of the page. */
    | { action: 'plan.edit'; planId: string; edit: PlanEdit }
    | { action: 'plan.remove'; planId: string }
    /** Links a pull request to a step, or adds it as a new done step. `repos` are the repositories of the project of the plan. */
    | { action: 'plan.step.pr.link'; planId: string; stepId: string; link: string; repos: string[] }
    | { action: 'plan.pr.add'; planId: string; link: string; repos: string[] }
    /** Creates a plan for pull requests that exist. Each one becomes a done step. `repos` are the repositories of the project. */
    | { action: 'plan.create.prs'; projectId: string; title: string; links: string[]; repos: string[] }
    | { action: 'plan.run' | 'plan.pause' | 'plan.resume'; planId: string }
    | { action: 'plan.step'; planId: string; stepId: string; command: 'continue' | 'done' | 'skip' }
    /** Sends comments of the last review of a PR group to the agents. Without `commentIds`, the comments that are not sent. */
    | { action: 'group.review.send'; groupId: string; commentIds?: string[]; push: boolean; prompt?: string }
    /** Sends one prompt to the agents of pull requests of a PR group, by `prKey`. */
    | { action: 'group.prompt'; groupId: string; keys: string[]; prompt: string; push: boolean }
    | { action: 'group.review.clear'; groupId: string }
    /** Changes the text of a comment of the last review of a PR group. Without `body`, removes the comment. */
    | { action: 'group.review.comment'; groupId: string; commentId: string; body?: string }
    /** Saves a new PR group. The main process made it valid. */
    | { action: 'group.create'; group: PrGroup }
    /** Makes the PR group of a plan, or gives its group the pull requests that it does not have. */
    | { action: 'group.create.plan'; planId: string }
    /** Changes the name or the note of a PR group. A missing value does not change. */
    | { action: 'group.update'; groupId: string; name?: string; note?: string }
    | { action: 'group.remove'; groupId: string }
    | { action: 'group.pr.add'; groupId: string; pullRequest: GroupPullRequest }
    /** Moves a pull request of a PR group, by `prKey`. `to` is the new 0-based position. The plan of the group gets the same order. */
    | { action: 'group.pr.move'; groupId: string; key: string; to: number }
    /** Removes a pull request from a PR group, by `prKey`. The step of the pull request goes from the plan of the group too. */
    | { action: 'group.pr.remove'; groupId: string; key: string }
    /** Starts an agent review of a pull request. A missing value uses the settings. The main process checked the reviewers. */
    | { action: 'review.run'; repo: RepoRef; number: number; strictness?: ReviewStrictness; reviewers?: string[]; rounds?: number }
    /** Reads the agent review of a pull request. */
    | { action: 'review.get'; repo: RepoRef; number: number }
    /** Approves a pull request when its running agent review has no comments. `cancel` stops that. `headRefOid` is the commit that the caller saw. */
    | { action: 'review.approve'; repo: RepoRef; number: number; headRefOid: string; cancel?: boolean }
    /** Starts an agent review of a PR group. A missing value uses the settings. The main process checked the reviewers. */
    | { action: 'group.review.run'; groupId: string; strictness?: ReviewStrictness; reviewers?: string[]; rounds?: number }
    /** Reads the state of the review of a PR group that runs in the page. */
    | { action: 'group.review.state'; groupId: string }
    /** Sends a message to the agent in the chat of a plan or a PR group. `repos` are the repositories of the project of the plan. */
    | { action: 'chat.send'; subject: ItemChatSubject; message: string; repos: PromptRepo[] }
    /** Reads, clears, or stops the chat of a plan or a PR group. */
    | { action: 'chat.get' | 'chat.clear' | 'chat.stop'; subject: ItemChatSubject }
    /** Applies the proposal of a message in the chat of a plan. */
    | { action: 'chat.apply'; subject: ItemChatSubject; messageId: string };

/** The agent review of a pull request in the page, for `review.run` and `review.get`. */
export interface AgentReviewSnapshot {
    /** "none": the pull request has no agent review in the page. */
    status: 'none' | 'running' | 'done' | 'error';
    /** The progress of a running review, for example "2 of 4 reviewers are done". */
    progress?: string;
    /** All steps of a running review: the reviewers, then the check rounds. */
    steps?: SwarmStep[];
    /** The names of the agents of a done review. */
    agent?: string;
    error?: string;
    /** The number of specialist reviewers. 0 or missing: one general review. */
    reviewers?: number;
    /** The number of check rounds that finished. */
    rounds?: number;
    /** The runs that failed. */
    failed?: string[];
    /** The text that the review added to the review summary of the user. */
    summary?: string;
    /** The pending comments of the review. `accepted` is true when the user accepted the comment. */
    comments: { path: string; line: number; side: DiffSide; reviewer?: string; body: string; accepted: boolean }[];
    /** The approval that waits for the review (`review.approve`), or its result. "held": ShipWarden did not approve, for `reason`. */
    autoApprove?: { status: 'waiting' | 'sending' | 'approved' } | { status: 'held'; reason: string };
}

/** The answer of the page. */
export interface CliPageResult {
    message: string;
    /** The worktree that the command made or used. */
    worktreePath?: string;
    branch?: string;
    /** The agent session that got the prompt or started. */
    sessionId?: string;
    agent?: string;
    /** The tasks for the start screen of the phone (`phone.tasks`). */
    tasks?: RemoteTaskChoice[];
    /** Why `tasks` is empty, for example "Connect a task manager in Settings › Task managers." */
    tasksNote?: string;
    /** The plan after a plan action. */
    plan?: Plan;
    /** The PR group after a change of the group. */
    group?: PrGroup;
    /** The IDs of the review comments that an agent got (`group.review.send`). */
    sent?: string[];
    /** The result for each pull request (`group.review.send`, `group.prompt`). Without `error`, the agent got the request. */
    results?: { key: string; error?: string }[];
    /** The dialog of an agent (`agent.dialog`). */
    dialog?: AgentDialog;
    /** The agent review of a pull request (`review.run`, `review.get`). */
    agentReview?: AgentReviewSnapshot;
    /** The state of the review of a PR group in the page (`group.review.run`, `group.review.state`). */
    groupRun?: { status: 'idle' | 'running' | 'error'; progress?: string; error?: string };
    /** The chat of a plan or a PR group (the `chat` actions). */
    chat?: ItemChatSnapshot;
}

/** The state of the `shipwarden` link for Settings › Agents. */
export interface CliInstallState {
    /** The path of the link, when it exists and goes to the launcher of this app. */
    installed?: string;
    /** The path of the alias link, when it exists next to the `shipwarden` link and goes to the launcher of this app. */
    alias?: string;
    /** The path of a file with the name of the alias that is not a link of ShipWarden. ShipWarden does not replace it. */
    aliasConflict?: string;
    /** The launcher script in the app. */
    launcher: string;
    /** True when the folder of the link is in the PATH of the login shell. */
    inPath: boolean;
}
