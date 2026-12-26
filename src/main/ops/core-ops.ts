import { basename } from 'path';
import { choicesText } from '@shared/agent-dialog';
import { manualTarget } from '@shared/automations';
import type { CliPageResult, CliResult } from '@shared/cli';
import { HOST_CONNECTION_STATE_LABELS, missingAgentError } from '@shared/hosts';
import { parseRepoId, repoLabel, sameRepoRef, type RepoRef } from '@shared/github';
import type { HostCloneTarget, KnownRemote } from '@shared/projects';
import { checkRepoRef } from '@shared/review-checkout';
import type { TerminalSession } from '@shared/terminal';
import { parseRepoInput } from '@shared/welcome';
import { isRemoteWorkspacePath, isWorkspacePathKey, remoteHostOf, workspacePath } from '@shared/workspace-path';
import { waitForAgent, waitTimeoutMs } from '../cli/agent-wait';
import { CliError } from '../cli/cli-server';
import type { McpWorktree } from '../mcp/tools';
import { findUniqueRepo, worktreeAt, type OpCall, type OpHandler, type OpsHost } from './ops-runner';
import { projectOf } from './plan-ops';
import { worktreeTaskOf } from './task-ops';

/** The longest prompt text in an approval summary. */
const MAX_PROMPT_SUMMARY = 120;

/** One line for a worktree: the name, the branch, the agents, and the pull request. */
export function worktreeLine(worktree: McpWorktree, current?: string): string {
    const parts = [`${worktree.path === current ? '*' : ' '} ${worktree.name}`];
    if (worktree.branch && worktree.branch !== worktree.name) parts.push(`(${worktree.branch})`);
    if (worktree.isMain) parts.push('[main]');
    const states = worktree.agents.map(agent => `${agent.title}: ${agent.state ?? 'running'}`);
    if (states.length) parts.push(`agents: ${states.join(', ')}`);
    if (worktree.pullRequest) parts.push(`PR #${worktree.pullRequest.number}${worktree.pullRequest.checks ? ` (${worktree.pullRequest.checks})` : ''}`);
    return `${parts.join('  ')}\n    ${worktree.path}`;
}

/**
 * With "wait", waits until the agent that got the prompt finishes its turn. The agent can stay idle for a few seconds
 * after the prompt, so the wait counts only the state changes after `sentAt`.
 */
async function waitIfAsked(call: OpCall, result: CliPageResult, sentAt: number): Promise<CliResult> {
    if (call.flag('wait') !== true || !result.sessionId) return { ...result };
    const waited = await waitForAgent({
        sessions: () => call.service.sessions(),
        worktree: result.worktreePath ?? '',
        sessionId: result.sessionId,
        after: sentAt,
        timeoutMs: waitTimeoutMs(call.number('timeout')),
        signal: call.signal,
        now: () => call.now()
    });
    return {
        ...result,
        message: `${result.message} ${waited.title} is ${waited.state}.${waited.message ? ` ${waited.message}` : ''}`,
        state: waited.state,
        ...(waited.message ? { agentMessage: waited.message } : {})
    };
}

/**
 * Returns the SSH host with the ID, the name, or the alias. It must be connected.
 * Throws a CliError with the list of the hosts when no host matches, or with the state of the host when it is not connected.
 */
async function connectedHost(call: OpCall, wanted: string): Promise<OpsHost> {
    const hosts = await call.service.hosts();
    const lower = wanted.toLowerCase();
    const host = hosts.find(item => item.id === lower) ?? hosts.find(item => item.name.toLowerCase() === lower || item.alias.toLowerCase() === lower);
    if (!host) {
        const names = hosts.map(item => `${item.id} (${item.name})`).join(', ');
        throw new CliError(
            'notFound',
            `No SSH host has the ID, the name, or the alias "${wanted}". The hosts are: ${names || 'none. Add a host in Settings › Hosts'}.`
        );
    }
    if (host.state !== 'connected') {
        throw new CliError(
            'badRequest',
            `The host "${host.name}" is ${HOST_CONNECTION_STATE_LABELS[host.state].toLowerCase()}. Try again when it is connected.`
        );
    }
    return host;
}

/** Returns the repository of the "repo" value. Throws a CliError when it is not a valid repository. */
function cloneRepoOf(call: OpCall): RepoRef {
    const text = call.text('repo')?.trim() ?? '';
    const prefixed = /^(azure|gitlab|bitbucket|gitea):[^/]/.test(text) ? parseRepoId(text) : undefined;
    const ref = prefixed ?? parseRepoInput(text);
    try {
        if (ref) return checkRepoRef(ref);
    } catch {
        // The error below tells the agent the valid forms.
    }
    throw new CliError(
        'badRequest',
        `"${text}" is not a valid repository. Give "owner/name", the web address of a GitHub repository, or a repository ID such as "gitlab:group/name".`
    );
}

/**
 * Returns the folder of "folder" and "host" as a repository key: a local path or a `sw-ssh://` URI. It checks the
 * path and the host, so a wrong call fails before the approval.
 */
async function folderOf(call: OpCall): Promise<string> {
    const text =
        call
            .text('folder')
            ?.trim()
            .replace(/(.)\/+$/, '$1') ?? '';
    const wantedHost = call.text('host')?.trim();
    if (isRemoteWorkspacePath(text)) {
        if (wantedHost) throw new CliError('badRequest', 'Give "host" with a path on the host, or a sw-ssh:// URI without "host". Do not give both.');
        if (!isWorkspacePathKey(text)) throw new CliError('badRequest', `"${text}" is not a valid URI. Use the form sw-ssh://<host id>/<absolute path>.`);
    } else if (!text.startsWith('/')) {
        throw new CliError('badRequest', `The folder "${text}" is not an absolute path. Give a path that starts with "/".`);
    }
    const hostId = wantedHost ? undefined : remoteHostOf(text);
    if (!wantedHost && !hostId) return text;
    const host = await connectedHost(call, wantedHost ?? hostId ?? '');
    return wantedHost ? workspacePath({ host: host.id, path: text }) : text;
}

/**
 * Checks a new agent in a worktree on an SSH host before the approval. The host must be connected, and the last check
 * of the host must have found the agent (`agent` or the agent of the repository). A local path passes.
 */
async function checkRemoteAgent(call: OpCall, path: string, repo: string): Promise<void> {
    const host = await checkHostConnected(call, path);
    if (!host) return;
    const agentId = call.text('agent');
    const definition = await call.service.agentFor(repo, agentId);
    // The page gives the error for an unknown agent ID.
    if (!definition) return;
    const missing = missingAgentError(definition.command, host);
    if (missing) throw new CliError('badRequest', missing);
}

/** Fails when the host of a path on an SSH host is missing or not connected (`OpCall.checkHost`). Returns the host. A local path passes. */
async function checkHostConnected(call: OpCall, path: string): Promise<OpsHost | undefined> {
    await call.checkHost(path);
    const hostId = remoteHostOf(path);
    if (!hostId) return undefined;
    return (await call.service.hosts()).find(item => item.id === hostId);
}

/** Fails when a session runs on an SSH host that is not connected. Its tab does not take input then. */
async function checkSessionHost(call: OpCall, session: TerminalSession): Promise<void> {
    await checkHostConnected(call, session.worktreePath ?? session.cwd);
}

/** The repositories on SSH hosts that are not connected. The worktree list has no worktrees of these repositories. */
async function offlineRepos(call: OpCall): Promise<{ repo: string; host: string; state: string }[]> {
    const remote = (await call.repos()).filter(isRemoteWorkspacePath);
    if (remote.length === 0) return [];
    const hosts = await call.service.hosts();
    return remote.flatMap(repo => {
        const host = hosts.find(item => item.id === remoteHostOf(repo));
        if (!host || host.state === 'connected') return [];
        return [{ repo, host: host.name, state: HOST_CONNECTION_STATE_LABELS[host.state].toLowerCase() }];
    });
}

function promptSummary(prompt: string): string {
    return prompt.length > MAX_PROMPT_SUMMARY ? `${prompt.slice(0, MAX_PROMPT_SUMMARY - 1)}…` : prompt;
}

export const CORE_OPS: Record<string, OpHandler> = {
    async status(call) {
        const { service } = call;
        const worktrees = await call.worktrees();
        const current = await call.here();
        const agents = worktrees.flatMap(worktree => worktree.agents);
        const count = (state: string) => agents.filter(agent => agent.state === state).length;
        const lines = [
            `ShipWarden ${service.version} is running (PID ${service.pid}).`,
            current ? `Worktree: ${current.name} (${current.path})` : 'The working folder is not in a worktree of ShipWarden.',
            `${worktrees.length} worktrees, ${agents.length} agents: ${count('working')} working, ${count('waiting')} waiting.`
        ];
        return {
            message: lines.join('\n'),
            version: service.version,
            pid: service.pid,
            mcpServer: await service.mcpServer(),
            worktree: current?.path ?? null,
            worktrees
        };
    },

    async 'project.list'(call) {
        const projects = (await call.service.projects()).map(project => ({ id: project.id, name: project.name, repos: project.repos }));
        const message = projects.length
            ? projects.map(project => [`${project.name}  (${project.id})`, ...project.repos.map(repo => `    ${repo}`)].join('\n')).join('\n')
            : 'No projects. Add a repository in ShipWarden.';
        return { message, projects };
    },

    async 'project.repo.add'(call) {
        const folder = await folderOf(call);
        const project = await projectOf(call);
        if (project.repos.includes(folder)) throw new CliError('badRequest', `The project "${project.name}" has the repository "${folder}" already.`);
        if (!isRemoteWorkspacePath(folder)) {
            await call.approve(`Add the repository "${folder}" to the project "${project.name}"`);
            return { ...(await call.page({ action: 'project.repo.add', projectId: project.id, folder })), project: project.id };
        }
        // ShipWarden trusts the repository on the code host that the user sees here, for each later request from the host
        // (`HostRepoRefs`). So it reads the remote before the approval, shows it, and saves exactly that value.
        const { root, repo, saved } = await call.service.hostRepoOf(folder);
        if (project.repos.includes(root)) throw new CliError('badRequest', `The project "${project.name}" has the repository "${root}" already.`);
        const replace = !!saved && !!repo && !sameRepoRef(saved, repo);
        const code = repo ? `Its repository on the code host is ${repoLabel(repo)}.` : 'Its "origin" remote is not on a code host.';
        const change =
            replace && saved && repo
                ? ` ShipWarden saved ${repoLabel(saved)} for this repository before. This approval replaces it with ${repoLabel(repo)}.`
                : '';
        // A change of the saved repository asks at each call, also with a saved approval.
        await call.approve(`Add the repository "${root}" to the project "${project.name}". ${code}${change}`, undefined, replace);
        const known: KnownRemote = { repo, ...(replace ? { replace: true } : {}) };
        return { ...(await call.page({ action: 'project.repo.add', projectId: project.id, folder, known })), project: project.id };
    },

    async 'project.repo.clone'(call) {
        const repo = cloneRepoOf(call);
        const wantedHost = call.text('host')?.trim();
        const folder = call
            .text('folder')
            ?.trim()
            .replace(/(.)\/+$/, '$1');
        let target: HostCloneTarget | undefined;
        let place: string;
        if (wantedHost) {
            if (!folder) throw new CliError('badRequest', 'Give "folder": the parent folder of the clone on the host, for example "~/src".');
            if (!(folder === '~' || folder.startsWith('~/') || folder.startsWith('/'))) {
                throw new CliError('badRequest', `The folder "${folder}" is not an absolute path on the host. Give a path that starts with "/" or "~/".`);
            }
            const host = await connectedHost(call, wantedHost);
            target = { host: host.id, folder };
            place = `to ${folder}/${repo.name} on the host "${host.name}"`;
        } else {
            if (folder)
                throw new CliError('badRequest', 'Give "folder" only with "host". A clone on this Mac goes into the code folder of Settings › Worktrees.');
            if (!(await call.service.localClone(repo)) && !(await call.service.codeFolder())) {
                throw new CliError(
                    'badRequest',
                    'The code folder is not set. Set it in Settings › Worktrees, or give "host" and "folder" to clone on an SSH host.'
                );
            }
            place = 'on this Mac';
        }
        const project = await projectOf(call);
        await call.approve(`Clone ${repoLabel(repo)} ${place} and add it to the project "${project.name}"`);
        let root: string;
        try {
            root = await call.service.cloneRepo(repo, target);
        } catch (error) {
            throw new CliError('failed', error instanceof Error ? error.message : String(error));
        }
        if (project.repos.includes(root)) {
            return { message: `The project "${project.name}" has the repository "${root}" already.`, project: project.id, folder: root };
        }
        // The clone comes from the repository of the dialog. The add saves it, and does not read the remote on the host.
        const known: KnownRemote | undefined = isRemoteWorkspacePath(root) ? { repo } : undefined;
        return {
            ...(await call.page({ action: 'project.repo.add', projectId: project.id, folder: root, ...(known ? { known } : {}) })),
            project: project.id,
            folder: root
        };
    },

    async 'worktree.list'(call) {
        const all = await call.worktrees();
        const current = await call.here();
        const scoped = call.flag('all') === true || !current;
        const worktrees = scoped ? all : all.filter(item => item.repo === current.repo);
        const unavailable = scoped ? await offlineRepos(call) : [];
        const lines = [
            ...worktrees.map(item => worktreeLine(item, current?.path)),
            ...unavailable.map(item => `${item.repo}: The host "${item.host}" is ${item.state}. ShipWarden shows its worktrees when it is connected.`)
        ];
        const message = lines.length ? lines.join('\n') : 'No worktrees. Add a repository in ShipWarden.';
        return { message, current: current?.path ?? null, worktrees, ...(unavailable.length ? { unavailable } : {}) };
    },

    async 'worktree.create'(call) {
        const branch = call.text('branch')?.trim() ?? '';
        const list = await call.worktrees();
        const wantedRepo = call.text('repo');
        const repo = wantedRepo ? findUniqueRepo(await call.repos(), wantedRepo) : (await call.here())?.repo;
        if (!repo) {
            throw new CliError(
                wantedRepo ? 'notFound' : 'badRequest',
                wantedRepo
                    ? `No project of ShipWarden has the repository "${wantedRepo}".`
                    : 'The current folder is not in a worktree of ShipWarden. Give the repository.'
            );
        }
        if (list.some(item => item.repo === repo && item.branch === branch)) throw new CliError('badRequest', `The branch "${branch}" has a worktree already.`);
        if (isRemoteWorkspacePath(repo)) {
            if (call.text('agent') || call.text('prompt')) await checkRemoteAgent(call, repo, repo);
            else await checkHostConnected(call, repo);
        }
        const task = await worktreeTaskOf(call);
        await call.approve(`Create the worktree "${branch}" in ${basename(repo)}${task?.summary ?? ''}`, repo);
        const sentAt = call.now();
        const result = await call.page({
            action: 'worktree.create',
            repoPath: repo,
            branch,
            baseRef: call.text('base'),
            agentId: call.text('agent'),
            prompt: call.text('prompt'),
            ...(task ? { task: task.page } : {})
        });
        return waitIfAsked(call, result, sentAt);
    },

    async 'worktree.remove'(call) {
        const target = await call.target();
        if (target.isMain) throw new CliError('badRequest', 'ShipWarden does not remove the main worktree of a repository.');
        if (target.agents.some(agent => agent.state === 'working')) {
            throw new CliError('badRequest', `An agent is working in "${target.name}". ShipWarden did not remove it.`);
        }
        await call.checkHost(target.path);
        const deleteBranch = call.flag('deleteBranch') === true;
        await call.approve(`Remove the worktree "${target.name}"${deleteBranch ? ' and its branch' : ''}`, target.path);
        return { ...(await call.page({ action: 'worktree.remove', repoPath: target.repo, worktreePath: target.path, deleteBranch })) };
    },

    async 'agent.list'(call) {
        const all = call.flag('all') === true;
        const target = all ? undefined : await call.target();
        const sessions = (await call.service.sessions()).filter(
            session => session.isAgent && !session.exited && (!target || session.worktreePath === target.path)
        );
        const agents = sessions.map(session => ({
            session: session.id,
            title: session.title,
            worktree: session.worktreePath ?? session.cwd,
            state: session.agentState ?? 'unknown',
            ...(session.agentMessage ? { message: session.agentMessage } : {}),
            ...(session.agentPrompt ? { prompt: session.agentPrompt } : {})
        }));
        const message = agents.length
            ? agents
                  .map(
                      agent =>
                          `${agent.session}  ${agent.title}  [${agent.state}]${all ? `  ${agent.worktree}` : ''}${agent.message ? `\n    ${agent.message}` : ''}`
                  )
                  .join('\n')
            : target
              ? `No agents run in "${target.name}".`
              : 'No agents run.';
        return { message, agents };
    },

    async 'agent.start'(call) {
        const target = await call.target();
        const agentId = call.text('agent');
        await checkRemoteAgent(call, target.path, target.repo);
        await call.approve(`Start ${agentId ? `the agent "${agentId}"` : 'an agent'} in "${target.name}"`, target.path);
        const sentAt = call.now();
        const result = await call.page({ action: 'agent.start', repoPath: target.repo, worktreePath: target.path, agentId, prompt: call.text('prompt') });
        return waitIfAsked(call, result, sentAt);
    },

    async 'agent.send'(call) {
        const prompt = call.text('prompt')?.trim() ?? '';
        if (!prompt) throw new CliError('badRequest', 'The prompt is empty.');
        const sessionId = call.text('session');
        let target: McpWorktree;
        if (sessionId) {
            // The prompt goes to the session. So the approval and the checks use the worktree of the session, not the
            // "worktree" value.
            const session = (await call.service.sessions()).find(item => item.id === sessionId && !item.exited);
            if (!session) throw new CliError('notFound', `No agent session has the ID "${sessionId}". Use agent.list to get the sessions.`);
            const list = await call.worktrees();
            const found = worktreeAt(list, session.worktreePath ?? session.cwd);
            if (!found) throw new CliError('notFound', 'The agent session is not in a worktree of ShipWarden.');
            if (call.text('worktree')) {
                const wanted = await call.target();
                if (wanted.path !== found.path) {
                    throw new CliError(
                        'badRequest',
                        `The session "${sessionId}" is in the worktree "${found.name}", not in "${wanted.name}". Give only "session", or give the session of that worktree.`
                    );
                }
            }
            target = found;
        } else {
            target = await call.target();
        }
        const running = (await call.service.sessions()).some(
            item => item.isAgent && !item.exited && (sessionId ? item.id === sessionId : item.worktreePath === target.path)
        );
        // Without a running agent, the page starts the agent of the repository.
        if (running) await checkHostConnected(call, target.path);
        else await checkRemoteAgent(call, target.path, target.repo);
        await call.approve(`Send to the agent in "${target.name}": ${promptSummary(prompt)}`, target.path);
        const sentAt = call.now();
        const result = await call.page({ action: 'agent.send', repoPath: target.repo, worktreePath: target.path, prompt, ...(sessionId ? { sessionId } : {}) });
        return waitIfAsked(call, result, sentAt);
    },

    async 'agent.wait'(call) {
        const target = await call.target();
        const result = await waitForAgent({
            sessions: () => call.service.sessions(),
            worktree: target.path,
            timeoutMs: waitTimeoutMs(call.number('timeout')),
            signal: call.signal,
            now: () => call.now()
        });
        return { message: `${result.title} is ${result.state}.${result.message ? ` ${result.message}` : ''}`, ...result };
    },

    async 'agent.answer'(call) {
        const live = (await call.service.sessions()).filter(session => session.isAgent && !session.exited);
        const sessionId = call.text('session');
        let session: TerminalSession | undefined;
        if (sessionId) {
            session = live.find(item => item.id === sessionId);
            if (!session) throw new CliError('notFound', `No running agent has the session ID "${sessionId}". Use agent.list to get the sessions.`);
        } else {
            const target = await call.target();
            const waiting = live.filter(item => item.worktreePath === target.path && item.agentState === 'waiting');
            if (waiting.length === 0) throw new CliError('notFound', `No agent in "${target.name}" waits for an answer.`);
            if (waiting.length > 1) {
                throw new CliError(
                    'badRequest',
                    `More than one agent in "${target.name}" waits. Give the session: ${waiting.map(item => item.id).join(', ')}.`
                );
            }
            session = waiting[0];
        }
        if (call.context.sessionId === session.id) throw new CliError('badRequest', 'An agent cannot answer its own question.');
        await checkSessionHost(call, session);
        const { dialog } = await call.page({ action: 'agent.dialog', sessionId: session.id });
        if (!dialog) throw new CliError('badRequest', `${session.title} does not show a question with choices now. Answer it in its terminal.`);
        const number = call.number('choice');
        const choice = dialog.choices.find(item => item.number === number);
        if (!choice) {
            const asked = dialog.question ? `"${dialog.question}" ` : '';
            throw new CliError('badRequest', `Give the number of a choice for ${asked}in ${session.title}. The choices are: ${choicesText(dialog)}.`);
        }
        await call.approve(`Answer ${dialog.question ? `"${dialog.question}"` : 'the question'} of ${session.title}: ${choice.label}`, session.worktreePath);
        const result = await call.page({ action: 'agent.answer', sessionId: session.id, choice: choice.number, label: choice.label });
        return { ...result, choice: choice.number, label: choice.label };
    },

    async 'agent.stop'(call) {
        const sessionId = call.text('session');
        const live = (await call.service.sessions()).filter(session => session.isAgent && !session.exited);
        let stop = live;
        let where: string;
        if (sessionId) {
            stop = live.filter(session => session.id === sessionId);
            if (stop.length === 0) throw new CliError('notFound', `No running agent has the session ID "${sessionId}". Use agent.list to get the sessions.`);
            where = stop[0].title;
        } else {
            const target = await call.target();
            stop = live.filter(session => session.worktreePath === target.path);
            if (stop.length === 0) throw new CliError('notFound', `No agents run in "${target.name}".`);
            where = `${stop.length === 1 ? stop[0].title : `${stop.length} agents`} in "${target.name}"`;
        }
        if (call.context.sessionId && stop.some(session => session.id === call.context.sessionId)) {
            throw new CliError('badRequest', 'An agent cannot stop its own session.');
        }
        for (const session of stop) await checkSessionHost(call, session);
        await call.approve(`Stop ${where}`);
        const result = await call.page({ action: 'agent.stop', sessionIds: stop.map(session => session.id) });
        return { ...result, stopped: stop.map(session => session.id) };
    },

    async 'automation.list'(call) {
        const automations = (await call.service.automations.list()).automations.map(automation => ({
            id: automation.id,
            name: automation.name,
            status: automation.status,
            trigger: automation.trigger.type
        }));
        const lines = automations.map(item => `${item.id}  ${item.name}  [${item.status}, ${item.trigger}]`);
        return { message: lines.length ? lines.join('\n') : 'No automations. Make one in the Automations view or with automation.save.', automations };
    },

    async 'automation.run'(call) {
        const id = call.text('automation') ?? '';
        const automation = (await call.service.automations.list()).automations.find(item => item.id === id || item.name === id);
        if (!automation) throw new CliError('notFound', `No automation has the ID or name "${id}". Use automation.list to get the IDs.`);
        let worktree: McpWorktree | undefined;
        switch (manualTarget(automation.trigger)) {
            case 'task':
                throw new CliError('badRequest', `"${automation.name}" runs on a task. Run it from the Tasks view of ShipWarden.`);
            case 'worktree':
                worktree = await call.target();
                break;
            case 'none':
                // A schedule runs on the repository of the automation, not on a worktree.
                break;
        }
        const key = worktree?.path ?? automation.binding.repos?.[0];
        // The actions run in the app on the Mac, for example HTTP requests with saved secrets. So a request from an SSH
        // host asks at each call: the key (a worktree on the host) does not show where the work occurs.
        await call.approve(`Run the automation "${automation.name}"${worktree ? ` on "${worktree.name}"` : ''}`, key, call.requestHost !== undefined);
        const result = await call.page({ action: 'automation.run', automationId: automation.id, repoPath: worktree?.repo, worktreePath: worktree?.path });
        return { ...result, automation: automation.id };
    }
};
