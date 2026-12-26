import { isRemoteWorkspacePath, onSameHost } from '@shared/workspace-path';
import type { Dispatch, SetStateAction } from 'react';
import type { NoteTarget } from '@shared/code-note';
import { agentModeLabel, agentStartCommand, claudeModeOnScreen, SHIFT_TAB, type AgentMode } from '@shared/agent-modes';
import { unavailableModelNotice } from '@shared/agent-models';
import { agentProgramOf } from '@shared/agent-programs';
import type { CheckRun, RepoTarget } from '@shared/github';
import { agentForRepo, type AgentDefinition, type AppSettings, type RepoScript } from '@shared/settings';
import type { TerminalSession } from '@shared/terminal';
import { setupCommand } from '@shared/worktree-settings';
import type { CreatedWorktree, Worktree } from '@shared/worktrees';
import { agentStateStore } from '../terminal/agent-state-store';
import { terminalPool } from '../terminal/terminal-pool';
import { withAvailableModel } from './agent-models-query';
import { promptHostProblem } from '../hosts/host-queries';
import { bracketedPaste, checksPrompt, repoFolderName, showsAgentDialog } from '@shared/agent-text';
import { failedCheckLine, failedJobPrompt } from '../github/check-prompts';
import type { TabKey } from './tabs';
import { errorText } from './worktree-edits';

const api = window.shipwarden;

/**
 * True when the agent that gets the prompt runs on an SSH host. An agent on a host cannot read a log file of this Mac.
 * `agentPath` gives the clone or the worktree of the agent. Without it, the target is the worktree of the agent.
 */
async function agentOnHost(target: RepoTarget, agentPath?: () => Promise<string | undefined>): Promise<boolean> {
    const path = agentPath ? await agentPath() : typeof target === 'string' ? target : undefined;
    return !!path && isRemoteWorkspacePath(path);
}

/** The time that an agent can take to start before ShipWarden sends it a prompt. */
const AGENT_START_TIMEOUT_MS = 15_000;
const AGENT_QUIET_MS = 1200;
/** The time that ShipWarden waits for the user to answer a dialog of the agent. */
const AGENT_DIALOG_TIMEOUT_MS = 120_000;
/** The most Shift+Tab presses that ShipWarden sends to find a permission mode of Claude Code. */
const MAX_MODE_PRESSES = 6;

/**
 * Waits until a new terminal session prints output and then is quiet for a short time.
 * An agent such as Claude Code is then ready for input.
 */
function waitForQuietOutput(sessionId: string, timeout = AGENT_START_TIMEOUT_MS): Promise<void> {
    return new Promise(resolve => {
        let quietTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
            clearTimeout(quietTimer);
            clearTimeout(limit);
            unsubscribe();
            resolve();
        };
        const limit = setTimeout(finish, timeout);
        const unsubscribe = api.terminals.onData(id => {
            if (id === sessionId) {
                clearTimeout(quietTimer);
                quietTimer = setTimeout(finish, AGENT_QUIET_MS);
            }
        });
    });
}

/** The longest time that ShipWarden waits for the first state of a new agent after its output is quiet. */
const AGENT_STATE_TIMEOUT_MS = 10_000;

/** Waits until the agent hooks reported a state of a session. Returns false when no state comes in `timeout`. */
function waitForAgentState(sessionId: string, timeout: number): Promise<boolean> {
    const reported = () => agentStateStore.getSnapshot().has(sessionId);
    if (reported()) return Promise.resolve(true);
    return new Promise(resolve => {
        const finish = (value: boolean) => {
            clearTimeout(limit);
            unsubscribe();
            resolve(value);
        };
        const limit = setTimeout(() => finish(false), timeout);
        const unsubscribe = agentStateStore.subscribe(() => {
            if (reported()) finish(true);
        });
    });
}

/**
 * Waits until a new agent is ready for a prompt.
 * The output of the agent must be quiet. An agent with hooks also reports its first state (the SessionStart hook).
 * With this state, `submitPrompt` can make sure that the agent got the prompt. When several agents start at the same
 * time, the hook can come after the output is quiet. Then ShipWarden waits for the hook, and for quiet output again.
 * An agent without hooks reports no state. For it, the wait ends after `AGENT_STATE_TIMEOUT_MS`.
 */
async function waitForAgentStart(sessionId: string): Promise<void> {
    await waitForQuietOutput(sessionId);
    if (agentStateStore.getSnapshot().has(sessionId)) return;
    if (await waitForAgentState(sessionId, AGENT_STATE_TIMEOUT_MS)) {
        await waitForQuiet(sessionId, AGENT_QUIET_MS, 3000);
    }
}

/** The agent must be quiet for this time after a paste. Then it shows the full paste, and Enter submits it. */
const PASTE_QUIET_MS = 300;
/** The longest time that ShipWarden waits for the agent to show a paste. A long prompt can need more than a second. */
const PASTE_SHOWN_TIMEOUT_MS = 4000;
/** The time that ShipWarden waits for the hook that tells that the agent got the prompt. */
const SUBMIT_CONFIRM_MS = 2500;
/** The most Enter presses that ShipWarden sends to submit one prompt. */
const MAX_SUBMIT_PRESSES = 3;

/**
 * Waits until the output of a session is quiet for `quietMs` after a write. The wait ends also when the session sends
 * no output at all. `timeout` is the longest wait.
 */
function waitForQuiet(sessionId: string, quietMs: number, timeout: number): Promise<void> {
    return new Promise(resolve => {
        const finish = () => {
            clearTimeout(quietTimer);
            clearTimeout(limit);
            unsubscribe();
            resolve();
        };
        let quietTimer = setTimeout(finish, quietMs);
        const limit = setTimeout(finish, timeout);
        const unsubscribe = api.terminals.onData(id => {
            if (id === sessionId) {
                clearTimeout(quietTimer);
                quietTimer = setTimeout(finish, quietMs);
            }
        });
    });
}

/**
 * Waits for the hook that tells that the agent started a turn after the time `after`. Returns false when the hook does
 * not come in `timeout`.
 */
function waitForNewTurn(sessionId: string, after: number, timeout: number): Promise<boolean> {
    const started = () => {
        const update = agentStateStore.getSnapshot().get(sessionId);
        return !!update && update.at >= after && (update.newTurn === true || update.state === 'working');
    };
    if (started()) return Promise.resolve(true);
    return new Promise(resolve => {
        const finish = (value: boolean) => {
            clearTimeout(limit);
            unsubscribe();
            resolve(value);
        };
        const limit = setTimeout(() => finish(false), timeout);
        const unsubscribe = agentStateStore.subscribe(() => {
            if (started()) finish(true);
        });
    });
}

/**
 * Throws an error when the host of a path is not connected. An SSH host ignores input while it is not connected, so a
 * prompt goes nowhere, and no error tells the caller. The error lets a caller wait for the host or try again.
 */
async function assertPromptHost(path: string): Promise<void> {
    const problem = await promptHostProblem(path);
    if (problem) throw new Error(problem);
}

/**
 * Writes a prompt into the agent as a bracketed paste, and submits it with Enter. With `path`, the paste and each Enter
 * need a connected host (see `assertPromptHost`).
 * A long paste can take more than a second to show in the agent. An Enter before that does not submit the prompt. So
 * ShipWarden waits until the output of the agent is quiet, and then sends Enter.
 * An agent with hooks reports each prompt that it gets. When the report does not come, ShipWarden sends Enter again.
 * An Enter in an empty prompt does nothing, so a late report does no harm.
 */
export async function submitPrompt(sessionId: string, prompt: string, path?: string): Promise<void> {
    const before = agentStateStore.getSnapshot().get(sessionId);
    // Only an agent that reported a state has hooks. A busy agent queues the prompt and reports it later.
    const confirm = !!before && before.state !== 'working';
    if (path) await assertPromptHost(path);
    api.terminals.write(sessionId, bracketedPaste(prompt));
    await waitForQuiet(sessionId, PASTE_QUIET_MS, PASTE_SHOWN_TIMEOUT_MS);
    for (let press = 0; press < MAX_SUBMIT_PRESSES; press++) {
        // The link can drop during the paste. Then the host does not get the Enter.
        if (path) await assertPromptHost(path);
        const at = Date.now();
        api.terminals.write(sessionId, '\r');
        if (!confirm || (await waitForNewTurn(sessionId, at, SUBMIT_CONFIRM_MS))) return;
    }
}

/**
 * Returns the text of the screen of a session. The page has a terminal only for a session that it showed. For other
 * sessions, for example an agent that an automation started, the main process makes the screen from the output.
 */
export async function screenTextOf(sessionId: string): Promise<string | undefined> {
    return terminalPool.screenText(sessionId) ?? (await api.terminals.screenText(sessionId).catch(() => undefined));
}

/**
 * Puts a running Claude Code session in a permission mode. Claude Code goes to its next mode at each Shift+Tab, and its
 * status line shows the mode. Throws an error with a message when the mode does not come.
 */
async function switchClaudeMode(sessionId: string, mode: AgentMode): Promise<void> {
    for (let press = 0; press <= MAX_MODE_PRESSES; press++) {
        const screen = await screenTextOf(sessionId);
        if (screen === undefined) break;
        if (claudeModeOnScreen(screen) === mode) return;
        if (press === MAX_MODE_PRESSES) break;
        api.terminals.write(sessionId, SHIFT_TAB);
        await waitForQuietOutput(sessionId, 1500);
    }
    throw new Error(
        `ShipWarden did not put the agent in the mode "${agentModeLabel(mode)}". Claude Code shows a mode only when it is available. Check the mode in the agent tab.`
    );
}

/**
 * Waits until the agent screen shows no dialog. Calls `onDialog` one time when a dialog is visible.
 * Returns false when the dialog is still visible after the time limit.
 */
async function waitForNoDialog(sessionId: string, onDialog: () => void): Promise<boolean> {
    const deadline = Date.now() + AGENT_DIALOG_TIMEOUT_MS;
    let notified = false;
    while (Date.now() < deadline) {
        const screen = await screenTextOf(sessionId);
        if (screen !== undefined && !showsAgentDialog(screen)) {
            return true;
        }
        if (!notified) {
            notified = true;
            onDialog();
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
        // After the user answers, the agent redraws. Wait until its output is quiet again.
        await waitForQuietOutput(sessionId, 3000);
    }
    return false;
}

interface Options {
    sessions: TerminalSession[];
    setSessions: Dispatch<SetStateAction<TerminalSession[]>>;
    appSettings: AppSettings;
    selectedPath: string | undefined;
    /** The selected worktree. It is undefined until the worktree list has the selected path. */
    selected: Worktree | undefined;
    repoOfWorktree: (path: string) => string | undefined;
    activate: (worktreePath: string, tab: TabKey) => void;
    setError: (error: string | undefined) => void;
}

/** The actions that start terminals and agents, and that send prompts to agents. */
export function useAgentActions({ sessions, setSessions, appSettings, selectedPath, selected, repoOfWorktree, activate, setError }: Options) {
    const showSession = (session: TerminalSession) => {
        setSessions(list => (list.some(item => item.id === session.id) ? list : [...list, session]));
        if (session.worktreePath) {
            activate(session.worktreePath, `t:${session.id}`);
        }
    };

    /**
     * Starts a command in a new terminal tab of a worktree, and shows the tab.
     * On a failure, the error banner shows `failure` and the error text.
     * With `reportsCommandEnd`, a notification shows when the command ends.
     */
    const startCommand = async (worktreePath: string, title: string, command: string, failure: string, reportsCommandEnd = false) => {
        try {
            const session = await api.terminals.create({ cwd: worktreePath, worktreePath, title, command, reportsCommandEnd, cols: 120, rows: 32 });
            showSession(session);
            return session;
        } catch (err) {
            setError(`${failure}: ${errorText(err)}`);
            return undefined;
        }
    };

    /**
     * Starts a session in a worktree. "shell" starts a shell. "agent" shows the agent that runs in the worktree, or
     * starts the repository's agent (its own choice, else the default agent). An agent definition from the "+" menu
     * always starts a new session of that agent.
     */
    const startTerminal = async (worktree: Worktree, target: 'shell' | 'agent' | AgentDefinition): Promise<TerminalSession | undefined> => {
        const agent = target !== 'shell';
        const definition = typeof target === 'object' ? target : agentForRepo(appSettings, repoOfWorktree(worktree.path));
        if (target === 'agent') {
            const running = sessions.find(session => session.worktreePath === worktree.path && session.isAgent && !session.exited);
            if (running) {
                showSession(running);
                return running;
            }
        }
        try {
            const start = agent ? await withAvailableModel(definition) : undefined;
            const session = await api.terminals.create({
                cwd: worktree.path,
                worktreePath: worktree.path,
                title: agent ? definition.name : 'shell',
                command: start ? agentStartCommand(start.agent) : undefined,
                isAgent: agent,
                cols: 120,
                rows: 32
            });
            showSession(session);
            if (start?.unavailable) {
                setError(unavailableModelNotice(definition.name, start.unavailable));
            }
            return session;
        } catch (err) {
            setError(errorText(err));
            return undefined;
        }
    };

    /**
     * Sends a prompt to an agent of a worktree (default: the selected worktree).
     * Without a target, the prompt goes to the agent that runs in the worktree. Else ShipWarden starts the agent of the repository.
     * A target selects an agent tab, or a new session of an agent definition.
     * The prompt goes in as a bracketed paste, so that new lines do not submit it early. Then Enter submits it (`submitPrompt`).
     * `onSession` gets the session before ShipWarden waits for the agent. Thus a view can show the agent while it starts.
     */
    const sendToAgent = async (
        prompt: string,
        worktree: Worktree | undefined = selected,
        target?: NoteTarget,
        onSession?: (session: TerminalSession) => void
    ) => {
        if (!worktree) {
            return;
        }
        let running: TerminalSession | undefined;
        if (target?.kind === 'session') {
            running = sessions.find(session => session.id === target.id && !session.exited);
            if (!running) {
                setError('ShipWarden did not send the note, because the agent tab closed. Select another agent and try again.');
                return;
            }
        } else if (!target) {
            running = sessions.find(session => session.worktreePath === worktree.path && session.isAgent && !session.exited);
        }
        const definition = target?.kind === 'new' ? appSettings.agents.find(agent => agent.id === target.agentId) : undefined;
        if (target?.kind === 'new' && !definition) {
            setError('ShipWarden did not send the note, because the agent is not in Settings › Agents.');
            return;
        }
        const session = running ?? (await startTerminal(worktree, definition ?? 'agent'));
        if (!session) {
            return;
        }
        showSession(session);
        onSession?.(session);
        if (!running) {
            await waitForAgentStart(session.id);
        }
        let asked = false;
        if (
            !(await waitForNoDialog(session.id, () => {
                asked = true;
                setError('The agent is asking a question. Answer it in the agent tab. ShipWarden sends the prompt after that.');
            }))
        ) {
            setError('ShipWarden did not send the prompt, because the agent still shows a question. Answer it and try again.');
            return;
        }
        // Remove only the question notice. Another notice, for example about the model, stays.
        if (asked) setError(undefined);
        try {
            await submitPrompt(session.id, prompt, worktree.path);
        } catch (err) {
            setError(errorText(err));
        }
    };

    /** Puts a running agent in a permission mode. Only Claude Code can change its mode while it runs. */
    const switchMode = async (session: TerminalSession, mode: AgentMode) => {
        const definition = appSettings.agents.find(agent => agent.name === session.title);
        const program = session.agentProgram ?? (definition ? agentProgramOf(definition.command) : undefined);
        if (program !== 'claude') {
            throw new Error(
                `The agent "${session.title}" runs already, and ShipWarden cannot change its mode. Close the agent tab, or set the mode in the agent tab.`
            );
        }
        await switchClaudeMode(session.id, mode);
    };

    /**
     * Sends a prompt to an agent for an automation. The user does not see a banner, and the selected tab does not
     * change. Throws an error with a message for the run history.
     * - With `sessionId`, the prompt goes to that agent session.
     * - Else it goes to the agent that runs in the worktree. Without one, a new session of `agentId` starts, else the
     *   agent of the repository.
     * - With `mode`, a new session starts in that permission mode. A running Claude Code session changes to the mode
     *   before the prompt. Other running agents cannot change their mode, so the run fails.
     * - Without `mode`, a new session starts in the default mode of the agent (Settings › Agents).
     * - With `newSession`, a new session starts also when an agent runs in the worktree (the `shipwarden agent start`
     *   command). An empty prompt then only starts the agent.
     * Returns the session that got the prompt.
     */
    const promptAgent = async (
        worktree: Pick<Worktree, 'path'>,
        prompt: string,
        target: { sessionId?: string; agentId?: string; repoPath?: string; mode?: AgentMode; model?: string; newSession?: boolean } = {}
    ): Promise<TerminalSession> => {
        let session = target.newSession
            ? undefined
            : target.sessionId
              ? sessions.find(item => item.id === target.sessionId && !item.exited)
              : sessions.find(item => item.worktreePath === worktree.path && onSameHost(item.cwd, worktree.path) && item.isAgent && !item.exited);
        if (target.sessionId && !session) {
            throw new Error('The agent tab closed.');
        }
        // The input goes to the host of the session, but the checks of the host use the worktree.
        if (session && !onSameHost(session.cwd, worktree.path)) {
            throw new Error('The agent is not on the host of the worktree. It did not get the prompt.');
        }
        const fresh = !session;
        if (!session) {
            const definition = target.agentId
                ? appSettings.agents.find(agent => agent.id === target.agentId)
                : agentForRepo(appSettings, target.repoPath ?? repoOfWorktree(worktree.path));
            if (!definition) {
                throw new Error(`The agent "${target.agentId}" is not in Settings › Agents.`);
            }
            // An automation has no banner. A model that is not available now does not stop the run: the agent uses its own setting.
            // A model of the target (for example from the phone) replaces the model of Settings › Agents.
            const withModel = target.model ? { ...definition, model: target.model } : definition;
            const command = agentStartCommand((await withAvailableModel(withModel)).agent, target.mode);
            const created = await api.terminals.create({
                cwd: worktree.path,
                worktreePath: worktree.path,
                title: definition.name,
                command,
                isAgent: true,
                cols: 120,
                rows: 32
            });
            setSessions(list => (list.some(item => item.id === created.id) ? list : [...list, created]));
            session = created;
            await waitForAgentStart(created.id);
        }
        if (!prompt) return session;
        const id = session.id;
        // Without a connected host, the screen does not change, and the wait for the dialog gives a wrong error.
        await assertPromptHost(worktree.path);
        if (!(await waitForNoDialog(id, () => undefined))) {
            throw new Error(
                fresh
                    ? 'The new agent is asking a question, for example about folder trust. Answer it in the agent tab, then approve the run again.'
                    : 'The agent is asking a question. Answer it in the agent tab, then approve the run again.'
            );
        }
        if (target.mode && !fresh) {
            await switchMode(session, target.mode);
        }
        await submitPrompt(id, prompt, worktree.path);
        return session;
    };

    /**
     * Saves the log of a GitHub Actions job and sends its path to an agent. An agent on an SSH host gets the end of the log.
     * The default target is the selected worktree, and the default `send` sends the prompt to its agent.
     * The Review view gives the repository, a `send` that goes to the worktree of the head branch, and an `agentPath`
     * that gives the clone of that worktree.
     */
    const sendLogToAgent = async (
        check: CheckRun,
        target: RepoTarget | undefined = selectedPath,
        send: (prompt: string) => Promise<void> = prompt => sendToAgent(prompt),
        agentPath?: () => Promise<string | undefined>
    ) => {
        if (!target) {
            return;
        }
        try {
            await send(await failedJobPrompt(target, check, await agentOnHost(target, agentPath)));
        } catch (err) {
            setError(errorText(err));
        }
    };

    /**
     * Sends all the failed checks of the pull request to the agent in one prompt.
     * For a GitHub Actions job, the prompt has the path of the saved log, or the end of the log for an agent on an SSH host.
     * For other checks, it has the link.
     * The default target is the selected worktree, and the default `send` sends the prompt to its agent.
     * The Review view gives the repository, a `send` that goes to the worktree of the head branch, and an `agentPath`
     * that gives the clone of that worktree.
     */
    const sendChecksToAgent = async (
        checks: CheckRun[],
        target: RepoTarget | undefined = selectedPath,
        send: (prompt: string) => Promise<void> = prompt => sendToAgent(prompt),
        agentPath?: () => Promise<string | undefined>
    ) => {
        if (!target || checks.length === 0) {
            return;
        }
        try {
            const onHost = await agentOnHost(target, agentPath);
            const lines = await Promise.all(checks.map(check => failedCheckLine(target, check, onHost)));
            await send(checksPrompt(lines));
        } catch (err) {
            setError(errorText(err));
        }
    };

    /**
     * Runs after ShipWarden creates a worktree: reports a failed copy of the ignored files, and starts the setup script
     * of the repository in a "Setup" terminal tab, so the user sees its output.
     */
    const prepareWorktree = async (repoPath: string, worktree: CreatedWorktree) => {
        if (worktree.copyError) {
            setError(`ShipWarden did not copy the ignored files into the new worktree: ${worktree.copyError}`);
        }
        // The variables of the setup script are paths of this Mac. A worktree on an SSH host gets no setup script yet.
        if (isRemoteWorkspacePath(worktree.path)) return;
        const script = appSettings.repos[repoPath]?.worktrees?.setupScript;
        if (!script) return;
        const command = setupCommand(script, { rootPath: repoPath, worktreePath: worktree.path, branch: worktree.branch, repoName: repoFolderName(repoPath) });
        await startCommand(worktree.path, 'Setup', command, 'The setup script did not start');
    };

    /** Runs a saved script of a repository in a new terminal tab of a worktree, with the variables of the setup script. */
    const runScript = async (repoPath: string, worktree: Worktree, script: RepoScript) => {
        const command = setupCommand(script.command, {
            rootPath: repoPath,
            worktreePath: worktree.path,
            branch: worktree.branch,
            repoName: repoFolderName(repoPath)
        });
        await startCommand(worktree.path, script.name, command, `The script "${script.name}" did not start`, script.notify !== false);
    };

    return { showSession, startTerminal, sendToAgent, promptAgent, sendLogToAgent, sendChecksToAgent, prepareWorktree, runScript };
}
