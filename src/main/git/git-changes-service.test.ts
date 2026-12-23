import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findPullRequestTemplate, GitChangesService, goneUpstreamPush } from './git-changes-service';

describe('GitChangesService', () => {
    let repo: string;
    let trashed: string[] = [];
    const git = new GitChangesService(async file => {
        trashed.push(file);
        rmSync(file, { recursive: true, force: true });
    });
    const sh = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString();

    beforeEach(() => {
        trashed = [];
        repo = realpathSync(mkdtempSync(join(tmpdir(), 'shipwarden-git-')));
        sh('init', '-q', '-b', 'main');
        sh('config', 'user.name', 'Test');
        sh('config', 'user.email', 'test@example.com');
        sh('config', 'commit.gpgsign', 'false');
    });

    afterEach(() => rmSync(repo, { recursive: true, force: true }));

    it('blames each line, with the unsaved text of an editor', async () => {
        writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n');
        sh('add', 'a.txt');
        sh('commit', '-q', '-m', 'first');
        writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n');
        sh('commit', '-q', '-am', 'second');

        const blame = await git.blame(repo, 'a.txt');
        expect(blame?.lines).toHaveLength(3);
        const [first, , third] = (blame?.lines ?? []).map(hash => blame?.commits[hash]);
        expect(first).toMatchObject({ summary: 'first', author: 'Test', authorEmail: 'test@example.com', uncommitted: false });
        expect(third?.summary).toBe('second');
        expect(first?.date).toBeGreaterThan(0);

        const edited = await git.blame(repo, 'a.txt', 'zero\none\ntwo\nthree\n');
        expect(edited?.lines).toHaveLength(4);
        expect(edited?.commits[edited.lines[0]].uncommitted).toBe(true);
        expect(edited?.commits[edited.lines[1]].summary).toBe('first');

        writeFileSync(join(repo, 'new.txt'), 'x\n');
        expect(await git.blame(repo, 'new.txt')).toBeNull();
    });

    it('returns no blame for a large untracked file, when git stops before it reads all the text', async () => {
        const text = 'a line of text\n'.repeat(40_000);
        writeFileSync(join(repo, 'a.txt'), 'one\n');
        sh('add', 'a.txt');
        sh('commit', '-q', '-m', 'first');
        writeFileSync(join(repo, 'large.txt'), text);
        // Without an error listener on stdin, Vitest reports an uncaught "write EPIPE" error.
        expect(await git.blame(repo, 'large.txt', text)).toBeNull();
    });

    it('reads the history of a file across a rename, and the change of each commit', async () => {
        writeFileSync(join(repo, 'old.txt'), 'one\n');
        sh('add', 'old.txt');
        sh('commit', '-q', '-m', 'add');
        writeFileSync(join(repo, 'other.txt'), 'x\n');
        sh('add', 'other.txt');
        sh('commit', '-q', '-m', 'other\n\nwith a body');
        sh('mv', 'old.txt', 'new.txt');
        sh('commit', '-q', '-m', 'rename');
        writeFileSync(join(repo, 'new.txt'), 'one\ntwo\n');
        sh('commit', '-q', '-am', 'edit');

        const history = await git.fileHistory(repo, 'new.txt', 10);
        expect(history.more).toBe(false);
        expect(history.commits.map(commit => [commit.subject, commit.status, commit.path, commit.oldPath])).toEqual([
            ['edit', 'M', 'new.txt', undefined],
            ['rename', 'R', 'new.txt', 'old.txt'],
            ['add', 'A', 'old.txt', undefined]
        ]);
        expect(history.commits[0].parents).toHaveLength(1);
        expect(history.commits[2].parents).toEqual([]);
        expect((await git.fileHistory(repo, 'new.txt', 1)).more).toBe(true);

        const [edit, rename, add] = history.commits;
        expect(await git.commitFileContents(repo, edit.hash, edit.path)).toEqual({ original: 'one\n', modified: 'one\ntwo\n', binary: false });
        expect(await git.commitFileContents(repo, rename.hash, rename.path, rename.oldPath)).toEqual({ original: 'one\n', modified: 'one\n', binary: false });
        expect(await git.commitFileContents(repo, add.hash, add.path)).toEqual({ original: '', modified: 'one\n', binary: false });
        await expect(git.commitFileContents(repo, 'HEAD; rm', 'new.txt')).rejects.toThrow('commit hash');
    });

    it('reads the history for the graph, with refs, and without remote branches on request', async () => {
        expect(await git.log(repo, 'all', 10)).toEqual({ commits: [], more: false });
        sh('commit', '-q', '--allow-empty', '-m', 'one');
        sh('commit', '-q', '--allow-empty', '-m', 'two');
        sh('branch', 'side', 'HEAD~1');
        sh('checkout', '-q', 'side');
        sh('commit', '-q', '--allow-empty', '-m', 'side work');
        sh('checkout', '-q', 'main');
        sh('tag', 'v1');

        const all = await git.log(repo, 'all', 10);
        expect(all.more).toBe(false);
        expect(all.commits.map(commit => commit.subject).sort()).toEqual(['one', 'side work', 'two']);
        const two = all.commits.find(commit => commit.subject === 'two');
        expect(two?.refs).toEqual([
            { name: 'main', kind: 'local', current: true },
            { name: 'v1', kind: 'tag' }
        ]);
        expect(two?.parents).toHaveLength(1);

        // A remote branch with a commit that no local branch has.
        sh('update-ref', 'refs/remotes/origin/far', sh('commit-tree', '-m', 'remote only', '-p', 'HEAD', 'HEAD^{tree}').trim());
        expect((await git.log(repo, 'all', 10)).commits.map(commit => commit.subject)).toContain('remote only');
        expect((await git.log(repo, 'local', 10)).commits.map(commit => commit.subject)).not.toContain('remote only');
        expect(await git.log(repo, 'all', 1)).toMatchObject({ more: true });
    });

    it('stages and unstages before the first commit, and makes the first commit', async () => {
        writeFileSync(join(repo, 'a.txt'), 'one\n');
        let status = await git.status(repo);
        expect(status.unborn).toBe(true);
        expect(status.unstaged).toEqual([{ path: 'a.txt', kind: 'untracked' }]);

        await git.stage(repo, ['a.txt']);
        expect((await git.status(repo)).staged).toEqual([{ path: 'a.txt', kind: 'added' }]);
        await git.unstage(repo, ['a.txt']);
        expect((await git.status(repo)).staged).toEqual([]);

        await git.stage(repo, ['a.txt']);
        const result = await git.commit(repo, 'First commit\n\nWith a body.');
        expect(result.summary).toBe('First commit');
        status = await git.status(repo);
        expect(status).toMatchObject({ branch: 'main', unborn: false, staged: [], unstaged: [] });
        expect(await git.lastMessage(repo)).toBe('First commit\n\nWith a body.');
    });

    it('gives the two versions of each side of a change, and stages a deleted file', async () => {
        writeFileSync(join(repo, 'a.txt'), 'one\n');
        writeFileSync(join(repo, 'b.txt'), 'bee\n');
        await git.stage(repo, ['a.txt', 'b.txt']);
        await git.commit(repo, 'Start');

        writeFileSync(join(repo, 'a.txt'), 'two\n');
        await git.stage(repo, ['a.txt']);
        writeFileSync(join(repo, 'a.txt'), 'three\n');
        expect(await git.contents(repo, 'a.txt', 'staged')).toEqual({ original: 'one\n', modified: 'two\n', binary: false });
        expect(await git.contents(repo, 'a.txt', 'unstaged')).toEqual({ original: 'two\n', modified: 'three\n', binary: false });

        unlinkSync(join(repo, 'b.txt'));
        expect((await git.status(repo)).unstaged).toContainEqual({ path: 'b.txt', kind: 'deleted' });
        expect(await git.contents(repo, 'b.txt', 'unstaged')).toEqual({ original: 'bee\n', modified: '', binary: false });
        await git.stage(repo, ['b.txt']);
        expect((await git.status(repo)).staged).toContainEqual({ path: 'b.txt', kind: 'deleted' });

        await git.commit(repo, 'Change a, remove b', false);
        await git.commit(repo, 'Change a, remove b (amended)', true);
        expect(sh('log', '--format=%s').trim().split('\n')).toEqual(['Change a, remove b (amended)', 'Start']);
    });

    it('refuses paths that leave the worktree and an empty message', async () => {
        await expect(git.stage(repo, ['../outside'])).rejects.toThrow(/not a path/);
        await expect(git.contents(repo, '/etc/hosts', 'unstaged')).rejects.toThrow(/not a path/);
        await expect(git.commit(repo, '   ')).rejects.toThrow(/Type a commit message/);
    });

    it('discards changes: untracked files and a copy of each changed file go to the Trash', async () => {
        writeFileSync(join(repo, 'a.txt'), 'one\n');
        await git.stage(repo, ['a.txt']);
        await git.commit(repo, 'Start');
        writeFileSync(join(repo, 'a.txt'), 'changed\n');
        writeFileSync(join(repo, 'new.txt'), 'new\n');

        await git.discard(repo, ['a.txt', 'new.txt']);
        expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\n');
        expect(existsSync(join(repo, 'new.txt'))).toBe(false);
        expect(trashed.map(file => basename(file))).toEqual(['new.txt', expect.stringMatching(/^a \(discarded .*\)\.txt$/)]);
        expect((await git.status(repo)).unstaged).toEqual([]);
    });

    it('pulls with a fast-forward only, and explains a refused pull', async () => {
        const remote = realpathSync(mkdtempSync(join(tmpdir(), 'shipwarden-remote-')));
        const other = realpathSync(mkdtempSync(join(tmpdir(), 'shipwarden-other-')));
        try {
            execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
            writeFileSync(join(repo, 'a.txt'), 'one\n');
            await git.stage(repo, ['a.txt']);
            await git.commit(repo, 'Start');
            sh('remote', 'add', 'origin', remote);
            await git.push(repo);
            expect((await git.status(repo)).upstream).toBe('origin/main');

            // Another clone pushes a commit.
            execFileSync('git', ['clone', '-q', remote, other]);
            const inOther = (...args: string[]) =>
                execFileSync('git', ['-c', 'user.name=O', '-c', 'user.email=o@example.com', ...args], { cwd: other, stdio: 'pipe' });
            writeFileSync(join(other, 'b.txt'), 'bee\n');
            inOther('add', 'b.txt');
            inOther('commit', '-q', '-m', 'Add b');
            inOther('push', '-q');

            // A background fetch finds the new commit. A second fetch within the time does nothing.
            const first = await git.fetch(repo, 60_000);
            expect(first.error).toBeUndefined();
            expect((await git.status(repo)).behind).toBe(1);
            expect((await git.fetch(repo, 60_000)).at).toBe(first.at);

            await git.pull(repo);
            expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('bee\n');

            // Both sides get a new commit: a fast-forward is not possible.
            writeFileSync(join(other, 'c.txt'), 'c\n');
            inOther('add', 'c.txt');
            inOther('commit', '-q', '-m', 'Add c');
            inOther('push', '-q');
            writeFileSync(join(repo, 'd.txt'), 'd\n');
            await git.stage(repo, ['d.txt']);
            await git.commit(repo, 'Add d');
            await expect(git.pull(repo)).rejects.toThrow(/both have new commits/);
        } finally {
            rmSync(remote, { recursive: true, force: true });
            rmSync(other, { recursive: true, force: true });
        }
    });

    it('pushes a branch again after the remote branch was deleted', async () => {
        const remote = realpathSync(mkdtempSync(join(tmpdir(), 'shipwarden-remote-')));
        try {
            execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
            writeFileSync(join(repo, 'a.txt'), 'one\n');
            await git.stage(repo, ['a.txt']);
            await git.commit(repo, 'Start');
            sh('remote', 'add', 'origin', remote);
            sh('checkout', '-q', '-b', 'feature/x');
            await git.push(repo);
            sh('push', '-q', 'origin', '--delete', 'feature/x');
            sh('fetch', '-q', '--prune');
            expect(await git.status(repo)).toMatchObject({ upstream: 'origin/feature/x', upstreamGone: true });

            await git.push(repo);
            const status = await git.status(repo);
            expect(status).toMatchObject({ upstream: 'origin/feature/x', ahead: 0, behind: 0 });
            expect(status.upstreamGone).toBeUndefined();
        } finally {
            rmSync(remote, { recursive: true, force: true });
        }
    });

    it('pushes to the remote and the branch name of a gone upstream branch', () => {
        expect(goneUpstreamPush('origin/feature/x')).toEqual(['push', '-u', 'origin', 'HEAD:refs/heads/feature/x']);
    });

    it('collects the staged diff and the recent subjects for a commit message draft', async () => {
        await expect(git.commitDraftInput(repo, false)).rejects.toThrow('Stage changes first');
        writeFileSync(join(repo, 'a.txt'), 'one\n');
        sh('add', 'a.txt');
        // Before the first commit, there are no subjects.
        expect(await git.commitDraftInput(repo, false)).toMatchObject({ branch: 'main', recentSubjects: [] });
        sh('commit', '-q', '-m', 'feat: first');
        writeFileSync(join(repo, 'a.txt'), 'two\n');
        writeFileSync(join(repo, 'b.txt'), 'not staged\n');
        sh('add', 'a.txt');
        const input = await git.commitDraftInput(repo, false);
        expect(input.diff).toContain('+two');
        expect(input.diff).not.toContain('not staged');
        expect(input.stat).toContain('a.txt');
        expect(input.recentSubjects).toEqual(['feat: first']);
        expect(input.amendedMessage).toBeUndefined();
    });

    it('includes the changes of the last commit in an amend draft', async () => {
        writeFileSync(join(repo, 'a.txt'), 'one\n');
        sh('add', 'a.txt');
        sh('commit', '-q', '-m', 'first');
        // The amend of the first commit compares with the empty tree.
        const first = await git.commitDraftInput(repo, true);
        expect(first.diff).toContain('+one');
        expect(first.amendedMessage).toBe('first');
        writeFileSync(join(repo, 'b.txt'), 'two\n');
        sh('add', 'b.txt');
        sh('commit', '-q', '-m', 'second');
        const amend = await git.commitDraftInput(repo, true);
        expect(amend.diff).toContain('b.txt');
        expect(amend.diff).not.toContain('a.txt');
    });

    it('collects the commits, the diff and the template of the branch for a pull request draft', async () => {
        writeFileSync(join(repo, 'a.txt'), 'one\n');
        mkdirSync(join(repo, '.github'));
        writeFileSync(join(repo, '.github', 'PULL_REQUEST_TEMPLATE.md'), '## Summary\n');
        sh('add', '.');
        sh('commit', '-q', '-m', 'base');
        await expect(git.pullRequestDraftInput(repo)).rejects.toThrow('default branch');
        sh('update-ref', 'refs/remotes/origin/main', 'HEAD');
        sh('checkout', '-q', '-b', 'feature');
        await expect(git.pullRequestDraftInput(repo)).rejects.toThrow('no changes');
        writeFileSync(join(repo, 'a.txt'), 'two\n');
        sh('commit', '-q', '-am', 'Change a\n\nThe body.');
        const input = await git.pullRequestDraftInput(repo);
        expect(input).toMatchObject({
            branch: 'feature',
            base: 'origin/main',
            commits: ['Change a\n\nThe body.'],
            template: { path: '.github/PULL_REQUEST_TEMPLATE.md', text: '## Summary' }
        });
        expect(input.diff).toContain('+two');
    });

    it('returns the pull request template of the worktree, or null when it has no template', async () => {
        expect(await git.pullRequestTemplate(repo)).toBeNull();
        mkdirSync(join(repo, '.github'));
        writeFileSync(join(repo, '.github', 'pull_request_template.md'), '## Summary\n');
        expect(await git.pullRequestTemplate(repo)).toEqual({ path: '.github/pull_request_template.md', text: '## Summary' });
    });

    it('counts the changes of the branch since the base, with commits, working changes, and new files', async () => {
        writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n');
        writeFileSync(join(repo, 'old.txt'), 'same\nlines\nhere\n');
        sh('add', '.');
        sh('commit', '-q', '-m', 'base');
        // Without "origin", the diff starts at HEAD.
        writeFileSync(join(repo, 'a.txt'), 'one\n');
        expect(await git.branchDiff(repo)).toEqual({ files: [{ path: 'a.txt', added: 0, removed: 1, binary: false }] });

        sh('update-ref', 'refs/remotes/origin/main', 'HEAD');
        sh('checkout', '-q', '-b', 'feature');
        sh('commit', '-q', '-am', 'Change a');
        sh('mv', 'old.txt', 'new.txt');
        sh('commit', '-q', '-m', 'Rename');
        writeFileSync(join(repo, 'c.txt'), 'x\ny\nz');
        const base = sh('rev-parse', 'origin/main').trim();
        const diff = await git.branchDiff(repo);
        expect(diff.base).toBe(base);
        expect(diff.files).toEqual([
            { path: 'a.txt', added: 0, removed: 1, binary: false },
            { path: 'new.txt', oldPath: 'old.txt', added: 0, removed: 0, binary: false },
            { path: 'c.txt', added: 3, removed: 0, binary: false, untracked: true }
        ]);
        expect(await git.branchContents(repo, 'a.txt', base)).toEqual({ original: 'one\ntwo\n', modified: 'one\n', binary: false });
        expect(await git.branchContents(repo, 'new.txt', base, 'old.txt')).toMatchObject({ original: 'same\nlines\nhere\n' });
        await expect(git.branchContents(repo, 'a.txt', 'HEAD; rm')).rejects.toThrow('commit hash');
    });

    it('reads the changed files of the linked worktrees since the merge base, with the status', async () => {
        writeFileSync(join(repo, 'a.txt'), 'one\n');
        writeFileSync(join(repo, 'b.txt'), 'one\n');
        sh('add', '.');
        sh('commit', '-q', '-m', 'base');
        const first = `${repo}-first`;
        const second = `${repo}-second`;
        try {
            sh('worktree', 'add', '-q', '-b', 'first', first);
            sh('worktree', 'add', '-q', '-b', 'second', second);
            const inside = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();
            writeFileSync(join(first, 'a.txt'), 'first\n');
            inside(first, 'commit', '-q', '-am', 'first');
            writeFileSync(join(second, 'b.txt'), 'second\n');
            writeFileSync(join(second, 'new.txt'), 'new\n');
            // A new commit on the default branch does not count for the worktrees.
            writeFileSync(join(repo, 'b.txt'), 'main\n');
            sh('commit', '-q', '-am', 'main');
            const head = (cwd: string) => inside(cwd, 'rev-parse', 'HEAD').trim();
            const worktree = (path: string, branch: string, isMain = false) => ({
                path,
                branch,
                head: head(path),
                isMain,
                isBare: false,
                locked: false,
                prunable: false
            });
            const list = [worktree(repo, 'main', true), worktree(first, 'first'), worktree(second, 'second')];

            expect(await git.worktreeFiles(repo, list)).toEqual([
                { path: first, branch: 'first', files: ['a.txt'] },
                { path: second, branch: 'second', files: ['b.txt', 'new.txt'] }
            ]);
            // One linked worktree cannot overlap, so git does not run.
            expect(await git.worktreeFiles(repo, list.slice(0, 2))).toEqual([]);
        } finally {
            rmSync(first, { recursive: true, force: true });
            rmSync(second, { recursive: true, force: true });
        }
    });

    it('finds a pull request template in a folder of templates, and ignores case', async () => {
        expect(await findPullRequestTemplate(repo)).toBeUndefined();
        mkdirSync(join(repo, 'docs', 'PULL_REQUEST_TEMPLATE'), { recursive: true });
        writeFileSync(join(repo, 'docs', 'PULL_REQUEST_TEMPLATE', 'b.md'), 'B');
        writeFileSync(join(repo, 'docs', 'PULL_REQUEST_TEMPLATE', 'a.md'), 'A');
        expect(await findPullRequestTemplate(repo)).toEqual({ path: 'docs/PULL_REQUEST_TEMPLATE/a.md', text: 'A' });
        writeFileSync(join(repo, 'pull_request_template.md'), 'Root');
        expect(await findPullRequestTemplate(repo)).toEqual({ path: 'pull_request_template.md', text: 'Root' });
    });
});
