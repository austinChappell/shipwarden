import { randomUUID } from 'crypto';
import { basename } from 'path';
import type { RepoScript } from '@shared/settings';
import { CliError } from '../cli/cli-server';
import { findUniqueRepo, type OpCall, type OpHandler } from './ops-runner';

/** The repository of the "repo" value, else the current repository. */
async function repoOf(call: OpCall): Promise<string> {
    const wanted = call.text('repo');
    const repo = wanted ? findUniqueRepo(await call.repos(), wanted) : (await call.here())?.repo;
    if (repo) return repo;
    throw wanted
        ? new CliError('notFound', `No project of ShipWarden has the repository "${wanted}". Use project.list to get the repositories.`)
        : new CliError('badRequest', 'The current folder is not in a worktree of ShipWarden. Give the repository.');
}

/** Finds a script by its ID, else by its name without case. */
function findScript(scripts: readonly RepoScript[], wanted: string): RepoScript {
    const text = wanted.trim().toLowerCase();
    const byId = scripts.find(script => script.id === wanted.trim());
    const found = byId ? [byId] : scripts.filter(script => script.name.toLowerCase() === text);
    if (found.length === 1) return found[0];
    if (found.length > 1) {
        throw new CliError('badRequest', `${found.length} scripts have the name "${wanted}". Give the ID: ${found.map(script => script.id).join(', ')}.`);
    }
    const names = scripts.map(script => `"${script.name}"`).join(', ');
    throw new CliError('notFound', `No script has the ID or the name "${wanted}". ${names ? `The scripts are: ${names}.` : 'The repository has no scripts.'}`);
}

/** The values of a script. A script that shows a notification has no `notify` value, as in the script dialog. */
function scriptOf(id: string, name: string, command: string, notify: boolean): RepoScript {
    return { id, name: name.trim(), command: command.replace(/\s+$/, ''), ...(notify ? {} : { notify: false }) };
}

/** The text of the approval. It has the full command, because the script runs in the shell of the user. */
function summaryOf(script: RepoScript): string {
    return `${script.command}${script.notify === false ? ' (no notification)' : ''}`;
}

export const SCRIPT_OPS: Record<string, OpHandler> = {
    async 'script.list'(call) {
        const repo = await repoOf(call);
        const scripts = (await call.service.scripts(repo)).map(script => ({ ...script, notify: script.notify !== false }));
        const message = scripts.length
            ? scripts
                  .map(script => `${script.name}  (${script.id})${script.notify ? '' : '  [no notification]'}\n    ${script.command.replace(/\n/g, '\n    ')}`)
                  .join('\n')
            : `No scripts for ${basename(repo)}.`;
        return { message, repo, scripts };
    },

    async 'script.add'(call) {
        const repo = await repoOf(call);
        const name = call.text('name');
        const command = call.text('command');
        if (!name || !command) throw new CliError('badRequest', 'A script needs a name and a command.');
        const script = scriptOf(randomUUID(), name, command, call.flag('notify') !== false);
        await call.approve(`Add the script "${script.name}" to ${basename(repo)}: ${summaryOf(script)}`, repo);
        return { ...(await call.page({ action: 'script.save', repoPath: repo, script })), script };
    },

    async 'script.update'(call) {
        const repo = await repoOf(call);
        const old = findScript(await call.service.scripts(repo), call.text('script') ?? '');
        if (call.input.name === undefined && call.input.command === undefined && call.flag('notify') === undefined) {
            throw new CliError('badRequest', 'Give a value to change: name, command, or notify.');
        }
        if ((call.input.name !== undefined && !call.text('name')) || (call.input.command !== undefined && !call.text('command'))) {
            throw new CliError('badRequest', 'A script needs a name and a command.');
        }
        const script = scriptOf(old.id, call.text('name') ?? old.name, call.text('command') ?? old.command, call.flag('notify') ?? old.notify !== false);
        await call.approve(`Change the script "${old.name}" of ${basename(repo)} to "${script.name}": ${summaryOf(script)}`, repo);
        return { ...(await call.page({ action: 'script.save', repoPath: repo, script })), script };
    }
};
