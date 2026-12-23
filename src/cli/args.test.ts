import { describe, expect, it } from 'vitest';
import { OPS } from '@shared/ops';
import { commandHelp, helpText, parseArgs } from './args';
import { resolveArgs } from './input';

describe('parseArgs', () => {
    it('gives the help without words, and for help and --help', () => {
        expect(parseArgs([]).kind).toBe('help');
        expect(parseArgs(['help']).kind).toBe('help');
        expect(parseArgs(['--help']).kind).toBe('help');
        expect(parseArgs(['worktree', 'list', '--help']).kind).toBe('help');
        expect(parseArgs(['-v']).kind).toBe('version');
    });

    it('gives the help of a group, and of one command with all its values', () => {
        const group = parseArgs(['plan']);
        expect(group).toMatchObject({ kind: 'help' });
        expect(group.kind === 'help' && group.text).toContain('shipwarden plan step add <plan>');
        expect(group.kind === 'help' && group.text).not.toContain('shipwarden pr merge');
        const command = parseArgs(['help', 'plan', 'step', 'add']);
        expect(command.kind === 'help' && command.text).toContain('--description <text>');
        expect(parseArgs(['pr', 'merge', '--help'])).toEqual({ kind: 'help', text: commandHelp(OPS.find(spec => spec.name === 'pr.merge')!) });
    });

    it('parses a command with switches and --json', () => {
        expect(parseArgs(['worktree', 'list', '--all', '--json'])).toEqual({ kind: 'request', command: 'worktree.list', args: { all: true }, json: true });
        expect(parseArgs(['status'])).toEqual({ kind: 'request', command: 'status', args: {}, json: false });
    });

    it('parses the positional value and the value flags in any order', () => {
        expect(parseArgs(['worktree', 'create', '--repo', '/r/app', 'feature/login', '--prompt=Fix it', '--wait'])).toEqual({
            kind: 'request',
            command: 'worktree.create',
            args: { repo: '/r/app', branch: 'feature/login', prompt: 'Fix it', wait: true },
            json: false
        });
    });

    it('joins the words of the last positional value', () => {
        const parsed = parseArgs(['agent', 'send', 'Run', 'the', 'tests', '--worktree', 'main', '--timeout', '90']);
        expect(parsed).toMatchObject({ command: 'agent.send', args: { prompt: 'Run the tests', worktree: 'main', timeout: '90' } });
        expect(parseArgs(['plan', 'step', 'update', 'abc', 'Add', 'the', 'API', '--reviewed'])).toMatchObject({
            command: 'plan.step.update',
            args: { plan: 'abc', step: 'Add the API', reviewed: true }
        });
    });

    it('parses a step of a plan with kebab-case flags and a false switch', () => {
        expect(
            parseArgs([
                'plan',
                'step',
                'add',
                'Login plan',
                '--title',
                'Add the API',
                '--description',
                '-',
                '--repo',
                'api',
                '--no-pull-request',
                '--position',
                '2'
            ])
        ).toEqual({
            kind: 'request',
            command: 'plan.step.add',
            args: { plan: 'Login plan', title: 'Add the API', description: '-', repo: 'api', pullRequest: false, position: '2' },
            json: false,
            stdin: 'description'
        });
        expect(parseArgs(['plan', 'update', 'p1', '--stack=false'])).toMatchObject({ args: { plan: 'p1', stack: false } });
    });

    it('reads stdin for "-", and a file for a JSON value "@<file>"', () => {
        expect(parseArgs(['agent', 'send', '-'])).toMatchObject({ stdin: 'prompt', args: { prompt: '-' } });
        expect(parseArgs(['automation', 'save', '--automation', '@a.json'])).toMatchObject({ files: { automation: 'a.json' } });
        expect(parseArgs(['plan', 'create', '--input', '@plan.json'])).toMatchObject({ command: 'plan.create', files: { input: 'plan.json' } });
        expect(parseArgs(['task', 'comment', '@someone'])).not.toHaveProperty('files');
    });

    it('converts a kebab-case switch', () => {
        expect(parseArgs(['worktree', 'remove', 'old', '--delete-branch'])).toMatchObject({ args: { worktree: 'old', deleteBranch: true } });
    });

    it('gives an error for wrong input', () => {
        expect(parseArgs(['worktree', 'create'])).toEqual({ kind: 'error', message: expect.stringContaining('Usage') });
        expect(parseArgs(['nothing'])).toMatchObject({ kind: 'error' });
        expect(parseArgs(['plan', 'nothing'])).toMatchObject({ kind: 'error' });
        expect(parseArgs(['status', '--all'])).toMatchObject({ kind: 'error', message: expect.stringContaining('Unknown option --all') });
        expect(parseArgs(['status', 'extra'])).toMatchObject({ kind: 'error' });
        expect(parseArgs(['agent', 'wait', '--timeout', 'soon'])).toMatchObject({ kind: 'error' });
        expect(parseArgs(['agent', 'wait', '--worktree'])).toMatchObject({ kind: 'error', message: 'Give a value after --worktree.' });
        expect(parseArgs(['agent', 'send', 'hi', '--wait=yes'])).toMatchObject({ kind: 'error' });
        expect(parseArgs(['agent', 'send', '-', '--worktree', '-'])).toMatchObject({ kind: 'error', message: 'Only one value can read stdin.' });
    });

    it('parses the skill commands', () => {
        expect(parseArgs(['skill'])).toEqual({ kind: 'skill', action: 'print', json: false });
        expect(parseArgs(['skill', 'install', '--dir', '/tmp/skills'])).toEqual({ kind: 'skill', action: 'install', dir: '/tmp/skills', json: false });
        expect(parseArgs(['skill', 'remove'])).toMatchObject({ kind: 'error' });
    });

    it('lists each command in the help', () => {
        const text = helpText();
        for (const spec of OPS) expect(text).toContain(`shipwarden ${spec.name.split('.').join(' ')}`);
        expect(text).toContain('shipwarden skill');
    });
});

describe('resolveArgs', () => {
    const read = (source: number | string) => (source === 0 ? 'from stdin\n' : `{"title":"From ${String(source).split('/').pop()}"}`);

    it('reads stdin and files', () => {
        expect(resolveArgs({ prompt: '-' }, 'prompt', undefined, read)).toEqual({ prompt: 'from stdin' });
        // The text of a file does not change.
        expect(resolveArgs({ content: '-' }, 'content', undefined, () => '  a\n')).toEqual({ content: '  a\n' });
        expect(resolveArgs({ automation: '@a.json' }, undefined, { automation: 'a.json' }, read)).toEqual({ automation: '{"title":"From a.json"}' });
    });

    it('merges the input object under the flags', () => {
        expect(resolveArgs({ input: '{"title":"A","repo":"api"}', title: 'B' }, undefined, undefined, read)).toEqual({ title: 'B', repo: 'api' });
        expect(resolveArgs({ input: '@p.json' }, undefined, { input: 'p.json' }, read)).toEqual({ title: 'From p.json' });
        expect(() => resolveArgs({ input: '[1]' }, undefined, undefined, read)).toThrow('JSON object');
        expect(() => resolveArgs({ input: '{' }, undefined, undefined, read)).toThrow('not valid JSON');
    });
});
