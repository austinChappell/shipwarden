import { mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RepoRef } from '@shared/github';
import { HostRepos } from './host-repos';

describe('HostRepos', () => {
    const folders: string[] = [];
    afterEach(() => {
        folders.splice(0).forEach(folder => rmSync(folder, { recursive: true, force: true }));
    });

    function setup(remotes: Record<string, RepoRef | null>, file?: string) {
        const folder = mkdtempSync(join(tmpdir(), 'shipwarden-host-repos-'));
        folders.push(folder);
        const path = file ?? join(folder, 'host-repos.json');
        const repoOf = vi.fn(async (worktree: string) => remotes[worktree] ?? null);
        const repos = new HostRepos({
            file: path,
            repoOf,
            projectRepoOf: async worktree => (worktree.startsWith('sw-ssh://h1/home/me/app') ? 'sw-ssh://h1/home/me/app' : undefined)
        });
        return { repos, repoOf, file: path };
    }

    it('passes a local worktree without a read of its remote', async () => {
        const test = setup({});
        const ask = vi.fn(async () => undefined);
        expect(await test.repos.check('/repo', ask)).toBeNull();
        expect(test.repoOf).not.toHaveBeenCalled();
        expect(ask).not.toHaveBeenCalled();
    });

    it('asks for a new repository, keeps the answer in a private file, and asks again when the remote changes', async () => {
        const first = setup({ 'sw-ssh://h1/home/me/app-wt1': { owner: 'o', name: 'r' } });
        const ask = vi.fn(async () => undefined);
        await first.repos.check('sw-ssh://h1/home/me/app-wt1', ask);
        expect(ask).toHaveBeenCalledWith(expect.stringContaining('The "origin" remote of /home/me/app on the host "h1" is o/r.'));
        expect(JSON.parse(readFileSync(first.file, 'utf8'))).toEqual({ 'sw-ssh://h1/home/me/app': { owner: 'o', name: 'r' } });
        expect(statSync(first.file).mode & 0o777).toBe(0o600);

        // A new worktree of the same repository, after a restart of the app, does not ask.
        const restart = setup(
            { 'sw-ssh://h1/home/me/app-wt2': { owner: 'O', name: 'R' }, 'sw-ssh://h1/home/me/app-wt3': { owner: 'x', name: 'secret' } },
            first.file
        );
        const again = vi.fn(async () => undefined);
        expect(await restart.repos.check('sw-ssh://h1/home/me/app-wt2', again)).toEqual({ owner: 'O', name: 'R' });
        expect(again).not.toHaveBeenCalled();

        // A changed remote asks. A denial keeps the expected repository.
        const deny = vi.fn(async () => {
            throw new Error('The user denied the request.');
        });
        await expect(restart.repos.check('sw-ssh://h1/home/me/app-wt3', deny)).rejects.toThrow('denied');
        expect(deny).toHaveBeenCalledWith(expect.stringContaining('changed from o/r to x/secret'));
        expect(JSON.parse(readFileSync(first.file, 'utf8'))['sw-ssh://h1/home/me/app']).toEqual({ owner: 'o', name: 'r' });
    });

    it('does not ask when no code host knows the remote', async () => {
        const test = setup({});
        const ask = vi.fn(async () => undefined);
        expect(await test.repos.check('sw-ssh://h1/home/me/other', ask)).toBeNull();
        expect(ask).not.toHaveBeenCalled();
    });
});
