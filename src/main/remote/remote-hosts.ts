import type { HostLink } from '@shared/host-wait';
import { HOST_CONNECTION_STATE_LABELS } from '@shared/hosts';
import { remoteHostOf } from '@shared/workspace-path';

/** Returns the name of the SSH host of a path, or undefined for a path on this Mac. A host that is not in the list gives its ID. */
export function hostNameOf(path: string, hosts: readonly HostLink[]): string | undefined {
    const id = remoteHostOf(path);
    return id && (hosts.find(item => item.config.id === id)?.config.displayName ?? id);
}

/** Returns why the SSH host of a path cannot do work for the phone now. Returns undefined for a connected host and for a path on this Mac. */
export function hostProblem(path: string, hosts: readonly HostLink[]): string | undefined {
    const id = remoteHostOf(path);
    if (!id) return undefined;
    const link = hosts.find(item => item.config.id === id);
    if (!link) return `The host "${id}" is not in Settings › Hosts on the Mac.`;
    if (link.connection === 'connected') return undefined;
    if (link.notPermitted) {
        return `The host "${link.config.displayName}" is not connected, because ShipWarden is closed on the Mac. Open ShipWarden on the Mac, or turn on "Connect to SSH hosts when ShipWarden is closed" in Settings › Mobile.`;
    }
    return `The host "${link.config.displayName}" is ${HOST_CONNECTION_STATE_LABELS[link.connection].toLowerCase()}.`;
}
