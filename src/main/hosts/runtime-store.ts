import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import { join } from 'path';
import { networkErrorDetail } from '@shared/network';
import { parseManifest, RELEASE_REPO, UPDATE_MANIFEST, type RuntimePlatform } from '@shared/updates';
import {
    parseRuntimeManifest,
    readRuntimePackageAsync,
    runtimePackageName,
    sha256InParts,
    type RuntimeArch,
    type RuntimeManifest
} from '../host-runtime/package';
import type { RuntimeSource } from './runtime-install';

const API = 'https://api.github.com';

/** The largest runtime package that the app accepts. A package is about 40 MB. */
const MAX_PACKAGE_BYTES = 200 * 1024 * 1024;

interface ReleaseAsset {
    name: string;
    size: number;
    url: string;
    browser_download_url: string;
}

/** The download of a runtime package failed. The user can put the package file into the store folder instead. */
export class RuntimeDownloadError extends Error {
    constructor(
        message: string,
        /** The release page. The user can download the package there. */
        readonly releaseUrl: string,
        /** The name of the package file that the user must download. */
        readonly packageName: string
    ) {
        super(message);
        this.name = 'RuntimeDownloadError';
    }
}

/**
 * A package file in the store that the app cannot compare with the release, because it cannot reach GitHub. The app
 * does not send the file to a host until the user confirms its SHA-256 (`HostRuntimeStore.trust`).
 */
export class RuntimeUnverifiedError extends Error {
    constructor(
        message: string,
        /** The path of the package file in the store. */
        readonly path: string,
        readonly arch: RuntimeArch,
        /** The SHA-256 of the package file. The user compares it with the release page. */
        readonly sha256: string,
        /** The build ID in the manifest of the package. */
        readonly buildId: string
    ) {
        super(message);
        this.name = 'RuntimeUnverifiedError';
    }
}

/** Where the trust of a package in the store comes from. */
type TrustSource = 'release' | 'user';

/** The trust record of a package in the store: `<package>.manifest.json`. */
interface TrustRecord {
    /** The SHA-256 of the `.tar.gz` file. */
    sha256: string;
    size: number;
    /** "release": the SHA-256 is in `shipwarden-update.json` of the release. "user": the user confirmed it. */
    source: TrustSource;
    manifest: RuntimeManifest;
}

/** The entry of a runtime package in `shipwarden-update.json` of a release. */
interface ReleaseRuntime {
    name: string;
    sha256: string;
    size: number;
    buildId: string;
}

export interface HostRuntimeStoreOptions {
    /** `<app data>/host-runtime`. */
    folder: string;
    /** The version of the running app. The app installs only the runtime of its own version. */
    version: string;
    /**
     * The folder of the packages that `npm run runtime:package` makes (`dist/host-runtime` of the checkout). Give it
     * only for a development build (`!app.isPackaged`). Then the store uses the package of this folder, and it does not
     * download a package or use the store folder. A release does not change the version in `package.json`, so a
     * download would get an older runtime, not the code of the checkout.
     */
    localFolder?: string;
    /**
     * Resolves when the extra CA certificates of Settings › Network apply (`networkReady`). `TrustedCertificates` adds
     * them to the default certificates of Node, so `fetch` uses them. A work VPN can inspect TLS.
     */
    ready: Promise<void>;
    /** A GitHub token. Without it, the download works only for a public repository. */
    token(): Promise<string | undefined>;
    /** The progress of a download, from 0 to 1. */
    onProgress?(arch: RuntimeArch, progress: number): void;
    /** Only the tests change it. */
    fetch?: typeof fetch;
}

/** A runtime package in the store, after the checks. */
export interface StoredRuntimePackage {
    /** The path of the `.tar.gz` file in the store, or in `localFolder` for a development build. */
    path: string;
    arch: RuntimeArch;
    /** The manifest of the package. `read()` reads the full package only when the app must send it to a host. */
    package: RuntimeSource;
}

/**
 * Keeps the runtime packages for SSH hosts in `<app data>/host-runtime/` (`docs/ssh-hosts-design.md`, section 4).
 * The app downloads the package of its own version from the GitHub release, one time for each CPU type. When the
 * download fails, the user can put the package file into the folder. The next check of the host uses it.
 *
 * The app sends the package to each host and runs it there, so the store uses only a package that it can trust: its
 * SHA-256 is in `shipwarden-update.json` of the release, or the user confirmed the SHA-256. The manifest in the
 * package proves only that the package is not damaged, because a changed package can have a matching manifest.
 *
 * The full package has the Node binary (about 100 MB). So the store checks the full package one time, and then it
 * writes a trust record into `<package>.manifest.json`. The next starts of the app read only that file. The store
 * keeps only the manifest in memory.
 */
export class HostRuntimeStore {
    /**
     * The package of each CPU type, after the checks. A resolved promise stays for the life of the app, because the
     * package does not change during one app version. A rejected promise goes out, so the next call tries again.
     */
    private readonly packages = new Map<RuntimeArch, Promise<StoredRuntimePackage>>();
    /** The time of the change of each local package that `packages` has. A new local package replaces the old one. */
    private readonly localTimes = new Map<RuntimeArch, number>();

    constructor(private readonly options: HostRuntimeStoreOptions) {}

    /** Returns the path of the package of a CPU type in the store. */
    packagePath(arch: RuntimeArch): string {
        return join(this.options.folder, `${runtimePackageName(this.options.version, arch)}.tar.gz`);
    }

    /** Returns the release page of the app version. */
    releaseUrl(): string {
        return `https://github.com/${RELEASE_REPO.owner}/${RELEASE_REPO.name}/releases/tag/v${this.options.version}`;
    }

    /**
     * Returns the package of a CPU type. The first call reads the manifest in the store, or it downloads the package.
     * The next calls return the same package, and do not read the files again, because a host can connect again many
     * times. With `localFolder`, a new package in that folder replaces the kept package.
     * @throws A `RuntimeDownloadError` when the download fails, or an `Error` when the package is not correct.
     */
    async get(arch: RuntimeArch): Promise<StoredRuntimePackage> {
        if (this.options.localFolder) {
            const time = await fs.stat(this.localPath(arch)).then(
                stat => stat.mtimeMs,
                () => undefined
            );
            if (time !== this.localTimes.get(arch)) {
                this.packages.delete(arch);
                if (time === undefined) this.localTimes.delete(arch);
                else this.localTimes.set(arch, time);
            }
        }
        let loading = this.packages.get(arch);
        if (!loading) {
            const promise = this.load(arch);
            loading = promise;
            this.packages.set(arch, promise);
            promise.catch(() => {
                if (this.packages.get(arch) === promise) this.packages.delete(arch);
            });
        }
        return loading;
    }

    /**
     * Returns the package of a CPU type when it is in the store and the app can trust it. It does not download the
     * package. When the store has a trust record of the file, it reads only the record. Else it compares the SHA-256
     * of the file with the release. It removes a file that is damaged or that is not the file of the release.
     * @throws A `RuntimeUnverifiedError` when the app cannot reach the release to check the file.
     */
    async stored(arch: RuntimeArch): Promise<StoredRuntimePackage | undefined> {
        const path = this.packagePath(arch);
        const stat = await fs.stat(path).catch(() => undefined);
        if (!stat) return undefined;
        const record = await this.trustRecord(arch, stat.size, stat.mtimeMs);
        if (record) return this.entry(path, arch, record.manifest, record.sha256);
        return this.verify(arch);
    }

    /**
     * Copies a package file into the store, for a Mac that cannot download it. No UI action calls it yet. The function
     * checks the package against its manifest: the version, the CPU type, and the SHA-256 of each file. Then it
     * compares the SHA-256 of the file with the release, as `stored` does.
     * @throws An `Error` when the file is not the runtime package of this app version or of the release, or a
     * `RuntimeUnverifiedError` when the app cannot reach the release. Then `trust` accepts the file.
     */
    async importFile(file: string, arch?: RuntimeArch): Promise<StoredRuntimePackage> {
        const data = await fs.readFile(file);
        const pkg = await readRuntimePackageAsync(data);
        const packageArch = pkg.manifest.platform.replace(/^linux-/, '') as RuntimeArch;
        if (arch && packageArch !== arch) {
            throw new Error(
                `The package is for linux-${packageArch}, but the host needs linux-${arch}. Use ${runtimePackageName(this.options.version, arch)}.tar.gz.`
            );
        }
        this.check(pkg.manifest, packageArch);
        await this.remove(packageArch);
        await this.write(this.packagePath(packageArch), data);
        const stored = await this.verify(packageArch);
        if (!stored) throw new Error(`The file is not the runtime package of the release v${this.options.version}. ShipWarden removed it.`);
        return stored;
    }

    /**
     * Accepts the package file in the store after the user confirmed its SHA-256. Call it after a
     * `RuntimeUnverifiedError`, with the SHA-256 of that error.
     * @throws An `Error` when the file changed after the app showed the SHA-256, or when the file is not correct.
     */
    async trust(arch: RuntimeArch, sha256: string): Promise<StoredRuntimePackage> {
        const path = this.packagePath(arch);
        const data = await fs.readFile(path);
        if ((await sha256InParts(data)) !== sha256) {
            throw new Error(`The file ${path} changed after ShipWarden showed its SHA-256. Check the host again.`);
        }
        const pkg = await readRuntimePackageAsync(data);
        this.check(pkg.manifest, arch);
        const stored = await this.record(arch, { sha256, size: data.length, source: 'user', manifest: pkg.manifest });
        this.packages.set(arch, Promise.resolve(stored));
        return stored;
    }

    /** Returns the path of the package of a CPU type in `localFolder`. */
    private localPath(arch: RuntimeArch): string {
        return join(this.options.localFolder ?? '', `${runtimePackageName(this.options.version, arch)}.tar.gz`);
    }

    /** Returns the path of the trust record of a package in the store. */
    private manifestPath(arch: RuntimeArch): string {
        return `${this.packagePath(arch)}.manifest.json`;
    }

    /**
     * Returns the trust record of the package in the store. It returns undefined when the record is missing, is not
     * valid, is older than the package, is of another size, or is not of this app version and CPU type.
     */
    private async trustRecord(arch: RuntimeArch, size: number, packageTime: number): Promise<TrustRecord | undefined> {
        const path = this.manifestPath(arch);
        try {
            if ((await fs.stat(path)).mtimeMs < packageTime) return undefined;
            const value = JSON.parse(await fs.readFile(path, 'utf8')) as Partial<TrustRecord>;
            const manifest = parseRuntimeManifest(value.manifest);
            if (!manifest || typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256) || value.size !== size) return undefined;
            if (value.source !== 'release' && value.source !== 'user') return undefined;
            return { sha256: value.sha256, size, source: value.source, manifest: this.check(manifest, arch) };
        } catch {
            return undefined;
        }
    }

    /**
     * Checks a package file in the store that has no trust record: the full package, and its SHA-256 against the
     * release. Writes the record when the file is the file of the release. Removes the file when it is damaged or when
     * it is another file.
     * @throws A `RuntimeUnverifiedError` when the app cannot reach the release.
     */
    private async verify(arch: RuntimeArch): Promise<StoredRuntimePackage | undefined> {
        const path = this.packagePath(arch);
        let data: Buffer;
        let manifest: RuntimeManifest;
        try {
            data = await fs.readFile(path);
            manifest = this.check((await readRuntimePackageAsync(data)).manifest, arch);
        } catch {
            // A damaged file. The next download replaces it.
            await this.remove(arch);
            return undefined;
        }
        const sha256 = await sha256InParts(data);
        let expected: ReleaseRuntime;
        try {
            ({ expected } = await this.releaseRuntime(arch));
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new RuntimeUnverifiedError(
                `ShipWarden cannot check that ${path} is the runtime package of the release v${this.options.version}. ${reason} The SHA-256 of the file is ${sha256}. Compare it with the SHA-256 of ${runtimePackageName(this.options.version, arch)}.tar.gz on ${this.releaseUrl()}, and then confirm the package.`,
                path,
                arch,
                sha256,
                manifest.buildId
            );
        }
        if (expected.sha256 !== sha256 || expected.buildId !== manifest.buildId) {
            // Not the file of the release. The download replaces it.
            await this.remove(arch);
            return undefined;
        }
        return this.record(arch, { sha256, size: data.length, source: 'release', manifest });
    }

    /** Writes the trust record of the package in the store. */
    private async record(arch: RuntimeArch, record: TrustRecord): Promise<StoredRuntimePackage> {
        // The record comes after the package, so it is not older than the package.
        await this.write(this.manifestPath(arch), Buffer.from(`${JSON.stringify(record, null, 2)}\n`));
        return this.entry(this.packagePath(arch), arch, record.manifest, record.sha256);
    }

    /** Removes the package of a CPU type and its manifest from the store. */
    private async remove(arch: RuntimeArch): Promise<void> {
        await fs.rm(this.packagePath(arch), { force: true });
        await fs.rm(this.manifestPath(arch), { force: true });
    }

    /**
     * Makes the entry of a checked package. `read()` reads and checks the full package again. With `sha256` (a package
     * in the store), it also checks that the file is the file of the trust record.
     */
    private entry(path: string, arch: RuntimeArch, manifest: RuntimeManifest, sha256?: string): StoredRuntimePackage {
        const read = async () => {
            try {
                const data = await fs.readFile(path);
                if (sha256 && (await sha256InParts(data)) !== sha256) {
                    throw new Error(`The runtime package ${path} changed. Check the host again.`);
                }
                const pkg = await readRuntimePackageAsync(data);
                if (pkg.manifest.buildId !== manifest.buildId) {
                    throw new Error(`The runtime package ${path} changed. Check the host again.`);
                }
                return pkg;
            } catch (error) {
                // The file is missing or damaged. The next call of get() checks the full file again.
                this.packages.delete(arch);
                this.localTimes.delete(arch);
                if (path === this.packagePath(arch)) await fs.rm(this.manifestPath(arch), { force: true });
                throw error;
            }
        };
        return { path, arch, package: { manifest, read } };
    }

    private async load(arch: RuntimeArch): Promise<StoredRuntimePackage> {
        if (this.options.localFolder) {
            const path = this.localPath(arch);
            const data = await fs.readFile(path).catch(() => {
                throw new Error(
                    `A development build uses the local runtime package, but ${path} does not exist. Run "npm run runtime:package -- ${arch}", and then check the host again.`
                );
            });
            return this.entry(path, arch, this.check((await readRuntimePackageAsync(data)).manifest, arch));
        }
        const stored = await this.stored(arch);
        if (stored) return stored;
        const { data, manifest, sha256 } = await this.download(arch);
        this.check(manifest, arch);
        await this.write(this.packagePath(arch), data);
        return this.record(arch, { sha256, size: data.length, source: 'release', manifest });
    }

    /** Checks that a manifest is of the app version and of the CPU type. Returns the manifest. */
    private check(manifest: RuntimeManifest, arch: RuntimeArch): RuntimeManifest {
        const { version, platform } = manifest;
        if (version !== this.options.version) {
            throw new Error(
                `The package is of ShipWarden ${version}, but this app is ${this.options.version}. Use ${runtimePackageName(this.options.version, arch)}.tar.gz.`
            );
        }
        if (platform !== `linux-${arch}`) {
            throw new Error(`The package is for ${platform}, but the host needs linux-${arch}.`);
        }
        return manifest;
    }

    /** Writes a file of the store in one step: a temporary file, then a rename. */
    private async write(path: string, data: Buffer): Promise<void> {
        await fs.mkdir(this.options.folder, { recursive: true });
        const temporary = `${path}.${process.pid}.tmp`;
        await fs.writeFile(temporary, data);
        await fs.rename(temporary, path);
    }

    private async request(url: string, accept: string): Promise<Response> {
        const token = await this.options.token();
        const doFetch = this.options.fetch ?? fetch;
        let response: Response;
        try {
            response = await doFetch(url, {
                headers: {
                    Accept: accept,
                    'X-GitHub-Api-Version': '2022-11-28',
                    'User-Agent': 'ShipWarden',
                    ...(token ? { Authorization: `Bearer ${token}` } : {})
                },
                redirect: 'follow'
            });
        } catch (error) {
            throw new Error(`ShipWarden cannot connect to GitHub: ${networkErrorDetail(error)}`);
        }
        if (!response.ok) {
            if (response.status === 404) {
                throw new Error(`GitHub has no release v${this.options.version}, or the repository is private. Sign in with "gh auth login".`);
            }
            throw new Error(`GitHub returned ${response.status} for ${url.replace(API, '')}.`);
        }
        return response;
    }

    /**
     * Reads `shipwarden-update.json` of the release of the app version. Returns the entry of the package of a CPU type
     * and the asset of the package.
     * @throws An `Error` when the app cannot reach the release, or the release has no package for the CPU type.
     */
    private async releaseRuntime(arch: RuntimeArch): Promise<{ expected: ReleaseRuntime; download: () => Promise<Response> }> {
        const platform: RuntimePlatform = `linux-${arch}`;
        await this.options.ready;
        const token = await this.options.token();
        const release = (await (
            await this.request(`${API}/repos/${RELEASE_REPO.owner}/${RELEASE_REPO.name}/releases/tags/v${this.options.version}`, 'application/vnd.github+json')
        ).json()) as { assets?: ReleaseAsset[] };
        const assets = release.assets ?? [];
        // With a token, the asset API also works for a private repository. Without it, the public download URL works.
        const assetUrl = (asset: ReleaseAsset) => (token ? asset.url : asset.browser_download_url);
        const manifestAsset = assets.find(asset => asset.name === UPDATE_MANIFEST);
        if (!manifestAsset) throw new Error(`The release v${this.options.version} has no ${UPDATE_MANIFEST}.`);
        const manifest = parseManifest(await (await this.request(assetUrl(manifestAsset), 'application/octet-stream')).json());
        const expected = manifest?.runtime?.[platform];
        if (!expected) throw new Error(`The release v${this.options.version} has no runtime for ${platform}.`);
        const asset = assets.find(item => item.name === expected.name);
        if (!asset) throw new Error(`The release v${this.options.version} has no ${expected.name}.`);
        return { expected, download: () => this.request(assetUrl(asset), 'application/octet-stream') };
    }

    /** Downloads the package of a CPU type from the release of the app version, and checks its size and SHA-256. */
    private async download(arch: RuntimeArch): Promise<{ data: Buffer; manifest: RuntimeManifest; sha256: string }> {
        const platform: RuntimePlatform = `linux-${arch}`;
        const packageName = `${runtimePackageName(this.options.version, arch)}.tar.gz`;
        const fail = (reason: string) =>
            new RuntimeDownloadError(
                `ShipWarden cannot download the runtime for ${platform}. ${reason} Download ${packageName} from ${this.releaseUrl()}, put it into ${this.options.folder}, and then check the host again.`,
                this.releaseUrl(),
                packageName
            );
        try {
            const { expected, download } = await this.releaseRuntime(arch);
            if (expected.size > MAX_PACKAGE_BYTES) throw new Error(`The package is larger than ${MAX_PACKAGE_BYTES} bytes.`);

            const response = await download();
            if (!response.body) throw new Error('GitHub sent no file.');
            const hash = createHash('sha256');
            const chunks: Buffer[] = [];
            let received = 0;
            let reported = 0;
            const reader = response.body.getReader();
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                received += value.byteLength;
                if (received > expected.size) throw new Error('The download is larger than the release says.');
                hash.update(value);
                chunks.push(Buffer.from(value));
                const progress = received / expected.size;
                if (progress - reported >= 0.02) {
                    reported = progress;
                    this.options.onProgress?.(arch, progress);
                }
            }
            if (received !== expected.size) throw new Error(`The download is incomplete: ${received} of ${expected.size} bytes.`);
            if (hash.digest('hex') !== expected.sha256) throw new Error('The SHA-256 of the download is not correct.');
            const data = Buffer.concat(chunks);
            const pkg = await readRuntimePackageAsync(data);
            if (pkg.manifest.buildId !== expected.buildId) {
                throw new Error(`The build ID of the package is not the build ID in ${UPDATE_MANIFEST}.`);
            }
            return { data, manifest: pkg.manifest, sha256: expected.sha256 };
        } catch (error) {
            throw fail(error instanceof Error ? error.message : String(error));
        }
    }
}
