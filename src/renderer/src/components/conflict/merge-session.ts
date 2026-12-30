import type { SaveBase, SaveResult } from '@shared/files';
import {
    choiceLines,
    conflictBlocks,
    locateBlocks,
    parseConflicts,
    resultOf,
    serializeResult,
    shiftRegions,
    type ConflictBlock,
    type ConflictChoice,
    type ConflictRegion,
    type LineRange
} from '@shared/merge-conflict';
import type { monaco } from '../../editor/monaco';

/** The parts of a Monaco model that the session uses. */
export type SessionModel = Pick<
    monaco.editor.ITextModel,
    | 'getAlternativeVersionId'
    | 'getEOL'
    | 'getLineCount'
    | 'getLineMaxColumn'
    | 'getLinesContent'
    | 'onDidChangeContent'
    | 'pushEditOperations'
    | 'pushStackElement'
    | 'dispose'
>;

export type SaveState = 'saved' | 'saving' | 'conflict' | 'failed';

interface Options {
    /** The text of the working file, of the current side, and of the incoming side. */
    working: string;
    current: string;
    incoming: string;
    createModel(text: string): SessionModel;
    save(text: string, base: SaveBase): Promise<SaveResult>;
}

/** The wait after an edit, in milliseconds. Then the session saves the file. */
const SAVE_DELAY = 400;
const BOM = '\uFEFF';

/** True when more than half of the lines of a text end with "\r\n". */
const mostlyCrlf = (text: string) => (text.match(/\r\n/g)?.length ?? 0) * 2 > (text.match(/\n/g)?.length ?? 0);

/** Splits a text into lines without line ends. */
export function linesOf(text: string): string[] {
    return text.replace(/^\uFEFF/, '').split(/\r?\n/);
}

/**
 * The merge of one file: the result in a Monaco model, and the place and the state of each conflict.
 *
 * The working file is the source of truth. The session saves it after each change, and the conflicts that are open keep
 * their markers in it. So no work is lost when the tab closes, and an agent sees the same state.
 */
export class MergeSession {
    readonly model: SessionModel;
    readonly blocks: readonly ConflictBlock[];
    /** The lines of each conflict in the full version of each side. */
    readonly ranges: Record<'current' | 'incoming', LineRange[]>;
    regions: ConflictRegion[];
    /** Changes when a conflict opens or closes, but not when an edit only moves the conflicts. */
    structure = 0;
    saveState: SaveState = 'saved';
    saveError?: string;
    /** Changes at each edit and at each save. A read of the file that started before is then too old. */
    revision = 0;
    private readonly listeners = new Set<() => void>();
    /** The regions at each version of the model, so undo and redo also change the state of the conflicts. */
    private readonly versions = new Map<number, ConflictRegion[]>();
    private readonly bom: string;
    /** The regions after the edit that `replace` does now. */
    private pending?: ConflictRegion[];
    private disk: string;
    /** True when the user changed something after the last save. A file without a change is never saved. */
    private dirty = false;
    private timer?: ReturnType<typeof setTimeout>;
    private saving?: Promise<void>;
    private disposed = false;

    constructor(private readonly options: Options) {
        const parts = parseConflicts(linesOf(options.working).join('\n'));
        const { lines, regions } = resultOf(parts);
        this.disk = options.working;
        this.bom = options.working.startsWith(BOM) ? BOM : '';
        this.blocks = conflictBlocks(parts);
        this.ranges = {
            current: locateBlocks(linesOf(options.current), parts, 'current'),
            incoming: locateBlocks(linesOf(options.incoming), parts, 'incoming')
        };
        this.regions = regions;
        // The model has one kind of line end: the kind that most lines of the file have.
        this.model = options.createModel(lines.join(mostlyCrlf(options.working) ? '\r\n' : '\n'));
        this.versions.set(this.model.getAlternativeVersionId(), regions);
        this.model.onDidChangeContent(event => {
            const undone = event.isUndoing || event.isRedoing ? this.versions.get(this.model.getAlternativeVersionId()) : undefined;
            // The ranges of one event are from the same text. The last edit comes first, so it does not move the others.
            const changes = [...event.changes].sort((a, b) => b.rangeOffset - a.rangeOffset);
            const next =
                undone ??
                this.pending ??
                changes.reduce<ConflictRegion[]>(
                    (list, { range, text }) =>
                        shiftRegions(list, {
                            startLine: range.startLineNumber,
                            startColumn: range.startColumn,
                            endLine: range.endLineNumber,
                            endColumn: range.endColumn,
                            text
                        }),
                    this.regions
                );
            this.setRegions(next);
        });
    }

    /** The number of conflicts that are not resolved. */
    get left(): number {
        return this.regions.filter(region => region.choice === 'open').length;
    }

    /** True when the session has changes that are not on the disk. */
    get busy(): boolean {
        return this.dirty || this.saving !== undefined;
    }

    /** Calls the listener after each change of the text, of a conflict, or of the save state. */
    onChange(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /** True when the text on the disk is the text of the session. */
    matches(working: string): boolean {
        return working === this.disk;
    }

    /** The text of the working file: the result, with the markers of the open conflicts. */
    text(): string {
        return this.bom + serializeResult(this.model.getLinesContent(), this.regions, this.blocks).join(this.model.getEOL());
    }

    /** Resolves a conflict with a choice, or changes the choice. Undo gives the last state again. */
    choose(index: number, choice: ConflictChoice): void {
        this.replace(index, choiceLines(this.blocks[index], choice), choice);
    }

    /** Resolves all open conflicts with one choice. One undo opens them again. */
    chooseAll(choice: ConflictChoice): void {
        this.model.pushStackElement();
        this.regions.forEach((region, index) => {
            if (region.choice === 'open') this.replace(index, choiceLines(this.blocks[index], choice), choice, false);
        });
        this.model.pushStackElement();
    }

    /** Puts an empty line in place of a conflict, so the user can type the text. Returns the line. */
    write(index: number): number {
        this.replace(index, [''], 'edited');
        return this.regions[index].start;
    }

    /** Opens a resolved conflict again. Its lines go out of the result. */
    reopen(index: number): void {
        this.replace(index, [], 'open');
    }

    private replace(index: number, lines: string[], choice: ConflictRegion['choice'], undoStop = true): void {
        const { start, count } = this.regions[index];
        const delta = lines.length - count;
        const next = this.regions.map((region, other): ConflictRegion => {
            if (other === index) return { start, count: lines.length, choice };
            return other > index ? { ...region, start: region.start + delta } : region;
        });
        const { model } = this;
        const total = model.getLineCount();
        const last = { endLineNumber: total, endColumn: model.getLineMaxColumn(total) };
        let edit: { range: monaco.IRange; text: string };
        if (start + count <= total) {
            edit = {
                range: { startLineNumber: start, startColumn: 1, endLineNumber: start + count, endColumn: 1 },
                text: lines.map(line => `${line}\n`).join('')
            };
        } else if (start > 1) {
            edit = {
                range: { startLineNumber: start - 1, startColumn: model.getLineMaxColumn(start - 1), ...last },
                text: lines.map(line => `\n${line}`).join('')
            };
        } else {
            edit = { range: { startLineNumber: 1, startColumn: 1, ...last }, text: lines.join('\n') };
        }
        if (undoStop) model.pushStackElement();
        const version = model.getAlternativeVersionId();
        this.pending = next;
        model.pushEditOperations([], [edit], () => null);
        this.pending = undefined;
        // A choice without lines, for example of a side that removed them, does not change the text.
        if (model.getAlternativeVersionId() === version) this.setRegions(next);
        if (undoStop) model.pushStackElement();
    }

    private setRegions(next: ConflictRegion[]): void {
        if (next.some((region, index) => region.choice !== this.regions[index].choice)) this.structure++;
        this.regions = next;
        this.versions.set(this.model.getAlternativeVersionId(), next);
        this.revision++;
        this.dirty = true;
        clearTimeout(this.timer);
        // After a conflict with the disk, the user selects a version first.
        if (this.saveState !== 'conflict') {
            this.saveState = 'saving';
            this.timer = setTimeout(() => void this.flush(), SAVE_DELAY);
        }
        this.emit();
    }

    /**
     * Saves the changes now. Resolves true when the file on the disk has the text of the session. A file that changed on
     * the disk is not replaced. Then the save state is "conflict".
     */
    async flush(): Promise<boolean> {
        clearTimeout(this.timer);
        this.timer = undefined;
        await this.saving;
        if (this.saveState === 'conflict') return false;
        if (this.dirty) {
            this.saving ??= this.saveNow();
            await this.saving;
        }
        return !this.busy;
    }

    /** Replaces the file on the disk with the text of the session, after a conflict with the disk. */
    async overwrite(disk: string): Promise<boolean> {
        this.disk = disk;
        this.dirty = true;
        this.saveState = 'saving';
        return this.flush();
    }

    private async saveNow(): Promise<void> {
        const text = this.text();
        this.dirty = false;
        this.setSaveState('saving');
        try {
            const result = await this.options.save(text, { text: this.disk });
            this.revision++;
            if (result.status === 'saved') this.disk = text;
            else this.dirty = true;
            this.saving = undefined;
            this.setSaveState(result.status === 'conflict' ? 'conflict' : this.dirty ? 'saving' : 'saved');
        } catch (error) {
            this.dirty = true;
            this.saving = undefined;
            this.setSaveState('failed', error instanceof Error ? error.message : String(error));
        }
    }

    private setSaveState(state: SaveState, error?: string): void {
        this.saveState = state;
        this.saveError = error;
        this.emit();
    }

    private emit(): void {
        if (!this.disposed) for (const listener of [...this.listeners]) listener();
    }

    /** Removes the model. Call `flush` first to keep the last changes. */
    dispose(): void {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.disposed = true;
        this.listeners.clear();
        this.model.dispose();
    }
}
