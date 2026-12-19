/**
 * The package of the runtime for SSH hosts (`docs/ssh-hosts-design.md`, section 4):
 * `shipwarden-runtime-<version>-linux-<arch>.tar.gz`. CI makes it with scripts/host-runtime/pack.mjs. The app installs it
 * on a host.
 *
 * This file imports only Node modules, because the pack script loads it with the type stripping of Node.
 */
import { createHash } from 'crypto';

/** The CPU types that have a runtime package. The names are the values of `process.arch`. */
export const RUNTIME_ARCHES = ['x64', 'arm64'] as const;

export type RuntimeArch = (typeof RUNTIME_ARCHES)[number];

/** The name of the manifest file in the package. */
export const RUNTIME_MANIFEST_FILE = 'manifest.json';

/** The contents of `manifest.json` in the package. */
export interface RuntimeManifest {
    /** The version of the app that made the package. */
    version: string;
    /** The SHA-256 of `runtime.js` and `pty.node`, see `runtimeBuildId`. */
    buildId: string;
    /** The system and the CPU, for example `linux-x64`. */
    platform: string;
    /** The version of `bin/node`, for example `24.24.0`. */
    nodeVersion: string;
    /** `REMOTE_PROTOCOL` of the runtime. */
    protocol: number;
    /** The SHA-256 of each file of the package except `manifest.json`. The key is the path in the package folder. */
    files: Record<string, string>;
}

/** Returns true when the value is a CPU type that has a runtime package. */
export function isRuntimeArch(value: string): value is RuntimeArch {
    return (RUNTIME_ARCHES as readonly string[]).includes(value);
}

/** Returns the name of the package folder, for example `shipwarden-runtime-0.2.0-linux-x64`. */
export function runtimePackageName(version: string, arch: RuntimeArch): string {
    return `shipwarden-runtime-${version}-linux-${arch}`;
}

/** Returns the SHA-256 of the data as hex. */
export function sha256(data: Buffer | string): string {
    return createHash('sha256').update(data).digest('hex');
}

/**
 * Returns the build ID of a runtime: the SHA-256 of the hashes of `runtime.js` and `pty.node`.
 * Two packages with the same code and the same addon have the same build ID.
 */
export function runtimeBuildId(runtimeSha256: string, ptySha256: string): string {
    return sha256(`runtime.js ${runtimeSha256}\npty.node ${ptySha256}\n`);
}

const HEX_64 = /^[0-9a-f]{64}$/;

/** Returns true when the path is a safe relative path in the package: no `..`, no absolute path, and no empty part. */
function isPackagePath(path: string): boolean {
    return path.length > 0 && !path.startsWith('/') && path.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

/** Checks a manifest. Returns undefined when it is not valid. */
export function parseRuntimeManifest(value: unknown): RuntimeManifest | undefined {
    const raw = value as Partial<RuntimeManifest> | undefined;
    if (!raw || typeof raw !== 'object') return undefined;
    if (typeof raw.version !== 'string' || typeof raw.buildId !== 'string' || !HEX_64.test(raw.buildId)) return undefined;
    if (typeof raw.platform !== 'string' || !/^linux-[a-z0-9]+$/.test(raw.platform)) return undefined;
    if (typeof raw.nodeVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(raw.nodeVersion)) return undefined;
    if (typeof raw.protocol !== 'number' || !Number.isInteger(raw.protocol) || raw.protocol < 1) return undefined;
    if (!raw.files || typeof raw.files !== 'object') return undefined;
    const files: Record<string, string> = {};
    for (const [path, hash] of Object.entries(raw.files)) {
        if (!isPackagePath(path) || path === RUNTIME_MANIFEST_FILE || typeof hash !== 'string' || !HEX_64.test(hash)) return undefined;
        files[path] = hash;
    }
    if (!files['runtime.js'] || !files['bin/node'] || !files['bin/swr']) return undefined;
    return { version: raw.version, buildId: raw.buildId, platform: raw.platform, nodeVersion: raw.nodeVersion, protocol: raw.protocol, files };
}

/** The text of `bin/swr`. It starts `runtime.js` with the Node of the package. */
export const SWR_SCRIPT = '#!/bin/sh\nexec "$(dirname "$0")/node" "$(dirname "$0")/../runtime.js" "$@"\n';

/** An entry for `createTar`. */
export interface TarEntry {
    /** The path in the archive, with `/` between the parts. */
    path: string;
    /** The contents. Undefined for a folder. */
    data?: Buffer;
    /** The Unix mode, for example 0o755. */
    mode: number;
}

const BLOCK = 512;

function writeField(header: Buffer, offset: number, length: number, value: string): void {
    const bytes = Buffer.from(value, 'utf8');
    if (bytes.length > length) throw new Error(`The tar field "${value}" is longer than ${length} bytes.`);
    bytes.copy(header, offset);
}

function writeOctal(header: Buffer, offset: number, length: number, value: number): void {
    writeField(header, offset, length, `${value.toString(8).padStart(length - 1, '0')}\0`);
}

/** Splits a long path into the `prefix` and `name` fields of a ustar header. */
function splitPath(path: string): { prefix: string; name: string } {
    if (Buffer.byteLength(path) <= 100) return { prefix: '', name: path };
    for (let index = path.indexOf('/'); index !== -1; index = path.indexOf('/', index + 1)) {
        const prefix = path.slice(0, index);
        const name = path.slice(index + 1);
        if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return { prefix, name };
    }
    throw new Error(`The path is too long for a tar archive: ${path}`);
}

function tarHeader(entry: TarEntry, mtime: number): Buffer {
    const header = Buffer.alloc(BLOCK);
    const folder = entry.data === undefined;
    const { prefix, name } = splitPath(folder ? `${entry.path}/` : entry.path);
    writeField(header, 0, 100, name);
    writeOctal(header, 100, 8, entry.mode);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, folder ? 0 : (entry.data?.length ?? 0));
    writeOctal(header, 136, 12, mtime);
    header.fill(' ', 148, 156);
    writeField(header, 156, 1, folder ? '5' : '0');
    writeField(header, 257, 6, 'ustar\0');
    writeField(header, 263, 2, '00');
    writeField(header, 345, 155, prefix);
    let sum = 0;
    for (const byte of header) sum += byte;
    writeField(header, 148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);
    return header;
}

/**
 * Makes an uncompressed ustar archive. The owner is root (0) and each entry has the same time, so the same files give
 * the same archive. The caller compresses it with gzip.
 */
export function createTar(entries: readonly TarEntry[], mtime = 0): Buffer {
    const parts: Buffer[] = [];
    for (const entry of entries) {
        parts.push(tarHeader(entry, mtime));
        if (entry.data !== undefined) {
            parts.push(entry.data);
            const padding = (BLOCK - (entry.data.length % BLOCK)) % BLOCK;
            if (padding > 0) parts.push(Buffer.alloc(padding));
        }
    }
    parts.push(Buffer.alloc(BLOCK * 2));
    return Buffer.concat(parts);
}
