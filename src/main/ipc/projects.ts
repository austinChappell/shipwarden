import { ipcMain } from 'electron';
import { IpcChannels } from '@shared/api';
import { withoutRepos } from '@shared/factories';
import { cleanProjectName, type HostCloneTarget, type KnownRemote, type ProjectsState, type PullRepoResult, type PullRepoTarget } from '@shared/projects';
import { checkRepoRef } from '@shared/review-checkout';
import { isWorkspacePathKey } from '@shared/workspace-path';
import type { Services } from '../services';
import { mainWorktreeRoot } from '../project-store';
import { cloneForProject, expandHome, projectCloneDeps } from '../repo-clone';
import { showOpenDialog } from './dialogs';

/** Returns a valid pull target. Throws an error when the value is not a valid target. */
function checkPullTarget(value: unknown): PullRepoTarget {
    const target = (value ?? {}) as Record<string, unknown>;
    if (typeof target.projectId === 'string' && target.projectId) {
        return { projectId: target.projectId };
    }
    if (typeof target.newProjectName === 'string') {
        return { newProjectName: cleanProjectName(target.newProjectName) };
    }
    throw new Error('Choose a project or type a name for a new project.');
}

/** Returns the host target of a clone, or undefined for a clone on this Mac. Throws an error when the value is not valid. */
function checkHostTarget(value: unknown): HostCloneTarget | undefined {
    if (value === undefined || value === null) return undefined;
    const target = value as Record<string, unknown>;
    if (typeof target.host !== 'string' || !target.host || typeof target.folder !== 'string' || !target.folder.trim()) {
        throw new Error('Select a host and type a folder on the host.');
    }
    return { host: target.host, folder: target.folder.trim() };
}

/** Registers the IPC handlers of the projects and their repositories. */
export function registerProjectIpc({
    hosts,
    projects,
    projectWorktrees,
    reviewProviders,
    plans,
    settings,
    window,
    automations
}: Pick<Services, 'hosts' | 'projects' | 'projectWorktrees' | 'reviewProviders' | 'plans' | 'settings' | 'window' | 'automations'>): void {
    const cloneDeps = projectCloneDeps({ hosts, projectWorktrees, reviewProviders, settings });
    ipcMain.handle(IpcChannels.projectsGet, () => projects.get());
    ipcMain.handle(IpcChannels.projectsCreate, (_event, name: string) => projects.create(String(name)));
    ipcMain.handle(IpcChannels.projectsRename, (_event, id: string, name: string) => projects.rename(id, String(name)));
    /** Removes the repositories that are in no project now from the factories. A factory stays without repositories. */
    const dropFromFactories = async (before: string[], state: ProjectsState) => {
        const still = new Set(state.projects.flatMap(project => project.repos));
        const removed = before.filter(repo => !still.has(repo));
        if (removed.length === 0) return;
        const { factories } = await automations.list();
        const next = withoutRepos(factories, removed);
        if (next) await automations.saveFactories(next).catch(error => console.warn(`[factories] ${error instanceof Error ? error.message : String(error)}`));
    };
    ipcMain.handle(IpcChannels.projectsDelete, async (_event, id: string) => {
        const before = (await projects.get()).projects.find(project => project.id === id)?.repos ?? [];
        const state = await projects.delete(id);
        // The plans of the project have no place to show anymore.
        await plans.removeProject(id);
        await dropFromFactories(before, state);
        return state;
    });
    ipcMain.handle(IpcChannels.projectsSetActive, (_event, id: string) => projects.setActive(id));
    ipcMain.handle(IpcChannels.projectsRemoveRepo, async (_event, id: string, repo: string) => {
        const state = await projects.removeRepo(id, repo);
        await dropFromFactories([repo], state);
        return state;
    });
    ipcMain.handle(IpcChannels.projectsMove, (_event, id: string, toIndex: number) => projects.move(id, Number(toIndex)));
    ipcMain.handle(IpcChannels.projectsMoveRepo, (_event, id: string, repo: string, toIndex: number) => projects.moveRepo(id, repo, Number(toIndex)));
    ipcMain.handle(IpcChannels.projectsChooseRepo, async (_event, id: string) => {
        const { codeFolder } = await settings.get();
        const result = await showOpenDialog(window.get(), {
            title: 'Add a Repository or a Folder',
            buttonLabel: 'Add',
            properties: ['openDirectory'],
            ...(codeFolder ? { defaultPath: expandHome(codeFolder) } : {})
        });
        if (result.canceled || result.filePaths.length === 0) {
            return projects.get();
        }
        return projects.addRepo(id, result.filePaths[0]);
    });
    ipcMain.handle(IpcChannels.projectsAddRepo, (_event, id: string, folder: string, knownValue?: unknown) => {
        const text = String(folder ?? '').trim();
        if (!isWorkspacePathKey(text)) {
            throw new Error(`The folder "${text}" is not an absolute path. Use a path that starts with "/", or a sw-ssh://<host id>/<path> URI.`);
        }
        return projects.addRepo(String(id), text, checkKnownRemote(knownValue));
    });
    ipcMain.handle(IpcChannels.projectsFindRepo, async (_event, repo: unknown) => (await projectWorktrees.localClone(checkRepoRef(repo))) ?? null);
    ipcMain.handle(IpcChannels.projectsPullRepo, async (_event, value: unknown, targetValue: unknown, hostValue: unknown): Promise<PullRepoResult | null> => {
        const repo = checkRepoRef(value);
        const target = checkPullTarget(targetValue);
        const host = checkHostTarget(hostValue);
        const before = await projects.get();
        if ('projectId' in target && !before.projects.some(project => project.id === target.projectId)) {
            throw new Error('The project does not exist. It was possibly deleted.');
        }

        // On this Mac, a clone in another project is sufficient. ShipWarden clones only when no project has the repository.
        // With a host, git clone runs on the host.
        const root = await cloneForProject(cloneDeps, repo, host);

        // The new project comes only after the clone. A failed clone must not leave an empty project.
        const projectId = 'projectId' in target ? target.projectId : (await projects.create(target.newProjectName)).activeId;
        await projects.addRepo(projectId, root, host ? { repo } : undefined);
        return { state: await projects.setActive(projectId), repo: (await mainWorktreeRoot(root)) ?? root };
    });
}

/** Checks the known repository of an add. A missing value gives undefined: the add then reads the remote. */
function checkKnownRemote(value: unknown): KnownRemote | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'object' || Array.isArray(value)) throw new Error('The known repository must be an object.');
    const raw = value as Record<string, unknown>;
    return { repo: raw.repo === null ? null : checkRepoRef(raw.repo), ...(raw.replace === true ? { replace: true } : {}) };
}
