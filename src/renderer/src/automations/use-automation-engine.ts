import { useCallback, useEffect, useMemo } from 'react';
import { useQueries, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type { McpWatch } from '@shared/mcp';
import { isWorktreeTrigger, type Automation } from '@shared/automations';
import { scopedAutomations } from '@shared/factories';
import type { BranchSummary } from '@shared/github';
import type { AppSettings } from '@shared/settings';
import type { TaskLink } from '@shared/tasks';
import type { TerminalSession } from '@shared/terminal';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import type { Worktree } from '@shared/worktrees';
import { onDashboardNews } from '../dashboard-store';
import { branchSummariesQuery, summariesByRepo } from '../github/use-branch-status';
import { keyRoots } from '../query-client';
import { useOverlaps } from '../git/overlap-query';
import { useUsage } from '../usage-query';
import { useAutomationList, useAutomationRuns, useEngineOwned } from './automation-queries';
import { automationEngine, type EngineActions, type EnginePlace } from './engine';

/** The engine checks schedules, task collections and held runs at this interval. */
const TICK_MS = 30_000;
/** The worktree lists of the other projects load again at this interval. They are local git data. */
const PLACES_MS = 60_000;

interface Options {
    settingsLoaded: boolean;
    appSettings: AppSettings;
    sessions: TerminalSession[];
    /** The repositories of all projects. */
    allRepos: string[];
    /** The repositories of the active project. Their summaries and worktrees load already. */
    activeRepos: string[];
    worktreesByRepo: Record<string, Worktree[]>;
    /** The branch summaries of the active project. */
    summaries: Record<string, Record<string, BranchSummary>>;
    links: Record<string, TaskLink>;
    actions: EngineActions;
}

/**
 * Runs the automation engine while the app is open. It gives the engine the state of the app, the events and a timer.
 * When no automation is on and the setting "Remove merged worktrees" is off, it loads nothing more than the app loads already.
 */
export function useAutomationEngine(options: Options): void {
    const { list, loaded: listLoaded } = useAutomationList();
    const { loaded: runsLoaded } = useAutomationRuns();
    const usage = useUsage();
    // The engine matches with the repositories of the factories. These copies are never saved.
    const automations = useMemo(() => scopedAutomations(list.automations, list.factories), [list.automations, list.factories]);
    const active = useMemo(() => automations.filter(automation => automation.status !== 'off'), [automations]);
    const removeMerged = options.appSettings.worktrees.removeMerged;
    // The setting "Remove merged worktrees" watches the pull requests of the worktrees, as a "pr.merged" automation does.
    // A "worktree.overlap" automation uses local git only, so it loads no pull requests.
    const watchesPullRequests = (automation: Automation) => isWorktreeTrigger(automation.trigger.type) && automation.trigger.type !== 'worktree.overlap';
    // The watches of the MCP tool watch_pull_request. The main process sends each change.
    const queryClient = useQueryClient();
    const watchQuery = useQuery({ queryKey: keyRoots.mcpWatches, queryFn: () => window.shipwarden.mcp.watches(), staleTime: Number.POSITIVE_INFINITY });
    useEffect(() => window.shipwarden.mcp.onWatchesChanged(next => queryClient.setQueryData<McpWatch[]>(keyRoots.mcpWatches, next)), [queryClient]);
    const watches = useMemo(() => watchQuery.data ?? [], [watchQuery.data]);
    const watchesWorktrees = removeMerged || active.some(watchesPullRequests) || watches.length > 0;

    // The worktrees of all projects. An agent or a pull request of another project can start a run too.
    const repoKey = options.allRepos.join('\0');
    const otherRepos = useMemo(() => (repoKey ? repoKey.split('\0') : []).filter(repo => !options.activeRepos.includes(repo)), [repoKey, options.activeRepos]);
    const placesKey = [...keyRoots.automations, 'places', ...otherRepos];
    const otherWorktrees = useQuery({
        queryKey: placesKey,
        queryFn: async () => {
            // A repository on an offline host keeps its last list, so its events still find their worktrees.
            const last = queryClient.getQueryData<Record<string, Worktree[]>>(placesKey);
            const listOf = (repo: string) =>
                window.shipwarden.worktrees.list(repo).catch((): Worktree[] => (isRemoteWorkspacePath(repo) ? (last?.[repo] ?? []) : []));
            return Object.fromEntries(await Promise.all(otherRepos.map(async repo => [repo, await listOf(repo)] as const)));
        },
        enabled: (active.length > 0 || watchesWorktrees) && otherRepos.length > 0,
        staleTime: PLACES_MS,
        refetchInterval: PLACES_MS
    });
    const places = useMemo<EnginePlace[]>(() => {
        const byRepo = { ...(otherWorktrees.data ?? {}), ...options.worktreesByRepo };
        return Object.entries(byRepo).flatMap(([repo, worktrees]) => worktrees.map(worktree => ({ repo, worktree })));
    }, [otherWorktrees.data, options.worktreesByRepo]);

    // The repositories to watch: the active project, the repositories with an agent, and the repositories of the
    // automations. The active project polls its summaries already. The other summaries load each minute while an
    // automation needs them. One request covers a repository.
    const sessionRepos = options.sessions
        .filter(session => session.isAgent && !session.exited)
        .map(session => places.find(place => place.worktree.path === session.worktreePath)?.repo);
    const boundRepos = active.flatMap(automation => (watchesPullRequests(automation) ? (automation.binding.repos ?? []) : []));
    const extraKey = watchesWorktrees
        ? [...new Set([...sessionRepos, ...boundRepos].filter((repo): repo is string => !!repo && !options.activeRepos.includes(repo)))].sort().join('\0')
        : '';
    const extraRepos = useMemo(() => (extraKey ? extraKey.split('\0') : []), [extraKey]);
    const combine = useCallback((results: UseQueryResult<Record<string, BranchSummary>>[]) => summariesByRepo(extraRepos, results), [extraRepos]);
    const extraSummaries = useQueries({ queries: extraRepos.map(branchSummariesQuery), combine });
    const summaries = useMemo(() => ({ ...extraSummaries, ...options.summaries }), [extraSummaries, options.summaries]);

    // The background helper runs the automations while it holds the lock. The page runs them only with the lock.
    const owned = useEngineOwned();
    const ready = options.settingsLoaded && listLoaded && runsLoaded && owned;
    // The engine reads the newest state at each event. The state object is cheap, so it is new at each render.
    automationEngine.setContext({
        ready,
        automations,
        settings: options.appSettings.automations,
        removeMergedWorktrees: removeMerged,
        notifications: options.appSettings.notifications,
        usage,
        sessions: options.sessions,
        places,
        summaries,
        links: options.links,
        actions: options.actions,
        watches
    });

    useEffect(() => {
        if (ready) automationEngine.onSummaries(summaries);
    }, [ready, summaries]);

    // The changed files of the worktrees, for the "worktree.overlap" automations: the bound repositories, or all
    // repositories when an automation has no binding. They load only while such an automation is active.
    const overlapRules = active.filter(automation => automation.trigger.type === 'worktree.overlap');
    const overlapKey = overlapRules.some(automation => !automation.binding.repos?.length)
        ? repoKey
        : [...new Set(overlapRules.flatMap(automation => automation.binding.repos ?? []))].sort().join('\0');
    const overlapRepos = useMemo(() => (overlapKey ? overlapKey.split('\0') : []), [overlapKey]);
    const overlaps = useOverlaps(overlapRepos, overlapRepos.length > 0);
    useEffect(() => {
        if (ready) automationEngine.onOverlaps(overlaps);
    }, [ready, overlaps]);

    useEffect(() => onDashboardNews(news => void automationEngine.onDashboardNews(news)), []);

    // The phone approves or skips a run that is waiting for approval. The main process sends the answer to one page.
    useEffect(
        () =>
            window.shipwarden.automations.onAnswerRun((runId, approve) => {
                const answer = approve ? automationEngine.approve(runId) : automationEngine.skip(runId);
                void answer.catch(error =>
                    console.warn(`[automations] The answer of the phone failed: ${error instanceof Error ? error.message : String(error)}`)
                );
            }),
        []
    );

    const hasTimers = active.some(automation => timerTrigger(automation));
    // biome-ignore lint/correctness/useExhaustiveDependencies: A new automation with a schedule or a task trigger starts a tick at once.
    useEffect(() => {
        if (!ready) return;
        void automationEngine.tick();
        const timer = setInterval(() => void automationEngine.tick(), TICK_MS);
        return () => clearInterval(timer);
    }, [ready, hasTimers]);
}

/** True for a trigger that the timer checks: a schedule or a task collection. */
function timerTrigger(automation: Automation): boolean {
    return automation.trigger.type === 'schedule' || automation.trigger.type === 'task.new';
}
