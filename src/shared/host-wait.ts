import { HOST_CONNECTION_STATE_LABELS, type HostStatus } from './hosts';
import { isRemoteWorkspacePath, remoteHostOf } from './workspace-path';
import type { Worktree } from './worktrees';

/*
 * The waits for an SSH host that is not connected. The plan runner, the automation engines, and the task queue use these
 * functions, in the app and in the background helper.
 */

/** What occurs when the host is connected again: the next action of a plan step, an automation run, or a task of the queue. */
export type HostWaitAction = 'start' | 'prompt' | 'check' | 'rebase' | 'run' | 'task' | 'agent';

/** The parts of a host that the wait functions need. `HostStatus` has them. The background helper gives only these parts. */
export type HostLink = Pick<HostStatus, 'config' | 'connection'> & {
    /**
     * True when the background helper cannot connect to the host, because the app is open and has the connections. The
     * helper does the work only while no window is open, so the app then has no window.
     */
    appWithoutWindow?: boolean;
    /**
     * True when the app is closed and the user does not permit the SSH connections of the background helper
     * (`RemoteSettings.connectHosts`). The host then stays offline until the user opens the app.
     */
    notPermitted?: boolean;
};

/** Each text of a step that waits for its host contains this. The timer checks these steps again. */
const HOST_WAIT_START = 'Waiting for the host "';

/** The text of a step whose host is not in Settings › Hosts contains this. The timer also checks these steps again. */
const HOST_MISSING = '" is not in Settings › Hosts. Add the host again';

/** The reason of a wait while the app is open without a window. See `HostLink.appWithoutWindow`. */
const APP_WITHOUT_WINDOW = 'ShipWarden is open without a window.';

/** The reason of a wait while the background helper has no permission. See `HostLink.notPermitted`. */
const NOT_PERMITTED = 'ShipWarden is closed, and the background helper has no permission to connect to SSH hosts.';

const HOST_WAIT_NEXT: Record<HostWaitAction, string> = {
    start: 'The step starts',
    prompt: 'The agent gets the prompt',
    check: 'ShipWarden checks the step',
    rebase: 'ShipWarden rebases the branch',
    run: 'The run starts',
    task: 'The task starts',
    agent: 'ShipWarden checks the agent'
};

/** What the user can do instead of a new host. */
const HOST_WAIT_SKIP: Record<HostWaitAction, string> = {
    start: 'skip the step',
    prompt: 'skip the step',
    check: 'skip the step',
    rebase: 'skip the step',
    run: 'skip the run',
    task: 'remove the task from the queue',
    agent: 'remove the task from the queue'
};

/**
 * Returns why the runner cannot use a repository or worktree on an SSH host now, or undefined. A local path and a path
 * of a connected host give undefined. `hosts` is the host list of Settings › Hosts. `action` tells what occurs after the
 * connect: "start" starts the step, "prompt" sends the prompt to the agent, "check" checks the commits of the step,
 * "rebase" rebases its branch, "run" starts an automation run, "task" starts a task of the queue, and "agent" checks the
 * agent of a running task.
 */
export function hostWait(path: string, hosts: readonly HostLink[], action: HostWaitAction): string | undefined {
    const id = remoteHostOf(path);
    if (!id) return undefined;
    const status = hosts.find(item => item.config.id === id);
    if (!status) return `The host "${id}${HOST_MISSING}, or ${HOST_WAIT_SKIP[action]}. ${HOST_WAIT_NEXT[action]} when the host is connected.`;
    if (status.connection === 'connected') return undefined;
    if (status.appWithoutWindow) {
        return `${HOST_WAIT_START}${status.config.displayName}" to connect. ${APP_WITHOUT_WINDOW} Open its window or quit it. ${HOST_WAIT_NEXT[action]} when the host is connected.`;
    }
    if (status.notPermitted) {
        return `${HOST_WAIT_START}${status.config.displayName}" to connect. ${NOT_PERMITTED} Open ShipWarden, or turn on "Connect to SSH hosts when ShipWarden is closed" in Settings › Mobile. ${HOST_WAIT_NEXT[action]} when the host is connected.`;
    }
    return `${HOST_WAIT_START}${status.config.displayName}" to connect (${HOST_CONNECTION_STATE_LABELS[status.connection].toLowerCase()}). ${HOST_WAIT_NEXT[action]} when the host is connected.`;
}

/**
 * Returns the text of a step whose host did not answer, but whose last known state is "connected". This occurs when
 * the link is down and the ping did not find the problem yet, for example after the Mac wakes from sleep.
 */
export function hostNoAnswer(path: string, hosts: readonly HostLink[], action: HostWaitAction): string {
    const id = remoteHostOf(path) ?? path;
    const name = hosts.find(item => item.config.id === id)?.config.displayName ?? id;
    return `${HOST_WAIT_START}${name}" to answer. ${HOST_WAIT_NEXT[action]} when the host answers.`;
}

/**
 * True when the text of a step tells that the step or its restack waits for its host. A host that is not in Settings ›
 * Hosts counts too: the step continues when the user adds the host again.
 */
export function isHostWait(detail: string | undefined): boolean {
    return !!detail && (detail.includes(HOST_WAIT_START) || detail.includes(HOST_MISSING));
}

/**
 * True when the text tells that the background helper cannot use the host until the user opens ShipWarden, quits it, or
 * changes a setting. This wait can take days, so it has no time limit.
 */
export function isHostWaitForUser(detail: string): boolean {
    return detail.startsWith(HOST_WAIT_START) && (detail.includes(APP_WITHOUT_WINDOW) || detail.includes(NOT_PERMITTED));
}

/** True when the text of a step tells that the step waits for its host to send the prompt to the agent. */
export function isPromptHostWait(detail: string | undefined): boolean {
    return isHostWait(detail) && !!detail?.includes(HOST_WAIT_NEXT.prompt);
}

/**
 * Checks the branch of the first start of a run or a task on an SSH host. The caller then saves the branch, and the next
 * try after a drop of the link uses the worktree on it. So the branch must not have a worktree before the first start:
 * that worktree is not from this start, and its agent must not get the prompt. A local path passes at once.
 * @throws An error when the branch has a worktree, or when `list` fails.
 */
export async function checkNewBranch(
    repoPath: string,
    branch: string,
    list: (repoPath: string) => Promise<readonly Pick<Worktree, 'path' | 'branch'>[]>
): Promise<void> {
    if (!isRemoteWorkspacePath(repoPath)) return;
    const existing = (await list(repoPath)).find(item => item.branch === branch);
    if (existing) {
        throw new Error(
            `The branch "${branch}" already has a worktree: ${existing.path}. ShipWarden did not start an agent in it. Remove the worktree, or use a different branch.`
        );
    }
}

/** The time after a connect in which the session list of a host can still miss sessions. */
export const HOST_SETTLE_MS = 60_000;

/**
 * A running task of the queue keeps its place for this time while its host is not connected. A short problem of the link,
 * or a restart of the app, must not start more agents than the limit. After it, the other tasks can use the place.
 */
export const HOST_PLACE_MS = 5 * 60_000;

/**
 * Remembers which items (a queue item or a run) waited for their host a moment ago. A host is "connected" before its
 * sessions are in the list. An agent that is not in the list at that time did not exit.
 */
export class HostSettle {
    private readonly waitedAt = new Map<string, number>();
    /** The start of the wait of each item. */
    private readonly since = new Map<string, number>();

    /** Records that the item waits for its host now. Each round of the caller records it again. */
    waits(id: string, now: number): void {
        const last = this.waitedAt.get(id);
        if (last === undefined || now - last >= HOST_SETTLE_MS) this.since.set(id, now);
        this.waitedAt.set(id, now);
    }

    /** Returns the items of `waiting` that wait for their host for `HOST_PLACE_MS` or longer. They do not use a place of the queue. */
    releases(waiting: Iterable<string>, now: number): Set<string> {
        return new Set([...waiting].filter(id => now - (this.since.get(id) ?? now) >= HOST_PLACE_MS));
    }

    /** Returns true for `HOST_SETTLE_MS` after the last wait of the item. */
    settling(id: string, now: number): boolean {
        const at = this.waitedAt.get(id);
        if (at === undefined) return false;
        if (now - at < HOST_SETTLE_MS) return true;
        this.waitedAt.delete(id);
        this.since.delete(id);
        return false;
    }
}

/** How a process finds the state of the hosts. The page reads its cache, and the background helper reads its connections. */
export interface HostProbe {
    /** All hosts of Settings › Hosts. */
    hosts(): Promise<readonly HostLink[]>;
    /**
     * Sends a ping to the host with this ID. Returns false when the host does not answer. The ping does not use a
     * repository, so an error of git on the host does not change the result.
     */
    answers(hostId: string): Promise<boolean>;
}

/** The checks of the hosts before and after a call to a host. */
export interface HostWaits {
    /**
     * Returns why the path on an SSH host is not available now, or undefined. A local path gives undefined. When the host
     * list does not load, the caller tries the call, and the call gives the error of the host.
     */
    wait(path: string, action: HostWaitAction): Promise<string | undefined>;
    /**
     * After a call failed: returns the wait text when the host is not connected, or when it does not answer a
     * ping. The last known state can be "connected" while the link is down, until a ping finds the problem. Returns
     * undefined for a local path and for a host that answers: then the error is a real error, for example a repository
     * folder that does not exist.
     */
    down(path: string, action: HostWaitAction): Promise<string | undefined>;
}

export function hostWaits(probe: HostProbe): HostWaits {
    const wait = async (path: string, action: HostWaitAction) => {
        if (!isRemoteWorkspacePath(path)) return undefined;
        const hosts = await probe.hosts().catch(() => undefined);
        return hosts ? hostWait(path, hosts, action) : undefined;
    };
    return {
        wait,
        down: async (path, action) => {
            const id = remoteHostOf(path);
            if (!id) return undefined;
            const text = await wait(path, action);
            if (text) return text;
            const answers = await probe.answers(id).catch(() => false);
            return answers ? undefined : hostNoAnswer(path, await probe.hosts().catch(() => []), action);
        }
    };
}
