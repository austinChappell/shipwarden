import { ipcMain, shell } from 'electron';
import { IpcChannels } from '@shared/api';
import type { SaveBase } from '@shared/files';
import { isMediaKind } from '@shared/file-types';
import { isRemoteWorkspacePath, REMOTE_NOT_AVAILABLE } from '@shared/workspace-path';
import { detectKind, resolveInside, textHash } from '../files/file-service';
import type { HostFiles, WorkspaceHosts } from '../hosts/workspace-host';
import type { Services } from '../services';
import { PageWatches } from './page-watches';

/**
 * Returns the files group of the host of a root, and the root on that host. A local root goes to the files of this Mac
 * without a change. A value that is not a string also goes to this Mac, so the file service gives the same error as before.
 */
export function filesOf(hosts: Pick<WorkspaceHosts, 'local' | 'resolve'>, root: string): { files: HostFiles; root: string } {
    if (typeof root !== 'string') return { files: hosts.local.files, root };
    const { host, path } = hosts.resolve(root);
    return { files: host.files, root: path };
}

/** Registers the IPC handlers of the files in the worktrees. */
export function registerFileIpc({ hosts, projectWorktrees }: Pick<Services, 'hosts' | 'projectWorktrees'>): void {
    /**
     * Calls a method of the files group of the host of the root, with the root on that host. The function is async, so
     * an error of `hosts.resolve` rejects the Promise too.
     */
    const onHost = async <T>(root: string, call: (files: HostFiles, root: string) => Promise<T>): Promise<T> => {
        const target = filesOf(hosts, root);
        return call(target.files, target.root);
    };
    /** The page does not wait for the answer of a watch, so the main process logs an error. */
    const watches = new PageWatches(
        root => onHost(root, (files, path) => files.watch(path)),
        root => onHost(root, (files, path) => files.unwatch(path)),
        (root, error) => console.warn(`[files] The watch of "${root}" failed: ${error instanceof Error ? error.message : String(error)}`)
    );
    ipcMain.handle(IpcChannels.filesListDirectory, (_event, root: string, directory: string) =>
        onHost(root, (files, path) => files.listDirectory(path, directory))
    );
    ipcMain.handle(IpcChannels.filesListFiles, (_event, root: string) => onHost(root, (files, path) => files.listFiles(path)));
    ipcMain.handle(IpcChannels.filesSearch, (_event, root: string, query: string, caseSensitive?: boolean) =>
        onHost(root, (files, path) => files.searchContents(path, query, caseSensitive === true))
    );
    ipcMain.handle(IpcChannels.filesRead, (_event, root: string, file: string) => onHost(root, (files, path) => files.readFile(path, file)));
    // Like files.read, info does not need a known worktree. The editor also opens files of other roots.
    ipcMain.handle(IpcChannels.filesInfo, (_event, root: string, file: string) => onHost(String(root), (files, path) => files.info(path, String(file))));
    ipcMain.handle(IpcChannels.filesReveal, async (_event, root: string, file: string) => {
        // A file tab of the Terminal view has the home folder as its root. The file must be in a worktree of a project.
        shell.showItemInFolder((await projectWorktrees.locate(root, file)).absolute);
    });
    ipcMain.handle(IpcChannels.filesOpenInDefaultApp, async (_event, root: string, file: string) => {
        if (isRemoteWorkspacePath(String(root))) throw new Error(REMOTE_NOT_AVAILABLE);
        const absolute = resolveInside(await projectWorktrees.check(root), String(file));
        // Only viewable media files open. Thus the page cannot start a program or a script.
        if (!isMediaKind(await detectKind(absolute))) {
            throw new Error(`ShipWarden opens only images, PDF, audio and video files in the default app.`);
        }
        const message = await shell.openPath(absolute);
        if (message) {
            throw new Error(message);
        }
    });
    ipcMain.handle(IpcChannels.filesReadExternal, (_event, absolutePath: string) => onHost(absolutePath, (files, path) => files.readExternal(path)));
    ipcMain.handle(IpcChannels.filesWrite, (_event, root: string, file: string, content: string) =>
        onHost(root, (files, path) => files.writeFile(path, file, content))
    );
    ipcMain.handle(IpcChannels.filesSave, (_event, root: string, file: string, content: string, base: SaveBase) =>
        onHost(root, (files, path) => files.saveFile(path, String(file), String(content), 'text' in base ? textHash(base.text) : base.hash))
    );
    // The changes of files and folders work only in a known worktree.
    ipcMain.handle(IpcChannels.filesCreateFile, async (_event, root: string, file: string) =>
        onHost(await projectWorktrees.check(root), (files, path) => files.createFile(path, String(file)))
    );
    ipcMain.handle(IpcChannels.filesCreateFolder, async (_event, root: string, folder: string) =>
        onHost(await projectWorktrees.check(root), (files, path) => files.createFolder(path, String(folder)))
    );
    ipcMain.handle(IpcChannels.filesMove, async (_event, root: string, from: string, to: string) =>
        onHost(await projectWorktrees.check(root), (files, path) => files.move(path, String(from), String(to)))
    );
    ipcMain.handle(IpcChannels.filesDelete, async (_event, root: string, paths: unknown) =>
        onHost(await projectWorktrees.check(root), (files, path) => files.delete(path, stringList(paths)))
    );
    ipcMain.handle(IpcChannels.filesCopyIn, async (_event, root: string, sources: unknown, directory: string) =>
        onHost(await projectWorktrees.check(root), (files, path) => files.copyIn(path, stringList(sources), String(directory)))
    );
    ipcMain.on(IpcChannels.filesWatch, (event, root: string) => watches.watch(event.sender, root));
    ipcMain.on(IpcChannels.filesUnwatch, (event, root: string) => watches.unwatch(event.sender, root));
}

/** Converts an IPC argument to a list of strings. Throws an error for other values. */
function stringList(value: unknown): string[] {
    if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
        throw new Error('The paths must be a list of strings.');
    }
    return value;
}
