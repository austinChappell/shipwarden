import { describe, expect, it } from 'vitest';
import {
    changedLines,
    conflictBlocks,
    hasConflictMarkers,
    linePairs,
    locateBlocks,
    mapHeight,
    parseConflicts,
    resolveConflictText,
    resultOf,
    serializeResult,
    shiftRegions,
    wordChanges,
    type ConflictRegion,
    type TextEdit
} from './merge-conflict';

const FILE = ['top', '<<<<<<< HEAD', 'a1', 'a2', '=======', 'b1', '>>>>>>> main', 'middle', '<<<<<<< HEAD', '=======', 'new', '>>>>>>> main', 'end', ''].join(
    '\n'
);

/** Applies an edit to lines, as Monaco does. */
function applyEdit(lines: string[], edit: TextEdit): string[] {
    const before = [...lines.slice(0, edit.startLine - 1), lines[edit.startLine - 1].slice(0, edit.startColumn - 1)].join('\n');
    const after = [lines[edit.endLine - 1].slice(edit.endColumn - 1), ...lines.slice(edit.endLine)].join('\n');
    return `${before}${edit.text}${after}`.split('\n');
}

describe('parseConflicts', () => {
    it('finds the conflicts and the text between them', () => {
        const parts = parseConflicts(FILE);
        expect(parts.map(part => part.kind)).toEqual(['text', 'conflict', 'text', 'conflict', 'text']);
        expect(conflictBlocks(parts)).toMatchObject([
            { current: ['a1', 'a2'], incoming: ['b1'] },
            { current: [], incoming: ['new'] }
        ]);
    });

    it('reads the common lines of the diff3 style, also with longer markers of a recursive merge in them', () => {
        const text = '<<<<<<< HEAD\na\n||||||| abc\n<<<<<<<<< x\no\n=========\n>>>>>>>>> y\n=======\nb\n>>>>>>> main\n';
        expect(conflictBlocks(parseConflicts(text))).toMatchObject([
            { current: ['a'], base: ['<<<<<<<<< x', 'o', '=========', '>>>>>>>>> y'], incoming: ['b'] }
        ]);
    });

    it('keeps text without a full conflict as text', () => {
        for (const text of ['Title\n=======\n', '<<<<<<< HEAD\na\n=======\nb\n', '<<<<<<< HEAD\na\n>>>>>>> main\n', '']) {
            expect(conflictBlocks(parseConflicts(text))).toEqual([]);
            expect(resolveConflictText(text, 'current')).toBe(text);
        }
        expect(hasConflictMarkers('Title\n=======\n')).toBe(false);
        expect(hasConflictMarkers('<<<<<<< HEAD\na\n')).toBe(true);
    });
});

describe('resolveConflictText', () => {
    it('resolves all conflicts or one conflict', () => {
        expect(resolveConflictText(FILE, 'current')).toBe('top\na1\na2\nmiddle\nend\n');
        expect(resolveConflictText(FILE, 'incoming')).toBe('top\nb1\nmiddle\nnew\nend\n');
        expect(resolveConflictText(FILE, 'both')).toBe('top\na1\na2\nb1\nmiddle\nnew\nend\n');
        expect(resolveConflictText(FILE, 'bothIncomingFirst')).toBe('top\nb1\na1\na2\nmiddle\nnew\nend\n');
        expect(resolveConflictText(FILE, 'neither')).toBe('top\nmiddle\nend\n');
        const one = resolveConflictText(FILE, 'incoming', 1);
        expect(one).toContain('middle\nnew\nend');
        expect(conflictBlocks(parseConflicts(one))).toHaveLength(1);
    });

    it('keeps the CRLF line ends', () => {
        const text = 'top\r\n<<<<<<< HEAD\r\na\r\n=======\r\nb\r\n>>>>>>> main\r\nend\r\n';
        expect(resolveConflictText(text, 'incoming')).toBe('top\r\nb\r\nend\r\n');
    });
});

describe('the result', () => {
    it('gives the same file again when no conflict is resolved', () => {
        const parts = parseConflicts(FILE);
        const { lines, regions } = resultOf(parts);
        expect(lines).toEqual(['top', 'middle', 'end', '']);
        expect(regions.map(region => region.start)).toEqual([2, 3]);
        expect(serializeResult(lines, regions, conflictBlocks(parts)).join('\n')).toBe(FILE);
    });

    it('keeps two conflicts at the same place in their order', () => {
        const text = '<<<<<<< a\n1\n=======\n2\n>>>>>>> b\n<<<<<<< a\n3\n=======\n4\n>>>>>>> b\n';
        const parts = parseConflicts(text);
        const { lines, regions } = resultOf(parts);
        expect(serializeResult(lines, regions, conflictBlocks(parts)).join('\n')).toBe(text);
    });
});

describe('shiftRegions', () => {
    // Lines: 1 top, 2-3 the resolved conflict, 4 middle, 5 end. The open conflict is before line 5.
    const lines = ['top', 'a1', 'a2', 'middle', 'end'];
    const regions: ConflictRegion[] = [
        { start: 2, count: 2, choice: 'current' },
        { start: 5, count: 0, choice: 'open' }
    ];
    const edit = (startLine: number, startColumn: number, endLine: number, endColumn: number, text: string): TextEdit => ({
        startLine,
        startColumn,
        endLine,
        endColumn,
        text
    });
    /** The lines of the resolved conflict and the line after the open conflict, after an edit. */
    const afterEdit = (change: TextEdit) => {
        const text = applyEdit(lines, change);
        const [resolved, open] = shiftRegions(regions, change);
        return { resolved: text.slice(resolved.start - 1, resolved.start - 1 + resolved.count), choice: resolved.choice, next: text[open.start - 1], open };
    };

    it('moves the conflicts after an edit above them', () => {
        expect(afterEdit(edit(1, 4, 1, 4, '\nx'))).toMatchObject({ resolved: ['a1', 'a2'], choice: 'current', next: 'end' });
        expect(afterEdit(edit(1, 1, 2, 1, ''))).toMatchObject({ resolved: ['a1', 'a2'], choice: 'current', next: 'end' });
    });

    it('does not change a conflict for an edit below it', () => {
        expect(afterEdit(edit(5, 1, 5, 4, 'END\nmore'))).toMatchObject({ resolved: ['a1', 'a2'], choice: 'current', next: 'END' });
    });

    it('marks a resolved conflict as edited, and includes its new lines', () => {
        expect(afterEdit(edit(2, 3, 2, 3, '\nnew'))).toMatchObject({ resolved: ['a1', 'new', 'a2'], choice: 'edited', next: 'end' });
        expect(afterEdit(edit(3, 1, 4, 1, ''))).toMatchObject({ resolved: ['a1'], choice: 'edited', next: 'end' });
    });

    it('handles an edit that has only a part of a conflict', () => {
        expect(afterEdit(edit(1, 2, 2, 3, ''))).toMatchObject({ resolved: ['a2'], choice: 'edited', next: 'end' });
    });

    it('keeps an open conflict when the edit removes the lines around it', () => {
        const { open } = afterEdit(edit(4, 1, 5, 4, ''));
        expect(open).toEqual({ start: 5, count: 0, choice: 'open' });
        expect(shiftRegions(regions, edit(1, 1, 5, 4, 'x'))[1]).toEqual({ start: 2, count: 0, choice: 'open' });
    });
});

describe('locateBlocks', () => {
    it('finds the lines in the side, after the changes of the other side', () => {
        const parts = parseConflicts(`added by main\nadded by main 2\n${FILE}`);
        const current = ['top', 'a1', 'a2', 'middle', 'end', ''];
        expect(locateBlocks(current, parts, 'current')).toEqual([
            { start: 2, count: 2 },
            { start: 5, count: 0 }
        ]);
    });

    it('uses the correct copy of repeated lines', () => {
        const side = ['}', 'x', '}', 'y', '}', ''];
        const parts = parseConflicts('}\nx\n}\ny\n<<<<<<< a\n}\n=======\n)\n>>>>>>> b\n');
        expect(locateBlocks(side, parts, 'current')).toEqual([{ start: 5, count: 1 }]);
    });

    it('gives only a place when the text between the markers changed', () => {
        const parts = parseConflicts('top\n<<<<<<< a\nchanged\n=======\n)\n>>>>>>> b\nend\n');
        expect(locateBlocks(['top', 'old', 'end', ''], parts, 'current')).toMatchObject([{ count: 0 }]);
    });
});

describe('the scroll', () => {
    it('pairs the conflicts and the equal lines', () => {
        const pairs = linePairs(['top', 'a', 'x', 'end'], ['top', 'b', 'c', 'end'], [{ start: 2, count: 1 }], [{ start: 2, count: 2 }]);
        expect(pairs).toContainEqual({ side: 2, result: 2, sideAbove: true, resultAbove: true });
        expect(pairs).toContainEqual({ side: 3, result: 4, sideAbove: true, resultAbove: true });
        expect(pairs).toContainEqual({ side: 4, result: 4, sideAbove: false, resultAbove: false });
        for (let index = 1; index < pairs.length; index++) {
            expect(pairs[index].side).toBeGreaterThanOrEqual(pairs[index - 1].side);
            expect(pairs[index].result).toBeGreaterThanOrEqual(pairs[index - 1].result);
        }
    });

    it('converts a height between two points, and after the last point', () => {
        const points = [
            [100, 200],
            [100, 260],
            [200, 300]
        ] as const;
        expect(mapHeight(points, 50)).toBe(100);
        expect(mapHeight(points, 150)).toBe(280);
        expect(mapHeight(points, 210)).toBe(310);
        expect(mapHeight([], 30)).toBe(30);
    });
});

describe('the marks', () => {
    it('gives the changed lines of a side', () => {
        expect(changedLines(['a', 'b', 'c'], ['a', 'x', 'y', 'c', 'd'])).toEqual([
            { start: 2, count: 2 },
            { start: 5, count: 1 }
        ]);
        expect(changedLines([], [])).toEqual([]);
    });

    it('gives the changed words of each side', () => {
        const words = wordChanges({ current: ['const a = 1;', 'return a;'], incoming: ['const a = 2;', 'return a;'] });
        expect(words).toEqual({ current: [{ line: 0, startColumn: 11, endColumn: 12 }], incoming: [{ line: 0, startColumn: 11, endColumn: 12 }] });
        expect(wordChanges({ current: ['one'], incoming: ['completely different'] })).toEqual({ current: [], incoming: [] });
    });
});
