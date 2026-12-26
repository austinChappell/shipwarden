import { ipcMain } from 'electron';
import { bracketedPaste } from '@shared/agent-text';
import { IpcChannels } from '@shared/api';
import { rewindNote, type RewindOptions } from '@shared/checkpoints';
import type { Services } from '../services';

/** Registers the IPC handlers of the checkpoints of the agent turns. Each handler accepts only a worktree of a project. */
export function registerCheckpointsIpc({ projectWorktrees, terminalSessions, hosts }: Pick<Services, 'projectWorktrees' | 'terminalSessions' | 'hosts'>): void {
    /** The checkpoints of the host of a known worktree, and the path of the worktree on that host. */
    const known = async (worktree: unknown) => {
        const { host, path } = hosts.resolve(await projectWorktrees.check(worktree));
        return { checkpoints: host.checkpoints, path };
    };
    /** The running terminal session with this ID. */
    const running = async (id: string) => (await terminalSessions().catch(() => [])).find(session => session.id === id && !session.exited);

    ipcMain.handle(IpcChannels.checkpointsList, async (_event, worktree: string) => {
        const { checkpoints, path } = await known(worktree);
        return checkpoints.list(path);
    });
    ipcMain.handle(IpcChannels.checkpointsPreview, async (_event, worktree: string, ref: string, session: string) => {
        const { checkpoints, path } = await known(worktree);
        return checkpoints.preview(path, String(ref), !!(await running(String(session))));
    });
    ipcMain.handle(IpcChannels.checkpointsRewind, async (_event, worktree: string, ref: string, options: Partial<RewindOptions> | undefined) => {
        const { checkpoints, path } = await known(worktree);
        const { checkpoint, ...result } = await checkpoints.rewind(path, String(ref), { reset: options?.reset === true });
        if (options?.tellAgent === true) {
            const session = await running(checkpoint.session);
            if (session) {
                // A bracketed paste keeps the note in one piece. Then Enter sends it.
                const { terminals } = hosts.ofSession(session.id);
                terminals.write(session.id, bracketedPaste(rewindNote(checkpoint, result.reset)));
                setTimeout(() => terminals.write(session.id, '\r'), 200);
            }
        }
        return result;
    });
}
