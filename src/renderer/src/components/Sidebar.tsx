import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
    Check,
    ChevronDown,
    ChevronRight,
    CircleCheck,
    CircleDot,
    CircleX,
    Clock,
    EyeOff,
    FolderMinus,
    FolderDown,
    FolderPlus,
    GitBranch,
    GitGraph,
    GripVertical,
    GitPullRequest,
    GitPullRequestDraft,
    BarChart3,
    LayoutDashboard,
    ListOrdered,
    NotebookPen,
    Plug,
    ScanSearch,
    Workflow,
    ListTodo,
    Bot,
    Settings2,
    Plus,
    Settings,
    SquareTerminal,
    Zap,
    ClipboardList,
    Server
} from 'lucide-react';
import { AGENT_STATE_LABELS, worktreeAgentState, type AgentState } from '@shared/agents';
import type { BranchSummary } from '@shared/github';
import type { ProjectsState } from '@shared/projects';
import { reviewOfUrl, runningReviewText, runningReviewTitle, type RunningReview } from '@shared/running-reviews';
import type { RepoColor } from '@shared/settings';
import { RepoIcon, repoColorStyle } from './RepoIcon';
import type { TaskLink } from '@shared/tasks';
import { openShellCount, runsAgent, type TerminalSession } from '@shared/terminal';
import { isHiddenAt, nextSnoozeEnd, snoozeText, sortWorktrees, type HiddenWorktree, type Worktree, type WorktreeSort } from '@shared/worktrees';
import { errorText } from '../util';
import { pluralize } from '@shared/format';
import { Logo } from './Logo';
import { Button, Chip, Count, IconButton, Input, SearchInput, type ChipTone } from './ui';
import { HOST_CONNECTION_STATE_LABELS, type HostConnectionState } from '@shared/hosts';
import { pathOnHost } from '@shared/workspace-path';
import { useHostStatuses, useRemoteHostOf } from '../hosts/host-queries';
import { confirmDialog } from './ConfirmDialog';
import { NewWorktreeDialog, type NewWorktreeRequest } from './NewWorktreeDialog';
import { moveMenuFocus, useMenuClose } from './use-menu';
import { worktreeLabel } from '@shared/worktrees';
import { useRunningReviews } from '../github/running-reviews';
import { useAgentSessions } from '../terminal/agent-state-store';
import { useWorktreePorts } from '../worktree-ports-query';
import type { PortOwner } from '@shared/processes';
import { portList, WorktreePorts } from './WorktreePorts';
import { onSidebarFocusRequest, takeSidebarFocusRequest } from '../sidebar-focus';
import { useReorder } from './use-reorder';
import { useKeyText } from '../keyboard/keymap';

/** The selector of the sidebar items. The Up and Down arrow keys move the focus between them. */
const SIDEBAR_ITEM = '[data-sidebar-item]';

/** The chip tones of the host states, as in Settings › Hosts. */
const HOST_STATE_TONES: Record<HostConnectionState, ChipTone> = {
    connecting: 'pending',
    connected: 'neutral',
    reconnecting: 'pending',
    offline: 'neutral'
};

/** Opens the context menu of an element from the keyboard. The menu opens under the element. */
function openMenuAt(element: HTMLElement): void {
    const rect = element.getBoundingClientRect();
    element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 24, clientY: rect.bottom }));
}

/**
 * Returns a key handler for a sidebar item that is not a button.
 * Enter and Space run the action. ⇧F10 and the context menu key open the context menu of the item.
 */
function itemKeys(action: () => void) {
    return (event: ReactKeyboardEvent<HTMLElement>) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            action();
        } else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
            event.preventDefault();
            openMenuAt(event.currentTarget);
        }
    };
}

/**
 * Moves the focus between the sidebar items. Up and Down move to the previous and next item. Home and End move to the
 * first and last item. Down in the search field moves to the first item under it.
 */
function moveSidebarFocus(event: ReactKeyboardEvent<HTMLElement>): void {
    const target = event.target as HTMLElement;
    const inSearch = target.tagName === 'INPUT';
    if (!(inSearch ? event.key === 'ArrowDown' : target.matches(SIDEBAR_ITEM) && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key))) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>(SIDEBAR_ITEM)];
    const after = (item: HTMLElement) => !!(target.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING);
    const next =
        event.key === 'Home'
            ? items[0]
            : event.key === 'End'
              ? items.at(-1)
              : event.key === 'ArrowDown'
                ? items.find(after)
                : items.filter(item => item !== target && !after(item)).at(-1);
    if (!next) return;
    event.preventDefault();
    next.focus();
    next.scrollIntoView({ block: 'nearest' });
}

interface Props {
    projects: ProjectsState | undefined;
    /** The repositories of the active project, in sidebar order. */
    repos: string[];
    worktreesByRepo: Record<string, Worktree[]>;
    sessions: TerminalSession[];
    selectedPath: string | undefined;
    /** The task of each worktree, by worktree path. */
    links: Record<string, TaskLink>;
    /** The open pull request of each branch, with its CI state, by repository. */
    summaries: Record<string, Record<string, BranchSummary>>;
    tasksActive: boolean;
    onOpenTasks(): void;
    agentsActive: boolean;
    onOpenAgents(): void;
    reviewActive: boolean;
    /** The number of pull requests that wait for a review of the user. */
    reviewCount: number;
    onOpenReview(): void;
    pipelinesActive: boolean;
    onOpenPipelines(): void;
    notesActive: boolean;
    onOpenNotes(): void;
    automationsActive: boolean;
    /** The number of automation runs that wait for the user's approval. */
    automationsCount: number;
    onOpenAutomations(): void;
    plansActive: boolean;
    /** The number of plan steps that wait for the user. */
    plansCount: number;
    onOpenPlans(): void;
    statsActive: boolean;
    onOpenStats(): void;
    queueActive: boolean;
    /** The number of queue items that start or run now. */
    queueRunning: number;
    onOpenQueue(): void;
    terminalActive: boolean;
    onOpenTerminal(): void;
    dashboardActive: boolean;
    /** The number of items on the Dashboard that need the user. */
    dashboardCount: number;
    onOpenDashboard(): void;
    settingsActive: boolean;
    onOpenSettings(): void;
    /** Opens the settings of one repository. */
    onOpenRepoSettings(repo: string): void;
    /** The repository whose commit graph shows. Undefined when the graph page does not show. */
    graphRepo?: string;
    /** Opens the commit graph of a repository on a full page. */
    onOpenGraph(repo: string): void;
    /** The repository whose branch list shows. Undefined when the branches page does not show. */
    branchesRepo?: string;
    /** Opens the local and remote branches of a repository on a full page. */
    onOpenBranches(repo: string): void;
    /** The name of a repository: its name from the repository settings, else its folder name. */
    repoLabel(repo: string): string;
    repoColor(repo: string): RepoColor | undefined;
    onAddRepo(): void;
    /** Opens the dialog that clones a GitHub repository into the active project. */
    onCloneRepo(): void;
    /** Opens the dialog that adds a folder on an SSH host to the active project. */
    onAddRemoteRepo(): void;
    onRemoveRepo(repo: string): void;
    onSwitchProject(id: string): void;
    onCreateProject(name: string): Promise<void>;
    onRenameProject(id: string, name: string): Promise<void>;
    onDeleteProject(id: string): Promise<void>;
    onSelect(worktree: Worktree): void;
    /** Creates a worktree from the New worktree dialog. */
    onCreate(repo: string, request: NewWorktreeRequest): Promise<void>;
    /** The display names of worktrees, by path. */
    worktreeNames?: Record<string, string>;
    /** The right-click menu of a worktree: open its task, remove it, or remove it and delete its branch. */
    onWorktreeMenu(repo: string, worktree: Worktree): void;
    /** The order of the worktrees in each repository, from Settings › Worktrees. */
    worktreeSort: WorktreeSort;
    /** The hidden and snoozed worktrees, by path. */
    hiddenWorktrees?: Record<string, HiddenWorktree>;
    /** Moves a project to a new position in the project list. */
    onMoveProject(id: string, toIndex: number): void;
    /** Moves a repository of the active project to a new position. */
    onMoveRepo(repo: string, toIndex: number): void;
}

const COLLAPSED_STORAGE_KEY = 'shipwarden.collapsedRepos';

function basename(path: string): string {
    return path.split('/').filter(Boolean).pop() ?? path;
}

function readCollapsed(): Set<string> {
    try {
        const value = JSON.parse(localStorage.getItem(COLLAPSED_STORAGE_KEY) ?? '[]');
        return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
    } catch {
        return new Set();
    }
}

/** The agent state of a set of worktrees: the state that needs the user most. */
function agentStateOf(sessions: TerminalSession[], paths: Set<string>): AgentState | undefined {
    return worktreeAgentState(
        sessions
            .filter(session => (session.isAgent || runsAgent(session)) && session.worktreePath && paths.has(session.worktreePath))
            .map(session => session.agentState)
    );
}

/**
 * Returns the current time. The value changes when the next snooze ends, so a snoozed worktree shows again at its
 * end time. A change of `hidden` also reads the time again.
 */
function useNow(hidden: Record<string, HiddenWorktree> | undefined): number {
    const [now, setNow] = useState(Date.now);
    // biome-ignore lint/correctness/useExhaustiveDependencies: A change of hidden must read the time again. The effect does not read hidden.
    useEffect(() => setNow(Date.now()), [hidden]);
    useEffect(() => {
        const end = nextSnoozeEnd(hidden, now);
        if (end === undefined) return;
        // setTimeout fails with a delay above 2^31 - 1 ms. A longer snooze sets a new timer when this one ends.
        const timer = setTimeout(() => setNow(Date.now()), Math.min(end - now + 50, 2 ** 31 - 1));
        return () => clearTimeout(timer);
    }, [hidden, now]);
    return now;
}

/** The text of a worktree that the sidebar search looks at. */
function worktreeSearchText(worktree: Worktree, links: Props['links'], worktreeNames: Props['worktreeNames']): string {
    const link = links[worktree.path];
    return [worktreeLabel(worktree, worktreeNames), worktree.branch, basename(worktree.path), link?.key, link?.title].filter(Boolean).join('\n').toLowerCase();
}

/** The project name at the top of the sidebar. Its menu switches, creates, renames and deletes projects. */
function ProjectSwitcher(props: Props) {
    const { projects } = props;
    const [open, setOpen] = useState(false);
    /** The inline form in the menu: a new project, or a new name for the active project. */
    const [form, setForm] = useState<'create' | 'rename'>();
    const [name, setName] = useState('');
    const [error, setError] = useState<string>();
    const [busy, setBusy] = useState(false);
    const root = useRef<HTMLDivElement>(null);
    const active = projects?.projects.find(project => project.id === projects.activeId);
    const projectIds = useMemo(() => projects?.projects.map(project => project.id) ?? [], [projects]);
    const reorder = useReorder(projectIds, props.onMoveProject, projectIds.length > 1 && !busy);

    const close = () => {
        setOpen(false);
        setForm(undefined);
        setError(undefined);
    };

    const menuItems = () => [...(root.current?.querySelectorAll<HTMLElement>('.project-menu [role="menuitem"]:not(:disabled)') ?? [])];
    useMenuClose(open, root, close);
    // The first item gets the focus, so the arrow keys work at once.
    // biome-ignore lint/correctness/useExhaustiveDependencies: The effect must run only when the menu opens. menuItems reads a ref, so an old copy is correct.
    useEffect(() => {
        if (open) menuItems()[0]?.focus();
    }, [open]);

    const run = async (action: () => Promise<void>) => {
        setBusy(true);
        setError(undefined);
        try {
            await action();
            close();
        } catch (err) {
            setError(errorText(err));
        } finally {
            setBusy(false);
        }
    };

    const submit = (event: FormEvent) => {
        event.preventDefault();
        if (form === 'create') {
            run(() => props.onCreateProject(name));
        } else if (form === 'rename' && active) {
            run(() => props.onRenameProject(active.id, name));
        }
    };

    const remove = async () => {
        if (!active) {
            return;
        }
        const repos = active.repos.length;
        if (
            await confirmDialog({
                title: `Delete the project "${active.name}"?`,
                message: `Its ${repos} ${repos === 1 ? 'repository stays' : 'repositories stay'} on disk, and agents continue to run. Only the list goes away.`,
                confirmLabel: 'Delete project',
                danger: true
            })
        ) {
            run(() => props.onDeleteProject(active.id));
        }
    };

    return (
        <div className="project-switcher" ref={root}>
            <button
                data-sidebar-item
                className="project-button"
                aria-haspopup="menu"
                aria-expanded={open}
                title="Switch the project. The project decides the repositories below."
                onClick={() => (open ? close() : setOpen(true))}
            >
                <span className="project-button-name">{active?.name ?? 'Loading…'}</span>
                <ChevronDown className="repo-chevron" size={13} strokeWidth={1.75} />
            </button>
            {open && projects && (
                <div className="project-menu" role="menu" onKeyDown={event => moveMenuFocus(event, menuItems())}>
                    <div className="project-menu-label">Projects</div>
                    {projects.projects.map(project => (
                        <button
                            key={project.id}
                            role="menuitem"
                            className={`project-menu-item${reorder.dropClass(project.id)}`}
                            title={reorder.hint}
                            {...reorder.itemProps(project.id)}
                            onKeyDown={event => reorder.moveByKey(event, project.id)}
                            onClick={() => {
                                close();
                                if (project.id !== projects.activeId) {
                                    props.onSwitchProject(project.id);
                                }
                            }}
                        >
                            <span className="project-menu-check">{project.id === projects.activeId && <Check size={13} strokeWidth={2} />}</span>
                            <span className="project-menu-name">{project.name}</span>
                            <Count value={project.repos.length} label={pluralize(project.repos.length, 'repository', 'repositories')} />
                            {projects.projects.length > 1 && <GripVertical className="drag-grip" size={12} strokeWidth={1.75} />}
                        </button>
                    ))}
                    <div className="project-menu-separator" />
                    {form ? (
                        <form className="project-menu-form" onSubmit={submit}>
                            <Input
                                size="sm"
                                autoFocus
                                value={name}
                                disabled={busy}
                                placeholder={form === 'create' ? 'Project name' : active?.name}
                                onChange={event => setName(event.target.value)}
                                onKeyDown={event => {
                                    if (event.key === 'Escape') {
                                        event.stopPropagation();
                                        setForm(undefined);
                                        setError(undefined);
                                    }
                                }}
                            />
                            <Button type="submit" size="sm" variant="primary" disabled={busy}>
                                {form === 'create' ? 'Create' : 'Rename'}
                            </Button>
                        </form>
                    ) : (
                        <>
                            <button
                                role="menuitem"
                                className="project-menu-item"
                                onClick={() => {
                                    setName('');
                                    setForm('create');
                                }}
                            >
                                <span className="project-menu-check" />
                                New project…
                            </button>
                            <button
                                role="menuitem"
                                className="project-menu-item"
                                onClick={() => {
                                    setName(active?.name ?? '');
                                    setForm('rename');
                                }}
                            >
                                <span className="project-menu-check" />
                                Rename “{active?.name}”…
                            </button>
                            <button
                                role="menuitem"
                                className="project-menu-item danger"
                                disabled={projects.projects.length === 1}
                                title={projects.projects.length === 1 ? 'ShipWarden needs at least one project.' : undefined}
                                onClick={remove}
                            >
                                <span className="project-menu-check" />
                                Delete “{active?.name}”…
                            </button>
                        </>
                    )}
                    {error && <div className="form-error project-menu-error">{error}</div>}
                </div>
            )}
        </div>
    );
}

interface RepoGroupProps {
    repo: string;
    collapsed: boolean;
    onToggle(): void;
    parent: Props;
    /** The worktrees to show, in sidebar order. A search can show fewer than all. */
    worktrees: Worktree[];
    /** The hidden and snoozed worktrees, in sidebar order. They show under "N hidden". A search puts its matches in `worktrees`. */
    hidden: Worktree[];
    /** The time in milliseconds that decides which snoozes are active. */
    now: number;
    /** The number of all worktrees of the repository. */
    total: number;
    /** The drag and drop handlers of the header, and the class that shows the drop line. */
    dragProps: object;
    dropClass: string;
    /** Moves the repository one place for Alt+Up and Alt+Down. Returns true when it used the key. */
    moveByKey(event: ReactKeyboardEvent<HTMLElement>): boolean;
    /** The tooltip text that tells how to change the order. */
    reorderHint?: string;
    /** The listening ports of each worktree, by worktree path. */
    ports: Record<string, PortOwner[]>;
    /** The agent reviews of pull requests that run now. */
    reviews: readonly RunningReview[];
}

/** One repository: a header that collapses, and its worktrees. */
function RepoGroup({
    repo,
    collapsed,
    onToggle,
    parent,
    worktrees,
    hidden,
    now,
    total,
    dragProps,
    dropClass,
    moveByKey,
    reorderHint,
    ports,
    reviews
}: RepoGroupProps) {
    const { sessions, selectedPath } = parent;
    const remoteHostOf = useRemoteHostOf();
    const summaries = parent.summaries[repo] ?? {};
    const [creating, setCreating] = useState(false);
    const [showHidden, setShowHidden] = useState(false);
    const shown = [...worktrees, ...hidden];
    // A hidden agent that waits for the user still shows its state on the collapsed header.
    const repoState = collapsed ? agentStateOf(sessions, new Set(shown.map(worktree => worktree.path))) : undefined;
    const hiddenState = hidden.length > 0 && !showHidden ? agentStateOf(sessions, new Set(hidden.map(worktree => worktree.path))) : undefined;
    /** True when the repository is collapsed and contains the selected worktree. */
    const holdsSelection =
        collapsed &&
        !parent.tasksActive &&
        !parent.settingsActive &&
        !parent.agentsActive &&
        !parent.reviewActive &&
        !parent.dashboardActive &&
        !parent.notesActive &&
        !parent.automationsActive &&
        !parent.plansActive &&
        !parent.queueActive &&
        !parent.statsActive &&
        !parent.terminalActive &&
        !parent.pipelinesActive &&
        shown.some(worktree => worktree.path === selectedPath);
    const color = parent.repoColor(repo);
    /** True for a folder without git. It has no worktrees, branches or commit graph. */
    const noGit = shown.some(worktree => worktree.noGit);
    /** The SSH host of a remote repository. The commit graph and the branches need git on the host, which comes later. */
    const host = remoteHostOf(repo);
    const hostTitle = host ? `${pathOnHost(repo)} on ${host.title}` : undefined;
    const runningInRepo = collapsed && sessions.some(session => runsAgent(session) && shown.some(worktree => worktree.path === session.worktreePath));
    const repoPorts = collapsed ? [...new Set(shown.flatMap(worktree => (ports[worktree.path] ?? []).map(item => item.port)))].sort((a, b) => a - b) : [];

    /** The running agent review of the pull request of a worktree. */
    const reviewOf = (worktree: Worktree) => reviewOfUrl(reviews, worktree.branch ? summaries[worktree.branch]?.url : undefined);
    const repoReviews = collapsed ? shown.filter(reviewOf).length : 0;

    const renderRow = (worktree: Worktree) => {
        const running = sessions.some(session => session.worktreePath === worktree.path && runsAgent(session));
        const link = parent.links[worktree.path];
        const agentState = agentStateOf(sessions, new Set([worktree.path]));
        const dotClass = agentState ?? (running ? 'running' : '');
        const dotTitle = agentState ? AGENT_STATE_LABELS[agentState] : running ? 'Agent is running' : 'No agent';
        const pr = worktree.branch ? summaries[worktree.branch] : undefined;
        const review = reviewOf(worktree);
        const showAgentState = !!agentState && agentState !== 'idle' && agentState !== 'exited';
        const name = worktreeLabel(worktree, parent.worktreeNames);
        const named = !!parent.worktreeNames?.[worktree.path];
        const hiddenEntry = parent.hiddenWorktrees?.[worktree.path];
        const isHidden = isHiddenAt(hiddenEntry, now);
        const worktreePorts = ports[worktree.path];
        const shells = openShellCount(sessions, worktree.path);
        return (
            <li
                key={worktree.path}
                className={`worktree-row${isHidden ? ' hidden-worktree' : ''}${worktree.path === selectedPath && !parent.tasksActive && !parent.settingsActive && !parent.agentsActive && !parent.reviewActive && !parent.dashboardActive && !parent.notesActive && !parent.automationsActive && !parent.plansActive && !parent.queueActive && !parent.statsActive && !parent.terminalActive && !parent.pipelinesActive ? ' selected' : ''}`}
                title={host ? `${pathOnHost(worktree.path)} on ${host.title}` : worktree.path}
                tabIndex={0}
                role="button"
                data-sidebar-item
                aria-label={review ? `${name}. ${runningReviewTitle(review)}` : name}
                onClick={() => parent.onSelect(worktree)}
                onKeyDown={itemKeys(() => parent.onSelect(worktree))}
                onContextMenu={event => {
                    event.preventDefault();
                    parent.onWorktreeMenu(repo, worktree);
                }}
            >
                <span className={`status-dot ${dotClass}`} title={dotTitle} />
                <div className="worktree-text">
                    <div className="worktree-name">
                        {isHidden &&
                            (hiddenEntry?.until ? (
                                <span className="worktree-hidden-mark" title={`Snoozed ${snoozeText(hiddenEntry.until, now)}`}>
                                    <Clock size={11} strokeWidth={1.9} />
                                </span>
                            ) : (
                                <span className="worktree-hidden-mark" title="Hidden from the sidebar">
                                    <EyeOff size={11} strokeWidth={1.9} />
                                </span>
                            ))}
                        {name}
                    </div>
                    <div className="worktree-detail">
                        {host && host.state !== 'connected' && (
                            <span className={`host-state ${host.state}`}>{HOST_CONNECTION_STATE_LABELS[host.state]} · </span>
                        )}
                        {showAgentState && <span className={`agent-state ${agentState}`}>{AGENT_STATE_LABELS[agentState]}</span>}
                        {/* The row has space for one state. The state of the agent wins, and the mark at the pull request stays. */}
                        {review && !showAgentState && (
                            <span className="agent-state working" title={runningReviewText(review)}>
                                Reviewing PR
                            </span>
                        )}
                        {isHidden && hiddenEntry?.until && <span className="worktree-snooze">Snoozed {snoozeText(hiddenEntry.until, now)} · </span>}
                        {link ? (
                            // Text, not a button: a click on the row opens the worktree. The worktree menu, the header, and the palette open the task.
                            <span className="worktree-task" title={`Task: ${link.title}`}>
                                {link.key ? `${link.key} · ` : ''}
                                {link.title}
                            </span>
                        ) : named ? (
                            (worktree.branch ?? basename(worktree.path))
                        ) : worktree.noGit ? (
                            'folder without git'
                        ) : worktree.isMain ? (
                            'main worktree'
                        ) : (
                            basename(worktree.path)
                        )}
                    </div>
                </div>
                {worktreePorts && <WorktreePorts worktreePath={worktree.path} ports={worktreePorts} />}
                {shells > 0 && (
                    <span className="worktree-shells" title={`${shells} open ${shells === 1 ? 'shell' : 'shells'}. Right-click the worktree to close them.`}>
                        <SquareTerminal size={12} strokeWidth={1.8} aria-hidden />
                        {shells}
                        <span className="visually-hidden"> open {shells === 1 ? 'shell' : 'shells'}</span>
                    </span>
                )}
                {review && (
                    <span className="review-mark" title={runningReviewTitle(review)}>
                        <ScanSearch size={13} strokeWidth={2} aria-hidden="true" />
                    </span>
                )}
                {pr && (
                    <span className="worktree-pr" title={`Pull request #${pr.number}${pr.checks ? ` · checks ${pr.checks.toLowerCase()}` : ''}`}>
                        {pr.isDraft ? <GitPullRequestDraft size={12} strokeWidth={1.8} /> : <GitPullRequest size={12} strokeWidth={1.8} />}
                        {pr.number}
                        {pr.checks === 'SUCCESS' && <CircleCheck size={12} strokeWidth={2} className="ci success" />}
                        {(pr.checks === 'FAILURE' || pr.checks === 'ERROR') && <CircleX size={12} strokeWidth={2} className="ci failure" />}
                        {(pr.checks === 'PENDING' || pr.checks === 'EXPECTED') && <CircleDot size={12} strokeWidth={2} className="ci pending" />}
                    </span>
                )}
            </li>
        );
    };

    return (
        <li className={`repo-group${color ? ' colored' : ''}`} style={repoColorStyle(color)}>
            <div
                className={`repo-header${holdsSelection ? ' holds-selection' : ''}${dropClass}`}
                {...dragProps}
                title={[hostTitle ?? repo, holdsSelection && 'The selected worktree is in this repository.', reorderHint].filter(Boolean).join('\n')}
                tabIndex={0}
                role="button"
                data-sidebar-item
                aria-expanded={!collapsed}
                onClick={onToggle}
                onKeyDown={event => {
                    if (event.target === event.currentTarget && moveByKey(event)) return;
                    // Left collapses the repository and Right expands it, as in a tree.
                    if (event.target === event.currentTarget && ((event.key === 'ArrowLeft' && !collapsed) || (event.key === 'ArrowRight' && collapsed))) {
                        event.preventDefault();
                        onToggle();
                        return;
                    }
                    itemKeys(onToggle)(event);
                }}
            >
                {collapsed ? <ChevronRight size={13} strokeWidth={2} /> : <ChevronDown size={13} strokeWidth={2} />}
                {color && <RepoIcon color={color} size={13} />}
                <span className="repo-header-name">{parent.repoLabel(repo)}</span>
                {host && (
                    <Chip tone={HOST_STATE_TONES[host.state]} className="repo-host" title={hostTitle}>
                        <Server size={11} strokeWidth={2} aria-hidden="true" />
                        {host.state === 'connected' ? host.name : `${host.name} · ${HOST_CONNECTION_STATE_LABELS[host.state]}`}
                    </Chip>
                )}
                {collapsed && (repoState || runningInRepo) && (
                    <span
                        className={`status-dot ${repoState ?? 'running'}`}
                        title={repoState ? `An agent in this repository: ${AGENT_STATE_LABELS[repoState]}` : 'An agent is running in this repository'}
                    />
                )}
                {repoReviews > 0 && (
                    <span className="review-mark" title={`Agent reviews running in this repository: ${repoReviews}`}>
                        <ScanSearch size={13} strokeWidth={2} aria-hidden="true" />
                    </span>
                )}
                {repoPorts.length > 0 && (
                    <Chip
                        tone="info"
                        className="repo-ports"
                        title={`Processes in this repository listen on ${portList(repoPorts.map(port => ({ port })))}. Expand the repository to open or stop them.`}
                    >
                        <Plug size={12} strokeWidth={2} aria-hidden="true" />
                    </Chip>
                )}
                {(collapsed || shown.length < total) &&
                    (shown.length < total ? (
                        // A filtered count is a fraction. The Count component takes only a number, so this span uses its class.
                        <span className="count" title={`${shown.length} of ${total} worktrees`}>
                            {shown.length}/{total}
                        </span>
                    ) : (
                        <Count value={total} label={pluralize(total, 'worktree')} />
                    ))}
                {!noGit && (
                    <>
                        <IconButton
                            size="sm"
                            className="repo-action"
                            icon={<Plus size={14} strokeWidth={1.75} />}
                            label="New worktree"
                            onClick={event => {
                                event.stopPropagation();
                                if (collapsed) {
                                    onToggle();
                                }
                                setCreating(true);
                            }}
                        />
                        {!host && (
                            <>
                                <IconButton
                                    size="sm"
                                    className="repo-action"
                                    active={parent.graphRepo === repo}
                                    icon={<GitGraph size={14} strokeWidth={1.6} />}
                                    label="Commit graph"
                                    onClick={event => {
                                        event.stopPropagation();
                                        parent.onOpenGraph(repo);
                                    }}
                                />
                                <IconButton
                                    size="sm"
                                    className="repo-action"
                                    active={parent.branchesRepo === repo}
                                    icon={<GitBranch size={14} strokeWidth={1.6} />}
                                    label="Branches"
                                    onClick={event => {
                                        event.stopPropagation();
                                        parent.onOpenBranches(repo);
                                    }}
                                />
                            </>
                        )}
                    </>
                )}
                <IconButton
                    size="sm"
                    className="repo-action"
                    icon={<Settings2 size={14} strokeWidth={1.6} />}
                    label="Repository settings"
                    onClick={event => {
                        event.stopPropagation();
                        parent.onOpenRepoSettings(repo);
                    }}
                />
                <IconButton
                    size="sm"
                    className="repo-action"
                    icon={<FolderMinus size={14} strokeWidth={1.6} />}
                    label="Remove from project"
                    onClick={event => {
                        event.stopPropagation();
                        parent.onRemoveRepo(repo);
                    }}
                />
            </div>

            {creating && !noGit && (
                <NewWorktreeDialog
                    repoName={parent.repoLabel(repo)}
                    repoPath={repo}
                    onClose={() => setCreating(false)}
                    onCreate={async request => {
                        await parent.onCreate(repo, request);
                        setCreating(false);
                    }}
                />
            )}

            {!collapsed && (
                <ul className="worktree-list">
                    {worktrees.map(renderRow)}
                    {hidden.length > 0 && (
                        <li
                            className="worktree-hidden-toggle"
                            title={showHidden ? 'Collapse the hidden worktrees' : 'Show the hidden and snoozed worktrees'}
                            tabIndex={0}
                            role="button"
                            data-sidebar-item
                            aria-expanded={showHidden}
                            onClick={() => setShowHidden(value => !value)}
                            onKeyDown={itemKeys(() => setShowHidden(value => !value))}
                        >
                            {showHidden ? <ChevronDown size={12} strokeWidth={2} /> : <ChevronRight size={12} strokeWidth={2} />}
                            <EyeOff size={12} strokeWidth={1.75} />
                            <span>{hidden.length} hidden</span>
                            {hiddenState && hiddenState !== 'idle' && hiddenState !== 'exited' && (
                                <span className={`status-dot ${hiddenState}`} title={`A hidden agent: ${AGENT_STATE_LABELS[hiddenState]}`} />
                            )}
                        </li>
                    )}
                    {showHidden && hidden.map(renderRow)}
                </ul>
            )}
        </li>
    );
}

/** The left sidebar: the project, the Tasks view, the repositories of the project with their worktrees, and Settings. */
export function Sidebar(outerProps: Props) {
    // The newest agent states come from their own store, so an agent report renders the sidebar again and not the full app.
    const sessions = useAgentSessions(outerProps.sessions);
    const props: Props = { ...outerProps, sessions };
    // The button for a folder on an SSH host shows only when Settings › Hosts has a host.
    const hasHosts = useHostStatuses().length > 0;
    const [collapsed, setCollapsed] = useState(readCollapsed);
    const [query, setQuery] = useState('');
    const keyText = useKeyText();
    const search = query.trim().toLowerCase();
    const reorder = useReorder(props.repos, props.onMoveRepo, !search && props.repos.length > 1);

    const now = useNow(props.hiddenWorktrees);
    /**
     * The repositories to show, each with its sorted worktrees. A search keeps a repository when its name or one of its
     * worktrees matches. A search also finds hidden worktrees. Without a search, the hidden worktrees go to `hidden`.
     */
    const { repos, worktreesByRepo, worktreeSort, worktreeNames, hiddenWorktrees, links, repoLabel } = props;
    const groups = useMemo(
        () =>
            repos.flatMap(repo => {
                const all = sortWorktrees(worktreesByRepo[repo] ?? [], worktreeSort, worktreeNames);
                if (!search) {
                    const isHidden = (worktree: Worktree) => isHiddenAt(hiddenWorktrees?.[worktree.path], now);
                    return [{ repo, worktrees: all.filter(worktree => !isHidden(worktree)), hidden: all.filter(isHidden), total: all.length }];
                }
                const repoMatches = `${repoLabel(repo)}\n${basename(repo)}`.toLowerCase().includes(search);
                const worktrees = repoMatches ? all : all.filter(worktree => worktreeSearchText(worktree, links, worktreeNames).includes(search));
                return repoMatches || worktrees.length > 0 ? [{ repo, worktrees, hidden: [], total: all.length }] : [];
            }),
        [repos, worktreesByRepo, worktreeSort, worktreeNames, hiddenWorktrees, now, links, repoLabel, search]
    );
    const ports = useWorktreePorts(repos.flatMap(repo => (worktreesByRepo[repo] ?? []).map(worktree => worktree.path)));
    const reviews = useRunningReviews();
    /** The agents of all projects that still run, and the state that needs the user most. */
    const runningAgents = props.sessions.filter(session => runsAgent(session)).length;
    const agentsState = worktreeAgentState(props.sessions.filter(session => runsAgent(session)).map(session => session.agentState));

    // ⇧⌘B moves the focus to the selected item, else to the first item. A request can come before the sidebar mounts.
    const asideRef = useRef<HTMLElement>(null);
    useEffect(() => {
        const focus = () => {
            const root = asideRef.current;
            if (!root || !takeSidebarFocusRequest()) return;
            const target =
                root.querySelector<HTMLElement>('.worktree-row.selected') ??
                root.querySelector<HTMLElement>('.nav-row.selected') ??
                root.querySelector<HTMLElement>('.repo-header.holds-selection') ??
                root.querySelector<HTMLElement>(SIDEBAR_ITEM);
            target?.focus();
            target?.scrollIntoView({ block: 'nearest' });
        };
        focus();
        return onSidebarFocusRequest(focus);
    }, []);

    const toggle = (repo: string) =>
        setCollapsed(current => {
            const next = new Set(current);
            if (next.has(repo)) {
                next.delete(repo);
            } else {
                next.add(repo);
            }
            try {
                localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify([...next]));
            } catch {
                // The state stays for this session only.
            }
            return next;
        });

    return (
        <aside className="sidebar" ref={asideRef} aria-label="Sidebar" onKeyDown={moveSidebarFocus} data-tour="sidebar">
            <div className="sidebar-titlebar" />
            <div className="brand">
                <Logo size={26} />
                <span className="brand-name">ShipWarden</span>
            </div>

            <button data-sidebar-item className={`nav-row${props.dashboardActive ? ' selected' : ''}`} onClick={props.onOpenDashboard}>
                <LayoutDashboard size={15} strokeWidth={1.6} />
                <span className="nav-row-label">Dashboard</span>
                {props.dashboardCount > 0 && <Count value={props.dashboardCount} tone="accent" label={`Items that need you: ${props.dashboardCount}`} />}
            </button>
            <button data-sidebar-item data-tour="agents" className={`nav-row${props.agentsActive ? ' selected' : ''}`} onClick={props.onOpenAgents}>
                <Bot size={15} strokeWidth={1.6} />
                <span className="nav-row-label">Agents</span>
                {agentsState && <span className={`status-dot ${agentsState}`} title={AGENT_STATE_LABELS[agentsState]} />}
                {runningAgents > 0 && <Count value={runningAgents} label={`Running agents: ${runningAgents}`} />}
            </button>
            {props.repos.length > 0 && (
                <button data-sidebar-item data-tour="tasks" className={`nav-row${props.tasksActive ? ' selected' : ''}`} onClick={props.onOpenTasks}>
                    <ListTodo size={15} strokeWidth={1.6} />
                    <span className="nav-row-label">Tasks</span>
                </button>
            )}

            <button data-sidebar-item data-tour="review" className={`nav-row${props.reviewActive ? ' selected' : ''}`} onClick={props.onOpenReview}>
                <GitPullRequest size={15} strokeWidth={1.6} />
                <span className="nav-row-label">Review</span>
                {reviews.length > 0 && <span className="status-dot working" title={`Agent reviews running: ${reviews.length}`} />}
                {props.reviewCount > 0 && <Count value={props.reviewCount} tone="accent" label={`${props.reviewCount} pull requests wait for your review`} />}
            </button>
            <button data-sidebar-item className={`nav-row${props.pipelinesActive ? ' selected' : ''}`} onClick={props.onOpenPipelines}>
                <Workflow size={15} strokeWidth={1.6} />
                <span className="nav-row-label">Pipelines</span>
            </button>
            <button data-sidebar-item className={`nav-row${props.notesActive ? ' selected' : ''}`} onClick={props.onOpenNotes}>
                <NotebookPen size={15} strokeWidth={1.6} />
                <span className="nav-row-label">Scratch Pad</span>
            </button>
            <button data-sidebar-item className={`nav-row${props.automationsActive ? ' selected' : ''}`} onClick={props.onOpenAutomations}>
                <Zap size={15} strokeWidth={1.6} />
                <span className="nav-row-label">Automations</span>
                {props.automationsCount > 0 && (
                    <Count value={props.automationsCount} label={`${props.automationsCount} automation runs wait for your approval`} />
                )}
            </button>
            <button data-sidebar-item className={`nav-row${props.plansActive ? ' selected' : ''}`} onClick={props.onOpenPlans}>
                <ClipboardList size={15} strokeWidth={1.6} />
                <span className="nav-row-label">Plans</span>
                {props.plansCount > 0 && <Count value={props.plansCount} label={`${props.plansCount} plan steps wait for you`} />}
            </button>
            <button data-sidebar-item className={`nav-row${props.queueActive ? ' selected' : ''}`} onClick={props.onOpenQueue}>
                <ListOrdered size={15} strokeWidth={1.6} />
                <span className="nav-row-label">Queue</span>
                {props.queueRunning > 0 && <Count value={props.queueRunning} label={`Queue agents running: ${props.queueRunning}`} />}
            </button>
            <button data-sidebar-item className={`nav-row${props.statsActive ? ' selected' : ''}`} onClick={props.onOpenStats}>
                <BarChart3 size={15} strokeWidth={1.6} />
                <span className="nav-row-label">Stats</span>
            </button>
            <button data-sidebar-item className={`nav-row${props.terminalActive ? ' selected' : ''}`} onClick={props.onOpenTerminal}>
                <SquareTerminal size={15} strokeWidth={1.6} />
                <span className="nav-row-label">Terminal</span>
            </button>

            {/* Only the repositories change with the project, so the project switcher is their header. */}
            <div className="project-header">
                <ProjectSwitcher {...props} />
                <IconButton
                    size="sm"
                    icon={<FolderDown size={14} strokeWidth={1.6} />}
                    label="Clone a repository into this project"
                    onClick={props.onCloneRepo}
                />
                <IconButton
                    size="sm"
                    icon={<FolderPlus size={14} strokeWidth={1.6} />}
                    label="Add a repository or a folder to this project"
                    onClick={props.onAddRepo}
                />
                {hasHosts && (
                    <IconButton
                        size="sm"
                        icon={<Server size={14} strokeWidth={1.6} />}
                        label="Add a folder on an SSH host to this project"
                        onClick={props.onAddRemoteRepo}
                    />
                )}
            </div>

            {props.repos.length > 0 && (
                <SearchInput
                    size="sm"
                    className="sidebar-search"
                    value={query}
                    placeholder="Search repositories and worktrees"
                    onChange={setQuery}
                    onKeyDown={event => {
                        if (event.key === 'Escape') {
                            setQuery('');
                            event.currentTarget.blur();
                        }
                    }}
                />
            )}

            <ul className="repo-list">
                {groups.map(({ repo, worktrees, hidden, total }) => (
                    <RepoGroup
                        key={repo}
                        repo={repo}
                        // A search shows the matches, also in a collapsed repository.
                        collapsed={!search && collapsed.has(repo)}
                        onToggle={() => toggle(repo)}
                        parent={props}
                        worktrees={worktrees}
                        hidden={hidden}
                        now={now}
                        total={total}
                        dragProps={reorder.itemProps(repo)}
                        dropClass={reorder.dropClass(repo)}
                        moveByKey={event => reorder.moveByKey(event, repo)}
                        reorderHint={reorder.hint}
                        ports={ports}
                        reviews={reviews}
                    />
                ))}
                {search && groups.length === 0 && <li className="repo-empty repo-no-match">No repositories or worktrees match “{query.trim()}”.</li>}
                {props.projects && props.repos.length === 0 && (
                    <li className="repo-empty">
                        <Button onClick={props.onAddRepo}>Add a repository</Button>
                        <Button onClick={props.onCloneRepo}>Clone a repository</Button>
                    </li>
                )}
            </ul>

            <div className="sidebar-footer">
                <button
                    data-sidebar-item
                    className={`nav-row${props.settingsActive ? ' selected' : ''}`}
                    title={keyText('Settings (⌘,)')}
                    onClick={props.onOpenSettings}
                >
                    <Settings size={15} strokeWidth={1.6} />
                    <span>Settings</span>
                </button>
            </div>
        </aside>
    );
}
