import { LOCAL_HOST } from '@shared/workspace-path';

/**
 * The output of git when it cannot log in to the remote: SSH keys, HTTPS credentials, or a prompt that git cannot show.
 * Git on a host runs without a terminal (`GIT_TERMINAL_PROMPT=0`).
 */
const LOGIN_FAILURES: readonly RegExp[] = [
    /Permission denied \(publickey/i,
    /Could not read from remote repository/i,
    /could not read (Username|Password) for/i,
    /terminal prompts disabled/i,
    /Authentication failed for/i,
    /Invalid username or (password|token)/i,
    /Host key verification failed/i,
    /Repository not found/i
];

/** True when the git error tells that git cannot log in to the remote. */
export function isGitLoginFailure(message: string): boolean {
    return LOGIN_FAILURES.some(pattern => pattern.test(message));
}

/**
 * Returns the message of a failed git network command (push, pull, fetch, rebase) on a host. When git on an SSH host
 * cannot log in to the remote, the message also tells the fix. Other errors and the errors of this Mac do not change.
 */
export function hostGitErrorMessage(hostId: string, message: string): string {
    if (hostId === LOCAL_HOST || !isGitLoginFailure(message)) return message;
    return (
        `${message}\n\nGit on the host "${hostId}" cannot log in to the remote. Git on the host uses the login of the host, ` +
        `not the login of this Mac. Do one of these steps, then try again:\n` +
        `- Run "gh auth login" in a terminal on the host. Then run "gh auth setup-git".\n` +
        `- Turn on agent forwarding for "${hostId}" in Settings › Hosts. Then git on the host uses the SSH keys of this Mac.`
    );
}

/** Runs a git network command on a host. A login failure on an SSH host rejects with the message of `hostGitErrorMessage`. */
export async function withHostGitLogin<R>(hostId: string, run: () => Promise<R>): Promise<R> {
    try {
        return await run();
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const next = hostGitErrorMessage(hostId, message);
        if (next === message) throw error;
        throw new Error(next);
    }
}
