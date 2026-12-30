import { useCallback, useEffect, useReducer, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Check, CircleAlert, FileQuestion, FileText, GitMerge, LoaderCircle, RotateCcw } from 'lucide-react';
import { baseName } from '@shared/files';
import { pluralize } from '@shared/format';
import type { GitChanges } from '@shared/git';
import { hasConflictMarkers, type ConflictContents, type ConflictSide } from '@shared/merge-conflict';
import { gitChanged, onGitChanged } from '../../git/git-store';
import { afterRebase } from '../../git/rebase-actions';
import { useOfflineHost } from '../../hosts/host-queries';
import { errorText } from '../../util';
import { confirmDialog } from '../ConfirmDialog';
import { EmptyState } from '../EmptyState';
import { Button, Chip, IconButton } from '../ui';
import { MergeEditor, mergeModel, type MergeEditorHandle } from './MergeEditor';
import { MergeSession } from './merge-session';

interface Props {
    worktree: string;
    path: string;
    onOpenFile(path: string): void;
    /** Shows the conflicts of another file in this tab. */
    onSelect(path: string): void;
}

/** What the tab shows: a merge, a choice between two full files, or a file without a conflict. */
type State =
    | { kind: 'merge'; session: MergeSession; contents: ConflictContents }
    | { kind: 'full'; contents: ConflictContents }
    | { kind: 'missing'; contents: ConflictContents }
    | { kind: 'resolved'; changes: GitChanges };

const api = window.shipwarden.git;

/** The merges of the open tabs. A merge keeps its undo history while the user looks at another tab. */
const sessions = new Map<string, { session: MergeSession; contents: ConflictContents }>();
/** The most merges that stay in the memory. The text of each merge is also on the disk. */
const MAX_SESSIONS = 20;

function dropSession(key: string): void {
    sessions.get(key)?.session.dispose();
    sessions.delete(key);
}

/** Resolves the merge conflicts of one file. The tab goes to the next file after the user marks a file as resolved. */
export function ConflictView({ worktree, path, onOpenFile, onSelect }: Props) {
    const key = `${worktree}\0${path}`;
    const [state, setState] = useState<State>();
    const [error, setError] = useState<string>();
    const [busy, setBusy] = useState(false);
    const [, update] = useReducer((count: number) => count + 1, 0);
    const editor = useRef<MergeEditorHandle>(null);
    const offline = useOfflineHost(worktree);
    const locked = busy || !!offline;
    const session = state?.kind === 'merge' ? state.session : undefined;

    const load = useCallback(async () => {
        const before = sessions.get(key)?.session.revision;
        try {
            const contents = await api.conflict(worktree, path);
            const open = sessions.get(key);
            // The user changed the merge during the read, so the text of the read is old.
            if (open && open.session.revision !== before) return;
            setError(undefined);
            if (!contents) {
                const changes = await api.changes(worktree);
                setState({ kind: 'resolved', changes });
                return;
            }
            if (contents.binary || !contents.has.current || !contents.has.incoming) {
                setState({ kind: 'full', contents });
                return;
            }
            if (contents.working === null) {
                setState({ kind: 'missing', contents });
                return;
            }
            // With changes that are not saved, the save finds the change on the disk and tells the user.
            if (open && (open.session.matches(contents.working) || open.session.busy)) {
                setState(old => (old?.kind === 'merge' && old.session === open.session ? old : { kind: 'merge', ...open }));
                return;
            }
            const session = new MergeSession({
                working: contents.working,
                current: contents.current ?? '',
                incoming: contents.incoming ?? '',
                createModel: text => mergeModel(path, text),
                save: (text, base) => window.shipwarden.files.save(worktree, path, text, base)
            });
            // The editors must release the old model before the session removes it.
            if (open) setTimeout(() => open.session.dispose(), 0);
            sessions.delete(key);
            sessions.set(key, { session, contents });
            for (const [old, item] of sessions) {
                if (sessions.size <= MAX_SESSIONS) break;
                if (old !== key && !item.session.busy) dropSession(old);
            }
            setState({ kind: 'merge', session, contents });
        } catch (err) {
            setError(errorText(err));
        }
    }, [key, worktree, path]);

    useEffect(() => {
        void load();
        // Without a watch, an edit of an agent shows only after the window gets the focus.
        window.shipwarden.files.watch(worktree);
        const offFiles = window.shipwarden.files.onChanged(event => event.root === worktree && void load());
        const offGit = onGitChanged(() => void load());
        window.addEventListener('focus', load);
        return () => {
            window.shipwarden.files.unwatch(worktree);
            offFiles();
            offGit();
            window.removeEventListener('focus', load);
            void sessions.get(key)?.session.flush();
        };
    }, [load, worktree, key]);

    useEffect(() => session?.onChange(update), [session]);

    // A merge that is complete needs no undo history.
    useEffect(() => {
        if (state?.kind === 'resolved') dropSession(key);
    }, [state, key]);

    /** Runs a git action, then reads the changes again. */
    const act = async (action: () => Promise<void>) => {
        setBusy(true);
        setError(undefined);
        try {
            await action();
        } catch (err) {
            setError(errorText(err));
        } finally {
            setBusy(false);
            gitChanged();
        }
    };
    /** Shows the next file with a conflict. Without one, this tab shows that all conflicts are resolved. */
    const next = async () => {
        const changes = await api.changes(worktree);
        const file = changes.conflicted.find(change => change.path !== path) ?? changes.conflicted[0];
        if (file && file.path !== path) onSelect(file.path);
        else await load();
    };
    const markResolved = () =>
        act(async () => {
            if (!session) return;
            if (!(await session.flush())) {
                if (session.saveState === 'conflict') return;
                throw new Error(`ShipWarden did not save ${path}. ${session.saveError ?? 'Try again.'}`);
            }
            await api.stage(worktree, [path]);
            await next();
        });
    const takeSide = (side: ConflictSide) =>
        act(async () => {
            await api.takeConflictSide(worktree, path, side);
            await next();
        });
    const reset = () =>
        act(async () => {
            const ok = await confirmDialog({
                title: `Start the merge of "${baseName(path)}" again?`,
                message: 'Git makes all conflicts of the file again. The resolutions and the edits that you made in this file are lost.',
                confirmLabel: 'Start again',
                danger: true
            });
            if (!ok) return;
            await session?.flush();
            await api.resetConflict(worktree, path);
            await load();
        });
    const continueRebase = (upstream: string | undefined) =>
        act(async () => {
            const result = await api.rebaseContinue(worktree);
            gitChanged();
            if (result.status === 'conflict') await next();
            else await afterRebase(worktree, result, upstream);
        });
    /** Replaces the file on the disk with this merge, after the file changed on the disk. */
    const overwrite = () =>
        act(async () => {
            const working = (await api.conflict(worktree, path))?.working;
            if (typeof working !== 'string') throw new Error(`${path} has no merge conflict now, or the working file does not exist.`);
            await session?.overwrite(working);
        });
    const loadFromDisk = () => {
        const old = sessions.get(key)?.session;
        sessions.delete(key);
        void load().finally(() => old?.dispose());
    };

    // The changes save on their own. ⌘S saves them now, so the keys do what the user expects.
    const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== 's' || !event.metaKey || event.shiftKey || event.altKey || !session) return;
        event.preventDefault();
        event.stopPropagation();
        void session.flush();
    };

    const left = session?.left ?? 0;
    const markers = !!session && left === 0 && hasConflictMarkers(session.text());
    const blocked = offline
        ? `${offline.title}. Wait until the host connects.`
        : left
          ? `Resolve ${pluralize(left, 'conflict')} first`
          : markers
            ? 'The result still has a line with a conflict marker'
            : undefined;

    let body: ReactNode;
    if (state?.kind === 'merge') {
        body = <MergeEditor ref={editor} path={path} session={state.session} contents={state.contents} locked={!!offline} />;
    } else if (state?.kind === 'full') {
        body = <FullFileChoice path={path} contents={state.contents} locked={locked} onTake={side => void takeSide(side)} />;
    } else if (state?.kind === 'missing') {
        body = (
            <EmptyState
                icon={FileQuestion}
                title="The working file does not exist"
                actions={
                    <Button variant="primary" size="lg" disabled={locked} onClick={() => void act(() => api.resetConflict(worktree, path).then(load))}>
                        Make the file again
                    </Button>
                }
            >
                The two sides have the file, but it is not in the worktree now.
            </EmptyState>
        );
    } else if (state?.kind === 'resolved') {
        body = <Resolved changes={state.changes} locked={locked} onSelect={onSelect} onContinue={() => void continueRebase(state.changes.upstream)} />;
    } else if (!error) {
        body = (
            <div className="panel-message">
                <LoaderCircle size={14} className="spin" /> Loading the conflicts…
            </div>
        );
    }

    return (
        <div className="editor conflict-view" onKeyDownCapture={onKeyDown}>
            <div className="diff-header">
                <span className="diff-path" title={path}>
                    {path}
                </span>
                {session &&
                    (left ? (
                        <Chip tone="warning">{pluralize(left, 'conflict')} left</Chip>
                    ) : (
                        <Chip tone="success" icon={<Check size={12} strokeWidth={2} />}>
                            No conflicts left
                        </Chip>
                    ))}
                {session && session.blocks.length > 0 && (
                    <span className="merge-moves">
                        <IconButton
                            size="sm"
                            icon={<ArrowUp size={14} strokeWidth={1.8} />}
                            label="Previous conflict (⇧F7)"
                            onClick={() => editor.current?.move(-1)}
                        />
                        <IconButton
                            size="sm"
                            icon={<ArrowDown size={14} strokeWidth={1.8} />}
                            label="Next conflict (F7)"
                            onClick={() => editor.current?.move(1)}
                        />
                    </span>
                )}
                <span className="header-spacer" />
                {session && (
                    <span className="merge-save" role="status">
                        {session.saveState === 'saving' ? 'Saving…' : session.saveState === 'saved' ? 'Saved' : 'Not saved'}
                    </span>
                )}
                {state && state.kind !== 'resolved' && state.contents.working !== null && (
                    <IconButton size="sm" icon={<FileText size={14} strokeWidth={1.6} />} label="Open the file" onClick={() => onOpenFile(path)} />
                )}
                {session && (
                    <>
                        <IconButton
                            size="sm"
                            disabled={locked}
                            icon={<RotateCcw size={14} strokeWidth={1.6} />}
                            label="Start the merge of this file again"
                            onClick={() => void reset()}
                        />
                        <Button
                            size="sm"
                            variant="primary"
                            disabled={locked || !!blocked}
                            title={blocked ?? 'Stage the file, and go to the next file with a conflict'}
                            icon={busy ? <LoaderCircle size={13} className="spin" /> : <Check size={13} strokeWidth={2} />}
                            onClick={() => void markResolved()}
                        >
                            Mark as resolved
                        </Button>
                    </>
                )}
            </div>
            {offline && (
                <div className="changes-offline" role="status">
                    {offline.title}. You can read the conflicts. You can resolve them when the host connects.
                </div>
            )}
            {error && <div className="editor-failure">{error}</div>}
            {session?.saveState === 'failed' && !error && (
                <div className="editor-server-banner failed" role="alert">
                    <CircleAlert size={14} strokeWidth={1.8} />
                    <span className="editor-server-text">
                        <strong>Not saved.</strong> {errorText(session.saveError)}
                    </span>
                    <Button size="sm" disabled={locked} onClick={() => void session.flush()}>
                        Try again
                    </Button>
                </div>
            )}
            {session?.saveState === 'conflict' && (
                <div className="editor-server-banner failed" role="alert">
                    <CircleAlert size={14} strokeWidth={1.8} />
                    <span className="editor-server-text">
                        <strong>Not saved.</strong> The file changed on the disk, for example because an agent edited it.
                    </span>
                    <Button size="sm" disabled={locked} title="Show the file on the disk. The changes that are not saved are lost." onClick={loadFromDisk}>
                        Load the file
                    </Button>
                    <Button size="sm" disabled={locked} title="Replace the file on the disk with this result" onClick={() => void overwrite()}>
                        Overwrite
                    </Button>
                </div>
            )}
            {body}
        </div>
    );
}

/** The choice for a file without lines to merge: a side deleted it, or it is not text. */
function FullFileChoice({ path, contents, locked, onTake }: { path: string; contents: ConflictContents; locked: boolean; onTake(side: ConflictSide): void }) {
    const { has, labels } = contents;
    if (!has.current && !has.incoming) {
        return (
            <EmptyState
                icon={FileQuestion}
                title="The two sides do not have this file"
                actions={
                    <Button size="lg" disabled={locked} onClick={() => onTake('current')}>
                        Delete the file
                    </Button>
                }
            >
                {`${baseName(path)} was moved or deleted on both sides.`}
            </EmptyState>
        );
    }
    if (has.current && has.incoming) {
        return (
            <EmptyState
                icon={FileQuestion}
                title="Select the version to keep"
                actions={(['current', 'incoming'] as const).map(side => (
                    <Button key={side} size="lg" disabled={locked} title={labels[side].detail} onClick={() => onTake(side)}>
                        {side === 'current' ? 'Accept current' : 'Accept incoming'}
                    </Button>
                ))}
            >
                {`${baseName(path)} is not UTF-8 text, so ShipWarden cannot merge its lines. Current is "${labels.current.title}". Incoming is "${labels.incoming.title}".`}
            </EmptyState>
        );
    }
    const keeps: ConflictSide = has.current ? 'current' : 'incoming';
    const deletes: ConflictSide = has.current ? 'incoming' : 'current';
    return (
        <EmptyState
            icon={FileQuestion}
            title="One side deleted this file"
            actions={
                <>
                    <Button size="lg" disabled={locked} onClick={() => onTake(keeps)}>
                        Keep the file
                    </Button>
                    <Button size="lg" variant="danger" disabled={locked} onClick={() => onTake(deletes)}>
                        Delete the file
                    </Button>
                </>
            }
        >
            {`"${labels[deletes].title}" does not have ${baseName(path)}. "${labels[keeps].title}" changed it.`}
        </EmptyState>
    );
}

/** A file without a conflict: the next file, or the step after the last file. */
function Resolved({ changes, locked, onSelect, onContinue }: { changes: GitChanges; locked: boolean; onSelect(path: string): void; onContinue(): void }) {
    const files = changes.conflicted;
    if (files.length) {
        return (
            <EmptyState
                icon={Check}
                title="This file has no conflicts"
                actions={
                    <Button variant="primary" size="lg" onClick={() => onSelect(files[0].path)}>
                        Next file
                    </Button>
                }
            >
                {`${pluralize(files.length, 'file')} still ${files.length === 1 ? 'has' : 'have'} conflicts. The next file is ${baseName(files[0].path)}.`}
            </EmptyState>
        );
    }
    if (changes.rebase) {
        return (
            <EmptyState
                icon={Check}
                title="All conflicts are resolved"
                actions={
                    <Button variant="primary" size="lg" disabled={locked} icon={<GitMerge size={14} strokeWidth={1.8} />} onClick={onContinue}>
                        Continue the rebase
                    </Button>
                }
            >
                The files are staged. Continue the rebase to apply the next commits.
            </EmptyState>
        );
    }
    if (changes.merge) {
        return (
            <EmptyState icon={Check} title="All conflicts are resolved">
                Commit the merge in the Changes tab to complete it.
            </EmptyState>
        );
    }
    return (
        <EmptyState icon={Check} title="No merge conflicts">
            {changes.staged.length ? 'The resolved files are staged. Commit them in the Changes tab.' : 'The worktree has no files with conflicts.'}
        </EmptyState>
    );
}
