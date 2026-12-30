import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FolderDown, FolderGit2, FolderPlus, GitBranchPlus, PanelRight, Play, SquareTerminal } from 'lucide-react';
import { keyRoots, queryClient } from './query-client';
import { setBudgetContext } from './usage-budget';
import { useUsageData } from './usage-query';
import { LOADING_USAGE } from '@shared/usage';
import { EmptyState } from './components/EmptyState';
import { CloneRepoDialog } from './components/CloneRepoDialog';
import { startAgentAction } from './app/empty-states';
import type { PullRequest, PullRequestFile } from '@shared/github';
import type { TerminalSession, TerminalSettings } from '@shared/terminal';
import { isPanelTab, readPanelTab, RightPanel, writePanelTab, type PanelTab } from './components/RightPanel';
import { requestExplorerFocus } from './files/explorer-focus';
import { focusedSelection } from './files/focused-selection';
import { copyFilePath } from './files/file-path-copy';
import { editorListQuery, openInExternalEditor } from './files/external-editor';
import { copyPageLink, currentPageLink } from './app/page-link';
import { setPullRequestOpener } from './pull-request-links';
import { dialogOpen, promptDialog } from './components/ConfirmDialog';
import { AppCommandPalette } from './palette/AppCommandPalette';
import type { PaletteActions } from './palette/palette-commands';
import { newPlan } from '@shared/plans';
import { noteNameError, uniqueNoteName } from '@shared/notes';
import { NewWorktreeDialog } from './components/NewWorktreeDialog';
import { LinkTaskDialog } from './components/LinkTaskDialog';
import { BranchesView } from './components/BranchesView';
import { GitGraphView } from './components/GitGraphView';
import { TasksView } from './components/TasksView';
import { Sidebar } from './components/Sidebar';
import { branchSummariesQuery, useBranchStatus } from './github/use-branch-status';
import { ResizeHandle, usePanelWidth } from './components/ResizeHandle';
import { readSettingsSection, SETTINGS_SECTIONS, SettingsView } from './components/SettingsView';
import { AgentsView } from './components/AgentsView';
import { NewTabMenu } from './components/NewTabMenu';
import { ReviewView } from './components/ReviewView';
import { groupPage, reviewPage } from './app/review-page';
import { DashboardView, type ReviewTabRequest } from './components/DashboardView';
import { NotesView } from './components/NotesView';
import { AutomationsView, type AutomationRequest } from './automations/AutomationsView';
import { useAutomationRuns } from './automations/automation-queries';
import { automationEngine } from './automations/engine';
import { useCliBridge } from './app/use-cli-bridge';
import { useAutomationEngine } from './automations/use-automation-engine';
import { PlansView } from './plans/PlansView';
import { setGroupAgentActions } from './github/pr-group-agents';
import { cachedPlan, createPlan, listenForPlanChanges, usePlans } from './plans/plan-queries';
import { planRunner } from './plans/plan-runner';
import { listenForHostChanges, useHostAgentsOf } from './hosts/host-queries';
import { agentsOnHost } from '@shared/hosts';
import { AddRemoteRepoDialog } from './hosts/AddRemoteRepoDialog';
import { QueueView } from './queue/QueueView';
import { StatsView } from './stats/StatsView';
import { useStatsCi } from './stats/use-stats-ci';
import { queueRunner } from './queue/queue-runner';
import { useTaskQueue } from './queue/queue-queries';
import { useQueueRunner } from './queue/use-queue-runner';
import { PipelinesView } from './components/PipelinesView';
import { ScriptsMenu } from './components/ScriptsMenu';
import { AutomationButtons } from './automations/AutomationButtons';
import { AgentDrawer } from './components/AgentDrawer';
import { useDashboardCount, useDashboardLoader } from './dashboard-store';
import { useReviewOverviewLoader, useReviewQueue } from './github/review-overview-store';
import { reviewScopeKey, useReviewProviders } from './review-providers-store';
import type { NotificationTarget } from '@shared/api';
import type { NavLocation, ViewRoute } from '@shared/nav-history';
import { parseRepoId, pullRequestWebUrl, repoId, type RepoRef } from '@shared/github';
import { useAppearance } from './theme/appearance';
import { StatusBar } from './components/StatusBar';
import { ErrorBanner } from './components/ErrorBanner';
import { Button, IconButton } from './components/ui';
import { agentForRepo, DEFAULT_SETTINGS, repoDisplayName, suggestCodeFolder, type AppSettings } from '@shared/settings';
import { changeOnboarding, type HelpAction } from '@shared/onboarding';
import { shouldOpenWelcome } from '@shared/welcome';
import { shouldOfferTour, TOUR_STEPS, TOUR_VERSION, type TourStep } from '@shared/tour';
import { shouldShowChecklist, updatedChecklist, type ChecklistStepId } from '@shared/checklist';
import { runsAgent } from '@shared/terminal';
import { ChecklistCard } from './components/ChecklistCard';
import { ShortcutsDialog } from './components/ShortcutsDialog';
import { Tour, TourOffer } from './components/Tour';
import { StarNotice, TipNotice, useProvideTips } from './components/Tips';
import { useTips, type OnboardingChange } from './app/use-tips';
import { useStarPrompt } from './app/use-star-prompt';
import type { TipAction } from '@shared/tips';
import { WelcomeView } from './components/WelcomeView';
import { WorktreeProgressNotices } from './components/WorktreeProgressNotices';
import { focusedTab, leafOfTab, leaves, resizeSplit } from '@shared/panes';
import type { BranchSummary } from '@shared/github';
import { setPromptActions, runPromptTemplate, type PromptTarget } from './prompts/prompt-runner';
import { usePromptShortcuts } from './prompts/use-prompt-shortcuts';
import { loadPromptTemplates } from './prompts/prompt-queries';
import type { ShortcutAction, ViewAction } from '@shared/shortcuts';
import { lspBridge } from './lsp/bridge';
import { agentStateStore, withAgentStore } from './terminal/agent-state-store';
import { canPin, pinOfSession, pinRequest, pinSession, unpinSession, usePinnedSessions } from './terminal/pinned-sessions';
import { sessionIdOf, type PinnedSession, type ResumePlan } from '@shared/pinned-sessions';
import type { RecentSession } from '@shared/recent-sessions';
import { markRecentSessionResumed } from './terminal/recent-sessions';
import { addMissingSessions } from './terminal/merge-sessions';
import type { ResumePlace } from './components/PinnedSessions';
import { showToast } from './components/Toast';
import { showContextMenu, type ContextMenuItem } from './components/ContextMenu';
import { sessionListStore } from './terminal/session-list-store';
import type { ChangeSide, FileChange } from '@shared/git';
import { SidebarContext, SidebarToggle } from './components/SidebarToggle';
import { CodeFolderContext, type CodeFolderState } from './components/code-folder';
import { requestSidebarFocus } from './sidebar-focus';
import { useBrowserStates } from './browser/browser-store';
import { openLink } from './links';
import { setFileOpener } from './file-links';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import { listenForWatchWarnings } from './files/file-queries';
import { errorText } from './util';
import { BLANK_PAGE } from '@shared/browser';
import { worktreeLabel, type Worktree } from '@shared/worktrees';
import { worktreeForTask } from './components/tasks/task-view-logic';
import { PaneTree } from './app/PaneTree';
import { TabStrip } from './app/TabStrip';
import { tabInfo } from './app/tab-info';
import { renderTabView } from './app/tab-view';
import type { CloseRange, OpenMode, StripItem, TabKey } from './app/tabs';
import { useAgentActions } from './app/use-agent-actions';
import { useBrowserTabs } from './app/use-browser-tabs';
import { useNavHistory } from './app/use-nav-history';
import { answerPlace } from './agent-answers';
import { setItemChatOpen } from './chat/item-chat-store';
import { showChat } from './github/comment-chat-store';
import { useNotifications } from './app/use-notifications';
import { useProjects } from './app/use-projects';
import { useShortcuts } from './app/use-shortcuts';
import { dictationStore } from './dictation/dictation-store';
import { useStoredFlag } from './app/use-stored-flag';
import { useTerminalColors } from './app/use-terminal-colors';
import { useWorkspaceTabs } from './app/use-workspace-tabs';
import { useAutoPullRequestLinks, useTaskLinks } from './app/task-links';
import { NavigationContext, type Navigator } from './app/navigation';
import { RelatedLinks } from './components/RelatedLinks';
import { useWorktreeActions, type NewWorktreeTarget } from './app/use-worktree-actions';
import { isNavValid, isRepoView, navLocationOf, VIEW_OF_ACTION, type ContentView, type MainView } from './app/views';
import { useKeyText } from './keyboard/keymap';

/** The command that starts an agent. A setting will replace this value. */
const EXPLORER_STORAGE_KEY = 'shipwarden.explorerOpen';
const SIDEBAR_COLLAPSED_KEY = 'shipwarden.sidebarCollapsed';

const api = window.shipwarden;

/** The smallest width of the center area (tabs, terminal and editor) when the user drags a panel border. */
const MIN_WORKSPACE_WIDTH = 360;

/** Returns the width of a panel on the screen, or 0 when the panel is not shown. */
function renderedWidth(selector: string): number {
    return document.querySelector<HTMLElement>(selector)?.offsetWidth ?? 0;
}

export function App() {
    const [sessions, setSessions] = useState<TerminalSession[]>([]);
    const keyText = useKeyText();
    // The note box in the editor is outside this React tree. It reads the sessions from the store.
    useEffect(() => sessionListStore.set(sessions), [sessions]);
    const [settings, setSettings] = useState<TerminalSettings>();
    /**
     * The agent drawer of the Review view. It opens when the user sends a prompt from a pull request to the agent of a
     * worktree. The user can read the pull request and type to the agent at the same time.
     */
    const [agentDrawer, setAgentDrawer] = useState<{ sessionId: string; collapsed: boolean }>();
    const [selectedPath, setSelectedPath] = useState<string>();
    const [explorerOpen, toggleExplorer] = useStoredFlag(EXPLORER_STORAGE_KEY, true);
    const [sidebarCollapsed, toggleSidebar] = useStoredFlag(SIDEBAR_COLLAPSED_KEY, false);
    /** The center area shows the selected worktree or the task list of the repository. */
    /** The app starts on the Dashboard until the saved view of the project loads. Then the saved view shows. */
    const [mainView, setMainView] = useState<MainView>('dashboard');
    /** The repository that the commit graph page shows. */
    const [graphRepo, setGraphRepo] = useState<string>();
    /** The task that the Tasks view opens next, for example from the task link of a worktree. */
    const [taskOpen, setTaskOpen] = useState<{ connectionId: string; taskId: string; nonce: number }>();
    /**
     * The page and the query of each view, as the path and the query of a web address. The history entries keep them,
     * so a step back shows the same page with the same selections. The worktree view keeps the tab of the right panel
     * in its query. The page of the settings page is its section.
     */
    const [routes, setRoutes] = useState<Partial<Record<MainView, ViewRoute>>>({});
    const routeOf = (view: MainView): ViewRoute => routes[view] ?? {};
    /** Sets the page and the query of a view. A different page adds a history entry. A different query replaces the entry. */
    const setRoute = (view: MainView, route: ViewRoute) => setRoutes(current => ({ ...current, [view]: route }));
    /** The tab of the right panel that the user selected last. A worktree page without a tab in its query shows it. */
    const [lastPanelTab, setLastPanelTab] = useState<PanelTab>(readPanelTab);
    const routePanelTab = routes.worktree?.query?.panel;
    const panelTab = isPanelTab(routePanelTab) ? routePanelTab : lastPanelTab;
    const selectPanelTab = (tab: PanelTab) => {
        setLastPanelTab(tab);
        writePanelTab(tab);
        setRoute('worktree', { query: { ...routes.worktree?.query, panel: tab } });
    };
    /** A new value starts the views again on their entry page, for example the pull request list of Review. */
    const [viewEntry, setViewEntry] = useState(0);
    /** The last view before the settings page. The saved layout keeps it in place of the settings page. */
    const viewBeforeSettings = useRef<ContentView>('dashboard');
    useEffect(() => {
        if (mainView !== 'settings') viewBeforeSettings.current = mainView;
    }, [mainView]);
    const [appSettings, setAppSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
    /** False until the settings load. The appearance waits for them, so the start does not show the default theme. */
    const [settingsLoaded, setSettingsLoaded] = useState(false);
    /** False until the start-up effect selects the first view. A new user sees the welcome page only after that. */
    const [startupDone, setStartupDone] = useState(false);
    const { mode, palette } = useAppearance(settingsLoaded ? appSettings.appearance : undefined);
    /** The task of each worktree, by worktree path. */
    const links = useTaskLinks();
    const [error, setError] = useState<string>();
    const sidebarWidth = usePanelWidth('shipwarden.width.sidebar', 260, 180, 480);
    const explorerWidth = usePanelWidth('shipwarden.width.explorer', 300, 220, 720);
    /** A new hiding rule from a Dashboard comment, for Settings > Dashboard to fill in. */
    const [rulePrefill, setRulePrefill] = useState<{ author: string; text: string; nonce: number }>();
    /**
     * The New worktree dialog that ⌘N or the commit graph opened, with its repository. The commit graph also gives a
     * start point. Without a start point, the dialog starts from the default branch.
     */
    const [newWorktree, setNewWorktree] = useState<NewWorktreeTarget>();
    /** The worktree of the open "Link to a task" dialog. */
    const [linkTaskFor, setLinkTaskFor] = useState<Worktree>();
    /** True while the clone dialog of the empty worktree area shows. */
    const [cloneOpen, setCloneOpen] = useState(false);
    const [remoteRepoOpen, setRemoteRepoOpen] = useState(false);
    /** True while the command palette (⇧⌘P) shows. */
    const [paletteOpen, setPaletteOpen] = useState(false);
    /** A request of the command palette for the Automations view: a new automation, or an automation to edit. */
    const [automationRequest, setAutomationRequest] = useState<AutomationRequest>();
    /** True when the Tasks view must open the New task dialog, after "Create a task" in the command palette. */
    const [createTaskOnOpen, setCreateTaskOnOpen] = useState(false);
    // A view reads its request when it opens. The request then clears, so a later open of the view does not repeat it.
    useEffect(() => {
        if (automationRequest) setAutomationRequest(undefined);
    }, [automationRequest]);
    useEffect(() => {
        if (createTaskOnOpen) setCreateTaskOnOpen(false);
    }, [createTaskOnOpen]);
    /** The name of a repository in the UI: its name from the repository settings, else its folder name. */
    const repoLabel = (repo: string) => repoDisplayName(appSettings, repo);

    /** The home folder. The Terminal view keeps its tabs under it, as the worktree view keeps the tabs of a worktree under its path. */
    const homeFolder = useQuery({ queryKey: keyRoots.appInfo, queryFn: () => api.app.info(), staleTime: Number.POSITIVE_INFINITY }).data?.homeFolder;
    const terminalView = mainView === 'terminal';
    /** The notes folder. The Scratch Pad keeps its terminals and agents under it, as a worktree keeps its tabs under its path. */
    const notesFolder = useQuery({ queryKey: keyRoots.notesFolder, queryFn: () => api.notes.folder(), staleTime: Number.POSITIVE_INFINITY }).data;
    /** The session that the Scratch Pad shows in its console when it opens, for example from a notification. */
    const [notesSession, setNotesSession] = useState<string>();
    // The context menus read the editor name from the cache, so the list loads at start.
    useQuery(editorListQuery);
    /** The folder of the tabs on the screen: the home folder in the Terminal view, else the selected worktree. */
    const workspacePath = terminalView ? homeFolder : selectedPath;
    /** The home folder as a worktree, so the Terminal view can use the actions of the worktree view. It has no repository. */
    const homeWorktree = useMemo<Worktree | undefined>(
        () => (homeFolder ? { path: homeFolder, head: '', isMain: false, isBare: false, locked: false, prunable: false } : undefined),
        [homeFolder]
    );

    const tabs = useWorkspaceTabs({ selectedPath: workspacePath, setSelectedPath, sessions, setSessions, setError, previewTabs: appSettings.previewTabs });
    const { activeTab, layout, worktreeSessions, worktreeExtras, activate, openExtra, openFile } = tabs;
    const project = useProjects({
        selectedPath,
        setSelectedPath,
        mainView,
        setMainView,
        viewBeforeSettings,
        routes,
        setRoute,
        repoLabel,
        setError,
        openFiles: tabs.openFiles,
        setOpenFiles: tabs.setOpenFiles,
        activeTabs: tabs.activeTabs,
        setActiveTabs: tabs.setActiveTabs,
        panes: tabs.panes,
        setPanes: tabs.setPanes,
        sessionIds: () => sessions.map(session => session.id)
    });
    const { projects, activeProject, repos, worktreesByRepo, worktrees, selectedRepo, showProject } = project;
    const selected = worktrees.find(worktree => worktree.path === selectedPath);
    /** The repositories of all projects for the repository menu of "Start in worktree", in the order of the sidebar. */
    const repoGroups = useMemo(() => projects?.projects.map(item => ({ name: item.name, repos: item.repos })) ?? [], [projects]);
    /** The worktree of the tabs on the screen: the home folder in the Terminal view, else the selected worktree. */
    const workspaceWorktree = terminalView ? homeWorktree : selected;
    const agents = useAgentActions({
        sessions,
        setSessions,
        appSettings,
        selectedPath: workspacePath,
        selected: workspaceWorktree,
        repoOfWorktree: project.repoOfWorktree,
        activate,
        setError
    });
    const { startTerminal, sendToAgent } = agents;
    const worktreeActions = useWorktreeActions({
        appSettings,
        setAppSettings,
        activeProjectId: activeProject?.id,
        projects,
        switchProject: project.switchProject,
        repos,
        worktreesByRepo,
        worktrees,
        refreshWorktrees: project.refreshWorktrees,
        sessions,
        setSessions,
        links,
        openFiles: tabs.openFiles,
        setOpenFiles: tabs.setOpenFiles,
        setExtraTabs: tabs.setExtraTabs,
        selectedPath,
        setSelectedPath,
        setMainView,
        setNewWorktree,
        setTaskOpen,
        setLinkTaskOpen: setLinkTaskFor,
        repoLabel,
        startTerminal,
        sendToAgent,
        promptAgent: agents.promptAgent,
        prepareWorktree: agents.prepareWorktree,
        showChanges: path => {
            setSelectedPath(path);
            setMainView('worktree');
            selectPanelTab('changes');
        },
        setError
    });

    /**
     * The clone where the Review view opens the worktree of a pull request (see `openPullRequestWorktree`). An agent in a
     * clone on an SSH host gets the end of a log in the prompt, because it cannot read a log file of this Mac.
     */
    const pullRequestClonePath = async (repo: RepoRef) => (await worktreeActions.findRepoPath(repo))?.repoPath;

    /**
     * Shows the settings page on a section, for example "repo:<path>" for the settings of one repository. Each section is
     * a page of the history. Without a section, the page shows the section that the user selected last. When the
     * settings page shows already, it stays on its section.
     */
    const openSettings = (section?: string) => {
        if (!section && mainView === 'settings') return;
        setRoute('settings', { page: section ?? readSettingsSection() });
        setMainView('settings');
    };
    // The IPC listener registers one time. The ref gives it the function of the newest render.
    const openSettingsRef = useRef(openSettings);
    openSettingsRef.current = openSettings;
    /** The close button and Escape go back past the settings pages, to the page before them. See `navigate`. */
    const closeSettingsRef = useRef<() => void>(() => undefined);
    const closeSettings = useCallback(() => closeSettingsRef.current(), []);
    /**
     * Shows a view on its entry page. The sidebar and the view shortcuts use it. An open pull request or task closes, also
     * when the view shows already.
     */
    const enterView = (view: ContentView) => openViewAt(view, {});
    /** Shows a view on a page, for example a plan or a note, as a new entry of the view. */
    const openViewAt = (view: ContentView, route: ViewRoute) => {
        setRoute(view, route);
        setTaskOpen(undefined);
        setAutomationRequest(undefined);
        setCreateTaskOnOpen(false);
        setViewEntry(value => value + 1);
        setMainView(view);
    };
    /** Selects a worktree and shows the worktree view. */
    const showWorktree = (path: string) => {
        setSelectedPath(path);
        setMainView('worktree');
    };
    /** Shows the tabs of a session folder: the Terminal view for the home folder, else the worktree view. Then selects the tab of the session. */
    const showSessionTab = (worktreePath: string, sessionId?: string) => {
        if (worktreePath === notesFolder) {
            setNotesSession(sessionId);
            setMainView('notes');
            return;
        }
        if (worktreePath === homeFolder) setMainView('terminal');
        else showWorktree(worktreePath);
        if (sessionId) activate(worktreePath, `t:${sessionId}`);
    };

    /**
     * Shows the tab of an agent from the Agents view. When the agent runs in another project, the sidebar switches
     * to that project first, so the worktree is in the list.
     */
    const openAgent = async (session: TerminalSession, projectId: string | undefined) => {
        if (projectId && projectId !== projects?.activeId) {
            await project.switchProject(projectId);
        }
        if (session.worktreePath) showSessionTab(session.worktreePath, session.id);
        else setMainView('worktree');
    };

    /** Pins the session of an agent. The agent names the pin in the background. */
    const pinAgentSession = async (session: TerminalSession, place: { repoPath?: string; branch?: string } = {}) => {
        // The page list can miss the newest agent state. The store has the transcript.
        const transcript = session.agentTranscript ?? agentStateStore.getSnapshot().get(session.id)?.transcript;
        const repoPath = place.repoPath ?? (session.worktreePath ? project.repoOfWorktree(session.worktreePath) : undefined);
        const branch = place.branch ?? worktrees.find(worktree => worktree.path === session.worktreePath)?.branch;
        const request = pinRequest({ ...session, agentTranscript: transcript }, appSettings.agents, { repoPath, branch });
        if (!request) {
            showToast('ShipWarden cannot pin this session', 'Only a Claude Code session can be pinned. The session needs one prompt first.');
            return;
        }
        try {
            const pin = await pinSession(request);
            showToast('Session pinned', `${pin.naming ? 'The agent is naming it. ' : ''}Find it in Agents › Pinned sessions.`);
        } catch (err) {
            setError(errorText(err));
        }
    };

    const pins = usePinnedSessions();
    /**
     * The context menu of an entry of the tab strip: close the tab, the other tabs, the tabs to the left or to the right,
     * or all tabs. An agent tab of Claude Code can also pin or unpin its session.
     */
    const tabContextMenu = (item: StripItem, index: number) => {
        const count = tabs.stripItems.length;
        const session = item.group ? undefined : withAgentStore(sessions).find(entry => `t:${entry.id}` === item.key);
        const pin = session?.agentTranscript ? pinOfSession(pins, session) : undefined;
        const pinItems: ContextMenuItem[] =
            session && canPin(session)
                ? [pin ? { id: 'unpin', label: `Unpin “${pin.name}”` } : { id: 'pin', label: 'Pin session' }, { type: 'separator' }]
                : [];
        const closeItems: ContextMenuItem[] = [
            { id: 'close', label: 'Close' },
            { id: 'others', label: 'Close other tabs', enabled: count > 1 },
            { id: 'left', label: 'Close tabs to the left', enabled: index > 0 },
            { id: 'right', label: 'Close tabs to the right', enabled: index < count - 1 },
            { type: 'separator' },
            { id: 'all', label: 'Close all tabs', danger: true }
        ];
        void showContextMenu([...pinItems, ...closeItems]).then(async choice => {
            if (choice === 'pin' && session) void pinAgentSession(session);
            else if (choice === 'unpin' && pin) unpinAgentSession(pin);
            else if (choice === 'close') {
                if (item.group) tabs.closeGroup(item.group);
                else if (await tabs.confirmClose(item.key)) tabs.closeTabView(item.key);
            } else if (choice === 'others' || choice === 'left' || choice === 'right' || choice === 'all') {
                await tabs.closeStripRange(index, choice satisfies CloseRange);
            }
        });
    };

    /** Removes a pin. The transcript of the session stays. */
    const unpinAgentSession = (pin: PinnedSession) => {
        unpinSession(pin.id).catch(err => setError(errorText(err)));
    };

    /**
     * Resumes a Claude Code session in a worktree of any project. When the session runs already, its tab shows, because
     * two agents in one session write to the same transcript. `prepare` makes the session available in the worktree.
     */
    const resumeSession = async (sessionId: string, place: ResumePlace, prepare: () => Promise<ResumePlan>) => {
        const projectId =
            (activeProject?.repos.includes(place.repo) ? activeProject.id : undefined) ?? projects?.projects.find(item => item.repos.includes(place.repo))?.id;
        const live = withAgentStore(sessions).find(
            session => !session.exited && !!session.agentTranscript && sessionIdOf(session.agentTranscript) === sessionId
        );
        if (live) {
            await openAgent(live, projectId);
            return;
        }
        const plan = await prepare();
        if (projectId && projectId !== projects?.activeId) {
            await project.switchProject(projectId);
        }
        const session = await api.terminals.create({
            cwd: place.worktree.path,
            worktreePath: place.worktree.path,
            title: plan.agentName,
            command: plan.command,
            isAgent: true,
            cols: 120,
            rows: 32
        });
        setSessions(list => (list.some(item => item.id === session.id) ? list : [...list, session]));
        showSessionTab(place.worktree.path, session.id);
    };

    /** Resumes a pinned session in a worktree of any project. */
    const resumePinnedSession = (pin: PinnedSession, place: ResumePlace) =>
        resumeSession(pin.sessionId, place, () =>
            api.pins.prepareResume(pin.id, { cwd: place.worktree.path, repoPath: place.repo, branch: place.worktree.branch })
        );

    /** Resumes a recent session without a pin in a worktree of any project. */
    const resumeRecentSession = async (recent: RecentSession, place: ResumePlace) => {
        await resumeSession(recent.sessionId, place, () => api.recentSessions.prepareResume(recent.transcript, { cwd: place.worktree.path }));
        markRecentSessionResumed(recent.sessionId, place.worktree.path, place.worktree.branch);
    };

    const reviewProviders = useReviewProviders();
    const reviewKey = reviewScopeKey(reviewProviders);
    useDashboardLoader(settingsLoaded, reviewKey);
    useReviewOverviewLoader(settingsLoaded, reviewKey, project.allRepos);
    const reviewCount = useReviewQueue().length;
    const commentFilter = useMemo(
        () => ({ hiddenAuthors: appSettings.dashboardHiddenAuthors, hiddenRules: appSettings.dashboardHiddenRules }),
        [appSettings.dashboardHiddenAuthors, appSettings.dashboardHiddenRules]
    );
    const dashboardCount = useDashboardCount(commentFilter);
    /** Opens a pull request in the Review view. Without a provider, the pull request opens in the browser. */
    const openPullRequest = (repo: RepoRef, number: number, tab: ReviewTabRequest) => {
        if (!reviewKey) {
            openLink(pullRequestWebUrl(repo, number));
            return;
        }
        setRoute('review', { page: reviewPage(repoId(repo), number), query: { tab } });
        setMainView('review');
    };

    // A click on a pull request link in Markdown opens the pull request in the Review view. Without a provider, the link opens in the browser.
    const openPullRequestRef = useRef(openPullRequest);
    openPullRequestRef.current = openPullRequest;
    useEffect(() => (reviewKey ? setPullRequestOpener((repo, number, tab) => openPullRequestRef.current(repo, number, tab)) : undefined), [reviewKey]);

    /** Opens the page of a PR group in the Review view. */
    const openPrGroup = (id: string) => {
        setRoute('review', { page: groupPage(id) });
        setMainView('review');
    };

    /** Opens a plan from another view. When the plan is in another project, the sidebar switches to that project first. */
    const openPlanFromLink = async (id: string) => {
        const projectId = cachedPlan(id)?.projectId;
        if (projectId && projectId !== projects?.activeId) await project.switchProject(projectId, true);
        openViewAt('plans', { page: id });
    };

    /** Shows the place of a chat or a question, after a click on its notification. */
    const openAnswer = async (id: string) => {
        const place = answerPlace(id);
        if (!place) return;
        if (place.kind === 'item') {
            const { subject } = place;
            setItemChatOpen(subject, true);
            if (subject.kind === 'plan') await openPlanFromLink(subject.id);
            else openPrGroup(subject.id);
            return;
        }
        // The user can hide a chat while the agent works. An ID of a question does nothing here.
        showChat(id);
        if (place.kind === 'review') {
            const { repo, number, path, line, side } = place;
            // `at` makes each click a new request, so a second click on the same place scrolls to it again.
            const query = { tab: 'files', file: path, line: line?.toString(), side, at: Date.now().toString() };
            setRoute('review', { page: reviewPage(repoId(repo), number), query });
            setMainView('review');
            return;
        }
        await worktreeActions.showAnyWorktree(place.worktree);
        if (place.kind === 'file') {
            openFile(place.path, place.line, undefined, place.worktree);
            return;
        }
        const { pr, file, line } = place;
        openExtra(place.worktree, { key: `d:${file.path}`, kind: 'diff', pr, file, line, nonce: Date.now() });
    };
    /**
     * A click on a notification: show the worktree (and the agent tab), the answer about lines of code, or the Dashboard.
     * When the worktree is in another project, that project becomes active first.
     */
    const openNotificationTarget = (target: NotificationTarget | undefined) => {
        if (!target) return;
        if (target.view === 'dashboard' || target.view === 'automations') {
            setMainView(target.view);
            return;
        }
        if (target.view === 'answer') {
            void openAnswer(target.id).catch(err => setError(errorText(err)));
            return;
        }
        const { worktreePath, sessionId } = target;
        void (async () => {
            if (worktreePath !== homeFolder && worktreePath !== notesFolder) await worktreeActions.showAnyWorktree(worktreePath);
            showSessionTab(worktreePath, sessionId);
        })().catch(err => setError(errorText(err)));
    };
    const { notifyAgent, notifyScript } = useNotifications({
        appSettings,
        summaries: project.summaries,
        worktreesByRepo,
        worktrees,
        sessions,
        links,
        commentFilter,
        repoLabel,
        openTarget: openNotificationTarget,
        // A terminal in any pane of the split view is visible, not only the focused one.
        isSessionVisible: session =>
            (document.hasFocus() && mainView === 'notes' && session.worktreePath === notesFolder) ||
            (document.hasFocus() &&
                (mainView === 'worktree' || terminalView) &&
                session.worktreePath === workspacePath &&
                !!layout &&
                !!leafOfTab(layout, `t:${session.id}`))
    });

    // The usage budget of Settings › Agents. The queue, the plans, and the automations read it before they start an agent.
    // A layout effect runs before the effects of the runners, so their first round has the newest budget.
    // Until the first usage list loads, each provider counts as "loading", and a set budget waits.
    const usageData = useUsageData();
    useLayoutEffect(() => setBudgetContext({ settings: appSettings, usage: usageData ?? LOADING_USAGE }), [appSettings, usageData]);

    // The automations run while the app is open. The engine gets the state of the app and its events here.
    useAutomationEngine({
        settingsLoaded,
        appSettings,
        sessions,
        allRepos: project.allRepos,
        activeRepos: repos,
        worktreesByRepo,
        summaries: project.summaries,
        links,
        actions: {
            promptAgent: agents.promptAgent,
            startTaskQuietly: worktreeActions.startTaskQuietly,
            suggestTaskBranch: worktreeActions.suggestTaskBranch,
            startInNewWorktree: worktreeActions.startInNewWorktree,
            removeWorktreeQuietly: worktreeActions.removeWorktreeQuietly,
            moveTaskToStatus: worktreeActions.moveTaskToStatus
        }
    });
    // The `shipwarden` CLI runs the commands for agent tabs, worktrees, and automations in this page. The phone starts agents here too.
    useCliBridge({
        promptAgent: agents.promptAgent,
        prepareWorktree: agents.prepareWorktree,
        refreshWorktrees: project.refreshWorktrees,
        removeWorktreeQuietly: worktreeActions.removeWorktreeQuietly,
        startTaskQuietly: worktreeActions.startTaskQuietly,
        startInNewWorktree: worktreeActions.startInNewWorktree,
        beginTaskWork: worktreeActions.beginTaskWork,
        linkTask: worktreeActions.linkTask,
        unlinkTask: worktreeActions.unlinkTask,
        stopAgent: tabs.closeSession,
        filesMoved: tabs.filesMoved,
        filesDeleted: tabs.filesDeleted,
        saveScript: worktreeActions.saveScript,
        addRepoFolder: project.addRepoFolder
    });
    const automationsCount = useAutomationRuns().state.runs.filter(run => run.status === 'pending').length;

    // The task queue starts its tasks while the app is open. It uses the start code of "Start in worktree".
    useQueueRunner({
        settingsLoaded,
        sessions,
        summaries: project.summaries,
        actions: { startTaskQuietly: worktreeActions.startTaskQuietly, suggestTaskBranch: worktreeActions.suggestTaskBranch }
    });
    // The agent stats log gets the CI state of each worktree pull request from the data that the app loaded already.
    useStatsCi(worktreesByRepo, project.summaries);
    const queueRunning = useTaskQueue().state.items.filter(item => item.status === 'starting' || item.status === 'running').length;

    // The plans execute their steps while the app is open. The runner gets the state of the app here.
    const { plans, loaded: plansLoaded } = usePlans();
    // Links the pull requests of the worktrees and the plan steps to their tasks.
    useAutoPullRequestLinks(links, worktreesByRepo, project.summaries, plans);
    // The main process changes the coordinator runs. Each change comes here and patches the cache.
    useEffect(() => listenForPlanChanges(), []);
    useEffect(() => listenForHostChanges(), []);
    useEffect(() => listenForWatchWarnings(), []);
    /** The agents that the check of an SSH host found. The "+" menu of a remote worktree shows only these agents. */
    const hostAgentsOf = useHostAgentsOf();
    planRunner.setContext({
        ready: settingsLoaded && plansLoaded,
        sessions,
        notifications: appSettings.notifications,
        branchTemplate: appSettings.worktrees.branchTemplate,
        repoLabel,
        actions: {
            promptAgent: agents.promptAgent,
            prepareWorktree: agents.prepareWorktree,
            refreshWorktrees: project.refreshWorktrees,
            moveTaskToStatus: worktreeActions.moveTaskToStatus,
            stopAgent: tabs.closeSession
        }
    });
    // "Prompt the agents" of a PR group gets the functions of the app here.
    setGroupAgentActions({
        promptAgent: agents.promptAgent,
        prepareWorktree: agents.prepareWorktree,
        refreshWorktrees: project.refreshWorktrees,
        findRepoPaths: worktreeActions.findRepoPaths
    });
    const plansCount = plans.reduce((count, plan) => count + plan.steps.filter(step => step.status === 'attention' || step.status === 'failed').length, 0);

    /** Saves a change of the onboarding state. The other values of the state stay. */
    const onboardingSaves = useRef<Promise<unknown>>(Promise.resolve());
    const saveOnboarding = (change: OnboardingChange): Promise<void> => {
        // The saves run one after the other, and each one reads the newest state first. Two saves at the same time (for
        // example "No thanks" and a checklist step) then both stay.
        const save = onboardingSaves.current.then(async () => {
            const current = (await api.settings.get()).onboarding;
            const values = typeof change === 'function' ? change(current) : change;
            setAppSettings(await api.settings.update({ onboarding: changeOnboarding(current, values) }));
        });
        onboardingSaves.current = save.catch(() => undefined);
        return save;
    };
    /** True while the guided tour shows. */
    const [tourOpen, setTourOpen] = useState(false);
    /** The panels and the view before the tour. The tour opens panels for its steps, and puts them back at its end. */
    const beforeTour = useRef<{ sidebarCollapsed: boolean; explorerOpen: boolean; mainView: MainView } | undefined>(undefined);
    const startTour = () => {
        if (tourOpen) return;
        beforeTour.current = { sidebarCollapsed, explorerOpen, mainView };
        // The tour points at the workspace. The welcome page and the settings page do not have its parts.
        if (mainView === 'welcome' || mainView === 'settings') setMainView(selectedPath ? 'worktree' : 'dashboard');
        setTourOpen(true);
    };
    /** Opens the part of the window that a step needs. A step without its part shows its callout in the center. */
    const prepareTourStep = (step: TourStep) => {
        if (step.needs === 'sidebar' && sidebarCollapsed) toggleSidebar();
        if ((step.needs === 'worktree' || step.needs === 'rightPanel') && selectedPath) setMainView('worktree');
        if (step.needs === 'rightPanel' && selectedPath && !explorerOpen) toggleExplorer();
    };
    /** Ends the tour, puts the panels back and saves that the user saw this tour version. */
    const endTour = () => {
        setTourOpen(false);
        const before = beforeTour.current;
        beforeTour.current = undefined;
        if (before) {
            if (before.sidebarCollapsed && !sidebarCollapsed) toggleSidebar();
            if (!before.explorerOpen && explorerOpen) toggleExplorer();
            setMainView(before.mainView === 'welcome' || before.mainView === 'settings' ? mainView : before.mainView);
        }
        void saveOnboarding({ tourSeen: TOUR_VERSION }).catch(err => setError(errorText(err)));
    };
    /** True while the Keyboard Shortcuts dialog shows. */
    const [shortcutsOpen, setShortcutsOpen] = useState(false);
    /** Runs an item of the Help menu. */
    const help = (action: HelpAction) => {
        if (action === 'welcome') setMainView('welcome');
        else if (action === 'tour') startTour();
        else if (action === 'shortcuts') setShortcutsOpen(true);
    };

    // The getting started checklist marks a step done when the user does its action.
    const checklistShows = settingsLoaded && shouldShowChecklist(appSettings.onboarding);
    const checklistFacts = {
        hasRepository: project.allRepos.length > 0,
        hasWorktree: worktrees.some(worktree => !worktree.isMain),
        hasAgent: sessions.some(runsAgent),
        agentsViewOpen: mainView === 'agents',
        hasPullRequest: repos.some(repo =>
            (worktreesByRepo[repo] ?? []).some(worktree => !worktree.isMain && !!worktree.branch && !!project.summaries[repo]?.[worktree.branch])
        )
    };
    const checklistChange = checklistShows ? updatedChecklist(appSettings.onboarding?.checklist, checklistFacts) : undefined;
    const checklistKey = checklistChange ? JSON.stringify(checklistChange) : undefined;
    // biome-ignore lint/correctness/useExhaustiveDependencies: checklistKey holds the content of checklistChange.
    useEffect(() => {
        if (checklistChange) void saveOnboarding({ checklist: checklistChange }).catch(err => setError(errorText(err)));
    }, [checklistKey]);
    /** The button of a checklist step that is not done. */
    const checklistAction = (step: ChecklistStepId): { label: string; run(): void } | undefined => {
        if (step === 'addRepository') return { label: 'Add a repository', run: () => void project.addRepo() };
        if (step === 'createWorktree' && repos.length > 0) return { label: 'Create a worktree', run: () => setNewWorktree({ repo: selectedRepo ?? repos[0] }) };
        if (step === 'startAgent' && selected) return { label: 'Show the worktree', run: () => setMainView('worktree') };
        if (step === 'openAgents') return { label: 'Open Agents', run: () => enterView('agents') };
        return undefined;
    };
    // The tips: one tip in the corner at each start (and 12 hours after a close), and the inline tips in the views. They wait while the welcome page, the
    // tour, the tour offer, or a dialog shows. The tip notice stacks above the update notice.
    const tourOffered = settingsLoaded && shouldOfferTour(appSettings.onboarding, mainView === 'welcome');
    const runTipAction = (action: TipAction) => {
        if (action.kind === 'view') enterView(action.view);
        else if (action.kind === 'settings') openSettings(action.section);
        else if (action.kind === 'shortcuts') setShortcutsOpen(true);
        else if (action.kind === 'commandPalette') setPaletteOpen(true);
        else if (repos.length > 0) setNewWorktree({ repo: selectedRepo ?? repos[0] });
        else void project.addRepo();
    };
    const noticesBlocked = mainView === 'welcome' || tourOpen || tourOffered || shortcutsOpen || paletteOpen || !!newWorktree;
    // The GitHub star notice shows one time, 5 days after the first use. It and the tip notice never show together.
    const tipShowing = useRef(false);
    const starNotice = useStarPrompt({
        onboarding: appSettings.onboarding,
        settingsLoaded,
        blocked: noticesBlocked,
        busy: () => tipShowing.current,
        saveOnboarding,
        onError: err => setError(errorText(err))
    });
    const tips = useTips({
        onboarding: appSettings.onboarding,
        settingsLoaded,
        blocked: noticesBlocked || !!starNotice,
        saveOnboarding,
        runAction: runTipAction,
        onError: err => setError(errorText(err))
    });
    tipShowing.current = !!tips.notice;
    useProvideTips(tips.inline);
    const helpRef = useRef(help);
    helpRef.current = help;

    // The effect below registers the IPC listeners one time. The refs give the listeners the functions of the newest render.
    const sessionExitedRef = useRef(tabs.sessionExited);
    sessionExitedRef.current = tabs.sessionExited;
    const notifyAgentRef = useRef(notifyAgent);
    notifyAgentRef.current = notifyAgent;
    const notifyScriptRef = useRef(notifyScript);
    notifyScriptRef.current = notifyScript;
    // biome-ignore lint/correctness/useExhaustiveDependencies: The start-up effect runs one time. project.setProjects only sets state, so an old copy is correct.
    useEffect(() => {
        (async () => {
            try {
                const [state, terminalSettings, existing] = await Promise.all([api.projects.get(), api.terminals.settings(), api.terminals.list()]);
                setSettings(terminalSettings);
                const loaded = api.settings
                    .get()
                    .then(
                        value => {
                            setAppSettings(value);
                            return value;
                        },
                        () => undefined
                    )
                    .finally(() => setSettingsLoaded(true));
                // An SSH host can connect before this list comes. Keep the sessions that it gave.
                setSessions(list => addMissingSessions(existing, list));
                project.setProjects(state);
                await showProject(
                    state,
                    existing.map(session => session.id)
                );
                // A new user sees the welcome page. It comes after the saved view of the project, so the saved view does not replace it.
                if (shouldOpenWelcome((await loaded)?.onboarding)) setMainView('welcome');
            } finally {
                setStartupDone(true);
            }
        })();
        // This event comes before the exit, so the session of a script that ended its shell is still in the list.
        const offCommandEnd = api.terminals.onCommandEnd((id, exitCode) => notifyScriptRef.current(id, exitCode));
        const offExit = api.terminals.onExit(id => sessionExitedRef.current(id));
        // The agent state goes to its own store, not to `sessions`: an agent reports it at each tool call, and a
        // render of the full app for each report makes the typing in a terminal slow.
        const offAgentState = api.terminals.onAgentState((id, update) => {
            agentStateStore.set(id, update);
            automationEngine.onAgentState(id, update);
            planRunner.onAgentState(id, update);
            queueRunner.onAgentState(id, update);
            if (update.state === 'waiting' || update.state === 'done') {
                notifyAgentRef.current(id, update.state, update.message);
            }
        });
        // An SSH host connected. After an app restart or a window reload, the start list does not have its sessions,
        // because the host was still connecting. Its tabs come back now.
        const offHostSessions = api.terminals.onHostSessions(added => setSessions(list => addMissingSessions(list, added)));
        // An agent that the user started in a shell tab, for example with `claude` or `codex`.
        const offAgentProgram = api.terminals.onAgentProgram((id, program) => agentStateStore.setProgram(id, program));
        // The "Settings…" menu item (⌘,) opens the settings page.
        const offOpenSettings = api.app.onOpenSettings(section => openSettingsRef.current(section));
        // The items of the Help menu.
        const offHelp = api.app.onHelp(action => helpRef.current(action));
        return () => {
            offOpenSettings();
            offHelp();
            offCommandEnd();
            offExit();
            offAgentState();
            offAgentProgram();
            offHostSessions();
        };
    }, [showProject]);

    const { terminalSettings, colorsKey: terminalColorsKey } = useTerminalColors(settings, appSettings.appearance.terminalColors === 'theme', palette, mode);

    const rightPanelShown = explorerOpen && !!selectedPath && mainView === 'worktree';

    // The GitHub state of the selected worktree. Diff tabs show the newest review threads from it.
    const github = useBranchStatus(selectedPath, explorerOpen || worktreeExtras.some(tab => tab.kind !== 'browser'));
    /** The address and the title of each browser tab, for the tab strip. */
    const browserStates = useBrowserStates();
    const latestPullRequest = (pr: PullRequest) => (github.status?.pullRequest?.number === pr.number ? github.status.pullRequest : pr);

    /** Opens a tab of the selected worktree: a pull request diff, a local change, all local changes or a CI log. */
    const openExtraHere = (tab: Parameters<typeof openExtra>[1], mode?: OpenMode) => {
        if (selectedPath) {
            openExtra(selectedPath, tab, mode);
        }
    };
    const openDiff = (pr: PullRequest, file: PullRequestFile, line?: number) =>
        openExtraHere({ key: `d:${file.path}`, kind: 'diff', pr, file, line, nonce: Date.now() });
    /** Opens the diff of a local change: staged (HEAD and the index) or unstaged (the index and the working file). */
    const openChange = (change: FileChange, side: ChangeSide, mode?: OpenMode) =>
        change.kind === 'conflicted' ? openConflict(change.path) : openExtraHere({ key: `c:${side}:${change.path}`, kind: 'change', change, side }, mode);
    /** Shows the merge conflicts of a file. A worktree has one tab for its conflicts, and the tab goes from file to file. */
    const openConflict = (path: string) => openExtraHere({ key: 'c:conflict', kind: 'conflict', path });
    /** Opens one tab with the diffs of all local changes of the selected worktree. */
    const openAllChanges = () => openExtraHere({ key: 'c:all', kind: 'changes' });

    const openBrowser = useBrowserTabs({
        extraTabs: tabs.extraTabs,
        openExtra,
        defaultRoot: workspacePath ?? worktrees[0]?.path,
        selectedPath,
        setSelectedPath,
        setMainView,
        homeFolder,
        focusBrowserPane: tabs.focusBrowserPane
    });

    /**
     * The back and forward history (⌘[ and ⌘]). Each change of the view, the worktree, the active tab or the page of a
     * view adds an entry. A focus change in a split also adds one, because the tab of the focused pane is the active tab.
     * A change of the selections in a page (the query), for example the tab of the right panel, replaces the current entry.
     * Each section of the settings page is a page.
     */
    const currentRoute: ViewRoute = mainView === 'worktree' ? { query: { panel: panelTab } } : routeOf(mainView);
    const stepHistory = useNavHistory(navLocationOf(mainView, workspacePath, activeTab, graphRepo, currentRoute));
    /**
     * Moves one step back (-1) or forward (1) in the history. `skip` rejects more entries. Returns false when no entry
     * is in that direction.
     */
    const navigate = (step: 1 | -1, skip?: (location: NavLocation) => boolean): boolean => {
        const location = stepHistory(
            step,
            item =>
                !skip?.(item) &&
                isNavValid(
                    item,
                    repos,
                    worktrees.map(worktree => worktree.path),
                    tabs.tabKeysOf
                )
        );
        if (!location) return false;
        const view = location.view as MainView;
        // The entry has the page and the selections. An old open request must not change them when the view opens.
        setTaskOpen(undefined);
        if (!isRepoView(view)) setRoute(view, { page: location.page, query: location.query });
        if (view === 'worktree' && isPanelTab(location.query?.panel)) setLastPanelTab(location.query.panel);
        if (location.view === 'worktree' && location.worktree) {
            setSelectedPath(location.worktree);
            if (location.tab) activate(location.worktree, location.tab);
        }
        if (location.view === 'terminal' && location.worktree && location.tab) activate(location.worktree, location.tab);
        if (isRepoView(view)) setGraphRepo(location.repo);
        setMainView(view);
        return true;
    };
    // The close button of the settings page goes back to the last page before the settings pages. Without one, it
    // shows the last view before the settings page.
    closeSettingsRef.current = () => {
        if (!navigate(-1, item => item.view === 'settings')) setMainView(viewBeforeSettings.current);
    };

    const focusWorkspace = () => tabs.focusWorkspace(mainView === 'worktree' || terminalView);
    /**
     * The workspace shortcuts, as in Ghostty. ⌘T: a new shell tab. ⌘W: close the focused pane, or the tab when it has
     * one pane. ⌘D and ⇧⌘D: a new shell pane at the right of, or below, the focused pane. ⌥⌘ and an arrow key: move the focus
     * to the pane at that side. ⌘[ and ⌘]: back and forward. ⌘1 to ⌘9, ⇧⌘[, ⇧⌘], ⌃Tab and ⌃⇧Tab: select a tab.
     * ⌥⌘1 to ⌥⌘6: open a view. ⇧⌘0: move the focus to the workspace.
     */
    const shortcut = async (action: ShortcutAction) => {
        // ⇧⌘C on a page with a link, for example a pull request or a task, copies the link. A task shows in a
        // dialog, so this step comes before the dialog check.
        const pageLink = action === 'copyFilePath' ? currentPageLink() : undefined;
        if (pageLink) {
            await copyPageLink(pageLink).catch(err => setError(errorText(err)));
            return;
        }
        if (dialogOpen()) return;
        if (action === 'back' || action === 'forward') {
            navigate(action === 'back' ? -1 : 1);
            return;
        }
        if (action === 'commandPalette') {
            setPaletteOpen(true);
            return;
        }
        if (action === 'toggleSidebar') {
            toggleSidebar();
            return;
        }
        if (action === 'focusSidebar') {
            // A hidden sidebar shows first. The sidebar takes the request when it mounts.
            if (sidebarCollapsed) toggleSidebar();
            requestSidebarFocus();
            return;
        }
        if (action === 'toggleRightPanel') {
            toggleExplorer();
            return;
        }
        if (action === 'focusExplorer' || action === 'searchContents') {
            if (mainView !== 'worktree' || !selectedPath) return;
            // Read the selection first. The explorer takes the focus, and a text field can lose its selection then.
            const request = action === 'searchContents' ? { search: true, text: focusedSelection() } : {};
            if (!explorerOpen) toggleExplorer();
            selectPanelTab('files');
            requestExplorerFocus(request);
            return;
        }
        if (action === 'copyFilePath' || action === 'revealFileInFinder') {
            // The file of the active tab. Other tabs and views have no file, so the keys do nothing there.
            const file = mainView === 'worktree' || terminalView ? tabs.activeFile : undefined;
            if (!workspacePath || !file) return;
            // The Finder cannot show a file on an SSH host. The path bar has no button for it.
            if (action === 'revealFileInFinder' && isRemoteWorkspacePath(workspacePath)) return;
            const done = action === 'copyFilePath' ? copyFilePath(workspacePath, file, file) : api.files.reveal(workspacePath, file);
            await done.catch(err => setError(errorText(err)));
            return;
        }
        if (action === 'openInEditor') {
            // The file of the active tab at its cursor line. Without a file, the selected worktree.
            const file = mainView === 'worktree' || terminalView ? tabs.activeFile : undefined;
            const root = file ? workspacePath : mainView === 'worktree' ? selectedPath : undefined;
            if (!root || isRemoteWorkspacePath(root)) return;
            await openInExternalEditor(root, file).catch(err => setError(errorText(err)));
            return;
        }
        if (action === 'newWorktree') {
            // The repository on the screen: the commit graph or the branches page, else the selected worktree, else the first repository.
            const repo = (isRepoView(mainView) ? graphRepo : undefined) ?? selectedRepo ?? repos[0];
            if (repo) setNewWorktree({ repo });
            return;
        }
        if (action in VIEW_OF_ACTION) {
            const view = VIEW_OF_ACTION[action as ViewAction];
            // The sidebar shows Tasks only when the project has repositories.
            if (view === 'tasks' && repos.length === 0) return;
            enterView(view);
            return;
        }
        if (action === 'focusWorkspace') {
            focusWorkspace();
            return;
        }
        if (action === 'dictation') {
            // A second press stops the dictation. Else the target is the agent tab with the focus, else the agent of
            // the active tab or the worktree.
            if (dictationStore.running()) {
                dictationStore.stop();
                return;
            }
            const focusedSession = document.activeElement?.closest('[data-dictation-session]')?.getAttribute('data-dictation-session');
            const sessionId =
                focusedSession ??
                (await promptTarget().then(
                    target => (target.session.isAgent ? target.session.id : undefined),
                    () => undefined
                ));
            if (sessionId) dictationStore.start(sessionId);
            else setError('No agent is open here. Open an agent tab, then press the dictation key again.');
            return;
        }
        // The tab and pane shortcuts work the same in the worktree view and in the Terminal view.
        const target = mainView === 'worktree' ? selected : terminalView ? homeWorktree : undefined;
        if (!target) return;
        if (action === 'newTab') {
            await startTerminal(target, 'shell');
            return;
        }
        await tabs.paneShortcut(action, target);
    };
    useShortcuts(shortcut, focusWorkspace);

    /**
     * Finds the terminal and the worktree data for a prompt template. With `sessionId`, the target is that terminal.
     * Without it, the target is the focused terminal, else an agent in a pane of the active tab, else an agent of the
     * worktree. The variables use only data that ShipWarden has already: the branch summaries come from the cache.
     */
    const promptTarget = async (sessionId?: string): Promise<PromptTarget> => {
        const terminalOf = (tab: string | undefined) =>
            tab?.startsWith('t:') ? worktreeSessions.find(item => `t:${item.id}` === tab && !item.exited) : undefined;
        const tabsOnScreen = layout ? leaves(layout.root).map(leaf => leaf.tab) : activeTab ? [activeTab] : [];
        const focused = layout ? focusedTab(layout) : activeTab;
        const onScreen = mainView === 'worktree' || terminalView;
        let session: TerminalSession | undefined;
        if (sessionId) {
            session = sessions.find(item => item.id === sessionId && !item.exited);
            if (!session) throw new Error('The agent tab closed.');
        } else if (onScreen) {
            session =
                terminalOf(focused) ?? tabsOnScreen.map(terminalOf).find(item => item?.isAgent) ?? worktreeSessions.find(item => item.isAgent && !item.exited);
        }
        if (!session) throw new Error('No agent is open here. Open a worktree and start an agent, then insert the template again.');
        const path = session.worktreePath ?? session.cwd;
        const worktree = worktrees.find(item => item.path === path);
        const repo = project.repoOfWorktree(path) ?? '';
        const fileTab = [focused, ...tabsOnScreen].find(tab => tab?.startsWith('f:'));
        const file = path === workspacePath && fileTab ? fileTab.slice(2) : undefined;
        const summaries = repo ? queryClient.getQueryData<Record<string, BranchSummary>>(branchSummariesQuery(repo).queryKey) : undefined;
        const branch = worktree?.branch;
        return {
            session,
            context: {
                place: { repo, worktree: { path, branch, isMain: worktree?.isMain ?? false } },
                file,
                summary: branch ? summaries?.[branch] : undefined,
                taskLink: links[path],
                at: Date.now()
            }
        };
    };
    setPromptActions(promptTarget, () => openSettings('prompts'));
    usePromptShortcuts((mainView === 'worktree' || terminalView) && !paletteOpen, setError);

    /** The actions of the command palette. */
    const paletteActions: PaletteActions = {
        newWorktree: repo => setNewWorktree({ repo }),
        showWorktree,
        removeWorktree: (repo, worktree) => worktreeActions.removeWorktree(repo, worktree),
        enterView,
        openPullRequest: (repo, number) => openPullRequest(parseRepoId(repo), number, 'overview'),
        openLinkedTask: worktreeActions.openLinkedTask,
        createTask: () => {
            enterView('tasks');
            setCreateTaskOnOpen(true);
        },
        createPlan: async () => {
            if (!activeProject) return;
            const plan = newPlan(activeProject.id, Date.now());
            // createPlan puts the plan in the cache at once, so the page can show it.
            const saving = createPlan(plan);
            openViewAt('plans', { page: plan.id });
            await saving;
        },
        openPlan: id => openViewAt('plans', { page: id }),
        createNote: async () => {
            const name = await promptDialog({
                title: 'New file',
                message: 'Type a file name. A name without an extension gets ".md".',
                placeholder: 'scratch.md',
                confirmLabel: 'Create'
            });
            if (!name) return;
            const problem = noteNameError(name);
            if (problem) throw new Error(problem);
            const fileName = name.includes('.') ? name : `${name}.md`;
            const existing = (await api.notes.list()).filter(note => !note.folder).map(note => note.fileName);
            const note = await api.notes.create(uniqueNoteName(fileName, existing));
            openViewAt('notes', { query: { note: note.name } });
        },
        openNote: name => openViewAt('notes', { query: { note: name } }),
        newAutomation: templateId => {
            enterView('automations');
            setAutomationRequest({ kind: 'new', templateId });
        },
        editAutomation: id => {
            enterView('automations');
            setAutomationRequest({ kind: 'edit', id });
        },
        openSettings,
        setAppearance: async change => setAppSettings(await api.settings.update({ appearance: { ...appSettings.appearance, ...change } })),
        // The same check as ⇧⌘U. The page shows the result in a notice.
        checkForUpdates: async () => api.app.runKey('checkForUpdates'),
        newWindow: () => api.app.runKey('newWindow'),
        insertPrompt: async id => {
            const template = (await loadPromptTemplates()).find(item => item.id === id);
            if (template) await runPromptTemplate(template);
        },
        help
    };

    // The language servers need the worktree roots, and "go to definition" opens files through the app.
    useEffect(() => {
        lspBridge.setRoots(worktrees.map(worktree => worktree.path));
    }, [worktrees]);
    lspBridge.setOpener((root, path, line, column) => openFile(path, line, column, root));
    // A click on a file path in the agent output opens the file. See file-links.ts.
    useEffect(() => setFileOpener((root, path, line, column) => openFile(path, line, column, root)));

    /** The data of the selected worktree for the tab titles and icons. */
    const tabContext = { selectedPath: workspacePath, sessions: worktreeSessions, extras: worktreeExtras, dirtyFiles: tabs.dirtyFiles, browserStates };

    /** The view of one tab. `focused` is false for a pane without the focus. */
    const renderTab = (tab: TabKey, focused: boolean): ReactNode =>
        renderTabView(tab, focused, {
            selectedPath: workspacePath,
            selected: workspaceWorktree,
            sessions: worktreeSessions,
            extras: worktreeExtras,
            dragging: !!tabs.draggingTab,
            reveal: tabs.reveal,
            focusRequest: tabs.focusRequest,
            settings,
            terminalSettings,
            terminalColorsKey,
            agents: appSettings.agents,
            agentChat: appSettings.experimentalAgentChat,
            defaultAgentId: agentForRepo(appSettings, workspacePath && project.repoOfWorktree(workspacePath)).id,
            latestPullRequest,
            refreshGitHub: github.refresh,
            closeFromView: tabs.closeFromView,
            openFile: path => openFile(path),
            openConflict,
            revealInExplorer: mainView === 'worktree' ? () => void shortcut('focusExplorer') : undefined,
            sendToAgent,
            setError
        });

    /** Opens the agent drawer of the Review view on a session. See `agentDrawer`. */
    const showAgentDrawer = (session: TerminalSession) => setAgentDrawer({ sessionId: session.id, collapsed: false });
    // The drawer closes when its session closes.
    const drawerSession = agentDrawer && sessions.find(session => session.id === agentDrawer.sessionId);
    const drawerWorktree = drawerSession?.worktreePath ? worktrees.find(worktree => worktree.path === drawerSession.worktreePath) : undefined;

    // The cover hides the app layout until the first view is known. Without it, a new user sees the layout for a moment
    // before the welcome page opens. A current user sees the cover only until the settings load.
    const startCover = !startupDone && (!settingsLoaded || shouldOpenWelcome(appSettings.onboarding));

    /** The code folder for the clone dialogs. Each clone goes into it. */
    const codeFolder: CodeFolderState = {
        folder: appSettings.codeFolder,
        suggestion: suggestCodeFolder(project.allRepos),
        save: async folder => setAppSettings(await api.settings.update({ codeFolder: folder }))
    };

    /** Opens the items of ShipWarden from any view, for example the plan of a pull request. */
    const itemNavigator: Navigator = {
        openPlan: id => void openPlanFromLink(id),
        openGroup: openPrGroup,
        openPullRequest: pr => openPullRequest(pr.repo, pr.number, 'overview'),
        openTask: link => {
            setTaskOpen({ connectionId: link.connectionId ?? link.pluginId, taskId: link.taskId, nonce: Date.now() });
            setMainView('tasks');
        },
        openWorktree: path => openNotificationTarget({ view: 'worktree', worktreePath: path })
    };

    return (
        <SidebarContext.Provider value={{ collapsed: sidebarCollapsed, toggle: toggleSidebar }}>
            <CodeFolderContext.Provider value={codeFolder}>
                <NavigationContext.Provider value={itemNavigator}>
                    <div className="app-shell">
                        {startCover && <div className="welcome-cover" aria-hidden="true" />}
                        <div
                            className={`app${sidebarCollapsed ? ' sidebar-collapsed' : ''}${mainView === 'worktree' && selectedPath ? ' has-right-toggle' : ''}${rightPanelShown ? ' right-panel-shown' : ''}`}
                            style={{ '--sidebar-width': `${sidebarWidth.width}px`, '--explorer-width': `${explorerWidth.width}px` } as CSSProperties}
                        >
                            {!sidebarCollapsed && (
                                <Sidebar
                                    projects={projects}
                                    repos={repos}
                                    worktreesByRepo={worktreesByRepo}
                                    sessions={sessions}
                                    selectedPath={selectedPath}
                                    links={links}
                                    summaries={project.summaries}
                                    tasksActive={mainView === 'tasks'}
                                    settingsActive={mainView === 'settings'}
                                    onOpenSettings={() => openSettings()}
                                    onOpenRepoSettings={repo => openSettings(`repo:${repo}`)}
                                    graphRepo={mainView === 'graph' ? graphRepo : undefined}
                                    onOpenGraph={repo => {
                                        setGraphRepo(repo);
                                        setMainView('graph');
                                    }}
                                    branchesRepo={mainView === 'branches' ? graphRepo : undefined}
                                    onOpenBranches={repo => {
                                        setGraphRepo(repo);
                                        setMainView('branches');
                                    }}
                                    repoLabel={repoLabel}
                                    repoColor={repo => appSettings.repos[repo]?.color}
                                    onOpenTasks={() => enterView('tasks')}
                                    agentsActive={mainView === 'agents'}
                                    onOpenAgents={() => enterView('agents')}
                                    reviewActive={mainView === 'review'}
                                    reviewCount={reviewCount}
                                    onOpenReview={() => enterView('review')}
                                    pipelinesActive={mainView === 'pipelines'}
                                    onOpenPipelines={() => enterView('pipelines')}
                                    notesActive={mainView === 'notes'}
                                    onOpenNotes={() => enterView('notes')}
                                    automationsActive={mainView === 'automations'}
                                    automationsCount={automationsCount}
                                    onOpenAutomations={() => enterView('automations')}
                                    plansActive={mainView === 'plans'}
                                    plansCount={plansCount}
                                    onOpenPlans={() => enterView('plans')}
                                    statsActive={mainView === 'stats'}
                                    onOpenStats={() => enterView('stats')}
                                    queueActive={mainView === 'queue'}
                                    queueRunning={queueRunning}
                                    onOpenQueue={() => enterView('queue')}
                                    terminalActive={terminalView}
                                    onOpenTerminal={() => enterView('terminal')}
                                    dashboardActive={mainView === 'dashboard'}
                                    dashboardCount={dashboardCount}
                                    onOpenDashboard={() => enterView('dashboard')}
                                    onAddRepo={project.addRepo}
                                    onCloneRepo={() => setCloneOpen(true)}
                                    onAddRemoteRepo={() => setRemoteRepoOpen(true)}
                                    onRemoveRepo={project.removeRepo}
                                    onSwitchProject={project.switchProject}
                                    onCreateProject={(name: string) => project.changeProjects(api.projects.create(name))}
                                    onRenameProject={(id: string, name: string) => project.changeProjects(api.projects.rename(id, name))}
                                    onDeleteProject={(id: string) => project.changeProjects(api.projects.delete(id))}
                                    onSelect={worktree => showWorktree(worktree.path)}
                                    onCreate={worktreeActions.createWorktree}
                                    worktreeNames={appSettings.worktreeNames}
                                    onWorktreeMenu={worktreeActions.worktreeMenu}
                                    worktreeSort={appSettings.worktrees.sort}
                                    hiddenWorktrees={appSettings.hiddenWorktrees}
                                    onMoveProject={project.moveProject}
                                    onMoveRepo={project.moveRepo}
                                />
                            )}
                            {!sidebarCollapsed && (
                                <ResizeHandle
                                    panel={sidebarWidth}
                                    edge="right"
                                    label="Resize the worktree list"
                                    maxAvailable={() => window.innerWidth - renderedWidth('.explorer') - MIN_WORKSPACE_WIDTH}
                                />
                            )}
                            {mainView === 'tasks' && activeProject && (
                                <main className="workspace">
                                    <TasksView
                                        key={`${activeProject.id}:${viewEntry}`}
                                        repoGroups={repoGroups}
                                        links={links}
                                        onStartTask={worktreeActions.startTask}
                                        onLinkWorktree={worktreeActions.chooseWorktreeForTask}
                                        onUnlinkWorktree={worktreeActions.unlinkTask}
                                        onOpenSettings={() => openSettings('tasks')}
                                        openTask={taskOpen}
                                        route={routeOf('tasks')}
                                        onRoute={route => setRoute('tasks', route)}
                                        createOnOpen={createTaskOnOpen}
                                        compare={{
                                            agents: appSettings.agents,
                                            sessions,
                                            worktreesByRepo,
                                            start: worktreeActions.startCompare,
                                            keep: worktreeActions.keepCompareRun,
                                            onOpenWorktree: path => void worktreeActions.showAnyWorktree(path).catch(err => setError(errorText(err)))
                                        }}
                                        progress={{ sessions, worktreesByRepo }}
                                        repoLabel={repoLabel}
                                        onOpenWorktree={path => void worktreeActions.showAnyWorktree(path).catch(err => setError(errorText(err)))}
                                    />
                                </main>
                            )}
                            {mainView === 'review' && (
                                <main className="workspace">
                                    <ReviewView
                                        key={viewEntry}
                                        reviewKey={reviewKey}
                                        onOpenSettings={() => openSettings('review')}
                                        route={routeOf('review')}
                                        onRoute={route => setRoute('review', route)}
                                        onNewWorktree={(repo, pr) => void worktreeActions.openPullRequestWorktree(repo, pr)}
                                        onSendToAgent={(repo, pr, prompt) => void worktreeActions.openPullRequestWorktree(repo, pr, prompt, showAgentDrawer)}
                                        onSendLogToAgent={(repo, pr, check) =>
                                            void agents.sendLogToAgent(
                                                check,
                                                repo,
                                                prompt => worktreeActions.openPullRequestWorktree(repo, pr, prompt, showAgentDrawer),
                                                () => pullRequestClonePath(repo)
                                            )
                                        }
                                        onSendChecksToAgent={(repo, pr, checks) =>
                                            void agents.sendChecksToAgent(
                                                checks,
                                                repo,
                                                prompt => worktreeActions.openPullRequestWorktree(repo, pr, prompt, showAgentDrawer),
                                                () => pullRequestClonePath(repo)
                                            )
                                        }
                                        projects={projects}
                                        onPullRepo={project.pullRepo}
                                        onOpenPlan={id => void openPlanFromLink(id)}
                                        onOpenAgent={showAgentDrawer}
                                    />
                                    {drawerSession && agentDrawer && (terminalSettings ?? settings) && (
                                        <AgentDrawer
                                            session={drawerSession}
                                            worktreeName={
                                                drawerWorktree
                                                    ? worktreeLabel(drawerWorktree, appSettings.worktreeNames)
                                                    : (drawerSession.worktreePath?.split('/').pop() ?? '')
                                            }
                                            branch={drawerWorktree?.branch}
                                            settings={(terminalSettings ?? settings) as TerminalSettings}
                                            terminalKey={`${drawerSession.id}:${terminalColorsKey}`}
                                            collapsed={agentDrawer.collapsed}
                                            onToggle={() => setAgentDrawer({ ...agentDrawer, collapsed: !agentDrawer.collapsed })}
                                            onClose={() => setAgentDrawer(undefined)}
                                            onOpenWorktree={() => {
                                                const path = drawerSession.worktreePath;
                                                if (!path) return;
                                                void worktreeActions
                                                    .showAnyWorktree(path)
                                                    .then(() => activate(path, `t:${drawerSession.id}`))
                                                    .catch(err => setError(errorText(err)));
                                            }}
                                        />
                                    )}
                                </main>
                            )}
                            {mainView === 'pipelines' && (
                                <main className="workspace">
                                    <PipelinesView
                                        key={viewEntry}
                                        reviewKey={reviewKey}
                                        onOpenSettings={() => openSettings('review')}
                                        route={routeOf('pipelines')}
                                        onRoute={route => setRoute('pipelines', route)}
                                    />
                                </main>
                            )}
                            {mainView === 'graph' && graphRepo && (
                                <main className="workspace">
                                    <GitGraphView
                                        repo={worktreesByRepo[graphRepo]?.find(worktree => worktree.isMain)?.path ?? graphRepo}
                                        repoName={repoLabel(graphRepo)}
                                        worktrees={worktreesByRepo[graphRepo] ?? []}
                                        onNewWorktree={start => setNewWorktree({ repo: graphRepo, start })}
                                        onOpenWorktree={worktree => showWorktree(worktree.path)}
                                        onOpenBranches={() => setMainView('branches')}
                                    />
                                </main>
                            )}
                            {mainView === 'branches' && graphRepo && (
                                <main className="workspace">
                                    <BranchesView
                                        key={graphRepo}
                                        repo={worktreesByRepo[graphRepo]?.find(worktree => worktree.isMain)?.path ?? graphRepo}
                                        repoName={repoLabel(graphRepo)}
                                        worktrees={worktreesByRepo[graphRepo] ?? []}
                                        onNewWorktree={start => setNewWorktree({ repo: graphRepo, start })}
                                        onOpenWorktree={worktree => showWorktree(worktree.path)}
                                        onOpenGraph={() => setMainView('graph')}
                                        onWorktreesChanged={() => void project.refreshWorktrees(graphRepo)}
                                    />
                                </main>
                            )}
                            {mainView === 'notes' && (
                                <main className="workspace">
                                    <NotesView
                                        key={viewEntry}
                                        route={routeOf('notes')}
                                        onRoute={route => setRoute('notes', route)}
                                        sessions={notesFolder ? sessions.filter(session => session.worktreePath === notesFolder) : []}
                                        terminalSettings={terminalSettings ?? settings}
                                        terminalColorsKey={terminalColorsKey}
                                        focusSessionId={notesSession}
                                        onSessionStarted={session =>
                                            setSessions(list => (list.some(item => item.id === session.id) ? list : [...list, session]))
                                        }
                                        onCloseSession={tabs.closeSession}
                                        agents={appSettings.agents}
                                        defaultAgentId={agentForRepo(appSettings, undefined).id}
                                        onPromptAgent={async (prompt, agentId) => {
                                            if (!notesFolder) return;
                                            await agents.promptAgent({ path: notesFolder }, prompt, { agentId, newSession: true });
                                        }}
                                    />
                                </main>
                            )}
                            {mainView === 'automations' && (
                                <main className="workspace">
                                    <AutomationsView
                                        key={viewEntry}
                                        settings={appSettings}
                                        onSaveSettings={async change => setAppSettings(await api.settings.update(change))}
                                        repos={project.allRepos}
                                        repoLabel={repoLabel}
                                        onOpenWorktree={(path, sessionId) => openNotificationTarget({ view: 'worktree', worktreePath: path, sessionId })}
                                        onOpenNotes={() => enterView('notes')}
                                        request={automationRequest}
                                    />
                                </main>
                            )}
                            {mainView === 'plans' && activeProject && (
                                <main className="workspace">
                                    <PlansView
                                        key={`${activeProject.id}:${viewEntry}`}
                                        project={activeProject}
                                        projects={projects?.projects ?? []}
                                        repoLabel={repoLabel}
                                        repoColor={repo => appSettings.repos[repo]?.color}
                                        route={routeOf('plans')}
                                        onRoute={route => setRoute('plans', route)}
                                        onOpenWorktree={(path, sessionId) => openNotificationTarget({ view: 'worktree', worktreePath: path, sessionId })}
                                        onOpenGroup={openPrGroup}
                                    />
                                </main>
                            )}
                            {mainView === 'stats' && (
                                <main className="workspace">
                                    <StatsView key={viewEntry} />
                                </main>
                            )}
                            {mainView === 'queue' && (
                                <main className="workspace">
                                    <QueueView
                                        key={viewEntry}
                                        repoLabel={repoLabel}
                                        onOpenWorktree={(path, sessionId) => openNotificationTarget({ view: 'worktree', worktreePath: path, sessionId })}
                                        onOpenTasks={() => enterView('tasks')}
                                    />
                                </main>
                            )}
                            {mainView === 'dashboard' && (
                                <main className="workspace">
                                    <DashboardView
                                        reviewKey={reviewKey}
                                        onOpenReviewSettings={() => openSettings('review')}
                                        checklist={
                                            checklistShows ? (
                                                <ChecklistCard
                                                    checklist={appSettings.onboarding?.checklist}
                                                    actionOf={checklistAction}
                                                    onClose={() => void saveOnboarding({ checklistClosed: true }).catch(err => setError(errorText(err)))}
                                                />
                                            ) : undefined
                                        }
                                        key={viewEntry}
                                        onOpenPullRequest={openPullRequest}
                                        filter={commentFilter}
                                        onCreateRule={(author, text) => {
                                            setRulePrefill({ author, text, nonce: Date.now() });
                                            openSettings('dashboard');
                                        }}
                                        onHideAuthor={author => {
                                            const list = appSettings.dashboardHiddenAuthors ?? [];
                                            void api.settings.update({ dashboardHiddenAuthors: [...list, author] }).then(setAppSettings);
                                        }}
                                        onOpenSettings={() => openSettings('dashboard')}
                                    />
                                </main>
                            )}
                            {mainView === 'agents' && (
                                <main className="workspace">
                                    <AgentsView
                                        key={viewEntry}
                                        sessions={sessions}
                                        projects={projects}
                                        links={links}
                                        repoLabel={repoLabel}
                                        repoColor={repo => appSettings.repos[repo]?.color}
                                        onOpen={openAgent}
                                        onOpenReview={review => {
                                            const [pr] = review.pullRequests;
                                            if (review.groupId) openPrGroup(review.groupId);
                                            else if (pr) openPullRequest(pr.repo, pr.number, 'overview');
                                        }}
                                        selectedPath={selectedPath}
                                        onPin={(session, place) => void pinAgentSession(session, place)}
                                        onUnpin={unpinAgentSession}
                                        onResume={resumePinnedSession}
                                        onResumeRecent={resumeRecentSession}
                                        onStop={async list => {
                                            const results = await Promise.allSettled(list.map(session => tabs.closeSession(session)));
                                            const failed = results.find(result => result.status === 'rejected');
                                            if (failed) setError(errorText(failed.reason));
                                        }}
                                        onStartAgent={() => {
                                            const action = startAgentAction(selectedPath, repos.length);
                                            if (action === 'worktree') setMainView('worktree');
                                            else if (action === 'newWorktree') setNewWorktree({ repo: selectedRepo ?? repos[0] });
                                            else {
                                                setMainView('worktree');
                                                void project.addRepo();
                                            }
                                        }}
                                    />
                                </main>
                            )}
                            {mainView === 'welcome' && (
                                <main className="workspace">
                                    <WelcomeView
                                        settings={appSettings}
                                        mode={mode}
                                        repos={repos}
                                        projectName={activeProject?.name}
                                        onSave={async change => setAppSettings(await api.settings.update(change))}
                                        onOpenSettings={section => openSettings(section)}
                                        onAddRepo={() => void project.addRepo()}
                                        onCloneRepo={repo => (activeProject ? project.pullRepo(repo, { projectId: activeProject.id }) : Promise.resolve(false))}
                                        onStart={() => {
                                            void saveOnboarding({ welcome: 'done' }).catch(err => setError(errorText(err)));
                                            const repo = repos[0];
                                            setMainView(worktrees.length > 0 ? 'worktree' : 'dashboard');
                                            if (repo) setNewWorktree({ repo });
                                        }}
                                        onLater={() => {
                                            void saveOnboarding({ welcome: 'done' }).catch(err => setError(errorText(err)));
                                            setMainView(worktrees.length > 0 ? 'worktree' : 'dashboard');
                                        }}
                                        onSkip={() => {
                                            void saveOnboarding({ welcome: 'skipped' }).catch(err => setError(errorText(err)));
                                            setMainView('dashboard');
                                        }}
                                    />
                                </main>
                            )}
                            {mainView === 'settings' && (
                                <main className="workspace">
                                    <SettingsView
                                        settings={appSettings}
                                        mode={mode}
                                        terminal={settings}
                                        repos={repos}
                                        section={routeOf('settings').page ?? readSettingsSection()}
                                        onSelectSection={section => setRoute('settings', { page: section })}
                                        rulePrefill={rulePrefill}
                                        onSave={async change => setAppSettings(await api.settings.update(change))}
                                        onClose={closeSettings}
                                    />
                                </main>
                            )}
                            <main className="workspace" style={mainView !== 'worktree' && !terminalView ? { display: 'none' } : undefined}>
                                <header className="workspace-header" data-tour="tabs">
                                    <TabStrip
                                        items={tabs.stripItems}
                                        activeTab={activeTab}
                                        previewTab={tabs.previewTab}
                                        onKeep={key => workspacePath && tabs.keepTab(workspacePath, key)}
                                        info={key => tabInfo(key, tabContext)}
                                        onSelect={key => workspacePath && activate(workspacePath, key)}
                                        onMove={tabs.moveStripItem}
                                        onCloseTab={tabs.closeTabView}
                                        onCloseGroup={tabs.closeGroup}
                                        onDragStart={tabs.setDraggingTab}
                                        onContextMenu={tabContextMenu}
                                        onDragEnd={() => {
                                            tabs.setDraggingTab(undefined);
                                            tabs.setDropTarget(undefined);
                                        }}
                                    />
                                    {/* The "+" sits right after the last tab. It is outside the tab strip, which scrolls and would cut off the menu. */}
                                    {workspaceWorktree && (
                                        <div className="tab-strip-actions" data-tour="agent">
                                            <NewTabMenu
                                                agents={agentsOnHost(appSettings.agents, hostAgentsOf(workspaceWorktree.path))}
                                                defaultAgentId={agentForRepo(appSettings, terminalView ? undefined : selectedRepo).id}
                                                onStart={target =>
                                                    target === 'browser'
                                                        ? void openBrowser(BLANK_PAGE, workspaceWorktree.path)
                                                        : startTerminal(workspaceWorktree, target)
                                                }
                                            />
                                        </div>
                                    )}
                                    <div className="header-spacer" />
                                    {/* The Terminal view has no repository, so it has no task, no plan, no automations and no scripts. */}
                                    <div className="header-actions">
                                        {!terminalView && selectedPath && (
                                            <RelatedLinks anchor={{ worktreePath: selectedPath }} show={['task', 'plan', 'group']} />
                                        )}
                                        {!terminalView && selected && selectedRepo && (
                                            <AutomationButtons
                                                variant="menu"
                                                target={{ entity: 'worktree', repoPath: selectedRepo, worktree: selected, link: links[selected.path] }}
                                                onError={setError}
                                            />
                                        )}
                                        {!terminalView && selected && selectedRepo && (
                                            <ScriptsMenu
                                                repoName={repoLabel(selectedRepo)}
                                                scripts={appSettings.repos[selectedRepo]?.scripts ?? []}
                                                onRun={script => void agents.runScript(selectedRepo, selected, script)}
                                                onSave={scripts => worktreeActions.saveScripts(selectedRepo, scripts)}
                                            />
                                        )}
                                    </div>
                                </header>

                                {error && (
                                    <ErrorBanner title="Click to close" onClose={() => setError(undefined)}>
                                        {error}
                                    </ErrorBanner>
                                )}

                                <section className={`terminal-area${tabs.draggingTab ? ' dragging-tab' : ''}`}>
                                    {layout ? (
                                        <PaneTree
                                            layout={layout}
                                            node={layout.root}
                                            renderTab={renderTab}
                                            tabTitle={key => tabInfo(key, tabContext).title}
                                            draggingTab={tabs.draggingTab}
                                            dropTarget={tabs.dropTarget}
                                            setDropTarget={tabs.setDropTarget}
                                            onFocusPane={tabs.focusPane}
                                            onResize={(splitId, ratio) => activeTab && tabs.commitGroup(activeTab, resizeSplit(layout, splitId, ratio))}
                                            onMoveToTab={tabs.movePaneToTab}
                                            onClosePane={tabs.closePaneView}
                                            onDrop={(dragged, leafId, side) => {
                                                tabs.dropTab(dragged, leafId, side);
                                                tabs.setDraggingTab(undefined);
                                                tabs.setDropTarget(undefined);
                                            }}
                                        />
                                    ) : terminalView ? (
                                        <div className="empty-state">
                                            <EmptyState
                                                icon={SquareTerminal}
                                                title="No tabs are open"
                                                actions={
                                                    <Button
                                                        variant="primary"
                                                        size="lg"
                                                        icon={<SquareTerminal size={14} strokeWidth={1.8} aria-hidden="true" />}
                                                        disabled={!homeWorktree}
                                                        onClick={() => homeWorktree && void startTerminal(homeWorktree, 'shell')}
                                                    >
                                                        Open a shell
                                                    </Button>
                                                }
                                                hint={
                                                    <>
                                                        Press <kbd>{keyText('⌘T')}</kbd> for a shell tab.
                                                    </>
                                                }
                                            >
                                                Shells and agents on this page start in your home folder.
                                            </EmptyState>
                                        </div>
                                    ) : (
                                        <div className="empty-state">
                                            {!activeProject && <div className="empty-title">Loading…</div>}
                                            {activeProject && repos.length === 0 && (
                                                <EmptyState
                                                    icon={FolderGit2}
                                                    title={`${activeProject.name} has no repositories`}
                                                    actions={
                                                        <>
                                                            <Button
                                                                variant="primary"
                                                                size="lg"
                                                                icon={<FolderPlus size={14} strokeWidth={1.8} aria-hidden="true" />}
                                                                onClick={project.addRepo}
                                                            >
                                                                Add a repository
                                                            </Button>
                                                            <Button
                                                                size="lg"
                                                                icon={<FolderDown size={14} strokeWidth={1.8} aria-hidden="true" />}
                                                                onClick={() => setCloneOpen(true)}
                                                            >
                                                                Clone a repository
                                                            </Button>
                                                        </>
                                                    }
                                                >
                                                    Add a git repository or a folder from your Mac, or clone a repository from GitHub. Then create worktrees and
                                                    start agents in them.
                                                </EmptyState>
                                            )}
                                            {repos.length > 0 && selected && (
                                                <EmptyState
                                                    icon={SquareTerminal}
                                                    title={selected.branch ?? selected.path}
                                                    actions={
                                                        <Button
                                                            variant="primary"
                                                            size="lg"
                                                            data-tour="agent"
                                                            icon={<Play size={14} strokeWidth={1.8} aria-hidden="true" />}
                                                            onClick={() => startTerminal(selected, 'agent')}
                                                        >
                                                            Start {agentForRepo(appSettings, selectedRepo).name}
                                                        </Button>
                                                    }
                                                    hint={
                                                        <>
                                                            Press <kbd>{keyText('⌘T')}</kbd> for a shell tab. Press <kbd>{keyText('⌘N')}</kbd> for a new
                                                            worktree.
                                                        </>
                                                    }
                                                >
                                                    <span className="empty-view-path" title={selected.path}>
                                                        {selected.path}
                                                    </span>
                                                </EmptyState>
                                            )}
                                            {repos.length > 0 && !selected && (
                                                <EmptyState
                                                    icon={GitBranchPlus}
                                                    title="No worktree is selected"
                                                    actions={
                                                        <Button
                                                            variant="primary"
                                                            size="lg"
                                                            icon={<GitBranchPlus size={14} strokeWidth={1.8} aria-hidden="true" />}
                                                            onClick={() => setNewWorktree({ repo: selectedRepo ?? repos[0] })}
                                                        >
                                                            Create a worktree
                                                        </Button>
                                                    }
                                                    hint={
                                                        <>
                                                            Press <kbd>{keyText('⌘N')}</kbd> for a new worktree.
                                                        </>
                                                    }
                                                >
                                                    Select a worktree in the sidebar, or create a worktree for a new branch.
                                                </EmptyState>
                                            )}
                                        </div>
                                    )}
                                </section>
                            </main>
                            {rightPanelShown && selectedPath && (
                                <ResizeHandle
                                    panel={explorerWidth}
                                    edge="left"
                                    label="Resize the side panel"
                                    maxAvailable={() => window.innerWidth - renderedWidth('.sidebar') - MIN_WORKSPACE_WIDTH}
                                />
                            )}
                            {rightPanelShown && selectedPath && (
                                <RightPanel
                                    root={selectedPath}
                                    repo={selectedRepo}
                                    noGit={selected?.noGit}
                                    tab={panelTab}
                                    onSelectTab={selectPanelTab}
                                    activeFile={tabs.activeFile}
                                    github={github}
                                    onOpenFile={(path, line, mode) => openFile(path, line, undefined, undefined, mode)}
                                    onFileMoved={(from, to) => tabs.filesMoved(selectedPath, from, to)}
                                    onFilesDeleted={paths => tabs.filesDeleted(selectedPath, paths)}
                                    onOpenDiff={openDiff}
                                    renderPrAutomations={
                                        selected && selectedRepo
                                            ? pr => (
                                                  <AutomationButtons
                                                      target={{
                                                          entity: 'pullRequest',
                                                          repoPath: selectedRepo,
                                                          worktree: selected,
                                                          pr,
                                                          link: links[selected.path]
                                                      }}
                                                  />
                                              )
                                            : undefined
                                    }
                                    onSendToAgent={sendToAgent}
                                    onSendLogToAgent={check => void agents.sendLogToAgent(check)}
                                    onSendChecksToAgent={agents.sendChecksToAgent}
                                    onShowTerminal={id => activate(selectedPath, `t:${id}`)}
                                    onOpenChange={openChange}
                                    onOpenAllChanges={openAllChanges}
                                    // The Review view needs a provider that is on, so the button needs one.
                                    onOpenInReview={reviewKey ? (repo, pr) => openPullRequest(repo, pr.number, 'overview') : undefined}
                                    screenshotSettings={selectedRepo ? appSettings.repos[selectedRepo]?.screenshots : undefined}
                                    onOpenRepoSettings={selectedRepo ? () => openSettings(`repo:${selectedRepo}`) : undefined}
                                />
                            )}
                            {cloneOpen && activeProject && (
                                <CloneRepoDialog
                                    projectName={activeProject.name}
                                    onClose={() => setCloneOpen(false)}
                                    onClone={(repo, host) => project.pullRepo(repo, { projectId: activeProject.id }, host)}
                                />
                            )}
                            {remoteRepoOpen && activeProject && (
                                <AddRemoteRepoDialog
                                    projectName={activeProject.name}
                                    onClose={() => setRemoteRepoOpen(false)}
                                    onAdd={folder => project.addRepoFolder(activeProject.id, folder)}
                                />
                            )}
                            {linkTaskFor && (
                                <LinkTaskDialog
                                    key={linkTaskFor.path}
                                    worktreeName={worktreeLabel(linkTaskFor, appSettings.worktreeNames)}
                                    current={links[linkTaskFor.path]}
                                    otherWorktreeOf={(connectionId, task) => {
                                        const path = worktreeForTask(links, connectionId, task);
                                        if (!path || path === linkTaskFor.path) return undefined;
                                        const other = worktrees.find(item => item.path === path);
                                        // A worktree of another project is not in the list. Its folder name shows then.
                                        return other ? worktreeLabel(other, appSettings.worktreeNames) : path.split('/').pop();
                                    }}
                                    onClose={() => setLinkTaskFor(undefined)}
                                    onLink={(task, connectionId, pluginId) => worktreeActions.linkTask(linkTaskFor.path, task, connectionId, pluginId)}
                                    onUnlink={() => worktreeActions.unlinkTask(linkTaskFor.path)}
                                />
                            )}
                            {newWorktree && (
                                <NewWorktreeDialog
                                    // A new key for each repository and start point, so that the dialog starts with empty fields.
                                    key={`${newWorktree.repo}\n${JSON.stringify(newWorktree.start ?? null)}\n${newWorktree.task?.task.id ?? ''}`}
                                    repoName={repoLabel(newWorktree.repo)}
                                    repoPath={newWorktree.repo}
                                    {...(newWorktree.task
                                        ? {
                                              title: `Start ${newWorktree.task.task.key ?? newWorktree.task.task.title} in ${repoLabel(newWorktree.repo)}`,
                                              suggestBranch: () => worktreeActions.suggestTaskBranch(newWorktree.task!.task, newWorktree.repo),
                                              loadTaskStatuses: () => worktreeActions.taskStatusOptions(newWorktree.task!)
                                          }
                                        : {})}
                                    {...(!newWorktree.start
                                        ? {}
                                        : 'remote' in newWorktree.start
                                          ? { initialRemote: newWorktree.start.remote }
                                          : { initialBase: { ref: newWorktree.start.commit, label: newWorktree.start.label } })}
                                    onClose={() => setNewWorktree(undefined)}
                                    onCreate={async request => {
                                        await worktreeActions.createWorktree(newWorktree.repo, request, newWorktree.prompt, newWorktree.task);
                                        setNewWorktree(undefined);
                                    }}
                                />
                            )}
                        </div>
                        {/* The two panel buttons have fixed places in the title bar, so they never move when they are clicked: the
                left one after the macOS window buttons, the right one in the top-right corner. They come after the
                top bars in the page: Electron applies the window drag areas in page order, so a later "no-drag" area
                is needed over the drag area of a top bar, or the click moves the window. */}
                        <div className="titlebar-controls left">
                            <SidebarToggle />
                        </div>
                        {mainView === 'worktree' && selectedPath && (
                            <div className="titlebar-controls right">
                                <IconButton
                                    className="panel-toggle"
                                    icon={<PanelRight size={16} strokeWidth={1.5} />}
                                    label={keyText(explorerOpen ? 'Hide the right panel (⌘E)' : 'Show the right panel (⌘E)')}
                                    aria-pressed={explorerOpen}
                                    onClick={toggleExplorer}
                                />
                            </div>
                        )}
                        <StatusBar />
                        {tourOpen && <Tour steps={TOUR_STEPS} onPrepare={prepareTourStep} onClose={endTour} />}
                        {shortcutsOpen && <ShortcutsDialog onClose={() => setShortcutsOpen(false)} />}
                        {paletteOpen && (
                            <AppCommandPalette
                                context={{
                                    repos,
                                    worktreesByRepo,
                                    worktreeNames: appSettings.worktreeNames,
                                    repoLabel,
                                    selectedRepo,
                                    selectedPath,
                                    links,
                                    tasksAvailable: repos.length > 0 && !!activeProject,
                                    hasProject: !!activeProject,
                                    plans: plans.filter(plan => plan.projectId === activeProject?.id),
                                    reviewAvailable: !!reviewKey,
                                    appearance: appSettings.appearance,
                                    mode,
                                    settingsSections: SETTINGS_SECTIONS,
                                    actions: paletteActions
                                }}
                                onClose={() => setPaletteOpen(false)}
                                onError={setError}
                            />
                        )}
                        <WorktreeProgressNotices repoLabel={repoLabel} openTarget={openNotificationTarget} />
                        {starNotice && <StarNotice onStar={starNotice.star} onClose={starNotice.close} />}
                        {tips.notice && <TipNotice tip={tips.notice.tip} onRun={runTipAction} onClose={tips.notice.close} onTurnOff={tips.notice.turnOff} />}
                        {!tourOpen && tourOffered && (
                            <TourOffer
                                onStart={startTour}
                                onDecline={() => void saveOnboarding({ tourSeen: TOUR_VERSION }).catch(err => setError(errorText(err)))}
                            />
                        )}
                    </div>
                </NavigationContext.Provider>
            </CodeFolderContext.Provider>
        </SidebarContext.Provider>
    );
}
