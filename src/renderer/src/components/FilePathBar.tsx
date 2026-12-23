import { Fragment, useEffect, useState, type MouseEvent } from 'react';
import { Check, ChevronRight, Copy, FolderOpen, GitCommitHorizontal, History, ListTree, SquareArrowOutUpRight } from 'lucide-react';
import { isRemoteWorkspacePath, pathOnHost } from '@shared/workspace-path';
import { toggleBlame, useBlameVisible } from '../editor/blame-visible';
import { openInEditorLabel, openInExternalEditor, useExternalEditor } from '../files/external-editor';
import { copyFilePath, onFilePathCopied } from '../files/file-path-copy';
import { errorText } from '../util';
import { showContextMenu, type ContextMenuItem } from './ContextMenu';
import { IconButton } from './ui';
import { useKeyText } from '../keyboard/keymap';

interface Props {
    root: string;
    /** The path of the file, relative to the root. */
    path: string;
    onError(message: string): void;
    /** Shows the file in the file explorer of the right panel. Without it, the bar has no button for it. */
    onRevealInExplorer?(): void;
    /** True for a text file. Only then the bar has the blame button. */
    canBlame?: boolean;
    /** True while the history of the file shows in place of the file. */
    historyShown?: boolean;
    /** Shows or hides the history of the file. Without it, the bar has no history button. */
    onToggleHistory?(): void;
}

/** The time that the copy button shows its check mark. */
const COPIED_MS = 1500;

/**
 * The bar at the top of a file tab. It shows the relative path of the file, with the folders in a muted color.
 * The buttons show the git blame (⌥⌘B) and the git history of the file, copy the relative path (⇧⌘C), show the file in the file explorer (⇧⌘E), show the file in Finder (⌥⌘R)
 * and open the file in the external editor at the cursor line (⌥⌘O).
 * A file on an SSH host has no buttons for Finder and the external editor.
 * A right click on the bar opens a menu with the same actions and "Copy path".
 */
export function FilePathBar({ root, path, onError, onRevealInExplorer, canBlame, historyShown, onToggleHistory }: Props) {
    const [copied, setCopied] = useState(false);
    const keyText = useKeyText();
    const blameVisible = useBlameVisible();
    const editorLabel = openInEditorLabel(useExternalEditor());
    const parts = path.split('/');
    const name = parts.pop() ?? path;
    const absolute = `${pathOnHost(root)}/${path}`;
    /** The Finder and the external editors cannot open a file on an SSH host. */
    const local = !isRemoteWorkspacePath(root);

    useEffect(
        () =>
            onFilePathCopied((copiedRoot, copiedPath) => {
                if (copiedRoot === root && copiedPath === path) setCopied(true);
            }),
        [root, path]
    );

    useEffect(() => {
        if (!copied) return;
        const timer = setTimeout(() => setCopied(false), COPIED_MS);
        return () => clearTimeout(timer);
    }, [copied]);

    const copy = (text: string) => void copyFilePath(root, path, text).catch(error => onError(errorText(error)));
    const revealInFinder = () => void window.shipwarden.files.reveal(root, path).catch(error => onError(errorText(error)));
    const openInEditor = () => void openInExternalEditor(root, path).catch(error => onError(errorText(error)));

    const openMenu = async (event: MouseEvent) => {
        event.preventDefault();
        const items: ContextMenuItem[] = [
            { id: 'copy-relative-path', label: 'Copy relative path' },
            { id: 'copy-path', label: 'Copy path' },
            { type: 'separator' },
            ...(onRevealInExplorer ? [{ id: 'reveal-explorer', label: 'Reveal in file explorer' }] : []),
            ...(local
                ? [
                      { id: 'reveal-finder', label: 'Reveal in Finder' },
                      { id: 'open-editor', label: editorLabel }
                  ]
                : [])
        ];
        switch (await showContextMenu(items)) {
            case 'copy-relative-path':
                copy(path);
                break;
            case 'copy-path':
                copy(absolute);
                break;
            case 'reveal-explorer':
                onRevealInExplorer?.();
                break;
            case 'reveal-finder':
                revealInFinder();
                break;
            case 'open-editor':
                openInEditor();
                break;
        }
    };

    return (
        <div className="file-path-bar" onContextMenu={openMenu}>
            <span className="file-path" title={absolute}>
                {parts.map((part, index) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: Two folders of a path can have the same name.
                    <Fragment key={index}>
                        <span className="file-path-folder">{part}</span>
                        <ChevronRight size={12} strokeWidth={1.8} className="file-path-separator" aria-hidden />
                    </Fragment>
                ))}
                <span className="file-path-name">{name}</span>
            </span>
            <span className="file-path-actions">
                {canBlame && (
                    <IconButton
                        size="sm"
                        label={keyText(blameVisible ? 'Hide git blame (⌥⌘B)' : 'Show git blame (⌥⌘B)')}
                        active={blameVisible}
                        aria-pressed={blameVisible}
                        disabled={historyShown}
                        icon={<GitCommitHorizontal size={14} strokeWidth={1.6} />}
                        onClick={toggleBlame}
                    />
                )}
                {onToggleHistory && (
                    <IconButton
                        size="sm"
                        label={historyShown ? 'Hide file history' : 'Show file history'}
                        active={historyShown}
                        aria-pressed={historyShown}
                        icon={<History size={14} strokeWidth={1.6} />}
                        onClick={onToggleHistory}
                    />
                )}
                <IconButton
                    size="sm"
                    label={keyText('Copy relative path (⇧⌘C)')}
                    title={copied ? 'Copied' : keyText('Copy relative path (⇧⌘C)')}
                    className={copied ? 'copied' : undefined}
                    icon={copied ? <Check size={14} strokeWidth={1.8} /> : <Copy size={14} strokeWidth={1.6} />}
                    onClick={() => copy(path)}
                />
                {onRevealInExplorer && (
                    <IconButton
                        size="sm"
                        label={keyText('Reveal in file explorer (⇧⌘E)')}
                        icon={<ListTree size={14} strokeWidth={1.6} />}
                        onClick={onRevealInExplorer}
                    />
                )}
                {local && (
                    <>
                        <IconButton
                            size="sm"
                            label={keyText('Reveal in Finder (⌥⌘R)')}
                            icon={<FolderOpen size={14} strokeWidth={1.6} />}
                            onClick={revealInFinder}
                        />
                        <IconButton
                            size="sm"
                            label={keyText(`${editorLabel} (⌥⌘O)`)}
                            icon={<SquareArrowOutUpRight size={14} strokeWidth={1.6} />}
                            onClick={openInEditor}
                        />
                    </>
                )}
            </span>
        </div>
    );
}
