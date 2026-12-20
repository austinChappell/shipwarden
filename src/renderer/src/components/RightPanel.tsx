import { useEffect, useRef, type ReactNode } from 'react';
import { onExplorerFocusRequest } from '../files/explorer-focus';
import { Camera, CircleCheck, Files, GitCommitVertical, GitPullRequest, History, Plug, Workflow } from 'lucide-react';
import type { CheckRun, DiffSide, PullRequest, PullRequestFile, RepoRef } from '@shared/github';
import type { BranchStatusState } from '../github/use-branch-status';
import { ChecksPanel } from './ChecksPanel';
import { FileExplorer } from './FileExplorer';
import { ProcessesPanel } from './ProcessesPanel';
import { ChangesPanel } from './ChangesPanel';
import { PipelinesPanel } from './PipelinesPanel';
import { changeCount, type ChangeSide, type FileChange } from '@shared/git';
import { useGitChanges } from '../git/git-store';
import { PullRequestPanel } from './PullRequestPanel';
import { reviewOfUrl, runningReviewTitle } from '@shared/running-reviews';
import { useRunningReviews } from '../github/running-reviews';
import { CheckpointsPanel } from '../checkpoints/CheckpointsPanel';
import { ScreenshotsPanel } from '../screenshots/ScreenshotsPanel';
import type { ScreenshotSettings } from '@shared/screenshots';
import { moveTabFocus } from '../tablist';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import { RemoteNotAvailable } from '../hosts/RemoteNotAvailable';
import { useOfflineHost } from '../hosts/host-queries';
import type { OpenMode } from '../app/tabs';

export type PanelTab = 'files' | 'changes' | 'pr' | 'checks' | 'pipelines' | 'processes' | 'checkpoints' | 'screenshots';
const TAB_STORAGE_KEY = 'shipwarden.rightPanelTab';

interface Props {
    root: string;
    /** The repository of the worktree (its main worktree). The Changes tab uses it for the overlap with other worktrees. */
    repo?: string;
    /** The tab that shows. The app keeps it in the query of the history entry. */
    tab: PanelTab;
    /** Shows a different tab. */
    onSelectTab(tab: PanelTab): void;
    activeFile?: string;
    github: BranchStatusState;
    onOpenFile(path: string, line?: number, mode?: OpenMode): void;
    /** The explorer renamed or moved a file or a folder. */
    onFileMoved?(from: string, to: string): void;
    /** The explorer moved files or folders to the Trash. */
    onFilesDeleted?(paths: string[]): void;
    onOpenDiff(pr: PullRequest, file: PullRequestFile, line?: number, side?: DiffSide): void;
    onSendToAgent(prompt: string): void;
    onSendLogToAgent(check: CheckRun): void;
    onSendChecksToAgent(checks: CheckRun[]): void;
    onShowTerminal(sessionId: string): void;
    onOpenChange(change: FileChange, side: ChangeSide, mode?: OpenMode): void;
    onOpenAllChanges(): void;
    /** Opens the pull request of the branch in the Review view. Without it, the PR tab has no "Open in Review" button. */
    onOpenInReview?(repo: RepoRef, pr: PullRequest): void;
    /** The buttons of the manual pull request automations. The PR tab shows them under the header. */
    renderPrAutomations?(pr: PullRequest): ReactNode;
    /** The screenshot settings of the repository, for the Screenshots tab. */
    screenshotSettings?: ScreenshotSettings;
    /** Opens the settings of the repository. */
    onOpenRepoSettings?(): void;
    /** True for a folder without git. Then only the Files and the Processes tabs show. */
    noGit?: boolean;
}

/** The tabs that a folder without git can show. The other tabs need git or a pull request. */
const NO_GIT_TABS: readonly PanelTab[] = ['files', 'processes'];
/**
 * The tabs of a worktree on an SSH host. Git runs on the host, so the git tabs work. The Files tab shows "Not available
 * for remote worktrees yet". The processes and the ports of a host do not show.
 */
const REMOTE_TABS: readonly PanelTab[] = ['files', 'changes', 'pr', 'checks', 'pipelines', 'checkpoints', 'screenshots'];

/** True when the text is the name of a tab of the right panel. */
export function isPanelTab(value: string | undefined): value is PanelTab {
    return (
        value === 'files' ||
        value === 'changes' ||
        value === 'pr' ||
        value === 'checks' ||
        value === 'pipelines' ||
        value === 'processes' ||
        value === 'checkpoints' ||
        value === 'screenshots'
    );
}

/** Returns the tab that the user selected last. */
export function readPanelTab(): PanelTab {
    try {
        const value = localStorage.getItem(TAB_STORAGE_KEY) ?? undefined;
        return isPanelTab(value) ? value : 'files';
    } catch {
        return 'files';
    }
}

/** Keeps the tab that the user selected last. A new worktree page starts on this tab. */
export function writePanelTab(tab: PanelTab): void {
    try {
        localStorage.setItem(TAB_STORAGE_KEY, tab);
    } catch {
        // The tab stays for this session only.
    }
}

/** The right panel: the file explorer, the pull request of the branch and its checks. */
export function RightPanel(props: Props) {
    const remote = isRemoteWorkspacePath(props.root);
    const noGit = props.noGit === true;
    // A tab that the user selected for another worktree shows the files when this worktree does not have it.
    const allowed = noGit ? NO_GIT_TABS : remote ? REMOTE_TABS : undefined;
    // An offline host keeps the last changes. The git actions are off until it connects.
    const offline = useOfflineHost(remote ? props.root : undefined);
    const tab = allowed && !allowed.includes(props.tab) ? 'files' : props.tab;
    const status = props.github.status;
    const pr = status?.pullRequest;
    const review = reviewOfUrl(useRunningReviews(), pr?.url);
    const openInReview = props.onOpenInReview;
    const unresolved = pr?.threads.filter(thread => !thread.isResolved).length ?? 0;
    // The changes load while the panel shows, also on other tabs, for the count on the Changes tab.
    const git = useGitChanges(noGit ? undefined : props.root, !!offline);
    const changed = git.changes ? changeCount(git.changes) : 0;
    const behind = git.changes?.behind ?? 0;

    const select = props.onSelectTab;
    const selectRef = useRef(select);
    selectRef.current = select;

    // ⇧⌘E shows the Files tab. The explorer then takes the focus request when it mounts.
    useEffect(() => onExplorerFocusRequest(() => selectRef.current('files')), []);

    // ← and → move the focus to the previous or the next tab. That tab then shows.
    const tabButton = (id: PanelTab, title: string, icon: React.ReactNode, badge?: React.ReactNode) => (
        <button
            className={`panel-tab${tab === id ? ' selected' : ''}`}
            role="tab"
            aria-selected={tab === id}
            aria-label={title}
            tabIndex={tab === id ? 0 : -1}
            title={title}
            onClick={() => select(id)}
            onKeyDown={event => moveTabFocus(event)?.click()}
        >
            {icon}
            {badge}
        </button>
    );

    return (
        <aside className="explorer" data-tour="rightPanel">
            <div className="panel-tabs" role="tablist" aria-label="Right panel">
                {tabButton('files', 'Files', <Files size={17} strokeWidth={1.5} />)}
                {!noGit &&
                    tabButton(
                        'changes',
                        [changed ? `Changes (${changed} files)` : 'Changes', behind ? `${behind} commits to pull` : ''].filter(Boolean).join(' · '),
                        <GitCommitVertical size={17} strokeWidth={1.5} />,
                        // A dot, without a number: local changes (accent), or only commits to pull (blue). The tooltip has the counts.
                        changed > 0 || behind > 0 ? <span className={`panel-badge${changed === 0 ? ' pull' : ''}`} aria-hidden="true" /> : undefined
                    )}
                {!noGit &&
                    tabButton(
                        'pr',
                        [
                            pr ? `Pull request #${pr.number}` : 'Pull request',
                            review ? runningReviewTitle(review) : '',
                            unresolved ? `${unresolved} unresolved ${unresolved === 1 ? 'thread' : 'threads'}` : ''
                        ]
                            .filter(Boolean)
                            .join(' · '),
                        <GitPullRequest size={17} strokeWidth={1.5} />,
                        // A running agent review (amber) comes before the unresolved threads (accent). The tooltip has both.
                        review || unresolved > 0 ? <span className={`panel-badge${review ? ' reviewing' : ''}`} aria-hidden="true" /> : undefined
                    )}
                {!noGit && tabButton('checks', 'Checks', <CircleCheck size={17} strokeWidth={1.5} />)}
                {!noGit && tabButton('pipelines', 'Pipelines of this repository', <Workflow size={17} strokeWidth={1.5} />)}
                {!remote && tabButton('processes', 'Processes and ports', <Plug size={17} strokeWidth={1.5} />)}
                {!noGit && tabButton('checkpoints', 'Checkpoints of the agent turns', <History size={17} strokeWidth={1.5} />)}
                {!noGit && tabButton('screenshots', 'Screenshots of visual changes', <Camera size={17} strokeWidth={1.5} />)}
            </div>
            {remote && tab === 'files' && <RemoteNotAvailable feature="the files" />}
            {!remote && tab === 'files' && (
                <FileExplorer
                    key={props.root}
                    root={props.root}
                    activePath={props.activeFile}
                    onOpenFile={props.onOpenFile}
                    onMoved={props.onFileMoved}
                    onDeleted={props.onFilesDeleted}
                />
            )}
            {tab === 'pr' && (
                <PullRequestPanel
                    target={props.root}
                    status={props.github.status}
                    loading={props.github.loading}
                    error={props.github.error}
                    onRefresh={props.github.refresh}
                    onOpenDiff={props.onOpenDiff}
                    onSendToAgent={props.onSendToAgent}
                    onSendChecksToAgent={props.onSendChecksToAgent}
                    onShowChanges={() => select('changes')}
                    localChanges={git.changes}
                    onOpenInReview={openInReview && status ? pr => openInReview(status.repo, pr) : undefined}
                    renderAutomations={props.renderPrAutomations}
                />
            )}
            {tab === 'changes' && (
                <ChangesPanel
                    key={props.root}
                    worktree={props.root}
                    repo={props.repo}
                    changes={git.changes}
                    error={git.error}
                    fetched={git.fetched}
                    refreshing={git.refreshing}
                    onReload={() => git.reload(true)}
                    onOpenChange={props.onOpenChange}
                    onOpenAllChanges={props.onOpenAllChanges}
                    onOpenFile={remote ? undefined : (path, mode) => props.onOpenFile(path, undefined, mode)}
                    offline={offline}
                    loadedAt={git.loadedAt}
                    onSendToAgent={props.onSendToAgent}
                />
            )}
            {tab === 'pipelines' && (
                <PipelinesPanel key={props.root} root={props.root} branch={git.changes?.branch} onSendLogToAgent={props.onSendLogToAgent} />
            )}
            {tab === 'checkpoints' && <CheckpointsPanel key={props.root} worktreePath={props.root} offline={offline} />}
            {tab === 'screenshots' && (
                <ScreenshotsPanel
                    key={props.root}
                    worktreePath={props.root}
                    settings={props.screenshotSettings}
                    pullRequest={pr ?? undefined}
                    hostKind={status?.host}
                    onOpenRepoSettings={props.onOpenRepoSettings}
                />
            )}
            {tab === 'processes' && <ProcessesPanel key={props.root} worktreePath={props.root} onShowTerminal={props.onShowTerminal} />}
            {tab === 'checks' && <ChecksPanel key={props.root} target={props.root} status={props.github.status} onSendLogToAgent={props.onSendLogToAgent} />}
        </aside>
    );
}
