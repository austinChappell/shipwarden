import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { conflictBlocks, parseConflicts } from '@shared/merge-conflict';
import { GitChangesService } from './git-changes-service';

describe('GitChangesService conflicts', () => {
    let repo: string;
    const git = new GitChangesService(async file => rmSync(file, { recursive: true, force: true }));
    const sh = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString();
    const read = (file: string) => readFileSync(join(repo, file), 'utf8');
    const commit = (files: Record<string, string | Buffer | null>, subject: string) => {
        for (const [file, text] of Object.entries(files)) {
            if (text === null) rmSync(join(repo, file));
            else writeFileSync(join(repo, file), text);
        }
        sh('add', '-A');
        sh('commit', '-q', '-m', subject);
    };
    /** Commits a start, a change on main, and a change on "feature". Then "feature" is the current branch. */
    const branches = (
        start: Record<string, string | Buffer>,
        main: Record<string, string | Buffer | null>,
        feature: Record<string, string | Buffer | null>
    ) => {
        commit(start, 'Start');
        sh('checkout', '-q', '-b', 'feature');
        commit(feature, 'Change on feature');
        sh('checkout', '-q', 'main');
        commit(main, 'Change on main');
        sh('checkout', '-q', 'feature');
    };
    const fails = (...args: string[]) => expect(() => sh(...args)).toThrow();

    beforeEach(() => {
        repo = realpathSync(mkdtempSync(join(tmpdir(), 'shipwarden-conflicts-')));
        sh('init', '-q', '-b', 'main');
        sh('config', 'user.name', 'Test');
        sh('config', 'user.email', 'test@example.com');
        sh('config', 'commit.gpgsign', 'false');
    });
    afterEach(() => rmSync(repo, { recursive: true, force: true }));

    it('gives the versions and the names of the sides of a merge, and null after the file is staged', async () => {
        branches({ 'a.txt': 'one\ntwo\n' }, { 'a.txt': 'one\nmain\n' }, { 'a.txt': 'one\nfeature\n' });
        fails('merge', 'main');
        const conflict = await git.conflictContents(repo, 'a.txt');
        expect(conflict).toMatchObject({
            base: 'one\ntwo\n',
            current: 'one\nfeature\n',
            incoming: 'one\nmain\n',
            binary: false,
            has: { current: true, incoming: true },
            labels: { current: { title: 'feature' }, incoming: { title: 'main', detail: 'Change on main' } }
        });
        expect(conflictBlocks(parseConflicts(conflict?.working ?? ''))).toMatchObject([{ current: ['feature'], incoming: ['main'] }]);
        writeFileSync(join(repo, 'a.txt'), 'one\nboth\n');
        await git.stage(repo, ['a.txt']);
        expect(await git.conflictContents(repo, 'a.txt')).toBeNull();
    });

    it('gives the merge that is in progress, and commits it without staged files', async () => {
        branches({ 'a.txt': 'one\n' }, { 'a.txt': 'main\n' }, { 'a.txt': 'feature\n' });
        expect((await git.status(repo)).merge).toBeUndefined();
        fails('merge', 'main');
        const { merge } = await git.status(repo);
        expect(merge).toEqual({ message: "Merge branch 'main' into feature" });
        await git.takeConflictSide(repo, 'a.txt', 'current');
        expect((await git.status(repo)).staged).toEqual([]);
        await git.commit(repo, merge?.message ?? '');
        expect((await git.status(repo)).merge).toBeUndefined();
        expect(sh('log', '-1', '--format=%p').trim().split(' ')).toHaveLength(2);
    });

    it('names the commit of the user as the incoming side of a rebase', async () => {
        branches({ 'a.txt': 'one\n' }, { 'a.txt': 'main\n' }, { 'a.txt': 'feature\n' });
        fails('rebase', 'main');
        expect(await git.conflictContents(repo, 'a.txt')).toMatchObject({
            current: 'main\n',
            incoming: 'feature\n',
            labels: { current: { title: 'main' }, incoming: { title: expect.stringContaining('Your commit '), detail: 'Change on feature' } }
        });
    });

    it('names the commit of a cherry-pick', async () => {
        branches({ 'a.txt': 'one\n' }, { 'a.txt': 'main\n' }, { 'a.txt': 'feature\n' });
        fails('cherry-pick', 'main');
        expect((await git.conflictContents(repo, 'a.txt'))?.labels.incoming).toMatchObject({ detail: 'Change on main' });
    });

    it('takes a full side, also when the side deleted the file', async () => {
        branches({ 'a.txt': 'one\n', 'b.txt': 'one\n' }, { 'a.txt': null, 'b.txt': null }, { 'a.txt': 'feature\n', 'b.txt': 'feature\n' });
        fails('merge', 'main');
        expect(await git.conflictContents(repo, 'a.txt')).toMatchObject({ has: { current: true, incoming: false }, incoming: null });
        await expect(git.resetConflict(repo, 'a.txt')).rejects.toThrow('no merge conflict with two versions');
        await git.takeConflictSide(repo, 'a.txt', 'incoming');
        await git.takeConflictSide(repo, 'b.txt', 'current');
        expect(existsSync(join(repo, 'a.txt'))).toBe(false);
        expect(read('b.txt')).toBe('feature\n');
        expect((await git.status(repo)).conflicted).toEqual([]);
        await expect(git.takeConflictSide(repo, 'a.txt', 'incoming')).rejects.toThrow('has no merge conflict');
    });

    it('gives no text for a binary file and for a text that is not UTF-8', async () => {
        const latin = (text: string) => Buffer.from(text, 'latin1');
        branches(
            { 'a.bin': Buffer.from([0, 1]), 'l.txt': latin('caf\u00e9\n') },
            { 'a.bin': Buffer.from([0, 2]), 'l.txt': latin('caf\u00e9 main\n') },
            { 'a.bin': Buffer.from([0, 3]), 'l.txt': latin('caf\u00e9 feature\n') }
        );
        fails('merge', 'main');
        expect(await git.conflictContents(repo, 'a.bin')).toMatchObject({ binary: true, working: null });
        expect(await git.conflictContents(repo, 'l.txt')).toMatchObject({ binary: true, working: null });
        await git.takeConflictSide(repo, 'a.bin', 'incoming');
        expect([...readFileSync(join(repo, 'a.bin'))]).toEqual([0, 2]);
    });

    it('makes the conflicts again, and reads the name of a file as text and not as a pattern', async () => {
        branches({ '[a].txt': 'one\n', 'a.txt': 'one\n' }, { '[a].txt': 'main\n', 'a.txt': 'main\n' }, { '[a].txt': 'feature\n', 'a.txt': 'feature\n' });
        fails('merge', 'main');
        writeFileSync(join(repo, '[a].txt'), 'resolved\n');
        writeFileSync(join(repo, 'a.txt'), 'resolved\n');
        await git.resetConflict(repo, '[a].txt');
        expect(conflictBlocks(parseConflicts(read('[a].txt')))).toHaveLength(1);
        expect(read('a.txt')).toBe('resolved\n');
    });
});
