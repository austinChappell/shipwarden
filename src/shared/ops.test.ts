import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import { checkOpInput, findOp, OPS, opOfTool, opToolName } from './ops';

const doc = (name: string) => readFileSync(`docs/${name}`, 'utf8');

describe('the operation list', () => {
    it('has unique names and tool names', () => {
        expect(new Set(OPS.map(spec => spec.name)).size).toBe(OPS.length);
        expect(new Set(OPS.map(spec => opToolName(spec.name))).size).toBe(OPS.length);
    });

    it('has a description and a full stop at the end of each text, for the help and the agents', () => {
        for (const spec of OPS) {
            expect(spec.description, spec.name).toMatch(/\.$/);
            for (const param of spec.params) expect(param.description, `${spec.name} ${param.name}`).toMatch(/[.)]"?$/);
        }
    });

    it('has no optional positional value before a required one', () => {
        for (const spec of OPS) {
            const positional = spec.params.filter(param => param.positional);
            const firstOptional = positional.findIndex(param => !param.required);
            if (firstOptional >= 0)
                expect(
                    positional.slice(firstOptional).every(param => !param.required),
                    spec.name
                ).toBe(true);
        }
    });

    // The CLI and the MCP server get each operation at once. The docs must list it too, so the users and the agents find it.
    it('has each CLI command in docs/cli.md', () => {
        const text = doc('cli.md');
        const missing = OPS.filter(spec => !text.includes(`\`${spec.name.split('.').join(' ')}`)).map(spec => spec.name);
        expect(missing, 'Add these commands to the table in docs/cli.md').toEqual([]);
    });

    it('has each MCP tool in docs/mcp-server.md', () => {
        const text = doc('mcp-server.md');
        const missing = OPS.filter(spec => spec.mcp !== false && !text.includes(`\`${opToolName(spec.name)}\``)).map(spec => opToolName(spec.name));
        expect(missing, 'Add these tools to the table of the app tools in docs/mcp-server.md').toEqual([]);
    });
});

describe('the path params', () => {
    it('marks each param that takes a folder of a worktree or a repository', () => {
        const folders = OPS.flatMap(spec =>
            spec.params
                .filter(param => /its folder|its path|a folder of a ShipWarden project/.test(param.description) && param.name !== 'host')
                .map(param => `${spec.name} ${param.name}`)
        );
        const marked = OPS.flatMap(spec => spec.params.filter(param => param.path).map(param => `${spec.name} ${param.name}`));
        expect(folders.filter(item => !marked.includes(item))).toEqual([]);
        expect(marked).toEqual(expect.arrayContaining(['factory.update addRepo', 'factory.update removeRepo', 'project.repo.add folder']));
        // The parent folder of a clone is a path on the host of "host", not a repository.
        expect(marked).not.toContain('project.repo.clone folder');
    });
});

describe('opOfTool and checkOpInput', () => {
    it('finds the operation of a tool, but not of an operation that is not a tool', () => {
        expect(opOfTool('plan_step_add')?.name).toBe('plan.step.add');
        expect(opOfTool('status')).toBeUndefined();
    });

    it('converts the texts of the CLI, and refuses unknown and wrong values', () => {
        const spec = findOp('plan.step.add')!;
        expect(checkOpInput(spec, { plan: 'p', title: 'T', position: '2', reviewed: 'true' })).toEqual({
            input: { plan: 'p', title: 'T', position: 2, reviewed: true }
        });
        expect(checkOpInput(spec, { plan: 'p' })).toEqual({ error: expect.stringContaining('needs the value "title"') });
        expect(checkOpInput(spec, { plan: 'p', title: 'T', color: 'red' })).toEqual({ error: expect.stringContaining('does not take the value "color"') });
        expect(checkOpInput(findOp('plan.create')!, { title: 'T', steps: '[{' })).toEqual({ error: 'The value of "steps" must be valid JSON.' });
        expect(checkOpInput(findOp('pr.merge')!, { method: 'fast' })).toEqual({ error: expect.stringContaining('one of: merge, squash, rebase') });
    });
});
