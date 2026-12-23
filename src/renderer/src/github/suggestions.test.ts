import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewThread } from '@shared/github';

vi.mock('../editor/documents', () => ({ documents: { isDirty: () => false } }));
vi.mock('@shared/suggestion', () => ({
    threadSuggestionTarget: () => ({}),
    applySuggestion: () => ({ kind: 'applied', text: 'new', startLine: 1, line: 1 })
}));
const files = { read: vi.fn(async () => 'old'), write: vi.fn(async () => undefined), save: vi.fn() };
vi.stubGlobal('window', { shipwarden: { files } });
const { applyThreadSuggestion } = await import('./suggestions');

const thread = { path: 'a.ts' } as ReviewThread;
const REMOTE = 'sw-ssh://box/srv/app';

describe('applyThreadSuggestion', () => {
    beforeEach(() => vi.clearAllMocks());

    it('saves a file on an SSH host only when it still has the text of the read', async () => {
        files.save.mockResolvedValueOnce({ status: 'saved', hash: 'h' });
        await expect(applyThreadSuggestion(REMOTE, thread, ['new'])).resolves.toContain('ShipWarden changed a.ts');
        expect(files.save).toHaveBeenCalledWith(REMOTE, 'a.ts', 'new', { text: 'old' });
        files.save.mockResolvedValueOnce({ status: 'conflict', hash: 'x' });
        await expect(applyThreadSuggestion(REMOTE, thread, ['new'])).rejects.toThrow('The lines changed after the comment');
        expect(files.write).not.toHaveBeenCalled();
    });

    it('writes a local file as before', async () => {
        await applyThreadSuggestion('/r/app', thread, ['new']);
        expect(files.write).toHaveBeenCalledWith('/r/app', 'a.ts', 'new');
        expect(files.save).not.toHaveBeenCalled();
    });
});
