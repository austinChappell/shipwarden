import { diffLines } from 'diff';

/** One line of the difference between two versions of a text. */
export interface TextDiffLine {
    kind: 'same' | 'added' | 'removed';
    text: string;
}

/** Compares two versions of a text line by line. With no old version, all lines are "added". */
export function textDiff(before: string | null, after: string): TextDiffLine[] {
    if (before === null) return splitLines(after).map(text => ({ kind: 'added', text }));
    return diffLines(before, after).flatMap(part =>
        splitLines(part.value).map((text): TextDiffLine => ({ kind: part.added ? 'added' : part.removed ? 'removed' : 'same', text }))
    );
}

/** Splits a text into lines. The line break at the end makes no empty line. */
function splitLines(text: string): string[] {
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    return lines;
}
