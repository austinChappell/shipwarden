import { gzip } from 'zlib';
import { createTar, parseRuntimeManifest, RUNTIME_MANIFEST_FILE, type RuntimeManifest, type RuntimePackage, type TarEntry } from '../host-runtime/package';
import { RUNTIME_BUILD_ID_LENGTH } from '../host-runtime/protocol';
import { shellQuote, type SshTarget } from './ssh-args';
import { runSshCommand, type SshCommandOptions } from './ssh-command';

/**
 * The install of the runtime on an SSH host (`docs/ssh-hosts-design.md`, section 4). The layout on the host:
 *
 * ```text
 * ~/.shipwarden/host/
 *   node/<node version>/bin/node     one Node binary for each Node version
 *   runtime/<build ID>/              the package without bin/node. bin/node is a link to the shared Node binary.
 *   token                            mode 0600
 * ```
 *
 * The folder name of a build is the short build ID (`RUNTIME_BUILD_ID_LENGTH` characters), as in the socket names.
 */

/** The folders of old builds stay this long after their last install. */
export const OLD_BUILD_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** A temporary folder of a failed install stays this long. */
const TEMPORARY_AGE_MS = 24 * 60 * 60 * 1000;

/** The upload of a package of about 40 MB can be slow on a VPN. */
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;

/** The prefixes of the temporary folders in `runtime/` and `node/`. */
const TEMPORARY_PREFIXES = ['.install-', '.old-'];

/** A safe folder name on the host: no `/`, no space, and no shell character. */
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

export interface InstallRuntimeOptions extends Pick<SshCommandOptions, 'binary' | 'env'> {
    /** The time in milliseconds. Only the tests change it. */
    now?: () => number;
    log?(message: string): void;
}

export interface RuntimeInstallResult {
    /** The short build ID: the folder name in `~/.shipwarden/host/runtime/`. */
    buildId: string;
    /** The home folder of the SSH user on the host. */
    home: string;
    /** The folder of the build on the host. */
    folder: string;
    /** True when the app sent the package. False when the host had the build already. */
    uploaded: boolean;
    /** True when the app sent the Node binary too. */
    uploadedNode: boolean;
    /** The folders of old builds and old Node versions that the install removed, relative to `~/.shipwarden/host`. */
    removed: string[];
}

/**
 * A runtime package that the app reads only when it must send it. The compare with the host needs only the manifest.
 * The full package has the Node binary (about 100 MB), so the app does not keep it in memory.
 */
export interface RuntimeSource {
    manifest: RuntimeManifest;
    /** Reads the full package and checks it. */
    read(): Promise<RuntimePackage>;
}

/** Returns the full package of a source, or the package itself. */
function readSource(source: RuntimePackage | RuntimeSource): Promise<RuntimePackage> {
    return 'files' in source ? Promise.resolve(source) : source.read();
}

/** Returns the short build ID of a manifest. */
export function shortBuildId(manifest: RuntimeManifest): string {
    return manifest.buildId.slice(0, RUNTIME_BUILD_ID_LENGTH);
}

/** Returns the link target of `bin/node` in a build folder. */
export function nodeLinkTarget(nodeVersion: string): string {
    return `../../../node/${nodeVersion}/bin/node`;
}

/** Runs a command on the host. Returns stdout. */
async function runOnHost(target: SshTarget, command: string, what: string, options: SshCommandOptions): Promise<string> {
    const result = await runSshCommand(target, command, options);
    if (result.error) throw new Error(result.error.message);
    if (result.code !== 0) {
        const detail = result.stderr.trim().split('\n').slice(-5).join('\n');
        throw new Error(`ShipWarden cannot ${what} on "${target.alias}" (exit code ${result.code}).${detail ? ` ${detail}` : ''}`);
    }
    return result.stdout;
}

/** The state of a build on the host, from `inspectScript`. */
export interface InstalledState {
    home: string;
    /** The manifest of the build folder, when it exists and is valid. */
    manifest?: RuntimeManifest;
    /** The SHA-256 of the files of the build folder. The key is the path in the folder. */
    sums: Map<string, string>;
    /** The SHA-256 of the shared Node binary of the Node version. */
    nodeSum?: string;
}

/**
 * Returns the script that reads the state of a build on the host. It changes nothing.
 * Output lines: `home <path>`, `manifest <JSON>`, `sum <hash>  <path>`, and `node <hash>  <path>`.
 */
export function inspectScript(manifest: RuntimeManifest): string {
    const files = Object.keys(manifest.files).map(shellQuote).join(' ');
    return [
        'root="$HOME/.shipwarden/host"',
        `dir="$root/runtime/${shortBuildId(manifest)}"`,
        `node="$root/node/${manifest.nodeVersion}/bin/node"`,
        'printf "home %s\\n" "$HOME"',
        `if [ -f "$dir/${RUNTIME_MANIFEST_FILE}" ]; then`,
        `  printf "manifest "; tr -d "\\n" < "$dir/${RUNTIME_MANIFEST_FILE}"; printf "\\n"`,
        `  (cd "$dir" && sha256sum -- ${files} 2>/dev/null) | sed "s/^/sum /"`,
        'fi',
        'if [ -f "$node" ]; then sha256sum -- "$node" | sed "s/^/node /"; fi',
        'exit 0',
        ''
    ].join('\n');
}

/** Reads the output of `inspectScript`. */
export function parseInspectOutput(output: string): InstalledState {
    const state: InstalledState = { home: '', sums: new Map() };
    for (const line of output.split('\n')) {
        const space = line.indexOf(' ');
        const kind = line.slice(0, space);
        const rest = line.slice(space + 1);
        if (kind === 'home') {
            state.home = rest;
        } else if (kind === 'manifest') {
            try {
                state.manifest = parseRuntimeManifest(JSON.parse(rest));
            } catch {
                state.manifest = undefined;
            }
        } else if (kind === 'sum' || kind === 'node') {
            const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(rest);
            if (!match) continue;
            if (kind === 'sum') state.sums.set(match[2], match[1]);
            else state.nodeSum = match[1];
        }
    }
    if (!state.home.startsWith('/')) throw new Error('ShipWarden cannot read the home folder on the host.');
    return state;
}

/** Returns true when the build folder on the host has the manifest of the package and each file has its SHA-256. */
export function isInstalled(state: InstalledState, manifest: RuntimeManifest): boolean {
    const installed = state.manifest;
    if (!installed || installed.buildId !== manifest.buildId) return false;
    const expected = Object.entries(manifest.files);
    if (Object.keys(installed.files).length !== expected.length) return false;
    return expected.every(([path, hash]) => installed.files[path] === hash && state.sums.get(path) === hash);
}

/**
 * Returns the archive that the app sends: the files of the package without the top folder, and `bin/node` only when
 * the host does not have the Node binary of the Node version. The compression runs in the thread pool of Node, so it
 * does not stop the main process.
 */
export async function uploadArchive(pkg: RuntimePackage, withNode: boolean, mtime: number): Promise<Buffer> {
    const files = new Map(pkg.files);
    if (!withNode) files.delete('bin/node');
    files.set(RUNTIME_MANIFEST_FILE, { data: Buffer.from(pkg.manifestText), mode: 0o644 });
    const folders = new Set<string>();
    for (const path of files.keys()) {
        const parts = path.split('/');
        for (let index = 1; index < parts.length; index += 1) folders.add(parts.slice(0, index).join('/'));
    }
    const entries: TarEntry[] = [
        ...[...folders].map(path => ({ path, mode: 0o755 })),
        ...[...files].map(([path, file]) => ({ path, data: file.data, mode: file.mode }))
    ];
    entries.sort((a, b) => (a.path < b.path ? -1 : 1));
    const tar = createTar(entries, mtime);
    return new Promise((resolve, reject) => gzip(tar, (error, result) => (error ? reject(error) : resolve(result))));
}

/**
 * The command that receives the archive on stdin. It unpacks it into a new temporary folder and prints the path.
 * The login shell of the user can be any shell, so the command runs the script with `sh -c`.
 */
export function uploadCommand(): string {
    const script = [
        'set -e',
        'root="$HOME/.shipwarden/host"',
        'mkdir -p "$root/runtime" "$root/node"',
        'tmp=$(mktemp -d "$root/runtime/.install-XXXXXX")',
        'chmod 755 "$tmp"',
        'if ! tar -xzf - -C "$tmp"; then rm -rf "$tmp"; exit 1; fi',
        'printf "%s\\n" "$tmp"'
    ].join('\n');
    return `sh -c ${shellQuote(script)}`;
}

/**
 * Returns the script that completes an install from the temporary folder:
 * 1. When the archive had `bin/node`, it checks its SHA-256 and moves it to `node/<version>/bin/node`.
 * 2. It links `bin/node` of the build to the shared Node binary.
 * 3. It checks each file with `sha256sum`.
 * 4. It renames the temporary folder to `runtime/<build ID>`. The rename makes the install atomic.
 * On an error, it removes the temporary folder.
 */
export function finishScript(temporary: string, manifest: RuntimeManifest): string {
    const sums = Object.entries(manifest.files)
        .map(([path, hash]) => `${hash}  ${path}`)
        .join('\n');
    return [
        'set -e',
        'root="$HOME/.shipwarden/host"',
        `tmp=${shellQuote(temporary)}`,
        `dir="$root/runtime/${shortBuildId(manifest)}"`,
        `nodedir="$root/node/${manifest.nodeVersion}"`,
        'case "$tmp" in "$root/runtime/.install-"*) ;; *) echo "The temporary folder $tmp is not in $root/runtime." >&2; exit 2 ;; esac',
        'fail() { rm -rf "$tmp"; echo "$1" >&2; exit 3; }',
        'if [ -f "$tmp/bin/node" ] && [ ! -L "$tmp/bin/node" ]; then',
        `  printf "%s  %s\\n" ${manifest.files['bin/node']} "$tmp/bin/node" | sha256sum -c - > /dev/null 2>&1 || fail "The SHA-256 of bin/node on the host is not correct after the upload."`,
        '  ntmp=$(mktemp -d "$root/node/.install-XXXXXX")',
        '  chmod 755 "$ntmp"',
        '  mkdir "$ntmp/bin"',
        '  mv "$tmp/bin/node" "$ntmp/bin/node"',
        '  if [ -e "$nodedir" ]; then old=$(mktemp -d "$root/node/.old-XXXXXX"); mv "$nodedir" "$old/"; rm -rf "$old"; fi',
        '  mv "$ntmp" "$nodedir"',
        'fi',
        'rm -f "$tmp/bin/node"',
        `ln -s ${shellQuote(nodeLinkTarget(manifest.nodeVersion))} "$tmp/bin/node"`,
        'if ! out=$(cd "$tmp" && sha256sum -c - 2>&1 <<"SUMS"',
        sums,
        'SUMS',
        '); then',
        '  printf "%s\\n" "$out" | grep -v ": OK$" >&2 || true',
        '  fail "The SHA-256 of a runtime file on the host is not correct after the upload."',
        'fi',
        'if [ -e "$dir" ]; then old=$(mktemp -d "$root/runtime/.old-XXXXXX"); mv "$dir" "$old/"; rm -rf "$old"; fi',
        'mv "$tmp" "$dir"',
        ''
    ].join('\n');
}

/**
 * Returns the script that runs after each install. It marks the build as used (the time of its folder), makes the
 * token file when it is missing, and lists the builds and the Node versions for the cleanup.
 * Output lines: `now <seconds>`, `runtime <name> <mtime> <running 0|1> <link of bin/node>`, and
 * `node <name> <mtime> <running 0|1>`.
 */
export function settleScript(manifest: RuntimeManifest): string {
    return [
        'root="$HOME/.shipwarden/host"',
        `touch "$root/runtime/${shortBuildId(manifest)}"`,
        'umask 077',
        'if [ ! -s "$root/token" ]; then',
        '  od -An -N32 -tx1 /dev/urandom | tr -d " \\n" > "$root/.token.tmp"',
        '  mv "$root/.token.tmp" "$root/token"',
        'fi',
        'chmod 600 "$root/token"',
        'mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1"; }',
        // The pattern has "\." for the dot, so it does not match the command line of grep itself.
        'running() { if grep -aqs -e "$1" /proc/[0-9]*/cmdline 2>/dev/null; then echo 1; else echo 0; fi; }',
        'printf "now %s\\n" "$(date +%s)"',
        'for d in "$root"/runtime/* "$root"/runtime/.install-* "$root"/runtime/.old-*; do',
        '  [ -d "$d" ] || continue',
        '  n=${d##*/}',
        '  printf "runtime %s %s %s %s\\n" "$n" "$(mtime "$d")" "$(running "/\\.shipwarden/host/runtime/$n/")" "$(readlink "$d/bin/node" 2>/dev/null)"',
        'done',
        'for d in "$root"/node/* "$root"/node/.install-* "$root"/node/.old-*; do',
        '  [ -d "$d" ] || continue',
        '  n=${d##*/}',
        '  printf "node %s %s %s\\n" "$n" "$(mtime "$d")" "$(running "/\\.shipwarden/host/node/$n/bin/node")"',
        'done',
        'exit 0',
        ''
    ].join('\n');
}

/** One folder of `runtime/` or `node/` on the host. */
export interface HostFolder {
    name: string;
    /** The modification time in milliseconds. */
    mtime: number;
    /** True when a process of the host uses the folder. */
    running: boolean;
    /** For a build: the link target of `bin/node`. */
    nodeLink?: string;
}

export interface HostListing {
    /** The time of the host in milliseconds. */
    now: number;
    runtimes: HostFolder[];
    nodes: HostFolder[];
}

/** Reads the output of `settleScript`. It ignores the lines that it cannot read. */
export function parseListing(output: string): HostListing {
    const listing: HostListing = { now: 0, runtimes: [], nodes: [] };
    for (const line of output.split('\n')) {
        const parts = line.split(' ');
        if (parts[0] === 'now') {
            listing.now = Number(parts[1]) * 1000;
            continue;
        }
        const [kind, name, mtime, running, nodeLink] = parts;
        if ((kind !== 'runtime' && kind !== 'node') || !name || !SAFE_NAME.test(name) || name === '.' || name === '..') continue;
        const seconds = Number(mtime);
        if (!Number.isFinite(seconds)) continue;
        const folder: HostFolder = { name, mtime: seconds * 1000, running: running === '1', ...(nodeLink ? { nodeLink } : {}) };
        (kind === 'runtime' ? listing.runtimes : listing.nodes).push(folder);
    }
    return listing;
}

function isTemporary(name: string): boolean {
    return TEMPORARY_PREFIXES.some(prefix => name.startsWith(prefix));
}

/**
 * Selects the folders to remove:
 * - A build that is not `keep`, when no process uses it and its folder is older than `maxAgeMs`.
 * - A Node version that no remaining build links to and no process uses.
 * - A temporary folder of a failed install, when it is older than one day.
 * Returns the paths relative to `~/.shipwarden/host`.
 */
export function planCleanup(listing: HostListing, keep: string, maxAgeMs = OLD_BUILD_AGE_MS): string[] {
    const age = (folder: HostFolder) => listing.now - folder.mtime;
    const removeRuntime = (folder: HostFolder) =>
        folder.name !== keep && !folder.running && age(folder) >= (isTemporary(folder.name) ? TEMPORARY_AGE_MS : maxAgeMs);
    const runtimes = listing.runtimes.filter(removeRuntime);
    const used = new Set(
        listing.runtimes
            .filter(folder => !runtimes.includes(folder))
            .map(folder => /^\.\.\/\.\.\/\.\.\/node\/([^/]+)\/bin\/node$/.exec(folder.nodeLink ?? '')?.[1])
            .filter((name): name is string => !!name)
    );
    const nodes = listing.nodes.filter(folder => !folder.running && !used.has(folder.name) && age(folder) >= TEMPORARY_AGE_MS);
    return [...runtimes.map(folder => `runtime/${folder.name}`), ...nodes.map(folder => `node/${folder.name}`)];
}

/** Returns the script that removes the folders of `planCleanup` and the logs of the removed builds. */
export function removeScript(paths: readonly string[]): string {
    const logs = paths
        .filter(path => path.startsWith('runtime/') && !isTemporary(path.slice('runtime/'.length)))
        .map(path => `logs/runtime-${path.slice('runtime/'.length)}.log`);
    return ['cd "$HOME/.shipwarden/host" || exit 0', `rm -rf -- ${[...paths, ...logs].map(shellQuote).join(' ')}`, ''].join('\n');
}

/**
 * Installs the runtime of a package on a host, and removes old builds. The install is idempotent:
 * 1. The app reads the manifest and the SHA-256 of each file of the build folder. When all match, it sends nothing.
 * 2. Else it sends the package with `tar -xzf -` through the ControlMaster. It sends `bin/node` only when the host does
 *    not have the Node binary of the Node version. The host checks each file with `sha256sum`, and renames the
 *    temporary folder to the build folder.
 * 3. It makes the token file when it is missing, and removes the folders of old builds that no daemon uses and that
 *    are older than 14 days.
 * @throws An `Error` when `ssh` fails or the host refuses a file.
 */
export async function installRuntime(
    target: SshTarget,
    pkg: RuntimePackage | RuntimeSource,
    options: InstallRuntimeOptions = {}
): Promise<RuntimeInstallResult> {
    const { manifest } = pkg;
    const now = options.now ?? Date.now;
    const log = options.log ?? (() => undefined);
    const ssh: SshCommandOptions = { ...(options.binary ? { binary: options.binary } : {}), ...(options.env ? { env: options.env } : {}) };
    const buildId = shortBuildId(manifest);

    const state = parseInspectOutput(await runOnHost(target, 'sh -s', 'read the runtime', { ...ssh, input: inspectScript(manifest) }));
    let uploaded = false;
    let uploadedNode = false;
    if (!isInstalled(state, manifest)) {
        uploadedNode = state.nodeSum !== manifest.files['bin/node'];
        log(`Sending the runtime ${buildId} to "${target.alias}"${uploadedNode ? ` with Node ${manifest.nodeVersion}` : ''}.`);
        // The app reads the full package only here, when the host does not have the build.
        const archive = await uploadArchive(await readSource(pkg), uploadedNode, Math.floor(now() / 1000));
        const output = await runOnHost(target, uploadCommand(), 'unpack the runtime', { ...ssh, input: archive, timeoutMs: UPLOAD_TIMEOUT_MS });
        const temporary = output.trim().split('\n').at(-1) ?? '';
        if (!temporary.startsWith('/')) throw new Error(`ShipWarden cannot read the temporary folder on "${target.alias}".`);
        await runOnHost(target, 'sh -s', 'check the runtime', { ...ssh, input: finishScript(temporary, manifest), timeoutMs: 120_000 });
        uploaded = true;
    }

    const listing = parseListing(await runOnHost(target, 'sh -s', 'list the runtime builds', { ...ssh, input: settleScript(manifest) }));
    const removed = planCleanup(listing, buildId);
    if (removed.length > 0) {
        log(`Removing old runtime folders on "${target.alias}": ${removed.join(', ')}.`);
        await runOnHost(target, 'sh -s', 'remove the old runtime builds', { ...ssh, input: removeScript(removed) });
    }
    return { buildId, home: state.home, folder: `${state.home}/.shipwarden/host/runtime/${buildId}`, uploaded, uploadedNode, removed };
}
