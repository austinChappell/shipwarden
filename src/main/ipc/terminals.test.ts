import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ clipboard: {}, ClipboardItem: class {}, ipcMain: { handle: vi.fn(), on: vi.fn() }, nativeImage: {} }));

const { refuseRemoteTerminal } = await import('./terminals');

describe('refuseRemoteTerminal', () => {
    it('refuses a terminal in a folder or a worktree on an SSH host', () => {
        expect(() => refuseRemoteTerminal({ cwd: 'sw-ssh://build-1/srv/api' })).toThrow('Terminals: Not available for remote worktrees yet');
        expect(() => refuseRemoteTerminal({ cwd: '/Users/me', worktreePath: 'sw-ssh://build-1/srv/api' })).toThrow(
            '"sw-ssh://build-1/srv/api" is on an SSH host'
        );
    });

    it('permits a local terminal', () => {
        expect(() => refuseRemoteTerminal({ cwd: '/w/app/login', worktreePath: '/w/app/login' })).not.toThrow();
    });
});
