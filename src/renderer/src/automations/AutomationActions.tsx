import { useId, useRef, useState } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import {
    Bell,
    Bot,
    ChevronDown,
    ChevronUp,
    GitPullRequest,
    Globe,
    ListPlus,
    MessageCircle,
    MessageSquareText,
    MoreHorizontal,
    MoveRight,
    OctagonX,
    Plus,
    Split,
    Sparkles,
    Trash2,
    UserCheck
} from 'lucide-react';
import {
    ACTION_TYPES,
    HTTP_METHODS,
    HTTP_TIMEOUT_DEFAULT,
    HTTP_TIMEOUT_MAX,
    HTTP_VARIABLES,
    actionAllowed,
    defaultAction,
    triggerVariables,
    unknownVariables,
    type ActionType,
    type AutomationAction,
    type HttpHeader,
    type HttpMethod,
    type Trigger,
    type VariableInfo
} from '@shared/automations';
import { describeCondition, unknownFilters } from '@shared/automation-templates';
import { AGENT_MODES, type AgentMode } from '@shared/agent-modes';
import type { RequestedReviewer } from '@shared/github';
import type { AgentDefinition } from '@shared/settings';
import type { ChatChannel } from '@shared/tasks';
import { Button, Checkbox, Combobox, IconButton, Input, Select, TextArea, sortedGroups } from '../components/ui';
import { showContextMenu } from '../components/ContextMenu';
import { keyRoots } from '../query-client';
import { errorText } from '../util';
import { chatChannelsQueryOptions, chatConnectionsQueryOptions } from './chat-queries';
import { ConditionEditor } from './ConditionEditor';
import { MessagePreview } from './MessagePreview';

interface ListProps {
    actions: AutomationAction[];
    trigger: Trigger;
    agents: AgentDefinition[];
    /** The names of the secrets of the automation. */
    secrets: string[];
    /** The repositories of the automation. The reviewer picker shows their users and teams. */
    repos: string[];
    onChange(actions: AutomationAction[]): void;
    /** True for the top list. It must keep one action. A nested list can be empty. */
    required?: boolean;
    /** True for the "then" or "else" list of an "If" action. Its add button reads "Add step". */
    nested?: boolean;
}

/** A list of actions: the top list of the automation, or the "then" or "else" list of an "If" action. */
export function ActionList({ actions, trigger, agents, secrets, repos, onChange, required, nested }: ListProps) {
    const allowed = ACTION_TYPES.filter(item => actionAllowed(item.type, trigger));
    const setAction = (index: number, action: AutomationAction) => onChange(actions.map((item, i) => (i === index ? action : item)));
    const moveAction = (index: number, step: -1 | 1) => {
        const next = [...actions];
        const [item] = next.splice(index, 1);
        next.splice(index + step, 0, item);
        onChange(next);
    };
    return (
        <>
            {actions.map((action, index) => (
                <ActionFields
                    // biome-ignore lint/suspicious/noArrayIndexKey: The actions have no IDs. The index is their place in the list.
                    key={index}
                    first={index === 0}
                    last={index === actions.length - 1}
                    removable={!required || actions.length > 1}
                    action={action}
                    trigger={trigger}
                    allowed={allowed.map(item => item.type)}
                    agents={agents}
                    secrets={secrets}
                    repos={repos}
                    onChange={next => setAction(index, next)}
                    onMove={step => moveAction(index, step)}
                    onRemove={() => onChange(actions.filter((_, i) => i !== index))}
                />
            ))}
            <Select<ActionType | ''>
                className={nested ? 'automation-add-step' : 'automation-add-action'}
                aria-label={nested ? 'Add a step' : 'Add an action'}
                value=""
                options={allowed.map(item => ({ value: item.type, label: item.label }))}
                onChange={type => {
                    if (type) onChange([...actions, defaultAction(type)]);
                }}
            >
                <Plus size={14} /> {nested ? 'Add step' : 'Add action'}
            </Select>
        </>
    );
}

interface ActionProps {
    first: boolean;
    last: boolean;
    removable: boolean;
    action: AutomationAction;
    trigger: Trigger;
    allowed: ActionType[];
    agents: AgentDefinition[];
    secrets: string[];
    repos: string[];
    onChange(action: AutomationAction): void;
    onMove(step: -1 | 1): void;
    onRemove(): void;
}

/** Shows the variables of a text that the trigger does not give, and the filters that are not known. */
function TemplateWarnings({ texts, trigger, secrets }: { texts: string[]; trigger: Trigger; secrets?: string[] }) {
    const unknown = [...new Set(texts.flatMap(text => unknownVariables(text, trigger, secrets ? { secrets } : {})))];
    const missingSecrets = secrets
        ? [...new Set(texts.flatMap(text => [...text.matchAll(/\{\{\s*secret\.([\w-]+)/g)].map(match => match[1])))].filter(name => !secrets.includes(name))
        : [];
    const filters = [...new Set(texts.flatMap(unknownFilters))];
    return (
        <>
            {unknown.length > 0 && (
                <div className="automation-warning">
                    This trigger does not give {unknown.map(name => `{{${name}}}`).join(', ')}. These variables become empty text.
                </div>
            )}
            {missingSecrets.length > 0 && (
                <div className="automation-warning">The automation has no secret {missingSecrets.join(', ')}. Add it under "Secrets".</div>
            )}
            {filters.length > 0 && <div className="automation-warning">The filter {filters.join(', ')} is not known. Use "json" or "url".</div>}
        </>
    );
}

/** The group of a variable, by the part before the first dot. */
function variableGroup(name: string): string {
    const head = name.split('.')[0];
    return ['task', 'pr', 'comment', 'agent', 'http', 'secret'].includes(head) ? head : 'run';
}

const GROUP_LABELS: Record<string, string> = {
    task: 'Task',
    pr: 'Pull request',
    comment: 'Comment',
    agent: 'Agent',
    run: 'Run',
    http: 'HTTP',
    secret: 'Secret'
};

/**
 * The variables of the trigger as buttons, in groups. A click puts the variable into the last text field that had the
 * focus, at the cursor.
 */
function VariableHint({ trigger, secrets, onInsert }: { trigger: Trigger; secrets?: string[]; onInsert?(variable: string): void }) {
    const all: VariableInfo[] = [
        ...triggerVariables(trigger),
        ...HTTP_VARIABLES,
        ...(secrets ?? []).map(name => ({ name: `secret.${name}`, description: 'A secret of this automation. Only HTTP requests can use it.' }))
    ];
    const groups = [...new Set(all.map(variable => variableGroup(variable.name)))];
    return (
        <div className="automation-variable-box">
            {groups.map(group => (
                <div key={group} className="automation-variable-group">
                    <span className="automation-variable-label">{GROUP_LABELS[group]}</span>
                    <span className="automation-variable-chips">
                        {all
                            .filter(variable => variableGroup(variable.name) === group)
                            .map(variable => (
                                <button
                                    key={variable.name}
                                    type="button"
                                    className="automation-variable"
                                    title={`${variable.description}. Click to insert {{${variable.name}}}.`}
                                    disabled={!onInsert}
                                    onMouseDown={event => event.preventDefault()}
                                    onClick={() => onInsert?.(`{{${variable.name}}}`)}
                                >
                                    {group === 'run' ? variable.name : variable.name.slice(group.length + 1)}
                                </button>
                            ))}
                    </span>
                </div>
            ))}
            <div className="automation-variable-filters">
                Filters: <code title="A JSON string with quotes, for a JSON body">|json</code> <code title="The value encoded for a web address">|url</code>
            </div>
        </div>
    );
}

/** Puts `text` into the field at its cursor, and returns the new value. The cursor goes after the text. */
function insertAt(field: HTMLTextAreaElement | HTMLInputElement | null, value: string, text: string): string {
    if (!field) return value + text;
    const start = field.selectionStart ?? value.length;
    const end = field.selectionEnd ?? value.length;
    requestAnimationFrame(() => {
        field.focus();
        field.setSelectionRange(start + text.length, start + text.length);
    });
    return value.slice(0, start) + text + value.slice(end);
}

/** The icon of each action type. */
const ACTION_ICONS: Record<ActionType, typeof Bot> = {
    sendToAgent: MessageSquareText,
    startAgent: Bot,
    queueTask: ListPlus,
    runHeadless: Sparkles,
    moveTask: MoveRight,
    removeWorktree: Trash2,
    requestReview: UserCheck,
    markReady: GitPullRequest,
    notify: Bell,
    postMessage: MessageCircle,
    http: Globe,
    if: Split,
    stop: OctagonX
};

/** A short text about an action for its collapsed card, for example the channel of a message. */
function actionSummary(action: AutomationAction): string {
    switch (action.type) {
        case 'postMessage':
            return action.channel.name ? `#${action.channel.name}` : '';
        case 'sendToAgent':
        case 'startAgent':
        case 'runHeadless':
            return action.prompt.split('\n').find(line => line.trim()) ?? '';
        case 'moveTask':
            return action.status;
        case 'notify':
            return action.title;
        case 'http':
            return `${action.method} ${action.url}`;
        case 'requestReview':
            return action.reviewers.map(reviewer => (reviewer.kind === 'team' ? (reviewer.name ?? reviewer.login) : `@${reviewer.login}`)).join(', ');
        case 'stop':
            return action.reason ?? '';
        default:
            return '';
    }
}

/** The fields of one action. An "If" action shows as a block with "If", "Then", and "Otherwise". */
function ActionFields(props: ActionProps) {
    const { first, last, removable, action, trigger, allowed, onChange, onMove, onRemove } = props;
    const info = ACTION_TYPES.find(item => item.type === action.type);
    const promptRef = useRef<HTMLTextAreaElement>(null);
    const [collapsed, setCollapsed] = useState(false);
    const [showFields, setShowFields] = useState(false);
    const id = useId();
    const Icon = ACTION_ICONS[action.type];
    const menu = async (anchor: Element) => {
        const choice = await showContextMenu(
            [
                {
                    label: 'Change the type',
                    submenu: allowed.map(type => ({
                        id: `type:${type}`,
                        label: ACTION_TYPES.find(item => item.type === type)?.label ?? type,
                        enabled: type !== action.type
                    }))
                },
                { id: 'up', label: 'Move up', enabled: !first },
                { id: 'down', label: 'Move down', enabled: !last },
                { type: 'separator' },
                { id: 'remove', label: 'Remove', danger: true, enabled: removable }
            ],
            anchor
        );
        if (choice?.startsWith('type:')) onChange(defaultAction(choice.slice(5) as ActionType));
        if (choice === 'up') onMove(-1);
        if (choice === 'down') onMove(1);
        if (choice === 'remove') onRemove();
    };
    if (action.type === 'if') return <IfBlock {...props} action={action} onMenu={menu} />;
    const summary = actionSummary(action);
    return (
        <div className={`automation-action${collapsed ? ' collapsed' : ''}`}>
            <div className="automation-action-head">
                <button
                    type="button"
                    className="automation-action-toggle"
                    aria-expanded={!collapsed}
                    title={info?.description}
                    onClick={() => setCollapsed(value => !value)}
                >
                    <span className="automation-action-icon" aria-hidden="true">
                        <Icon size={14} strokeWidth={1.8} />
                    </span>
                    <span className="automation-action-title">{info?.label}</span>
                    {collapsed && summary && <span className="automation-action-summary">{summary}</span>}
                </button>
                <IconButton label="More" icon={<MoreHorizontal size={16} />} onClick={event => void menu(event.currentTarget)} />
                <IconButton
                    label={collapsed ? 'Show the fields' : 'Hide the fields'}
                    icon={collapsed ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
                    onClick={() => setCollapsed(value => !value)}
                />
            </div>
            {!collapsed && (
                <div className="automation-action-body">
                    {action.type === 'moveTask' && (
                        <div className="automation-field-grid">
                            <div className="flow-field">
                                <label className="automation-field-label" htmlFor={`${id}-status`}>
                                    Status
                                </label>
                                <Input
                                    id={`${id}-status`}
                                    placeholder="in progress"
                                    value={action.status}
                                    onChange={event => onChange({ ...action, status: event.target.value })}
                                />
                            </div>
                        </div>
                    )}
                    {action.type === 'queueTask' && (
                        <>
                            <div className="automation-field-grid">
                                <div className="flow-field">
                                    <span className="automation-field-label">Agent</span>
                                    <Select
                                        aria-label="Agent"
                                        value={action.agentId ?? ''}
                                        options={[
                                            { value: '', label: "The repository's agent" },
                                            ...props.agents.map(agent => ({ value: agent.id, label: agent.name }))
                                        ]}
                                        onChange={agentId => onChange(agentId ? { ...action, agentId } : { type: 'queueTask' })}
                                    />
                                </div>
                            </div>
                            <div className="automation-variables">
                                The queue starts the task when it has a free place. The agent gets the default task prompt. Set the limit on the Queue page.
                            </div>
                        </>
                    )}
                    {(action.type === 'sendToAgent' || action.type === 'startAgent') && (
                        <div className="automation-field-grid">
                            {action.type === 'startAgent' && (
                                <div className="flow-field">
                                    <span className="automation-field-label">Agent</span>
                                    <Select
                                        aria-label="Agent"
                                        value={action.agentId ?? ''}
                                        options={[
                                            { value: '', label: "The repository's agent" },
                                            ...props.agents.map(agent => ({ value: agent.id, label: agent.name }))
                                        ]}
                                        onChange={agentId => onChange({ ...action, agentId: agentId || undefined })}
                                    />
                                </div>
                            )}
                            <div className="flow-field" title={AGENT_MODES.find(item => item.mode === action.mode)?.description}>
                                <span className="automation-field-label">Mode</span>
                                <Select<AgentMode | ''>
                                    aria-label="Mode"
                                    value={action.mode ?? ''}
                                    options={[
                                        { value: '', label: 'Default agent setting' },
                                        ...AGENT_MODES.map(item => ({ value: item.mode, label: item.label }))
                                    ]}
                                    onChange={mode => {
                                        const { mode: _mode, ...rest } = action;
                                        onChange(mode ? { ...rest, mode } : rest);
                                    }}
                                />
                            </div>
                            {action.type === 'startAgent' && trigger.type !== 'task.new' && !(trigger.type === 'manual' && trigger.entity === 'task') && (
                                <div className="flow-field">
                                    <label className="automation-field-label" htmlFor={`${id}-branch`}>
                                        Branch
                                    </label>
                                    <Input
                                        id={`${id}-branch`}
                                        mono
                                        placeholder="automation/{{date}}-{{time}}"
                                        value={action.branch ?? ''}
                                        onChange={event => onChange({ ...action, branch: event.target.value || undefined })}
                                    />
                                </div>
                            )}
                        </div>
                    )}
                    {'prompt' in action && (
                        <>
                            <div className="automation-prompt-box">
                                <FieldHead label="Prompt" showFields={showFields} onToggleFields={() => setShowFields(value => !value)} />
                                <textarea
                                    ref={promptRef}
                                    className="automation-prompt"
                                    aria-label="Prompt"
                                    value={action.prompt}
                                    spellCheck={false}
                                    placeholder="The prompt. Select Insert field to add a field from the trigger."
                                    onChange={event => onChange({ ...action, prompt: event.target.value })}
                                />
                                {showFields && (
                                    <VariableHint
                                        trigger={trigger}
                                        onInsert={variable => onChange({ ...action, prompt: insertAt(promptRef.current, action.prompt, variable) })}
                                    />
                                )}
                            </div>
                            <TemplateWarnings texts={[action.prompt]} trigger={trigger} />
                        </>
                    )}
                    {action.type === 'sendToAgent' && action.mode && (
                        <div className="automation-variables">
                            A new agent starts in this mode. A running Claude Code agent changes to it before the prompt. Other running agents cannot change
                            their mode, so the run fails.
                        </div>
                    )}
                    {action.type === 'runHeadless' && (
                        <Checkbox
                            label={'Save the answer as a file in the Scratch Pad folder "Automations"'}
                            checked={!!action.saveNote}
                            onChange={checked => onChange({ ...action, saveNote: checked || undefined })}
                        />
                    )}
                    {action.type === 'removeWorktree' && (
                        <Checkbox
                            label="Also delete the local branch when it is merged"
                            checked={!!action.deleteBranch}
                            onChange={checked => onChange({ ...action, deleteBranch: checked || undefined })}
                        />
                    )}
                    {action.type === 'notify' && (
                        <>
                            <div className="automation-inline">
                                <span className="automation-field">
                                    <label htmlFor={`${id}-title`}>Title</label>
                                    <Input id={`${id}-title`} value={action.title} onChange={event => onChange({ ...action, title: event.target.value })} />
                                </span>
                                <span className="automation-field">
                                    <label htmlFor={`${id}-text`}>Text</label>
                                    <Input
                                        id={`${id}-text`}
                                        value={action.body ?? ''}
                                        onChange={event => onChange({ ...action, body: event.target.value || undefined })}
                                    />
                                </span>
                            </div>
                            <TemplateWarnings texts={[action.title, action.body ?? '']} trigger={trigger} />
                        </>
                    )}
                    {action.type === 'requestReview' && <RequestReviewFields action={action} repos={props.repos} onChange={onChange} />}
                    {action.type === 'postMessage' && <PostMessageFields action={action} trigger={trigger} onChange={onChange} />}
                    {action.type === 'http' && <HttpFields action={action} trigger={trigger} secrets={props.secrets} onChange={onChange} />}
                    {action.type === 'stop' && (
                        <>
                            <div className="automation-inline">
                                <span className="automation-field">
                                    <label htmlFor={`${id}-reason`}>Reason</label>
                                    <Input
                                        id={`${id}-reason`}
                                        placeholder="Optional. The run history shows it."
                                        value={action.reason ?? ''}
                                        onChange={event => onChange({ ...action, reason: event.target.value || undefined })}
                                    />
                                </span>
                            </div>
                            <Checkbox
                                label="Mark the run as failed"
                                checked={!!action.fail}
                                onChange={checked => onChange({ ...action, fail: checked || undefined })}
                            />
                        </>
                    )}
                </div>
            )}
        </div>
    );
}

/** The head of a prompt or a message: the label, the button that shows the fields, and more buttons. */
function FieldHead({
    label,
    showFields,
    onToggleFields,
    children
}: {
    label: string;
    showFields: boolean;
    onToggleFields(): void;
    children?: React.ReactNode;
}) {
    return (
        <div className="automation-prompt-head">
            <span>{label}</span>
            <span className="automation-prompt-tools">
                <Button variant="ghost" size="sm" className="automation-link-button" aria-pressed={showFields} onClick={onToggleFields}>
                    <span className="automation-braces">{'{ }'}</span> Insert field
                </Button>
                {children}
            </span>
        </div>
    );
}

/** An "If" action: the condition, the "then" steps, and the "otherwise" steps. */
function IfBlock({
    action,
    trigger,
    agents,
    secrets,
    repos,
    removable,
    onChange,
    onRemove,
    onMenu
}: ActionProps & { action: Extract<AutomationAction, { type: 'if' }>; onMenu(anchor: Element): void }) {
    return (
        <div className="automation-if">
            <div className="automation-if-head">
                <span className="automation-if-tag">If</span>
                <div className="automation-if-condition">
                    <ConditionEditor
                        value={action.condition}
                        variables={triggerVariables(trigger)}
                        emptyText="No condition: the 'then' steps always run."
                        repos={repos}
                        onChange={condition => onChange({ ...action, condition: condition ?? { all: [] } })}
                    />
                </div>
                <IconButton
                    label="More"
                    icon={<MoreHorizontal size={16} />}
                    title={describeCondition(action.condition)}
                    onClick={event => onMenu(event.currentTarget)}
                />
                <IconButton size="md" tone="danger" label="Remove the If action" icon={<Trash2 size={14} />} disabled={!removable} onClick={onRemove} />
            </div>
            <div className="automation-if-body">
                <div className="automation-branch-title then">Then</div>
                <ActionList
                    actions={action.then}
                    trigger={trigger}
                    agents={agents}
                    secrets={secrets}
                    repos={repos}
                    nested
                    onChange={then => onChange({ ...action, then })}
                />
                <div className="automation-branch-title">Otherwise</div>
                <ActionList
                    actions={action.else ?? []}
                    trigger={trigger}
                    agents={agents}
                    secrets={secrets}
                    repos={repos}
                    nested
                    onChange={otherwise => {
                        const { else: _else, ...rest } = action;
                        onChange(otherwise.length > 0 ? { ...rest, else: otherwise } : rest);
                    }}
                />
            </div>
        </div>
    );
}

/** The start of the value of a team in the reviewer picker. A login cannot have ":". */
const TEAM_PREFIX = 'team:';

function reviewerValue(reviewer: RequestedReviewer): string {
    return reviewer.kind === 'team' ? `${TEAM_PREFIX}${reviewer.login}` : reviewer.login;
}

interface RequestReviewProps {
    action: Extract<AutomationAction, { type: 'requestReview' }>;
    repos: string[];
    onChange(action: AutomationAction): void;
}

/**
 * The reviewer picker of an "Ask for a review" action. It shows the teams and the users of the repositories of the
 * automation. The lists load when the user first opens the picker. The pull request panel uses the same cache.
 */
function RequestReviewFields({ action, repos, onChange }: RequestReviewProps) {
    const [wanted, setWanted] = useState(false);
    const results = useQueries({
        queries: repos.map(repo => ({
            queryKey: [...keyRoots.pullRequestCandidates, repo],
            queryFn: () => window.shipwarden.github.pullRequestCandidates(repo),
            enabled: wanted,
            staleTime: Number.POSITIVE_INFINITY,
            refetchInterval: false as const
        }))
    });
    const loading = wanted && results.some(result => result.isPending);
    // A repository on a host without reviewers fails. Only a failure of all repositories shows.
    const failed = results.length > 0 && results.every(result => result.isError);
    const teams = new Map<string, string>();
    const users = new Map<string, string>();
    for (const result of results) {
        for (const team of result.data?.teams ?? []) teams.set(team.slug, team.name);
        for (const user of result.data?.users ?? []) users.set(user.login, user.name ? `${user.login} (${user.name})` : user.login);
    }
    // A selected reviewer that the lists do not have stays in the picker, so the user can remove it.
    for (const reviewer of action.reviewers) {
        if (reviewer.kind === 'team' && !teams.has(reviewer.login)) teams.set(reviewer.login, reviewer.name ?? reviewer.login);
        if (reviewer.kind === 'user' && !users.has(reviewer.login)) users.set(reviewer.login, reviewer.login);
    }
    const groups = [
        { label: 'Teams', items: [...teams].map(([slug, name]) => ({ value: `${TEAM_PREFIX}${slug}`, label: name })) },
        { label: 'Users', items: [...users].map(([login, label]) => ({ value: login, label })) }
    ].filter(group => group.items.length > 0);
    const toggle = (value: string) => {
        const exists = action.reviewers.some(reviewer => reviewerValue(reviewer) === value);
        if (exists) {
            onChange({ ...action, reviewers: action.reviewers.filter(reviewer => reviewerValue(reviewer) !== value) });
            return;
        }
        const reviewer: RequestedReviewer = value.startsWith(TEAM_PREFIX)
            ? { kind: 'team', login: value.slice(TEAM_PREFIX.length), name: teams.get(value.slice(TEAM_PREFIX.length)) }
            : { kind: 'user', login: value };
        onChange({ ...action, reviewers: [...action.reviewers, reviewer] });
    };
    const names = action.reviewers.map(reviewer => (reviewer.kind === 'team' ? (reviewer.name ?? reviewer.login) : `@${reviewer.login}`));
    return (
        <>
            <div className="automation-field-grid">
                <div className="flow-field">
                    <span className="automation-field-label">Reviewers</span>
                    <Combobox
                        value={undefined}
                        values={action.reviewers.map(reviewerValue)}
                        groups={groups}
                        placeholder={names.length > 0 ? names.join(', ') : loading ? 'Loading…' : 'Select users or teams'}
                        searchPlaceholder="Search users and teams"
                        aria-label="Reviewers"
                        disabled={repos.length === 0}
                        onOpen={() => {
                            if (failed) {
                                for (const result of results) void result.refetch();
                            }
                            setWanted(true);
                        }}
                        onChange={toggle}
                    />
                </div>
            </div>
            {failed && <div className="form-error">{errorText(results[0].error)}</div>}
            {repos.length === 0 && <div className="automation-warning">Add a project first. The picker shows the users and the teams of its repositories.</div>}
            <div className="automation-variables">
                GitHub does not ask the author of the pull request. The run history shows each reviewer that GitHub refused.
            </div>
        </>
    );
}

interface PostMessageProps {
    action: Extract<AutomationAction, { type: 'postMessage' }>;
    trigger: Trigger;
    onChange(action: AutomationAction): void;
}

/**
 * The fields of a "Post to a chat channel" action: the task manager, the channel and the message. The task manager
 * select shows only when more than one task manager has chat channels.
 */
function PostMessageFields({ action, trigger, onChange }: PostMessageProps) {
    const messageRef = useRef<HTMLTextAreaElement>(null);
    const [preview, setPreview] = useState(false);
    const [showFields, setShowFields] = useState(false);
    const connections = useQuery(chatConnectionsQueryOptions());
    const list = connections.data ?? [];
    const connectionId = action.connectionId ?? (list.length === 1 ? list[0].id : undefined);
    const channels = useQuery({ ...chatChannelsQueryOptions(connectionId), enabled: !!connectionId });
    const loaded = channels.data ?? [];
    // A selected channel that the task manager does not show now stays in the list, so the button shows its name.
    const choices: ChatChannel[] =
        action.channel.id && !loaded.some(item => item.id === action.channel.id)
            ? [...loaded, { id: action.channel.id, name: action.channel.name ?? action.channel.id }]
            : loaded;
    const showConnections = list.length > 1 || (!!action.connectionId && !list.some(item => item.id === action.connectionId));
    return (
        <>
            <div className="automation-field-grid">
                {showConnections && (
                    <div className="flow-field">
                        <span className="automation-field-label">Task manager</span>
                        <Select
                            aria-label="Task manager"
                            value={action.connectionId ?? ''}
                            options={[
                                { value: '', label: 'Select a task manager' },
                                ...list.map(connection => ({ value: connection.id, label: connection.name })),
                                ...(action.connectionId && !list.some(item => item.id === action.connectionId)
                                    ? [{ value: action.connectionId, label: `${action.connectionId} (not available)` }]
                                    : [])
                            ]}
                            onChange={id => {
                                const { connectionId: _connection, ...rest } = action;
                                onChange({ ...rest, ...(id ? { connectionId: id } : {}), channel: { id: '' } });
                            }}
                        />
                    </div>
                )}
                <div className="flow-field">
                    <span className="automation-field-label">Channel</span>
                    <Combobox
                        value={action.channel.id || undefined}
                        groups={sortedGroups(
                            choices,
                            channel => channel.path ?? '',
                            channel => ({ value: channel.id, label: `#${channel.name}` })
                        )}
                        placeholder={
                            connections.isPending || channels.isFetching
                                ? 'Loading…'
                                : connectionId
                                  ? 'Select a channel'
                                  : list.length === 0
                                    ? 'No task manager has channels'
                                    : 'Select a task manager first'
                        }
                        searchPlaceholder="Search channels"
                        disabled={!connectionId}
                        onChange={id => {
                            const channel = loaded.find(item => item.id === id);
                            onChange({ ...action, ...(connectionId ? { connectionId } : {}), channel: { id, ...(channel ? { name: channel.name } : {}) } });
                        }}
                    />
                </div>
            </div>
            {channels.error && <div className="form-error">{errorText(channels.error)}</div>}
            {connections.isSuccess && list.length === 0 && (
                <div className="automation-warning">No task manager has chat channels. Add a ClickUp connection in Settings › Task managers.</div>
            )}
            <div className="automation-prompt-box">
                <FieldHead label="Message" showFields={showFields} onToggleFields={() => setShowFields(value => !value)}>
                    <Button variant="ghost" size="sm" aria-pressed={preview} onClick={() => setPreview(value => !value)}>
                        {preview ? 'Write' : 'Preview'}
                    </Button>
                </FieldHead>
                {preview ? (
                    <MessagePreview message={action.message} />
                ) : (
                    <textarea
                        ref={messageRef}
                        className="automation-prompt"
                        aria-label="Message"
                        value={action.message}
                        spellCheck={false}
                        placeholder="The message, in Markdown."
                        onChange={event => onChange({ ...action, message: event.target.value })}
                    />
                )}
                {showFields && (
                    <VariableHint
                        trigger={trigger}
                        onInsert={variable => {
                            // A variable goes into the text, so the text shows again.
                            setPreview(false);
                            onChange({ ...action, message: insertAt(messageRef.current, action.message, variable) });
                        }}
                    />
                )}
            </div>
            <div className="automation-hint">Select Insert field to add a field from the trigger. Markdown works.</div>
            <TemplateWarnings texts={[action.message]} trigger={trigger} />
        </>
    );
}

interface HttpProps {
    action: Extract<AutomationAction, { type: 'http' }>;
    trigger: Trigger;
    secrets: string[];
    onChange(action: AutomationAction): void;
}

/** The fields of an "HTTP request" action. */
function HttpFields({ action, trigger, secrets, onChange }: HttpProps) {
    const headers = action.headers ?? [];
    const setHeaders = (next: HttpHeader[]) => {
        const { headers: _headers, ...rest } = action;
        onChange(next.length > 0 ? { ...rest, headers: next } : rest);
    };
    const setHeader = (index: number, patch: Partial<HttpHeader>) => setHeaders(headers.map((header, i) => (i === index ? { ...header, ...patch } : header)));
    const texts = [action.url, action.body ?? '', ...headers.map(header => header.value)];
    const id = useId();
    /** The text field that had the focus last. A variable button inserts into it. */
    const lastField = useRef<{ element: HTMLInputElement | HTMLTextAreaElement; insert(text: string): void }>(undefined);
    const track =
        (insert: (element: HTMLInputElement | HTMLTextAreaElement, text: string) => void) =>
        (event: { currentTarget: HTMLInputElement | HTMLTextAreaElement }) => {
            const element = event.currentTarget;
            lastField.current = { element, insert: text => insert(element, text) };
        };
    return (
        <>
            <div className="automation-http-line">
                <Select<HttpMethod>
                    aria-label="Method"
                    value={action.method}
                    options={HTTP_METHODS.map(method => ({ value: method, label: method }))}
                    onChange={method => {
                        const { body, ...rest } = action;
                        onChange(method === 'GET' ? { ...rest, method } : { ...rest, method, ...(body !== undefined ? { body } : {}) });
                    }}
                />
                <Input
                    mono
                    className="automation-http-url"
                    aria-label="Web address"
                    placeholder="https://example.com/hooks/{{branch|url}}"
                    value={action.url}
                    spellCheck={false}
                    onChange={event => onChange({ ...action, url: event.target.value })}
                    onFocus={track((element, text) => onChange({ ...action, url: insertAt(element, action.url, text) }))}
                />
            </div>
            <div className="automation-http-headers">
                {headers.map((header, index) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: The headers have no IDs. The index is their place in the list.
                    <div key={index} className="automation-http-header">
                        <Input
                            mono
                            aria-label="Header name"
                            placeholder="Authorization"
                            value={header.name}
                            spellCheck={false}
                            onChange={event => setHeader(index, { name: event.target.value })}
                        />
                        <Input
                            mono
                            aria-label="Header value"
                            placeholder="Bearer {{secret.TOKEN}}"
                            value={header.value}
                            spellCheck={false}
                            onChange={event => setHeader(index, { value: event.target.value })}
                            onFocus={track((element, text) => setHeader(index, { value: insertAt(element, header.value, text) }))}
                        />
                        <IconButton
                            size="sm"
                            tone="danger"
                            label="Remove the header"
                            icon={<Trash2 size={14} strokeWidth={1.7} />}
                            onClick={() => setHeaders(headers.filter((_, i) => i !== index))}
                        />
                    </div>
                ))}
                <Button icon={<Plus size={13} strokeWidth={1.8} />} onClick={() => setHeaders([...headers, { name: '', value: '' }])}>
                    Add a header
                </Button>
            </div>
            {action.method !== 'GET' && (
                <TextArea
                    mono
                    className="automation-http-body"
                    aria-label="Body"
                    value={action.body ?? ''}
                    spellCheck={false}
                    placeholder={'The body. For JSON, use {{name|json}}, for example {"text": {{pr.title|json}}}.'}
                    onChange={event => onChange({ ...action, body: event.target.value || undefined })}
                    onFocus={track((element, text) => onChange({ ...action, body: insertAt(element, action.body ?? '', text) }))}
                />
            )}
            <div className="automation-inline">
                <Checkbox
                    label="Continue when the status is not 200 to 299"
                    checked={!!action.allowFailure}
                    onChange={checked => onChange({ ...action, allowFailure: checked || undefined })}
                />
                <span className="automation-field">
                    <label htmlFor={`${id}-timeout`}>Time limit</label>
                    <Input
                        id={`${id}-timeout`}
                        type="number"
                        min={1}
                        max={HTTP_TIMEOUT_MAX}
                        className="automation-number"
                        value={action.timeoutSeconds ?? HTTP_TIMEOUT_DEFAULT}
                        onChange={event => {
                            const seconds = Number(event.target.value);
                            const { timeoutSeconds: _timeout, ...rest } = action;
                            onChange(seconds && seconds !== HTTP_TIMEOUT_DEFAULT ? { ...rest, timeoutSeconds: seconds } : rest);
                        }}
                    />{' '}
                    seconds
                </span>
            </div>
            <VariableHint
                trigger={trigger}
                secrets={secrets}
                onInsert={variable => (lastField.current ? lastField.current.insert(variable) : onChange({ ...action, url: action.url + variable }))}
            />
            <TemplateWarnings texts={texts} trigger={trigger} secrets={secrets} />
        </>
    );
}
