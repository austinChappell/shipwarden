import { describe, expect, it, vi } from 'vitest';
import type { RunChange } from '../automations/automation-store';

vi.mock('electron', () => ({ app: { getPath: vi.fn() }, clipboard: {}, dialog: {}, ipcMain: { handle: vi.fn(), on: vi.fn() }, shell: {} }));

const { runChangeOf } = await import('./automations');

describe('runChangeOf', () => {
    it('keeps each field of a run change', () => {
        const change: Required<RunChange> = {
            status: 'held',
            detail: 'Waiting',
            worktreePath: 'sw-ssh://build-1/home/me/wt',
            sessionId: 's1',
            heldSince: 5,
            startBranch: 'automation/nightly-1',
            noteName: 'note.md',
            tokens: 10,
            cacheReads: 5,
            turn: { sessionId: 's1', from: 1, to: 2, counted: true }
        };
        expect(runChangeOf(change)).toEqual(change);
    });

    it('drops the fields with a wrong type and the unknown fields', () => {
        expect(runChangeOf({ startBranch: 4, status: 'gone', tokens: -1, id: 'r2' })).toEqual({});
    });
});
