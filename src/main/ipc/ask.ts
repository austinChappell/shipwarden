import { join } from 'path';
import { mkdir } from 'fs/promises';
import { app, ipcMain } from 'electron';
import { IpcChannels } from '@shared/api';
import { folderNote, isWorktreeAsk, parseClaudeJson, printCommand, type AskAgentRequest, type AskAgentResult } from '@shared/ask-agent';
import { agentProgramOf } from '@shared/agent-programs';
import {
    cleanDraft,
    cleanSummary,
    commitDraftPrompt,
    pullRequestDraftPrompt,
    pullRequestSummaryPrompt,
    resolveDraftSettings,
    type DraftRequest,
    type DraftResult
} from '@shared/drafts';
import type { RepoRef } from '@shared/github';
import type { PullRequestTask } from '@shared/pr-template';
import type { TaskLink } from '@shared/tasks';
import { reviewAgent } from '@shared/review-agent';
import { agentForRepo, type AgentDefinition } from '@shared/settings';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import { DEFAULT_ASK_TIMEOUT_MS } from '../agents/ask-agent';
import type { HostChanges } from '../hosts/workspace-host';
import type { Services } from '../services';
import { repoRefOf } from './args';

type AskIpcDependencies = Pick<
    Services,
    'askRunner' | 'answers' | 'codeAnswers' | 'projectWorktrees' | 'settings' | 'certificates' | 'shellReady' | 'networkReady' | 'hosts' | 'tasks'
>;

/** The runs on SSH hosts, by the ID of the run. A cancel aborts the run. */
const hostRuns = new Map<string, AbortController>();

/** Registers the IPC handlers of the "Ask agent" boxes and their saved answers. */
export function registerAskIpc(deps: AskIpcDependencies): void {
    const { askRunner, answers, codeAnswers } = deps;
    ipcMain.handle(IpcChannels.askRun, (_event, request: AskAgentRequest) => askAgent(deps, request));
    ipcMain.handle(IpcChannels.askDraft, (_event, request: DraftRequest) => draft(deps, request));
    ipcMain.handle(IpcChannels.askCancel, (_event, id: string) => {
        askRunner.cancel(String(id));
        hostRuns.get(String(id))?.abort();
    });
    ipcMain.handle(IpcChannels.askAnswers, (_event, repo: RepoRef, number: number) => answers.list(repoRefOf(repo), Number(number)));
    ipcMain.handle(IpcChannels.askSaveAnswer, (_event, answer: unknown) => answers.save(answer));
    ipcMain.handle(IpcChannels.askCodeAnswers, (_event, worktree: string, path: string) => codeAnswers.list(String(worktree), String(path)));
    ipcMain.handle(IpcChannels.askSaveCodeAnswer, (_event, answer: unknown) => codeAnswers.save(answer));
    ipcMain.handle(IpcChannels.askRemoveCodeAnswer, (_event, id: string) => codeAnswers.remove(String(id)));
    ipcMain.handle(IpcChannels.askRemoveAnswer, (_event, id: string) => answers.remove(String(id)));
}

/**
 * Asks an agent a question in print mode, and returns the answer.
 * - A question about a pull request (the "Ask agent" box of the Review view and the agent reviews): the agent of
 *   `agentId` applies, else the agent of the local clone, else the default agent. Without a local clone, the agent runs
 *   in an empty folder.
 * - A question about a file in a worktree (the "Ask agent" box of the editor): the agent of the repository of the
 *   worktree applies, else the default agent. The agent runs in the worktree.
 */
async function askAgent(deps: AskIpcDependencies, request: AskAgentRequest): Promise<AskAgentResult> {
    await deps.shellReady;
    let repoPath: string | undefined;
    let cwd: string | undefined;
    let prompt: string;
    if (isWorktreeAsk(request)) {
        cwd = await deps.projectWorktrees.check(request.worktree);
        repoPath = await deps.projectWorktrees.repoOf(cwd);
        prompt = String(request.prompt ?? '');
    } else {
        repoPath = await deps.projectWorktrees.localClone(repoRefOf(request?.repo));
        cwd = repoPath;
        // The note goes first, because the end of the prompt can say how to answer.
        prompt = `${folderNote(!!repoPath, String(request?.headRefOid ?? ''))}\n\n${String(request?.prompt ?? '')}`;
    }
    const settings = await deps.settings.get();
    const { agent, model } = reviewAgent(settings, repoPath, isWorktreeAsk(request) ? {} : (request ?? {}));
    // The automations ask Claude Code for JSON output, which has the tokens of the answer.
    const json = isWorktreeAsk(request) && request.withTokens === true && agentProgramOf(agent.command.trim()) === 'claude';
    const print = printCommand(agent.command, model);
    const command = print && json ? `${print} --output-format json` : print;
    const answer = await runPrint(deps, String(request?.id ?? ''), agent, command, prompt, cwd);
    const parsed = json ? parseClaudeJson(answer) : undefined;
    return parsed ? { agent: agent.name, answer: parsed.answer, tokens: parsed.tokens, cacheReads: parsed.cacheReads } : { agent: agent.name, answer };
}

/**
 * Asks the agent of the repository of a worktree for a draft: a commit message of the staged changes, or a pull
 * request description of the branch. The prompt has the diff and the draft settings of the repository. For a pull
 * request, it also has the pull request template of the repository.
 */
async function draft(deps: AskIpcDependencies, request: DraftRequest): Promise<DraftResult> {
    await deps.shellReady;
    const cwd = await deps.projectWorktrees.check(request?.worktree);
    const repoPath = await deps.projectWorktrees.repoOf(cwd);
    const settings = await deps.settings.get();
    if (request?.kind === 'pullRequestSummary') return summary(deps, request, cwd, agentForRepo(settings, repoPath));
    const draftSettings = resolveDraftSettings(settings.drafts, repoPath ? settings.repos[repoPath]?.drafts : undefined);
    const { host, path } = deps.hosts.resolve(cwd);
    const prompt =
        request?.kind === 'pullRequest'
            ? pullRequestDraftPrompt({ ...(await host.changes.pullRequestDraftInput(path)), ...(await linkedTask(deps, cwd)), settings: draftSettings })
            : commitDraftPrompt({ ...(await host.changes.commitDraftInput(path, request?.amend === true)), settings: draftSettings });
    const agent = agentForRepo(settings, repoPath);
    const answer = await runPrint(deps, String(request?.id ?? ''), agent, printCommand(agent.command), prompt, localFolder(cwd));
    const text = cleanDraft(answer);
    if (!text) throw new Error(`${agent.name} gave an empty draft.`);
    return { agent: agent.name, text };
}

/** The task link of a worktree for a draft. A problem with the task links gives no task. */
async function linkedTask(deps: AskIpcDependencies, worktree: string): Promise<{ task?: PullRequestTask }> {
    const link = (await deps.tasks.allLinks().catch(() => ({}) as Record<string, TaskLink>))[worktree];
    return link ? { task: link } : {};
}

/**
 * Asks the agent for one sentence about the pull request of a worktree branch. The prompt has the title and the
 * description of the pull request, and the diff of the branch. Without a diff (for example after a merge), the title
 * and the description must be known.
 */
async function summary(deps: AskIpcDependencies, request: DraftRequest, cwd: string, agent: AgentDefinition): Promise<DraftResult> {
    const title = typeof request.pullRequest?.title === 'string' ? request.pullRequest.title : undefined;
    const body = typeof request.pullRequest?.body === 'string' ? request.pullRequest.body : undefined;
    let git: Awaited<ReturnType<HostChanges['pullRequestDraftInput']>> | undefined;
    try {
        const { host, path } = deps.hosts.resolve(cwd);
        git = await host.changes.pullRequestDraftInput(path);
    } catch (error) {
        if (!title) throw error;
    }
    const prompt = pullRequestSummaryPrompt({ title, body, git });
    const answer = await runPrint(deps, String(request.id ?? ''), agent, printCommand(agent.command), prompt, localFolder(cwd));
    const text = cleanSummary(answer);
    if (!text) throw new Error(`${agent.name} gave an empty summary.`);
    return { agent: agent.name, text };
}

/**
 * The folder on this Mac for a draft agent. A remote worktree gives no folder, so the agent runs in the temporary
 * folder. The prompt of a draft has the diff, so the agent does not need the worktree.
 */
export function localFolder(cwd: string): string | undefined {
    return isRemoteWorkspacePath(cwd) ? undefined : cwd;
}

/**
 * Runs an agent in print mode with the prompt on stdin, and returns its output. Without a folder, the agent runs in an
 * empty temporary folder. In a worktree on an SSH host, the agent runs on that host.
 */
async function runPrint(
    deps: AskIpcDependencies,
    id: string,
    agent: AgentDefinition,
    command: string | undefined,
    prompt: string,
    cwd: string | undefined
): Promise<string> {
    if (!command) {
        throw new Error(
            `ShipWarden can ask only Claude Code, Codex, Gemini CLI or opencode. The agent "${agent.name}" runs "${agent.command}". Select a different agent in Settings › Agents.`
        );
    }
    if (cwd && isRemoteWorkspacePath(cwd)) return runOnHost(deps, id, command, prompt, cwd);
    if (!cwd) {
        cwd = join(app.getPath('temp'), 'shipwarden-ask');
        await mkdir(cwd, { recursive: true });
    }
    await deps.networkReady;
    const bundle = deps.certificates.status().bundlePath;
    return deps.askRunner.run(id, { command, prompt, cwd, env: bundle ? { NODE_EXTRA_CA_CERTS: bundle } : {} });
}

/** Runs an agent in print mode in a worktree on an SSH host. A cancel with the ID of the run stops it. */
async function runOnHost(deps: AskIpcDependencies, id: string, command: string, prompt: string, worktree: string): Promise<string> {
    const { host, path } = deps.hosts.resolve(worktree);
    if (!host.ask) throw new Error(`The host of "${worktree}" cannot run agents in print mode.`);
    hostRuns.get(id)?.abort();
    const controller = new AbortController();
    hostRuns.set(id, controller);
    try {
        return await host.ask.run(path, { command, prompt, timeoutMs: DEFAULT_ASK_TIMEOUT_MS, signal: controller.signal });
    } finally {
        if (hostRuns.get(id) === controller) hostRuns.delete(id);
    }
}
