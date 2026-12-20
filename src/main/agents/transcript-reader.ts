import * as path from 'path';
import type { TranscriptChunk } from '@shared/agent-chat';
import { claudeDataRoots, codexDataRoots } from '../automations/token-counter';
import { isInsideRoots, localAgentFiles, type AgentFileHosts, type AgentFileIo } from './agent-files';

/** The first read of a transcript reads at most this many bytes from the end of the file. */
export const FIRST_READ_BYTES = 2 * 1024 * 1024;

/** A later read reads at most this many bytes. The next read gets the rest. */
const MAX_READ_BYTES = 4 * 1024 * 1024;

/** The data folders of the transcripts that the chat reads: the Claude Code folders and the Codex folder. */
export function chatTranscriptRoots(): string[] {
    return [...claudeDataRoots(), ...codexDataRoots()];
}

/**
 * Returns the absolute path of a transcript. Throws an error when the file is not a `.jsonl` file in one of `roots`.
 * The default roots are the Claude Code data folders.
 */
export function transcriptPath(file: string, roots: readonly string[] = claudeDataRoots()): string {
    const resolved = path.resolve(file);
    if (!resolved.endsWith('.jsonl') || !isInsideRoots(resolved, roots)) {
        throw new Error('The transcript is not in an agent data folder.');
    }
    return resolved;
}

/**
 * Reads the complete lines of a transcript after `offset`.
 * - Only a `.jsonl` file in one of `roots` can be read. The default roots are the Claude Code data folders.
 * - A missing file gives no lines. The agent can make the file at the first prompt.
 * - An offset of -1 is the first read. It reads only the end of a long file.
 * - An incomplete last line stays for the next read.
 * - A read reads at most `maxBytes` bytes. The next read gets the rest.
 * - `io` reads the file. The default reads the files of this Mac.
 */
export async function readTranscript(
    file: string,
    offset: number,
    roots: readonly string[] = claudeDataRoots(),
    maxBytes = MAX_READ_BYTES,
    io: AgentFileIo = localAgentFiles
): Promise<TranscriptChunk> {
    const resolved = transcriptPath(file, roots);
    const size = (await io.stat(resolved))?.size ?? -1;
    if (size < 0) return { lines: [], offset: Math.max(offset, 0), truncated: false };
    // A file that is shorter than the offset was written again. Then the read is a first read again.
    const start = offset < 0 || offset > size ? Math.max(size - FIRST_READ_BYTES, 0) : offset;
    const truncated = (offset < 0 || offset > size) && start > 0;
    if (start >= size) return { lines: [], offset: start, truncated: false };
    const buffer = await io.readRange(resolved, start, Math.min(size, start + maxBytes) - start);
    const end = start + buffer.length;
    // The read starts in a line after a skip. Then the first complete line starts after the first new line.
    const from = truncated ? buffer.indexOf(0x0a) + 1 : 0;
    const last = buffer.lastIndexOf(0x0a);
    if (last < from) {
        // No complete line. A line that is longer than one read is not useful in the chat, so the next read skips it.
        return { lines: [], offset: end < size ? end : start, truncated };
    }
    const lines = buffer.subarray(from, last).toString('utf8').split('\n').filter(Boolean);
    return { lines, offset: start + last + 1, truncated };
}

/**
 * Reads the complete lines of a chat transcript after `offset` (see `readTranscript`). A `sw-ssh://` path is read on its
 * host, in the Claude Code and Codex data folders of the host. The result has the same offsets as for a local file.
 */
export function readChatTranscript(file: string, offset: number, hosts: AgentFileHosts): Promise<TranscriptChunk> {
    const remote = hosts(file);
    if (!remote) return readTranscript(file, offset, chatTranscriptRoots());
    return readTranscript(remote.path, offset, [...remote.roots.claude, ...remote.roots.codex], MAX_READ_BYTES, remote.files);
}
