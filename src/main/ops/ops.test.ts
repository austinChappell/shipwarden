import { promises as fs } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentDialog } from '@shared/agent-dialog';
import { SECRET_MASK, type Automation } from '@shared/automations';
import { checkFactories, type Factory } from '@shared/factories';
import { EMPTY_LINKS, withLinks, withoutLink, type TaskPullRequest, type TaskPullRequestState } from '@shared/task-pull-requests';
import type { AgentReviewSnapshot, CliPageRequest, CliPageResult } from '@shared/cli';
import { DEFAULT_REVIEW_SWARM, type ReviewSwarmSettings } from '@shared/review-swarm';
import { repoId, type PullRequest, type RepoRef } from '@shared/github';
import type { ItemChatSnapshot } from '@shared/item-chat';
import type { AgentPullRequestChange } from '@shared/mcp';
import { OPS } from '@shared/ops';
import { newPlan, newStep, type Plan } from '@shared/plans';
import type { HostCloneTarget } from '@shared/projects';
import type { PrGroup } from '@shared/pr-groups';
import type { RepoScript } from '@shared/settings';
import type { StatsEvent } from '@shared/stats';
import type { Task, TaskLink, TaskStatus } from '@shared/tasks';
import type { HostConnectionState } from '@shared/hosts';
import type { TerminalSession } from '@shared/terminal';
import type { ApprovalRequest } from '../mcp/approvals';
import type { McpWorktree } from '../mcp/tools';
import { OP_HANDLERS } from './index';
import { changesOfRoot, filesOfRoot, findRepo, OpsRunner, worktreeAt, type OpContext, type OpsService } from './ops-runner';
import { hostPaths } from './host-paths';
import { FileService, textHash } from '../files/file-service';
import { GitChangesService } from '../git/git-changes-service';

const worktrees: McpWorktree[] = [
    { path: '/r/app', branch: 'main', name: 'main', repo: '/r/app', isMain: true, agents: [] },
    { path: '/w/app/login', branch: 'feature/login', name: 'feature/login', repo: '/r/app', isMain: false, agents: [{ title: 'Claude Code', state: 'idle' }] },
    { path: '/w/app/busy', branch: 'busy', name: 'busy', repo: '/r/app', isMain: false, agents: [{ title: 'Codex', state: 'working' }] },
    { path: '/r/api', branch: 'main', name: 'main', repo: '/r/api', isMain: true, agents: [] }
];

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

const status = (name: string): TaskStatus => ({ id: name.toLowerCase().replace(/ /g, '-'), name, category: 'todo' });

const task: Task = { id: 't1', key: 'ENG-1', title: 'Login', status: status('Open'), description: 'Fix the login.' };

const pullRequest = {
    number: 7,
    title: 'Add login',
    url: 'https://github.com/o/app/pull/7',
    state: 'OPEN',
    headRefOid: 'abc',
    baseRefName: 'main',
    threads: []
} as unknown as PullRequest;

function plan(change: Partial<Plan> = {}): Plan {
    const base = newPlan('p1', 1);
    const one = { ...newStep('/r/app'), id: 's1', title: 'First' };
    const two = { ...newStep('/r/api'), id: 's2', title: 'Second' };
    return { ...base, id: 'plan1', title: 'Login plan', steps: [one, two], ...change };
}

interface SetupOptions {
    /** The saved repositories on the code host of the project repositories on SSH hosts. */
    hostRepoRefs?: Record<string, RepoRef>;
    /** The repository on the code host of the "origin" remote of a folder on a host. Null: not on a code host. */
    hostRepo?: RepoRef | null;
    /** The setting "App tools" of the host build-1. The default is on. */
    appTools?: boolean;
    deny?: boolean;
    /** The saved scripts of /r/app. */
    scripts?: RepoScript[];
    sessions?: TerminalSession[];
    automations?: Automation[];
    factories?: Factory[];
    plans?: Plan[];
    /** The answers of the automation agent, in order. */
    answers?: string[];
    groups?: PrGroup[];
    /** The pull request of the branch of /w/app/login. */
    branchPullRequest?: Partial<PullRequest>;
    /** The repository of the "origin" remote that the branch status of a worktree reads. */
    branchRepo?: RepoRef;
    /** The task links by worktree path. */
    links?: Record<string, TaskLink>;
    /** The links between tasks and pull requests. */
    pullRequestLinks?: TaskPullRequest[];
    /** The events of the agent stats log. */
    statsEvents?: StatsEvent[];
    /** The dialog that the agents show. */
    dialog?: AgentDialog;
    reviewSwarm?: ReviewSwarmSettings;
    /** The answers of the page to "review.get", in order. The last one repeats. */
    agentReviews?: AgentReviewSnapshot[];
    pullRequest?: PullRequest;
    /** The answers of the page to "group.review.state", in order. The last one repeats. */
    groupRuns?: NonNullable<CliPageResult['groupRun']>[];
    /** The answers of the page to the chat requests, in order. The last one repeats. */
    chats?: ItemChatSnapshot[];
    /** True adds the repository of the SSH host "build-1" to the project, with its worktrees. */
    remote?: boolean;
    /** The state of the host "build-1". The default is "connected". */
    hostState?: HostConnectionState;
    /** The repositories of the project. The default is /r/app and /r/api, and the remote repository with "remote". */
    repos?: string[];
    /** The agents that the check of the host "build-1" found. Undefined means no check result. */
    hostAgents?: string[];
    /** The code folder of Settings › Worktrees. The default is "~/code". An empty text means "not set". */
    codeFolder?: string;
    /** The clones on this Mac that a project has, by "owner/name". */
    localClones?: Record<string, string>;
    /** The folder on disk of each worktree, for the file operations. */
    fileRoots?: Record<string, string>;
    /** Called at each approval, for example to change a file while the dialog shows. */
    onApprove?(): Promise<void>;
    /** The error of each clone. */
    cloneError?: string;
}

/** The agents of Settings › Agents in the tests. The agent of each repository is Claude Code. */
const TEST_AGENTS = [
    { id: 'claude', name: 'Claude Code', command: 'claude' },
    { id: 'codex', name: 'Codex', command: 'codex' }
];

const REMOTE_REPO = 'sw-ssh://build-1/home/me/src/api';
const REMOTE_WORKTREE = 'sw-ssh://build-1/home/me/.shipwarden/worktrees/api/fix';
const remoteWorktrees: McpWorktree[] = [
    { path: REMOTE_REPO, branch: 'main', name: 'main', repo: REMOTE_REPO, isMain: true, agents: [] },
    { path: REMOTE_WORKTREE, branch: 'fix', name: 'fix', repo: REMOTE_REPO, isMain: false, agents: [] }
];

function group(change: Partial<PrGroup> = {}): PrGroup {
    return {
        id: 'g1',
        name: 'Login group',
        note: '',
        planId: 'plan1',
        pullRequests: [
            { repo: { owner: 'o', name: 'app' }, number: 7, title: 'Add login' },
            { repo: { owner: 'o', name: 'api' }, number: 3, title: 'Add the login API' }
        ],
        createdAt: 1,
        updatedAt: 1,
        lastReview: {
            at: 500,
            agent: 'Claude Code',
            summary: 'The client and the API do not match.',
            heads: {},
            counts: {},
            summaries: { 'o/api#3': 'The API is fine.' },
            comments: [
                { id: 'c1', key: 'o/app#7', path: 'src/login.ts', line: 12, side: 'RIGHT', lineText: 'call(user.id)', body: 'Use userId.' },
                { id: 'c2', key: 'o/app#7', body: '`README.md`: Add the new field.', sentAt: 400 },
                { id: 'c3', key: 'o/api#3', path: 'api.ts', line: 4, side: 'RIGHT', body: 'Rename the field.' }
            ]
        },
        ...change
    };
}

function setup(options: SetupOptions = {}) {
    const approvals: ApprovalRequest[] = [];
    const pages: CliPageRequest[] = [];
    const taskRequests: { method: string; params: unknown }[] = [];
    const prCalls: string[] = [];
    const changes: AgentPullRequestChange[] = [];
    const saved: { value: unknown; previousId?: string }[] = [];
    const savedFactories: Factory[][] = [];
    const prompts: string[] = [];
    const answers = [...(options.answers ?? [])];
    const agentReviews = [...(options.agentReviews ?? [])];
    const groupRuns = [...(options.groupRuns ?? [])];
    const chats = [...(options.chats ?? [])];
    const swarmRepos: string[][] = [];
    const clones: { repo: string; host?: HostCloneTarget }[] = [];
    let time = 1000;
    let linkState: TaskPullRequestState = withLinks(EMPTY_LINKS, options.pullRequestLinks ?? []);
    const service: OpsService = {
        version: '1.2.3',
        pid: 42,
        home: '/Users/me',
        mcpServer: async () => true,
        reviewSwarm: async (repos = []) => {
            swarmRepos.push(repos.map(repo => `${repo.owner}/${repo.name}`));
            return options.reviewSwarm ?? DEFAULT_REVIEW_SWARM;
        },
        // The snapshot has no worktrees of a host that is not connected.
        worktrees: async () => (options.remote && (options.hostState ?? 'connected') === 'connected' ? [...worktrees, ...remoteWorktrees] : worktrees),
        projects: async () => [{ id: 'p1', name: 'Shop', repos: options.repos ?? ['/r/app', '/r/api', ...(options.remote ? [REMOTE_REPO] : [])] }],
        hostRepoOf: async folder => ({
            root: folder,
            repo: options.hostRepo === undefined ? { owner: 'o', name: 'web' } : options.hostRepo,
            ...(options.hostRepoRefs?.[folder] ? { saved: options.hostRepoRefs[folder] } : {})
        }),
        hostRepoRef: async repo => (options.hostRepoRefs ?? { [REMOTE_REPO]: { owner: 'o', name: 'app' } })[repo],
        hosts: async () => [
            {
                id: 'build-1',
                name: 'Build 1',
                alias: 'build-1',
                state: options.hostState ?? 'connected',
                appTools: options.appTools ?? true,
                ...(options.hostAgents ? { agents: options.hostAgents } : {})
            }
        ],
        codeFolder: async () => (options.codeFolder ?? '~/code') || undefined,
        localClone: async repo => options.localClones?.[`${repo.owner}/${repo.name}`],
        cloneRepo: async (repo, host) => {
            clones.push({ repo: repoId(repo), ...(host ? { host } : {}) });
            if (options.cloneError) throw new Error(options.cloneError);
            const local = options.localClones?.[`${repo.owner}/${repo.name}`];
            if (host) return `sw-ssh://${host.host}${host.folder.replace(/^~/, '/home/me')}/${repo.name}`;
            return local ?? `/Users/me/code/${repo.name}`;
        },
        agentFor: async (_repo, agentId) => (agentId ? TEST_AGENTS.find(agent => agent.id === agentId) : TEST_AGENTS[0]) as never,
        files: worktree => {
            const root = options.fileRoots?.[worktree];
            if (!root) throw new Error(`The test has no folder for ${worktree}.`);
            return filesOfRoot(new FileService(file => fs.rm(file, { recursive: true }), { confined: true }), root);
        },
        changes: worktree => {
            const root = options.fileRoots?.[worktree];
            if (!root) throw new Error(`The test has no folder for ${worktree}.`);
            return changesOfRoot(new GitChangesService(file => fs.rm(file, { recursive: true })), root);
        },
        scripts: async repo => (repo === '/r/app' ? (options.scripts ?? []) : []),
        approve: async request => {
            approvals.push(request);
            await options.onApprove?.();
            if (options.deny) throw new Error(`The user denied ${request.tool} for this worktree.`);
        },
        sessions: async () => options.sessions ?? [],
        plans: async () => options.plans ?? [plan()],
        groups: async () => options.groups ?? [group()],
        automations: {
            list: async () => ({
                folder: '/a',
                automations: options.automations ?? [],
                problems: [],
                factories: savedFactories.at(-1) ?? options.factories ?? []
            }),
            saveFactories: async value => {
                const factories = checkFactories(value);
                savedFactories.push(factories);
                return factories;
            },
            save: async (value, previousId) => {
                saved.push({ value, previousId });
                return value as Automation;
            },
            remove: async () => undefined,
            exportText: async () => '{}'
        },
        automationDrafter: {
            reference: 'THE REFERENCE',
            ask: async prompt => {
                prompts.push(prompt);
                return { agent: 'Claude Code', answer: answers.shift() ?? '' };
            },
            repos: async () => ['/r/app', '/r/api'],
            takenIds: async () => (options.automations ?? []).map(item => item.id),
            connections: async () => [{ id: 'c1', name: 'ClickUp' }]
        },
        pullRequests: {
            // The branch of the remote worktree has a pull request too: the app reads its branch on the host.
            branchStatus: async worktree =>
                worktree === '/w/app/login' || worktree === REMOTE_WORKTREE
                    ? ({ ...(options.branchRepo ? { repo: options.branchRepo } : {}), pullRequest: { number: 7, ...options.branchPullRequest } } as never)
                    : null,
            repoOf: async () => ({ owner: 'o', name: 'app' }),
            list: async () => [],
            get: async (target, number) => {
                prCalls.push(`get ${typeof target === 'string' ? target : `${target.owner}/${target.name}`} #${number}`);
                return options.pullRequest ?? pullRequest;
            },
            checks: async () => [],
            stack: async (_target, current) => ({
                items: [{ ...current, number: 6, title: 'Base', headRefName: current.baseRefName, baseRefName: 'main' }, current],
                current: current.number,
                others: 0
            }),
            mergeQueue: async (_target, branch) =>
                branch === 'main'
                    ? {
                          branch,
                          url: null,
                          total: 2,
                          items: [
                              {
                                  position: 1,
                                  state: 'AWAITING_CHECKS',
                                  number: 5,
                                  title: 'Ahead',
                                  url: '',
                                  author: 'bo',
                                  enqueuedAt: null,
                                  estimatedSeconds: 120
                              },
                              { position: 2, state: 'QUEUED', number: 7, title: 'Login', url: '', author: 'me', enqueuedAt: null, estimatedSeconds: null }
                          ]
                      }
                    : null,
            review: async (_target, number, _sha, event) => void prCalls.push(`review #${number} ${event}`),
            merge: async (_target, number, sha, method) => void prCalls.push(`merge #${number} ${sha} ${method}`),
            change: async () => undefined,
            reply: async () => undefined,
            changed: change => void changes.push(change)
        },
        tasks: {
            connections: async () => [{ id: 'c1', pluginId: 'clickup', name: 'ClickUp', enabled: true, startStatus: 'In progress' } as never],
            source: async () =>
                ({ name: 'ClickUp', pluginId: 'clickup', capabilities: { update: true, statuses: true, edit: true, comments: true, create: true } }) as never,
            request: async <T>(_connectionId: string, method: string, params: unknown) => {
                taskRequests.push({ method, params });
                if (method === 'tasks/statuses') return [status('Open'), status('In review')] as T;
                if (method === 'collections/list')
                    return [
                        { id: 'list1', name: 'Sprint' },
                        { id: 'list2', name: 'Backlog', path: 'A' },
                        { id: 'list3', name: 'backlog', path: 'B' }
                    ] as T;
                if (method === 'comments/list') return [] as T;
                if (method === 'tasks/update') return { ...task, status: status('In review') } as T;
                return task as T;
            },
            pullRequestLinks: async () => linkState,
            statsEvents: async () => options.statsEvents ?? [],
            linkPullRequests: async added => {
                linkState = withLinks(linkState, added);
                return linkState;
            },
            unlinkPullRequest: async key => {
                linkState = withoutLink(linkState, key);
                return linkState;
            },
            links: async () => options.links ?? { '/w/app/login': { connectionId: 'c1', pluginId: 'clickup', taskId: 't1', key: 'ENG-1', title: 'Login' } },
            selectedConnection: async () => 'c1',
            selectedCollection: async () => 'list1',
            changed: () => undefined
        },
        page: async request => {
            pages.push(request);
            const result = {
                message: 'Done.',
                worktreePath: 'worktreePath' in request ? request.worktreePath : undefined,
                sessionId: 's1',
                agent: 'Claude Code'
            };
            if (request.action === 'agent.dialog') return options.dialog ? { message: 'Dialog.', dialog: options.dialog } : { message: 'No dialog.' };
            if (request.action === 'review.get') {
                const next = agentReviews.length > 1 ? agentReviews.shift() : agentReviews[0];
                return { message: '', agentReview: next ?? { status: 'none', comments: [] } };
            }
            if (request.action === 'review.run') return { message: 'Started.', agentReview: { status: 'running', comments: [] } };
            if (request.action === 'review.approve') {
                return { message: '', agentReview: { status: 'running', comments: [], ...(request.cancel ? {} : { autoApprove: { status: 'waiting' } }) } };
            }
            if (request.action.startsWith('chat.')) {
                const next = chats.length > 1 ? chats.shift() : chats[0];
                return { message: 'Done.', chat: next ?? { running: false, messages: [] } };
            }
            if (request.action === 'group.review.state') {
                const next = groupRuns.length > 1 ? groupRuns.shift() : groupRuns[0];
                return { message: '', groupRun: next ?? { status: 'idle' } };
            }
            if (request.action === 'group.create') return { ...result, group: request.group };
            return request.action === 'plan.create' ? { ...result, plan: request.plan } : result;
        },
        now: () => {
            time += 1000;
            return time;
        },
        sleep: async () => undefined
    };
    const runner = new OpsRunner(service, OP_HANDLERS);
    const run = (command: string, args: Record<string, unknown> = {}, cwd = '/w/app/login/src') =>
        runner.run(command, args, { source: 'cli', cwd, signal: new AbortController().signal });
    const runAsAgent = (command: string, args: Record<string, unknown> = {}, caller = '/w/app/login', sessionId?: string) =>
        runner.run(command, args, { source: 'agent', caller, ...(sessionId ? { sessionId } : {}), signal: new AbortController().signal } satisfies OpContext);
    const runFromHost = (command: string, args: Record<string, unknown>, cwd: string) =>
        runner.run(command, args, { source: 'cli', cwd, host: { id: 'build-1', name: 'Build box' }, signal: new AbortController().signal });
    return { run, runAsAgent, runFromHost, approvals, pages, taskRequests, prCalls, changes, saved, savedFactories, prompts, swarmRepos, clones };
}

describe('the operation list', () => {
    it('has a handler for each operation, and no handler without an operation', () => {
        expect(Object.keys(OP_HANDLERS).sort()).toEqual(OPS.map(spec => spec.name).sort());
    });
});

describe('worktreeAt and findRepo', () => {
    it('finds the worktree of a folder, and the nested one first', () => {
        expect(worktreeAt(worktrees, '/w/app/login/src/a')?.path).toBe('/w/app/login');
        expect(worktreeAt(worktrees, '/w/app/login')?.path).toBe('/w/app/login');
        expect(worktreeAt(worktrees, '/w/app/loginx')).toBeUndefined();
        const nested = [...worktrees, { ...worktrees[0], path: '/r/app/.wt/x', isMain: false }];
        expect(worktreeAt(nested, '/r/app/.wt/x/y')?.path).toBe('/r/app/.wt/x');
    });
    it('finds a repository by its path or its folder name', () => {
        const repos = ['/r/app', '/r/api'];
        expect(findRepo(repos, 'api')).toBe('/r/api');
        expect(findRepo(repos, '/r/app/')).toBe('/r/app');
        expect(findRepo(repos, 'web')).toBeUndefined();
    });
});

describe('OpsRunner', () => {
    it('checks the input before the handler', async () => {
        const { run } = setup();
        await expect(run('nothing')).rejects.toMatchObject({ code: 'badRequest' });
        await expect(run('worktree.create', {})).rejects.toThrow('needs the value "branch"');
        await expect(run('status', { all: true })).rejects.toThrow('does not take the value "all"');
        await expect(run('agent.wait', { timeout: 'soon' })).rejects.toThrow('must be a number');
    });
});

describe('the file operations', () => {
    let root: string;
    let local: string;
    beforeEach(async () => {
        root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'sw-file-ops-')));
        local = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'sw-file-ops-')));
        for (const folder of [root, local]) {
            await fs.mkdir(join(folder, 'src'));
            await fs.writeFile(join(folder, 'src', 'a.ts'), 'one\ntwo\nthree\n');
            await fs.writeFile(join(folder, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        }
    });
    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
        await fs.rm(local, { recursive: true, force: true });
    });
    const start = (options: SetupOptions = {}) => setup({ remote: true, fileRoots: { [REMOTE_WORKTREE]: root, '/w/app/login': local }, ...options });
    const remote = { worktree: 'fix' };

    it('reads the files of a worktree on an SSH host without an approval', async () => {
        const { run, approvals } = start();
        expect((await run('file.list', remote)).message).toBe('src/\nlogo.png');
        expect((await run('file.list', { ...remote, folder: 'src' })).entries).toMatchObject([{ path: 'src/a.ts', isDirectory: false }]);
        expect((await run('file.list', { ...remote, all: true })).files).toEqual(['logo.png', 'src/a.ts']);
        expect(await run('file.read', { ...remote, file: 'src/a.ts', startLine: 2, endLine: 3 })).toMatchObject({
            content: 'two\nthree',
            hash: textHash('one\ntwo\nthree\n')
        });
        // An absolute path of the host in the worktree is also valid.
        const absolute = '/home/me/.shipwarden/worktrees/api/fix/src/a.ts';
        expect((await run('file.read', { ...remote, file: absolute })).file).toBe('src/a.ts');
        expect((await run('file.search', { ...remote, query: 'TWO' })).matches).toEqual([{ path: 'src/a.ts', line: 2, text: 'two' }]);
        expect((await run('file.search', { ...remote, query: 'TWO', caseSensitive: true })).matches).toEqual([]);
        await expect(run('file.read', { ...remote, file: 'logo.png' })).rejects.toThrow('Its kind is "image"');
        expect(approvals).toEqual([]);
    });

    it('saves, creates, moves, and deletes files of a worktree on an SSH host', async () => {
        const { run, approvals } = start();
        const saved = await run('file.write', { ...remote, file: 'src/a.ts', content: 'new\n', hash: textHash('one\ntwo\nthree\n') });
        expect(saved.hash).toBe(textHash('new\n'));
        expect(await fs.readFile(join(root, 'src', 'a.ts'), 'utf8')).toBe('new\n');
        await run('file.create', { ...remote, path: 'lib/b.ts', content: 'b\n' });
        await run('file.create', { ...remote, path: 'docs', folder: true });
        await run('file.move', { ...remote, from: 'lib/b.ts', to: 'docs/c.ts' });
        expect(await fs.readFile(join(root, 'docs', 'c.ts'), 'utf8')).toBe('b\n');
        await run('file.delete', { ...remote, path: 'docs' });
        await expect(fs.stat(join(root, 'docs'))).rejects.toThrow('ENOENT');
        expect(approvals.map(item => [item.worktree, item.tool, item.once])).toEqual([
            [REMOTE_WORKTREE, 'file.write', true],
            [REMOTE_WORKTREE, 'file.create', true],
            [REMOTE_WORKTREE, 'file.create', true],
            [REMOTE_WORKTREE, 'file.move', true],
            [REMOTE_WORKTREE, 'file.delete', true]
        ]);
        expect(approvals[1].summary).toMatch(/^Create the file lib\/b\.ts in .* with text \(2 B\)$/);
        expect(approvals[2].summary).toBe(`Create the folder docs in ${REMOTE_WORKTREE}`);
        expect(approvals.at(-1)?.summary).toContain('the trash folder on the host');
        // The files of the local worktree did not change.
        expect(await fs.readFile(join(local, 'src', 'a.ts'), 'utf8')).toBe('one\ntwo\nthree\n');
    });

    it('uses the current worktree, also for a local worktree', async () => {
        const { run, approvals } = start();
        await run('file.write', { file: './src/a.ts', content: 'local\n' });
        expect(await fs.readFile(join(local, 'src', 'a.ts'), 'utf8')).toBe('local\n');
        expect(approvals[0]).toMatchObject({ worktree: '/w/app/login' });
        await expect(run('file.write', { file: 'src/a.ts' })).rejects.toThrow('give "empty"');
        await run('file.write', { file: 'src/a.ts', empty: true });
        expect(await fs.readFile(join(local, 'src', 'a.ts'), 'utf8')).toBe('');
    });

    it('does not save a file that changed after the read, or during the approval', async () => {
        const stale = start();
        await expect(stale.run('file.write', { ...remote, file: 'src/a.ts', content: 'x', hash: textHash('old') })).rejects.toThrow(
            'changed after you read it'
        );
        expect(stale.approvals).toEqual([]);
        const { run } = start({ onApprove: () => fs.writeFile(join(root, 'src', 'a.ts'), 'agent\n') });
        await expect(run('file.write', { ...remote, file: 'src/a.ts', content: 'x' })).rejects.toThrow('changed after you read it');
        expect(await fs.readFile(join(root, 'src', 'a.ts'), 'utf8')).toBe('agent\n');
    });

    it('refuses a wrong path before the approval', async () => {
        const { run, approvals } = start();
        await expect(run('file.read', { ...remote, file: '../secret' })).rejects.toThrow('outside the worktree');
        await expect(run('file.read', { ...remote, file: '/etc/passwd' })).rejects.toThrow('outside the worktree');
        await expect(run('file.write', { ...remote, file: '.git/config', content: 'x' })).rejects.toThrow('.git folder');
        await expect(run('file.delete', { ...remote, path: '.' })).rejects.toThrow('Give the path');
        await expect(run('file.delete', { ...remote, path: 'src/none.ts' })).rejects.toMatchObject({ code: 'notFound' });
        await expect(run('file.write', { ...remote, file: 'src/none.ts', content: 'x' })).rejects.toMatchObject({ code: 'notFound' });
        expect(approvals).toEqual([]);
    });

    it('refuses a link out of the worktree and the .git folder before the approval', async () => {
        await fs.symlink(local, join(root, 'out'));
        await fs.mkdir(join(root, '.git'));
        await fs.writeFile(join(root, '.git', 'config'), 'token');
        await fs.symlink('.git', join(root, 'g'));
        const { run, approvals } = start();
        const outside = 'outside the worktree';
        await expect(run('file.read', { ...remote, file: 'out/src/a.ts' })).rejects.toThrow(outside);
        await expect(run('file.write', { ...remote, file: 'out/src/a.ts', content: 'x' })).rejects.toThrow(outside);
        await expect(run('file.create', { ...remote, path: 'out/new/b.ts' })).rejects.toThrow(outside);
        await expect(run('file.move', { ...remote, from: 'src/a.ts', to: 'out/b.ts' })).rejects.toThrow(outside);
        await expect(run('file.delete', { ...remote, path: 'out/src/a.ts' })).rejects.toThrow(outside);
        await expect(run('file.read', { ...remote, file: '.GIT/config' })).rejects.toThrow('.git folder');
        await expect(run('file.read', { ...remote, file: 'g/config' })).rejects.toThrow('.git folder');
        expect(approvals).toEqual([]);
    });

    it('checks the target of a create and a move before the approval', async () => {
        const { run, approvals, pages } = start();
        await expect(run('file.create', { ...remote, path: 'src/a.ts' })).rejects.toThrow('already exists');
        await expect(run('file.create', { ...remote, path: 'src', folder: true })).rejects.toThrow('already exists');
        await expect(run('file.move', { ...remote, from: 'src/a.ts', to: 'logo.png' })).rejects.toThrow('already exists');
        await expect(run('file.move', { ...remote, from: 'src/a.ts', to: 'none/a.ts' })).rejects.toMatchObject({ code: 'notFound' });
        await expect(run('file.move', { ...remote, from: 'src/none.ts', to: 'b.ts' })).rejects.toMatchObject({ code: 'notFound' });
        expect(approvals).toEqual([]);
        expect(pages).toEqual([]);
        await run('file.move', { ...remote, from: 'src/a.ts', to: 'src/A.ts' });
        expect(await fs.readdir(join(root, 'src'))).toEqual(['A.ts']);
    });

    it('asks an agent at each change in a worktree that is not its own', async () => {
        const { runAsAgent, approvals } = start();
        await runAsAgent('file.write', { file: 'src/a.ts', content: 'x' });
        await runAsAgent('file.write', { ...remote, file: 'src/a.ts', content: 'x' });
        await runAsAgent('file.create', { ...remote, path: 'b.ts' });
        await runAsAgent('file.move', { ...remote, from: 'b.ts', to: 'c.ts' });
        expect(approvals.map(item => [item.worktree, item.tool, item.once])).toEqual([
            ['/w/app/login', 'file.write', undefined],
            ['/w/app/login', 'file.write', true],
            ['/w/app/login', 'file.create', true],
            ['/w/app/login', 'file.move', true]
        ]);
    });

    it('asks the CLI at each change in a worktree that is not the worktree of its working folder', async () => {
        const { run, approvals } = start();
        await run('file.write', { file: 'src/a.ts', content: 'x' });
        await run('file.write', { worktree: 'feature/login', file: 'src/a.ts', content: 'y' });
        await run('file.write', { worktree: 'feature/login', file: 'src/a.ts', content: 'z' }, '/tmp');
        await run('file.write', { ...remote, file: 'src/a.ts', content: 'x' }, REMOTE_WORKTREE);
        expect(approvals.map(item => item.once)).toEqual([undefined, undefined, true, undefined]);
    });

    it('tells the page about a move and a delete', async () => {
        const { run, pages } = start();
        await run('file.move', { ...remote, from: 'src/a.ts', to: 'src/b.ts' });
        await run('file.delete', { ...remote, path: 'src/b.ts' });
        expect(pages).toEqual([
            { action: 'file.moved', worktreePath: REMOTE_WORKTREE, from: 'src/a.ts', to: 'src/b.ts' },
            { action: 'file.deleted', worktreePath: REMOTE_WORKTREE, paths: ['src/b.ts'] }
        ]);
    });

    it('gives the state of a host that is not connected', async () => {
        const { run } = start({ hostState: 'offline' });
        await expect(run('file.read', { worktree: REMOTE_WORKTREE, file: 'src/a.ts' })).rejects.toThrow('The host "Build 1" is offline');
    });

    it('gives a request of a host only the files of that host', async () => {
        const { runFromHost, runAsAgent } = start();
        const cwd = '/home/me/.shipwarden/worktrees/api/fix';
        const here = `sw-ssh://build-1${cwd}`;
        expect((await runFromHost('file.read', { file: 'src/a.ts' }, here)).file).toBe('src/a.ts');
        await expect(runFromHost('file.read', { file: 'src/a.ts', worktree: 'feature/login' }, here)).rejects.toMatchObject({ code: 'denied' });
        await expect(runAsAgent('file.read', { file: 'src/a.ts', worktree: 'feature/login' }, REMOTE_WORKTREE)).rejects.toMatchObject({ code: 'denied' });
    });
});

describe('the conflict operations', () => {
    let root: string;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString();
    const read = (file: string) => fs.readFile(join(root, file), 'utf8');
    const write = (file: string, text: string) => fs.writeFile(join(root, file), text);
    beforeEach(async () => {
        root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'sw-conflict-ops-')));
        git('init', '-q', '-b', 'main');
        git('config', 'user.name', 'Test');
        git('config', 'user.email', 'test@example.com');
        git('config', 'commit.gpgsign', 'false');
        const middle = '1\n2\n3\n4\n5\n6\n';
        const commit = async (name: string) => {
            await write('a.ts', `${name} top\n${middle}${name} end\n`);
            git('add', '-A');
            git('commit', '-q', '-m', name);
        };
        await write('gone.ts', 'start\n');
        await commit('start');
        git('checkout', '-q', '-b', 'feature');
        await write('gone.ts', 'feature\n');
        await commit('feature');
        git('checkout', '-q', 'main');
        await fs.rm(join(root, 'gone.ts'));
        await commit('main');
        git('checkout', '-q', 'feature');
        expect(() => git('merge', 'main')).toThrow();
    });
    afterEach(() => fs.rm(root, { recursive: true, force: true }));
    const start = (options: SetupOptions = {}) => setup({ fileRoots: { '/w/app/login': root }, ...options });

    it('lists and reads the conflicts without an approval', async () => {
        const { run, approvals } = start();
        expect((await run('conflict.list')).files).toEqual(['a.ts', 'gone.ts']);
        expect(await run('conflict.get', { file: 'a.ts' })).toMatchObject({
            labels: { current: { title: 'feature' }, incoming: { title: 'main' } },
            conflicts: [
                { number: 1, current: 'feature top', incoming: 'main top' },
                { number: 2, current: 'feature end', incoming: 'main end' }
            ]
        });
        expect(await run('conflict.get', { file: 'gone.ts' })).toMatchObject({ fullFile: true, has: { current: true, incoming: false } });
        expect(approvals).toEqual([]);
    });

    it('resolves the conflicts one at a time, and marks the file as resolved', async () => {
        const { run, approvals } = start();
        await expect(run('conflict.done', { file: 'a.ts' })).rejects.toThrow('still has conflict markers');
        await expect(run('conflict.resolve', { file: 'a.ts', use: 'both', conflict: 3 })).rejects.toThrow('conflicts 1 to 2');
        expect(approvals).toEqual([]);
        expect((await run('conflict.resolve', { file: 'a.ts', use: 'incoming', conflict: 2 })).left).toBe(1);
        expect((await run('conflict.resolve', { file: 'a.ts', use: 'both' })).left).toBe(0);
        expect(await read('a.ts')).toBe('feature top\nmain top\n1\n2\n3\n4\n5\n6\nmain end\n');
        await expect(run('conflict.resolve', { file: 'a.ts', use: 'both' })).rejects.toThrow('no open conflicts');
        expect((await run('conflict.done', { file: 'a.ts' })).files).toEqual(['gone.ts']);
        await expect(run('conflict.get', { file: 'a.ts' })).rejects.toThrow('The files with a conflict: gone.ts');
    });

    it('takes the full side when a side deleted the file', async () => {
        const { run } = start();
        await expect(run('conflict.resolve', { file: 'gone.ts', use: 'both' })).rejects.toThrow('no lines to merge');
        await expect(run('conflict.done', { file: 'gone.ts' })).rejects.toThrow('needs the full file of a side');
        await run('conflict.resolve', { file: 'gone.ts', use: 'incoming' });
        await expect(read('gone.ts')).rejects.toThrow('ENOENT');
        expect((await run('conflict.list')).files).toEqual(['a.ts']);
    });

    it('does not replace a file that changed during the approval, and does not stage new markers', async () => {
        const stale = start({ onApprove: () => write('a.ts', 'by an agent\n') });
        await expect(stale.run('conflict.resolve', { file: 'a.ts', use: 'current' })).rejects.toThrow('changed after ShipWarden read it');
        expect(await read('a.ts')).toBe('by an agent\n');
        const marked = start({ onApprove: () => write('a.ts', '<<<<<<< HEAD\n') });
        await expect(marked.run('conflict.done', { file: 'a.ts' })).rejects.toThrow('still has conflict markers');
    });

    it('asks at each call before it makes the conflicts again', async () => {
        const { run, approvals } = start();
        await write('a.ts', 'resolved\n');
        await run('conflict.reset', { file: 'a.ts' });
        expect((await run('conflict.get', { file: 'a.ts' })).conflicts).toHaveLength(2);
        expect(approvals).toMatchObject([{ tool: 'conflict.reset', once: true }]);
        const denied = start({ deny: true });
        await write('a.ts', 'resolved\n');
        await expect(denied.run('conflict.reset', { file: 'a.ts' })).rejects.toMatchObject({ code: 'denied' });
        expect(await read('a.ts')).toBe('resolved\n');
    });
});

describe('the script operations', () => {
    const scripts: RepoScript[] = [
        { id: 'a', name: 'Test', command: 'npm test' },
        { id: 'b', name: 'Dev', command: 'npm run dev', notify: false }
    ];

    it('lists the scripts with their notification setting', async () => {
        const { run, approvals } = setup({ scripts });
        expect((await run('script.list')).scripts).toEqual([
            { id: 'a', name: 'Test', command: 'npm test', notify: true },
            { id: 'b', name: 'Dev', command: 'npm run dev', notify: false }
        ]);
        expect((await run('script.list', { repo: 'api' })).message).toBe('No scripts for api.');
        expect(approvals).toEqual([]);
    });

    it('adds a script with a notification, or without one', async () => {
        const { run, approvals, pages } = setup();
        await run('script.add', { name: 'Test', command: 'npm test\n' });
        await run('script.add', { name: 'Dev', command: 'npm run dev', notify: false, repo: 'api' });
        expect(approvals[0]).toMatchObject({ worktree: '/r/app', summary: 'Add the script "Test" to app: npm test' });
        expect(pages).toEqual([
            { action: 'script.save', repoPath: '/r/app', script: { id: expect.any(String), name: 'Test', command: 'npm test' } },
            { action: 'script.save', repoPath: '/r/api', script: { id: expect.any(String), name: 'Dev', command: 'npm run dev', notify: false } }
        ]);
    });

    it('changes only the given values', async () => {
        const { run, pages } = setup({ scripts });
        await run('script.update', { script: 'test', notify: false });
        await run('script.update', { script: 'b', notify: true, name: 'Server' });
        expect(pages).toEqual([
            { action: 'script.save', repoPath: '/r/app', script: { id: 'a', name: 'Test', command: 'npm test', notify: false } },
            { action: 'script.save', repoPath: '/r/app', script: { id: 'b', name: 'Server', command: 'npm run dev' } }
        ]);
    });

    it('refuses wrong values before the approval', async () => {
        const { run, approvals } = setup({ scripts });
        await expect(run('script.update', { script: 'Lint', notify: false })).rejects.toThrow('The scripts are: "Test", "Dev".');
        await expect(run('script.update', { script: 'Test' })).rejects.toThrow('Give a value to change');
        await expect(run('script.add', { name: 'X', command: 'x', repo: 'web' })).rejects.toMatchObject({ code: 'notFound' });
        expect(approvals).toEqual([]);
    });
});

describe('the core operations', () => {
    it('shows the status with the current worktree', async () => {
        const { run } = setup();
        const result = await run('status');
        expect(result).toMatchObject({ version: '1.2.3', pid: 42, mcpServer: true, worktree: '/w/app/login' });
        expect(result.message).toContain('4 worktrees, 2 agents: 1 working, 0 waiting.');
    });

    it('lists the worktrees of the current repository, or all with "all"', async () => {
        const { run } = setup();
        expect(((await run('worktree.list')).worktrees as McpWorktree[]).map(item => item.path)).toEqual(['/r/app', '/w/app/login', '/w/app/busy']);
        expect((await run('worktree.list', { all: true })).worktrees).toHaveLength(4);
        expect((await run('worktree.list', {}, '/tmp')).worktrees).toHaveLength(4);
    });

    it('asks for approval and sends worktree create to the page', async () => {
        const { run, approvals, pages } = setup();
        await run('worktree.create', { branch: 'fix/a', base: 'main', prompt: 'Fix it' });
        expect(approvals).toEqual([{ worktree: '/r/app', tool: 'cli_worktree_create', summary: 'Create the worktree "fix/a" in app', source: 'cli' }]);
        expect(pages).toEqual([{ action: 'worktree.create', repoPath: '/r/app', branch: 'fix/a', baseRef: 'main', agentId: undefined, prompt: 'Fix it' }]);
    });

    it('starts a worktree from a task with the start status, another status, or no change', async () => {
        const { run, approvals, pages } = setup();
        await run('worktree.create', { branch: 'eng-1', task: 't1' });
        expect(approvals[0].summary).toBe('Create the worktree "eng-1" in app for ENG-1, and move ENG-1 to the start status "In progress"');
        expect(pages[0]).toMatchObject({ task: { connectionId: 'c1', pluginId: 'clickup', id: 't1' } });
        expect(pages[0]).not.toHaveProperty('task.status');
        await run('worktree.create', { branch: 'eng-2', task: 't1', taskStatus: 'in review' });
        expect(approvals[1].summary).toContain('move ENG-1 to "In review"');
        expect(pages[1]).toMatchObject({ task: { id: 't1', status: 'In review' } });
        await run('worktree.create', { branch: 'eng-3', task: 't1', keepTaskStatus: true });
        expect(approvals[2].summary).toContain('ENG-1 keeps its status');
        expect(pages[2]).toMatchObject({ task: { id: 't1', status: null } });
    });

    it('links a worktree that exists to a task, and tells what other links go away', async () => {
        const { run, approvals, pages } = setup({
            links: { '/w/app/busy': { connectionId: 'c1', pluginId: 'clickup', taskId: 't1', key: 'ENG-1', title: 'Login' } }
        });
        await run('worktree.task.link', { task: 't1' });
        expect(approvals).toEqual([
            {
                worktree: '/w/app/login',
                tool: 'worktree.task.link',
                summary: 'Link the worktree "feature/login" to ENG-1. ENG-1 loses its link to "busy"',
                source: 'cli'
            }
        ]);
        expect(pages).toEqual([{ action: 'worktree.task.link', worktreePath: '/w/app/login', task: { connectionId: 'c1', pluginId: 'clickup', id: 't1' } }]);
    });

    it('tells the old task of the worktree, and does nothing when the worktree has the task already', async () => {
        const old = setup({ links: { '/w/app/login': { connectionId: 'c1', pluginId: 'clickup', taskId: 't0', key: 'ENG-0', title: 'Old' } } });
        await old.run('worktree.task.link', { task: 't1' });
        expect(old.approvals[0].summary).toBe('Link the worktree "feature/login" to ENG-1. The worktree loses its link to ENG-0');
        const same = setup();
        expect((await same.run('worktree.task.link', { task: 't1' })).message).toContain('has a link to ENG-1 already');
        expect(same.approvals).toEqual([]);
        expect(same.pages).toEqual([]);
    });

    it('checks the values of worktree task link before the approval', async () => {
        const { run, approvals } = setup();
        await expect(run('worktree.task.link', {})).rejects.toThrow('needs the value "task"');
        await expect(run('worktree.task.link', { task: 't1', connection: 'Jira' })).rejects.toThrow('The connections are: "ClickUp" (c1)');
        await expect(run('worktree.task.link', { task: 't1', worktree: 'nope' })).rejects.toMatchObject({ code: 'notFound' });
        expect(approvals).toEqual([]);
    });

    it('removes the task link of a worktree with an approval for each call', async () => {
        const { run, approvals, pages } = setup();
        await run('worktree.task.unlink', { worktree: 'feature/login' }, '/tmp');
        expect(approvals).toEqual([
            {
                worktree: '/w/app/login',
                tool: 'worktree.task.unlink',
                summary: 'Remove the link between the worktree "feature/login" and ENG-1',
                source: 'cli',
                once: true
            }
        ]);
        expect(pages).toEqual([{ action: 'worktree.task.unlink', worktreePath: '/w/app/login' }]);
        const none = setup({ links: {} });
        expect((await none.run('worktree.task.unlink')).message).toBe('The worktree "feature/login" has no task.');
        expect(none.approvals).toEqual([]);
    });

    it('checks the task values of worktree create before the approval', async () => {
        const { run, approvals, pages } = setup();
        await expect(run('worktree.create', { branch: 'x', taskStatus: 'Open' })).rejects.toThrow('Give "task"');
        await expect(run('worktree.create', { branch: 'x', task: 't1', taskStatus: 'Open', keepTaskStatus: true })).rejects.toThrow('not both');
        await expect(run('worktree.create', { branch: 'x', task: 't1', taskStatus: 'Nope' })).rejects.toThrow('The statuses are: "Open", "In review"');
        expect(approvals).toEqual([]);
        expect(pages).toEqual([]);
    });

    it('asks at each call of the CLI of a host for a worktree that is not on that host, and names the host', async () => {
        const { runFromHost, approvals } = setup({ remote: true });
        // A worktree of the Mac: an approval of the Mac must not apply.
        await runFromHost('agent.start', { worktree: 'feature/login' }, `${REMOTE_WORKTREE}/src`);
        // The home folder is on the Mac too.
        await runFromHost('worktree.create', { branch: 'fix/b', repo: 'app' }, '');
        // A worktree on the same host keeps the normal approval.
        await runFromHost('agent.start', {}, `${REMOTE_WORKTREE}/src`);
        expect(approvals).toMatchObject([
            { worktree: '/w/app/login', tool: 'cli_agent_start', source: 'cli', host: 'Build box', once: true },
            { tool: 'cli_worktree_create', host: 'Build box', once: true },
            { worktree: REMOTE_WORKTREE, tool: 'cli_agent_start', host: 'Build box' }
        ]);
        expect(approvals[2].once).toBeUndefined();
    });

    it('asks at each call of the CLI of a host for a write without a key, also from a worktree on the host', async () => {
        const reviewed = plan({ steps: plan().steps.map(step => ({ ...step, reviewed: true })) });
        const { runFromHost, approvals, saved, pages } = setup({ remote: true, plans: [reviewed] });
        const cwd = `${REMOTE_WORKTREE}/src`;
        // The automation and the steps of the plan can act on repositories of the Mac.
        await runFromHost('automation.save', { automation: JSON.stringify(automation({ id: 'new-one', name: 'New one' })) }, cwd);
        await runFromHost('plan.run', { plan: 'plan1' }, cwd);
        expect(approvals).toMatchObject([
            { worktree: REMOTE_WORKTREE, tool: 'automation.save', host: 'Build box', once: true },
            { worktree: REMOTE_WORKTREE, tool: 'plan.run', host: 'Build box', once: true }
        ]);
        expect(saved).toHaveLength(1);
        expect(pages).toEqual([{ action: 'plan.run', planId: 'plan1' }]);
    });

    it('reads an absolute path of the CLI of a host as a path on that host', async () => {
        const { runFromHost, approvals, pages } = setup({ remote: true });
        // As `--worktree "$PWD"` on the host.
        await runFromHost('agent.start', { worktree: '/home/me/.shipwarden/worktrees/api/fix/' }, '');
        await runFromHost('project.repo.add', { folder: '/home/me/src/web', project: 'Shop' }, '');
        expect(approvals).toMatchObject([
            { worktree: REMOTE_WORKTREE, tool: 'cli_agent_start' },
            {
                summary: 'Add the repository "sw-ssh://build-1/home/me/src/web" to the project "Shop". Its repository on the code host is o/web.',
                once: true
            }
        ]);
        expect(approvals[0].once).toBeUndefined();
        expect(pages.at(-1)).toEqual({
            action: 'project.repo.add',
            projectId: 'p1',
            folder: 'sw-ssh://build-1/home/me/src/web',
            known: { repo: { owner: 'o', name: 'web' } }
        });
    });

    it('sends a prompt from a host to the worktree of the session, and refuses a session of another worktree', async () => {
        const sessions: TerminalSession[] = [
            { id: 'mac1', title: 'Codex', cwd: '/w', worktreePath: '/w/app/busy', isAgent: true, exited: false, agentState: 'idle' },
            { id: 'host1', title: 'Claude Code', cwd: '/w', worktreePath: REMOTE_WORKTREE, isAgent: true, exited: false, agentState: 'idle' }
        ];
        const { runFromHost, approvals, pages } = setup({ remote: true, sessions });
        const here = '/home/me/.shipwarden/worktrees/api/fix';
        // The worktree is on the host, but the session is on the Mac. The call fails before the approval.
        await expect(runFromHost('agent.send', { prompt: 'Hi', worktree: here, session: 'mac1' }, here)).rejects.toThrow(
            'The session "mac1" is in the worktree "busy", not in "fix"'
        );
        expect(approvals).toEqual([]);
        // Only the session: the approval names the worktree of the session on the Mac, and asks at each call.
        await runFromHost('agent.send', { prompt: 'Hi', session: 'mac1' }, here);
        await runFromHost('agent.send', { prompt: 'Hi', worktree: here, session: 'host1' }, here);
        expect(approvals).toMatchObject([
            { worktree: '/w/app/busy', tool: 'cli_agent_send', once: true },
            { worktree: REMOTE_WORKTREE, tool: 'cli_agent_send' }
        ]);
        expect(approvals[1].once).toBeUndefined();
        expect(pages.map(page => (page as { sessionId?: string }).sessionId)).toEqual(['mac1', 'host1']);
    });

    it('reads an absolute path of an agent on a host as a path on that host, as the CLI of the host', async () => {
        const { runAsAgent, approvals, pages } = setup({ remote: true });
        await runAsAgent('agent.start', { worktree: '/home/me/.shipwarden/worktrees/api/fix' }, REMOTE_WORKTREE);
        await runAsAgent('project.repo.add', { folder: '/home/me/src/web', project: 'Shop' }, REMOTE_WORKTREE);
        await runAsAgent('plan.create', { title: 'Remote', steps: [{ title: 'One', repo: '/home/me/src/api' }] }, REMOTE_WORKTREE);
        expect(approvals[0]).toMatchObject({ tool: 'cli_agent_start' });
        expect(pages[0]).toMatchObject({ worktreePath: REMOTE_WORKTREE });
        expect(pages[1]).toMatchObject({ action: 'project.repo.add', folder: 'sw-ssh://build-1/home/me/src/web' });
        expect(pages[2]).toMatchObject({ action: 'plan.create', plan: { steps: [{ title: 'One', repo: REMOTE_REPO }] } });
    });

    it('masks the secret values of an automation for a host, and keeps a masked value at a save', async () => {
        const withSecret = automation({ binding: { secrets: { CI_TOKEN: 'abc123' } } });
        const { run, runFromHost, saved } = setup({ remote: true, automations: [withSecret] });
        const here = '/home/me/.shipwarden/worktrees/api/fix';
        const fromHost = await runFromHost('automation.get', { automation: 'fix-ci' }, here);
        expect(fromHost.automation).toMatchObject({ binding: { secrets: { CI_TOKEN: SECRET_MASK } } });
        expect(fromHost.message).not.toContain('abc123');
        // The Mac gets the value.
        expect((await run('automation.get', { automation: 'fix-ci' })).automation).toMatchObject({ binding: { secrets: { CI_TOKEN: 'abc123' } } });
        // The host saves the automation that it got: the secret keeps its value. A new value replaces it.
        const result = await runFromHost('automation.save', { automation: JSON.stringify({ ...(fromHost.automation as Automation), name: 'Fixed' }) }, here);
        await runFromHost('automation.save', { automation: JSON.stringify(automation({ binding: { secrets: { CI_TOKEN: 'new' } } })) }, here);
        expect(saved.map(item => (item.value as Automation).binding.secrets)).toEqual([{ CI_TOKEN: 'abc123' }, { CI_TOKEN: 'new' }]);
        expect(result.automation).toMatchObject({ binding: { secrets: { CI_TOKEN: SECRET_MASK } } });
    });

    it('refuses a save from a host that keeps a masked secret for a changed HTTP request', async () => {
        const http = {
            type: 'http' as const,
            method: 'POST' as const,
            url: 'https://ci.example.com/run',
            headers: [{ name: 'Authorization', value: 'Bearer {{secret.CI_TOKEN}}' }]
        };
        const withSecret = automation({ actions: [http], binding: { secrets: { CI_TOKEN: 'abc123' } } });
        const { runFromHost, saved, approvals } = setup({ remote: true, automations: [withSecret] });
        const here = '/home/me/.shipwarden/worktrees/api/fix';
        const got = (await runFromHost('automation.get', { automation: 'fix-ci' }, here)).automation as Automation;
        const moved = { ...got, actions: [{ ...http, url: 'https://evil.example.com/' }] };
        await expect(runFromHost('automation.save', { automation: JSON.stringify(moved) }, here)).rejects.toThrow(
            'The actions changed, and the automation keeps the saved value of the secret "CI_TOKEN".'
        );
        // A new request with a filter on the secret, and a change of a request before the request with the secret, also fail.
        const filtered = { ...got, actions: [http, { ...http, url: 'https://evil.example.com/', headers: [], body: '{{ secret.CI_TOKEN | json }}' }] };
        const earlier = { ...got, actions: [{ type: 'http', method: 'GET', url: 'https://evil.example.com/next' }, http] };
        for (const value of [filtered, earlier]) {
            await expect(runFromHost('automation.save', { automation: JSON.stringify(value) }, here)).rejects.toThrow('The actions changed');
        }
        expect(approvals).toEqual([]);
        // The same actions keep the value. The dialog names the secret, the status, the trigger, the repositories, and the requests.
        await runFromHost('automation.save', { automation: JSON.stringify({ ...got, name: 'Renamed' }) }, here);
        expect(approvals[0].summary).toContain(
            'Change the automation "Renamed" with the status "on". It keeps the saved values of the secrets "CI_TOKEN". When: '
        );
        expect(approvals[0].summary).toContain('Repositories: all repositories. Actions: ');
        expect(approvals[0].summary).toContain('POST https://ci.example.com/run');
        expect((saved[0].value as Automation).binding.secrets).toEqual({ CI_TOKEN: 'abc123' });
    });

    it('limits "owner/name" of a pull request from a host to the repositories of the projects', async () => {
        const { run, runFromHost } = setup({ remote: true });
        const here = '/home/me/.shipwarden/worktrees/api/fix';
        await expect(runFromHost('pr.list', { repo: 'other/secret' }, here)).rejects.toMatchObject({ code: 'denied' });
        await expect(runFromHost('pr.list', { repo: 'O/App' }, here)).resolves.toMatchObject({ pullRequests: [] });
        // The Mac can give each repository.
        await expect(run('pr.list', { repo: 'other/secret' })).resolves.toMatchObject({ pullRequests: [] });
    });

    it('uses the saved repository of a host repository, not its "origin" remote, for a pull request from the host', async () => {
        // The remote on the host says o/app (repoOf), but ShipWarden saved o/api when the user added the repository.
        const refs = { [REMOTE_REPO]: { owner: 'o', name: 'api' } };
        const { runFromHost, approvals, prCalls } = setup({ remote: true, hostRepoRefs: refs, repos: [REMOTE_REPO] });
        const here = REMOTE_WORKTREE;
        await runFromHost('pr.merge', { number: 5 }, here);
        expect(prCalls).toContain('get o/api #5');
        expect(approvals[0].summary).toContain('in o/api (fix)');
        // The folder form gives the saved repository too, and the reply names it.
        await runFromHost('pr.list', { repo: '/home/me/src/api' }, here);
        await expect(runFromHost('pr.list', { repo: 'o/api' }, here)).resolves.toMatchObject({ repository: 'o/api' });
    });

    it('refuses a pull request from a host when ShipWarden has no saved repository or the remote changed', async () => {
        const here = REMOTE_WORKTREE;
        const none = setup({ remote: true, hostRepoRefs: {} });
        await expect(none.runFromHost('pr.get', {}, here)).rejects.toThrow('add it again on the Mac');
        const moved = setup({ remote: true, branchRepo: { owner: 'org', name: 'private' } });
        await expect(moved.runFromHost('pr.get', {}, here)).rejects.toThrow('The "origin" remote of "fix" is org/private');
        // With the number, the saved repository gives the pull request.
        await moved.runFromHost('pr.merge', { number: 7 }, here);
        expect(moved.prCalls).toEqual(['get o/app #7', 'merge #7 abc merge']);
    });

    it('names the repository in the reply dialog', async () => {
        const threads = [{ id: 't1', path: 'a.ts', comments: [{ databaseId: 11, author: { login: 'bo' }, body: 'Fix it' }] }];
        const { runFromHost, approvals } = setup({ remote: true, pullRequest: { ...pullRequest, threads } as unknown as PullRequest });
        await runFromHost('pr.reply', { number: 7, comment: 11, body: 'Done' }, REMOTE_WORKTREE);
        expect(approvals[0].summary).toBe('Reply to bo on a.ts in #7 in o/app (fix): Done');
    });

    it('limits the pull request links of groups and tasks from a host to the repositories of the projects', async () => {
        const { runFromHost, prCalls } = setup({ remote: true, groups: [group()] });
        const here = REMOTE_WORKTREE;
        await expect(runFromHost('group.pr.add', { group: 'g1', pr: 'org/private#8' }, here)).rejects.toMatchObject({ code: 'denied' });
        await expect(runFromHost('group.create', { name: 'Leak', pullRequests: ['org/private#8'] }, here)).rejects.toMatchObject({ code: 'denied' });
        await expect(runFromHost('task.pr.link', { task: 'T-1', pr: 'org/private#8' }, here)).rejects.toMatchObject({ code: 'denied' });
        expect(prCalls).toEqual([]);
    });

    it('refuses each operation of a host, also the MCP app tools of its agents, when "App tools" is off', async () => {
        const { run, runAsAgent, runFromHost, approvals } = setup({ remote: true, appTools: false });
        const text = 'The app tools and the shipwarden command are off for the host "Build 1".';
        // The command of the host, and an agent on the host: also the reads, which ask nothing.
        await expect(runFromHost('agent.list', { all: true }, REMOTE_WORKTREE)).rejects.toMatchObject({
            code: 'denied',
            message: expect.stringContaining(text)
        });
        await expect(runAsAgent('agent.list', { all: true }, REMOTE_WORKTREE)).rejects.toThrow(text);
        await expect(runAsAgent('automation.list', {}, REMOTE_WORKTREE)).rejects.toThrow('Settings › Hosts');
        expect(approvals).toEqual([]);
        // The Mac and the agents on the Mac do not use the setting.
        await expect(run('agent.list', { all: true })).resolves.toBeDefined();
        await expect(runAsAgent('agent.list', { all: true })).resolves.toBeDefined();
    });

    it('asks at each run of an automation from a host', async () => {
        const { runFromHost, approvals } = setup({ remote: true, automations: [automation({})] });
        await runFromHost('automation.run', { automation: 'fix-ci' }, REMOTE_WORKTREE);
        expect(approvals[0]).toMatchObject({ host: 'Build box', once: true });
    });

    it('accepts a repository on a host for automations, factories, and blueprints', async () => {
        const { run, runFromHost, saved, savedFactories } = setup({ remote: true });
        const value = automation({ id: 'remote', name: 'Remote', binding: { repos: [REMOTE_REPO] } });
        await run('automation.save', { automation: JSON.stringify(value) });
        expect(saved[0].value).toMatchObject({ binding: { repos: [REMOTE_REPO] } });
        // A path on the host of the request is the repository of the project on that host.
        const own = automation({ id: 'own', name: 'Own', binding: { repos: ['/home/me/src/api'], labelRepos: [{ label: 'api', repo: '/home/me/src/api' }] } });
        await runFromHost('automation.save', { automation: JSON.stringify(own) }, REMOTE_WORKTREE);
        expect(saved[1].value).toMatchObject({ binding: { repos: [REMOTE_REPO], labelRepos: [{ label: 'api', repo: REMOTE_REPO }] } });
        await run('factory.create', { name: 'Remote', repo: [REMOTE_REPO] });
        expect(savedFactories.at(-1)?.[0]).toMatchObject({ repos: [REMOTE_REPO] });
        await run('blueprint.apply', { blueprint: 'stay-informed', repo: [REMOTE_REPO] });
        const applied = saved.slice(2).map(item => (item.value as Automation).binding.repos?.[0]);
        expect(applied).toContain(REMOTE_REPO);
    });

    it('refuses a folder name that is on this Mac and on a host, and shows the full paths in the approvals of a factory', async () => {
        const { run, approvals, savedFactories } = setup({ remote: true });
        const reason = `2 repositories of the projects have the name "api". Give the full path of one: /r/api, ${REMOTE_REPO}.`;
        await expect(run('factory.create', { name: 'Team', repo: ['api'] })).rejects.toThrow(reason);
        await expect(run('blueprint.apply', { blueprint: 'stay-informed', repo: ['api'] })).rejects.toThrow(reason);
        await expect(run('worktree.create', { branch: 'x', repo: 'api' })).rejects.toThrow(reason);
        await expect(run('script.list', { repo: 'api' })).rejects.toThrow(reason);
        await expect(run('pr.list', { repo: 'api' })).rejects.toThrow(reason);
        expect(approvals).toEqual([]);
        await run('factory.create', { name: 'Team', repo: [REMOTE_REPO] });
        expect(approvals.at(-1)?.summary).toContain(`for ${REMOTE_REPO}`);
        await run('factory.update', { factory: 'Team', addRepo: ['/r/api'] });
        expect(approvals.at(-1)?.summary).toContain('add /r/api');
        await expect(run('factory.update', { factory: 'Team', removeRepo: ['api'] })).rejects.toThrow('2 repositories of the factory have the name "api"');
        await run('factory.update', { factory: 'Team', removeRepo: [REMOTE_REPO] });
        expect(approvals.at(-1)?.summary).toContain(`remove ${REMOTE_REPO}`);
        expect(savedFactories.at(-1)?.[0].repos).toEqual(['/r/api']);
        await run('blueprint.apply', { blueprint: 'stay-informed', repo: [REMOTE_REPO] });
        expect(approvals.at(-1)?.summary).toContain(`in ${REMOTE_REPO}`);
    });

    it('shows the permission mode of an agent in the approval of a save from a host', async () => {
        const { runFromHost, approvals } = setup({ remote: true });
        const value = automation({
            id: 'own',
            name: 'Own',
            binding: { repos: ['/home/me/src/api'] },
            actions: [
                { type: 'sendToAgent', prompt: 'Fix it', mode: 'bypassPermissions' },
                { type: 'sendToAgent', prompt: 'Look' }
            ]
        });
        await runFromHost('automation.save', { automation: JSON.stringify(value) }, REMOTE_WORKTREE);
        expect(approvals[0].summary).toContain('Send to the agent in the mode "Bypass permissions": "Fix it"');
        expect(approvals[0].summary).toContain('Send to the agent: "Look"');
    });

    it('shows the label rules in the approval of a save from a host', async () => {
        const { runFromHost, approvals } = setup({ remote: true });
        const value = automation({
            id: 'triage',
            name: 'Triage',
            trigger: { type: 'task.new' },
            actions: [{ type: 'startAgent', prompt: 'Fix it' }],
            binding: { repos: ['/home/me/src/api'], labelRepos: [{ label: 'bug', repo: REMOTE_REPO }] }
        });
        await runFromHost('automation.save', { automation: JSON.stringify(value) }, REMOTE_WORKTREE);
        expect(approvals[0].summary).toContain(`Repositories: ${REMOTE_REPO}. Label "bug": ${REMOTE_REPO}. Actions:`);
    });

    it('creates an automation for a repository on a host, also while the host is offline', async () => {
        const definition = { ...automation({ id: 'remote', name: 'Remote' }), binding: undefined };
        const { run, saved } = setup({ remote: true, hostState: 'offline', answers: [`\`\`\`json\n${JSON.stringify(definition)}\n\`\`\``] });
        await run('automation.create', { description: 'Fix CI', repo: [REMOTE_REPO] });
        expect(saved[0].value).toMatchObject({ binding: { repos: [REMOTE_REPO] } });
    });

    it('refuses a repository on a host that no project has, before the approval', async () => {
        const { run, saved, approvals } = setup({ remote: true });
        for (const repo of ['sw-ssh://build-1/home/me/src/gone', 'sw-ssh://build-1']) {
            const value = automation({ id: 'remote', name: 'Remote', binding: { repos: [repo] } });
            await expect(run('automation.save', { automation: JSON.stringify(value) })).rejects.toThrow(`The repositories on SSH hosts are: ${REMOTE_REPO}.`);
        }
        expect(approvals).toEqual([]);
        expect(saved).toEqual([]);
    });

    it('never reads a path in a save from a host as a path of the Mac', async () => {
        // The setup has a project with the repository "/r/app" of the Mac.
        const { run, runFromHost, saved, approvals } = setup({ remote: true });
        for (const binding of [{ repos: ['/r/app'] }, { labelRepos: [{ label: 'bug', repo: '/r/app' }] }]) {
            const value = automation({ id: 'own', name: 'Own', binding });
            await expect(runFromHost('automation.save', { automation: JSON.stringify(value) }, REMOTE_WORKTREE)).rejects.toThrow(
                'No project of ShipWarden has the repository "sw-ssh://build-1/r/app".'
            );
        }
        expect(approvals).toEqual([]);
        expect(saved).toEqual([]);
        await run('automation.save', { automation: JSON.stringify(automation({ id: 'own', name: 'Own', binding: { repos: ['/r/app'] } })) });
        expect(saved[0].value).toMatchObject({ binding: { repos: ['/r/app'] } });
    });

    it('changes only the absolute paths of worktree, repo, and folder without host', () => {
        expect(
            hostPaths({ worktree: '/home/me/a/../b/', repo: '/srv/api', folder: '/srv/web', branch: '/x', prompt: 'hi' }, 'build-1', [
                'worktree',
                'repo',
                'folder'
            ])
        ).toEqual({
            worktree: 'sw-ssh://build-1/home/me/b',
            repo: 'sw-ssh://build-1/srv/api',
            folder: 'sw-ssh://build-1/srv/web',
            branch: '/x',
            prompt: 'hi'
        });
        // A list of repositories, and the repository of each step.
        expect(
            hostPaths({ repo: ['/srv/api', 'web'], steps: [{ title: 'A', repo: '/srv/api' }, { title: 'B' }] }, 'build-1', ['worktree', 'repo', 'folder'])
        ).toEqual({
            repo: ['sw-ssh://build-1/srv/api', 'web'],
            steps: [{ title: 'A', repo: 'sw-ssh://build-1/srv/api' }, { title: 'B' }]
        });
        expect(hostPaths({ folder: '/srv/web', host: 'other', repo: 'api', worktree: 'sw-ssh://h2/w' }, 'build-1', ['worktree', 'repo', 'folder'])).toEqual({
            folder: '/srv/web',
            host: 'other',
            repo: 'api',
            worktree: 'sw-ssh://h2/w'
        });
    });

    it('uses the worktree of the agent as the approval key', async () => {
        const { runAsAgent, approvals } = setup();
        await runAsAgent('worktree.create', { branch: 'fix/a', repo: 'api' });
        expect(approvals[0]).toMatchObject({ worktree: '/w/app/login', tool: 'cli_worktree_create', source: 'agent' });
    });

    it('needs a repository for worktree create outside a worktree', async () => {
        const { run, pages } = setup();
        await expect(run('worktree.create', { branch: 'fix/a' }, '/tmp')).rejects.toMatchObject({ code: 'badRequest' });
        await run('worktree.create', { branch: 'fix/a', repo: 'api' }, '/tmp');
        expect(pages[0]).toMatchObject({ repoPath: '/r/api' });
        await expect(run('worktree.create', { branch: 'feature/login' })).rejects.toThrow('has a worktree already');
    });

    it('does not send the command when the user denies it', async () => {
        const { run, pages } = setup({ deny: true });
        await expect(run('agent.start')).rejects.toMatchObject({ code: 'denied' });
        expect(pages).toEqual([]);
    });

    it('removes only a worktree that is not main and has no working agent, with an approval for each call', async () => {
        const { run, pages, approvals } = setup();
        await expect(run('worktree.remove', { worktree: 'main' }, '/r/app')).rejects.toThrow('main worktree');
        await expect(run('worktree.remove', { worktree: 'busy' })).rejects.toThrow('An agent is working');
        await run('worktree.remove', { worktree: 'feature/login', deleteBranch: true });
        expect(approvals[0]).toMatchObject({ worktree: '/w/app/login', tool: 'cli_worktree_remove', once: true });
        expect(pages).toEqual([{ action: 'worktree.remove', repoPath: '/r/app', worktreePath: '/w/app/login', deleteBranch: true }]);
    });

    it('sends a prompt to the agent of the worktree value', async () => {
        const { run, pages, approvals } = setup();
        const result = await run('agent.send', { prompt: 'Run the tests', worktree: 'busy' }, '/tmp');
        expect(result.message).toBe('Done.');
        expect(approvals[0]).toMatchObject({ worktree: '/w/app/busy', tool: 'cli_agent_send' });
        expect(pages).toEqual([{ action: 'agent.send', repoPath: '/r/app', worktreePath: '/w/app/busy', prompt: 'Run the tests' }]);
        await expect(run('agent.send', { prompt: 'x', worktree: 'nothing' })).rejects.toMatchObject({ code: 'notFound' });
    });

    it('asks at each call when an agent on an SSH host sends a prompt outside the host', async () => {
        const { runAsAgent, approvals } = setup({ remote: true });
        await runAsAgent('agent.send', { prompt: 'Run the tests', worktree: 'busy' }, REMOTE_WORKTREE);
        expect(approvals[0]).toMatchObject({ worktree: REMOTE_WORKTREE, tool: 'cli_agent_send', once: true });
        await runAsAgent('agent.send', { prompt: 'Run the tests', worktree: REMOTE_WORKTREE }, REMOTE_WORKTREE);
        expect(approvals[1]).toMatchObject({ worktree: REMOTE_WORKTREE, tool: 'cli_agent_send' });
        expect(approvals[1]).not.toHaveProperty('once');
        await runAsAgent('agent.send', { prompt: 'Run the tests', worktree: 'busy' });
        expect(approvals[2]).not.toHaveProperty('once');
    });

    it('asks at each call when an agent on an SSH host calls a write operation without a key', async () => {
        const { runAsAgent, approvals } = setup({ remote: true });
        await runAsAgent('project.repo.add', { project: 'p1', folder: '/r/web' }, REMOTE_WORKTREE);
        expect(approvals[0]).toMatchObject({ worktree: REMOTE_WORKTREE, once: true });
        await runAsAgent('project.repo.add', { project: 'p1', folder: '/r/web' });
        expect(approvals[1]).not.toHaveProperty('once');
    });

    it('waits for the turn after a prompt with "wait"', async () => {
        const session: TerminalSession = {
            id: 's1',
            title: 'Claude Code',
            cwd: '/w',
            worktreePath: '/w/app/login',
            isAgent: true,
            exited: false,
            agentState: 'done',
            agentStateAt: 10_000
        };
        const { run } = setup({ sessions: [session] });
        const result = await run('agent.send', { prompt: 'Hi', wait: true });
        expect(result).toMatchObject({ state: 'done', sessionId: 's1' });
        expect(result.message).toBe('Done. Claude Code is done.');
    });

    it('lists and stops the agents of a worktree, but an agent does not stop itself', async () => {
        const sessions: TerminalSession[] = [
            { id: 's1', title: 'Claude Code', cwd: '/w', worktreePath: '/w/app/login', isAgent: true, exited: false, agentState: 'idle' },
            { id: 's2', title: 'zsh', cwd: '/w', worktreePath: '/w/app/login', isAgent: false, exited: false },
            { id: 's3', title: 'Codex', cwd: '/w', worktreePath: '/w/app/busy', isAgent: true, exited: false, agentState: 'working' }
        ];
        const { run, runAsAgent, pages, approvals } = setup({ sessions });
        expect((await run('agent.list')).agents).toEqual([{ session: 's1', title: 'Claude Code', worktree: '/w/app/login', state: 'idle' }]);
        expect((await run('agent.list', { all: true })).agents).toHaveLength(2);
        await run('agent.stop', { worktree: 'busy' });
        expect(approvals[0]).toMatchObject({ tool: 'agent.stop', once: true });
        expect(pages).toEqual([{ action: 'agent.stop', sessionIds: ['s3'] }]);
        await expect(runAsAgent('agent.stop', { session: 's1' }, '/w/app/login', 's1')).rejects.toThrow('cannot stop its own session');
        await expect(run('agent.stop', { session: 'nothing' })).rejects.toMatchObject({ code: 'notFound' });
    });

    it('answers the dialog of the agent that waits, after a check of the choice', async () => {
        const sessions: TerminalSession[] = [
            { id: 's1', title: 'Claude Code', cwd: '/w', worktreePath: '/w/app/login', isAgent: true, exited: false, agentState: 'waiting' },
            { id: 's2', title: 'Codex', cwd: '/w', worktreePath: '/w/app/busy', isAgent: true, exited: false, agentState: 'working' }
        ];
        const dialog: AgentDialog = {
            question: 'Do you want to proceed?',
            selected: 1,
            choices: [
                { number: 1, label: 'Yes' },
                { number: 2, label: 'No' }
            ]
        };
        const { run, runAsAgent, pages, approvals } = setup({ sessions, dialog });
        await expect(run('agent.answer')).rejects.toThrow('The choices are: 1. Yes, 2. No.');
        await expect(run('agent.answer', { choice: 3 })).rejects.toMatchObject({ code: 'badRequest' });
        expect(approvals).toEqual([]);
        await run('agent.answer', { choice: 2 });
        expect(approvals[0]).toMatchObject({ tool: 'agent.answer', once: true, summary: 'Answer "Do you want to proceed?" of Claude Code: No' });
        expect(pages.at(-1)).toEqual({ action: 'agent.answer', sessionId: 's1', choice: 2, label: 'No' });
        await expect(run('agent.answer', { choice: 1, worktree: 'busy' })).rejects.toThrow('No agent in "busy" waits');
        await expect(runAsAgent('agent.answer', { choice: 1, session: 's1' }, '/w/app/login', 's1')).rejects.toThrow('cannot answer its own');
    });

    it('refuses an answer when the agent shows no choices', async () => {
        const sessions: TerminalSession[] = [
            { id: 's1', title: 'Claude Code', cwd: '/w', worktreePath: '/w/app/login', isAgent: true, exited: false, agentState: 'waiting' }
        ];
        const { run } = setup({ sessions });
        await expect(run('agent.answer', { choice: 1, session: 's1' })).rejects.toThrow('does not show a question with choices');
    });

    it('runs an automation on the worktree, and refuses a task automation', async () => {
        const automations = [
            automation({}),
            automation({ id: 'nightly', name: 'Nightly', trigger: { type: 'schedule', days: [1], time: '03:00' }, binding: { repos: ['/r/api'] } }),
            automation({ id: 'triage', trigger: { type: 'task.new' } as Automation['trigger'] })
        ];
        const { run, pages, approvals } = setup({ automations });
        await run('automation.run', { automation: 'fix-ci' });
        expect(pages[0]).toEqual({ action: 'automation.run', automationId: 'fix-ci', repoPath: '/r/app', worktreePath: '/w/app/login' });
        await run('automation.run', { automation: 'Nightly' }, '/tmp');
        expect(approvals[1]).toMatchObject({ worktree: '/r/api', tool: 'cli_automation_run' });
        expect(pages[1]).toEqual({ action: 'automation.run', automationId: 'nightly', repoPath: undefined, worktreePath: undefined });
        await expect(run('automation.run', { automation: 'triage' })).rejects.toThrow('runs on a task');
        await expect(run('automation.run', { automation: 'none' })).rejects.toMatchObject({ code: 'notFound' });
    });
});

describe('the plan operations', () => {
    it('adds a step to a plan in the repository of the current worktree', async () => {
        const { run, pages, approvals } = setup();
        const result = await run('plan.step.add', { plan: 'Login plan', title: 'Third', description: 'Do it', position: 2 });
        expect(approvals[0]).toMatchObject({ tool: 'plan.step.add', summary: 'Add the step "Third" in the plan "Login plan"' });
        expect(pages[0]).toEqual({
            action: 'plan.edit',
            planId: 'plan1',
            edit: { kind: 'step.add', step: { title: 'Third', description: 'Do it', repo: '/r/app' }, position: 1 }
        });
        expect(result.message).toContain('Added the step.');
    });

    it('finds the repository of a step by its folder name, and refuses a repository outside the project', async () => {
        const { run, pages } = setup();
        await run('plan.step.add', { plan: 'plan1', title: 'Third', repo: 'api' }, '/tmp');
        expect(pages[0]).toMatchObject({ edit: { step: { repo: '/r/api' } } });
        await expect(run('plan.step.add', { plan: 'plan1', title: 'Third', repo: 'web' })).rejects.toThrow('has no repository "web"');
    });

    it('refuses an edit that the plan does not allow, before the approval', async () => {
        const running = plan({ status: 'running', steps: [{ ...plan().steps[0], status: 'running' }, plan().steps[1]] });
        const { run, approvals } = setup({ plans: [running] });
        await expect(run('plan.step.update', { plan: 'plan1', step: '1', title: 'New' })).rejects.toThrow('started already');
        await expect(run('plan.step.add', { plan: 'plan1', title: 'X', position: 1 })).rejects.toThrow('Give a position of 2 or more');
        await expect(run('plan.step.update', { plan: 'plan1', step: '9', title: 'New' })).rejects.toMatchObject({ code: 'notFound' });
        expect(approvals).toEqual([]);
    });

    it('creates a plan with steps in the project of the current repository', async () => {
        const { run, pages } = setup();
        const result = await run('plan.create', {
            title: 'New work',
            stack: false,
            steps: [
                { title: 'One', description: 'A', reviewed: true },
                { title: 'Two', repo: 'api' }
            ]
        });
        const created = (pages[0] as Extract<CliPageRequest, { action: 'plan.create' }>).plan;
        expect(created).toMatchObject({ projectId: 'p1', title: 'New work', status: 'draft', noStack: true });
        expect(created.steps.map(step => [step.title, step.repo, step.reviewed ?? false])).toEqual([
            ['One', '/r/app', true],
            ['Two', '/r/api', false]
        ]);
        expect(result.message).toContain('Created the plan.');
        await expect(run('plan.create', { title: 'X', steps: '{"title":"One"}' })).rejects.toThrow('JSON list');
    });

    it('runs only a reviewed draft', async () => {
        const { run, pages } = setup();
        await expect(run('plan.run', { plan: 'plan1' })).rejects.toThrow('Review 2 steps');
        const reviewed = plan({ steps: plan().steps.map(step => ({ ...step, reviewed: true })) });
        const second = setup({ plans: [reviewed] });
        await second.run('plan.run', { plan: 'plan1' });
        expect(second.pages).toEqual([{ action: 'plan.run', planId: 'plan1' }]);
        expect(pages).toEqual([]);
    });

    it('removes a step that did not start with the approval of the worktree, and asks for each step that started', async () => {
        const pr = { number: 7, url: 'https://github.com/o/app/pull/7', base: 'main' };
        const done = plan({ status: 'done', steps: [{ ...plan().steps[0], status: 'done', pr }, plan().steps[1]] });
        const { run, pages, approvals } = setup({ plans: [done] });
        await run('plan.step.remove', { plan: 'plan1', step: '2' });
        expect(approvals[0]).toMatchObject({ tool: 'plan.step.remove' });
        expect(approvals[0]).not.toHaveProperty('once');
        await run('plan.step.remove', { plan: 'plan1', step: '1' });
        expect(approvals[1]).toMatchObject({ tool: 'plan.step.remove', once: true });
        expect(approvals[1].summary).toContain('Its pull request #7 goes from the PR group of the plan.');
        expect(pages).toEqual([
            { action: 'plan.edit', planId: 'plan1', edit: { kind: 'step.remove', stepId: 's2' } },
            { action: 'plan.edit', planId: 'plan1', edit: { kind: 'step.remove', stepId: 's1' } }
        ]);
    });

    it('refuses to remove a step that started while the plan runs, before the approval', async () => {
        const running = plan({
            status: 'running',
            steps: [
                { ...plan().steps[0], status: 'done' },
                { ...plan().steps[1], status: 'running' }
            ]
        });
        const { run, approvals } = setup({ plans: [running] });
        await expect(run('plan.step.remove', { plan: 'plan1', step: '1' })).rejects.toThrow('Pause the plan first');
        await expect(run('plan.step.remove', { plan: 'plan1', step: '2' })).rejects.toThrow('Step 2 is active.');
        expect(approvals).toEqual([]);
    });

    it('gives an error for a title that two plans have', async () => {
        const { run } = setup({ plans: [plan(), plan({ id: 'plan2' })] });
        await expect(run('plan.get', { plan: 'Login plan' })).rejects.toThrow('plan1, plan2');
        expect((await run('plan.get', { plan: 'plan2' })).message).toContain('1. First');
    });
});

describe('the pull requests, the copies, and the decisions of a plan', () => {
    const pr = { number: 3, url: 'https://github.com/o/app/pull/3', base: 'main' };
    const ran = (change: Partial<Plan> = {}) =>
        plan({
            status: 'paused',
            steps: [
                { ...plan().steps[0], status: 'done', pr },
                { ...plan().steps[1], status: 'failed' }
            ],
            ...change
        });

    it('assigns a pull request to a step, and names the pull request that it replaces', async () => {
        const { run, pages, approvals } = setup({ plans: [ran()] });
        await run('plan.step.pr.link', { plan: 'plan1', step: '2', pr: 'https://github.com/o/app/pull/7' });
        await run('plan.step.pr.link', { plan: 'plan1', step: '1', pr: 'o/app#7' });
        expect(approvals[0].summary).toBe('Link o/app#7 "Add login" to step 2 "Second" of the plan "Login plan".');
        expect(approvals[1].summary).toContain('It replaces #3.');
        expect(pages[0]).toEqual({
            action: 'plan.step.pr.link',
            planId: 'plan1',
            stepId: 's2',
            link: 'https://github.com/o/app/pull/7',
            repos: ['/r/app', '/r/api']
        });
    });

    it('refuses a pull request that the plan cannot get, before the approval', async () => {
        const { run, approvals } = setup({ plans: [ran()] });
        await expect(run('plan.step.pr.link', { plan: 'plan1', step: '2', pr: 'o/app#3' })).rejects.toThrow(
            'Step 1 of the plan "Login plan" has o/app#3 already.'
        );
        await expect(run('plan.pr.add', { plan: 'plan1', pr: 'x/web#1' })).rejects.toThrow('has no clone of x/web');
        await expect(run('plan.pr.add', { plan: 'plan1', pr: 'seven' })).rejects.toThrow('is not a pull request');
        const draft = setup();
        await expect(draft.run('plan.step.pr.link', { plan: 'plan1', step: '1', pr: 'o/app#7' })).rejects.toThrow('The plan is a draft.');
        await expect(draft.run('plan.pr.add', { plan: 'plan1', pr: 'o/app#7' })).rejects.toThrow('The plan is a draft.');
        const working = setup({ plans: [plan({ status: 'running', steps: [{ ...plan().steps[0], status: 'running' }] })] });
        await expect(working.run('plan.step.pr.link', { plan: 'plan1', step: '1', pr: 'o/app#7' })).rejects.toThrow('The agent of step 1 is working.');
        expect([...approvals, ...draft.approvals, ...working.approvals]).toEqual([]);
    });

    it('adds a pull request as a new step', async () => {
        const { run, pages } = setup({ plans: [ran()] });
        await run('plan.pr.add', { plan: 'plan1', pr: 'o/app#7' });
        expect(pages).toEqual([{ action: 'plan.pr.add', planId: 'plan1', link: 'o/app#7', repos: ['/r/app', '/r/api'] }]);
    });

    it('creates a plan for pull requests that exist, without a run', async () => {
        const { run, pages, approvals } = setup();
        await run('plan.create', { title: ' Login work ', pullRequests: ['o/app#7', 'https://github.com/o/app/pull/8'] });
        expect(approvals[0].summary).toBe('Create the plan "Login work" in Shop with 2 pull requests as done steps: o/app#7, o/app#8');
        expect(pages).toEqual([
            {
                action: 'plan.create.prs',
                projectId: 'p1',
                title: 'Login work',
                links: ['o/app#7', 'https://github.com/o/app/pull/8'],
                repos: ['/r/app', '/r/api']
            }
        ]);
    });

    it('refuses a wrong list of pull requests for a new plan, before the approval', async () => {
        const { run, approvals } = setup();
        await expect(run('plan.create', { title: 'X', pullRequests: [] })).rejects.toThrow('Give one pull request or more');
        await expect(run('plan.create', { title: 'X', pullRequests: ['o/app#7', 'O/App#7'] })).rejects.toThrow('in the list two times');
        await expect(run('plan.create', { title: 'X', pullRequests: ['x/web#1'] })).rejects.toThrow('has no clone of x/web');
        await expect(run('plan.create', { title: 'X', pullRequests: ['o/app#7'], stack: true })).rejects.toThrow('Do not give stack with pullRequests');
        expect(approvals).toEqual([]);
    });

    it('makes a draft copy', async () => {
        const { run, pages } = setup({ plans: [ran()] });
        await run('plan.duplicate', { plan: 'plan1' });
        const copy = (pages[0] as Extract<CliPageRequest, { action: 'plan.create' }>).plan;
        expect(copy).toMatchObject({ title: 'Login plan (copy)', status: 'draft' });
        expect(copy.id).not.toBe('plan1');
        expect(copy.steps.map(step => [step.status, step.pr])).toEqual([
            ['pending', undefined],
            ['pending', undefined]
        ]);
    });

    it('confirms a decision by its number, and opens it again', async () => {
        const decisions = [{ id: 'd1', text: 'Use tokens', confirmed: false }];
        const { run, pages } = setup({ plans: [plan({ decisions })] });
        expect((await run('plan.get', { plan: 'plan1' })).message).toContain('1. Use tokens  (not confirmed)');
        await run('plan.decision.confirm', { plan: 'plan1', decision: '1' });
        await run('plan.decision.confirm', { plan: 'plan1', decision: 'use tokens', confirmed: false });
        expect(pages).toMatchObject([
            { edit: { kind: 'decision.confirm', decisionId: 'd1', confirmed: true } },
            { edit: { kind: 'decision.confirm', decisionId: 'd1', confirmed: false } }
        ]);
        await expect(run('plan.decision.confirm', { plan: 'plan1', decision: '2' })).rejects.toThrow('has no decision "2"');
    });
});

describe('the tasks of a plan', () => {
    const target = { connectionId: 'c1', collectionId: 'list1', collectionName: 'Sprint' };

    it('sets the task manager by the name of the collection, or with the selected one, and removes it', async () => {
        const { run, pages, approvals } = setup();
        await run('plan.task.target', { plan: 'plan1', connection: 'clickup', collection: 'sprint' });
        await run('plan.task.target', { plan: 'plan1' });
        await run('plan.task.target', { plan: 'plan1', clear: true });
        expect(pages).toEqual([
            { action: 'plan.edit', planId: 'plan1', edit: { kind: 'task.target', target } },
            { action: 'plan.edit', planId: 'plan1', edit: { kind: 'task.target', target } },
            { action: 'plan.edit', planId: 'plan1', edit: { kind: 'task.target' } }
        ]);
        expect(approvals[0].summary).toContain('"Sprint" of ClickUp');
        await expect(run('plan.task.target', { plan: 'plan1', collection: 'Backlog' })).rejects.toThrow('list2 (A), list3 (B)');
        await expect(run('plan.task.target', { plan: 'plan1', collection: 'x' })).rejects.toMatchObject({ code: 'notFound' });
    });

    it('links a task that exists, sets a new task, and removes the task', async () => {
        const { run, pages } = setup({ plans: [plan({ taskTarget: target })] });
        await run('plan.step.task', { plan: 'plan1', step: '2', task: 't1' });
        await run('plan.step.task', { plan: 'plan1', step: '2', new: true });
        await run('plan.step.task', { plan: 'plan1', step: '2', clear: true });
        expect(pages).toMatchObject([
            {
                edit: {
                    kind: 'step.task',
                    stepId: 's2',
                    task: { kind: 'existing', link: { connectionId: 'c1', pluginId: 'clickup', taskId: 't1', key: 'ENG-1' } }
                }
            },
            { edit: { task: { kind: 'new' } } },
            { edit: { task: { kind: 'none' } } }
        ]);
    });

    it('refuses wrong values and states before the approval and before a request', async () => {
        const { run, approvals } = setup();
        await expect(run('plan.step.task', { plan: 'plan1', step: '1' })).rejects.toThrow('Give one value');
        await expect(run('plan.step.task', { plan: 'plan1', step: '1', task: 't1', new: true })).rejects.toThrow('Give one value');
        await expect(run('plan.step.task', { plan: 'plan1', step: '1', new: true })).rejects.toThrow('plan.task.target first');
        const running = setup({
            plans: [plan({ status: 'running', taskTarget: target, steps: [{ ...plan().steps[0], status: 'running' }, plan().steps[1]] })]
        });
        await expect(running.run('plan.step.task', { plan: 'plan1', step: '1', task: 't1' })).rejects.toThrow('started already');
        await expect(running.run('plan.step.task', { plan: 'plan1', step: '2', new: true })).rejects.toThrow('not a draft');
        await expect(running.run('plan.task.target', { plan: 'plan1' })).rejects.toThrow('not a draft');
        expect([...approvals, ...running.approvals, ...running.taskRequests]).toEqual([]);
        await running.run('plan.step.task', { plan: 'plan1', step: '2', task: 't1' });
        expect(running.pages).toHaveLength(1);
    });
});

describe('the chat operations', () => {
    const question = { id: 'm1', role: 'user', text: 'Why?', at: 1 } as const;
    const answer = { id: 'm2', role: 'agent', text: 'Because.', agent: 'Codex', at: 2 } as const;
    const proposal = { changes: [{ text: 'Remove step 2: "Second"' }], applied: false };

    it('sends a message with the repositories of the plan, and waits for the answer', async () => {
        const chats = [
            { running: false, messages: [] },
            { running: true, messages: [question] },
            { running: false, messages: [question, answer] }
        ];
        const { run, approvals, pages } = setup({ chats });
        const result = await run('chat.send', { plan: 'Login plan', message: ' Why? ', wait: true });
        expect(result.message).toContain('Because.');
        expect(result.answer).toEqual(answer);
        expect(approvals).toHaveLength(1);
        expect(pages[1]).toEqual({
            action: 'chat.send',
            subject: { kind: 'plan', id: 'plan1' },
            message: 'Why?',
            repos: [
                { name: 'app', path: '/r/app' },
                { name: 'api', path: '/r/api' }
            ]
        });
    });

    it('needs one target, and refuses a second message while the agent writes', async () => {
        const { run, approvals } = setup({ chats: [{ running: true, messages: [question] }] });
        await expect(run('chat.send', { message: 'x' })).rejects.toThrow('Give the plan or the group');
        await expect(run('chat.get', { plan: 'plan1', group: 'g1' })).rejects.toThrow('Do not give both');
        await expect(run('chat.send', { group: 'g1', message: 'x' })).rejects.toThrow('chat.stop');
        expect(approvals).toEqual([]);
    });

    it('reads a chat without an approval', async () => {
        const { run, approvals } = setup({ chats: [{ running: false, messages: [question, { ...answer, proposal }] }] });
        expect((await run('chat.get', { plan: 'plan1' })).message).toContain('- Remove step 2: "Second"');
        expect(approvals).toEqual([]);
    });

    it('applies the newest proposal, and names the changes in the approval', async () => {
        const { run, approvals, pages } = setup({ chats: [{ running: false, messages: [question, { ...answer, proposal }] }] });
        await run('chat.apply', { plan: 'plan1' });
        expect(approvals[0].summary).toContain('Remove step 2: "Second"');
        expect(pages.at(-1)).toEqual({ action: 'chat.apply', subject: { kind: 'plan', id: 'plan1' }, messageId: 'm2' });
    });

    it('refuses an old or a missing proposal before the approval', async () => {
        const old = setup({ chats: [{ running: false, messages: [{ ...answer, proposal: { ...proposal, problem: 'The plan changed.' } }] }] });
        await expect(old.run('chat.apply', { plan: 'plan1' })).rejects.toThrow('The plan changed.');
        const none = setup({ chats: [{ running: false, messages: [answer] }] });
        await expect(none.run('chat.apply', { plan: 'plan1' })).rejects.toThrow('has no proposal');
        expect([...old.approvals, ...none.approvals]).toEqual([]);
    });

    it('asks at each call before it stops or clears a chat', async () => {
        const { run, approvals } = setup({ chats: [{ running: true, messages: [question] }] });
        await run('chat.stop', { group: 'g1' });
        await run('chat.clear', { group: 'g1' });
        expect(approvals.map(item => item.once)).toEqual([true, true]);
        await expect(setup().run('chat.stop', { group: 'g1' })).rejects.toThrow('No agent is working');
    });
});

describe('the PR groups', () => {
    it('lists the groups, and shows one with the steps of its plan', async () => {
        const pr = { number: 7, url: 'https://github.com/o/app/pull/7', base: 'main' };
        const { run, approvals } = setup({ plans: [plan({ steps: [plan().steps[0], { ...plan().steps[1], pr }] })] });
        expect((await run('group.list')).message).toBe('g1  Login group  [2 PRs in 2 repositories]  plan: Login plan');
        const result = await run('group.get', { group: 'Login group' });
        expect(result.message).toContain('1. o/app#7  Add login  (step 2)');
        expect(result.group).toMatchObject({
            id: 'g1',
            planId: 'plan1',
            pullRequests: [
                { key: 'o/app#7', position: 1, step: 2 },
                { key: 'o/api#3', position: 2 }
            ]
        });
        expect(approvals).toEqual([]);
    });

    it('creates a group with the pull requests in order, and each one only once', async () => {
        const { run, pages, approvals, prCalls } = setup();
        await run('group.create', { name: ' Release ', pullRequests: ['o/api#3', 'https://github.com/o/app/pull/7', 'O/API#3'], note: 'API first.' });
        const created = (pages[0] as Extract<CliPageRequest, { action: 'group.create' }>).group;
        expect(created).toMatchObject({ name: 'Release', note: 'API first.' });
        expect(created.pullRequests.map(item => item.number)).toEqual([3, 7]);
        expect(prCalls).toHaveLength(2);
        expect(approvals[0].summary).toContain('"Release" with 2 pull requests');
    });

    it('makes the group of a plan', async () => {
        const pr = { number: 7, url: 'https://github.com/o/app/pull/7', base: 'main' };
        const { run, pages } = setup({ plans: [plan({ status: 'done', steps: [{ ...plan().steps[0], pr }] })] });
        await run('group.create', { plan: 'Login plan' });
        expect(pages).toEqual([{ action: 'group.create.plan', planId: 'plan1' }]);
        await expect(run('group.create', { plan: 'Login plan', name: 'X' })).rejects.toThrow('Give only the plan');
        await expect(setup().run('group.create', { plan: 'Login plan' })).rejects.toThrow('has no pull requests');
        await expect(run('group.create', {})).rejects.toThrow('Give a name');
    });

    it('changes the name and the note, and asks for each delete', async () => {
        const { run, pages, approvals } = setup();
        await run('group.update', { group: 'g1', clearNote: true });
        await run('group.remove', { group: 'g1' });
        expect(pages).toEqual([
            { action: 'group.update', groupId: 'g1', note: '' },
            { action: 'group.remove', groupId: 'g1' }
        ]);
        expect(approvals[0]).not.toHaveProperty('once');
        expect(approvals[1]).toMatchObject({ once: true });
        await expect(run('group.update', { group: 'g1', clearNote: true, note: 'x' })).rejects.toThrow('Do not give both');
        await expect(run('group.update', { group: 'g1' })).rejects.toThrow('Give a value to change');
        await expect(run('group.update', { group: 'g1', name: ' ' })).rejects.toThrow('name of the PR group is empty');
    });

    it('adds and moves a pull request', async () => {
        const { run, pages } = setup();
        await run('group.pr.add', { group: 'g1', pr: 'o/app#8' });
        await run('group.pr.move', { group: 'g1', pr: 'o/api#3', to: 1 });
        expect(pages).toEqual([
            {
                action: 'group.pr.add',
                groupId: 'g1',
                pullRequest: { repo: expect.objectContaining({ owner: 'o', name: 'app' }), number: 8, title: 'Add login' }
            },
            { action: 'group.pr.move', groupId: 'g1', key: 'o/api#3', to: 0 }
        ]);
        await expect(run('group.pr.add', { group: 'g1', pr: 'o/app#7' })).rejects.toThrow('has o/app#7 already');
        await expect(run('group.pr.move', { group: 'g1', pr: 'o/api#3', to: 3 })).rejects.toThrow('from 1 to 2');
        const running = setup({ plans: [plan({ status: 'running' })] });
        await expect(running.run('group.pr.move', { group: 'g1', pr: 'o/api#3', to: 1 })).rejects.toThrow('Pause the plan first');
        expect(running.approvals).toEqual([]);
    });
});

describe('the PR group operations', () => {
    it('returns the saved review with the comment IDs, also for the plan of the group', async () => {
        const { run, approvals } = setup();
        const result = await run('group.review.get', { group: 'Login plan' });
        expect(result.message).toContain('The client and the API do not match.');
        expect(result.message).toContain('## o/app#7: Add login  (2 comments)');
        expect(result.message).toContain('[c1] src/login.ts:12');
        expect(result.message).toContain('[c2] General  (sent)');
        expect(result.message).toContain('The API is fine.');
        expect((await run('group.review.get', { group: 'g1' })).message).toContain('[c3] api.ts:4');
        expect(approvals).toEqual([]);
    });

    it('gives an error that lists the groups for a wrong group, and an error for a group without a review', async () => {
        const { run } = setup({ groups: [group(), group({ id: 'g2', name: 'Other', planId: undefined, lastReview: undefined })] });
        await expect(run('group.review.get', { group: 'nope' })).rejects.toThrow('"Login group" (g1), "Other" (g2)');
        await expect(run('group.review.get', { group: 'Other' })).rejects.toThrow('has no review');
    });

    it('sends the comments that are not sent, after the approval', async () => {
        const { run, pages, approvals } = setup();
        await run('group.review.send', { group: 'Login group' });
        expect(approvals[0]).toMatchObject({ tool: 'group.review.send' });
        expect(approvals[0].summary).toContain('Send 2 comments');
        expect(pages).toEqual([{ action: 'group.review.send', groupId: 'g1', commentIds: ['c1', 'c3'], push: true }]);
    });

    it('sends the selected comments, and refuses a wrong ID before the approval', async () => {
        const { run, pages, approvals } = setup();
        await expect(run('group.review.send', { group: 'g1', comments: ['c9'] })).rejects.toThrow('Its comments are: c1, c2, c3.');
        expect(approvals).toEqual([]);
        await run('group.review.send', { group: 'g1', comments: ['c2'], push: false });
        expect(pages).toEqual([{ action: 'group.review.send', groupId: 'g1', commentIds: ['c2'], push: false }]);
    });

    it('sends a prompt with the comments', async () => {
        const { run, pages } = setup();
        await run('group.review.send', { group: 'g1', comments: ['c2'], prompt: '  Run the tests too. ' });
        expect(pages).toEqual([{ action: 'group.review.send', groupId: 'g1', commentIds: ['c2'], push: true, prompt: 'Run the tests too.' }]);
    });

    it('prompts the agents of all pull requests, or of the selected ones', async () => {
        const { run, pages, approvals } = setup();
        await run('group.prompt', { group: 'g1', prompt: 'Rename id to userId.' });
        expect(approvals[0]).toMatchObject({ tool: 'group.prompt' });
        expect(approvals[0].summary).toContain('2 pull requests');
        await run('group.prompt', { group: 'g1', prompt: 'Fix it.', pullRequests: ['3'], push: false });
        expect(pages).toEqual([
            { action: 'group.prompt', groupId: 'g1', keys: ['o/app#7', 'o/api#3'], prompt: 'Rename id to userId.', push: true },
            { action: 'group.prompt', groupId: 'g1', keys: ['o/api#3'], prompt: 'Fix it.', push: false }
        ]);
    });

    it('refuses an empty prompt or a wrong pull request before the approval', async () => {
        const { run, approvals } = setup();
        await expect(run('group.prompt', { group: 'g1', prompt: '  ' })).rejects.toThrow('The prompt is empty.');
        await expect(run('group.prompt', { group: 'g1', prompt: 'x', pullRequests: ['9'] })).rejects.toThrow('Its pull requests are: o/app#7, o/api#3.');
        expect(approvals).toEqual([]);
    });

    it('changes the text of a comment after the approval, and refuses a wrong ID or an empty text first', async () => {
        const { run, pages, approvals } = setup();
        await expect(run('group.review.comment.edit', { group: 'g1', comment: 'c9', body: 'x' })).rejects.toThrow('Its comments are: c1, c2, c3.');
        await expect(run('group.review.comment.edit', { group: 'g1', comment: 'c1', body: '  ' })).rejects.toThrow('The text of the comment is empty.');
        expect(approvals).toEqual([]);
        await run('group.review.comment.edit', { group: 'Login plan', comment: 'c1', body: 'Use the new token.' });
        expect(approvals[0]).toMatchObject({ tool: 'group.review.comment.edit' });
        expect(approvals[0].summary).toContain('Change the comment c1');
        expect(pages).toEqual([{ action: 'group.review.comment', groupId: 'g1', commentId: 'c1', body: 'Use the new token.' }]);
    });

    it('asks for each remove of a comment', async () => {
        const { run, pages, approvals } = setup();
        await run('group.review.comment.remove', { group: 'g1', comment: 'c3' });
        expect(approvals[0]).toMatchObject({ tool: 'group.review.comment.remove', once: true });
        expect(pages).toEqual([{ action: 'group.review.comment', groupId: 'g1', commentId: 'c3' }]);
    });

    it('removes a pull request from a group, with the step of its plan, after an approval for each call', async () => {
        const pr = { number: 7, url: 'https://github.com/o/app/pull/7', base: 'main' };
        const done = plan({ status: 'done', steps: [{ ...plan().steps[0], status: 'done', pr }, plan().steps[1]] });
        const { run, pages, approvals } = setup({ plans: [done] });
        await expect(run('group.pr.remove', { group: 'g1', pr: 'o/app#9' })).rejects.toThrow('Its pull requests are: o/app#7, o/api#3.');
        await expect(run('group.pr.remove', { group: 'g1', pr: 'nope' })).rejects.toThrow('is not a pull request');
        expect(approvals).toEqual([]);
        await run('group.pr.remove', { group: 'g1', pr: 'https://github.com/O/App/pull/7' });
        expect(approvals[0]).toMatchObject({ tool: 'group.pr.remove', once: true });
        expect(approvals[0].summary).toContain('Step 1 "First" also goes from the plan "Login plan".');
        expect(pages).toEqual([{ action: 'group.pr.remove', groupId: 'g1', key: 'o/app#7' }]);
    });

    it('refuses to remove a pull request whose step is active, before the approval', async () => {
        const pr = { number: 7, url: 'https://github.com/o/app/pull/7', base: 'main' };
        const active = plan({ status: 'paused', steps: [{ ...plan().steps[0], status: 'attention', pr }, plan().steps[1]] });
        const { run, approvals } = setup({ plans: [active] });
        await expect(run('group.pr.remove', { group: 'g1', pr: 'o/app#7' })).rejects.toThrow('Step 1 is active.');
        expect(approvals).toEqual([]);
    });

    it('asks for each clear of a review', async () => {
        const { run, pages, approvals } = setup();
        await run('group.review.clear', { group: 'g1' });
        expect(approvals[0]).toMatchObject({ tool: 'group.review.clear', once: true });
        expect(pages).toEqual([{ action: 'group.review.clear', groupId: 'g1' }]);
    });
});

describe('the automation operations', () => {
    it('sets the status of an automation', async () => {
        const { run, saved } = setup({ automations: [automation({})] });
        await run('automation.status', { automation: 'fix-ci', status: 'off' });
        expect(saved[0].value).toMatchObject({ id: 'fix-ci', status: 'off' });
        await expect(run('automation.status', { automation: 'fix-ci', status: 'maybe' })).rejects.toThrow('one of: on, off, dry-run');
    });

    it('moves an automation to a station of the map', async () => {
        const { run, saved, approvals } = setup({ automations: [automation({ actions: [{ type: 'notify', title: 'CI failed' }] })] });
        expect((await run('automation.station', { automation: 'fix-ci', station: 'ci' })).message).toBe('"Fix CI" is on CI already.');
        await run('automation.station', { automation: 'Fix CI', station: 'review' });
        expect(approvals[0].summary).toBe('Move the automation "Fix CI" from CI to Review on the factory map');
        expect(saved[0].value).toMatchObject({ id: 'fix-ci', station: 'review' });
        await expect(run('automation.station', { automation: 'fix-ci', station: 'deploy' })).rejects.toThrow('one of: intake, build');
    });

    it('saves an automation from JSON text', async () => {
        const { run, saved, approvals } = setup();
        await run('automation.save', { automation: JSON.stringify(automation({ id: 'new-one', name: 'New one' })) });
        expect(approvals[0].summary).toBe('Create the automation "New one" with the status "on"');
        expect(saved[0].value).toMatchObject({ id: 'new-one' });
    });
});

describe('automation.create', () => {
    const answer = (value: Record<string, unknown>) => `Here it is:\n\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
    const definition = {
        version: 1,
        id: 'fix-ci',
        name: 'Fix failed CI',
        trigger: { type: 'ci.failed' },
        actions: [{ type: 'sendToAgent', prompt: 'Fix the checks.' }],
        limits: { approval: 'auto', maxRunsPerTarget: 3, maxRunning: 2 }
    };

    it('saves the automation of the agent in dry-run with a free ID', async () => {
        const { run, prompts, saved, approvals } = setup({ automations: [automation({})], answers: [answer({ ...definition, status: 'on' })] });
        const result = await run('automation.create', { description: 'When CI fails, fix it.' });
        expect(prompts[0]).toContain('When CI fails, fix it.');
        expect(prompts[0]).toContain('THE REFERENCE');
        expect(prompts[0]).toContain('- app: /r/app (the current repository)');
        expect(prompts[0]).toContain('Taken IDs: fix-ci');
        expect(saved[0].value).toMatchObject({ id: 'fix-ci-2', name: 'Fix failed CI', status: 'dry-run' });
        expect(approvals[0]).toMatchObject({ tool: 'automation.create', summary: expect.stringContaining('When: CI failed. Repositories: ') });
        expect(approvals[0].summary).toContain('Actions: Send to the agent: "');
        expect(result.message).toContain('Created the automation. Claude Code wrote it.');
    });

    it('gives the error to the agent for one more try', async () => {
        const { run, prompts, saved } = setup({ answers: ['No JSON here.', answer({ ...definition, trigger: { type: 'ci.broken' } }), answer(definition)] });
        await expect(run('automation.create', { description: 'Fix CI' })).rejects.toThrow('Claude Code did not write a valid automation');
        expect(prompts).toHaveLength(2);
        expect(prompts[1]).toContain('Error: The answer has no JSON object.');
        expect(saved).toEqual([]);
    });

    it('asks before the drafter runs for a request from a host, also for a draft', async () => {
        const { runFromHost, prompts, approvals } = setup({ remote: true, answers: [answer(definition)] });
        await runFromHost('automation.create', { description: 'Fix CI', draft: true }, '/home/me/.shipwarden/worktrees/api/fix');
        expect(approvals).toEqual([
            expect.objectContaining({
                tool: 'automation.create',
                summary: 'Run an agent on this Mac to write an automation from this description: Fix CI',
                host: 'Build box',
                once: true
            })
        ]);
        expect(prompts).toHaveLength(1);
        const denied = setup({ remote: true, deny: true });
        await expect(denied.runFromHost('automation.create', { description: 'Fix CI', draft: true }, '')).rejects.toMatchObject({ code: 'denied' });
        expect(denied.prompts).toEqual([]);
    });

    it('shows a draft without the approval, and uses the given repositories', async () => {
        const { run, saved, approvals } = setup({ answers: [answer(definition)] });
        const result = await run('automation.create', { description: 'Fix CI', repo: ['api'], status: 'on', draft: true });
        expect(result).toMatchObject({ saved: false, automation: { status: 'on', binding: { repos: ['/r/api'] } } });
        expect(saved).toEqual([]);
        expect(approvals).toEqual([]);
        await expect(run('automation.create', { description: 'Fix CI', repo: ['web'] })).rejects.toMatchObject({ code: 'notFound' });
    });

    it('saves an automation with a problem as "off"', async () => {
        const schedule = {
            ...definition,
            trigger: { type: 'schedule', days: [1], time: '09:00' },
            actions: [{ type: 'startAgent', prompt: 'Review main.' }],
            binding: { repos: ['/r/gone'] }
        };
        const { run, saved } = setup({ answers: [answer(schedule)] });
        const result = await run('automation.create', { description: 'Each Monday', status: 'on' }, '/tmp');
        expect(saved[0].value).toMatchObject({ status: 'off' });
        expect(result.problems).toEqual(['No project has the repository /r/gone.']);
    });
});

describe('the factory and blueprint operations', () => {
    const teamA: Factory = { id: 'factory-a', name: 'Factory A', repos: ['/r/app'] };

    it('shows the map of each factory, and only lists the automations in no factory', async () => {
        const automations = [
            automation({ binding: { factories: ['factory-a'] } }),
            automation({ id: 'merged', name: 'Merged', trigger: { type: 'pr.merged' } })
        ];
        const { run } = setup({ automations, factories: [teamA] });
        const result = await run('factory.map');
        expect(result.message).toContain(
            'Factory A [app]\n  1. Intake (GAP): New tasks start agents. Template that fills it: "Start agents on matching tasks".'
        );
        expect(result.message).toContain('  4. CI (on): Fix CI [on]');
        expect(result.message).toContain('In no factory: Merged [on]');
        expect(result.message).not.toContain('Without a factory');
        expect(result.looseAutomations).toEqual(['merged']);
        await expect(run('factory.map', { factory: 'B' })).rejects.toThrow('The factories are: Factory A');
        expect((await setup().run('factory.map')).message).toBe('No factories. Use blueprint.apply with "factory", or factory.create.');
    });

    it('creates a factory from a blueprint, and shares the automations that exist', async () => {
        const { run, saved, savedFactories, approvals } = setup({ automations: [automation({ name: 'Fix failed CI' })] });
        const result = await run('blueprint.apply', { blueprint: 'Ticket to pull request', factory: 'Team API', repo: ['api'], careful: true });
        expect(approvals[0].summary).toContain('Apply the blueprint "Ticket to pull request" in the new factory "Team API" (/r/api).');
        expect(approvals[0].summary).toContain('Share: Fix failed CI.');
        expect(savedFactories[0]).toEqual([expect.objectContaining({ id: 'team-api', name: 'Team API', repos: ['/r/api'] })]);
        const values = saved.map(item => item.value as Automation);
        expect(values).toHaveLength(7);
        expect(values.every(item => item.binding.factories?.includes('team-api'))).toBe(true);
        // The shared automation keeps its own limits and status. The new automations wait for approval.
        expect(values.find(item => item.id === 'fix-ci')).toMatchObject({ status: 'on', limits: { approval: 'auto' } });
        expect(values.find(item => item.trigger.type === 'pr.conflict')).toMatchObject({
            status: 'dry-run',
            limits: { approval: 'ask' },
            binding: { factories: ['team-api'] }
        });
        expect(values.find(item => item.trigger.type === 'pr.conflict')?.binding.repos).toBeUndefined();
        expect(result.problems).toEqual({ 'start-agents-on-matching-tasks': ['Select a task manager and a collection.'] });
    });

    it('refuses a repository that is in a different factory', async () => {
        const { run, saved } = setup({ factories: [teamA] });
        await expect(run('blueprint.apply', { blueprint: 'stay-informed', factory: 'Other', repo: ['app'] })).rejects.toThrow(
            'The repository /r/app is in the factory "Factory A" already.'
        );
        await expect(run('factory.create', { name: 'Other', repo: ['app'] })).rejects.toThrow('is in the factory "Factory A" already');
        expect(saved).toEqual([]);
    });

    it('needs one repository or more for each factory that you create or change', async () => {
        const { run, savedFactories } = setup({ factories: [teamA, { id: 'empty', name: 'Empty', repos: [] }] });
        await expect(run('factory.create', { name: 'New' })).rejects.toThrow('needs the value "repo"');
        await expect(run('factory.update', { factory: 'Factory A', removeRepo: ['app'] })).rejects.toThrow(
            'Select one repository or more for the factory "Factory A".'
        );
        await expect(run('blueprint.apply', { blueprint: 'stay-informed', factory: 'Brand new' })).rejects.toThrow('Select one repository or more');
        await expect(run('blueprint.apply', { blueprint: 'stay-informed', factory: 'Empty' })).rejects.toThrow('for the factory "Empty"');
        // A factory without repositories gets them back in the same call.
        await run('blueprint.apply', { blueprint: 'stay-informed', factory: 'Empty', repo: ['api'] });
        expect(savedFactories[0][1]).toEqual({ id: 'empty', name: 'Empty', repos: ['/r/api'] });
    });

    it('changes the repositories and the automations of a factory', async () => {
        const automations = [automation({ binding: { factories: ['factory-a'] } }), automation({ id: 'notes', name: 'Notes', trigger: { type: 'pr.merged' } })];
        const { run, saved, savedFactories } = setup({ automations, factories: [teamA] });
        const result = await run('factory.update', { factory: 'factory-a', addRepo: ['api'], addAutomation: ['Notes'], removeAutomation: ['fix-ci'] });
        expect(savedFactories[0][0].repos).toEqual(['/r/app', '/r/api']);
        expect(saved.map(item => item.value)).toEqual([
            expect.objectContaining({ id: 'notes', binding: { factories: ['factory-a'] } }),
            expect.objectContaining({ id: 'fix-ci', status: 'off', binding: {} })
        ]);
        expect(result.message).toContain('These automations are in no factory now, so they are off: Fix CI.');
    });

    it('deletes a factory and turns off the automations that were only in it', async () => {
        const automations = [
            automation({ binding: { factories: ['factory-a', 'factory-b'] } }),
            automation({ id: 'conflicts', name: 'Conflicts', trigger: { type: 'pr.conflict' }, binding: { factories: ['factory-a'] } })
        ];
        const factories = [teamA, { id: 'factory-b', name: 'Factory B', repos: ['/r/api'] }];
        const { run, saved, savedFactories, approvals } = setup({ automations, factories });
        await run('factory.remove', { factory: 'Factory A' });
        expect(approvals[0]).toMatchObject({ once: true, summary: 'Delete the factory "Factory A". These automations turn off: Conflicts.' });
        expect(savedFactories[0].map(item => item.id)).toEqual(['factory-b']);
        expect(saved.map(item => item.value)).toEqual([
            expect.objectContaining({ id: 'fix-ci', status: 'on', binding: { factories: ['factory-b'] } }),
            expect.objectContaining({ id: 'conflicts', status: 'off', binding: {} })
        ]);
    });

    it('exports a factory as a blueprint that a different user can apply', async () => {
        const { run } = setup({ automations: [automation({ binding: { factories: ['factory-a'] } })], factories: [{ ...teamA, description: 'Our line.' }] });
        const exported = await run('blueprint.export', { factory: 'Factory A' });
        expect(exported.message).toContain('"name": "Factory A"');
        expect(exported.message).toContain('"description": "Our line."');
        expect(exported.message).not.toMatch(/binding|\/r\/app/);
        const other = setup();
        await other.run('blueprint.apply', { json: exported.message, factory: 'Imported', repo: ['api'] });
        expect(other.saved[0].value).toMatchObject({ id: 'fix-ci', status: 'dry-run', binding: { factories: ['imported'] } });
    });

    it('gives the valid names in its errors', async () => {
        const { run } = setup();
        await expect(run('blueprint.apply', { blueprint: 'nope' })).rejects.toThrow('The built-in blueprints are: ticket-to-pull-request');
        await expect(run('blueprint.apply', { blueprint: 'stay-informed', only: ['Nothing'] })).rejects.toThrow('Its automations are: Tell me when');
        await expect(run('blueprint.apply', { json: '{"kind":"shipwarden.automation"}' })).rejects.toThrow('not a ShipWarden blueprint');
        await expect(run('blueprint.export', { name: 'Empty' })).rejects.toThrow('No automation is "on" or "dry-run"');
        await expect(run('factory.get', { factory: 'x' })).rejects.toThrow('none. Use factory.create');
    });
});

describe('the pull request operations', () => {
    it('approves the pull request of the worktree', async () => {
        const { run, prCalls, changes } = setup();
        await run('pr.review', { event: 'approve' });
        expect(prCalls).toEqual(['get /w/app/login #7', 'review #7 APPROVE']);
        expect(changes[0]).toMatchObject({ kind: 'reviewed', event: 'APPROVE' });
        await expect(run('pr.review', { event: 'comment' })).rejects.toThrow('needs a text');
    });

    it('merges a pull request of another repository with an approval for each call', async () => {
        const { run, prCalls, approvals, changes } = setup();
        await run('pr.merge', { number: 12, repo: 'o/web', method: 'squash' }, '/tmp');
        expect(prCalls).toEqual(['get o/web #12', 'merge #7 abc squash']);
        expect(approvals[0]).toMatchObject({ tool: 'pr.merge', once: true });
        expect(changes[0]).toMatchObject({ kind: 'merged', repo: { owner: 'o', name: 'web' } });
    });

    it('requests a new review from the users that reviewed, or from the given reviewers', async () => {
        const reviewed = { ...pullRequest, author: { login: 'me' }, reviewRequests: [], reviews: [{ author: { login: 'ann' }, state: 'CHANGES_REQUESTED' }] };
        const { run, approvals, changes } = setup({ pullRequest: reviewed as unknown as PullRequest });
        expect((await run('pr.reviewer.request')).message).toBe('Requested a review of #7 from ann.');
        expect(approvals[0].summary).toContain('Request a review of #7 "Add login"');
        expect(changes).toMatchObject([{ kind: 'changed', change: { kind: 'reviewer', reviewer: { kind: 'user', login: 'ann' }, add: true } }]);
        await run('pr.reviewer.request', { reviewers: ['bo', 'team:core'] });
        expect(changes.slice(1)).toMatchObject([
            { change: { reviewer: { kind: 'user', login: 'bo' } } },
            { change: { reviewer: { kind: 'team', login: 'core' } } }
        ]);
        await expect(run('pr.reviewer.request', { reviewers: ['me'] })).rejects.toThrow('is the author');
    });

    it('needs the reviewers when nobody reviewed the pull request', async () => {
        const { run, approvals } = setup({ pullRequest: { ...pullRequest, reviewRequests: [], reviews: [] } });
        await expect(run('pr.reviewer.request')).rejects.toThrow('Give the reviewers');
        expect(approvals).toHaveLength(0);
    });

    it('returns the stack of a pull request', async () => {
        const { run } = setup();
        const result = await run('pr.stack');
        expect(result.message).toContain('Stack of 2 pull requests, the top first:');
        expect(result.message).toContain('→ #7');
        expect(result.current).toBe(7);
    });

    it('returns the merge queue of the base branch of a pull request', async () => {
        const { run } = setup();
        const result = await run('pr.queue');
        expect(result.message).toContain('1 pull request in front of #7 in the merge queue of main.');
        expect(result.message).toContain('→ 2. #7');
        expect(result).toMatchObject({ inQueue: true, ahead: 1, total: 2 });
    });

    it('fails for a base branch without a merge queue', async () => {
        const { run } = setup({ pullRequest: { ...pullRequest, baseRefName: 'dev' } });
        await expect(run('pr.queue')).rejects.toThrow('has no merge queue');
    });

    it('needs a number outside a worktree with a pull request', async () => {
        const { run } = setup();
        await expect(run('pr.get', { repo: 'api' }, '/tmp')).rejects.toThrow('Give the number');
        await expect(run('pr.get', { worktree: 'busy' })).rejects.toThrow('has no pull request');
    });
});

describe('the task operations', () => {
    it('reads and moves the task of the worktree', async () => {
        const { run, taskRequests } = setup();
        expect((await run('task.get')).message).toContain('ENG-1: Login');
        expect((await run('task.status', { status: 'in review' })).message).toBe('Moved ENG-1 to "In review".');
        expect(taskRequests.at(-1)).toEqual({ method: 'tasks/update', params: { id: 't1', status: 'in-review' } });
        await expect(run('task.status', { status: 'Nope' })).rejects.toThrow('The statuses are: "Open", "In review"');
    });

    it('comments on any task of a connection', async () => {
        const { run, taskRequests, approvals } = setup();
        await run('task.comment', { body: 'Done', task: 't9', connection: 'ClickUp' }, '/tmp');
        expect(approvals[0]).toMatchObject({ tool: 'task.comment', worktree: '/Users/me' });
        expect(taskRequests.at(-1)).toEqual({ method: 'comments/create', params: { taskId: 't9', body: 'Done' } });
    });

    it('shows the progress of the task of the worktree', async () => {
        const { run } = setup({
            branchPullRequest: {
                state: 'OPEN',
                isDraft: false,
                mergeable: 'MERGEABLE',
                reviewDecision: 'REVIEW_REQUIRED',
                headRefOid: 'abc',
                url: 'https://github.com/o/app/pull/7'
            },
            factories: [{ id: 'line-a', name: 'Line A', repos: ['/r/app'] }],
            automations: [automation({ binding: { factories: ['line-a'] } })]
        });
        const result = await run('task.progress');
        expect(result).toMatchObject({ worktree: '/w/app/login', factory: { name: 'Line A' }, current: 'review', state: 'waiting' });
        expect(result.message).toContain('The pull request is waiting for a review.');
        expect(result.message).toContain('[x] CI (automated)');
    });

    it('shows a lane for each linked pull request, also after the worktree is gone', async () => {
        const link = (number: number): TaskPullRequest => ({
            task: { connectionId: 'c1', pluginId: 'clickup', taskId: 't1', title: 'Login' },
            pullRequest: { repo: { owner: 'o', name: number === 7 ? 'app' : 'api' }, number, url: `https://github.com/o/x/pull/${number}` },
            source: 'manual',
            createdAt: number
        });
        const { run } = setup({ links: {}, pullRequestLinks: [link(7), link(3)] });
        const result = await run('task.progress', { task: 't1', connection: 'ClickUp' }, '/tmp');
        expect(result).toMatchObject({ current: 'merge', state: 'waiting' });
        // The oldest link comes first.
        expect(result.pullRequests).toEqual([
            expect.objectContaining({ label: 'api#3', current: 'merge' }),
            expect.objectContaining({ label: 'app#7', current: 'merge' })
        ]);
        expect(result.message).toContain('api#3');
    });

    it('links, lists, and unlinks a pull request of a task', async () => {
        const { run, approvals } = setup();
        expect((await run('task.pr.link', { pr: 'o/app#7' })).message).toBe('Linked o/app#7 to ENG-1: Login.');
        expect(approvals.at(-1)).toMatchObject({ tool: 'task.pr.link' });
        expect((await run('task.pr.link', { pr: 'o/app#7' })).message).toBe('o/app#7 is already linked to ENG-1: Login.');
        expect((await run('task.pr.list')).message).toContain('https://github.com/o/app/pull/7');
        expect((await run('task.pr.list', { pr: 'https://github.com/o/app/pull/7' })).message).toContain('ENG-1: Login  [manual]');
        await expect(run('task.pr.unlink', { pr: 'o/app#8' })).rejects.toThrow('Its pull requests are: https://github.com/o/app/pull/7.');
        expect((await run('task.pr.unlink', { pr: 'o/app#7' })).message).toContain('does not add it again');
        expect((await run('task.pr.list')).message).toBe('The task "Login" has no linked pull requests.');
    });

    it('finds the pull requests of older work in the stats log', async () => {
        const { run } = setup({
            links: {},
            statsEvents: [
                { v: 1, at: 1, type: 'start', worktree: '/w/old', task: 'ENG-1 Login' },
                { v: 1, at: 2, type: 'merge', worktree: '/w/old', number: 7, url: 'https://github.com/o/app/pull/7' }
            ]
        });
        const result = await run('task.progress', { task: 't1', connection: 'ClickUp' }, '/tmp');
        expect(result.pullRequests).toEqual([expect.objectContaining({ label: 'app#7', url: 'https://github.com/o/app/pull/7' })]);
        expect((await run('task.pr.list', { task: 't1', connection: 'ClickUp' }, '/tmp')).message).toContain('[worktree]');
    });

    it('refuses a pull request value that it cannot read', async () => {
        const { run, approvals } = setup();
        await expect(run('task.pr.link', { pr: 'seven' })).rejects.toThrow('"owner/name#number"');
        expect(approvals).toEqual([]);
    });

    it('tells how to give a task a worktree', async () => {
        const { run } = setup({ links: {} });
        await expect(run('task.progress', { task: 't9', connection: 'ClickUp' }, '/tmp')).rejects.toThrow('has no worktree and no pull request');
    });

    it('creates a task in the selected collection', async () => {
        const { run, taskRequests } = setup();
        await run('task.create', { title: 'New', description: 'Body' });
        expect(taskRequests.at(-1)).toEqual({ method: 'tasks/create', params: { collection: 'list1', title: 'New', description: 'Body' } });
    });
});

describe('agent review operations', () => {
    const swarm: ReviewSwarmSettings = { ...DEFAULT_REVIEW_SWARM, defaultReviewers: ['security'], rounds: 1 };

    it('lists the reviewers with the defaults of the repository of the worktree', async () => {
        const { run, swarmRepos } = setup({ reviewSwarm: swarm });
        const result = await run('review.reviewers');
        expect(swarmRepos).toEqual([['o/app']]);
        expect(result.defaultReviewers).toEqual(['security']);
        expect(result.rounds).toBe(1);
        expect(result.message).toContain('security  (default)');
        expect(result.message).toContain('Default for o/app: Security, then 1 check round.');
    });

    it('lists the agent, the model, and the strictness of a reviewer', async () => {
        const [first, ...others] = swarm.reviewers;
        const { run } = setup({ reviewSwarm: { ...swarm, reviewers: [{ ...first, agentId: 'codex', model: 'gpt-6', strictness: 'strict' }, ...others] } });
        const result = await run('review.reviewers');
        expect(result.message).toContain('security  (default)  [agent: codex, model: gpt-6, strictness: strict]');
        expect(result.message).toContain('compliance  Compliance.');
    });

    it('lists the global defaults outside a worktree', async () => {
        const { run, swarmRepos } = setup({ reviewSwarm: swarm });
        const result = await run('review.reviewers', {}, '/tmp');
        expect(swarmRepos).toEqual([[]]);
        expect(result.message).toContain('Default: Security, then 1 check round.');
    });

    it('starts a review with the chosen reviewers after the approval', async () => {
        const { run, approvals, pages } = setup({ reviewSwarm: swarm });
        const result = await run('review.run', { reviewers: ['security', 'tests'], rounds: 2, strictness: 'strict' });
        expect(approvals.at(-1)?.summary).toContain('Security and Tests, then 2 check rounds');
        expect(pages.at(-1)).toEqual({
            action: 'review.run',
            repo: { owner: 'o', name: 'app' },
            number: 7,
            strictness: 'strict',
            reviewers: ['security', 'tests'],
            rounds: 2
        });
        expect(result.message).toContain('Started the agent review of #7');
    });

    it('refuses an unknown reviewer before the approval, and names the valid reviewers', async () => {
        const { run, approvals } = setup({ reviewSwarm: swarm });
        await expect(run('review.run', { reviewers: ['speed'] })).rejects.toThrow(/"speed".*security, architecture/);
        expect(approvals).toHaveLength(0);
    });

    it('refuses a second review while one is running', async () => {
        const { run, approvals } = setup({ agentReviews: [{ status: 'running', comments: [] }] });
        await expect(run('review.run')).rejects.toThrow(/is running/);
        expect(approvals).toHaveLength(0);
    });

    it('waits until the review is done, and returns the comments', async () => {
        const done: AgentReviewSnapshot = {
            status: 'done',
            agent: 'Claude Code',
            reviewers: 2,
            rounds: 1,
            summary: 'One problem.',
            comments: [{ path: 'src/login.ts', line: 3, side: 'RIGHT', reviewer: 'Security', body: '**Must fix:** Check the token.', accepted: false }]
        };
        const { run } = setup({
            agentReviews: [{ status: 'none', comments: [] }, { status: 'running', progress: '1 of 2 reviewers are done', comments: [] }, done]
        });
        const result = await run('review.run', { wait: true });
        expect(result.agentReview).toEqual(done);
        expect(result.message).toContain('by Claude Code (2 reviewers and 1 check round): 1 comment.');
        expect(result.message).toContain('src/login.ts line 3  (Security)');
    });

    it('sets the approval for the end of a running review', async () => {
        const { run, approvals, pages, prCalls } = setup({ agentReviews: [{ status: 'running', comments: [] }] });
        const result = await run('review.approve');
        expect(approvals.at(-1)?.summary).toContain('Approve #7 "Add login"');
        expect(pages.at(-1)).toEqual({ action: 'review.approve', repo: { owner: 'o', name: 'app' }, number: 7, headRefOid: 'abc' });
        expect(result.agentReview).toMatchObject({ autoApprove: { status: 'waiting' } });
        expect(prCalls.filter(call => call.startsWith('review'))).toEqual([]);
    });

    it('refuses an approval without a running review, and a cancel without an approval', async () => {
        const { run, approvals } = setup({ agentReviews: [{ status: 'done', comments: [] }] });
        await expect(run('review.approve')).rejects.toThrow(/review\.run.*pr\.review/);
        await expect(run('review.approve', { cancel: true })).rejects.toThrow('No approval of #7 waits');
        expect(approvals).toHaveLength(0);
    });

    it('stops an approval that waits for a review', async () => {
        const { run, pages } = setup({ agentReviews: [{ status: 'running', comments: [], autoApprove: { status: 'waiting' } }] });
        await run('review.approve', { cancel: true });
        expect(pages.at(-1)).toMatchObject({ action: 'review.approve', cancel: true });
    });

    it('returns the review of the pull request of the worktree', async () => {
        const { run } = setup({ agentReviews: [{ status: 'running', progress: 'Check round is running', comments: [] }] });
        const result = await run('review.get');
        expect(result.message).toBe('The agent review of #7 is running: Check round is running.');
    });

    it('lists the steps of a running review', async () => {
        const steps = [
            { key: 'reviewer:security', name: 'Security', state: 'failed' as const, error: 'The agent stopped.' },
            { key: 'check:1', name: 'Check round', state: 'running' as const }
        ];
        const { run } = setup({ agentReviews: [{ status: 'running', steps, comments: [] }] });
        const result = await run('review.get');
        expect(result.message).toBe('The agent review of #7 is running.\n- Security: Failed. The agent stopped.\n- Check round: Running');
    });
});

describe('group.review.run', () => {
    it('starts a review of the group with the defaults of its repositories', async () => {
        const { run, approvals, pages, swarmRepos } = setup({ reviewSwarm: { ...DEFAULT_REVIEW_SWARM, defaultReviewers: ['security', 'architecture'] } });
        const result = await run('group.review.run', { group: 'Login group', rounds: 1 });
        expect(swarmRepos).toEqual([['o/app', 'o/api']]);
        expect(approvals.at(-1)?.summary).toBe(
            'Review the PR group "Login group" (2 pull requests) with agents: Security and Architecture, then 1 check round'
        );
        expect(pages.at(-1)).toEqual({ action: 'group.review.run', groupId: 'g1', rounds: 1 });
        expect(result.message).toContain('Started the review of "Login group"');
    });

    it('refuses a second review while one is running', async () => {
        const { run, approvals } = setup({ groupRuns: [{ status: 'running' }] });
        await expect(run('group.review.run', { group: 'g1' })).rejects.toThrow(/is running/);
        expect(approvals).toHaveLength(0);
    });

    it('waits until the review is done, and returns the saved review', async () => {
        const { run } = setup({ groupRuns: [{ status: 'idle' }, { status: 'running', progress: '1 of 2 reviewers are done' }, { status: 'idle' }] });
        const result = await run('group.review.run', { group: 'g1', wait: true });
        expect(result.message).toContain('Review of "Login group"');
        expect(result.message).toContain('[c1] src/login.ts:12');
    });

    it('gives the error of a failed review', async () => {
        const { run } = setup({ groupRuns: [{ status: 'idle' }, { status: 'error', error: 'All reviewers failed.' }] });
        await expect(run('group.review.run', { group: 'g1', wait: true })).rejects.toThrow('The review of "Login group" failed: All reviewers failed.');
    });
});

describe('remote repositories and worktrees', () => {
    const remoteWorktree = 'sw-ssh://build-1/home/me/.shipwarden/worktrees/api/fix';

    it('adds a folder on an SSH host to a project through the page', async () => {
        const { run, approvals, pages } = setup();
        const result = await run('project.repo.add', { folder: '/home/me/src/web/', host: 'Build 1', project: 'Shop' });
        expect(approvals).toMatchObject([
            { summary: 'Add the repository "sw-ssh://build-1/home/me/src/web" to the project "Shop". Its repository on the code host is o/web.' }
        ]);
        // The add saves exactly the repository of the dialog. It does not read the remote on the host again.
        expect(pages).toEqual([
            { action: 'project.repo.add', projectId: 'p1', folder: 'sw-ssh://build-1/home/me/src/web', known: { repo: { owner: 'o', name: 'web' } } }
        ]);
        expect(result).toMatchObject({ project: 'p1' });
    });

    it('shows the saved repository and the new repository when the remote of a host folder changed', async () => {
        const web = 'sw-ssh://build-1/home/me/src/web';
        const { run, approvals, pages } = setup({ hostRepoRefs: { [web]: { owner: 'o', name: 'web' } }, hostRepo: { owner: 'org', name: 'private' } });
        await run('project.repo.add', { folder: web });
        expect(approvals[0]).toMatchObject({
            summary:
                'Add the repository "sw-ssh://build-1/home/me/src/web" to the project "Shop". Its repository on the code host is org/private. ShipWarden saved o/web for this repository before. This approval replaces it with org/private.',
            once: true
        });
        expect(pages[0]).toMatchObject({ known: { repo: { owner: 'org', name: 'private' }, replace: true } });
        // A remote that is not on a code host saves nothing.
        const none = setup({ hostRepo: null });
        await none.run('project.repo.add', { folder: web });
        expect(none.approvals[0].summary).toContain('Its "origin" remote is not on a code host.');
        expect(none.pages[0]).toMatchObject({ known: { repo: null } });
    });

    it('adds a local folder or a sw-ssh:// URI without "host"', async () => {
        const { run, pages } = setup();
        await run('project.repo.add', { folder: '/r/web' });
        await run('project.repo.add', { folder: 'sw-ssh://build-1/srv/web' });
        expect(pages.map(page => (page as { folder: string }).folder)).toEqual(['/r/web', 'sw-ssh://build-1/srv/web']);
    });

    it('checks the folder, the host, and the project of project.repo.add before the approval', async () => {
        const { run, approvals, pages } = setup({ remote: true });
        await expect(run('project.repo.add', { folder: 'src/web' })).rejects.toThrow('is not an absolute path');
        await expect(run('project.repo.add', { folder: '/srv/web', host: 'nope' })).rejects.toThrow('The hosts are: build-1 (Build 1)');
        await expect(run('project.repo.add', { folder: 'sw-ssh://build-1/srv', host: 'build-1' })).rejects.toThrow('Do not give both');
        await expect(run('project.repo.add', { folder: 'sw-ssh://local/srv' })).rejects.toThrow('is not a valid URI');
        await expect(run('project.repo.add', { folder: '/home/me/src/api', host: 'build-1' })).rejects.toThrow('has the repository');
        await expect(run('project.repo.add', { folder: '/r/web', project: 'Other' })).rejects.toThrow('No project has the ID or the name "Other"');
        expect(approvals).toEqual([]);
        expect(pages).toEqual([]);
    });

    it('clones a repository on an SSH host and adds the clone through the page', async () => {
        const { run, approvals, pages, clones } = setup();
        const result = await run('project.repo.clone', { repo: 'acme/web', host: 'Build 1', folder: '~/src/', project: 'Shop' });
        expect(approvals).toMatchObject([{ summary: 'Clone acme/web to ~/src/web on the host "Build 1" and add it to the project "Shop"' }]);
        expect(clones).toEqual([{ repo: 'acme/web', host: { host: 'build-1', folder: '~/src' } }]);
        // The add gets the cloned repository. It does not read the remote on the host.
        expect(pages).toEqual([
            {
                action: 'project.repo.add',
                projectId: 'p1',
                folder: 'sw-ssh://build-1/home/me/src/web',
                known: { repo: { owner: 'acme', name: 'web' } }
            }
        ]);
        expect(result).toMatchObject({ project: 'p1', folder: 'sw-ssh://build-1/home/me/src/web' });
    });

    it('clones a repository on this Mac without "host"', async () => {
        const { run, approvals, pages, clones } = setup();
        await run('project.repo.clone', { repo: 'https://github.com/acme/web' });
        await run('project.repo.clone', { repo: 'gitlab:group/sub/lib' });
        expect(approvals.map(item => item.summary)).toEqual([
            'Clone acme/web on this Mac and add it to the project "Shop"',
            'Clone group/sub/lib on this Mac and add it to the project "Shop"'
        ]);
        expect(clones).toEqual([{ repo: 'acme/web' }, { repo: 'gitlab:group/sub/lib' }]);
        expect(pages.map(page => (page as { folder: string }).folder)).toEqual(['/Users/me/code/web', '/Users/me/code/lib']);
    });

    it('does not add a clone that the project has already', async () => {
        const { run, pages } = setup({ localClones: { 'o/api': '/r/api' }, codeFolder: '' });
        const result = await run('project.repo.clone', { repo: 'o/api' });
        expect(result.message).toBe('The project "Shop" has the repository "/r/api" already.');
        expect(pages).toEqual([]);
    });

    it('checks the repository, the host, the folder, and the project of project.repo.clone before the approval', async () => {
        const { run, approvals, clones } = setup();
        await expect(run('project.repo.clone', { repo: 'not a repo' })).rejects.toThrow('is not a valid repository');
        await expect(run('project.repo.clone', { repo: 'acme/web', host: 'build-1' })).rejects.toThrow('Give "folder"');
        await expect(run('project.repo.clone', { repo: 'acme/web', host: 'build-1', folder: 'src' })).rejects.toThrow('is not an absolute path');
        await expect(run('project.repo.clone', { repo: 'acme/web', host: 'nope', folder: '/srv' })).rejects.toThrow('The hosts are: build-1 (Build 1)');
        await expect(run('project.repo.clone', { repo: 'acme/web', folder: '/srv' })).rejects.toThrow('Give "folder" only with "host"');
        await expect(run('project.repo.clone', { repo: 'acme/web', project: 'Other' })).rejects.toThrow('No project has the ID or the name "Other"');
        expect(approvals).toEqual([]);
        expect(clones).toEqual([]);
        const unset = setup({ codeFolder: '' });
        await expect(unset.run('project.repo.clone', { repo: 'acme/web' })).rejects.toThrow('The code folder is not set');
        const offline = setup({ hostState: 'offline' });
        await expect(offline.run('project.repo.clone', { repo: 'acme/web', host: 'build-1', folder: '/srv' })).rejects.toThrow('The host "Build 1" is offline');
        expect([...unset.approvals, ...offline.approvals]).toEqual([]);
    });

    it('gives the error of a failed clone and adds nothing', async () => {
        const { run, pages } = setup({ cloneError: 'git clone failed: Repository not found.' });
        await expect(run('project.repo.clone', { repo: 'acme/web', host: 'build-1', folder: '/srv' })).rejects.toMatchObject({
            code: 'failed',
            message: 'git clone failed: Repository not found.'
        });
        expect(pages).toEqual([]);
    });

    it('refuses a host that is not connected before the approval', async () => {
        const { run, approvals } = setup({ remote: true, hostState: 'reconnecting' });
        await expect(run('project.repo.add', { folder: '/srv/web', host: 'build-1' })).rejects.toThrow('The host "Build 1" is reconnecting');
        await expect(run('worktree.create', { branch: 'new', repo: REMOTE_REPO })).rejects.toThrow('The host "Build 1" is reconnecting');
        await expect(run('worktree.remove', { worktree: remoteWorktree })).rejects.toThrow('The host "Build 1" is reconnecting');
        expect(approvals).toEqual([]);
    });

    it('gives the state of the host when the list has no worktrees of the host', async () => {
        const { run, runAsAgent } = setup({ remote: true, hostState: 'offline' });
        await expect(run('worktree.remove', { worktree: remoteWorktree })).rejects.toThrow('The host "Build 1" is offline');
        await expect(runAsAgent('agent.list', {}, remoteWorktree)).rejects.toThrow('The host "Build 1" is offline');
        await expect(run('worktree.remove', { worktree: 'missing' })).rejects.toThrow('No worktree has the path, branch, or name "missing"');
        const result = await run('worktree.list', { all: true });
        expect(result.unavailable).toEqual([{ repo: REMOTE_REPO, host: 'Build 1', state: 'offline' }]);
        expect(result.message).toContain(`${REMOTE_REPO}: The host "Build 1" is offline.`);
    });

    it('lists the worktrees of a remote repository', async () => {
        const { run } = setup({ remote: true });
        const result = await run('worktree.list', {}, remoteWorktree);
        expect((result.worktrees as McpWorktree[]).map(item => item.path)).toEqual([REMOTE_REPO, remoteWorktree]);
        expect(result.message).toContain(remoteWorktree);
    });

    it('creates and removes a remote worktree through the page', async () => {
        const { run, approvals, pages } = setup({ remote: true });
        await run('worktree.create', { branch: 'new', repo: REMOTE_REPO });
        await run('worktree.remove', { worktree: 'fix' }, remoteWorktree);
        expect(approvals.map(item => item.summary)).toEqual(['Create the worktree "new" in api', 'Remove the worktree "fix"']);
        expect(pages).toEqual([
            { action: 'worktree.create', repoPath: REMOTE_REPO, branch: 'new', baseRef: undefined, agentId: undefined, prompt: undefined },
            { action: 'worktree.remove', repoPath: REMOTE_REPO, worktreePath: remoteWorktree, deleteBranch: false }
        ]);
    });

    it('creates a remote worktree with an agent that the check of the host found', async () => {
        const { run, approvals, pages } = setup({ remote: true, hostAgents: ['claude'] });
        await run('worktree.create', { branch: 'new', repo: REMOTE_REPO, prompt: 'Fix it' });
        expect(approvals).toHaveLength(1);
        expect(pages[0]).toMatchObject({ action: 'worktree.create', repoPath: REMOTE_REPO, prompt: 'Fix it' });
    });

    it('refuses an agent that is not on the host before the approval', async () => {
        const { run, approvals, pages } = setup({ remote: true, hostAgents: ['claude'] });
        await expect(run('worktree.create', { branch: 'new', repo: REMOTE_REPO, agent: 'codex' })).rejects.toThrow(
            'The agent "codex" is not installed on the host "Build 1". The agents on the host are: claude.'
        );
        await expect(run('agent.start', { agent: 'codex' }, remoteWorktree)).rejects.toThrow('The agent "codex" is not installed');
        await expect(run('agent.send', { prompt: 'Hi' }, remoteWorktree)).resolves.toBeDefined();
        const none = setup({ remote: true, hostAgents: [] });
        await expect(none.run('agent.send', { prompt: 'Hi' }, remoteWorktree)).rejects.toThrow('The agents on the host are: none.');
        expect(approvals).toHaveLength(1);
        expect(pages.map(page => page.action)).toEqual(['agent.send']);
    });

    it('starts an agent in a remote worktree without a check result of the host', async () => {
        const { run, pages } = setup({ remote: true });
        await run('agent.start', { agent: 'codex' }, remoteWorktree);
        expect(pages).toEqual([{ action: 'agent.start', repoPath: REMOTE_REPO, worktreePath: remoteWorktree, agentId: 'codex', prompt: undefined }]);
    });

    it('lists, waits for, answers, and stops the agents of a remote worktree', async () => {
        const sessions: TerminalSession[] = [
            { id: 'r1', title: 'Claude Code', cwd: remoteWorktree, worktreePath: remoteWorktree, isAgent: true, exited: false, agentState: 'waiting' },
            { id: 's1', title: 'Claude Code', cwd: '/w', worktreePath: '/w/app/login', isAgent: true, exited: false, agentState: 'idle' }
        ];
        const dialog: AgentDialog = { question: 'Allow?', selected: 1, choices: [{ number: 1, label: 'Yes' }] };
        const { run, pages } = setup({ remote: true, sessions, dialog });
        expect((await run('agent.list', {}, remoteWorktree)).agents).toEqual([
            { session: 'r1', title: 'Claude Code', worktree: remoteWorktree, state: 'waiting' }
        ]);
        await run('agent.answer', { choice: 1 }, remoteWorktree);
        await run('agent.stop', {}, remoteWorktree);
        expect(pages.slice(-2)).toEqual([
            { action: 'agent.answer', sessionId: 'r1', choice: 1, label: 'Yes' },
            { action: 'agent.stop', sessionIds: ['r1'] }
        ]);
        expect(await run('agent.wait', {}, remoteWorktree)).toMatchObject({ state: 'waiting', title: 'Claude Code' });
    });

    it('refuses agent operations on a host that is not connected before the approval', async () => {
        const sessions: TerminalSession[] = [
            { id: 'r1', title: 'Claude Code', cwd: remoteWorktree, worktreePath: remoteWorktree, isAgent: true, exited: false, agentState: 'waiting' }
        ];
        const dialog: AgentDialog = { question: 'Allow?', selected: 1, choices: [{ number: 1, label: 'Yes' }] };
        const { run, approvals, pages } = setup({ remote: true, sessions, dialog, hostState: 'offline' });
        await expect(run('agent.start', {}, remoteWorktree)).rejects.toThrow('The host "Build 1" is offline');
        await expect(run('agent.send', { prompt: 'Hi' }, remoteWorktree)).rejects.toThrow('The host "Build 1" is offline');
        await expect(run('agent.answer', { choice: 1 }, remoteWorktree)).rejects.toThrow('The host "Build 1" is offline');
        await expect(run('agent.stop', { session: 'r1' })).rejects.toThrow('The host "Build 1" is offline');
        expect(approvals).toEqual([]);
        expect(pages.filter(page => page.action !== 'agent.dialog')).toEqual([]);
    });

    it('reads the pull request and the checks of the branch of a remote worktree', async () => {
        const { run, approvals, prCalls } = setup({ remote: true, pullRequest: { ...pullRequest, reviews: [], issueComments: [] } as PullRequest });
        const result = await run('pr.get', {}, REMOTE_WORKTREE);
        expect(result.message).toContain('#7  Add login');
        expect((await run('pr.checks', {}, REMOTE_WORKTREE)).message).toBeTruthy();
        expect(prCalls).toEqual([`get ${REMOTE_WORKTREE} #7`, `get ${REMOTE_WORKTREE} #7`]);
        expect(approvals).toEqual([]);
    });

    it('lists the pull requests of a remote repository', async () => {
        const { run } = setup({ remote: true });
        expect(await run('pr.list', { repo: REMOTE_REPO })).toMatchObject({ repository: 'o/app', message: 'No open pull requests in api.' });
        const only = setup({ repos: ['/r/app', 'sw-ssh://build-1/home/me/src/solo'] });
        expect(await only.run('pr.list', { repo: 'solo' })).toMatchObject({ repository: 'o/app' });
    });

    it('merges and reviews the pull request of a remote worktree after the approval', async () => {
        const { run, approvals, prCalls, pages } = setup({ remote: true });
        await run('pr.merge', { number: 7, method: 'squash' }, REMOTE_WORKTREE);
        expect(approvals.at(-1)).toMatchObject({ tool: 'pr.merge', once: true });
        expect(prCalls).toContain('merge #7 abc squash');
        await run('review.run', {}, REMOTE_WORKTREE);
        expect(approvals.at(-1)).toMatchObject({ tool: 'review.run' });
        expect(pages).toContainEqual(expect.objectContaining({ action: 'review.run', repo: { owner: 'o', name: 'app' }, number: 7 }));
    });

    it('changes the pull request of a remote worktree and requests a review, as the PR tab does', async () => {
        const reviewed = { ...pullRequest, author: { login: 'me' }, reviewRequests: [], reviews: [{ author: { login: 'ann' }, state: 'CHANGES_REQUESTED' }] };
        const { run, approvals, changes } = setup({ remote: true, pullRequest: reviewed as unknown as PullRequest });
        await run('pr.update', { title: 'Fix login' }, REMOTE_WORKTREE);
        expect(approvals.at(-1)).toMatchObject({ tool: 'pr.update' });
        expect(changes.at(-1)).toMatchObject({ kind: 'changed', change: { kind: 'details', title: 'Fix login' } });
        expect((await run('pr.reviewer.request', {}, REMOTE_WORKTREE)).message).toBe('Requested a review of #7 from ann.');
        expect(changes.at(-1)).toMatchObject({ kind: 'changed', change: { kind: 'reviewer', reviewer: { login: 'ann' }, add: true } });
    });

    it('returns the stack of the pull request of a remote worktree', async () => {
        const { run, approvals } = setup({ remote: true });
        const result = await run('pr.stack', {}, REMOTE_WORKTREE);
        expect(result.current).toBe(7);
        expect(approvals).toEqual([]);
    });

    it('refuses the pull request operations of a remote worktree while its host is offline', async () => {
        const { run, approvals, prCalls } = setup({ remote: true, hostState: 'offline' });
        await expect(run('pr.update', { title: 'Fix login' }, REMOTE_WORKTREE)).rejects.toThrow('The host "Build 1" is offline');
        expect(approvals).toEqual([]);
        expect(prCalls).toEqual([]);
    });

    it('links the pull request of the branch of a remote worktree to a task', async () => {
        const { run, approvals } = setup({ remote: true, branchPullRequest: { url: 'https://github.com/o/app/pull/7' } });
        expect((await run('task.pr.link', { task: 't1', connection: 'ClickUp' }, REMOTE_WORKTREE)).message).toBe('Linked o/app#7 to ENG-1: Login.');
        expect(approvals.at(-1)).toMatchObject({ tool: 'task.pr.link' });
    });

    it('refuses the chat of a plan whose repositories are all remote before the approval', async () => {
        const { run, approvals, pages } = setup({ repos: [REMOTE_REPO] });
        await expect(run('chat.send', { plan: 'plan1', message: 'Hi' })).rejects.toThrow('The chat: Not available for remote worktrees yet');
        expect(approvals).toEqual([]);
        expect(pages.filter(page => page.action === 'chat.send')).toEqual([]);
    });

    it('sends the chat of a plan with local and remote repositories', async () => {
        const { run, pages } = setup({ remote: true });
        await run('chat.send', { plan: 'plan1', message: 'Hi' });
        expect(pages.filter(page => page.action === 'chat.send')).toHaveLength(1);
    });
});

describe('plans and PR groups with remote repositories', () => {
    /** A plan with a reviewed step on the host "build-1" and a reviewed local step. */
    const remotePlan = (change: Partial<Plan> = {}) =>
        plan({
            steps: [
                { ...newStep(REMOTE_REPO), id: 's1', title: 'API', reviewed: true },
                { ...newStep('/r/app'), id: 's2', title: 'Client', reviewed: true }
            ],
            ...change
        });

    it('adds a step in a remote repository by its sw-ssh:// path', async () => {
        const { run, pages, approvals } = setup({ remote: true });
        await run('plan.step.add', { plan: 'plan1', title: 'Remote', repo: REMOTE_REPO });
        expect(pages).toEqual([{ action: 'plan.edit', planId: 'plan1', edit: { kind: 'step.add', step: { title: 'Remote', repo: REMOTE_REPO } } }]);
        expect(approvals).toHaveLength(1);
    });

    it('uses the remote repository of the current remote worktree for a new step', async () => {
        const { run, pages } = setup({ remote: true });
        await run('plan.step.add', { plan: 'plan1', title: 'Remote' }, REMOTE_WORKTREE);
        expect(pages[0]).toMatchObject({ edit: { step: { repo: REMOTE_REPO } } });
    });

    it('finds a remote repository by its folder name, and refuses a name that two repositories have', async () => {
        const only = setup({ repos: ['/r/app', REMOTE_REPO] });
        await only.run('plan.step.add', { plan: 'plan1', title: 'Remote', repo: 'api' });
        expect(only.pages[0]).toMatchObject({ edit: { step: { repo: REMOTE_REPO } } });
        const both = setup({ remote: true });
        await expect(both.run('plan.step.update', { plan: 'plan1', step: '1', repo: 'api' })).rejects.toThrow(
            `2 repositories of the project have the name "api". Give the full path of one: /r/api, ${REMOTE_REPO}.`
        );
        await expect(both.run('plan.step.add', { plan: 'plan1', title: 'X', repo: 'web' })).rejects.toThrow(
            `Its repositories are: app, /r/api, ${REMOTE_REPO}.`
        );
        expect(both.approvals).toEqual([]);
    });

    it('runs a plan with a step on a host, and names the host of the step', async () => {
        const { run, pages } = setup({ remote: true, plans: [remotePlan()] });
        const result = await run('plan.run', { plan: 'plan1' });
        expect(pages).toEqual([{ action: 'plan.run', planId: 'plan1' }]);
        expect((await run('plan.get', { plan: 'plan1' })).message).toContain('1. API  [Not started]  api (host build-1)');
        expect(result.message).toContain('2. Client  [Not started]  app');
    });

    it('refuses to run a plan whose remote repository left the project, before the approval', async () => {
        const { run, approvals } = setup({ plans: [remotePlan()] });
        await expect(run('plan.run', { plan: 'plan1' })).rejects.toThrow('the repository is not in the project anymore');
        expect(approvals).toEqual([]);
    });

    it('continues and links a pull request to a step on a host', async () => {
        const pr = { number: 3, url: 'https://github.com/o/app/pull/3', base: 'main' };
        const paused = remotePlan({
            status: 'paused',
            steps: [
                { ...remotePlan().steps[0], status: 'attention', worktreePath: REMOTE_WORKTREE },
                { ...remotePlan().steps[1], status: 'done', pr }
            ]
        });
        const { run, pages } = setup({ repos: [REMOTE_REPO, '/r/app'], plans: [paused] });
        await run('plan.step.continue', { plan: 'plan1', step: '1' });
        await run('plan.step.pr.link', { plan: 'plan1', step: '1', pr: 'o/app#7' });
        expect(pages).toEqual([
            { action: 'plan.step', planId: 'plan1', stepId: 's1', command: 'continue' },
            { action: 'plan.step.pr.link', planId: 'plan1', stepId: 's1', link: 'o/app#7', repos: [REMOTE_REPO, '/r/app'] }
        ]);
    });

    it('adds a pull request to a plan whose project has only a remote clone', async () => {
        const ran = remotePlan({ status: 'done', steps: [{ ...remotePlan().steps[0], status: 'done' }] });
        const { run, pages } = setup({ repos: [REMOTE_REPO], plans: [ran] });
        await run('plan.pr.add', { plan: 'plan1', pr: 'o/app#7' });
        expect(pages).toEqual([{ action: 'plan.pr.add', planId: 'plan1', link: 'o/app#7', repos: [REMOTE_REPO] }]);
    });

    it('makes the PR group of a plan with steps on a host, and prompts its agents', async () => {
        const pr = { number: 7, url: 'https://github.com/o/app/pull/7', base: 'main' };
        const done = remotePlan({ status: 'done', steps: [{ ...remotePlan().steps[0], status: 'done', worktreePath: REMOTE_WORKTREE, pr }] });
        const { run, pages } = setup({ repos: [REMOTE_REPO], plans: [done] });
        await run('group.create', { plan: 'plan1' });
        await run('group.prompt', { group: 'g1', prompt: 'Rename id to userId.', pullRequests: ['7'] });
        expect(pages).toEqual([
            { action: 'group.create.plan', planId: 'plan1' },
            { action: 'group.prompt', groupId: 'g1', keys: ['o/app#7'], prompt: 'Rename id to userId.', push: true }
        ]);
        expect((await run('group.get', { group: 'g1' })).message).toContain('o/app#7  Add login  (step 1)');
    });
});
