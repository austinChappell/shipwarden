import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTar, isRuntimeArch, parseRuntimeManifest, runtimeBuildId, runtimePackageName, sha256, SWR_SCRIPT } from './package';

const HASH = 'a'.repeat(64);

function validManifest() {
    return {
        version: '0.2.0',
        buildId: 'b'.repeat(64),
        platform: 'linux-x64',
        nodeVersion: '24.24.0',
        protocol: 1,
        files: { 'bin/node': HASH, 'bin/swr': HASH, 'runtime.js': HASH, 'node_modules/node-pty/build/Release/pty.node': HASH }
    };
}

describe('the runtime package', () => {
    it('names the package after the version and the CPU type', () => {
        expect(runtimePackageName('0.2.0', 'arm64')).toBe('shipwarden-runtime-0.2.0-linux-arm64');
        expect(isRuntimeArch('x64')).toBe(true);
        expect(isRuntimeArch('ia32')).toBe(false);
    });

    it('makes the build ID from the hashes of runtime.js and pty.node', () => {
        const id = runtimeBuildId(sha256('runtime'), sha256('pty'));
        expect(id).toMatch(/^[0-9a-f]{64}$/);
        expect(runtimeBuildId(sha256('runtime'), sha256('pty'))).toBe(id);
        expect(runtimeBuildId(sha256('runtime 2'), sha256('pty'))).not.toBe(id);
        expect(runtimeBuildId(sha256('runtime'), sha256('pty 2'))).not.toBe(id);
    });

    it('accepts a valid manifest', () => {
        expect(parseRuntimeManifest(validManifest())).toEqual(validManifest());
    });

    it('refuses a manifest with a bad field, an unsafe path, or a missing file', () => {
        expect(parseRuntimeManifest({ ...validManifest(), buildId: 'xyz' })).toBeUndefined();
        expect(parseRuntimeManifest({ ...validManifest(), platform: 'darwin-arm64' })).toBeUndefined();
        expect(parseRuntimeManifest({ ...validManifest(), nodeVersion: 'v24' })).toBeUndefined();
        expect(parseRuntimeManifest({ ...validManifest(), protocol: 0 })).toBeUndefined();
        for (const path of ['../evil', '/etc/passwd', 'bin//node', 'bin/./node', 'manifest.json']) {
            expect(parseRuntimeManifest({ ...validManifest(), files: { ...validManifest().files, [path]: HASH } })).toBeUndefined();
        }
        const { 'runtime.js': _, ...withoutRuntime } = validManifest().files;
        expect(parseRuntimeManifest({ ...validManifest(), files: withoutRuntime })).toBeUndefined();
        expect(parseRuntimeManifest(undefined)).toBeUndefined();
    });

    it('starts runtime.js with the Node of the package', () => {
        expect(SWR_SCRIPT).toBe('#!/bin/sh\nexec "$(dirname "$0")/node" "$(dirname "$0")/../runtime.js" "$@"\n');
    });
});

describe('createTar', () => {
    let folder: string | undefined;
    afterEach(() => {
        if (folder) rmSync(folder, { recursive: true, force: true });
        folder = undefined;
    });

    it('makes an archive that tar can extract, with the modes and a long path', () => {
        folder = mkdtempSync(join(tmpdir(), 'sw-tar-'));
        const longPath = `pkg/node_modules/node-pty/lib/${'a'.repeat(60)}/${'b'.repeat(60)}.js`;
        const archive = createTar(
            [
                { path: 'pkg', mode: 0o755 },
                { path: 'pkg/bin', mode: 0o755 },
                { path: 'pkg/bin/swr', data: Buffer.from(SWR_SCRIPT), mode: 0o755 },
                { path: 'pkg/empty.txt', data: Buffer.alloc(0), mode: 0o644 },
                { path: 'pkg/block.bin', data: Buffer.alloc(512, 7), mode: 0o644 },
                { path: longPath, data: Buffer.from('long'), mode: 0o644 }
            ],
            1_700_000_000
        );
        expect(archive.length % 512).toBe(0);
        const file = join(folder, 'test.tar');
        writeFileSync(file, archive);
        execFileSync('tar', ['-xf', file, '-C', folder]);
        expect(readFileSync(join(folder, 'pkg/bin/swr'), 'utf8')).toBe(SWR_SCRIPT);
        expect(statSync(join(folder, 'pkg/bin/swr')).mode & 0o777).toBe(0o755);
        expect(statSync(join(folder, 'pkg/empty.txt')).size).toBe(0);
        expect(readFileSync(join(folder, 'pkg/block.bin'))).toEqual(Buffer.alloc(512, 7));
        expect(readFileSync(join(folder, longPath), 'utf8')).toBe('long');
        expect(statSync(join(folder, 'pkg/bin/swr')).mtimeMs).toBe(1_700_000_000_000);
    });

    it('gives the same archive for the same files', () => {
        const entries = [{ path: 'a.txt', data: Buffer.from('a'), mode: 0o644 }];
        expect(createTar(entries)).toEqual(createTar(entries));
    });

    it('refuses a path that does not fit in the header', () => {
        expect(() => createTar([{ path: 'x'.repeat(300), data: Buffer.alloc(1), mode: 0o644 }])).toThrow(/too long/);
    });
});
