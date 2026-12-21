import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { ArrowLeft, Check, ClipboardList, FolderGit2, GitMerge, GitPullRequestArrow, GripVertical, Layers, LoaderCircle, Trash2, X } from 'lucide-react';
import { repoId, type PullRequest, type RepoRef } from '@shared/github';
import type { AgentState } from '@shared/agents';
import { formatAgo, pluralize } from '@shared/format';
import { stepRemoveProblem } from '@shared/plan-edits';
import { stackLabels } from '@shared/plan-group-order';
import {
    changedSinceReview,
    groupSize,
    MAX_GROUP_NAME,
    MAX_GROUP_PULL_REQUESTS,
    parsePullRequestLink,
    prKey,
    withPullRequest,
    type GroupPullRequest,
    type GroupReviewComment,
    type PrGroup
} from '@shared/pr-groups';
import { ItemChatButton, ItemChatPanel } from '../chat/ItemChatPanel';
import { usePromptDraft } from '../chat/use-prompt-draft';
import { errorText } from '../util';
import { cachedPlan, usePlans } from '../plans/plan-queries';
import { deleteGroup, moveGroupPullRequest, removeGroupPullRequest, stepOfPullRequest } from '../plans/plan-group';
import { dismissStackRun, mergeStackBlocker, planStack, runMergeStack, runRebaseStack, useStackRun, type StackRun } from '../plans/stack-actions';
import type { StackItemState } from '@shared/stack-actions';
import type { Plan } from '@shared/plans';
import type { ProjectsState } from '@shared/projects';
import type { TerminalSession } from '@shared/terminal';
import { pullRequestQuery } from '../github/review-store';
import { keyRoots } from '../query-client';
import { useGroupReviewSelection } from '../github/group-review-selection';
import { cancelGroupReview, dismissGroupError, groupRunText, updateGroup, useGroup, useGroupRun } from '../github/pr-group-store';
import { alertDialog, confirmDialog } from './ConfirmDialog';
import { offerUndo } from './undo';
import { EmptyState } from './EmptyState';
import { GROUP_PROMPT_ID, GroupAgentComposer } from './GroupAgentComposer';
import { GroupComments, GroupReviewButton, GroupReviewSummary, inlineKey } from './GroupReviewCard';
import { Markdown } from './Markdown';
import { StateBadge } from './PullRequestParts';
import { PullRequestAgent } from './PullRequestAgent';
import type { DiffLocation } from './ReviewPullRequest';
import { Button, Card, CardBody, CardHeader, Chip, type ChipTone, Field, IconButton, Input, PageHeader, TextArea } from './ui';
import { useReorder } from './use-reorder';

interface Props {
    groupId: string;
    onBack(): void;
    /** Opens a pull request. With `at`, the Files tab opens at the file and the line. */
    onOpenPullRequest(repo: RepoRef, number: number, at?: DiffLocation): void;
    /** Opens the plan that made the group. */
    onOpenPlan?(planId: string): void;
    /** The projects. Undefined while they load. The page finds the worktree of each pull request in them. */
    projects?: ProjectsState;
    /** Shows the terminal of an agent in the drawer under the page. */
    onOpenAgent?(session: TerminalSession): void;
}

/** What each row of a pull request needs from the page. */
interface RowContext {
    group: PrGroup;
    projects?: ProjectsState;
    onOpen(repo: RepoRef, number: number, at?: DiffLocation): void;
    onOpenAgent?(session: TerminalSession): void;
    /** Gets the state of the agent of a pull request, by `prKey`. Undefined when no agent runs in its worktree. */
    onAgentState?(key: string, state: AgentState | undefined): void;
}

/**
 * The page of a PR group in the Review view. The user names the group, writes a note for the agent, and adds pull
 * requests from any repository. "Review with agent" reads all pull requests in one run. The top card shows the summary
 * of the review. The pull requests show in a card for each repository, in the merge order. Each row shows the summary
 * and the comments of its pull request, and the agent in its worktree. So the user sees the work of all agents on one
 * page. "Prompt the agents" sends the selected comments and more instructions to the agents.
 */
export function ReviewGroupPage({ groupId, onBack, onOpenPullRequest, onOpenPlan, projects, onOpenAgent }: Props) {
    const group = useGroup(groupId);
    const run = useGroupRun(groupId);
    const running = run.status === 'running';
    const putIntoPrompt = usePromptDraft(`group:${groupId}`, GROUP_PROMPT_ID);
    // The rows report the state of their agents. The status line at the top counts them.
    const [agentStates, setAgentStates] = useState<Readonly<Record<string, AgentState>>>({});
    const onAgentState = useCallback(
        (key: string, state: AgentState | undefined) =>
            setAgentStates(current => {
                if (current[key] === state) return current;
                const next = { ...current };
                if (state) next[key] = state;
                else delete next[key];
                return next;
            }),
        []
    );

    if (!group) {
        return (
            <div className="review-group-page">
                <PageHeader
                    leading={<IconButton size="lg" icon={<ArrowLeft size={16} strokeWidth={1.7} />} label="Back to Review (Esc)" onClick={onBack} />}
                    icon={Layers}
                    title="PR group"
                />
                <EmptyState icon={Layers} title="The group does not exist">
                    Someone deleted the group, or the link is old.
                </EmptyState>
            </div>
        );
    }

    const subject = { kind: 'group', id: group.id } as const;
    const reviewDisabled = running || group.pullRequests.length === 0;

    const remove = async () => {
        const ok = await confirmDialog({
            title: `Delete "${group.name}"?`,
            message: group.planId
                ? 'The group goes away. The pull requests and your pending comments stay. New pull requests of the plan do not go into a new group.'
                : 'The group goes away. The pull requests and your pending comments stay.',
            confirmLabel: 'Delete',
            danger: true
        });
        if (!ok) return;
        await deleteGroup(group.id);
        onBack();
    };

    return (
        <div className="review-group-page">
            <PageHeader
                leading={<IconButton size="lg" icon={<ArrowLeft size={16} strokeWidth={1.7} />} label="Back to Review" onClick={onBack} />}
                icon={Layers}
                title={group.name}
                meta={[groupSize(group), group.lastReview && `reviewed ${formatAgo(new Date(group.lastReview.at).toISOString())}`].filter(Boolean).join(' · ')}
                actions={
                    <>
                        <ItemChatButton subject={subject} />
                        <IconButton size="lg" icon={<Trash2 size={16} strokeWidth={1.6} />} label="Delete the group" onClick={() => void remove()} />
                    </>
                }
                primary={<GroupReviewButton group={group} disabled={reviewDisabled} size="lg" primary />}
            />

            <div className="item-chat-layout">
                <div className="review-group-scroll">
                    <div className="flow-page review-group-flow">
                        {running && (
                            <div className="agent-review-status running review-group-status" role="status">
                                <LoaderCircle size={13} className="spin" />
                                <span>{groupRunText(run, group.pullRequests.length)}</span>
                                <Button variant="link" onClick={() => cancelGroupReview(group.id)}>
                                    Cancel
                                </Button>
                            </div>
                        )}
                        <StackStatus groupId={group.id} />
                        <AgentsStatus states={agentStates} />
                        {run.status === 'error' && (
                            <div className="agent-review-status error review-group-status" role="alert">
                                <span className="agent-review-error">The group review failed: {run.error}</span>
                                <IconButton size="sm" icon={<X size={14} />} label="Hide the error" onClick={() => dismissGroupError(group.id)} />
                            </div>
                        )}

                        <div className="flow-layout">
                            <div className="flow-main">
                                <GroupReviewSummary group={group} />
                                <PullRequestSection
                                    group={group}
                                    projects={projects}
                                    onOpen={onOpenPullRequest}
                                    onOpenAgent={onOpenAgent}
                                    onAgentState={onAgentState}
                                />
                                <GroupAgentComposer group={group} />
                            </div>
                            <aside className="flow-side">
                                <GroupDetails group={group} onOpenPlan={onOpenPlan} />
                            </aside>
                        </div>
                    </div>
                </div>
                <ItemChatPanel subject={subject} onUsePrompt={group.pullRequests.length > 0 ? putIntoPrompt : undefined} />
            </div>
        </div>
    );
}

/** The name and the note of the group. A change saves when the field loses the focus. */
function GroupDetails({ group, onOpenPlan }: { group: PrGroup; onOpenPlan?(planId: string): void }) {
    const { plans } = usePlans();
    const plan = group.planId ? plans.find(item => item.id === group.planId) : undefined;
    const [name, setName] = useState(group.name);
    const [note, setNote] = useState(group.note);
    // A save from another place (for example a new title after a review) must not reset the text that the user types.
    useEffect(() => setName(group.name), [group.name]);
    useEffect(() => setNote(group.note), [group.note]);

    const saveName = () => {
        const value = name.trim();
        if (!value) {
            setName(group.name);
            return;
        }
        if (value !== group.name) void updateGroup(group.id, current => ({ ...current, name: value }));
    };
    const saveNote = () => {
        if (note !== group.note) void updateGroup(group.id, current => ({ ...current, note }));
    };

    return (
        <Card as="section">
            <CardHeader title="Details" />
            <CardBody className="review-group-fields">
                {plan && onOpenPlan && (
                    <Field
                        label="Plan"
                        hint="The group follows the plan. New pull requests of the plan come into the group, and the group and the plan keep the same order."
                    >
                        <div>
                            <Button
                                size="sm"
                                className="review-group-plan"
                                icon={<ClipboardList size={14} />}
                                title={`Open the plan "${plan.title}"`}
                                onClick={() => onOpenPlan(plan.id)}
                            >
                                <span className="review-group-plan-name">{plan.title}</span>
                            </Button>
                        </div>
                    </Field>
                )}
                <Field label="Name" htmlFor="group-name">
                    <Input id="group-name" value={name} maxLength={MAX_GROUP_NAME} onChange={event => setName(event.target.value)} onBlur={saveName} />
                </Field>
                <Field
                    label="Note for the agent"
                    htmlFor="group-note"
                    hint="For example, the merge order, or how the pull requests depend on each other. The agent reads it with the diffs."
                >
                    <TextArea id="group-note" rows={6} value={note} onChange={event => setNote(event.target.value)} onBlur={saveNote} />
                </Field>
            </CardBody>
        </Card>
    );
}

/** The pull requests of one repository of the group, in the merge order. */
interface RepoPart {
    repo: RepoRef;
    id: string;
    items: { pr: GroupPullRequest; index: number }[];
}

/** Puts the pull requests into a part for each repository. The parts are in the order of their first pull request. */
function repoParts(group: PrGroup): RepoPart[] {
    const parts = new Map<string, RepoPart>();
    group.pullRequests.forEach((pr, index) => {
        const id = repoId(pr.repo).toLowerCase();
        const part = parts.get(id) ?? { repo: pr.repo, id, items: [] };
        part.items.push({ pr, index });
        parts.set(id, part);
    });
    return [...parts.values()];
}

/**
 * The pull requests of the group: a card for each repository, and the field that adds a pull request. The number of a
 * row is its place in the merge order of the group. Drag a row to change the order.
 */
function PullRequestSection({ group, projects, onOpen, onOpenAgent, onAgentState }: RowContext) {
    const { plans } = usePlans();
    const plan = group.planId ? plans.find(item => item.id === group.planId) : undefined;
    // A move changes the order of the plan too. The plan runner keeps the index of the step that runs, so the order
    // changes only when no step of the plan runs.
    const planRuns = !!plan && (plan.status === 'running' || plan.steps.some(step => step.status === 'running'));
    const keys = group.pullRequests.map(prKey);
    const bases = useMemo(() => (plan ? stackLabels(plan) : undefined), [plan]);
    const stackRun = useStackRun(group.id);
    const reorder = useReorder(keys, (key, to) => void moveGroupPullRequest(group.id, key, to), keys.length > 1 && !planRuns && stackRun.status !== 'running');
    // The rows load the same queries. This adds no request.
    const loaded = useQueries({ queries: group.pullRequests.map(pr => pullRequestQuery(pr.repo, pr.number)) });
    const stack = useStack(
        group,
        loaded.map(item => item.data)
    );
    const parts = repoParts(group);
    // The stack actions are for all pull requests of the plan. They show on the card of the repository when the stack is
    // in one repository. Else they show at the top of the list.
    const stackRepos = new Set(stack?.keys.map(key => parts.find(part => part.items.some(item => prKey(item.pr) === key))?.id));
    const stackHome = stack && stackRepos.size === 1 ? [...stackRepos][0] : undefined;
    const note = !plan
        ? 'Top to bottom is the merge order. Drag a pull request to change the order.'
        : planRuns
          ? `Top to bottom is the merge order. You can change the order when the plan "${plan.title}" stops running.`
          : 'Top to bottom is the merge order. Drag a pull request to change the order. The plan gets the same order.';
    // Tell the user why the stack actions do not show.
    const stackNote = stack
        ? undefined
        : !plan
          ? '"Rebase stack" and "Merge stack" are only for the group of a plan.'
          : 'The plan has no open pull request with a branch, so "Rebase stack" and "Merge stack" are not available.';

    return (
        <section className="review-group-section">
            <div className="review-group-section-head">
                <h3 className="review-group-section-title">Pull requests</h3>
                <span className="review-group-section-note">{stackNote ? `${note} ${stackNote}` : note}</span>
                {stack && !stackHome && <StackButtons stack={stack} />}
            </div>
            {parts.map(part => (
                <Card as="section" key={part.id} className="review-group-repo-card">
                    <CardHeader
                        icon={<FolderGit2 size={15} strokeWidth={1.6} />}
                        title={
                            <span className="review-group-repo-name">
                                <span className="review-group-repo-owner">{part.repo.owner} /</span> {part.repo.name}
                            </span>
                        }
                        description={repoMeta(part.items.map(item => loaded[item.index]?.data))}
                        actions={stack && stackHome === part.id && <StackButtons stack={stack} />}
                    />
                    <ul className="review-group-list">
                        {part.items.map(({ pr, index }) => {
                            const key = prKey(pr);
                            return (
                                <GroupRow
                                    key={key}
                                    group={group}
                                    pr={pr}
                                    position={index + 1}
                                    stackLabel={bases?.get(key.toLowerCase())}
                                    stackItem={stackRun.status === 'idle' ? undefined : stackRun.items[key]}
                                    dropClass={reorder.dropClass(key)}
                                    dragProps={reorder.itemProps(key)}
                                    reorderHint={reorder.hint}
                                    onMoveByKey={event => reorder.moveByKey(event, key)}
                                    projects={projects}
                                    onOpen={onOpen}
                                    onOpenAgent={onOpenAgent}
                                    onAgentState={onAgentState}
                                />
                            );
                        })}
                    </ul>
                </Card>
            ))}
            {group.pullRequests.length === 0 && <div className="review-group-empty">The group has no pull requests. Add one below.</div>}
            <AddPullRequest group={group} />
        </section>
    );
}

/** The counts under the name of a repository, for example "3 PRs · 2 merged · 1 draft". */
function repoMeta(list: (PullRequest | undefined)[]): string {
    const merged = list.filter(pr => pr?.state === 'MERGED').length;
    const closed = list.filter(pr => pr?.state === 'CLOSED').length;
    const drafts = list.filter(pr => pr?.state === 'OPEN' && pr.isDraft).length;
    return [pluralize(list.length, 'PR'), merged > 0 && `${merged} merged`, closed > 0 && `${closed} closed`, drafts > 0 && pluralize(drafts, 'draft')]
        .filter(Boolean)
        .join(' · ');
}

/** The field that adds a pull request to the group, under the cards. */
function AddPullRequest({ group }: { group: PrGroup }) {
    const [link, setLink] = useState('');
    const [error, setError] = useState<string>();
    const full = group.pullRequests.length >= MAX_GROUP_PULL_REQUESTS;

    const add = async () => {
        const parsed = parsePullRequestLink(link);
        if (!parsed) {
            setError('Paste the link of a GitHub or Azure Repos pull request, or write owner/name#number.');
            return;
        }
        if (group.pullRequests.some(pr => prKey(pr) === prKey(parsed))) {
            setError('The pull request is in the group already.');
            return;
        }
        try {
            await updateGroup(group.id, current => withPullRequest(current, parsed));
            setLink('');
            setError(undefined);
        } catch (err) {
            setError(errorText(err));
        }
    };

    return (
        <div>
            <form
                className="review-group-add"
                onSubmit={event => {
                    event.preventDefault();
                    void add();
                }}
            >
                <Input
                    value={link}
                    disabled={full}
                    placeholder={
                        full ? `A group can have at most ${MAX_GROUP_PULL_REQUESTS} pull requests` : 'Add a pull request: paste a link, or write owner/name#12'
                    }
                    aria-label="Pull request link"
                    invalid={!!error}
                    onChange={event => {
                        setLink(event.target.value);
                        setError(undefined);
                    }}
                />
                <Button type="submit" disabled={full || !link.trim()}>
                    Add
                </Button>
            </form>
            {error && <div className="field-error">{error}</div>}
        </div>
    );
}

interface GroupRowProps extends RowContext {
    pr: GroupPullRequest;
    /** The place of the pull request in the merge order of the group, from 1. */
    position: number;
    /** Where the pull request of a plan merges, for example "Stacks on #41". Undefined for a group without a plan. */
    stackLabel?: string;
    /** The state of the pull request in the last stack action. */
    stackItem?: StackItemState;
    /** The class that shows the drop line, from `useReorder`. */
    dropClass: string;
    /** The drag and drop handlers of the row, from `useReorder`. */
    dragProps: object;
    /** The tooltip that tells how to change the order. Undefined when the order cannot change. */
    reorderHint?: string;
    /** Alt+Up and Alt+Down move the pull request one place. */
    onMoveByKey(event: KeyboardEvent<HTMLElement>): void;
}

/**
 * Asks the user, then removes a pull request from the group. When a plan made the group, the step of the pull request
 * goes from the plan too, so the plan and the group keep the same pull requests. A toast offers the undo.
 */
async function removeFromGroup(group: PrGroup, pr: GroupPullRequest, title: string | undefined): Promise<void> {
    const key = prKey(pr);
    const plan = group.planId ? cachedPlan(group.planId) : undefined;
    const step = plan && stepOfPullRequest(plan, key);
    const problem = plan && step ? stepRemoveProblem(plan, step.id) : undefined;
    if (plan && step && problem) {
        await alertDialog(
            `ShipWarden cannot remove ${key} now`,
            `The pull request is step ${plan.steps.indexOf(step) + 1} of the plan "${plan.title}". ${problem}`
        );
        return;
    }
    const name = title ? `${key} "${title}"` : key;
    const ok = await confirmDialog({
        title: `Remove ${key} from the group?`,
        message:
            plan && step
                ? `${name} goes from the group "${group.name}". Its step "${step.title}" goes from the plan "${plan.title}" too. The pull request and its branch stay.`
                : `${name} goes from the group "${group.name}". The pull request stays.`,
        confirmLabel: 'Remove',
        danger: true
    });
    if (!ok) return;
    try {
        const undo = await removeGroupPullRequest(group.id, key);
        offerUndo({ title: `Removed ${key} from the group`, detail: plan && step ? `The plan "${plan.title}" lost the step too.` : group.name, undo });
    } catch (error) {
        await alertDialog(`ShipWarden did not remove ${key}`, errorText(error));
    }
}

/**
 * One pull request of the group: its place in the merge order, its title, its state, and the button that removes it.
 * Under the row: the agent of its worktree, and the summary and the comments of the last group review. Drag the row to
 * change its place.
 */
function GroupRow({
    group,
    pr,
    position,
    stackLabel,
    stackItem,
    dropClass,
    dragProps,
    reorderHint,
    onMoveByKey,
    projects,
    onOpen,
    onOpenAgent,
    onAgentState
}: GroupRowProps) {
    const query = useQuery(pullRequestQuery(pr.repo, pr.number));
    const data = query.data;
    const key = prKey(pr);
    const review = group.lastReview;
    const selection = useGroupReviewSelection(group);
    const own = selection.comments.filter(comment => comment.key.toLowerCase() === inlineKey(pr));
    const summary = review?.summaries && Object.entries(review.summaries).find(([item]) => item.toLowerCase() === inlineKey(pr))?.[1];
    const unsent = own.filter(comment => !comment.sentAt).length;
    const counts = review?.counts[key];
    const changed = changedSinceReview(group, key, data?.headRefOid);
    const hasReview = own.length > 0 || !!summary;
    // The choice of the user wins. Without it, the review of the pull request is open when a comment did not go.
    const [choice, setChoice] = useState<{ at?: number; open: boolean }>();
    const open = hasReview && (choice && choice.at === review?.at ? choice.open : unsent > 0);
    const merged = data?.state === 'MERGED';
    const remove = () => void removeFromGroup(group, pr, data?.title);
    const openDiff = (comment: GroupReviewComment) =>
        comment.path && onOpen(pr.repo, pr.number, { path: comment.path, line: comment.line, side: comment.side });
    const result = own.length > 0 ? pluralize(own.length, 'comment') : counts || summary ? 'No comments' : undefined;
    const reportAgent = useCallback((state: AgentState | undefined) => onAgentState?.(key, state), [onAgentState, key]);

    return (
        <li className={`review-group-item${dropClass}${open ? ' open' : ''}`}>
            {/* Only the row drags. Thus the user can select the text of the review comments under it. */}
            <div className="review-group-row" title={reorderHint} {...dragProps} onKeyDown={onMoveByKey}>
                <span className={`review-group-step${merged ? ' done' : ''}`} title={merged ? 'Merged' : `Number ${position} in the merge order`}>
                    {merged ? <Check size={12} strokeWidth={2.4} /> : position}
                </span>
                <div className="review-group-main">
                    <button type="button" className="review-group-open" title="Open the pull request" onClick={() => onOpen(pr.repo, pr.number)}>
                        <span className="review-pr-number">#{pr.number}</span>{' '}
                        <span className="review-group-title">
                            {data?.title ?? pr.title ?? (query.isError ? 'Could not load the pull request' : 'Loading…')}
                        </span>
                    </button>
                    {stackLabel && data?.state === 'OPEN' && <span className="review-group-base">{stackLabel}</span>}
                </div>
                <span className="review-group-meta">
                    {stackItem && <StackItemChip item={stackItem} />}
                    {changed && (
                        <Chip tone="warning" title="The pull request has new commits since the last group review, or it was not in that review.">
                            Changed
                        </Chip>
                    )}
                    {result && (
                        <button
                            type="button"
                            className={`review-group-result${unsent > 0 ? ' unsent' : ''}`}
                            aria-expanded={hasReview ? open : undefined}
                            disabled={!hasReview}
                            title={hasReview ? (open ? 'Hide the review of this pull request' : 'Show the review of this pull request') : undefined}
                            onClick={() => setChoice({ at: review?.at, open: !open })}
                        >
                            {result}
                        </button>
                    )}
                    {data && <StateBadge pr={data} />}
                </span>
                <span className="review-group-tools">
                    <IconButton size="sm" icon={<X size={14} />} label={`Remove ${pr.repo.name}#${pr.number} from the group`} onClick={remove} />
                    {reorderHint && <GripVertical className="drag-grip" size={12} strokeWidth={1.75} aria-hidden="true" />}
                </span>
            </div>
            <div className="review-group-detail">
                <PullRequestAgent repo={pr.repo} branch={data?.headRefName} projects={projects} onOpen={onOpenAgent} onState={reportAgent} />
                {open && (
                    <div className="review-group-review">
                        {summary && <Markdown className="group-review-pr-summary" text={summary} />}
                        <GroupComments group={group} comments={own} onOpenDiff={openDiff} />
                    </div>
                )}
            </div>
        </li>
    );
}

/** The stack of the plan of the group, and why each action cannot run now. */
interface StackInfo {
    groupId: string;
    planId: string;
    keys: string[];
    busy: boolean;
    waitReason?: string;
    rebaseReason?: string;
    mergeReason?: string;
}

/** The stack actions of the group of a plan with open pull requests. Undefined for other groups. */
function useStack(group: PrGroup, loaded: (PullRequest | undefined)[]): StackInfo | undefined {
    const plan = useGroupPlan(group);
    const run = useStackRun(group.id);
    // The stack finds the worktree of a branch in these lists. A new worktree then enables "Rebase stack" at once.
    const repos = [...new Set(plan?.steps.flatMap(step => (step.repo && step.branch && !step.worktreePath ? [step.repo] : [])) ?? [])];
    useQueries({ queries: repos.map(repo => ({ queryKey: [...keyRoots.worktrees, repo], queryFn: () => window.shipwarden.worktrees.list(repo) })) });
    if (!plan) return undefined;
    const entries = planStack(plan);
    if (entries.length === 0) return undefined;
    const planRuns = plan.status === 'running' || plan.steps.some(step => step.status === 'running');
    const keys = new Set(entries.map(entry => entry.key));
    return {
        groupId: group.id,
        planId: plan.id,
        keys: [...keys],
        busy: run.status === 'running',
        waitReason: planRuns ? `You can use the stack actions when the plan "${plan.title}" stops running.` : undefined,
        rebaseReason: entries.some(entry => entry.worktreePath) ? undefined : 'No branch of the stack has a worktree on this Mac.',
        mergeReason: group.pullRequests.map((pr, index) => (keys.has(prKey(pr)) ? mergeStackBlocker(loaded[index]) : undefined)).find(Boolean)
    };
}

/**
 * "Rebase stack" and "Merge stack" for the group of a plan that stacks its pull requests. Each action asks first and
 * shows its progress in the rows of the pull requests.
 */
function StackButtons({ stack }: { stack: StackInfo }) {
    const { busy, waitReason, rebaseReason, mergeReason } = stack;
    const start = (action: (groupId: string, planId: string) => Promise<void>) => () => {
        action(stack.groupId, stack.planId).catch(error => void alertDialog('The stack action did not start.', errorText(error)));
    };
    return (
        <span className="review-group-stack">
            <Button
                size="sm"
                icon={<GitPullRequestArrow size={14} />}
                disabled={busy || !!waitReason || !!rebaseReason}
                title={
                    waitReason ??
                    rebaseReason ??
                    'The agent of each branch rebases it onto its parent, the bottom first, and pushes it with --force-with-lease.'
                }
                onClick={start(runRebaseStack)}
            >
                Rebase stack
            </Button>
            <Button
                size="sm"
                icon={<GitMerge size={14} />}
                disabled={busy || !!waitReason || !!mergeReason}
                title={
                    waitReason ??
                    mergeReason ??
                    'Merge the ready pull requests from the bottom up. The merge stops at the first pull request that is not ready.'
                }
                onClick={start(runMergeStack)}
            >
                Merge stack
            </Button>
        </span>
    );
}

const STACK_TONES: Record<StackItemState['status'], ChipTone> = { working: 'pending', done: 'success', skipped: 'neutral', stopped: 'danger' };

/** The state of a pull request in the last stack action, next to its state. */
function StackItemChip({ item }: { item: StackItemState }) {
    return (
        <Chip tone={STACK_TONES[item.status]} title={item.text}>
            {item.status === 'working' && <LoaderCircle size={11} className="spin" />}
            {item.status === 'stopped' ? 'Stopped' : item.text}
        </Chip>
    );
}

/**
 * The plan of the group. Stack actions are only for the group of a plan. A plan without "Stack the steps" can also use
 * them: each pull request rebases onto its own base, and the merge follows the order of the plan.
 */
function useGroupPlan(group: PrGroup): Plan | undefined {
    const { plans } = usePlans();
    return group.planId ? plans.find(item => item.id === group.planId) : undefined;
}

/**
 * The agents of the group that work or need the user, in one line at the top of the page. The row of each pull request
 * shows the steps of its agent.
 */
function AgentsStatus({ states }: { states: Readonly<Record<string, AgentState>> }) {
    const values = Object.values(states);
    const working = values.filter(state => state === 'working' || state === 'starting').length;
    const waiting = values.filter(state => state === 'waiting').length;
    if (working === 0 && waiting === 0) return null;
    const parts = [
        working > 0 && `${pluralize(working, 'agent')} ${working === 1 ? 'is' : 'are'} working.`,
        waiting > 0 && `${pluralize(waiting, 'agent')} ${waiting === 1 ? 'needs' : 'need'} your input.`,
        'Each pull request below shows the steps of its agent.'
    ].filter(Boolean);
    return (
        <div className={`agent-review-status review-group-status${working > 0 ? ' running' : ''}`} role="status">
            {working > 0 && <LoaderCircle size={13} className="spin" />}
            <span>{parts.join(' ')}</span>
        </div>
    );
}

/** The progress and the result of the last stack action of the group. */
function StackStatus({ groupId }: { groupId: string }) {
    const run = useStackRun(groupId);
    if (run.status === 'idle') return null;
    const name = run.kind === 'rebase' ? 'Rebase stack' : 'Merge stack';
    if (run.status === 'running') {
        return (
            <div className="agent-review-status running review-group-status" role="status">
                <LoaderCircle size={13} className="spin" />
                <span>
                    {run.kind === 'rebase'
                        ? 'The agents are rebasing the stack. Each row shows its progress.'
                        : 'Merging the stack. Each row shows its progress.'}
                </span>
            </div>
        );
    }
    return <StackResult groupId={groupId} name={name} run={run} />;
}

function StackResult({ groupId, name, run }: { groupId: string; name: string; run: StackRun }) {
    const result = run.result;
    if (!result) return null;
    const stopped = result.status === 'stopped';
    return (
        <div className={`agent-review-status review-group-status${stopped ? ' error' : ''}`} role={stopped ? 'alert' : 'status'}>
            <span className={stopped ? 'agent-review-error' : undefined}>
                {name}: {result.text}
            </span>
            <IconButton size="sm" icon={<X size={14} />} label="Hide the result" onClick={() => dismissStackRun(groupId)} />
        </div>
    );
}
