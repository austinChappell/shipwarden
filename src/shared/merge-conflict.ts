import { diffArrays, diffWordsWithSpace } from 'diff';

/**
 * The two sides of a merge conflict. "current" is stage 2 of the git index ("ours"), and "incoming" is stage 3
 * ("theirs"). In a rebase, "current" is the branch that the rebase moves onto, and "incoming" is the commit of the user.
 */
export type ConflictSide = 'current' | 'incoming';

/** The text that replaces one conflict. "both" puts the current lines first. */
export const CONFLICT_CHOICES = ['current', 'incoming', 'both', 'bothIncomingFirst', 'neither'] as const;
export type ConflictChoice = (typeof CONFLICT_CHOICES)[number];

/** The name of a side for the user, for example the branch, and a second text, for example the subject of the commit. */
export interface ConflictLabel {
    title: string;
    detail?: string;
}

/** The versions of a file with a merge conflict. A version is null when the file does not exist in it. */
export interface ConflictContents {
    /** The common version of the two sides (stage 1 of the index). */
    base: string | null;
    current: string | null;
    incoming: string | null;
    /** The working file. It has the conflict markers of the conflicts that are not resolved. */
    working: string | null;
    /** True when a version is not UTF-8 text. Then all versions are null, and the user can only take a full side. */
    binary: boolean;
    /** The sides that have the file. */
    has: Record<ConflictSide, boolean>;
    labels: Record<ConflictSide, ConflictLabel>;
}

/** One conflict of a file. The lines have no "\n". They keep a "\r" at the end. */
export interface ConflictBlock {
    current: string[];
    /** The common lines. They are only in a file with the "diff3" or "zdiff3" conflict style. */
    base?: string[];
    incoming: string[];
    /** All lines of the conflict with its markers. */
    raw: string[];
}

export type ConflictPart = { kind: 'text'; lines: string[] } | { kind: 'conflict'; block: ConflictBlock };

const START = /^<{7}(?: .*)?\r?$/;
const BASE = /^\|{7}(?: .*)?\r?$/;
const MIDDLE = /^={7}\r?$/;
const END = /^>{7}(?: .*)?\r?$/;

/** Reads one conflict that starts at `lines[from]`. Returns undefined when a marker is missing. */
function readBlock(lines: readonly string[], from: number): ConflictBlock | undefined {
    const block = { current: [] as string[], base: undefined as string[] | undefined, incoming: [] as string[] };
    let target = block.current;
    let middle = false;
    for (let index = from + 1; index < lines.length; index++) {
        const line = lines[index];
        if (START.test(line)) return undefined;
        if (!middle && !block.base && BASE.test(line)) {
            block.base = [];
            target = block.base;
        } else if (!middle && MIDDLE.test(line)) {
            middle = true;
            target = block.incoming;
        } else if (END.test(line)) {
            if (!middle) return undefined;
            const { current, base, incoming } = block;
            return { current, ...(base ? { base } : {}), incoming, raw: lines.slice(from, index + 1) };
        } else {
            target.push(line);
        }
    }
    return undefined;
}

/** Splits a file into its conflicts and the text between them. A conflict with a missing marker stays text. */
export function parseConflicts(text: string): ConflictPart[] {
    const lines = text.split('\n');
    const parts: ConflictPart[] = [];
    let plain: string[] = [];
    for (let index = 0; index < lines.length; ) {
        const block = START.test(lines[index]) ? readBlock(lines, index) : undefined;
        if (!block) {
            plain.push(lines[index++]);
            continue;
        }
        if (plain.length) parts.push({ kind: 'text', lines: plain });
        plain = [];
        parts.push({ kind: 'conflict', block });
        index += block.raw.length;
    }
    if (plain.length) parts.push({ kind: 'text', lines: plain });
    return parts;
}

/** Returns the conflicts of a file, from the top. */
export function conflictBlocks(parts: readonly ConflictPart[]): ConflictBlock[] {
    return parts.flatMap(part => (part.kind === 'conflict' ? [part.block] : []));
}

/** True when the text has a line that looks like the start or the end of a conflict. */
export function hasConflictMarkers(text: string): boolean {
    return text.split('\n').some(line => START.test(line) || END.test(line));
}

/** Returns the lines that a choice gives. */
export function choiceLines(block: Pick<ConflictBlock, 'current' | 'incoming'>, choice: ConflictChoice): string[] {
    if (choice === 'current') return [...block.current];
    if (choice === 'incoming') return [...block.incoming];
    if (choice === 'both') return [...block.current, ...block.incoming];
    if (choice === 'bothIncomingFirst') return [...block.incoming, ...block.current];
    return [];
}

/** Replaces one conflict (`index` from 0), or all conflicts, with a choice. The other lines do not change. */
export function resolveConflictText(text: string, choice: ConflictChoice, index?: number): string {
    let count = -1;
    return parseConflicts(text)
        .flatMap(part => {
            if (part.kind === 'text') return part.lines;
            count++;
            return index === undefined || index === count ? choiceLines(part.block, choice) : part.block.raw;
        })
        .join('\n');
}

/** A range of lines. The first line is 1. With the count 0, the range is the place before the line `start`. */
export interface LineRange {
    start: number;
    count: number;
}

/**
 * The place of one conflict in the result. An open conflict has no lines in the result. `serializeResult` puts its
 * markers there. "edited" means that the user changed the lines by hand.
 */
export interface ConflictRegion extends LineRange {
    choice: 'open' | 'edited' | ConflictChoice;
}

/** Returns the lines of the result without the conflicts, and the place of each conflict. */
export function resultOf(parts: readonly ConflictPart[]): { lines: string[]; regions: ConflictRegion[] } {
    const lines: string[] = [];
    const regions: ConflictRegion[] = [];
    for (const part of parts) {
        if (part.kind === 'text') lines.push(...part.lines);
        else regions.push({ start: lines.length + 1, count: 0, choice: 'open' });
    }
    return { lines, regions };
}

/** Returns the lines of the file for the disk: the result, with the markers of each open conflict at its place. */
export function serializeResult(lines: readonly string[], regions: readonly ConflictRegion[], blocks: readonly ConflictBlock[]): string[] {
    const file: string[] = [];
    let next = 0;
    regions.forEach((region, index) => {
        if (region.choice !== 'open') return;
        const at = Math.max(next, Math.min(region.start - 1, lines.length));
        file.push(...lines.slice(next, at), ...blocks[index].raw);
        next = at;
    });
    return [...file, ...lines.slice(next)];
}

/** An edit of a text, with the range of Monaco: lines and columns from 1. */
export interface TextEdit {
    startLine: number;
    startColumn: number;
    endLine: number;
    endColumn: number;
    text: string;
}

/**
 * Moves the conflicts after an edit of the result. An edit that touches the lines of a resolved conflict makes it
 * "edited". An open conflict never goes away: when the edit removes the lines around it, it stays at that place.
 */
export function shiftRegions(regions: readonly ConflictRegion[], edit: TextEdit): ConflictRegion[] {
    const newLines = edit.text.split('\n').length - 1;
    // An edit from the start of a line to the start of a line, with full lines of text, changes only full lines.
    const fullLines = edit.startColumn === 1 && edit.endColumn === 1 && (edit.text === '' || edit.text.endsWith('\n'));
    const from = edit.startLine;
    const to = fullLines ? edit.endLine : edit.endLine + 1;
    const added = fullLines ? newLines : newLines + 1;
    const delta = added - (to - from);
    return regions.map(region => {
        const end = region.start + region.count;
        if (to <= region.start) return delta ? { ...region, start: region.start + delta } : region;
        if (from >= end) return region;
        const choice = region.choice === 'open' ? 'open' : 'edited';
        if (from >= region.start) return { start: region.start, count: from - region.start + added + Math.max(0, end - to), choice };
        return { start: from + added, count: Math.max(0, end - to), choice };
    });
}

/** The longest time of one comparison, in milliseconds. A large file with many changes then gives a simple result. */
const DIFF_TIMEOUT = 500;

/** The runs of equal lines of two texts: the first lines (from 0) and the count. */
function equalRuns(a: readonly string[], b: readonly string[]): { a: number; b: number; count: number }[] {
    const changes = diffArrays([...a], [...b], { timeout: DIFF_TIMEOUT }) ?? [];
    const runs: { a: number; b: number; count: number }[] = [];
    let inA = 0;
    let inB = 0;
    for (const change of changes) {
        const count = change.value.length;
        if (!change.added && !change.removed) runs.push({ a: inA, b: inB, count });
        if (!change.added) inA += count;
        if (!change.removed) inB += count;
    }
    return runs;
}

const matchesAt = (lines: readonly string[], at: number, wanted: readonly string[]) =>
    at >= 0 && at + wanted.length <= lines.length && wanted.every((line, index) => lines[at + index] === line);

/**
 * Finds the lines of each conflict in the full version of one side. The conflicts come from the working file, so the
 * line numbers are different: the working file also has the changes of the other side.
 */
export function locateBlocks(sideLines: readonly string[], parts: readonly ConflictPart[], side: ConflictSide): LineRange[] {
    // The working file with only the lines of this side. It is near to the version of the side.
    const view: string[] = [];
    const blocks: { at: number; lines: string[] }[] = [];
    for (const part of parts) {
        if (part.kind === 'conflict') blocks.push({ at: view.length, lines: part.block[side] });
        view.push(...(part.kind === 'text' ? part.lines : part.block[side]));
    }
    const runs = equalRuns(view, sideLines);
    /** The place in the side that agrees with a place in the view. */
    const placeOf = (line: number): number => {
        let place = 0;
        for (const run of runs) {
            if (line < run.a) break;
            place = run.b + Math.min(line - run.a, run.count);
        }
        return place;
    };
    let previousEnd = 0;
    return blocks.map(({ at, lines }) => {
        const expected = Math.max(previousEnd, placeOf(at));
        let found = expected;
        if (lines.length && !matchesAt(sideLines, expected, lines)) {
            // The comparison can pair a repeated line, for example "}", with a different copy. Use the nearest copy.
            let best = Number.POSITIVE_INFINITY;
            for (let line = previousEnd; line + lines.length <= sideLines.length; line++) {
                if (Math.abs(line - expected) < best && matchesAt(sideLines, line, lines)) {
                    best = Math.abs(line - expected);
                    found = line;
                }
            }
        }
        // A person can change the text between the markers. Then no copy exists, and the range is only a place.
        const count = matchesAt(sideLines, found, lines) ? lines.length : 0;
        previousEnd = found + count;
        return { start: found + 1, count };
    });
}

/** Returns the lines of `side` that are not in `base`. */
export function changedLines(base: readonly string[], side: readonly string[]): LineRange[] {
    const ranges: LineRange[] = [];
    let next = 0;
    for (const run of [...equalRuns(base, side), { a: base.length, b: side.length, count: 0 }]) {
        if (run.b > next) ranges.push({ start: next + 1, count: run.b - next });
        next = run.b + run.count;
    }
    return ranges;
}

/**
 * A pair of places that must be at the same height in two panes. A place is the top of a line. With "above", the place is
 * the top of the bar above the line, when the line has one.
 */
export interface LinePair {
    side: number;
    result: number;
    sideAbove: boolean;
    resultAbove: boolean;
}

/**
 * Returns the pairs of lines that keep a side and the result together during a scroll: the start and the end of each
 * conflict, and of each run of equal lines between two conflicts. Both values increase from pair to pair.
 */
export function linePairs(
    sideLines: readonly string[],
    resultLines: readonly string[],
    sideRanges: readonly LineRange[],
    regions: readonly LineRange[]
): LinePair[] {
    const pairs: LinePair[] = [];
    const between = (sideFrom: number, sideTo: number, resultFrom: number, resultTo: number) => {
        for (const run of equalRuns(sideLines.slice(sideFrom - 1, sideTo - 1), resultLines.slice(resultFrom - 1, resultTo - 1))) {
            pairs.push({ side: sideFrom + run.a, result: resultFrom + run.b, sideAbove: false, resultAbove: false });
            pairs.push({ side: sideFrom + run.a + run.count, result: resultFrom + run.b + run.count, sideAbove: true, resultAbove: true });
        }
    };
    let side = 1;
    let result = 1;
    sideRanges.forEach((range, index) => {
        const region = regions[index];
        between(side, range.start, result, region.start);
        side = range.start + range.count;
        result = region.start + region.count;
        pairs.push({ side: range.start, result: region.start, sideAbove: true, resultAbove: true });
        // A conflict without lines ends below its own bar.
        pairs.push({ side, result, sideAbove: range.count > 0, resultAbove: region.count > 0 });
    });
    between(side, sideLines.length + 1, result, resultLines.length + 1);
    return pairs;
}

/** Converts a height in one pane to the height in the other pane. `points` has the pairs of heights, from the top. */
export function mapHeight(points: readonly (readonly [number, number])[], height: number): number {
    let [fromA, fromB] = [0, 0];
    for (const [a, b] of points) {
        if (height < a) return fromB + ((height - fromA) * (b - fromB)) / (a - fromA);
        [fromA, fromB] = [a, b];
    }
    return fromB + height - fromA;
}

/** A part of a line. The columns start at 1, and the end is exclusive. The line is an index from 0. */
export interface WordRange {
    line: number;
    startColumn: number;
    endColumn: number;
}

/** The longest text of a side that gets word marks. */
const MAX_WORD_TEXT = 20_000;

/**
 * Returns the words of each side of a conflict that the other side does not have. When the sides have almost no common
 * text, it returns nothing, because marks on all words do not help.
 */
export function wordChanges(block: Pick<ConflictBlock, 'current' | 'incoming'>): Record<ConflictSide, WordRange[]> {
    const result: Record<ConflictSide, WordRange[]> = { current: [], incoming: [] };
    const current = block.current.join('\n');
    const incoming = block.incoming.join('\n');
    if (!current || !incoming || current.length + incoming.length > MAX_WORD_TEXT) return result;
    const changes = diffWordsWithSpace(current, incoming);
    const common = changes.reduce((sum, change) => (change.added || change.removed ? sum : sum + change.value.trim().length), 0);
    if (common < Math.min(current.length, incoming.length) * 0.3) return result;
    const at = { current: { line: 0, column: 1 }, incoming: { line: 0, column: 1 } };
    const move = (side: ConflictSide, value: string, mark: boolean) => {
        value.split('\n').forEach((text, index) => {
            if (index > 0) at[side] = { line: at[side].line + 1, column: 1 };
            const { line, column } = at[side];
            if (mark && text) result[side].push({ line, startColumn: column, endColumn: column + text.length });
            at[side].column += text.length;
        });
    };
    for (const change of changes) {
        if (!change.added) move('current', change.value, !!change.removed);
        if (!change.removed) move('incoming', change.value, !!change.added);
    }
    return result;
}
