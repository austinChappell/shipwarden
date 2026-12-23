import { useSyncExternalStore } from 'react';
import { lspLanguageId, type LspInstallState, type LspMissingServer } from '@shared/lsp';

interface Entry {
    root: string;
    languageId: string;
    server: LspMissingServer;
}

/** The state of a missing server for one file. */
export interface MissingServerState {
    server: LspMissingServer;
    /** The state of the last install of the server. Undefined when no install started. */
    install?: LspInstallState;
}

/** A language server on one machine. Each machine has its own installs. */
export interface ServerPlace {
    serverId: string;
    /** The ID of the SSH host. Undefined for this Mac. */
    hostId?: string;
}

function placeOf(server: LspMissingServer): ServerPlace {
    return { serverId: server.serverId, hostId: server.host?.id };
}

function placeKey({ serverId, hostId }: ServerPlace): string {
    return `${hostId ?? ''}\0${serverId}`;
}

function entryKey(root: string, languageId: string): string {
    return `${root}\0${languageId}`;
}

/**
 * Keeps the language servers that worktrees need but that are not installed.
 * "Not now" hides a server until the app restarts.
 */
export class MissingServerStore {
    private readonly entries = new Map<string, Entry>();
    private readonly installs = new Map<string, LspInstallState>();
    private readonly dismissed = new Set<string>();
    private readonly listeners = new Set<() => void>();
    private version = 0;

    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    };

    getVersion = (): number => this.version;

    has(root: string, languageId: string): boolean {
        return this.entries.has(entryKey(root, languageId));
    }

    /** Returns the state for the file, or undefined when the server is available or the user hid it. */
    get(root: string, languageId: string): MissingServerState | undefined {
        const entry = this.entries.get(entryKey(root, languageId));
        if (!entry) {
            return undefined;
        }
        const key = placeKey(placeOf(entry.server));
        return this.dismissed.has(key) ? undefined : { server: entry.server, install: this.installs.get(key) };
    }

    set(root: string, languageId: string, server: LspMissingServer): void {
        this.entries.set(entryKey(root, languageId), { root, languageId, server });
        this.changed();
    }

    delete(root: string, languageId: string): void {
        if (this.entries.delete(entryKey(root, languageId))) {
            this.changed();
        }
    }

    /** Returns one worktree and language that need the server on the machine, or undefined. */
    anyEntryOf(place: ServerPlace): { root: string; languageId: string } | undefined {
        return [...this.entries.values()].find(entry => placeKey(placeOf(entry.server)) === placeKey(place));
    }

    /** Removes the server from all worktrees of the machine, for example after an install. */
    deleteServer(place: ServerPlace): void {
        for (const [key, entry] of this.entries) {
            if (placeKey(placeOf(entry.server)) === placeKey(place)) {
                this.entries.delete(key);
            }
        }
        this.changed();
    }

    isInstalling(place: ServerPlace): boolean {
        return this.installs.get(placeKey(place))?.status === 'running';
    }

    /** Sets the install state of the server. Undefined removes the state, for example after a successful install. */
    setInstallState(place: ServerPlace, state: LspInstallState | undefined): void {
        if (state) {
            this.installs.set(placeKey(place), state);
        } else {
            this.installs.delete(placeKey(place));
        }
        this.changed();
    }

    /** Hides the server for the worktrees of its machine. The same server on another machine still shows. */
    dismiss(server: LspMissingServer): void {
        this.dismissed.add(placeKey(placeOf(server)));
        this.changed();
    }

    private changed(): void {
        this.version += 1;
        this.listeners.forEach(listener => listener());
    }
}

export const missingServers = new MissingServerStore();

/** Returns the missing language server for a file of a worktree, or undefined. */
export function useMissingServer(root: string, path: string): MissingServerState | undefined {
    useSyncExternalStore(missingServers.subscribe, missingServers.getVersion);
    const languageId = lspLanguageId(path);
    return languageId ? missingServers.get(root, languageId) : undefined;
}
