import { AutomationError, actsOnWorktrees, isAutomationId, uniqueId, type Automation } from './automations';
import { isWorkspacePathKey } from './workspace-path';

/**
 * Factories.
 *
 * A factory is a line of automations for one or more repositories, for example "Factory A" for the repository api.
 * - A repository is in one factory at most. One factory can have many repositories.
 * - An automation can be in many factories. Its binding has the IDs (`binding.factories`).
 * - A pull request or agent automation in a factory acts on the repositories of its factories.
 * - A pull request or agent automation in no factory acts on its own repositories (empty: all).
 *   `binding.includeFactoryRepos` selects if it also acts on the repositories in a factory (see `includesFactoryRepos`).
 * - A task, schedule, or usage automation keeps its own repository. A factory only shows it on its map.
 *
 * The factories are local to this Mac, because they contain repository folders. They are in one file:
 * ~/.shipwarden/automations/.factories.json. A blueprint is the portable form of a factory.
 *
 * The functions of this module use no Electron API and no browser API. The main process and the page both use them.
 */

/** The name of the factory file in the automations folder. The dot keeps it out of the list of automation files. */
export const FACTORIES_FILE = '.factories.json';

export const FACTORY_FORMAT_VERSION = 1;

const MAX_NAME_LENGTH = 80;
const MAX_DESCRIPTION_LENGTH = 1000;
const MAX_FACTORIES = 100;

export interface Factory {
    id: string;
    name: string;
    description?: string;
    /** The repository folders. Each repository is in one factory at most. */
    repos: string[];
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Check and normalize                                                                                                */
/* ------------------------------------------------------------------------------------------------------------------ */

function cleanName(value: unknown): string {
    const name = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    if (!name || name.length > MAX_NAME_LENGTH) throw new AutomationError(`A factory needs a name of 1 to ${MAX_NAME_LENGTH} characters.`);
    return name;
}

/** Checks one factory and returns it in a clean form. Throws an `AutomationError` for a wrong value. */
export function normalizeFactory(value: unknown): Factory {
    const raw = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    const name = cleanName(raw.name);
    if (!isAutomationId(raw.id)) throw new AutomationError(`The factory "${name}" needs an ID of lowercase letters, digits, and hyphens.`);
    const repos = Array.isArray(raw.repos)
        ? [...new Set(raw.repos.filter((repo): repo is string => typeof repo === 'string' && isWorkspacePathKey(repo)).map(repo => repo.replace(/\/+$/, '')))]
        : [];
    const description = typeof raw.description === 'string' ? raw.description.trim().slice(0, MAX_DESCRIPTION_LENGTH) : '';
    return { id: raw.id, name, ...(description ? { description } : {}), repos };
}

/**
 * Checks a full list of factories: valid values, unique IDs and names, and each repository in one factory at most.
 * Throws an `AutomationError` that tells what to change.
 */
export function checkFactories(value: unknown): Factory[] {
    if (!Array.isArray(value)) throw new AutomationError('The factories must be a list.');
    if (value.length > MAX_FACTORIES) throw new AutomationError(`ShipWarden keeps ${MAX_FACTORIES} factories or fewer.`);
    const factories = value.map(normalizeFactory);
    const ids = new Set<string>();
    const names = new Set<string>();
    const owners = new Map<string, string>();
    for (const factory of factories) {
        if (ids.has(factory.id)) throw new AutomationError(`Two factories have the ID "${factory.id}".`);
        if (names.has(factory.name.toLowerCase()))
            throw new AutomationError(`Two factories have the name "${factory.name}". Give each factory a different name.`);
        ids.add(factory.id);
        names.add(factory.name.toLowerCase());
        for (const repo of factory.repos) {
            const owner = owners.get(repo);
            if (owner) {
                throw new AutomationError(
                    `The repository ${repo} is in the factory "${owner}" already. A repository can be in one factory only. Remove it from "${owner}" first.`
                );
            }
            owners.set(repo, factory.name);
        }
    }
    return factories;
}

/**
 * Reads the content of the factory file. A wrong file gives no factories and an error for the user, so the
 * automations do not stop. The engines then treat each automation as an automation in no factory.
 */
export function parseFactoryFile(source: string | undefined): { factories: Factory[]; error?: string } {
    if (!source?.trim()) return { factories: [] };
    try {
        const raw = JSON.parse(source) as { version?: unknown; factories?: unknown };
        if (typeof raw.version === 'number' && raw.version > FACTORY_FORMAT_VERSION) {
            return { factories: [], error: `The factory file has format version ${raw.version}. Update ShipWarden.` };
        }
        return { factories: checkFactories(raw.factories ?? []) };
    } catch (error) {
        const reason = error instanceof SyntaxError ? `It is not valid JSON: ${error.message}` : error instanceof Error ? error.message : String(error);
        return { factories: [], error: `ShipWarden cannot read ${FACTORIES_FILE}. ${reason}` };
    }
}

/** The text of the factory file. */
export function factoryFileText(factories: readonly Factory[]): string {
    return `${JSON.stringify({ version: FACTORY_FORMAT_VERSION, factories }, null, 2)}\n`;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Look up                                                                                                            */
/* ------------------------------------------------------------------------------------------------------------------ */

/** Finds a factory by its ID or its name. The case of the name does not matter. */
export function findFactory(factories: readonly Factory[], wanted: string): Factory | undefined {
    const text = wanted.trim().toLowerCase();
    return factories.find(item => item.id === text) ?? factories.find(item => item.name.toLowerCase() === text);
}

/** The factory of a repository, or undefined. */
export function factoryOfRepo(factories: readonly Factory[], repo: string): Factory | undefined {
    return factories.find(factory => factory.repos.includes(repo));
}

/** The automations of a factory. */
export function automationsOf(factory: Pick<Factory, 'id'>, automations: readonly Automation[]): Automation[] {
    return automations.filter(automation => automation.binding.factories?.includes(factory.id));
}

/** True when the automation is in no factory that exists. */
export function isLoose(automation: Automation, factories: readonly Factory[]): boolean {
    return !automation.binding.factories?.some(id => factories.some(factory => factory.id === id));
}

/** A new ID for a factory with this name. */
export function newFactoryId(name: string, factories: readonly Factory[]): string {
    return uniqueId(
        name,
        factories.map(item => item.id)
    );
}

/**
 * True when an automation in no factory also acts on the repositories in a factory. The user sets it with
 * `binding.includeFactoryRepos`. The default is true for a button, because it runs only when the user clicks it. It
 * is also true for an automation with its own repositories, because the user selected them. The default is false for
 * an event automation on all repositories, so that it does not do the work of a factory a second time.
 */
export function includesFactoryRepos(automation: Pick<Automation, 'trigger' | 'binding'>): boolean {
    return automation.binding.includeFactoryRepos ?? (automation.trigger.type === 'manual' || !!automation.binding.repos?.length);
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Scope at run time                                                                                                  */
/* ------------------------------------------------------------------------------------------------------------------ */

/**
 * Returns the automations with the repositories that they really act on. The engines use this list for the matching.
 * Never save an automation of this list: its binding is not the binding of the file.
 *
 * - A pull request or agent automation in a factory acts on the repositories of its factories. When these factories
 *   have no repository, the automation acts nowhere, and the copy is "off".
 * - A pull request or agent automation in no factory acts on its own repositories (empty: all). When
 *   `includesFactoryRepos` is false, it skips the repositories in a factory. When all its own repositories are in a
 *   factory, the copy is "off".
 * - The other automations do not change.
 */
export function scopedAutomations(automations: readonly Automation[], factories: readonly Factory[]): Automation[] {
    const inFactories = factories.flatMap(factory => factory.repos);
    return automations.map(automation => {
        if (!actsOnWorktrees(automation.trigger)) return automation;
        const own = factories.filter(factory => automation.binding.factories?.includes(factory.id));
        if (own.length > 0) {
            const repos = [...new Set(own.flatMap(factory => factory.repos))];
            const binding = { ...automation.binding, repos, skipRepos: undefined };
            return repos.length > 0 ? { ...automation, binding } : { ...automation, status: 'off', binding };
        }
        if (inFactories.length === 0 || includesFactoryRepos(automation)) return automation;
        const repos = automation.binding.repos?.filter(repo => !inFactories.includes(repo));
        if (repos && repos.length === 0) return { ...automation, status: 'off' };
        return { ...automation, binding: { ...automation.binding, ...(repos ? { repos } : {}), skipRepos: inFactories } };
    });
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Changes                                                                                                            */
/* ------------------------------------------------------------------------------------------------------------------ */

/**
 * Throws an `AutomationError` when a factory that the user creates or changes has no repository. A factory in the file
 * can have no repository: it loses one when the repository leaves ShipWarden (see `withoutRepos`).
 */
export function requireRepos(factory: Pick<Factory, 'name' | 'repos'>): void {
    if (factory.repos.length === 0) throw new AutomationError(`Select one repository or more for the factory "${factory.name}".`);
}

/**
 * Removes repositories that left ShipWarden from the factories. A factory stays, also without repositories. Then its
 * pull request and agent automations act on no repository. Returns undefined when nothing changes.
 */
export function withoutRepos(factories: readonly Factory[], removed: readonly string[]): Factory[] | undefined {
    if (!factories.some(factory => factory.repos.some(repo => removed.includes(repo)))) return undefined;
    return factories.map(factory => ({ ...factory, repos: factory.repos.filter(repo => !removed.includes(repo)) }));
}

/** Returns the automation with or without the factory. Undefined when nothing changes. */
export function withFactory(automation: Automation, factoryId: string, member: boolean): Automation | undefined {
    const current = automation.binding.factories ?? [];
    if (current.includes(factoryId) === member) return undefined;
    const next = member ? [...current, factoryId] : current.filter(id => id !== factoryId);
    const { factories: _old, ...rest } = automation.binding;
    return { ...automation, binding: { ...rest, ...(next.length > 0 ? { factories: next } : {}) } };
}

/**
 * Removes an automation from one factory. A pull request or agent automation that is then in no factory turns "off".
 * Else it would act on all repositories without a factory. Returns undefined when the automation is not in the factory.
 */
export function leaveFactory(automation: Automation, factoryId: string): Automation | undefined {
    const out = withFactory(automation, factoryId, false);
    if (!out) return undefined;
    return !out.binding.factories?.length && actsOnWorktrees(out.trigger) ? { ...out, status: 'off' } : out;
}

/**
 * What a delete of a factory changes: the list without the factory, and the automations without its ID. A pull request
 * or agent automation that was only in this factory turns "off". Else it would act on all repositories without a factory.
 */
export function removeFactory(
    factory: Factory,
    factories: readonly Factory[],
    automations: readonly Automation[]
): { factories: Factory[]; automations: Automation[] } {
    const changed = automationsOf(factory, automations).map(automation => {
        const next = withFactory(automation, factory.id, false) ?? automation;
        return next.binding.factories?.length || !actsOnWorktrees(next.trigger) ? next : { ...next, status: 'off' as const };
    });
    return { factories: factories.filter(item => item.id !== factory.id), automations: changed };
}
