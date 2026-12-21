/** The GitHub repository that publishes the releases of ShipWarden. */
export const RELEASE_REPO = { owner: 'austinChappell', name: 'shipwarden' } as const;

/** The release asset that describes the update: the version and the checksum of the zip. */
export const UPDATE_MANIFEST = 'shipwarden-update.json';

/** The systems that have a runtime package for SSH hosts (`docs/ssh-hosts-design.md`, section 4). */
export const RUNTIME_PLATFORMS = ['linux-x64', 'linux-arm64'] as const;

export type RuntimePlatform = (typeof RUNTIME_PLATFORMS)[number];

/** A runtime package for SSH hosts in a release: `shipwarden-runtime-<version>-<platform>.tar.gz`. */
export interface RuntimeAsset {
    name: string;
    sha256: string;
    size: number;
    /** The build ID in the `manifest.json` of the package. */
    buildId: string;
}

export interface UpdateManifest {
    version: string;
    zip: { name: string; sha256: string; size: number };
    /** The runtime packages for SSH hosts. Releases before the SSH hosts have none. */
    runtime?: Partial<Record<RuntimePlatform, RuntimeAsset>>;
}

/** The notes of one release. */
export interface ReleaseNote {
    version: string;
    /** The release notes (Markdown). */
    notes: string;
    /** The release page on GitHub. */
    url: string;
    publishedAt: string;
}

/** A release that is newer than the running app. */
export interface UpdateInfo extends ReleaseNote {
    zip: { name: string; sha256: string; size: number; apiUrl: string; downloadUrl: string };
    /**
     * The notes of all releases after the running app, up to this release, newest first. The list includes this
     * release. It is missing when GitHub did not send the list.
     */
    releases?: ReleaseNote[];
}

export type UpdateStatus = 'idle' | 'checking' | 'none' | 'available' | 'downloading' | 'installing' | 'error';

export interface UpdateState {
    status: UpdateStatus;
    /** The version of the running app. */
    current: string;
    /** False in development: the app can check, but it cannot install. */
    canInstall: boolean;
    update?: UpdateInfo;
    /** The download progress, from 0 to 1. */
    progress?: number;
    error?: string;
    /** The time of the last check, in milliseconds. */
    checkedAt?: number;
}

/** Parses "1.2.3" or "v1.2.3". A pre-release part ("-beta.1") counts as lower than the release. */
export function parseVersion(value: string): { parts: [number, number, number]; pre: string } | undefined {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value.trim());
    if (!match) return undefined;
    return { parts: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ?? '' };
}

/** Compares two versions: a negative number when `a` is older, 0 when equal, positive when `a` is newer. Invalid versions are the oldest. */
export function compareVersions(a: string, b: string): number {
    const left = parseVersion(a);
    const right = parseVersion(b);
    if (!left || !right) return left ? 1 : right ? -1 : 0;
    for (let index = 0; index < 3; index += 1) {
        const diff = left.parts[index] - right.parts[index];
        if (diff !== 0) return diff;
    }
    if (left.pre === right.pre) return 0;
    if (!left.pre) return 1;
    if (!right.pre) return -1;
    return left.pre < right.pre ? -1 : 1;
}

/** Checks the manifest of a release. Returns undefined when it is not valid. */
export function parseManifest(value: unknown): UpdateManifest | undefined {
    const raw = value as Partial<UpdateManifest> | undefined;
    const zip = raw?.zip as Partial<UpdateManifest['zip']> | undefined;
    if (!raw || typeof raw.version !== 'string' || !parseVersion(raw.version)) return undefined;
    if (!zip || typeof zip.name !== 'string' || !/^[0-9a-f]{64}$/.test(String(zip.sha256)) || typeof zip.size !== 'number' || zip.size <= 0) return undefined;
    if (zip.name.includes('/') || !zip.name.endsWith('.zip')) return undefined;
    const manifest: UpdateManifest = { version: raw.version, zip: { name: zip.name, sha256: String(zip.sha256), size: zip.size } };
    const runtime = parseRuntimeAssets(raw.runtime, raw.version);
    if (runtime) manifest.runtime = runtime;
    return manifest;
}

/**
 * Checks the runtime packages of a manifest. A package that is not valid is left out, so a bad entry does not stop the
 * update of the app. Returns undefined when no package is valid.
 */
function parseRuntimeAssets(value: unknown, version: string): UpdateManifest['runtime'] {
    if (!value || typeof value !== 'object') return undefined;
    const runtime: NonNullable<UpdateManifest['runtime']> = {};
    for (const platform of RUNTIME_PLATFORMS) {
        const raw = (value as Record<string, Partial<RuntimeAsset> | undefined>)[platform];
        if (!raw || raw.name !== `shipwarden-runtime-${version}-${platform}.tar.gz`) continue;
        if (!/^[0-9a-f]{64}$/.test(String(raw.sha256)) || !/^[0-9a-f]{64}$/.test(String(raw.buildId))) continue;
        if (typeof raw.size !== 'number' || raw.size <= 0) continue;
        runtime[platform] = { name: raw.name, sha256: String(raw.sha256), size: raw.size, buildId: String(raw.buildId) };
    }
    return Object.keys(runtime).length > 0 ? runtime : undefined;
}

/**
 * Selects the releases after `current`, up to and including `latest`, newest first. Each version shows one time.
 * Releases with a version that is not valid are left out.
 */
export function releasesSince(releases: ReleaseNote[], current: string, latest: string): ReleaseNote[] {
    const seen = new Set<string>();
    return releases
        .filter(release => parseVersion(release.version) && compareVersions(release.version, current) > 0 && compareVersions(release.version, latest) <= 0)
        .sort((a, b) => compareVersions(b.version, a.version))
        .filter(release => !seen.has(release.version) && !!seen.add(release.version));
}

/** Removes the first heading "ShipWarden <version>" of the notes, because the dialog shows the version already. */
export function notesWithoutTitle(notes: string, version: string): string {
    const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return notes.replace(new RegExp(`^\\s*#{1,6}\\s*ShipWarden v?${escaped}\\s*(\\r?\\n|$)`), '').trim();
}

export interface ReleaseCommit {
    hash: string;
    subject: string;
}

/**
 * Makes the release notes from the commits since the last release: one line for each commit, newest first.
 * Release commits and merge commits are left out.
 */
export function releaseNotes(version: string, commits: ReleaseCommit[], previousTag?: string): string {
    const changes = commits
        .filter(commit => !/^Release v?\d/.test(commit.subject) && !/^Merge (branch|pull request)/.test(commit.subject))
        .map(commit => `- ${commit.subject} (${commit.hash.slice(0, 7)})`);
    const lines = [`## ShipWarden ${version}`, ''];
    lines.push(...(changes.length ? changes : ['- No changes in the code.']));
    if (previousTag) {
        lines.push('', `Changes since ${previousTag}.`);
    }
    return `${lines.join('\n')}\n`;
}

export type VersionBump = 'patch' | 'minor' | 'major';

/**
 * The version of the next release: the highest of the release tags and the version in package.json, with one part
 * higher. The tags are the source of truth, because the release commit is not on the main branch.
 */
export function nextVersion(tags: string[], packageVersion: string, bump: VersionBump): string {
    const candidates = [...tags, packageVersion].filter(value => parseVersion(value));
    const base = candidates.sort(compareVersions).pop() ?? '0.0.0';
    const [major, minor, patch] = parseVersion(base)!.parts;
    if (bump === 'major') return `${major + 1}.0.0`;
    if (bump === 'minor') return `${major}.${minor + 1}.0`;
    return `${major}.${minor}.${patch + 1}`;
}

/** The newest release tag that is older than `version`: the start of the release notes. */
export function previousTag(tags: string[], version: string): string | undefined {
    return tags
        .filter(tag => parseVersion(tag) && compareVersions(tag, version) < 0)
        .sort(compareVersions)
        .pop();
}
