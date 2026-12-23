import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, Info, LoaderCircle, Plus, RefreshCw, SquareTerminal, TriangleAlert } from 'lucide-react';
import {
    APP_TOOLS_LABEL,
    HOST_CONNECTION_STATE_LABELS,
    hostCheckLabel,
    isSshAlias,
    type HostCheck,
    type HostConnectionState,
    type HostFacts,
    type HostStatus,
    type PreflightProblem
} from '@shared/hosts';
import type { TerminalSession, TerminalSettings } from '@shared/terminal';
import { hostListKey } from '../hosts/host-queries';
import { keyRoots } from '../query-client';
import { errorText, optionalErrorText } from '../util';
import { confirmDialog } from './ConfirmDialog';
import { CopyButton } from './CopyButton';
import { SettingsGroup, SettingsRow } from './settings-ui';
import { TerminalView } from './TerminalView';
import { Button, Chip, Combobox, Switch, type ChipTone, type ComboboxGroup } from './ui';

const api = window.shipwarden.hosts;

/** The query keys of the hosts and of the suggestions of `~/.ssh/config`. App writes each change of the hosts into the list. */
const listKey = hostListKey;
const suggestionsKey = [...keyRoots.hosts, 'suggestions'];

interface Props {
    /** The terminal settings for the login terminal of "Connect in terminal". */
    terminal?: TerminalSettings;
}

function checkTone(check: HostCheck): ChipTone {
    if (check.state === 'checking') return 'pending';
    if (check.state === 'done' && check.preflight.ok) return 'success';
    if (check.state === 'unchecked') return 'neutral';
    return 'danger';
}

const CONNECTION_TONES: Record<HostConnectionState, ChipTone> = {
    connecting: 'pending',
    connected: 'success',
    reconnecting: 'pending',
    offline: 'neutral'
};

/** A short line with the facts of a host, for example "Linux x86_64 · glibc 2.35 · git 2.34.1 · claude, codex". */
function factsLine(facts: HostFacts): string {
    const parts = [`${facts.os} ${facts.machine}`.trim()];
    if (facts.libc.kind !== 'unknown') parts.push(`${facts.libc.kind}${facts.libc.version ? ` ${facts.libc.version}` : ''}`);
    if (facts.gitVersion) parts.push(`git ${facts.gitVersion}`);
    if (facts.agents.length) parts.push(facts.agents.join(', '));
    return parts.join(' · ');
}

function ProblemIcon({ level }: { level: PreflightProblem['level'] }) {
    if (level === 'error') return <CircleAlert size={13} strokeWidth={2} className="host-problem-icon danger" />;
    if (level === 'warning') return <TriangleAlert size={13} strokeWidth={2} className="host-problem-icon warning" />;
    return <Info size={13} strokeWidth={2} className="host-problem-icon note" />;
}

/** One result of the check: the reason, and the command that corrects it. */
function Problem({ problem }: { problem: PreflightProblem }) {
    return (
        <div className="host-problem">
            <ProblemIcon level={problem.level} />
            <div className="host-problem-text">
                <span>{problem.message}</span>
                {problem.command && (
                    <span className="host-command">
                        <code>{problem.command}</code>
                        <CopyButton text={problem.command} title="Copy the command" size={12} />
                    </span>
                )}
            </div>
        </div>
    );
}

/** The local terminal of "Connect in terminal". The session ends by itself when the SSH master is ready. */
function LoginTerminal({ sessionId, known, settings }: { sessionId: string; known: TerminalSession | undefined; settings: TerminalSettings }) {
    const [session, setSession] = useState<TerminalSession | undefined>(known);
    useEffect(() => {
        if (known) {
            setSession(known);
            return;
        }
        // The page opened again while the login runs. The session list has the session.
        let live = true;
        void window.shipwarden.terminals.list().then(list => {
            if (live) setSession(list.find(item => item.id === sessionId));
        });
        return () => {
            live = false;
        };
    }, [sessionId, known]);
    if (!session) return null;
    return (
        <div className="host-login">
            <div className="settings-row-description">
                Accept the host key, or type the password or the code. This terminal closes when the connection is ready.
            </div>
            <div className="host-login-terminal">
                <TerminalView session={session} settings={settings} />
            </div>
        </div>
    );
}

interface HostRowProps {
    status: HostStatus;
    terminal?: TerminalSettings;
    loginSession: TerminalSession | undefined;
    onList(list: HostStatus[]): void;
    onLogin(session: TerminalSession): void;
}

/** One host: its states, the result of the check with the fixes, agent forwarding, and Remove. */
function HostRow({ status, terminal, loginSession, onList, onLogin }: HostRowProps) {
    const { config, check } = status;
    const [error, setError] = useState<string>();
    const run = async (action: () => Promise<HostStatus[] | undefined>) => {
        setError(undefined);
        try {
            const list = await action();
            if (list) onList(list);
        } catch (err) {
            setError(errorText(err));
        }
    };
    const remove = async () => {
        const ok = await confirmDialog({
            title: `Remove "${config.displayName}"?`,
            message: 'ShipWarden stops the connection and removes the host from the list. The runtime, the worktrees, and the running agents stay on the host.',
            confirmLabel: 'Remove',
            danger: true
        });
        if (ok) await run(() => api.remove(config.id));
    };
    const setForwarding = async (on: boolean) => {
        if (
            on &&
            !(await confirmDialog({
                title: 'Forward your SSH agent?',
                message:
                    'ShipWarden then forwards the SSH agent of this Mac on its connection to the host. The agents and the shells in remote tabs can use your keys, for example for git fetch and git push. Each program that they start can use your keys too.\n\nRoot on the host can also use your keys while ShipWarden is connected. Turn this on only for a host that you trust.',
                confirmLabel: 'Forward agent'
            }))
        )
            return;
        await run(() => api.setAgentForwarding(config.id, on));
    };
    const setCommand = async (on: boolean) => {
        if (
            on &&
            !(await confirmDialog({
                title: 'Turn on the app tools?',
                message:
                    'Then the agents on the host can use the app tools of ShipWarden (plan_*, task_*, agent_*, and the others), and each process on the host can use the shipwarden command. A read asks nothing, so the host can read the data of all projects: the agents with their prompts and messages, the worktrees, the projects, the plans and their chats, the PR groups, the tasks, the pull requests of your projects, and the automations. A change asks you first.\n\nOther processes of the same user and root on the host can read the MCP config and the command config, so they can do the same while ShipWarden is connected. Turn this on only for a host that you trust.',
                confirmLabel: 'Turn on'
            }))
        )
            return;
        await run(() => api.setAppTools(config.id, on));
    };
    const connectInTerminal = () =>
        run(async () => {
            onLogin(await api.connectInTerminal(config.id));
            return undefined;
        });

    const checking = check.state === 'checking';
    // The app connects only to a host with a good check. So the connection state matters only then.
    const connects = config.architecture !== undefined;
    const problems = check.state === 'done' ? check.preflight.problems : [];
    const showsConnectError = connects && !!status.connectionError && status.connection !== 'connected' && !checking;
    // A good check does not stop a later login prompt: for example, the SSH master stopped while the Mac was asleep.
    const showsConnectInTerminal =
        (check.state === 'failed' && check.connectInTerminal) || (showsConnectError && check.state !== 'failed' && !!status.connectionNeedsTerminal);
    return (
        <div className="host-row">
            <div className="host-row-header">
                <span className="connection-name">{config.displayName}</span>
                {config.displayName !== config.alias && <span className="host-alias">{config.alias}</span>}
                <Chip tone={checkTone(check)} icon={checking ? <LoaderCircle size={12} className="spin" /> : undefined}>
                    {hostCheckLabel(check)}
                </Chip>
                {connects && <Chip tone={CONNECTION_TONES[status.connection]}>{HOST_CONNECTION_STATE_LABELS[status.connection]}</Chip>}
                <span className="host-row-meta">{check.state === 'done' ? factsLine(check.preflight.facts) : ''}</span>
                <Button size="sm" icon={<RefreshCw size={12} />} disabled={checking} onClick={() => void run(() => api.check(config.id))}>
                    Check again
                </Button>
                <Button size="sm" variant="danger" onClick={() => void remove()}>
                    Remove
                </Button>
            </div>
            {check.state === 'failed' && (
                <div className="host-problem">
                    <CircleAlert size={13} strokeWidth={2} className="host-problem-icon danger" />
                    <div className="host-problem-text">
                        <span>{check.error}</span>
                    </div>
                </div>
            )}
            {problems.map(problem => (
                <Problem key={problem.code} problem={problem} />
            ))}
            {showsConnectError && (
                <div className="host-problem">
                    <TriangleAlert size={13} strokeWidth={2} className="host-problem-icon warning" />
                    <div className="host-problem-text">
                        <span>{status.connectionError}</span>
                    </div>
                </div>
            )}
            {showsConnectInTerminal && !status.loginSessionId && (
                <div className="host-row-actions">
                    <Button size="sm" icon={<SquareTerminal size={12} />} onClick={() => void connectInTerminal()}>
                        Connect in terminal
                    </Button>
                </div>
            )}
            {status.loginSessionId && terminal && <LoginTerminal sessionId={status.loginSessionId} known={loginSession} settings={terminal} />}
            <SettingsRow
                label="Forward the SSH agent"
                description="ShipWarden forwards the SSH agent of this Mac on its connection. The agents and the shells in remote tabs can use your keys, for example for git push. Root on the host can use them too while ShipWarden is connected."
                control={
                    <Switch
                        checked={config.settings.agentForwarding}
                        title={config.settings.agentForwarding ? 'On' : 'Off'}
                        onChange={on => void setForwarding(on)}
                    />
                }
            />
            <SettingsRow
                label={APP_TOOLS_LABEL}
                description="The agents on the host can use the app tools of ShipWarden, and agents and shells can use the shipwarden command. A read asks nothing, so the host can read the data of all projects, for example the prompts of the agents, the tasks, and the chats. A change asks you first. Off: the agents keep only the tools of their own worktree. It is off for a host that you added before this version."
                control={<Switch checked={config.settings.appTools} title={config.settings.appTools ? 'On' : 'Off'} onChange={on => void setCommand(on)} />}
            />
            {error && <div className="form-error">{error}</div>}
        </div>
    );
}

/**
 * Settings › Hosts (`docs/ssh-hosts-design.md`, sections 2 and 5): the Linux machines that run remote worktrees over
 * SSH. The main process sends each change of a host, and the page writes it into the cache.
 */
export function HostsSettings({ terminal }: Props) {
    const queryClient = useQueryClient();
    const listQuery = useQuery({ queryKey: listKey, queryFn: () => api.list(), staleTime: Infinity });
    const suggestionsQuery = useQuery({ queryKey: suggestionsKey, queryFn: () => api.suggestions(), staleTime: 0 });
    const [alias, setAlias] = useState<string>();
    /** The sessions of "Connect in terminal" that this page started, so the terminal shows at once. */
    const [logins, setLogins] = useState<Record<string, TerminalSession>>({});

    const setList = (list: HostStatus[]) => queryClient.setQueryData(listKey, list);

    const addMutation = useMutation({
        mutationFn: (value: string) => api.add({ alias: value }),
        onSuccess: (list, value) => {
            setList(list);
            setAlias(undefined);
            queryClient.setQueryData<string[]>(suggestionsKey, current => current?.filter(item => item !== value));
        }
    });

    const hosts = listQuery.data ?? [];
    const groups: ComboboxGroup[] = useMemo(
        () => [{ label: '', items: (suggestionsQuery.data ?? []).map(value => ({ value, label: value, detail: '~/.ssh/config' })) }],
        [suggestionsQuery.data]
    );
    const error = optionalErrorText(addMutation.error ?? listQuery.error);

    return (
        <>
            <SettingsGroup
                title="Add a host"
                description={
                    <>
                        Run worktrees and agents on a Linux machine over SSH. ShipWarden uses your <code>~/.ssh/config</code>, your SSH agent, and your known
                        hosts. It installs a small runtime in <code>~/.shipwarden/host</code> on the host and needs no root.
                    </>
                }
                card
            >
                <SettingsRow label="Host" description="An alias of ~/.ssh/config, user@host, or user@host:port.">
                    <div className="host-add-row">
                        <Combobox
                            className="host-add-combobox"
                            value={alias}
                            groups={groups}
                            onChange={setAlias}
                            onOpen={() => void suggestionsQuery.refetch()}
                            placeholder="Select or type a host"
                            searchPlaceholder="Alias or user@host:port"
                            customValue={query => (isSshAlias(query) ? query.trim() : undefined)}
                            aria-label="SSH host"
                        />
                        <Button
                            variant="primary"
                            icon={addMutation.isPending ? <LoaderCircle size={13} className="spin" /> : <Plus size={13} />}
                            disabled={!alias || addMutation.isPending}
                            onClick={() => alias && addMutation.mutate(alias)}
                        >
                            Add host
                        </Button>
                    </div>
                </SettingsRow>
                {error && (
                    <div className="settings-row">
                        <div className="form-error">{error}</div>
                    </div>
                )}
            </SettingsGroup>
            <SettingsGroup
                title="Hosts"
                description="ShipWarden checks each host, and connects when the check is good. The agents continue to run on the host when this Mac sleeps. While a host is connected and its app tools are on, the agents and the shipwarden command on the host can read the data of ShipWarden without a question: the agents with their prompts and messages, the worktrees, the projects, the plans and their chats, the PR groups, the tasks, the pull requests of your projects, and the automations. A change asks you first. Connect only a host that you trust."
                card
            >
                {listQuery.isSuccess && hosts.length === 0 && <div className="settings-row-description device-empty">No hosts yet. Add a host above.</div>}
                {hosts.map(status => (
                    <HostRow
                        key={status.config.id}
                        status={status}
                        terminal={terminal}
                        loginSession={status.loginSessionId ? logins[status.loginSessionId] : undefined}
                        onList={setList}
                        onLogin={session => setLogins(current => ({ ...current, [session.id]: session }))}
                    />
                ))}
            </SettingsGroup>
        </>
    );
}
