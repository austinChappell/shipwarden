import { useEffect, useReducer, useRef, type KeyboardEvent, type Ref, useImperativeHandle } from 'react';
import { ArrowUpDown, Check, ChevronsLeft, ChevronsRight, PencilLine, RotateCcw } from 'lucide-react';
import {
    changedLines,
    linePairs,
    mapHeight,
    wordChanges,
    type ConflictChoice,
    type ConflictContents,
    type ConflictRegion,
    type ConflictSide
} from '@shared/merge-conflict';
import { monaco } from '../../editor/monaco';
import { addReviewZone, removeReviewZones } from '../DiffView';
import { Button, Chip, IconButton } from '../ui';
import { linesOf, type MergeSession } from './merge-session';

const SIDES = ['current', 'incoming'] as const;
const SIDE_NAMES: Record<ConflictSide, string> = { current: 'Current', incoming: 'Incoming' };
const CHOICE_NAMES: Record<Exclude<ConflictRegion['choice'], 'open'>, string> = {
    current: 'Current',
    incoming: 'Incoming',
    both: 'Current, then incoming',
    bothIncomingFirst: 'Incoming, then current',
    neither: 'Neither side',
    edited: 'Edited'
};
const LINE_HEIGHT = 20;
/** The height of the bar above each conflict. The CSS class "merge-bar" has the same height. */
const BAR_HEIGHT = 32;
/** The part of the height of a pane, from the top, where the lines of the panes stay at the same height. */
const SYNC_AT = 0.3;

export interface MergeEditorHandle {
    /** Shows the next (1) or the previous (-1) open conflict. Without an open conflict, it shows the resolved conflicts. */
    move(step: 1 | -1): void;
}

interface Props {
    path: string;
    session: MergeSession;
    contents: ConflictContents;
    /** True while the host is not connected. The user can then only read. */
    locked: boolean;
    ref?: Ref<MergeEditorHandle>;
}

type Editor = monaco.editor.IStandaloneCodeEditor;

let nextModel = 0;

/** Makes a model with the language of the file. The scheme keeps the language servers away from it. */
export function mergeModel(path: string, text: string): monaco.editor.ITextModel {
    return monaco.editor.createModel(text, undefined, monaco.Uri.from({ scheme: 'shipwarden-merge', path: `/${nextModel++}/${path}` }));
}

function createEditor(container: HTMLElement, model: monaco.editor.ITextModel, label: string, readOnly: boolean): Editor {
    return monaco.editor.create(container, {
        model,
        theme: 'shipwarden',
        automaticLayout: true,
        fontFamily: '"JetBrains Mono", Menlo, monospace',
        fontSize: 13,
        lineHeight: LINE_HEIGHT,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        renderLineHighlight: readOnly ? 'none' : 'line',
        padding: { top: 8 },
        stickyScroll: { enabled: false },
        folding: false,
        glyphMargin: false,
        lineNumbersMinChars: 4,
        ariaLabel: label,
        readOnly,
        domReadOnly: readOnly
    });
}

/** The height of the top of a line. With `above`, it is the top of the bar above the line. The line can be after the last line. */
function topOf(editor: Editor, line: number, above: boolean): number {
    const total = editor.getModel()?.getLineCount() ?? 1;
    if (line <= total) return editor.getTopForLineNumber(line, above);
    return above ? editor.getBottomForLineNumber(total) : editor.getContentHeight();
}

/** The bar above a conflict in the pane of a side: the button that takes the lines of the side. */
function SideBar({ side, region, empty, locked, onTake }: { side: ConflictSide; region: ConflictRegion; empty: boolean; locked: boolean; onTake(): void }) {
    const taken = region.choice === side;
    const Arrow = side === 'current' ? ChevronsRight : ChevronsLeft;
    return (
        <div className={`merge-bar ${side}${region.choice === 'open' ? ' open' : ''}`}>
            <Button
                size="sm"
                disabled={locked || taken}
                title={taken ? 'The result has the lines of this side' : `Use the lines of the ${side} side in the result`}
                icon={taken ? <Check size={13} strokeWidth={2} /> : <Arrow size={13} strokeWidth={2} />}
                onClick={onTake}
            >
                {taken ? 'Accepted' : `Accept ${side}`}
            </Button>
            {empty && <span className="merge-bar-note">No lines on this side</span>}
        </div>
    );
}

/** The bar above a conflict in the result: its state, and the choices that are not one side. */
function ResultBar(props: {
    index: number;
    total: number;
    region: ConflictRegion;
    /** The height of the space for an open conflict. */
    space: number;
    locked: boolean;
    onChoose(choice: ConflictChoice): void;
    onWrite(): void;
    onReopen(): void;
}) {
    const { index, total, region, space, locked, onChoose } = props;
    const { choice } = region;
    if (choice === 'open') {
        return (
            <>
                <div className="merge-bar result open">
                    <Chip tone="warning">
                        Conflict {index + 1} of {total}
                    </Chip>
                    <Button size="sm" variant="ghost" disabled={locked} title="Use the current lines, then the incoming lines" onClick={() => onChoose('both')}>
                        Both
                    </Button>
                    <Button size="sm" variant="ghost" disabled={locked} title="Use no lines of the two sides" onClick={() => onChoose('neither')}>
                        Neither
                    </Button>
                    <IconButton
                        size="sm"
                        disabled={locked}
                        icon={<PencilLine size={13} strokeWidth={1.8} />}
                        label="Write the lines by hand"
                        onClick={props.onWrite}
                    />
                </div>
                <div className="merge-space" style={{ height: space }} />
            </>
        );
    }
    return (
        <div className="merge-bar result">
            <Chip icon={<Check size={12} strokeWidth={2} />}>{CHOICE_NAMES[choice]}</Chip>
            {(choice === 'both' || choice === 'bothIncomingFirst') && (
                <IconButton
                    size="sm"
                    disabled={locked}
                    icon={<ArrowUpDown size={13} strokeWidth={1.8} />}
                    label="Change the order of the two sides"
                    onClick={() => onChoose(choice === 'both' ? 'bothIncomingFirst' : 'both')}
                />
            )}
            <IconButton
                size="sm"
                disabled={locked}
                icon={<RotateCcw size={13} strokeWidth={1.8} />}
                label="Open this conflict again"
                onClick={props.onReopen}
            />
        </div>
    );
}

/**
 * The three panes of a merge: the current side, the result, and the incoming side. The user takes a side for each
 * conflict, or types in the result. The panes scroll together. In a narrow tab, the result is below the two sides.
 */
export function MergeEditor({ path, session, contents, locked, ref }: Props) {
    const currentRef = useRef<HTMLDivElement>(null);
    const resultRef = useRef<HTMLDivElement>(null);
    const incomingRef = useRef<HTMLDivElement>(null);
    const editors = useRef<Record<ConflictSide | 'result', Editor> | undefined>(undefined);
    /** Moves the other panes to the lines of the result. */
    const syncRef = useRef<() => void>(() => undefined);
    const [, update] = useReducer((count: number) => count + 1, 0);
    const { regions, structure, revision } = session;

    // The editors, and the scroll that keeps them together.
    useEffect(() => {
        if (!currentRef.current || !resultRef.current || !incomingRef.current) return;
        const text = { current: contents.current ?? '', incoming: contents.incoming ?? '' };
        const models = { current: mergeModel(path, text.current), incoming: mergeModel(path, text.incoming) };
        const result = createEditor(resultRef.current, session.model as monaco.editor.ITextModel, 'Result', false);
        const all = {
            current: createEditor(currentRef.current, models.current, 'Current', true),
            incoming: createEditor(incomingRef.current, models.incoming, 'Incoming', true),
            result
        };
        editors.current = all;

        // A line at the left edge marks the other changes of each side. Git put them into the result.
        for (const side of SIDES) {
            const inConflict = (line: number) => session.ranges[side].some(range => line >= range.start && line < range.start + range.count);
            const marks = changedLines(linesOf(contents.base ?? ''), linesOf(text[side])).flatMap(range =>
                Array.from({ length: range.count }, (_, index) => range.start + index).filter(line => !inConflict(line))
            );
            all[side].createDecorationsCollection(
                contents.base === null
                    ? []
                    : marks.map(line => ({ range: new monaco.Range(line, 1, line, 1), options: { linesDecorationsClassName: `merge-changed ${side}` } }))
            );
        }

        let pairs: Record<ConflictSide, ReturnType<typeof linePairs>> | undefined;
        const pairsOf = (side: ConflictSide) => {
            pairs ??= {
                current: linePairs(models.current.getLinesContent(), session.model.getLinesContent(), session.ranges.current, session.regions),
                incoming: linePairs(models.incoming.getLinesContent(), session.model.getLinesContent(), session.ranges.incoming, session.regions)
            };
            return pairs[side].map(pair => [topOf(all[side], pair.side, pair.sideAbove), topOf(result, pair.result, pair.resultAbove)] as const);
        };
        let syncing = false;
        const sync = (from: ConflictSide | 'result') => {
            if (syncing) return;
            syncing = true;
            const height = (editor: Editor) => editor.getScrollTop() + editor.getLayoutInfo().height * SYNC_AT;
            const show = (editor: Editor, at: number) => editor.setScrollTop(at - editor.getLayoutInfo().height * SYNC_AT, monaco.editor.ScrollType.Immediate);
            if (from !== 'result') show(result, mapHeight(pairsOf(from), height(all[from])));
            for (const side of SIDES) {
                if (side === from) continue;
                const points = pairsOf(side).map(([a, b]) => [b, a] as const);
                show(all[side], mapHeight(points, height(result)));
            }
            syncing = false;
        };
        syncRef.current = () => {
            pairs = undefined;
            sync('result');
        };
        const listeners = (['current', 'result', 'incoming'] as const).map(name => all[name].onDidScrollChange(event => event.scrollTopChanged && sync(name)));
        // The pairs of lines change with the text. Wait for a pause in the typing.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const offSession = session.onChange(() => {
            pairs = undefined;
            clearTimeout(timer);
            timer = setTimeout(update, 0);
        });
        update();
        return () => {
            clearTimeout(timer);
            offSession();
            editors.current = undefined;
            for (const listener of listeners) listener.dispose();
            result.setModel(null);
            for (const editor of Object.values(all)) editor.dispose();
            for (const model of Object.values(models)) model.dispose();
        };
    }, [path, session, contents]);

    const move = (step: 1 | -1) => {
        const editor = editors.current?.result;
        if (!editor) return;
        const open = session.regions.filter(region => region.choice === 'open');
        const places = (open.length ? open : session.regions).map(region => topOf(editor, region.start, true));
        const now = editor.getScrollTop() + editor.getLayoutInfo().height * SYNC_AT;
        const next = step === 1 ? places.find(place => place > now + 1) : places.findLast(place => place < now - 1);
        // The search starts again at the other end of the file.
        const place = next ?? (step === 1 ? places[0] : places.at(-1));
        if (place !== undefined) editor.setScrollTop(place - editor.getLayoutInfo().height * SYNC_AT);
    };
    useImperativeHandle(ref, () => ({ move }));

    // Show the first open conflict.
    // biome-ignore lint/correctness/useExhaustiveDependencies: The editors are new when "contents" changes.
    useEffect(() => {
        const editor = editors.current?.result;
        const first = session.regions.find(region => region.choice === 'open');
        if (!editor || !first) return;
        // The bars above the conflicts get their space in a later effect.
        const frame = requestAnimationFrame(() => {
            if (editors.current?.result !== editor) return;
            editor.setScrollTop(topOf(editor, first.start, true) - editor.getLayoutInfo().height * SYNC_AT);
            syncRef.current();
        });
        return () => cancelAnimationFrame(frame);
    }, [session, contents]);

    // biome-ignore lint/correctness/useExhaustiveDependencies: The editors are new when "session" or "contents" changes.
    useEffect(() => {
        editors.current?.result.updateOptions({ readOnly: locked });
    }, [locked, session, contents]);

    // The bars above the conflicts. They change only when a conflict opens or closes. Monaco moves them after an edit.
    // biome-ignore lint/correctness/useExhaustiveDependencies: "structure" and "contents" make the bars again.
    useEffect(() => {
        const all = editors.current;
        if (!all) return;
        const handles = session.regions.flatMap((region, index) => {
            const block = session.blocks[index];
            const space = Math.max(1, block.current.length, block.incoming.length) * LINE_HEIGHT;
            const sides = SIDES.map(side =>
                addReviewZone(
                    all[side],
                    session.ranges[side][index].start - 1,
                    <SideBar side={side} region={region} empty={!block[side].length} locked={locked} onTake={() => session.choose(index, side)} />,
                    { height: BAR_HEIGHT }
                )
            );
            const result = addReviewZone(
                all.result,
                Math.min(region.start - 1, session.model.getLineCount()),
                <ResultBar
                    index={index}
                    total={session.regions.length}
                    region={region}
                    space={space}
                    locked={locked}
                    onChoose={choice => session.choose(index, choice)}
                    onReopen={() => session.reopen(index)}
                    onWrite={() => {
                        const line = session.write(index);
                        all.result.setPosition({ lineNumber: line, column: 1 });
                        all.result.focus();
                    }}
                />,
                { height: BAR_HEIGHT + (region.choice === 'open' ? space : 0) }
            );
            return [...sides, result];
        });
        syncRef.current();
        return () => removeReviewZones(handles);
    }, [session, contents, structure, locked]);

    // The colors of the lines of each conflict.
    // biome-ignore lint/correctness/useExhaustiveDependencies: "revision" changes after each edit.
    useEffect(() => {
        const all = editors.current;
        if (!all) return;
        const warning = getComputedStyle(document.documentElement).getPropertyValue('--warning').trim();
        const ruler = (open: boolean) => (open && warning ? { overviewRuler: { color: warning, position: monaco.editor.OverviewRulerLane.Full } } : {});
        const lines = (start: number, count: number, className: string, open = false) => ({
            range: new monaco.Range(start, 1, start + count - 1, 1),
            options: { isWholeLine: true, className: `merge-lines ${className}`, ...ruler(open) }
        });
        const collections = SIDES.map(side =>
            all[side].createDecorationsCollection(
                session.ranges[side].flatMap((range, index) => {
                    if (!range.count) return [];
                    const { choice } = session.regions[index];
                    const open = choice === 'open';
                    const words = open ? wordChanges(session.blocks[index])[side] : [];
                    const used = open || choice === side || choice === 'both' || choice === 'bothIncomingFirst';
                    return [
                        lines(range.start, range.count, used ? side : 'unused', open),
                        ...words.map(word => ({
                            range: new monaco.Range(range.start + word.line, word.startColumn, range.start + word.line, word.endColumn),
                            options: { inlineClassName: `merge-word ${side}` }
                        }))
                    ];
                })
            )
        );
        collections.push(
            all.result.createDecorationsCollection(
                session.regions.flatMap(region =>
                    region.count
                        ? [lines(region.start, region.count, region.choice === 'current' || region.choice === 'incoming' ? region.choice : 'mixed')]
                        : []
                )
            )
        );
        return () => {
            for (const collection of collections) collection.clear();
        };
    }, [session, contents, revision]);

    const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== 'F7') return;
        event.preventDefault();
        event.stopPropagation();
        move(event.shiftKey ? -1 : 1);
    };
    const anyOpen = regions.some(region => region.choice === 'open');

    const sidePane = (side: ConflictSide, body: Ref<HTMLDivElement>) => {
        const { title, detail } = contents.labels[side];
        return (
            <section className={`merge-pane ${side}`} aria-label={SIDE_NAMES[side]}>
                <header className="merge-pane-header">
                    <span className={`merge-side ${side}`}>{SIDE_NAMES[side]}</span>
                    <span className="merge-pane-title" title={detail ? `${title}: ${detail}` : title}>
                        {title}
                        {detail && <span className="merge-pane-detail"> {detail}</span>}
                    </span>
                    <Button
                        size="sm"
                        variant="ghost"
                        disabled={locked || !anyOpen}
                        title={`Use the lines of the ${side} side for all open conflicts`}
                        onClick={() => session.chooseAll(side)}
                    >
                        Accept all
                    </Button>
                </header>
                <div className="merge-pane-body" ref={body} />
            </section>
        );
    };

    return (
        <div className="merge-editor" onKeyDownCapture={onKeyDown}>
            <div className="merge-panes">
                {sidePane('current', currentRef)}
                <section className="merge-pane result" aria-label="Result">
                    <header className="merge-pane-header">
                        <span className="merge-side result">Result</span>
                        <span className="merge-pane-title">
                            <span className="merge-pane-detail">You can edit this text</span>
                        </span>
                    </header>
                    <div className="merge-pane-body" ref={resultRef} />
                </section>
                {sidePane('incoming', incomingRef)}
            </div>
        </div>
    );
}
