import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileService, MAX_RANGE_BYTES, parseGitGrep, resolveInside, textHash } from './file-service';

describe('FileService', () => {
    let root: string;
    let trashed: string[] = [];
    const service = new FileService(async file => {
        trashed.push(file);
        await fs.rm(file, { recursive: true });
    });

    beforeEach(async () => {
        root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'shipwarden-files-')));
        execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
        await fs.mkdir(path.join(root, 'src'));
        await fs.mkdir(path.join(root, 'build'));
        await fs.mkdir(path.join(root, '.github'));
        await fs.writeFile(path.join(root, '.gitignore'), 'build/\n*.log\n');
        await fs.writeFile(path.join(root, 'README.md'), '# Demo\nHello World\n');
        await fs.writeFile(path.join(root, 'package.json'), '{}\n');
        await fs.writeFile(path.join(root, 'debug.log'), 'hello log\n');
        await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const hello = "world";\n');
        await fs.writeFile(path.join(root, 'build', 'out.js'), 'hello build\n');
        await fs.writeFile(path.join(root, 'image.bin'), Buffer.from([1, 0, 2, 0]));
    });

    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
        trashed = [];
    });

    it('lists a folder with folders first, hides .git and marks ignored entries', async () => {
        const entries = await service.listDirectory(root, '');
        expect(entries.map(entry => [entry.name, entry.isDirectory, entry.ignored])).toEqual([
            ['.github', true, false],
            ['build', true, true],
            ['src', true, false],
            ['.gitignore', false, false],
            ['debug.log', false, true],
            ['image.bin', false, false],
            ['package.json', false, false],
            ['README.md', false, false]
        ]);
    });

    it('lists a subfolder with relative paths', async () => {
        const entries = await service.listDirectory(root, 'src');
        expect(entries).toEqual([{ name: 'index.ts', path: 'src/index.ts', isDirectory: false, ignored: false }]);
    });

    it('lists the files that git does not ignore', async () => {
        const files = await service.listFiles(root);
        expect(files.sort()).toEqual(['.gitignore', 'README.md', 'image.bin', 'package.json', 'src/index.ts']);
    });

    it('searches file contents, ignores case and skips ignored files', async () => {
        const result = await service.searchContents(root, 'hello');
        expect(result.truncated).toBe(false);
        expect(result.matches).toEqual([
            { path: 'README.md', line: 2, text: 'Hello World' },
            { path: 'src/index.ts', line: 1, text: 'export const hello = "world";' }
        ]);
    });

    it('matches case when caseSensitive is true', async () => {
        const result = await service.searchContents(root, 'Hello', true);
        expect(result.matches).toEqual([{ path: 'README.md', line: 2, text: 'Hello World' }]);
    });

    it('returns no matches for an empty query or a query with no matches', async () => {
        expect((await service.searchContents(root, '  ')).matches).toEqual([]);
        expect((await service.searchContents(root, 'no-such-text')).matches).toEqual([]);
    });

    it('reads and writes text files', async () => {
        await service.writeFile(root, 'src/index.ts', 'changed\n');
        expect(await service.readFile(root, 'src/index.ts')).toBe('changed\n');
    });

    it('saves a file only when the file on disk is the file of the hash', async () => {
        const file = path.join(root, 'README.md');
        const old = textHash('# Demo\nHello World\n');
        expect(await service.saveFile(root, 'README.md', 'new\n', textHash('other'))).toEqual({ status: 'conflict', hash: old });
        expect(await fs.readFile(file, 'utf8')).toBe('# Demo\nHello World\n');
        expect(await service.saveFile(root, 'README.md', 'new\n', old)).toEqual({ status: 'saved', hash: textHash('new\n') });
        // The same save again is not a conflict: the first one finished, but its answer did not come.
        expect(await service.saveFile(root, 'README.md', 'new\n', old)).toMatchObject({ status: 'saved' });
        await fs.rm(file);
        expect(await service.saveFile(root, 'README.md', 'x\n', textHash('new\n'))).toEqual({ status: 'conflict', hash: null });
        expect(await service.saveFile(root, 'README.md', 'x\n', null)).toMatchObject({ status: 'saved' });
        // The folder of the deleted file can be gone too.
        expect(await service.saveFile(root, 'gone/deep/a.ts', 'x\n', null)).toMatchObject({ status: 'saved' });
        expect(await service.readFile(root, 'gone/deep/a.ts')).toBe('x\n');
        await expect(service.saveFile(root, '../x', 'x', null)).rejects.toThrow('outside the worktree');
    });

    it('does not open binary files', async () => {
        await expect(service.readFile(root, 'image.bin')).rejects.toThrow('binary');
    });

    it('reads a range of bytes, and refuses a range that is not valid or a link out of the worktree', async () => {
        expect((await service.readRange(root, 'README.md', 2, 4)).toString('utf8')).toBe('Demo');
        // A read after the end of the file gives fewer bytes.
        expect((await service.readRange(root, 'image.bin', 2, 100)).toString('hex')).toBe('0200');
        await expect(service.readRange(root, 'README.md', -1, 4)).rejects.toThrow('integers that are 0 or more');
        await expect(service.readRange(root, 'README.md', 0, MAX_RANGE_BYTES + 1)).rejects.toThrow('at most');
        await expect(service.readRange(root, '../secret', 0, 4)).rejects.toThrow('outside the worktree');
        await expect(service.readRange(root, 'src', 0, 4)).rejects.toThrow('not a file');
        const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'shipwarden-outside-'));
        await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
        await fs.symlink(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'));
        await expect(service.readRange(root, 'link.txt', 0, 4)).rejects.toThrow('outside the worktree');
        await fs.rm(outside, { recursive: true, force: true });
    });

    it('does not read or write outside the worktree', async () => {
        await expect(service.readFile(root, '../outside.txt')).rejects.toThrow('outside the worktree');
        await expect(service.writeFile(root, '/etc/hosts', 'x')).rejects.toThrow('outside the worktree');
    });

    describe('changes of files and folders', () => {
        const isFile = (relative: string) =>
            fs.stat(path.join(root, relative)).then(
                stat => stat.isFile(),
                () => false
            );
        const isFolder = (relative: string) =>
            fs.stat(path.join(root, relative)).then(
                stat => stat.isDirectory(),
                () => false
            );

        it('makes an empty file and its missing folders', async () => {
            await service.createFile(root, 'src/new/a.ts');
            expect(await fs.readFile(path.join(root, 'src/new/a.ts'), 'utf8')).toBe('');
        });

        it('does not replace a file that exists', async () => {
            await expect(service.createFile(root, 'README.md')).rejects.toThrow('already exists');
            expect(await service.readFile(root, 'README.md')).toContain('Hello World');
        });

        it('makes a folder with its parents and refuses one that exists', async () => {
            await service.createFolder(root, 'docs/guides');
            expect(await isFolder('docs/guides')).toBe(true);
            await expect(service.createFolder(root, 'src')).rejects.toThrow('already exists');
        });

        it('refuses names that are not valid', async () => {
            await expect(service.createFile(root, '../x.txt')).rejects.toThrow('not valid');
            await expect(service.createFolder(root, '.git/hooks')).rejects.toThrow('.git');
            await expect(service.createFile(root, '  ')).rejects.toThrow('Type a name');
        });

        it('renames and moves files and folders', async () => {
            await service.move(root, 'README.md', 'NOTES.md');
            expect(await isFile('NOTES.md')).toBe(true);
            await service.move(root, 'NOTES.md', 'src/NOTES.md');
            expect(await isFile('src/NOTES.md')).toBe(true);
            await service.move(root, 'src', '.github/src');
            expect(await isFile('.github/src/index.ts')).toBe(true);
        });

        it('changes only the case of a name', async () => {
            await service.move(root, 'README.md', 'readme.md');
            expect((await fs.readdir(root)).includes('readme.md')).toBe(true);
        });

        it('does not replace a different file whose name has a different case', async () => {
            // A Mac disk ignores case, so the test gives the second name its own entry, as on a Linux disk.
            const lstat = fs.lstat;
            const spy = vi
                .spyOn(fs, 'lstat')
                .mockImplementation((async (file: string, options?: object) =>
                    lstat(file.endsWith('readme.md') ? path.join(root, 'package.json') : file, options)) as never);
            try {
                await expect(service.checkMove(root, 'README.md', 'readme.md')).rejects.toThrow('already exists');
                await expect(service.move(root, 'README.md', 'readme.md')).rejects.toThrow('already exists');
            } finally {
                spy.mockRestore();
            }
            expect(await fs.readdir(root)).toContain('README.md');
        });

        it('does not replace an entry or move a folder into itself', async () => {
            await expect(service.move(root, 'README.md', 'package.json')).rejects.toThrow('already exists');
            await expect(service.move(root, 'src', 'src/inner')).rejects.toThrow('into itself');
            await expect(service.move(root, 'missing.txt', 'b.txt')).rejects.toThrow('does not exist');
        });

        it('moves entries to the Trash', async () => {
            await service.delete(root, ['README.md', 'src']);
            expect(trashed).toEqual([path.join(root, 'README.md'), path.join(root, 'src')]);
            await expect(service.delete(root, [''])).rejects.toThrow();
        });

        it('copies dropped files and folders, and adds " copy" to a name in use', async () => {
            const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'shipwarden-drop-')));
            try {
                await fs.writeFile(path.join(outside, 'README.md'), 'dropped\n');
                await fs.mkdir(path.join(outside, 'assets'));
                await fs.writeFile(path.join(outside, 'assets', 'logo.svg'), '<svg/>');
                const copied = await service.copyIn(root, [path.join(outside, 'README.md'), path.join(outside, 'assets')], '');
                expect(copied).toEqual(['README copy.md', 'assets']);
                expect(await service.readFile(root, 'README copy.md')).toBe('dropped\n');
                expect(await isFile('assets/logo.svg')).toBe(true);
                expect(await service.copyIn(root, [path.join(outside, 'README.md')], 'src')).toEqual(['src/README.md']);
            } finally {
                await fs.rm(outside, { recursive: true, force: true });
            }
        });

        it('does not copy a folder into itself', async () => {
            await expect(service.copyIn(root, [path.join(root, 'src')], 'src')).rejects.toThrow('into itself');
            await expect(service.copyIn(root, ['relative.txt'], '')).rejects.toThrow('not absolute');
        });
    });
});

describe('FileService with links out of the worktree', () => {
    let root: string;
    let outside: string;
    const trashed: string[] = [];
    const service = new FileService(async file => void trashed.push(file), { confined: true });

    beforeEach(async () => {
        // The path of the temporary folder of a Mac has a link itself. The root of a worktree can have one too.
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'shipwarden-confined-'));
        outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'shipwarden-outside-')));
        trashed.length = 0;
        await fs.mkdir(path.join(root, '.git'));
        await fs.mkdir(path.join(root, 'src'));
        await fs.writeFile(path.join(root, '.git', 'config'), 'token');
        await fs.writeFile(path.join(root, 'src', 'a.ts'), 'a');
        await fs.writeFile(path.join(outside, 'secret'), 'secret');
        await fs.symlink(outside, path.join(root, 'notes'));
        await fs.symlink(path.join(outside, 'secret'), path.join(root, 'setup.txt'));
        await fs.symlink(path.join(outside, 'new'), path.join(root, 'broken'));
        await fs.symlink('.git', path.join(root, 'g'));
        await fs.symlink('src', path.join(root, 'inside'));
    });

    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
        await fs.rm(outside, { recursive: true, force: true });
    });

    it('refuses each call through a link out of the worktree', async () => {
        const error = 'outside the worktree';
        await expect(service.readFile(root, 'notes/secret')).rejects.toThrow(error);
        await expect(service.info(root, 'setup.txt')).rejects.toThrow(error);
        await expect(service.listDirectory(root, 'notes')).rejects.toThrow(error);
        await expect(service.writeFile(root, 'setup.txt', 'x')).rejects.toThrow(error);
        await expect(service.saveFile(root, 'setup.txt', 'x', textHash('secret'))).rejects.toThrow(error);
        await expect(service.createFile(root, 'notes/deep/new.txt')).rejects.toThrow(error);
        await expect(service.createFolder(root, 'notes/new')).rejects.toThrow(error);
        await expect(service.checkCreate(root, 'notes/new')).rejects.toThrow(error);
        await expect(service.move(root, 'src/a.ts', 'notes/a.ts')).rejects.toThrow(error);
        await expect(service.move(root, 'notes/secret', 'src/secret')).rejects.toThrow(error);
        await expect(service.delete(root, ['notes/secret'])).rejects.toThrow(error);
        // A write to a broken link makes the target of the link.
        await expect(service.writeFile(root, 'broken', 'x')).rejects.toThrow('a path that does not exist');
        await expect(service.saveFile(root, 'broken', 'x', null)).rejects.toThrow('a path that does not exist');
        expect(await fs.readdir(outside)).toEqual(['secret']);
        expect(await fs.readFile(path.join(outside, 'secret'), 'utf8')).toBe('secret');
        expect(trashed).toEqual([]);
    });

    it('refuses the .git folder, also through a link', async () => {
        await expect(service.readFile(root, 'g/config')).rejects.toThrow('.git folder');
        await expect(service.readRange(root, 'g/config', 0, 4)).rejects.toThrow('.git folder');
        await expect(service.writeFile(root, '.git/config', 'x')).rejects.toThrow('.git folder');
        await expect(service.listDirectory(root, 'g')).rejects.toThrow('.git folder');
    });

    it('uses a link that stays in the worktree, and moves and deletes a link itself', async () => {
        expect(await service.readFile(root, 'inside/a.ts')).toBe('a');
        await service.createFile(root, 'inside/deep/b.ts');
        expect(await service.readFile(root, 'src/deep/b.ts')).toBe('');
        await service.move(root, 'setup.txt', 'src/link.txt');
        expect(await fs.readlink(path.join(root, 'src', 'link.txt'))).toBe(path.join(outside, 'secret'));
        await service.delete(root, ['notes']);
        expect(trashed).toEqual([path.join(await fs.realpath(root), 'notes')]);
    });

    it('opens a link out of a local worktree without "confined", as before', async () => {
        expect(await new FileService().readFile(root, 'notes/secret')).toBe('secret');
    });
});

describe('FileService in a folder without git', () => {
    let root: string;
    const service = new FileService();

    beforeEach(async () => {
        root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'shipwarden-plain-')));
        await fs.mkdir(path.join(root, 'notes'));
        await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
        await fs.writeFile(path.join(root, 'notes', 'todo.md'), 'Buy milk\n');
        await fs.writeFile(path.join(root, 'readme.txt'), 'Hello\n');
        await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), 'milk\n');
    });

    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
    });

    it('lists the files without the skipped folders', async () => {
        expect(await service.listFiles(root)).toEqual(['notes/todo.md', 'readme.txt']);
    });

    it('searches the files without the skipped folders', async () => {
        const result = await service.searchContents(root, 'MILK');
        expect(result.matches).toEqual([{ path: 'notes/todo.md', line: 1, text: 'Buy milk' }]);
    });
});

describe('resolveInside', () => {
    it('accepts paths in the root and rejects paths outside it', () => {
        expect(resolveInside('/repo', 'src/a.ts')).toBe('/repo/src/a.ts');
        expect(resolveInside('/repo', '')).toBe('/repo');
        expect(() => resolveInside('/repo', '../x')).toThrow();
        expect(() => resolveInside('/repo', 'src/../../x')).toThrow();
    });
});

describe('parseGitGrep', () => {
    it('parses the null-separated output and stops at the limit', () => {
        const output = 'a.ts\u00001\u0000one\nb.ts\u000012\u0000two: with colon\nc.ts\u00003\u0000three\n';
        expect(parseGitGrep(output, 2)).toEqual({
            matches: [
                { path: 'a.ts', line: 1, text: 'one' },
                { path: 'b.ts', line: 12, text: 'two: with colon' }
            ],
            truncated: true
        });
    });
});
