import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { HOST_CONNECTION_STATE_LABELS, type HostConnectionState, type HostStatus } from '@shared/hosts';
import { hostWait, hostWaits, type HostWaitAction } from '@shared/host-wait';
import { remoteHostOf } from '@shared/workspace-path';
import { keyRoots, queryClient } from '../query-client';

const api = window.shipwarden.hosts;

/** The query key of the SSH hosts of Settings › Hosts, with their connection states. */
export const hostListKey = [...keyRoots.hosts, 'list'];

/**
 * Writes each change of the hosts into the cache. The main process sends a change for each check, connection state,
 * and login. App calls it one time.
 */
export function listenForHostChanges(): () => void {
    return api.onChanged(list => queryClient.setQueryData(hostListKey, list));
}

/** Returns the SSH hosts with their connection states from the cache. The list loads only when the cache has no list. */
export function loadHostList(): Promise<HostStatus[]> {
    return queryClient.ensureQueryData({ queryKey: hostListKey, queryFn: () => api.list(), staleTime: Infinity });
}

/** The checks of the hosts for the plan runner, the automation engine, and the task queue of the page. */
export const remoteHosts = hostWaits({ hosts: loadHostList, read: repo => window.shipwarden.worktrees.list(repo) });

/** The SSH hosts with their connection states. The list loads one time. Then the main process sends each change. */
export function useHostStatuses(): HostStatus[] {
    const query = useQuery({ queryKey: hostListKey, queryFn: () => api.list(), staleTime: Infinity });
    return query.data ?? EMPTY;
}

const EMPTY: HostStatus[] = [];

/**
 * Returns true when the path is on an SSH host and the cache gives the host as connected. It returns false for a local
 * path, for a host that is not connected, and before the host list loads. It reads the cache and sends no request.
 */
export function isRemoteHostConnected(path: string): boolean {
    const id = remoteHostOf(path);
    if (!id) return false;
    const hosts = queryClient.getQueryData<HostStatus[]>(hostListKey);
    return hosts?.some(status => status.config.id === id && status.connection === 'connected') ?? false;
}

/**
 * Returns why ShipWarden cannot send a prompt to an agent in a path on an SSH host now, or undefined. The host ignores
 * input while it is not connected, so a prompt then goes nowhere. A local path gives undefined.
 */
export async function promptHostProblem(path: string): Promise<string | undefined> {
    const id = remoteHostOf(path);
    if (!id) return undefined;
    const hosts = await loadHostList().catch(() => undefined);
    const status = hosts?.find(item => item.config.id === id);
    if (!hosts) return `ShipWarden could not read the state of the host "${id}". ShipWarden did not send the prompt. Try again in a few seconds.`;
    if (!status) return `The host "${id}" is not in Settings › Hosts. ShipWarden did not send the prompt.`;
    if (status.connection === 'connected') return undefined;
    const state = HOST_CONNECTION_STATE_LABELS[status.connection].toLowerCase();
    return `The host "${status.config.displayName}" is not connected (${state}). ShipWarden did not send the prompt. Connect the host, then try again.`;
}

/**
 * Returns why ShipWarden cannot save a file in a path on an SSH host now, or undefined. It reads the cache and sends no
 * request. A local path gives undefined.
 */
export function saveHostProblem(root: string, file: string): string | undefined {
    const id = remoteHostOf(root);
    const status = id ? queryClient.getQueryData<HostStatus[]>(hostListKey)?.find(item => item.config.id === id) : undefined;
    if (!status || status.connection === 'connected') return undefined;
    const state = HOST_CONNECTION_STATE_LABELS[status.connection].toLowerCase();
    return `The host "${status.config.displayName}" is ${state}. ShipWarden did not save "${file}". Your changes stay in the editor. Save again when the host is connected.`;
}

/** Returns a function that gives why a path on an SSH host is not available now (`hostWait`). Before the list loads, it gives undefined. */
export function useHostWaitOf(): (path: string, action: HostWaitAction) => string | undefined {
    const { data } = useQuery({ queryKey: hostListKey, queryFn: () => api.list(), staleTime: Infinity });
    return useMemo(() => (path: string, action: HostWaitAction) => (data ? hostWait(path, data, action) : undefined), [data]);
}

/** The host of a repository or worktree path on an SSH host: its name and its connection state. */
export interface RemoteHostInfo {
    id: string;
    name: string;
    state: HostConnectionState;
    /** For example "Connected", or "Offline · Connection refused". */
    title: string;
}

/**
 * Returns a function that gives the host of a path, or undefined for a local path. A path of a host that is not in
 * Settings › Hosts gives the state "offline".
 */
export function useRemoteHostOf(): (path: string) => RemoteHostInfo | undefined {
    const hosts = useHostStatuses();
    return useMemo(() => {
        const byId = new Map(hosts.map(status => [status.config.id, status]));
        return (path: string) => {
            const id = remoteHostOf(path);
            if (!id) return undefined;
            const status = byId.get(id);
            if (!status) return { id, name: id, state: 'offline', title: `Offline · No host "${id}" in Settings › Hosts` };
            const label = HOST_CONNECTION_STATE_LABELS[status.connection];
            const reason = status.connection !== 'connected' && status.connectionError ? ` · ${status.connectionError}` : '';
            return { id, name: status.config.displayName, state: status.connection, title: `${status.config.displayName}: ${label}${reason}` };
        };
    }, [hosts]);
}

/**
 * Returns a function that gives the agents that the last check of the host of a path found. It gives undefined for a
 * local path, and for a host without a check result. See `agentsOnHost`.
 */
export function useHostAgentsOf(): (path: string) => readonly string[] | undefined {
    const hosts = useHostStatuses();
    return useMemo(() => {
        const byId = new Map(hosts.map(status => [status.config.id, status]));
        return (path: string) => {
            const id = remoteHostOf(path);
            const check = id ? byId.get(id)?.check : undefined;
            return check?.state === 'done' ? check.preflight.facts.agents : undefined;
        };
    }, [hosts]);
}

/**
 * Calls `onConnected` with the repositories of a host each time the host becomes connected. The worktrees of a remote
 * repository cannot load while its host is offline, so they load again then.
 */
export function useOnHostConnected(repos: readonly string[], onConnected: (repos: string[]) => void): void {
    const hosts = useHostStatuses();
    const previous = useRef(new Map<string, HostConnectionState>());
    const callback = useRef(onConnected);
    callback.current = onConnected;
    const reposRef = useRef(repos);
    reposRef.current = repos;
    useEffect(() => {
        const connected = hosts
            .filter(status => status.connection === 'connected' && previous.current.get(status.config.id) !== 'connected')
            .map(status => status.config.id);
        previous.current = new Map(hosts.map(status => [status.config.id, status.connection]));
        if (connected.length === 0) return;
        const wanted = reposRef.current.filter(repo => {
            const id = remoteHostOf(repo);
            return id !== undefined && connected.includes(id);
        });
        if (wanted.length > 0) callback.current(wanted);
    }, [hosts]);
}

/**
 * Returns the host of a remote path while that host is not connected: "Connecting", "Reconnecting", or "Offline".
 * It returns undefined for a local path, for a connected host, and before the host list loads. The git views use it to
 * keep their last data and to turn off their write buttons.
 */
export function useOfflineHost(path: string | undefined): RemoteHostInfo | undefined {
    const query = useQuery({ queryKey: hostListKey, queryFn: () => api.list(), staleTime: Infinity });
    const hostOf = useRemoteHostOf();
    if (!path || !query.data) return undefined;
    const info = hostOf(path);
    return info && info.state !== 'connected' ? info : undefined;
}

/**
 * Returns a number that increases each time the host of a remote path connects again. A view that could not load its
 * data then loads it again. The number of a local path does not change.
 */
export function useReconnects(path: string): number {
    const offline = useOfflineHost(path) !== undefined;
    const [state, setState] = useState({ offline, count: 0 });
    if (state.offline !== offline) setState({ offline, count: state.count + (offline ? 0 : 1) });
    return state.count;
}
