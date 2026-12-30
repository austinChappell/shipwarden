import { useEffect, useState, type ReactNode } from 'react';
import {
    ArrowDown,
    ArrowUp,
    Bot,
    Check,
    ChevronRight,
    Download,
    FileText,
    GitBranch,
    GitCompareArrows,
    GitMerge,
    LoaderCircle,
    Minus,
    Plus,
    Undo2,
    Upload
} from 'lucide-react';
import { baseName, parentPath } from '@shared/files';
import { changeLetter, hasDiverged, type ChangeSide, type FetchResult, type FileChange, type GitChanges, type RebaseState } from '@shared/git';
import { gitChanged } from '../git/git-store';
import { confirmDialog } from './ConfirmDialog';
import { errorText } from '../util';
import { itemKeys, moveListFocus } from '../keyboard/list-nav';
import type { OpenMode } from '../app/tabs';
import { formatAgo, pluralize } from '@shared/format';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import { Button, Checkbox, Count, IconButton, RefreshButton, SkeletonRows, SplitButton, SplitSelectButton, TextArea, type SplitSelectOption } from './ui';
import { DraftButton } from './DraftButton';
import { useTextDraft } from '../app/text-drafts';
import { OverlapNote } from './OverlapChip';
import { useWorktreeOverlap } from '../git/overlap-query';
import { afterRebase, confirmForcePush, conflictPromptFor } from '../git/rebase-actions';
import { branchPushed } from '../github/pull-request-mutations';
import { useStoredFlag } from '../app/use-stored-flag';
import { COMMIT_PUSH_KEY, commitButtonLabel, commitPush, effectiveCommitMode, type CommitMode } from '../git/commit-push';

interface Props {
    worktree: string;
    /** The repository of the worktree (its main worktree). The panel shows the files that other worktrees also change. */
    repo?: string;
    changes: GitChanges | undefined;
    error: string | undefined;
    /** The last background fetch of the upstream remote. */
    fetched: FetchResult | undefined;
    /** Reads the changes again, and fetches the remote now. */
    onReload(): void;
    /** True while a load from `onReload` is running. The Refresh icon turns. */
    refreshing?: boolean;
    /**
     * Opens the diff of a change, or the merge of a file with a conflict. A single click on a row gives "preview", and a
     * double click gives "keep".
     */
    onOpenChange(change: FileChange, side: ChangeSide, mode?: OpenMode): void;
    /** Opens one tab with the diffs of all changed files. */
    onOpenAllChanges(): void;
    /** Opens a file in the editor. Without it, the rows have no "Open the file" button, for example on an SSH host. */
    onOpenFile?(path: string, mode?: OpenMode): void;
    /**
     * The host of a remote worktree while it is not connected, for example "Build 1: Offline". The panel then shows the
     * last changes, and the git actions are off.
     */
    offline?: { title: string };
    /** The time of the last read of the changes of a remote worktree. The offline note shows its age. */
    loadedAt?: number;
    /** Sends a prompt to the agent of the worktree. Without it, a rebase conflict has no "Send to agent" button. */
    onSendToAgent?(prompt: string): void;
}

const api = window.shipwarden.git;

/**
 * Asks before a discard and then discards. Untracked files go to the Trash. Changed files get the version of the
 * index, and a copy of the working version goes to the Trash. Resolves true when the files were discarded.
 */
export async function confirmDiscard(worktree: string, files: FileChange[]): Promise<boolean> {
    const untracked = files.filter(change => change.kind === 'untracked').length;
    // On an SSH host, the files go to the trash folder of ShipWarden on the host. The host removes them after 7 days.
    const trash = isRemoteWorkspacePath(worktree) ? 'the trash folder on the host' : 'the Trash';
    const changed = files.length - untracked;
    const name = files.length === 1 ? `"${baseName(files[0].path)}"` : `${files.length} files`;
    const single = files.length === 1;
    const parts = [
        changed
            ? `${single ? 'The file gets its' : `${changed} changed ${changed === 1 ? 'file gets its' : 'files get their'}`} staged or committed version again. A copy of your version goes to ${trash}.`
            : '',
        untracked ? `${single ? 'The new file goes' : `${untracked} new ${untracked === 1 ? 'file goes' : 'files go'}`} to ${trash}.` : ''
    ].filter(Boolean);
    const ok = await confirmDialog({
        title: `Discard the changes in ${name}?`,
        message: `${parts.join(' ')} Staged changes stay.`,
        confirmLabel: 'Discard',
        danger: true
    });
    if (!ok) return false;
    await api.discard(
        worktree,
        files.map(change => change.path)
    );
    return true;
}

/** The text of the place of a rebase, for example "feature onto origin/main · commit 2 of 5". */
export function rebaseText(state: RebaseState): string {
    const onto = state.ontoName ?? state.onto.slice(0, 7);
    const step = state.step && state.total ? ` · commit ${state.step} of ${state.total}` : '';
    return `${state.branch ?? 'HEAD'} onto ${onto}${step}`;
}

/** A group of changed files: a header with a count and an action for all, and a row for each file. */
function Group({
    title,
    files,
    open,
    onToggle,
    action,
    children
}: {
    title: string;
    files: FileChange[];
    open: boolean;
    onToggle(): void;
    action?: ReactNode;
    children: ReactNode;
}) {
    return (
        <section className="changes-group">
            <div className="changes-group-head" onClick={onToggle}>
                <button className="row-toggle" data-nav-item aria-expanded={open}>
                    <ChevronRight size={13} strokeWidth={1.8} className={`group-chevron${open ? ' open' : ''}`} />
                    <span className="changes-group-title">{title}</span>
                    <Count className="changes-group-count" value={files.length} label={pluralize(files.length, 'file')} />
                </button>
                <span className="changes-group-action" onClick={event => event.stopPropagation()}>
                    {action}
                </span>
            </div>
            {open && children}
        </section>
    );
}

/**
 * The Changes tab of the right panel: the git changes of the worktree. The user stages and unstages files, opens
 * the diff of a file, writes a commit message and commits, and pushes the branch.
 */
export function ChangesPanel({
    worktree,
    repo,
    changes,
    error,
    fetched,
    refreshing,
    onReload,
    onOpenChange,
    onOpenAllChanges,
    onOpenFile,
    offline,
    loadedAt,
    onSendToAgent
}: Props) {
    const overlap = useWorktreeOverlap(repo, worktree);
    // The message and the Amend switch stay when the panel closes, so a ✨ draft that ends later shows here.
    const messageKey = `commit-message:${worktree}`;
    const [message, setMessage] = useTextDraft(messageKey);
    const [amendDraft, setAmendDraft] = useTextDraft(`commit-amend:${worktree}`);
    const amend = amendDraft === 'true';
    const setAmend = (value: boolean) => setAmendDraft(value ? 'true' : '');
    const [busy, setBusy] = useState<string>();
    const [actionError, setActionError] = useState<string>();
    const [notice, setNotice] = useState<string>();
    const [closed, setClosed] = useState(new Set<string>());
    // "Commit and push" is the default. The choice between "push" and "commit" stays across starts. "Force push" stays
    // only while the panel is open, so a later commit does not replace the remote branch by accident.
    const [pushAfterCommit, togglePushAfterCommit] = useStoredFlag(COMMIT_PUSH_KEY, true);
    const [forceAfterCommit, setForceAfterCommit] = useState(false);
    const selectedMode: CommitMode = forceAfterCommit ? 'force' : pushAfterCommit ? 'push' : 'commit';

    /** Runs a git action, then reads the changes again. `label` shows on the busy button. */
    const act = async (label: string, action: () => Promise<void>) => {
        setBusy(label);
        setActionError(undefined);
        try {
            await action();
        } catch (err) {
            setActionError(errorText(err));
        } finally {
            setBusy(undefined);
            gitChanged();
        }
    };
    const stage = (paths: string[]) => act('stage', () => api.stage(worktree, paths));
    const unstage = (paths: string[]) => act('unstage', () => api.unstage(worktree, paths));
    const commit = () =>
        act('commit', async () => {
            // Read the push before the commit. The commit changes the "ahead" count.
            const plan = changes ? commitPush(changes, amend) : undefined;
            const mode = plan ? effectiveCommitMode(selectedMode, plan) : 'commit';
            const result = await api.commit(worktree, message, amend);
            setMessage('');
            setAmend(false);
            const committed = `Committed ${result.hash}: ${result.summary}`;
            let text = committed;
            if (plan && mode !== 'commit') {
                gitChanged();
                try {
                    if (mode === 'force') {
                        await api.pushWithLease(worktree);
                        void branchPushed(worktree);
                        text = `${committed}. Pushed the branch with --force-with-lease.`;
                    } else if (plan.force && changes?.upstream) {
                        text = (await confirmForcePush(worktree, changes.upstream))
                            ? `${committed}. Pushed the branch.`
                            : `${committed}. The branch is not pushed.`;
                    } else {
                        await api.push(worktree);
                        void branchPushed(worktree);
                        text = `${committed}. Pushed the branch.`;
                    }
                } catch (err) {
                    throw new Error(`${committed}. The push failed: ${errorText(err)}`);
                }
            }
            setNotice(text);
            setTimeout(() => setNotice(undefined), 6000);
        });
    const discard = async (files: FileChange[]) => {
        let done = false;
        await act('discard', async () => {
            done = await confirmDiscard(worktree, files);
        });
        if (done) {
            setNotice(
                `Discarded the changes in ${files.length === 1 ? baseName(files[0].path) : `${files.length} files`}. You can get them back from ${isRemoteWorkspacePath(worktree) ? 'the trash folder on the host (~/.shipwarden/host/trash) for 7 days' : 'the Trash'}.`
            );
            setTimeout(() => setNotice(undefined), 6000);
        }
    };
    const pull = () =>
        act('pull', async () => {
            await api.pull(worktree);
            setNotice('Pulled the upstream branch.');
            setTimeout(() => setNotice(undefined), 6000);
        });
    const push = () =>
        act('push', async () => {
            await api.push(worktree);
            void branchPushed(worktree);
            setNotice('Pushed the branch.');
            setTimeout(() => setNotice(undefined), 6000);
        });
    const continueRebase = (skip: boolean) =>
        act(skip ? 'skip' : 'continue', async () => {
            const state = changes?.rebase;
            if (skip) {
                const ok = await confirmDialog({
                    title: state?.stopped ? `Skip the commit ${state.stopped.hash}?` : 'Skip the commit?',
                    message: 'The changes of this commit are not in the branch after the rebase.',
                    confirmLabel: 'Skip',
                    danger: true
                });
                if (!ok) return;
            }
            const result = skip ? await api.rebaseSkip(worktree) : await api.rebaseContinue(worktree);
            gitChanged();
            await afterRebase(worktree, result, changes?.upstream);
        });
    const abortRebase = () =>
        act('abort', async () => {
            const ok = await confirmDialog({
                title: 'Abort the rebase?',
                message: 'Git runs "git rebase --abort". The branch gets its commits from before the rebase again. The resolutions that you made are lost.',
                confirmLabel: 'Abort rebase',
                danger: true
            });
            if (ok) await api.rebaseAbort(worktree);
        });
    const sendConflict = (send: (prompt: string) => void) =>
        act('agent', async () => {
            send(await conflictPromptFor(worktree, overlap));
        });
    const forcePush = (upstream: string) =>
        act('forcePush', async () => {
            if (await confirmForcePush(worktree, upstream)) {
                setNotice('Pushed the branch.');
                setTimeout(() => setNotice(undefined), 6000);
            }
        });
    const toggleAmend = async (value: boolean) => {
        setAmend(value);
        // "Amend" starts from the message of the last commit, unless the user typed one.
        if (value && !message.trim()) {
            try {
                setMessage(await api.lastMessage(worktree));
            } catch {
                // The user types the message.
            }
        }
    };
    // A merge starts with the message that git made. The user can change it.
    const mergeMessage = changes?.merge?.message;
    // biome-ignore lint/correctness/useExhaustiveDependencies: Only a new merge sets the message. The user can then remove it.
    useEffect(() => {
        if (mergeMessage && !message.trim()) setMessage(mergeMessage);
    }, [mergeMessage]);
    const toggleGroup = (id: string) =>
        setClosed(set => {
            const next = new Set(set);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });

    if (!changes) {
        if (offline) return <div className="panel-message">{offline.title}. The changes load when the host connects.</div>;
        return error ? <div className="panel-message">{error}</div> : <SkeletonRows count={5} dot={false} label="Loading the changes" />;
    }

    // An offline host takes no git action. The buttons stay, so the panel keeps its layout.
    const locked = !!busy || !!offline;
    const staged = changes.staged;
    const rebase = changes.rebase;
    // The commit of a merge can have no staged files. Git refuses it while a file has a conflict.
    const merging = !!changes.merge && changes.conflicted.length === 0;
    const canCommit = message.trim() !== '' && (staged.length > 0 || amend || merging) && !locked;
    const upstream = changes.upstream;
    const diverged = hasDiverged(changes) && !rebase;
    const canPush = !!changes.branch && !changes.unborn && (changes.ahead > 0 || !changes.upstream || !!changes.upstreamGone) && !rebase && !diverged;
    const canForcePush = !!changes.branch && !changes.unborn && !!upstream && !changes.upstreamGone && !rebase;
    const pushPlan = commitPush(changes, amend);
    const commitMode = effectiveCommitMode(selectedMode, pushPlan);
    const commitBlocked = selectedMode === 'push' ? pushPlan.reason : selectedMode === 'force' ? pushPlan.forceReason : undefined;
    const commitOptions: SplitSelectOption<CommitMode>[] = [
        {
            value: 'push',
            label: 'Commit and push',
            detail: `Commit the staged changes. Then push the branch to ${changes.upstream && !changes.upstreamGone ? changes.upstream : 'origin'}.`,
            disabled: !pushPlan.allowed,
            title: pushPlan.reason
        },
        {
            value: 'force',
            label: 'Commit and force push',
            detail: `Commit the staged changes. Then replace ${changes.upstream ?? 'the upstream branch'} with --force-with-lease.`,
            disabled: !pushPlan.forceAllowed,
            title: pushPlan.forceReason
        },
        { value: 'commit', label: 'Commit only', detail: 'Commit the staged changes. The branch does not get a push.' }
    ];
    const spinner = (label: string, icon: ReactNode) => (busy === label ? <LoaderCircle size={13} className="spin" /> : icon);

    const row = (change: FileChange, side: ChangeSide | 'conflict') => {
        const inIndex = side === 'staged';
        const open = (mode: OpenMode) => onOpenChange(change, side === 'conflict' ? 'unstaged' : side, mode);
        return (
            <div
                key={`${side}:${change.path}`}
                className="change-row"
                title={change.oldPath ? `${change.oldPath} → ${change.path}` : change.path}
                tabIndex={0}
                role="button"
                aria-label={change.path}
                data-nav-item
                onClick={() => open('preview')}
                onDoubleClick={() => open('keep')}
                onKeyDown={itemKeys(() => open('keep'))}
            >
                <span className={`change-letter ${change.kind}`}>{changeLetter(change.kind)}</span>
                <span className={`change-name${change.kind === 'deleted' ? ' deleted' : ''}`}>{baseName(change.path)}</span>
                <span className="change-dir">{parentPath(change.path)}</span>
                <span className="change-actions" onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}>
                    {change.kind !== 'deleted' && onOpenFile && (
                        <IconButton
                            size="sm"
                            icon={<FileText size={13} strokeWidth={1.7} />}
                            label="Open the file"
                            onClick={() => onOpenFile(change.path, 'preview')}
                            onDoubleClick={() => onOpenFile(change.path, 'keep')}
                        />
                    )}
                    {side === 'unstaged' && (
                        <IconButton
                            size="sm"
                            icon={<Undo2 size={13} strokeWidth={1.8} />}
                            label="Discard the changes"
                            disabled={locked}
                            onClick={() => void discard([change])}
                        />
                    )}
                    {inIndex ? (
                        <IconButton
                            size="sm"
                            icon={<Minus size={14} strokeWidth={2} />}
                            label="Unstage"
                            disabled={locked}
                            onClick={() => void unstage([change.path])}
                        />
                    ) : (
                        <IconButton
                            size="sm"
                            icon={side === 'conflict' ? <Check size={14} strokeWidth={2} /> : <Plus size={14} strokeWidth={2} />}
                            label={side === 'conflict' ? 'Mark as resolved (stage)' : 'Stage'}
                            disabled={locked}
                            onClick={() => void stage([change.path])}
                        />
                    )}
                </span>
            </div>
        );
    };

    const clean = staged.length === 0 && changes.unstaged.length === 0 && changes.conflicted.length === 0;

    return (
        <div className="changes-panel">
            <div className="changes-branch">
                <GitBranch size={14} strokeWidth={1.7} />
                <span className="changes-branch-name" title={changes.upstream ? `Tracks ${changes.upstream}` : 'No upstream branch'}>
                    {changes.branch ?? 'Detached HEAD'}
                </span>
                {changes.ahead > 0 && (
                    <span className="changes-ab" title={`${changes.ahead} commits to push`}>
                        <ArrowUp size={12} strokeWidth={2} />
                        {changes.ahead}
                    </span>
                )}
                {changes.behind > 0 && (
                    <span className="changes-ab" title={`${changes.behind} commits to pull`}>
                        <ArrowDown size={12} strokeWidth={2} />
                        {changes.behind}
                    </span>
                )}
                <span className="header-spacer" />
                {changes.upstream && !changes.upstreamGone && changes.behind === 0 && !rebase && (
                    <Button
                        disabled={locked}
                        title={`Pull from ${changes.upstream} with a fast-forward only${changes.behind ? `: ${changes.behind} new commits` : ''}`}
                        icon={busy === 'pull' ? <LoaderCircle size={13} className="spin" /> : <Download size={13} strokeWidth={1.8} />}
                        onClick={() => void pull()}
                    >
                        Pull
                    </Button>
                )}
                {(canPush || diverged) && (
                    <SplitButton
                        label="Push"
                        disabled={locked || !canPush}
                        title={
                            canPush
                                ? changes.upstream
                                    ? `Push to ${changes.upstream}`
                                    : 'Push, and track origin'
                                : `The branch and ${upstream} have different commits. Use "Force push" in the menu.`
                        }
                        icon={busy === 'push' || busy === 'forcePush' ? <LoaderCircle size={13} className="spin" /> : <Upload size={13} strokeWidth={1.8} />}
                        onClick={() => void push()}
                        menuTitle="More push actions"
                        items={[
                            {
                                label: 'Force push',
                                icon: <Upload size={13} strokeWidth={1.8} />,
                                title: canForcePush
                                    ? `Replace ${upstream} with the commits of the branch. Git uses --force-with-lease. ShipWarden asks first.`
                                    : 'The branch has no upstream branch to replace. Use Push.',
                                disabled: locked || !canForcePush,
                                onSelect: () => upstream && void forcePush(upstream)
                            }
                        ]}
                    />
                )}
                {!clean && (
                    <Button
                        title="Show the diffs of all changed files in one list"
                        icon={<GitCompareArrows size={13} strokeWidth={1.8} />}
                        onClick={onOpenAllChanges}
                    >
                        View all
                    </Button>
                )}
                <RefreshButton
                    label={`Refresh, and check the remote for new commits${fetched?.at ? `. Last check: ${new Date(fetched.at).toLocaleTimeString()}` : ''}`}
                    refreshing={refreshing}
                    disabled={!!offline}
                    onRefresh={onReload}
                />
            </div>
            {offline && (
                <div className="changes-offline" role="status">
                    {offline.title}. {loadedAt ? `These changes are from ${formatAgo(new Date(loadedAt).toISOString())}.` : ''} The git actions are off until
                    the host connects.
                </div>
            )}
            {rebase && (
                <div className="changes-rebase" role="status">
                    <div className="changes-rebase-text">
                        <strong>Rebase in progress</strong>
                        <span>{rebaseText(rebase)}</span>
                        {rebase.stopped && (
                            <span className="changes-rebase-commit" title={rebase.stopped.subject}>
                                Stopped at {rebase.stopped.hash} {rebase.stopped.subject}
                            </span>
                        )}
                        <span className="changes-rebase-hint">
                            {changes.conflicted.length
                                ? `Resolve the conflicts in ${pluralize(changes.conflicted.length, 'file')}. Click a file to start. Then continue.`
                                : 'Stage the resolved files. Then continue.'}
                        </span>
                    </div>
                    <div className="changes-rebase-actions">
                        <Button variant="link-danger" disabled={locked} onClick={() => void abortRebase()}>
                            Abort
                        </Button>
                        <Button disabled={locked} title="Skip the commit that stopped the rebase" onClick={() => void continueRebase(true)}>
                            Skip
                        </Button>
                        {onSendToAgent && changes.conflicted.length > 0 && (
                            <Button
                                disabled={locked}
                                title="Send the conflict, the commits of both sides, and the overlap with other worktrees to the agent"
                                icon={spinner('agent', <Bot size={13} strokeWidth={1.6} />)}
                                onClick={() => void sendConflict(onSendToAgent)}
                            >
                                Send to agent
                            </Button>
                        )}
                        <Button
                            variant="primary"
                            disabled={locked || changes.conflicted.length > 0}
                            title={changes.conflicted.length ? 'Resolve and stage the files with conflicts first' : 'Run "git rebase --continue"'}
                            icon={spinner('continue', <GitMerge size={13} strokeWidth={1.8} />)}
                            onClick={() => void continueRebase(false)}
                        >
                            Continue
                        </Button>
                    </div>
                </div>
            )}
            {diverged && upstream && (
                <div className="changes-behind">
                    <GitCompareArrows size={14} strokeWidth={2} />
                    <span>The branch and {upstream} have different commits, for example after a rebase.</span>
                    <span className="header-spacer" />
                    <Button
                        disabled={locked}
                        title={`Replace ${upstream} with the commits of the branch`}
                        icon={spinner('forcePush', <Upload size={13} strokeWidth={1.8} />)}
                        onClick={() => void forcePush(upstream)}
                    >
                        Push with --force-with-lease
                    </Button>
                </div>
            )}
            {changes.behind > 0 && changes.upstream && !diverged && !rebase && (
                <div className="changes-behind">
                    <ArrowDown size={14} strokeWidth={2} />
                    <span>
                        {changes.behind} new {changes.behind === 1 ? 'commit' : 'commits'} on {changes.upstream}
                    </span>
                    <span className="header-spacer" />
                    <Button
                        disabled={locked}
                        icon={busy === 'pull' ? <LoaderCircle size={13} className="spin" /> : <Download size={13} strokeWidth={1.8} />}
                        onClick={() => void pull()}
                    >
                        Pull
                    </Button>
                </div>
            )}
            {changes.upstreamGone && !rebase && (
                <div className="changes-upstream-gone" role="status">
                    The remote has no branch {changes.upstream}. Push the branch to make it again.
                </div>
            )}
            {fetched?.error && (
                <div className="changes-fetch-error" title={fetched.error}>
                    ShipWarden cannot check {changes.upstream ?? 'the remote'} for new commits. Pull and push can still work in a terminal.
                </div>
            )}
            {overlap && <OverlapNote overlap={overlap} />}

            {!rebase && (
                <div className="changes-commit">
                    <TextArea
                        className="changes-message"
                        value={message}
                        placeholder={
                            amend ? 'The message of the amended commit' : `Commit message (⌘↩ to ${commitButtonLabel(commitMode, false, 0).toLowerCase()})`
                        }
                        spellCheck
                        onChange={event => setMessage(event.target.value)}
                        onKeyDown={event => {
                            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && canCommit) {
                                event.preventDefault();
                                void commit();
                            }
                        }}
                    />
                    <div className="changes-commit-row">
                        <Checkbox
                            label="Amend"
                            title="Replace the last commit with the staged changes and this message"
                            checked={amend}
                            disabled={changes.unborn}
                            onChange={checked => void toggleAmend(checked)}
                        />
                        <span className="header-spacer" />
                        <DraftButton
                            worktree={worktree}
                            kind="commit"
                            draftKey={messageKey}
                            amend={amend}
                            current={message}
                            disabled={(staged.length === 0 && !amend) || locked}
                            onError={setActionError}
                        />
                        <SplitSelectButton
                            tone="primary"
                            menuSide="down"
                            menuTitle="Select what the commit button does"
                            options={commitOptions}
                            value={selectedMode}
                            label={commitButtonLabel(commitMode, amend, staged.length)}
                            disabled={!canCommit}
                            title={
                                staged.length === 0 && !amend && !merging
                                    ? changes.merge
                                        ? 'Resolve the merge conflicts first'
                                        : 'Stage changes first'
                                    : !message.trim()
                                      ? 'Type a commit message'
                                      : commitBlocked
                                        ? `${commitBlocked} The button only commits.`
                                        : undefined
                            }
                            icon={
                                busy === 'commit' ? (
                                    <LoaderCircle size={13} className="spin" />
                                ) : commitMode !== 'commit' ? (
                                    <Upload size={13} strokeWidth={1.8} />
                                ) : (
                                    <Check size={13} strokeWidth={2} />
                                )
                            }
                            onSelect={mode => {
                                setForceAfterCommit(mode === 'force');
                                if (mode !== 'force' && (mode === 'push') !== pushAfterCommit) togglePushAfterCommit();
                            }}
                            onRun={() => void commit()}
                        />
                    </div>
                </div>
            )}

            {(actionError || error) && <div className="form-error changes-error">{actionError ?? error}</div>}
            {notice && <div className="changes-notice">{notice}</div>}

            <div className="changes-list" onKeyDown={moveListFocus}>
                {clean && <p className="panel-note changes-clean">No changes. The working tree is clean.</p>}
                {changes.conflicted.length > 0 && (
                    <Group
                        title="Merge conflicts"
                        files={changes.conflicted}
                        open={!closed.has('conflicts')}
                        onToggle={() => toggleGroup('conflicts')}
                        action={
                            <Button variant="link" onClick={() => onOpenChange(changes.conflicted[0], 'unstaged')}>
                                Resolve
                            </Button>
                        }
                    >
                        {changes.conflicted.map(change => row(change, 'conflict'))}
                    </Group>
                )}
                {staged.length > 0 && (
                    <Group
                        title="Staged"
                        files={staged}
                        open={!closed.has('staged')}
                        onToggle={() => toggleGroup('staged')}
                        action={
                            <Button variant="link" disabled={locked} onClick={() => void unstage(staged.map(change => change.path))}>
                                Unstage all
                            </Button>
                        }
                    >
                        {staged.map(change => row(change, 'staged'))}
                    </Group>
                )}
                {changes.unstaged.length > 0 && (
                    <Group
                        title="Changes"
                        files={changes.unstaged}
                        open={!closed.has('unstaged')}
                        onToggle={() => toggleGroup('unstaged')}
                        action={
                            <>
                                <Button variant="link-danger" disabled={locked} onClick={() => void discard(changes.unstaged)}>
                                    Discard all
                                </Button>
                                <Button variant="link" disabled={locked} onClick={() => void stage(changes.unstaged.map(change => change.path))}>
                                    Stage all
                                </Button>
                            </>
                        }
                    >
                        {changes.unstaged.map(change => row(change, 'unstaged'))}
                    </Group>
                )}
            </div>
        </div>
    );
}
