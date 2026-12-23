import { describe, expect, it } from 'vitest';
import { AGENT_ROOT_ENV_KEYS, loginEnvScript, parseLoginEnv, readLoginAgentEnv, runShell } from './login-env';

describe('readLoginAgentEnv', () => {
    it('reads the variables of the login shell between the markers, also after the text of a profile', async () => {
        const calls: string[][] = [];
        const env = await readLoginAgentEnv('/bin/bash', async (shell, args) => {
            calls.push([shell, ...args]);
            return 'Welcome to the host\n__SHIPWARDEN_CLAUDE_CONFIG_DIR__/home/me/claude-work__SHIPWARDEN_CLAUDE_CONFIG_DIR____SHIPWARDEN_CODEX_HOME____SHIPWARDEN_CODEX_HOME__';
        });
        expect(env).toEqual({ CLAUDE_CONFIG_DIR: '/home/me/claude-work' });
        expect(calls[0].slice(0, 4)).toEqual(['/bin/bash', '-l', '-i', '-c']);
    });

    it('gives an empty environment without a shell, or when the shell prints nothing', async () => {
        expect(await readLoginAgentEnv(undefined, async () => 'x')).toEqual({});
        expect(await readLoginAgentEnv('/bin/sh', async () => '')).toEqual({});
    });

    it('prints the values of a real shell', async () => {
        const { execFileSync } = await import('child_process');
        const output = execFileSync('/bin/sh', ['-c', loginEnvScript(AGENT_ROOT_ENV_KEYS)], {
            env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: '/tmp/a b', CODEX_HOME: '/tmp/codex' }
        }).toString();
        expect(parseLoginEnv(output, AGENT_ROOT_ENV_KEYS)).toEqual({ CLAUDE_CONFIG_DIR: '/tmp/a b', CODEX_HOME: '/tmp/codex' });
    });
});

describe('runShell', () => {
    it('returns the output of the shell', async () => {
        expect(await runShell('/bin/sh', ['-c', 'printf hello'], 5000)).toBe('hello');
    });

    it('stops at the time limit, also when the shell ignores SIGTERM', async () => {
        const start = Date.now();
        expect(await runShell('/bin/sh', ['-c', "trap '' TERM; printf early; sleep 30"], 300)).toBe('early');
        expect(Date.now() - start).toBeLessThan(2000);
    });

    it('does not wait for a child of the shell that keeps the output open', async () => {
        const start = Date.now();
        expect(await runShell('/bin/sh', ['-c', 'sleep 30 & printf done'], 10_000)).toBe('done');
        expect(Date.now() - start).toBeLessThan(2000);
    });

    it('gives an empty output when the shell does not exist', async () => {
        expect(await runShell('/no/such/shell', ['-c', 'true'], 1000)).toBe('');
    });
});
