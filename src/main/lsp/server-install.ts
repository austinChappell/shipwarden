import { execFile } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { createReadStream, createWriteStream, promises as fs } from 'fs';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import * as tls from 'tls';
import { createGunzip } from 'zlib';
import type { LspInstallPlan, LspInstallState } from '@shared/lsp';
import { CERTIFICATE_HINT, networkErrorDetail } from '@shared/network';
import { managedPaths, nativeTypeScriptPackage, which } from './servers';

const RUST_ANALYZER_RELEASE_API = 'https://api.github.com/repos/rust-lang/rust-analyzer/releases/latest';
const LEGACY_TYPESCRIPT_PACKAGE = 'typescript-language-server';
const GOPLS_PACKAGE = 'golang.org/x/tools/gopls@latest';
/** The subfolder of the managed folder for each server. It must agree with `managedPaths`. */
const SERVER_FOLDERS: Record<string, string> = {
    typescript: 'typescript',
    'rust-analyzer': 'rust-analyzer',
    python: 'basedpyright',
    gopls: 'gopls'
};
/** The time limit of "go install". The command compiles gopls, and that can take a few minutes. */
const GO_INSTALL_TIMEOUT_MS = 15 * 60 * 1000;

/** Returns the URL of the latest version of an npm package. */
function npmRegistryUrl(name: string): string {
    return `https://registry.npmjs.org/${name}/latest`;
}

/**
 * Returns the Rust target of the rust-analyzer release for the platform and CPU, or undefined.
 * The values of `platform` and `arch` are the values of `process.platform` and `process.arch`.
 */
export function rustAnalyzerTarget(platform: string, arch: string): string | undefined {
    const cpu = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : undefined;
    if (!cpu) {
        return undefined;
    }
    if (platform === 'darwin') {
        return `${cpu}-apple-darwin`;
    }
    if (platform === 'linux') {
        return `${cpu}-unknown-linux-gnu`;
    }
    return undefined;
}

/** Returns the name of the gzip file of rust-analyzer in a GitHub release, for a Rust target. */
export function rustAnalyzerAssetName(target: string): string {
    return `rust-analyzer-${target}.gz`;
}

/** A file of a GitHub release, as the GitHub REST API sends it. */
export interface ReleaseAsset {
    name: string;
    size: number;
    browser_download_url: string;
    /** For example "sha256:<hex>". Old releases do not have it. */
    digest?: string | null;
}

/** A file to download, with the size and the SHA-256 that the file must have. */
export interface CheckedDownload {
    url: string;
    size: number;
    sha256: string;
}

/** Finds the file in the release. Throws an error when the file or its SHA-256 is missing. */
export function selectReleaseAsset(assets: readonly ReleaseAsset[], name: string): CheckedDownload {
    const asset = assets.find(item => item.name === name);
    if (!asset) {
        throw new Error(`The latest rust-analyzer release has no file "${name}".`);
    }
    const match = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest ?? '');
    if (!match) {
        throw new Error(`GitHub sent no SHA-256 for "${name}". ShipWarden did not install it.`);
    }
    return { url: asset.browser_download_url, size: asset.size, sha256: match[1].toLowerCase() };
}

/** An npm "integrity" value: the hash algorithm and the hash as base64. */
export interface Integrity {
    algorithm: 'sha512' | 'sha256';
    base64: string;
}

/** Reads an npm "integrity" value, for example "sha512-<base64>". Returns undefined for an unknown algorithm. */
export function parseIntegrity(value: string | undefined): Integrity | undefined {
    const match = /^(sha512|sha256)-([A-Za-z0-9+/]+={0,2})$/.exec(value?.trim() ?? '');
    return match ? { algorithm: match[1] as Integrity['algorithm'], base64: match[2] } : undefined;
}

/**
 * Returns the environment variables that give a child process the trusted certificates of Settings › Network.
 * - NODE_EXTRA_CA_CERTS: Node programs. They add these certificates to their default certificates.
 * - SSL_CERT_FILE: programs that use OpenSSL, and Go on Linux. They use only this file, so it has all certificates.
 */
export function certificateEnv(extraBundle: string | undefined, fullBundle: string | undefined): Record<string, string> {
    const env: Record<string, string> = {};
    if (extraBundle) {
        env.NODE_EXTRA_CA_CERTS = extraBundle;
    }
    if (fullBundle) {
        env.SSL_CERT_FILE = fullBundle;
    }
    return env;
}

/** Returns the environment of "go install". GOBIN sets the folder of the gopls binary. */
export function goInstallEnv(base: NodeJS.ProcessEnv, goBin: string, certificates: Record<string, string>): NodeJS.ProcessEnv {
    return { ...base, ...certificates, GOBIN: goBin };
}

/** Returns the last lines of a text that are not empty. */
export function lastLines(text: string, count: number): string {
    return text
        .split('\n')
        .map(line => line.trimEnd())
        .filter(Boolean)
        .slice(-count)
        .join('\n');
}

/** Adds the certificate hint to the output of a command when the output shows a certificate error. */
export function withCertificateHint(output: string): string {
    return /x509|certificate/i.test(output) ? `${output}\n${CERTIFICATE_HINT}` : output;
}

/** Returns the Go names of a platform and a CPU, or undefined when ShipWarden does not build gopls for them. */
export function goTarget(platform: string, arch: string): { GOOS: string; GOARCH: string } | undefined {
    const cpu = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'amd64' : undefined;
    return cpu && platform === 'linux' ? { GOOS: platform, GOARCH: cpu } : undefined;
}

/**
 * Tells if ShipWarden installs the native TypeScript server on an SSH host with this platform and CPU.
 * The host sends the two values, and they become a part of an npm URL. Thus this function accepts only known values.
 */
export function hasTypeScriptBuild(platform: string, arch: string): boolean {
    return platform === 'linux' && (arch === 'x64' || arch === 'arm64');
}

/** The files of one language server for an SSH host. */
export interface ServerArchive {
    /** The subfolder of the server in the folder of the target. */
    folder: string;
    /** A `.tar.gz` file with the content of the subfolder. */
    data: Buffer;
    /** The SHA-256 of `data` as hex. The host checks it after the upload. */
    sha256: string;
}

/** An SSH host that gets a language server. The host downloads nothing: the Mac prepares the files and uploads them. */
export interface ServerInstallTarget {
    /** The ID of the host in `hosts.json`. */
    id: string;
    /** The name of the host in messages. */
    name: string;
    /** The values of `process.platform` and `process.arch` on the host. */
    platform: string;
    arch: string;
    /** The folder of the language servers on the host. */
    folder: string;
    /**
     * Sends the archive to the host. The host checks the SHA-256 and replaces the old server.
     * @throws An `Error` when `ssh` fails or the host refuses the archive.
     */
    upload(archive: ServerArchive): Promise<void>;
}

/** The dependencies of the installer. The tests can replace them. */
export interface InstallerOptions {
    /** The folder that receives the servers, for example "<userData>/language-servers". */
    folder: string;
    /** Resolves when the trusted certificates of Settings › Network apply to this process. */
    ready: Promise<void>;
    /** Returns the PEM bundle of the extra certificates of Settings › Network, or undefined when there are none. */
    extraCertificateBundle(): string | undefined;
    /** Sends the install state to the UI. */
    onState(state: LspInstallState): void;
    platform?: string;
    arch?: string;
}

/**
 * Installs language servers into a folder of the app, or on an SSH host (`ServerInstallTarget`). It never installs a server without a request from the user.
 * - rust-analyzer: the binary of the latest GitHub release. The installer checks its size and SHA-256.
 * - TypeScript, only for an SSH host: the npm packages of TypeScript 7 and typescript-language-server, with the same check.
 * - basedpyright: the npm package. The installer checks its integrity value. Electron runs it, so Node is not necessary.
 * - gopls: "go install" with GOBIN in the folder. Go must be in the PATH.
 * For an SSH host, the Mac makes the same files for the system of the host, and uploads them. Go on the Mac compiles gopls
 * for the host.
 * Downloads use the trusted certificates of this process. Child processes get them in environment variables.
 */
export class ServerInstaller {
    private readonly running = new Map<string, Promise<void>>();
    private readonly platform: string;
    private readonly arch: string;

    constructor(private readonly options: InstallerOptions) {
        this.platform = options.platform ?? process.platform;
        this.arch = options.arch ?? process.arch;
    }

    /** Returns what the install of the server does, or the reason that ShipWarden cannot install it. Without a target, it is for this Mac. */
    async plan(serverId: string, target?: ServerInstallTarget): Promise<{ install?: LspInstallPlan; unavailable?: string }> {
        const { platform, arch } = target ?? { platform: this.platform, arch: this.arch };
        const paths = managedPaths(target?.folder ?? this.options.folder);
        const upload = target ? ` Then it sends the server to "${target.name}".` : '';
        switch (serverId) {
            case 'typescript':
                if (!target) break;
                if (!hasTypeScriptBuild(platform, arch)) {
                    return { unavailable: `ShipWarden cannot install TypeScript for ${platform} ${arch}.` };
                }
                return {
                    install: {
                        description: `ShipWarden downloads TypeScript 7 and ${LEGACY_TYPESCRIPT_PACKAGE} from the npm registry. A worktree with an older TypeScript uses ${LEGACY_TYPESCRIPT_PACKAGE}.${upload}`,
                        source: npmRegistryUrl(nativeTypeScriptPackage(platform, arch)),
                        folder: path.join(target.folder, SERVER_FOLDERS.typescript)
                    }
                };
            case 'rust-analyzer': {
                const rustTarget = rustAnalyzerTarget(platform, arch);
                if (!rustTarget) {
                    return { unavailable: `rust-analyzer has no release for ${platform} ${arch}.` };
                }
                return {
                    install: {
                        description: `ShipWarden downloads ${rustAnalyzerAssetName(rustTarget)} from the latest rust-analyzer release on GitHub.${upload}`,
                        source: `https://github.com/rust-lang/rust-analyzer/releases/latest/download/${rustAnalyzerAssetName(rustTarget)}`,
                        folder: path.dirname(paths.rustAnalyzer)
                    }
                };
            }
            case 'python':
                return {
                    install: {
                        description: `ShipWarden downloads the latest basedpyright package from the npm registry.${upload}`,
                        source: npmRegistryUrl('basedpyright'),
                        folder: path.dirname(paths.basedpyrightPackage)
                    }
                };
            case 'gopls':
                if (target && !goTarget(platform, arch)) {
                    return { unavailable: `ShipWarden cannot compile gopls for ${platform} ${arch}.` };
                }
                if (!(await which('go'))) {
                    if (target) {
                        return {
                            unavailable: `ShipWarden compiles gopls on this Mac, but Go is not in the PATH of this Mac. Install Go from https://go.dev/dl and restart ShipWarden, or install gopls on "${target.name}".`
                        };
                    }
                    return { unavailable: 'Go is not in the PATH. Install Go from https://go.dev/dl, then restart ShipWarden.' };
                }
                if (target) {
                    return {
                        install: {
                            description: `ShipWarden runs "go build" on this Mac. Go downloads the gopls source and compiles it for ${platform} ${arch}.${upload}`,
                            source: `go get ${GOPLS_PACKAGE}`,
                            folder: paths.goBin
                        }
                    };
                }
                return {
                    install: {
                        description: 'ShipWarden runs "go install". Go downloads the gopls source and compiles it.',
                        source: `go install ${GOPLS_PACKAGE}`,
                        folder: paths.goBin
                    }
                };
        }
        return { unavailable: 'ShipWarden cannot install this language server.' };
    }

    /**
     * Installs the server on this Mac, or on the SSH host of the target. A second request for the same server and the same
     * machine gets the install that is running.
     */
    install(serverId: string, target?: ServerInstallTarget): Promise<void> {
        const key = `${target?.id ?? ''}:${serverId}`;
        const current = this.running.get(key);
        if (current) {
            return current;
        }
        const promise = this.installNow(serverId, target).finally(() => this.running.delete(key));
        this.running.set(key, promise);
        return promise;
    }

    private async installNow(serverId: string, target?: ServerInstallTarget): Promise<void> {
        const send = (state: Omit<LspInstallState, 'serverId' | 'hostId'>) =>
            this.options.onState({ serverId, ...(target ? { hostId: target.id } : {}), ...state });
        const plan = await this.plan(serverId, target);
        if (!plan.install) {
            const error = plan.unavailable ?? 'ShipWarden cannot install this language server.';
            send({ status: 'error', error });
            throw new Error(error);
        }
        const report = (step: string, progress?: number) => send({ status: 'running', step, progress });
        await fs.mkdir(this.options.folder, { recursive: true });
        const staging = path.join(this.options.folder, `.staging-${serverId}-${randomBytes(4).toString('hex')}`);
        await fs.mkdir(staging);
        try {
            report('Waiting for the network settings');
            await this.options.ready;
            switch (serverId) {
                case 'typescript':
                    if (target) await this.installTypeScript(staging, report, target);
                    break;
                case 'rust-analyzer':
                    await this.installRustAnalyzer(staging, report, target);
                    break;
                case 'python':
                    await this.installBasedpyright(staging, report);
                    break;
                case 'gopls':
                    if (target) await this.compileGopls(staging, report, target);
                    else await this.installGopls(staging, report);
                    break;
            }
            if (target) {
                report(`Sending the server to "${target.name}"`);
                await target.upload(await packServer(staging, SERVER_FOLDERS[serverId]));
            } else {
                await this.replace(staging, path.join(this.options.folder, SERVER_FOLDERS[serverId]));
            }
            send({ status: 'done' });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            send({ status: 'error', error: message });
            throw error;
        } finally {
            await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        }
    }

    /** Moves the staging folder to the target folder. An old install in the target folder goes away. */
    private async replace(staging: string, target: string): Promise<void> {
        await fs.rm(target, { recursive: true, force: true });
        await fs.rename(staging, target);
    }

    private async installRustAnalyzer(
        staging: string,
        report: (step: string, progress?: number) => void,
        target: Pick<ServerInstallTarget, 'platform' | 'arch'> = { platform: this.platform, arch: this.arch }
    ): Promise<void> {
        const rustTarget = rustAnalyzerTarget(target.platform, target.arch)!;
        report('Reading the latest rust-analyzer release');
        const release = (await (await request(RUST_ANALYZER_RELEASE_API, 'application/vnd.github+json')).json()) as { assets?: ReleaseAsset[] };
        const asset = selectReleaseAsset(release.assets ?? [], rustAnalyzerAssetName(rustTarget));
        const gzip = path.join(staging, 'rust-analyzer.gz');
        const digest = await download(asset.url, gzip, 'sha256', asset.size, progress => report('Downloading rust-analyzer', progress));
        if (digest.toString('hex') !== asset.sha256) {
            throw new Error('The SHA-256 of the rust-analyzer download is not correct. ShipWarden did not install it.');
        }
        report('Unpacking rust-analyzer');
        const binary = path.join(staging, 'rust-analyzer');
        await pipeline(createReadStream(gzip), createGunzip(), createWriteStream(binary, { mode: 0o755 }));
        await fs.chmod(binary, 0o755);
        await fs.rm(gzip);
    }

    /** Gets the two TypeScript servers for an SSH host. The app includes them for this Mac. The paths agree with `managedPaths`. */
    private async installTypeScript(staging: string, report: (step: string, progress?: number) => void, target: ServerInstallTarget): Promise<void> {
        const native = path.join(staging, 'native');
        const legacy = path.join(staging, 'legacy');
        await fs.mkdir(native);
        await fs.mkdir(legacy);
        await this.unpackNpmPackage(nativeTypeScriptPackage(target.platform, target.arch), 'TypeScript', path.join('lib', 'tsc'), native, report);
        await fs.chmod(path.join(native, 'package', 'lib', 'tsc'), 0o755);
        await this.unpackNpmPackage(LEGACY_TYPESCRIPT_PACKAGE, LEGACY_TYPESCRIPT_PACKAGE, path.join('lib', 'cli.mjs'), legacy, report);
    }

    private async installBasedpyright(staging: string, report: (step: string, progress?: number) => void): Promise<void> {
        await this.unpackNpmPackage('basedpyright', 'basedpyright', 'langserver.index.js', staging, report);
    }

    /**
     * Downloads the latest version of an npm package, checks its integrity value, and unpacks it into `<folder>/package`.
     * @param label The name of the package in the messages.
     * @param entry The file that the package must have.
     */
    private async unpackNpmPackage(
        name: string,
        label: string,
        entry: string,
        folder: string,
        report: (step: string, progress?: number) => void
    ): Promise<void> {
        report(`Reading the latest ${label} version`);
        const metadata = (await (await request(npmRegistryUrl(name), 'application/json')).json()) as {
            version?: string;
            dist?: { tarball?: string; integrity?: string };
        };
        const tarball = metadata.dist?.tarball;
        const integrity = parseIntegrity(metadata.dist?.integrity);
        if (!tarball || !integrity) {
            throw new Error(`The npm registry sent no download URL or integrity value for ${label}.`);
        }
        const archive = path.join(folder, 'package.tgz');
        const digest = await download(tarball, archive, integrity.algorithm, undefined, progress =>
            report(`Downloading ${label} ${metadata.version ?? ''}`.trim(), progress)
        );
        if (digest.toString('base64') !== integrity.base64) {
            throw new Error(`The integrity value of the ${label} download is not correct. ShipWarden did not install it.`);
        }
        report(`Unpacking ${label}`);
        // The npm package has all its files in the "package" folder.
        await run('tar', ['-xzf', archive, '-C', folder], { cwd: folder, env: process.env, timeout: 5 * 60 * 1000 });
        await fs.rm(archive);
        if (
            !(await fs.stat(path.join(folder, 'package', entry)).then(
                stat => stat.isFile(),
                () => false
            ))
        ) {
            throw new Error(`The ${label} package has no ${path.basename(entry)} file.`);
        }
    }

    private async installGopls(staging: string, report: (step: string, progress?: number) => void): Promise<void> {
        const go = await which('go');
        if (!go) {
            throw new Error('Go is not in the PATH. Install Go from https://go.dev/dl, then restart ShipWarden.');
        }
        report('Running go install. Go compiles gopls, and that can take a few minutes');
        const env = goInstallEnv(process.env, path.join(staging, 'bin'), await this.childCertificateEnv());
        try {
            await run(go, ['install', GOPLS_PACKAGE], { cwd: staging, env, timeout: GO_INSTALL_TIMEOUT_MS });
        } catch (error) {
            throw new Error(`"go install" failed.\n${withCertificateHint(error instanceof Error ? error.message : String(error))}`);
        }
        if (
            !(await fs.stat(path.join(staging, 'bin', 'gopls')).then(
                stat => stat.isFile(),
                () => false
            ))
        ) {
            throw new Error('"go install" made no gopls file.');
        }
    }

    /**
     * Compiles gopls for an SSH host. "go install" refuses a build for a different system when GOBIN is set, and the user can
     * set GOBIN with "go env -w". So this uses "go build" in a temporary module.
     */
    private async compileGopls(staging: string, report: (step: string, progress?: number) => void, target: ServerInstallTarget): Promise<void> {
        const go = await which('go');
        if (!go) {
            throw new Error('Go is not in the PATH of this Mac. Install Go from https://go.dev/dl, then restart ShipWarden.');
        }
        report('Compiling gopls on this Mac. That can take a few minutes');
        const module = path.join(staging, '.module');
        const output = path.join(staging, 'bin', 'gopls');
        await fs.mkdir(module);
        // Without cgo, the binary needs no C compiler on the Mac and no C library of the host.
        const env = { ...process.env, ...(await this.childCertificateEnv()), ...goTarget(target.platform, target.arch), CGO_ENABLED: '0', GOWORK: 'off' };
        const options = { cwd: module, env, timeout: GO_INSTALL_TIMEOUT_MS };
        try {
            await run(go, ['mod', 'init', 'shipwarden.invalid/gopls'], options);
            await run(go, ['get', GOPLS_PACKAGE], options);
            await run(go, ['build', '-o', output, GOPLS_PACKAGE.split('@')[0]], options);
        } catch (error) {
            throw new Error(`Go cannot compile gopls.\n${withCertificateHint(error instanceof Error ? error.message : String(error))}`);
        }
        await fs.rm(module, { recursive: true });
    }

    /** Writes a bundle with all trusted certificates for SSL_CERT_FILE, and returns the environment for a child process. */
    private async childCertificateEnv(): Promise<Record<string, string>> {
        const extra = this.options.extraCertificateBundle();
        if (!extra) {
            return {};
        }
        // The default certificates of this process include the extra certificates after Settings › Network applies.
        const fullBundle = path.join(this.options.folder, 'ca-bundle.pem');
        await fs.writeFile(fullBundle, `${tls.getCACertificates('default').join('\n')}\n`, { mode: 0o600 });
        return certificateEnv(extra, fullBundle);
    }
}

/** Returns the files of a staging folder as an archive for an SSH host. */
export async function packServer(staging: string, folder: string): Promise<ServerArchive> {
    const file = path.join(staging, '.server.tgz');
    const names = (await fs.readdir(staging)).sort();
    // The extended attributes and the "._" files of macOS must not go to the host.
    const env = { ...process.env, COPYFILE_DISABLE: '1' };
    await run('tar', ['--no-xattrs', '-czf', file, '-C', staging, ...names], { cwd: staging, env, timeout: 5 * 60 * 1000 });
    const data = await fs.readFile(file);
    return { folder, data, sha256: createHash('sha256').update(data).digest('hex') };
}

/** Sends a GET request. Throws an error with a clear text when the request fails. */
async function request(url: string, accept: string): Promise<Response> {
    const host = new URL(url).host;
    let response: Response;
    try {
        response = await fetch(url, { headers: { Accept: accept, 'User-Agent': 'ShipWarden' }, redirect: 'follow' });
    } catch (error) {
        throw new Error(`ShipWarden cannot connect to ${host}: ${networkErrorDetail(error)}`);
    }
    if (!response.ok) {
        throw new Error(`${host} returned ${response.status} for ${url}.`);
    }
    return response;
}

/**
 * Downloads the URL to the file and returns the hash of the file.
 * `size` is the expected size. Without it, the progress uses the Content-Length header.
 */
async function download(url: string, file: string, algorithm: string, size: number | undefined, onProgress: (progress?: number) => void): Promise<Buffer> {
    const response = await request(url, 'application/octet-stream');
    if (!response.body) {
        throw new Error(`${new URL(url).host} sent no file.`);
    }
    const total = size ?? (Number(response.headers.get('content-length')) || undefined);
    const hash = createHash(algorithm);
    const output = createWriteStream(file);
    let received = 0;
    let reported = -1;
    try {
        const reader = response.body.getReader();
        for (;;) {
            let chunk: Awaited<ReturnType<typeof reader.read>>;
            try {
                chunk = await reader.read();
            } catch (error) {
                throw new Error(`The download from ${new URL(url).host} stopped: ${networkErrorDetail(error)}`);
            }
            if (chunk.done) {
                break;
            }
            received += chunk.value.byteLength;
            if (size !== undefined && received > size) {
                await reader.cancel().catch(() => undefined);
                throw new Error('The download is larger than the release says.');
            }
            hash.update(chunk.value);
            if (!output.write(chunk.value)) {
                await new Promise<void>(resolve => output.once('drain', () => resolve()));
            }
            const progress = total ? Math.min(received / total, 1) : undefined;
            if (progress === undefined ? reported === -1 : progress - reported >= 0.02) {
                reported = progress ?? 0;
                onProgress(progress);
            }
        }
    } finally {
        await new Promise<void>(resolve => output.end(() => resolve()));
    }
    if (size !== undefined && received !== size) {
        throw new Error(`The download is incomplete: ${received} of ${size} bytes.`);
    }
    return hash.digest();
}

/** Runs a command. Rejects with the last lines of its output when it fails. */
function run(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }): Promise<void> {
    return new Promise((resolve, reject) => {
        execFile(command, args, { ...options, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
            if (!error) {
                resolve();
                return;
            }
            const output = lastLines(`${stdout}\n${stderr}`, 15);
            const reason = error.killed ? 'The command took too long and ShipWarden stopped it.' : error.message.split('\n')[0];
            reject(new Error(output ? `${reason}\n${output}` : reason));
        });
    });
}
