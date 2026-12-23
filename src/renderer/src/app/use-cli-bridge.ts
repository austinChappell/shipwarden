import { useEffect, useRef } from 'react';
import { manualScheduleEvent, manualWorktreeEvent } from '@shared/automation-events';
import { branchMatches, manualTarget } from '@shared/automations';
import type { CliPageRequest, CliPageResult } from '@shared/cli';
import { applyPlanEdit } from '@shared/plan-edits';
import { normalizePlan } from '@shared/plans';
import type { KnownRemote } from '@shared/projects';
import { pluralize } from '@shared/format';
import { withPullRequest } from '@shared/pr-groups';
import type { RepoScript } from '@shared/settings';
import { taskPrompt, type Task } from '@shared/tasks';
import type { TerminalSession } from '@shared/terminal';
import type { CreatedWorktree, Worktree } from '@shared/worktrees';
import { automationListQuery } from '../automations/automation-queries';
import { answerAgentDialog, readAgentDialog } from '../terminal/agent-dialog-answer';
import { automationEngine } from '../automations/engine';
import { branchSummariesQuery } from '../github/use-branch-status';
import { approveWhenClean, cancelApproveWhenClean } from '../github/auto-approve';
import { agentReviewSnapshot, pullRequestQuery, reviewStore } from '../github/review-store';
import {
    cachedGroup,
    clearGroupReview,
    createGroup,
    editGroupReviewComment,
    groupRunSnapshot,
    loadGroups,
    runGroupReview,
    sendGroupReviewComments,
    sendToGroupAgents,
    updateGroup
} from '../github/pr-group-store';
import { applyItemChatProposal, clearItemChat, itemChatSnapshot, sendItemChat, stopItemChat } from '../chat/item-chat-store';
import { cachedPlan, createPlan, loadPlans, removePlan, updatePlan } from '../plans/plan-queries';
import { deleteGroup, moveGroupPullRequest, openPlanGroup, removeGroupPullRequest, removePlanStep, syncGroupOrder } from '../plans/plan-group';
import { addPullRequestStep, createPlanFromPullRequests, changePlanTitle, linkStepPullRequest } from '../plans/plan-actions';
import { adoptSavedPlan, flushDraftEditor } from '../plans/draft-editors';
import { isStackRunning } from '../plans/stack-actions';
import { planRunner } from '../plans/plan-runner';
import { queryClient } from '../query-client';
import { errorText } from '../util';
import { findTask, phoneStart, phoneTasks, type PhoneStartActions } from './phone-start';
import { recordTaskStart } from './task-links';
import type { TaskStart } from './use-worktree-actions';

const api = window.shipwarden;

/** The functions of the app that the CLI commands and the starts from the phone use. App gives them at each render. */
export interface CliBridgeActions extends Pick<PhoneStartActions, 'startTaskQuietly' | 'startInNewWorktree'> {
    promptAgent(
        worktree: Pick<Worktree, 'path'>,
        prompt: string,
        target?: { sessionId?: string; agentId?: string; repoPath?: string; newSession?: boolean; model?: string }
    ): Promise<TerminalSession>;
    prepareWorktree(repoPath: string, worktree: CreatedWorktree): Promise<void>;
    refreshWorktrees(repoPath: string): Promise<unknown>;
    removeWorktreeQuietly(repoPath: string, worktree: Worktree, deleteBranch: boolean): Promise<string>;
    /** Stops the agent of a terminal session and closes its tab. */
    stopAgent(session: TerminalSession): Promise<void>;
    /** Moves the open tabs and the documents of a moved file or folder. See `useWorkspaceTabs`. */
    filesMoved(root: string, from: string, to: string): void;
    /** Closes the open tabs of deleted files and folders. A file with unsaved changes asks first. */
    filesDeleted(root: string, paths: string[]): Promise<void>;
    /** Adds the repository of a folder to a project, as "Add a folder on a host" does. Resolves the new repository key. */
    addRepoFolder(projectId: string, folder: string, known?: KnownRemote): Promise<string | undefined>;
    /** Adds a script to a repository, or changes the script with the same ID. */
    saveScript(repoPath: string, script: RepoScript): Promise<void>;
    /** Links a new worktree to a task and moves the task to its start status. See `useWorktreeActions`. */
    beginTaskWork(worktreePath: string, start: TaskStart, status?: string | null, agentName?: string): Promise<void>;
    /** Links a worktree to a task. See `useWorktreeActions`. */
    linkTask(worktreePath: string, task: Task, connectionId: string, pluginId: string): Promise<void>;
    /** Removes the task link of a worktree. See `useWorktreeActions`. */
    unlinkTask(worktreePath: string): Promise<void>;
}

async function findWorktree(repoPath: string, worktreePath: string): Promise<Worktree> {
    const worktree = (await api.worktrees.list(repoPath)).find(item => item.path === worktreePath);
    if (!worktree) throw new Error(`The worktree ${worktreePath} does not exist anymore.`);
    return worktree;
}

function started(session: TerminalSession, worktreePath: string, message: string): CliPageResult {
    return { message, worktreePath, sessionId: session.id, agent: session.title };
}

/**
 * Runs a command of the `shipwarden` CLI in the page. The main process checked the values and the approval. The
 * commands use the same code as the automations, so the sidebar, the tabs, and the caches update as for a click.
 */
export async function runCliRequest(
    request: CliPageRequest,
    actions: CliBridgeActions,
    latest: () => CliBridgeActions = () => actions
): Promise<CliPageResult> {
    switch (request.action) {
        case 'worktree.create': {
            // The task loads first, so that a wrong task makes no worktree.
            const task = request.task && (await findTask(request.task.connectionId, request.task.id));
            const worktree = await api.worktrees.create({
                repoPath: request.repoPath,
                branch: request.branch,
                ...(request.baseRef ? { baseRef: request.baseRef } : {})
            });
            await actions.prepareWorktree(request.repoPath, worktree);
            await actions.refreshWorktrees(request.repoPath);
            const created = `Created the worktree ${worktree.branch ?? request.branch} in ${worktree.path}.`;
            const result: CliPageResult = { message: created, worktreePath: worktree.path, ...(worktree.branch ? { branch: worktree.branch } : {}) };
            if (task && request.task) {
                const start = { task, connectionId: request.task.connectionId, pluginId: request.task.pluginId };
                await actions.beginTaskWork(worktree.path, start, request.task.status);
            }
            if (!request.prompt && !request.agentId) return result;
            const prompt = request.prompt ?? (task ? taskPrompt(task, worktree.branch ?? request.branch) : '');
            const session = await actions.promptAgent(worktree, prompt, {
                repoPath: request.repoPath,
                newSession: true,
                ...(request.agentId ? { agentId: request.agentId } : {})
            });
            if (task) recordTaskStart(worktree.path, task, session.title);
            return { ...result, ...started(session, worktree.path, `${created} Started ${session.title}.`) };
        }
        case 'worktree.remove': {
            const worktree = await findWorktree(request.repoPath, request.worktreePath);
            const message = await actions.removeWorktreeQuietly(request.repoPath, worktree, request.deleteBranch);
            return { message, worktreePath: worktree.path };
        }
        case 'worktree.task.link': {
            const { connectionId, pluginId, id } = request.task;
            const task = await findTask(connectionId, id);
            // The newest render has the newest task links, so the old link of the task goes away.
            await latest().linkTask(request.worktreePath, task, connectionId, pluginId);
            return { message: `Linked ${request.worktreePath} to ${task.key ? `${task.key} ` : ''}"${task.title}".`, worktreePath: request.worktreePath };
        }
        case 'worktree.task.unlink':
            await actions.unlinkTask(request.worktreePath);
            return { message: `Removed the task link of ${request.worktreePath}.`, worktreePath: request.worktreePath };
        case 'project.repo.add': {
            const repo = await actions.addRepoFolder(request.projectId, request.folder, request.known);
            return { message: repo ? `Added the repository ${repo}.` : `The project has the repository of ${request.folder} already.` };
        }
        case 'script.save':
            await latest().saveScript(request.repoPath, request.script);
            return { message: `Saved the script "${request.script.name}".` };
        case 'file.moved':
            latest().filesMoved(request.worktreePath, request.from, request.to);
            return { message: `Moved the tabs of ${request.from}.`, worktreePath: request.worktreePath };
        case 'file.deleted':
            // The answer does not wait for the dialog of a file with unsaved changes.
            void latest().filesDeleted(request.worktreePath, request.paths);
            return { message: 'Closed the tabs of the deleted files.', worktreePath: request.worktreePath };
        case 'agent.start': {
            const session = await actions.promptAgent({ path: request.worktreePath }, request.prompt ?? '', {
                repoPath: request.repoPath,
                newSession: true,
                ...(request.agentId ? { agentId: request.agentId } : {})
            });
            return started(session, request.worktreePath, `Started ${session.title} in ${request.worktreePath}.`);
        }
        case 'agent.send': {
            const session = await actions.promptAgent({ path: request.worktreePath }, request.prompt, {
                repoPath: request.repoPath,
                ...(request.sessionId ? { sessionId: request.sessionId } : {})
            });
            return started(session, request.worktreePath, `Sent the prompt to ${session.title}.`);
        }
        case 'automation.run':
            return runAutomation(request);
        case 'phone.tasks':
            return phoneTasks();
        case 'phone.start':
            return phoneStart(request, latest);
        case 'worker.start':
            return startWorker(request, actions, latest);
        case 'agent.stop':
            return stopAgents(request.sessionIds, actions);
        case 'agent.dialog': {
            const dialog = await readAgentDialog(request.sessionId);
            return dialog ? { message: dialog.question ?? 'The agent shows a question.', dialog } : { message: 'The agent does not show a question now.' };
        }
        case 'agent.answer': {
            const choice = await answerAgentDialog(request.sessionId, request.choice, request.label);
            return { message: `Selected "${choice.label}".`, sessionId: request.sessionId };
        }
        case 'plan.create':
        case 'plan.edit':
        case 'plan.remove':
        case 'plan.run':
        case 'plan.pause':
        case 'plan.resume':
        case 'plan.step':
        case 'plan.step.pr.link':
        case 'plan.pr.add':
        case 'plan.create.prs':
            return runPlanRequest(request);
        case 'group.review.send':
        case 'group.prompt':
        case 'group.review.clear':
        case 'group.review.comment':
        case 'group.create':
        case 'group.create.plan':
        case 'group.update':
        case 'group.remove':
        case 'group.pr.add':
        case 'group.pr.move':
        case 'group.pr.remove':
        case 'group.review.run':
        case 'group.review.state':
            return runGroupRequest(request);
        case 'chat.send':
        case 'chat.get':
        case 'chat.apply':
        case 'chat.clear':
        case 'chat.stop':
            return runChatRequest(request);
        case 'review.run':
        case 'review.get':
        case 'review.approve':
            return runReviewRequest(request);
    }
}

/** Starts or reads the agent review of a pull request, or sets the approval that waits for it, with the same functions as the review button. */
async function runReviewRequest(request: Extract<CliPageRequest, { action: `review.${string}` }>): Promise<CliPageResult> {
    const { repo, number } = request;
    if (request.action === 'review.get') {
        return { message: '', agentReview: agentReviewSnapshot(reviewStore.get(repo, number)) };
    }
    if (request.action === 'review.approve') {
        if (request.cancel) cancelApproveWhenClean(repo, number);
        else {
            const pr = await queryClient.ensureQueryData(pullRequestQuery(repo, number));
            // The page can have an old copy of the pull request. The caller saw the commit `headRefOid`.
            approveWhenClean(repo, { ...pr, headRefOid: request.headRefOid });
        }
        return { message: '', agentReview: agentReviewSnapshot(reviewStore.get(repo, number)) };
    }
    if (reviewStore.get(repo, number).agentReview?.status === 'running') {
        throw new Error(`An agent review of #${number} is running. Wait until it finishes, or cancel it in ShipWarden.`);
    }
    const pr = await queryClient.ensureQueryData(pullRequestQuery(repo, number));
    // The review continues after the answer. `review.get` reads its result.
    void reviewStore.runAgentReview(repo, pr, {
        ...(request.strictness ? { strictness: request.strictness } : {}),
        ...(request.reviewers ? { reviewers: request.reviewers } : {}),
        ...(request.rounds !== undefined ? { rounds: request.rounds } : {})
    });
    return { message: `Started the agent review of #${number}.`, agentReview: agentReviewSnapshot(reviewStore.get(repo, number)) };
}

/** Runs a PR group action of the CLI or the MCP server with the same functions as the review card of the group. */
async function runGroupRequest(request: Extract<CliPageRequest, { action: `group.${string}` }>): Promise<CliPageResult> {
    // The group of the main process must be in the cache. A page that did not open the Review view did not load it yet.
    await loadGroups();
    if (request.action === 'group.review.state') return { message: '', groupRun: groupRunSnapshot(request.groupId) };
    if (request.action === 'group.review.run') {
        // The review continues after the answer. `group.review.state` reads its state.
        void runGroupReview(request.groupId, {
            ...(request.strictness ? { strictness: request.strictness } : {}),
            ...(request.reviewers ? { reviewers: request.reviewers } : {}),
            ...(request.rounds !== undefined ? { rounds: request.rounds } : {})
        });
        return { message: 'Started the review of the PR group.', groupRun: groupRunSnapshot(request.groupId) };
    }
    if (request.action === 'group.create') return { message: 'Created the PR group.', group: await createGroup(request.group) };
    if (request.action === 'group.create.plan') {
        await loadPlans();
        return { message: 'Saved the PR group of the plan.', group: await openPlanGroup(planOf(request.planId)) };
    }
    if (request.action === 'group.update' || request.action === 'group.pr.add') {
        const group = await updateGroup(request.groupId, current =>
            request.action === 'group.pr.add'
                ? withPullRequest(current, request.pullRequest)
                : { ...current, ...(request.name !== undefined ? { name: request.name } : {}), ...(request.note !== undefined ? { note: request.note } : {}) }
        );
        if (!group) throw new Error('The PR group does not exist anymore.');
        return { message: 'Changed the PR group.', group };
    }
    if (request.action === 'group.remove') {
        await loadPlans();
        await deleteGroup(request.groupId);
        return { message: 'Deleted the PR group.' };
    }
    if (request.action === 'group.pr.move') {
        if (isStackRunning(request.groupId)) throw new Error('A stack action of the PR group is running. Wait until it finishes.');
        // The plan of the group gets the same order, so it must be in the cache.
        await loadPlans();
        await moveGroupPullRequest(request.groupId, request.key, request.to);
        return { message: 'Moved the pull request.', group: cachedGroup(request.groupId) };
    }
    if (request.action === 'group.pr.remove') {
        await removeGroupPullRequest(request.groupId, request.key);
        return { message: `Removed ${request.key} from the PR group.` };
    }
    if (request.action === 'group.review.clear') {
        await clearGroupReview(request.groupId);
        return { message: 'Cleared the review of the PR group.' };
    }
    if (request.action === 'group.review.comment') {
        await editGroupReviewComment(request.groupId, request.commentId, request.body);
        return { message: request.body === undefined ? `Removed the comment ${request.commentId}.` : `Changed the comment ${request.commentId}.` };
    }
    if (request.action === 'group.prompt') {
        const { results } = await sendToGroupAgents(request.groupId, { keys: request.keys, prompt: request.prompt, push: request.push });
        const failed = results.filter(item => item.error);
        const lines = [`${pluralize(results.length - failed.length, 'agent')} got the prompt.`];
        for (const item of failed) lines.push(`${item.key}: ${item.error}`);
        return { message: lines.join('\n'), results };
    }
    const { results, sent } = await sendGroupReviewComments(request.groupId, request.commentIds, request.push, request.prompt);
    const failed = results.filter(item => item.error);
    const lines = [`${pluralize(results.length - failed.length, 'agent')} got ${pluralize(sent.length, 'comment')}.`];
    for (const item of failed) lines.push(`${item.key}: ${item.error}`);
    return { message: lines.join('\n'), sent, results };
}

/** Runs a chat action of the CLI or the MCP server with the same functions as the chat panel of a plan or a PR group. */
async function runChatRequest(request: Extract<CliPageRequest, { action: `chat.${string}` }>): Promise<CliPageResult> {
    const { subject } = request;
    if (subject.kind === 'plan') await loadPlans();
    else await loadGroups();
    let message = '';
    if (request.action === 'chat.send') {
        // The agent continues after the answer. `chat.get` reads its state.
        void sendItemChat(subject, request.message, request.repos);
        message = 'Sent the message.';
    }
    if (request.action === 'chat.apply') {
        await applyItemChatProposal(subject.id, request.messageId);
        message = 'Changed the plan.';
    }
    if (request.action === 'chat.clear') {
        clearItemChat(subject);
        message = 'Cleared the chat.';
    }
    if (request.action === 'chat.stop') {
        stopItemChat(subject);
        message = 'Stopped the agent of the chat.';
    }
    const plan = subject.kind === 'plan' ? cachedPlan(subject.id) : undefined;
    return { message, chat: itemChatSnapshot(subject), ...(plan ? { plan } : {}) };
}

async function stopAgents(sessionIds: readonly string[], actions: CliBridgeActions): Promise<CliPageResult> {
    const sessions = (await api.terminals.list()).filter(session => sessionIds.includes(session.id) && !session.exited);
    for (const session of sessions) await actions.stopAgent(session);
    const names = sessions.map(session => session.title).join(', ');
    return { message: sessions.length ? `Stopped ${names}.` : 'The agents stopped already.' };
}

/** The newest copy of a plan in the cache. A plan of the CLI must be in the cache, else it does not exist anymore. */
function planOf(planId: string) {
    const plan = cachedPlan(planId);
    if (!plan) throw new Error('The plan does not exist anymore.');
    return plan;
}

/**
 * Runs a plan action of the CLI or the MCP server with the same functions as the Plans view. The edits go into the
 * queue of plan saves, so they do not overwrite a change of the plan runner.
 */
async function runPlanRequest(request: Extract<CliPageRequest, { action: `plan.${string}` }>): Promise<CliPageResult> {
    switch (request.action) {
        case 'plan.create': {
            const plan = normalizePlan(request.plan);
            if (!plan) throw new Error('The plan is not valid.');
            return { message: 'Created the plan.', plan: await createPlan(plan) };
        }
        case 'plan.edit': {
            planOf(request.planId);
            // An open editor has its own copy of the draft. It saves its changes first, and shows the saved plan after.
            await flushDraftEditor(request.planId);
            const { edit } = request;
            if (edit.kind === 'update' && edit.options.title !== undefined) {
                const { title, ...options } = edit.options;
                if (Object.keys(options).length > 0) {
                    await updatePlan(request.planId, plan => applyPlanEdit(plan, { kind: 'update', options }, Date.now()));
                }
                // The PR group of the plan gets the new title too.
                await changePlanTitle(request.planId, title);
                adoptSavedPlan(request.planId);
                return { message: 'Saved the plan.', plan: planOf(request.planId) };
            }
            // The same function as "Remove the step…" of the plan page. The pull request of the step goes from the PR
            // group of the plan too.
            if (request.edit.kind === 'step.remove') {
                await removePlanStep(request.planId, request.edit.stepId);
                adoptSavedPlan(request.planId);
                return { message: 'Saved the plan.', plan: planOf(request.planId) };
            }
            const saved = await updatePlan(request.planId, plan => applyPlanEdit(plan, request.edit, Date.now()));
            if (!saved) throw new Error('The plan does not exist anymore.');
            if (edit.kind === 'step.move') await syncGroupOrder(saved);
            adoptSavedPlan(request.planId);
            return { message: 'Saved the plan.', plan: saved };
        }
        case 'plan.step.pr.link':
            await linkStepPullRequest(request.planId, request.stepId, request.link, request.repos);
            return { message: 'Linked the pull request to the step.', plan: planOf(request.planId) };
        case 'plan.pr.add':
            await addPullRequestStep(request.planId, request.link, request.repos);
            return { message: 'Added the pull request to the plan.', plan: planOf(request.planId) };
        case 'plan.create.prs': {
            // The same function as "From pull requests" in the Plans view.
            const plan = await createPlanFromPullRequests(request.projectId, request.title, request.links, request.repos);
            return { message: 'Created the plan.', plan };
        }
        case 'plan.remove': {
            const plan = planOf(request.planId);
            if (plan.status === 'running' && !plan.coordinator) await planRunner.pause(plan.id);
            await removePlan(plan.id);
            return { message: `Deleted the plan "${plan.title}".` };
        }
        case 'plan.run':
            await planRunner.execute(request.planId);
            return { message: 'The plan is running.', plan: planOf(request.planId) };
        case 'plan.pause':
            await planRunner.pause(request.planId);
            return { message: 'The plan stops after the current step.', plan: planOf(request.planId) };
        case 'plan.resume':
            await planRunner.resume(request.planId);
            return { message: 'The plan is running again.', plan: planOf(request.planId) };
        case 'plan.step': {
            planOf(request.planId);
            switch (request.command) {
                case 'continue':
                    await planRunner.continueStep(request.planId, request.stepId);
                    return { message: 'ShipWarden is checking the step again.', plan: planOf(request.planId) };
                case 'done':
                    await planRunner.markDone(request.planId, request.stepId);
                    return { message: 'Marked the step as done.', plan: planOf(request.planId) };
                case 'skip':
                    await planRunner.skipStep(request.planId, request.stepId);
                    return { message: 'Skipped the step.', plan: planOf(request.planId) };
            }
        }
    }
}

/**
 * Starts a worker of the MCP tool start_worker: a new worktree and a new agent tab. The answer comes when the agent
 * session runs. The prompt goes to the agent after that, as for a start from the phone, so a question of the new agent
 * (for example about folder trust) does not stop the answer.
 */
async function startWorker(
    request: Extract<CliPageRequest, { action: 'worker.start' }>,
    actions: CliBridgeActions,
    latest: () => CliBridgeActions
): Promise<CliPageResult> {
    const worktree = await api.worktrees.create({
        repoPath: request.repoPath,
        branch: request.branch,
        ...(request.baseRef ? { baseRef: request.baseRef } : {})
    });
    await actions.prepareWorktree(request.repoPath, worktree);
    await actions.refreshWorktrees(request.repoPath);
    const session = await actions.promptAgent(worktree, '', {
        repoPath: request.repoPath,
        agentId: request.agentId,
        newSession: true,
        ...(request.model ? { model: request.model } : {})
    });
    void latest()
        .promptAgent(worktree, request.prompt, { sessionId: session.id })
        .catch(error => console.warn(`[workers] The task did not reach ${session.title}: ${errorText(error)}`));
    return { ...started(session, worktree.path, `Started ${session.title} in ${worktree.path}.`), ...(worktree.branch ? { branch: worktree.branch } : {}) };
}

async function runAutomation(request: Extract<CliPageRequest, { action: 'automation.run' }>): Promise<CliPageResult> {
    const list = await queryClient.fetchQuery(automationListQuery);
    const automation = list.automations.find(item => item.id === request.automationId);
    if (!automation) throw new Error('The automation does not exist anymore.');
    const now = Date.now();
    const done = (target: string): CliPageResult => ({
        message: `Started "${automation.name}"${target}. The Automations view shows the result.`,
        ...(request.worktreePath ? { worktreePath: request.worktreePath } : {})
    });
    switch (manualTarget(automation.trigger)) {
        case 'none':
            await automationEngine.runNow(automation.id, manualScheduleEvent(automation.id, automation.binding.repos?.[0], now, automation.trigger.type));
            return done('');
        case 'worktree': {
            if (!request.repoPath || !request.worktreePath) throw new Error('The automation runs on a worktree. Give the worktree.');
            const worktree = await findWorktree(request.repoPath, request.worktreePath);
            const pattern = automation.conditions?.branchPattern;
            if (!branchMatches(pattern, worktree.branch)) throw new Error(`The branch of the worktree does not match "${pattern}".`);
            const repos = automation.binding.repos;
            if (repos?.length && !repos.includes(request.repoPath)) throw new Error('The automation is not for the repository of the worktree.');
            const place = { repo: request.repoPath, worktree };
            // The summaries of a repository load one time each minute. The cache usually has them.
            const summaries = await queryClient.fetchQuery(branchSummariesQuery(request.repoPath)).catch(() => undefined);
            const summary = worktree.branch ? summaries?.[worktree.branch] : undefined;
            const trigger = automation.trigger;
            if (trigger.type === 'manual' && trigger.entity === 'pullRequest' && !summary) {
                throw new Error(`${worktree.branch ?? worktree.path} has no open pull request.`);
            }
            await automationEngine.runNow(automation.id, manualWorktreeEvent(automation.id, trigger.type, place, summary, now), place);
            return done(` on ${worktree.branch ?? worktree.path}`);
        }
        case 'task':
            throw new Error('The automation runs on a task. Run it from the Tasks view.');
    }
}

/** Answers the CLI commands that the main process sends to this page. */
export function useCliBridge(actions: CliBridgeActions): void {
    const current = useRef(actions);
    current.current = actions;
    useEffect(
        () =>
            api.cli.onPageRequest((id, request) => {
                runCliRequest(request, current.current, () => current.current).then(
                    result => api.cli.answer(id, result),
                    error => api.cli.answer(id, undefined, errorText(error))
                );
            }),
        []
    );
}
