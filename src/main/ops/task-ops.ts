import { ciStateOf, type CiState } from '@shared/agent-overview';
import { worktreeAgentState } from '@shared/agents';
import { latestChecks, summarizeChecks, type PullRequest, type RepoRef, type RepoTarget } from '@shared/github';
import { checkHostRepo } from './pr-ops';
import { parsePullRequestLink } from '@shared/pr-groups';
import { factoryLine, progressText, taskProgress, type LaneFacts } from '@shared/task-progress';
import { linkKey, missingLinks, pullRequestsOfTask, statsLinks, tasksOfPullRequest, type TaskPullRequestState } from '@shared/task-pull-requests';
import {
    linkMatchesTask,
    taskLinkOf,
    type ConnectionInfo,
    type Task,
    type TaskCollection,
    type TaskComment,
    type TaskSource,
    type TaskStatus
} from '@shared/tasks';
import { CliError } from '../cli/cli-server';
import { clip, MAX_COMMENTS, matchStatus, taskSummary, type McpWorktree } from '../mcp/tools';
import type { OpCall, OpHandler } from './ops-runner';

/** The most tasks that task.list returns. */
const MAX_LIST = 100;

/** The enabled connection of the "connection" value, else the selected connection, else the only enabled connection. */
export async function connectionOf(call: OpCall): Promise<ConnectionInfo> {
    const enabled = (await call.service.tasks.connections()).filter(connection => connection.enabled);
    if (enabled.length === 0) throw new CliError('notFound', 'No task manager is connected. Connect one in Settings › Task managers.');
    const names = enabled.map(connection => `"${connection.name}" (${connection.id})`).join(', ');
    const wanted = call.text('connection');
    if (wanted) {
        const lower = wanted.trim().toLowerCase();
        const found = enabled.find(connection => connection.id === wanted) ?? enabled.find(connection => connection.name.trim().toLowerCase() === lower);
        if (!found) throw new CliError('notFound', `No task manager connection has the ID or the name "${wanted}". The connections are: ${names}.`);
        return found;
    }
    const selected = await call.service.tasks.selectedConnection();
    const found = enabled.find(connection => connection.id === selected) ?? (enabled.length === 1 ? enabled[0] : undefined);
    if (!found) throw new CliError('badRequest', `Give the task manager connection. The connections are: ${names}.`);
    return found;
}

/** The task of the "task" value in its connection, else the task of the worktree. */
async function taskRefOf(call: OpCall): Promise<{ connectionId: string; taskId: string; source: TaskSource }> {
    const taskId = call.text('task');
    let connectionId: string;
    if (taskId) {
        connectionId = (await connectionOf(call)).id;
    } else {
        const worktree = await call.target();
        const link = (await call.service.tasks.links())[worktree.path];
        if (!link)
            throw new CliError('notFound', `The worktree "${worktree.name}" has no task. Give the task ID, or link a task to the worktree in ShipWarden.`);
        connectionId = link.connectionId ?? link.pluginId;
        return { connectionId, taskId: link.taskId, source: await call.service.tasks.source(connectionId) };
    }
    return { connectionId, taskId, source: await call.service.tasks.source(connectionId) };
}

async function collectionOf(call: OpCall, connectionId: string): Promise<string> {
    const collection = call.text('collection') ?? (await call.service.tasks.selectedCollection(connectionId));
    if (!collection) throw new CliError('badRequest', 'Give the collection. Use task.connections with "collections" to get the IDs.');
    return collection;
}

/** True when the two references are the same pull request. The names of repositories are not case sensitive. */
function sameRef(a: { repo: RepoRef; number: number }, b: { repo: RepoRef; number: number }): boolean {
    return a.number === b.number && `${a.repo.owner}/${a.repo.name}`.toLowerCase() === `${b.repo.owner}/${b.repo.name}`.toLowerCase();
}

/** Reads the "pr" value: a web address, or "owner/name#number". */
function pullRequestRefOf(text: string): { repo: RepoRef; number: number } {
    const ref = parsePullRequestLink(text);
    if (!ref) {
        throw new CliError(
            'badRequest',
            `"${text}" is not a pull request. Give the web address of the pull request, or "owner/name#number", for example "acme/api#12".`
        );
    }
    return ref;
}

/**
 * The pull request of task.pr.link: the "pr" value, or the pull request of the worktree branch. It loads, so a wrong
 * number fails before the approval.
 */
async function pullRequestToLink(call: OpCall): Promise<{ ref: { repo: RepoRef; number: number }; pr: PullRequest; worktree?: McpWorktree }> {
    const wanted = call.text('pr');
    if (!wanted) {
        const worktree = await call.target();
        const pr = (await call.service.pullRequests.branchStatus(worktree.path).catch(() => null))?.pullRequest;
        const ref = pr ? parsePullRequestLink(pr.url) : undefined;
        if (!pr || !ref) {
            throw new CliError('notFound', `The branch of "${worktree.name}" has no pull request. Give the pull request with "pr".`);
        }
        // The branch status reads the "origin" remote, and an SSH host can change it.
        await checkHostRepo(call, ref.repo);
        return { ref, pr, worktree };
    }
    const ref = pullRequestRefOf(wanted);
    // The load uses the code host token of the Mac. A request from an SSH host can load only the repositories of projects.
    await checkHostRepo(call, ref.repo);
    const pr = await call.service.pullRequests.get(ref.repo, ref.number).catch(() => undefined);
    if (!pr) throw new CliError('notFound', `ShipWarden cannot load ${ref.repo.owner}/${ref.repo.name}#${ref.number}. Check the repository and the number.`);
    const worktree = (await call.worktrees()).find(item => item.pullRequest?.url === pr.url);
    return { ref, pr, worktree };
}

/**
 * The links, with the links of the task from the agent stats log for work before the links existed (see
 * `statsLinks`). The task view adds the same links when the task opens. A link that the user removed does not come
 * back.
 */
async function linkStateWithStats(call: OpCall, task: Task, connectionId: string, source: TaskSource): Promise<TaskPullRequestState> {
    const state = await call.service.tasks.pullRequestLinks();
    const events = await call.service.tasks.statsEvents().catch(() => []);
    const added = missingLinks(state, statsLinks(events, task, taskLinkFor(task, connectionId, source)));
    return added.length > 0 ? call.service.tasks.linkPullRequests(added) : state;
}

/** The task link of a task, for a new link to a pull request. */
function taskLinkFor(task: Task, connectionId: string, source: TaskSource) {
    return taskLinkOf(task, connectionId, source.pluginId);
}

/**
 * The CI state of an open pull request. The worktree list has it when the page loaded the branch summaries. Else the
 * checks of the head commit load.
 */
async function ciOf(call: OpCall, target: RepoTarget, known: string | null | undefined, sha: string): Promise<CiState | undefined> {
    const state = ciStateOf(known);
    if (state) return state;
    const checks = await call.service.pullRequests.checks(target, sha).catch(() => undefined);
    if (!checks) return undefined;
    // A check that ran again counts only with its newest run, as in the Checks panel.
    const summary = summarizeChecks(latestChecks(checks));
    return summary === 'none' ? 'none' : summary === 'failure' ? 'failed' : summary === 'pending' ? 'running' : 'passed';
}

export function request<T>(call: OpCall, connectionId: string, method: string, params: unknown): Promise<T> {
    return call.service.tasks.request<T>(connectionId, method, params);
}

/** The status of a task by its name or ID. A wrong name gives the list of the statuses. */
export async function statusOf(
    call: OpCall,
    connectionId: string,
    source: TaskSource,
    wanted: string,
    params: { id?: string; collection?: string }
): Promise<TaskStatus> {
    if (!source.capabilities.statuses && !source.capabilities.statusOrder)
        throw new CliError('badRequest', `${source.name} cannot change the status of a task.`);
    const statuses =
        params.collection && source.capabilities.statusOrder
            ? (await request<{ statuses: TaskStatus[] }>(call, connectionId, 'tasks/statusOrder', { collection: params.collection })).statuses
            : await request<TaskStatus[]>(call, connectionId, 'tasks/statuses', params.id ? { id: params.id } : {});
    const status = matchStatus(statuses ?? [], wanted);
    if (!status) {
        const names = (statuses ?? []).map(item => `"${item.name}"`).join(', ');
        throw new CliError('badRequest', `The task has no status "${wanted}". The statuses are: ${names || 'none'}.`);
    }
    return status;
}

export function taskLabel(task: Pick<Task, 'key' | 'title'>): string {
    return task.key ? `${task.key} "${clip(task.title, 80)}"` : `"${clip(task.title, 80)}"`;
}

function taskLines(task: Task): string[] {
    const lines = [`${task.key ? `${task.key}: ` : ''}${task.title}`, `Status: ${task.status?.name ?? 'unknown'}`];
    if (task.url) lines.push(task.url);
    return lines;
}

/** The task of a new worktree (worktree.create), for the page request and the approval summary. */
export interface WorktreeTask {
    page: { connectionId: string; pluginId: string; id: string; status?: string | null };
    /** The text for the approval summary, for example ` for ENG-1, and move ENG-1 to "In progress"`. */
    summary: string;
}

/**
 * Reads the "task", "taskStatus" and "keepTaskStatus" values of worktree.create. Returns undefined without a task.
 * Checks the task and the status before the approval, so that a wrong value fails without a dialog.
 */
export async function worktreeTaskOf(call: OpCall): Promise<WorktreeTask | undefined> {
    const taskId = call.text('task');
    const wantedStatus = call.text('taskStatus');
    const keep = call.flag('keepTaskStatus') === true;
    if (!taskId) {
        if (wantedStatus || keep) throw new CliError('badRequest', 'Give "task" with "taskStatus" or "keepTaskStatus".');
        return undefined;
    }
    if (wantedStatus && keep) throw new CliError('badRequest', 'Give "taskStatus" or "keepTaskStatus", not both.');
    const connection = await connectionOf(call);
    const source = await call.service.tasks.source(connection.id);
    const task = await request<Task>(call, connection.id, 'tasks/get', { id: taskId });
    const label = task.key ?? clip(task.title, 80);
    const page = { connectionId: connection.id, pluginId: connection.pluginId, id: task.id ?? taskId };
    if (keep) return { page: { ...page, status: null }, summary: ` for ${label}. ${label} keeps its status` };
    if (wantedStatus) {
        if (!source.capabilities.update || !source.capabilities.statuses)
            throw new CliError('badRequest', `${source.name} cannot change the status of a task. Remove "taskStatus".`);
        const status = await statusOf(call, connection.id, source, wantedStatus, { id: page.id });
        return { page: { ...page, status: status.name }, summary: ` for ${label}, and move ${label} to "${status.name}"` };
    }
    const start = connection.startStatus;
    return { page, summary: start ? ` for ${label}, and move ${label} to the start status "${start}"` : ` for ${label}` };
}

/** The name of a worktree path for a message: the name in the worktree list, else the folder name. */
function worktreeName(worktrees: readonly McpWorktree[], path: string): string {
    return worktrees.find(item => item.path === path)?.name ?? path.split('/').pop() ?? path;
}

export const TASK_OPS: Record<string, OpHandler> = {
    async 'worktree.task.link'(call) {
        const worktree = await call.target();
        const connection = await connectionOf(call);
        const taskId = call.text('task') ?? '';
        const task = await request<Task>(call, connection.id, 'tasks/get', { id: taskId });
        const label = task.key ?? `"${clip(task.title, 80)}"`;
        const links = await call.service.tasks.links();
        const old = links[worktree.path];
        if (old && linkMatchesTask(old, connection.id, task)) {
            return { message: `The worktree "${worktree.name}" has a link to ${label} already.`, worktreePath: worktree.path };
        }
        const all = await call.worktrees();
        const others = Object.entries(links)
            .filter(([path, link]) => path !== worktree.path && linkMatchesTask(link, connection.id, task))
            .map(([path]) => `"${worktreeName(all, path)}"`);
        const parts = [`Link the worktree "${worktree.name}" to ${label}`];
        if (old) parts.push(`The worktree loses its link to ${old.key ?? `"${clip(old.title, 80)}"`}`);
        if (others.length) parts.push(`${label} loses its link to ${others.join(', ')}`);
        await call.approve(parts.join('. '), worktree.path);
        return {
            ...(await call.page({
                action: 'worktree.task.link',
                worktreePath: worktree.path,
                task: { connectionId: connection.id, pluginId: connection.pluginId, id: task.id ?? taskId }
            }))
        };
    },

    async 'worktree.task.unlink'(call) {
        const worktree = await call.target();
        const link = (await call.service.tasks.links())[worktree.path];
        if (!link) return { message: `The worktree "${worktree.name}" has no task.`, worktreePath: worktree.path };
        const label = link.key ?? `"${clip(link.title, 80)}"`;
        await call.approve(`Remove the link between the worktree "${worktree.name}" and ${label}`, worktree.path);
        return { ...(await call.page({ action: 'worktree.task.unlink', worktreePath: worktree.path })) };
    },

    async 'task.connections'(call) {
        const enabled = (await call.service.tasks.connections()).filter(connection => connection.enabled);
        const withCollections = call.flag('collections') === true;
        const connections = [];
        for (const connection of enabled) {
            let collections: TaskCollection[] | undefined;
            let error: string | undefined;
            if (withCollections) {
                try {
                    collections = await request<TaskCollection[]>(call, connection.id, 'collections/list', {});
                } catch (cause) {
                    error = cause instanceof Error ? cause.message : String(cause);
                }
            }
            const selected = await call.service.tasks.selectedCollection(connection.id);
            connections.push({
                id: connection.id,
                name: connection.name,
                plugin: connection.pluginId,
                ...(selected ? { selectedCollection: selected } : {}),
                ...(collections ? { collections: collections.map(item => ({ id: item.id, name: item.name, ...(item.path ? { path: item.path } : {}) })) } : {}),
                ...(error ? { error } : {})
            });
        }
        const message = connections.length
            ? connections
                  .map(connection =>
                      [
                          `${connection.name}  (${connection.id}, ${connection.plugin})`,
                          ...(connection.collections ?? []).map(item => `    ${item.id}  ${item.path ? `${item.path} / ` : ''}${item.name}`),
                          ...(connection.error ? [`    The collections did not load: ${connection.error}`] : [])
                      ].join('\n')
                  )
                  .join('\n')
            : 'No task manager is connected. Connect one in Settings › Task managers.';
        return { message, connections };
    },

    async 'task.list'(call) {
        const connection = await connectionOf(call);
        const collection = await collectionOf(call, connection.id);
        const result = await request<{ tasks: Task[]; nextCursor?: string }>(call, connection.id, 'tasks/list', {
            collection,
            ...(call.text('filter') ? { filter: call.text('filter') } : {}),
            ...(call.text('query') ? { query: call.text('query') } : {})
        });
        const tasks = (result?.tasks ?? []).slice(0, MAX_LIST);
        const message = tasks.length
            ? tasks.map(task => `${task.id}  ${task.key ? `${task.key}  ` : ''}${task.title}  [${task.status?.name ?? ''}]`).join('\n')
            : 'No tasks.';
        return {
            message,
            connection: connection.id,
            collection,
            tasks: tasks.map(task => ({
                id: task.id,
                ...(task.key ? { key: task.key } : {}),
                title: task.title,
                status: task.status?.name,
                ...(task.url ? { url: task.url } : {})
            })),
            ...(result?.nextCursor || (result?.tasks?.length ?? 0) > MAX_LIST ? { more: true } : {})
        };
    },

    async 'task.get'(call) {
        const { connectionId, taskId, source } = await taskRefOf(call);
        const task = await request<Task>(call, connectionId, 'tasks/get', { id: taskId });
        const comments = source.capabilities.comments ? await request<TaskComment[]>(call, connectionId, 'comments/list', { taskId }) : [];
        const lines = taskLines(task);
        if (task.description) lines.push('', task.description);
        const newest = (comments ?? []).slice(-MAX_COMMENTS);
        if (newest.length) lines.push('', 'Comments:', ...newest.map(comment => `- ${comment.author?.name ?? 'Unknown'}: ${comment.body}`));
        return {
            message: lines.join('\n'),
            connection: connectionId,
            task: taskSummary(task),
            comments: newest.map(comment => ({
                ...(comment.author ? { author: comment.author.name } : {}),
                ...(comment.createdAt ? { createdAt: comment.createdAt } : {}),
                body: comment.body
            }))
        };
    },

    async 'task.progress'(call) {
        const { connectionId, taskId, source } = await taskRefOf(call);
        const task = await request<Task>(call, connectionId, 'tasks/get', { id: taskId });
        const title = task.key ? `${task.key}: ${task.title}` : task.title;
        const path = Object.entries(await call.service.tasks.links()).find(([, link]) => linkMatchesTask(link, connectionId, task))?.[0];
        const links = pullRequestsOfTask(await linkStateWithStats(call, task, connectionId, source), connectionId, task);
        if (!path && links.length === 0) {
            throw new CliError(
                'notFound',
                `The task "${task.title}" has no worktree and no pull request. Start the task in a worktree, or link a pull request with task.pr.link. Then ask again.`
            );
        }
        const worktree = path ? (await call.worktrees()).find(item => item.path === path) : undefined;
        const sessions = path ? (await call.service.sessions()).filter(session => session.worktreePath === path) : [];
        const own = path ? ((await call.service.pullRequests.branchStatus(path).catch(() => null))?.pullRequest ?? null) : null;
        const ownRef = own ? parsePullRequestLink(own.url) : undefined;
        // The pull request of the worktree comes first. Its link can be missing for a short time after it opens.
        const refs: { repo: RepoRef; number: number; url: string }[] = [];
        if (own && ownRef) refs.push({ repo: ownRef.repo, number: own.number, url: own.url });
        for (const link of links) {
            if (!refs.some(item => sameRef(item, link.pullRequest))) refs.push(link.pullRequest);
        }
        const lanes = await Promise.all(
            refs.map(async (ref): Promise<LaneFacts> => {
                const label = `${ref.repo.name}#${ref.number}`;
                const isOwn = !!own && !!ownRef && sameRef(ref, ownRef);
                const pr = isOwn ? own : await call.service.pullRequests.get(ref.repo, ref.number).catch(() => undefined);
                if (!pr) return { label, url: ref.url };
                const target = isOwn && path ? path : ref.repo;
                const known = isOwn ? worktree?.pullRequest?.checks : undefined;
                return {
                    label,
                    url: pr.url,
                    pullRequest: {
                        state: pr.state,
                        isDraft: pr.isDraft,
                        mergeable: pr.mergeable,
                        reviewDecision: pr.reviewDecision,
                        autoMerge: !!pr.autoMerge
                    },
                    ci: pr.state === 'OPEN' ? await ciOf(call, target, known, pr.headRefOid) : undefined
                };
            })
        );
        const list = await call.service.automations.list();
        const line = factoryLine(worktree?.repo ?? links.find(link => link.repo)?.repo, list.factories, list.automations, await call.repos());
        const progress = taskProgress({
            hasWorktree: !!path,
            agentState: worktreeAgentState(sessions.map(session => session.agentState)),
            worktreeHasPullRequest: !!own,
            lanes,
            taskClosed: task.status.category === 'done' || task.status.category === 'canceled',
            automated: line.automated
        });
        return {
            message: `${title}${line.factory ? ` (factory "${line.factory.name}")` : ''}\n${progressText(progress)}`,
            task: taskSummary(task),
            ...(path ? { worktree: path } : {}),
            ...(line.factory ? { factory: { id: line.factory.id, name: line.factory.name } } : {}),
            state: progress.state,
            ...(progress.current ? { current: progress.current } : {}),
            summary: progress.summary,
            steps: progress.steps,
            pullRequests: progress.lanes.map(lane => ({
                label: lane.label,
                ...(lane.url ? { url: lane.url } : {}),
                state: lane.state,
                ...(lane.current ? { current: lane.current } : {}),
                summary: lane.summary
            }))
        };
    },

    async 'task.pr.list'(call) {
        const state = await call.service.tasks.pullRequestLinks();
        const wanted = call.text('pr');
        if (wanted) {
            const ref = pullRequestRefOf(wanted);
            const tasks = tasksOfPullRequest(state, ref);
            const message = tasks.length
                ? tasks.map(link => `${link.task.key ? `${link.task.key}: ` : ''}${link.task.title}  [${link.source}]`).join('\n')
                : `No task has a link to ${ref.repo.owner}/${ref.repo.name}#${ref.number}.`;
            return { message, tasks: tasks.map(link => ({ ...link.task, source: link.source })) };
        }
        const { connectionId, taskId, source } = await taskRefOf(call);
        const task = await request<Task>(call, connectionId, 'tasks/get', { id: taskId });
        const prs = pullRequestsOfTask(await linkStateWithStats(call, task, connectionId, source), connectionId, task);
        const message = prs.length
            ? prs.map(link => `${link.pullRequest.url}${link.pullRequest.title ? `  ${link.pullRequest.title}` : ''}  [${link.source}]`).join('\n')
            : `The task "${task.title}" has no linked pull requests.`;
        return { message, pullRequests: prs.map(link => ({ ...link.pullRequest, source: link.source })) };
    },

    async 'task.pr.link'(call) {
        const { connectionId, taskId, source } = await taskRefOf(call);
        const task = await request<Task>(call, connectionId, 'tasks/get', { id: taskId });
        const { ref, pr, worktree } = await pullRequestToLink(call);
        const key = linkKey({ connectionId, pluginId: source.pluginId, taskId: task.id }, ref);
        const state = await call.service.tasks.pullRequestLinks();
        const name = `${ref.repo.owner}/${ref.repo.name}#${ref.number}`;
        const taskName = task.key ? `${task.key}: ${task.title}` : task.title;
        if (state.links[key]) return { message: `${name} is already linked to ${taskName}.`, key };
        await call.approve(`Link the pull request ${name} to the task "${clip(taskName, 80)}"`);
        await call.service.tasks.linkPullRequests([
            {
                task: taskLinkFor(task, connectionId, source),
                pullRequest: { repo: ref.repo, number: ref.number, url: pr.url, ...(pr.title ? { title: pr.title } : {}) },
                ...(worktree ? { repo: worktree.repo } : {}),
                ...(pr.headRefName ? { branch: pr.headRefName } : {}),
                source: call.context.source === 'agent' ? 'agent' : 'manual',
                createdAt: call.service.now?.() ?? Date.now()
            }
        ]);
        return { message: `Linked ${name} to ${taskName}.`, key };
    },

    async 'task.pr.unlink'(call) {
        const { connectionId, taskId } = await taskRefOf(call);
        const task = await request<Task>(call, connectionId, 'tasks/get', { id: taskId });
        const ref = pullRequestRefOf(call.text('pr') ?? '');
        const state = await call.service.tasks.pullRequestLinks();
        const link = pullRequestsOfTask(state, connectionId, task).find(item => sameRef(item.pullRequest, ref));
        const taskName = task.key ? `${task.key}: ${task.title}` : task.title;
        if (!link) {
            const names = pullRequestsOfTask(state, connectionId, task).map(item => item.pullRequest.url);
            throw new CliError(
                'notFound',
                `The task "${taskName}" has no link to ${ref.repo.owner}/${ref.repo.name}#${ref.number}. ${names.length ? `Its pull requests are: ${names.join(', ')}.` : 'It has no linked pull requests.'}`
            );
        }
        const name = `${ref.repo.owner}/${ref.repo.name}#${ref.number}`;
        await call.approve(`Remove the link between the pull request ${name} and the task "${clip(taskName, 80)}"`);
        await call.service.tasks.unlinkPullRequest(linkKey(link.task, link.pullRequest));
        return { message: `Removed the link between ${name} and ${taskName}. ShipWarden does not add it again automatically.` };
    },

    async 'task.create'(call) {
        const connection = await connectionOf(call);
        const source = await call.service.tasks.source(connection.id);
        if (!source.capabilities.create) throw new CliError('badRequest', `${connection.name} cannot create tasks.`);
        const parent = call.text('parent');
        if (parent && !source.capabilities.subtasks) throw new CliError('badRequest', `${connection.name} cannot create subtasks.`);
        const collection = await collectionOf(call, connection.id);
        const title = call.text('title')?.trim() ?? '';
        const wantedStatus = call.text('status');
        const status = wantedStatus ? await statusOf(call, connection.id, source, wantedStatus, { collection }) : undefined;
        await call.approve(`Create the task "${clip(title, 80)}" in ${connection.name}`);
        const task = await request<Task>(call, connection.id, 'tasks/create', {
            collection,
            title,
            ...(call.text('description') ? { description: call.text('description') } : {}),
            ...(status ? { status: status.id } : {}),
            ...(parent ? { parent } : {})
        });
        return { message: `Created the task.\n${taskLines(task).join('\n')}`, connection: connection.id, task: taskSummary(task) };
    },

    async 'task.update'(call) {
        const { connectionId, taskId, source } = await taskRefOf(call);
        const title = call.text('title');
        const description = call.input.description as string | undefined;
        const wantedStatus = call.text('status');
        if (title === undefined && description === undefined && !wantedStatus)
            throw new CliError('badRequest', 'Give a value to change: the title, the description, or the status.');
        if ((title !== undefined || description !== undefined) && !source.capabilities.edit) {
            throw new CliError('badRequest', `${source.name} cannot change the title or the description of a task.`);
        }
        if (!source.capabilities.update) throw new CliError('badRequest', `${source.name} cannot change tasks.`);
        const current = await request<Task>(call, connectionId, 'tasks/get', { id: taskId });
        const status = wantedStatus ? await statusOf(call, connectionId, source, wantedStatus, { id: taskId }) : undefined;
        const parts = [
            ...(title !== undefined ? ['title'] : []),
            ...(description !== undefined ? ['description'] : []),
            ...(status ? [`status "${status.name}"`] : [])
        ];
        await call.approve(`Change ${parts.join(', ')} of ${taskLabel(current)}`);
        const updated = await request<Task | undefined>(call, connectionId, 'tasks/update', {
            id: taskId,
            ...(title !== undefined ? { title } : {}),
            ...(description !== undefined ? { description } : {}),
            ...(status ? { status: status.id } : {})
        });
        const patch: Partial<Task> = {
            ...(title !== undefined ? { title: updated?.title ?? title } : {}),
            ...(description !== undefined ? { description: updated?.description ?? description } : {}),
            ...(status ? { status: updated?.status ?? status } : {})
        };
        call.service.tasks.changed(connectionId, taskId, patch);
        const task = updated ?? { ...current, ...patch };
        return { message: `Changed ${parts.join(', ')}.\n${taskLines(task).join('\n')}`, connection: connectionId, task: taskSummary(task) };
    },

    async 'task.status'(call) {
        const { connectionId, taskId, source } = await taskRefOf(call);
        if (!source.capabilities.update || !source.capabilities.statuses)
            throw new CliError('badRequest', `${source.name} cannot change the status of a task.`);
        const status = await statusOf(call, connectionId, source, call.text('status') ?? '', { id: taskId });
        const current = await request<Task>(call, connectionId, 'tasks/get', { id: taskId });
        await call.approve(`Move ${taskLabel(current)} to "${status.name}"`);
        const updated = await request<Task | undefined>(call, connectionId, 'tasks/update', { id: taskId, status: status.id });
        const newStatus = updated?.status ?? status;
        call.service.tasks.changed(connectionId, taskId, { status: newStatus });
        return { message: `Moved ${current.key ?? current.title} to "${newStatus.name}".`, task: current.key ?? current.title, status: newStatus.name };
    },

    async 'task.comment'(call) {
        const { connectionId, taskId, source } = await taskRefOf(call);
        if (!source.capabilities.comments) throw new CliError('badRequest', `${source.name} cannot add comments.`);
        const body = call.text('body') ?? '';
        const current = await request<Task>(call, connectionId, 'tasks/get', { id: taskId });
        await call.approve(`Comment on ${taskLabel(current)}: ${clip(body)}`);
        const comment = await request<TaskComment>(call, connectionId, 'comments/create', { taskId, body });
        return { message: `Added the comment to ${current.key ?? current.title}.`, task: current.key ?? current.title, comment: { id: comment?.id, body } };
    }
};
