import { findFilePaths, worktreeRelativePath, type FilePathMatch } from '@shared/file-paths';
import { pathOnHost } from '@shared/workspace-path';

/** Opens a file of a worktree in a file tab. App sets it. */
type FileOpener = (worktree: string, path: string, line?: number, column?: number) => void;

let opener: FileOpener | undefined;

/** Sets the function that opens a file tab. Returns a function that removes it. */
export function setFileOpener(next: FileOpener): () => void {
    opener = next;
    return () => {
        if (opener === next) opener = undefined;
    };
}

/** The time in milliseconds that the result of a file check stays valid. Agents make and delete files. */
const CHECK_TTL_MS = 10_000;

const checks = new Map<string, { at: number; result: Promise<boolean> }>();

/** Returns true when the path is a file in the worktree. The function keeps the result for a few seconds. */
export function isWorktreeFile(worktree: string, path: string): Promise<boolean> {
    const key = `${worktree}\0${path}`;
    const now = Date.now();
    const cached = checks.get(key);
    if (cached && now - cached.at < CHECK_TTL_MS) {
        return cached.result;
    }
    const result = window.shipwarden.files.info(worktree, path).then(
        () => true,
        () => false
    );
    checks.set(key, { at: now, result });
    return result;
}

/** A file path in a line of text, with its path relative to the worktree. */
export interface FileLink extends FilePathMatch {
    /** The path relative to the worktree. */
    file: string;
}

/** Returns the file paths of the text that are files of the worktree. `cwd` is the folder for relative paths. */
export async function findFileLinks(text: string, worktree: string, cwd?: string): Promise<FileLink[]> {
    // The output of an agent on an SSH host has paths of the host, not `sw-ssh://` paths.
    const root = pathOnHost(worktree);
    const folder = cwd && pathOnHost(cwd);
    const candidates = findFilePaths(text).flatMap(match => {
        const file = worktreeRelativePath(match.path, root, folder);
        return file ? [{ ...match, file }] : [];
    });
    const exists = await Promise.all(candidates.map(link => isWorktreeFile(worktree, link.file)));
    return candidates.filter((_, index) => exists[index]);
}

/**
 * True for the click that opens a file link: a click with the main button, with or without ⌘ or Ctrl.
 * A click that ends a text selection does not open the file, so the user can still select a path to copy it.
 * The second click of a double-click does not open the file again.
 */
export function isFileLinkClick(event: { button: number; detail: number; shiftKey: boolean; altKey: boolean }, hasSelection: boolean): boolean {
    return event.button === 0 && event.detail <= 1 && !event.shiftKey && !event.altKey && !hasSelection;
}

/** Opens the file in a file tab, at the line of the link. Returns false when the app cannot open files. */
export function openFileLink(worktree: string, link: Pick<FileLink, 'file' | 'line' | 'column'>): boolean {
    if (!opener) {
        return false;
    }
    opener(worktree, link.file, link.line, link.column);
    return true;
}
