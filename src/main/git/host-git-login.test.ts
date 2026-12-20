import { describe, expect, it } from 'vitest';
import { gitAgentSocket, gitEnv } from './git-changes-service';
import { hostGitErrorMessage, isGitLoginFailure, withHostGitLogin } from './host-git-login';

describe('the login errors of git on a host', () => {
    it('finds the login failures of SSH and HTTPS remotes', () => {
        expect(isGitLoginFailure('git push failed: git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.')).toBe(true);
        expect(isGitLoginFailure("git push failed: fatal: could not read Username for 'https://github.com': terminal prompts disabled")).toBe(true);
        expect(isGitLoginFailure("git push failed: remote: Invalid username or token. fatal: Authentication failed for 'https://github.com/o/app.git/'")).toBe(
            true
        );
        expect(isGitLoginFailure('git push failed: ! [rejected] main -> main (fetch first)')).toBe(false);
    });

    it('adds the fix for an SSH host, and keeps the errors of this Mac', () => {
        const error = 'git push failed: git@github.com: Permission denied (publickey).';
        const message = hostGitErrorMessage('build-1', error);
        expect(message.startsWith(error)).toBe(true);
        expect(message).toContain('Run "gh auth login" in a terminal on the host.');
        expect(message).toContain('Turn on agent forwarding for "build-1" in Settings › Hosts.');
        expect(hostGitErrorMessage('local', error)).toBe(error);
        expect(hostGitErrorMessage('build-1', 'git push failed: ! [rejected]')).toBe('git push failed: ! [rejected]');
    });

    it('rejects with the fix, and keeps other errors as they are', async () => {
        await expect(withHostGitLogin('build-1', () => Promise.reject(new Error('fatal: Could not read from remote repository.')))).rejects.toThrow(
            'cannot log in to the remote'
        );
        const other = new Error('A rebase is in progress.');
        await expect(withHostGitLogin('build-1', () => Promise.reject(other))).rejects.toBe(other);
        await expect(withHostGitLogin('build-1', async () => 3)).resolves.toBe(3);
    });
});

describe('the SSH agent of git', () => {
    it('gives git the agent socket of the request, and no change without one', () => {
        expect(gitEnv().GIT_TERMINAL_PROMPT).toBe('0');
        expect(gitEnv().SSH_AUTH_SOCK).toBe(process.env.SSH_AUTH_SOCK);
        gitAgentSocket.run('/home/me/.shipwarden/host/run/ssh-agent-abc.sock', () => {
            expect(gitEnv().SSH_AUTH_SOCK).toBe('/home/me/.shipwarden/host/run/ssh-agent-abc.sock');
            expect(gitEnv().GIT_TERMINAL_PROMPT).toBe('0');
        });
    });
});
