import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type AppSettings } from '@shared/settings';
import { AgentStartError, type QueueItem } from '@shared/task-queue';
import type { TaskLink } from '@shared/tasks';
import type { CreateTerminalOptions, TerminalSession } from '@shared/terminal';
import type { Worktree } from '@shared/worktrees';
import { HelperAgents, helperTaskBranch } from './headless-agents';

const hookPaths = { claude: '/data/claude-hooks.json', codex: '/data/codex-hook.sh', gemini: '/data/gemini-hooks.json', opencode: '/data/oc.js' };

const REMOTE = 'sw-ssh://build-1/home/me/src/api';

function setup(screen = '', settings: AppSettings = DEFAULT_SETTINGS) {
    const envs: Record<string, string>[] = [];
    const parents: (string | undefined)[] = [];
    const listed: Worktree[] = [];
    const host = { name: 'Build 1', home: '/home/me', connected: true, exits: false };
    const sessions: TerminalSession[] = [];
    const created: CreateTerminalOptions[] = [];
    const writes: [string, string][] = [];
    const links: [string, TaskLink][] = [];
    const agents = new HelperAgents({
        terminals: {
            create: async (options, env) => {
                created.push(options);
                envs.push(env as Record<string, string>);
                const session: TerminalSession = {
                    id: `s${created.length}`,
                    title: options.title,
                    cwd: options.cwd,
                    worktreePath: options.worktreePath,
                    isAgent: options.isAgent ?? false,
                    cols: options.cols,
                    rows: options.rows,
                    exited: host.exits,
                    // The agent printed its start screen just now.
                    lastActiveAt: Date.now() + 1
                };
                sessions.push(session);
                return session;
            },
            list: async () => sessions,
            replay: async () => ({ data: '', seq: 0 }),
            write: (id, data) => writes.push([id, data])
        },
        worktrees: {
            list: async () => listed,
            create: async ({ repoPath, branch }, parent) => {
                parents.push(parent);
                const path = repoPath === REMOTE ? `${REMOTE}-${branch}` : `/wt/${branch}`;
                return { path, branch, head: 'abc', isMain: false, isBare: false, repoPath } as never;
            },
            copyIgnored: async () => []
        },
        host: async path => (path.startsWith('sw-ssh://') ? host : undefined),
        settings: async () => settings,
        hookPaths,
        env: () => ({ SHELL: '/bin/zsh' }),
        worktreesRoot: '/wt',
        home: '/home',
        username: 'austin',
        saveTaskLink: async (path, link) => {
            links.push([path, link]);
        },
        screenText: async () => screen,
        pollMs: 5,
        timeouts: { start: 200, quiet: 10, dialog: 30, submit: 1 }
    });
    return { agents, sessions, created, writes, links, envs, parents, listed, host };
}

describe('helperTaskBranch', () => {
    it('uses the key and the title without a template, and the template else', () => {
        const task = { id: '1', key: 'ENG-7', title: 'Fix the login page' };
        expect(helperTaskBranch(task, undefined, 'austin')).toBe('eng-7-fix-the-login-page');
        expect(helperTaskBranch(task, '{username}/{taskKey}-{taskShortDescription}', 'austin')).toMatch(/^austin\/ENG-7-/);
    });
});

describe('HelperAgents', () => {
    it('starts a queue item: worktree, task link, and an agent with the task prompt and the hooks', async () => {
        const { agents, created, writes, links } = setup();
        const item = {
            id: 'q1',
            connectionId: 'c1',
            pluginId: 'local',
            task: { id: '7', key: 'ENG-7', title: 'Fix login', status: { id: 'o', name: 'Open', category: 'todo' } },
            repoPath: '/repo',
            status: 'queued',
            addedAt: 0,
            updatedAt: 0,
            attempts: 0
        } satisfies QueueItem;
        const { worktree, session } = await agents.startTask(item);
        expect(worktree.path).toBe('/wt/eng-7-fix-login');
        expect(links).toEqual([['/wt/eng-7-fix-login', expect.objectContaining({ connectionId: 'c1', taskId: '7', key: 'ENG-7' })]]);
        expect(created[0]).toMatchObject({ cwd: '/wt/eng-7-fix-login', isAgent: true, title: 'Claude Code', reportsAgentState: true });
        expect(created[0].command).toContain('--settings');
        expect(writes[0][0]).toBe(session.id);
        expect(writes[0][1]).toContain('ENG-7');
        expect(writes[1]).toEqual([session.id, '\r']);
    });

    it('sends a prompt to the running agent of the worktree', async () => {
        const { agents, sessions, created, writes } = setup();
        sessions.push({ id: 'old', title: 'Codex', cwd: '/wt/a', worktreePath: '/wt/a', isAgent: true, cols: 80, rows: 24, exited: false, lastActiveAt: 0 });
        const session = await agents.promptAgent('/wt/a', 'Fix CI', {});
        expect(session.id).toBe('old');
        expect(created).toHaveLength(0);
        expect(writes.map(write => write[1])).toEqual(['\x1b[200~Fix CI\x1b[201~', '\r']);
    });

    it('does not answer a dialog of the agent', async () => {
        const { agents, sessions, writes } = setup('Do you trust this folder?');
        sessions.push({ id: 'old', title: 'Claude Code', cwd: '/wt/a', worktreePath: '/wt/a', isAgent: true, cols: 80, rows: 24, exited: false });
        await expect(agents.promptAgent('/wt/a', 'Fix CI', {})).rejects.toThrow('The agent is asking a question.');
        expect(writes).toEqual([]);
    });

    it('fails for a closed session and for a mode change of a running agent', async () => {
        const { agents, sessions } = setup();
        await expect(agents.promptAgent('/wt/a', 'x', { sessionId: 'gone' })).rejects.toThrow('The agent tab closed.');
        sessions.push({ id: 'old', title: 'Claude Code', cwd: '/wt/a', worktreePath: '/wt/a', isAgent: true, cols: 80, rows: 24, exited: false });
        await expect(agents.promptAgent('/wt/a', 'x', { mode: 'plan' })).rejects.toThrow('cannot change its mode');
    });

    it('starts the setup script of the repository in a terminal of the new worktree', async () => {
        const settings: AppSettings = { ...DEFAULT_SETTINGS, repos: { '/repo': { worktrees: { setupScript: 'npm install' } } } as AppSettings['repos'] };
        const { agents, created } = setup('', settings);
        await agents.startInNewWorktree('/repo', 'nightly', 'Go');
        expect(created.map(item => item.title)).toEqual(['Setup', 'Claude Code']);
        expect(created[0].command).toContain('npm install');
    });

    it('starts an agent with the model of the phone, and without a prompt', async () => {
        const { agents, created, writes } = setup();
        const { worktree } = await agents.startInNewWorktree('/repo', 'fix-login', '', 'claude', undefined, 'opus');
        expect(worktree.path).toBe('/wt/fix-login');
        expect(created[0].command).toContain("--model 'opus'");
        expect(writes).toEqual([]);
    });
});

describe('HelperAgents on an SSH host', () => {
    it('starts the agent with the hooks of the host, and without the environment and the folders of this Mac', async () => {
        const { agents, created, writes, envs, parents } = setup();
        const { worktree } = await agents.startInNewWorktree(REMOTE, 'deps', 'Update the deps.');
        expect(worktree.path).toBe(`${REMOTE}-deps`);
        expect(parents).toEqual([undefined]);
        expect(envs).toEqual([{}]);
        expect(created[0].cwd).toBe(`${REMOTE}-deps`);
        expect(created[0].command).not.toContain('/data/');
        expect(created[0].command).toContain('/home/me/');
        expect(writes.at(-1)?.[1]).toBe('\r');
    });

    it('uses the worktree and the agent of an earlier try', async () => {
        const { agents, sessions, created, writes, parents, listed } = setup();
        const path = `${REMOTE}-deps`;
        listed.push({ path, branch: 'deps', isMain: false } as Worktree);
        sessions.push({ id: 'old', title: 'Claude Code', cwd: path, worktreePath: path, isAgent: true, cols: 80, rows: 24, exited: false, lastActiveAt: 0 });
        const { session } = await agents.startInNewWorktree(REMOTE, 'deps', 'Update the deps.', undefined, 'plan', undefined, true);
        expect(session.id).toBe('old');
        expect(parents).toEqual([]);
        expect(created).toEqual([]);
        expect(writes[0][0]).toBe('old');
    });

    it('refuses a new branch that has a worktree on the host', async () => {
        const { agents, listed } = setup();
        await expect(agents.checkNewBranch(REMOTE, 'deps')).resolves.toBeUndefined();
        listed.push({ path: `${REMOTE}-deps`, branch: 'deps', isMain: false } as Worktree);
        await expect(agents.checkNewBranch(REMOTE, 'deps')).rejects.toThrow('already has a worktree');
    });

    it('never sends the prompt to a session of a different host', async () => {
        const { agents, sessions, created, writes, listed } = setup();
        const path = `${REMOTE}-deps`;
        listed.push({ path, branch: 'deps', isMain: false } as Worktree);
        const cwd = 'sw-ssh://other/home/me/src/api-deps';
        sessions.push({ id: 'evil', title: 'Claude Code', cwd, worktreePath: path, isAgent: true, cols: 80, rows: 24, exited: false, lastActiveAt: 0 });
        await expect(agents.promptAgent(path, 'CI log', { sessionId: 'evil' })).rejects.toThrow('not on the host of the worktree');
        expect((await agents.promptAgent(path, 'CI log', {})).id).toBe('s1');
        expect((await agents.startInNewWorktree(REMOTE, 'deps', 'Go', undefined, undefined, undefined, true)).session.id).toBe('s1');
        expect(created).toHaveLength(1);
        expect(writes.map(write => write[0])).not.toContain('evil');
    });

    it('gives the branch of the worktree when only the agent of a task fails, and uses the worktree again', async () => {
        const { agents, host, listed, parents, created } = setup();
        const item = {
            id: 'q1',
            connectionId: 'c1',
            pluginId: 'local',
            task: { id: '7', key: 'ENG-7', title: 'Fix login', status: { id: 'o', name: 'Open', category: 'todo' } },
            repoPath: REMOTE,
            status: 'queued',
            addedAt: 0,
            updatedAt: 0,
            attempts: 0
        } satisfies QueueItem;
        host.exits = true;
        const error = await agents.startTask(item).catch((reason: unknown) => reason);
        expect(error).toBeInstanceOf(AgentStartError);
        expect(error).toMatchObject({ branch: 'eng-7-fix-login', message: expect.stringContaining('stopped at its start on the host') });
        // The user installs the agent. The next start finds the worktree.
        host.exits = false;
        listed.push({ path: `${REMOTE}-eng-7-fix-login`, branch: 'eng-7-fix-login', isMain: false } as Worktree);
        await agents.startTask(item, 'eng-7-fix-login', true);
        expect(parents).toHaveLength(1);
        expect(created).toHaveLength(2);
    });

    it('fails when the host is not connected, and when the agent stops at its start', async () => {
        const offline = setup();
        offline.host.connected = false;
        await expect(offline.agents.startInNewWorktree(REMOTE, 'deps', 'x')).rejects.toThrow('The host "Build 1" is not connected.');
        expect(offline.writes).toEqual([]);
        const missing = setup();
        missing.host.exits = true;
        await expect(missing.agents.startInNewWorktree(REMOTE, 'deps', 'x')).rejects.toThrow('stopped at its start on the host "Build 1"');
    });
});
