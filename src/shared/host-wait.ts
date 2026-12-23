import { HOST_CONNECTION_STATE_LABELS, type HostStatus } from './hosts';
import { isRemoteWorkspacePath, remoteHostOf } from './workspace-path';

/*
 * The waits for an SSH host that is not connected. The plan runner, the automation engines, and the task queue use these
 * functions, in the app and in the background helper.
 */

/** What occurs when the host is connected again: the next action of a plan step, an automation run, or a queued task. */
export type HostWaitAction = 'start' | 'prompt' | 'check' | 'rebase' | 'run' | 'task';

/** The parts of a host that the wait functions need. `HostStatus` has them. The background helper gives only these parts. */
export type HostLink = Pick<HostStatus, 'config' | 'connection'>;

/** Each text of a step that waits for its host contains this. The timer checks these steps again. */
const HOST_WAIT_START = 'Waiting for the host "';

/** The text of a step whose host is not in Settings › Hosts contains this. The timer also checks these steps again. */
const HOST_MISSING = '" is not in Settings › Hosts. Add the host again';

const HOST_WAIT_NEXT: Record<HostWaitAction, string> = {
    start: 'The step starts',
    prompt: 'The agent gets the prompt',
    check: 'ShipWarden checks the step',
    rebase: 'ShipWarden rebases the branch',
    run: 'The run starts',
    task: 'The task starts'
};

/** What the user can do instead of a new host. */
const HOST_WAIT_SKIP: Record<HostWaitAction, string> = {
    start: 'skip the step',
    prompt: 'skip the step',
    check: 'skip the step',
    rebase: 'skip the step',
    run: 'skip the run',
    task: 'remove the task from the queue'
};

/**
 * Returns why the runner cannot use a repository or worktree on an SSH host now, or undefined. A local path and a path
 * of a connected host give undefined. `hosts` is the host list of Settings › Hosts. `action` tells what occurs after the
 * connect: "start" starts the step, "prompt" sends the prompt to the agent, "check" checks the commits of the step,
 * "rebase" rebases its branch, "run" starts an automation run, and "task" starts a task of the queue.
 */
export function hostWait(path: string, hosts: readonly HostLink[], action: HostWaitAction): string | undefined {
    const id = remoteHostOf(path);
    if (!id) return undefined;
    const status = hosts.find(item => item.config.id === id);
    if (!status) return `The host "${id}${HOST_MISSING}, or ${HOST_WAIT_SKIP[action]}. ${HOST_WAIT_NEXT[action]} when the host is connected.`;
    if (status.connection === 'connected') return undefined;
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

/** True when the text of a step tells that the step waits for its host to send the prompt to the agent. */
export function isPromptHostWait(detail: string | undefined): boolean {
    return isHostWait(detail) && !!detail?.includes(HOST_WAIT_NEXT.prompt);
}

/** The time after a connect in which the session list of a host can still miss sessions. */
export const HOST_SETTLE_MS = 60_000;

/**
 * Remembers which items (a queue item or a run) waited for their host a moment ago. A host is "connected" before its
 * sessions are in the list. An agent that is not in the list at that time did not exit.
 */
export class HostSettle {
    private readonly waitedAt = new Map<string, number>();

    /** Records that the item waits for its host now. */
    waits(id: string, now: number): void {
        this.waitedAt.set(id, now);
    }

    /** Returns true for `HOST_SETTLE_MS` after the last wait of the item. */
    settling(id: string, now: number): boolean {
        const at = this.waitedAt.get(id);
        if (at === undefined) return false;
        if (now - at < HOST_SETTLE_MS) return true;
        this.waitedAt.delete(id);
        return false;
    }
}

/** How a process finds the state of the hosts. The page reads its cache, and the background helper reads its connections. */
export interface HostProbe {
    /** All hosts of Settings › Hosts. */
    hosts(): Promise<readonly HostLink[]>;
    /** Reads the worktrees of the repository from its host. It rejects when the host does not answer. */
    read(repo: string): Promise<unknown>;
}

/** The checks of the hosts before and after a call to a host. */
export interface HostWaits {
    /**
     * Returns why the path on an SSH host is not available now, or undefined. A local path gives undefined. When the host
     * list does not load, the caller tries the call, and the call gives the error of the host.
     */
    wait(path: string, action: HostWaitAction): Promise<string | undefined>;
    /**
     * After a call failed: returns the wait text when the host is not connected, or when it does not answer a read of
     * `repo`. The last known state can be "connected" while the link is down, until the ping finds the problem. Returns
     * undefined for a local path and for a host that answers: then the error is a real error.
     */
    down(path: string, repo: string, action: HostWaitAction): Promise<string | undefined>;
}

export function hostWaits(probe: HostProbe): HostWaits {
    const wait = async (path: string, action: HostWaitAction) => {
        if (!isRemoteWorkspacePath(path)) return undefined;
        const hosts = await probe.hosts().catch(() => undefined);
        return hosts ? hostWait(path, hosts, action) : undefined;
    };
    return {
        wait,
        down: async (path, repo, action) => {
            if (!isRemoteWorkspacePath(path)) return undefined;
            const text = await wait(path, action);
            if (text) return text;
            const answers = await probe.read(repo).then(
                () => true,
                () => false
            );
            return answers ? undefined : hostNoAnswer(path, await probe.hosts().catch(() => []), action);
        }
    };
}
