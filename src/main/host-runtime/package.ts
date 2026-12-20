/**
 * The package of the runtime for SSH hosts (`docs/ssh-hosts-design.md`, section 4):
 * `shipwarden-runtime-<version>-linux-<arch>.tar.gz`. CI makes it with scripts/host-runtime/pack.mjs. The app installs it
 * on a host.
 *
 * This file imports only Node modules, because the pack script loads it with the type stripping of Node.
 */
import { createHash } from 'crypto';
import { gunzip, gunzipSync, gzipSync } from 'zlib';

/** The CPU types that have a runtime package. The names are the values of `process.arch`. */
export const RUNTIME_ARCHES = ['x64', 'arm64'] as const;

export type RuntimeArch = (typeof RUNTIME_ARCHES)[number];

/** The name of the manifest file in the package. */
export const RUNTIME_MANIFEST_FILE = 'manifest.json';

/** The path of the node-pty addon in the package. */
export const RUNTIME_PTY_FILE = 'node_modules/node-pty/build/Release/pty.node';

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

function readField(header: Buffer, offset: number, length: number): string {
    const field = header.subarray(offset, offset + length);
    const end = field.indexOf(0);
    return field.subarray(0, end === -1 ? length : end).toString('utf8');
}

function readOctal(header: Buffer, offset: number, length: number): number {
    const text = readField(header, offset, length).trim();
    return text ? Number.parseInt(text, 8) : 0;
}

/**
 * Reads an uncompressed ustar archive. The function keeps files and folders. It ignores the other entry types.
 * @throws An `Error` when the archive is not a valid ustar archive.
 */
export function readTar(archive: Buffer): TarEntry[] {
    const entries: TarEntry[] = [];
    let offset = 0;
    while (offset + BLOCK <= archive.length) {
        const header = archive.subarray(offset, offset + BLOCK);
        if (header.every(byte => byte === 0)) break;
        let sum = 0;
        for (let index = 0; index < BLOCK; index += 1) sum += index >= 148 && index < 156 ? 32 : header[index];
        if (sum !== readOctal(header, 148, 8)) throw new Error(`The tar archive has a bad header at byte ${offset}.`);
        const prefix = readField(header, 345, 155);
        const name = readField(header, 0, 100);
        const path = (prefix ? `${prefix}/${name}` : name).replace(/\/+$/, '');
        const size = readOctal(header, 124, 12);
        const type = readField(header, 156, 1) || '0';
        const mode = readOctal(header, 100, 8);
        const start = offset + BLOCK;
        if (start + size > archive.length) throw new Error(`The tar archive ends in the file ${path}.`);
        if (type === '0') entries.push({ path, mode, data: Buffer.from(archive.subarray(start, start + size)) });
        else if (type === '5') entries.push({ path, mode });
        offset = start + Math.ceil(size / BLOCK) * BLOCK;
    }
    return entries;
}

/** One file of a runtime package. */
export interface RuntimePackageFile {
    data: Buffer;
    mode: number;
}

/** A runtime package that `readRuntimePackage` checked. */
export interface RuntimePackage {
    /** The name of the top folder, for example `shipwarden-runtime-0.2.0-linux-x64`. */
    name: string;
    manifest: RuntimeManifest;
    /** The files of the package except `manifest.json`. The key is the path in the package folder. */
    files: Map<string, RuntimePackageFile>;
    /** The text of `manifest.json`. */
    manifestText: string;
}

/**
 * Reads a runtime package (`.tar.gz`) and checks it: one top folder, a valid manifest, and the SHA-256 of each file.
 * This function is synchronous. The main process of the app uses `readRuntimePackageAsync`.
 * @throws An `Error` that tells what is wrong with the package.
 */
export function readRuntimePackage(archive: Buffer): RuntimePackage {
    let tar: Buffer;
    try {
        tar = gunzipSync(archive);
    } catch (error) {
        throw notAPackage(error);
    }
    const pkg = unpackRuntimePackage(tar);
    checkRuntimePackage(pkg, new Map([...pkg.files].map(([path, file]) => [path, sha256(file.data)])));
    return pkg;
}

/**
 * Reads and checks a runtime package as `readRuntimePackage` does, but it does not stop the event loop for a long
 * time. The unzip runs in the thread pool of Node, and the SHA-256 of a large file runs in parts.
 * @throws An `Error` that tells what is wrong with the package.
 */
export async function readRuntimePackageAsync(archive: Buffer): Promise<RuntimePackage> {
    const tar = await new Promise<Buffer>((resolve, reject) => {
        gunzip(archive, (error, result) => (error ? reject(notAPackage(error)) : resolve(result)));
    });
    const pkg = unpackRuntimePackage(tar);
    const hashes = new Map<string, string>();
    for (const [path, file] of pkg.files) hashes.set(path, await sha256InParts(file.data));
    checkRuntimePackage(pkg, hashes);
    return pkg;
}

/** The size of one part of `sha256InParts`. */
const HASH_PART_BYTES = 4 * 1024 * 1024;

/** Returns the SHA-256 of the data as hex. Between two parts of 4 MB, other work of the event loop can run. */
export async function sha256InParts(data: Buffer): Promise<string> {
    const hash = createHash('sha256');
    for (let offset = 0; offset < data.length; offset += HASH_PART_BYTES) {
        if (offset > 0) await new Promise(resolve => setImmediate(resolve));
        hash.update(data.subarray(offset, offset + HASH_PART_BYTES));
    }
    return hash.digest('hex');
}

function notAPackage(error: unknown): Error {
    return new Error(`The file is not a runtime package (.tar.gz): ${error instanceof Error ? error.message : String(error)}`);
}

/** Reads the files and the manifest of an unzipped package. It does not check the SHA-256 of the files. */
function unpackRuntimePackage(tar: Buffer): RuntimePackage {
    let entries: TarEntry[];
    try {
        entries = readTar(tar);
    } catch (error) {
        throw notAPackage(error);
    }
    const names = new Set(entries.map(entry => entry.path.split('/')[0]));
    const [name] = names;
    if (names.size !== 1 || !name?.startsWith('shipwarden-runtime-')) {
        throw new Error('The file is not a runtime package. It must have one folder with the name "shipwarden-runtime-<version>-linux-<arch>".');
    }
    const files = new Map<string, RuntimePackageFile>();
    for (const entry of entries) {
        if (entry.data === undefined || entry.path === name) continue;
        const path = entry.path.slice(name.length + 1);
        if (!isPackagePath(path)) throw new Error(`The runtime package has a file with an unsafe path: ${entry.path}`);
        files.set(path, { data: entry.data, mode: entry.mode });
    }
    const manifestFile = files.get(RUNTIME_MANIFEST_FILE);
    files.delete(RUNTIME_MANIFEST_FILE);
    let manifest: RuntimeManifest | undefined;
    try {
        manifest = manifestFile ? parseRuntimeManifest(JSON.parse(manifestFile.data.toString('utf8'))) : undefined;
    } catch {
        manifest = undefined;
    }
    if (!manifestFile || !manifest) throw new Error(`The runtime package has no valid ${RUNTIME_MANIFEST_FILE}.`);
    return { name, manifest, files, manifestText: manifestFile.data.toString('utf8') };
}

/** Checks the files of a package against its manifest. `hashes` has the SHA-256 of each file. */
function checkRuntimePackage(pkg: RuntimePackage, hashes: ReadonlyMap<string, string>): void {
    const { manifest, files } = pkg;
    for (const [path, hash] of Object.entries(manifest.files)) {
        if (!files.has(path)) throw new Error(`The runtime package has no ${path}.`);
        if (hashes.get(path) !== hash) throw new Error(`The SHA-256 of ${path} in the runtime package is not correct.`);
    }
    const pty = manifest.files[RUNTIME_PTY_FILE];
    if (!pty || manifest.buildId !== runtimeBuildId(manifest.files['runtime.js'], pty)) {
        throw new Error(`The build ID in ${RUNTIME_MANIFEST_FILE} does not match runtime.js and pty.node.`);
    }
    for (const path of files.keys()) {
        if (!(path in manifest.files)) throw new Error(`The runtime package has the file ${path}, but ${RUNTIME_MANIFEST_FILE} does not.`);
    }
}

export interface PackRuntimeOptions {
    version: string;
    arch: RuntimeArch;
    nodeVersion: string;
    protocol: number;
    /** The files of the package except `manifest.json`. The key is the path in the package folder. */
    files: ReadonlyMap<string, RuntimePackageFile>;
    /** The time of each entry in seconds. */
    mtime?: number;
}

/**
 * Makes a runtime package: the manifest with the SHA-256 of each file, and the `.tar.gz` archive with one top folder.
 * The same files give the same archive.
 * @throws An `Error` when the manifest is not valid.
 */
export function packRuntimePackage(options: PackRuntimeOptions): { archive: Buffer; manifest: RuntimeManifest } {
    const { files } = options;
    const hashes = Object.fromEntries([...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, file]) => [path, sha256(file.data)]));
    const manifest: RuntimeManifest = {
        version: options.version,
        buildId: runtimeBuildId(hashes['runtime.js'] ?? '', hashes[RUNTIME_PTY_FILE] ?? ''),
        platform: `linux-${options.arch}`,
        nodeVersion: options.nodeVersion,
        protocol: options.protocol,
        files: hashes
    };
    if (!parseRuntimeManifest(manifest)) throw new Error(`The manifest is not valid: ${JSON.stringify(manifest)}`);
    const all = new Map(files);
    all.set(RUNTIME_MANIFEST_FILE, { data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`), mode: 0o644 });

    // The archive has one folder with the name of the package. Each folder comes before its files.
    const name = runtimePackageName(options.version, options.arch);
    const folders = new Set([name]);
    for (const path of all.keys()) {
        const parts = path.split('/');
        for (let index = 1; index < parts.length; index += 1) folders.add(`${name}/${parts.slice(0, index).join('/')}`);
    }
    const entries: TarEntry[] = [
        ...[...folders].map(path => ({ path, mode: 0o755 })),
        ...[...all].map(([path, file]) => ({ path: `${name}/${path}`, data: file.data, mode: file.mode }))
    ];
    entries.sort((a, b) => (a.path < b.path ? -1 : 1));
    return { archive: gzipSync(createTar(entries, options.mtime ?? 0), { level: 9 }), manifest };
}
