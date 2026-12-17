import { useEffect, useRef } from 'react';
import { Check, LoaderCircle, MessagesSquare, X } from 'lucide-react';
import { pluralize } from '@shared/format';
import { chatProposalProblem, itemChatKey, type ItemChatMessage, type ItemChatSubject } from '@shared/item-chat';
import type { Plan, PromptRepo } from '@shared/plans';
import { answerMarker } from '../agent-answers';
import { ChatMessage } from '../components/CommentChat';
import { alertDialog, confirmDialog } from '../components/ConfirmDialog';
import { Markdown } from '../components/Markdown';
import { ResizeHandle, usePanelWidth } from '../components/ResizeHandle';
import { offerUndo } from '../components/undo';
import { Button, IconButton, TextArea, type ControlSize } from '../components/ui';
import { errorText } from '../util';
import {
    applyItemChatProposal,
    clearItemChat,
    retryItemChat,
    sendItemChat,
    setItemChatDraft,
    setItemChatOpen,
    stopItemChat,
    useItemChat
} from './item-chat-store';

/** The button in the header of a plan or a PR group that shows or hides the chat. */
export function ItemChatButton({ subject, size = 'lg' }: { subject: ItemChatSubject; size?: ControlSize }) {
    const chat = useItemChat(subject);
    const what = subject.kind === 'plan' ? 'plan' : 'pull requests';
    return (
        <Button
            size={size}
            icon={chat.running ? <LoaderCircle size={14} className="spin" /> : <MessagesSquare size={14} strokeWidth={1.7} />}
            aria-expanded={chat.open}
            title={`Talk with an agent about the ${what}. The agent does not change files.`}
            onClick={() => setItemChatOpen(subject, !chat.open)}
        >
            {chat.open ? 'Hide chat' : 'Chat'}
        </Button>
    );
}

interface Props {
    subject: ItemChatSubject;
    /** The saved plan of the chat. Undefined for the chat of a PR group. */
    plan?: Plan;
    /** The repositories of the project of the plan. */
    repos?: readonly PromptRepo[];
    /** Puts the text of an answer into "Prompt the agents" of the page. Undefined when the page cannot prompt agents now. */
    onUsePrompt?(text: string): void;
}

/**
 * The chat about a plan or a PR group, in a panel at the right of the page. The agent answers questions and reads the
 * code. In the chat of a plan, the agent can propose a change. The plan changes only after "Apply to the plan".
 */
export function ItemChatPanel(props: Props) {
    const { open } = useItemChat(props.subject);
    return open ? <OpenPanel {...props} /> : null;
}

function OpenPanel({ subject, plan, repos, onUsePrompt }: Props) {
    const chat = useItemChat(subject);
    const panel = usePanelWidth('shipwarden.itemChatWidth', 400, 320, 720);
    const list = useRef<HTMLDivElement>(null);
    const count = chat.messages.length;
    const last = chat.messages.at(-1);

    // A new message, the wait line, and an error show at the end of the list.
    // biome-ignore lint/correctness/useExhaustiveDependencies: Each of these values adds content at the end.
    useEffect(() => {
        list.current?.scrollTo({ top: list.current.scrollHeight });
    }, [count, chat.running, chat.error]);

    const send = () => {
        if (chat.draft.trim() && !chat.running) void sendItemChat(subject, chat.draft, repos);
    };
    const clear = async () => {
        const ok = await confirmDialog({
            title: 'Clear the chat?',
            message: `${count === 1 ? 'The message of the chat goes' : `The ${count} messages of the chat go`}. The ${plan ? 'plan' : 'PR group'} stays.`,
            confirmLabel: 'Clear',
            danger: true
        });
        if (!ok) return;
        offerUndo({ title: 'Cleared the chat', detail: `${pluralize(count, 'message')} removed`, undo: clearItemChat(subject) });
    };

    return (
        <>
            <ResizeHandle panel={panel} edge="left" label="Resize the chat" maxAvailable={() => Math.round(window.innerWidth / 2)} />
            <aside className="item-chat" style={{ width: panel.width }} aria-label="Chat with the agent">
                <div className="item-chat-head">
                    <h2>Chat</h2>
                    {count > 0 && !chat.running && (
                        <Button variant="link-danger" onClick={() => void clear()}>
                            Clear
                        </Button>
                    )}
                    <IconButton size="sm" icon={<X size={14} />} label="Hide the chat" onClick={() => setItemChatOpen(subject, false)} />
                </div>
                <div className="item-chat-list" ref={list} {...answerMarker(itemChatKey(subject))}>
                    {count === 0 && <p className="item-chat-hint">{hint(plan)}</p>}
                    {chat.messages.map(message => (
                        <ChatMessage key={message.id} message={message}>
                            {plan && message.proposal && <ProposalCard plan={plan} message={message} />}
                            {message.role === 'agent' && onUsePrompt && (
                                <div className="thread-actions">
                                    <Button
                                        variant="link"
                                        title='Put this answer into "Prompt the agents". You can change it before you send it.'
                                        onClick={() => onUsePrompt(message.text)}
                                    >
                                        Use as a prompt
                                    </Button>
                                </div>
                            )}
                        </ChatMessage>
                    ))}
                    {chat.running && (
                        <div className="agent-question-wait" role="status">
                            <LoaderCircle size={13} className="spin" /> The agent is reading the code. This can take a few minutes.
                        </div>
                    )}
                    {chat.error && <div className="form-error">{chat.error}</div>}
                </div>
                <div className="item-chat-compose">
                    <TextArea
                        value={chat.draft}
                        rows={3}
                        autoFocus
                        placeholder={
                            count > 0 ? 'Reply to the agent' : plan ? 'Ask a question, or ask for a change to the plan' : 'Ask about the pull requests'
                        }
                        aria-label="Message to the agent"
                        onChange={event => setItemChatDraft(subject, event.target.value)}
                        onKeyDown={event => {
                            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                                event.preventDefault();
                                send();
                            }
                            if (event.key === 'Escape') {
                                event.stopPropagation();
                                setItemChatOpen(subject, false);
                            }
                        }}
                    />
                    <div className="item-chat-buttons">
                        {!chat.running && last?.role === 'user' && <Button onClick={() => retryItemChat(subject, repos)}>Try again</Button>}
                        {chat.running ? (
                            <Button onClick={() => stopItemChat(subject)}>Stop</Button>
                        ) : (
                            <Button variant="primary" disabled={!chat.draft.trim()} title="Send (⌘↩)" onClick={send}>
                                Send
                            </Button>
                        )}
                    </div>
                </div>
            </aside>
        </>
    );
}

/** The text of an empty chat: what the agent can do. */
function hint(plan: Plan | undefined): string {
    if (!plan) {
        return 'Ask about the pull requests of this group. The agent reads their code and does not change files. To give work to the agents, use "Prompt the agents" on the page.';
    }
    if (plan.coordinator || plan.status === 'done')
        return 'Ask about this plan and its code. The agent does not change files. The steps of this plan cannot change now.';
    const steps = plan.status === 'draft' ? '' : ' Only the steps that did not start can change.';
    return `Ask about this plan, or ask for a change. The agent reads the code and does not change files. When you ask for a change, the agent proposes it here. The plan changes only when you apply the proposal.${steps}`;
}

/** The differences of a proposal, and the button that applies them. */
function ProposalCard({ plan, message }: { plan: Plan; message: ItemChatMessage }) {
    const { proposal } = message;
    if (!proposal) return null;
    const problem = proposal.applied ? undefined : chatProposalProblem(plan, proposal);
    const apply = async () => {
        try {
            const undo = await applyItemChatProposal(plan.id, message.id);
            offerUndo({ title: 'Changed the plan', detail: pluralize(proposal.changes.length, 'change'), undo });
        } catch (error) {
            await alertDialog('ShipWarden could not change the plan.', errorText(error));
        }
    };
    return (
        <div className="item-chat-proposal">
            <h3>Proposed changes</h3>
            <ul>
                {proposal.changes.map(change => (
                    <li key={change.text}>
                        {change.detail ? (
                            <details>
                                <summary>{change.text}</summary>
                                <Markdown className="comment-body" text={change.detail} />
                            </details>
                        ) : (
                            change.text
                        )}
                    </li>
                ))}
            </ul>
            {problem && <div className="flow-field-note">{problem}</div>}
            <div className="item-chat-buttons">
                {proposal.applied ? (
                    <span className="item-chat-applied">
                        <Check size={13} strokeWidth={2} /> Applied
                    </span>
                ) : (
                    <Button variant="primary" size="sm" disabled={!!problem} onClick={() => void apply()}>
                        Apply to the plan
                    </Button>
                )}
            </div>
        </div>
    );
}
