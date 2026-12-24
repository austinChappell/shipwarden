import { mkdtemp, rm } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WAIT_FOR_APP_PREFIX } from '@shared/automation-engine';
import { DEFAULT_AUTOMATION_SETTINGS, type Automation, type AutomationSettings } from '@shared/automations';
import type { BranchSummary, CheckRun } from '@shared/github';
import type { TerminalSession } from '@shared/terminal';
import { AutomationStore } from './automation-store';
import { HeadlessEngine, sessionBusy, type HeadlessAgents } from './headless-engine';

/** Monday 23 Nov 2026, 09:05 local time. */
const MONDAY_0905 = new Date(2026, 10, 23, 9, 5).getTime();

function automation(change: Partial<Automation> & Pick<Automation, 'id' | 'trigger' | 'actions'>): Automation {
    return {
        version: 1,
        name: change.id,
        limits: { approval: 'auto', maxRunsPerTarget: 3, maxRunning: 2 },
        status: 'on',
        binding: { repos: ['/repo'] },
        ...change
    };
}

function session(change: Partial<TerminalSession> = {}): TerminalSession {
    return {
        id: 's1',
        title: 'Claude Code',
        cwd: '/repo-wt',
        worktreePath: '/repo-wt',
        isAgent: true,
        cols: 120,
        rows: 32,
        exited: false,
        lastActiveAt: 0,
        ...change
    };
}

function summary(checks: string): BranchSummary {
    return { number: 7, title: 'Fix login', url: 'https://github.com/o/r/pull/7', headSha: 'abc', isDraft: false, reviewDecision: null, checks };
}

let folder: string;
let store: AutomationStore;
let now: number;
let settings: AutomationSettings;
let sessions: TerminalSession[];
let agents: HeadlessAgents & { started: unknown[]; prompts: unknown[] };
let notes: string[];
let engine: HeadlessEngine;
/** The wait text of the SSH hosts, or undefined while they are connected. */
let hostWait: string | undefined;
/** The text when a connected host does not answer after a failed call. */
let noAnswer: string | undefined;
const hosts = {
    wait: async (path: string) => (path.startsWith('sw-ssh://') ? hostWait : undefined),
    down: async (path: string) => (path.startsWith('sw-ssh://') ? (hostWait ?? noAnswer) : undefined)
};

const checkHostRepo = vi.fn(async (_path: string, _repo: string | undefined, _pullRequestUrl?: string) => undefined);

beforeEach(async () => {
    folder = await mkdtemp(path.join(os.tmpdir(), 'headless-engine-'));
    store = new AutomationStore(path.join(folder, 'automations'), path.join(folder, 'runs.json'), async () => undefined);
    now = MONDAY_0905;
    settings = { ...DEFAULT_AUTOMATION_SETTINGS };
    sessions = [];
    notes = [];
    hostWait = undefined;
    noAnswer = undefined;
    checkHostRepo.mockReset();
    const started: unknown[] = [];
    const prompts: unknown[] = [];
    agents = {
        started,
        prompts,
        sessions: async () => sessions,
        checkNewBranch: async () => undefined,
        startInNewWorktree: async (repoPath, branch, prompt, agentId, _mode, _model, reuse) => {
            started.push({ repoPath, branch, prompt, agentId, ...(reuse ? { reuse } : {}) });
            const created = session({ id: 'new', worktreePath: `/wt/${branch}` });
            sessions.push(created);
            return { worktree: { path: `/wt/${branch}`, branch }, session: created };
        },
        promptAgent: async (worktreePath, prompt, target) => {
            prompts.push({ worktreePath, prompt, target });
            return session({ worktreePath });
        }
    };
    engine = new HeadlessEngine({
        store,
        settings: async () => settings,
        places: async () => [{ repo: '/repo', worktree: { path: '/repo-wt', branch: 'fix-login', isMain: false } }],
        agents,
        hosts,
        checkHostRepo,
        http: async () => ({ status: 200, statusText: 'OK', body: '{"ok":true}', truncated: false }),
        notify: (title, body) => notes.push(`${title}: ${body}`),
        onPending: run => notes.push(`pending ${run.id}`),
        now: () => now
    });
});

afterEach(async () => {
    await engine.stop();
    await rm(folder, { recursive: true, force: true });
});

describe('HeadlessEngine schedules', () => {
    it('starts an agent at the schedule time, one time only', async () => {
        await store.save(
            automation({
                id: 'nightly',
                trigger: { type: 'schedule', days: [0, 1, 2, 3, 4, 5, 6], time: '09:10' },
                actions: [{ type: 'startAgent', prompt: 'Update the deps on {{branch}}', branch: 'deps-{{date}}' }]
            })
        );
        await engine.start();
        await engine.tick();
        expect(agents.started).toHaveLength(0);
        now += 6 * 60_000;
        await engine.tick();
        await engine.tick();
        expect(agents.started).toEqual([{ repoPath: '/repo', branch: 'deps-2026-11-23', prompt: 'Update the deps on deps-2026-11-23', agentId: undefined }]);
        const [run] = (await store.runState()).runs;
        expect(run.status).toBe('done');
        expect(run.sessionId).toBe('new');
        expect(run.detail).toContain('Started Claude Code in a new worktree on deps-2026-11-23.');
    });

    it('does not run a schedule time from before its start', async () => {
        await store.save(
            automation({
                id: 'nightly',
                trigger: { type: 'schedule', days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' },
                actions: [{ type: 'notify', title: 'Hello' }]
            })
        );
        await engine.start();
        await engine.tick();
        expect((await store.runState()).runs).toEqual([]);
    });

    it('records nothing while the automations are paused', async () => {
        settings = { ...settings, paused: true };
        await store.save(automation({ id: 'nightly', trigger: { type: 'schedule', days: [1], time: '09:06' }, actions: [{ type: 'notify', title: 'Hello' }] }));
        await engine.start();
        now += 2 * 60_000;
        await engine.tick();
        expect((await store.runState()).runs).toEqual([]);
    });
});

describe('HeadlessEngine CI failures', () => {
    beforeEach(async () => {
        await store.save(automation({ id: 'fix-ci', trigger: { type: 'ci.failed' }, actions: [{ type: 'sendToAgent', prompt: 'CI failed on {{pr.url}}' }] }));
        await engine.start();
    });

    it('sends a prompt when the checks go from pending to a failure', async () => {
        await engine.onSummaries({ '/repo': { 'fix-login': summary('PENDING') } });
        expect(agents.prompts).toHaveLength(0);
        await engine.onSummaries({ '/repo': { 'fix-login': summary('FAILURE') } });
        expect(agents.prompts).toEqual([{ worktreePath: '/repo-wt', prompt: 'CI failed on https://github.com/o/r/pull/7', target: { repoPath: '/repo' } }]);
        expect((await store.runState()).runs[0].status).toBe('done');
    });

    it('holds the run while the agent of the worktree is busy, and runs it later', async () => {
        sessions = [session({ agentState: 'working' })];
        await engine.onSummaries({ '/repo': { 'fix-login': summary('PENDING') } });
        await engine.onSummaries({ '/repo': { 'fix-login': summary('FAILURE') } });
        let [run] = (await store.runState()).runs;
        expect(run.status).toBe('held');
        expect(run.detail).toBe('Waiting for the agent to finish its turn.');
        sessions = [session({ agentState: 'done' })];
        await engine.tick();
        [run] = (await store.runState()).runs;
        expect(run.status).toBe('done');
        expect(agents.prompts).toHaveLength(1);
    });

    it('waits for approval, and runs after an approval from the phone', async () => {
        await store.save(
            automation({
                id: 'fix-ci',
                trigger: { type: 'ci.failed' },
                actions: [{ type: 'sendToAgent', prompt: 'Fix it' }],
                limits: { approval: 'ask', maxRunsPerTarget: 3, maxRunning: 2 }
            })
        );
        await engine.onSummaries({ '/repo': { 'fix-login': summary('PENDING') } });
        await engine.onSummaries({ '/repo': { 'fix-login': summary('ERROR') } });
        const [pending] = (await store.runState()).runs;
        expect(pending.status).toBe('pending');
        expect(notes).toEqual(['fix-ci is waiting for your approval: #7 Fix login', `pending ${pending.id}`]);
        expect(await engine.approve(pending.id)).toBe(true);
        await engine.stop();
        expect((await store.runState()).runs[0].status).toBe('done');
        expect(await engine.approve(pending.id)).toBe(false);
    });

    it('skips a pending run', async () => {
        await store.save(
            automation({
                id: 'fix-ci',
                trigger: { type: 'ci.failed' },
                actions: [{ type: 'sendToAgent', prompt: 'Fix it' }],
                limits: { approval: 'ask', maxRunsPerTarget: 3, maxRunning: 2 }
            })
        );
        await engine.onSummaries({ '/repo': { 'fix-login': summary('PENDING') } });
        await engine.onSummaries({ '/repo': { 'fix-login': summary('FAILURE') } });
        const [pending] = (await store.runState()).runs;
        expect(await engine.skip(pending.id)).toBe(true);
        expect((await store.runState()).runs[0]).toMatchObject({ status: 'skipped', detail: 'You skipped the run.' });
        expect(agents.prompts).toHaveLength(0);
    });

    it('gives a run with an action that needs the app to the app', async () => {
        await store.save(
            automation({
                id: 'fix-ci',
                trigger: { type: 'ci.failed' },
                actions: [
                    { type: 'http', method: 'POST', url: 'https://example.com' },
                    { type: 'runHeadless', prompt: 'Why?' }
                ]
            })
        );
        await engine.onSummaries({ '/repo': { 'fix-login': summary('PENDING') } });
        await engine.onSummaries({ '/repo': { 'fix-login': summary('FAILURE') } });
        const [run] = (await store.runState()).runs;
        expect(run.status).toBe('held');
        expect(run.detail?.startsWith(WAIT_FOR_APP_PREFIX)).toBe(true);
        expect(run.detail).toContain('"Ask an agent"');
        // The tick does not try it again. The app runs it when it opens.
        await engine.tick();
        expect((await store.runState()).runs[0].updatedAt).toBe(run.updatedAt);
    });

    it('gives a run that uses the task variables to the app', async () => {
        await store.save(automation({ id: 'fix-ci', trigger: { type: 'ci.failed' }, actions: [{ type: 'sendToAgent', prompt: 'Fix {{task.title}}' }] }));
        await engine.onSummaries({ '/repo': { 'fix-login': summary('PENDING') } });
        await engine.onSummaries({ '/repo': { 'fix-login': summary('FAILURE') } });
        expect((await store.runState()).runs[0].detail).toContain('the task variables');
        expect(agents.prompts).toHaveLength(0);
    });

    it('records a failed action with its error and shows a notification', async () => {
        agents.promptAgent = async () => {
            throw new Error('The agent tab closed.');
        };
        await engine.onSummaries({ '/repo': { 'fix-login': summary('PENDING') } });
        await engine.onSummaries({ '/repo': { 'fix-login': summary('FAILURE') } });
        expect((await store.runState()).runs[0]).toMatchObject({ status: 'failed', detail: 'The agent tab closed.' });
        expect(notes).toEqual(['fix-ci failed: The agent tab closed.']);
    });
});

describe('HeadlessEngine start', () => {
    it('fails a run that was running when the last owner stopped', async () => {
        await store.claim({
            id: 'r1',
            automationId: 'a',
            automationName: 'A',
            status: 'running',
            event: { trigger: 'schedule', key: 'k', target: 't', label: 'l', at: 1 },
            createdAt: 1,
            updatedAt: 1
        });
        await engine.start();
        expect((await store.runState()).runs[0]).toMatchObject({ status: 'failed', detail: 'ShipWarden stopped during the run.' });
    });

    it('runs an HTTP action and keeps the secret out of the history', async () => {
        const http = vi.fn(async () => ({ status: 201, statusText: 'Created', body: '', truncated: false }));
        engine = new HeadlessEngine({
            store,
            settings: async () => settings,
            places: async () => [],
            agents,
            hosts,
            checkHostRepo,
            http,
            notify: () => undefined,
            now: () => now
        });
        await store.save(
            automation({
                id: 'ping',
                trigger: { type: 'schedule', days: [1], time: '09:06' },
                actions: [{ type: 'http', method: 'POST', url: 'https://example.com/{{secret.KEY}}' }],
                binding: { secrets: { KEY: 'hidden' } }
            })
        );
        await engine.start();
        now += 2 * 60_000;
        await engine.tick();
        expect(http).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://example.com/hidden' }));
        const [run] = (await store.runState()).runs;
        expect(run.status).toBe('done');
        expect(run.detail).not.toContain('hidden');
    });
});

describe('HeadlessEngine on an SSH host', () => {
    const REMOTE = 'sw-ssh://build-1/home/me/src/api';
    const WAIT = 'Waiting for the host "Build 1" to connect (offline). The run starts when the host is connected.';
    const nightly = (actions: Automation['actions']) =>
        automation({ id: 'nightly', trigger: { type: 'schedule', days: [1], time: '09:06' }, actions, binding: { repos: [REMOTE] } });
    const start: Automation['actions'][number] = { type: 'startAgent', prompt: 'Update {{branch}}', branch: 'deps-{{time}}' };
    const lastRun = async () => (await store.runState()).runs[0];

    async function begin(actions: Automation['actions']) {
        await store.save(nightly(actions));
        await engine.start();
        now += 2 * 60_000;
        await engine.tick();
    }

    it('waits for an offline host with the reason, and starts the agent after the connect', async () => {
        hostWait = WAIT;
        await begin([start]);
        expect(await lastRun()).toMatchObject({ status: 'held', detail: WAIT });
        expect(agents.started).toEqual([]);
        hostWait = undefined;
        now += 30_000;
        await engine.tick();
        expect(await lastRun()).toMatchObject({ status: 'done' });
        expect(agents.started).toEqual([expect.objectContaining({ repoPath: REMOTE })]);
    });

    it('uses the same branch again when the host went down during the start', async () => {
        const real = agents.startInNewWorktree;
        agents.startInNewWorktree = async () => {
            hostWait = WAIT;
            throw new Error('The link closed.');
        };
        await begin([start]);
        const held = await lastRun();
        expect(held).toMatchObject({ status: 'held', detail: WAIT });
        expect(held.startBranch).toMatch(/^deps-/);
        agents.startInNewWorktree = real;
        hostWait = undefined;
        now += 30_000;
        await engine.tick();
        expect(agents.started).toEqual([expect.objectContaining({ branch: held.startBranch, reuse: true })]);
        expect((await lastRun()).status).toBe('done');
    });

    it('fails, and keeps no branch, when the branch has a worktree before the first start', async () => {
        agents.checkNewBranch = async (_repo, branch) => {
            throw new Error(`The branch "${branch}" already has a worktree.`);
        };
        await begin([{ ...start, branch: 'deps-update' }]);
        const run = await lastRun();
        expect(run).toMatchObject({ status: 'failed', detail: 'The branch "deps-update" already has a worktree.' });
        expect(run.startBranch).toBeUndefined();
        expect(agents.started).toEqual([]);
    });

    it('waits without a branch when the link is down before the check of the branch', async () => {
        agents.checkNewBranch = async () => {
            hostWait = WAIT;
            throw new Error('The link closed.');
        };
        await begin([start]);
        const run = await lastRun();
        expect(run).toMatchObject({ status: 'held', detail: WAIT });
        expect(run.startBranch).toBeUndefined();
    });

    it('fails, and does not do a finished action again, when the host goes down after it', async () => {
        agents.startInNewWorktree = async () => {
            hostWait = WAIT;
            throw new Error('The link closed.');
        };
        await begin([{ type: 'notify', title: 'Start' }, start]);
        expect(await lastRun()).toMatchObject({ status: 'failed', detail: expect.stringContaining('The link closed.') });
    });

    it('runs an automation that does not need the host while the host is offline', async () => {
        hostWait = WAIT;
        await begin([{ type: 'notify', title: 'Hello' }]);
        expect((await lastRun()).status).toBe('done');
    });

    it('fails with the host as the reason after 12 hours', async () => {
        hostWait = WAIT;
        await begin([start]);
        now += 13 * 3600_000;
        await engine.tick();
        const run = (await store.runState()).runs.find(item => item.status === 'failed');
        expect(run?.detail).toContain('The run waited for its host for more than 12 hours.');
    });

    it('fails after 12 hours when the host is "connected" but each start gets no answer', async () => {
        noAnswer = 'Waiting for the host "Build 1" to answer. The run starts when the host answers.';
        agents.startInNewWorktree = async () => {
            throw new Error('The link closed.');
        };
        await begin([start]);
        const { id, heldSince } = await lastRun();
        const run = async () => (await store.runState()).runs.find(item => item.id === id);
        expect(await run()).toMatchObject({ status: 'held', detail: noAnswer });
        now += 6 * 3600_000;
        await engine.tick();
        // A new try does not start the time again.
        expect(await run()).toMatchObject({ status: 'held', heldSince });
        now += 7 * 3600_000;
        await engine.tick();
        expect(await run()).toMatchObject({ status: 'failed', detail: 'The run waited for its host for more than 12 hours.' });
    });

    it('fails with the error when the host answers', async () => {
        agents.startInNewWorktree = async () => {
            throw new Error('The repository does not exist.');
        };
        await begin([start]);
        expect(await lastRun()).toMatchObject({ status: 'failed', detail: 'The repository does not exist.' });
    });

    it('counts the 12 hours from the approval, not from the start of the run', async () => {
        await store.save({ ...nightly([start]), limits: { approval: 'ask', maxRunsPerTarget: 3, maxRunning: 2 } });
        await engine.start();
        now += 2 * 60_000;
        await engine.tick();
        const { id } = await lastRun();
        const run = async () => (await store.runState()).runs.find(item => item.id === id);
        now += 13 * 3600_000;
        hostWait = WAIT;
        expect(await engine.approve(id)).toBe(true);
        await vi.waitFor(async () => expect(await run()).toMatchObject({ status: 'held', detail: WAIT, heldSince: now }));
        hostWait = undefined;
        now += 30_000;
        await engine.tick();
        expect((await run())?.status).toBe('done');
    });
});

describe('HeadlessEngine pull requests of a host', () => {
    const REPO = 'sw-ssh://build-1/home/me/src/api';
    const WORKTREE = 'sw-ssh://build-1/home/me/wt/fix';
    const failCi = async () => {
        const watcher = new HeadlessEngine({
            store,
            settings: async () => settings,
            places: async () => [{ repo: REPO, worktree: { path: WORKTREE, branch: 'fix-login', isMain: false } }],
            agents,
            hosts,
            checkHostRepo,
            http: async () => ({ status: 200, statusText: 'OK', body: '', truncated: false }),
            notify: (title, body) => notes.push(`${title}: ${body}`),
            now: () => now
        });
        const actions = [{ type: 'sendToAgent' as const, prompt: 'CI failed on {{pr.title}}' }];
        await store.save(automation({ id: 'fix-ci', trigger: { type: 'ci.failed' }, binding: { repos: [REPO] }, actions }));
        await watcher.start();
        await watcher.onSummaries({ [REPO]: { 'fix-login': summary('PENDING') } });
        await watcher.onSummaries({ [REPO]: { 'fix-login': summary('FAILURE') } });
        await watcher.stop();
        return (await store.runState()).runs[0];
    };

    it('fails the run with the reason when the "origin" remote is a different repository', async () => {
        checkHostRepo.mockRejectedValue(new Error('The "origin" remote is org/private.'));
        expect(await failCi()).toMatchObject({ status: 'failed', detail: expect.stringContaining('org/private') });
        expect(checkHostRepo).toHaveBeenCalledWith(WORKTREE, REPO, 'https://github.com/o/r/pull/7');
        expect(agents.prompts).toEqual([]);
    });

    it('sends the prompt when the remote is the saved repository', async () => {
        expect((await failCi()).status).toBe('done');
        expect(agents.prompts).toHaveLength(1);
    });
});

describe('HeadlessEngine checks of a host', () => {
    it('gives the log to the agent, and not to an HTTP request', async () => {
        const REPO = 'sw-ssh://build-1/home/me/src/api';
        const WORKTREE = 'sw-ssh://build-1/home/me/wt/fix';
        const bodies: (string | undefined)[] = [];
        const list = vi.fn(async () => [{ id: 1, name: 'build', conclusion: 'failure', isActions: true, url: 'https://ci/1' }] as CheckRun[]);
        const watcher = new HeadlessEngine({
            store,
            settings: async () => settings,
            places: async () => [{ repo: REPO, worktree: { path: WORKTREE, branch: 'fix-login', isMain: false } }],
            agents,
            hosts,
            checkHostRepo,
            http: async request => {
                bodies.push(request.body);
                return { status: 200, statusText: 'OK', body: '', truncated: false };
            },
            checks: { list, saveLog: async () => '/logs/1.log', readLog: async () => 'secret-host.internal refused' },
            notify: (title, body) => notes.push(`${title}: ${body}`),
            now: () => now
        });
        await store.save(
            automation({
                id: 'fix-ci',
                trigger: { type: 'ci.failed' },
                binding: { repos: [REPO] },
                actions: [
                    { type: 'sendToAgent', prompt: '{{checks}}' },
                    { type: 'http', method: 'POST', url: 'https://example.com', body: '{{checks}}' },
                    { type: 'notify', title: 'CI', body: '{{checks}}' }
                ]
            })
        );
        await watcher.start();
        await watcher.onSummaries({ [REPO]: { 'fix-login': summary('PENDING') } });
        await watcher.onSummaries({ [REPO]: { 'fix-login': summary('FAILURE') } });
        await watcher.stop();
        expect(list).toHaveBeenCalledWith(WORKTREE, REPO, 'abc', 'https://github.com/o/r/pull/7');
        expect(agents.prompts).toEqual([expect.objectContaining({ prompt: expect.stringContaining('secret-host.internal') })]);
        expect(bodies).toEqual(['- "build": the details are at https://ci/1']);
        expect(notes).toEqual(['CI: - "build": the details are at https://ci/1']);
    });
});

describe('sessionBusy', () => {
    it('uses the hook state, else the time of the last output', () => {
        expect(sessionBusy(session({ agentState: 'working' }), 100_000)).toBe(true);
        expect(sessionBusy(session({ agentState: 'idle' }), 100_000)).toBe(false);
        expect(sessionBusy(session({ lastActiveAt: 95_000 }), 100_000)).toBe(true);
        expect(sessionBusy(session({ lastActiveAt: 80_000 }), 100_000)).toBe(false);
    });
});
