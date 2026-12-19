import { basename } from 'path';
import * as os from 'os';
import { ipcMain } from 'electron';
import { IpcChannels } from '@shared/api';
import type { CreatedWorktree, CreateWorktreeOptions, CreateWorktreeProgress, RemoveWorktreeResult } from '@shared/worktrees';
import { normalizeWorktreeSettings, resolveWorktreeSettings, scriptEnvironment } from '@shared/worktree-settings';
import { worktreesRoot } from '../worktrees/git-worktree-service';
import { runScript } from '../worktrees/run-script';
import type { Services } from '../services';
import { showOpenDialog } from './dialogs';

type WorktreeIpcDependencies = Pick<Services, 'hosts' | 'settings' | 'reviewCheckouts' | 'processes' | 'lsp' | 'window'>;

/** Registers the IPC handlers of the worktrees and their branches. */
export function registerWorktreeIpc({ hosts, settings, reviewCheckouts, processes, lsp, window }: WorktreeIpcDependencies): void {
    /** The host of a repository or worktree path, and the path on that host. */
    const on = (pathOrUri: string) => hosts.resolve(String(pathOrUri));
    /** The worktree settings of a repository: its own settings, else the global settings. */
    async function worktreeSettingsFor(repoPath: string) {
        const all = await settings.get();
        return resolveWorktreeSettings(all.worktrees, all.repos[repoPath]?.worktrees, repoPath, worktreesRoot(), os.homedir());
    }

    // The copies of pull requests for the Review view are worktrees too, but the sidebar does not show them.
    ipcMain.handle(IpcChannels.worktreesList, async (_event, repoPath: string) => {
        const { host, path } = on(repoPath);
        return host.worktrees.withDates((await host.worktrees.list(path)).filter(item => !reviewCheckouts.isInFolder(item.path)));
    });
    ipcMain.handle(IpcChannels.worktreesBranches, (_event, repoPath: string) => {
        const { host, path } = on(repoPath);
        return host.worktrees.branches(path);
    });
    ipcMain.handle(IpcChannels.worktreesCreate, async (_event, options: CreateWorktreeOptions): Promise<CreatedWorktree> => {
        const { progressId } = options;
        const report = (progress: CreateWorktreeProgress) => {
            if (progressId) window.send(IpcChannels.worktreesProgress, progressId, progress);
        };
        const config = await worktreeSettingsFor(options.repoPath);
        const { host, path: repoPath } = on(options.repoPath);
        const worktree = await host.worktrees.create({ ...options, repoPath }, config.parentFolder, step => report({ step }));
        if (!config.copyIgnored.enabled) {
            return { ...worktree, copied: [] };
        }
        try {
            const copied = await host.worktrees.copyIgnored(repoPath, worktree.path, config.copyIgnored, (done, total) =>
                report({ step: 'copy', done, total })
            );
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
            const repo = on(repoPath);
            const worktreeOnHost = on(worktreePath);
            if (!force && (await worktreeOnHost.host.worktrees.uncommittedChanges(worktreeOnHost.path))) {
                throw new Error('The worktree has uncommitted changes. Commit or remove them first.');
            }
            if (config.teardownScript && !options?.skipTeardown) {
                const main = (await repo.host.worktrees.list(repo.path)).find(item => item.isMain);
                const worktree = (await repo.host.worktrees.list(repo.path)).find(item => item.path === worktreeOnHost.path);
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
            const pids = await processes.worktreePids(worktreePath).catch(() => []);
            await worktreeOnHost.host.terminals.killWorktree(worktreeOnHost.path);
            await lsp.stopRoot(worktreePath);
            await processes.terminate(pids).catch(error => console.error('[processes] Cannot stop the processes of a worktree:', error));
            await repo.host.worktrees.remove(repo.path, worktreeOnHost.path, force);
            return { removed: true };
        }
    );
    ipcMain.handle(IpcChannels.worktreesPreviewCopy, (_event, repoPath: string, copy: unknown) => {
        const { host, path } = on(repoPath);
        return host.worktrees.previewCopy(path, normalizeWorktreeSettings({ copyIgnored: copy }).copyIgnored);
    });
    ipcMain.handle(IpcChannels.worktreesDefaultFolder, () => worktreesRoot());
    ipcMain.handle(IpcChannels.worktreesDeleteBranch, (_event, repoPath: string, branch: string, force?: boolean, mergedHead?: string) => {
        const { host, path } = on(repoPath);
        return host.worktrees.deleteBranch(path, String(branch), force === true, typeof mergedHead === 'string' && mergedHead ? mergedHead : undefined);
    });
    ipcMain.handle(IpcChannels.worktreesBranchDetails, (_event, repoPath: string, fetch?: boolean) => {
        const { host, path } = on(repoPath);
        return host.worktrees.branchDetails(path, fetch === true);
    });
    ipcMain.handle(IpcChannels.worktreesCheckoutBranch, async (_event, repoPath: string, name: string, kind: string) => {
        const { host, path } = on(repoPath);
        await host.worktrees.checkoutBranch(path, String(name), kind === 'remote' ? 'remote' : 'local');
        return host.worktrees.branchDetails(path);
    });
    ipcMain.handle(IpcChannels.worktreesDeleteBranches, (_event, repoPath: string, branches: unknown, force?: boolean) => {
        const { host, path } = on(repoPath);
        return host.worktrees.deleteBranches(path, Array.isArray(branches) ? branches.map(String) : [], force === true);
    });
    ipcMain.handle(IpcChannels.worktreesDeleteRemoteBranch, (_event, repoPath: string, name: string) => {
        const { host, path } = on(repoPath);
        return host.worktrees.deleteRemoteBranch(path, String(name));
    });
    ipcMain.handle(IpcChannels.worktreesPullBranch, async (_event, repoPath: string, branch: string) => {
        const { host, path } = on(repoPath);
        await host.worktrees.pullBranch(path, String(branch));
        return host.worktrees.branchDetails(path);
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
