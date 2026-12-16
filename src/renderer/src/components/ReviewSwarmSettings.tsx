import { useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import {
    BUILT_IN_REVIEWERS,
    MAX_REVIEW_ROUNDS,
    MAX_REVIEWER_FOCUS,
    normalizeRepoReviewSwarm,
    normalizeReviewSwarm,
    reviewerId,
    type RepoReviewSwarm,
    type Reviewer,
    type ReviewSwarmSettings
} from '@shared/review-swarm';
import { isReviewStrictness, REVIEW_STRICTNESS_LEVELS, REVIEW_STRICTNESS_TEXT, type ReviewStrictness } from '@shared/review-strictness';
import { agentForRepo, type AppSettings } from '@shared/settings';
import { ModelSelect } from './ModelSelect';
import { SettingsGroup, SettingsRow } from './settings-ui';
import { Button, Checkbox, Field, IconButton, Input, Select, TextArea } from './ui';

/** The options of a check round count. */
export const ROUND_OPTIONS = Array.from({ length: MAX_REVIEW_ROUNDS + 1 }, (_, rounds) => ({
    value: String(rounds),
    label: rounds === 0 ? 'No check' : rounds === 1 ? '1 round' : `${rounds} rounds`
}));

/** The options of an agent select. The empty value is the agent of the repository. */
function agentOptions(settings: AppSettings) {
    return [{ value: '', label: 'Repository agent' }, ...settings.agents.map(agent => ({ value: agent.id, label: agent.name }))];
}

/** The command whose models a model select shows: the command of the selected agent, else of the default agent. */
function modelCommand(settings: AppSettings, agentId: string | undefined): string {
    return (settings.agents.find(agent => agent.id === agentId) ?? agentForRepo(settings, undefined)).command;
}

/** The tooltip of a model select. */
function modelHint(agentId: string | undefined): string {
    return agentId
        ? 'The model of this agent for the review. "Own setting" uses the model that the agent selects.'
        : 'The models of the default agent. A repository with a different agent program uses the own setting of its agent.';
}

/** The options of the strictness of one reviewer. The empty value is the default strictness of the review. */
const REVIEWER_STRICTNESS_OPTIONS: { value: ReviewStrictness | ''; label: string }[] = [
    { value: '', label: 'Review default' },
    ...REVIEW_STRICTNESS_LEVELS.map(level => ({ value: level, label: REVIEW_STRICTNESS_TEXT[level].label }))
];

/** The form that changes a reviewer or adds a reviewer. */
function ReviewerForm({
    settings,
    reviewer,
    taken,
    onSave,
    onCancel
}: {
    settings: AppSettings;
    reviewer?: Reviewer;
    /** The IDs of the other reviewers. */
    taken: string[];
    onSave(reviewer: Reviewer): void;
    onCancel(): void;
}) {
    const [name, setName] = useState(reviewer?.name ?? '');
    const [focus, setFocus] = useState(reviewer?.focus ?? '');
    const [agentId, setAgentId] = useState(reviewer?.agentId ?? '');
    const [model, setModel] = useState(reviewer?.model);
    const [strictness, setStrictness] = useState<ReviewStrictness | ''>(reviewer?.strictness ?? '');
    const id = reviewer?.id ?? reviewerId(name);
    const problem = !name.trim()
        ? 'Write a name.'
        : !focus.trim()
          ? 'Write what the reviewer looks for.'
          : !reviewer && taken.includes(id)
            ? `A reviewer has the ID "${id}". Use a different name.`
            : undefined;
    return (
        <div className="review-swarm-form">
            <Field label="Name">
                <Input value={name} maxLength={40} placeholder="Accessibility" onChange={event => setName(event.target.value)} />
            </Field>
            <Field label="What the reviewer looks for" hint="The review prompt contains this text. Write the area first, then the problems to find.">
                <TextArea
                    value={focus}
                    rows={3}
                    maxLength={MAX_REVIEWER_FOCUS}
                    placeholder="Accessibility. Find controls without a label, missing keyboard support, and low contrast."
                    onChange={event => setFocus(event.target.value)}
                />
            </Field>
            <div className="review-swarm-form-choices">
                <Field label="Agent">
                    <Select
                        value={agentId}
                        aria-label="Agent"
                        options={agentOptions(settings)}
                        onChange={value => {
                            setAgentId(value);
                            // The models of one agent are not the models of another agent.
                            setModel(undefined);
                        }}
                    />
                </Field>
                <Field label="Model">
                    <ModelSelect command={modelCommand(settings, agentId)} model={model} hint={modelHint(agentId)} onChange={setModel} />
                </Field>
                <Field label="Default strictness">
                    <Select<ReviewStrictness | ''>
                        value={strictness}
                        aria-label="Default strictness"
                        title={
                            strictness
                                ? REVIEW_STRICTNESS_TEXT[strictness].description
                                : 'The default strictness of the repository, else of Settings › Code review.'
                        }
                        options={REVIEWER_STRICTNESS_OPTIONS}
                        onChange={setStrictness}
                    />
                </Field>
            </div>
            <div className="review-swarm-form-actions">
                {problem && (name || focus) && <span className="panel-note">{problem}</span>}
                <Button onClick={onCancel}>Cancel</Button>
                <Button
                    variant="primary"
                    disabled={!!problem}
                    onClick={() =>
                        onSave({
                            id,
                            name: name.trim(),
                            focus: focus.trim(),
                            ...(agentId ? { agentId } : {}),
                            ...(model ? { model } : {}),
                            ...(isReviewStrictness(strictness) ? { strictness } : {})
                        })
                    }
                >
                    {reviewer ? 'Save' : 'Add'}
                </Button>
            </div>
        </div>
    );
}

/**
 * The reviewers and the check rounds of an agent review. A review with reviewers is a swarm: each reviewer looks at one
 * area, and the check rounds then check the review.
 */
export function ReviewSwarmGroup({ settings, onSave }: { settings: AppSettings; onSave(change: Partial<AppSettings>): Promise<void> }) {
    const swarm = normalizeReviewSwarm(settings.reviewSwarm);
    /** The ID of the reviewer in the form, or "new" for a new reviewer. */
    const [editing, setEditing] = useState<string>();
    const save = (change: Partial<ReviewSwarmSettings>) => void onSave({ reviewSwarm: normalizeReviewSwarm({ ...swarm, ...change }) });
    const setDefault = (id: string, on: boolean) =>
        save({ defaultReviewers: on ? [...swarm.defaultReviewers, id] : swarm.defaultReviewers.filter(item => item !== id) });
    const replace = (reviewer: Reviewer) => {
        const exists = swarm.reviewers.some(item => item.id === reviewer.id);
        save({ reviewers: exists ? swarm.reviewers.map(item => (item.id === reviewer.id ? reviewer : item)) : [...swarm.reviewers, reviewer] });
        setEditing(undefined);
    };
    const remove = (id: string) =>
        save({ reviewers: swarm.reviewers.filter(item => item.id !== id), defaultReviewers: swarm.defaultReviewers.filter(item => item !== id) });
    const missingBuiltIns = BUILT_IN_REVIEWERS.filter(builtIn => !swarm.reviewers.some(item => item.id === builtIn.id));
    const agentName = (agentId: string | undefined) => settings.agents.find(agent => agent.id === agentId)?.name ?? 'Repository agent';
    /** The agent, the model, and the strictness of a reviewer. A value without an own choice does not show. */
    const runText = (reviewer: Reviewer) =>
        [agentName(reviewer.agentId), reviewer.model, reviewer.strictness && REVIEW_STRICTNESS_TEXT[reviewer.strictness].label].filter(Boolean).join(' · ');

    return (
        <SettingsGroup
            title="Review swarm"
            description="More than one agent can review a pull request. Each specialist reviewer looks at one area. Then the check rounds check the review: an agent removes wrong comments and duplicates, and adds the problems that the review missed. Each reviewer and each round is one more agent run. The arrow of the review button selects the reviewers for one review."
            card
            actions={
                editing === undefined && (
                    <Button size="sm" icon={<Plus size={14} strokeWidth={1.8} />} onClick={() => setEditing('new')}>
                        Add reviewer
                    </Button>
                )
            }
        >
            <SettingsRow
                label="Reviewers"
                description="The selected reviewers run when you start a review without a choice. With no reviewer selected, one agent does a general review."
            >
                <ul className="review-swarm-list">
                    {swarm.reviewers.map(reviewer =>
                        editing === reviewer.id ? (
                            <li key={reviewer.id}>
                                <ReviewerForm
                                    settings={settings}
                                    reviewer={reviewer}
                                    taken={swarm.reviewers.map(item => item.id)}
                                    onSave={replace}
                                    onCancel={() => setEditing(undefined)}
                                />
                            </li>
                        ) : (
                            <li key={reviewer.id} className="review-swarm-item">
                                <Checkbox
                                    checked={swarm.defaultReviewers.includes(reviewer.id)}
                                    label={reviewer.name}
                                    description={
                                        <>
                                            {runText(reviewer)}
                                            <br />
                                            {reviewer.focus}
                                        </>
                                    }
                                    onChange={on => setDefault(reviewer.id, on)}
                                />
                                <span className="review-swarm-item-actions">
                                    <IconButton
                                        size="sm"
                                        icon={<Pencil size={13} strokeWidth={1.6} />}
                                        label={`Edit ${reviewer.name}`}
                                        onClick={() => setEditing(reviewer.id)}
                                    />
                                    <IconButton
                                        size="sm"
                                        icon={<Trash2 size={13} strokeWidth={1.6} />}
                                        label={`Remove ${reviewer.name}`}
                                        onClick={() => remove(reviewer.id)}
                                    />
                                </span>
                            </li>
                        )
                    )}
                    {editing === 'new' && (
                        <li>
                            <ReviewerForm
                                settings={settings}
                                taken={swarm.reviewers.map(item => item.id)}
                                onSave={replace}
                                onCancel={() => setEditing(undefined)}
                            />
                        </li>
                    )}
                    {swarm.reviewers.length === 0 && editing === undefined && <li className="panel-note">No reviewers. Add a reviewer.</li>}
                </ul>
                {missingBuiltIns.length > 0 && (
                    <div className="review-swarm-restore">
                        <Button
                            size="sm"
                            variant="link"
                            onClick={() => save({ reviewers: [...swarm.reviewers, ...missingBuiltIns.map(item => ({ ...item }))] })}
                        >
                            Restore the built-in reviewers ({missingBuiltIns.map(item => item.name).join(', ')})
                        </Button>
                    </div>
                )}
            </SettingsRow>
            <SettingsRow
                label="Check rounds"
                description="Each round checks the review of the round before it. With more than one reviewer, the first round also joins their comments."
                control={
                    <Select
                        value={String(swarm.rounds)}
                        aria-label="Check rounds"
                        options={ROUND_OPTIONS}
                        onChange={value => save({ rounds: Number(value) })}
                    />
                }
            />
            <SettingsRow
                label="Checker agent"
                description="The agent that does the check rounds."
                control={
                    <Select
                        value={swarm.checkerAgentId ?? ''}
                        aria-label="Checker agent"
                        options={agentOptions(settings)}
                        onChange={value => save({ checkerAgentId: value || undefined, checkerModel: undefined })}
                    />
                }
            />
            <SettingsRow
                label="Checker model"
                description="The model of the checker agent."
                control={
                    <ModelSelect
                        aria-label="Checker model"
                        command={modelCommand(settings, swarm.checkerAgentId)}
                        model={swarm.checkerModel}
                        hint={modelHint(swarm.checkerAgentId)}
                        onChange={checkerModel => save({ checkerModel })}
                    />
                }
            />
        </SettingsGroup>
    );
}

/**
 * The default reviewers and check rounds of an agent review of one repository. "Global" uses the global setting. The
 * reviewers themselves are global: Settings › Code review › Review swarm.
 */
export function RepoReviewSwarmGroup({
    settings,
    current,
    onChange
}: {
    settings: AppSettings;
    current: RepoReviewSwarm | undefined;
    onChange(value: RepoReviewSwarm | undefined): void;
}) {
    const global = normalizeReviewSwarm(settings.reviewSwarm);
    const own = current?.defaultReviewers;
    const ids = own ?? global.defaultReviewers;
    const names = (list: readonly string[]) =>
        list.length
            ? global.reviewers
                  .filter(reviewer => list.includes(reviewer.id))
                  .map(reviewer => reviewer.name)
                  .join(', ')
            : 'one general review';
    const change = (next: RepoReviewSwarm) => onChange(normalizeRepoReviewSwarm(next));
    const roundsLabel = ROUND_OPTIONS.find(option => option.value === String(global.rounds))?.label ?? '';
    return (
        <SettingsGroup
            title="Review swarm"
            description="The reviewers and the check rounds of an agent review of a pull request of this repository. Change the reviewers in Settings › Code review."
            card
        >
            <SettingsRow
                label="Default reviewers"
                description={own ? `This repository: ${names(own)}.` : `Global: ${names(global.defaultReviewers)}.`}
                control={
                    <Select
                        value={own ? 'custom' : 'global'}
                        aria-label="Default reviewers"
                        options={[
                            { value: 'global', label: 'Global' },
                            { value: 'custom', label: 'Custom' }
                        ]}
                        onChange={value => change({ ...current, defaultReviewers: value === 'custom' ? [...global.defaultReviewers] : undefined })}
                    />
                }
            >
                {own && (
                    <div className="agent-review-dialog-reviewers">
                        {global.reviewers.map(reviewer => (
                            <Checkbox
                                key={reviewer.id}
                                checked={ids.includes(reviewer.id)}
                                label={reviewer.name}
                                title={reviewer.focus}
                                onChange={on => change({ ...current, defaultReviewers: on ? [...ids, reviewer.id] : ids.filter(id => id !== reviewer.id) })}
                            />
                        ))}
                    </div>
                )}
            </SettingsRow>
            <SettingsRow
                label="Check rounds"
                description="Each round checks the review of the round before it."
                control={
                    <Select
                        value={current?.rounds === undefined ? '' : String(current.rounds)}
                        aria-label="Check rounds"
                        options={[{ value: '', label: `Global (${roundsLabel})` }, ...ROUND_OPTIONS]}
                        onChange={value => change({ ...current, rounds: value === '' ? undefined : Number(value) })}
                    />
                }
            />
        </SettingsGroup>
    );
}
