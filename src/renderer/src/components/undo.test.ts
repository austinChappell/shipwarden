import { describe, expect, it } from 'vitest';
import { isPageUndoKey } from './undo';

const key = (change: Partial<Parameters<typeof isPageUndoKey>[0]> = {}) => ({
    key: 'z',
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    target: null,
    ...change
});

describe('isPageUndoKey', () => {
    it('takes ⌘Z on a Mac and Ctrl+Z on other systems', () => {
        expect(isPageUndoKey(key({ metaKey: true }), true)).toBe(true);
        expect(isPageUndoKey(key({ key: 'Z', metaKey: true }), true)).toBe(true);
        expect(isPageUndoKey(key({ ctrlKey: true }), true)).toBe(false);
        expect(isPageUndoKey(key({ ctrlKey: true }), false)).toBe(true);
        expect(isPageUndoKey(key({ metaKey: true }), false)).toBe(false);
    });

    it('leaves ⇧⌘Z, ⌥⌘Z, and other keys alone', () => {
        expect(isPageUndoKey(key({ metaKey: true, shiftKey: true }), true)).toBe(false);
        expect(isPageUndoKey(key({ metaKey: true, altKey: true }), true)).toBe(false);
        expect(isPageUndoKey(key({ key: 'y', metaKey: true }), true)).toBe(false);
    });
});
