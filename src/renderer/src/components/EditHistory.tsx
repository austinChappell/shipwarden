import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, History, X } from 'lucide-react';
import { targetKey, type ContentEdit, type GitHubUser, type RepoTarget } from '@shared/github';
import { textDiff } from '@shared/edit-history';
import { pluralize } from '@shared/format';
import { keyRoots } from '../query-client';
import { errorText, timeAgo } from '../util';
import { authorName } from './author-name';
import { Avatar } from './Avatar';
import { Chip, IconButton, Popover } from './ui';
import { useModal } from './use-modal';

interface Props {
    target: RepoTarget;
    /** The GraphQL node ID of the comment or the review. */
    subjectId: string;
    lastEditedAt: string;
    editor: GitHubUser | null | undefined;
}

/**
 * The "edited" button of a comment or a review. A click shows the versions of the text, the newest first.
 * A click on a version shows its changes. The history loads only when the user opens the list.
 */
export function EditHistoryButton({ target, subjectId, lastEditedAt, editor }: Props) {
    const anchor = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    const [opened, setOpened] = useState(false);
    const [shown, setShown] = useState<number | null>(null);
    // The time of the last change is in the key. A new change then loads the history again. An old history does not change.
    const history = useQuery({
        queryKey: [...keyRoots.editHistory, targetKey(target), subjectId, lastEditedAt],
        queryFn: () => window.shipwarden.github.editHistory(target, subjectId),
        enabled: opened,
        staleTime: Number.POSITIVE_INFINITY,
        refetchInterval: false
    });
    const editorName = authorName(editor?.login).name;
    const edits = history.data?.edits ?? [];

    return (
        <>
            <button
                ref={anchor}
                type="button"
                className="pr-timeline-edited"
                aria-haspopup="dialog"
                aria-expanded={open}
                title={`Last edited by ${editorName} ${timeAgo(lastEditedAt)}. Show the edit history.`}
                onClick={() => {
                    setOpened(true);
                    setOpen(value => !value);
                }}
            >
                edited
                <ChevronDown size={12} strokeWidth={1.8} />
            </button>
            {open && (
                <Popover anchor={anchor} onClose={() => setOpen(false)} className="edit-history">
                    {history.isPending ? (
                        <div className="edit-history-note">Loading the edit history…</div>
                    ) : history.isError ? (
                        <div className="edit-history-note form-error">{errorText(history.error)}</div>
                    ) : edits.length === 0 ? (
                        <div className="edit-history-note">The host keeps no edit history for this text.</div>
                    ) : (
                        <>
                            <div className="edit-history-title">Edited {pluralize(history.data.count, 'time')}</div>
                            <ul className="edit-history-list">
                                {edits.map((edit, index) => (
                                    <li key={edit.id}>
                                        <EditRow
                                            edit={edit}
                                            newest={index === 0}
                                            onShow={() => {
                                                setOpen(false);
                                                setShown(index);
                                            }}
                                        />
                                    </li>
                                ))}
                            </ul>
                        </>
                    )}
                </Popover>
            )}
            {shown !== null && edits[shown] && <EditDialog edit={edits[shown]} previous={edits[shown + 1]} onClose={() => setShown(null)} />}
        </>
    );
}

function EditRow({ edit, newest, onShow }: { edit: ContentEdit; newest: boolean; onShow(): void }) {
    const { name } = authorName(edit.editor?.login);
    const deleted = edit.body === null;
    return (
        <button
            type="button"
            className="edit-history-row"
            disabled={deleted}
            title={deleted ? 'A user deleted this version from the history.' : 'Show the changes of this version'}
            onClick={onShow}
        >
            <Avatar login={name} url={edit.editor?.avatarUrl} size={18} />
            <strong>{name}</strong>
            <time dateTime={edit.editedAt} title={new Date(edit.editedAt).toLocaleString()}>
                {edit.created ? 'created ' : ''}
                {timeAgo(edit.editedAt)}
            </time>
            {deleted && <span className="edit-history-deleted">deleted</span>}
            {newest && <Chip>Most recent</Chip>}
        </button>
    );
}

/** The dialog that shows the changes of one version, against the version before it. */
function EditDialog({ edit, previous, onClose }: { edit: ContentEdit; previous: ContentEdit | undefined; onClose(): void }) {
    const dialog = useRef<HTMLDivElement>(null);
    useModal(dialog);
    const { name } = authorName(edit.editor?.login);
    // The first version, and a version after a deleted version, show all their lines as added.
    const lines = textDiff(edit.created ? null : (previous?.body ?? null), edit.body ?? '');
    const title = `${name} ${edit.created ? 'created' : 'edited'} ${timeAgo(edit.editedAt)}`;
    return (
        <div className="modal-backdrop" onMouseDown={event => event.target === event.currentTarget && onClose()}>
            <div
                ref={dialog}
                className="modal edit-history-dialog"
                role="dialog"
                aria-modal="true"
                aria-label={title}
                onKeyDown={event => {
                    if (event.key === 'Escape') onClose();
                }}
            >
                <header className="modal-header">
                    <History size={15} strokeWidth={1.8} />
                    <h2>{title}</h2>
                    <span className="header-spacer" />
                    <IconButton icon={<X size={14} strokeWidth={1.8} />} label="Close" title="Close (Esc)" onClick={onClose} />
                </header>
                <div className="modal-body">
                    <div className="edit-history-diff">
                        {lines.map((line, index) => (
                            // biome-ignore lint/suspicious/noArrayIndexKey: The lines of the diff do not change while the dialog shows.
                            <div key={index} className={`suggestion-line ${line.kind}`}>
                                <span className="suggestion-sign">{line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' '}</span>
                                {line.text}
                            </div>
                        ))}
                    </div>
                </div>
            </div>
        </div>
    );
}
