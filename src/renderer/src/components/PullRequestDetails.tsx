import { useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, Pencil, Plus, RefreshCw, Search, Settings2, Users, X } from 'lucide-react';
import { targetKey, type GitHubLabel, type PullRequest, type RepoTarget, type RequestedReviewer } from '@shared/github';
import { reReviewers, reviewedBy } from '@shared/re-review';
import { changePullRequest } from '../github/pull-request-mutations';
import { keyRoots } from '../query-client';
import { errorText, optionalErrorText } from '../util';
import { applyMetaChanges, metaChangeKey, type MetaChange } from './pr-meta-changes';
import { MentionTextarea } from './MentionTextarea';
import { DraftButton } from './DraftButton';
import { hasTextDraft, setTextDraft, useTextDraft } from '../app/text-drafts';
import { isDraftRunning, stopDraft } from '../app/agent-drafts';
import { Button, Card, Chip as UiChip, type ChipTone, IconButton, Input, labelIndex } from './ui';

/**
 * The users, the teams and the labels that the user can add to the pull requests of a repository. The list loads when the user
 * first opens a picker, and then one time for each repository and session.
 */
function useCandidates(target: RepoTarget) {
    const repoKey = targetKey(target);
    /** The repository whose picker the user opened. */
    const [wantedKey, setWantedKey] = useState<string>();
    const query = useQuery({
        queryKey: [...keyRoots.pullRequestCandidates, repoKey],
        queryFn: () => window.shipwarden.github.pullRequestCandidates(target),
        enabled: wantedKey === repoKey,
        staleTime: Number.POSITIVE_INFINITY,
        refetchInterval: false
    });
    const load = () => {
        if (query.isError) {
            query.refetch();
        } else {
            setWantedKey(repoKey);
        }
    };
    return { candidates: query.data, error: optionalErrorText(query.error), load };
}

interface PickerOption {
    value: string;
    label: string;
    /** A hex color without "#", for a label. */
    color?: string;
    detail?: string;
    /** The heading of the group of the option, for example "Teams". Options without a group show without a heading. */
    group?: string;
}

/**
 * A list with a search field. Each click adds or removes one item. The list stays open, so the user can change
 * more than one item. The options with a `group` show under a heading, in the order of the first option of each group.
 */
function MultiPicker({
    title,
    searchPlaceholder = 'Filter',
    options,
    selected,
    loading,
    error,
    onOpen,
    onToggle,
    textTrigger
}: {
    title: string;
    searchPlaceholder?: string;
    /** True shows "Add" or "Edit" as the trigger, not an icon. */
    textTrigger?: boolean;
    options: PickerOption[];
    selected: Set<string>;
    loading: boolean;
    error?: string;
    onOpen(): void;
    onToggle(value: string, add: boolean): void;
}) {
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState('');
    const [active, setActive] = useState(0);
    const root = useRef<HTMLDivElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        if (!open) return;
        const onDown = (event: MouseEvent) => {
            if (!root.current?.contains(event.target as Node)) setOpen(false);
        };
        window.addEventListener('mousedown', onDown);
        return () => window.removeEventListener('mousedown', onDown);
    }, [open]);

    // In each group, the selected items come first. Each word of the search must be in the label.
    // biome-ignore lint/correctness/useExhaustiveDependencies: The order changes only when the popover opens. Thus an item does not move when the user selects it.
    const groups = useMemo(() => {
        const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
        const byGroup = new Map<string, PickerOption[]>();
        for (const option of options) {
            if (!words.every(word => option.label.toLowerCase().includes(word))) continue;
            const key = option.group ?? '';
            byGroup.set(key, [...(byGroup.get(key) ?? []), option]);
        }
        return [...byGroup].map(([label, items]) => ({
            label,
            items: items.sort((a, b) => Number(selected.has(b.value)) - Number(selected.has(a.value)))
        }));
    }, [options, query, open]);
    const shown = useMemo(() => groups.flatMap(group => group.items), [groups]);

    const onKey = (event: KeyboardEvent) => {
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            setActive(index => Math.min(shown.length - 1, index + 1));
        } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setActive(index => Math.max(0, index - 1));
        } else if (event.key === 'Enter' && shown[active]) {
            event.preventDefault();
            onToggle(shown[active].value, !selected.has(shown[active].value));
        } else if (event.key === 'Escape' || (event.key === 'Tab' && event.shiftKey)) {
            // Escape closes only the popover, not a dialog around it. Shift+Tab also closes it.
            // The focus goes back to the button. After Tab, `onBlur` closes the popover.
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
            trigger.current?.focus();
        }
    };

    const toggleOpen = () => {
        if (!open) {
            setQuery('');
            setActive(0);
            onOpen();
        }
        setOpen(!open);
    };

    return (
        <div
            className="tag-picker"
            ref={root}
            onBlur={event => {
                // A click on an option gives no new focus. Only a focus outside the picker closes the popover.
                if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
            }}
        >
            {textTrigger ? (
                <Button
                    ref={trigger}
                    variant="link"
                    active={open}
                    icon={selected.size > 0 ? undefined : <Plus size={12} strokeWidth={2} />}
                    title={title}
                    aria-haspopup="listbox"
                    aria-expanded={open}
                    onClick={toggleOpen}
                >
                    {selected.size > 0 ? 'Edit' : 'Add'}
                </Button>
            ) : (
                <IconButton
                    ref={trigger}
                    size="sm"
                    active={open}
                    icon={<Settings2 size={13} strokeWidth={1.7} />}
                    label={title}
                    aria-haspopup="listbox"
                    aria-expanded={open}
                    onClick={toggleOpen}
                />
            )}
            {open && (
                <div className="combobox-popover tag-picker-popover align-right">
                    <label className="combobox-search">
                        <Search size={13} strokeWidth={1.6} />
                        <input
                            autoFocus
                            value={query}
                            placeholder={searchPlaceholder}
                            spellCheck={false}
                            onChange={event => {
                                setQuery(event.target.value);
                                setActive(0);
                            }}
                            onKeyDown={onKey}
                        />
                    </label>
                    <div className="combobox-list" role="listbox" aria-multiselectable>
                        {error && <div className="combobox-empty form-error">{error}</div>}
                        {!error && loading && <div className="combobox-empty">Loading…</div>}
                        {!error && !loading && shown.length === 0 && <div className="combobox-empty">No matches</div>}
                        {groups.map(group => (
                            <div key={group.label} role="group" aria-label={group.label || undefined}>
                                {group.label && <div className="combobox-heading">{group.label}</div>}
                                {group.items.map(option => {
                                    const index = shown.indexOf(option);
                                    const on = selected.has(option.value);
                                    return (
                                        <div
                                            key={option.value}
                                            role="option"
                                            aria-selected={on}
                                            className={`combobox-option pr-picker-option${index === active ? ' active' : ''}`}
                                            onMouseMove={() => setActive(index)}
                                            onClick={() => onToggle(option.value, !on)}
                                        >
                                            <span className="pr-picker-check">{on && <Check size={13} strokeWidth={2} />}</span>
                                            {option.color && (
                                                <span className="pr-label-dot" style={{ background: `var(--label-${labelIndex(option.label) + 1})` }} />
                                            )}
                                            <span className="combobox-label">{option.label}</span>
                                            {option.detail && <span className="pr-picker-detail">{option.detail}</span>}
                                        </div>
                                    );
                                })}
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}

function MetaRow({ title, picker, empty, card, children }: { title: string; picker?: ReactNode; empty: string; card?: boolean; children: ReactNode[] }) {
    if (card) {
        // A row of the card: the title on the left, the values and the picker on the right.
        return (
            <div className="pr-meta-row card-row">
                <span className="pr-meta-card-title">{title}</span>
                <div className="pr-meta-values">
                    {children.length > 0 ? children : !picker && <span className="panel-note">{empty}</span>}
                    {picker}
                </div>
            </div>
        );
    }
    return (
        <div className="pr-meta-row">
            <div className="pr-meta-heading">
                <span>{title}</span>
                {picker}
            </div>
            <div className="pr-meta-values">{children.length > 0 ? children : <span className="panel-note">{empty}</span>}</div>
        </div>
    );
}

/**
 * A value of a meta row as a chip, with optional buttons: one that asks for a new review, and one that removes the value. A `label` chip uses the label palette.
 * The palette color comes from the label name. The color of the label on GitHub does not apply.
 */
function Chip({
    children,
    label,
    tone = 'neutral',
    onRemove,
    onRequestAgain,
    title
}: {
    children: ReactNode;
    label?: string;
    tone?: ChipTone;
    onRemove?(): void;
    onRequestAgain?(): void;
    title?: string;
}) {
    return (
        <UiChip tone={label !== undefined ? 'label' : tone} labelIndex={label !== undefined ? labelIndex(label) : undefined} title={title} className="pr-chip">
            {children}
            {onRequestAgain && (
                <button type="button" className="pr-chip-action" title="Request a new review" aria-label="Request a new review" onClick={onRequestAgain}>
                    <RefreshCw size={11} strokeWidth={2} />
                </button>
            )}
            {onRemove && (
                <button type="button" className="pr-chip-action" title="Remove" aria-label="Remove" onClick={onRemove}>
                    <X size={11} strokeWidth={2} />
                </button>
            )}
        </UiChip>
    );
}

/** The start of the value of a team in the reviewer picker. */
const TEAM_PREFIX = 'team:';

const REVIEW_STATE: Record<string, string> = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes requested', COMMENTED: 'commented', DISMISSED: 'dismissed' };

/** The chip tone of each review state. Only "changes requested" uses the review tone. */
const REVIEW_TONE: Record<string, ChipTone> = { APPROVED: 'success', CHANGES_REQUESTED: 'review' };

/** A change that the sidebar shows before GitHub confirms it. `sent` is true when the request is done. */
interface PendingChange {
    id: number;
    change: MetaChange;
    sent: boolean;
}

/**
 * Sends the changes to the reviewers, the assignees and the labels, and shows them before GitHub confirms them.
 * The user can make the next change at once. Changes to the same item go to GitHub in order.
 * A change that GitHub confirms goes into the cached pull request. The change stays in the list until the
 * pull request of the next render has it. A change that fails goes away, and `error` shows why.
 */
function usePendingMetaChanges(target: RepoTarget, pr: PullRequest, knownLabels: GitHubLabel[] | undefined) {
    const pending = useRef<PendingChange[]>([]);
    const queues = useRef(new Map<string, Promise<void>>());
    const nextId = useRef(0);
    const [, render] = useReducer((count: number) => count + 1, 0);
    const [error, setError] = useState<string>();
    const scope = `${targetKey(target)}#${pr.number}`;
    const scopeRef = useRef(scope);
    const labelsRef = useRef(knownLabels);
    labelsRef.current = knownLabels;

    const update = (change: (list: PendingChange[]) => PendingChange[]) => {
        pending.current = change(pending.current);
        render();
    };

    // The changes of a different pull request do not apply.
    useEffect(() => {
        scopeRef.current = scope;
        pending.current = [];
        queues.current.clear();
        setError(undefined);
        render();
    }, [scope]);

    // A new pull request object comes from the cache. It has the changes that GitHub confirmed, so the list can drop them.
    // biome-ignore lint/correctness/useExhaustiveDependencies: The effect must run when the pull request object changes.
    useEffect(() => {
        if (pending.current.some(item => item.sent)) {
            update(list => list.filter(item => !item.sent));
        }
    }, [pr]);

    const send = (change: MetaChange) => {
        const id = nextId.current++;
        const key = metaChangeKey(change);
        const sentScope = scope;
        setError(undefined);
        update(list => [...list, { id, change, sent: false }]);
        const request = (queues.current.get(key) ?? Promise.resolve()).then(() => changePullRequest(target, pr, change, labelsRef.current));
        queues.current.set(
            key,
            request.catch(() => undefined)
        );
        request.then(
            () => scopeRef.current === sentScope && update(list => list.map(item => (item.id === id ? { ...item, sent: true } : item))),
            err => {
                if (scopeRef.current !== sentScope) return;
                update(list => list.filter(item => item.id !== id));
                setError(errorText(err));
            }
        );
    };

    return { changes: pending.current.map(item => item.change), send, error };
}

/**
 * The reviewers, the assignees and the labels of a pull request, as on the GitHub sidebar.
 * A user with triage access or more can change them. The sidebar shows each change at once, before GitHub confirms it.
 */
export function PullRequestMeta({
    target,
    pr,
    card
}: {
    target: RepoTarget;
    pr: PullRequest;
    /** Not used. A change puts its result into the cache, so the sidebar does not load the pull request again. */
    onRefresh?(): Promise<void>;
    /** True shows a card with the author and one row for each part, for the side column of the Overview tab. */
    card?: boolean;
}) {
    const { candidates, error: loadError, load } = useCandidates(target);
    const { changes, send: onChange, error } = usePendingMetaChanges(target, pr, candidates?.labels);
    const shown = applyMetaChanges(pr, changes, candidates?.labels);
    // GitHub accepts assignees and labels also on a closed pull request. Reviewers need an open pull request.
    const manage = pr.viewerCanManage;

    const reviewed = reviewedBy(pr);
    const askAgain = new Set(manage && pr.state === 'OPEN' ? reReviewers({ ...pr, reviewRequests: shown.reviewRequests }) : []);
    const requestedUsers = new Set(shown.reviewRequests.filter(item => item.kind === 'user').map(item => item.login));
    // The reviewer picker has users and teams. A team value is "team:" and the slug. A login cannot have ":".
    const requestedReviewers = new Set(shown.reviewRequests.map(item => (item.kind === 'team' ? `${TEAM_PREFIX}${item.login}` : item.login)));
    const assigned = new Set(shown.assignees.map(user => user.login));
    const labelled = new Set(shown.labels.map(label => label.name));

    const userOptions = (exclude?: string): PickerOption[] => {
        return (candidates?.users ?? [])
            .filter(user => user.login !== exclude)
            .map(user => ({ value: user.login, label: user.name ? `${user.login} (${user.name})` : user.login }));
    };
    // Labels and users that the pull request has keep their place in the list, also when the candidate list does not have them.
    const withCurrent = (options: PickerOption[], current: Iterable<string>): PickerOption[] => {
        const known = new Set(options.map(option => option.value));
        return [...options, ...[...current].filter(value => !known.has(value)).map(value => ({ value, label: value }))];
    };
    // The teams of the candidate list, and the requested teams that the list does not have, come before the users.
    const teamOptions = (): PickerOption[] => {
        const teams = new Map((candidates?.teams ?? []).map(team => [team.slug, team.name]));
        for (const item of shown.reviewRequests) {
            if (item.kind === 'team' && !teams.has(item.login)) teams.set(item.login, item.name ?? item.login);
        }
        return [...teams].map(([slug, name]) => ({ value: `${TEAM_PREFIX}${slug}`, label: name, group: 'Teams' }));
    };
    // The headings "Teams" and "Users" show only when the repository has teams.
    const reviewerOptions = (): PickerOption[] => {
        const teams = teamOptions();
        const users = withCurrent(userOptions(pr.author?.login), requestedUsers);
        return teams.length > 0 ? [...teams, ...users.map(option => ({ ...option, group: 'Users' }))] : users;
    };
    const reviewerOf = (value: string): RequestedReviewer => {
        if (!value.startsWith(TEAM_PREFIX)) return { kind: 'user', login: value };
        const slug = value.slice(TEAM_PREFIX.length);
        const name = candidates?.teams?.find(team => team.slug === slug)?.name;
        return name ? { kind: 'team', login: slug, name } : { kind: 'team', login: slug };
    };
    const labelOptions = (labels: GitHubLabel[]): PickerOption[] =>
        withCurrent(
            labels.map(label => ({ value: label.name, label: label.name, color: label.color })),
            labelled
        ).map(option => ({ ...option, color: option.color ?? shown.labels.find(label => label.name === option.value)?.color }));

    const rows = (
        <>
            {error && <div className="form-error">{error}</div>}
            {card && (
                <div className="pr-meta-row card-row">
                    <span className="pr-meta-card-title">Author</span>
                    <div className="pr-meta-values">
                        <span className="pr-meta-author">{pr.author?.login ?? 'unknown'}</span>
                    </div>
                </div>
            )}
            <MetaRow
                title="Reviewers"
                card={card}
                empty="No reviewers"
                picker={
                    manage &&
                    pr.state === 'OPEN' && (
                        <MultiPicker
                            textTrigger={card}
                            title="Ask for a review"
                            searchPlaceholder="Search users and teams"
                            options={reviewerOptions()}
                            selected={requestedReviewers}
                            loading={!candidates}
                            error={loadError}
                            onOpen={load}
                            onToggle={(value, add) => onChange({ kind: 'reviewer', reviewer: reviewerOf(value), add })}
                        />
                    )
                }
            >
                {[
                    ...shown.reviewRequests.map(reviewer => (
                        <Chip
                            key={`${reviewer.kind}:${reviewer.login}`}
                            title={reviewer.kind === 'team' ? `Team ${reviewer.name ?? reviewer.login}. The review is pending.` : 'The review is pending.'}
                            onRemove={manage && pr.state === 'OPEN' ? () => onChange({ kind: 'reviewer', reviewer, add: false }) : undefined}
                        >
                            {reviewer.kind === 'team' && <Users size={11} strokeWidth={1.8} />}
                            {reviewer.kind === 'team' ? (reviewer.name ?? reviewer.login) : reviewer.login}
                            <span className="pr-chip-state">· pending</span>
                        </Chip>
                    )),
                    ...[...reviewed]
                        .filter(([login]) => !requestedUsers.has(login))
                        .map(([login, state]) => (
                            <Chip
                                key={`reviewed:${login}`}
                                tone={REVIEW_TONE[state] ?? 'neutral'}
                                onRequestAgain={
                                    askAgain.has(login) ? () => onChange({ kind: 'reviewer', reviewer: { kind: 'user', login }, add: true }) : undefined
                                }
                            >
                                {login}
                                <span className="pr-chip-state">· {REVIEW_STATE[state] ?? state.toLowerCase()}</span>
                            </Chip>
                        ))
                ]}
            </MetaRow>

            {pr.hasAssignees !== false && (
                <MetaRow
                    title="Assignees"
                    card={card}
                    empty="No one is assigned"
                    picker={
                        manage && (
                            <MultiPicker
                                textTrigger={card}
                                title="Assign users"
                                options={withCurrent(userOptions(), assigned)}
                                selected={assigned}
                                loading={!candidates}
                                error={loadError}
                                onOpen={load}
                                onToggle={(login, add) => onChange({ kind: 'assignee', login, add })}
                            />
                        )
                    }
                >
                    {shown.assignees.map(user => (
                        <Chip key={user.login} onRemove={manage ? () => onChange({ kind: 'assignee', login: user.login, add: false }) : undefined}>
                            {user.login}
                        </Chip>
                    ))}
                </MetaRow>
            )}

            <MetaRow
                title="Labels"
                card={card}
                empty="No labels"
                picker={
                    manage && (
                        <MultiPicker
                            textTrigger={card}
                            title="Change the labels"
                            options={labelOptions(candidates?.labels ?? [])}
                            selected={labelled}
                            loading={!candidates}
                            error={loadError}
                            onOpen={load}
                            onToggle={(name, add) => onChange({ kind: 'label', name, add })}
                        />
                    )
                }
            >
                {shown.labels.map(label => (
                    <Chip
                        key={label.name}
                        label={label.name}
                        title={label.description ?? undefined}
                        onRemove={manage ? () => onChange({ kind: 'label', name: label.name, add: false }) : undefined}
                    >
                        {label.name}
                    </Chip>
                ))}
            </MetaRow>
        </>
    );
    return card ? (
        <Card as="section" className="pr-meta-card">
            {rows}
        </Card>
    ) : (
        <section className="pr-section pr-meta-section">{rows}</section>
    );
}

/** Returns the start of the text draft keys of the description editor of a pull request. */
function editorKey(pr: PullRequest): string {
    return `pr-edit:${pr.url}`;
}

/**
 * True when the description editor of the pull request has changes that the user did not save, or a ✨ draft that is
 * running. The editor then opens again when the pull request shows again.
 */
export function hasDescriptionDraft(pr: PullRequest): boolean {
    const key = editorKey(pr);
    return hasTextDraft(`${key}:title`) || hasTextDraft(`${key}:body`) || isDraftRunning(`${key}:body`);
}

/** Removes the unsaved changes of the description editor of a pull request, and stops its ✨ draft. */
export function clearDescriptionDraft(pr: PullRequest): void {
    const key = editorKey(pr);
    stopDraft(`${key}:body`);
    setTextDraft(`${key}:title`, '');
    setTextDraft(`${key}:body`, '');
}

/**
 * The form that changes the title and the description of a pull request. The changes stay when the form closes, so a
 * ✨ draft that ends later shows when the form opens again.
 */
export function DescriptionEditor({
    pr,
    worktree,
    busy,
    onSave,
    onCancel
}: {
    pr: PullRequest;
    /** The worktree of the branch. With it, the form has a ✨ button that asks the agent for a description. */
    worktree?: string;
    busy: boolean;
    onSave(title: string, body: string): void;
    onCancel(): void;
}) {
    const key = editorKey(pr);
    const [title, setTitle] = useTextDraft(`${key}:title`, pr.title);
    const [body, setBody] = useTextDraft(`${key}:body`, pr.body);
    const [draftError, setDraftError] = useState<string>();
    const changed = title.trim() !== pr.title || body !== pr.body;
    const save = () => {
        if (title.trim() && changed) onSave(title.trim(), body);
    };
    return (
        <div
            className="pr-description-editor"
            onKeyDown={event => {
                if (event.key === 'Escape') onCancel();
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) save();
            }}
        >
            <Input value={title} placeholder="Title" onChange={event => setTitle(event.target.value)} />
            <MentionTextarea
                autoFocus
                className="input textarea mono pr-body-input"
                value={body}
                placeholder="Description (Markdown)"
                onValueChange={setBody}
            />
            {draftError && <div className="form-error">{draftError}</div>}
            <div className="row-buttons">
                {worktree && (
                    <DraftButton
                        worktree={worktree}
                        kind="pullRequest"
                        draftKey={`${key}:body`}
                        fallback={pr.body}
                        current={body}
                        disabled={busy}
                        onError={setDraftError}
                    />
                )}
                <Button onClick={onCancel}>Cancel</Button>
                <Button variant="primary" disabled={busy || !title.trim() || !changed} onClick={save}>
                    Save
                </Button>
            </div>
        </div>
    );
}

/** The button that opens the description editor. */
export function EditDescriptionButton({ onClick }: { onClick(): void }) {
    return (
        <IconButton
            size="sm"
            className="pr-meta-edit"
            icon={<Pencil size={12} strokeWidth={1.7} />}
            label="Edit the title and the description"
            onClick={event => {
                event.stopPropagation();
                onClick();
            }}
        />
    );
}
