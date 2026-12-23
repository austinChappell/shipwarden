import { createReadStream, promises as fs } from 'fs';
import { Readable } from 'stream';
import { isMediaKind, mimeTypeOf, sniffMimeType } from '@shared/file-types';
import { parseFileUrl, parseRange } from '@shared/file-url';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import type { HostFiles } from '../hosts/workspace-host';
import { detectKind, isInside, resolveInside } from './file-service';

/**
 * Returns the root when it is a known worktree of a project.
 * Throws an error for other folders.
 */
export type KnownRootCheck = (root: string) => Promise<string>;

/** The CSP of an SVG file. An SVG in an <img> cannot run scripts. This header also stops scripts when a frame opens the file. */
const SVG_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

function failure(status: number, message: string): Response {
    return new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}

async function readStart(absolute: string): Promise<Uint8Array> {
    const handle = await fs.open(absolute, 'r');
    try {
        const buffer = Buffer.alloc(TYPE_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, TYPE_BYTES, 0);
        return buffer.subarray(0, bytesRead);
    } finally {
        await handle.close();
    }
}

/** The number of bytes that tell the type of a file without a known extension. */
const TYPE_BYTES = 16;
/** The first read of a stream from an SSH host. Its result is small, so it comes on the main channel at once. */
const FIRST_CHUNK_BYTES = 128 * 1024;
/** The next reads of a stream from an SSH host. Each one uses a second `ssh` command. */
const CHUNK_BYTES = 2 * 1024 * 1024;

/** Returns the files group of the host of a `sw-ssh://` root, and the root on that host. */
export type RemoteFiles = (root: string) => { files: Pick<HostFiles, 'info' | 'readRange'>; root: string };

/** A media file that the handler can send. */
interface MediaFile {
    size: number;
    type: string | undefined;
    /** Streams the bytes from `start` to `end`. Both ends are included. */
    stream(start: number, end: number): ReadableStream<Uint8Array>;
}

const NOT_MEDIA = 'The file protocol sends only images, PDF, audio and video files.';

/** Opens a media file of this Mac. Returns the failure when the handler must not send the file. */
async function openLocal(knownRoot: KnownRootCheck, rootPath: string, file: string): Promise<MediaFile | Response> {
    let absolute: string;
    try {
        const root = await knownRoot(rootPath);
        absolute = resolveInside(root, file);
        // A symbolic link in the worktree must not give access to a file outside the worktree.
        const [realRoot, realFile] = await Promise.all([fs.realpath(root), fs.realpath(absolute)]);
        if (!isInside(realRoot, realFile)) {
            return failure(403, 'The file is outside the worktree.');
        }
        absolute = realFile;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === 'ENOENT' ? failure(404, 'The file does not exist.') : failure(403, 'The file is not in a known worktree.');
    }
    try {
        const stat = await fs.stat(absolute);
        if (!stat.isFile()) {
            return failure(404, 'The path is not a file.');
        }
        if (!isMediaKind(await detectKind(absolute))) {
            return failure(403, NOT_MEDIA);
        }
        return {
            size: stat.size,
            type: mimeTypeOf(absolute) ?? sniffMimeType(await readStart(absolute)),
            stream: (start, end) => Readable.toWeb(createReadStream(absolute, { start, end })) as ReadableStream<Uint8Array>
        };
    } catch {
        return failure(404, 'The file does not exist.');
    }
}

/**
 * Opens a media file on an SSH host. `readRange` runs on the host and refuses a path outside the root, also through a
 * symbolic link. The first read comes before the answer, so such a file gives no size and no type.
 */
async function openRemote(knownRoot: KnownRootCheck, remoteFiles: RemoteFiles, rootPath: string, file: string): Promise<MediaFile | Response> {
    let target: ReturnType<RemoteFiles>;
    try {
        target = remoteFiles(await knownRoot(rootPath));
    } catch {
        return failure(403, 'The file is not in a known worktree.');
    }
    const { files, root } = target;
    try {
        const [info, first] = await Promise.all([files.info(root, file), files.readRange(root, file, 0, TYPE_BYTES)]);
        if (!isMediaKind(info.kind)) {
            return failure(403, NOT_MEDIA);
        }
        return { size: info.size, type: mimeTypeOf(file) ?? sniffMimeType(first), stream: (start, end) => rangeStream(files, root, file, start, end) };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return message.includes('outside the worktree') ? failure(403, 'The file is outside the worktree.') : failure(404, message);
    }
}

/** Streams a part of a file on an SSH host. It reads the next part only when the page needs it, for example in a video. */
function rangeStream(files: Pick<HostFiles, 'readRange'>, root: string, file: string, start: number, end: number): ReadableStream<Uint8Array> {
    let position = start;
    return new ReadableStream<Uint8Array>(
        {
            async pull(controller) {
                const length = Math.min(position === start ? FIRST_CHUNK_BYTES : CHUNK_BYTES, end - position + 1);
                // An error of the read rejects the Promise, and the stream then fails.
                const bytes = await files.readRange(root, file, position, length);
                if (bytes.length === 0) throw new Error(`The file "${file}" became shorter during the read.`);
                position += bytes.length;
                controller.enqueue(new Uint8Array(bytes));
                if (position > end) controller.close();
            }
        },
        { highWaterMark: 1 }
    );
}

/**
 * Makes the handler of the `shipwarden-file:` protocol. The handler sends images, PDF, audio and video files only.
 * It refuses these requests:
 * - A root that is not a known worktree of a project.
 * - A path outside the root, also through a symbolic link.
 * - A file of a different kind (for example source code or a key file).
 * The handler sends byte ranges, because the <video> and <audio> elements need them to seek.
 * A file on an SSH host comes in parts with `files/readRange`. Without `remoteFiles`, the handler refuses these files.
 */
export function createFileProtocolHandler(knownRoot: KnownRootCheck, remoteFiles?: RemoteFiles): (request: Request) => Promise<Response> {
    return async request => {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
            return failure(405, 'The file protocol accepts only GET and HEAD requests.');
        }
        const target = parseFileUrl(request.url);
        if (!target) {
            return failure(400, 'The file URL is not valid.');
        }
        const file =
            remoteFiles && isRemoteWorkspacePath(target.root)
                ? await openRemote(knownRoot, remoteFiles, target.root, target.path)
                : await openLocal(knownRoot, target.root, target.path);
        if (file instanceof Response) return file;
        const { size, type } = file;

        const headers: Record<string, string> = {
            'Content-Type': type ?? 'application/octet-stream',
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff'
        };
        if (type === 'image/svg+xml') {
            headers['Content-Security-Policy'] = SVG_POLICY;
        }

        const range = parseRange(request.headers.get('range'), size);
        if (range === 'invalid') {
            return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
        }
        const start = range?.start ?? 0;
        const end = range?.end ?? size - 1;
        const length = size === 0 ? 0 : end - start + 1;
        headers['Content-Length'] = String(length);
        if (range) {
            headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
        }
        const status = range ? 206 : 200;
        if (request.method === 'HEAD' || length === 0) {
            return new Response(null, { status, headers });
        }
        return new Response(file.stream(start, end), { status, headers });
    };
}
