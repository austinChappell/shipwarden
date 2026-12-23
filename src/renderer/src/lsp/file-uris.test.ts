import { URI } from 'monaco-editor/base/common/uri.js';
import { describe, expect, it } from 'vitest';
import { remoteFileUri } from '@shared/workspace-path';
import { filePathOf, isOnHostOf } from './file-uris';

const ROOT = 'sw-ssh://Box/srv/app';

describe('filePathOf', () => {
    it('gives a plain path for a local file and a workspace path for a file on a host', () => {
        expect(filePathOf(URI.file('/r/a b.ts'))).toBe('/r/a b.ts');
        expect(filePathOf(URI.parse('sw-ssh:/Box/srv/app/src/a.ts'))).toBe(`${ROOT}/src/a.ts`);
        expect(filePathOf(URI.parse('untitled:/a.ts'))).toBeUndefined();
        expect(filePathOf(URI.parse('sw-ssh:/Box'))).toBeUndefined();
    });

    it('reads the URI that the transport makes, also with special characters', () => {
        const path = "/srv/app/[id]/50% (a)+#é's.ts";
        const uri = URI.parse(remoteFileUri('Box', path));
        expect(filePathOf(uri)).toBe(`sw-ssh://Box${path}`);
        // The model and the server must use the same text for the URI.
        expect(uri.toString()).toBe(remoteFileUri('Box', path));
    });
});

describe('isOnHostOf', () => {
    it('lets a server name only the files of its own machine', () => {
        expect(isOnHostOf(ROOT, URI.parse('sw-ssh:/Box/usr/lib/a.ts'))).toBe(true);
        expect(isOnHostOf(ROOT, URI.parse('sw-ssh:/other/srv/app/a.ts'))).toBe(false);
        expect(isOnHostOf(ROOT, URI.parse('file://localhost/Users/me/a.ts'))).toBe(false);
        expect(isOnHostOf(ROOT, URI.parse('untitled:/a.ts'))).toBe(false);
        expect(isOnHostOf('/r', URI.file('/r/a.ts'))).toBe(true);
        expect(isOnHostOf('/r', URI.parse('sw-ssh:/Box/srv/app/a.ts'))).toBe(false);
    });
});
