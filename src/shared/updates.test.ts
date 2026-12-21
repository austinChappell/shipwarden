import { describe, expect, it } from 'vitest';
import { compareVersions, nextVersion, notesWithoutTitle, parseManifest, parseVersion, previousTag, releaseNotes, releasesSince } from './updates';

describe('versions', () => {
    it('parses versions with or without "v"', () => {
        expect(parseVersion('v1.2.3')).toEqual({ parts: [1, 2, 3], pre: '' });
        expect(parseVersion('0.10.0-beta.1')).toEqual({ parts: [0, 10, 0], pre: 'beta.1' });
        expect(parseVersion('1.2')).toBeUndefined();
    });

    it('compares versions by number, and a pre-release before its release', () => {
        expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
        expect(compareVersions('v1.0.0', '1.0.0')).toBe(0);
        expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBeLessThan(0);
        expect(compareVersions('nonsense', '0.0.1')).toBeLessThan(0);
    });
});

describe('parseManifest', () => {
    const valid = { version: '0.2.0', zip: { name: 'ShipWarden-0.2.0-arm64-mac.zip', sha256: 'a'.repeat(64), size: 1000 } };

    it('accepts a valid manifest', () => {
        expect(parseManifest(valid)).toEqual(valid);
    });

    it('refuses a bad checksum, a path in the name, or a bad version', () => {
        expect(parseManifest({ ...valid, zip: { ...valid.zip, sha256: 'xyz' } })).toBeUndefined();
        expect(parseManifest({ ...valid, zip: { ...valid.zip, name: '../evil.zip' } })).toBeUndefined();
        expect(parseManifest({ ...valid, version: 'latest' })).toBeUndefined();
        expect(parseManifest(null)).toBeUndefined();
    });
});

describe('parseManifest with runtime packages', () => {
    const zip = { name: 'ShipWarden-0.2.0-arm64-mac.zip', sha256: 'a'.repeat(64), size: 1000 };
    const asset = (platform: string) => ({ name: `shipwarden-runtime-0.2.0-${platform}.tar.gz`, sha256: 'b'.repeat(64), size: 5000, buildId: 'c'.repeat(64) });

    it('keeps the valid runtime packages', () => {
        const manifest = { version: '0.2.0', zip, runtime: { 'linux-x64': asset('linux-x64'), 'linux-arm64': asset('linux-arm64') } };
        expect(parseManifest(manifest)).toEqual(manifest);
    });

    it('leaves out a bad runtime package, but keeps the update of the app', () => {
        const manifest = {
            version: '0.2.0',
            zip,
            runtime: { 'linux-x64': { ...asset('linux-x64'), name: '../x.tar.gz' }, 'linux-arm64': { ...asset('linux-arm64'), buildId: 'nope' } }
        };
        expect(parseManifest(manifest)).toEqual({ version: '0.2.0', zip });
        expect(
            parseManifest({ version: '0.2.0', zip, runtime: { 'linux-x64': { ...asset('linux-x64'), name: 'shipwarden-runtime-0.1.0-linux-x64.tar.gz' } } })
        ).toEqual({
            version: '0.2.0',
            zip
        });
    });

    it('accepts a manifest without runtime packages', () => {
        expect(parseManifest({ version: '0.2.0', zip })?.runtime).toBeUndefined();
    });
});

describe('releasesSince', () => {
    const note = (version: string) => ({ version, notes: `notes ${version}`, url: `https://example.com/${version}`, publishedAt: '2026-12-01T00:00:00Z' });

    it('keeps the releases after the current version up to the latest, newest first', () => {
        const releases = ['0.1.9', '0.1.10', '0.2.0', '0.1.8', '0.3.0', 'nightly'].map(note);
        expect(releasesSince(releases, '0.1.8', '0.2.0').map(release => release.version)).toEqual(['0.2.0', '0.1.10', '0.1.9']);
    });

    it('shows each version one time', () => {
        expect(releasesSince(['0.2.0', '0.2.0', '0.1.9'].map(note), '0.1.8', '0.2.0').map(release => release.version)).toEqual(['0.2.0', '0.1.9']);
    });
});

describe('notesWithoutTitle', () => {
    it('removes the first heading with the version', () => {
        expect(notesWithoutTitle('## ShipWarden 0.2.0\n\n- Add the updater\n', '0.2.0')).toBe('- Add the updater');
    });

    it('keeps the notes when the heading is for a different version or is not first', () => {
        expect(notesWithoutTitle('## ShipWarden 0.2.10\n- A', '0.2.1')).toBe('## ShipWarden 0.2.10\n- A');
        expect(notesWithoutTitle('- A\n## ShipWarden 0.2.0', '0.2.0')).toBe('- A\n## ShipWarden 0.2.0');
    });
});

describe('releaseNotes', () => {
    it('lists the commits without release and merge commits', () => {
        const notes = releaseNotes(
            '0.2.0',
            [
                { hash: 'abcdef1234', subject: 'Add the updater' },
                { hash: '1111111111', subject: 'Release v0.1.1' },
                { hash: '2222222222', subject: 'Merge branch main' }
            ],
            'v0.1.1'
        );
        expect(notes).toBe('## ShipWarden 0.2.0\n\n- Add the updater (abcdef1)\n\nChanges since v0.1.1.\n');
    });

    it('says so when there are no changes', () => {
        expect(releaseNotes('0.2.0', [])).toContain('- No changes in the code.');
    });
});

describe('nextVersion and previousTag', () => {
    it('bumps the highest of the tags and package.json', () => {
        expect(nextVersion(['v0.1.5', 'v0.1.6', 'v0.1.10'], '0.1.5', 'patch')).toBe('0.1.11');
        expect(nextVersion(['v0.1.5'], '0.3.0', 'patch')).toBe('0.3.1');
        expect(nextVersion([], '0.1.0', 'minor')).toBe('0.2.0');
        expect(nextVersion(['v1.2.3', 'not-a-version'], '0.0.1', 'major')).toBe('2.0.0');
    });

    it('finds the newest tag before a version', () => {
        expect(previousTag(['v0.1.5', 'v0.1.10', 'v0.1.6'], '0.1.11')).toBe('v0.1.10');
        expect(previousTag(['v0.1.5'], '0.1.5')).toBeUndefined();
        expect(previousTag([], '0.1.0')).toBeUndefined();
    });
});
