import { describe, expect, it } from 'vitest';
import { offlineFileText } from './offline-text';

describe('offlineFileText', () => {
    it('tells that the tab keeps the file only when the view has the content', () => {
        expect(offlineFileText({ kind: 'text', size: 1 }, true)).toContain('This tab keeps the file');
        expect(offlineFileText({ kind: 'image', size: 1 }, true)).toBe('This tab keeps the image.');
        for (const kind of ['text', 'markdown', 'image'] as const) {
            expect(offlineFileText({ kind, size: 1 }, false)).toBe('The file loads when the host connects.');
        }
        expect(offlineFileText(undefined, false)).toBe('The file loads when the host connects.');
        expect(offlineFileText({ kind: 'video', size: 1 }, false)).toBe('The file loads again when the host connects.');
    });
});
