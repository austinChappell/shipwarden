import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: vi.fn() }, ipcMain: { handle: vi.fn(), on: vi.fn() } }));

const { localFolder } = await import('./ask');

describe('localFolder', () => {
    it('gives no folder for a remote worktree, so the draft agent runs in the temporary folder', () => {
        expect(localFolder('sw-ssh://build-1/srv/api')).toBeUndefined();
    });

    it('gives the folder of a local worktree', () => {
        expect(localFolder('/w/app/login')).toBe('/w/app/login');
    });
});
