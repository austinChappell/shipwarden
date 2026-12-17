import { useId, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Bot, Check, Eraser, LoaderCircle, MessageSquare, Users, X } from 'lucide-react';
import type { DiffSide, PendingComment, PullRequest, PullRequestFile, ReviewEvent } from '@shared/github';
import type { ReviewStrictness } from '@shared/review-strictness';
import { SWARM_STEP_TEXT, type SwarmStep } from '@shared/review-swarm';
import type { AgentReviewOptions, AutoApproveState } from '../github/review-store';
import { decisionEvents, firstUndecided, pendingText, REVIEW_EVENT_TEXT, reviewButtons, reviewEvents, undecidedText } from '../github/review-state';
import { Button, ButtonGroup, Card, CardBody, CardFooter, CardHeader, SplitButton } from './ui';
import { STRICTNESS_MENU_TITLE, strictnessMenuItems, strictnessTitle } from './review-strictness-menu';
import { MentionTextarea } from './MentionTextarea';

/** The tooltip of the buttons that start an agent review. */
export const AGENT_REVIEW_TITLE =
    'An agent reviews the changes. You accept or remove each of its comments. Nothing goes to GitHub until you submit the review.';

interface Props {
    pr: PullRequest;
    overview: boolean;
    /** The text of the review. */
    body: string;
    onBody(value: string): void;
    pending: PendingComment[];
    files: PullRequestFile[] | undefined;
    busy: boolean;
    onSubmit(event: ReviewEvent): void;
    onOpenDiff(pr: PullRequest, file: PullRequestFile, line?: number, side?: DiffSide): void;
    /** Starts and stops an agent review. Without it, the card has no Run agent review button. */
    agentReview?: AgentReviewControl;
}

/** The state of the agent review of a pull request, and the functions that start and stop it. */
export interface AgentReviewControl {
    running: boolean;
    /** The progress of a running review, for example "2 of 4 reviewers are done". */
    progress?: string;
    /** All reviewers and check rounds of a running review. */
    steps?: SwarmStep[];
    /** The strictness of a run without a selected level. Undefined while it loads. */
    defaultStrictness?: ReviewStrictness;
    /** Starts a review. A missing value uses the default of the repository and the settings. */
    run(options?: AgentReviewOptions): void;
    /** Opens the dialog that selects the reviewers and the check rounds of one review. */
    choose?: () => void;
    cancel(): void;
    /** Removes the comments and the summary of the agent review. Undefined when there is nothing to remove. */
    clear?: () => void;
    /** The approval that waits for the agent review, or its result. */
    autoApprove?: AutoApproveState;
    /** Approves the pull request when the running review finishes without comments. */
    approveWhenClean(): void;
    cancelApproveWhenClean(): void;
}

/** The tooltip of the button that sets the approval for the end of the agent review. */
const AUTO_APPROVE_TITLE = 'ShipWarden approves the pull request when the agent review finishes without comments. Else, it does not approve.';

/** The state of the approval that waits for the agent review. */
function AutoApproveNote({ control }: { control: AgentReviewControl }) {
    const { autoApprove } = control;
    if (!autoApprove) return null;
    return (
        <div className="panel-note" role="status">
            {autoApprove.status === 'waiting' && (
                <>
                    Waiting for the agent review. ShipWarden approves if it has no comments.{' '}
                    <Button variant="link" onClick={control.cancelApproveWhenClean}>
                        Do not approve
                    </Button>
                </>
            )}
            {autoApprove.status === 'sending' && 'The agent review has no comments. Approving…'}
            {autoApprove.status === 'approved' && 'The agent review had no comments. ShipWarden sent your approval without the agent summary.'}
            {autoApprove.status === 'held' && `ShipWarden did not approve. ${autoApprove.reason}`}
        </div>
    );
}

/** The steps of a running agent review: each reviewer, then each check round. The list always shows all steps. */
function AgentReviewSteps({ steps }: { steps: SwarmStep[] }) {
    return (
        <ul className="agent-review-steps" aria-label="Progress of the agent review">
            {steps.map(step => (
                <li key={step.key} className={`agent-review-step ${step.state}`} title={step.error}>
                    <span className="agent-review-step-dot" aria-hidden="true" />
                    <span className="agent-review-step-name">{step.name}</span>
                    <span className="agent-review-step-state">{SWARM_STEP_TEXT[step.state]}</span>
                </li>
            ))}
        </ul>
    );
}

/** The menu item that opens the dialog of the reviewers and the check rounds. */
export const CHOOSE_REVIEWERS_LABEL = 'Choose reviewers…';
export const CHOOSE_REVIEWERS_TITLE = 'Select the specialist reviewers and the check rounds of one review.';

/** The tooltip of the buttons that remove an agent review. */
export const CLEAR_AGENT_REVIEW_TITLE = 'Remove all comments of the agent review, also the accepted comments, and its summary. Your own comments stay.';

/** The button that starts an agent review. While the review runs, it shows the progress and a Cancel button. */
function AgentReviewButton({ control }: { control: AgentReviewControl }) {
    if (control.running) {
        return (
            <ButtonGroup size="sm" label="Agent review">
                <Button size="sm" icon={<LoaderCircle size={13} className="spin" />} title={control.progress} disabled>
                    Agent review in progress
                </Button>
                <Button
                    size="sm"
                    className="button-group-arrow"
                    icon={<X size={13} strokeWidth={1.8} />}
                    title="Cancel the agent review"
                    aria-label="Cancel the agent review"
                    onClick={control.cancel}
                />
            </ButtonGroup>
        );
    }
    return (
        <SplitButton
            size="sm"
            icon={<Bot size={14} strokeWidth={1.6} />}
            label="Run agent review"
            title={strictnessTitle(AGENT_REVIEW_TITLE, control.defaultStrictness)}
            onClick={() => control.run()}
            menuTitle={control.choose ? 'Select how strict the agent review is, or select the reviewers' : STRICTNESS_MENU_TITLE}
            items={[
                ...strictnessMenuItems(control.defaultStrictness, strictness => control.run({ strictness })),
                ...(control.choose
                    ? [
                          'separator' as const,
                          {
                              label: CHOOSE_REVIEWERS_LABEL,
                              icon: <Users size={14} strokeWidth={1.6} />,
                              title: CHOOSE_REVIEWERS_TITLE,
                              onSelect: control.choose
                          }
                      ]
                    : [])
            ]}
        />
    );
}

/** The card where the user writes a review and submits it. The Overview tab shows it in the side column. */
export function PullRequestReviewCard({ pr, overview, body, onBody, pending, files, busy, onSubmit, onOpenDiff, agentReview }: Props) {
    const summaryId = useId();
    const events = reviewEvents(pr);
    const autoApprove = agentReview?.autoApprove?.status;
    // While the approval goes out, a second review must not start.
    const { undecided, canComment, canDecide } = reviewButtons({ events, body, pending, busy: busy || autoApprove === 'sending' });
    const first = firstUndecided(pending, files);
    const firstFile = first?.file;
    // ⌘↵ in the review text submits a comment without a decision.
    const onReviewKey = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
        if (event.key === 'Enter' && event.metaKey && canComment) {
            event.preventDefault();
            onSubmit('COMMENT');
        }
    };
    /** The overview page shows the review decisions as large buttons. */
    const size = overview ? 'lg' : undefined;
    const eventButton = (event: ReviewEvent) =>
        event === 'COMMENT' ? (
            <Button key={event} size={size} disabled={!canComment} onClick={() => onSubmit(event)}>
                Comment
            </Button>
        ) : event === 'APPROVE' ? (
            <Button key={event} variant="success" size={size} icon={<Check size={14} strokeWidth={2} />} disabled={!canDecide} onClick={() => onSubmit(event)}>
                Approve
            </Button>
        ) : (
            <Button key={event} size={size} disabled={!canDecide} onClick={() => onSubmit(event)}>
                {REVIEW_EVENT_TEXT[event].button}
            </Button>
        );
    const decisions = decisionEvents(events, overview);
    const pendingPill = pending.length > 0 && (
        <span className="pending-pill" title="These comments go out with this review.">
            <MessageSquare size={12} strokeWidth={1.8} />
            {pendingText(pending.length)}
        </span>
    );
    const undecidedNote = undecided > 0 && (
        <div className="panel-note review-undecided">
            {undecidedText(undecided)}
            {first && firstFile && (
                <>
                    {' '}
                    <Button variant="link" onClick={() => onOpenDiff(pr, firstFile, first.comment.line, first.comment.side)}>
                        Show the first one
                    </Button>
                </>
            )}
        </div>
    );

    if (!overview) {
        return (
            <Card as="section" className="review-card" aria-label="Your review">
                <CardHeader title="Your review" meta={pendingPill} />
                <CardBody className="review-card-body">
                    <MentionTextarea
                        className="input textarea review-text"
                        value={body}
                        placeholder="Write a summary of your review (optional)"
                        onValueChange={onBody}
                        onKeyDown={onReviewKey}
                    />
                    {undecidedNote}
                </CardBody>
                <CardFooter>{events.map(eventButton)}</CardFooter>
            </Card>
        );
    }
    return (
        <Card as="section" className="review-card" aria-label="Your review">
            <CardHeader
                title="Your review"
                actions={
                    agentReview && (
                        <>
                            {agentReview.clear && (
                                <Button
                                    size="sm"
                                    variant="danger"
                                    icon={<Eraser size={14} strokeWidth={1.6} />}
                                    title={CLEAR_AGENT_REVIEW_TITLE}
                                    onClick={agentReview.clear}
                                >
                                    Clear
                                </Button>
                            )}
                            <AgentReviewButton control={agentReview} />
                        </>
                    )
                }
            />
            <CardBody className="review-card-body">
                {(pr.viewerIsRequested || pendingPill) && (
                    <div className="review-card-notes">
                        {pr.viewerIsRequested && <span className="review-requested">Requested from you</span>}
                        {pendingPill}
                    </div>
                )}
                {agentReview?.running && agentReview.steps && <AgentReviewSteps steps={agentReview.steps} />}
                <label className="field" htmlFor={summaryId}>
                    <span className="field-label">Summary (optional)</span>
                    <MentionTextarea
                        id={summaryId}
                        className="input textarea review-summary"
                        value={body}
                        placeholder={pr.author?.login ? `Leave a note for ${pr.author.login}…` : 'Leave a note…'}
                        onValueChange={onBody}
                        onKeyDown={onReviewKey}
                    />
                </label>
                {undecidedNote}
                {agentReview && <AutoApproveNote control={agentReview} />}
                <div className="review-decisions">
                    {agentReview?.running && pr.state === 'OPEN' && events.includes('APPROVE') && autoApprove !== 'waiting' && (
                        <Button
                            size="lg"
                            icon={<Bot size={14} strokeWidth={1.6} />}
                            title={AUTO_APPROVE_TITLE}
                            disabled={!canDecide}
                            onClick={agentReview.approveWhenClean}
                        >
                            Approve if no comments
                        </Button>
                    )}
                    {decisions.map(eventButton)}
                </div>
                {decisions.length < events.length && (
                    <div className="review-card-foot">
                        <span className="review-shortcut" title="Press ⌘↵ in the summary to submit a comment without a decision.">
                            Comment only: ⌘↵
                        </span>
                    </div>
                )}
            </CardBody>
        </Card>
    );
}
