import { describe, expect, it } from 'vitest';
import { textDiff } from './edit-history';

describe('textDiff', () => {
    it('marks each line as added when there is no old version', () => {
        expect(textDiff(null, 'one\ntwo\n')).toEqual([
            { kind: 'added', text: 'one' },
            { kind: 'added', text: 'two' }
        ]);
    });

    it('marks the removed, the added, and the same lines', () => {
        expect(textDiff('one\ntwo\nthree\n', 'one\n2\nthree\n')).toEqual([
            { kind: 'same', text: 'one' },
            { kind: 'removed', text: 'two' },
            { kind: 'added', text: '2' },
            { kind: 'same', text: 'three' }
        ]);
    });

    it('keeps an empty text as one empty line', () => {
        expect(textDiff(null, '')).toEqual([{ kind: 'added', text: '' }]);
    });
});
