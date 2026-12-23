import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { MAX_TEXT_FILE_SIZE, type FileInfo } from '@shared/file-types';
import { parentPath } from '@shared/files';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import { documents } from '../editor/documents';
import { cachedFileInfo, cacheFileInfo } from '../files/file-queries';
import { offlineFileText } from '../files/offline-text';
import { useFolderVersion } from '../files/use-file-changes';
import { HostOfflineNotice } from '../hosts/HostOfflineNotice';
import { useOfflineHost } from '../hosts/host-queries';
import { EditorView } from './EditorView';
import { FileHistoryView } from './FileHistoryView';
import { FilePathBar } from './FilePathBar';
import { MarkdownFileView } from './MarkdownFileView';
import { ImageView, MediaPlayerView, PdfView, UnsupportedFileView } from './MediaView';
import { SaveConflictBanner } from './SaveConflictBanner';

type Props = ComponentProps<typeof MarkdownFileView> & {
    /** Shows the file in the file explorer of the right panel. */
    onRevealInExplorer?(): void;
};

/**
 * Shows a file in the view for its kind: the editor for text, the editor and a preview for Markdown, a viewer for
 * images, PDF, audio and video, and a panel for binary files. The main process tells the kind (`files.info`).
 * While the host of a remote worktree is not connected, the view keeps the open file and does not save it.
 */
export function FileView({ onRevealInExplorer, ...props }: Props) {
    const { root, path, onError, revealLine, revealNonce } = props;
    const { info, failure, version } = useFileInfo(root, path);
    /** The history of the file shows in place of the file. `commit` is the selected commit. */
    const [history, setHistory] = useState<{ commit?: string }>();
    const offline = useOfflineHost(root);
    const [imageLoaded, setImageLoaded] = useState(false);
    const text = info?.kind === 'text' || info?.kind === 'markdown';

    // A search result or a definition must show its line, so the file must show.
    // biome-ignore lint/correctness/useExhaustiveDependencies: A new revealNonce shows the file again for the same line.
    useEffect(() => {
        if (revealLine) setHistory(undefined);
    }, [revealLine, revealNonce]);

    const showHistory = (commit?: string) => setHistory({ commit });
    return (
        <div className="file-view">
            <FilePathBar
                root={root}
                path={path}
                onError={onError}
                onRevealInExplorer={onRevealInExplorer}
                canBlame={text}
                historyShown={history !== undefined}
                onToggleHistory={() => setHistory(current => (current ? undefined : {}))}
            />
            {offline && (
                <HostOfflineNotice host={offline} inline>
                    {offlineFileText(info, text ? documents.get(root, path) !== undefined : imageLoaded)}
                </HostOfflineNotice>
            )}
            {isRemoteWorkspacePath(root) && <SaveConflictBanner root={root} path={path} offline={!!offline} onError={onError} />}
            <div className="file-view-body">
                {/* The file stays loaded under the history, so the editor keeps its state. */}
                <div className="file-view-layer" hidden={history !== undefined}>
                    <FileBody
                        {...props}
                        info={info}
                        failure={failure}
                        version={version}
                        offline={!!offline}
                        onImageLoaded={setImageLoaded}
                        onShowHistory={showHistory}
                    />
                </div>
                {history && <FileHistoryView root={root} path={path} commit={history.commit} />}
            </div>
        </div>
    );
}

/** Reads the information of the file again after each change of its folder. */
function useFileInfo(root: string, path: string) {
    const [info, setInfo] = useState<FileInfo | undefined>(() => cachedFileInfo(root, path));
    const [failure, setFailure] = useState<string>();
    const version = useFolderVersion(root, () => [parentPath(path)]);
    const loaded = useRef(info !== undefined);

    // biome-ignore lint/correctness/useExhaustiveDependencies: A new folder version reads the file information again.
    useEffect(() => {
        let current = true;
        window.shipwarden.files.info(root, path).then(
            next => {
                if (!current) return;
                loaded.current = true;
                setFailure(undefined);
                cacheFileInfo(root, path, next);
                // Keep the same object when nothing changed, so the view does not render again.
                setInfo(previous => (previous && previous.size === next.size && previous.kind === next.kind ? previous : next));
            },
            error => {
                // After the first load, a failure usually means that the file was deleted. Keep the last view.
                if (!current || loaded.current) return;
                setFailure((error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
            }
        );
        return () => {
            current = false;
        };
    }, [root, path, version]);

    return { info, failure, version };
}

type BodyProps = ComponentProps<typeof MarkdownFileView> & {
    info?: FileInfo;
    failure?: string;
    version: number;
    offline: boolean;
    onImageLoaded(loaded: boolean): void;
};

/** The view for the kind of the file, under the path bar. */
function FileBody({ info, failure, version, offline, onImageLoaded, ...props }: BodyProps) {
    const { root, path, onError } = props;
    if (failure) {
        return (
            <div className="editor">
                <div className="editor-failure">{failure}</div>
            </div>
        );
    }
    if (!info) {
        return null;
    }
    const fileProps = { root, path, info, version, offline, onError };
    switch (info.kind) {
        case 'image':
            return <ImageView {...fileProps} onLoaded={onImageLoaded} />;
        case 'pdf':
            return <PdfView {...fileProps} />;
        case 'audio':
        case 'video':
            return <MediaPlayerView {...fileProps} />;
        case 'binary':
            return <UnsupportedFileView {...fileProps} reason="binary" />;
        case 'markdown':
            return info.size > MAX_TEXT_FILE_SIZE ? <UnsupportedFileView {...fileProps} reason="large" /> : <MarkdownFileView {...props} />;
        default:
            return info.size > MAX_TEXT_FILE_SIZE ? <UnsupportedFileView {...fileProps} reason="large" /> : <EditorView {...props} />;
    }
}
