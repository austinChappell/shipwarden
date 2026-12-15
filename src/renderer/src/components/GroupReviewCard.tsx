import { useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { Bot, Check, ChevronRight, CircleAlert, CircleHelp, LoaderCircle, Pencil, Users } from 'lucide-react';
import { repoLabel, type RepoRef } from '@shared/github';
import { COMMENT_CATEGORY_TEXT, splitCategory, type CommentCategory } from '@shared/comment-category';
import { formatAgo, pluralize } from '@shared/format';
import { commentPlace, prKey, type GroupReviewComment, type PrGroup } from '@shared/pr-groups';
import { pullRequestQuery } from '../github/review-store';
import { useDefaultReviewStrictness } from '../github/review-strictness';
import { useGroupReviewSelection } from '../github/group-review-selection';
import {
    cancelGroupReview,
    clearGroupReview,
    editGroupReviewComment,
    groupRunText,
    runGroupReview,
    sendGroupReviewComments,
    useGroupRun
} from '../github/pr-group-store';
import { AgentReviewDialog } from './AgentReviewDialog';
import { CHOOSE_REVIEWERS_LABEL, CHOOSE_REVIEWERS_TITLE } from './PullRequestReviewCard';
import { errorText } from '../util';
import { confirmDialog } from './ConfirmDialog';
import { Markdown } from './Markdown';
import { offerUndo } from './undo';
import { strictnessMenuItems, strictnessTitle } from './review-strictness-menu';
import { Button, Card, CardBody, CardHeader, Checkbox, Chip, type ChipTone, type ControlSize, SplitButton, TextArea } from './ui';

export const GROUP_REVIEW_TITLE = 'The agent reads all pull requests of the group together. It does not change files and posts nothing.';
const CLEAR_GROUP_REVIEW_TITLE =
    'Remove the review: its summary and all its comments. The agent comments that wait in the review of each pull request also go. Your own comments stay.';

interface Props {
    group: PrGroup;
    onOpenPullRequest(repo: RepoRef, number: number): void;
    /**
     * True shows "Review with agent" and the progress of the review in the card. The page of the group has them in its
     * header, so it gives false.
     */
    withRun?: boolean;
    /**
     * The pull requests, by `inlineKey`, that show their part of the review in their own row on the page. The card
     * does not show these parts again.
     */
    inlineKeys?: ReadonlySet<string>;
}

/** Returns the key of a pull request for `inlineKeys`. The case of the repository name does not matter. */
export function inlineKey(pr: { repo: RepoRef; number: number }): string {
    return prKey(pr).toLowerCase();
}

/**
 * The saved review of a PR group: the summary of the group, and the summary and the comments of each pull request in one
 * list. The user selects comments and sends them to the agents of their pull requests. Each agent gets only the
 * comments of its pull request. The group file keeps the review, so it shows again after the page closes.
 */
export function GroupReviewCard({ group, onOpenPullRequest, withRun = false, inlineKeys }: Props) {
    const review = group.lastReview;
    const run = useGroupRun(group.id);
    const running = run.status === 'running';
    // The rows of the pull requests share the selection, so a check box in a row and the "All" box agree.
    const selection = useGroupReviewSelection(group);
    const { comments, selected, isSelected, busy } = selection;
    const [push, setPush] = useState(true);
    const [sending, setSending] = useState(false);
    const [result, setResult] = useState<{ text: string; failed: boolean }>();
    const [error, setError] = useState<string>();

    const all = comments.length > 0 && selected.length === comments.length;
    const sentCount = comments.filter(comment => comment.sentAt).length;
    const inlineCount = inlineKeys ? comments.filter(comment => inlineKeys.has(comment.key.toLowerCase())).length : 0;

    const send = async () => {
        setSending(true);
        selection.setBusy(true);
        setError(undefined);
        setResult(undefined);
        try {
            const { results, sent } = await sendGroupReviewComments(
                group.id,
                selected.map(comment => comment.id),
                push
            );
            const failed = results.filter(item => item.error);
            const agents = results.length - failed.length;
            const parts = [`${pluralize(agents, 'agent')} got ${pluralize(sent.length, 'comment')}.`];
            for (const item of failed) parts.push(`${item.key}: ${item.error}`);
            setResult({ text: parts.join(' '), failed: failed.length > 0 });
            // The sent comments become unselected. The comments that did not go stay selected for a new try.
            selection.unselect(sent);
        } catch (err) {
            setError(errorText(err));
        } finally {
            setSending(false);
            selection.setBusy(false);
        }
    };

    const clear = async () => {
        const ok = await confirmDialog({
            title: 'Clear the group review?',
            message:
                'The summary and all comments of the review go. The agent comments that wait in the review of each pull request also go. Your own comments stay.',
            confirmLabel: 'Clear',
            danger: true
        });
        if (!ok) return;
        selection.setBusy(true);
        setError(undefined);
        setResult(undefined);
        try {
            const undo = await clearGroupReview(group.id);
            offerUndo({ title: 'Cleared the group review', detail: group.name, undo });
        } catch (err) {
            setError(errorText(err));
        } finally {
            selection.setBusy(false);
        }
    };

    if (!review && !withRun) return null;

    return (
        <Card as="section" className="group-review">
            <CardHeader
                title="Review"
                count={review?.comments ? comments.length : undefined}
                description={
                    review
                        ? [
                              review.agent || 'The agent',
                              review.reviewers && pluralize(review.reviewers, 'reviewer'),
                              review.rounds && pluralize(review.rounds, 'check round'),
                              formatAgo(new Date(review.at).toISOString()),
                              sentCount > 0 && `${sentCount} sent to the agents`,
                              review.failed?.length && `failed: ${review.failed.join(' ')}`
                          ]
                              .filter(Boolean)
                              .join(' · ')
                        : `An agent reads the pull requests of the PR group "${group.name}" together. Its comments show here.`
                }
                actions={
                    <>
                        {review && !running && (
                            <Button variant="link-danger" title={CLEAR_GROUP_REVIEW_TITLE} disabled={busy} onClick={() => void clear()}>
                                Clear review
                            </Button>
                        )}
                        {withRun && <GroupReviewButton group={group} disabled={running || busy} />}
                    </>
                }
            />
            <CardBody className="group-review-body">
                {withRun && running && (
                    <div className="agent-review-status running" role="status">
                        <LoaderCircle size={13} className="spin" />
                        <span>{groupRunText(run, group.pullRequests.length)}</span>
                        <Button variant="link" onClick={() => cancelGroupReview(group.id)}>
                            Cancel
                        </Button>
                    </div>
                )}
                {withRun && run.status === 'error' && <div className="form-error">The group review failed: {run.error}</div>}
                {review && (
                    <>
                        {review.summary ? (
                            <Markdown className="group-review-summary" text={review.summary} />
                        ) : (
                            <p className="flow-field-note">The agent wrote no summary.</p>
                        )}
                        {inlineCount > 0 && (
                            <p className="flow-field-note">
                                The comments of each pull request show under its row above. Select them there, and send them here.
                            </p>
                        )}
                        {review.comments ? (
                            <PullRequestSections
                                group={group}
                                comments={comments}
                                summaries={review.summaries ?? {}}
                                inlineKeys={inlineKeys}
                                isSelected={isSelected}
                                disabled={busy}
                                onToggle={selection.toggle}
                                onOpenPullRequest={onOpenPullRequest}
                            />
                        ) : (
                            <p className="flow-field-note">
                                An older version of ShipWarden made this review. It did not keep the comments. Review the group again to see them here.
                            </p>
                        )}
                    </>
                )}
                {error && <div className="form-error">{error}</div>}
                {result && !error && (
                    <div className={result.failed ? 'form-error' : 'flow-field-note'} role="status">
                        {result.text}
                    </div>
                )}
                {comments.length > 0 && (
                    <div className="group-review-tools">
                        <Checkbox checked={all} indeterminate={!all && selected.length > 0} disabled={busy} label="All" onChange={selection.setAll} />
                        <span className="group-review-spacer" />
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
                            disabled={busy || selected.length === 0}
                            title="The agent in the worktree of each pull request gets the selected comments of its pull request. A pull request without a worktree gets a new worktree."
                            onClick={() => void send()}
                        >
                            {sending ? 'Sending…' : selected.length > 0 ? `Send ${selected.length} to agents` : 'Send to agents'}
                        </Button>
                    </div>
                )}
            </CardBody>
        </Card>
    );
}

/**
 * "Review with agent", with the menu of the strictness levels and "Choose reviewers…". The dialog selects the
 * reviewers and the check rounds of one review.
 */
export function GroupReviewButton({
    group,
    disabled,
    size = 'sm',
    primary = false
}: {
    group: PrGroup;
    disabled: boolean;
    size?: ControlSize;
    primary?: boolean;
}) {
    const repos = group.pullRequests.map(item => item.repo);
    const strictness = useDefaultReviewStrictness(repos);
    const [choosing, setChoosing] = useState(false);
    const off = disabled || group.pullRequests.length === 0;
    return (
        <>
            <SplitButton
                {...(primary ? { tone: 'primary' as const } : {})}
                size={size}
                icon={<Bot size={14} strokeWidth={1.6} />}
                label={group.lastReview ? 'Review again' : 'Review with agent'}
                disabled={off}
                title={strictnessTitle(GROUP_REVIEW_TITLE, strictness)}
                onClick={() => void runGroupReview(group.id)}
                menuTitle="Select how strict the agent review is, or select the reviewers"
                items={[
                    ...strictnessMenuItems(strictness, level => void runGroupReview(group.id, { strictness: level }), off),
                    'separator',
                    {
                        label: CHOOSE_REVIEWERS_LABEL,
                        icon: <Users size={14} strokeWidth={1.6} />,
                        title: CHOOSE_REVIEWERS_TITLE,
                        disabled: off,
                        onSelect: () => setChoosing(true)
                    }
                ]}
            />
            {choosing && (
                <AgentReviewDialog
                    repos={repos}
                    title="Review the group"
                    defaultStrictness={strictness}
                    onRun={options => void runGroupReview(group.id, options)}
                    onClose={() => setChoosing(false)}
                />
            )}
        </>
    );
}

interface SectionsProps {
    group: PrGroup;
    comments: readonly GroupReviewComment[];
    summaries: Record<string, string>;
    inlineKeys?: ReadonlySet<string>;
    isSelected(comment: GroupReviewComment): boolean;
    disabled: boolean;
    onToggle(id: string, on: boolean): void;
    onOpenPullRequest(repo: RepoRef, number: number): void;
}

/** One part for each pull request with a summary or comments, in the order of the group. */
function PullRequestSections({ group, comments, summaries, inlineKeys, isSelected, disabled, onToggle, onOpenPullRequest }: SectionsProps) {
    // The list of the group loads the same queries. This adds no request.
    const loaded = useQueries({ queries: group.pullRequests.map(pr => pullRequestQuery(pr.repo, pr.number)) });
    const sections = group.pullRequests.flatMap((pr, index) => {
        const key = prKey(pr);
        if (inlineKeys?.has(key.toLowerCase())) return [];
        const own = comments.filter(comment => comment.key === key);
        const summary = summaries[key];
        return own.length > 0 || summary ? [{ pr, key, own, summary, title: loaded[index]?.data?.title ?? pr.title ?? '' }] : [];
    });
    // A comment of a pull request that left the group stays visible, so the user can still read it.
    const keys = new Set(group.pullRequests.map(prKey));
    const orphans = comments.filter(comment => !keys.has(comment.key));
    if (sections.length === 0 && orphans.length === 0) {
        const found = comments.length > 0 || Object.keys(summaries).length > 0;
        return found ? null : <p className="flow-field-note">The agent found no problem.</p>;
    }
    return (
        <div className="group-review-sections">
            {sections.map(({ pr, key, own, summary, title }) => (
                <section key={key} className="group-review-pr">
                    <div className="group-review-pr-head">
                        <button type="button" className="group-review-pr-open" onClick={() => onOpenPullRequest(pr.repo, pr.number)}>
                            <span className="group-review-pr-repo">
                                {repoLabel(pr.repo)} <span className="review-pr-number">#{pr.number}</span>
                            </span>
                            <span className="group-review-pr-title">{title}</span>
                        </button>
                        <span className="group-review-pr-count">{own.length > 0 ? pluralize(own.length, 'comment') : 'No comments'}</span>
                    </div>
                    {summary && <Markdown className="group-review-pr-summary" text={summary} />}
                    {own.length > 0 && (
                        <ul className="group-review-comments">
                            {own.map(comment => (
                                <CommentRow
                                    key={comment.id}
                                    groupId={group.id}
                                    comment={comment}
                                    selected={isSelected(comment)}
                                    disabled={disabled}
                                    onToggle={on => onToggle(comment.id, on)}
                                />
                            ))}
                        </ul>
                    )}
                </section>
            ))}
            {orphans.length > 0 && (
                <section className="group-review-pr">
                    <div className="group-review-pr-head">
                        <span className="group-review-pr-title">Pull requests that are not in the group now</span>
                    </div>
                    <ul className="group-review-comments">
                        {orphans.map(comment => (
                            <li key={comment.id} className="group-review-comment">
                                <div className="group-review-comment-main">
                                    <span className="group-review-place">
                                        {comment.key} · {commentPlace(comment)}
                                    </span>
                                    <Markdown className="group-review-comment-body" text={comment.body} />
                                </div>
                            </li>
                        ))}
                    </ul>
                </section>
            )}
        </div>
    );
}

/**
 * One comment as a card: the category, the "Send to agent" box, the line of code, and the text. The user can change the
 * text or remove the comment. The agent comment that waits in the review of the pull request changes in the same way.
 */
function CommentRow({
    groupId,
    comment,
    selected,
    disabled,
    onToggle,
    onOpenDiff
}: {
    groupId: string;
    comment: GroupReviewComment;
    selected: boolean;
    disabled: boolean;
    onToggle(on: boolean): void;
    /** Opens the file of the comment in the diff of its pull request. Without it, the button does not show. */
    onOpenDiff?(comment: GroupReviewComment): void;
}) {
    const [draft, setDraft] = useState<string>();
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string>();
    const editing = draft !== undefined;
    const place = comment.reviewer ? `${commentPlace(comment)} · ${comment.reviewer}` : commentPlace(comment);
    const { category, text } = splitCategory(comment.body);
    const code = comment.lineText?.trim() ? comment.lineText : undefined;

    const save = async () => {
        if (draft === undefined || !draft.trim()) return;
        setSaving(true);
        setError(undefined);
        try {
            await editGroupReviewComment(groupId, comment.id, draft);
            setDraft(undefined);
        } catch (err) {
            setError(errorText(err));
        } finally {
            setSaving(false);
        }
    };

    const remove = async () => {
        const ok = await confirmDialog({
            title: 'Remove the comment?',
            message: `The comment on ${place} goes from the review. The agent comment that waits in the review of its pull request also goes.`,
            confirmLabel: 'Remove',
            danger: true
        });
        if (!ok) return;
        setError(undefined);
        try {
            const undo = await editGroupReviewComment(groupId, comment.id, undefined);
            offerUndo({ title: 'Removed the comment', detail: place, undo });
        } catch (err) {
            setError(errorText(err));
        }
    };

    return (
        <li className={`group-review-comment${selected ? ' selected' : ''}`}>
            <div className="group-review-comment-head">
                {category && <CategoryChip category={category} />}
                {!code && (
                    <span className="group-review-place" title={comment.side === 'LEFT' ? 'A removed line' : undefined}>
                        {place}
                    </span>
                )}
                {comment.sentAt && (
                    <Chip tone="neutral" title={`Sent to the agent ${formatAgo(new Date(comment.sentAt).toISOString())}`}>
                        Sent
                    </Chip>
                )}
                {comment.editedAt && (
                    <span className="group-review-edited" title={`You changed the text ${formatAgo(new Date(comment.editedAt).toISOString())}`}>
                        Edited
                    </span>
                )}
                <Checkbox
                    className="group-review-send"
                    checked={selected}
                    disabled={disabled || editing}
                    label="Send to agent"
                    title={`Send the comment on ${place} to the agent of its pull request`}
                    onChange={onToggle}
                />
            </div>
            <div className="group-review-comment-main">
                {code && (
                    <div className={`group-review-code${comment.side === 'LEFT' ? ' removed' : ''}`}>
                        <div className="group-review-code-file" title={comment.side === 'LEFT' ? 'A removed line' : undefined}>
                            {place}
                        </div>
                        <pre className="group-review-line">
                            <span className="group-review-line-number">{comment.line}</span>
                            <code>{code}</code>
                        </pre>
                    </div>
                )}
                {editing ? (
                    <TextArea
                        autoFocus
                        rows={Math.min(12, Math.max(3, draft.split('\n').length + 1))}
                        value={draft}
                        aria-label={`The text of the comment on ${place}`}
                        disabled={saving}
                        onChange={event => setDraft(event.target.value)}
                        onKeyDown={event => {
                            if (event.key === 'Escape') setDraft(undefined);
                            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) void save();
                            event.stopPropagation();
                        }}
                    />
                ) : (
                    <Markdown className="group-review-comment-body" text={text} />
                )}
                {error && <div className="field-error">{error}</div>}
                <div className="group-review-comment-tools">
                    {editing ? (
                        <>
                            <Button size="sm" variant="ghost" disabled={saving} onClick={() => setDraft(undefined)}>
                                Cancel
                            </Button>
                            <Button size="sm" variant="primary" title="Save (⌘↩)" disabled={saving || !draft.trim()} onClick={() => void save()}>
                                {saving ? 'Saving…' : 'Save'}
                            </Button>
                        </>
                    ) : (
                        <>
                            <Button
                                size="sm"
                                variant="link-danger"
                                disabled={disabled}
                                title="Remove the comment from the review"
                                onClick={() => void remove()}
                            >
                                Remove
                            </Button>
                            <Button size="sm" variant="ghost" icon={<Pencil size={13} />} disabled={disabled} onClick={() => setDraft(comment.body)}>
                                Edit
                            </Button>
                            {onOpenDiff && comment.path && (
                                <Button size="sm" title={`Open ${place} in the diff of the pull request`} onClick={() => onOpenDiff(comment)}>
                                    Open in diff
                                </Button>
                            )}
                        </>
                    )}
                </div>
            </div>
        </li>
    );
}

const CATEGORY_TONES: Record<CommentCategory, ChipTone> = { 'must-fix': 'danger', concern: 'warning', pattern: 'info', nit: 'neutral', question: 'info' };
const CATEGORY_ICONS: Partial<Record<CommentCategory, typeof CircleAlert>> = { 'must-fix': CircleAlert, concern: CircleAlert, question: CircleHelp };

/** The category of a comment as a colored chip, for example "Concern". */
function CategoryChip({ category }: { category: CommentCategory }) {
    const Icon = CATEGORY_ICONS[category];
    return (
        <Chip tone={CATEGORY_TONES[category]} icon={Icon && <Icon size={12} strokeWidth={2} />} title={COMMENT_CATEGORY_TEXT[category].description}>
            {COMMENT_CATEGORY_TEXT[category].label}
        </Chip>
    );
}

/**
 * The comments of one pull request of a group review, as cards. The check boxes share the selection of the group, so
 * the "Prompt the agents" card sends the same comments.
 */
export function GroupComments({
    group,
    comments,
    onOpenDiff
}: {
    group: PrGroup;
    comments: readonly GroupReviewComment[];
    onOpenDiff?(comment: GroupReviewComment): void;
}) {
    const selection = useGroupReviewSelection(group);
    if (comments.length === 0) return null;
    return (
        <ul className="group-review-comments">
            {comments.map(comment => (
                <CommentRow
                    key={comment.id}
                    groupId={group.id}
                    comment={comment}
                    selected={selection.isSelected(comment)}
                    disabled={selection.busy}
                    onToggle={on => selection.toggle(comment.id, on)}
                    onOpenDiff={onOpenDiff}
                />
            ))}
        </ul>
    );
}

/** A short name of a pull request of a group: "#12", or "api#12" when the group has more than one repository. */
export function shortPrLabel(group: Pick<PrGroup, 'pullRequests'>, key: string): string {
    const pr = group.pullRequests.find(item => prKey(item) === key);
    if (!pr) return key;
    const repos = new Set(group.pullRequests.map(item => repoLabel(item.repo).toLowerCase()));
    return repos.size > 1 ? `${pr.repo.name}#${pr.number}` : `#${pr.number}`;
}

/** The chips at the top of the review: the problems that block a merge, and the concerns, with their pull requests. */
function ReviewChips({ group, comments }: { group: PrGroup; comments: readonly GroupReviewComment[] }) {
    const of = (category: CommentCategory) => comments.filter(comment => splitCategory(comment.body).category === category);
    const where = (list: readonly GroupReviewComment[]) => [...new Set(list.map(comment => shortPrLabel(group, comment.key)))].join(', ');
    const blocking = of('must-fix');
    const concerns = of('concern');
    return (
        <div className="group-review-chips">
            {blocking.length > 0 ? (
                <Chip tone="danger" icon={<CircleAlert size={12} strokeWidth={2} />}>
                    {pluralize(blocking.length, 'must-fix problem')} on {where(blocking)}
                </Chip>
            ) : (
                <Chip tone="success" icon={<Check size={12} strokeWidth={2.2} />}>
                    No blocking problems
                </Chip>
            )}
            {concerns.length > 0 && (
                <Chip tone="warning" icon={<CircleAlert size={12} strokeWidth={2} />}>
                    {pluralize(concerns.length, 'concern')} on {where(concerns)}
                </Chip>
            )}
        </div>
    );
}

/**
 * The top card of the page of a group: the agent, the age, the chips, and the summary of the group review. The rows of
 * the pull requests show the summary and the comments of each pull request. Nothing shows before the first review.
 */
export function GroupReviewSummary({ group }: { group: PrGroup }) {
    const review = group.lastReview;
    const run = useGroupRun(group.id);
    const selection = useGroupReviewSelection(group);
    const [error, setError] = useState<string>();
    if (!review) return null;
    const keys = new Set(group.pullRequests.map(prKey));
    // A comment of a pull request that left the group stays visible, so the user can still read it.
    const orphans = (review.comments ?? []).filter(comment => !keys.has(comment.key));

    const clear = async () => {
        const ok = await confirmDialog({
            title: 'Clear the group review?',
            message:
                'The summary and all comments of the review go. The agent comments that wait in the review of each pull request also go. Your own comments stay.',
            confirmLabel: 'Clear',
            danger: true
        });
        if (!ok) return;
        selection.setBusy(true);
        setError(undefined);
        try {
            const undo = await clearGroupReview(group.id);
            offerUndo({ title: 'Cleared the group review', detail: group.name, undo });
        } catch (err) {
            setError(errorText(err));
        } finally {
            selection.setBusy(false);
        }
    };

    return (
        <Card as="section" className="group-review">
            <CardHeader
                title="Agent review"
                meta={<span className="card-meta-text">{[review.agent || 'The agent', formatAgo(new Date(review.at).toISOString())].join(' · ')}</span>}
                actions={
                    run.status !== 'running' && (
                        <Button variant="link-danger" title={CLEAR_GROUP_REVIEW_TITLE} disabled={selection.busy} onClick={() => void clear()}>
                            Clear review
                        </Button>
                    )
                }
            />
            <CardBody className="group-review-body">
                {review.comments && <ReviewChips group={group} comments={review.comments} />}
                {review.summary ? (
                    <Markdown className="group-review-summary" text={review.summary} />
                ) : (
                    <p className="flow-field-note">The agent wrote no summary.</p>
                )}
                {!review.comments && (
                    <p className="flow-field-note">
                        An older version of ShipWarden made this review. It did not keep the comments. Review the group again to see them.
                    </p>
                )}
                {orphans.length > 0 && (
                    <section className="group-review-pr">
                        <div className="group-review-pr-head">
                            <span className="group-review-pr-title">Pull requests that are not in the group now</span>
                        </div>
                        <ul className="group-review-orphans">
                            {orphans.map(comment => (
                                <li key={comment.id}>
                                    <span className="group-review-place">
                                        {comment.key} · {commentPlace(comment)}
                                    </span>
                                    <Markdown className="group-review-comment-body" text={comment.body} />
                                </li>
                            ))}
                        </ul>
                    </section>
                )}
                {error && <div className="form-error">{error}</div>}
            </CardBody>
        </Card>
    );
}

/**
 * The part of the saved group review for one pull request, under its row on the plan page or the group page: the
 * summary and the comments of the pull request. A click on the head opens or closes the part. It starts open when a
 * comment did not go to the agent. The check boxes share the selection of the Review card.
 */
export function PullRequestFeedback({ group, pr }: { group: PrGroup; pr: { repo: RepoRef; number: number } }) {
    const selection = useGroupReviewSelection(group);
    const key = inlineKey(pr);
    const review = group.lastReview;
    const own = selection.comments.filter(comment => comment.key.toLowerCase() === key);
    const summary = review?.summaries && Object.entries(review.summaries).find(([item]) => item.toLowerCase() === key)?.[1];
    const unsent = own.filter(comment => !comment.sentAt).length;
    // The choice of the user wins. Without it, the part is open when the pull request has a comment that did not go.
    const [choice, setChoice] = useState<{ at?: number; open: boolean }>();
    const open = choice && choice.at === review?.at ? choice.open : unsent > 0;
    if (!review || (own.length === 0 && !summary)) return null;
    const sent = own.length - unsent;
    const head = [own.length > 0 ? pluralize(own.length, 'comment') : 'No comments', sent > 0 && `${sent} sent`].filter(Boolean).join(' · ');
    return (
        <div className="pr-feedback">
            <button type="button" className="pr-feedback-toggle" aria-expanded={open} onClick={() => setChoice({ at: review.at, open: !open })}>
                <ChevronRight size={13} strokeWidth={1.8} className={`section-chevron${open ? ' open' : ''}`} />
                <span className="pr-feedback-label">Group review</span>
                <span>{head}</span>
            </button>
            {open && (
                <div className="pr-feedback-body">
                    {summary && <Markdown className="group-review-pr-summary" text={summary} />}
                    {own.length > 0 && (
                        <ul className="group-review-comments">
                            {own.map(comment => (
                                <CommentRow
                                    key={comment.id}
                                    groupId={group.id}
                                    comment={comment}
                                    selected={selection.isSelected(comment)}
                                    disabled={selection.busy}
                                    onToggle={on => selection.toggle(comment.id, on)}
                                />
                            ))}
                        </ul>
                    )}
                </div>
            )}
        </div>
    );
}
