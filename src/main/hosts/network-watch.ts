import { networkInterfaces } from 'os';

/** The time between two checks of the network addresses. */
export const NETWORK_CHECK_MS = 5000;

/**
 * Returns a text of the network addresses of this Mac, without the loopback addresses.
 * The text changes when the Mac joins another network or a VPN, or when it loses its network.
 */
export function networkSignature(interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string {
    const addresses: string[] = [];
    for (const [name, entries] of Object.entries(interfaces)) {
        for (const entry of entries ?? []) {
            if (!entry.internal) addresses.push(`${name} ${entry.address}`);
        }
    }
    return addresses.sort().join('\n');
}

/**
 * Calls `onChange` when the network addresses change. Electron has no event for this in the main process, so the
 * function reads the addresses each few seconds. Returns a function that stops the watch.
 */
export function watchNetwork(onChange: () => void, intervalMs = NETWORK_CHECK_MS, read: () => string = networkSignature): () => void {
    let last = read();
    const timer = setInterval(() => {
        const next = read();
        if (next !== last) {
            last = next;
            onChange();
        }
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
}
