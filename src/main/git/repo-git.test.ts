import { execFileSync } from 'child_process';
import { mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkspaceHost } from '../hosts/workspace-host';
import { GitChangesService } from './git-changes-service';
import { hostGit, originForCache, repoCommandError } from './repo-git';

describe('repoCommandError', () => {
    it('accepts the commands of the code host services', () => {
        for (const args of [
            ['rev-parse', '--abbrev-ref', 'HEAD'],
            ['rev-parse', 'HEAD'],
            ['rev-parse', '--path-format=absolute', '--git-common-dir'],
            ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/feature/login'],
            ['remote'],
            ['remote', 'get-url', 'origin'],
            ['remote', 'add', 'upstream', 'git@github.com:acme/api.git'],
            ['remote', 'add', 'upstream', 'https://github.com/acme/api.git'],
            ['config', '--get-regexp', '^remote\\..*\\.gh-resolved$'],
            ['config', '--unset-all', 'remote.origin.gh-resolved'],
            ['config', 'remote.upstream.gh-resolved', 'base']
        ]) {
            expect(repoCommandError(args), args.join(' ')).toBeUndefined();
        }
    });

    it('refuses other commands and options in place of names', () => {
        for (const args of [
            ['push'],
            ['rev-parse', '--verify', '--quiet', 'refs/remotes/--output=x'],
            ['rev-parse', '--verify', '--quiet', 'refs/heads/main'],
            ['remote', 'get-url', '--push'],
            ['remote', 'get-url', 'origin', 'extra'],
            ['remote', 'add', 'evil', 'ext::sh -c touch% /tmp/x'],
            ['remote', 'add', '-f', 'https://github.com/acme/api.git'],
            ['config', 'core.sshCommand', 'base'],
            ['config', 'remote.origin.gh-resolved', 'other'],
            ['config', '--unset-all', 'remote.a b.gh-resolved'],
            ['-c', 'core.fsmonitor=x', 'status']
        ]) {
            expect(repoCommandError(args), args.join(' ')).toContain('ShipWarden does not run this git command');
        }
        expect(repoCommandError('remote')).toBeDefined();
        expect(repoCommandError([1])).toBeDefined();
    });
});

describe('hostGit', () => {
    it('runs the command on the host of the folder with the path on the host', async () => {
        const calls: unknown[] = [];
        const repoCommand = async (...args: unknown[]) => {
            calls.push(args);
            return 'main';
        };
        const host = { id: 'build-1', changes: { repoCommand } } as unknown as WorkspaceHost;
        const git = hostGit({ resolve: () => ({ host, path: '/home/me/api' }) });
        expect(await git('sw-ssh://build-1/home/me/api', ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');
        expect(calls).toEqual([['/home/me/api', ['rev-parse', '--abbrev-ref', 'HEAD']]]);
    });
});

describe('originForCache', () => {
    const fail = async () => {
        throw new Error('The host is offline.');
    };

    it('gives an empty text for a local folder', async () => {
        expect(await originForCache(fail, '/work/plain')).toBe('');
    });

    it('rejects for a folder on an SSH host, so a cache does not keep the failure', async () => {
        await expect(originForCache(fail, 'sw-ssh://build-1/home/me/api')).rejects.toThrow('offline');
    });

    it('gives an empty text for a folder on an SSH host when git answers that it has no "origin" remote', async () => {
        const missing = async () => {
            throw new Error("git remote get-url origin failed: error: No such remote 'origin'");
        };
        expect(await originForCache(missing, 'sw-ssh://build-1/home/me/api')).toBe('');
    });
});

describe('GitChangesService.repoCommand', () => {
    let folder: string;
    afterEach(() => rmSync(folder, { recursive: true, force: true }));

    it('runs a command of the allow list and refuses others before git runs', async () => {
        folder = realpathSync(mkdtempSync(join(tmpdir(), 'sw-repo-git-')));
        execFileSync('git', ['init', '-q', '-b', 'main', folder]);
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'first'], { cwd: folder });
        execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/api.git'], { cwd: folder });
        const service = new GitChangesService(async () => undefined);
        expect(await service.repoCommand(folder, ['remote', 'get-url', 'origin'])).toBe('git@github.com:acme/api.git');
        expect(await service.repoCommand(folder, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');
        await expect(service.repoCommand(folder, ['remote', 'remove', 'origin'])).rejects.toThrow('ShipWarden does not run this git command');
        expect(await service.repoCommand(folder, ['remote'])).toBe('origin');
        await expect(service.repoCommand(folder, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'])).rejects.toThrow(
            'The command "git rev-parse --verify --quiet refs/remotes/origin/main" failed'
        );
    });
});
