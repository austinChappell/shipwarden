import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_HOST_SETTINGS } from '@shared/hosts';
import type { RemoteProject, RemoteWorktree } from '@shared/remote';
import { DEFAULT_SETTINGS } from '@shared/settings';
import type { TerminalSession } from '@shared/terminal';
import type { Worktree } from '@shared/worktrees';
import { agentOf, checkOf, checksByWorktree, RemoteSnapshotBuilder } from './remote-snapshot';

const now = 1_000_000;
const session: TerminalSession = { id: 's1', title: 'Claude Code', cwd: '/w/a', worktreePath: '/w/a', isAgent: true, exited: false };

describe('agentOf', () => {
    it('gives the reason why the agent does not work', () => {
        expect(agentOf({ ...session, agentState: 'waiting', agentWaitFor: 'permission' }, undefined, now).reason).toBe('Waiting for a permission prompt');
        expect(agentOf({ ...session, agentState: 'done' }, 'PENDING', now).reason).toBe('Waiting for CI');
        expect(agentOf({ ...session, agentState: 'done' }, 'FAILURE', now).reason).toBe('CI failed. Waiting for your reply');
        expect(agentOf({ ...session, agentState: 'exited', exited: true, exitCode: 1 }, undefined, now).reason).toBe('The process stopped with an error');
    });

    it('sends no reason while the agent works', () => {
        expect(agentOf({ ...session, agentState: 'working' }, 'FAILURE', now)).not.toHaveProperty('reason');
    });
});

describe('checksByWorktree', () => {
    it('finds the checks of the pull request of a session worktree', () => {
        const pullRequest = { number: 1, url: 'u', isDraft: false, reviewDecision: null };
        const projects: RemoteProject[] = [
            {
                id: 'p',
                name: 'Work',
                repos: [
                    {
                        path: '/code/api',
                        name: 'api',
                        worktrees: [
                            { path: '/w/a', name: 'a', isMain: false, pullRequest: { ...pullRequest, checks: 'PENDING' } },
                            { path: '/w/b', name: 'b', isMain: false, pullRequest: { ...pullRequest, checks: null } },
                            { path: '/w/c', name: 'c', isMain: false }
                        ]
                    }
                ]
            }
        ];
        const checks = checksByWorktree(projects);
        expect(checkOf(checks, session)).toBe('PENDING');
        expect(checkOf(checks, { ...session, worktreePath: '/w/b' })).toBeNull();
        expect(checkOf(checks, { ...session, worktreePath: '/w/c' })).toBeUndefined();
        expect(checkOf(checks, { ...session, worktreePath: undefined })).toBeUndefined();
    });
});

describe('RemoteSnapshotBuilder', () => {
    const REMOTE = 'sw-ssh://build-1/home/me/api';
    const worktree = (path: string, branch: string): Worktree => ({ path, branch, head: 'abc', isMain: false, isBare: false }) as Worktree;

    it('adds the worktrees and the agents of an SSH host with the host name, also when the host does not answer', async () => {
        let mode: 'ok' | 'fail' | 'hang' = 'ok';
        const onHost = <T>(value: T): Promise<T> =>
            mode === 'ok' ? Promise.resolve(value) : mode === 'fail' ? Promise.reject(new Error('offline')) : new Promise(() => undefined);
        const builder = new RemoteSnapshotBuilder({
            projects: async () => ({ activeId: 'p', projects: [{ id: 'p', name: 'Work', repos: ['/code/web', REMOTE] }] }),
            settings: async () => DEFAULT_SETTINGS,
            taskLinks: async () => ({}),
            worktrees: repo => (repo === REMOTE ? onHost([worktree(`${REMOTE}-fix`, 'fix')]) : Promise.resolve([worktree('/code/web', 'main')])),
            pullRequests: repo => (repo === REMOTE ? onHost({}) : Promise.resolve({})),
            sessions: async () => [{ ...session, cwd: `${REMOTE}-fix`, worktreePath: `${REMOTE}-fix` }],
            hosts: async () => [
                { config: { id: 'build-1', alias: 'build', displayName: 'Build server', settings: DEFAULT_HOST_SETTINGS }, connection: 'connected' }
            ],
            hostAnswerMs: 20
        });
        for (mode of ['ok', 'fail', 'hang'] as const) {
            const { projects, agents } = await builder.build();
            const [web, api] = projects[0].repos;
            expect(web).not.toHaveProperty('host');
            expect(web.worktrees).toHaveLength(1);
            expect(api).toMatchObject({ name: 'api', host: 'Build server', worktrees: [{ path: `${REMOTE}-fix`, name: 'fix' }] });
            expect(agents[0].worktreePath).toBe(api.worktrees[0].path);
        }
    });

    it('gives the worktrees of a host across the move of its connection between the app and the helper', async () => {
        const list = vi.fn(async (): Promise<Worktree[]> => Promise.reject(new Error('offline')));
        const builder = new RemoteSnapshotBuilder({
            projects: async () => ({ activeId: 'p', projects: [{ id: 'p', name: 'Work', repos: [REMOTE] }] }),
            settings: async () => DEFAULT_SETTINGS,
            taskLinks: async () => ({}),
            worktrees: list,
            pullRequests: async () => ({}),
            sessions: async () => [],
            hosts: async () => []
        });
        const snapshot = (worktrees: RemoteWorktree[]) => ({
            projects: [{ id: 'p', name: 'Work', repos: [{ path: REMOTE, name: 'api', worktrees }] }],
            agents: []
        });
        const worktrees = async (from: Promise<{ projects: RemoteProject[] }>) => (await from).projects[0].repos[0].worktrees.map(item => item.path);
        const fix = `${REMOTE}-fix`;
        // Nothing is known yet.
        expect(await worktrees(builder.merge(snapshot([])))).toEqual([]);
        // The app is open. Then it closes, and the helper is not connected to the host yet.
        expect(await worktrees(builder.merge(snapshot([{ path: fix, branch: 'fix', name: 'fix', isMain: false }])))).toEqual([fix]);
        expect(await worktrees(builder.build())).toEqual([fix]);
        // The app opens again, and it is not connected to the host yet.
        const filled = await builder.merge(snapshot([]));
        expect(filled.projects[0].repos[0].worktrees).toEqual([{ path: fix, branch: 'fix', name: 'fix', isMain: false }]);
    });
});
