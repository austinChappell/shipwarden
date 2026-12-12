import { errorText } from '../util';
import { showToast } from './Toast';

/**
 * The undo list of the page. A destructive action (for example "Remove the comment") calls `offerUndo` after it
 * changes the data. A toast then shows an "Undo" button and a bar that tells the time until it closes. ⌘Z (Ctrl+Z)
 * undoes the newest action of the list, also after the toast closed.
 *
 * The undo of an entry puts back what the action removed. It does not put back a full old copy, so a change after
 * the action stays.
 */

/** The time that the undo toast stays on the screen, in milliseconds. */
export const UNDO_TOAST_MS = 8000;

/** The most entries that the list keeps. The oldest entry goes first. */
const MAX_ENTRIES = 20;

export interface UndoEntry {
    /** What the action did, in one short sentence. For example "Removed octo/api#12 from the group". */
    title: string;
    /** More text about the action. */
    detail?: string;
    /** Puts back what the action removed. An error shows in a toast. */
    undo(): Promise<void> | void;
}

let entries: UndoEntry[] = [];

/** Adds the entry to the undo list, and shows the toast with the "Undo" button. */
export function offerUndo(entry: UndoEntry): void {
    entries = [...entries.slice(-(MAX_ENTRIES - 1)), entry];
    showToast(entry.title, entry.detail, {
        action: { label: 'Undo', title: `Undo (${undoKeyLabel()})`, run: () => void runUndo(entry) },
        duration: UNDO_TOAST_MS
    });
}

/** Undoes the newest entry of the list. Returns false when the list is empty. */
export function undoLast(): boolean {
    const last = entries[entries.length - 1];
    if (!last) return false;
    void runUndo(last);
    return true;
}

/** True when the list has an entry. */
export function canUndo(): boolean {
    return entries.length > 0;
}

/** Removes all entries. For the tests. */
export function clearUndo(): void {
    entries = [];
}

async function runUndo(entry: UndoEntry): Promise<void> {
    // An entry undoes one time only. The toast button and ⌘Z can both ask for it.
    if (!entries.includes(entry)) return;
    entries = entries.filter(item => item !== entry);
    try {
        await entry.undo();
        showToast('Undone', entry.title);
    } catch (error) {
        showToast('The undo did not work', errorText(error), { error: true });
    }
}

/** The key of the undo: ⌘Z on a Mac, else Ctrl+Z. */
function undoKeyLabel(): string {
    return navigator.platform.toLowerCase().startsWith('mac') ? '⌘Z' : 'Ctrl+Z';
}

/**
 * True when the key event is ⌘Z (Ctrl+Z) for the undo list of the page. A text field, an editor, and a terminal keep
 * ⌘Z for their own undo. An open dialog also keeps it.
 */
export function isPageUndoKey(event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'target'>, mac: boolean): boolean {
    if (event.key.toLowerCase() !== 'z' || event.shiftKey || event.altKey) return false;
    if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return false;
    const target = event.target;
    if (typeof Element === 'undefined' || !(target instanceof Element)) return true;
    return !target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], .xterm, .monaco-editor, .cm-editor');
}
