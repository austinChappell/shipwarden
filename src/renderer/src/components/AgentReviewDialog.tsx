import { useRef, useState } from 'react';
import { Bot, X } from 'lucide-react';
import { REVIEW_STRICTNESS_LEVELS, REVIEW_STRICTNESS_TEXT, type ReviewStrictness } from '@shared/review-strictness';
import type { RepoRef } from '@shared/github';
import { swarmPlan, swarmPlanText } from '@shared/review-swarm';
import type { AgentReviewOptions } from '../github/review-store';
import { useReviewSwarmSettings } from '../github/review-strictness';
import { Button, Checkbox, Field, IconButton, Select } from './ui';
import { ROUND_OPTIONS } from './ReviewSwarmSettings';
import { useModal } from './use-modal';

interface Props {
    /** The repositories of the pull requests. Their defaults are the first values. */
    repos: readonly RepoRef[];
    /** The title of the dialog, for example "Run agent review". */
    title?: string;
    /** The strictness of a review without a choice. Undefined while it loads. */
    defaultStrictness?: ReviewStrictness;
    onRun(options: AgentReviewOptions): void;
    onClose(): void;
}

/**
 * The dialog that selects the reviewers, the check rounds, and the strictness of one agent review. The values of the
 * settings are the first values.
 */
export function AgentReviewDialog({ repos, title = 'Run agent review', defaultStrictness, onRun, onClose }: Props) {
    const dialog = useRef<HTMLDivElement>(null);
    useModal(dialog);
    const swarm = useReviewSwarmSettings(repos);
    const [chosenReviewers, setReviewers] = useState<string[]>();
    const [chosenRounds, setRounds] = useState<number>();
    const [chosenStrictness, setStrictness] = useState<ReviewStrictness>();
    const reviewers = chosenReviewers ?? swarm?.defaultReviewers ?? [];
    const rounds = chosenRounds ?? swarm?.rounds ?? 0;
    const strictness = chosenStrictness ?? defaultStrictness;
    const plan = swarm ? swarmPlan(swarm, { reviewers, rounds }) : undefined;
    const runs = plan ? Math.max(1, plan.reviewers.length) + plan.rounds : 0;
    const toggle = (id: string, on: boolean) => setReviewers(on ? [...reviewers, id] : reviewers.filter(item => item !== id));
    const run = () => {
        onRun({ reviewers, rounds, ...(strictness ? { strictness } : {}) });
        onClose();
    };

    return (
        <div className="modal-backdrop" onMouseDown={event => event.target === event.currentTarget && onClose()}>
            <div
                ref={dialog}
                className="modal agent-review-dialog"
                role="dialog"
                aria-modal="true"
                aria-label={title}
                onKeyDown={event => {
                    if (event.key === 'Escape') onClose();
                }}
            >
                <header className="modal-header">
                    <Bot size={15} strokeWidth={1.8} />
                    <h2>{title}</h2>
                    <span className="header-spacer" />
                    <IconButton icon={<X size={14} strokeWidth={1.8} />} label="Close" title="Close (Esc)" onClick={onClose} />
                </header>
                <div className="modal-body">
                    <p className="panel-note">
                        Each reviewer looks at one area. The check rounds then check the review. With no reviewer selected, one agent does a general review.
                        Each reviewer and each round is a separate agent, so a reviewer does not see the work of the other reviewers. Change the reviewers in
                        Settings › Code review.
                    </p>
                    <Field label="Reviewers">
                        <div className="agent-review-dialog-reviewers">
                            {swarm?.reviewers.map(reviewer => (
                                <Checkbox
                                    key={reviewer.id}
                                    checked={reviewers.includes(reviewer.id)}
                                    label={reviewer.name}
                                    title={reviewer.focus}
                                    onChange={on => toggle(reviewer.id, on)}
                                />
                            ))}
                        </div>
                    </Field>
                    <Field label="Check rounds">
                        <Select value={String(rounds)} aria-label="Check rounds" options={ROUND_OPTIONS} onChange={value => setRounds(Number(value))} />
                    </Field>
                    <Field label="Strictness" hint={strictness ? REVIEW_STRICTNESS_TEXT[strictness].description : undefined}>
                        <Select<ReviewStrictness>
                            value={strictness}
                            aria-label="Strictness"
                            options={REVIEW_STRICTNESS_LEVELS.map(level => ({
                                value: level,
                                label: `${REVIEW_STRICTNESS_TEXT[level].label}${level === defaultStrictness ? ' (default)' : ''}`
                            }))}
                            onChange={setStrictness}
                        />
                    </Field>
                    {plan && (
                        <p className="panel-note">
                            {swarmPlanText(plan)}. {runs === 1 ? '1 agent run' : `${runs} agent runs`}.
                        </p>
                    )}
                </div>
                <footer className="modal-footer">
                    <Button onClick={onClose}>Cancel</Button>
                    <Button variant="primary" icon={<Bot size={14} strokeWidth={1.6} />} disabled={!plan} onClick={run}>
                        Run review
                    </Button>
                </footer>
            </div>
        </div>
    );
}
