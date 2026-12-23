import { describe, expect, it } from 'vitest';
import type { FileEntry } from '@shared/files';
import { patchFileList } from './file-list';

const entry = (path: string, change: Partial<FileEntry> = {}): FileEntry => ({
    name: path.slice(path.lastIndexOf('/') + 1),
    path,
    isDirectory: false,
    ignored: false,
    ...change
});

describe('patchFileList', () => {
    const files = ['README.md', 'src/a.ts', 'src/lib/b.ts', 'src2/c.ts'];

    it('adds the new files of a folder and removes the files that are gone', () => {
        const entries = [entry('src/lib', { isDirectory: true }), entry('src/new.ts'), entry('src/debug.log', { ignored: true })];
        expect(patchFileList(files, 'src', entries)).toEqual(['README.md', 'src/lib/b.ts', 'src2/c.ts', 'src/new.ts']);
    });

    it('removes the files of a subfolder that is gone', () => {
        expect(patchFileList(files, 'src', [entry('src/a.ts')])).toEqual(['README.md', 'src/a.ts', 'src2/c.ts']);
        expect(patchFileList(files, '', [entry('README.md'), entry('src2', { isDirectory: true })])).toEqual(['README.md', 'src2/c.ts']);
        expect(patchFileList(files, 'src', undefined)).toEqual(['README.md', 'src2/c.ts']);
    });

    it('returns the same list when nothing changed', () => {
        expect(patchFileList(files, 'src', [entry('src/a.ts'), entry('src/lib', { isDirectory: true })])).toBe(files);
    });
});
