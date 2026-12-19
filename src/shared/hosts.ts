import { isHostId } from './workspace-path';

/** The CPU architectures of the Linux hosts that the runtime supports. */
export type HostArchitecture = 'x64' | 'arm64';

/** The settings of one SSH host. */
export interface HostSettings {
    /** True to forward the SSH agent of this Mac to the host. It is off by default. */
    agentForwarding: boolean;
}

/** One SSH host in `<app data>/hosts.json` (`docs/ssh-hosts-design.md`, section 8). */
export interface HostConfig {
    /** The ID in `sw-ssh://<id>/<path>`. It does not change when the user changes the alias. */
    id: string;
    /** The SSH alias or the `user@host` text that `ssh` connects to. */
    alias: string;
    /** The name that the app shows. */
    displayName: string;
    /** The architecture of the host. It is empty until the app checks the host. */
    architecture?: HostArchitecture;
    settings: HostSettings;
}

export const DEFAULT_HOST_SETTINGS: HostSettings = { agentForwarding: false };

/** Returns a valid host from a value of the file, or undefined when the value is not a valid host. */
export function normalizeHostConfig(value: unknown): HostConfig | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const item = value as Record<string, unknown>;
    if (typeof item.id !== 'string' || !isHostId(item.id)) return undefined;
    if (typeof item.alias !== 'string' || !item.alias.trim()) return undefined;
    const settings = item.settings && typeof item.settings === 'object' ? (item.settings as Record<string, unknown>) : {};
    return {
        id: item.id,
        alias: item.alias.trim(),
        displayName: typeof item.displayName === 'string' && item.displayName.trim() ? item.displayName.trim() : item.alias.trim(),
        ...(item.architecture === 'x64' || item.architecture === 'arm64' ? { architecture: item.architecture } : {}),
        settings: { agentForwarding: settings.agentForwarding === true }
    };
}
