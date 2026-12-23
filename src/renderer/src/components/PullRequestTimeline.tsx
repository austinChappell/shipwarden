import type { ReactNode } from 'react';
import {
    Bookmark,
    Bot,
    CircleSlash,
    Eye,
    EyeOff,
    GitBranch,
    GitCommitHorizontal,
    GitMerge,
    GitPullRequest,
    GitPullRequestClosed,
    GitPullRequestDraft,
    Pencil,
    Tag,
    UserMinus,
    UserPlus,
    type LucideIcon
} from 'lucide-react';
import {
    hostLabel,
    type GitHubLabel,
    type GitHubUser,
    type PullRequest,
    type PullRequestCommit,
    type Reaction,
    type RepoTarget,
    type TimelineEvent
} from '@shared/github';
import { ReactionAddButton, ReactionList, useReactionState, type ReactionActions } from './Reactions';
import { commentPrompt, reviewPrompt, reviewThreads } from '../github/agent-prompts';
import { pluralize } from '@shared/format';
import { timeAgo } from '../util';
import { openLink } from '../links';
import { Markdown } from './Markdown';
import { buildTimeline, type TimelineItem } from './pr-timeline';
import { Avatar } from './Avatar';
import { authorName } from './author-name';
import { EditHistoryButton } from './EditHistory';
import { Button, Card, CardBody, Chip, type ChipTone, IconButton } from './ui';

/** The chip tone of a review state: approved is success, changes requested is review. The other states are neutral. */
export function reviewStateTone(state: string): ChipTone {
    if (state === 'APPROVED' || state === 'APPROVED_WITH_SUGGESTIONS') return 'success';
    if (state === 'CHANGES_REQUESTED') return 'review';
    return 'neutral';
}

export const REVIEW_STATE_TEXT: Record<string, string> = {
    APPROVED: 'approved',
    CHANGES_REQUESTED: 'requested changes',
    COMMENTED: 'reviewed',
    DISMISSED: 'dismissed',
    APPROVED_WITH_SUGGESTIONS: 'approved with suggestions',
    WAITING_FOR_AUTHOR: 'is waiting for the author',
    REJECTED: 'rejected'
};

function When({ iso }: { iso: string }) {
    if (!iso) return null;
    return (
        <time className="pr-timeline-time" dateTime={iso} title={new Date(iso).toLocaleString()}>
            {timeAgo(iso)}
        </time>
    );
}

/**
 * Finds the avatar URL of a login. The pull request data has the avatars of the author, the commenters, the reviewers
 * and the assignees. For another GitHub login, the URL "github.com/<login>.png" sends the avatar. Azure DevOps has no such URL.
 */
function avatarUrlOf(pr: PullRequest, login: string): string | undefined {
    const users = [pr.author, ...pr.assignees, ...pr.issueComments.map(comment => comment.author), ...pr.reviews.map(review => review.author)];
    const known = users.find(user => user?.login === login && user.avatarUrl)?.avatarUrl;
    if (known) return known;
    if (pr.host === 'azure' || pr.host === 'gitlab' || pr.host === 'bitbucket' || pr.host === 'gitea' || !/^[A-Za-z0-9-]+$/.test(login)) return undefined;
    return `https://github.com/${login}.png`;
}

/** The small avatar before the name of the actor of an event. */
function ActorAvatar({ pr, login }: { pr: PullRequest; login: string | null }) {
    if (!login) return null;
    return <Avatar login={login} url={avatarUrlOf(pr, login)} size={20} className="pr-timeline-actor-avatar" />;
}

/**
 * A comment or a review: the avatar of the author on the line, and a card at its right.
 * The header shows the buttons that add a reaction and that send the text to the agent. The reaction chips follow the body.
 */
function CardRow({
    author,
    subjectId,
    body,
    reactions,
    reactionActions,
    agentPrompt,
    onSendToAgent,
    tone,
    header
}: {
    author: GitHubUser | null;
    subjectId: string;
    body: string;
    reactions: readonly Reaction[] | undefined;
    reactionActions?: ReactionActions;
    /** The prompt that the agent button sends. Without it, the card has no agent button. */
    agentPrompt?: () => string;
    onSendToAgent?(prompt: string): void;
    /** The color of the border, for example "ok" for an approved review and "merge" (purple) for requested changes. */
    tone?: 'ok' | 'merge';
    header: ReactNode;
}) {
    const { name, bot } = authorName(author?.login);
    const hasBody = body.trim() !== '';
    const reactionState = useReactionState(subjectId, reactions, hasBody ? reactionActions : undefined);
    const sendable = onSendToAgent && agentPrompt;
    return (
        <li className="pr-timeline-item pr-timeline-event">
            <Avatar login={name} url={author?.avatarUrl} size={34} className={`pr-timeline-badge${bot ? ' bot' : ''}`} />
            <Card tone={tone} className="pr-timeline-card">
                <div className="card-header">
                    <span className="pr-timeline-card-title">
                        <strong>{name}</strong>
                        {bot && <Chip className="pr-timeline-bot">bot</Chip>} {header}
                    </span>
                    {(reactionState || sendable) && (
                        <span className="card-actions">
                            {reactionState && <ReactionAddButton state={reactionState} look="icon" />}
                            {sendable && (
                                <IconButton
                                    size="sm"
                                    icon={<Bot size={14} strokeWidth={1.6} />}
                                    label="Send this to the agent"
                                    onClick={() => onSendToAgent(agentPrompt())}
                                />
                            )}
                        </span>
                    )}
                </div>
                {hasBody && (
                    <CardBody>
                        <Markdown className="pr-timeline-body" text={body} />
                        {reactionState && <ReactionList state={reactionState} />}
                    </CardBody>
                )}
            </Card>
        </li>
    );
}

function LabelChip({ label }: { label: GitHubLabel }) {
    return (
        <Chip tone="label" title={label.description ?? undefined}>
            {label.name}
        </Chip>
    );
}

/** The icon and the text of one event. The text starts after the name of the actor. */
function describe(event: TimelineEvent, pr: PullRequest): { icon: LucideIcon; tone?: string; text: ReactNode } {
    switch (event.kind) {
        case 'assigned':
            return {
                icon: UserPlus,
                text:
                    event.user === event.actor ? (
                        'self-assigned this'
                    ) : (
                        <>
                            assigned <strong>{event.user}</strong>
                        </>
                    )
            };
        case 'unassigned':
            return {
                icon: UserMinus,
                text:
                    event.user === event.actor ? (
                        'removed their assignment'
                    ) : (
                        <>
                            unassigned <strong>{event.user}</strong>
                        </>
                    )
            };
        case 'labeled':
            return {
                icon: Tag,
                text: (
                    <>
                        added the <LabelChip label={event.label} /> label
                    </>
                )
            };
        case 'unlabeled':
            return {
                icon: Tag,
                text: (
                    <>
                        removed the <LabelChip label={event.label} /> label
                    </>
                )
            };
        case 'reviewRequested':
            return {
                icon: Eye,
                text: (
                    <>
                        requested a review from <strong>{event.reviewer}</strong>
                    </>
                )
            };
        case 'reviewRequestRemoved':
            return {
                icon: EyeOff,
                text: (
                    <>
                        removed the review request for <strong>{event.reviewer}</strong>
                    </>
                )
            };
        case 'closed':
            return { icon: GitPullRequestClosed, tone: 'closed', text: 'closed this' };
        case 'reopened':
            return { icon: GitPullRequest, tone: 'open', text: 'reopened this' };
        case 'merged':
            return {
                icon: GitMerge,
                tone: 'merged',
                text: (
                    <>
                        merged{' '}
                        {event.commit && (
                            <>
                                commit{' '}
                                {event.commitUrl ? (
                                    <Button
                                        variant="link"
                                        className="mono"
                                        title={`Open the commit on ${hostLabel(pr.host)}`}
                                        onClick={click => openLink(event.commitUrl!, click)}
                                    >
                                        {event.commit}
                                    </Button>
                                ) : (
                                    <code>{event.commit}</code>
                                )}{' '}
                            </>
                        )}
                        into <code>{event.base}</code>
                    </>
                )
            };
        case 'readyForReview':
            return { icon: GitPullRequest, text: 'marked this pull request as ready for review' };
        case 'convertToDraft':
            return { icon: GitPullRequestDraft, text: 'marked this pull request as a draft' };
        case 'autoMergeEnabled':
            return { icon: GitMerge, text: 'turned on auto-merge' };
        case 'autoMergeDisabled':
            return { icon: GitMerge, text: 'turned off auto-merge' };
        case 'addedToMergeQueue':
            return { icon: GitMerge, text: 'added this pull request to the merge queue' };
        case 'removedFromMergeQueue':
            return { icon: GitMerge, text: 'removed this pull request from the merge queue' };
        case 'renamed':
            return {
                icon: Pencil,
                text: (
                    <>
                        changed the title from <del>{event.from}</del> to <strong>{event.to}</strong>
                    </>
                )
            };
        case 'forcePushed':
            return {
                icon: GitBranch,
                text: (
                    <>
                        force-pushed the branch
                        {event.before && event.after && (
                            <>
                                {' '}
                                from <code>{event.before}</code> to <code>{event.after}</code>
                            </>
                        )}
                    </>
                )
            };
        case 'headRefDeleted':
            return {
                icon: GitBranch,
                text: (
                    <>
                        deleted the <code>{event.branch}</code> branch
                    </>
                )
            };
        case 'headRefRestored':
            return { icon: GitBranch, text: 'restored the head branch' };
        case 'baseChanged':
            return {
                icon: GitBranch,
                text: (
                    <>
                        changed the base branch from <code>{event.from}</code> to <code>{event.to}</code>
                    </>
                )
            };
        case 'reviewDismissed':
            return {
                icon: CircleSlash,
                text: (
                    <>
                        dismissed the review of <strong>{event.reviewer ?? 'unknown'}</strong>
                        {event.message && <>: {event.message}</>}
                    </>
                )
            };
        case 'referenced':
            return {
                icon: Bookmark,
                text: (
                    <>
                        mentioned this in{' '}
                        <Button variant="link" title={event.url} onClick={click => openLink(event.url, click)}>
                            {event.title} {event.repo}#{event.number}
                        </Button>
                    </>
                )
            };
    }
}

function EventRow({ event, pr }: { event: TimelineEvent; pr: PullRequest }) {
    const { icon: Icon, tone, text } = describe(event, pr);
    return (
        <li className="pr-timeline-item pr-timeline-event">
            <span className={`pr-timeline-badge${tone ? ` ${tone}` : ''}`}>
                <Icon size={14} strokeWidth={1.8} />
            </span>
            <div className="pr-timeline-text">
                <ActorAvatar pr={pr} login={event.actor} />
                <strong>{event.actor ?? 'unknown'}</strong> {text} <When iso={event.createdAt} />
            </div>
        </li>
    );
}

/** The "edited" button of a comment or a review. Nothing when nobody changed the text, or without a target. */
function Edited({
    target,
    subjectId,
    lastEditedAt,
    editor
}: {
    target?: RepoTarget;
    subjectId: string;
    lastEditedAt?: string | null;
    editor?: GitHubUser | null;
}) {
    if (!target || !lastEditedAt) return null;
    return <EditHistoryButton target={target} subjectId={subjectId} lastEditedAt={lastEditedAt} editor={editor} />;
}

function Row({
    item,
    pr,
    target,
    reactions,
    onOpenCommit,
    onSendToAgent
}: {
    item: TimelineItem;
    pr: PullRequest;
    target?: RepoTarget;
    reactions?: ReactionActions;
    onOpenCommit?(commit: PullRequestCommit): void;
    onSendToAgent?(prompt: string): void;
}) {
    switch (item.type) {
        case 'comment':
            return (
                <CardRow
                    author={item.comment.author}
                    subjectId={item.comment.id}
                    body={item.comment.body}
                    reactions={item.comment.reactions}
                    reactionActions={reactions}
                    agentPrompt={item.comment.body.trim() ? () => commentPrompt(pr, item.comment.author?.login ?? null, item.comment.body) : undefined}
                    onSendToAgent={onSendToAgent}
                    header={
                        <>
                            commented <When iso={item.createdAt} />{' '}
                            <Edited target={target} subjectId={item.comment.id} lastEditedAt={item.comment.lastEditedAt} editor={item.comment.editor} />
                        </>
                    }
                />
            );
        case 'review': {
            const { review, dismissed } = item;
            const sendable = review.body.trim() !== '' || reviewThreads(pr, review).length > 0;
            return (
                <CardRow
                    author={review.author}
                    subjectId={review.id}
                    body={review.body}
                    reactions={review.reactions}
                    reactionActions={reactions}
                    agentPrompt={sendable ? () => reviewPrompt(pr, review) : undefined}
                    onSendToAgent={onSendToAgent}
                    tone={dismissed ? undefined : review.state === 'APPROVED' ? 'ok' : review.state === 'CHANGES_REQUESTED' ? 'merge' : undefined}
                    header={
                        <>
                            <Chip tone={reviewStateTone(review.state)}>{REVIEW_STATE_TEXT[review.state] ?? review.state.toLowerCase()}</Chip>{' '}
                            {dismissed && (
                                <>
                                    <Chip tone="neutral" title="A user dismissed this review later">
                                        dismissed
                                    </Chip>{' '}
                                </>
                            )}
                            <When iso={item.createdAt} />{' '}
                            <Edited target={target} subjectId={review.id} lastEditedAt={review.lastEditedAt} editor={review.editor} />
                        </>
                    }
                />
            );
        }
        case 'commits': {
            const authors = [...new Set(item.commits.map(commit => commit.author ?? 'unknown'))];
            return (
                <li className="pr-timeline-item pr-timeline-event">
                    <span className="pr-timeline-badge">
                        <GitCommitHorizontal size={14} strokeWidth={1.8} />
                    </span>
                    <div className="pr-timeline-text">
                        <ActorAvatar pr={pr} login={authors[0] ?? null} />
                        <strong>{authors.join(', ')}</strong> added {pluralize(item.commits.length, 'commit')} <When iso={item.createdAt} />
                        <ul className="pr-timeline-commits">
                            {item.commits.map(commit => (
                                <li key={commit.oid}>
                                    {onOpenCommit ? (
                                        <button
                                            className="pr-timeline-commit-open"
                                            title="Show the changes of this commit"
                                            onClick={() => onOpenCommit(commit)}
                                        >
                                            <span className="pr-timeline-commit-title">{commit.messageHeadline}</span>
                                            <code className="pr-timeline-commit-sha">{commit.abbreviatedOid}</code>
                                        </button>
                                    ) : (
                                        <>
                                            <span className="pr-timeline-commit-title" title={commit.messageHeadline}>
                                                {commit.messageHeadline}
                                            </span>
                                            <Button
                                                variant="link"
                                                className="mono"
                                                title={`Open the commit on ${hostLabel(pr.host)}`}
                                                onClick={event => openLink(commit.url, event)}
                                            >
                                                {commit.abbreviatedOid}
                                            </Button>
                                        </>
                                    )}
                                </li>
                            ))}
                        </ul>
                    </div>
                </li>
            );
        }
        case 'event':
            return <EventRow event={item.event} pr={pr} />;
    }
}

/** The activity of a pull request on the Overview tab: comments, reviews, commits and events in one timeline, the oldest first. */
/** With `onOpenCommit`, a click on a commit shows its diff in ShipWarden. Without it, the SHA is a link to the host. */
/** With `onSendToAgent`, each comment and review has a button that sends it to the agent. A review prompt also has its open threads. */
/** With `target`, a changed comment or review has an "edited" button that shows its edit history. */
export function PullRequestTimeline({
    pr,
    target,
    reactions,
    onOpenCommit,
    onSendToAgent
}: {
    pr: PullRequest;
    target?: RepoTarget;
    reactions?: ReactionActions;
    onOpenCommit?(commit: PullRequestCommit): void;
    onSendToAgent?(prompt: string): void;
}) {
    const items = buildTimeline(pr);
    return (
        <section className="pr-section">
            <div className="section-title">Activity</div>
            {items.length === 0 ? (
                <div className="panel-note">No activity yet.</div>
            ) : (
                <ol className="pr-timeline">
                    {items.map(item => (
                        <Row
                            key={`${item.type}:${item.id}`}
                            item={item}
                            pr={pr}
                            target={target}
                            reactions={reactions}
                            onOpenCommit={onOpenCommit}
                            onSendToAgent={onSendToAgent}
                        />
                    ))}
                </ol>
            )}
        </section>
    );
}
