import { describe, expect, it } from 'vitest';
import type { MergeMethod, PullRequest } from './github';
import { newStep, type PlanStep } from './plans';
import {
    mergeStack,
    parentsFirst,
    rebaseStack,
    stackEntries,
    stackLines,
    stackRebasePrompt,
    type RebaseStackOptions,
    type StackEntry,
    type StackGit,
    type StackHost
} from './stack-actions';

const REPO = '/repos/app';

function step(id: string, branch: string, base: string, number: number, extra: Partial<PlanStep> = {}): PlanStep {
    return {
        ...newStep(REPO),
        id,
        status: 'done',
        branch,
        worktreePath: `/wt/${branch}`,
        pr: { number, url: `https://github.com/octo/app/pull/${number}`, base },
        ...extra
    };
}

function entry(branch: string, base: string, number: number, extra: Partial<StackEntry> = {}): StackEntry {
    return {
        stepId: branch,
        key: `octo/app#${number}`,
        number,
        url: `https://github.com/octo/app/pull/${number}`,
        repo: REPO,
        branch,
        base,
        onto: base,
        worktreePath: `/wt/${branch}`,
        oldBases: [],
        ...extra
    };
}

/** A stack of three branches: a → main, b → a, c → b. */
const STACK = [entry('a', 'main', 1), entry('b', 'a', 2), entry('c', 'b', 3)];

const keyOf = (item: PlanStep) => (item.pr ? `octo/app#${item.pr.number}` : undefined);

describe('stackEntries', () => {
    it('lists the open pull requests of the plan, the bottom first', () => {
        const steps = [step('2', 'b', 'a', 2), step('1', 'a', 'main', 1), step('3', 'c', 'b', 3)];
        const entries = stackEntries(steps, keyOf, () => false);
        expect(entries.map(item => item.branch)).toEqual(['a', 'b', 'c']);
        expect(entries.map(item => item.onto)).toEqual(['main', 'a', 'b']);
    });

    it('lists the pull requests of a plan that does not stack, each onto its own base, in the order of the steps', () => {
        const steps = [step('1', 'a', 'main', 1), step('2', 'b', 'main', 2, { repo: '/repos/web' }), step('3', 'c', 'old-draft', 3)];
        const entries = stackEntries(steps, keyOf, () => false);
        expect(entries.map(item => [item.branch, item.onto])).toEqual([
            ['a', 'main'],
            ['b', 'main'],
            ['c', 'old-draft']
        ]);
    });

    it('leaves out a merged pull request, and moves the branch above it onto the base of the merged pull request', () => {
        const steps = [step('1', 'a', 'main', 1, { mergedAt: 5 }), step('2', 'b', 'a', 2, { stackBase: 'abc1234' })];
        const entries = stackEntries(
            steps,
            keyOf,
            () => false,
            () => 'def5678'
        );
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({ branch: 'b', base: 'a', onto: 'main', oldBases: ['abc1234', 'def5678'] });
    });

    it('keeps the merged heads of earlier steps after the pull request got the new base', async () => {
        const steps = [step('1', 'a', 'main', 1, { mergedAt: 5 }), step('2', 'b', 'main', 2)];
        const entries = stackEntries(
            steps,
            keyOf,
            () => false,
            () => 'def5678'
        );
        expect(entries[0]).toMatchObject({ branch: 'b', onto: 'main', oldBases: ['def5678'] });
    });

    it('uses the cache to find a merge, and leaves out skipped steps and steps without a pull request', () => {
        const steps = [
            step('1', 'a', 'main', 1),
            step('2', 'b', 'a', 2),
            { ...newStep(REPO), id: '3', branch: 'x' },
            step('4', 'd', 'main', 4, { skip: true })
        ];
        const entries = stackEntries(steps, keyOf, item => item.id === '1');
        expect(entries.map(item => [item.branch, item.onto])).toEqual([['b', 'main']]);
    });

    it('marks a branch with a rebase that waits for a push', () => {
        const steps = [step('1', 'a', 'main', 1, { restack: { onto: 'main', state: 'push', merged: 9 } })];
        expect(stackEntries(steps, keyOf, () => false)[0].restackWaiting).toBe(true);
    });
});

describe('parentsFirst', () => {
    it('moves a parent before its children and keeps the order of the other entries', () => {
        const other = entry('z', 'main', 9, { repo: '/repos/web' });
        expect(parentsFirst([STACK[2], other, STACK[0], STACK[1]]).map(item => item.branch)).toEqual(['a', 'b', 'c', 'z']);
    });
});

describe('stackLines', () => {
    it('lists each pull request with its branch and target', () => {
        expect(stackLines(STACK.slice(0, 2))).toBe('1. #1  a → main\n2. #2  b → a');
    });
});

/** What the fake agent of a worktree does with the rebase prompt. */
type AgentOutcome = 'push' | 'in-progress' | 'no-rebase' | 'no-push' | 'throw';

/**
 * A fake git and a fake agent that record the calls. A branch in `upToDate` needs no rebase. The agent of a branch
 * rebases and pushes, or does what `agent` tells. A branch in `localAhead` has a local commit that is not pushed. A
 * branch in `noUpstream` has no upstream branch until it is pushed.
 */
function fakeStack(
    options: { upToDate?: string[]; agent?: Record<string, AgentOutcome>; checkFailAt?: string; localAhead?: string[]; noUpstream?: string[] } = {}
) {
    const calls: string[] = [];
    const rebased = new Set(options.upToDate ?? []);
    const state = new Map<string, { rebase?: boolean; ahead: number }>();
    const git: StackGit = {
        async check(worktree, onto, oldBases) {
            calls.push(`check ${worktree} ${onto} [${oldBases.join(',')}]`);
            if (worktree === options.checkFailAt) throw new Error('The branch "origin/x" does not exist.');
            return { target: `origin/${onto}`, ...(oldBases[0] ? { from: oldBases[0] } : {}), needed: !rebased.has(worktree) };
        },
        async changes(worktree) {
            const current = state.get(worktree);
            return {
                ...(options.noUpstream?.includes(worktree) ? {} : { upstream: 'origin/x' }),
                ahead: current?.ahead ?? (options.localAhead?.includes(worktree) ? 1 : 0),
                behind: 0,
                ...(current?.rebase ? { rebase: { onto: 'f00' } } : {})
            };
        },
        async pushWithLease(worktree) {
            calls.push(`push ${worktree}`);
            const index = options.noUpstream?.indexOf(worktree) ?? -1;
            if (index >= 0) options.noUpstream?.splice(index, 1);
        }
    };
    const agent: RebaseStackOptions['agent'] = async (item, prompt) => {
        const worktree = item.worktreePath as string;
        calls.push(`agent ${worktree}`);
        expect(prompt).toContain(`origin/${item.onto}`);
        const outcome = options.agent?.[worktree] ?? 'push';
        if (outcome === 'throw') throw new Error('The usage budget stops new agents.');
        if (outcome === 'in-progress') state.set(worktree, { rebase: true, ahead: 0 });
        if (outcome === 'push' || outcome === 'no-push') rebased.add(worktree);
        if (outcome === 'no-push') state.set(worktree, { ahead: 2 });
    };
    return { git, agent, calls };
}

describe('rebaseStack', () => {
    it('gives each branch to its agent in order, the bottom first, onto its parent', async () => {
        const { git, agent, calls } = fakeStack();
        const states: string[] = [];
        const result = await rebaseStack(STACK, {
            git,
            agent,
            headBefore: item => `${item.branch}0000000`,
            progress: (key, state) => states.push(`${key} ${state.status}`)
        });
        expect(result).toMatchObject({ status: 'done', text: 'ShipWarden rebased and pushed 3 of 3 branches.' });
        expect(calls).toEqual([
            'check /wt/a main []',
            'agent /wt/a',
            'check /wt/a main []',
            'check /wt/b a [a0000000]',
            'agent /wt/b',
            'check /wt/b a [a0000000]',
            'check /wt/c b [b0000000]',
            'agent /wt/c',
            'check /wt/c b [b0000000]'
        ]);
        expect(states.filter(item => item.endsWith('done'))).toEqual(['octo/app#1 done', 'octo/app#2 done', 'octo/app#3 done']);
    });

    it('starts no agent for a branch that is up to date, and pushes a local commit with a lease', async () => {
        const { git, agent, calls } = fakeStack({ upToDate: ['/wt/a', '/wt/b', '/wt/c'], localAhead: ['/wt/b'] });
        const result = await rebaseStack(STACK, { git, agent, progress: () => undefined });
        expect(result).toMatchObject({ status: 'done', text: 'ShipWarden rebased and pushed 1 of 3 branches.' });
        expect(calls.filter(call => !call.startsWith('check'))).toEqual(['push /wt/b']);
    });

    it('pushes a branch without an upstream branch, so the push sets the upstream', async () => {
        const { git, agent, calls } = fakeStack({ upToDate: ['/wt/a', '/wt/b', '/wt/c'], noUpstream: ['/wt/b'] });
        const result = await rebaseStack(STACK, { git, agent, progress: () => undefined });
        expect(result).toMatchObject({ status: 'done', text: 'ShipWarden rebased and pushed 1 of 3 branches.' });
        expect(calls.filter(call => !call.startsWith('check'))).toEqual(['push /wt/b']);
    });

    it('stops when the agent leaves the rebase in progress, and does not touch the branches above it', async () => {
        const { git, agent, calls } = fakeStack({ agent: { '/wt/b': 'in-progress' } });
        const result = await rebaseStack(STACK, { git, agent, progress: () => undefined });
        expect(result).toMatchObject({ status: 'stopped', key: 'octo/app#2', reason: 'agent' });
        expect(result.text).toContain('#2 (b)');
        expect(result.text).toContain('still in progress in /wt/b');
        expect(calls.some(call => call.includes('/wt/c'))).toBe(false);
    });

    it('stops when the agent did not rebase or did not push the branch', async () => {
        const notRebased = fakeStack({ agent: { '/wt/a': 'no-rebase' } });
        expect(await rebaseStack(STACK, { ...notRebased, progress: () => undefined })).toMatchObject({
            status: 'stopped',
            key: 'octo/app#1',
            reason: 'agent',
            text: expect.stringContaining('is not rebased onto main')
        });
        const notPushed = fakeStack({ agent: { '/wt/a': 'no-push' } });
        expect(await rebaseStack(STACK, { ...notPushed, progress: () => undefined })).toMatchObject({
            reason: 'agent',
            text: expect.stringContaining('the agent did not push it')
        });
        expect(notPushed.calls.filter(call => call.startsWith('push'))).toEqual([]);
    });

    it('stops when the check fails or the agent cannot get the prompt', async () => {
        const check = fakeStack({ checkFailAt: '/wt/a' });
        expect(await rebaseStack(STACK, { ...check, progress: () => undefined })).toMatchObject({ status: 'stopped', key: 'octo/app#1', reason: 'error' });
        expect(check.calls).toHaveLength(1);
        const prompt = fakeStack({ agent: { '/wt/a': 'throw' } });
        expect(await rebaseStack(STACK, { ...prompt, progress: () => undefined })).toMatchObject({
            reason: 'error',
            text: expect.stringContaining('The agent did not get the rebase')
        });
    });

    it('stops at a branch without a worktree or with a working agent', async () => {
        const { git, agent, calls } = fakeStack();
        const noWorktree = await rebaseStack([STACK[0], { ...STACK[1], worktreePath: undefined }], { git, agent, progress: () => undefined });
        expect(noWorktree).toMatchObject({ status: 'stopped', key: 'octo/app#2', reason: 'blocked' });
        calls.length = 0;
        const busy = await rebaseStack(STACK, {
            git,
            agent,
            busyReason: item => (item.branch === 'a' ? 'The agent is working.' : undefined),
            progress: () => undefined
        });
        expect(busy).toMatchObject({ status: 'stopped', key: 'octo/app#1', reason: 'blocked' });
        expect(calls).toEqual([]);
    });

    it('creates the worktree of a branch without a worktree, and continues', async () => {
        const { git, agent, calls } = fakeStack();
        const created: string[] = [];
        const result = await rebaseStack([STACK[0], { ...STACK[1], worktreePath: undefined }], {
            git,
            agent,
            createWorktree: async item => {
                created.push(item.branch);
                return `/wt/${item.branch}`;
            },
            progress: () => undefined
        });
        expect(result).toMatchObject({ status: 'done' });
        expect(created).toEqual(['b']);
        expect(calls).toContain('agent /wt/b');
    });

    it('stops when ShipWarden cannot create the worktree', async () => {
        const { git, agent } = fakeStack();
        const result = await rebaseStack([STACK[0], { ...STACK[1], worktreePath: undefined }], {
            git,
            agent,
            createWorktree: async () => {
                throw new Error('The branch is in a fork.');
            },
            progress: () => undefined
        });
        expect(result).toMatchObject({ status: 'stopped', key: 'octo/app#2', reason: 'error', text: expect.stringContaining('The branch is in a fork.') });
    });

    it('changes the base of a pull request whose parent merged', async () => {
        const { git, agent } = fakeStack();
        const retargets: string[] = [];
        await rebaseStack([entry('b', 'a', 2, { onto: 'main' })], {
            git,
            agent,
            retarget: async (item, base) => {
                retargets.push(`#${item.number} ${base}`);
            },
            progress: () => undefined
        });
        expect(retargets).toEqual(['#2 main']);
    });
});

describe('stackRebasePrompt', () => {
    it('uses "git rebase --onto" with an old base, and pushes with a lease', () => {
        const prompt = stackRebasePrompt(STACK[1], { target: 'origin/a', from: 'abcdef0123', needed: true });
        expect(prompt).toContain('Run "git rebase --onto origin/a abcdef0123".');
        expect(prompt).toContain('Run "git push --force-with-lease -u origin b".');
        expect(prompt).toContain('do not change the base of the pull request');
        expect(stackRebasePrompt(STACK[0], { target: 'origin/main', needed: true })).toContain('Run "git rebase origin/main".');
    });

    it('adds the instructions of the user at the end', () => {
        const check = { target: 'origin/main', needed: true };
        const prompt = stackRebasePrompt(STACK[0], check, '  Keep the version of main in package.json.\n');
        expect(prompt.endsWith('Also follow these instructions of the user for this rebase:\n\nKeep the version of main in package.json.')).toBe(true);
        expect(stackRebasePrompt(STACK[0], check, '   ')).toBe(stackRebasePrompt(STACK[0], check));
    });
});

function pullRequest(number: number, base: string, extra: Partial<PullRequest> = {}): PullRequest {
    return {
        number,
        state: 'OPEN',
        baseRefName: base,
        headRefOid: `head${number}`,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        isDraft: false,
        ...extra
    } as PullRequest;
}

/**
 * A fake host. It keeps the base of each pull request, and a retarget changes it. `notReady` makes a pull request not
 * ready. `unknownLoads` gives the number of loads with an UNKNOWN merge state.
 */
function fakeHost(options: { notReady?: number[]; merged?: number[]; unknownLoads?: Record<number, number> } = {}) {
    const calls: string[] = [];
    const bases = new Map<number, string>(STACK.map(item => [item.number, item.base]));
    const unknown = { ...(options.unknownLoads ?? {}) };
    const host: StackHost = {
        async load(item) {
            const pending = unknown[item.number] ?? 0;
            if (pending > 0) unknown[item.number] = pending - 1;
            return pullRequest(item.number, bases.get(item.number) ?? item.base, {
                ...(options.merged?.includes(item.number) ? { state: 'MERGED' } : {}),
                ...(options.notReady?.includes(item.number) ? { mergeStateStatus: 'BLOCKED' } : {}),
                ...(pending > 0 ? { mergeable: 'UNKNOWN' } : {})
            });
        },
        async merge(item, _pr, method) {
            calls.push(`merge #${item.number} ${method}`);
        },
        async retarget(item, base) {
            calls.push(`base #${item.number} ${base}`);
            bases.set(item.number, base);
        },
        async wait() {
            calls.push('wait');
        }
    };
    return { host, calls };
}

const blocker = (pr: PullRequest) => (pr.mergeable === 'UNKNOWN' ? 'Still checking.' : pr.mergeStateStatus === 'BLOCKED' ? 'Checks are pending.' : undefined);
const method =
    (value: MergeMethod = 'merge') =>
    () =>
        value;

describe('mergeStack', () => {
    it('merges from the bottom up and changes the base of the next pull request after each merge', async () => {
        const { host, calls } = fakeHost();
        const result = await mergeStack(STACK, { host, blocker, method: method(), progress: () => undefined });
        expect(result.status).toBe('done');
        expect(result.merged.map(item => item.entry.number)).toEqual([1, 2, 3]);
        expect(calls).toEqual(['merge #1 merge', 'base #2 main', 'merge #2 merge', 'base #3 main', 'merge #3 merge']);
    });

    it('stops at the first pull request that is not ready, after it gets the new base', async () => {
        const { host, calls } = fakeHost({ notReady: [2] });
        const states: string[] = [];
        const result = await mergeStack(STACK, { host, blocker, method: method(), progress: (key, state) => states.push(`${key} ${state.status}`) });
        expect(result).toMatchObject({ status: 'stopped', key: 'octo/app#2', reason: 'blocked' });
        expect(result.text).toContain('Checks are pending.');
        expect(result.text).toContain('merged 1 of 3');
        expect(result.merged.map(item => item.entry.number)).toEqual([1]);
        expect(calls).toEqual(['merge #1 merge', 'base #2 main']);
        expect(states).not.toContain('octo/app#3 working');
    });

    it('stops above a squash merge, because the branch needs a rebase first', async () => {
        const { host, calls } = fakeHost();
        const result = await mergeStack(STACK, { host, blocker, method: method('squash'), progress: () => undefined });
        expect(result).toMatchObject({ status: 'stopped', key: 'octo/app#2', reason: 'blocked' });
        expect(result.text).toContain('Rebase stack');
        expect(calls).toEqual(['merge #1 squash', 'base #2 main']);
    });

    it('skips a pull request that merged before, and gives its base to the next pull request', async () => {
        const { host, calls } = fakeHost({ merged: [1] });
        const result = await mergeStack(STACK, { host, blocker, method: method(), progress: () => undefined });
        expect(result.status).toBe('done');
        expect(calls).toEqual(['base #2 main', 'merge #2 merge', 'base #3 main', 'merge #3 merge']);
    });

    it('loads again while the host checks the merge state', async () => {
        const { host, calls } = fakeHost({ unknownLoads: { 1: 2 } });
        const result = await mergeStack(STACK.slice(0, 1), { host, blocker, method: method(), progress: () => undefined });
        expect(result.status).toBe('done');
        expect(calls).toEqual(['wait', 'wait', 'merge #1 merge']);
    });

    it('stops at a pull request that targets a branch that merged before the run', async () => {
        const { host, calls } = fakeHost();
        const result = await mergeStack([entry('b', 'a', 2, { onto: 'main' })], { host, blocker, method: method(), progress: () => undefined });
        expect(result).toMatchObject({ status: 'stopped', reason: 'blocked' });
        expect(calls).toEqual([]);
    });

    it('stops at a branch with a rebase that is not pushed', async () => {
        const { host, calls } = fakeHost();
        const result = await mergeStack([{ ...STACK[0], restackWaiting: true }], { host, blocker, method: method(), progress: () => undefined });
        expect(result).toMatchObject({ status: 'stopped', reason: 'blocked' });
        expect(calls).toEqual([]);
    });

    it('stops with the error of a failed merge', async () => {
        const { host } = fakeHost();
        host.merge = async () => {
            throw new Error('Head branch was modified.');
        };
        const result = await mergeStack(STACK, { host, blocker, method: method(), progress: () => undefined });
        expect(result).toMatchObject({ status: 'stopped', key: 'octo/app#1', reason: 'error' });
        expect(result.text).toContain('Head branch was modified.');
    });
});
