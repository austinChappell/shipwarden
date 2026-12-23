import { AUTOMATION_TEMPLATES, AutomationError, type Automation } from '@shared/automations';
import {
    BUILT_IN_BLUEPRINTS,
    blueprintText,
    exportBlueprint,
    factoryMap,
    findBlueprint,
    offTheLine,
    parseBlueprint,
    planBlueprint,
    prepareFactory,
    type Blueprint,
    type FactoryTarget,
    type StationState
} from '@shared/blueprints';
import { automationsOf, checkFactories, findFactory, isLoose, leaveFactory, removeFactory, requireRepos, withFactory, type Factory } from '@shared/factories';
import { CliError } from '../cli/cli-server';
import { findUniqueRepo, type OpCall, type OpHandler } from './ops-runner';
import { repoName } from './plan-ops';

const STATE_TEXT: Record<StationState, string> = {
    on: 'on',
    'dry-run': 'dry run',
    setup: 'needs setup',
    off: 'off',
    missing: 'GAP'
};

/** Runs a function of the shared modules and turns its `AutomationError` into a CLI error. */
function checked<T>(work: () => T): T {
    try {
        return work();
    } catch (error) {
        if (error instanceof AutomationError) throw new CliError('badRequest', error.message);
        throw error;
    }
}

/** The automations, the factories, and the repositories of the projects. */
async function stateOf(call: OpCall): Promise<{ automations: Automation[]; factories: Factory[]; repos: string[] }> {
    const list = await call.service.automations.list();
    if (list.factoryError) throw new CliError('failed', `${list.factoryError} Correct the file first.`);
    return { automations: list.automations, factories: list.factories, repos: await call.repos() };
}

function factoryNamed(factories: readonly Factory[], wanted: string): Factory {
    const found = findFactory(factories, wanted);
    if (!found) {
        throw new CliError(
            'notFound',
            `No factory has the ID or name "${wanted}". The factories are: ${factories.map(item => item.name).join(', ') || 'none. Use factory.create'}.`
        );
    }
    return found;
}

function reposNamed(known: readonly string[], wanted: readonly string[] | undefined): string[] {
    return (wanted ?? []).map(item => {
        const repo = findUniqueRepo(known, item);
        if (!repo) throw new CliError('notFound', `No project of ShipWarden has the repository "${item}". Use project.list to get the repositories.`);
        return repo;
    });
}

/** Finds the automations with these IDs or names. Throws for a name that no automation has. */
function automationsNamed(all: readonly Automation[], wanted: readonly string[] | undefined): Automation[] {
    return (wanted ?? []).map(item => {
        const found = all.find(automation => automation.id === item || automation.name.toLowerCase() === item.trim().toLowerCase());
        if (!found) throw new CliError('notFound', `No automation has the ID or name "${item}". Use automation.list to get the IDs.`);
        return found;
    });
}

/** The blueprint of the call: a built-in blueprint, or the JSON of a blueprint. */
function blueprintOf(call: OpCall): Blueprint {
    const name = call.text('blueprint');
    const json = call.input.json;
    if (name && json !== undefined) throw new CliError('badRequest', 'Give "blueprint" or "json", not both.');
    if (json !== undefined) return checked(() => parseBlueprint(json));
    if (!name) throw new CliError('badRequest', `Give a built-in blueprint or the JSON of a blueprint. The built-in blueprints are: ${builtInNames()}.`);
    const found = findBlueprint(name);
    if (!found) throw new CliError('notFound', `No built-in blueprint has the ID or name "${name}". The built-in blueprints are: ${builtInNames()}.`);
    return found;
}

function builtInNames(): string {
    return BUILT_IN_BLUEPRINTS.map(item => `${item.id} ("${item.name}")`).join(', ');
}

/** The names of the repositories for a list: the folder names, and the hosts of the repositories on SSH hosts. */
const repoNames = (repos: readonly string[]) => (repos.length > 0 ? repos.map(repoName).join(', ') : 'no repositories');

/** The full paths of the repositories for an approval. The same folder name can be on this Mac and on SSH hosts. */
const repoPaths = (repos: readonly string[]) => (repos.length > 0 ? repos.join(', ') : 'no repositories');

/** The lines of the map of one line of automations. */
function mapLines(automations: readonly Automation[], repos: readonly string[]): string[] {
    return factoryMap(automations, repos).map((view, index) => {
        const names = view.automations.map(item => `${item.name} [${item.status}]`).join(', ');
        const template = AUTOMATION_TEMPLATES.find(item => item.id === view.station.suggestion);
        const detail = view.state === 'missing' ? `${view.station.description} Template that fills it: "${template?.name}".` : names;
        return `  ${index + 1}. ${view.station.label} (${STATE_TEXT[view.state]}): ${detail}`;
    });
}

function mapData(automations: readonly Automation[], repos: readonly string[]) {
    return factoryMap(automations, repos).map(view => ({
        station: view.station.id,
        label: view.station.label,
        state: view.state,
        automations: view.automations.map(item => ({ id: item.id, name: item.name, status: item.status })),
        ...(view.state === 'missing' ? { suggestion: view.station.suggestion } : {})
    }));
}

/** Saves the automations one by one. A failure tells how many saved before it. */
async function saveAll(call: OpCall, automations: readonly Automation[]): Promise<Automation[]> {
    const saved: Automation[] = [];
    for (const automation of automations) {
        try {
            saved.push(await call.service.automations.save(automation, automation.id));
        } catch (error) {
            throw new CliError(
                'failed',
                `Saved ${saved.length} automations, then "${automation.name}" failed: ${error instanceof Error ? error.message : String(error)}`
            );
        }
    }
    return saved;
}

async function saveFactories(call: OpCall, factories: readonly Factory[]): Promise<void> {
    try {
        await call.service.automations.saveFactories(factories);
    } catch (error) {
        throw new CliError('badRequest', error instanceof Error ? error.message : String(error));
    }
}

export const FACTORY_OPS: Record<string, OpHandler> = {
    async 'factory.list'(call) {
        const { automations, factories } = await stateOf(call);
        const items = factories.map(factory => ({
            id: factory.id,
            name: factory.name,
            repos: factory.repos,
            automations: automationsOf(factory, automations).map(item => item.name)
        }));
        const lines = items.map(item => `${item.id}  ${item.name}  [${repoNames(item.repos)}]\n  Automations: ${item.automations.join(', ') || 'none'}`);
        return {
            message: lines.length > 0 ? lines.join('\n') : 'No factories. Use factory.create, or blueprint.apply with "factory".',
            factories: items
        };
    },

    async 'factory.get'(call) {
        const { automations, factories, repos } = await stateOf(call);
        const factory = factoryNamed(factories, call.text('factory') ?? '');
        const own = automationsOf(factory, automations);
        const lines = [
            `${factory.name}  (${factory.id})`,
            ...(factory.description ? [factory.description] : []),
            `Repositories: ${repoNames(factory.repos)}`,
            ...mapLines(own, repos)
        ];
        const others = offTheLine(own);
        if (others.length > 0) lines.push(`  Not on the line: ${others.map(item => `${item.name} [${item.status}]`).join(', ')}`);
        return {
            message: lines.join('\n'),
            factory,
            automations: own.map(item => ({ id: item.id, name: item.name, status: item.status })),
            stations: mapData(own, repos)
        };
    },

    async 'factory.create'(call) {
        const { automations, factories, repos } = await stateOf(call);
        const name = call.text('name') ?? '';
        const factory = checked(() =>
            prepareFactory({ name, description: call.text('description'), repos: reposNamed(repos, call.input.repo as string[] | undefined) }, factories)
        );
        const members = automationsNamed(automations, call.input.automation as string[] | undefined);
        await call.approve(
            `Create the factory "${factory.factory.name}" for ${repoPaths(factory.factory.repos)}${members.length > 0 ? ` with ${members.map(item => item.name).join(', ')}` : ''}`
        );
        await saveFactories(call, factory.factories ?? factories);
        await saveAll(
            call,
            members.map(item => withFactory(item, factory.factory.id, true)).filter((item): item is Automation => !!item)
        );
        return {
            message: `Created the factory "${factory.factory.name}" (${factory.factory.id}) for ${repoNames(factory.factory.repos)}. Use blueprint.apply --factory or factory.update --add-automation to fill its stations.`,
            factory: factory.factory
        };
    },

    async 'factory.update'(call) {
        const { automations, factories, repos } = await stateOf(call);
        const current = factoryNamed(factories, call.text('factory') ?? '');
        const add = reposNamed(repos, call.input.addRepo as string[] | undefined);
        // A repository to remove may be gone from the projects already, so the exact folder also counts.
        const remove = ((call.input.removeRepo as string[] | undefined) ?? []).map(item => {
            const repo = findUniqueRepo(current.repos, item, 'the factory');
            if (!repo)
                throw new CliError(
                    'notFound',
                    `The factory "${current.name}" does not have the repository "${item}". Its repositories are: ${repoNames(current.repos)}.`
                );
            return repo;
        });
        const next: Factory = {
            ...current,
            ...(call.text('name') ? { name: call.text('name') as string } : {}),
            ...(call.input.description !== undefined ? { description: call.text('description') } : {}),
            repos: [...current.repos.filter(repo => !remove.includes(repo)), ...add.filter(repo => !current.repos.includes(repo))]
        };
        const list = checked(() => {
            requireRepos(next);
            return checkFactories(factories.map(item => (item.id === current.id ? next : item)));
        });
        const joining = automationsNamed(automations, call.input.addAutomation as string[] | undefined);
        const leaving = automationsNamed(automations, call.input.removeAutomation as string[] | undefined);
        const changed = [...joining.map(item => withFactory(item, current.id, true)), ...leaving.map(item => leaveFactory(item, current.id))].filter(
            (item): item is Automation => !!item
        );
        const factoryChanged = JSON.stringify(next) !== JSON.stringify(current);
        if (!factoryChanged && changed.length === 0) return { message: `The factory "${current.name}" has these values already.`, factory: current };
        const parts = [
            add.length > 0 ? `add ${repoPaths(add)}` : '',
            remove.length > 0 ? `remove ${repoPaths(remove)}` : '',
            joining.length > 0 ? `add ${joining.map(item => `"${item.name}"`).join(', ')}` : '',
            leaving.length > 0 ? `remove ${leaving.map(item => `"${item.name}"`).join(', ')}` : '',
            next.name !== current.name ? `rename to "${next.name}"` : '',
            next.description !== current.description ? 'change the description' : ''
        ].filter(Boolean);
        await call.approve(`Change the factory "${current.name}": ${parts.join(', ')}`);
        if (factoryChanged) await saveFactories(call, list);
        const saved = await saveAll(call, changed);
        const off = saved.filter(
            item => item.status === 'off' && leaving.some(other => other.id === item.id) && automations.find(other => other.id === item.id)?.status !== 'off'
        );
        return {
            message: [
                `Changed the factory "${next.name}": ${parts.join(', ')}.`,
                off.length > 0 ? `These automations are in no factory now, so they are off: ${off.map(item => item.name).join(', ')}.` : ''
            ]
                .filter(Boolean)
                .join(' '),
            factory: next
        };
    },

    async 'factory.remove'(call) {
        const { automations, factories } = await stateOf(call);
        const factory = factoryNamed(factories, call.text('factory') ?? '');
        const result = removeFactory(factory, factories, automations);
        const turnedOff = result.automations.filter(item => item.status === 'off' && automations.find(other => other.id === item.id)?.status !== 'off');
        await call.approve(
            `Delete the factory "${factory.name}". ${turnedOff.length > 0 ? `These automations turn off: ${turnedOff.map(item => item.name).join(', ')}.` : 'Its automations stay.'}`
        );
        await saveFactories(call, result.factories);
        await saveAll(call, result.automations);
        return {
            message: `Deleted the factory "${factory.name}".${turnedOff.length > 0 ? ` These automations are in no factory now, so they are off: ${turnedOff.map(item => item.name).join(', ')}.` : ''}`,
            removed: factory.id
        };
    },

    async 'factory.map'(call) {
        const { automations, factories, repos } = await stateOf(call);
        const wanted = call.text('factory');
        const shown = wanted ? [factoryNamed(factories, wanted)] : factories;
        const lines: string[] = [];
        const data: unknown[] = [];
        for (const factory of shown) {
            const own = automationsOf(factory, automations);
            lines.push(`${factory.name} [${repoNames(factory.repos)}]`, ...mapLines(own, repos), '');
            data.push({ factory: factory.id, name: factory.name, repos: factory.repos, stations: mapData(own, repos) });
        }
        if (lines.length === 0) lines.push('No factories. Use blueprint.apply with "factory", or factory.create.');
        // The automations in no factory are not a line. They only get a list.
        const loose = wanted ? [] : automations.filter(item => isLoose(item, factories));
        if (loose.length > 0) lines.push('', `In no factory: ${loose.map(item => `${item.name} [${item.status}]`).join(', ')}`);
        return { message: lines.join('\n').trimEnd(), factories: data, ...(wanted ? {} : { looseAutomations: loose.map(item => item.id) }) };
    },

    async 'blueprint.list'() {
        const blueprints = BUILT_IN_BLUEPRINTS.map(item => ({
            id: item.id,
            name: item.name,
            description: item.description,
            automations: item.automations.map(automation => automation.name)
        }));
        const lines = blueprints.flatMap(item => [`${item.id}  ${item.name}`, `  ${item.description}`, `  Automations: ${item.automations.join(', ')}`, '']);
        return { message: lines.join('\n').trimEnd(), blueprints };
    },

    async 'blueprint.get'(call) {
        const blueprint = blueprintOf(call);
        return { message: blueprintText(blueprint).trimEnd(), blueprint };
    },

    async 'blueprint.apply'(call) {
        const blueprint = blueprintOf(call);
        const { automations, factories, repos: knownRepos } = await stateOf(call);
        const repos = reposNamed(knownRepos, call.input.repo as string[] | undefined);
        const factoryName = call.text('factory');
        const existing = factoryName ? findFactory(factories, factoryName) : undefined;
        const target: FactoryTarget | undefined = !factoryName
            ? undefined
            : existing
              ? { id: existing.id, addRepos: repos }
              : { name: factoryName, description: blueprint.description, repos };
        const prepared = target ? checked(() => prepareFactory(target, factories)) : undefined;
        const factory = prepared?.factory;
        const status = call.text('status') === 'off' ? 'off' : 'dry-run';
        const items = checked(() =>
            planBlueprint(blueprint, automations, knownRepos, {
                factory: factory?.id,
                repos: factory ? factory.repos : repos,
                careful: call.flag('careful') === true,
                only: call.input.only as string[] | undefined,
                status
            })
        );
        const created = items.filter(item => item.automation && !item.shared);
        const shared = items.filter(item => item.shared);
        const skipped = items.filter(item => item.skipped);
        if (created.length === 0 && shared.length === 0 && !prepared?.factories) {
            throw new CliError('badRequest', `Nothing to do for "${blueprint.name}". ${skipped.map(item => item.skipped).join(' ')}`);
        }
        const where = factory
            ? `${existing ? 'in the factory' : 'in the new factory'} "${factory.name}" (${repoPaths(factory.repos)})`
            : repos.length > 0
              ? `in ${repoPaths(repos)}`
              : 'in no factory';
        await call.approve(
            [
                `Apply the blueprint "${blueprint.name}" ${where}.`,
                created.length > 0 ? `Create (${status}): ${created.map(item => item.definition.name).join(', ')}.` : '',
                shared.length > 0 ? `Share: ${shared.map(item => item.definition.name).join(', ')}.` : '',
                skipped.length > 0 ? `Skip: ${skipped.map(item => item.definition.name).join(', ')}.` : ''
            ]
                .filter(Boolean)
                .join(' ')
        );
        if (prepared?.factories) await saveFactories(call, prepared.factories);
        const saved = await saveAll(
            call,
            [...created, ...shared].map(item => item.automation as Automation)
        );
        const lines = [`Applied "${blueprint.name}" ${where}.`];
        for (const item of items) {
            if (item.skipped) lines.push(`- ${item.definition.name}: skipped. ${item.skipped}`);
            else if (item.shared) lines.push(`- ${item.automation?.name} (${item.automation?.id}): shared. The factory uses the automation that exists.`);
            else
                lines.push(
                    `- ${item.automation?.name} (${item.automation?.id}) [${item.automation?.status}]${item.problems.length > 0 ? `: ${item.problems.join(' ')}` : ''}`
                );
        }
        if (created.some(item => item.automation?.status === 'dry-run')) {
            lines.push('', 'A dry run records what it would do, and does nothing. Use automation.status to turn an automation on.');
        }
        return {
            message: lines.join('\n'),
            ...(factory ? { factory: { id: factory.id, name: factory.name, repos: factory.repos } } : {}),
            created: created.map(item => ({ id: item.automation?.id, name: item.automation?.name, status: item.automation?.status })),
            shared: shared.map(item => item.automation?.id),
            skipped: skipped.map(item => item.definition.name),
            problems: Object.fromEntries(created.filter(item => item.problems.length > 0).map(item => [item.automation?.id, item.problems])),
            saved: saved.length
        };
    },

    async 'blueprint.export'(call) {
        const { automations, factories } = await stateOf(call);
        const factory = call.text('factory') ? factoryNamed(factories, call.text('factory') as string) : undefined;
        const wanted = call.input.automation as string[] | undefined;
        const chosen = wanted
            ? automationsNamed(automations, wanted)
            : factory
              ? automationsOf(factory, automations)
              : automations.filter(item => item.status !== 'off');
        if (chosen.length === 0) {
            throw new CliError(
                'badRequest',
                factory ? `The factory "${factory.name}" has no automations.` : 'No automation is "on" or "dry-run". Give the automations with "automation".'
            );
        }
        const name = call.text('name') ?? factory?.name;
        if (!name) throw new CliError('badRequest', 'Give a name for the blueprint, or a factory.');
        const text = checked(() => exportBlueprint({ name, description: call.text('description') ?? factory?.description }, chosen));
        return { message: text.trimEnd(), blueprint: JSON.parse(text) as unknown };
    }
};
