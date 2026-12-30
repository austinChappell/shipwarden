import { posix } from 'path';
import type { CliPageRequest } from '@shared/cli';
import { formatSize } from '@shared/file-types';
import { fileNameError, type SaveResult } from '@shared/files';
import { pathOnHost, remoteHostOf } from '@shared/workspace-path';
import { CliError } from '../cli/cli-server';
import { textHash } from '../files/file-service';
import type { McpWorktree } from '../mcp/tools';
import type { OpCall, OpHandler, OpsFiles } from './ops-runner';

/** The most paths in the result of file.list with "all". */
const MAX_LISTED_FILES = 5000;

/** The worktree of a file operation, and its files on the machine that has them. */
export interface Target {
    worktree: McpWorktree;
    files: OpsFiles;
}

/**
 * Returns the worktree of the call and its files. A request from an SSH host can use only the worktrees of that host.
 * The reads ask nothing, so a host must not read the files of this Mac or of a different host.
 */
export async function targetOf(call: OpCall): Promise<Target> {
    const worktree = await call.target();
    if (call.requestHost && remoteHostOf(worktree.path) !== call.requestHost) {
        throw new CliError('denied', 'An agent or a command on an SSH host can use only the files of the worktrees on that host. Give a worktree on the host.');
    }
    await call.checkHost(worktree.path);
    return { worktree, files: call.service.files(worktree.path) };
}

/**
 * Returns a path value relative to the worktree. An absolute path must be in the worktree. An empty text is the root.
 * @throws A `CliError` when the path is outside the worktree or in the .git folder.
 */
function relativePath(worktree: McpWorktree, value: string): string {
    const root = pathOnHost(worktree.path).replace(/\/+$/, '');
    const text = pathOnHost(value.trim());
    const relative = posix.normalize(posix.isAbsolute(text) ? posix.relative(root, text) || '.' : text).replace(/\/+$/, '');
    if (relative === '.' || relative === '') return '';
    if (relative === '..' || relative.startsWith('../')) {
        throw new CliError('badRequest', `The path "${value}" is outside the worktree ${worktree.path}. Give a path relative to the worktree.`);
    }
    const error = fileNameError(relative, true);
    if (error) throw new CliError('badRequest', error);
    return relative;
}

/** Returns the path of a required param, relative to the worktree. The root of the worktree is not valid. */
export function requiredPath(call: OpCall, worktree: McpWorktree, name: string): string {
    const path = relativePath(worktree, call.text(name) ?? '');
    if (!path) throw new CliError('badRequest', `Give the path of a file or a folder in the worktree for "${name}".`);
    return path;
}

/** Runs a call of the file service. An error, for example a missing file, becomes a `CliError` with the same text. */
export async function run<T>(action: Promise<T>): Promise<T> {
    try {
        return await action;
    } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        throw new CliError(/ENOENT|does not exist/.test(text) ? 'notFound' : 'badRequest', text);
    }
}

/**
 * Asks the user to approve a change of the files. A change in a worktree that is not the current worktree of
 * the caller asks at each call. An MCP tool and the CLI use the same saved approvals, so one approval must not let an
 * agent put code into the other worktrees. The current worktree of the CLI comes from its working folder.
 */
export async function approveChange(call: OpCall, worktree: McpWorktree, summary: string): Promise<void> {
    const elsewhere = (await call.here())?.path !== worktree.path;
    await call.approve(summary, worktree.path, elsewhere);
}

/**
 * Tells the page about a move or a delete, so its tabs and its documents change as for the file explorer. The operation
 * does not wait: the files changed already, the window can be closed, and the page can ask about unsaved changes.
 */
function tellPage(call: OpCall, request: Extract<CliPageRequest, { action: `file.${string}` }>): void {
    void call.page(request).catch(() => undefined);
}

/** Fails when the path does not exist, so a wrong call shows no dialog. The parent folder has the entry. */
async function checkExists({ worktree, files }: Target, path: string): Promise<void> {
    const parent = posix.dirname(path);
    const entries = await run(files.listDirectory(parent === '.' ? '' : parent));
    if (!entries.some(entry => entry.path === path)) {
        throw new CliError('notFound', `"${path}" does not exist in ${worktree.path}. Use file.list to get the files of a folder.`);
    }
}

/** Returns the text of a file. A file that is not text, or that is too large, gives an error. */
async function readText({ files }: Target, path: string): Promise<string> {
    const info = await run(files.info(path));
    if (info.kind !== 'text' && info.kind !== 'markdown') {
        throw new CliError('badRequest', `"${path}" is not a text file. Its kind is "${info.kind}", and its size is ${formatSize(info.size)}.`);
    }
    return run(files.readFile(path));
}

/** Returns the lines from `start` to `end`. The first line is 1. */
function linesOf(text: string, start?: number, end?: number): string {
    if (start === undefined && end === undefined) return text;
    if ((start !== undefined && start < 1) || (end !== undefined && end < (start ?? 1))) {
        throw new CliError('badRequest', 'The first line is 1. "endLine" must not be before "startLine".');
    }
    return text
        .split('\n')
        .slice((start ?? 1) - 1, end)
        .join('\n');
}

export const FILE_OPS: Record<string, OpHandler> = {
    async 'file.list'(call) {
        const { worktree, files } = await targetOf(call);
        const folder = relativePath(worktree, call.text('folder') ?? '');
        if (call.flag('all')) {
            const inFolder = (await run(files.listFiles())).filter(file => !folder || file.startsWith(`${folder}/`));
            const paths = inFolder.slice(0, MAX_LISTED_FILES);
            const truncated = inFolder.length > paths.length;
            const note = truncated ? `\nOnly the first ${paths.length} of ${inFolder.length} files show. Give a folder.` : '';
            return { message: `${paths.join('\n') || 'No files.'}${note}`, worktree: worktree.path, files: paths, truncated };
        }
        const entries = await run(files.listDirectory(folder));
        const message = entries.map(entry => `${entry.path}${entry.isDirectory ? '/' : ''}${entry.ignored ? '  [ignored by git]' : ''}`).join('\n');
        return { message: message || 'The folder is empty.', worktree: worktree.path, entries };
    },

    async 'file.read'(call) {
        const target = await targetOf(call);
        const path = requiredPath(call, target.worktree, 'file');
        const text = await readText(target, path);
        const content = linesOf(text, call.number('startLine'), call.number('endLine'));
        return { message: content, worktree: target.worktree.path, file: path, content, hash: textHash(text) };
    },

    async 'file.search'(call) {
        const { worktree, files } = await targetOf(call);
        const query = call.text('query') ?? '';
        if (!query) throw new CliError('badRequest', 'Give the text to find.');
        const { matches, truncated } = await run(files.searchContents(query, call.flag('caseSensitive') === true));
        const lines = matches.map(match => `${match.path}:${match.line}: ${match.text.trim()}`);
        if (truncated) lines.push(`Only the first ${matches.length} matches show. Give a longer text.`);
        return { message: lines.join('\n') || `No file has "${query}".`, worktree: worktree.path, matches, truncated };
    },

    async 'file.write'(call) {
        const target = await targetOf(call);
        const { worktree, files } = target;
        const path = requiredPath(call, worktree, 'file');
        const given = call.input.content;
        const empty = call.flag('empty') === true;
        if ((typeof given === 'string') === empty) {
            throw new CliError('badRequest', 'Give the new text of the file as "content", or give "empty" to remove all the text. Do not give both.');
        }
        const content = typeof given === 'string' ? given : '';
        // The save replaces exactly the file of this read. A change during the approval gives a conflict.
        const hash = textHash(await readText(target, path));
        const conflict = `The file "${path}" changed after you read it. ShipWarden did not save it. Read the file again with file.read, then write it with the new hash.`;
        const expected = call.text('hash');
        if (expected && expected !== hash) throw new CliError('badRequest', conflict);
        await approveChange(call, worktree, `Save the file ${path} in ${worktree.path} (${formatSize(Buffer.byteLength(content))})`);
        const result: SaveResult = await run(files.saveFile(path, content, hash));
        if (result.status === 'conflict') throw new CliError('badRequest', conflict);
        return { message: `Saved ${path}.`, worktree: worktree.path, file: path, hash: result.hash };
    },

    async 'file.create'(call) {
        const { worktree, files } = await targetOf(call);
        const path = requiredPath(call, worktree, 'path');
        const folder = call.flag('folder') === true;
        const content = typeof call.input.content === 'string' ? call.input.content : '';
        if (folder && content) throw new CliError('badRequest', 'A folder has no text. Do not give "content" with "folder".');
        await run(files.checkCreate(path));
        const text = content ? ` with text (${formatSize(Buffer.byteLength(content))})` : '';
        await approveChange(call, worktree, `Create the ${folder ? 'folder' : 'file'} ${path} in ${worktree.path}${text}`);
        await run(folder ? files.createFolder(path) : files.createFile(path));
        if (content) await run(files.writeFile(path, content));
        return { message: `Created ${path}.`, worktree: worktree.path, path };
    },

    async 'file.move'(call) {
        const { worktree, files } = await targetOf(call);
        const from = requiredPath(call, worktree, 'from');
        const to = requiredPath(call, worktree, 'to');
        await run(files.checkMove(from, to));
        await approveChange(call, worktree, `Move ${from} to ${to} in ${worktree.path}`);
        await run(files.move(from, to));
        tellPage(call, { action: 'file.moved', worktreePath: worktree.path, from, to });
        return { message: `Moved ${from} to ${to}.`, worktree: worktree.path, from, to };
    },

    async 'file.delete'(call) {
        const target = await targetOf(call);
        const { worktree, files } = target;
        const path = requiredPath(call, worktree, 'path');
        await checkExists(target, path);
        const trash = remoteHostOf(worktree.path) ? 'the trash folder on the host (~/.shipwarden/host/trash)' : 'the Trash';
        await call.approve(`Move ${path} in ${worktree.path} to ${trash}`, worktree.path);
        await run(files.delete([path]));
        tellPage(call, { action: 'file.deleted', worktreePath: worktree.path, paths: [path] });
        return { message: `Moved ${path} to ${trash}.`, worktree: worktree.path, path };
    }
};
