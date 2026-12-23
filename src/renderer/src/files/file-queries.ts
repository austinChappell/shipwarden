import { useQuery } from '@tanstack/react-query';
import type { FileInfo } from '@shared/file-types';
import type { FileEntry, FilesChangedEvent } from '@shared/files';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import { keyRoots, queryClient } from '../query-client';

/**
 * The cached files of the worktrees on SSH hosts. A view that opens again shows the cached data at once, also while the
 * host is not connected. The watch events of the host patch the cache: only a folder that changed loads again. A local
 * worktree does not use this cache, because a local read is fast.
 */
const directoryKey = (root: string, directory: string) => [...keyRoots.files, root, 'directory', directory];
const infoKey = (root: string, path: string) => [...keyRoots.files, root, 'info', path];
const warningKey = (root: string) => [...keyRoots.files, root, 'watchWarning'];

/** Returns the cached content of a folder on an SSH host. */
export function cachedDirectory(root: string, directory: string): FileEntry[] | undefined {
    return isRemoteWorkspacePath(root) ? queryClient.getQueryData<FileEntry[]>(directoryKey(root, directory)) : undefined;
}

/** Writes the content of a folder on an SSH host into the cache. Undefined: the folder does not exist now. */
export function cacheDirectory(root: string, directory: string, entries: FileEntry[] | undefined): void {
    if (!isRemoteWorkspacePath(root)) return;
    if (entries) queryClient.setQueryData(directoryKey(root, directory), entries);
    else queryClient.removeQueries({ queryKey: directoryKey(root, directory), exact: true });
}

/** Returns the cached size and kind of a file on an SSH host. */
export function cachedFileInfo(root: string, path: string): FileInfo | undefined {
    return isRemoteWorkspacePath(root) ? queryClient.getQueryData<FileInfo>(infoKey(root, path)) : undefined;
}

/** Writes the size and the kind of a file on an SSH host into the cache. */
export function cacheFileInfo(root: string, path: string, info: FileInfo): void {
    if (isRemoteWorkspacePath(root)) queryClient.setQueryData(infoKey(root, path), info);
}

/** Keeps the warning of a watch event. An event without a warning does not change it. An empty text removes it. */
export function applyWatchWarning(event: FilesChangedEvent): void {
    if (event.warning !== undefined) queryClient.setQueryData(warningKey(event.root), event.warning);
}

/** Keeps the warnings of the file watches of the SSH hosts, for the file explorer. App calls it one time. */
export function listenForWatchWarnings(): () => void {
    return window.shipwarden.files.onChanged(applyWatchWarning);
}

/** Returns the problem of the file watch of a worktree, for example the inotify limit of the host. Undefined: no problem. */
export function useWatchWarning(root: string): string | undefined {
    // Only the events write this data. The query never loads.
    return useQuery<string>({ queryKey: warningKey(root), queryFn: () => '', enabled: false }).data || undefined;
}
