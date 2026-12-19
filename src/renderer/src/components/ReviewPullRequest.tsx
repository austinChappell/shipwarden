import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
    ArrowLeft,
    Bot,
    Check,
    ClipboardList,
    ExternalLink,
    FolderGit2,
    FolderInput,
    GitBranch,
    Layers,
    Link,
    ListChecks,
    LoaderCircle,
    Users,
    X
} from 'lucide-react';
import { pluralize } from '@shared/format';
import type { BranchStatus, CheckRun, DiffSide, PullRequest, PullRequestCommit, PullRequestFile, RepoRef } from '@shared/github';
import type { ProjectsState, PullRepoTarget } from '@shared/projects';
import { useBranchWorktree, useRepoClone } from '../github/pr-worktree';
import { agentReviewAuthor, hasAgentReview, reviewStore, useReviewState, type AgentReviewOptions } from '../github/review-store';
import { approveWhenClean, cancelApproveWhenClean } from '../github/auto-approve';
import { useDefaultReviewStrictness } from '../github/review-strictness';
import { rebasePrompt } from '../github/agent-prompts';
import { confirmDialog } from './ConfirmDialog';
import { errorText, timeAgo } from '../util';
import { ChecksPanel } from './ChecksPanel';
import { checksByRun, CommitGraphs, useGraphShown } from './WorkflowGraph';
import { checksQuery } from '../github/ci-queries';
import { CommitView } from './CommitView';
import { LogView } from './LogView';
import { PullRequestFilesStream } from './PullRequestFilesStream';
import { BaseBranch, BranchName, ConflictBadge, PullRequestCommitList, PullRequestFileList, PullRequestPanel, StateBadge } from './PullRequestPanel';
import { PullRequestSummary } from './PullRequestSummary';
import { PullRequestStack } from './PullRequestStack';
import { PullRequestMergeQueue } from './PullRequestMergeQueue';
import { PullRequestTitle } from './PullRequestTitle';
import { changePullRequest } from '../github/pull-request-mutations';
import { useCheckCounts, type CheckCounts } from '../github/use-check-counts';
import { ResizeHandle, usePanelWidth } from './ResizeHandle';
import { openLink } from '../links';
import { AGENT_REVIEW_TITLE, CHOOSE_REVIEWERS_LABEL, CHOOSE_REVIEWERS_TITLE, CLEAR_AGENT_REVIEW_TITLE } from './PullRequestReviewCard';
import { AgentReviewDialog } from './AgentReviewDialog';
import { strictnessTitle } from './review-strictness-menu';
import { Button, ButtonGroup, Count, IconButton, RefreshButton, SplitButton, type SplitMenuItem } from './ui';
import { EmptyState } from './EmptyState';
import { keyLabel, pullRequestKeyAction } from '@shared/shortcuts';
import { copyPageLink, usePageLink } from '../app/page-link';
import { HelmLoader } from './HelmLoader';
import { FileExplorer } from './FileExplorer';
import { ErrorBanner } from './ErrorBanner';
import { CheckoutMessage, ReviewCodeView, type CodeLocation } from './ReviewCodeView';
import { reviewCheckouts, useReviewCheckout } from '../github/review-checkout-store';
import { lspBridge } from '../lsp/bridge';
import { documents } from '../editor/documents';
import { moveTabFocus } from '../tablist';
import { PullRepoDialog } from './PullRepoDialog';
import { AddToGroupDialog } from './AddToGroupDialog';
import { AddToPlanDialog } from './AddToPlanDialog';
import { LinkTask } from './tasks/LinkTask';
import { RelatedLinks } from './RelatedLinks';
import { AutomationButtons } from '../automations/AutomationButtons';
import { useTaskLinks } from '../app/task-links';
import { isFindShortcut, openLogFind } from './log-find';
import { findRequest as makeFindRequest, type FindRequest } from './selected-text';
import { currentKeymap, useKeymap } from '../keyboard/keymap';
import { useCondensedHeader } from './condensed-header';

export type ReviewTab = 'overview' | 'commits' | 'checks' | 'files';

/** The time between two loads of the checks while a check waits or runs. The Checks panel uses the same time. */
const CHECKS_POLL_MS = 10_000;

const TAB_KEY = 'shipwarden.reviewTab';
const FILE_LIST_KEY = 'shipwarden.reviewFileList';
const FILE_SIDE_KEY = 'shipwarden.reviewFileSide';

/** The list beside the changed files: only the changed files, or all files of the pull request. */
type FileSide = 'changed' | 'all';

/** The code pane: the location that shows, and the locations that "Back" goes to. */
interface CodeHistory {
    current: CodeLocation;
    back: CodeLocation[];
}

/** An action of the header of a pull request: the main button or an item of its menu. */
type HeaderAction = Exclude<SplitMenuItem, 'separator'>;

/** The handlers of ⌘O and ⇧⌘O. Undefined when the action is not available. */
interface HeaderKeys {
    openWorktree?(): void;
    openOnHost?(): void;
}

/** Renders the component again each 30 seconds, so a relative time such as "synced 2m ago" stays correct. */
function useTick(): void {
    const [, setTick] = useState(0);
    useEffect(() => {
        const timer = setInterval(() => setTick(value => value + 1), 30_000);
        return () => clearInterval(timer);
    }, []);
}

function readFileSide(): FileSide {
    try {
        return localStorage.getItem(FILE_SIDE_KEY) === 'all' ? 'all' : 'changed';
    } catch {
        return 'changed';
    }
}

interface Props {
    repo: RepoRef;
    /** The branch status from the pull request. Undefined while it loads. */
    status: BranchStatus | undefined;
    pr: PullRequest | undefined;
    loading: boolean;
    /** The time of the last load of the pull request, in milliseconds. 0 or undefined when it did not load. */
    syncedAt?: number;
    error?: string;
    onRefresh(): Promise<void>;
    /** Shows the list of pull requests again. */
    onBack(): void;
    /** The tab of the history entry. Undefined shows the tab that the user selected last. */
    tab?: ReviewTab;
    /** Tells the history entry that a different tab shows. */
    onSelectTab?(tab: ReviewTab): void;
    /** A file of the diff to open, for example from a comment on the page of a PR group. */
    openAt?: DiffLocation;
    /**
     * Opens the worktree of the head branch of the pull request. When no worktree has the branch, it opens the New worktree
     * dialog on the branch. Without it, the button and the link do not show.
     */
    onNewWorktree?(pr: PullRequest): void;
    /**
     * Sends a prompt to the agent of the worktree of the head branch. Without it, or when no project has the repository,
     * the threads and the conflicts banner have no "Send to agent" button.
     */
    onSendToAgent?(pr: PullRequest, prompt: string): void;
    /** Sends the log of a check to the agent of the worktree of the head branch. Without it, the Checks tab has no button. */
    onSendLogToAgent?(pr: PullRequest, check: CheckRun): void;
    /** Sends the failed checks to the agent of the worktree of the head branch. Without it, the CI banner has no button. */
    onSendChecksToAgent?(pr: PullRequest, checks: CheckRun[]): void;
    /** The projects. Undefined while they load. */
    projects?: ProjectsState;
    /** Adds the repository to a project. Without it, the "Pull into project" button does not show. */
    onPullRepo?(target: PullRepoTarget): Promise<boolean>;
    /** Opens the page of a PR group. Without it, the "Add to a PR group" item does not show. */
    onOpenGroup?(id: string): void;
    /** Opens the page of a plan. Without it, the "Add to a plan" item does not show. */
    onOpenPlan?(id: string): void;
}

/** A place in the diff of a pull request. */
export interface DiffLocation {
    path: string;
    line?: number;
    side?: DiffSide;
    /** A different value opens the same place again. */
    at?: string;
}

/** True when the text is the name of a tab of a pull request. */
export function isReviewTab(value: string | undefined): value is ReviewTab {
    return value === 'overview' || value === 'commits' || value === 'checks' || value === 'files';
}

function readTab(): ReviewTab {
    try {
        const value = localStorage.getItem(TAB_KEY) ?? undefined;
        return isReviewTab(value) ? value : 'overview';
    } catch {
        return 'overview';
    }
}

/** True when the file list of the Files changed tab shows. It shows when no choice is saved. */
function readFileListOpen(): boolean {
    try {
        return localStorage.getItem(FILE_LIST_KEY) !== 'hidden';
    } catch {
        return true;
    }
}

function Tab({ id, current, label, count, onSelect }: { id: ReviewTab; current: ReviewTab; label: string; count?: ReactNode; onSelect(id: ReviewTab): void }) {
    // ← and → move the focus to the previous or the next tab. That tab then shows.
    return (
        <button
            role="tab"
            aria-selected={id === current}
            tabIndex={id === current ? 0 : -1}
            className={`pr-tab${id === current ? ' selected' : ''}`}
            onClick={() => onSelect(id)}
            onKeyDown={event => moveTabFocus(event)?.click()}
        >
            <span>{label}</span>
            {count}
        </button>
    );
}

/** The count of the Checks tab: a neutral count badge. An icon after it shows a failed result or a passed result. */
function CheckTabCount({ total, counts }: { total: number; counts: CheckCounts | undefined }) {
    if (!counts || counts.total === 0) return <Count value={total} />;
    if (counts.failed > 0)
        return (
            <span className="pr-check-count failure" title={`${counts.failed} failed`}>
                <Count value={counts.total} />
                <X size={12} strokeWidth={2.4} aria-hidden="true" />
            </span>
        );
    if (counts.running > 0) return <Count value={counts.total} label={`${counts.running} running`} />;
    return (
        <span className="pr-check-count success" title="All checks passed">
            <Count value={counts.total} />
            <Check size={12} strokeWidth={2.4} aria-hidden="true" />
        </span>
    );
}

/**
 * A pull request in the Review view, with the tabs of GitHub: Overview, Commits, Checks and Files changed.
 * The tab stays the same when the user opens a different pull request.
 */
export function ReviewPullRequest({
    repo,
    status,
    pr,
    loading,
    syncedAt,
    error,
    onRefresh,
    onBack,
    tab: routeTab,
    onSelectTab,
    openAt,
    onNewWorktree,
    onSendToAgent,
    onSendLogToAgent,
    onSendChecksToAgent,
    projects,
    onPullRepo,
    onOpenGroup,
    onOpenPlan
}: Props) {
    const [storedTab, setTab] = useState<ReviewTab>(readTab);
    const tab = routeTab ?? storedTab;
    const onSelectTabRef = useRef(onSelectTab);
    onSelectTabRef.current = onSelectTab;
    // The render writes the newest handlers. The key listener attaches one time.
    const headerKeys = useRef<HeaderKeys>({});
    useTick();
    // The header becomes one line while the user scrolls the content of a tab.
    const header = useCondensedHeader(`${tab}:${repo.owner}/${repo.name}#${pr?.number ?? ''}`);
    // The tab of the history entry stays when the user opens a different pull request without a tab.
    useEffect(() => {
        if (routeTab) setTab(routeTab);
    }, [routeTab]);
    // The commit that the Commits tab shows. Undefined shows the commit list.
    const [commitSha, setCommitSha] = useState<string>();
    const openCommit = (commit: PullRequestCommit) => {
        setCommitSha(commit.oid);
        selectTab('commits');
    };
    const clone = useRepoClone(repo, projects);
    const inProject = clone === undefined ? undefined : clone !== null;
    const branchWorktree = useBranchWorktree(clone, pr?.headRefName);
    const taskLinks = useTaskLinks();
    const [automationError, setAutomationError] = useState<string>();
    const [linkError, setLinkError] = useState<string>();
    const [pullOpen, setPullOpen] = useState(false);
    const [groupOpen, setGroupOpen] = useState(false);
    const [reviewersOpen, setReviewersOpen] = useState(false);
    const [planOpen, setPlanOpen] = useState(false);
    const [file, setFile] = useState<{ file: PullRequestFile; line?: number; side?: DiffSide; nonce: number }>();
    const [check, setCheck] = useState<CheckRun>();
    const [fileError, setFileError] = useState<string>();
    const [titleError, setTitleError] = useState<string>();
    const [findRequest, setFindRequest] = useState<FindRequest>();
    const review = useReviewState(repo, pr?.number);
    const checkCounts = useCheckCounts(repo, status?.sha);
    // The checks for the job graphs. The Checks panel and the check counts use the same cached query.
    const checks = useQuery(checksQuery(repo, status?.sha, CHECKS_POLL_MS)).data;
    const graphShown = useGraphShown();
    const showGraphs = graphShown && !!status && !status.host && checksByRun(checks).size > 0;
    const sideWidth = usePanelWidth('shipwarden.width.reviewSide', 320, 220, 560);
    const [fileListOpen, setFileListOpen] = useState(readFileListOpen);
    const [fileSide, setFileSide] = useState<FileSide>(readFileSide);
    const [code, setCode] = useState<CodeHistory>();
    /** The cursor in the code pane. "Back" goes to this position, not to the start of the file. */
    const cursorRef = useRef<{ path: string; line: number; column: number } | undefined>(undefined);
    const codeWidth = usePanelWidth('shipwarden.width.reviewCode', 560, 320, 1400);
    const checkout = useReviewCheckout(repo, pr?.number);
    const checkoutRoot = checkout.status === 'ready' ? checkout.root : undefined;

    /** Shows a location in the code pane. The location before it goes to the "Back" list. */
    const openCode = (location: Omit<CodeLocation, 'nonce'>) => {
        const next = { ...location, nonce: Date.now() };
        setCode(history => {
            if (!history) return { current: next, back: [] };
            const cursor = cursorRef.current;
            const previous =
                cursor && cursor.path === history.current.path
                    ? { path: cursor.path, line: cursor.line, column: cursor.column, nonce: 0 }
                    : { ...history.current, action: undefined };
            return { current: next, back: [...history.back, previous].slice(-50) };
        });
    };
    const openCodeRef = useRef(openCode);
    openCodeRef.current = openCode;

    const goBack = () =>
        setCode(history => {
            if (!history?.back.length) return history;
            const previous = history.back[history.back.length - 1];
            return { current: { ...previous, nonce: Date.now() }, back: history.back.slice(0, -1) };
        });

    /** Gets the local copy of the pull request. The state of the copy shows in the code pane and the file side. */
    const ensureCheckout = () => {
        if (pr) void reviewCheckouts.ensure(repo, pr);
    };

    const changeFileSide = (value: FileSide) => {
        setFileSide(value);
        if (value === 'all') ensureCheckout();
        try {
            localStorage.setItem(FILE_SIDE_KEY, value);
        } catch {
            // The choice stays for this session only.
        }
    };

    const toggleFileList = () => {
        const value = !fileListOpen;
        setFileListOpen(value);
        try {
            localStorage.setItem(FILE_LIST_KEY, value ? 'shown' : 'hidden');
        } catch {
            // The choice stays for this session only.
        }
    };

    const selectTab = (value: ReviewTab) => {
        // A click on the Commits tab while it shows a commit goes back to the commit list.
        if (value === 'commits' && tab === 'commits') setCommitSha(undefined);
        setTab(value);
        onSelectTabRef.current?.(value);
        // The Files changed tab opens the search bar again only after a new ⌘F.
        if (value !== 'files') setFindRequest(undefined);
        try {
            localStorage.setItem(TAB_KEY, value);
        } catch {
            // The tab stays for this session only.
        }
    };

    // ⌘F searches the changed files when no CI log owns ⌘F. The capture phase gets the key before a comment box can stop it.
    // The selected text of the page goes into the search field.
    const keymap = useKeymap();
    // The listener also runs ⌘O and ⇧⌘O of the header (or the keys of the user).
    // biome-ignore lint/correctness/useExhaustiveDependencies: The listener attaches one time. selectTab uses only state setters and a ref, so the first copy is correct.
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (isFindShortcut(event) && !openLogFind(event)) {
                event.preventDefault();
                // Read the selection before the search field gets the focus.
                setFindRequest(makeFindRequest());
                selectTab('files');
                return;
            }
            // ⌘O opens the worktree of the head branch. ⇧⌘O opens the pull request on GitHub.
            const action = pullRequestKeyAction(event, currentKeymap());
            const run = action && headerKeys.current[action];
            if (run) {
                event.preventDefault();
                run();
            }
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
    }, []);

    // A different pull request starts with no file and no log.
    // biome-ignore lint/correctness/useExhaustiveDependencies: The effect clears the state when the repository or the pull request changes.
    useEffect(() => {
        setFile(undefined);
        setCheck(undefined);
        setFileError(undefined);
        setTitleError(undefined);
        setCode(undefined);
        cursorRef.current = undefined;
    }, [repo.owner, repo.name, pr?.number]);

    // The list of all files needs the copy. A new head commit updates the copy.
    // biome-ignore lint/correctness/useExhaustiveDependencies: The copy state is not a dependency. Else a copy that the user refused starts again at once.
    useEffect(() => {
        if (tab === 'files' && fileSide === 'all' && checkout.status !== 'working') ensureCheckout();
    }, [tab, fileSide, repo.owner, repo.name, pr?.number, pr?.headRefOid]);

    // The language servers get the copy as a root. "Go to definition" into another file opens it in the code pane.
    useEffect(() => {
        if (!checkoutRoot) return;
        const removeRoot = lspBridge.addRoot(checkoutRoot, (_root, path, line, column) => openCodeRef.current({ path, line, column }));
        return () => {
            removeRoot();
            // The editor of the code pane releases its model first. Its cleanup runs in the same commit.
            setTimeout(() => documents.closeRoot(checkoutRoot));
            void window.shipwarden.review.release(checkoutRoot).catch(() => undefined);
        };
    }, [checkoutRoot]);

    const prNumber = pr?.number;
    useEffect(() => {
        if (prNumber !== undefined) {
            reviewStore.loadFiles(repo, prNumber, false, pr?.headRefOid).catch(err => setFileError(errorText(err)));
        }
    }, [repo, prNumber, pr?.headRefOid]);

    const files = review.files;
    // A link to a place in the diff opens the file one time. A change of the tab later does not open it again.
    const openedAt = useRef<string>(undefined);
    // biome-ignore lint/correctness/useExhaustiveDependencies: The parts of the place are the dependencies. A new object with the same place does not open the file again.
    useEffect(() => {
        if (!openAt || !files || prNumber === undefined) return;
        const id = `${prNumber}:${openAt.path}:${openAt.line ?? ''}:${openAt.side ?? ''}:${openAt.at ?? ''}`;
        if (openedAt.current === id) return;
        const target = files.find(item => item.path === openAt.path);
        if (!target) return;
        openedAt.current = id;
        setFile({ file: target, line: openAt.line, side: openAt.side, nonce: Date.now() });
    }, [openAt?.path, openAt?.line, openAt?.side, openAt?.at, files, prNumber]);
    const agentReview = review.agentReview;
    const defaultStrictness = useDefaultReviewStrictness([repo]);
    // ⇧⌘C copies the link of the pull request.
    usePageLink(pr?.url, 'PR');

    const back = (
        <Button
            variant="ghost"
            size="sm"
            className="review-back"
            icon={<ArrowLeft size={14} strokeWidth={1.6} />}
            title="Show all pull requests"
            onClick={onBack}
        >
            {repo.owner}/{repo.name}
        </Button>
    );

    if (!pr) {
        return (
            <div className={`review-pr${tab === 'overview' ? ' overview' : ''}`} ref={header.rootRef}>
                <header className="review-pr-header">{back}</header>
                {!error && loading ? <HelmLoader label="Loading the pull request" /> : <div className="review-placeholder panel-message">{error ?? ''}</div>}
            </div>
        );
    }

    const openFile = (target: PullRequestFile, line?: number, side?: DiffSide) => {
        setFile({ file: target, line, side, nonce: Date.now() });
        selectTab('files');
    };
    const current = file && files?.find(item => item.path === file.file.path);
    // A commit that is not in the pull request now (for example after a force push) shows the commit list.
    const selectedCommit = commitSha ? pr.commits.find(commit => commit.oid === commitSha) : undefined;
    // The agent works in a worktree of the head branch. That needs a clone of the repository in a project.
    const sendToAgent = inProject && onSendToAgent ? (prompt: string) => onSendToAgent(pr, prompt) : undefined;
    const sendLogToAgent = inProject && onSendLogToAgent ? (target: CheckRun) => onSendLogToAgent(pr, target) : undefined;
    const style = { '--review-side-width': `${sideWidth.width}px` } as CSSProperties;
    const sideMax = () => (document.querySelector<HTMLElement>('.pr-tab-body')?.offsetWidth ?? Infinity) - 320;
    /** The code pane leaves space for the file list and for a narrow diff. */
    const codeMax = () => (document.querySelector<HTMLElement>('.pr-tab-body')?.offsetWidth ?? Infinity) - (fileListOpen ? sideWidth.width : 0) - 320;

    const openOnHost = () => openLink(pr.url);
    const runAgentReview = (options?: AgentReviewOptions) => void reviewStore.runAgentReview(repo, pr, options);
    const clearAgentReview = agentReview?.status !== 'running' && hasAgentReview(review) ? () => reviewStore.clearAgentReview(repo, pr.number) : undefined;
    /** Sets the approval for the end of the running agent review, after the user confirms it. */
    const confirmApproveWhenClean = async () => {
        const confirmed = await confirmDialog({
            title: `Approve pull request #${pr.number} if the agent review has no comments?`,
            message:
                'Your summary and your pending comments go out with the approval. The summary of the agent does not. ShipWarden does not approve if the agent review has a comment or fails, or if the pull request gets a new commit.',
            confirmLabel: 'Approve if no comments'
        });
        if (!confirmed) return;
        try {
            approveWhenClean(repo, pr);
        } catch (err) {
            // The agent review can finish while the dialog is open.
            reviewStore.setAutoApprove(repo, pr.number, { status: 'held', reason: errorText(err) });
        }
    };
    /** Opens the worktree of the head branch, or makes one. A branch in a fork cannot get a worktree. */
    const worktreeAction: HeaderAction | undefined = onNewWorktree && {
        label: branchWorktree ? 'Open worktree' : 'New worktree',
        icon: <FolderGit2 size={14} strokeWidth={1.6} />,
        shortcut: keyLabel(keymap, 'openWorktree'),
        title: branchWorktree
            ? `Open the worktree ${branchWorktree.path}`
            : pr.isCrossRepository
              ? `The branch ${pr.headRefName} is in a fork. ShipWarden can make a worktree only from a branch of origin.`
              : `Make a worktree from the branch ${pr.headRefName}`,
        disabled: !branchWorktree && pr.isCrossRepository,
        onSelect: () => onNewWorktree(pr)
    };
    /**
     * An agent rebases the head branch onto the base branch in the worktree of the head branch, and pushes the result.
     * The agent needs a clone in a project. A branch in a fork cannot get a worktree.
     */
    const rebaseAction: HeaderAction | undefined =
        sendToAgent && pr.state === 'OPEN'
            ? {
                  label: 'Rebase with agent',
                  icon: <GitBranch size={14} strokeWidth={1.6} />,
                  title: pr.isCrossRepository
                      ? `The branch ${pr.headRefName} is in a fork. ShipWarden can make a worktree only from a branch of origin.`
                      : `An agent rebases ${pr.headRefName} onto ${pr.baseRefName} and pushes the result`,
                  disabled: pr.isCrossRepository,
                  onSelect: () =>
                      void confirmDialog({
                          title: `Rebase pull request #${pr.number} onto ${pr.baseRefName}?`,
                          message: `An agent rebases ${pr.headRefName} onto ${pr.baseRefName}, resolves the conflicts, and runs the tests. Then it force-pushes ${pr.headRefName}. The agent does not push if the rebase or the tests fail.`,
                          confirmLabel: 'Rebase'
                      }).then(confirmed => {
                          if (confirmed) sendToAgent(rebasePrompt(pr));
                      })
              }
            : undefined;
    const pullAction: HeaderAction | undefined =
        onPullRepo && inProject === false
            ? {
                  label: 'Pull into project',
                  icon: <FolderInput size={14} strokeWidth={1.6} />,
                  title: `No project has a clone of ${repo.owner}/${repo.name}. Clone it and add it to a project.`,
                  onSelect: () => setPullOpen(true)
              }
            : undefined;
    const hostAction: HeaderAction = {
        label: 'Open on GitHub',
        icon: <ExternalLink size={14} strokeWidth={1.6} />,
        shortcut: keyLabel(keymap, 'openOnHost'),
        onSelect: openOnHost
    };
    // Without a clone, the main button adds the repository to a project. Else it opens the worktree.
    const mainAction = pullAction ?? (worktreeAction && !worktreeAction.disabled ? worktreeAction : hostAction);
    const menuItems: SplitMenuItem[] = [
        ...(pullAction ? [pullAction] : []),
        ...(worktreeAction ? [worktreeAction] : []),
        hostAction,
        'separator',
        {
            label: 'Copy PR link',
            icon: <Link size={14} strokeWidth={1.6} />,
            shortcut: keyLabel(keymap, 'copyFilePath'),
            onSelect: () => void copyPageLink({ url: pr.url, kind: 'PR' }).catch(() => undefined)
        },
        ...(onOpenGroup
            ? [
                  {
                      label: 'Add to a PR group…',
                      icon: <Layers size={14} strokeWidth={1.6} />,
                      title: 'An agent reviews the pull requests of a group together, also across repositories.',
                      onSelect: () => setGroupOpen(true)
                  }
              ]
            : []),
        ...(onOpenPlan && projects
            ? [
                  {
                      label: 'Add to a plan…',
                      icon: <ClipboardList size={14} strokeWidth={1.6} />,
                      title: 'The pull request becomes a done step at the end of a plan that ran.',
                      onSelect: () => setPlanOpen(true)
                  }
              ]
            : []),
        ...(pr.state === 'OPEN'
            ? [
                  'separator' as const,
                  {
                      label: agentReview?.status === 'running' ? 'Agent review in progress' : 'Run agent review',
                      icon: <Bot size={14} strokeWidth={1.6} />,
                      title: strictnessTitle(AGENT_REVIEW_TITLE, defaultStrictness),
                      disabled: agentReview?.status === 'running',
                      onSelect: () => runAgentReview()
                  },
                  {
                      label: CHOOSE_REVIEWERS_LABEL,
                      icon: <Users size={14} strokeWidth={1.6} />,
                      title: CHOOSE_REVIEWERS_TITLE,
                      disabled: agentReview?.status === 'running',
                      onSelect: () => setReviewersOpen(true)
                  },
                  ...(rebaseAction ? [rebaseAction] : [])
              ]
            : [])
    ];
    headerKeys.current = { openWorktree: worktreeAction?.disabled ? undefined : worktreeAction?.onSelect, openOnHost };

    return (
        <div className={`review-pr${tab === 'overview' ? ' overview' : ''}${header.condensed ? ' condensed' : ''}`} ref={header.rootRef}>
            <header className="review-pr-header" ref={header.headerRef}>
                <div className="review-pr-top">
                    <div className="review-pr-heading">
                        {back}
                        <h2 className="review-pr-title">
                            {/* The compact header shows the title on one line. The user edits the title in the full header. */}
                            {header.condensed ? (
                                <span className="review-pr-title-text" title={pr.title}>
                                    {pr.title}
                                </span>
                            ) : (
                                <PullRequestTitle
                                    pr={pr}
                                    className="review-pr-title-text"
                                    onSave={title =>
                                        changePullRequest(repo, pr, { kind: 'details', title })
                                            .then(() => setTitleError(undefined))
                                            .catch(error => setTitleError(errorText(error)))
                                    }
                                />
                            )}{' '}
                            <span className="review-pr-number">#{pr.number}</span>
                            <IconButton
                                size="sm"
                                className="review-pr-host-link"
                                icon={<ExternalLink size={14} strokeWidth={1.6} />}
                                label={`Open on GitHub${keyLabel(keymap, 'openOnHost') ? ` (${keyLabel(keymap, 'openOnHost')})` : ''}`}
                                onClick={event => openLink(pr.url, event)}
                            />
                        </h2>
                        {titleError && <ErrorBanner onClose={() => setTitleError(undefined)}>{titleError}</ErrorBanner>}
                        {automationError && <ErrorBanner onClose={() => setAutomationError(undefined)}>{automationError}</ErrorBanner>}
                        {linkError && <ErrorBanner onClose={() => setLinkError(undefined)}>{linkError}</ErrorBanner>}
                    </div>
                    <div className="review-pr-actions">
                        <SplitButton
                            label={mainAction.label}
                            icon={mainAction.icon}
                            title={mainAction.title}
                            onClick={mainAction.onSelect}
                            items={menuItems}
                            menuTitle="More actions for this pull request"
                            size="lg"
                        />
                        <LinkTask
                            pullRequest={{ repo, number: pr.number, url: pr.url, title: pr.title, headRefName: pr.headRefName }}
                            localRepo={clone ?? undefined}
                            size="lg"
                            onError={setLinkError}
                        />
                        <RelatedLinks
                            anchor={{ worktreePath: branchWorktree?.path, pullRequest: { repo, number: pr.number } }}
                            show={['task', 'plan', 'group']}
                            size="lg"
                        />
                        {/* A pull request automation runs in the worktree of the head branch. Without that worktree, no button shows. */}
                        {clone && branchWorktree && (
                            <AutomationButtons
                                variant="menu"
                                size="lg"
                                target={{ entity: 'pullRequest', repoPath: clone, worktree: branchWorktree, pr, link: taskLinks[branchWorktree.path] }}
                                onError={setAutomationError}
                            />
                        )}
                        <RefreshButton size="lg" refreshing={loading} disabled={loading} onRefresh={onRefresh} />
                    </div>
                </div>
                {/* The compact header hides these parts. inert keeps the focus out of them while they are hidden. */}
                <div className="review-pr-more" inert={header.condensed}>
                    <div className="review-pr-more-inner">
                        <div className="review-pr-meta">
                            <StateBadge pr={pr} />
                            <ConflictBadge pr={pr} />
                            <span className="review-pr-summary">
                                <strong>{pr.author?.login ?? 'unknown'}</strong>{' '}
                                {pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'wanted to merge' : 'wants to merge'}{' '}
                                {pluralize(pr.commitCount, 'commit')} into <BaseBranch target={repo} pr={pr} /> from <BranchName name={pr.headRefName} />
                                <span className="dot-separator">·</span>
                                opened {timeAgo(pr.createdAt)}
                                {syncedAt ? (
                                    <>
                                        <span className="dot-separator">·</span>
                                        synced {timeAgo(new Date(syncedAt).toISOString())}
                                    </>
                                ) : null}
                            </span>
                        </div>
                        {agentReview?.status === 'running' && tab !== 'overview' && (
                            <div className="agent-review-status running" role="status">
                                <LoaderCircle size={13} className="spin" />
                                <span>
                                    Agent review in progress{agentReview.progress ? `: ${agentReview.progress}` : ''}
                                    {review.autoApprove?.status === 'waiting' ? '. ShipWarden approves if it has no comments.' : ''}
                                </span>
                                <Button variant="link" onClick={() => reviewStore.cancelAgentReview(repo, pr.number)}>
                                    Cancel
                                </Button>
                            </div>
                        )}
                        {agentReview && agentReview.status !== 'running' && (
                            <div className={`agent-review-status ${agentReview.status}`}>
                                {agentReview.status === 'done' && (
                                    <>
                                        <Bot size={13} strokeWidth={1.6} />
                                        <span>
                                            {review.autoApprove?.status === 'approved' && 'ShipWarden approved the pull request. '}
                                            {review.autoApprove?.status === 'held' && `ShipWarden did not approve. ${review.autoApprove.reason} `}
                                            {agentReviewAuthor(agentReview)} added {pluralize(agentReview.comments, 'pending comment')} and a summary to your
                                            review
                                            {agentReview.notes ? ` (with ${pluralize(agentReview.notes, 'note')} that are not on a changed line)` : ''}. Accept
                                            or remove each comment, then submit the review as yourself.
                                            {agentReview.failed?.length ? ` These runs failed: ${agentReview.failed.join(' ')}` : ''}
                                        </span>
                                        <Button variant="link" onClick={() => selectTab('files')}>
                                            Show comments
                                        </Button>
                                        <Button variant="link" onClick={() => selectTab('overview')}>
                                            Show summary
                                        </Button>
                                        {clearAgentReview && (
                                            <Button variant="link-danger" title={CLEAR_AGENT_REVIEW_TITLE} onClick={clearAgentReview}>
                                                Clear
                                            </Button>
                                        )}
                                    </>
                                )}
                                {agentReview.status === 'error' && <span className="agent-review-error">The agent review failed: {agentReview.error}</span>}
                                <IconButton size="sm" icon={<X size={14} />} label="Close" onClick={() => reviewStore.dismissAgentReview(repo, pr.number)} />
                            </div>
                        )}
                        <PullRequestSummary pr={pr} checks={checkCounts} onSelectTab={selectTab} />
                        <PullRequestStack repo={repo} pr={pr} />
                        <PullRequestMergeQueue repo={repo} pr={pr} />
                    </div>
                </div>
            </header>
            {reviewersOpen && (
                <AgentReviewDialog repos={[repo]} defaultStrictness={defaultStrictness} onRun={runAgentReview} onClose={() => setReviewersOpen(false)} />
            )}
            {groupOpen && onOpenGroup && <AddToGroupDialog repo={repo} pr={pr} onClose={() => setGroupOpen(false)} onOpenGroup={onOpenGroup} />}
            {planOpen && onOpenPlan && projects && (
                <AddToPlanDialog repo={repo} pr={pr} projects={projects} clone={clone} onClose={() => setPlanOpen(false)} onOpenPlan={onOpenPlan} />
            )}
            {pullOpen && onPullRepo && projects && (
                <PullRepoDialog repo={repo} projects={projects.projects} activeId={projects.activeId} onClose={() => setPullOpen(false)} onPull={onPullRepo} />
            )}

            <nav className="pr-tabs" role="tablist">
                <Tab id="overview" current={tab} onSelect={selectTab} label="Overview" />
                <Tab id="commits" current={tab} onSelect={selectTab} label="Commits" count={<Count value={pr.commitCount} />} />
                <Tab id="checks" current={tab} onSelect={selectTab} label="Checks" count={<CheckTabCount total={pr.checkCount} counts={checkCounts} />} />
                <Tab id="files" current={tab} onSelect={selectTab} label="Files changed" count={<Count value={pr.changedFiles} />} />
                <span className="pr-tabs-spacer" />
                {tab !== 'overview' && review.pending.length > 0 && pr.state === 'OPEN' && (
                    <Button variant="primary" className="pr-finish" onClick={() => selectTab('overview')}>
                        Finish review <Count value={review.pending.length} tone="on-primary" />
                    </Button>
                )}
            </nav>

            <div className="pr-tab-body" style={style}>
                {tab === 'overview' && (
                    <div className="pr-overview">
                        <PullRequestPanel
                            variant="overview"
                            target={repo}
                            status={status}
                            loading={loading}
                            error={error}
                            onRefresh={onRefresh}
                            onOpenDiff={(_pr, target, line, side) => openFile(target, line, side)}
                            checks={checkCounts}
                            onSendToAgent={sendToAgent}
                            onOpenCommit={openCommit}
                            onSendChecksToAgent={inProject && onSendChecksToAgent ? checks => onSendChecksToAgent(pr, checks) : undefined}
                            agentReview={{
                                running: agentReview?.status === 'running',
                                progress: agentReview?.status === 'running' ? agentReview.progress : undefined,
                                steps: agentReview?.status === 'running' ? agentReview.steps : undefined,
                                defaultStrictness,
                                run: runAgentReview,
                                choose: () => setReviewersOpen(true),
                                cancel: () => reviewStore.cancelAgentReview(repo, pr.number),
                                clear: clearAgentReview,
                                autoApprove: review.autoApprove,
                                approveWhenClean: () => void confirmApproveWhenClean(),
                                cancelApproveWhenClean: () => cancelApproveWhenClean(repo, pr.number)
                            }}
                        />
                    </div>
                )}

                {tab === 'commits' &&
                    (selectedCommit ? (
                        <CommitView
                            key={selectedCommit.oid}
                            target={repo}
                            pr={pr}
                            commit={selectedCommit}
                            onBack={() => setCommitSha(undefined)}
                            onSelect={commit => setCommitSha(commit.oid)}
                        />
                    ) : (
                        <div className="pr-commits">
                            <PullRequestCommitList pr={pr} onOpen={commit => setCommitSha(commit.oid)} />
                        </div>
                    ))}

                {tab === 'checks' && (
                    <div className="pr-checks">
                        {showGraphs && (
                            <div className="pr-checks-graphs">
                                <CommitGraphs target={repo} checks={checks} selectedId={check?.id} onOpen={setCheck} />
                            </div>
                        )}
                        <div className="pr-checks-body">
                            <div className="pr-side">
                                <ChecksPanel
                                    key={`${repo.owner}/${repo.name}#${pr.number}`}
                                    target={repo}
                                    status={status}
                                    onOpenLog={setCheck}
                                    onSendLogToAgent={sendLogToAgent}
                                    selectedId={check?.id}
                                    graphs="outside"
                                />
                            </div>
                            <ResizeHandle panel={sideWidth} edge="right" label="Resize the check list" maxAvailable={sideMax} />
                            <div className="review-content">
                                {check ? (
                                    <LogView key={check.id} target={repo} check={check} onSendToAgent={sendLogToAgent} />
                                ) : (
                                    <EmptyState icon={ListChecks} title="No check selected">
                                        Pick a check to read its log.
                                    </EmptyState>
                                )}
                            </div>
                        </div>
                    </div>
                )}

                {tab === 'files' && (
                    <>
                        {fileListOpen && (
                            <>
                                <div className={`pr-side ${fileSide === 'all' ? 'pr-all-files' : 'pr-file-side'}`}>
                                    <ButtonGroup size="sm" className="pr-file-side-switch" role="radiogroup" label="Files">
                                        <Button role="radio" aria-checked={fileSide === 'changed'} onClick={() => changeFileSide('changed')}>
                                            Changed
                                        </Button>
                                        <Button role="radio" aria-checked={fileSide === 'all'} onClick={() => changeFileSide('all')}>
                                            All files
                                        </Button>
                                    </ButtonGroup>
                                    {fileError && <div className="form-error">{fileError}</div>}
                                    {fileSide === 'changed' && (
                                        <section className="pr-section">
                                            <PullRequestFileList
                                                target={repo}
                                                pr={pr}
                                                files={files}
                                                selectedPath={current?.path}
                                                onOpen={target => openFile(target)}
                                                onError={setFileError}
                                            />
                                        </section>
                                    )}
                                    {fileSide === 'all' &&
                                        (checkoutRoot ? (
                                            <FileExplorer
                                                key={checkoutRoot}
                                                root={checkoutRoot}
                                                title={`${repo.name} #${pr.number}`}
                                                activePath={code?.current.path}
                                                onOpenFile={(path, line) => openCode({ path, line })}
                                            />
                                        ) : (
                                            <CheckoutMessage checkout={checkout} onRetry={ensureCheckout} />
                                        ))}
                                </div>
                                <ResizeHandle panel={sideWidth} edge="right" label="Resize the file list" maxAvailable={sideMax} />
                            </>
                        )}
                        <div className="review-content">
                            {/* Without the file list, the error shows above the diffs. A click removes it. */}
                            {!fileListOpen && fileError && <ErrorBanner onClose={() => setFileError(undefined)}>{fileError}</ErrorBanner>}
                            <div className="review-stream">
                                <PullRequestFilesStream
                                    key={`${repo.owner}/${repo.name}#${pr.number}`}
                                    target={repo}
                                    pr={pr}
                                    files={files}
                                    scrollTo={file && { path: file.file.path, line: file.line, side: file.side, nonce: file.nonce }}
                                    findRequest={findRequest}
                                    fileList={{ open: fileListOpen, toggle: toggleFileList }}
                                    onRefresh={onRefresh}
                                    onSendToAgent={sendToAgent}
                                    onOpenCommit={openCommit}
                                    onError={setFileError}
                                    onGoToDefinition={(path, line, column) => {
                                        openCode({ path, line, column, action: 'definition' });
                                        ensureCheckout();
                                    }}
                                    onOpenFile={path => {
                                        openCode({ path });
                                        ensureCheckout();
                                    }}
                                />
                            </div>
                        </div>
                        {code && (
                            <>
                                <ResizeHandle panel={codeWidth} edge="left" label="Resize the code" maxAvailable={codeMax} />
                                <div className="review-code-pane" style={{ width: codeWidth.width }}>
                                    <ReviewCodeView
                                        root={checkoutRoot}
                                        checkout={checkout}
                                        location={code.current}
                                        canGoBack={code.back.length > 0}
                                        onBack={goBack}
                                        onClose={() => setCode(undefined)}
                                        onRetry={ensureCheckout}
                                        onCursor={(path, line, column) => {
                                            cursorRef.current = { path, line, column };
                                        }}
                                    />
                                </div>
                            </>
                        )}
                    </>
                )}
            </div>
        </div>
    );
}
