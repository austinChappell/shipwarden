import { parentPath, type FileEntry } from '@shared/files';

/**
 * Returns the file list of a worktree after a change of one folder. `entries` is the new content of the folder, or
 * undefined when the folder does not exist now. The files in the subfolders stay, but not the files of a subfolder that
 * is gone. The list has no files that git ignores. The same list comes back when nothing changed.
 */
export function patchFileList(files: string[], directory: string, entries: readonly FileEntry[] | undefined): string[] {
    const prefix = directory ? `${directory}/` : '';
    const here = new Set((entries ?? []).filter(entry => !entry.isDirectory && !entry.ignored).map(entry => entry.path));
    const folders = new Set((entries ?? []).filter(entry => entry.isDirectory).map(entry => entry.path));
    const known = new Set<string>();
    const kept = files.filter(file => {
        if (!file.startsWith(prefix)) return true;
        if (parentPath(file) === directory) {
            known.add(file);
            return here.has(file);
        }
        const slash = file.indexOf('/', prefix.length);
        return folders.has(file.slice(0, slash));
    });
    const added = [...here].filter(file => !known.has(file));
    return added.length === 0 && kept.length === files.length ? files : [...kept, ...added];
}
