import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gzipSync } from 'zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    createTar,
    packRuntimePackage,
    readRuntimePackage,
    readRuntimePackageAsync,
    readTar,
    RUNTIME_PTY_FILE,
    runtimePackageName,
    sha256,
    SWR_SCRIPT,
    type RuntimeArch,
    type RuntimePackageFile
} from '../host-runtime/package';
import { installRuntime, parseInspectOutput, parseListing, planCleanup, shortBuildId, type HostListing } from './runtime-install';
import { HostRuntimeStore, RuntimeDownloadError, RuntimeUnverifiedError } from './runtime-store';
import type { SshTarget } from './ssh-args';

const DAY = 24 * 60 * 60 * 1000;

/** Makes the files of a small fake package. `runtime` changes runtime.js, so it changes the build ID. */
function packageFiles(runtime = 'console.log("runtime");\n', node = 'fake node binary'): Map<string, RuntimePackageFile> {
    return new Map([
        ['bin/node', { data: Buffer.from(node), mode: 0o755 }],
        ['bin/swr', { data: Buffer.from(SWR_SCRIPT), mode: 0o755 }],
        ['runtime.js', { data: Buffer.from(runtime), mode: 0o644 }],
        ['node_modules/node-pty/lib/index.js', { data: Buffer.from('module.exports = {};\n'), mode: 0o644 }],
        [RUNTIME_PTY_FILE, { data: Buffer.from('fake addon'), mode: 0o755 }]
    ]);
}

function makePackage(options: { version?: string; arch?: RuntimeArch; runtime?: string; nodeVersion?: string; node?: string } = {}) {
    return packRuntimePackage({
        version: options.version ?? '1.2.3',
        arch: options.arch ?? 'x64',
        nodeVersion: options.nodeVersion ?? '24.24.0',
        protocol: 1,
        files: packageFiles(options.runtime, options.node)
    });
}

describe('the runtime package reader', () => {
    it('reads an archive of createTar', () => {
        const entries = readTar(
            createTar([
                { path: 'a', mode: 0o755 },
                { path: 'a/b.txt', data: Buffer.from('hi'), mode: 0o644 }
            ])
        );
        expect(entries).toEqual([
            { path: 'a', mode: 0o755 },
            { path: 'a/b.txt', data: Buffer.from('hi'), mode: 0o644 }
        ]);
    });

    it('checks the files of a package against its manifest', () => {
        const { archive, manifest } = makePackage();
        const pkg = readRuntimePackage(archive);
        expect(pkg.name).toBe(runtimePackageName('1.2.3', 'x64'));
        expect(pkg.manifest).toEqual(manifest);
        expect(pkg.files.get('runtime.js')?.data.toString()).toContain('runtime');
        expect(pkg.files.has('manifest.json')).toBe(false);
    });

    it('refuses a package with a changed file or a wrong build ID', async () => {
        const { manifest } = makePackage();
        const name = runtimePackageName('1.2.3', 'x64');
        const entries = (files: Map<string, RuntimePackageFile>, manifestValue: unknown) =>
            gzipSync(
                createTar([
                    { path: name, mode: 0o755 },
                    { path: `${name}/manifest.json`, data: Buffer.from(JSON.stringify(manifestValue)), mode: 0o644 },
                    ...[...files].map(([path, file]) => ({ path: `${name}/${path}`, data: file.data, mode: file.mode }))
                ])
            );
        const changed = packageFiles();
        changed.set('runtime.js', { data: Buffer.from('changed'), mode: 0o644 });
        expect(() => readRuntimePackage(entries(changed, manifest))).toThrow('The SHA-256 of runtime.js');
        expect(() => readRuntimePackage(entries(packageFiles(), { ...manifest, buildId: 'c'.repeat(64) }))).toThrow('build ID');
        expect(() => readRuntimePackage(Buffer.from('not an archive'))).toThrow('not a runtime package');
        // The async reader does the same checks.
        await expect(readRuntimePackageAsync(entries(changed, manifest))).rejects.toThrow('The SHA-256 of runtime.js');
        await expect(readRuntimePackageAsync(Buffer.from('not an archive'))).rejects.toThrow('not a runtime package');
    });
});

describe('HostRuntimeStore', () => {
    let folder: string;
    beforeEach(() => {
        folder = mkdtempSync(join(tmpdir(), 'sw-runtime-store-'));
    });
    afterEach(() => rmSync(folder, { recursive: true, force: true }));

    /** A fake GitHub that serves the release of 1.2.3 with one package. */
    function fakeGitHub(archive: Buffer, buildId: string, sha = sha256(archive)) {
        const name = `${runtimePackageName('1.2.3', 'x64')}.tar.gz`;
        const urls: string[] = [];
        const fetch: typeof globalThis.fetch = async (input: string | URL | Request) => {
            const url = String(input);
            urls.push(url);
            if (url.endsWith('/releases/tags/v1.2.3')) {
                return Response.json({
                    assets: [
                        { name: 'shipwarden-update.json', size: 1, url: 'api/manifest', browser_download_url: 'dl/manifest' },
                        { name, size: archive.length, url: 'api/package', browser_download_url: 'dl/package' }
                    ]
                });
            }
            if (url === 'dl/manifest') {
                return Response.json({
                    version: '1.2.3',
                    zip: { name: 'ShipWarden-1.2.3.zip', sha256: 'd'.repeat(64), size: 10 },
                    runtime: { 'linux-x64': { name, sha256: sha, size: archive.length, buildId } }
                });
            }
            if (url === 'dl/package') return new Response(new Uint8Array(archive));
            return new Response('not found', { status: 404 });
        };
        return { fetch, urls };
    }

    function store(fetch: typeof globalThis.fetch) {
        return new HostRuntimeStore({ folder: join(folder, 'host-runtime'), version: '1.2.3', ready: Promise.resolve(), token: async () => undefined, fetch });
    }

    it('downloads the package one time, checks its SHA-256, and keeps it in the folder', async () => {
        const { archive, manifest } = makePackage();
        const github = fakeGitHub(archive, manifest.buildId);
        const runtimes = store(github.fetch);
        const first = await runtimes.get('x64');
        expect(first.path).toBe(join(folder, 'host-runtime', 'shipwarden-runtime-1.2.3-linux-x64.tar.gz'));
        expect(readFileSync(first.path)).toEqual(archive);
        expect(first.package.manifest.buildId).toBe(manifest.buildId);
        const requests = github.urls.length;
        await runtimes.get('x64');
        expect(github.urls.length).toBe(requests);
    });

    it('keeps the checked package, and does not read the file again', async () => {
        const { archive, manifest } = makePackage();
        const runtimes = store(fakeGitHub(archive, manifest.buildId).fetch);
        const first = await runtimes.get('x64');
        // A second read of the file would fail now, so the next call must use the kept package.
        writeFileSync(first.path, 'not a package');
        expect(await runtimes.get('x64')).toBe(first);
    });

    it('keeps only the manifest, and reads the full package only for read()', async () => {
        const { archive, manifest } = makePackage();
        const runtimes = store(fakeGitHub(archive, manifest.buildId).fetch);
        const stored = await runtimes.get('x64');
        expect('files' in stored.package).toBe(false);
        expect(stored.package.manifest.buildId).toBe(manifest.buildId);
        const full = await stored.package.read();
        expect(full.files.get('runtime.js')?.data.toString()).toContain('runtime');
    });

    it('reads only the checked manifest at the next start of the app', async () => {
        const { archive, manifest } = makePackage();
        const first = await store(fakeGitHub(archive, manifest.buildId).fetch).get('x64');
        // Damage the package, but keep its size and an older time. A full read would fail and download again. The time is
        // 1 second earlier: a Date has only milliseconds, so the old time can come back newer than the trust record.
        const { mtime, size } = statSync(first.path);
        writeFileSync(first.path, Buffer.alloc(size, 'x'));
        const older = new Date(mtime.getTime() - 1000);
        utimesSync(first.path, older, older);
        const noDownload = (async () => {
            throw new Error('The store must not download.');
        }) as typeof fetch;
        const next = store(noDownload);
        expect((await next.get('x64')).package.manifest.buildId).toBe(manifest.buildId);

        // read() finds the damage. Then the next get() checks the full file, removes it, and downloads again.
        await expect((await next.get('x64')).package.read()).rejects.toThrow('changed');
        await expect(next.get('x64')).rejects.toThrow('ShipWarden cannot download the runtime');
        expect(existsSync(first.path)).toBe(false);
    });

    it('checks the full package when the package is newer than its manifest', async () => {
        const { archive, manifest } = makePackage();
        const first = await store(fakeGitHub(archive, manifest.buildId).fetch).get('x64');
        writeFileSync(first.path, 'not a package');
        utimesSync(first.path, new Date(), new Date(Date.now() + 60_000));
        const github = fakeGitHub(archive, manifest.buildId);
        expect((await store(github.fetch).get('x64')).package.manifest.buildId).toBe(manifest.buildId);
        expect(github.urls.length).toBeGreaterThan(0);
    });

    it('tries the download again after a failure', async () => {
        const { archive, manifest } = makePackage();
        const github = fakeGitHub(archive, manifest.buildId);
        let fail = true;
        const runtimes = store((async (url, init) => {
            if (fail) throw new TypeError('fetch failed');
            return github.fetch(url, init);
        }) as typeof fetch);
        await expect(runtimes.get('x64')).rejects.toThrow('ShipWarden cannot connect to GitHub');
        fail = false;
        expect((await runtimes.get('x64')).package.manifest.buildId).toBe(manifest.buildId);
    });

    it('refuses a download with a wrong SHA-256 and tells the user where to put the file', async () => {
        const { archive, manifest } = makePackage();
        const runtimes = store(fakeGitHub(archive, manifest.buildId, 'e'.repeat(64)).fetch);
        const error = await runtimes.get('x64').catch(caught => caught);
        expect(error).toBeInstanceOf(RuntimeDownloadError);
        expect(error.message).toContain('The SHA-256 of the download is not correct.');
        expect(error.packageName).toBe('shipwarden-runtime-1.2.3-linux-x64.tar.gz');
        expect(error.message).toContain('and then check the host again.');
        expect(existsSync(runtimes.packagePath('x64'))).toBe(false);
    });

    it('reports a network error as a download error', async () => {
        const runtimes = store((async () => {
            throw new TypeError('fetch failed');
        }) as typeof fetch);
        await expect(runtimes.get('arm64')).rejects.toThrow('ShipWarden cannot connect to GitHub');
    });

    it('uses the local package of a development build, and does not download', async () => {
        const local = join(folder, 'dist');
        mkdirSync(local, { recursive: true });
        const runtimes = new HostRuntimeStore({
            folder: join(folder, 'host-runtime'),
            localFolder: local,
            version: '1.2.3',
            ready: Promise.resolve(),
            token: async () => undefined,
            fetch: (async () => {
                throw new Error('A development build must not download.');
            }) as typeof fetch
        });
        await expect(runtimes.get('x64')).rejects.toThrow('Run "npm run runtime:package -- x64"');

        const path = join(local, 'shipwarden-runtime-1.2.3-linux-x64.tar.gz');
        const first = makePackage();
        writeFileSync(path, first.archive);
        const used = await runtimes.get('x64');
        expect(used.path).toBe(path);
        expect(used.package.manifest.buildId).toBe(first.manifest.buildId);
        expect(await runtimes.get('x64')).toBe(used);
        expect(existsSync(runtimes.packagePath('x64'))).toBe(false);

        // A new package of the checkout replaces the kept package.
        const next = makePackage({ runtime: 'changed' });
        writeFileSync(path, next.archive);
        utimesSync(path, new Date(), new Date(Date.now() + 60_000));
        expect((await runtimes.get('x64')).package.manifest.buildId).toBe(next.manifest.buildId);
    });

    it('installs a package from a file, and refuses another version or CPU type', async () => {
        const runtimes = store((async () => new Response('', { status: 500 })) as typeof fetch);
        const file = join(folder, 'package.tar.gz');
        writeFileSync(file, makePackage({ version: '1.2.2' }).archive);
        await expect(runtimes.importFile(file)).rejects.toThrow('The package is of ShipWarden 1.2.2, but this app is 1.2.3.');
        writeFileSync(file, makePackage({ arch: 'arm64' }).archive);
        await expect(runtimes.importFile(file, 'x64')).rejects.toThrow('The package is for linux-arm64');
        // GitHub does not answer, so the app cannot compare the file with the release. The user must confirm it.
        const error = await runtimes.importFile(file).catch(caught => caught);
        expect(error).toBeInstanceOf(RuntimeUnverifiedError);
        expect(error.sha256).toBe(sha256(readFileSync(file)));
        expect(error.message).toContain(`The SHA-256 of the file is ${error.sha256}.`);
        await expect(runtimes.get('arm64')).rejects.toThrow(RuntimeUnverifiedError);
        await expect(runtimes.trust('arm64', 'f'.repeat(64))).rejects.toThrow('changed after ShipWarden showed its SHA-256');
        const trusted = await runtimes.trust('arm64', error.sha256);
        expect(trusted.arch).toBe('arm64');
        expect((await runtimes.get('arm64')).package.manifest.buildId).toBe(trusted.package.manifest.buildId);
        // The confirmation stays after a restart of the app.
        expect((await store(fetchFails).get('arm64')).package.manifest.buildId).toBe(trusted.package.manifest.buildId);
    });

    const fetchFails = (async () => new Response('', { status: 500 })) as typeof fetch;

    it('accepts a copied file of the release, and does not download it', async () => {
        const { archive, manifest } = makePackage();
        mkdirSync(join(folder, 'host-runtime'), { recursive: true });
        const github = fakeGitHub(archive, manifest.buildId);
        const runtimes = store(github.fetch);
        writeFileSync(runtimes.packagePath('x64'), archive);
        expect((await runtimes.get('x64')).package.manifest.buildId).toBe(manifest.buildId);
        expect(github.urls).not.toContain('dl/package');
    });

    it('replaces a copied file that is not the file of the release, also with a matching manifest', async () => {
        const release = makePackage();
        // A changed package: its own manifest matches its files, but the release has another SHA-256.
        const other = makePackage({ runtime: 'console.log("changed");\n' });
        mkdirSync(join(folder, 'host-runtime'), { recursive: true });
        const github = fakeGitHub(release.archive, release.manifest.buildId);
        const runtimes = store(github.fetch);
        writeFileSync(runtimes.packagePath('x64'), other.archive);
        expect((await runtimes.get('x64')).package.manifest.buildId).toBe(release.manifest.buildId);
        expect(github.urls).toContain('dl/package');
        expect(readFileSync(runtimes.packagePath('x64'))).toEqual(release.archive);
    });
});

describe('the cleanup of old builds', () => {
    const now = 100 * DAY;
    const listing = (runtimes: HostListing['runtimes'], nodes: HostListing['nodes'] = []): HostListing => ({ now, runtimes, nodes });
    const link = (version: string) => `../../../node/${version}/bin/node`;

    it('removes an old build that no daemon uses, and keeps the current build', () => {
        const plan = planCleanup(
            listing([
                { name: 'current', mtime: now - 30 * DAY, running: false, nodeLink: link('24.0.0') },
                { name: 'old', mtime: now - 15 * DAY, running: false, nodeLink: link('24.0.0') },
                { name: 'young', mtime: now - 13 * DAY, running: false, nodeLink: link('24.0.0') },
                { name: 'busy', mtime: now - 40 * DAY, running: true, nodeLink: link('24.0.0') }
            ]),
            'current'
        );
        expect(plan).toEqual(['runtime/old']);
    });

    it('removes a Node version when no remaining build links to it, and old temporary folders', () => {
        const plan = planCleanup(
            listing(
                [
                    { name: 'current', mtime: now, running: false, nodeLink: link('26.0.0') },
                    { name: 'old', mtime: now - 20 * DAY, running: false, nodeLink: link('24.0.0') },
                    { name: '.install-abc', mtime: now - 2 * DAY, running: false },
                    { name: '.install-new', mtime: now - 60_000, running: false }
                ],
                [
                    { name: '24.0.0', mtime: now - 20 * DAY, running: false },
                    { name: '26.0.0', mtime: now - 20 * DAY, running: false },
                    { name: '22.0.0', mtime: now - 20 * DAY, running: true }
                ]
            ),
            'current'
        );
        expect(plan).toEqual(['runtime/old', 'runtime/.install-abc', 'node/24.0.0']);
    });

    it('reads the listing and refuses unsafe names', () => {
        const parsed = parseListing(['now 1000', `runtime abc 900 1 ${link('24.0.0')}`, 'runtime a;b 900 0', 'node 24.0.0 800 0', 'something else'].join('\n'));
        expect(parsed).toEqual({
            now: 1_000_000,
            runtimes: [{ name: 'abc', mtime: 900_000, running: true, nodeLink: link('24.0.0') }],
            nodes: [{ name: '24.0.0', mtime: 800_000, running: false }]
        });
    });

    it('reads the state of a build', () => {
        const hash = 'a'.repeat(64);
        const state = parseInspectOutput(
            ['home /home/dev', `sum ${hash}  runtime.js`, `node ${hash}  /home/dev/.shipwarden/host/node/24/bin/node`, ''].join('\n')
        );
        expect(state).toEqual({ home: '/home/dev', sums: new Map([['runtime.js', hash]]), nodeSum: hash });
        expect(() => parseInspectOutput('')).toThrow('home folder');
    });
});

// Each test runs a few shell commands. A busy machine can make them slow.
describe('installRuntime', { timeout: 20_000 }, () => {
    let folder: string;
    let home: string;
    let target: SshTarget;
    let ssh: { binary: string; env: NodeJS.ProcessEnv };

    beforeEach(() => {
        // realpath: on macOS, the temporary folder is a link.
        folder = realpathSync(mkdtempSync(join(tmpdir(), 'sw-runtime-install-')));
        home = join(folder, 'home');
        mkdirSync(home);
        // A fake ssh: it runs the last argument (the command) with sh in the fake home folder.
        const binary = join(folder, 'ssh');
        writeFileSync(binary, '#!/bin/sh\nfor last; do :; done\ncd "$FAKE_HOME" && HOME="$FAKE_HOME" exec /bin/sh -c "$last"\n');
        chmodSync(binary, 0o755);
        ssh = { binary, env: { PATH: process.env.PATH, FAKE_HOME: home } };
        target = { alias: 'dev-box', agentForwarding: false, controlFolder: join(folder, 'ctl') };
    });
    afterEach(() => rmSync(folder, { recursive: true, force: true }));

    const hostRoot = () => join(home, '.shipwarden', 'host');

    it('installs the runtime, links the shared Node binary, and makes the token file', async () => {
        const { archive, manifest } = makePackage();
        const result = await installRuntime(target, readRuntimePackage(archive), ssh);
        const id = shortBuildId(manifest);
        expect(result).toMatchObject({ buildId: id, home, uploaded: true, uploadedNode: true, removed: [] });
        const build = join(hostRoot(), 'runtime', id);
        expect(result.folder).toBe(build);
        expect(readFileSync(join(build, 'runtime.js'), 'utf8')).toContain('runtime');
        expect(JSON.parse(readFileSync(join(build, 'manifest.json'), 'utf8')).buildId).toBe(manifest.buildId);
        expect(statSync(join(build, 'bin/swr')).mode & 0o777).toBe(0o755);
        expect(lstatSync(join(build, 'bin/node')).isSymbolicLink()).toBe(true);
        expect(readlinkSync(join(build, 'bin/node'))).toBe('../../../node/24.24.0/bin/node');
        expect(readFileSync(join(build, 'bin/node'), 'utf8')).toBe('fake node binary');
        const token = join(hostRoot(), 'token');
        expect(statSync(token).mode & 0o777).toBe(0o600);
        expect(readFileSync(token, 'utf8')).toMatch(/^[0-9a-f]{64}$/);
    });

    it('reads the full package of a source only when it sends the build', async () => {
        const pkg = readRuntimePackage(makePackage().archive);
        let reads = 0;
        const source = {
            manifest: pkg.manifest,
            read: async () => {
                reads += 1;
                return pkg;
            }
        };
        expect(await installRuntime(target, source, ssh)).toMatchObject({ uploaded: true });
        expect(reads).toBe(1);
        expect(await installRuntime(target, source, ssh)).toMatchObject({ uploaded: false });
        expect(reads).toBe(1);
    });

    it('sends nothing when the build is on the host, and sends it again when a file is wrong', async () => {
        const { archive, manifest } = makePackage();
        const pkg = readRuntimePackage(archive);
        await installRuntime(target, pkg, ssh);
        const token = readFileSync(join(hostRoot(), 'token'), 'utf8');
        expect(await installRuntime(target, pkg, ssh)).toMatchObject({ uploaded: false, uploadedNode: false });
        expect(readFileSync(join(hostRoot(), 'token'), 'utf8')).toBe(token);

        writeFileSync(join(hostRoot(), 'runtime', shortBuildId(manifest), 'runtime.js'), 'damaged');
        expect(await installRuntime(target, pkg, ssh)).toMatchObject({ uploaded: true, uploadedNode: false });
        expect(readFileSync(join(hostRoot(), 'runtime', shortBuildId(manifest), 'runtime.js'), 'utf8')).toContain('runtime');

        writeFileSync(join(hostRoot(), 'node', '24.24.0', 'bin', 'node'), 'damaged');
        expect(await installRuntime(target, pkg, ssh)).toMatchObject({ uploaded: true, uploadedNode: true });
        expect(readFileSync(join(hostRoot(), 'node', '24.24.0', 'bin', 'node'), 'utf8')).toBe('fake node binary');
    });

    it('installs a new build next to the old one, and removes the old one after 14 days', async () => {
        const first = makePackage();
        const second = makePackage({ runtime: 'console.log("runtime 2");\n' });
        await installRuntime(target, readRuntimePackage(first.archive), ssh);
        const result = await installRuntime(target, readRuntimePackage(second.archive), ssh);
        expect(result).toMatchObject({ uploaded: true, uploadedNode: false, removed: [] });
        const oldFolder = join(hostRoot(), 'runtime', shortBuildId(first.manifest));
        expect(existsSync(oldFolder)).toBe(true);

        const old = (Date.now() - 15 * DAY) / 1000;
        utimesSync(oldFolder, old, old);
        const again = await installRuntime(target, readRuntimePackage(second.archive), ssh);
        expect(again.removed).toEqual([`runtime/${shortBuildId(first.manifest)}`]);
        expect(existsSync(oldFolder)).toBe(false);
        expect(existsSync(join(hostRoot(), 'runtime', shortBuildId(second.manifest)))).toBe(true);
    });

    it('keeps one Node binary for each Node version', async () => {
        await installRuntime(target, readRuntimePackage(makePackage().archive), ssh);
        const other = makePackage({ runtime: 'console.log("node 26");\n', nodeVersion: '26.0.0', node: 'node 26' });
        expect(await installRuntime(target, readRuntimePackage(other.archive), ssh)).toMatchObject({ uploadedNode: true });
        expect(readFileSync(join(hostRoot(), 'node', '24.24.0', 'bin', 'node'), 'utf8')).toBe('fake node binary');
        expect(readFileSync(join(hostRoot(), 'node', '26.0.0', 'bin', 'node'), 'utf8')).toBe('node 26');
    });

    it('reports the error of a command on the host', async () => {
        writeFileSync(ssh.binary, '#!/bin/sh\necho "No space left on device" >&2\nexit 1\n');
        await expect(installRuntime(target, readRuntimePackage(makePackage().archive), ssh)).rejects.toThrow(
            'ShipWarden cannot read the runtime on "dev-box" (exit code 1). No space left on device'
        );
    });
});
