import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import {
    compareEntries,
    fileNameError,
    freeName,
    isGitFolder,
    isSameOrInside,
    joinPath,
    parentPath,
    type ContentMatch,
    type ContentSearchResult,
    type FileEntry,
    type SaveResult
} from '@shared/files';
import { kindFromExtension, MAX_TEXT_FILE_SIZE, sniffKind, type FileInfo, type FileKind } from '@shared/file-types';

/** ShipWarden does not open text files that are larger than this limit. */
export const MAX_FILE_SIZE = MAX_TEXT_FILE_SIZE;
/** The largest read of one `readRange` call. A media viewer reads a large file in parts. */
export const MAX_RANGE_BYTES = 8 * 1024 * 1024;
/** The number of bytes at the start of a file that the kind test reads. */
const SNIFF_BYTES = 8000;
const MAX_CONTENT_MATCHES = 500;
const HIDDEN_NAMES = new Set(['.git', '.DS_Store']);
/** The folders that the file list and the search skip in a folder without git. Git cannot read a .gitignore file there. */
const SKIPPED_FOLDERS = ['node_modules', '.git'];
/** The maximum number of files in the file list of a folder without git. */
const MAX_PLAIN_FILES = 50_000;

/** Returns the hash of the text of a file. `saveFile` compares it with the text that the editor read. */
export function textHash(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

interface GitResult {
    stdout: string;
    code: number;
}

/** Runs git in a folder. The result has the exit code. The Promise rejects when git cannot run. */
export function git(cwd: string, args: string[], input?: string): Promise<GitResult> {
    return new Promise((resolve, reject) => {
        const child = execFile('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
            const code =
                error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
                    ? (error as unknown as { code: number }).code
                    : error
                      ? -1
                      : 0;
            if (code === -1) {
                reject(new Error(`The command "git ${args.join(' ')}" failed: ${(stderr || error?.message || '').trim()}`));
            } else {
                resolve({ stdout, code });
            }
        });
        if (input !== undefined) {
            // Git can stop before it reads all the input. The callback reports the failure.
            child.stdin?.on('error', () => undefined);
            child.stdin?.end(input);
        }
    });
}

/** Lists the files in a folder without git, as paths relative to the folder. Symbolic links to folders are not followed. */
async function walkFiles(root: string): Promise<string[]> {
    const files: string[] = [];
    const pending = [''];
    while (pending.length > 0 && files.length < MAX_PLAIN_FILES) {
        const directory = pending.pop() as string;
        const dirents = await fs.readdir(path.join(root, directory), { withFileTypes: true }).catch(() => []);
        for (const dirent of dirents) {
            if (HIDDEN_NAMES.has(dirent.name)) continue;
            const relative = directory ? `${directory}/${dirent.name}` : dirent.name;
            if (dirent.isDirectory()) {
                if (!SKIPPED_FOLDERS.includes(dirent.name)) pending.push(relative);
            } else if (files.length < MAX_PLAIN_FILES) {
                files.push(relative);
            }
        }
    }
    return files.sort();
}

/**
 * Converts a path relative to the root to an absolute path.
 * Throws an error if the path is outside the root.
 */
export function resolveInside(root: string, relativePath: string): string {
    const absolute = path.resolve(root, relativePath);
    const relative = path.relative(root, absolute);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error(`The path "${relativePath}" is outside the worktree.`);
    }
    return absolute;
}

/**
 * True when `target` is the folder `folder` or is in it. Both paths must be absolute.
 * The test compares the paths only. It does not follow symbolic links.
 */
export function isInside(folder: string, target: string): boolean {
    const relative = path.relative(folder, target);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** Reads the first bytes of a file. */
async function readStart(absolute: string, length = SNIFF_BYTES): Promise<Uint8Array> {
    const handle = await fs.open(absolute, 'r');
    try {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, 0);
        return buffer.subarray(0, bytesRead);
    } finally {
        await handle.close();
    }
}

/**
 * Returns the kind of a file. The extension tells the kind of most files.
 * For other files, the first bytes tell the kind.
 */
export async function detectKind(absolute: string): Promise<FileKind> {
    return kindFromExtension(absolute) ?? sniffKind(await readStart(absolute));
}

/** Converts an OS path to a path with "/" separators. */
function toPosix(value: string): string {
    return value.split(path.sep).join('/');
}

/**
 * Parses the output of `git grep --null --line-number`.
 * Each line has the form `<path>\0<line>\0<text>`.
 */
export function parseGitGrep(output: string, limit = MAX_CONTENT_MATCHES): ContentSearchResult {
    const matches: ContentMatch[] = [];
    let truncated = false;
    for (const line of output.split('\n')) {
        if (!line) {
            continue;
        }
        const [file, lineNumber, ...rest] = line.split('\0');
        const number = Number(lineNumber);
        if (!file || !Number.isFinite(number)) {
            continue;
        }
        if (matches.length >= limit) {
            truncated = true;
            break;
        }
        matches.push({ path: file, line: number, text: rest.join('\0') });
    }
    return { matches, truncated };
}

/** Throws an error when a relative path is not a valid path for a new or moved entry. */
function checkNewPath(relativePath: string): void {
    const error = fileNameError(relativePath, true);
    if (error) {
        throw new Error(error);
    }
}

/** True when an entry is at the absolute path. A broken symbolic link is also an entry. */
async function exists(absolute: string): Promise<boolean> {
    return fs.lstat(absolute).then(
        () => true,
        () => false
    );
}

/** True when both absolute paths give the same entry on disk. The function does not follow a symbolic link. */
async function isSameEntry(a: string, b: string): Promise<boolean> {
    const [first, second] = await Promise.all([a, b].map(file => fs.lstat(file, { bigint: true }).catch(() => undefined)));
    return !!first && !!second && first.dev === second.dev && first.ino === second.ino;
}

/**
 * Returns the real path of an absolute path. For a path that does not exist, the real path of the nearest parent folder
 * that exists gives the start.
 * @throws An `Error` for a link to a path that does not exist, because a write to the link makes a file at that path.
 */
async function realPathOf(absolute: string): Promise<string> {
    try {
        return await fs.realpath(absolute);
    } catch (error) {
        const parent = path.dirname(absolute);
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === absolute) throw error;
        if (await exists(absolute)) throw new Error(`"${path.basename(absolute)}" is a link to a path that does not exist.`);
        return path.join(await realPathOf(parent), path.basename(absolute));
    }
}

/**
 * Converts a path relative to the root to a real absolute path, without symbolic links. With `entry`, the function
 * resolves only the parent folder, so a call can move or delete a link itself.
 * @throws An `Error` when the real path is outside the real path of the root, or in a .git folder.
 */
async function resolveRealInside(root: string, relativePath: string, entry = false): Promise<string> {
    const absolute = resolveInside(root, relativePath);
    const realRoot = await fs.realpath(root);
    if (absolute === path.resolve(root)) return realRoot;
    const real = entry ? path.join(await realPathOf(path.dirname(absolute)), path.basename(absolute)) : await realPathOf(absolute);
    if (!isInside(realRoot, real)) {
        throw new Error(`The path "${relativePath}" is outside the worktree.`);
    }
    if (path.relative(realRoot, real).split(path.sep).some(isGitFolder)) {
        throw new Error(`The path "${relativePath}" is in the .git folder. ShipWarden does not use the .git folder.`);
    }
    return real;
}

export interface FileServiceOptions {
    /**
     * True: the real path of each file must be in the worktree and not in its .git folder, so a symbolic link cannot give
     * a different file. The runtime of an SSH host and the file operations use it. Without it, the user can open a link
     * to a file outside a local worktree in the editor.
     */
    confined?: boolean;
}

/** Reads folders and files of a worktree for the file explorer and the editor, and changes them. */
export class FileService {
    /** `trash` moves a file or a folder to the Trash. The tests replace it. */
    constructor(
        private readonly trash: (absolute: string) => Promise<void> = async () => {
            throw new Error('The Trash is not available.');
        },
        private readonly options: FileServiceOptions = {}
    ) {}

    /** Returns the absolute path for a call. With `entry`, the call uses a link itself and not the target of the link. */
    private async locate(root: string, relativePath: string, entry = false): Promise<string> {
        return this.options.confined ? resolveRealInside(root, relativePath, entry) : resolveInside(root, relativePath);
    }

    /** Lists one folder. `directory` is relative to the root. An empty string is the root. */
    async listDirectory(root: string, directory: string): Promise<FileEntry[]> {
        const absolute = await this.locate(root, directory);
        const dirents = await fs.readdir(absolute, { withFileTypes: true });
        const entries: FileEntry[] = [];
        for (const dirent of dirents) {
            if (HIDDEN_NAMES.has(dirent.name)) {
                continue;
            }
            let isDirectory = dirent.isDirectory();
            if (dirent.isSymbolicLink()) {
                isDirectory = await fs.stat(path.join(absolute, dirent.name)).then(
                    stat => stat.isDirectory(),
                    () => false
                );
            }
            const relative = directory ? `${directory}/${dirent.name}` : dirent.name;
            entries.push({ name: dirent.name, path: relative, isDirectory, ignored: false });
        }

        const ignored = await this.ignoredPaths(root, entries);
        for (const entry of entries) {
            entry.ignored = ignored.has(entry.path);
        }
        return entries.sort(compareEntries);
    }

    /**
     * Lists all files that git tracks or does not ignore. The file name filter uses this list.
     * In a folder without git, the list has all files, except the files in the skipped folders.
     */
    async listFiles(root: string): Promise<string[]> {
        const { stdout, code } = await git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
        if (code !== 0) {
            return walkFiles(root);
        }
        const files = stdout.split('\0').filter(Boolean);
        // ls-files lists a file twice when it is tracked and changed in a merge. Remove the duplicates.
        return [...new Set(files)];
    }

    /** Searches the contents of the files that git does not ignore. The search ignores case when `caseSensitive` is false. */
    async searchContents(root: string, query: string, caseSensitive = false): Promise<ContentSearchResult> {
        if (!query.trim()) {
            return { matches: [], truncated: false };
        }
        const search = (scope: string[], pathspecs: string[]) =>
            git(root, [
                'grep',
                ...scope,
                '-I',
                ...(caseSensitive ? [] : ['-i']),
                '--fixed-strings',
                '--null',
                '--line-number',
                '--no-color',
                '-e',
                query,
                '--',
                '.',
                ...pathspecs
            ]);
        let { stdout, code } = await search(['--untracked'], []);
        // Git exits with code 128 outside a repository. Then --no-index searches the files of the folder.
        if (code === 128) {
            ({ stdout, code } = await search(
                ['--no-index'],
                SKIPPED_FOLDERS.map(name => `:(exclude,glob)**/${name}/**`)
            ));
        }
        // git grep exits with code 1 when there are no matches.
        if (code !== 0 && code !== 1) {
            throw new Error(`git grep failed with exit code ${code}.`);
        }
        return parseGitGrep(stdout);
    }

    /** Returns the size and the kind of a file, so that the page can select a view. */
    async info(root: string, file: string): Promise<FileInfo> {
        const absolute = await this.locate(root, file);
        const stat = await fs.stat(absolute);
        if (!stat.isFile()) {
            throw new Error(`The path "${file}" is not a file.`);
        }
        return { size: stat.size, kind: await detectKind(absolute) };
    }

    async readFile(root: string, file: string): Promise<string> {
        const absolute = await this.locate(root, file);
        const stat = await fs.stat(absolute);
        if (stat.size > MAX_FILE_SIZE) {
            throw new Error(`The file "${file}" is larger than 5 MB. ShipWarden does not open it.`);
        }
        const buffer = await fs.readFile(absolute);
        if (buffer.subarray(0, 8000).includes(0)) {
            throw new Error(`The file "${file}" is a binary file. ShipWarden does not open it.`);
        }
        return buffer.toString('utf8');
    }

    /**
     * Reads at most `length` bytes of a file from the byte `start`. A read after the end of the file gives fewer bytes.
     * The viewers of media files on an SSH host use it. It always checks the real path, also without `confined`.
     * @throws An `Error` when the path is outside the root, when the path is not a file, or when the range is not valid.
     */
    async readRange(root: string, file: string, start: number, length: number): Promise<Buffer> {
        if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 0) {
            throw new Error('The start and the length of the read must be integers that are 0 or more.');
        }
        if (length > MAX_RANGE_BYTES) {
            throw new Error(`A read can have at most ${MAX_RANGE_BYTES} bytes. Read the file in smaller parts.`);
        }
        const handle = await fs.open(await resolveRealInside(root, file), 'r');
        try {
            if (!(await handle.stat()).isFile()) {
                throw new Error(`The path "${file}" is not a file.`);
            }
            const buffer = Buffer.alloc(length);
            const { bytesRead } = await handle.read(buffer, 0, length, start);
            return buffer.subarray(0, bytesRead);
        } finally {
            await handle.close();
        }
    }

    /** Reads a text file at an absolute path. The same size and binary limits apply. */
    async readExternal(absolutePath: string): Promise<string> {
        if (!path.isAbsolute(absolutePath)) {
            throw new Error(`The path "${absolutePath}" is not absolute.`);
        }
        return this.readFile(path.dirname(absolutePath), path.basename(absolutePath));
    }

    async writeFile(root: string, file: string, content: string): Promise<void> {
        await fs.writeFile(await this.locate(root, file), content, 'utf8');
    }

    /**
     * Saves a text file only when the file on disk still has the text with the hash `expected` (`textHash`). Null: the
     * file must not exist. A file that already has the new text is saved: a save can finish on an SSH host after the
     * link dropped, and the user then saves again. The runtime of an SSH host gives `undefined` in place of null, because
     * its handlers change each null argument.
     */
    async saveFile(root: string, file: string, content: string, expected: string | null | undefined): Promise<SaveResult> {
        const absolute = await this.locate(root, file);
        const current = await fs.readFile(absolute).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
        });
        const hash = current ? textHash(current.toString('utf8')) : null;
        const next = textHash(content);
        if (hash === next) return { status: 'saved', hash: next };
        if (hash !== (expected ?? null)) return { status: 'conflict', hash };
        // The folder of a deleted file can be gone too.
        if (hash === null) await fs.mkdir(path.dirname(absolute), { recursive: true });
        await fs.writeFile(absolute, content, 'utf8');
        return { status: 'saved', hash: next };
    }

    /** Fails when `createFile` or `createFolder` cannot use the path. A missing parent folder is valid. It changes nothing. */
    async checkCreate(root: string, target: string): Promise<void> {
        await this.newEntry(root, target);
    }

    /** Fails when `move` cannot move the entry to the new path. It changes nothing. */
    async checkMove(root: string, from: string, to: string): Promise<void> {
        await this.movePaths(root, from, to);
    }

    /** Checks the path of a new file or folder. Returns its absolute path. */
    private async newEntry(root: string, target: string): Promise<string> {
        checkNewPath(target);
        const absolute = await this.locate(root, target);
        if (await exists(absolute)) {
            throw new Error(`"${target}" already exists.`);
        }
        return absolute;
    }

    /** Makes an empty file. A path with "/" also makes the missing folders. */
    async createFile(root: string, file: string): Promise<void> {
        const absolute = await this.newEntry(root, file);
        await fs.mkdir(path.dirname(absolute), { recursive: true });
        await fs.writeFile(absolute, '', { flag: 'wx' });
    }

    /** Makes a folder. A path with "/" also makes the missing parent folders. */
    async createFolder(root: string, folder: string): Promise<void> {
        await fs.mkdir(await this.newEntry(root, folder), { recursive: true });
    }

    /**
     * Renames or moves a file or a folder. The parent folder of `to` must exist.
     * A change of the case only ("readme.md" to "README.md") is permitted on a file system that ignores case.
     */
    async move(root: string, from: string, to: string): Promise<void> {
        if (from === to) {
            return;
        }
        const { source, target } = await this.movePaths(root, from, to);
        await fs.rename(source, target);
    }

    /** Checks the paths of a move. Returns the absolute paths. */
    private async movePaths(root: string, from: string, to: string): Promise<{ source: string; target: string }> {
        checkNewPath(from);
        checkNewPath(to);
        if (isSameOrInside(from, to)) {
            throw new Error(`ShipWarden cannot move "${from}" into itself.`);
        }
        const source = await this.locate(root, from, true);
        const target = await this.locate(root, to, true);
        if (!(await exists(source))) {
            throw new Error(`"${from}" does not exist.`);
        }
        // A disk that ignores case gives the same entry for a change of the case. On other disks, "a.ts" and "A.ts" can be
        // two files, and the rename would replace the second file.
        const sameEntry = from.toLowerCase() === to.toLowerCase() && (await isSameEntry(source, target));
        if (!sameEntry && (await exists(target))) {
            throw new Error(`"${to}" already exists.`);
        }
        const parent = await fs.stat(path.dirname(target)).catch(() => undefined);
        if (!parent?.isDirectory()) {
            throw new Error(`The folder "${parentPath(to)}" does not exist.`);
        }
        return { source, target };
    }

    /** Moves files and folders to the Trash. */
    async delete(root: string, paths: string[]): Promise<void> {
        for (const relative of paths) {
            checkNewPath(relative);
            await this.trash(await this.locate(root, relative, true));
        }
    }

    /**
     * Copies files and folders at absolute paths into a folder of the worktree, for example files that the user drops
     * from the Finder. A name that is in use gets " copy", as in the Finder. Returns the new relative paths.
     */
    async copyIn(root: string, sources: string[], directory: string): Promise<string[]> {
        if (directory) {
            checkNewPath(directory);
        }
        const target = await this.locate(root, directory);
        const taken = new Set(await fs.readdir(target));
        const copied: string[] = [];
        for (const source of sources) {
            if (typeof source !== 'string' || !path.isAbsolute(source)) {
                throw new Error(`The path "${source}" is not absolute.`);
            }
            if (isInside(source, target)) {
                throw new Error(`ShipWarden cannot copy "${path.basename(source)}" into itself.`);
            }
            const name = freeName(path.basename(source), taken);
            taken.add(name);
            await fs.cp(source, path.join(target, name), { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
            copied.push(joinPath(directory, name));
        }
        return copied;
    }

    /** Returns the entries that git ignores. Returns an empty set when the root is not a git worktree. */
    private async ignoredPaths(root: string, entries: FileEntry[]): Promise<Set<string>> {
        if (entries.length === 0) {
            return new Set();
        }
        // A trailing "/" lets patterns such as "build/" match folders.
        const input = entries.map(entry => (entry.isDirectory ? `${entry.path}/` : entry.path)).join('\0') + '\0';
        try {
            const { stdout } = await git(root, ['check-ignore', '--stdin', '-z'], input);
            return new Set(
                stdout
                    .split('\0')
                    .filter(Boolean)
                    .map(value => toPosix(value).replace(/\/$/, ''))
            );
        } catch {
            return new Set();
        }
    }
}
