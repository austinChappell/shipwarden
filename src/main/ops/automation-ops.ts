import { basename } from 'path';
import {
    ACTION_TYPES,
    flattenActions,
    normalizeAutomation,
    normalizeDefinition,
    SECRET_MASK,
    TRIGGER_TYPES,
    type Automation,
    type AutomationAction,
    type AutomationStatus,
    type StationChoice
} from '@shared/automations';
import { agentModeLabel } from '@shared/agent-modes';
import { STATIONS, stationOf, withStation } from '@shared/blueprints';
import { DraftFailedError, draftAutomation } from '../automations/automation-drafter';
import { CliError } from '../cli/cli-server';
import { clip } from '../mcp/tools';
import { isRemoteWorkspacePath } from '@shared/workspace-path';
import { hostPathOf } from './host-paths';
import { findUniqueRepo, type OpCall, type OpHandler } from './ops-runner';

/** A short text of an automation for a person: the trigger, the actions, the repositories, and the limits. */
export function automationText(automation: Automation): string {
    const trigger = TRIGGER_TYPES.find(item => item.type === automation.trigger.type)?.label ?? automation.trigger.type;
    const actions = automation.actions.map(action => ACTION_TYPES.find(item => item.type === action.type)?.label ?? action.type);
    const lines = [`${automation.name}  (${automation.id})  [${automation.status}]`];
    if (automation.description) lines.push(automation.description);
    lines.push(`When: ${trigger}`, `Do: ${actions.join(', ')}`);
    if (automation.conditions?.branchPattern) lines.push(`Branches: ${automation.conditions.branchPattern}`);
    if (automation.binding.repos?.length) lines.push(`Repositories: ${automation.binding.repos.map(repo => basename(repo)).join(', ')}`);
    lines.push(`Approval: ${automation.limits.approval === 'ask' ? 'each run waits for you' : 'runs start at once'}`);
    return lines.join('\n');
}

async function automationOf(call: OpCall): Promise<Automation> {
    const id = call.text('automation') ?? '';
    const automation = (await call.service.automations.list()).automations.find(item => item.id === id || item.name === id);
    if (!automation) throw new CliError('notFound', `No automation has the ID or name "${id}". Use automation.list to get the IDs.`);
    return automation;
}

/**
 * Returns the automation for the answer. A request from an SSH host gets SECRET_MASK for each secret value: the host
 * is often less trusted than the Mac. `automation.save` keeps the saved value of a secret with SECRET_MASK.
 */
function shown(call: OpCall, automation: Automation): Automation {
    const secrets = automation.binding.secrets;
    if (!call.requestHost || !secrets) return automation;
    return { ...automation, binding: { ...automation.binding, secrets: Object.fromEntries(Object.keys(secrets).map(name => [name, SECRET_MASK])) } };
}

/**
 * Returns the value with the saved value of each secret that has SECRET_MASK, for example after `shown`, and the names
 * of these secrets.
 */
function withSavedSecrets(value: Record<string, unknown>, saved: Automation | undefined): { value: Record<string, unknown>; restored: string[] } {
    const binding = value.binding;
    if (!saved?.binding.secrets || !binding || typeof binding !== 'object' || Array.isArray(binding)) return { value, restored: [] };
    const secrets = (binding as { secrets?: unknown }).secrets;
    if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) return { value, restored: [] };
    const restored: string[] = [];
    const values = Object.fromEntries(
        Object.entries(secrets as Record<string, unknown>).map(([name, secret]) => {
            const savedValue = saved.binding.secrets?.[name];
            if (secret !== SECRET_MASK || savedValue === undefined) return [name, secret];
            restored.push(name);
            return [name, savedValue];
        })
    );
    return { value: { ...value, binding: { ...binding, secrets: values } }, restored };
}

/** Returns the actions as JSON text after the store checks them. A wrong value gives null. */
function actionsText(value: unknown): string | null {
    try {
        return JSON.stringify(normalizeDefinition(value).actions);
    } catch {
        return null;
    }
}

/**
 * Refuses a save from an SSH host that keeps the saved value of a secret (SECRET_MASK) when the actions changed. Else
 * the host could send the secret to a different address without knowing the value. A check of only the HTTP requests
 * that use the secret is not sufficient: the address of a request can come from the answer of an earlier request
 * ("http.*" variables).
 * @throws A `CliError` that tells the agent what to do.
 */
function checkRestoredSecrets(call: OpCall, value: Record<string, unknown>, saved: Automation | undefined, restored: readonly string[]): void {
    if (!call.requestHost || !saved || restored.length === 0) return;
    const now = actionsText(value);
    if (now !== null && now === actionsText(saved)) return;
    throw new CliError(
        'badRequest',
        `The actions changed, and the automation keeps the saved value of the secret ${restored.map(name => `"${name}"`).join(', ')}. From an SSH host, ShipWarden keeps the saved value of a secret only when the actions do not change. Give the new value of the secret, or ask the user to change the automation on the Mac.`
    );
}

/**
 * Checks the repositories of a binding, and returns the value with the paths of the app.
 * - A repository on an SSH host must be in a project. The store removes a path that is not valid without an error, and an
 *   automation without repositories acts on all repositories.
 * - In a request from an SSH host, an absolute path is a path on that host, also when a project has the same path on the
 *   Mac. A project must have the repository. A path that the saved automation has already does not change.
 * In a request of the Mac, a repository on this Mac that no project has stays: the Automations view shows it as a problem.
 * @throws A `CliError` with the repositories on SSH hosts.
 */
function withBindingRepos(call: OpCall, value: Record<string, unknown>, known: readonly string[], saved: Automation | undefined): Record<string, unknown> {
    const binding = value.binding as { repos?: unknown; labelRepos?: unknown } | undefined;
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) return value;
    const kept = new Set([...(saved?.binding.repos ?? []), ...(saved?.binding.labelRepos ?? []).map(rule => rule.repo)]);
    const check = (repo: unknown): unknown => {
        if (typeof repo !== 'string' || kept.has(repo)) return repo;
        const path = call.requestHost ? hostPathOf(repo, call.requestHost) : repo;
        if (known.includes(path) || (!call.requestHost && !isRemoteWorkspacePath(path))) return path;
        const remote = [...new Set(known.filter(isRemoteWorkspacePath))];
        throw new CliError(
            'badRequest',
            `No project of ShipWarden has the repository "${path}". The repositories on SSH hosts are: ${remote.join(', ') || 'none. Use project.repo.add'}.`
        );
    };
    return {
        ...value,
        binding: {
            ...binding,
            ...(Array.isArray(binding.repos) ? { repos: binding.repos.map(check) } : {}),
            ...(Array.isArray(binding.labelRepos)
                ? {
                      labelRepos: binding.labelRepos.map(rule =>
                          rule && typeof rule === 'object' && 'repo' in rule ? { ...rule, repo: check((rule as { repo: unknown }).repo) } : rule
                      )
                  }
                : {})
        }
    };
}

/** Returns the label of an action type. */
function actionLabel(action: AutomationAction): string {
    return ACTION_TYPES.find(item => item.type === action.type)?.label ?? action.type;
}

/** Returns the text of one action for an approval: its label, its permission mode, the start of its prompt, or the address of its request. */
function actionDetail(action: AutomationAction): string {
    switch (action.type) {
        case 'sendToAgent':
        case 'startAgent': {
            const mode = action.mode ? ` in the mode "${agentModeLabel(action.mode)}"` : '';
            return `${actionLabel(action)}${mode}: "${clip(action.prompt, 160)}"`;
        }
        case 'runHeadless':
            return `${actionLabel(action)}: "${clip(action.prompt, 160)}"`;
        case 'http':
            return `${actionLabel(action)}: ${action.method} ${clip(action.url, 200)}`;
        default:
            return actionLabel(action);
    }
}

/**
 * Returns the text of an automation for the approval of a request from an SSH host: the trigger, the repositories, the
 * label rules, and all actions, also the actions in "If" actions. A label rule has priority over the repositories. The user must see what the host wants to save.
 */
export function automationDetails(automation: Automation): string {
    const trigger = TRIGGER_TYPES.find(item => item.type === automation.trigger.type)?.label ?? automation.trigger.type;
    const repos = automation.binding.repos?.length ? automation.binding.repos.join(', ') : 'all repositories';
    const rules = (automation.binding.labelRepos ?? []).map(rule => `Label "${clip(rule.label, 80)}": ${rule.repo}`);
    const labels = rules.length > 0 ? ` ${rules.join('; ')}.` : '';
    const actions = flattenActions(automation.actions).map(actionDetail);
    return `When: ${trigger}. Repositories: ${repos}.${labels} Actions: ${actions.join('; ') || 'none'}.`;
}

/** Saves an automation. The store checks it and gives an error with the reason for a wrong value. */
async function save(call: OpCall, value: unknown, previousId?: string): Promise<Automation> {
    try {
        return await call.service.automations.save(value, previousId);
    } catch (error) {
        throw new CliError('badRequest', error instanceof Error ? error.message : String(error));
    }
}

export const AUTOMATION_OPS: Record<string, OpHandler> = {
    async 'automation.get'(call) {
        const automation = shown(call, await automationOf(call));
        return { message: JSON.stringify(automation, null, 2), automation };
    },

    async 'automation.save'(call) {
        const value = call.input.automation;
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CliError('badRequest', 'The automation must be a JSON object.');
        const given = value as Record<string, unknown>;
        const previousId = call.text('previousId');
        const existing = (await call.service.automations.list()).automations;
        const replaces = existing.find(item => item.id === given.id || (previousId && item.id === previousId));
        const raw = withBindingRepos(call, given, await call.repos(), replaces);
        const name = typeof raw.name === 'string' ? raw.name : String(raw.id ?? '');
        const { value: withSecrets, restored } = withSavedSecrets(raw, replaces);
        checkRestoredSecrets(call, raw, replaces, restored);
        const status = typeof raw.status === 'string' ? ` with the status "${raw.status}"` : '';
        const kept = restored.length > 0 ? `. It keeps the saved values of the secrets ${restored.map(item => `"${item}"`).join(', ')}` : '';
        let details = '';
        if (call.requestHost) {
            try {
                details = `. ${automationDetails(normalizeAutomation(withSecrets))}`;
            } catch (error) {
                throw new CliError('badRequest', error instanceof Error ? error.message : String(error));
            }
        }
        await call.approve(`${replaces ? 'Change' : 'Create'} the automation "${name}"${status}${kept}${details}`);
        const saved = await save(call, withSecrets, previousId);
        return {
            message: `${replaces ? 'Changed' : 'Created'} the automation "${saved.name}" (${saved.id}). Its status is "${saved.status}".`,
            automation: shown(call, saved)
        };
    },

    async 'automation.create'(call) {
        const description = call.text('description')?.trim() ?? '';
        const repos = await call.repos();
        const wanted = (call.input.repo as string[] | undefined)?.map(item => {
            const repo = findUniqueRepo(repos, item);
            if (!repo) throw new CliError('notFound', `No project of ShipWarden has the repository "${item}".`);
            return repo;
        });
        const here = (await call.here())?.repo;
        const requested = call.text('status') as AutomationStatus | undefined;
        // The drafter runs an agent on the Mac with the description in its prompt. A request from an SSH host must not
        // start it without the user, also for a draft.
        if (call.requestHost) {
            await call.approve(`Run an agent on this Mac to write an automation from this description: ${clip(description, 400)}`, undefined, true);
        }
        let drafted: Awaited<ReturnType<typeof draftAutomation>>;
        try {
            drafted = await draftAutomation(
                call.service.automationDrafter,
                { description, ...(wanted ? { repos: wanted } : {}), ...(here ? { currentRepo: here } : {}) },
                call.signal
            );
        } catch (error) {
            if (error instanceof DraftFailedError) throw new CliError('failed', error.message);
            throw error;
        }
        const { agent, problems } = drafted;
        const status: AutomationStatus = problems.length > 0 ? 'off' : (requested ?? 'dry-run');
        const automation: Automation = { ...drafted.automation, status };
        const notes = [
            ...problems.map(problem => `Problem: ${problem}`),
            ...(problems.length > 0 && requested && requested !== 'off' ? ['The automation is "off" until you fix the problems in the Automations view.'] : []),
            ...(status === 'dry-run' ? ['It records what it would do, and does nothing. Turn it on with automation.status when the result is correct.'] : [])
        ];
        if (call.flag('draft') === true) {
            return {
                message: [
                    `${agent} wrote this automation. ShipWarden did not save it.`,
                    '',
                    automationText(automation),
                    ...notes,
                    '',
                    JSON.stringify(automation, null, 2)
                ].join('\n'),
                automation,
                problems,
                saved: false
            };
        }
        await call.approve(`Create the automation "${automation.name}" (${status}). ${automationDetails(automation)}`);
        const saved = await save(call, automation);
        return {
            message: [`Created the automation. ${agent} wrote it.`, '', automationText(saved), ...notes].join('\n'),
            automation: shown(call, saved),
            problems,
            saved: true
        };
    },

    async 'automation.status'(call) {
        const automation = await automationOf(call);
        const status = call.text('status') as AutomationStatus;
        if (automation.status === status) return { message: `The status of "${automation.name}" is "${status}" already.`, automation: shown(call, automation) };
        await call.approve(`Set the status of the automation "${automation.name}" to "${status}"`);
        const saved = await save(call, { ...automation, status });
        return { message: `Set the status of "${saved.name}" to "${saved.status}".`, automation: shown(call, saved) };
    },

    async 'automation.station'(call) {
        const automation = await automationOf(call);
        const choice = call.text('station') as StationChoice | 'auto';
        const moved = withStation(automation, choice);
        const label = (value: Automation) => STATIONS.find(item => item.id === stationOf(value))?.label ?? 'no station';
        if (!moved) return { message: `"${automation.name}" is on ${label(automation)} already.`, automation: shown(call, automation) };
        await call.approve(`Move the automation "${automation.name}" from ${label(automation)} to ${label(moved)} on the factory map`);
        const saved = await save(call, moved);
        return { message: `"${saved.name}" is on ${label(saved)} now.`, automation: shown(call, saved) };
    },

    async 'automation.remove'(call) {
        const automation = await automationOf(call);
        await call.approve(`Delete the automation "${automation.name}"`);
        await call.service.automations.remove(automation.id);
        return { message: `Deleted the automation "${automation.name}". Its file is in the Trash.`, removed: automation.id };
    }
};
