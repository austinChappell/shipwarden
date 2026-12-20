import { basename } from 'path';
import * as os from 'os';
import { ipcMain } from 'electron';
import { IpcChannels } from '@shared/api';
import type { CreatedWorktree, CreateWorktreeOptions, CreateWorktreeProgress, RemoveWorktreeResult } from '@shared/worktrees';
import { normalizeWorktreeSettings, resolveWorktreeSettings, scriptEnvironment } from '@shared/worktree-settings';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import { worktreesRoot } from '../worktrees/git-worktree-service';
import { runScript } from '../worktrees/run-script';
import type { Services } from '../services';
import { showOpenDialog } from './dialogs';

type WorktreeIpcDependencies = Pick<Services, 'hosts' | 'hostWorktrees' | 'settings' | 'reviewCheckouts' | 'processes' | 'lsp' | 'window'>;

/** Registers the IPC handlers of the worktrees and their branches. */
export function registerWorktreeIpc({ hosts, hostWorktrees: worktrees, settings, reviewCheckouts, processes, lsp, window }: WorktreeIpcDependencies): void {
    /** The host of a repository or worktree path, and the path on that host. */
    const on = (pathOrUri: string) => hosts.resolve(String(pathOrUri));
    // `worktrees` takes and returns the paths of the app: a worktree of an SSH host has a `sw-ssh://` path.
    /** The worktree settings of a repository: its own settings, else the global settings. */
    async function worktreeSettingsFor(repoPath: string) {
        const all = await settings.get();
        return resolveWorktreeSettings(all.worktrees, all.repos[repoPath]?.worktrees, repoPath, worktreesRoot(), os.homedir());
    }

    // The copies of pull requests for the Review view are worktrees too, but the sidebar does not show them.
    ipcMain.handle(IpcChannels.worktreesList, async (_event, repoPath: string) => {
        return worktrees.withDates((await worktrees.list(String(repoPath))).filter(item => !reviewCheckouts.isInFolder(item.path)));
    });
    ipcMain.handle(IpcChannels.worktreesBranches, (_event, repoPath: string) => worktrees.branches(String(repoPath)));
    ipcMain.handle(IpcChannels.worktreesCreate, async (_event, options: CreateWorktreeOptions): Promise<CreatedWorktree> => {
        const { progressId } = options;
        const report = (progress: CreateWorktreeProgress) => {
            if (progressId) window.send(IpcChannels.worktreesProgress, progressId, progress);
        };
        const config = await worktreeSettingsFor(options.repoPath);
        const repoPath = String(options.repoPath);
        // The parent folder of the settings is a folder of this Mac. A host puts the worktree in its own ~/.shipwarden/worktrees.
        const parentFolder = isRemoteWorkspacePath(repoPath) ? undefined : config.parentFolder;
        const worktree = await worktrees.create({ ...options, repoPath }, parentFolder, step => report({ step }));
        if (!config.copyIgnored.enabled) {
            return { ...worktree, copied: [] };
        }
        try {
            const copied = await worktrees.copyIgnored(repoPath, worktree.path, config.copyIgnored, (done, total) => report({ step: 'copy', done, total }));
            return { ...worktree, copied };
        } catch (error) {
            return { ...worktree, copied: [], copyError: error instanceof Error ? error.message : String(error) };
        }
    });
    ipcMain.handle(
        IpcChannels.worktreesRemove,
        async (_event, repoPath: string, worktreePath: string, options?: { skipTeardown?: boolean; force?: boolean }): Promise<RemoveWorktreeResult> => {
            const config = await worktreeSettingsFor(repoPath);
            const force = options?.force === true;
            // Git does not remove a worktree with changes. Check first, so the teardown and the process stop do not occur for nothing.
            const worktreeOnHost = on(worktreePath);
            const remote = isRemoteWorkspacePath(String(worktreePath));
            if (!force && (await worktrees.uncommittedChanges(String(worktreePath)))) {
                throw new Error('The worktree has uncommitted changes. Commit or remove them first.');
            }
            // The teardown script runs on this Mac, so a remote worktree does not run it in phase 1.
            if (config.teardownScript && !options?.skipTeardown && !remote) {
                const list = await worktrees.list(repoPath);
                const main = list.find(item => item.isMain);
                const worktree = list.find(item => item.path === worktreePath);
                const env = scriptEnvironment({
                    rootPath: main?.path ?? repoPath,
                    worktreePath,
                    branch: worktree?.branch,
                    repoName: basename(main?.path ?? repoPath)
                });
                const result = await runScript(config.teardownScript, worktreePath, env);
                if (result.code !== 0) {
                    return { removed: false, teardownFailed: result };
                }
            }
            // Stop the processes before the folder goes away: the terminals, the processes that they started, and the other processes in the folder.
            // The process list is of this Mac. On a host, the stop of the terminals stops their processes.
            const pids = remote ? [] : await processes.worktreePids(worktreePath).catch(() => []);
            await worktreeOnHost.host.terminals.killWorktree(worktreeOnHost.path);
            if (!remote) await lsp.stopRoot(worktreePath);
            await processes.terminate(pids).catch(error => console.error('[processes] Cannot stop the processes of a worktree:', error));
            await worktrees.remove(String(repoPath), String(worktreePath), force);
            return { removed: true };
        }
    );
    ipcMain.handle(IpcChannels.worktreesPreviewCopy, (_event, repoPath: string, copy: unknown) => {
        return worktrees.previewCopy(String(repoPath), normalizeWorktreeSettings({ copyIgnored: copy }).copyIgnored);
    });
    ipcMain.handle(IpcChannels.worktreesDefaultFolder, () => worktreesRoot());
    ipcMain.handle(IpcChannels.worktreesDeleteBranch, (_event, repoPath: string, branch: string, force?: boolean, mergedHead?: string) => {
        return worktrees.deleteBranch(String(repoPath), String(branch), force === true, typeof mergedHead === 'string' && mergedHead ? mergedHead : undefined);
    });
    ipcMain.handle(IpcChannels.worktreesBranchDetails, (_event, repoPath: string, fetch?: boolean) => {
        return worktrees.branchDetails(String(repoPath), fetch === true);
    });
    ipcMain.handle(IpcChannels.worktreesCheckoutBranch, async (_event, repoPath: string, name: string, kind: string) => {
        await worktrees.checkoutBranch(String(repoPath), String(name), kind === 'remote' ? 'remote' : 'local');
        return worktrees.branchDetails(String(repoPath));
    });
    ipcMain.handle(IpcChannels.worktreesDeleteBranches, (_event, repoPath: string, branches: unknown, force?: boolean) => {
        return worktrees.deleteBranches(String(repoPath), Array.isArray(branches) ? branches.map(String) : [], force === true);
    });
    ipcMain.handle(IpcChannels.worktreesDeleteRemoteBranch, (_event, repoPath: string, name: string) => {
        return worktrees.deleteRemoteBranch(String(repoPath), String(name));
    });
    ipcMain.handle(IpcChannels.worktreesPullBranch, async (_event, repoPath: string, branch: string) => {
        await worktrees.pullBranch(String(repoPath), String(branch));
        return worktrees.branchDetails(String(repoPath));
    });
    ipcMain.handle(IpcChannels.worktreesChooseFolder, async (_event, title?: unknown) => {
        const result = await showOpenDialog(window.get(), {
            title: typeof title === 'string' && title ? title : 'Choose a Folder for Worktrees',
            buttonLabel: 'Choose',
            properties: ['openDirectory', 'createDirectory']
        });
        return result.canceled ? undefined : result.filePaths[0];
    });
}
