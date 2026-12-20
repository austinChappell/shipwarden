import { useRef, useState } from 'react';
import { FolderDown, LoaderCircle, X } from 'lucide-react';
import { parseRepoId, type RepoRef } from '@shared/github';
import { HOST_CONNECTION_STATE_LABELS } from '@shared/hosts';
import type { HostCloneTarget } from '@shared/projects';
import { parseRepoInput } from '@shared/welcome';
import { useRepoChoices } from '../github/repo-choices';
import { useHostStatuses } from '../hosts/host-queries';
import { errorText } from '../util';
import { CodeFolderInput, useCodeFolderDraft } from './code-folder';
import { radioGroupKeys } from './keyboard';
import { Button, ButtonGroup, Combobox, type ComboboxGroup, IconButton, Input } from './ui';
import { useModal } from './use-modal';

/** "mac": the clone goes into the code folder on this Mac. "host": git clone runs on an SSH host. */
type Place = 'mac' | 'host';

interface Props {
    /** The name of the project that gets the repository. */
    projectName: string;
    onClose(): void;
    /**
     * Clones the repository into the project. With `host`, git clone runs on the SSH host. Resolves true when the
     * repository is in the project.
     */
    onClone(repo: RepoRef, host?: HostCloneTarget): Promise<boolean>;
}

/**
 * The dialog that clones a repository into the active project. The user selects a repository of the GitHub and Azure DevOps
 * accounts in Settings › Code review. Without an account, or when the list does not load, the user types the GitHub repository. The clone goes to <code folder>/<name>.
 * When the code folder is not set, the dialog shows a field for it first. The clone saves the folder.
 * When Settings › Hosts has a host, "Clone to" can select an SSH host and a parent folder on the host. Then `git clone`
 * runs on the host, with the network and the git login of the host. The `project.repo.clone` operation does the same.
 */
export function CloneRepoDialog({ projectName, onClose, onClone }: Props) {
    const dialog = useRef<HTMLDivElement>(null);
    useModal(dialog);
    const [text, setText] = useState('');
    const [selected, setSelected] = useState<string>();
    const [error, setError] = useState<string>();
    const [busy, setBusy] = useState(false);
    const choices = useRepoChoices();
    /** True when the user types the repository, because no account is on or the list did not load. */
    const typed = choices.noProvider || !!choices.error;
    const repo = typed ? parseRepoInput(text) : selected ? parseRepoId(selected) : undefined;
    const codeFolder = useCodeFolderDraft();
    const hosts = useHostStatuses();
    const [place, setPlace] = useState<Place>('mac');
    const [chosenHost, setHostId] = useState<string>();
    // The host list can load after the first render. With one host, the dialog selects it.
    const hostId = chosenHost ?? (hosts.length === 1 ? hosts[0].config.id : undefined);
    const [hostFolder, setHostFolder] = useState('');
    const onHost = place === 'host' && hosts.length > 0;
    const host = onHost ? hosts.find(status => status.config.id === hostId) : undefined;
    const hostConnected = host?.connection === 'connected';
    const parentOnHost = hostFolder.trim().replace(/(.)\/+$/, '$1');
    const hostGroups: ComboboxGroup[] = [
        {
            label: '',
            items: hosts.map(status => ({
                value: status.config.id,
                label: status.config.displayName,
                detail: status.connection === 'connected' ? status.config.alias : HOST_CONNECTION_STATE_LABELS[status.connection]
            }))
        }
    ];
    const ready = !!repo && (onHost ? hostConnected && !!parentOnHost : !!codeFolder.folder);

    const submit = async () => {
        // Enter in a field submits the form, also when the Clone button is off.
        if (busy) return;
        if (!repo) {
            setError(typed ? 'Type a GitHub repository, for example "owner/name" or its address.' : 'Select a repository.');
            return;
        }
        if (onHost && !host) {
            setError('Select a host.');
            return;
        }
        if (onHost && !(parentOnHost === '~' || parentOnHost.startsWith('~/') || parentOnHost.startsWith('/'))) {
            setError('Type the absolute path of the folder on the host, for example ~/src or /home/me/src.');
            return;
        }
        setBusy(true);
        setError(undefined);
        try {
            if (onHost && host) {
                if (await onClone(repo, { host: host.config.id, folder: parentOnHost })) onClose();
                return;
            }
            await codeFolder.commit();
            if (await onClone(repo)) onClose();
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
                aria-labelledby="clone-repo-title"
                onKeyDown={event => event.key === 'Escape' && !busy && onClose()}
            >
                <header className="modal-header">
                    <FolderDown size={16} strokeWidth={1.8} />
                    <h2 id="clone-repo-title">Clone a repository</h2>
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
                    {hosts.length > 0 && (
                        <div className="run-field">
                            <span className="setting-label">Clone to</span>
                            <ButtonGroup className="new-worktree-mode" role="radiogroup" label="Clone to" onKeyDown={radioGroupKeys}>
                                {(['mac', 'host'] as const).map(value => (
                                    <Button
                                        key={value}
                                        role="radio"
                                        aria-checked={place === value}
                                        disabled={busy}
                                        onClick={() => {
                                            setPlace(value);
                                            setError(undefined);
                                        }}
                                    >
                                        {value === 'mac' ? 'This Mac' : 'SSH host'}
                                    </Button>
                                ))}
                            </ButtonGroup>
                        </div>
                    )}
                    {onHost && (
                        <>
                            <div className="run-field">
                                <span className="setting-label">Host</span>
                                <Combobox
                                    className="new-worktree-base"
                                    value={hostId}
                                    groups={hostGroups}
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
                            <label className="run-field" htmlFor="clone-repo-host-folder">
                                <span className="setting-label">Folder on the host</span>
                            </label>
                            <Input
                                id="clone-repo-host-folder"
                                value={hostFolder}
                                placeholder="~/src"
                                spellCheck={false}
                                disabled={busy}
                                onChange={event => {
                                    setHostFolder(event.target.value);
                                    setError(undefined);
                                }}
                            />
                            {host && !hostConnected && (
                                <p className="panel-note">
                                    The host is {HOST_CONNECTION_STATE_LABELS[host.connection].toLowerCase()}. Clone the repository when it is connected.
                                </p>
                            )}
                        </>
                    )}
                    {!onHost && codeFolder.needed && (
                        <>
                            <label className="run-field" htmlFor="clone-repo-folder">
                                <span className="setting-label">Code folder</span>
                            </label>
                            <p className="panel-note">
                                Choose the folder for your code first. Each clone goes into a new folder in it. You can change it later in Settings › Worktrees.
                            </p>
                            <CodeFolderInput draft={codeFolder} id="clone-repo-folder" disabled={busy} />
                        </>
                    )}
                    {typed ? (
                        <>
                            <label className="run-field" htmlFor="clone-repo-input">
                                <span className="setting-label">GitHub repository</span>
                            </label>
                            <Input
                                id="clone-repo-input"
                                autoFocus={!codeFolder.needed}
                                value={text}
                                placeholder="owner/name or https://github.com/owner/name"
                                spellCheck={false}
                                aria-describedby="clone-repo-help"
                                aria-invalid={!!error}
                                disabled={busy}
                                onChange={event => setText(event.target.value)}
                            />
                            <p className="panel-note">
                                {choices.error
                                    ? `ShipWarden cannot load your repositories. ${errorText(choices.error)}`
                                    : 'Connect a GitHub or Azure DevOps account in Settings › Code review to select from your repositories.'}
                            </p>
                        </>
                    ) : (
                        <div className="run-field">
                            <span className="setting-label">Repository</span>
                            <Combobox
                                className="new-worktree-base"
                                value={selected}
                                groups={choices.groups}
                                onChange={value => {
                                    setSelected(value);
                                    setError(undefined);
                                }}
                                placeholder={choices.loading ? 'Loading repositories…' : 'Select a repository'}
                                searchPlaceholder="Search repositories"
                                disabled={busy || choices.loading}
                                title="Repository"
                            />
                        </div>
                    )}
                    <p id="clone-repo-help" className="panel-note">
                        {onHost ? (
                            <>
                                {parentOnHost ? (
                                    <>
                                        The clone goes to <code>{`${parentOnHost}/${repo?.name ?? '<name>'}`}</code> on the host.{' '}
                                    </>
                                ) : null}
                                The host runs <code>git clone</code> with its network and its git login.{' '}
                            </>
                        ) : codeFolder.folder ? (
                            <>
                                The clone goes to <code>{`${codeFolder.folder}/${repo?.name ?? '<name>'}`}</code>.{' '}
                            </>
                        ) : null}
                        The repository goes into the project “{projectName}”.
                    </p>
                    {busy && (
                        <p className="panel-note">
                            <LoaderCircle size={11} className="spin" /> {onHost ? 'The host is cloning the repository.' : 'ShipWarden clones the repository.'} A
                            large repository can take a few minutes.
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
                        disabled={busy || !ready}
                    >
                        Clone
                    </Button>
                </footer>
            </div>
        </div>
    );
}
