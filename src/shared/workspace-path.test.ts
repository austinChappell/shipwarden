import { describe, expect, it } from 'vitest';
import {
    isHostId,
    isRemoteWorkspacePath,
    isWorkspacePathKey,
    LOCAL_HOST,
    onSameHost,
    parseWorkspacePath,
    pathOnHost,
    remoteHostOf,
    workspacePath
} from './workspace-path';

describe('parseWorkspacePath', () => {
    it('keeps a local path as it is', () => {
        expect(parseWorkspacePath('/Users/me/dev/app')).toEqual({ host: LOCAL_HOST, path: '/Users/me/dev/app' });
        expect(parseWorkspacePath('/Users/me/my repo')).toEqual({ host: LOCAL_HOST, path: '/Users/me/my repo' });
        expect(parseWorkspacePath('')).toEqual({ host: LOCAL_HOST, path: '' });
    });

    it('reads the host ID and the path of a sw-ssh URI', () => {
        expect(parseWorkspacePath('sw-ssh://h1/home/me/app')).toEqual({ host: 'h1', path: '/home/me/app' });
        expect(parseWorkspacePath('sw-ssh://build_box-2/')).toEqual({ host: 'build_box-2', path: '/' });
    });

    it('does not decode the path', () => {
        expect(parseWorkspacePath('sw-ssh://h1/home/me/my%20repo')).toEqual({ host: 'h1', path: '/home/me/my%20repo' });
        expect(parseWorkspacePath('sw-ssh://h1/home/me/my repo')).toEqual({ host: 'h1', path: '/home/me/my repo' });
    });

    it('rejects a URI with no path', () => {
        expect(() => parseWorkspacePath('sw-ssh://h1')).toThrow(/no path on the host/);
    });

    it('rejects a URI with an incorrect host ID', () => {
        expect(() => parseWorkspacePath('sw-ssh:///home/me')).toThrow(/incorrect host ID/);
        expect(() => parseWorkspacePath('sw-ssh://me@box/home')).toThrow(/incorrect host ID/);
        expect(() => parseWorkspacePath('sw-ssh://local/home')).toThrow(/incorrect host ID/);
    });

    it('treats other schemes as local paths', () => {
        expect(parseWorkspacePath('ssh://h1/home')).toEqual({ host: LOCAL_HOST, path: 'ssh://h1/home' });
    });
});

describe('workspacePath', () => {
    it('gives a local path as it is', () => {
        expect(workspacePath({ host: LOCAL_HOST, path: '/Users/me/app' })).toBe('/Users/me/app');
    });

    it('makes a sw-ssh URI that parses back to the same value', () => {
        const value = { host: 'h1', path: '/home/me/app' };
        expect(workspacePath(value)).toBe('sw-ssh://h1/home/me/app');
        expect(parseWorkspacePath(workspacePath(value))).toEqual(value);
    });

    it('rejects a relative path and an incorrect host ID', () => {
        expect(() => workspacePath({ host: 'h1', path: 'home/me' })).toThrow(/not absolute/);
        expect(() => workspacePath({ host: 'a/b', path: '/home' })).toThrow(/not valid/);
    });
});

describe('isRemoteWorkspacePath and isHostId', () => {
    it('finds the paths on an SSH host', () => {
        expect(isRemoteWorkspacePath('sw-ssh://h1/home')).toBe(true);
        expect(isRemoteWorkspacePath('/home/sw-ssh://h1')).toBe(false);
    });

    it('accepts only letters, digits, "-", and "_"', () => {
        expect(isHostId('h1_a-B')).toBe(true);
        expect(isHostId('')).toBe(false);
        expect(isHostId('a.b')).toBe(false);
        expect(isHostId(LOCAL_HOST)).toBe(false);
    });
});

describe('isWorkspacePathKey, remoteHostOf, and pathOnHost', () => {
    it('accepts an absolute local path and a valid sw-ssh:// URI', () => {
        expect(isWorkspacePathKey('/Users/me/app')).toBe(true);
        expect(isWorkspacePathKey('sw-ssh://build-1/home/me/api')).toBe(true);
        expect(isWorkspacePathKey('app')).toBe(false);
        expect(isWorkspacePathKey('sw-ssh://build-1')).toBe(false);
        expect(isWorkspacePathKey('sw-ssh://local/home')).toBe(false);
    });

    it('gives the host and the path on the host', () => {
        expect(remoteHostOf('sw-ssh://build-1/home/me/api')).toBe('build-1');
        expect(remoteHostOf('/Users/me/app')).toBeUndefined();
        expect(remoteHostOf('sw-ssh://bad host/x')).toBeUndefined();
        expect(pathOnHost('sw-ssh://build-1/home/me/api')).toBe('/home/me/api');
        expect(pathOnHost('/Users/me/app')).toBe('/Users/me/app');
    });

    it('compares the hosts of two paths', () => {
        expect(onSameHost('/a', '/b')).toBe(true);
        expect(onSameHost('sw-ssh://a/x', 'sw-ssh://a/y')).toBe(true);
        expect(onSameHost('sw-ssh://a/x', 'sw-ssh://b/x')).toBe(false);
        expect(onSameHost('/x', 'sw-ssh://a/x')).toBe(false);
        expect(onSameHost('/x', 'sw-ssh://bad host/x')).toBe(false);
    });
});
