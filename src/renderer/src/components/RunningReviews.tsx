import { ChevronRight } from 'lucide-react';
import { formatElapsed } from '@shared/agent-overview';
import { pluralize } from '@shared/format';
import { runningReviewText, type RunningReview } from '@shared/running-reviews';
import { Chip } from './ui';

interface Props {
    reviews: readonly RunningReview[];
    /** The time now, in milliseconds. */
    now: number;
    onOpen(review: RunningReview): void;
}

/** Where a review runs: the repository and the number of the pull request, or the size of the PR group. */
function reviewPlace(review: RunningReview): string {
    const [pr] = review.pullRequests;
    if (review.groupId || !pr) return `PR group · ${pluralize(review.pullRequests.length, 'pull request')}`;
    return `${pr.repo.owner}/${pr.repo.name} #${pr.number}`;
}

/** The agent reviews that run now, in the Agents view. These agents have no terminal. A row opens the pull request or the group. */
export function RunningReviews({ reviews, now, onOpen }: Props) {
    return (
        <section className="agents-group" aria-labelledby="agents-group-reviews">
            <h2 id="agents-group-reviews">
                <span>
                    PR reviews <span className="agents-group-count">({reviews.length})</span>
                </span>
            </h2>
            {/* biome-ignore lint/a11y/noRedundantRoles: Safari removes the list role when the list has no bullets. */}
            <ul className="agents-list" role="list">
                {reviews.map(review => {
                    const progress = runningReviewText(review);
                    const place = reviewPlace(review);
                    return (
                        <li key={review.id}>
                            <button
                                className="agent-row working"
                                data-nav-item
                                aria-label={[review.title, 'Reviewing', progress, place].join('. ')}
                                onClick={() => onOpen(review)}
                            >
                                <span className="status-dot working" aria-hidden />
                                <span className="agent-main">
                                    <span className="agent-name" title={review.title}>
                                        {review.title}
                                    </span>
                                    <span className="agent-activity" title={progress}>
                                        {progress}
                                    </span>
                                </span>
                                <span className="agent-side">
                                    <span className="agent-state-line">
                                        <span className="agent-since">{formatElapsed(review.startedAt, now)}</span>
                                        <Chip tone="pending">Reviewing</Chip>
                                    </span>
                                    <span className="agent-where">
                                        <span className="agent-where-text" title={place}>
                                            {place}
                                        </span>
                                    </span>
                                </span>
                                <ChevronRight size={14} strokeWidth={1.8} className="agent-chevron" aria-hidden />
                            </button>
                        </li>
                    );
                })}
            </ul>
        </section>
    );
}
