import { useState, useSyncExternalStore } from 'react';
import { CircleAlert } from 'lucide-react';
import { documents } from '../editor/documents';
import { errorText } from '../util';
import { Button } from './ui';

interface Props {
    root: string;
    path: string;
    /** True while the host is not connected. The buttons then do nothing. */
    offline: boolean;
    onError(message: string): void;
}

const subscribe = (listener: () => void) => documents.onConflictChange(listener);

/**
 * Tells the user that ShipWarden did not save the file, because the file changed on the SSH host after the editor read
 * it. The user keeps one of the two versions.
 */
export function SaveConflictBanner({ root, path, offline, onError }: Props) {
    const conflict = useSyncExternalStore(subscribe, () => documents.conflictOf(root, path));
    const [busy, setBusy] = useState(false);
    if (!conflict) return null;

    const run = async (action: () => Promise<void>) => {
        setBusy(true);
        try {
            await action();
        } catch (error) {
            onError(errorText(error));
        } finally {
            setBusy(false);
        }
    };
    return (
        <div className="editor-server-banner failed" role="alert">
            <CircleAlert size={14} strokeWidth={1.8} />
            <span className="editor-server-text">
                <strong>Not saved.</strong>{' '}
                {conflict.deleted
                    ? 'The file does not exist on the host now. Your text stays in the editor.'
                    : 'The file changed on the host after you opened it. Your text stays in the editor.'}
            </span>
            {!conflict.deleted && (
                <Button
                    size="sm"
                    disabled={busy || offline}
                    title="Replace your text with the file on the host. Undo gives your text again."
                    onClick={() => void run(() => documents.loadFromDisk(root, path))}
                >
                    Load host version
                </Button>
            )}
            <Button
                size="sm"
                disabled={busy || offline}
                title={conflict.deleted ? 'Make the file again with your text.' : 'Replace the file on the host with your text.'}
                onClick={() => void run(() => documents.overwrite(root, path))}
            >
                {conflict.deleted ? 'Save again' : 'Overwrite'}
            </Button>
        </div>
    );
}
