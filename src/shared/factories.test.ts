import { describe, expect, it } from 'vitest';
import { automationMatches, manualAutomationsFor, type Automation, type AutomationEvent } from './automations';
import {
    checkFactories,
    findFactory,
    isLoose,
    leaveFactory,
    parseFactoryFile,
    removeFactory,
    requireRepos,
    scopedAutomations,
    withFactory,
    withoutRepos,
    type Factory
} from './factories';

const automation = (change: Partial<Automation>): Automation => ({
    version: 1,
    id: 'fix-ci',
    name: 'Fix CI',
    trigger: { type: 'ci.failed' },
    actions: [{ type: 'sendToAgent', prompt: 'Fix it' }],
    limits: { approval: 'auto', maxRunsPerTarget: 3, maxRunning: 2 },
    status: 'on',
    binding: {},
    ...change
});

const factories: Factory[] = [
    { id: 'a', name: 'Factory A', repos: ['/r/a'] },
    { id: 'c', name: 'Factory C', repos: ['/r/b', '/r/c'] }
];

const ciEvent = (repoPath: string): AutomationEvent => ({
    trigger: 'ci.failed',
    key: `k-${repoPath}`,
    target: `pr:${repoPath}#1`,
    label: '#1',
    at: 1,
    repoPath
});

describe('scopedAutomations', () => {
    it('keeps a repository on an SSH host', () => {
        const repo = 'sw-ssh://build-1/home/me/src/api';
        expect(checkFactories([{ id: 'r', name: 'Remote', repos: [repo] }])[0].repos).toEqual([repo]);
    });

    it('gives an automation in factories the repositories of all its factories', () => {
        const [shared] = scopedAutomations([automation({ binding: { factories: ['a', 'c'], repos: ['/r/x'] } })], factories);
        expect(shared.binding.repos).toEqual(['/r/a', '/r/b', '/r/c']);
        expect(['/r/a', '/r/c', '/r/x', '/r/z'].map(repo => automationMatches(shared, ciEvent(repo)))).toEqual([true, true, false, false]);
    });

    it('keeps an event automation on all repositories out of the repositories of the factories', () => {
        const [loose] = scopedAutomations([automation({})], factories);
        expect(['/r/a', '/r/b', '/r/z'].map(repo => automationMatches(loose, ciEvent(repo)))).toEqual([false, false, true]);
    });

    it('lets an automation without a factory act on its own repositories, also in a factory', () => {
        const [bound] = scopedAutomations([automation({ binding: { repos: ['/r/a', '/r/z'] } })], factories);
        expect(bound.status).toBe('on');
        expect(['/r/a', '/r/b', '/r/z'].map(repo => automationMatches(bound, ciEvent(repo)))).toEqual([true, false, true]);
    });

    it('lets the user include or skip the repositories of the factories', () => {
        const event = automation({ binding: { includeFactoryRepos: true } });
        const [included] = scopedAutomations([event], factories);
        expect(['/r/a', '/r/b', '/r/z'].map(repo => automationMatches(included, ciEvent(repo)))).toEqual([true, true, true]);
        const [skipped] = scopedAutomations([automation({ binding: { repos: ['/r/a', '/r/z'], includeFactoryRepos: false } })], factories);
        expect(['/r/a', '/r/z'].map(repo => automationMatches(skipped, ciEvent(repo)))).toEqual([false, true]);
        const [off] = scopedAutomations([automation({ binding: { repos: ['/r/a'], includeFactoryRepos: false } })], factories);
        expect(off.status).toBe('off');
        const button = automation({ trigger: { type: 'manual', entity: 'worktree' }, binding: { includeFactoryRepos: false } });
        const scoped = scopedAutomations([button], factories);
        expect(manualAutomationsFor(scoped, 'worktree', { repoPath: '/r/a' })).toHaveLength(0);
        expect(manualAutomationsFor(scoped, 'worktree', { repoPath: '/r/z' })).toHaveLength(1);
    });

    it('shows a button without a factory on the repositories of the factories', () => {
        const all = automation({ trigger: { type: 'manual', entity: 'worktree' } });
        const own = automation({ id: 'own', trigger: { type: 'manual', entity: 'pullRequest' }, binding: { repos: ['/r/a'] } });
        const scoped = scopedAutomations([all, own], factories);
        expect(manualAutomationsFor(scoped, 'worktree', { repoPath: '/r/a' })).toHaveLength(1);
        expect(manualAutomationsFor(scoped, 'pullRequest', { repoPath: '/r/a' })).toHaveLength(1);
        expect(manualAutomationsFor(scoped, 'pullRequest', { repoPath: '/r/b' })).toHaveLength(0);
    });

    it('turns off an automation whose factories have no repository, and keeps the other triggers', () => {
        const empty = [{ id: 'e', name: 'Empty', repos: [] }];
        expect(scopedAutomations([automation({ binding: { factories: ['e'] } })], empty)[0].status).toBe('off');
        const schedule = automation({
            trigger: { type: 'schedule', days: [1], time: '08:00' },
            actions: [{ type: 'notify', title: 'Hi' }],
            binding: { factories: ['a'] }
        });
        expect(scopedAutomations([schedule], factories)[0]).toBe(schedule);
        // An unknown factory ID counts as no factory.
        expect(isLoose(automation({ binding: { factories: ['gone'] } }), factories)).toBe(true);
    });

    it('filters the manual buttons in the same way', () => {
        const button = automation({ trigger: { type: 'manual', entity: 'worktree' }, binding: { factories: ['c'] } });
        const scoped = scopedAutomations([button], factories);
        expect(manualAutomationsFor(scoped, 'worktree', { repoPath: '/r/b' })).toHaveLength(1);
        expect(manualAutomationsFor(scoped, 'worktree', { repoPath: '/r/a' })).toHaveLength(0);
    });
});

describe('checkFactories', () => {
    it('allows a repository in one factory only', () => {
        expect(() => checkFactories([...factories, { id: 'd', name: 'D', repos: ['/r/c'] }])).toThrow(
            'The repository /r/c is in the factory "Factory C" already. A repository can be in one factory only.'
        );
        expect(() => checkFactories([factories[0], { ...factories[1], name: 'factory a' }])).toThrow('Two factories have the name "factory a"');
        expect(() => checkFactories([{ id: 'Bad Id', name: 'X', repos: [] }])).toThrow('needs an ID');
    });

    it('reads the file, and gives an error for a bad file without stopping the automations', () => {
        expect(parseFactoryFile(undefined)).toEqual({ factories: [] });
        expect(parseFactoryFile(JSON.stringify({ version: 1, factories })).factories).toEqual(factories);
        expect(parseFactoryFile('{').error).toContain('It is not valid JSON');
        expect(parseFactoryFile('{"version": 9}').error).toContain('Update ShipWarden');
        expect(findFactory(factories, 'FACTORY C')?.id).toBe('c');
    });
});

describe('repositories of a factory', () => {
    it('needs one repository or more for a factory that the user creates or changes', () => {
        expect(() => requireRepos({ name: 'Empty', repos: [] })).toThrow('Select one repository or more for the factory "Empty".');
        expect(() => requireRepos(factories[0])).not.toThrow();
    });

    it('keeps a factory whose last repository left ShipWarden', () => {
        expect(withoutRepos(factories, ['/r/z'])).toBeUndefined();
        expect(withoutRepos(factories, ['/r/a', '/r/b'])).toEqual([
            { id: 'a', name: 'Factory A', repos: [] },
            { id: 'c', name: 'Factory C', repos: ['/r/c'] }
        ]);
    });
});

describe('changes', () => {
    it('adds and removes a factory of an automation', () => {
        const joined = withFactory(automation({}), 'a', true);
        expect(joined?.binding).toEqual({ factories: ['a'] });
        expect(joined && withFactory(joined, 'a', true)).toBeUndefined();
        expect(joined && withFactory(joined, 'a', false)?.binding).toEqual({});
    });

    it('removes an automation from one factory, and turns it off when it has no factory', () => {
        expect(leaveFactory(automation({ binding: { factories: ['a', 'c'] } }), 'a')).toMatchObject({ status: 'on', binding: { factories: ['c'] } });
        expect(leaveFactory(automation({ binding: { factories: ['a'] } }), 'a')).toMatchObject({ status: 'off', binding: {} });
        expect(leaveFactory(automation({}), 'a')).toBeUndefined();
    });

    it('turns off only the pull request and agent automations that lose their last factory', () => {
        const schedule = automation({
            id: 's',
            trigger: { type: 'schedule', days: [1], time: '08:00' },
            actions: [{ type: 'notify', title: 'x' }],
            binding: { factories: ['a'] }
        });
        const result = removeFactory(factories[0], factories, [
            automation({ binding: { factories: ['a'] } }),
            automation({ id: 'both', binding: { factories: ['a', 'c'] } }),
            schedule
        ]);
        expect(result.factories.map(item => item.id)).toEqual(['c']);
        expect(result.automations.map(item => [item.id, item.status, item.binding.factories])).toEqual([
            ['fix-ci', 'off', undefined],
            ['both', 'on', ['c']],
            ['s', 'on', undefined]
        ]);
    });
});
