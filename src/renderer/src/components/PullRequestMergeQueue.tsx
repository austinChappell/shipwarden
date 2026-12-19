import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, CircleCheck, CircleX, Clock } from 'lucide-react';
import { pluralize } from '@shared/format';
import { repoId, type PullRequest, type RepoRef } from '@shared/github';
import { aheadOf, estimateText, queueStateText, type MergeQueueItem } from '@shared/merge-queue';
import { openPullRequestUrl } from '../pull-request-links';
import { keyRoots } from '../query-client';
import { Card, Chip, Count } from './ui';

/**
 * The time that a loaded queue stays fresh. A new place of the pull request in the queue changes the key, so the page
 * loads the queue again only when the pull request moves.
 */
const QUEUE_STALE_MS = 60_000;

/** The query of the merge queue of the base branch of a pull request. */
export function mergeQueueQuery(repo: RepoRef, pr: PullRequest) {
    const entry = pr.mergeQueueEntry;
    return {
        queryKey: [...keyRoots.mergeQueue, repoId(repo), pr.baseRefName, pr.number, entry?.position ?? null, entry?.state ?? null],
        queryFn: () => window.shipwarden.github.mergeQueue(repo, pr.baseRefName),
        staleTime: QUEUE_STALE_MS,
        enabled: !!entry
    };
}

/** The state of a queue entry, as an icon and a short text. */
function QueueState({ item }: { item: MergeQueueItem }) {
    const icon = { size: 14, strokeWidth: 1.8 };
    const text = queueStateText(item.state);
    if (item.state === 'AWAITING_CHECKS')
        return (
            <span className="checks-label running">
                <Clock {...icon} />
                {text}
            </span>
        );
    if (item.state === 'MERGEABLE')
        return (
            <span className="checks-label passing">
                <CircleCheck {...icon} />
                {text}
            </span>
        );
    if (item.state === 'UNMERGEABLE')
        return (
            <span className="checks-label failing">
                <CircleX {...icon} />
                {text}
            </span>
        );
    return <span className="merge-queue-muted">{text}</span>;
}

function QueueRow({ item, current }: { item: MergeQueueItem; current: boolean }) {
    const label = (
        <>
            <span className="merge-queue-position">{item.position}</span>
            <span className="pr-stack-number">#{item.number}</span>
            <span className="pr-stack-title">{item.title}</span>
        </>
    );
    return (
        <li className={`pr-stack-row${current ? ' current' : ''}`} aria-current={current ? 'page' : undefined}>
            <span className="pr-stack-main">
                {current ? (
                    <span className="pr-stack-open current">{label}</span>
                ) : (
                    <button type="button" className="pr-stack-open" title={`Open #${item.number}`} onClick={() => openPullRequestUrl(item.url)}>
                        {label}
                    </button>
                )}
            </span>
            <span className="pr-stack-meta">
                {item.author && <span className="merge-queue-muted">{item.author}</span>}
                {current ? <Chip tone="info">This pull request</Chip> : <QueueState item={item} />}
            </span>
        </li>
    );
}

/**
 * The pull requests in front of a pull request in the merge queue of its base branch, the next to merge first. Shows
 * nothing when the pull request is not in a merge queue.
 */
export function PullRequestMergeQueue({ repo, pr }: { repo: RepoRef; pr: PullRequest }) {
    const queue = useQuery(mergeQueueQuery(repo, pr)).data;
    const [open, setOpen] = useState(true);
    const listId = useId();
    if (!pr.mergeQueueEntry || !queue) return null;
    const ahead = aheadOf(queue, pr.number);
    if (ahead === undefined) return null;
    const current = queue.items[ahead.length];
    const behind = queue.total - ahead.length - 1;
    const where = ahead.length === 0 ? 'This pull request is the next to merge.' : `${pluralize(ahead.length, 'pull request')} in front of this one.`;
    const estimate = current?.estimatedSeconds != null ? ` GitHub estimates the merge in ${estimateText(current.estimatedSeconds)}.` : '';
    const after = behind > 0 ? ` ${behind} after it.` : '';
    return (
        <Card as="section" className="pr-stack merge-queue">
            <h3 className="pr-stack-heading">
                <button type="button" className="card-header pr-stack-toggle" aria-expanded={open} aria-controls={listId} onClick={() => setOpen(!open)}>
                    <ChevronRight size={14} strokeWidth={1.8} className={`group-chevron${open ? ' open' : ''}`} aria-hidden="true" />
                    <span className="card-heading">
                        <span className="card-title-row">
                            <span className="card-title">Merge queue</span>
                            <Count value={queue.total} label={`${pluralize(queue.total, 'pull request')} in the merge queue of ${queue.branch}`} />
                        </span>
                        <span className="card-description">
                            {where}
                            {after}
                            {estimate}
                        </span>
                    </span>
                </button>
            </h3>
            {open && (
                <ol id={listId} className="pr-stack-list">
                    {[...ahead, ...(current ? [current] : [])].map(item => (
                        <QueueRow key={item.number} item={item} current={item.number === pr.number} />
                    ))}
                </ol>
            )}
        </Card>
    );
}
