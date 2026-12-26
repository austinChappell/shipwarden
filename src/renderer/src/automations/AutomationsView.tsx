import { useEffect, useState, type ComponentType } from 'react';
import {
    ArrowUpRight,
    Bot,
    Check,
    ChevronDown,
    CircleX,
    Clock,
    Files,
    FlaskConical,
    FolderOpen,
    Gauge,
    GitBranch,
    GitMerge,
    GitPullRequest,
    Hourglass,
    LoaderCircle,
    MessageSquare,
    MoreHorizontal,
    Play,
    Plus,
    SlidersHorizontal,
    SquareCheck,
    TriangleAlert,
    Upload,
    X,
    Zap
} from 'lucide-react';
import {
    AUTOMATION_TEMPLATES,
    actsOnWorktrees,
    automationFromTemplate,
    bindingProblems,
    DEFAULT_AUTOMATION_SETTINGS,
    describeTrigger,
    importedAutomation,
    isOpenRun,
    parseAutomationImport,
    usageAboveLimit,
    USAGE_LIMIT_MAX,
    USAGE_LIMIT_MIN,
    USAGE_LIMIT_STEP,
    TOKEN_LIMIT_MAX,
    TOKEN_LIMIT_MIN,
    TOKEN_LIMIT_STEP,
    formatTokens,
    tokensToday,
    type Automation,
    type AutomationRun,
    type AutomationSettings,
    type AutomationStatus,
    type AutomationTemplate,
    type RunStatus
} from '@shared/automations';
import { isBlueprintText, parseBlueprint, type Blueprint } from '@shared/blueprints';
import { scopedAutomations, type Factory } from '@shared/factories';
import { pluralize } from '@shared/format';
import type { AppSettings } from '@shared/settings';
import { confirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { Age, Button, ButtonGroup, cx, FilterField, IconButton, Switch } from '../components/ui';
import { showContextMenu } from '../components/ContextMenu';
import { SettingsRow } from '../components/settings-ui';
import { radioGroupKeys } from '../components/keyboard';
import { useHostStatuses, useRemoteHostOf } from '../hosts/host-queries';
import { useUsage } from '../usage-query';
import { errorText } from '../util';
import { AutomationDescribe } from './AutomationDescribe';
import { BlueprintApply, BlueprintExport, BlueprintGallery } from './BlueprintCards';
import { FactoriesSection } from './Factories';
import { AutomationEditor, STATUS_OPTIONS } from './AutomationEditor';
import { LimitField } from './LimitField';
import { patchRunState, removeAutomation, saveAutomation, useAutomationList, useAutomationRuns } from './automation-queries';
import { describeActions } from '@shared/automation-engine';
import { automationEngine } from './engine';
import { pickManualRun } from './manual-run';
import { InlineTip } from '../components/Tips';

const api = window.shipwarden.automations;

/** The history shows this number of runs. */
const HISTORY_SIZE = 60;

/** The number that the token field shows when the user turns the limit on. */
export const DEFAULT_DAILY_TOKENS = 5_000_000;

interface Props {
    settings: AppSettings;
    onSaveSettings(change: Partial<AppSettings>): Promise<void>;
    /** The repositories of all projects. */
    repos: string[];
    repoLabel(repo: string): string;
    onOpenWorktree(path: string, sessionId?: string): void;
    onOpenNotes(): void;
    /** A request of the command palette. The view opens the editor for it when the view opens. */
    request?: AutomationRequest;
}

/**
 * A request to open the editor: a new automation from a template ("blank" for the empty automation), or the
 * automation with an ID.
 */
export type AutomationRequest = { kind: 'new'; templateId: string } | { kind: 'edit'; id: string };

/** The state of the editor: the automation, the ID of its saved file, and whether it comes from an import. */
interface Editing {
    automation: Automation;
    previousId?: string;
    imported?: boolean;
    /** The automation of "Describe it…": the agent that wrote it, and the problems of its binding. */
    drafted?: { agent: string; problems: string[] };
}

/** The blueprint card under the header: the gallery, the apply step of one blueprint, or the export. */
type BlueprintPanel = { kind: 'gallery' } | { kind: 'apply'; blueprint: Blueprint; imported: boolean } | { kind: 'export'; factory?: Factory };

/** Returns the template with an ID. Other IDs, for example "blank", give the empty automation. */
function templateOf(id: string): AutomationTemplate {
    return (
        AUTOMATION_TEMPLATES.find(item => item.id === id) ?? {
            id: 'blank',
            name: 'New automation',
            description: '',
            definition: {
                name: 'New automation',
                trigger: { type: 'ci.failed' },
                actions: [{ type: 'sendToAgent', prompt: '' }],
                limits: { approval: 'ask', maxRunsPerTarget: 3, maxRunning: 2 }
            }
        }
    );
}

/**
 * The Automations view: the run settings, the runs that wait for approval, the automations, the files with problems, and
 * the recent runs.
 */
export function AutomationsView({ settings, onSaveSettings, repos, repoLabel: repoName, onOpenWorktree, onOpenNotes, request }: Props) {
    const { list, loaded } = useAutomationList();
    const { state } = useAutomationRuns();
    const usage = useUsage();
    const [editing, setEditing] = useState<Editing | undefined>(() =>
        request?.kind === 'new'
            ? {
                  automation: automationFromTemplate(
                      templateOf(request.templateId),
                      list.automations.map(item => item.id)
                  )
              }
            : undefined
    );
    /** An edit request waits until the list loads. The view gets a new key for each request, so it runs one time. */
    const [pendingEdit, setPendingEdit] = useState(request?.kind === 'edit' ? request.id : undefined);
    useEffect(() => {
        if (!pendingEdit || !loaded) return;
        const automation = list.automations.find(item => item.id === pendingEdit);
        if (automation) setEditing({ automation: structuredClone(automation), previousId: automation.id });
        setPendingEdit(undefined);
    }, [pendingEdit, loaded, list]);
    const [error, setError] = useState<string>();
    const [filter, setFilter] = useState<ListFilter>('all');
    const [query, setQuery] = useState('');
    const [showSettings, setShowSettings] = useState(false);
    const [notice, setNotice] = useState<string>();
    /** True while the "Describe it…" card shows. */
    const [describing, setDescribing] = useState(false);
    /** The text of "Describe it…". It stays when the user goes back from the editor, so a change is quick. */
    const [description, setDescription] = useState('');
    const [panel, setPanel] = useState<BlueprintPanel>();
    /** True after the user closed the gallery that shows while there are no automations. */
    const [galleryClosed, setGalleryClosed] = useState(false);
    const automationSettings = settings.automations;
    const hasHosts = useHostStatuses().length > 0;
    const hostOf = useRemoteHostOf();
    /** A clone on this Mac and a clone on a host can have the same name, so the label of a repository on a host has the host. */
    const repoLabel = (repo: string) => {
        const host = hostOf(repo);
        return host ? `${repoName(repo)} on ${host.name}` : repoName(repo);
    };
    const ids = list.automations.map(item => item.id);

    if (editing) {
        return (
            <AutomationEditor
                initial={editing.automation}
                previousId={editing.previousId}
                imported={editing.imported}
                drafted={editing.drafted}
                repos={repos}
                repoLabel={repoLabel}
                agents={settings.agents}
                onCancel={() => setEditing(undefined)}
                onSave={async (automation, previousId) => {
                    // A new automation must not replace the file of another automation with the same ID.
                    if (!previousId && ids.includes(automation.id)) {
                        throw new Error(`An automation with the ID "${automation.id}" exists already. Change the name.`);
                    }
                    await saveAutomation(automation, previousId);
                    setEditing(undefined);
                    setDescribing(false);
                    setDescription('');
                    setNotice(editing.imported ? `Imported "${automation.name}". It is off. Turn it on when you are ready.` : undefined);
                }}
            />
        );
    }

    const act = async (work: () => Promise<unknown>) => {
        setError(undefined);
        setNotice(undefined);
        try {
            await work();
        } catch (err) {
            setError(errorText(err));
        }
    };

    const newMenu = async (anchor: Element) => {
        const choice = await showContextMenu(
            [
                { id: 'describe', label: 'Describe it…' },
                { type: 'separator' },
                { id: 'blank', label: 'Empty automation' },
                ...AUTOMATION_TEMPLATES.map(template => ({ id: template.id, label: template.name }))
            ],
            anchor
        );
        if (!choice) return;
        if (choice === 'describe') {
            setPanel(undefined);
            setGalleryClosed(true);
            setDescribing(true);
            return;
        }
        setEditing({ automation: automationFromTemplate(templateOf(choice), ids) });
    };

    const importMenu = async (anchor: Element) => {
        const choice = await showContextMenu(
            [
                { id: 'file', label: 'From a file…' },
                { id: 'clipboard', label: 'From the clipboard' }
            ],
            anchor
        );
        if (!choice) return;
        await act(async () => {
            const text = choice === 'file' ? await api.importFromFile() : await api.readClipboard();
            if (text === undefined) return;
            if (isBlueprintText(text)) {
                setDescribing(false);
                setPanel({ kind: 'apply', blueprint: parseBlueprint(text), imported: true });
                return;
            }
            setEditing({ automation: importedAutomation(parseAutomationImport(text), ids), imported: true });
        });
    };

    const moreMenu = async (automation: Automation, anchor: Element) => {
        const choice = await showContextMenu(
            [
                { id: 'edit', label: 'Edit' },
                { id: 'export', label: 'Export to a file…' },
                { id: 'copy', label: 'Copy as JSON' },
                { id: 'duplicate', label: 'Duplicate' },
                { id: 'reveal', label: 'Show the file in Finder' },
                { id: 'delete', label: 'Delete…', danger: true }
            ],
            anchor
        );
        if (choice === 'edit') openEditor(automation);
        if (choice === 'export') await act(async () => (await api.exportToFile(automation.id)) && setNotice(`Exported "${automation.name}".`));
        if (choice === 'copy')
            await act(async () => {
                await api.copyExport(automation.id);
                setNotice(`Copied "${automation.name}". The JSON text has no paths of this Mac.`);
            });
        if (choice === 'duplicate') {
            const name = `${automation.name} (copy)`.slice(0, 80);
            setEditing({ automation: { ...structuredClone(automation), name, id: importedAutomation({ ...automation, name }, ids).id, status: 'off' } });
        }
        if (choice === 'reveal') api.reveal(automation.id);
        if (
            choice === 'delete' &&
            (await confirmDialog({
                title: `Delete "${automation.name}"?`,
                message: 'The file goes to the Trash. Its runs stay in the history.',
                confirmLabel: 'Delete',
                danger: true
            }))
        ) {
            await act(() => removeAutomation(automation.id));
        }
    };

    const setStatus = (automation: Automation, status: AutomationStatus) =>
        act(async () => {
            const problems = bindingProblems(automation, repos);
            if (status !== 'off' && problems.length > 0) throw new Error(`"${automation.name}": ${problems.join(' ')} Edit the automation first.`);
            await saveAutomation({ ...automation, status }, automation.id);
        });

    const runNow = (automation: Automation, anchor: Element) =>
        act(async () => {
            const problems = bindingProblems(automation, repos);
            if (problems.length > 0) throw new Error(`"${automation.name}": ${problems.join(' ')} Edit the automation first.`);
            // The picker offers only the repositories that the automation acts on, also through its factories.
            const [scoped] = scopedAutomations([automation], list.factories);
            const picked = await pickManualRun(
                scoped,
                repos.filter(repo => !scoped.binding.skipRepos?.includes(repo)),
                repoLabel,
                anchor
            );
            if (!picked) return;
            const dryRun = automation.status === 'dry-run';
            const ok = await confirmDialog({
                title: `Run "${automation.name}" now?`,
                message: [
                    `Target: ${picked.event.label}.`,
                    dryRun ? 'The automation is a dry run. It records what it would do, and does nothing.' : `It will: ${describeActions(automation.actions)}.`,
                    'A manual run does not ask for approval, and the limits do not stop it.'
                ].join('\n\n'),
                confirmLabel: 'Run'
            });
            if (!ok) return;
            await automationEngine.runNow(automation.id, picked.event, picked.place);
            setNotice(`Started "${automation.name}". The history shows the result.`);
        });

    const saveAutomationSettings = (change: Partial<AutomationSettings>) => act(() => onSaveSettings({ automations: { ...automationSettings, ...change } }));

    const statusMenu = async (automation: Automation, anchor: Element) => {
        const choice = await showContextMenu(
            STATUS_OPTIONS.map(option => ({ id: option.id, label: option.label, enabled: option.id !== automation.status })),
            anchor
        );
        if (choice) await setStatus(automation, choice as AutomationStatus);
    };

    const openEditor = (automation: Automation) => setEditing({ automation: structuredClone(automation), previousId: automation.id });

    const closePanel = () => {
        setPanel(undefined);
        setGalleryClosed(true);
    };
    /** The open blueprint card. While there are no automations, the gallery shows until the user closes it. */
    const shownPanel: BlueprintPanel | undefined =
        panel ?? (loaded && list.automations.length === 0 && !galleryClosed && !describing ? { kind: 'gallery' } : undefined);

    const pending = state.runs.filter(run => run.status === 'pending');
    const history = state.runs.filter(run => run.status !== 'pending').slice(0, HISTORY_SIZE);
    const overUsage = usageAboveLimit(usage, automationSettings.pauseAtUsage);
    const now = Date.now();
    const usedToday = tokensToday(state.runs, now);
    const tokensOf = (id: string) => tokensToday(state.runs, now, id);
    const overTokens =
        automationSettings.dailyTokens !== null && usedToday >= automationSettings.dailyTokens
            ? `All automations used ${formatTokens(usedToday)} tokens today. The limit is ${formatTokens(automationSettings.dailyTokens)}. They start again tomorrow.`
            : undefined;
    const nameOf = (run: AutomationRun) => list.automations.find(item => item.id === run.automationId)?.name ?? run.automationName;
    /** The newest run of each automation. The runs are newest first. */
    const lastRuns = new Map<string, AutomationRun>();
    for (const run of state.runs) if (!lastRuns.has(run.automationId)) lastRuns.set(run.automationId, run);

    const counts: Record<ListFilter, number> = {
        all: list.automations.length,
        on: list.automations.filter(item => item.status === 'on').length,
        'dry-run': list.automations.filter(item => item.status === 'dry-run').length,
        off: list.automations.filter(item => item.status === 'off').length
    };
    const filters = FILTERS.filter(item => item.id !== 'dry-run' || counts['dry-run'] > 0 || filter === 'dry-run');
    const words = query.trim().toLowerCase();
    const shown = list.automations.filter(
        automation =>
            (filter === 'all' || automation.status === filter) &&
            (!words || `${automation.name} ${automation.description ?? ''} ${describeTrigger(automation.trigger)}`.toLowerCase().includes(words))
    );

    const running = !automationSettings.paused;
    const summary = [
        automationSettings.pauseAtUsage === null ? 'No plan usage limit' : `Pauses at ${automationSettings.pauseAtUsage}% plan usage`,
        automationSettings.dailyTokens === null ? 'No daily token limit' : `${formatTokens(automationSettings.dailyTokens)} tokens each day`,
        automationSettings.runWhenClosed ? 'Also while ShipWarden is closed' : 'Only while ShipWarden is open'
    ];

    return (
        <div className="automations-view">
            <div className="automations-scroll">
                <div className="automations-page">
                    <header className="automations-head">
                        <div className="automations-head-text">
                            <h1>Automations</h1>
                            <p>When an event occurs in a repository or a task, ShipWarden does the work.</p>
                        </div>
                        <div className="automations-head-actions">
                            <Button size="lg" icon={<Upload size={14} />} onClick={event => void importMenu(event.currentTarget)}>
                                Import
                            </Button>
                            <Button size="lg" variant="primary" icon={<Plus size={14} />} onClick={event => void newMenu(event.currentTarget)}>
                                New automation
                            </Button>
                        </div>
                    </header>

                    {describing && (
                        <AutomationDescribe
                            text={description}
                            onText={setDescription}
                            onClose={() => {
                                setDescribing(false);
                                setDescription('');
                            }}
                            onDrafted={({ agent, automation, problems }) => setEditing({ automation, drafted: { agent, problems } })}
                        />
                    )}
                    <InlineTip id="automations" />
                    {error && <div className="form-error">{error}</div>}
                    {notice && <div className="automation-notice">{notice}</div>}

                    <section className={cx('automations-run-bar', showSettings && 'open')}>
                        <div className="automations-run-summary">
                            <span className={cx('automations-run-state', running ? 'running' : 'paused')}>
                                <span className="automations-dot" aria-hidden="true" />
                                {running ? 'Running' : 'Paused'}
                            </span>
                            {summary.map(item => (
                                <span key={item} className="automations-run-fact">
                                    {item}
                                </span>
                            ))}
                            <Button
                                variant="ghost"
                                className="automations-run-settings"
                                icon={<SlidersHorizontal size={14} />}
                                aria-expanded={showSettings}
                                onClick={() => setShowSettings(open => !open)}
                            >
                                Run settings
                            </Button>
                        </div>
                        {showSettings && (
                            <div className="automations-run-panel">
                                <SettingsRow
                                    label="Automations run"
                                    description="Off pauses all automations. Events that occur during the pause do not run later."
                                    control={
                                        <Switch
                                            title={running ? 'On' : 'Paused'}
                                            checked={running}
                                            onChange={on => void saveAutomationSettings({ paused: !on })}
                                        />
                                    }
                                />
                                <SettingsRow
                                    label="Run while ShipWarden is closed"
                                    description={
                                        automationSettings.runWhenClosed && !settings.remote.keepRunning
                                            ? 'The background helper is off. Turn on "Keep agents and phone access running when ShipWarden is closed" in Settings › Mobile.'
                                            : automationSettings.runWhenClosed && hasHosts && !settings.remote.connectHosts
                                              ? 'The runs and the tasks on SSH hosts wait while ShipWarden is closed. Turn on "Connect to SSH hosts when ShipWarden is closed" in Settings › Mobile.'
                                              : 'While no window is open, the background helper runs the schedule and CI automations and the task queue. Other triggers wait for the app. A run with an action that needs the app waits until you open ShipWarden.'
                                    }
                                    control={
                                        <Switch
                                            title={automationSettings.runWhenClosed ? 'On' : 'Off'}
                                            checked={automationSettings.runWhenClosed}
                                            onChange={on => void saveAutomationSettings({ runWhenClosed: on })}
                                        />
                                    }
                                />
                                <SettingsRow
                                    label="Pause at plan usage"
                                    description={
                                        overUsage ??
                                        'Automations start no runs while the plan usage of Claude or Codex is at or above this percent. Select "No limit" when you use the API.'
                                    }
                                    control={
                                        <LimitField
                                            value={automationSettings.pauseAtUsage}
                                            fallback={DEFAULT_AUTOMATION_SETTINGS.pauseAtUsage}
                                            min={USAGE_LIMIT_MIN}
                                            max={USAGE_LIMIT_MAX}
                                            step={USAGE_LIMIT_STEP}
                                            unit="%"
                                            label="Pause at plan usage, in percent"
                                            onSave={pauseAtUsage => void saveAutomationSettings({ pauseAtUsage })}
                                        />
                                    }
                                />
                                <SettingsRow
                                    label="Tokens each day"
                                    description={
                                        overTokens ??
                                        `All automations together, from midnight. Today: ${formatTokens(usedToday)} tokens. Input, output, and cache writes count. Cache reads do not count. Only Claude Code and Codex report tokens.`
                                    }
                                    control={
                                        <LimitField
                                            value={automationSettings.dailyTokens}
                                            fallback={DEFAULT_DAILY_TOKENS}
                                            min={TOKEN_LIMIT_MIN}
                                            max={TOKEN_LIMIT_MAX}
                                            step={TOKEN_LIMIT_STEP}
                                            unit="tokens"
                                            label="Tokens each day for all automations"
                                            onSave={dailyTokens => void saveAutomationSettings({ dailyTokens })}
                                        />
                                    }
                                />
                                <SettingsRow
                                    label="Automation files"
                                    description="Each automation is a JSON file in ~/.shipwarden/automations. You can export and share it."
                                    control={
                                        <Button icon={<FolderOpen size={14} />} onClick={() => api.reveal()}>
                                            Show in Finder
                                        </Button>
                                    }
                                />
                            </div>
                        )}
                    </section>

                    {pending.length > 0 && (
                        <section className="automations-section">
                            <h2 className="automations-section-title">Waiting for approval</h2>
                            <div className="automations-card">
                                {pending.map(run => (
                                    <div key={run.id} className="automations-pending">
                                        <div className="automations-pending-text">
                                            <div className="automation-item-name">{nameOf(run)}</div>
                                            <div className="automation-item-meta">
                                                {run.event.label} · <Age date={new Date(run.createdAt).toISOString()} format="prose" />
                                            </div>
                                        </div>
                                        <div className="automation-run-actions">
                                            <Button icon={<X size={14} />} onClick={() => void act(() => automationEngine.skip(run.id))}>
                                                Skip
                                            </Button>
                                            <Button
                                                variant="success"
                                                icon={<Check size={14} />}
                                                onClick={() => void act(() => automationEngine.approve(run.id))}
                                            >
                                                Approve
                                            </Button>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </section>
                    )}

                    <FactoriesSection
                        list={list}
                        repos={repos}
                        repoLabel={repoLabel}
                        onOpen={openEditor}
                        onNewFromTemplate={(templateId, factoryId) => {
                            const automation = automationFromTemplate(templateOf(templateId), ids);
                            setEditing({ automation: factoryId ? { ...automation, binding: { ...automation.binding, factories: [factoryId] } } : automation });
                        }}
                        onBlueprints={() => {
                            setDescribing(false);
                            setPanel({ kind: 'gallery' });
                        }}
                        onExport={factory => setPanel({ kind: 'export', factory })}
                        onNotice={message => {
                            setError(undefined);
                            setNotice(message);
                        }}
                        onError={setError}
                    >
                        {shownPanel?.kind === 'gallery' && (
                            <BlueprintGallery
                                onClose={closePanel}
                                onUse={blueprint => {
                                    setDescribing(false);
                                    setPanel({ kind: 'apply', blueprint, imported: false });
                                }}
                            />
                        )}
                        {shownPanel?.kind === 'apply' && (
                            <BlueprintApply
                                key={shownPanel.blueprint.id}
                                blueprint={shownPanel.blueprint}
                                imported={shownPanel.imported}
                                automations={list.automations}
                                factories={list.factories}
                                repos={repos}
                                repoLabel={repoLabel}
                                onBack={shownPanel.imported ? undefined : () => setPanel({ kind: 'gallery' })}
                                onClose={closePanel}
                                onApplied={({ factory, created, shared, skipped, needsSetup }) => {
                                    closePanel();
                                    setError(undefined);
                                    setNotice(
                                        [
                                            factory
                                                ? `"${factory.name}" has the automations of "${shownPanel.blueprint.name}".`
                                                : `Applied "${shownPanel.blueprint.name}".`,
                                            created.length > 0
                                                ? `${pluralize(created.length, 'new automation')} ${created.length === 1 ? 'is a dry run' : 'are dry runs'}: they record what they would do, and do nothing. Turn each one on when its runs are correct.`
                                                : '',
                                            shared.length > 0 ? `The factory shares these automations that you had already: ${shared.join(', ')}.` : '',
                                            needsSetup.length > 0 ? `Edit these first, because they need more values: ${needsSetup.join(', ')}.` : '',
                                            skipped.length > 0 ? `You have these already: ${skipped.join(', ')}.` : ''
                                        ]
                                            .filter(Boolean)
                                            .join(' ')
                                    );
                                }}
                            />
                        )}
                        {shownPanel?.kind === 'export' && (
                            <BlueprintExport
                                key={shownPanel.factory?.id ?? 'all'}
                                automations={list.automations}
                                factory={shownPanel.factory}
                                onClose={closePanel}
                                onDone={message => {
                                    closePanel();
                                    setNotice(message);
                                }}
                            />
                        )}
                    </FactoriesSection>

                    <section className="automations-section">
                        <h2 className="automations-section-title">All automations</h2>
                        {list.automations.length > 0 && (
                            <div className="automations-toolbar">
                                <ButtonGroup size="lg" role="radiogroup" label="Show automations" onKeyDown={radioGroupKeys}>
                                    {filters.map(item => (
                                        <Button key={item.id} role="radio" aria-checked={filter === item.id} onClick={() => setFilter(item.id)}>
                                            {item.label}
                                            <span className="automations-filter-count">{counts[item.id]}</span>
                                        </Button>
                                    ))}
                                </ButtonGroup>
                                <FilterField className="automations-filter" value={query} onChange={setQuery} placeholder="Filter automations" />
                            </div>
                        )}
                        {list.automations.length === 0 ? (
                            <EmptyState icon={Zap} title="No automations yet" size="compact">
                                Start a factory from a blueprint, add an automation to a station, or select "New automation".
                            </EmptyState>
                        ) : shown.length === 0 ? (
                            <p className="automations-none">No automations match the filter.</p>
                        ) : (
                            <div className="automations-card">
                                {shown.map(automation => {
                                    const problems = bindingProblems(automation, repos);
                                    const last = lastRuns.get(automation.id);
                                    const TriggerIcon = triggerIcon(automation);
                                    const tokens = tokensOf(automation.id);
                                    const meta = [
                                        describeTrigger(automation.trigger),
                                        scopeText(automation, repoLabel, list.factories),
                                        automation.limits.approval === 'ask' ? 'asks first' : '',
                                        tokens > 0 ? `${formatTokens(tokens)} tokens today` : ''
                                    ].filter(Boolean);
                                    return (
                                        <div key={automation.id} className={cx('automation-item', automation.status === 'off' && 'off')}>
                                            <button
                                                type="button"
                                                className="automation-item-open"
                                                title={automation.description || `Edit "${automation.name}"`}
                                                onClick={() => openEditor(automation)}
                                            >
                                                <span className="automation-item-icon" aria-hidden="true">
                                                    <TriggerIcon size={16} strokeWidth={1.8} />
                                                </span>
                                                <span className="automation-item-text">
                                                    <span className="automation-item-name">{automation.name}</span>
                                                    <span className="automation-item-meta">{meta.join(' · ')}</span>
                                                    {problems.length > 0 && <span className="automation-warning">{problems.join(' ')}</span>}
                                                </span>
                                            </button>
                                            <LastRun run={last} />
                                            <div className="automation-item-actions">
                                                <button
                                                    type="button"
                                                    className={cx('automation-status-pill', `status-${automation.status}`)}
                                                    title={STATUS_OPTIONS.find(option => option.id === automation.status)?.title}
                                                    aria-label={`The status of "${automation.name}"`}
                                                    aria-haspopup="menu"
                                                    onClick={event => void statusMenu(automation, event.currentTarget)}
                                                >
                                                    <span className="automations-dot" aria-hidden="true" />
                                                    {STATUS_OPTIONS.find(option => option.id === automation.status)?.label}
                                                    <ChevronDown size={14} aria-hidden="true" />
                                                </button>
                                                <Button
                                                    size="lg"
                                                    icon={<Play size={12} fill="currentColor" />}
                                                    title={`Run "${automation.name}" now`}
                                                    onClick={event => void runNow(automation, event.currentTarget)}
                                                >
                                                    Run
                                                </Button>
                                                <IconButton
                                                    size="lg"
                                                    label="More"
                                                    icon={<MoreHorizontal size={16} />}
                                                    onClick={event => void moreMenu(automation, event.currentTarget)}
                                                />
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </section>

                    {list.problems.length > 0 && (
                        <section className="automations-section">
                            <h2 className="automations-section-title">Files with problems</h2>
                            <p className="automations-section-description">ShipWarden does not run these files. Correct them in a text editor.</p>
                            <div className="automations-card">
                                {list.problems.map(problem => (
                                    <div key={problem.file} className="automations-pending">
                                        <div className="automations-pending-text">
                                            <code className="automation-item-name">{problem.file}</code>
                                            <div className="automation-item-meta">{problem.error}</div>
                                        </div>
                                        <Button onClick={() => api.reveal(problem.file.replace(/\.json$/, ''))}>Show</Button>
                                    </div>
                                ))}
                            </div>
                        </section>
                    )}

                    <section className="automations-section">
                        <div className="automations-section-head">
                            <h2 className="automations-section-title">Recent runs</h2>
                            {history.some(run => !isOpenRun(run)) && (
                                <Button
                                    variant="ghost"
                                    onClick={() =>
                                        void act(async () => {
                                            await api.clearHistory();
                                            patchRunState(current => ({ ...current, runs: current.runs.filter(isOpenRun) }));
                                        })
                                    }
                                >
                                    Clear history
                                </Button>
                            )}
                        </div>
                        {history.length === 0 ? (
                            <p className="automations-none">The runs show here.</p>
                        ) : (
                            <div className="automations-card automation-runs">
                                {history.map(run => (
                                    <HistoryRow
                                        key={run.id}
                                        run={run}
                                        name={nameOf(run)}
                                        onSkip={() => void act(() => automationEngine.skip(run.id))}
                                        onOpenNotes={onOpenNotes}
                                        onOpenWorktree={onOpenWorktree}
                                    />
                                ))}
                            </div>
                        )}
                    </section>
                </div>
            </div>
        </div>
    );
}

/** The filters of the list. "Dry run" shows only when an automation has that status. */
type ListFilter = 'all' | AutomationStatus;

const FILTERS: { id: ListFilter; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'on', label: 'On' },
    { id: 'dry-run', label: 'Dry run' },
    { id: 'off', label: 'Off' }
];

type IconType = ComponentType<{ size?: number; strokeWidth?: number }>;

/** The icon of an automation. It shows the thing that starts the automation. */
function triggerIcon(automation: Automation): IconType {
    const trigger = automation.trigger;
    if (trigger.type === 'manual') {
        const icons: Record<typeof trigger.entity, IconType> = { pullRequest: GitPullRequest, worktree: GitBranch, task: SquareCheck, none: Play };
        return icons[trigger.entity];
    }
    const icons: Record<Exclude<typeof trigger.type, 'manual'>, IconType> = {
        'ci.failed': CircleX,
        'pr.comment': MessageSquare,
        'pr.conflict': GitMerge,
        'pr.merged': GitMerge,
        'agent.done': Bot,
        'agent.needsInput': Bot,
        'worktree.overlap': Files,
        'task.new': SquareCheck,
        schedule: Clock,
        'usage.threshold': Gauge
    };
    return icons[trigger.type];
}

/**
 * The places of an automation: its factories, the collections, or the repositories. Three or more repositories show as
 * a count.
 */
function scopeText(automation: Automation, repoLabel: (repo: string) => string, factories: readonly Factory[]): string {
    const own = factories.filter(factory => automation.binding.factories?.includes(factory.id));
    if (own.length > 0 && actsOnWorktrees(automation.trigger)) return own.map(factory => factory.name).join(', ');
    const collections = automation.binding.collections ?? [];
    if (collections.length > 0) return collections.map(item => item.name ?? item.id).join(', ');
    const repos = automation.binding.repos ?? [];
    if (repos.length > 2) return pluralize(repos.length, 'repo');
    if (repos.length > 0) return repos.map(repoLabel).join(', ');
    return actsOnWorktrees(automation.trigger) ? 'all repos' : '';
}

const RUN_STATUS_LABELS: Record<RunStatus, string> = {
    pending: 'Waiting for approval',
    held: 'Waiting',
    running: 'Running',
    done: 'Done',
    failed: 'Failed',
    skipped: 'Skipped',
    'dry-run': 'Dry run'
};

/** The color of each run status. The status tokens never change with the theme. */
const RUN_STATUS_TONES: Record<RunStatus, 'ok' | 'danger' | 'warning' | 'pending' | 'info'> = {
    pending: 'warning',
    held: 'warning',
    running: 'pending',
    done: 'ok',
    failed: 'danger',
    skipped: 'warning',
    'dry-run': 'info'
};

const RUN_STATUS_ICONS: Record<RunStatus, IconType> = {
    pending: Hourglass,
    held: Hourglass,
    running: LoaderCircle,
    done: Check,
    failed: CircleX,
    skipped: TriangleAlert,
    'dry-run': FlaskConical
};

/** The first line of the detail of a run, or the target when the run has no detail. */
function runResult(run: AutomationRun): string {
    return (
        run.detail
            ?.split('\n')
            .find(line => line.trim())
            ?.trim() ?? run.event.label
    );
}

/** The last run of an automation: the status, the age, and the result. */
function LastRun({ run }: { run: AutomationRun | undefined }) {
    if (!run) return <div className="automation-last-run never">Never run</div>;
    const Icon = RUN_STATUS_ICONS[run.status];
    return (
        <div className="automation-last-run">
            <span className={cx('automation-last-status', `tone-${RUN_STATUS_TONES[run.status]}`)}>
                <Icon size={14} strokeWidth={2} />
                {RUN_STATUS_LABELS[run.status]} · <Age date={new Date(run.updatedAt).toISOString()} format="prose" plain />
            </span>
            <span className="automation-last-result" title={run.detail ?? run.event.label}>
                {runResult(run)}
            </span>
        </div>
    );
}

/** A pull request number ("#4052") or a task ID ("ENG-12205") at the start of a run target. */
const TARGET_REF = /^(#\d+|[A-Z][A-Z0-9]*-\d+)\s+(.*)$/;

interface HistoryRowProps {
    run: AutomationRun;
    name: string;
    onSkip(): void;
    onOpenNotes(): void;
    onOpenWorktree(path: string, sessionId?: string): void;
}

/** A row of the run history: the status, the automation, the target, the result, the age, and the actions. */
function HistoryRow({ run, name, onSkip, onOpenNotes, onOpenWorktree }: HistoryRowProps) {
    const ref = TARGET_REF.exec(run.event.label);
    const result = [run.detail ? runResult(run) : '', run.tokens !== undefined ? `${formatTokens(run.tokens)} tokens` : ''].filter(Boolean).join(' · ');
    const resultTitle = [
        run.detail,
        run.tokens !== undefined ? `${formatTokens(run.tokens)} tokens` : '',
        run.cacheReads ? `${formatTokens(run.cacheReads)} cache reads. The limits do not count cache reads.` : ''
    ]
        .filter(Boolean)
        .join('\n');
    return (
        <div className="automation-run-row">
            <span className={cx('automation-run-status', `tone-${RUN_STATUS_TONES[run.status]}`)}>
                <span className="automations-dot" aria-hidden="true" />
                {RUN_STATUS_LABELS[run.status]}
            </span>
            <span className="automation-run-name">{name}</span>
            <span className="automation-run-target" title={run.event.label}>
                {ref ? (
                    <>
                        <code>{ref[1]}</code> {ref[2]}
                    </>
                ) : (
                    run.event.label
                )}
            </span>
            <span className="automation-run-result" title={resultTitle || undefined}>
                {result}
            </span>
            <span className="automation-run-end">
                <span className="automation-run-buttons">
                    {run.status === 'held' && (
                        <Button size="sm" onClick={onSkip}>
                            Skip
                        </Button>
                    )}
                    {run.noteName && (
                        <Button size="sm" onClick={onOpenNotes}>
                            Scratch Pad
                        </Button>
                    )}
                    {run.worktreePath && (
                        <Button
                            size="sm"
                            title={run.worktreePath}
                            icon={<ArrowUpRight size={12} />}
                            onClick={() => onOpenWorktree(run.worktreePath as string, run.sessionId)}
                        >
                            Open
                        </Button>
                    )}
                </span>
                <Age className="automation-run-age" date={new Date(run.updatedAt).toISOString()} />
            </span>
        </div>
    );
}
