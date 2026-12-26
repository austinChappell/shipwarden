import type { Dispatch, SetStateAction } from 'react';
import type { AgentMode } from '@shared/agent-modes';
import type { NoteTarget } from '@shared/code-note';
import type { PullRequest, RepoRef } from '@shared/github';
import type { ProjectsState } from '@shared/projects';
import type { RepoClones } from '@shared/repo-clones';
import { remoteHostOf } from '@shared/workspace-path';
import { agentForRepo, type AppSettings, type AgentDefinition, type RepoScript, withScript } from '@shared/settings';
import { AgentStartError } from '@shared/task-queue';
import { applyStartStatus, taskPrompt, type StartStatusResult, type Task, type TaskLink, type TaskStatus } from '@shared/tasks';
import { isOpenShell, openShellCount, type TerminalSession } from '@shared/terminal';
import { snoozeEnd, worktreeLabel, type CreatedWorktree, type HiddenWorktree, type Worktree } from '@shared/worktrees';
import { confirmDialog, promptDialog } from '../components/ConfirmDialog';
import { showContextMenu } from '../components/ContextMenu';
import type { GraphWorktreeStart } from '../components/GitGraphView';
import type { NewWorktreeRequest } from '../components/NewWorktreeDialog';
import type { TaskStatusOptions } from '../components/task-status-choice';
import { documents } from '../editor/documents';
import { loadHostList } from '../hosts/host-queries';
import { agentStateStore, withAgentStore } from '../terminal/agent-state-store';
import { terminalPool } from '../terminal/terminal-pool';
import { withoutKey, type ExtraTab } from './tabs';
import type { MainView } from './views';
import {
    errorText,
    linkWorktreeChoice,
    linkWorktreeMenuItems,
    removeWorktreeDialog,
    sameRepoRef,
    snoozeChoice,
    teardownFailure,
    withHiddenWorktree,
    withRepoScripts,
    withWorktreeName,
    worktreeMenuItems
} from './worktree-edits';
import { editorPositions } from '../editor/editor-positions';
import { outputActivity } from '../terminal/output-activity';
import { keyRoots, queryClient } from '../query-client';
import { cachedExternalEditor, openInEditorLabel, openInExternalEditor } from '../files/external-editor';
import { taskManagerKeys } from '../components/task-managers-cache';
import { listPatch, taskQueryKeys, type CachedDetail } from '../components/tasks/task-view-logic';
import { patchCachedTask } from '../components/tasks/use-task-list';
import { linkWorktreeToTask, linkMergedPullRequest, recordTaskStart, saveTaskLink, taskLinkOf } from './task-links';
import { taskBranchName } from './task-branch';
import { CreationInBackground, worktreeProgress } from './worktree-progress';
import {
    agentCountError,
    compareBranches,
    newCompareGroup,
    removeRunsDialog,
    runsToRemove,
    withKeptRun,
    type CompareGroup,
    type CompareRun
} from '@shared/agent-compare';
import { saveCompareGroup } from '../compare/compare-cache';
import { budgetWaitForAgents } from '../usage-budget';
import { startRebase } from '../git/rebase-actions';
import { knownRemoteOf, saveKnownRemote } from '../hosts/known-remotes';

const api = window.shipwarden;

/** A request for the New worktree dialog: the repository, and an optional start point. */
export interface NewWorktreeTarget {
    repo: string;
    start?: GraphWorktreeStart;
    /** A prompt for the agent of the new worktree. ShipWarden sends it after it creates the worktree. */
    prompt?: string;
    /** The task that the new worktree works on. The dialog suggests a branch for it. */
    task?: TaskStart;
}

/** A task and its connection, for a new worktree that works on the task. */
export interface TaskStart {
    task: Task;
    connectionId: string;
    pluginId: string;
}

interface Options {
    appSettings: AppSettings;
    setAppSettings: (settings: AppSettings) => void;
    activeProjectId: string | undefined;
    /** All projects. Undefined while they load. */
    projects: ProjectsState | undefined;
    /** Makes a project active. With `keepView`, the main view does not change. */
    switchProject: (id: string, keepView?: boolean) => Promise<void>;
    repos: string[];
    worktreesByRepo: Record<string, Worktree[]>;
    worktrees: Worktree[];
    refreshWorktrees: (repo: string) => Promise<Worktree[]>;
    sessions: TerminalSession[];
    setSessions: Dispatch<SetStateAction<TerminalSession[]>>;
    links: Record<string, TaskLink>;
    openFiles: Record<string, string[]>;
    setOpenFiles: Dispatch<SetStateAction<Record<string, string[]>>>;
    setExtraTabs: Dispatch<SetStateAction<Record<string, ExtraTab[]>>>;
    selectedPath: string | undefined;
    setSelectedPath: (path: string | undefined) => void;
    setMainView: (view: MainView) => void;
    setNewWorktree: (target: NewWorktreeTarget) => void;
    setTaskOpen: (request: { connectionId: string; taskId: string; nonce: number }) => void;
    /** Opens the dialog that links a worktree to a task. */
    setLinkTaskOpen: (worktree: Worktree) => void;
    /** The name of a repository in the UI. */
    repoLabel: (repo: string) => string;
    startTerminal: (worktree: Worktree, target: 'shell' | 'agent' | AgentDefinition) => Promise<TerminalSession | undefined>;
    sendToAgent: (prompt: string, worktree?: Worktree, target?: NoteTarget, onSession?: (session: TerminalSession) => void) => Promise<void>;
    /** Sends a prompt to an agent without a banner and without a change of the selected tab. See `useAgentActions`. */
    promptAgent: (
        worktree: Pick<Worktree, 'path'>,
        prompt: string,
        target?: { sessionId?: string; agentId?: string; repoPath?: string; mode?: AgentMode; model?: string }
    ) => Promise<TerminalSession>;
    prepareWorktree: (repoPath: string, worktree: CreatedWorktree) => Promise<void>;
    /** Shows the worktree with the Changes tab of the right panel. */
    showChanges: (path: string) => void;
    setError: (error: string | undefined) => void;
}

/** The actions that create, change and remove worktrees, and that start work on a task. */
export function useWorktreeActions(options: Options) {
    const { appSettings, setAppSettings, links, selectedPath, setSelectedPath, setMainView, refreshWorktrees, setError } = options;

    /** Sets or removes (with an empty name) the display name of a worktree. */
    const setWorktreeName = async (path: string, name: string | undefined) => {
        setAppSettings(await api.settings.update({ worktreeNames: withWorktreeName(appSettings.worktreeNames, path, name) }));
    };

    /**
     * Hides a worktree in the sidebar, or shows it again with `undefined`. With `until`, the worktree is snoozed and
     * shows again at that time. The worktree stays on disk. The update also removes the snoozes that ended.
     */
    const setWorktreeHidden = async (path: string, hidden: HiddenWorktree | undefined) => {
        setAppSettings(await api.settings.update({ hiddenWorktrees: withHiddenWorktree(appSettings.hiddenWorktrees, path, hidden, Date.now()) }));
    };

    /** Saves the scripts of a repository. An empty list removes the scripts from its settings. */
    const saveScripts = async (repoPath: string, scripts: RepoScript[]) => {
        setAppSettings(await api.settings.update({ repos: withRepoScripts(appSettings.repos, repoPath, scripts) }));
    };

    /** Adds a script to a repository, or changes the script with the same ID. */
    const saveScript = (repoPath: string, script: RepoScript) => saveScripts(repoPath, withScript(appSettings.repos[repoPath]?.scripts ?? [], script));

    /**
     * Moves a task to the status with the name `wanted` (without case). Returns the result. Throws when a request fails.
     * The cached lists and details show the new status before the request ends. A failure puts the old status back.
     */
    const moveTaskToStatus = async (task: Task, connectionId: string, wanted: string): Promise<StartStatusResult> => {
        // The settings page and the Tasks view use the same cache entries, so a fresh copy does not load again.
        const source = await queryClient.fetchQuery({
            queryKey: taskQueryKeys.source(connectionId),
            queryFn: () => api.tasks.source(connectionId)
        });
        const listKey = [...keyRoots.tasks, 'list', connectionId];
        let moving = false;
        try {
            return await applyStartStatus(
                task,
                wanted,
                source.capabilities,
                <T>(method: string, params: unknown) => api.tasks.request(connectionId, method, params) as Promise<T>,
                {
                    onMoving: status => {
                        moving = true;
                        // A list that loads now must not put the old status back.
                        void queryClient.cancelQueries({ queryKey: listKey });
                        patchCachedTask(queryClient, connectionId, task.id, { status });
                    },
                    onMoved: updated => {
                        if (updated) {
                            patchCachedTask(queryClient, connectionId, task.id, listPatch(updated));
                        } else {
                            // The plugin sent no task, so the cache cannot know the other changes. Load the data again.
                            void queryClient.invalidateQueries({ queryKey: listKey });
                            void queryClient.invalidateQueries({ queryKey: taskQueryKeys.detail(connectionId, task.id) });
                        }
                    }
                }
            );
        } catch (err) {
            if (moving) patchCachedTask(queryClient, connectionId, task.id, { status: task.status });
            throw err;
        }
    };

    /** The task manager connections. The settings page and the Tasks view use the same cache entry. */
    const taskConnections = () => queryClient.fetchQuery({ queryKey: taskManagerKeys.allConnections, queryFn: () => api.tasks.connections() });

    /**
     * Moves a task to the start status of its connection (Settings › Task managers), for example "in progress".
     * `status` replaces the start status: a status name, or null to keep the status of the task.
     * The worktree and the agent do not wait for it. A failure shows as an error, and the task keeps its status.
     */
    const moveTaskToStartStatus = async (task: Task, connectionId: string, status?: string | null) => {
        if (status === null) return;
        let wanted: string | undefined = status;
        try {
            wanted ??= (await taskConnections()).find(item => item.id === connectionId)?.startStatus;
            if (!wanted) return;
            await moveTaskToStatus(task, connectionId, wanted);
        } catch (err) {
            setError(`${task.key ?? task.title} did not move to "${wanted}": ${errorText(err)}`);
        }
    };

    /**
     * The statuses of a task and the start status of its connection, for the "Task status" field of the New worktree
     * dialog. The statuses come from the cached details of the task when the Tasks view loaded them. A task manager
     * that cannot change the status gives no statuses.
     */
    const taskStatusOptions = async ({ task, connectionId }: TaskStart): Promise<TaskStatusOptions> => {
        const [source, connections] = await Promise.all([
            queryClient.fetchQuery({ queryKey: taskQueryKeys.source(connectionId), queryFn: () => api.tasks.source(connectionId) }),
            taskConnections()
        ]);
        const startStatus = connections.find(item => item.id === connectionId)?.startStatus;
        if (!source.capabilities.update || !source.capabilities.statuses) return { statuses: [], current: task.status, startStatus };
        const cached = queryClient.getQueryData<CachedDetail>(taskQueryKeys.detail(connectionId, task.id))?.statuses;
        const statuses = cached?.length ? cached : ((await api.tasks.request(connectionId, 'tasks/statuses', { id: task.id })) as TaskStatus[]);
        return { statuses, current: task.status, startStatus };
    };

    /**
     * Starts the work on a task in a new worktree: links the worktree to the task, and moves the task to its start
     * status. `status` replaces the start status (see `moveTaskToStartStatus`). With `agentName`, the agent stats log
     * gets the start. The worktree and the agent do not wait for the status.
     */
    const beginTaskWork = async (worktreePath: string, start: TaskStart, status?: string | null, agentName?: string) => {
        const { task, connectionId, pluginId } = start;
        if (agentName) recordTaskStart(worktreePath, task, agentName);
        await saveTaskLink(queryClient, worktreePath, taskLinkOf(task, connectionId, pluginId));
        void moveTaskToStartStatus(task, connectionId, status);
    };

    /**
     * Starts work on a task: opens the New worktree dialog for the task. The dialog suggests a branch from the branch
     * template. When the dialog creates the worktree, `createWorktree` links it to the task and sends the task to the agent.
     */
    const startTask = async (task: Task, connectionId: string, pluginId: string, repoPath: string) => {
        options.setNewWorktree({ repo: repoPath, task: { task, connectionId, pluginId } });
    };

    /** Makes the branch name for a task from the branch template of the settings. See `taskBranchName`. */
    const suggestTaskBranch = (task: Task, repoPath: string) => taskBranchName(task, repoPath, appSettings.worktrees.branchTemplate);

    /**
     * Starts work on a task for an automation: the same steps as `startTask`, but the selected worktree and the view do
     * not change. `prompt` replaces the default task prompt. `model` replaces the model of the agent, and `branchName`
     * replaces the branch from the branch template. With `reuse`, the task uses the worktree that an earlier try made on
     * `branchName`. Returns the new worktree and the agent session. Throws an `AgentStartError` when the worktree is ready,
     * but the agent did not get the prompt.
     */
    const startTaskQuietly = async (
        task: Task,
        connectionId: string,
        pluginId: string,
        repoPath: string,
        prompt: (branch: string) => string,
        agentId?: string,
        mode?: AgentMode,
        model?: string,
        branchName?: string,
        reuse?: boolean
    ): Promise<{ worktree: CreatedWorktree; session: TerminalSession }> => {
        const branch = branchName ?? (await suggestTaskBranch(task, repoPath)).branch;
        const agentName = (agentId ? appSettings.agents.find(agent => agent.id === agentId) : undefined)?.name ?? agentForRepo(appSettings, repoPath).name;
        const worktree = await createTaskWorktree(task, connectionId, pluginId, repoPath, branch, agentName, reuse);
        void moveTaskToStartStatus(task, connectionId);
        try {
            const session = await options.promptAgent(worktree, prompt(branch), {
                agentId,
                repoPath,
                mode: modeOf(worktree, mode, reuse),
                ...(model ? { model } : {})
            });
            return { worktree, session };
        } catch (error) {
            throw new AgentStartError(error, branch);
        }
    };

    /**
     * Makes a worktree on a new branch. With `reuse`, it first looks for a worktree on the branch: the link to an SSH host
     * can drop during a start, and the host can still make the worktree.
     */
    const makeWorktree = async (repoPath: string, branch: string, reuse: boolean): Promise<CreatedWorktree> => {
        const existing = reuse ? (await api.worktrees.list(repoPath)).find(item => item.branch === branch && !item.isMain) : undefined;
        return existing ? { ...existing, copied: [] } : api.worktrees.create({ repoPath, branch });
    };

    /** The mode for the prompt. An agent that an earlier try started runs in its mode already. */
    const modeOf = (worktree: Worktree, mode: AgentMode | undefined, reuse = false) =>
        reuse && options.sessions.some(session => session.worktreePath === worktree.path && session.isAgent && !session.exited) ? undefined : mode;

    /**
     * Makes a worktree on a new branch for a task, runs the setup of the repository, and links the worktree to the task.
     * Throws an `AgentStartError` when a step after the worktree fails.
     */
    const createTaskWorktree = async (
        task: Task,
        connectionId: string,
        pluginId: string,
        repoPath: string,
        branch: string,
        agentName: string,
        reuse = false
    ): Promise<CreatedWorktree> => {
        const worktree = await makeWorktree(repoPath, branch, reuse);
        try {
            recordTaskStart(worktree.path, task, agentName);
            await options.prepareWorktree(repoPath, worktree);
            await saveTaskLink(queryClient, worktree.path, taskLinkOf(task, connectionId, pluginId));
            await refreshWorktrees(repoPath);
            return worktree;
        } catch (error) {
            throw new AgentStartError(error, branch);
        }
    };

    /**
     * Starts work on a task with several agents. Each agent gets its own worktree on the task branch with the agent at
     * the end. The worktrees use the same steps as `startTaskQuietly`. The comparison goes into the compare store.
     * The view does not change. When a worktree fails, the worktrees before it stay in the comparison, and the
     * function throws the error.
     */
    const startCompare = async (task: Task, connectionId: string, pluginId: string, repoPath: string, agentIds: string[]) => {
        const agents = agentIds.map(id => appSettings.agents.find(agent => agent.id === id)).filter((agent): agent is AgentDefinition => !!agent);
        const countError = agentCountError(agents.length);
        if (countError) throw new Error(countError);
        // The dialog waits for the budget already. This check covers a reset of the usage data while the dialog is open.
        const wait = budgetWaitForAgents(agents);
        if (wait) throw new Error(wait);
        const { branch: base } = await suggestTaskBranch(task, repoPath);
        const branches = compareBranches(base, agents);
        const runs: CompareRun[] = [];
        let failure: unknown;
        for (const [index, agent] of agents.entries()) {
            try {
                const worktree = await createTaskWorktree(task, connectionId, pluginId, repoPath, branches[index], agent.name);
                runs.push({ agentId: agent.id, agentName: agent.name, branch: branches[index], worktreePath: worktree.path });
            } catch (err) {
                failure = err;
                break;
            }
        }
        if (runs.length > 0) {
            const compareTask = { connectionId, pluginId, taskId: task.id, ...(task.key ? { key: task.key } : {}), title: task.title };
            await saveCompareGroup(newCompareGroup(repoPath, compareTask, runs, Date.now()));
            void moveTaskToStartStatus(task, connectionId);
            // The agents start at the same time. An agent can show a question, for example about folder trust. The
            // user answers it in the agent tab.
            for (const run of runs) {
                void options
                    .promptAgent({ path: run.worktreePath }, taskPrompt(task, run.branch), { agentId: run.agentId, repoPath })
                    .catch(err => setError(`${run.agentName}: ${errorText(err)}`));
            }
        }
        if (failure) throw failure;
    };

    /**
     * Keeps one run of a comparison. Then ShipWarden asks to remove the worktrees of the other runs. The branches stay.
     * A worktree that git refuses to remove (for example with uncommitted changes) stays, and an error shows.
     */
    const keepCompareRun = async (group: CompareGroup, worktreePath: string) => {
        const kept = await saveCompareGroup(withKeptRun(group, worktreePath, Date.now()));
        const worktrees = options.worktreesByRepo[kept.repoPath] ?? (await refreshWorktrees(kept.repoPath));
        const others = runsToRemove(kept, new Set(worktrees.map(worktree => worktree.path)));
        if (!others.length) return;
        const hasTeardown = !!appSettings.repos[kept.repoPath]?.worktrees?.teardownScript;
        if (!(await confirmDialog({ ...removeRunsDialog(others, hasTeardown), danger: true }))) return;
        const failed: string[] = [];
        for (const run of others) {
            const worktree = worktrees.find(item => item.path === run.worktreePath);
            try {
                if (!worktree) throw new Error('The worktree is not in the list.');
                await removeWorktreeQuietly(kept.repoPath, worktree, false);
            } catch (err) {
                failed.push(`${run.agentName}: ${errorText(err)}`);
            }
        }
        if (failed.length) setError(`Some worktrees stay. ${failed.join(' ')}`);
    };

    /**
     * Makes a worktree with a new branch from the newest default branch, and sends the prompt to a new agent in it.
     * For a scheduled automation. The selected worktree and the view do not change.
     */
    const startInNewWorktree = async (
        repoPath: string,
        branch: string,
        prompt: string,
        agentId?: string,
        mode?: AgentMode,
        model?: string,
        reuse = false
    ): Promise<{ worktree: CreatedWorktree; session: TerminalSession }> => {
        const worktree = await makeWorktree(repoPath, branch, reuse);
        await options.prepareWorktree(repoPath, worktree);
        await refreshWorktrees(repoPath);
        const session = await options.promptAgent(worktree, prompt, { agentId, repoPath, mode: modeOf(worktree, mode, reuse), ...(model ? { model } : {}) });
        return { worktree, session };
    };

    /**
     * Opens a worktree for the head branch of a pull request from the Review view. A worktree that has the branch opens.
     * Else the New worktree dialog opens on the remote branch.
     * When the active project does not have the repository, ShipWarden makes the first project that has it active.
     * With a prompt, ShipWarden sends the prompt to the agent of the worktree. For a new worktree, it sends the prompt after the dialog creates it.
     * With a prompt and `onAgent`, a worktree that has the branch does not open. The view stays, and `onAgent` gets the
     * agent session, for example for the agent drawer of the Review view.
     */
    const openPullRequestWorktree = async (
        repo: RepoRef,
        pr: Pick<PullRequest, 'headRefName'>,
        prompt?: string,
        onAgent?: (session: TerminalSession) => void
    ) => {
        const found = await findRepoPath(repo);
        if (!found) {
            setError(`No project has a repository with ${repo.owner}/${repo.name} as its "origin" remote. Add a clone of it to a project.`);
            return;
        }
        const { projectId, repoPath } = found;
        let worktrees = options.worktreesByRepo[repoPath];
        if (projectId !== options.activeProjectId) {
            await options.switchProject(projectId, true);
            // The worktree list of this render is for the old project.
            worktrees = await refreshWorktrees(repoPath);
        }
        const existing = worktrees?.find(worktree => worktree.branch === pr.headRefName);
        if (existing && prompt && onAgent) {
            await options.sendToAgent(prompt, existing, undefined, onAgent);
            return;
        }
        if (existing) {
            setSelectedPath(existing.path);
            setMainView('worktree');
            if (prompt) await options.sendToAgent(prompt, existing);
            return;
        }
        options.setNewWorktree({ repo: repoPath, start: { remote: `origin/${pr.headRefName}` }, ...(prompt ? { prompt } : {}) });
    };

    /**
     * Finds the repository folder with the GitHub repository as its "origin" remote. The active project comes first.
     * Then the other projects come in their order. Returns undefined when no project has the repository.
     */
    const findRepoPath = async (repo: RepoRef): Promise<{ projectId: string; repoPath: string } | undefined> => {
        for (const candidate of repoCandidates()) {
            if (await isCloneOf(candidate.repoPath, repo)) return candidate;
        }
        return undefined;
    };

    /**
     * Finds all repository folders with the GitHub repository as their "origin" remote, on this Mac and on the SSH
     * hosts, in the order of `findRepoPath`. A folder is in the result one time, with the first project that has it.
     */
    const findRepoPaths = async (repo: RepoRef): Promise<RepoClones> => {
        const candidates = repoCandidates().filter((candidate, index, list) => list.findIndex(item => item.repoPath === candidate.repoPath) === index);
        const matches = await Promise.all(candidates.map(candidate => isCloneOf(candidate.repoPath, repo)));
        return {
            clones: candidates.filter((_candidate, index) => matches[index] === true),
            unchecked: candidates.filter((_candidate, index) => matches[index] === undefined)
        };
    };

    /** The repositories of the projects with their project. The active project comes first. */
    const repoCandidates = (): { projectId: string; repoPath: string }[] => {
        const active = options.activeProjectId;
        const projects = options.projects?.projects ?? [];
        return [
            ...(active ? options.repos.map(repoPath => ({ projectId: active, repoPath })) : []),
            ...projects.filter(project => project.id !== active).flatMap(project => project.repos.map(repoPath => ({ projectId: project.id, repoPath })))
        ];
    };

    /**
     * True when the "origin" remote of the folder is the repository. The result stays in the cache. A folder on an SSH
     * host that is not connected or does not answer uses the last known remote of the folder. Only a read that worked
     * saves a remote. Undefined when ShipWarden could not check the folder and never read its remote.
     */
    const isCloneOf = async (repoPath: string, repo: RepoRef): Promise<boolean | undefined> => {
        const queryKey = [...keyRoots.repoOf, repoPath];
        const known = queryClient.getQueryData<RepoRef | null>(queryKey);
        if (known) return sameRepoRef(known, repo);
        const host = remoteHostOf(repoPath);
        const hostDown = async () => {
            const status = (await loadHostList().catch(() => undefined))?.find(item => item.config.id === host);
            return !!status && status.connection !== 'connected';
        };
        // A folder on a host that is not connected uses its last known remote. So a folder that is not a clone does not
        // stop the work on a clone of this Mac.
        const offline = (): boolean | undefined => {
            const saved = knownRemoteOf(repoPath);
            return saved === undefined ? undefined : sameRepoRef(saved, repo);
        };
        if (host && (await hostDown())) return offline();
        let remote: RepoRef | null;
        try {
            // For a folder on a host, a "no remote" in the cache can be old: read the remote again.
            remote = await queryClient.fetchQuery({ queryKey, queryFn: () => api.github.repoOf(repoPath), ...(host ? { staleTime: 0 } : {}) });
        } catch {
            // The main process rejects only for a folder on a host that did not answer. The link can be down while the
            // last known state is "connected". The saved remote does not change.
            if (host) return offline();
            remote = null;
        }
        if (host) saveKnownRemote(repoPath, remote);
        return sameRepoRef(remote, repo);
    };

    /**
     * Creates the worktree of the New worktree dialog: its branch, start point, display name, and agent. With a task, the
     * worktree works on the task, the same as `startTaskQuietly`. With a prompt, ShipWarden sends the prompt to an agent of
     * the new worktree, also when "startAgent" is false.
     *
     * With `request.progressId`, `worktreeProgress` gets each step. The user can close the dialog before the end with
     * "Notify me when ready". Then the creation continues: it does not open the worktree, a notice shows the progress, and
     * at the end this function throws `CreationInBackground`, so that the caller does not close a dialog again.
     */
    const createWorktree = async (repoPath: string, request: NewWorktreeRequest, prompt?: string, start?: TaskStart) => {
        const id = request.progressId;
        if (id) worktreeProgress.start(id, repoPath, request.branch);
        const inBackground = () => !!id && worktreeProgress.isBackground(id);
        try {
            const worktree = await api.worktrees.create({
                repoPath,
                branch: request.branch,
                ...(request.baseRef ? { baseRef: request.baseRef } : {}),
                ...(request.trackRef ? { trackRef: request.trackRef } : {}),
                ...(id ? { progressId: id } : {})
            });
            if (request.name) await setWorktreeName(worktree.path, request.name);
            if (start) {
                const agentName = prompt || request.startAgent ? agentForRepo(appSettings, repoPath).name : undefined;
                await beginTaskWork(worktree.path, start, request.taskStatus, agentName);
                if (!prompt && request.startAgent) prompt = taskPrompt(start.task, request.branch);
            }
            await refreshWorktrees(repoPath);
            // In the background, the user works on something else. Do not move the user to the new worktree.
            if (!inBackground()) {
                // A task can start in a repository of another project. Show the project of the repository.
                if (!options.repos.includes(repoPath)) {
                    const owner = options.projects?.projects.find(project => project.repos.includes(repoPath));
                    if (owner && owner.id !== options.activeProjectId) await options.switchProject(owner.id);
                }
                setSelectedPath(worktree.path);
                // The dialog can open from the Review view or the commit graph. The new worktree shows in all cases.
                setMainView('worktree');
            }
            if (id && appSettings.repos[repoPath]?.worktrees?.setupScript) worktreeProgress.step(id, 'setup');
            await options.prepareWorktree(repoPath, worktree);
            // Do not wait for the prompt. The agent can show a question, for example a folder trust question. The user must
            // answer it in the agent tab, and the open dialog blocks that tab. The dialog closes when this function returns.
            // The worktree list of this render does not have the new worktree. Thus give the agent of the repository here.
            // Else the global default agent starts.
            const agent = agentForRepo(appSettings, repoPath);
            if (prompt) void options.sendToAgent(prompt, worktree, { kind: 'new', agentId: agent.id }).catch(err => setError(errorText(err)));
            else if (request.startAgent) {
                if (id) worktreeProgress.step(id, 'agent');
                await options.startTerminal(worktree, agent);
            }
            const background = inBackground();
            if (id) worktreeProgress.finish(id, worktree);
            if (background) throw new CreationInBackground();
        } catch (err) {
            if (err instanceof CreationInBackground) throw err;
            if (id) worktreeProgress.fail(id, errorText(err));
            throw err;
        }
    };

    const renameWorktree = async (worktree: Worktree) => {
        const name = await promptDialog({
            title: 'Rename the worktree',
            message: `The sidebar shows this name. The branch "${worktree.branch ?? worktree.head.slice(0, 7)}" does not change. An empty name shows the branch again.`,
            value: appSettings.worktreeNames?.[worktree.path] ?? '',
            placeholder: worktree.branch ?? 'Name',
            confirmLabel: 'Rename'
        });
        if (name === undefined) return;
        try {
            await setWorktreeName(worktree.path, name);
        } catch (err) {
            setError(errorText(err));
        }
    };

    /**
     * Removes the state of a removed worktree from the page: its terminals, files, tabs, task link, name and hidden state.
     * Selects another worktree when the removed worktree was selected.
     */
    const forgetWorktree = async (repoPath: string, worktree: Worktree) => {
        options.sessions
            .filter(session => session.worktreePath === worktree.path)
            .forEach(session => {
                terminalPool.dispose(session.id);
                agentStateStore.delete(session.id);
                outputActivity.delete(session.id);
            });
        options.setSessions(list => list.filter(session => session.worktreePath !== worktree.path));
        (options.openFiles[worktree.path] ?? []).forEach(path => documents.close(worktree.path, path));
        editorPositions.forget(worktree.path);
        options.setExtraTabs(map => withoutKey(map, worktree.path));
        const link = links[worktree.path];
        if (link) {
            // The link of the merged pull request keeps the progress of the task. A failure must not stop the removal.
            await linkMergedPullRequest(queryClient, repoPath, worktree, link).catch(() => undefined);
            // The worktree is gone, but its work on the task stays real, so the pull request links stay.
            await saveTaskLink(queryClient, worktree.path, null, { keepPullRequests: true });
        }
        options.setOpenFiles(map => withoutKey(map, worktree.path));
        if (appSettings.worktreeNames?.[worktree.path]) await setWorktreeName(worktree.path, undefined);
        if (appSettings.hiddenWorktrees?.[worktree.path]) await setWorktreeHidden(worktree.path, undefined);
        const list = await refreshWorktrees(repoPath);
        if (selectedPath === worktree.path) {
            setSelectedPath(list[0]?.path ?? options.worktrees.find(item => item.path !== worktree.path)?.path);
        }
    };

    /**
     * Removes a worktree for an automation, without questions. Git refuses a worktree with uncommitted changes, and a
     * failed teardown script stops the removal. With `deleteBranch`, a merged local branch goes away too. A branch that
     * is not merged stays. `mergedHead` is the head commit of the merged pull request of the branch. A branch at this
     * commit goes away also after a squash merge. Returns a message for the run history. Throws an error with a message.
     */
    const removeWorktreeQuietly = async (repoPath: string, worktree: Worktree, deleteBranch: boolean, mergedHead?: string): Promise<string> => {
        const result = await api.worktrees.remove(repoPath, worktree.path);
        if (result.teardownFailed) {
            throw new Error(`${teardownFailure(result.teardownFailed).title} The worktree stays.`);
        }
        await forgetWorktree(repoPath, worktree);
        if (!deleteBranch || !worktree.branch) return 'Removed the worktree.';
        const deleted = await api.worktrees.deleteBranch(repoPath, worktree.branch, false, mergedHead);
        return deleted.notMerged
            ? `Removed the worktree. The branch "${worktree.branch}" has commits that are not merged, so it stays.`
            : `Removed the worktree and the branch "${worktree.branch}".`;
    };

    /**
     * Removes a worktree. With `deleteBranch`, the local branch is deleted after the worktree. Git refuses a branch with
     * commits that are not merged, so ShipWarden asks before it forces the delete. The remote branch stays. With
     * `force`, git removes the worktree also with uncommitted changes, untracked files or a lock, and git deletes the
     * branch without a question, also with commits that are not merged.
     */
    const removeWorktree = async (repoPath: string, worktree: Worktree, removeOptions: { deleteBranch?: boolean; force?: boolean } = {}) => {
        const name = appSettings.worktreeNames?.[worktree.path] ?? worktree.branch ?? worktree.path;
        const branch = removeOptions.deleteBranch ? worktree.branch : undefined;
        const force = removeOptions.force === true;
        const hasTeardown = !!appSettings.repos[repoPath]?.worktrees?.teardownScript;
        if (!(await confirmDialog({ ...removeWorktreeDialog(name, branch, hasTeardown, force), danger: true }))) {
            return;
        }
        try {
            const result = await api.worktrees.remove(repoPath, worktree.path, { force });
            if (result.teardownFailed) {
                const { title, tail } = teardownFailure(result.teardownFailed);
                if (
                    !(await confirmDialog({
                        title,
                        message: 'Remove the worktree anyway?',
                        detail: tail,
                        confirmLabel: 'Remove anyway',
                        danger: true
                    }))
                ) {
                    return;
                }
                await api.worktrees.remove(repoPath, worktree.path, { skipTeardown: true, force });
            }
            await forgetWorktree(repoPath, worktree);
            if (branch && force) {
                // The force removal also forces the branch delete. The dialog told that unmerged commits are lost.
                await api.worktrees.deleteBranch(repoPath, branch, true);
            } else if (branch) {
                const deleted = await api.worktrees.deleteBranch(repoPath, branch);
                if (
                    deleted.notMerged &&
                    (await confirmDialog({
                        title: `The branch "${branch}" has commits that are not merged into another branch.`,
                        message: 'Delete the branch anyway? The commits are then lost, unless the remote branch has them.',
                        confirmLabel: 'Delete branch',
                        danger: true
                    }))
                ) {
                    await api.worktrees.deleteBranch(repoPath, branch, true);
                }
            }
        } catch (err) {
            setError(errorText(err));
        }
    };

    /** Opens the task of a worktree in the Tasks view, with the task manager of the task selected. */
    const openLinkedTask = (worktreePath: string) => {
        const link = links[worktreePath];
        if (!link) return;
        options.setTaskOpen({ connectionId: link.connectionId ?? link.pluginId, taskId: link.taskId, nonce: Date.now() });
        setMainView('tasks');
    };

    /**
     * Links a worktree to a task. The link replaces the old task of the worktree, and the task loses its link to
     * another worktree.
     */
    const linkTask = async (worktreePath: string, task: Task, connectionId: string, pluginId: string) => {
        await linkWorktreeToTask(queryClient, links, worktreePath, taskLinkOf(task, connectionId, pluginId));
    };

    /** Removes the task link of a worktree. The task and the worktree stay. */
    const unlinkTask = async (worktreePath: string) => {
        await saveTaskLink(queryClient, worktreePath, null);
    };

    /**
     * The worktrees of each repository of all projects. The active project uses the lists of the sidebar. The lists of
     * the other projects load from git. A list that fails to load is empty.
     */
    const allWorktreesByRepo = async (): Promise<Record<string, Worktree[]>> => {
        const repos = [...new Set((options.projects?.projects ?? []).flatMap(project => project.repos))];
        const entries = await Promise.all(
            repos.map(async repo => [repo, options.worktreesByRepo[repo] ?? (await api.worktrees.list(repo).catch(() => []))] as const)
        );
        return Object.fromEntries(entries);
    };

    /**
     * Shows a menu under `anchor` with three levels: project › repository › worktree. Links the chosen worktree to the
     * task. The link replaces the old task of that worktree.
     */
    const chooseWorktreeForTask = async (task: Task, connectionId: string, pluginId: string, anchor: Element) => {
        const byRepo = await allWorktreesByRepo();
        const items = linkWorktreeMenuItems(
            options.projects?.projects ?? [],
            options.activeProjectId,
            byRepo,
            appSettings.worktreeNames,
            links,
            options.repoLabel
        );
        const path = linkWorktreeChoice(await showContextMenu(items, anchor));
        if (path) await linkTask(path, task, connectionId, pluginId);
    };

    /**
     * Shows a worktree of any project. When the worktree is in another project, that project becomes active first,
     * so the worktree is in the sidebar.
     */
    const showAnyWorktree = async (path: string) => {
        if (!options.worktrees.some(worktree => worktree.path === path)) {
            const byRepo = await allWorktreesByRepo();
            const owner = options.projects?.projects.find(project => project.repos.some(repo => byRepo[repo]?.some(worktree => worktree.path === path)));
            if (owner && owner.id !== options.activeProjectId) await options.switchProject(owner.id);
        }
        setSelectedPath(path);
        setMainView('worktree');
    };

    /**
     * Closes the shell tabs of a worktree after the user agrees. Agent tabs and shells with an agent in them stay open.
     * Each tab closes when the exit event of its session gets to the page.
     */
    const closeShells = async (worktree: Worktree) => {
        const shells = withAgentStore(options.sessions).filter(session => session.worktreePath === worktree.path && isOpenShell(session));
        if (!shells.length) return;
        const count = shells.length === 1 ? '1 shell' : `${shells.length} shells`;
        const ok = await confirmDialog({
            title: `Close ${count} in "${worktreeLabel(worktree, appSettings.worktreeNames)}"?`,
            message: 'The commands that run in them stop. Agent tabs stay open.',
            confirmLabel: 'Close',
            danger: true
        });
        if (!ok) return;
        const results = await Promise.allSettled(shells.map(session => api.terminals.kill(session.id)));
        const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failed) setError(errorText(failed.reason));
    };

    /** The context menu of a worktree in the sidebar. */
    const worktreeMenu = async (repoPath: string, worktree: Worktree) => {
        const link = links[worktree.path];
        const shells = openShellCount(withAgentStore(options.sessions), worktree.path);
        const editorLabel = openInEditorLabel(cachedExternalEditor());
        const choice = await showContextMenu(
            worktreeMenuItems(worktree, link?.key, !!link, appSettings.hiddenWorktrees?.[worktree.path], Date.now(), shells, editorLabel)
        );
        if (choice === 'openInEditor') await openInExternalEditor(worktree.path).catch(err => setError(errorText(err)));
        if (choice === 'task') openLinkedTask(worktree.path);
        if (choice === 'linkTask') options.setLinkTaskOpen(worktree);
        if (choice === 'unlinkTask') await unlinkTask(worktree.path).catch(err => setError(errorText(err)));
        if (choice === 'rename') await renameWorktree(worktree);
        if (choice === 'rebase') {
            await startRebase(worktree.path, { onShowChanges: () => options.showChanges(worktree.path) }).catch(err => setError(errorText(err)));
        }
        if (choice === 'closeShells') await closeShells(worktree);
        try {
            if (choice === 'show') await setWorktreeHidden(worktree.path, undefined);
            if (choice === 'hide') await setWorktreeHidden(worktree.path, {});
            const option = snoozeChoice(choice);
            if (option) await setWorktreeHidden(worktree.path, { until: snoozeEnd(option, new Date()) });
        } catch (err) {
            setError(errorText(err));
        }
        if (choice === 'remove') await removeWorktree(repoPath, worktree);
        if (choice === 'removeBranch') await removeWorktree(repoPath, worktree, { deleteBranch: true });
        if (choice === 'forceRemoveBranch') await removeWorktree(repoPath, worktree, { deleteBranch: true, force: true });
    };

    return {
        startTask,
        suggestTaskBranch,
        startTaskQuietly,
        startCompare,
        keepCompareRun,
        startInNewWorktree,
        moveTaskToStatus,
        taskStatusOptions,
        beginTaskWork,
        createWorktree,
        openPullRequestWorktree,
        findRepoPath,
        findRepoPaths,
        removeWorktree,
        removeWorktreeQuietly,
        saveScripts,
        saveScript,
        openLinkedTask,
        linkTask,
        unlinkTask,
        chooseWorktreeForTask,
        showAnyWorktree,
        worktreeMenu
    };
}
