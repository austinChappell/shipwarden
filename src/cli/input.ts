import { readFileSync } from 'fs';
import { resolve } from 'path';
import type { CliArgs } from '@shared/cli';

/**
 * Reads the values from stdin and from files, and merges the "input" object under the other values. A flag wins over
 * the same value in "input".
 */
export function resolveArgs(
    given: CliArgs,
    stdin: string | undefined,
    files: Record<string, string> | undefined,
    read: (source: number | string) => string = source => readFileSync(source, 'utf8')
): CliArgs {
    const args: CliArgs = { ...given };
    // The text of a file keeps its last line break. A prompt or a description does not need it.
    if (stdin) args[stdin] = stdin === 'content' ? read(0) : read(0).trim();
    for (const [name, file] of Object.entries(files ?? {})) args[name] = read(resolve(file));
    if (args.input === undefined) return args;
    let input: unknown = args.input;
    if (typeof input === 'string') {
        try {
            input = JSON.parse(input);
        } catch {
            throw new UsageError('The value of --input is not valid JSON.');
        }
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UsageError('The value of --input must be a JSON object.');
    const merged: CliArgs = { ...(input as CliArgs), ...args };
    delete merged.input;
    return merged;
}

/** A wrong value of the user. The exit code is 2. */
export class UsageError extends Error {}
