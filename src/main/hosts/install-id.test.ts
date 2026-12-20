import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentKeyOf, readInstallId } from './install-id';

describe('readInstallId', () => {
    let folder: string | undefined;
    afterEach(() => {
        if (folder) rmSync(folder, { recursive: true, force: true });
        folder = undefined;
    });

    it('writes a random ID one time, and reads the same ID later', () => {
        folder = mkdtempSync(join(tmpdir(), 'sw-install-'));
        const file = join(folder, 'install-id');
        const id = readInstallId(file);
        expect(id).toMatch(/^[0-9a-f-]{36}$/);
        expect(readFileSync(file, 'utf8').trim()).toBe(id);
        expect(readInstallId(file)).toBe(id);
    });

    it('gives another ID to another install, and replaces a file that is not valid', () => {
        folder = mkdtempSync(join(tmpdir(), 'sw-install-'));
        const first = readInstallId(join(folder, 'a'));
        expect(readInstallId(join(folder, 'b'))).not.toBe(first);
        writeFileSync(join(folder, 'c'), 'not an id');
        expect(readInstallId(join(folder, 'c'))).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('makes the key of a host entry from the install ID and the entry ID', () => {
        expect(agentKeyOf('install-a', 'devbox')).not.toBe(agentKeyOf('install-b', 'devbox'));
        expect(agentKeyOf('install-a', 'devbox')).toBe('install-a:devbox');
    });
});
