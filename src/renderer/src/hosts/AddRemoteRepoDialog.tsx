import { useRef, useState } from 'react';
import { LoaderCircle, Server, X } from 'lucide-react';
import { HOST_CONNECTION_STATE_LABELS } from '@shared/hosts';
import { workspacePath } from '@shared/workspace-path';
import { Button, Combobox, IconButton, Input, type ComboboxGroup } from '../components/ui';
import { useModal } from '../components/use-modal';
import { errorText } from '../util';
import { useHostStatuses } from './host-queries';

interface Props {
    /** The name of the project that gets the repository. */
    projectName: string;
    onClose(): void;
    /** Adds the folder to the project. `folder` is a `sw-ssh://` URI. Throws the error of the main process. */
    onAdd(folder: string): Promise<unknown>;
}

/**
 * The dialog that adds a folder on an SSH host to the active project (`docs/ssh-hosts-design.md`, user story 2). The
 * user selects a host of Settings › Hosts and types the absolute path on the host. The host finds the repository of
 * the folder. The `project.repo.add` operation does the same.
 */
export function AddRemoteRepoDialog({ projectName, onClose, onAdd }: Props) {
    const dialog = useRef<HTMLDivElement>(null);
    useModal(dialog);
    const hosts = useHostStatuses();
    const [hostId, setHostId] = useState<string | undefined>(() => (hosts.length === 1 ? hosts[0].config.id : undefined));
    const [path, setPath] = useState('');
    const [error, setError] = useState<string>();
    const [busy, setBusy] = useState(false);
    const host = hosts.find(status => status.config.id === hostId);
    const folder = path.trim().replace(/(.)\/+$/, '$1');
    const groups: ComboboxGroup[] = [
        {
            label: '',
            items: hosts.map(status => ({
                value: status.config.id,
                label: status.config.displayName,
                detail: status.connection === 'connected' ? status.config.alias : HOST_CONNECTION_STATE_LABELS[status.connection]
            }))
        }
    ];
    const connected = host?.connection === 'connected';

    const submit = async () => {
        if (busy || !host) return;
        if (!folder.startsWith('/')) {
            setError('Type the absolute path of the folder on the host, for example /home/me/src/api.');
            return;
        }
        setBusy(true);
        setError(undefined);
        try {
            await onAdd(workspacePath({ host: host.config.id, path: folder }));
            onClose();
        } catch (err) {
            setError(errorText(err));
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="modal-backdrop" onMouseDown={event => event.target === event.currentTarget && !busy && onClose()}>
            <div
                ref={dialog}
                className="modal clone-repo-dialog"
                role="dialog"
                aria-modal="true"
                aria-labelledby="remote-repo-title"
                onKeyDown={event => event.key === 'Escape' && !busy && onClose()}
            >
                <header className="modal-header">
                    <Server size={16} strokeWidth={1.8} />
                    <h2 id="remote-repo-title">Add a folder on a host</h2>
                    <span className="header-spacer" />
                    <IconButton icon={<X size={15} strokeWidth={1.8} />} label="Close" onClick={onClose} disabled={busy} />
                </header>
                <form
                    className="modal-body"
                    onSubmit={event => {
                        event.preventDefault();
                        void submit();
                    }}
                >
                    <div className="run-field">
                        <span className="setting-label">Host</span>
                        <Combobox
                            className="new-worktree-base"
                            value={hostId}
                            groups={groups}
                            onChange={value => {
                                setHostId(value);
                                setError(undefined);
                            }}
                            placeholder="Select a host"
                            searchPlaceholder="Search hosts"
                            disabled={busy}
                            title="Host"
                        />
                    </div>
                    <label className="run-field" htmlFor="remote-repo-path">
                        <span className="setting-label">Folder on the host</span>
                    </label>
                    <Input
                        id="remote-repo-path"
                        autoFocus
                        value={path}
                        placeholder="/home/me/src/api"
                        spellCheck={false}
                        aria-describedby="remote-repo-help"
                        aria-invalid={!!error}
                        disabled={busy}
                        onChange={event => {
                            setPath(event.target.value);
                            setError(undefined);
                        }}
                    />
                    <p id="remote-repo-help" className="panel-note">
                        A folder in a git repository adds the repository. A folder without git goes into the project as it is. The repository goes into the
                        project “{projectName}”.
                    </p>
                    {host && !connected && (
                        <p className="panel-note">
                            The host is {HOST_CONNECTION_STATE_LABELS[host.connection].toLowerCase()}. Add the folder when it is connected.
                        </p>
                    )}
                    {error && (
                        <div className="form-error" role="alert">
                            {error}
                        </div>
                    )}
                </form>
                <footer className="modal-footer">
                    <Button onClick={onClose} disabled={busy}>
                        Cancel
                    </Button>
                    <Button
                        variant="primary"
                        icon={busy && <LoaderCircle size={13} className="spin" />}
                        onClick={() => void submit()}
                        disabled={busy || !connected || !folder}
                    >
                        Add
                    </Button>
                </footer>
            </div>
        </div>
    );
}
