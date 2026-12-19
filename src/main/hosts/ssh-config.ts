import { readdir, readFile } from 'fs/promises';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join } from 'path';

/** `ssh` stops at this depth of Include files. The parser does the same, so a loop of Include files stops. */
const MAX_INCLUDE_DEPTH = 16;

/** One line of a config file: the keyword in lowercase and its arguments. */
export interface SshConfigLine {
    keyword: string;
    args: string[];
}

/** Splits the arguments of a line. Double quotes keep spaces in one argument. */
function splitArgs(text: string): string[] {
    const args: string[] = [];
    const pattern = /"([^"]*)"|(\S+)/g;
    for (const match of text.matchAll(pattern)) {
        args.push(match[1] ?? match[2]);
    }
    return args;
}

/**
 * Parses the lines of an `ssh_config` file. It ignores the empty lines and the comments.
 * A line is "Keyword value" or "Keyword=value".
 */
export function parseSshConfigLines(text: string): SshConfigLine[] {
    const lines: SshConfigLine[] = [];
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const match = /^([A-Za-z]+)\s*(?:=\s*|\s+)(.*)$/.exec(line);
        if (!match) continue;
        lines.push({ keyword: match[1].toLowerCase(), args: splitArgs(match[2]) });
    }
    return lines;
}

/** True when a `Host` argument is a pattern or a negation, so it is not a host that the user can select. */
export function isHostPattern(name: string): boolean {
    return /[*?!,]/.test(name);
}

/** Returns the host names of the `Host` lines of one file, without the patterns. */
export function hostNamesOf(lines: SshConfigLine[]): string[] {
    return lines.filter(line => line.keyword === 'host').flatMap(line => line.args.filter(name => !isHostPattern(name)));
}

/** The file access of the parser. The tests give a fake. */
export interface SshConfigFiles {
    readFile(path: string): Promise<string>;
    readDir(path: string): Promise<string[]>;
}

const nodeFiles: SshConfigFiles = {
    readFile: path => readFile(path, 'utf8'),
    readDir: path => readdir(path)
};

/** Returns a regular expression for a glob of one file name: `*` and `?`. */
function globPattern(glob: string): RegExp {
    const source = glob
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replaceAll('*', '[^/]*')
        .replaceAll('?', '[^/]');
    return new RegExp(`^${source}$`);
}

/**
 * Returns the files of one `Include` argument. `~` is the home folder. A relative path is in `~/.ssh`, as for the
 * config of the user. The last part of the path can have `*` and `?`. The files are in alphabetical order, as in `ssh`.
 */
export async function includeFiles(arg: string, home: string, files: SshConfigFiles): Promise<string[]> {
    const expanded = arg === '~' ? home : arg.startsWith('~/') ? join(home, arg.slice(2)) : arg;
    const path = isAbsolute(expanded) ? expanded : join(home, '.ssh', expanded);
    const name = basename(path);
    if (!/[*?]/.test(name)) {
        return [path];
    }
    const folder = dirname(path);
    const pattern = globPattern(name);
    try {
        const entries = await files.readDir(folder);
        return entries
            .filter(entry => !entry.startsWith('.') && pattern.test(entry))
            .sort()
            .map(entry => join(folder, entry));
    } catch {
        return [];
    }
}

/**
 * Returns the host names of `~/.ssh/config` and of its `Include` files, without the patterns
 * (`docs/ssh-hosts-design.md`, section 5). Settings › Hosts shows them as suggestions. A file that does not exist or
 * that the app cannot read gives no names. Each name comes one time, in the order of the files.
 */
export async function readSshConfigHosts(options: { home?: string; file?: string; files?: SshConfigFiles } = {}): Promise<string[]> {
    const home = options.home ?? homedir();
    const files = options.files ?? nodeFiles;
    const names: string[] = [];
    const visit = async (file: string, depth: number): Promise<void> => {
        if (depth > MAX_INCLUDE_DEPTH) return;
        let text: string;
        try {
            text = await files.readFile(file);
        } catch {
            return;
        }
        for (const line of parseSshConfigLines(text)) {
            if (line.keyword === 'host') {
                names.push(...hostNamesOf([line]));
            } else if (line.keyword === 'include') {
                for (const arg of line.args) {
                    for (const included of await includeFiles(arg, home, files)) {
                        await visit(included, depth + 1);
                    }
                }
            }
        }
    };
    await visit(options.file ?? join(home, '.ssh', 'config'), 0);
    return [...new Set(names)];
}
