import { AsyncLocalStorage } from 'async_hooks';

/**
 * Git must never wait for a password on a terminal that does not exist. Git must never open an editor that nobody sees.
 * "true" as the editor keeps the message, for example of a commit in "git rebase --continue".
 */
export const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' };

/**
 * The SSH agent socket for the git commands of the current request. The runtime on an SSH host sets it for an app with
 * agent forwarding, so `git clone`, `git push` and `git fetch` over SSH can use the keys of the Mac. On the Mac it is not
 * set, and git gets the environment of the app.
 */
export const gitAgentSocket = new AsyncLocalStorage<string | undefined>();

/** The environment of a git command: `GIT_ENV`, with the agent socket of the current request when it has one. */
export function gitEnv(): NodeJS.ProcessEnv {
    const socket = gitAgentSocket.getStore();
    return socket ? { ...GIT_ENV, SSH_AUTH_SOCK: socket } : GIT_ENV;
}
