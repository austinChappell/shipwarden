import { basename } from 'path';
import type { CliPageRequest, CliResult } from '@shared/cli';
import { pluralize } from '@shared/format';
import type { ItemChatSnapshot, ItemChatSubject } from '@shared/item-chat';
import { localPromptRepos, type PromptRepo } from '@shared/plans';
import { REMOTE_NOT_AVAILABLE } from '@shared/workspace-path';
import { waitTimeoutMs } from '../cli/agent-wait';
import { CliError } from '../cli/cli-server';
import { clip } from '../mcp/tools';
import { groupOf } from './group-ops';
import type { OpCall, OpHandler } from './ops-runner';
import { planOf, planText, projectOfPlan } from './plan-ops';
import { pause, REVIEW_POLL_MS } from './review-ops';

/** The plan or the PR group of a chat. */
interface ChatTarget {
    subject: ItemChatSubject;
    /** For example 'the plan "Login"'. */
    label: string;
    /** The repositories of the project of a plan. */
    repos: PromptRepo[];
}

async function targetOf(call: OpCall): Promise<ChatTarget> {
    if (!!call.text('plan') === !!call.text('group')) throw new CliError('badRequest', 'Give the plan or the group of the chat. Do not give both.');
    if (call.text('group')) {
        const group = await groupOf(call);
        if (call.spec.name === 'chat.send' && group.pullRequests.length === 0) {
            throw new CliError('badRequest', `The PR group "${group.name}" has no pull requests. Add a pull request first.`);
        }
        return { subject: { kind: 'group', id: group.id }, label: `the PR group "${clip(group.name, 80)}"`, repos: [] };
    }
    const plan = await planOf(call);
    const repos = ((await projectOfPlan(call, plan))?.repos ?? []).map(path => ({ name: basename(path), path }));
    if (call.spec.name === 'chat.send' && repos.length === 0) {
        throw new CliError('badRequest', 'The project of the plan has no repositories. Add a repository to the project first.');
    }
    if (call.spec.name === 'chat.send' && localPromptRepos(repos).length === 0) {
        throw new CliError(
            'badRequest',
            `The chat: ${REMOTE_NOT_AVAILABLE}. All repositories of the project of the plan are on SSH hosts. Add a local repository to the project first.`
        );
    }
    return { subject: { kind: 'plan', id: plan.id }, label: `the plan "${clip(plan.title, 80)}"`, repos };
}

async function chatOf(call: OpCall, request: Extract<CliPageRequest, { action: `chat.${string}` }>): Promise<ItemChatSnapshot> {
    return (await call.page(request)).chat ?? { running: false, messages: [] };
}

/** Returns a text of messages for a person, with the proposed changes of each answer. */
function messagesText(messages: ItemChatSnapshot['messages']): string {
    return messages
        .map(message => {
            const lines = [`${message.role === 'user' ? 'You' : (message.agent ?? 'Agent')}  (${message.id})`, message.text.trim()];
            const { proposal } = message;
            if (proposal) {
                lines.push('', `Proposed changes${proposal.applied ? ' (applied)' : ''}:`, ...proposal.changes.map(change => `- ${change.text}`));
                if (!proposal.applied) lines.push(proposal.problem ?? 'Use chat.apply to change the plan.');
            }
            return lines.join('\n');
        })
        .join('\n\n');
}

function chatText(label: string, chat: ItemChatSnapshot): string {
    const parts = [chat.messages.length > 0 ? messagesText(chat.messages) : `The chat of ${label} has no messages.`];
    if (chat.running) parts.push('The agent is writing an answer.');
    if (chat.error) parts.push(`The agent did not answer: ${chat.error}`);
    return parts.join('\n\n');
}

export const CHAT_OPS: Record<string, OpHandler> = {
    async 'chat.send'(call) {
        const { subject, label, repos } = await targetOf(call);
        const message = call.text('message')?.trim() ?? '';
        if (!message) throw new CliError('badRequest', 'The message is empty. Write the message for the agent.');
        if ((await chatOf(call, { action: 'chat.get', subject })).running) {
            throw new CliError('badRequest', `The agent is writing an answer in the chat of ${label}. Wait until it finishes, or use chat.stop.`);
        }
        await call.approve(`Send a message to the agent in the chat of ${label}: ${clip(message, 200)}`);
        let chat = await chatOf(call, { action: 'chat.send', subject, message, repos });
        if (!call.flag('wait')) return { message: `Sent the message in the chat of ${label}. Get the answer with chat.get.` };
        const end = call.now() + waitTimeoutMs(call.number('timeout'));
        while (chat.running) {
            if (call.now() >= end) return { message: 'The agent is still writing an answer. Get the answer later with chat.get.' };
            await (call.service.sleep ?? pause)(REVIEW_POLL_MS, call.signal);
            chat = await chatOf(call, { action: 'chat.get', subject });
        }
        if (chat.error) throw new CliError('failed', `The agent did not answer: ${chat.error}`);
        const answer = chat.messages.at(-1);
        if (answer?.role !== 'agent') throw new CliError('failed', 'The user stopped the agent or cleared the chat before the answer.');
        return { message: messagesText([answer]), answer };
    },

    async 'chat.get'(call) {
        const { subject, label } = await targetOf(call);
        const chat = await chatOf(call, { action: 'chat.get', subject });
        return { message: chatText(label, chat), chat };
    },

    async 'chat.apply'(call) {
        const plan = await planOf(call);
        const subject: ItemChatSubject = { kind: 'plan', id: plan.id };
        const { messages } = await chatOf(call, { action: 'chat.get', subject });
        const wanted = call.text('message')?.trim();
        const proposals = messages.filter(item => item.proposal);
        const message = wanted ? proposals.find(item => item.id === wanted) : proposals.at(-1);
        if (!message?.proposal) {
            throw new CliError(
                'notFound',
                wanted
                    ? `No message "${wanted}" has a proposal. The messages with a proposal are: ${proposals.map(item => item.id).join(', ') || 'none'}.`
                    : `The chat of the plan "${plan.title}" has no proposal. Ask for a change with chat.send.`
            );
        }
        if (message.proposal.problem) throw new CliError('badRequest', message.proposal.problem);
        const changes = message.proposal.changes.map(change => change.text).join('; ');
        await call.approve(`Apply ${pluralize(message.proposal.changes.length, 'change')} to the plan "${clip(plan.title, 80)}": ${clip(changes, 400)}`);
        const result = await call.page({ action: 'chat.apply', subject, messageId: message.id });
        const saved = result.plan ?? plan;
        const output: CliResult = { message: `${result.message}\n\n${planText(saved)}`, plan: saved };
        return output;
    },

    async 'chat.stop'(call) {
        const { subject, label } = await targetOf(call);
        if (!(await chatOf(call, { action: 'chat.get', subject })).running) throw new CliError('badRequest', `No agent is working in the chat of ${label}.`);
        await call.approve(`Stop the agent in the chat of ${label}`);
        return { message: (await call.page({ action: 'chat.stop', subject })).message };
    },

    async 'chat.clear'(call) {
        const { subject, label } = await targetOf(call);
        const count = (await chatOf(call, { action: 'chat.get', subject })).messages.length;
        if (count === 0) throw new CliError('badRequest', `The chat of ${label} has no messages.`);
        await call.approve(`Clear the chat of ${label}: ${pluralize(count, 'message')}`);
        return { message: (await call.page({ action: 'chat.clear', subject })).message };
    }
};
