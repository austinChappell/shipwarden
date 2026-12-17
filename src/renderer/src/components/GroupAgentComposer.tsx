import { useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { Bot, X } from 'lucide-react';
import { MAX_BATCH_PROMPT } from '@shared/batch-prompt';
import { pluralize } from '@shared/format';
import { repoLabel } from '@shared/github';
import { prKey, type PrGroup } from '@shared/pr-groups';
import { useTextDraft } from '../app/text-drafts';
import { useGroupReviewSelection } from '../github/group-review-selection';
import { sendToGroupAgents } from '../github/pr-group-store';
import { pullRequestQuery } from '../github/review-store';
import { errorText } from '../util';
import { shortPrLabel } from './GroupReviewCard';
import { Button, Card, CardBody, CardHeader, Checkbox, Chip, Combobox, TextArea } from './ui';

/** The pull requests that the user added to or removed from the list of recipients. The view keeps them, not the group. */
interface Recipients {
    added: ReadonlySet<string>;
    removed: ReadonlySet<string>;
}

/** The ID of the card, so that the chat can scroll to it. */
export const GROUP_PROMPT_ID = 'group-prompt-agents';

const NONE: Recipients = { added: new Set(), removed: new Set() };

/**
 * One request for the agents of a PR group: the selected comments of the review, and more instructions. The agent in
 * the worktree of each recipient gets the comments of its own pull request and the instructions. The recipients start
 * as the pull requests of the selected comments, or all open pull requests when no comment is selected.
 */
export function GroupAgentComposer({ group }: { group: PrGroup }) {
    // The rows of the list load the same queries. This adds no request.
    const loaded = useQueries({ queries: group.pullRequests.map(pr => pullRequestQuery(pr.repo, pr.number)) });
    const selection = useGroupReviewSelection(group);
    const [recipients, setRecipients] = useState<Recipients>(NONE);
    const [prompt, setPrompt] = useTextDraft(`group:${group.id}`);
    const [push, setPush] = useState(true);
    const [sending, setSending] = useState(false);
    const [result, setResult] = useState<{ text: string; failed: boolean }>();
    const [error, setError] = useState<string>();

    if (group.pullRequests.length === 0) return null;

    // A pull request that did not load yet can get the request. The send then tells if it is not open.
    const open = group.pullRequests.flatMap((pr, index) => {
        const data = loaded[index]?.data;
        return !data || data.state === 'OPEN' ? [prKey(pr)] : [];
    });
    const commentKeys = new Set(selection.selected.map(comment => comment.key));
    const start = commentKeys.size > 0 ? open.filter(key => commentKeys.has(key)) : open;
    const to = open.filter(key => (start.includes(key) || recipients.added.has(key)) && !recipients.removed.has(key));
    const others = open.filter(key => !to.includes(key));
    const comments = selection.selected.filter(comment => to.includes(comment.key));
    const hasReview = !!group.lastReview?.comments?.length;
    const busy = sending || selection.busy;
    const canSend = to.length > 0 && (comments.length > 0 || !!prompt.trim()) && !busy;

    const change = (key: string, on: boolean) =>
        setRecipients(current => {
            const added = new Set(current.added);
            const removed = new Set(current.removed);
            if (on) {
                added.add(key);
                removed.delete(key);
            } else {
                removed.add(key);
                added.delete(key);
            }
            return { added, removed };
        });

    const send = async () => {
        setSending(true);
        selection.setBusy(true);
        setError(undefined);
        setResult(undefined);
        try {
            const { results, sent } = await sendToGroupAgents(group.id, {
                keys: to,
                commentIds: comments.map(comment => comment.id),
                prompt,
                push
            });
            const failed = results.filter(item => item.error);
            const agents = results.length - failed.length;
            const got = sent.length > 0 ? `${pluralize(sent.length, 'comment')}${prompt.trim() ? ' and the instructions' : ''}` : 'the request';
            const parts = [`${pluralize(agents, 'agent')} got ${got}.`];
            for (const item of failed) parts.push(`${shortPrLabel(group, item.key)}: ${item.error}`);
            setResult({ text: parts.join(' '), failed: failed.length > 0 });
            // The sent comments become unselected. The comments that did not go stay selected for a new try.
            selection.unselect(sent);
            if (failed.length === 0) {
                setPrompt('');
                setRecipients(NONE);
            }
        } catch (err) {
            setError(errorText(err));
        } finally {
            setSending(false);
            selection.setBusy(false);
        }
    };

    const label = (key: string) => {
        const pr = group.pullRequests.find(item => prKey(item) === key);
        return pr ? `${pr.repo.name} #${pr.number}` : key;
    };

    return (
        <Card as="section" className="group-composer" id={GROUP_PROMPT_ID}>
            <CardHeader
                title="Prompt the agents"
                description="The agent in the worktree of each pull request gets the request. A pull request without a worktree gets a new worktree. A merged or closed pull request cannot get it."
            />
            <CardBody className="group-composer-body">
                <div className="group-composer-line">
                    <span className="group-composer-label">To</span>
                    {to.map(key => (
                        <span key={key} className="group-composer-target">
                            {label(key)}
                            <button type="button" aria-label={`Remove ${label(key)}`} title="Remove" disabled={busy} onClick={() => change(key, false)}>
                                <X size={12} strokeWidth={2} />
                            </button>
                        </span>
                    ))}
                    {to.length === 0 && <span className="group-composer-empty">No pull request</span>}
                    {others.length > 0 && (
                        <Combobox
                            size="sm"
                            className="group-composer-add"
                            value={undefined}
                            placeholder="Add"
                            searchPlaceholder="Find a pull request"
                            disabled={busy}
                            groups={[
                                {
                                    label: '',
                                    items: others.map(key => {
                                        const index = group.pullRequests.findIndex(pr => prKey(pr) === key);
                                        const pr = group.pullRequests[index];
                                        return {
                                            value: key,
                                            label: `${repoLabel(pr.repo)} #${pr.number}`,
                                            detail: loaded[index]?.data?.title ?? pr.title
                                        };
                                    })
                                }
                            ]}
                            onChange={key => change(key, true)}
                        />
                    )}
                    {hasReview && (
                        <>
                            <span className="group-composer-label">With</span>
                            {comments.length > 0 ? (
                                <Chip tone="warning">{pluralize(comments.length, 'selected comment')}</Chip>
                            ) : (
                                <span className="group-composer-empty">No comments. Select them in the rows.</span>
                            )}
                        </>
                    )}
                </div>
                <TextArea
                    rows={4}
                    value={prompt}
                    maxLength={MAX_BATCH_PROMPT}
                    placeholder={
                        comments.length > 0
                            ? 'More instructions (optional). For example: Rename the field id to userId.'
                            : 'What must the agents do? For example: Rename the field id to userId.'
                    }
                    aria-label="Instructions for the agents"
                    disabled={busy}
                    onChange={event => setPrompt(event.target.value)}
                    onKeyDown={event => {
                        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && canSend) {
                            event.preventDefault();
                            void send();
                        }
                    }}
                />
                {error && <div className="form-error">{error}</div>}
                {result && !error && (
                    <div className={result.failed ? 'form-error' : 'flow-field-note'} role="status">
                        {result.text}
                    </div>
                )}
                <div className="group-composer-tools">
                    <Checkbox
                        checked={push}
                        onChange={setPush}
                        disabled={busy}
                        label="Commit and push"
                        title="The agents commit their changes and push the branch, so that the pull requests get the changes."
                    />
                    <Button
                        variant="primary"
                        icon={<Bot size={14} />}
                        disabled={!canSend}
                        title={
                            to.length === 0
                                ? 'Add a pull request first.'
                                : comments.length === 0 && !prompt.trim()
                                  ? 'Select comments in the rows, or write the instructions.'
                                  : 'Send the request (⌘ Enter)'
                        }
                        onClick={() => void send()}
                    >
                        {sending ? 'Sending…' : to.length > 1 ? `Send to ${to.length} agents` : 'Send to agent'}
                    </Button>
                </div>
            </CardBody>
        </Card>
    );
}
