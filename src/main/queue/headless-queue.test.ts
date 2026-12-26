import { mkdtemp, rm } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    AgentStartError,
    addToQueue,
    changeQueueSettings,
    EMPTY_QUEUE,
    MAX_START_ATTEMPTS,
    START_GRACE_MS,
    type QueueItem,
    type QueueState
} from '@shared/task-queue';
import type { Task } from '@shared/tasks';
import type { TerminalSession } from '@shared/terminal';
import { HOST_PLACE_MS } from '@shared/host-wait';
import { HeadlessQueue } from './headless-queue';
import { QueueStore } from './queue-store';

const NOW = 1_700_000_000_000;

function task(id: string): Task {
    return { id, key: id.toUpperCase(), title: `Task ${id}`, status: { id: 'open', name: 'Open', category: 'todo' }, description: `Do ${id}.` };
}

function queueOf(ids: string[], maxRunning: number, finishWhen: 'idle' | 'pullRequest' = 'idle'): QueueState {
    let state = changeQueueSettings(EMPTY_QUEUE, { maxRunning, finishWhen, idleMinutes: 1 });
    for (const [index, id] of ids.entries()) {
        state = addToQueue(state, { connectionId: 'c1', pluginId: 'local', task: task(id), repoPath: '/repo' }, id, NOW + index).state;
    }
    return state;
}

let folder: string;
let store: QueueStore;
let now: number;
let sessions: TerminalSession[];
let started: string[];
let fail: Set<string>;
/** The tasks whose worktree is ready, but whose agent does not start. */
let failAgent: Set<string>;
let queue: HeadlessQueue;
/** True while the SSH hosts are offline. */
let offline: boolean;
let starts: { branch?: string; reuse?: boolean }[];
let checkNewBranch: (repoPath: string, branch: string) => Promise<void>;
const REMOTE = 'sw-ssh://build-1/home/me/src/api';
const hostWait = async (path: string) => (offline && path === REMOTE ? 'Waiting for the host.' : undefined);

beforeEach(async () => {
    folder = await mkdtemp(path.join(os.tmpdir(), 'headless-queue-'));
    store = new QueueStore(path.join(folder, 'task-queue.json'));
    now = NOW;
    sessions = [];
    started = [];
    fail = new Set();
    failAgent = new Set();
    offline = false;
    starts = [];
    checkNewBranch = async () => undefined;
    queue = new HeadlessQueue({
        store,
        sessions: async () => sessions,
        summaries: () => ({}),
        hosts: { wait: hostWait, down: hostWait },
        taskBranch: async item => `${item.id}-branch`,
        checkNewBranch: (repoPath, branch) => checkNewBranch(repoPath, branch),
        startTask: async (item: QueueItem, branch, reuse) => {
            starts.push({ branch, reuse });
            if (item.repoPath === REMOTE && fail.has(item.id)) offline = true;
            if (fail.has(item.id)) throw new Error('git refused the branch.');
            if (failAgent.has(item.id)) throw new AgentStartError(new Error('The agent stopped at its start.'), branch ?? `${item.id}-local`);
            started.push(item.id);
            const session: TerminalSession = {
                id: `s-${item.id}`,
                title: 'Claude Code',
                cwd: `/wt/${item.id}`,
                worktreePath: `/wt/${item.id}`,
                isAgent: true,
                cols: 120,
                rows: 32,
                exited: false,
                lastActiveAt: now,
                agentState: 'working'
            };
            sessions.push(session);
            return { worktree: { path: `/wt/${item.id}`, branch: item.id }, session };
        },
        now: () => now
    });
});

afterEach(async () => {
    await queue.stop();
    await rm(folder, { recursive: true, force: true });
});

describe('HeadlessQueue', () => {
    it('starts the queued items up to the limit and saves the state', async () => {
        await store.save(queueOf(['a', 'b', 'c'], 2));
        await queue.start();
        await queue.tick();
        expect(started).toEqual(['a', 'b']);
        const saved = await new QueueStore(path.join(folder, 'task-queue.json')).get();
        expect(saved.items.map(item => item.status)).toEqual(['running', 'running', 'queued']);
        expect(saved.items[0]).toMatchObject({ worktreePath: '/wt/a', branch: 'a', sessionId: 's-a' });
    });

    it('starts the next item when an agent was idle for the idle time', async () => {
        await store.save(queueOf(['a', 'b'], 1));
        await queue.start();
        await queue.tick();
        expect(started).toEqual(['a']);
        sessions[0] = { ...sessions[0], agentState: 'idle', agentStateAt: now };
        now += 61_000;
        await queue.tick();
        expect(started).toEqual(['a', 'b']);
        const state = await store.get();
        expect(state.items.find(item => item.id === 'a')).toMatchObject({ status: 'done', finishReason: 'The agent was idle for 1 minute.' });
    });

    it('does not count a missing agent as exited just after its start', async () => {
        let state = queueOf(['a', 'b'], 1);
        state = {
            ...state,
            items: state.items.map(item => (item.id === 'a' ? { ...item, status: 'running', sessionId: 'gone', startedAt: NOW - 10 * START_GRACE_MS } : item))
        };
        await store.save(state);
        await queue.start();
        await queue.tick();
        expect(started).toEqual([]);
        now += START_GRACE_MS;
        await queue.tick();
        expect(started).toEqual(['b']);
    });

    it('records a failed start and keeps the item for a retry', async () => {
        fail.add('a');
        await store.save(queueOf(['a'], 1));
        await queue.start();
        await queue.tick();
        const [item] = (await store.get()).items;
        expect(item).toMatchObject({ status: 'queued', attempts: 1, error: 'git refused the branch.' });
    });

    it('puts a start that did not end back in the queue', async () => {
        let state = queueOf(['a'], 1);
        state = { ...state, items: state.items.map(item => ({ ...item, status: 'starting' })) };
        await store.save(state);
        fail.add('a');
        await queue.start();
        const [item] = (await store.get()).items;
        expect(item).toMatchObject({ status: 'queued', error: 'ShipWarden stopped during the start.' });
    });

    it('lists the repositories of running items in the pull request mode', async () => {
        await store.save(queueOf(['a', 'b'], 1, 'pullRequest'));
        await queue.start();
        expect(await queue.reposToWatch()).toEqual([]);
        await queue.tick();
        expect(await queue.reposToWatch()).toEqual(['/repo']);
    });
});

describe('HeadlessQueue on an SSH host', () => {
    /** The first task is on the host, and the others are on this Mac. */
    const mixed = (ids: string[], maxRunning: number) => {
        const state = queueOf(ids, maxRunning);
        return { ...state, items: state.items.map(item => (item.id === 'a' ? { ...item, repoPath: REMOTE } : item)) };
    };
    const itemA = async () => (await store.get()).items.find(item => item.id === 'a');

    it('starts the other tasks while the host is offline, and the task of the host after the connect', async () => {
        offline = true;
        await store.save(mixed(['a', 'b'], 2));
        await queue.start();
        await queue.tick();
        expect(started).toEqual(['b']);
        offline = false;
        await queue.tick();
        expect(started).toEqual(['b', 'a']);
        expect(starts).toEqual([
            { branch: undefined, reuse: false },
            { branch: 'a-branch', reuse: false }
        ]);
    });

    it('tries again with the same branch when the host goes down during the start', async () => {
        fail.add('a');
        await store.save(mixed(['a'], 1));
        await queue.start();
        await queue.tick();
        expect(await itemA()).toMatchObject({ status: 'queued', attempts: 0, startBranch: 'a-branch' });
        fail.clear();
        offline = false;
        now += 10 * 60_000;
        await queue.tick();
        expect(starts.at(-1)).toEqual({ branch: 'a-branch', reuse: true });
        expect((await itemA())?.status).toBe('running');
    });

    it('never uses a worktree that was there before the first start', async () => {
        checkNewBranch = async () => {
            throw new Error('The branch "a-branch" already has a worktree.');
        };
        await store.save(mixed(['a'], 1));
        await queue.start();
        await queue.tick();
        now += 10 * 60_000;
        await queue.tick();
        const item = await itemA();
        expect(item).toMatchObject({ status: 'queued', attempts: 2, error: 'The branch "a-branch" already has a worktree.' });
        expect(item?.startBranch).toBeUndefined();
        expect(starts).toEqual([]);
    });

    it('keeps no branch when the link is down before the check of the branch', async () => {
        checkNewBranch = async () => {
            offline = true;
            throw new Error('The link closed.');
        };
        await store.save(mixed(['a'], 1));
        await queue.start();
        await queue.tick();
        const item = await itemA();
        expect(item).toMatchObject({ status: 'queued', attempts: 0 });
        expect(item?.startBranch).toBeUndefined();
        expect(starts).toEqual([]);
        // The next try checks the branch again, and does not use an older worktree.
        checkNewBranch = async () => undefined;
        offline = false;
        now += 10 * 60_000;
        await queue.tick();
        expect(starts).toEqual([{ branch: 'a-branch', reuse: false }]);
    });

    it('counts a failed start and keeps the error when the host answers', async () => {
        failAgent = new Set(['a']);
        await store.save(mixed(['a'], 1));
        await queue.start();
        for (let attempt = 0; attempt < MAX_START_ATTEMPTS; attempt += 1) {
            await queue.tick();
            now += 10 * 60_000;
        }
        expect(await itemA()).toMatchObject({ status: 'failed', attempts: MAX_START_ATTEMPTS, error: 'The agent stopped at its start.' });
    });

    it('uses the worktree again when only the agent did not start, on a host and on this Mac', async () => {
        failAgent = new Set(['a', 'b']);
        await store.save(mixed(['a', 'b'], 2));
        await queue.start();
        await queue.tick();
        const failed = (await store.get()).items;
        expect(failed.find(item => item.id === 'a')).toMatchObject({ attempts: 1, startBranch: 'a-branch', error: 'The agent stopped at its start.' });
        expect(failed.find(item => item.id === 'b')).toMatchObject({ attempts: 1, startBranch: 'b-local', error: 'The agent stopped at its start.' });
        failAgent.clear();
        now += 10 * 60_000;
        await queue.tick();
        expect(starts.slice(2)).toEqual([
            { branch: 'a-branch', reuse: true },
            { branch: 'b-local', reuse: true }
        ]);
        expect(started).toEqual(['a', 'b']);
    });

    it('uses the worktree of a start that the last process did not end', async () => {
        const state = mixed(['a'], 1);
        await store.save({ ...state, items: state.items.map(item => ({ ...item, status: 'starting' as const, startBranch: 'a-branch' })) });
        await queue.start();
        now += 10 * 60_000;
        await queue.tick();
        expect(starts).toEqual([{ branch: 'a-branch', reuse: true }]);
        expect((await itemA())?.status).toBe('running');
    });

    it('starts a task of this Mac when the host of a running task is away for a long time', async () => {
        await store.save(mixed(['a', 'b'], 1));
        await queue.start();
        await queue.tick();
        offline = true;
        await queue.tick();
        expect(started).toEqual(['a']);
        for (let waited = 0; waited < HOST_PLACE_MS; waited += 30_000) {
            now += 30_000;
            await queue.tick();
        }
        expect(started).toEqual(['a', 'b']);
        expect((await itemA())?.status).toBe('running');
    });

    it('does not finish a running task while its host is offline or connected just now', async () => {
        await store.save(mixed(['a'], 1));
        await queue.start();
        await queue.tick();
        expect((await itemA())?.status).toBe('running');
        now += 10 * START_GRACE_MS;
        offline = true;
        sessions.length = 0;
        await queue.tick();
        expect((await itemA())?.status).toBe('running');
        offline = false;
        now += 1000;
        await queue.tick();
        expect((await itemA())?.status).toBe('running');
        now += 10 * START_GRACE_MS;
        await queue.tick();
        expect(await itemA()).toMatchObject({ status: 'done' });
    });
});
