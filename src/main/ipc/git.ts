import { ipcMain } from 'electron';
import { IpcChannels } from '@shared/api';
import type { ConflictSide } from '@shared/merge-conflict';
import { withHostGitLogin } from '../git/host-git-login';
import type { HostChanges } from '../hosts/workspace-host';
import type { Services } from '../services';
import { fetchMaxAge, logLimit, optionalString, stringsOf } from './args';

/**
 * Registers the IPC handlers of the git changes. Each handler accepts only a worktree of a project, and sends the call to
 * the host of the worktree.
 */
export function registerGitIpc({ projectWorktrees, hosts }: Pick<Services, 'projectWorktrees' | 'hosts'>): void {
    /** Checks the worktree, and calls `run` with the git changes of its host and the path of the worktree on that host. */
    const call = async <R>(worktree: unknown, run: (changes: HostChanges, root: string) => Promise<R>): Promise<R> => {
        const { host, path } = hosts.resolve(await projectWorktrees.check(worktree));
        return run(host.changes, path);
    };
    /**
     * Calls `run` as `call` does, for a git command that uses the network: push, pull, or rebase. When git on an SSH host
     * cannot log in to the remote, the error tells the fix.
     */
    const network = async <R>(worktree: unknown, run: (changes: HostChanges, root: string) => Promise<R>): Promise<R> => {
        const { host, path } = hosts.resolve(await projectWorktrees.check(worktree));
        return withHostGitLogin(host.id, () => run(host.changes, path));
    };
    ipcMain.handle(IpcChannels.gitChanges, async (_event, worktree: string) => call(worktree, (changes, root) => changes.status(root)));
    ipcMain.handle(IpcChannels.gitPullRequestTemplate, async (_event, worktree: string) =>
        call(worktree, (changes, root) => changes.pullRequestTemplate(root))
    );
    ipcMain.handle(IpcChannels.gitStage, async (_event, worktree: string, paths: unknown) =>
        call(worktree, (changes, root) => changes.stage(root, stringsOf(paths)))
    );
    ipcMain.handle(IpcChannels.gitUnstage, async (_event, worktree: string, paths: unknown) =>
        call(worktree, (changes, root) => changes.unstage(root, stringsOf(paths)))
    );
    ipcMain.handle(IpcChannels.gitContents, async (_event, worktree: string, path: string, side: string, oldPath?: string) =>
        call(worktree, (changes, root) => changes.contents(root, String(path), side === 'staged' ? 'staged' : 'unstaged', optionalString(oldPath)))
    );
    ipcMain.handle(IpcChannels.gitCommit, async (_event, worktree: string, message: string, amend: boolean) =>
        call(worktree, (changes, root) => changes.commit(root, String(message), amend === true))
    );
    ipcMain.handle(IpcChannels.gitLastMessage, async (_event, worktree: string) => call(worktree, (changes, root) => changes.lastMessage(root)));
    ipcMain.handle(IpcChannels.gitDiscard, async (_event, worktree: string, paths: unknown) =>
        call(worktree, (changes, root) => changes.discard(root, stringsOf(paths)))
    );
    ipcMain.handle(IpcChannels.gitFetch, async (_event, worktree: string, force?: boolean) =>
        call(worktree, (changes, root) => changes.fetch(root, fetchMaxAge(force)))
    );
    ipcMain.handle(IpcChannels.gitLog, async (_event, worktree: string, scope: unknown, limit: unknown) =>
        call(worktree, (changes, root) => changes.log(root, scope === 'local' ? 'local' : 'all', logLimit(limit)))
    );
    ipcMain.handle(IpcChannels.gitBranchDiff, async (_event, worktree: string) => call(worktree, (changes, root) => changes.branchDiff(root)));
    ipcMain.handle(IpcChannels.gitBranchContents, async (_event, worktree: string, path: string, base?: string, oldPath?: string) =>
        call(worktree, (changes, root) => changes.branchContents(root, String(path), optionalString(base), optionalString(oldPath)))
    );
    ipcMain.handle(IpcChannels.gitWorktreeFiles, async (_event, repo: string) => {
        const { host, path } = hosts.resolve(await projectWorktrees.check(repo));
        return host.changes.worktreeFiles(path, await host.worktrees.list(path));
    });
    ipcMain.handle(IpcChannels.gitBlame, async (_event, worktree: string, path: string, contents?: unknown) =>
        call(worktree, (changes, root) => changes.blame(root, String(path), optionalString(contents)))
    );
    ipcMain.handle(IpcChannels.gitFileHistory, async (_event, worktree: string, path: string, limit: unknown) =>
        call(worktree, (changes, root) => changes.fileHistory(root, String(path), logLimit(limit)))
    );
    ipcMain.handle(IpcChannels.gitCommitFileContents, async (_event, worktree: string, commit: string, path: string, oldPath?: string) =>
        call(worktree, (changes, root) => changes.commitFileContents(root, String(commit), String(path), optionalString(oldPath)))
    );
    ipcMain.handle(IpcChannels.gitPull, async (_event, worktree: string) => network(worktree, (changes, root) => changes.pull(root)));
    ipcMain.handle(IpcChannels.gitPush, async (_event, worktree: string) => network(worktree, (changes, root) => changes.push(root)));
    ipcMain.handle(IpcChannels.gitDefaultBranch, async (_event, worktree: string) => call(worktree, (changes, root) => changes.defaultBranch(root)));
    ipcMain.handle(IpcChannels.gitRebase, async (_event, worktree: string, onto?: unknown, oldBases?: unknown) =>
        network(worktree, (changes, root) => changes.rebase(root, optionalString(onto), stringsOf(oldBases).slice(0, 10)))
    );
    ipcMain.handle(IpcChannels.gitRebaseCheck, async (_event, worktree: string, onto: unknown, oldBases?: unknown) =>
        call(worktree, (changes, root) => changes.rebaseCheck(root, String(onto), stringsOf(oldBases).slice(0, 10)))
    );
    ipcMain.handle(IpcChannels.gitRebaseContinue, async (_event, worktree: string) => call(worktree, (changes, root) => changes.rebaseContinue(root)));
    ipcMain.handle(IpcChannels.gitRebaseSkip, async (_event, worktree: string) => call(worktree, (changes, root) => changes.rebaseSkip(root)));
    ipcMain.handle(IpcChannels.gitConflict, async (_event, worktree: string, path: unknown) =>
        call(worktree, (changes, root) => changes.conflictContents(root, String(path)))
    );
    ipcMain.handle(IpcChannels.gitTakeConflictSide, async (_event, worktree: string, path: unknown, side: ConflictSide) =>
        call(worktree, (changes, root) => changes.takeConflictSide(root, String(path), side))
    );
    ipcMain.handle(IpcChannels.gitResetConflict, async (_event, worktree: string, path: unknown) =>
        call(worktree, (changes, root) => changes.resetConflict(root, String(path)))
    );
    ipcMain.handle(IpcChannels.gitRebaseAbort, async (_event, worktree: string) => call(worktree, (changes, root) => changes.rebaseAbort(root)));
    ipcMain.handle(IpcChannels.gitRebaseConflict, async (_event, worktree: string) => call(worktree, (changes, root) => changes.rebaseConflictInput(root)));
    ipcMain.handle(IpcChannels.gitPushWithLease, async (_event, worktree: string) => network(worktree, (changes, root) => changes.pushWithLease(root)));
}
