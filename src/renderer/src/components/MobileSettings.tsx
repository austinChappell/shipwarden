import { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { BellRing, CircleCheck, Copy, LoaderCircle, Smartphone, TriangleAlert } from 'lucide-react';
import { cleanRelayUrl, DEFAULT_PUSH_RELAY_URL, type PairingOffer, type RemoteStatus } from '@shared/remote';
import type { AppSettings } from '@shared/settings';
import { errorText } from '../util';
import { confirmDialog } from './ConfirmDialog';
import { SettingsGroup, SettingsRow } from './settings-ui';
import { Button, Input, Switch } from './ui';
import { formatAgo } from '@shared/format';

interface Props {
    settings: AppSettings;
    onSave(change: Partial<AppSettings>): Promise<void>;
}

const api = window.shipwarden.remote;

/** The App Store page of the ShipWarden iPhone app. */
const APP_STORE_URL = 'https://apps.apple.com/us/app/shipwarden/id6832160464';

function since(time: number | undefined): string {
    if (!time) return 'never';
    return formatAgo(new Date(time).toISOString());
}

/** Shows a QR code for a link. The code is dark on a light background in each theme, so the camera can read it. */
function QrCode({ value, className }: { value: string; className?: string }) {
    const [svg, setSvg] = useState('');
    useEffect(() => {
        void QRCode.toString(value, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }).then(setSvg);
    }, [value]);
    // biome-ignore lint/security/noDangerouslySetInnerHtml: the qrcode library makes this SVG from the link.
    return <div className={className ? `pairing-qr ${className}` : 'pairing-qr'} dangerouslySetInnerHTML={{ __html: svg }} />;
}

/** Shows the QR code of the App Store page, so the user can install the iPhone app. */
function AppStoreCode() {
    return (
        <div className="pairing">
            <QrCode value={APP_STORE_URL} className="app-store-qr" />
            <div className="pairing-text">
                <ol>
                    <li>Scan this code with the Camera app on your iPhone.</li>
                    <li>Install the ShipWarden app from the App Store.</li>
                    <li>Select “Pair a phone” below and scan the pairing code with the app.</li>
                </ol>
            </div>
        </div>
    );
}

/** Shows the pairing QR code, and the time until the code stops. */
function PairingCode({ offer, onRenew, onClose }: { offer: PairingOffer; onRenew(): void; onClose(): void }) {
    const [now, setNow] = useState(Date.now());
    const [copied, setCopied] = useState(false);
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, []);
    const left = Math.max(0, Math.round((offer.expiresAt - now) / 1000));
    const copy = async () => {
        await navigator.clipboard.writeText(offer.link);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
    };
    return (
        <div className="pairing">
            <QrCode value={offer.link} className={left === 0 ? 'expired' : undefined} />
            <div className="pairing-text">
                <ol>
                    <li>Open the ShipWarden app on your iPhone.</li>
                    <li>
                        Tap <strong>Pair with a Mac</strong> and scan this code. You can also scan it with the Camera app.
                    </li>
                    <li>The phone must be on the same network as this Mac, or on the same VPN, for example Tailscale.</li>
                </ol>
                {left > 0 ? (
                    <p className="panel-note">
                        The code works one time. It stops in {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}.
                    </p>
                ) : (
                    <p className="panel-note">The code stopped. Make a new code.</p>
                )}
                <div className="pairing-actions">
                    <Button icon={copied ? <CircleCheck size={13} /> : <Copy size={13} />} onClick={() => void copy()}>
                        {copied ? 'Copied' : 'Copy link'}
                    </Button>
                    <Button onClick={onRenew}>New code</Button>
                    <Button onClick={onClose}>Close</Button>
                </div>
            </div>
        </div>
    );
}

/**
 * The phone connection: a switch for the HTTPS server, the pairing QR code and the paired phones.
 * The phone app shows the agents, their screens and the pull requests, and sends replies to the agents.
 */
export function MobileSettings({ settings, onSave }: Props) {
    const remote = settings.remote;
    const [status, setStatus] = useState<RemoteStatus>();
    const [offer, setOffer] = useState<PairingOffer>();
    const [port, setPort] = useState(String(remote.port));
    const [error, setError] = useState<string>();
    const [saving, setSaving] = useState(false);
    const [paired, setPaired] = useState<string>();
    const [relayUrl, setRelayUrl] = useState(remote.relayUrl === DEFAULT_PUSH_RELAY_URL ? '' : remote.relayUrl);
    const [pushTest, setPushTest] = useState<{ ok: boolean; text: string }>();
    const [testingPush, setTestingPush] = useState(false);
    const deviceCount = useRef<number | undefined>(undefined);

    const load = useCallback(() => {
        api.status().then(
            next => {
                // A new device while the QR code shows: the pairing worked.
                if (deviceCount.current !== undefined && next.devices.length > deviceCount.current) {
                    setOffer(undefined);
                    setPaired(next.devices[next.devices.length - 1]?.name);
                }
                deviceCount.current = next.devices.length;
                setStatus(next);
            },
            err => setError(errorText(err))
        );
    }, []);
    useEffect(() => {
        load();
        const stop = api.onChanged(load);
        // The "last seen" times change without an event.
        const timer = setInterval(load, 30_000);
        return () => {
            stop();
            clearInterval(timer);
        };
    }, [load]);
    useEffect(() => setPort(String(remote.port)), [remote.port]);
    useEffect(() => setRelayUrl(remote.relayUrl === DEFAULT_PUSH_RELAY_URL ? '' : remote.relayUrl), [remote.relayUrl]);
    // The pairing code stops when the page closes.
    useEffect(() => () => void api.cancelPairing(), []);

    const save = async (change: Partial<AppSettings['remote']>) => {
        setError(undefined);
        setSaving(true);
        try {
            await onSave({ remote: { ...remote, ...change } });
            if (change.enabled === false) setOffer(undefined);
        } catch (err) {
            setError(errorText(err));
        } finally {
            setSaving(false);
            load();
        }
    };
    const toggleKeepRunning = async (on: boolean) => {
        if (
            on &&
            !(await confirmDialog({
                title: 'Run a background helper?',
                message:
                    'ShipWarden adds a launch agent to ~/Library/LaunchAgents. The helper starts at login and runs the phone connection while ShipWarden is closed.\n\nWhile ShipWarden is closed, the helper also connects to the hosts of Settings › Hosts with your SSH keys, and stays connected. Each paired phone can then read the screens of the agents on these hosts and type to them. A phone with “Start agents” on can start agents there. The automations and the task queue can also start agents there when “Run while ShipWarden is closed” is on. The helper does not forward your SSH agent. You can turn off only the access to the hosts below this setting.\n\nTurn this setting off to remove the helper.',
                confirmLabel: 'Add helper'
            }))
        )
            return;
        // The dialog names the SSH connections, so "Add helper" permits them too.
        await save({ keepRunning: on, connectHosts: on });
    };
    const toggleConnectHosts = async (on: boolean) => {
        if (
            on &&
            !(await confirmDialog({
                title: 'Connect to your SSH hosts while ShipWarden is closed?',
                message:
                    'The background helper then connects to the hosts of Settings › Hosts with your SSH keys. It connects after login and when ShipWarden closes, and stays connected while ShipWarden is closed. It does not forward your SSH agent.\n\nEach paired phone can then read the screens of the agents on these hosts and type to them, also while ShipWarden is closed. A phone with “Start agents” on can start agents there. The automations and the task queue can also start agents there when “Run while ShipWarden is closed” is on.\n\nIf you lose a phone, remove it from the paired phones.',
                confirmLabel: 'Connect'
            }))
        )
            return;
        await save({ connectHosts: on });
    };
    const commitPort = () => {
        const value = Number(port);
        if (!Number.isInteger(value) || value < 1024 || value > 65535) {
            setError('Type a port from 1024 to 65535.');
            setPort(String(remote.port));
            return;
        }
        if (value !== remote.port) void save({ port: value });
    };
    const commitRelayUrl = () => {
        const text = relayUrl.trim();
        const next = text ? cleanRelayUrl(text) : DEFAULT_PUSH_RELAY_URL;
        if (!next) {
            setError('Type the address of the relay with https://, for example https://relay.example.com.');
            return;
        }
        setPushTest(undefined);
        if (next !== remote.relayUrl) void save({ relayUrl: next });
    };
    const testPush = async () => {
        setPushTest(undefined);
        setTestingPush(true);
        try {
            const count = await api.testPush();
            setPushTest({
                ok: true,
                text: count === 1 ? 'The relay sent the notification to 1 phone.' : `The relay sent the notification to ${count} phones.`
            });
        } catch (err) {
            setPushTest({ ok: false, text: errorText(err) });
        } finally {
            setTestingPush(false);
        }
    };
    const pair = async () => {
        setError(undefined);
        setPaired(undefined);
        try {
            setOffer(await api.startPairing());
        } catch (err) {
            setError(errorText(err));
        }
    };
    const closePairing = () => {
        setOffer(undefined);
        void api.cancelPairing();
    };
    const remove = async (id: string, name: string) => {
        if (
            !(await confirmDialog({
                title: `Remove "${name}"?`,
                message: 'The phone loses its access at once. To use it again, pair it again.',
                confirmLabel: 'Remove',
                danger: true
            }))
        )
            return;
        try {
            await api.removeDevice(id);
            load();
        } catch (err) {
            setError(errorText(err));
        }
    };

    /** Lets a phone start agents, or stops it. The list changes at once, without a new status request. */
    const setStartAgents = async (id: string, canStartAgents: boolean) => {
        setError(undefined);
        try {
            await api.setDevicePermissions(id, { canStartAgents });
            setStatus(
                current =>
                    current && {
                        ...current,
                        devices: current.devices.map(device => (device.id === id ? { ...device, canStartAgents } : device))
                    }
            );
        } catch (err) {
            setError(errorText(err));
        }
    };

    const connected = new Set(status?.connected ?? []);
    return (
        <>
            <SettingsGroup title="Get the iPhone app" description="The ShipWarden iPhone app is in the App Store." card>
                <AppStoreCode />
            </SettingsGroup>
            <SettingsGroup
                title="Phone connection"
                description={
                    <>
                        The ShipWarden iPhone app shows your agents, their terminal screens, and the pull requests of the worktrees. You can reply to an agent,
                        answer its questions, and approve a pull request. A phone with “Start agents” on can also start an agent in a new worktree, on this Mac
                        and on your SSH hosts. The phone connects to this Mac over HTTPS on your network. ShipWarden must be open, but the window can be closed.
                        A background helper can keep the connection open while ShipWarden is closed.
                    </>
                }
                card
            >
                <SettingsRow
                    label="Allow phone connections"
                    description="Only paired phones can connect. Each phone has its own key, and you can remove it at any time."
                    control={
                        <Switch checked={remote.enabled} title={remote.enabled ? 'On' : 'Off'} disabled={saving} onChange={enabled => void save({ enabled })} />
                    }
                >
                    {remote.enabled &&
                        status &&
                        (status.running ? (
                            <div className="panel-note">
                                <CircleCheck size={12} strokeWidth={2} className="ok-icon" /> Listening on port {status.port} at {status.hosts.join(', ')}.
                            </div>
                        ) : (
                            status.error && (
                                <div className="form-error">
                                    <TriangleAlert size={12} /> {status.error}
                                </div>
                            )
                        ))}
                </SettingsRow>
                <SettingsRow
                    label="Keep agents and phone access running when ShipWarden is closed"
                    description="A background helper runs the phone connection, and the automations when you turn that on in Automations. It can also connect to the hosts of Settings › Hosts with your SSH keys. macOS starts it at login and lists it in System Settings › General › Login Items. The agents always continue to run when ShipWarden quits."
                    control={
                        <Switch
                            checked={remote.keepRunning}
                            title={remote.keepRunning ? 'On' : 'Off'}
                            disabled={saving}
                            onChange={value => void toggleKeepRunning(value)}
                        />
                    }
                >
                    {remote.keepRunning &&
                        status &&
                        (status.owner === 'helper' ? (
                            <div className="panel-note">
                                <CircleCheck size={12} strokeWidth={2} className="ok-icon" /> The background helper runs the phone connection.
                            </div>
                        ) : (
                            status.helperError && (
                                <div className="form-error">
                                    <TriangleAlert size={12} /> {status.helperError}
                                </div>
                            )
                        ))}
                </SettingsRow>
                {remote.keepRunning && (
                    <SettingsRow
                        label="Connect to SSH hosts when ShipWarden is closed"
                        description="The background helper connects to the hosts of Settings › Hosts with your SSH keys, and stays connected while ShipWarden is closed. The paired phones can then read and type to the agents on these hosts, and a phone with “Start agents” on can start agents there. The automations and the task queue can start agents there too when “Run while ShipWarden is closed” is on. The helper does not forward your SSH agent. When this is off, the helper works only with this Mac."
                        control={
                            <Switch
                                checked={remote.connectHosts}
                                title={remote.connectHosts ? 'On' : 'Off'}
                                disabled={saving}
                                onChange={value => void toggleConnectHosts(value)}
                            />
                        }
                    />
                )}
                <SettingsRow
                    label="Port"
                    description="The TCP port of the server. A change disconnects the phones. They find the new port only after a new pairing."
                >
                    <Input
                        className="port-input"
                        mono
                        value={port}
                        inputMode="numeric"
                        onChange={event => setPort(event.target.value.replace(/\D/g, ''))}
                        onBlur={commitPort}
                        onKeyDown={event => event.key === 'Enter' && (event.target as HTMLInputElement).blur()}
                    />
                </SettingsRow>
                {status?.fingerprint && (
                    <SettingsRow label="Certificate" description="The phone accepts only this certificate. The QR code contains its fingerprint.">
                        <code className="fingerprint">{status.fingerprint.match(/.{1,4}/g)?.join(' ')}</code>
                    </SettingsRow>
                )}
                {error && (
                    <div className="settings-row">
                        <div className="form-error">{error}</div>
                    </div>
                )}
            </SettingsGroup>

            <SettingsGroup
                title="Push notifications"
                description={
                    <>
                        The phone gets a notification when an agent needs input for 10 seconds, or when an automation is waiting for approval. A tap opens the
                        agent. The notification goes through a small push relay to Apple. It has only the worktree name and IDs, and no agent text. The relay
                        stores nothing. Deploy your relay with the steps in <code>relay/README.md</code> of the ShipWarden repository.
                    </>
                }
                card
            >
                <SettingsRow
                    label="Send push notifications"
                    description="The phone asks for permission the next time that it connects."
                    control={
                        <Switch
                            checked={remote.notifications}
                            title={remote.notifications ? 'On' : 'Off'}
                            disabled={saving}
                            onChange={notifications => void save({ notifications })}
                        />
                    }
                />
                <SettingsRow label="Relay address" description="The HTTPS address of your push relay. Empty: ShipWarden sends no notifications.">
                    <Input
                        mono
                        value={relayUrl}
                        placeholder="https://relay.example.com"
                        spellCheck={false}
                        onChange={event => setRelayUrl(event.target.value)}
                        onBlur={commitRelayUrl}
                        onKeyDown={event => event.key === 'Enter' && (event.target as HTMLInputElement).blur()}
                    />
                </SettingsRow>
                <SettingsRow
                    label="Test the notifications"
                    description="Sends a test notification to each phone that allowed notifications."
                    control={
                        <Button
                            icon={testingPush ? <LoaderCircle size={13} className="spin" /> : <BellRing size={13} />}
                            disabled={testingPush || !remote.notifications}
                            onClick={() => void testPush()}
                        >
                            Send test
                        </Button>
                    }
                >
                    {pushTest &&
                        (pushTest.ok ? (
                            <div className="panel-note">
                                <CircleCheck size={12} strokeWidth={2} className="ok-icon" /> {pushTest.text}
                            </div>
                        ) : (
                            <div className="form-error">
                                <TriangleAlert size={12} /> {pushTest.text}
                            </div>
                        ))}
                </SettingsRow>
            </SettingsGroup>

            <SettingsGroup
                title="Paired phones"
                actions={
                    <Button variant="primary" icon={<Smartphone size={13} />} disabled={!status?.running} onClick={() => void pair()}>
                        Pair a phone
                    </Button>
                }
                card
            >
                {offer && <PairingCode offer={offer} onRenew={() => void pair()} onClose={closePairing} />}
                {paired && (
                    <div className="panel-note pairing-done">
                        <CircleCheck size={12} strokeWidth={2} className="ok-icon" /> “{paired}” is paired.
                    </div>
                )}
                {status?.devices.length === 0 && !offer && (
                    <div className="settings-row-description device-empty">
                        {status.running ? 'No phones yet. Select “Pair a phone”.' : 'Turn on phone connections to pair a phone.'}
                    </div>
                )}
                {status?.devices.map(device => (
                    <div key={device.id} className="connection-row device-row">
                        <span
                            className={`device-dot${connected.has(device.id) ? ' online' : ''}`}
                            title={connected.has(device.id) ? 'Connected now' : 'Not connected'}
                        />
                        <span className="connection-name">{device.name}</span>
                        <span className="connection-meta">
                            {connected.has(device.id) ? 'Connected now' : `Last seen ${since(device.lastSeenAt)}`} · paired{' '}
                            {new Date(device.pairedAt).toLocaleDateString()}
                            {device.notifications && ' · notifications on'}
                        </span>
                        <span className="device-permission">
                            Start agents
                            <Switch
                                checked={device.canStartAgents === true}
                                title="Start agents: the phone can make a worktree and start an agent in it, on this Mac and on the SSH hosts of Settings › Hosts."
                                onChange={on => void setStartAgents(device.id, on)}
                            />
                        </span>
                        <Button variant="danger" onClick={() => void remove(device.id, device.name)}>
                            Remove
                        </Button>
                    </div>
                ))}
            </SettingsGroup>
        </>
    );
}
