import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LspInstallState } from '@shared/lsp';
import {
    certificateEnv,
    goInstallEnv,
    goTarget,
    lastLines,
    parseIntegrity,
    rustAnalyzerAssetName,
    rustAnalyzerTarget,
    selectReleaseAsset,
    ServerInstaller,
    withCertificateHint,
    type ReleaseAsset,
    type ServerArchive,
    type ServerInstallTarget
} from './server-install';

describe('rustAnalyzerTarget', () => {
    it('selects the Rust target of the Mac', () => {
        expect(rustAnalyzerTarget('darwin', 'arm64')).toBe('aarch64-apple-darwin');
        expect(rustAnalyzerTarget('darwin', 'x64')).toBe('x86_64-apple-darwin');
    });

    it('selects the Rust target of Linux', () => {
        expect(rustAnalyzerTarget('linux', 'arm64')).toBe('aarch64-unknown-linux-gnu');
        expect(rustAnalyzerTarget('linux', 'x64')).toBe('x86_64-unknown-linux-gnu');
    });

    it('returns undefined for a platform or CPU without a release', () => {
        expect(rustAnalyzerTarget('win32', 'x64')).toBeUndefined();
        expect(rustAnalyzerTarget('darwin', 'ia32')).toBeUndefined();
    });

    it('gives the name of the gzip file in the release', () => {
        expect(rustAnalyzerAssetName('aarch64-apple-darwin')).toBe('rust-analyzer-aarch64-apple-darwin.gz');
    });
});

describe('selectReleaseAsset', () => {
    const hex = 'e43a65008f8f4291320f33c0545dd577ad7623a7407b584a27155833d3722dfb';
    const assets: ReleaseAsset[] = [
        { name: 'rust-analyzer-darwin-arm64.vsix', size: 1, browser_download_url: 'https://example.com/vsix', digest: `sha256:${hex}` },
        { name: 'rust-analyzer-aarch64-apple-darwin.gz', size: 14335571, browser_download_url: 'https://example.com/gz', digest: `sha256:${hex.toUpperCase()}` }
    ];

    it('returns the URL, the size and the SHA-256 of the file', () => {
        expect(selectReleaseAsset(assets, 'rust-analyzer-aarch64-apple-darwin.gz')).toEqual({
            url: 'https://example.com/gz',
            size: 14335571,
            sha256: hex
        });
    });

    it('throws an error when the release has no such file', () => {
        expect(() => selectReleaseAsset(assets, 'rust-analyzer-x86_64-apple-darwin.gz')).toThrow(/no file/);
    });

    it('throws an error when the file has no SHA-256', () => {
        const noDigest = [{ ...assets[1], digest: null }];
        expect(() => selectReleaseAsset(noDigest, 'rust-analyzer-aarch64-apple-darwin.gz')).toThrow(/SHA-256/);
    });
});

describe('parseIntegrity', () => {
    it('reads a sha512 value of npm', () => {
        expect(parseIntegrity('sha512-9uld8+5tZC2Gxf8nIynyunK0N4xn01W1ApzLMXDAcuA8uJq2QSfldYn9gSbxn9MWR8wmHDo7GaEHLhlnLFHaJA==')).toEqual({
            algorithm: 'sha512',
            base64: '9uld8+5tZC2Gxf8nIynyunK0N4xn01W1ApzLMXDAcuA8uJq2QSfldYn9gSbxn9MWR8wmHDo7GaEHLhlnLFHaJA=='
        });
    });

    it('returns undefined for sha1, for an empty value and for text that is not valid', () => {
        expect(parseIntegrity('sha1-abc=')).toBeUndefined();
        expect(parseIntegrity(undefined)).toBeUndefined();
        expect(parseIntegrity('sha512-not base64!')).toBeUndefined();
    });
});

describe('certificate environment', () => {
    it('is empty when Settings › Network has no extra certificates', () => {
        expect(certificateEnv(undefined, undefined)).toEqual({});
    });

    it('gives Node the extra bundle and OpenSSL the full bundle', () => {
        expect(certificateEnv('/data/trusted-ca.pem', '/data/language-servers/ca-bundle.pem')).toEqual({
            NODE_EXTRA_CA_CERTS: '/data/trusted-ca.pem',
            SSL_CERT_FILE: '/data/language-servers/ca-bundle.pem'
        });
    });

    it('sets GOBIN and the certificates for "go install", and keeps the other variables', () => {
        const env = goInstallEnv({ PATH: '/usr/bin', GOBIN: '/old' }, '/data/gopls/bin', { SSL_CERT_FILE: '/ca.pem' });
        expect(env).toEqual({ PATH: '/usr/bin', GOBIN: '/data/gopls/bin', SSL_CERT_FILE: '/ca.pem' });
    });
});

describe('command output', () => {
    it('keeps the last lines that are not empty', () => {
        expect(lastLines('a\n\nb\nc  \n\n', 2)).toBe('b\nc');
    });

    it('adds the certificate hint only for a certificate error', () => {
        expect(withCertificateHint('tls: failed to verify certificate: x509: certificate signed by unknown authority')).toContain('Settings › Network');
        expect(withCertificateHint('no such host')).toBe('no such host');
    });
});

describe('ServerInstaller.plan', () => {
    const installer = (platform: string, arch: string) =>
        new ServerInstaller({
            folder: '/data/language-servers',
            ready: Promise.resolve(),
            extraCertificateBundle: () => undefined,
            onState: () => undefined,
            platform,
            arch
        });

    it('downloads the rust-analyzer binary for the CPU of the Mac', async () => {
        const plan = await installer('darwin', 'arm64').plan('rust-analyzer');
        expect(plan.install?.source).toBe('https://github.com/rust-lang/rust-analyzer/releases/latest/download/rust-analyzer-aarch64-apple-darwin.gz');
        expect(plan.install?.folder).toBe('/data/language-servers/rust-analyzer');
    });

    it('cannot install rust-analyzer on a platform without a release', async () => {
        const plan = await installer('win32', 'x64').plan('rust-analyzer');
        expect(plan.install).toBeUndefined();
        expect(plan.unavailable).toMatch(/no release/);
    });

    it('downloads basedpyright from the npm registry', async () => {
        const plan = await installer('darwin', 'arm64').plan('python');
        expect(plan.install?.source).toBe('https://registry.npmjs.org/basedpyright/latest');
        expect(plan.install?.folder).toBe('/data/language-servers/basedpyright');
    });

    it('cannot install an unknown server', async () => {
        expect((await installer('darwin', 'arm64').plan('typescript')).install).toBeUndefined();
    });
});

describe('ServerInstaller for an SSH host', () => {
    const folder = mkdtempSync(join(tmpdir(), 'sw-install-'));
    const uploads: ServerArchive[] = [];
    const target: ServerInstallTarget = {
        id: 'h1',
        name: 'devbox',
        platform: 'linux',
        arch: 'x64',
        folder: '/home/me/.shipwarden/host/language-servers',
        upload: async archive => void uploads.push(archive)
    };
    const states: LspInstallState[] = [];
    // The installer runs on an arm64 Mac. The host decides the build.
    const installer = new ServerInstaller({
        folder,
        ready: Promise.resolve(),
        extraCertificateBundle: () => undefined,
        onState: state => states.push(state),
        platform: 'darwin',
        arch: 'arm64'
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        rmSync(folder, { recursive: true, force: true });
        uploads.length = 0;
        states.length = 0;
    });

    it('plans the Linux build and the folder on the host', async () => {
        const { install } = await installer.plan('rust-analyzer', target);
        expect(install?.source).toContain('rust-analyzer-x86_64-unknown-linux-gnu.gz');
        expect(install?.folder).toBe('/home/me/.shipwarden/host/language-servers/rust-analyzer');
        expect(install?.description).toContain('Then it sends the server to "devbox".');
        expect(goTarget('linux', 'x64')).toEqual({ GOOS: 'linux', GOARCH: 'amd64' });
        expect(goTarget('linux', 'arm64')).toEqual({ GOOS: 'linux', GOARCH: 'arm64' });
        expect(goTarget('linux', 'ia32')).toBeUndefined();
    });

    it('plans TypeScript for the two Linux CPUs', async () => {
        for (const arch of ['x64', 'arm64']) {
            const { install } = await installer.plan('typescript', { ...target, arch });
            expect(install?.source).toBe(`https://registry.npmjs.org/@typescript/typescript-linux-${arch}/latest`);
        }
    });

    it.each([
        ['linux', 'x64/../../evil'],
        ['linux/../../evil', 'x64'],
        ['linux', 'ia32'],
        ['darwin', 'arm64']
    ])('refuses TypeScript for the host values "%s" and "%s", and downloads nothing', async (platform, arch) => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        const host = { ...target, platform, arch };
        const plan = await installer.plan('typescript', host);
        expect(plan.install).toBeUndefined();
        expect(plan.unavailable).toContain('cannot install TypeScript');
        await expect(installer.install('typescript', host)).rejects.toThrow('cannot install TypeScript');
        expect(fetchMock).not.toHaveBeenCalled();
        expect(uploads).toEqual([]);
    });

    it('tells the fix for gopls when this Mac has no Go', async () => {
        vi.stubEnv('PATH', '/no/such/folder');
        expect((await installer.plan('gopls', target)).unavailable).toContain('Go is not in the PATH of this Mac');
    });

    /** Gives the files of a fake npm registry to `fetch`. */
    function stubRegistry(integrityOf: (tarball: Buffer) => string): void {
        const source = mkdtempSync(join(tmpdir(), 'sw-npm-'));
        mkdirSync(join(source, 'package'));
        writeFileSync(join(source, 'package', 'langserver.index.js'), 'server');
        const tarball = execFileSync('tar', ['-czf', '-', '-C', source, 'package']);
        rmSync(source, { recursive: true, force: true });
        const dist = { tarball: 'https://registry.example/b.tgz', integrity: integrityOf(tarball) };
        vi.stubGlobal('fetch', async (url: string) =>
            url.endsWith('.tgz') ? new Response(new Uint8Array(tarball)) : Response.json({ version: '1.2.3', dist })
        );
    }

    it('downloads basedpyright on the Mac, checks it, and uploads it', async () => {
        stubRegistry(tarball => `sha512-${createHash('sha512').update(tarball).digest('base64')}`);
        await installer.install('python', target);
        expect(uploads).toHaveLength(1);
        const [{ data, sha256, folder: name }] = uploads;
        expect(name).toBe('basedpyright');
        expect(sha256).toBe(createHash('sha256').update(data).digest('hex'));
        expect(execFileSync('tar', ['-xzOf', '-', 'package/langserver.index.js'], { input: data }).toString()).toBe('server');
        // The Mac keeps no copy, and its own servers do not change.
        expect(readdirSync(folder)).toEqual([]);
        expect(states.at(-1)).toEqual({ serverId: 'python', hostId: 'h1', status: 'done' });
        expect(states.map(state => state.step)).toContain('Sending the server to "devbox"');
    });

    it('uploads nothing when the integrity value is not correct', async () => {
        stubRegistry(() => `sha512-${createHash('sha512').update('other').digest('base64')}`);
        await expect(installer.install('python', target)).rejects.toThrow('integrity value');
        expect(uploads).toEqual([]);
        expect(states.at(-1)).toMatchObject({ hostId: 'h1', status: 'error' });
    });

    it('sends both TypeScript servers to a host, and never installs them on this Mac', async () => {
        const source = mkdtempSync(join(tmpdir(), 'sw-npm-'));
        mkdirSync(join(source, 'package', 'lib'), { recursive: true });
        for (const name of ['tsc', 'cli.mjs']) writeFileSync(join(source, 'package', 'lib', name), name, { mode: 0o644 });
        const tarball = execFileSync('tar', ['-czf', '-', '-C', source, 'package']);
        rmSync(source, { recursive: true, force: true });
        const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
        const urls: string[] = [];
        vi.stubGlobal('fetch', async (url: string) => {
            urls.push(url);
            return url.endsWith('.tgz')
                ? new Response(new Uint8Array(tarball))
                : Response.json({ version: '7.1.2', dist: { tarball: 'https://registry.example/p.tgz', integrity } });
        });
        await installer.install('typescript', target);
        // The CPU of the host selects the package, not the CPU of this Mac.
        expect(urls).toContain('https://registry.npmjs.org/@typescript/typescript-linux-x64/latest');
        expect(urls).toContain('https://registry.npmjs.org/typescript-language-server/latest');
        const [{ data, folder: name }] = uploads;
        expect(name).toBe('typescript');
        const listing = execFileSync('tar', ['-tvzf', '-'], { input: data }).toString();
        expect(listing).toMatch(/-rwxr-xr-x.* native\/package\/lib\/tsc/);
        expect(listing).toContain('legacy/package/lib/cli.mjs');
        expect(listing).not.toContain('.tgz');

        expect((await installer.plan('typescript', target)).install?.folder).toBe('/home/me/.shipwarden/host/language-servers/typescript');
        await expect(installer.install('typescript')).rejects.toThrow('cannot install');
    });
});
