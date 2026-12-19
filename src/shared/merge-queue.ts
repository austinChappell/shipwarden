import { pluralize } from './format';
import type { MergeQueueEntry } from './github';

// The merge queue of a base branch. The page and the operation `pr.queue` both use these types and functions.

/** One pull request in a merge queue. */
export interface MergeQueueItem {
    /** The place in the queue. 1 is the next to merge. */
    position: number;
    state: MergeQueueEntry['state'];
    number: number;
    title: string;
    url: string;
    /** The login of the author of the pull request. */
    author: string | null;
    /** The time that the pull request went into the queue, as an ISO text. Null when not known. */
    enqueuedAt: string | null;
    /** The estimate of the host in seconds until the merge. Null when not known. */
    estimatedSeconds: number | null;
}

/** The merge queue of a base branch. */
export interface MergeQueue {
    branch: string;
    /** The address of the queue on the code host. Null when not known. */
    url: string | null;
    /** The pull requests in the queue, the next to merge first. The list can stop before the end of the queue. */
    items: MergeQueueItem[];
    /** The number of pull requests in the queue. This can be more than the length of `items`. */
    total: number;
}

/** The maximum number of queue entries that the host sends. */
export const MERGE_QUEUE_LIMIT = 100;

/** The pull requests in front of the pull request with the number. Undefined when it is not in the list. */
export function aheadOf(queue: MergeQueue, number: number): MergeQueueItem[] | undefined {
    const index = queue.items.findIndex(item => item.number === number);
    return index < 0 ? undefined : queue.items.slice(0, index);
}

/** A time estimate, for example "about 5 minutes". Seconds less than one minute give "less than a minute". */
export function estimateText(seconds: number): string {
    if (seconds < 60) return 'less than a minute';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `about ${pluralize(minutes, 'minute')}`;
    return `about ${pluralize(Math.round(minutes / 60), 'hour')}`;
}

/** The text of the state of a queue entry, for a person. */
export function queueStateText(state: MergeQueueEntry['state']): string {
    switch (state) {
        case 'AWAITING_CHECKS':
            return 'Running checks';
        case 'MERGEABLE':
            return 'Ready to merge';
        case 'UNMERGEABLE':
            return 'Cannot merge';
        case 'LOCKED':
            return 'Locked';
        default:
            return 'Queued';
    }
}

/** The merge queue as lines of text, with a mark on the pull request with the number `current`. */
export function mergeQueueText(queue: MergeQueue, current: number): string {
    if (queue.total === 0) return `The merge queue of ${queue.branch} is empty.`;
    const ahead = aheadOf(queue, current);
    const head =
        ahead === undefined
            ? `#${current} is not in the merge queue of ${queue.branch}. ${pluralize(queue.total, 'pull request')} in the queue.`
            : ahead.length === 0
              ? `#${current} is the next to merge into ${queue.branch}.`
              : `${pluralize(ahead.length, 'pull request')} in front of #${current} in the merge queue of ${queue.branch}.`;
    const lines = [head];
    for (const item of queue.items) {
        const mark = item.number === current ? '→' : ' ';
        const estimate = item.estimatedSeconds !== null ? `, ${estimateText(item.estimatedSeconds)}` : '';
        lines.push(
            `${mark} ${item.position}. #${item.number}  ${item.title}  [${queueStateText(item.state).toLowerCase()}${estimate}]  ${item.author ?? ''}`.trimEnd()
        );
    }
    if (queue.total > queue.items.length) lines.push(`  … and ${queue.total - queue.items.length} more.`);
    return lines.join('\n');
}
